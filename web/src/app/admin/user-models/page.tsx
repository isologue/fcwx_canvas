"use client";

import { useEffect, useMemo, useRef, useState } from "react";
import { App, Button, InputNumber, Modal, Select, Switch, Table, Tag } from "antd";
import type { ColumnsType } from "antd/es/table";
import { ChevronDown, ChevronRight, ChevronUp, GripVertical, Download, Plus, Trash2, Upload } from "lucide-react";

import { AdminRequired } from "@/components/layout/admin-required";
import { CAPABILITY_OPTIONS } from "@/app/admin/components/capability-picker";
import { InlineNumber, InlineText } from "@/app/admin/components/inline-fields";
import { useConfigTransfer } from "@/hooks/use-config-transfer";
import { CandidateModal, type ChannelModelOption } from "./components/candidate-modal";
import { BatchAddModelsModal, type BatchModelItem } from "./components/batch-add-models-modal";
import { moveListItem, startPointerReorder } from "@/lib/pointer-reorder";

type Candidate = {
    id: string;
    channelModelId: string;
    channelId: string;
    channelName: string;
    modelName: string;
    enabled: boolean;
    sortOrder: number;
};

type UserModel = {
    id: string;
    groupId: string;
    name: string;
    capabilities: string[];
    creditCost: number;
    billingMode: "per_call" | "per_second";
	priceTiers: Record<string, number>;
	defaultQuality: string;
	mjFastMultiplier: number;
	sortOrder: number;
    enabled: boolean;
    candidates: Candidate[];
};

type Group = {
    id: string;
    name: string;
    sortOrder: number;
    enabled: boolean;
    models: UserModel[];
};

type ChannelModelRaw = {
    id: string;
    channelId: string;
    modelName: string;
    capabilities: string[];
    enabled: boolean;
};

type CredentialRaw = { id: string; name: string; enabled: boolean; apiFormat: string; models: ChannelModelRaw[] };
type ChannelRaw = { id: string; name: string; enabled: boolean; credentials: CredentialRaw[] };

const isDraft = (item: { id: string }) => item.id.startsWith("draft-");

export default function AdminUserModelsPage() {
    const { message } = App.useApp();
    const [groups, setGroups] = useState<Group[]>([]);
    const [channelModels, setChannelModels] = useState<ChannelModelOption[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [candidateTarget, setCandidateTarget] = useState<UserModel | null>(null);
    const [batchTarget, setBatchTarget] = useState<Group | null>(null);
    const [batchSaving, setBatchSaving] = useState(false);
    const [draggingId, setDraggingId] = useState("");
    const [draggingGroupId, setDraggingGroupId] = useState("");
    // 分组默认收缩；只在当前页面会话里记住已展开的分组，刷新/重新进入恢复默认收缩。
    const [expandedGroups, setExpandedGroups] = useState<Set<string>>(new Set());
    const [scrollTargetGroupId, setScrollTargetGroupId] = useState("");
    const groupSavePromisesRef = useRef<Map<string, Promise<{ id: string; name: string } | null>>>(new Map());
    const [pricingTarget, setPricingTarget] = useState<UserModel | null>(null);
	const [pricingDraft, setPricingDraft] = useState<Record<string, number | null>>({});
	const [pricingDefault, setPricingDefault] = useState("");
	const [pricingFastMultiplier, setPricingFastMultiplier] = useState<number | null>(2);
    const groupsRef = useRef(groups);
    groupsRef.current = groups;

    // silent=true 用于增删改后的刷新：保持列表挂载，避免整页短暂变成「加载中」导致滚动位置跳回顶部。
    const load = async (options?: { silent?: boolean }) => {
        if (!options?.silent) setLoading(true);
        try {
            const [groupPayload, channelPayload] = await Promise.all([
                fetch("/go-api/admin/user-model-groups", { cache: "no-store" }).then((res) => res.json()),
                fetch("/go-api/admin/channels", { cache: "no-store" }).then((res) => res.json()),
            ]);
            if (groupPayload.code !== 0) throw new Error(groupPayload.msg || "加载失败");
            setGroups((groupPayload.data?.groups || []).map((group: Group) => ({ ...group, models: group.models || [] })));
            if (channelPayload.code === 0) {
                const channels = (channelPayload.data?.channels || []) as ChannelRaw[];
                setChannelModels(
                    channels.flatMap((channel) =>
                        (channel.credentials || []).flatMap((credential) =>
                            (credential.models || []).map((model) => ({
                                id: model.id,
                                channelId: credential.id,
                                channelName: `${channel.name} / ${credential.name}`,
                                modelName: model.modelName,
                                capabilities: model.capabilities || [],
                                enabled: channel.enabled && credential.enabled && model.enabled,
                            })),
                        ),
                    ),
                );
            }
        } catch (error) {
            message.error(error instanceof Error ? error.message : "加载失败");
        } finally {
            if (!options?.silent) setLoading(false);
        }
    };

    useEffect(() => {
        void load();
    }, []);

    // 新建分组追加在列表底部：等这一帧渲染后自动滚过去并聚焦分组名输入框。
    useEffect(() => {
        if (!scrollTargetGroupId) return;
        const frame = window.requestAnimationFrame(() => {
            const card = document.querySelector<HTMLElement>(`[data-user-model-group="${scrollTargetGroupId}"]`);
            if (card) {
                card.scrollIntoView({ behavior: "smooth", block: "center" });
                card.querySelector<HTMLInputElement>("[data-group-name] input")?.focus({ preventScroll: true });
            }
            setScrollTargetGroupId("");
        });
        return () => window.cancelAnimationFrame(frame);
    }, [scrollTargetGroupId, groups.length]);

    const transfer = useConfigTransfer({
        title: "用户模型",
        exportPath: "/admin/config/user-models/export",
        importPath: "/admin/config/user-models/import",
        warning: "导入会按分组名、模型名覆盖同名配置。候选渠道模型必须已经在线上存在，请先导入渠道配置再导入用户模型。",
        onImported: () => load({ silent: true }),
    });

    const channelModelNames = useMemo(() => new Map(channelModels.map((item) => [item.id, item])), [channelModels]);

    const QUALITY_TIERS = ["480p", "720p", "768p", "1080p", "2K", "4K"];
    const IMAGE_RESOLUTIONS = ["1K", "2K", "4K"];
    const IMAGE_QUALITIES = [
        { value: "low", label: "低" },
        { value: "medium", label: "中" },
        { value: "high", label: "高" },
        { value: "xhigh", label: "极高" },
        { value: "max", label: "最高" },
    ];
    // Midjourney 原生异步协议（AnyModelX）的按操作价格；留空时按图片档位/基础价回退。
    const MJ_NATIVE_PRICE_FIELDS = [
        { key: "mj:imagine", label: "标准生图" },
        { key: "mj:imagine_hd", label: "原生高清（--hd）" },
        { key: "mj:imagine_thinking", label: "V9 思考（默认 ×2.5）" },
        { key: "mj:imagine_hd_thinking", label: "V9 HD + 思考（默认 ×3.5）" },
        { key: "mj:imagine_draft", label: "V9 草稿（默认 ×0.5）" },
        { key: "mj:upscale_4k", label: "V9 4K 放大（默认 ×2.5）" },
        { key: "mj:v9_edit", label: "V9 平移 / 外扩（默认 ×1.1）" },
        { key: "mj:enhance", label: "V9 草稿增强（需配置价格）" },
        { key: "mj:upsample", label: "U1–U4 选图" },
        { key: "mj:variation", label: "变体 / 重抽 / 平移 / 外扩" },
        { key: "mj:upscale_hd", label: "高清放大（Creative / Subtle）" },
    ];
    const supportsImagePrice = (model: UserModel) => model.capabilities?.includes("image");
    const supportsVideoPrice = (model: UserModel) => model.capabilities?.includes("video");
    const openPricing = (model: UserModel) => {
        setPricingTarget(model);
        const draft: Record<string, number | null> = {};
        if (supportsVideoPrice(model)) {
            QUALITY_TIERS.forEach((quality) => { draft[quality] = model.priceTiers?.[quality] ?? null; });
        }
        if (supportsImagePrice(model)) {
            IMAGE_RESOLUTIONS.forEach((resolution) => IMAGE_QUALITIES.forEach(({ value }) => { draft[`${resolution}|${value}`] = model.priceTiers?.[`${resolution}|${value}`] ?? null; }));
            MJ_NATIVE_PRICE_FIELDS.forEach(({ key }) => { draft[key] = model.priceTiers?.[key] ?? null; });
        }
		setPricingDraft(draft);
		setPricingDefault(model.defaultQuality || "");
		setPricingFastMultiplier(model.mjFastMultiplier ?? 2);
	};
	const savePricing = () => {
		if (!pricingTarget) return;
		const fastMultiplier = Number(pricingFastMultiplier ?? 2);
		if (!Number.isFinite(fastMultiplier) || fastMultiplier < 1 || fastMultiplier > 10) {
			message.error("MJ Fast 倍率需要在 1.00–10.00 之间");
			return;
		}
		const group = groups.find((item) => item.id === pricingTarget.groupId);
		const tiers = Object.fromEntries(Object.entries(pricingDraft).filter(([, value]) => typeof value === "number" && Number.isFinite(value)).map(([quality, value]) => [quality, Math.max(0, value as number)]));
		const defaultQuality = supportsVideoPrice(pricingTarget) && pricingDefault && tiers[pricingDefault] !== undefined ? pricingDefault : "";
		if (group) updateGroupModel(group, pricingTarget, { priceTiers: tiers, defaultQuality, mjFastMultiplier: Math.round(fastMultiplier * 100) / 100 });
        setPricingTarget(null);
    };

    const post = async (url: string, body: unknown) => {
        const payload = (await fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify(body),
        }).then((res) => res.json())) as { code: number; msg?: string };
        if (payload.code !== 0) throw new Error(payload.msg || "保存失败");
    };

    const saveGroup = async (group: Group, patch: Partial<Group>) => {
        const next = { ...group, ...patch };
        setGroups((prev) => prev.map((item) => (item.id === next.id ? next : item)));
        if (isDraft(group)) return;
        try {
            await post("/go-api/admin/user-model-groups", { id: next.id, name: next.name, sortOrder: next.sortOrder, enabled: next.enabled });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
            await load({ silent: true });
        }
    };

    const addGroup = () => {
        const draft: Group = { id: `draft-${Date.now().toString(36)}`, name: "", sortOrder: groups.length, enabled: true, models: [] };
        setGroups((prev) => [...prev, draft]);
        setExpandedGroups((prev) => new Set(prev).add(draft.id));
        setScrollTargetGroupId(draft.id);
    };

    const toggleGroup = (id: string) => {
        setExpandedGroups((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const moveGroup = (group: Group, direction: -1 | 1) => {
        const index = groups.findIndex((item) => item.id === group.id);
        const target = index + direction;
        if (index < 0 || target < 0 || target >= groups.length) return;
        const previous = new Map(groups.map((item) => [item.id, item.sortOrder]));
        const ordered = groups.map((item, order) => ({ ...item, sortOrder: order }));
        [ordered[index], ordered[target]] = [ordered[target], ordered[index]];
        const next = ordered.map((item, order) => ({ ...item, sortOrder: order }));
        setGroups(next);
        for (const item of next) {
            if (!isDraft(item) && previous.get(item.id) !== item.sortOrder) void saveGroup(item, { sortOrder: item.sortOrder });
        }
    };
    const groupNameFromDom = (id: string) => document.querySelector<HTMLInputElement>(`[data-group-name="${id}"] input`)?.value.trim() || "";

    /**
     * 新建分组是本地 draft，真正 POST 成功后换成后端 id。
     * 输入完名称立刻点「批量加模型」时，onBlur 会先启动保存；这里复用同一个 Promise，
     * 确保弹窗和批量提交拿到的是已落库的分组 id，而不是 draft-*（否则模型会挂到不存在的分组）。
     */
    const ensureGroupSaved = (group: Group, nameOverride?: string): Promise<{ id: string; name: string } | null> => {
        if (!isDraft(group)) return Promise.resolve({ id: group.id, name: group.name });
        const pending = groupSavePromisesRef.current.get(group.id);
        if (pending) return pending;
        const name = (nameOverride ?? group.name).trim() || groupNameFromDom(group.id);
        if (!name) {
            message.error("请先填写分组名称");
            return Promise.resolve(null);
        }
        const promise = (async () => {
            try {
                const payload = (await fetch("/go-api/admin/user-model-groups", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ name, sortOrder: group.sortOrder, enabled: true }),
                }).then((res) => res.json())) as { code: number; msg?: string; data?: { id?: string } };
                const savedId = payload.data?.id || "";
                if (payload.code !== 0 || !savedId) throw new Error(payload.msg || "创建分组失败");
                setGroups((prev) =>
                    prev.map((item) =>
                        item.id === group.id
                            ? { ...item, id: savedId, name, models: item.models.map((model) => ({ ...model, groupId: savedId })) }
                            : item,
                    ),
                );
                setExpandedGroups((prev) => {
                    const next = new Set(prev);
                    if (next.delete(group.id)) next.add(savedId);
                    return next;
                });
                setBatchTarget((current) => (current && current.id === group.id ? { ...current, id: savedId, name } : current));
                setScrollTargetGroupId((current) => (current === group.id ? savedId : current));
                message.success("分组已创建");
                return { id: savedId, name };
            } catch (error) {
                groupSavePromisesRef.current.delete(group.id);
                message.error(error instanceof Error ? error.message : "创建分组失败");
                return null;
            }
        })();
        groupSavePromisesRef.current.set(group.id, promise);
        return promise;
    };

    const openBatch = async (group: Group) => {
        if (!isDraft(group)) {
            setBatchTarget(group);
            return;
        }
        // 点击按钮时 onBlur 可能刚提交了名称：优先复用进行中的保存，其次读输入框里的最新值。
        const saved = await ensureGroupSaved(group, groupNameFromDom(group.id));
        if (!saved) return;
        const latest = groupsRef.current.find((item) => item.id === saved.id);
        setBatchTarget(latest || { ...group, id: saved.id, name: saved.name });
    };

    const removeGroup = async (group: Group) => {
        if (isDraft(group)) {
            setGroups((prev) => prev.filter((item) => item.id !== group.id));
            return;
        }
        try {
            const payload = (await fetch(`/go-api/admin/user-model-groups/${encodeURIComponent(group.id)}`, { method: "DELETE" }).then((res) => res.json())) as {
                code: number;
                msg?: string;
            };
            if (payload.code !== 0) throw new Error(payload.msg || "删除失败");
            message.success("分组已删除");
            await load({ silent: true });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "删除失败");
        }
    };

    const updateGroupModel = (group: Group, model: UserModel, patch: Partial<UserModel>) => {
        const next = { ...model, ...patch };
        setGroups((prev) =>
            prev.map((item) => (item.id !== group.id ? item : { ...item, models: item.models.map((row) => (row.id === next.id ? next : row)) })),
        );
        if (isDraft(model)) return;
        void post("/go-api/admin/user-models", {
            id: next.id,
            groupId: next.groupId,
            name: next.name,
            capabilities: next.capabilities,
            creditCost: next.creditCost,
            billingMode: next.billingMode,
            sortOrder: next.sortOrder,
            enabled: next.enabled,
            priceTiers: next.priceTiers,
			defaultQuality: next.defaultQuality,
			mjFastMultiplier: next.mjFastMultiplier,
        }).catch(async (error) => {
            message.error(error instanceof Error ? error.message : "保存失败");
            await load({ silent: true });
        });
    };

    const createModel = async (group: Group, model: UserModel) => {
        const name = model.name.trim();
        if (!name) {
            message.error("模型名称必填");
            return;
        }
        try {
            await post("/go-api/admin/user-models", {
                groupId: group.id,
                name,
                capabilities: model.capabilities,
                creditCost: model.creditCost,
                priceTiers: model.priceTiers || {},
				defaultQuality: model.defaultQuality || "",
				mjFastMultiplier: model.mjFastMultiplier ?? 2,
                sortOrder: model.sortOrder,
                enabled: model.enabled,
            });
            message.success(`已创建 ${name}`);
            await load({ silent: true });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "创建失败");
        }
    };

    const saveBatchModels = async (items: BatchModelItem[], creditCost: number) => {
        if (!batchTarget || !items.length) return;
        setBatchSaving(true);
        try {
            let target = batchTarget;
            if (isDraft(target)) {
                const saved = await ensureGroupSaved(target, groupNameFromDom(target.id));
                if (!saved) return;
                target = groupsRef.current.find((item) => item.id === saved.id) || { ...target, id: saved.id, name: saved.name };
                setBatchTarget(target);
            }
            const payload = (await fetch("/go-api/admin/user-models/batch", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ groupId: target.id, creditCost, billingMode: "per_call", items }),
            }).then((res) => res.json())) as { code: number; msg?: string; data?: { created?: number } };
            if (payload.code !== 0) throw new Error(payload.msg || "批量创建失败");
            message.success(`已创建 ${payload.data?.created ?? items.length} 个模型`);
            setExpandedGroups((prev) => new Set(prev).add(target.id));
            setBatchTarget(null);
            await load({ silent: true });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "批量创建失败");
        } finally {
            setBatchSaving(false);
        }
    };
    const removeModel = async (group: Group, model: UserModel) => {
        if (isDraft(model)) {
            setGroups((prev) => prev.map((item) => (item.id === group.id ? { ...item, models: item.models.filter((row) => row.id !== model.id) } : item)));
            return;
        }
        try {
            const payload = (await fetch(`/go-api/admin/user-models/${encodeURIComponent(model.id)}`, { method: "DELETE" }).then((res) => res.json())) as {
                code: number;
                msg?: string;
            };
            if (payload.code !== 0) throw new Error(payload.msg || "删除失败");
            message.success("模型已删除");
            await load({ silent: true });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "删除失败");
        }
    };

    const saveCandidates = async (model: UserModel, ids: string[]) => {
        if (isDraft(model)) {
            message.warning("请先填好模型名称并保存，再配置候选");
            return;
        }
        setSaving(true);
        try {
            await post(`/go-api/admin/user-models/${encodeURIComponent(model.id)}/candidates`, { channelModelIds: ids });
            message.success("候选已保存");
            setCandidateTarget(null);
            await load({ silent: true });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
        } finally {
            setSaving(false);
        }
    };

    /** 拖动排序：先本地调整顺序，松手把新的 sortOrder 依次写回。 */
    const startReorder = (group: Group, index: number, event: React.PointerEvent) => {
        event.preventDefault();
        setDraggingId(group.models[index]?.id || "");
        startPointerReorder({
            index,
            selector: `tr[data-user-model-row="${group.id}"]`,
            onMove: (from, to) =>
                setGroups((prev) =>
                    prev.map((item) => (item.id === group.id ? { ...item, models: moveListItem(item.models, from, to) } : item)),
                ),
            onEnd: async () => {
                setDraggingId("");
                const latest = groupsRef.current.find((item) => item.id === group.id);
                if (!latest) return;
                for (const [order, model] of latest.models.entries()) {
                    if (isDraft(model) || model.sortOrder === order) continue;
                    await saveModelOrder(latest, model, order);
                }
            },
        });
    };

    /** 拖动整个分组：标题栏的把手在收缩状态下也可见，按标题栏中点判断交换位置。 */
    const startGroupReorder = (group: Group, index: number, event: React.PointerEvent) => {
        event.preventDefault();
        setDraggingGroupId(group.id);
        startPointerReorder({
            index,
            selector: "[data-group-sort-anchor]",
            onMove: (from, to) => setGroups((prev) => moveListItem(prev, from, to)),
            onEnd: async () => {
                setDraggingGroupId("");
                const latest = groupsRef.current;
                for (const [order, item] of latest.entries()) {
                    if (isDraft(item) || item.sortOrder === order) continue;
                    await saveGroup(item, { sortOrder: order });
                }
            },
        });
    };

    const saveModelOrder = async (group: Group, model: UserModel, sortOrder: number) => {
        setGroups((prev) => prev.map((item) => (item.id !== group.id ? item : { ...item, models: item.models.map((row) => (row.id === model.id ? { ...row, sortOrder } : row)) })));
        try {
            await post("/go-api/admin/user-models", {
                id: model.id,
                groupId: group.id,
                name: model.name,
                capabilities: model.capabilities,
                creditCost: model.creditCost,
                billingMode: model.billingMode,
                priceTiers: model.priceTiers || {},
                defaultQuality: model.defaultQuality || "",
                mjFastMultiplier: model.mjFastMultiplier ?? 2,
                sortOrder,
                enabled: model.enabled,
            });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
            await load({ silent: true });
        }
    };

    const modelColumns: ColumnsType<UserModel> = [
        {
            title: "",
            key: "drag",
            width: 36,
            render: (_, row) => {
                const group = groups.find((item) => item.id === row.groupId);
                return (
                    <button
                        type="button"
                        aria-label="拖动排序"
                        disabled={!group}
                        onPointerDown={(event) => group && startReorder(group, group.models.findIndex((item) => item.id === row.id), event)}
                        className="cursor-grab touch-none rounded p-1 text-fg-faint transition hover:bg-surface-hover active:cursor-grabbing"
                    >
                        <GripVertical className="size-3.5" />
                    </button>
                );
            },
        },
        {
            title: "模型名称",
            dataIndex: "name",
            width: 200,
            render: (value: string, row) => {
                const group = groups.find((item) => item.id === row.groupId);
                return (
                    <InlineText
                        value={value}
                        required
                        placeholder="必填，例如 gpt-image-2"
                        onInvalid={() => message.error("模型名称必填")}
                        onCommit={(next) => {
                            if (!next) return;
                            if (isDraft(row) && group) {
                                updateGroupModel(group, row, { name: next });
                                void createModel(group, { ...row, name: next });
                                return;
                            }
                            if (group) updateGroupModel(group, row, { name: next });
                        }}
                    />
                );
            },
        },
        {
            title: "能力",
            dataIndex: "capabilities",
            width: 190,
            render: (values: string[]) => {
                // 能力由绑定渠道模型取并集，不能单独编辑；候选为空时会显示「未绑定」。
                const list = values || [];
                if (!list.length) return <span className="text-xs text-fg-faint">未绑定渠道</span>;
                return (
                    <span className="flex flex-wrap items-center gap-1">
                        {CAPABILITY_OPTIONS.filter((option) => list.includes(option.value)).map((option) => (
                            <Tag key={option.value} color="blue">
                                {option.label}
                            </Tag>
                        ))}
                    </span>
                );
            },
        },
        {
            title: "点数",
            dataIndex: "creditCost",
            width: 80,
            render: (value: number, row) => {
                const group = groups.find((item) => item.id === row.groupId);
                return <InlineNumber value={value} min={0} step={0.01} precision={2} onCommit={(next) => group && updateGroupModel(group, row, { creditCost: next })} />;
            },
        },
        {
            title: "计费方式",
            dataIndex: "billingMode",
            width: 100,
            render: (value: string, row) => {
                const group = groups.find((item) => item.id === row.groupId);
                return (
                    <Select
                        size="small"
                        variant="borderless"
                        value={value || "per_call"}
                        options={[
                            { value: "per_call", label: "按次" },
                            { value: "per_second", label: "按秒" },
                        ]}
                        onChange={(next) => group && updateGroupModel(group, row, { billingMode: next as UserModel["billingMode"] })}
                    />
                );
            },
        },
        {
            title: "清晰度价格",
            key: "priceTiers",
            width: 110,
            render: (_, row) => {
                if (!supportsImagePrice(row) && !supportsVideoPrice(row)) return <span className="text-xs text-fg-faint">—</span>;
                const count = Object.keys(row.priceTiers || {}).length;
                return (
                    <Button size="small" type="link" className="px-1" onClick={() => openPricing(row)}>
                        {count ? `${count} 档` : "配置"}
                    </Button>
                );
            },
        },
        {
            title: "渠道模型（按顺序失败重试）",
            dataIndex: "candidates",
            render: (_, row) => (
                <div className="flex flex-wrap items-center gap-1">
                    {(row.candidates || []).length ? (
                        row.candidates.map((candidate, index) => (
                            <span
                                key={candidate.id}
                                className={`rounded border px-1.5 py-0.5 text-xs ${candidate.enabled ? "border-line text-fg-muted" : "border-red-200 text-red-500"}`}
                                title={channelModelNames.get(candidate.channelModelId)?.channelName || candidate.channelName}
                            >
                                {index + 1}. {candidate.channelName} / {candidate.modelName}
                            </span>
                        ))
                    ) : (
                        <span className="text-xs text-fg-faint">未配置</span>
                    )}
                    <Button size="small" type="link" className="px-1" onClick={() => setCandidateTarget(row)}>
                        配置
                    </Button>
                </div>
            ),
        },
        {
            title: "启用",
            dataIndex: "enabled",
            width: 68,
            render: (value: boolean, row) => {
                const group = groups.find((item) => item.id === row.groupId);
                return <Switch size="small" checked={value} onChange={(next) => group && updateGroupModel(group, row, { enabled: next })} />;
            },
        },
        {
            title: "",
            key: "actions",
            width: 56,
            align: "right",
            render: (_, row) => {
                const group = groups.find((item) => item.id === row.groupId);
                return <Button type="text" size="small" danger icon={<Trash2 className="size-3.5" />} onClick={() => group && void removeModel(group, row)} />;
            },
        },
    ];

    return (
        <AdminRequired>
            <main className="h-full overflow-auto bg-background text-fg">
                <div className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-6 py-10">
                    <div className="flex flex-wrap items-center justify-between gap-3">
                        <div>
                            <h1 className="text-lg font-semibold text-fg">用户模型</h1>
                            <p className="mt-1 text-sm text-fg-muted">
                                用户看到的模型分组。每个模型可以绑定多个渠道模型，按顺序依次尝试，前面的失败自动换下一个。
                            </p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            <input ref={transfer.inputRef} type="file" accept=".json,application/json" className="hidden" onChange={transfer.onFileChange} />
                            <Button icon={<Download className="size-4" />} loading={transfer.exporting} onClick={transfer.exportConfig}>
                                导出配置
                            </Button>
                            <Button icon={<Upload className="size-4" />} loading={transfer.importing} onClick={() => transfer.inputRef.current?.click()}>
                                导入配置
                            </Button>
                            <Button type="primary" icon={<Plus className="size-4" />} onClick={addGroup}>
                                新建分组
                            </Button>
                        </div>
                    </div>

                    {loading ? (
                        <div className="py-16 text-center text-sm text-fg-faint">加载中…</div>
                    ) : groups.length ? (
                        groups.map((group) => {
                            const expanded = expandedGroups.has(group.id);
                            return (
                            <div key={group.id} data-user-model-group={group.id} className={`rounded-xl border border-line bg-surface ${draggingGroupId === group.id ? "opacity-60" : ""}`}>
                                <div data-group-sort-anchor={group.id} className={`flex items-center gap-2 px-4 py-3 ${expanded ? "border-b border-line" : ""}`}>
                                    <button
                                        type="button"
                                        aria-label={expanded ? "收起分组" : "展开分组"}
                                        aria-expanded={expanded}
                                        onClick={() => toggleGroup(group.id)}
                                        className="shrink-0 rounded p-1 transition hover:bg-surface-hover"
                                    >
                                        {expanded ? <ChevronDown className="size-4 text-fg-muted" /> : <ChevronRight className="size-4 text-fg-muted" />}
                                    </button>
                                    <button
                                        type="button"
                                        aria-label="拖动排序分组"
                                        title="拖动排序分组"
                                        onPointerDown={(event) => startGroupReorder(group, groups.findIndex((item) => item.id === group.id), event)}
                                        className="shrink-0 cursor-grab touch-none rounded p-1 transition hover:bg-surface-hover active:cursor-grabbing"
                                    >
                                        <GripVertical className="size-4 text-fg-faint" />
                                    </button>
                                    <div className="min-w-0 flex-1" data-group-name={group.id}>
                                        <InlineText
                                            value={group.name}
                                            required
                                            placeholder="分组名称，例如 低质量模型"
                                            onInvalid={() => message.error("分组名称必填")}
                                            onCommit={(next) => {
                                                if (!next) return;
                                                if (isDraft(group)) {
                                                    saveGroup(group, { name: next });
                                                    void ensureGroupSaved({ ...group, name: next });
                                                    return;
                                                }
                                                void saveGroup(group, { name: next });
                                            }}
                                        />
                                    </div>
                                    <span className="shrink-0 text-xs text-fg-faint">{group.models.length} 个模型</span>
                                    <span className="text-xs text-fg-faint">排序</span>
                                    <div className="flex flex-col items-center">
                                        <button
                                            type="button"
                                            aria-label="分组上移"
                                            disabled={groups.findIndex((item) => item.id === group.id) <= 0}
                                            onClick={() => moveGroup(group, -1)}
                                            className="rounded p-0.5 text-fg-faint transition hover:bg-surface-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-25"
                                        >
                                            <ChevronUp className="size-3.5" />
                                        </button>
                                        <button
                                            type="button"
                                            aria-label="分组下移"
                                            disabled={groups.findIndex((item) => item.id === group.id) >= groups.length - 1}
                                            onClick={() => moveGroup(group, 1)}
                                            className="rounded p-0.5 text-fg-faint transition hover:bg-surface-hover hover:text-fg disabled:cursor-not-allowed disabled:opacity-25"
                                        >
                                            <ChevronDown className="size-3.5" />
                                        </button>
                                    </div>
                                    <Switch size="small" checked={group.enabled} onChange={(next) => void saveGroup(group, { enabled: next })} />
                                    <Button size="small" onClick={() => void openBatch(group)}>
                                        批量加模型
                                    </Button>
                                    <Button type="text" size="small" danger icon={<Trash2 className="size-3.5" />} onClick={() => void removeGroup(group)} />
                                </div>
                                {expanded ? <div className="p-3">
                                    {group.models.length ? (
                                        <Table<UserModel>
                                            rowKey="id"
                                            size="small"
                                            dataSource={group.models}
                                            columns={modelColumns}
                                            pagination={false}
                                            scroll={{ x: 860 }}
                                            onRow={(model) => ({ "data-user-model-row": model.groupId, className: model.id === draggingId ? "opacity-50 [&>td]:border-t-2 [&>td]:border-t-accent-solid" : "" }) as React.HTMLAttributes<HTMLTableRowElement>}
                                        />
                                    ) : (
                                        <div className="px-2 py-4 text-center text-xs text-fg-faint">这个分组还没有模型</div>
                                    )}
                                </div> : null}
                            </div>
                            );
                        })
                    ) : (
                        <div className="rounded-xl border border-line bg-surface px-6 py-16 text-center text-sm text-fg-faint">
                            还没有用户模型分组，先点右上角「新建分组」。
                        </div>
                    )}
                </div>

                <BatchAddModelsModal
                    open={Boolean(batchTarget)}
                    groupName={batchTarget?.name || ""}
                    options={channelModels}
                    existingNames={(batchTarget?.models || []).map((item) => item.name)}
                    saving={batchSaving}
                    onClose={() => setBatchTarget(null)}
                    onConfirm={(items, creditCost) => void saveBatchModels(items, creditCost)}
                />
                <Modal
                    open={Boolean(pricingTarget)}
                    title={`清晰度价格 · ${pricingTarget?.name || ""}`}
                    width={pricingTarget && supportsImagePrice(pricingTarget) ? 680 : 420}
                    okText="保存"
                    cancelText="取消"
                    onCancel={() => setPricingTarget(null)}
                    onOk={savePricing}
                >
                    <div className="flex flex-col gap-5">
                        <p className="text-sm text-fg-muted">
                            基础价 {pricingTarget?.creditCost ?? 0} 点/{pricingTarget?.billingMode === "per_second" ? "秒" : "次"}；填写的档位会覆盖基础价，留空则使用基础价。
                        </p>
                        {pricingTarget && supportsVideoPrice(pricingTarget) ? (
                            <div className="flex flex-col gap-2">
                                <div className="text-sm font-medium text-fg">视频清晰度（按秒/按次）</div>
                                <div className="grid grid-cols-2 gap-3">
                                    {QUALITY_TIERS.map((quality) => (
                                        <label key={quality} className="flex items-center justify-between gap-2 text-sm">
                                            <span className="text-fg-muted">{quality}</span>
                                            <InputNumber
                                                size="small"
                                                min={0}
                                                step={0.01}
                                                precision={2}
                                                className="w-32"
                                                placeholder="继承基础价"
                                                value={pricingDraft[quality] ?? null}
                                                onChange={(value) => setPricingDraft((prev) => ({ ...prev, [quality]: value }))}
                                            />
                                        </label>
                                    ))}
                                </div>
                                <label className="flex items-center justify-between gap-3 text-sm">
                                    <span className="text-fg-muted">默认视频清晰度（识别不到时使用）</span>
                                    <Select
                                        size="small"
                                        className="w-36"
                                        allowClear
                                        placeholder="使用基础价"
                                        value={pricingDefault || undefined}
                                        options={QUALITY_TIERS.filter((quality) => typeof pricingDraft[quality] === "number").map((quality) => ({ value: quality, label: quality }))}
                                        onChange={(value) => setPricingDefault(value || "")}
                                    />
                                </label>
                            </div>
                        ) : null}
                        {pricingTarget && supportsImagePrice(pricingTarget) ? (
                            <div className="flex flex-col gap-2">
                                <div className="text-sm font-medium text-fg">图片清晰度 × 质量</div>
                                <div className="overflow-x-auto">
                                    <div className="grid min-w-[520px] grid-cols-[64px_repeat(5,minmax(72px,1fr))] gap-2 text-sm">
                                        <div />
                                        {IMAGE_QUALITIES.map((quality) => (
                                            <div key={quality.value} className="text-center text-fg-muted">
                                                {quality.label}
                                            </div>
                                        ))}
                                        {IMAGE_RESOLUTIONS.map((resolution) => (
                                            <div key={resolution} className="contents">
                                                <div className="flex items-center text-fg-muted">{resolution}</div>
                                                {IMAGE_QUALITIES.map((quality) => {
                                                    const key = `${resolution}|${quality.value}`;
                                                    return (
                                                        <InputNumber
                                                            key={key}
                                                            size="small"
                                                            min={0}
                                                            step={0.01}
                                                            precision={2}
                                                            className="w-full"
                                                            placeholder="继承"
                                                            value={pricingDraft[key] ?? null}
                                                            onChange={(value) => setPricingDraft((prev) => ({ ...prev, [key]: value }))}
                                                        />
                                                    );
                                                })}
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            </div>
                        ) : null}
                        {pricingTarget && supportsImagePrice(pricingTarget) ? (
                            <div className="flex flex-col gap-2">
                                <div className="text-sm font-medium text-fg">Midjourney 原生动作价（可选）</div>
                                <p className="text-xs text-fg-faint">
                                    仅 Midjourney 原生异步协议使用；留空时回退：标准生图/变体等用 1K|medium 档（未配置用基础价），--hd 用 2K|high 档，U1–U4 用 1K|low 档，高清放大用 2K|medium 档。
                                </p>
                                <div className="grid grid-cols-2 gap-x-4 gap-y-2">
                                    {MJ_NATIVE_PRICE_FIELDS.map(({ key, label }) => (
                                        <label key={key} className="flex items-center justify-between gap-2 text-sm">
                                            <span className="text-fg-muted">{label}</span>
                                            <InputNumber
                                                size="small"
                                                min={0}
                                                step={0.01}
                                                precision={2}
                                                className="w-32"
                                                placeholder="回退档位/基础价"
                                                value={pricingDraft[key] ?? null}
                                                onChange={(value) => setPricingDraft((prev) => ({ ...prev, [key]: value }))}
                                            />
                                        </label>
                                    ))}
                                </div>
                            </div>
                        ) : null}
                        {pricingTarget && supportsImagePrice(pricingTarget) ? (
                            <div className="flex items-center justify-between gap-4 rounded-md border border-line px-3 py-2.5">
                                <div className="flex min-w-0 flex-col gap-1">
                                    <div className="text-sm font-medium text-fg">MJ Fast 倍率</div>
                                    <div className="text-xs leading-5 text-fg-faint">
                                        用户切到 Fast 时，按当前 MJ 全部价格（基础价、档位价、HD、原生动作价）乘以该倍率；仅 Midjourney 原生协议生效，BYOK 不扣平台点。默认 2.00，范围 1.00–10.00。
                                    </div>
                                </div>
                                <InputNumber
                                    size="small"
                                    min={1}
                                    max={10}
                                    step={0.01}
                                    precision={2}
                                    addonAfter="倍"
                                    className="w-32 shrink-0"
                                    value={pricingFastMultiplier}
                                    onChange={(value) => setPricingFastMultiplier(value ?? null)}
                                />
                            </div>
                        ) : null}
                    </div>
                </Modal>
                <CandidateModal
                    open={Boolean(candidateTarget)}
                    userModelName={candidateTarget?.name || ""}
                    options={channelModels}
                    initialIds={(candidateTarget?.candidates || []).map((item) => item.channelModelId)}
                    saving={saving}
                    onClose={() => setCandidateTarget(null)}
                    onConfirm={(ids) => candidateTarget && void saveCandidates(candidateTarget, ids)}
                />
            </main>
        </AdminRequired>
    );
}

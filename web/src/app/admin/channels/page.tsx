"use client";

import { useEffect, useRef, useState, type PointerEvent as ReactPointerEvent } from "react";
import { App, Button, Dropdown, Form, Input, InputNumber, Modal, Select, Switch, Tag, Tooltip } from "antd";
import { KeyRound, ChevronDown, ChevronRight, Download, GripVertical, Pencil, Plus, RefreshCw, Star, Trash2, Upload } from "lucide-react";

import { AdminRequired } from "@/components/layout/admin-required";
import { CAPABILITY_OPTIONS, CapabilityPicker } from "@/app/admin/components/capability-picker";
import { InlineText } from "@/app/admin/components/inline-fields";
import { useConfigTransfer } from "@/hooks/use-config-transfer";
import { FetchModelsModal, type FetchedModelItem } from "./components/fetch-models-modal";
import { fetchRelayGroups } from "@/services/api/wallet";
import { useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { moveListItem, startPointerReorder } from "@/lib/pointer-reorder";

type ChannelModel = {
    id: string;
    credentialId: string;
    modelName: string;
    capabilities: string[];
    relayGroup: string;
    enabled: boolean;
    sortOrder: number;
};

type Credential = {
    id: string;
    channelId: string;
    name: string;
    apiFormat: string;
    apiFormatMode: string;
	imageResponseFormat: string;
	referenceImageRequestFormat: string;
	enabled: boolean;
    sortOrder: number;
    hasApiKey: boolean;
    models: ChannelModel[];
};

type Channel = {
    id: string;
    name: string;
    baseUrl: string;
    enabled: boolean;
    sortOrder: number;
    credentials: Credential[];
};

type ChannelForm = {
    id?: string;
    name: string;
    baseUrl: string;
    enabled: boolean;
    sortOrder: number;
};

type CredentialForm = {
    id?: string;
    channelId: string;
    name: string;
    apiKey?: string;
    apiFormat: string;
    apiFormatMode: string;
	imageResponseFormat: string;
	referenceImageRequestFormat: string;
	enabled: boolean;
    sortOrder: number;
};

type ModelForm = {
    id?: string;
    credentialId: string;
    modelName: string;
    capabilities: string[];
    relayGroup: string;
    enabled: boolean;
    sortOrder: number;
};

// 每个能力在全局配置里对应的默认模型字段。设为默认就是写这几个键。
const MODEL_KEY_BY_CAPABILITY: Record<string, keyof AiConfig> = {
    text: "textModel",
    image: "imageModel",
    video: "videoModel",
    audio: "audioModel",
    file: "fileModel",
};

const API_FORMAT_OPTIONS = [
    { value: "openai", label: "OpenAI 兼容" },
    { value: "gemini", label: "Gemini" },
    { value: "minimax", label: "MiniMax" },
    { value: "sd", label: "Stable Diffusion" },
    { value: "midjourney", label: "Midjourney" },
    { value: "midjourney_ii", label: "Midjourney II" },
    { value: "midjourney_native", label: "Midjourney 原生（AnyModelX）" },
    { value: "grok", label: "Grok 图像（比例+分辨率）" },
];

const capabilityLabel = (value: string) => CAPABILITY_OPTIONS.find((item) => item.value === value)?.label || value;

const formatApiFormat = (value: string) => API_FORMAT_OPTIONS.find((item) => item.value === value)?.label || value;

export default function AdminChannelsPage() {
    const { message, modal } = App.useApp();
    const [channels, setChannels] = useState<Channel[]>([]);
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [fetchingId, setFetchingId] = useState("");
    const [addingModels, setAddingModels] = useState(false);
    const [draggingChannelId, setDraggingChannelId] = useState("");
    // 渠道默认收缩；只在当前页面会话里记住已展开的渠道。
    const [expandedChannels, setExpandedChannels] = useState<Set<string>>(new Set());

    const [channelForm] = Form.useForm<ChannelForm>();
    const [credentialForm] = Form.useForm<CredentialForm>();
    const [modelForm] = Form.useForm<ModelForm>();
    const [channelOpen, setChannelOpen] = useState(false);
    const [credentialOpen, setCredentialOpen] = useState(false);
    const [modelOpen, setModelOpen] = useState(false);
    const [editingChannel, setEditingChannel] = useState<Channel | null>(null);
    const [editingCredential, setEditingCredential] = useState<{ credential: Credential | null; channelId: string } | null>(null);
    const [editingModel, setEditingModel] = useState<{ model: ChannelModel | null; credential: Credential } | null>(null);
    const [fetchModal, setFetchModal] = useState<{ credential: Credential; models: string[] } | null>(null);
    // 全站默认模型（新用户/访客继承），和「默认配置」页是同一份数据。
    const [globalDefaults, setGlobalDefaults] = useState<Partial<AiConfig>>({});
    // 后台配置「中转分组」用的 MOAI 分组名（公开 pricing 接口聚合）。
    const [relayGroups, setRelayGroups] = useState<string[]>([]);

    const config = useConfigStore((state) => state.config);
    const channelsRef = useRef(channels);
    channelsRef.current = channels;

    const load = async () => {
        setLoading(true);
        try {
            const payload = (await fetch("/go-api/admin/channels", { cache: "no-store" }).then((res) => res.json())) as {
                code: number;
                msg?: string;
                data?: { channels?: Channel[] };
            };
            if (payload.code !== 0) throw new Error(payload.msg || "加载失败");
            setChannels(payload.data?.channels || []);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "加载渠道失败");
        } finally {
            setLoading(false);
        }
    };

    const toggleChannel = (id: string) => {
        setExpandedChannels((prev) => {
            const next = new Set(prev);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const saveChannelOrder = async (channel: Channel, sortOrder: number) => {
        setChannels((prev) => prev.map((item) => (item.id === channel.id ? { ...item, sortOrder } : item)));
        try {
            const payload = (await fetch("/go-api/admin/channels", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ id: channel.id, name: channel.name, baseUrl: channel.baseUrl, enabled: channel.enabled, sortOrder }),
            }).then((res) => res.json())) as { code: number; msg?: string };
            if (payload.code !== 0) throw new Error(payload.msg || "保存排序失败");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存排序失败");
            await load();
        }
    };

    /** 拖动渠道卡片标题栏排序；折叠状态同样可用，按标题栏中点判断目标位置。 */
    const startChannelReorder = (channel: Channel, index: number, event: ReactPointerEvent) => {
        event.preventDefault();
        setDraggingChannelId(channel.id);
        startPointerReorder({
            index,
            selector: "[data-channel-sort-anchor]",
            onMove: (from, to) => setChannels((prev) => moveListItem(prev, from, to)),
            onEnd: async () => {
                setDraggingChannelId("");
                const latest = channelsRef.current;
                for (const [order, item] of latest.entries()) {
                    if (item.sortOrder === order) continue;
                    await saveChannelOrder(item, order);
                }
            },
        });
    };

    const loadDefaults = async () => {
        try {
            const payload = (await fetch("/api/admin/defaults", { cache: "no-store" }).then((res) => res.json())) as { code?: number; data?: { config?: Partial<AiConfig> } };
            if (payload.code === 0) setGlobalDefaults(payload.data?.config || {});
        } catch {
            // 读不到就按空处理，不影响渠道维护。
        }
    };

    useEffect(() => {
        void load();
        void loadDefaults();
        void fetchRelayGroups().then(setRelayGroups).catch(() => setRelayGroups([]));
    }, []);

    const transfer = useConfigTransfer({
        title: "渠道配置",
        exportPath: "/admin/config/channels/export",
        importPath: "/admin/config/channels/import",
        warning: "导入会按名称覆盖同名渠道、密钥和模型。文件里包含渠道 API Key 明文，请只用于自己的部署迁移，不要上传到公开仓库或发给他人。",
        onImported: () => load(),
    });

    const openChannel = (channel?: Channel) => {
        setEditingChannel(channel || null);
        channelForm.setFieldsValue(
            channel
                ? { id: channel.id, name: channel.name, baseUrl: channel.baseUrl, enabled: channel.enabled, sortOrder: channel.sortOrder }
                : { name: "", baseUrl: "", enabled: true, sortOrder: channels.length },
        );
        setChannelOpen(true);
    };

    const saveChannel = async () => {
        const values = await channelForm.validateFields();
        // id 没注册成 Form.Item，validateFields 取不到，编辑时必须从状态里补回来。
        setSaving(true);
        try {
            const payload = (await fetch("/go-api/admin/channels", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...values, id: editingChannel?.id }),
            }).then((res) => res.json())) as { code: number; msg?: string; data?: { id?: string } };
            if (payload.code !== 0) throw new Error(payload.msg || "保存失败");
            message.success(editingChannel ? "渠道已更新" : "渠道已添加");
            if (!editingChannel && payload.data?.id) setExpandedChannels((prev) => new Set(prev).add(payload.data!.id!));
            setChannelOpen(false);
            await load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
        } finally {
            setSaving(false);
        }
    };

    const removeChannel = (channel: Channel) => {
        modal.confirm({
            title: "删除渠道",
            content: `确定删除「${channel.name}」以及它下面的 ${channel.credentials.length} 把密钥和所有模型吗？`,
            okText: "删除",
            okButtonProps: { danger: true },
            cancelText: "取消",
            onOk: async () => {
                try {
                    const payload = (await fetch(`/go-api/admin/channels/${encodeURIComponent(channel.id)}`, { method: "DELETE" }).then((res) => res.json())) as { code: number; msg?: string };
                    if (payload.code !== 0) throw new Error(payload.msg || "删除失败");
                    message.success("渠道已删除");
                    await load();
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "删除失败");
                }
            },
        });
    };

    const openCredential = (channelId: string, credential?: Credential) => {
        setEditingCredential({ credential: credential || null, channelId });
        credentialForm.setFieldsValue(
            credential
                ? {
                      id: credential.id,
                      channelId: credential.channelId,
                      name: credential.name,
                      apiKey: "",
                      apiFormat: credential.apiFormat,
                      apiFormatMode: credential.apiFormatMode,
					imageResponseFormat: credential.imageResponseFormat || "",
					referenceImageRequestFormat: credential.referenceImageRequestFormat,
					enabled: credential.enabled,
                      sortOrder: credential.sortOrder,
                  }
                : {
                      channelId,
                      name: "",
                      apiKey: "",
                      apiFormat: "openai",
                      apiFormatMode: "auto",
					imageResponseFormat: "",
					referenceImageRequestFormat: "url",
					enabled: true,
                      sortOrder: 0,
                  },
        );
        setCredentialOpen(true);
    };

    const saveCredential = async () => {
        const values = await credentialForm.validateFields();
        // id / channelId 不在表单项里，必须从当前编辑状态补，否则会被当成新建、或报「必须归属某个渠道」。
        setSaving(true);
        try {
            const payload = (await fetch("/go-api/admin/channels/credentials", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...values, imageResponseFormat: values.imageResponseFormat || "", id: editingCredential?.credential?.id, channelId: editingCredential?.credential?.channelId || editingCredential?.channelId }),
            }).then((res) => res.json())) as { code: number; msg?: string };
            if (payload.code !== 0) throw new Error(payload.msg || "保存失败");
            message.success(editingCredential?.credential ? "密钥已更新" : "密钥已添加");
            const targetChannelId = editingCredential?.credential?.channelId || editingCredential?.channelId;
            if (targetChannelId) setExpandedChannels((prev) => new Set(prev).add(targetChannelId));
            setCredentialOpen(false);
            await load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
        } finally {
            setSaving(false);
        }
    };

    const removeCredential = (credential: Credential) => {
        modal.confirm({
            title: "删除密钥",
            content: `确定删除「${credential.name}」以及它下面的 ${credential.models.length} 个模型吗？`,
            okText: "删除",
            okButtonProps: { danger: true },
            cancelText: "取消",
            onOk: async () => {
                try {
                    const payload = (await fetch(`/go-api/admin/channels/credentials/${encodeURIComponent(credential.id)}`, { method: "DELETE" }).then((res) => res.json())) as { code: number; msg?: string };
                    if (payload.code !== 0) throw new Error(payload.msg || "删除失败");
                    message.success("密钥已删除");
                    await load();
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "删除失败");
                }
            },
        });
    };

    const toggleCredential = async (credential: Credential, enabled: boolean) => {
        try {
            const payload = (await fetch("/go-api/admin/channels/credentials", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
				body: JSON.stringify({ id: credential.id, channelId: credential.channelId, name: credential.name, apiFormat: credential.apiFormat, apiFormatMode: credential.apiFormatMode, imageResponseFormat: credential.imageResponseFormat, referenceImageRequestFormat: credential.referenceImageRequestFormat, enabled, sortOrder: credential.sortOrder }),
            }).then((res) => res.json())) as { code: number; msg?: string };
            if (payload.code !== 0) throw new Error(payload.msg || "保存失败");
            await load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
        }
    };

    // 用这把密钥去上游拉一次模型列表，添加模型时就能直接选。
    const fetchModels = async (credential: Credential) => {
        setFetchingId(credential.id);
        try {
            const payload = (await fetch(`/go-api/admin/channels/credentials/${encodeURIComponent(credential.id)}/models/fetch`, { method: "POST" }).then((res) => res.json())) as {
                code: number;
                msg?: string;
                data?: { models?: string[] };
            };
            if (payload.code !== 0) throw new Error(payload.msg || "拉取失败");
            const models = payload.data?.models || [];
            if (!models.length) {
                message.warning("上游没有返回模型");
                return;
            }
            setFetchModal({ credential, models });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "拉取模型失败");
        } finally {
            setFetchingId("");
        }
    };

    const addFetchedModels = async (items: FetchedModelItem[]) => {
        if (!fetchModal) return;
        const credential = fetchModal.credential;
        setAddingModels(true);
        let added = 0;
        try {
            for (const [index, item] of items.entries()) {
                const payload = (await fetch("/go-api/admin/channels/models", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        credentialId: credential.id,
                        modelName: item.name,
                        displayName: "",
                        capabilities: item.capabilities,
                        enabled: true,
                        sortOrder: credential.models.length + index,
                    }),
                }).then((res) => res.json())) as { code: number; msg?: string };
                if (payload.code !== 0) throw new Error(`${item.name}：${payload.msg || "保存失败"}`);
                added += 1;
            }
            message.success(`已添加 ${added} 个模型`);
            setFetchModal(null);
        } catch (error) {
            message.error(error instanceof Error ? `${error.message}（已成功 ${added} 个）` : "批量添加失败");
        } finally {
            setAddingModels(false);
            await load();
        }
    };

    const openModel = (credential: Credential, model?: ChannelModel) => {
        setEditingModel({ model: model || null, credential });
        modelForm.setFieldsValue(
            model
                ? { id: model.id, credentialId: credential.id, modelName: model.modelName, capabilities: model.capabilities, relayGroup: model.relayGroup, enabled: model.enabled, sortOrder: model.sortOrder }
                : { credentialId: credential.id, modelName: "", capabilities: ["image"], relayGroup: "", enabled: true, sortOrder: credential.models.length },
        );
        setModelOpen(true);
    };

    const saveModel = async () => {
        const values = await modelForm.validateFields();
        // id / credentialId 不在表单项里，必须从当前编辑状态补。
        setSaving(true);
        try {
            const payload = (await fetch("/go-api/admin/channels/models", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...values, id: editingModel?.model?.id, credentialId: editingModel?.credential.id }),
            }).then((res) => res.json())) as { code: number; msg?: string };
            if (payload.code !== 0) throw new Error(payload.msg || "保存失败");
            message.success(editingModel?.model ? "模型已更新" : "模型已添加");
            setModelOpen(false);
            await load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
        } finally {
            setSaving(false);
        }
    };

    const removeModel = async (model: ChannelModel) => {
        try {
            const payload = (await fetch(`/go-api/admin/channels/models/${encodeURIComponent(model.id)}`, { method: "DELETE" }).then((res) => res.json())) as { code: number; msg?: string };
            if (payload.code !== 0) throw new Error(payload.msg || "删除失败");
            message.success("模型已删除");
            await load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "删除失败");
        }
    };

    // 行内改字段：先本地乐观更新，再整行落库。
    const updateModel = async (credential: Credential, model: ChannelModel, patch: Partial<ChannelModel>) => {
        const next = { ...model, ...patch };
        setChannels((prev) =>
            prev.map((channel) => ({
                ...channel,
                credentials: channel.credentials.map((item) =>
                    item.id === credential.id ? { ...item, models: item.models.map((row) => (row.id === model.id ? next : row)) } : item,
                ),
            })),
        );
        if (model.id.startsWith("draft-")) return;
        try {
            const payload = (await fetch("/go-api/admin/channels/models", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    id: next.id,
                    credentialId: credential.id,
                    modelName: next.modelName,
                    displayName: "",
                    capabilities: next.capabilities,
                    relayGroup: next.relayGroup || "",
                    enabled: next.enabled,
                    sortOrder: next.sortOrder,
                }),
            }).then((res) => res.json())) as { code: number; msg?: string };
            if (payload.code !== 0) throw new Error(payload.msg || "保存失败");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
            await load();
        }
    };

    // 当前模型是不是某个能力的默认模型（默认值存的是「密钥ID::模型名」）。
    const defaultCapabilitiesOf = (credential: Credential, model: ChannelModel) =>
        Object.entries(MODEL_KEY_BY_CAPABILITY)
            .filter(([, configKey]) => String(globalDefaults[configKey] || "") === `${credential.id}::${model.modelName}`)
            .map(([capability]) => capability);
    /*
     * 把某个模型设成某能力的「全站默认」（新用户/访客继承），再点一次取消。
     * 写的是 /api/admin/defaults，和「默认配置」页同一份数据；不碰管理员个人偏好。
     */
    const setDefaultModel = async (credential: Credential, model: ChannelModel, capability: string) => {
        const key = MODEL_KEY_BY_CAPABILITY[capability];
        if (!key) return;
        const value = `${credential.id}::${model.modelName}`;
        const nextValue = String(globalDefaults[key] || "") === value ? "" : value;
        try {
            const response = await fetch("/api/admin/defaults", {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ config: { ...globalDefaults, ...config, [key]: nextValue } }),
            });
            const payload = (await response.json()) as { code?: number; msg?: string; data?: { config?: Partial<AiConfig> } };
            if (!response.ok || payload.code !== 0) throw new Error(payload.msg || "保存失败");
            setGlobalDefaults(payload.data?.config || { ...globalDefaults, [key]: nextValue });
            message.success(nextValue ? `已设为${capabilityLabel(capability)}默认模型（新用户/访客生效）` : `已取消${capabilityLabel(capability)}默认`);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "设置默认模型失败");
        }
    };

    const isDefault = (credential: Credential, model: ChannelModel, capability: string) => {
        const key = MODEL_KEY_BY_CAPABILITY[capability];
        return Boolean(key) && String(globalDefaults[key] || "") === `${credential.id}::${model.modelName}`;
    };

    return (
        <AdminRequired>
            <main className="h-full overflow-auto bg-background text-fg">
                <div className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-6 py-10">
                    <div className="flex flex-wrap items-end justify-between gap-3">
                        <div>
                            <h1 className="text-lg font-semibold text-fg">渠道管理</h1>
                            <p className="mt-1 max-w-3xl text-sm text-fg-muted">
                                一个渠道是一个上游地址，下面可以加多把密钥；每把密钥单独配协议，并各自拉取/维护模型。用户模型按密钥里的模型顺序做失败切换；模型行的「默认」写入全站默认（新用户/访客继承）。「中转分组」用于用户绑定 MOAI 后的 BYOK 路由。渠道只负责上游接入，点数统一在「用户模型」里配置。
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
                            <Button type="primary" icon={<Plus className="size-4" />} onClick={() => openChannel()}>
                                添加渠道
                            </Button>
                        </div>
                    </div>

                    {loading && !channels.length ? <div className="py-16 text-center text-sm text-fg-muted">加载中…</div> : null}
                    {!loading && !channels.length ? <div className="rounded-xl border border-dashed border-line py-16 text-center text-sm text-fg-faint">还没有渠道，先添加一个</div> : null}

                    {channels.map((channel) => {
                        const expanded = expandedChannels.has(channel.id);
                        const modelCount = channel.credentials.reduce((sum, credential) => sum + credential.models.length, 0);
                        return (
                        <div key={channel.id} data-channel-card={channel.id} className={`rounded-xl border border-line bg-surface ${draggingChannelId === channel.id ? "opacity-60" : ""}`}>
                            <div data-channel-sort-anchor={channel.id} className={`flex flex-wrap items-center justify-between gap-3 px-4 py-3 ${expanded ? "border-b border-line" : ""}`}>
                                <div className="flex min-w-0 items-center gap-2">
                                    <button
                                        type="button"
                                        aria-label={expanded ? "收起渠道" : "展开渠道"}
                                        aria-expanded={expanded}
                                        onClick={() => toggleChannel(channel.id)}
                                        className="shrink-0 rounded p-1 transition hover:bg-surface-hover"
                                    >
                                        {expanded ? <ChevronDown className="size-4 text-fg-muted" /> : <ChevronRight className="size-4 text-fg-muted" />}
                                    </button>
                                    <button
                                        type="button"
                                        aria-label="拖动排序渠道"
                                        title="拖动排序渠道"
                                        onPointerDown={(event) => startChannelReorder(channel, channels.findIndex((item) => item.id === channel.id), event)}
                                        className="shrink-0 cursor-grab touch-none rounded p-1 transition hover:bg-surface-hover active:cursor-grabbing"
                                    >
                                        <GripVertical className="size-4 text-fg-faint" />
                                    </button>
                                    <div className="min-w-0">
                                    <div className="flex items-center gap-2">
                                        <span className="truncate text-sm font-semibold text-fg">{channel.name}</span>
                                        {!channel.enabled ? <Tag color="default">已停用</Tag> : null}
                                    </div>
                                    <div className="mt-0.5 truncate text-xs text-fg-muted">{channel.baseUrl}</div>
                                    </div>
                                    <span className="shrink-0 whitespace-nowrap text-xs text-fg-faint">
                                        {channel.credentials.length} 把密钥 · {modelCount} 个模型
                                    </span>
                                </div>
                                <div className="flex items-center gap-2">
                                    <Button size="small" icon={<Plus className="size-3.5" />} onClick={() => openCredential(channel.id)}>
                                        添加密钥
                                    </Button>
                                    <Tooltip title="编辑渠道">
                                        <Button size="small" type="text" icon={<Pencil className="size-3.5" />} onClick={() => openChannel(channel)} />
                                    </Tooltip>
                                    <Tooltip title="删除渠道">
                                        <Button size="small" type="text" danger icon={<Trash2 className="size-3.5" />} onClick={() => removeChannel(channel)} />
                                    </Tooltip>
                                </div>
                            </div>

                            {expanded ? <div className="flex flex-col gap-4 p-4">
                                {channel.credentials.length ? (
                                    channel.credentials.map((credential) => (
                                        <div key={credential.id} className="rounded-lg border border-line bg-background">
                                            <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-3 py-2">
                                                <div className="flex min-w-0 items-center gap-2">
                                                    <KeyRound className="size-3.5 shrink-0 text-fg-muted" />
                                                    <span className="truncate text-sm font-medium text-fg">{credential.name}</span>
                                                    <Tag color="blue">{formatApiFormat(credential.apiFormat)}</Tag>
                                                    {credential.hasApiKey ? <Tag color="green">已配置密钥</Tag> : <Tag color="red">缺少密钥</Tag>}
                                                    {!credential.enabled ? <Tag>已停用</Tag> : null}
                                                </div>
                                                <div className="flex flex-wrap items-center gap-1">
                                                    <Tooltip title="启用/停用这把密钥">
                                                        <Switch size="small" checked={credential.enabled} onChange={(checked) => void toggleCredential(credential, checked)} />
                                                    </Tooltip>
                                                    <Button size="small" icon={<RefreshCw className={fetchingId === credential.id ? "size-3.5 animate-spin" : "size-3.5"} />} loading={fetchingId === credential.id} onClick={() => void fetchModels(credential)}>
                                                        拉取模型
                                                    </Button>
                                                    <Button size="small" icon={<Plus className="size-3.5" />} onClick={() => openModel(credential)}>
                                                        添加模型
                                                    </Button>
                                                    <Tooltip title="编辑密钥">
                                                        <Button size="small" type="text" icon={<Pencil className="size-3.5" />} onClick={() => openCredential(credential.channelId, credential)} />
                                                    </Tooltip>
                                                    <Tooltip title="删除密钥">
                                                        <Button size="small" type="text" danger icon={<Trash2 className="size-3.5" />} onClick={() => removeCredential(credential)} />
                                                    </Tooltip>
                                                </div>
                                            </div>

                                            <div className="divide-y divide-line">
                                                {credential.models.length ? (
                                                    <div className="flex items-center gap-2 bg-subtle/60 px-3 py-1 text-[11px] text-fg-faint">
                                                        <span className="min-w-0 flex-1">模型名</span>
                                                        <span className="w-[238px] shrink-0">能力</span>
                                                        <span className="w-[148px] shrink-0">中转分组</span>
                                                        <span className="w-[64px] shrink-0 text-center">启用</span>
                                                        <span className="w-[72px] shrink-0 text-center">默认</span>
                                                        <span className="w-[104px] shrink-0 text-right">操作</span>
                                                    </div>
                                                ) : null}
                                                {credential.models.length ? (
                                                    credential.models.map((model) => {
                                                        const defaults = defaultCapabilitiesOf(credential, model);
                                                        return (
                                                            <div key={model.id} className="flex items-center gap-2 px-3 py-1.5">
                                                                <div className="min-w-0 flex-1">
                                                                    <InlineText
                                                                        value={model.modelName}
                                                                        required
                                                                        placeholder="模型名（请求上游用）"
                                                                        onInvalid={() => message.error("模型名称必填")}
                                                                        onCommit={(next) => {
                                                                            if (!next) return;
                                                                            void updateModel(credential, model, { modelName: next });
                                                                        }}
                                                                    />
                                                                </div>
                                                                <div className="w-[238px] shrink-0">
                                                                    <CapabilityPicker
                                                                        value={model.capabilities}
                                                                        onChange={(next) => {
                                                                            if (!next.length) {
                                                                                message.warning("至少要保留一个能力");
                                                                                return;
                                                                            }
                                                                            void updateModel(credential, model, { capabilities: next });
                                                                        }}
                                                                    />
                                                                </div>
                                                                <div className="w-[148px] shrink-0">
                                                                    <Select
                                                                        size="small"
                                                                        className="w-full"
                                                                        allowClear
                                                                        placeholder="自动选组"
                                                                        value={model.relayGroup || undefined}
                                                                        options={relayGroups.map((group) => ({ value: group, label: group }))}
                                                                        onChange={(value) => void updateModel(credential, model, { relayGroup: value || "" })}
                                                                    />
                                                                </div>

                                                                <div className="flex w-[64px] shrink-0 items-center justify-center">
                                                                    <Switch size="small" checked={model.enabled} onChange={(checked) => void updateModel(credential, model, { enabled: checked })} />
                                                                </div>
                                                                <div className="flex w-[72px] shrink-0 items-center justify-center">
                                                                    {defaults.length ? (
                                                                        <Tooltip title={`当前默认：${defaults.map(capabilityLabel).join(" / ")}`}>
                                                                            <Tag color="gold" className="m-0 text-[11px]">
                                                                                默认
                                                                            </Tag>
                                                                        </Tooltip>
                                                                    ) : null}
                                                                </div>
                                                                <div className="flex w-[104px] shrink-0 items-center justify-end gap-0.5">
                                                                    {model.capabilities.length === 1 ? (
                                                                        <Button
                                                                            size="small"
                                                                            type="text"
                                                                            aria-label="设置默认模型"
                                                                            icon={<Star className={defaults.length ? "size-3.5 text-amber-500" : "size-3.5"} />}
                                                                            onClick={() => void setDefaultModel(credential, model, model.capabilities[0])}
                                                                        />
                                                                    ) : (
                                                                        <Dropdown
                                                                            trigger={["click"]}
                                                                            menu={{
                                                                                items: model.capabilities.map((capability) => ({
                                                                                    key: capability,
                                                                                    label: `${isDefault(credential, model, capability) ? "取消" : "设为"}${capabilityLabel(capability)}默认`,
                                                                                })),
                                                                                onClick: ({ key }) => void setDefaultModel(credential, model, key),
                                                                            }}
                                                                        >
                                                                            <Button
                                                                                size="small"
                                                                                type="text"
                                                                                aria-label="设置默认模型"
                                                                                icon={<Star className={defaults.length ? "size-3.5 text-amber-500" : "size-3.5"} />}
                                                                            />
                                                                        </Dropdown>
                                                                    )}
                                                                    <Tooltip title="编辑排序/完整信息">
                                                                        <Button size="small" type="text" icon={<Pencil className="size-3.5" />} onClick={() => openModel(credential, model)} />
                                                                    </Tooltip>
                                                                    <Tooltip title="删除模型">
                                                                        <Button size="small" type="text" danger icon={<Trash2 className="size-3.5" />} onClick={() => void removeModel(model)} />
                                                                    </Tooltip>
                                                                </div>
                                                            </div>
                                                        );
                                                    })
                                                ) : (
                                                    <div className="px-3 py-4 text-xs text-fg-faint">这把密钥下还没有模型，点「拉取模型」或「添加模型」</div>
                                                )}
                                            </div>
                                        </div>
                                    ))
                                ) : (
                                    <div className="rounded-lg border border-dashed border-line px-3 py-6 text-center text-xs text-fg-faint">还没有密钥，先给这个渠道添加一把</div>
                                )}
                            </div> : null}
                        </div>
                        );
                    })}
                </div>

                <Modal open={channelOpen} title={editingChannel ? "编辑渠道" : "添加渠道"} onCancel={() => setChannelOpen(false)} onOk={() => void saveChannel()} okText="保存" cancelText="取消" confirmLoading={saving} destroyOnHidden>
                    <Form form={channelForm} layout="vertical" className="mt-3">
                        <Form.Item name="name" label="渠道名称" rules={[{ required: true, message: "请填写渠道名称" }]}>
                            <Input placeholder="例如：MOAI 聚合" />
                        </Form.Item>
                        <Form.Item name="baseUrl" label="Base URL" rules={[{ required: true, message: "请填写 Base URL" }]} extra="同一个渠道下的所有密钥共用这个地址">
                            <Input placeholder="https://api.example.com" />
                        </Form.Item>
                        <div className="grid grid-cols-2 gap-3">
                            <Form.Item name="sortOrder" label="排序">
                                <InputNumber min={0} max={9999} className="w-full" />
                            </Form.Item>
                            <Form.Item name="enabled" label="启用" valuePropName="checked">
                                <Switch />
                            </Form.Item>
                        </div>
                    </Form>
                </Modal>

                <Modal open={credentialOpen} title={editingCredential?.credential ? "编辑密钥" : "添加密钥"} onCancel={() => setCredentialOpen(false)} onOk={() => void saveCredential()} okText="保存" cancelText="取消" confirmLoading={saving} destroyOnHidden>
                    <Form form={credentialForm} layout="vertical" className="mt-3">
                        <Form.Item name="name" label="密钥名称" extra="一个渠道下多把密钥时用来区分，例如「主账号」「备用账号」">
                            <Input placeholder="默认密钥" />
                        </Form.Item>
                        <Form.Item name="apiKey" label="API Key" extra={editingCredential?.credential?.hasApiKey ? "留空表示保持原密钥不变" : "首次添加必须填写"}>
                            <Input.Password placeholder={editingCredential?.credential?.hasApiKey ? "••••••（留空不修改）" : "填写上游密钥"} autoComplete="new-password" />
                        </Form.Item>
                        <div className="grid grid-cols-2 gap-3">
                            <Form.Item name="apiFormat" label="接口协议">
                                <Select
                                    options={API_FORMAT_OPTIONS}
                                    onChange={(value) => {
                                        // Midjourney II / 原生协议与旧 midjourney 的模型名重名，Grok 图像也不能按模型名猜成 OpenAI，必须手动指定协议。
                                        if (value === "midjourney_ii" || value === "midjourney_native" || value === "grok") credentialForm.setFieldValue("apiFormatMode", "manual");
                                    }}
                                />
                            </Form.Item>
                            <Form.Item name="apiFormatMode" label="协议选择方式">
                                <Select
                                    options={[
                                        { value: "auto", label: "自动" },
                                        { value: "manual", label: "手动指定" },
                                    ]}
                                />
                            </Form.Item>
                            <Form.Item name="imageResponseFormat" label="图片返回格式" extra="不指定时请求不传 response_format 参数；Grok 协议固定使用 URL，不受此项影响。">
                                <Select
                                    options={[
                                        { value: "", label: "不指定" },
                                        { value: "url", label: "URL" },
                                        { value: "b64_json", label: "Base64" },
                                    ]}
                                    placeholder="不指定"
                                />
                            </Form.Item>
                            <Form.Item name="referenceImageRequestFormat" label="参考图传参方式">
                                <Select
                                    options={[
                                        { value: "url", label: "URL" },
                                        { value: "form-data", label: "FormData" },
                                    ]}
                                />
                            </Form.Item>
                            <Form.Item name="sortOrder" label="排序">
                                <InputNumber min={0} max={9999} className="w-full" />
                            </Form.Item>
                            <Form.Item name="enabled" label="启用" valuePropName="checked">
                                <Switch />
                            </Form.Item>
                        </div>
                    </Form>
                </Modal>

                <Modal open={modelOpen} title={editingModel?.model ? "编辑模型" : "添加模型"} onCancel={() => setModelOpen(false)} onOk={() => void saveModel()} okText="保存" cancelText="取消" confirmLoading={saving} destroyOnHidden>
                    <Form form={modelForm} layout="vertical" className="mt-3">
                        <Form.Item name="modelName" label="模型名（请求上游用）" rules={[{ required: true, message: "请填写模型名" }]}>
                            <Input placeholder="例如：gpt-image-2" />
                        </Form.Item>
                        <Form.Item name="capabilities" label="能力" rules={[{ required: true, message: "至少选择一个能力" }]}>
                            <Select mode="multiple" options={CAPABILITY_OPTIONS.map((item) => ({ value: item.value, label: item.label }))} />
                        </Form.Item>
                        <Form.Item name="relayGroup" label="中转分组（MOAI）" extra="留空 = 用户绑定了 MOAI 时按价格自动选组；指定后失败不换组">
                            <Select allowClear showSearch placeholder="自动选组" options={relayGroups.map((group) => ({ value: group, label: group }))} />
                        </Form.Item>
                        <Form.Item name="sortOrder" label="排序">
                            <InputNumber min={0} max={9999} className="w-full" />
                        </Form.Item>
                        <Form.Item name="enabled" label="启用" valuePropName="checked">
                            <Switch />
                        </Form.Item>
                    </Form>
                </Modal>

                <FetchModelsModal
                    open={Boolean(fetchModal)}
                    channelName={fetchModal ? `${fetchModal.credential.name}` : ""}
                    models={fetchModal?.models || []}
                    existingNames={(fetchModal?.credential.models || []).map((item) => item.modelName)}
                    adding={addingModels}
                    onClose={() => setFetchModal(null)}
                    onConfirm={(items) => void addFetchedModels(items)}
                />
            </main>
        </AdminRequired>
    );
}

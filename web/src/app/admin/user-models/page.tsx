"use client";

import { useEffect, useMemo, useState } from "react";
import { App, Button, Switch, Table } from "antd";
import type { ColumnsType } from "antd/es/table";
import { Plus, Trash2 } from "lucide-react";

import { AdminRequired } from "@/components/layout/admin-required";
import { CapabilityPicker } from "@/app/admin/components/capability-picker";
import { InlineNumber, InlineText } from "@/app/admin/components/inline-fields";
import { CandidateModal, type ChannelModelOption } from "./components/candidate-modal";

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

type ChannelRaw = { id: string; name: string; enabled: boolean; models: ChannelModelRaw[] };

const isDraft = (item: { id: string }) => item.id.startsWith("draft-");

export default function AdminUserModelsPage() {
    const { message } = App.useApp();
    const [groups, setGroups] = useState<Group[]>([]);
    const [channelModels, setChannelModels] = useState<ChannelModelOption[]>([]);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    const [candidateTarget, setCandidateTarget] = useState<UserModel | null>(null);

    const load = async () => {
        setLoading(true);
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
                        (channel.models || []).map((model) => ({
                            id: model.id,
                            channelId: channel.id,
                            channelName: channel.name,
                            modelName: model.modelName,
                            capabilities: model.capabilities || [],
                            enabled: channel.enabled && model.enabled,
                        })),
                    ),
                );
            }
        } catch (error) {
            message.error(error instanceof Error ? error.message : "加载失败");
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        void load();
    }, []);

    const channelModelNames = useMemo(() => new Map(channelModels.map((item) => [item.id, item])), [channelModels]);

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
            await load();
        }
    };

    const addGroup = () => {
        const draft: Group = { id: `draft-${Date.now().toString(36)}`, name: "", sortOrder: groups.length, enabled: true, models: [] };
        setGroups((prev) => [...prev, draft]);
    };

    const createGroup = async (group: Group) => {
        const name = group.name.trim();
        if (!name) {
            message.error("分组名称必填");
            return;
        }
        try {
            await post("/go-api/admin/user-model-groups", { name, sortOrder: group.sortOrder, enabled: true });
            message.success("分组已创建");
            await load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "创建失败");
        }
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
            await load();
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
            sortOrder: next.sortOrder,
            enabled: next.enabled,
        }).catch(async (error) => {
            message.error(error instanceof Error ? error.message : "保存失败");
            await load();
        });
    };

    const addModelDraft = (group: Group) => {
        const draft: UserModel = {
            id: `draft-${Date.now().toString(36)}`,
            groupId: group.id,
            name: "",
            capabilities: ["image"],
            creditCost: 0,
            sortOrder: group.models.length,
            enabled: true,
            candidates: [],
        };
        setGroups((prev) => prev.map((item) => (item.id === group.id ? { ...item, models: [...item.models, draft] } : item)));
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
                sortOrder: model.sortOrder,
                enabled: model.enabled,
            });
            message.success(`已创建 ${name}`);
            await load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "创建失败");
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
            await load();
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
            await load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
        } finally {
            setSaving(false);
        }
    };

    const modelColumns: ColumnsType<UserModel> = [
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
            render: (values: string[], row) => {
                const group = groups.find((item) => item.id === row.groupId);
                return (
                    <CapabilityPicker
                        value={values || []}
                        onChange={(next) => {
                            if (!next.length) {
                                message.warning("至少要保留一个能力");
                                return;
                            }
                            if (group) updateGroupModel(group, row, { capabilities: next });
                        }}
                    />
                );
            },
        },
        {
            title: "点数",
            dataIndex: "creditCost",
            width: 80,
            render: (value: number, row) => {
                const group = groups.find((item) => item.id === row.groupId);
                return <InlineNumber value={value} min={0} onCommit={(next) => group && updateGroupModel(group, row, { creditCost: next })} />;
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
                    <div className="flex items-center justify-between">
                        <div>
                            <h1 className="text-lg font-semibold text-fg">用户模型</h1>
                            <p className="mt-1 text-sm text-fg-muted">
                                用户看到的模型分组。每个模型可以绑定多个渠道模型，按顺序依次尝试，前面的失败自动换下一个。
                            </p>
                        </div>
                        <Button type="primary" icon={<Plus className="size-4" />} onClick={addGroup}>
                            新建分组
                        </Button>
                    </div>

                    {loading ? (
                        <div className="py-16 text-center text-sm text-fg-faint">加载中…</div>
                    ) : groups.length ? (
                        groups.map((group) => (
                            <div key={group.id} className="rounded-xl border border-line bg-surface">
                                <div className="flex items-center gap-3 border-b border-line px-4 py-3">
                                    <div className="min-w-0 flex-1">
                                        <InlineText
                                            value={group.name}
                                            required
                                            placeholder="分组名称，例如 低质量模型"
                                            onInvalid={() => message.error("分组名称必填")}
                                            onCommit={(next) => {
                                                if (!next) return;
                                                if (isDraft(group)) {
                                                    saveGroup(group, { name: next });
                                                    void createGroup({ ...group, name: next });
                                                    return;
                                                }
                                                void saveGroup(group, { name: next });
                                            }}
                                        />
                                    </div>
                                    <span className="text-xs text-fg-faint">排序</span>
                                    <div className="w-16">
                                        <InlineNumber value={group.sortOrder} min={0} onCommit={(next) => void saveGroup(group, { sortOrder: next })} />
                                    </div>
                                    <Switch size="small" checked={group.enabled} onChange={(next) => void saveGroup(group, { enabled: next })} />
                                    <Button size="small" onClick={() => addModelDraft(group)}>
                                        加模型
                                    </Button>
                                    <Button type="text" size="small" danger icon={<Trash2 className="size-3.5" />} onClick={() => void removeGroup(group)} />
                                </div>
                                <div className="p-3">
                                    {group.models.length ? (
                                        <Table<UserModel>
                                            rowKey="id"
                                            size="small"
                                            dataSource={group.models}
                                            columns={modelColumns}
                                            pagination={false}
                                            scroll={{ x: 820 }}
                                        />
                                    ) : (
                                        <div className="px-2 py-4 text-center text-xs text-fg-faint">这个分组还没有模型</div>
                                    )}
                                </div>
                            </div>
                        ))
                    ) : (
                        <div className="rounded-xl border border-line bg-surface px-6 py-16 text-center text-sm text-fg-faint">
                            还没有用户模型分组，先点右上角「新建分组」。
                        </div>
                    )}
                </div>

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

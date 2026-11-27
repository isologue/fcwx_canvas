"use client";

import { useEffect, useState } from "react";
import { App, AutoComplete, Button, Dropdown, Form, Input, InputNumber, Modal, Select, Space, Switch, Table, Tag, Tooltip } from "antd";
import type { ColumnsType } from "antd/es/table";
import { Pencil, Plus, RefreshCw, Star, Trash2 } from "lucide-react";

import { AdminRequired } from "@/components/layout/admin-required";
import { CAPABILITY_OPTIONS, CapabilityPicker } from "./components/capability-picker";
import { FetchModelsModal, type FetchedModelItem } from "./components/fetch-models-modal";
import { InlineNumber, InlineText } from "./components/inline-fields";
import { useConfigStore, type AiConfig } from "@/stores/use-config-store";

type ChannelModel = {
    id: string;
    channelId: string;
    modelName: string;
    displayName: string;
    capabilities: string[];
    creditCost: number;
    enabled: boolean;
    sortOrder: number;
};

type Channel = {
    id: string;
    name: string;
    baseUrl: string;
    apiFormat: string;
    apiFormatMode: string;
    imageResponseFormat: string;
    referenceImageRequestFormat: string;
    enabled: boolean;
    sortOrder: number;
    hasApiKey: boolean;
    models: ChannelModel[];
};

type ChannelForm = {
    id?: string;
    name: string;
    baseUrl: string;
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
    channelId: string;
    modelName: string;
    displayName?: string;
    capabilities: string[];
    creditCost: number;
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
];

export default function AdminChannelsPage() {
    const { message } = App.useApp();
    const [channelForm] = Form.useForm<ChannelForm>();
    const [modelForm] = Form.useForm<ModelForm>();
    const [channels, setChannels] = useState<Channel[]>([]);
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [channelOpen, setChannelOpen] = useState(false);
    const [modelOpen, setModelOpen] = useState(false);
    const [editingChannel, setEditingChannel] = useState<Channel | null>(null);
    const [modelChannelId, setModelChannelId] = useState("");
    // 拉取到的上游模型名，按渠道缓存，添加模型时作为下拉候选。
    const [fetchedModels, setFetchedModels] = useState<Record<string, string[]>>({});
    const [fetchingId, setFetchingId] = useState("");
    // 拉取结果弹窗：选模型 + 逐个点能力，批量添加。
    const [fetchModal, setFetchModal] = useState<{ channel: Channel; models: string[] } | null>(null);
    const [addingModels, setAddingModels] = useState(false);
    const config = useConfigStore((state) => state.config);
    const replaceSharedConfig = useConfigStore((state) => state.replaceSharedConfig);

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

    useEffect(() => {
        void load();
    }, []);

    const openChannel = (channel?: Channel) => {
        setEditingChannel(channel || null);
        channelForm.setFieldsValue(
            channel
                ? { ...channel, apiKey: "" }
                : {
                      name: "",
                      baseUrl: "",
                      apiKey: "",
                      apiFormat: "openai",
                      apiFormatMode: "auto",
                      imageResponseFormat: "url",
                      referenceImageRequestFormat: "json",
                      enabled: true,
                      sortOrder: channels.length,
                  },
        );
        setChannelOpen(true);
    };

    const submitChannel = async () => {
        const values = await channelForm.validateFields();
        setSaving(true);
        try {
            const payload = (await fetch("/go-api/admin/channels", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...values, id: editingChannel?.id || "" }),
            }).then((res) => res.json())) as { code: number; msg?: string };
            if (payload.code !== 0) throw new Error(payload.msg || "保存失败");
            message.success("渠道已保存");
            setChannelOpen(false);
            await load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
        } finally {
            setSaving(false);
        }
    };

    const deleteChannel = async (channel: Channel) => {
        try {
            const payload = (await fetch(`/go-api/admin/channels/${encodeURIComponent(channel.id)}`, { method: "DELETE" }).then((res) => res.json())) as {
                code: number;
                msg?: string;
            };
            if (payload.code !== 0) throw new Error(payload.msg || "删除失败");
            message.success("渠道已删除");
            await load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "删除失败");
        }
    };

    // 用渠道自己的密钥去上游拉一次模型列表，添加模型时就能直接选。
    const fetchModels = async (channel: Channel) => {
        setFetchingId(channel.id);
        try {
            const payload = (await fetch(`/go-api/admin/channels/${channel.id}/models/fetch`, { method: "POST" }).then((res) => res.json())) as {
                code: number;
                msg?: string;
                data?: { models?: string[] };
            };
            if (payload.code !== 0) throw new Error(payload.msg || "拉取失败");
            const models = payload.data?.models || [];
            setFetchedModels((prev) => ({ ...prev, [channel.id]: models }));
            if (!models.length) {
                message.warning("上游没有返回模型");
                return;
            }
            setFetchModal({ channel, models });
        } catch (error) {
            message.error(error instanceof Error ? error.message : "拉取模型失败");
        } finally {
            setFetchingId("");
        }
    };

    // 批量添加：上游一次只给一个名字，这里按顺序逐个建，失败就停下并保留已建好的。
    const addFetchedModels = async (items: FetchedModelItem[]) => {
        if (!fetchModal) return;
        const channel = fetchModal.channel;
        setAddingModels(true);
        let added = 0;
        try {
            for (const [index, item] of items.entries()) {
                const payload = (await fetch("/go-api/admin/channels/models", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        channelId: channel.id,
                        modelName: item.name,
                        displayName: "",
                        capabilities: item.capabilities,
                        creditCost: 0,
                        enabled: true,
                        sortOrder: channel.models.length + index,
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

    const capabilityLabel = (value: string) => CAPABILITY_OPTIONS.find((item) => item.value === value)?.label || value;

    // 把某个模型设成某能力的默认模型（写全局配置里对应的 *Model 字段），再点一次取消。
    const setDefaultModel = async (channel: Channel, model: ChannelModel, capability: string) => {
        const key = MODEL_KEY_BY_CAPABILITY[capability];
        if (!key) return;
        const value = `${channel.id}::${model.modelName}`;
        const nextValue = String(config[key] || "") === value ? "" : value;
        try {
            const webdav = useConfigStore.getState().webdav;
            const response = await fetch("/api/shared-config", {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ config: { ...config, [key]: nextValue }, webdav }),
            });
            const payload = (await response.json()) as { code?: number; msg?: string; data?: { config?: AiConfig } };
            if (!response.ok || payload.code !== 0) throw new Error(payload.msg || "保存失败");
            if (payload.data?.config) {
                replaceSharedConfig({ config: payload.data.config, webdav, canManage: true, canManageUrl: true });
            }
            message.success(nextValue ? `已设为${capabilityLabel(capability)}默认模型` : `已取消${capabilityLabel(capability)}默认`);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "设置默认模型失败");
        }
    };

    const openModel = (channel: Channel) => {
        setModelChannelId(channel.id);
        modelForm.setFieldsValue({
            channelId: channel.id,
            modelName: "",
            displayName: "",
            capabilities: ["image"],
            creditCost: 0,
            enabled: true,
            sortOrder: channel.models.length,
        });
        setModelOpen(true);
    };

    const submitModel = async () => {
        const values = await modelForm.validateFields();
        setSaving(true);
        try {
            const payload = (await fetch("/go-api/admin/channels/models", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ ...values, channelId: modelChannelId, id: "" }),
            }).then((res) => res.json())) as { code: number; msg?: string };
            if (payload.code !== 0) throw new Error(payload.msg || "保存失败");
            message.success("模型已保存");
            setModelOpen(false);
            await load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
        } finally {
            setSaving(false);
        }
    };

    const deleteModel = async (model: ChannelModel) => {
        try {
            const payload = (await fetch(`/go-api/admin/channels/models/${encodeURIComponent(model.id)}`, { method: "DELETE" }).then((res) => res.json())) as {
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

    const channelOf = (channelId: string) => channels.find((item) => item.id === channelId);

    // 表格内联编辑：先乐观更新界面，再整行保存；失败就重新拉一遍。
    const saveModel = async (model: ChannelModel, patch: Partial<ChannelModel>) => {
        const next = { ...model, ...patch };
        setChannels((prev) =>
            prev.map((channel) =>
                channel.id !== next.channelId ? channel : { ...channel, models: channel.models.map((item) => (item.id === next.id ? next : item)) },
            ),
        );
        try {
            const payload = (await fetch("/go-api/admin/channels/models", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({
                    id: next.id,
                    channelId: next.channelId,
                    modelName: next.modelName,
                    displayName: next.displayName,
                    capabilities: next.capabilities,
                    creditCost: next.creditCost,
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

    const modelColumns: ColumnsType<ChannelModel> = [
        {
            title: "显示名称",
            dataIndex: "displayName",
            width: 190,
            render: (value: string, row) => (
                <div className="min-w-0">
                    <InlineText value={value || ""} placeholder={row.modelName} onCommit={(next) => void saveModel(row, { displayName: next })} />
                    <div className="truncate px-1 text-xs text-fg-faint">{row.modelName}</div>
                </div>
            ),
        },
        {
            title: "能力",
            dataIndex: "capabilities",
            width: 200,
            render: (values: string[], row) => (
                <CapabilityPicker
                    value={values || []}
                    onChange={(next) => {
                        if (!next.length) {
                            message.warning("至少要保留一个能力");
                            return;
                        }
                        void saveModel(row, { capabilities: next });
                    }}
                />
            ),
        },
        {
            title: "点数",
            dataIndex: "creditCost",
            width: 90,
            render: (value: number, row) => <InlineNumber value={value} min={0} onCommit={(next) => void saveModel(row, { creditCost: next })} />,
        },
        {
            title: "排序",
            dataIndex: "sortOrder",
            width: 80,
            render: (value: number, row) => <InlineNumber value={value} min={0} onCommit={(next) => void saveModel(row, { sortOrder: next })} />,
        },
        {
            title: "启用",
            dataIndex: "enabled",
            width: 72,
            render: (value: boolean, row) => <Switch size="small" checked={value} onChange={(next) => void saveModel(row, { enabled: next })} />,
        },
        {
            title: "",
            key: "actions",
            width: 96,
            align: "right",
            render: (_, row) => {
                const channel = channelOf(row.channelId);
                return (
                    <Space size={4}>
                        <Dropdown
                            disabled={!channel || !row.capabilities.length}
                            menu={{
                                items: (row.capabilities || []).map((capability) => {
                                    const key = MODEL_KEY_BY_CAPABILITY[capability];
                                    const isDefault = Boolean(key) && String(config[key] || "") === `${row.channelId}::${row.modelName}`;
                                    return {
                                        key: capability,
                                        label: `${isDefault ? "取消" : "设为"}${capabilityLabel(capability)}默认`,
                                        onClick: () => channel && void setDefaultModel(channel, row, capability),
                                    };
                                }),
                            }}
                        >
                            <Button type="text" size="small" icon={<Star className="size-3.5" />} />
                        </Dropdown>
                        <Button type="text" size="small" danger icon={<Trash2 className="size-3.5" />} onClick={() => void deleteModel(row)} />
                    </Space>
                );
            },
        },
    ];

    return (
        <AdminRequired>
            <main className="h-full overflow-auto bg-background text-fg">
                <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-6 py-10">
                    <div className="flex items-center justify-between">
                        <div>
                            <h1 className="text-lg font-semibold text-fg">渠道管理</h1>
                            <p className="mt-1 text-sm text-fg-muted">配置上游渠道、密钥与可选模型。密钥只保存在服务端，保存后不再回显。</p>
                        </div>
                        <Button type="primary" icon={<Plus className="size-4" />} onClick={() => openChannel()}>
                            新建渠道
                        </Button>
                    </div>

                    <Table<Channel>
                        rowKey="id"
                        loading={loading}
                        dataSource={channels}
                        scroll={{ x: 900 }}
                        pagination={{
                            pageSize: 10,
                            showSizeChanger: true,
                            pageSizeOptions: [10, 20, 50],
                            showTotal: (value) => `共 ${value} 个渠道`,
                        }}
                        columns={[
                        {
                            title: "渠道",
                            dataIndex: "name",
                            render: (value: string, row) => (
                                <div className="min-w-0">
                                    <div className="flex items-center gap-2">
                                        <span className="truncate font-medium text-fg">{value}</span>
                                        {row.enabled ? <Tag color="green">启用</Tag> : <Tag>停用</Tag>}
                                    </div>
                                    <div className="truncate text-xs text-fg-faint">{row.baseUrl}</div>
                                </div>
                            ),
                        },
                        {
                            title: "密钥",
                            dataIndex: "hasApiKey",
                            width: 110,
                            render: (value: boolean) =>
                                value ? (
                                    <Tag color="green">已配置</Tag>
                                ) : (
                                    <Tooltip title="该渠道尚未填写密钥，代理调用上游会被拒绝">
                                        <Tag color="orange">未配置</Tag>
                                    </Tooltip>
                                ),
                        },
                        { title: "格式", dataIndex: "apiFormat", width: 110 },
                        { title: "模型", width: 76, render: (_, row) => <span className="text-fg-muted">{row.models.length}</span> },
                        {
                            title: "",
                            key: "actions",
                            width: 250,
                            align: "right",
                            render: (_, row) => (
                                <Space size={4}>
                                    <Button size="small" icon={<RefreshCw className={fetchingId === row.id ? "size-3.5 animate-spin" : "size-3.5"} />} loading={fetchingId === row.id} onClick={() => void fetchModels(row)}>
                                        拉取模型
                                    </Button>
                                    <Button size="small" onClick={() => openModel(row)}>
                                        加模型
                                    </Button>
                                    <Button type="text" size="small" icon={<Pencil className="size-3.5" />} onClick={() => openChannel(row)} />
                                    <Button type="text" size="small" danger icon={<Trash2 className="size-3.5" />} onClick={() => void deleteChannel(row)} />
                                </Space>
                            ),
                        },
                    ]}
                    expandable={{
                        expandedRowRender: (row) =>
                            row.models.length ? (
                                <Table<ChannelModel>
                                    rowKey="id"
                                    size="small"
                                    dataSource={row.models}
                                    columns={modelColumns}
                                    scroll={{ x: 720 }}
                                    pagination={{ pageSize: 10, size: "small", hideOnSinglePage: true, showSizeChanger: false }}
                                />
                            ) : (
                                <div className="px-2 py-3 text-sm text-fg-faint">该渠道还没有模型，用户端不会出现可选项。</div>
                            ),
                        rowExpandable: () => true,
                    }}
                />

                <Modal
                    title={editingChannel ? "编辑渠道" : "新建渠道"}
                    open={channelOpen}
                    onCancel={() => setChannelOpen(false)}
                    onOk={() => void submitChannel()}
                    confirmLoading={saving}
                    okText="保存"
                    cancelText="取消"
                    width={560}
                    destroyOnHidden
                >
                    <Form form={channelForm} layout="vertical" className="mt-4">
                        <Form.Item name="name" label="渠道名称" rules={[{ required: true, message: "请输入渠道名称" }]}>
                            <Input placeholder="例如：主渠道" />
                        </Form.Item>
                        <Form.Item name="baseUrl" label="Base URL" rules={[{ required: true, message: "请输入 Base URL" }]}>
                            <Input placeholder="https://api.example.com" />
                        </Form.Item>
                        <Form.Item
                            name="apiKey"
                            label="API Key"
                            extra={editingChannel?.hasApiKey ? "已配置密钥。留空表示不修改，填写则覆盖。" : "密钥使用 AES-256-GCM 加密存储，保存后不再回显。"}
                        >
                            <Input.Password placeholder={editingChannel?.hasApiKey ? "留空保持原密钥" : "请输入渠道密钥"} autoComplete="new-password" />
                        </Form.Item>
                        <div className="grid grid-cols-2 gap-3">
                            <Form.Item name="apiFormat" label="接口格式">
                                <Select options={API_FORMAT_OPTIONS} />
                            </Form.Item>
                            <Form.Item name="apiFormatMode" label="格式识别">
                                <Select
                                    options={[
                                        { value: "auto", label: "自动" },
                                        { value: "manual", label: "手动" },
                                    ]}
                                />
                            </Form.Item>
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                            <Form.Item name="imageResponseFormat" label="图片返回格式">
                                <Select
                                    options={[
                                        { value: "url", label: "URL" },
                                        { value: "b64_json", label: "Base64" },
                                    ]}
                                />
                            </Form.Item>
                            <Form.Item name="sortOrder" label="排序">
                                <InputNumber className="w-full" min={0} />
                            </Form.Item>
                        </div>
                        <Form.Item name="enabled" label="启用" valuePropName="checked">
                            <Switch />
                        </Form.Item>
                    </Form>
                </Modal>

                <Modal
                    title="新增模型"
                    open={modelOpen}
                    onCancel={() => setModelOpen(false)}
                    onOk={() => void submitModel()}
                    confirmLoading={saving}
                    okText="保存"
                    cancelText="取消"
                    width={520}
                    destroyOnHidden
                >
                    <Form form={modelForm} layout="vertical" className="mt-4">
                        <Form.Item name="modelName" label="模型名称" rules={[{ required: true, message: "请选择或输入模型名称" }]} extra="先点渠道的「拉取模型」可直接选，也能手动输入">
                            <AutoComplete
                                options={(fetchedModels[modelChannelId] || []).map((name) => ({ value: name, label: name }))}
                                filterOption={(input, option) => String(option?.value || "").toLowerCase().includes(input.toLowerCase())}
                                placeholder={fetchedModels[modelChannelId]?.length ? "从拉取到的模型里选，或直接输入" : "例如：gpt-image-2（建议先拉取模型列表）"}
                            />
                        </Form.Item>
                        <Form.Item name="displayName" label="显示名称" extra="留空则与模型名称一致">
                            <Input placeholder="用户看到的名称" />
                        </Form.Item>
                        <div className="grid grid-cols-2 gap-3">
                            <Form.Item name="capabilities" label="能力" rules={[{ required: true, message: "至少选择一个能力" }]} extra="点标签开关，可多选">
                                <CapabilityPicker />
                            </Form.Item>
                            <Form.Item name="creditCost" label="每次消耗点数" extra="0 表示免费">
                                <InputNumber className="w-full" min={0} />
                            </Form.Item>
                        </div>
                        <div className="grid grid-cols-2 gap-3">
                            <Form.Item name="sortOrder" label="排序">
                                <InputNumber className="w-full" min={0} />
                            </Form.Item>
                            <Form.Item name="enabled" label="启用" valuePropName="checked">
                                <Switch />
                            </Form.Item>
                        </div>
                    </Form>
                </Modal>
                <FetchModelsModal
                    open={Boolean(fetchModal)}
                    channelName={fetchModal?.channel.name || ""}
                    models={fetchModal?.models || []}
                    existingNames={(fetchModal?.channel.models || []).map((model) => model.modelName)}
                    adding={addingModels}
                    onClose={() => setFetchModal(null)}
                    onConfirm={(items) => void addFetchedModels(items)}
                />
                </div>
            </main>
        </AdminRequired>
    );
}
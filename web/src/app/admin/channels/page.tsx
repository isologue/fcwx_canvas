"use client";

import { useEffect, useState } from "react";
import { App, Button, Dropdown, Form, Input, InputNumber, Modal, Select, Switch, Tag, Tooltip } from "antd";
import { KeyRound, Pencil, Plus, RefreshCw, Star, Trash2 } from "lucide-react";

import { AdminRequired } from "@/components/layout/admin-required";
import { CAPABILITY_OPTIONS } from "@/app/admin/components/capability-picker";
import { FetchModelsModal, type FetchedModelItem } from "./components/fetch-models-modal";
import { useConfigStore, type AiConfig } from "@/stores/use-config-store";

type ChannelModel = {
    id: string;
    credentialId: string;
    modelName: string;
    displayName: string;
    capabilities: string[];
    creditCost: number;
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
    displayName: string;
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

const capabilityLabel = (value: string) => CAPABILITY_OPTIONS.find((item) => item.value === value)?.label || value;

const formatApiFormat = (value: string) => API_FORMAT_OPTIONS.find((item) => item.value === value)?.label || value;

export default function AdminChannelsPage() {
    const { message, modal } = App.useApp();
    const [channels, setChannels] = useState<Channel[]>([]);
    const [loading, setLoading] = useState(false);
    const [saving, setSaving] = useState(false);
    const [fetchingId, setFetchingId] = useState("");
    const [addingModels, setAddingModels] = useState(false);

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

    const config = useConfigStore((state) => state.config);
    const webdav = useConfigStore((state) => state.webdav);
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
                ? { id: channel.id, name: channel.name, baseUrl: channel.baseUrl, enabled: channel.enabled, sortOrder: channel.sortOrder }
                : { name: "", baseUrl: "", enabled: true, sortOrder: channels.length },
        );
        setChannelOpen(true);
    };

    const saveChannel = async () => {
        const values = await channelForm.validateFields();
        setSaving(true);
        try {
            const payload = (await fetch("/go-api/admin/channels", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(values),
            }).then((res) => res.json())) as { code: number; msg?: string };
            if (payload.code !== 0) throw new Error(payload.msg || "保存失败");
            message.success(editingChannel ? "渠道已更新" : "渠道已添加");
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
                      imageResponseFormat: credential.imageResponseFormat,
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
                      imageResponseFormat: "url",
                      referenceImageRequestFormat: "url",
                      enabled: true,
                      sortOrder: 0,
                  },
        );
        setCredentialOpen(true);
    };

    const saveCredential = async () => {
        const values = await credentialForm.validateFields();
        setSaving(true);
        try {
            const payload = (await fetch("/go-api/admin/channels/credentials", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(values),
            }).then((res) => res.json())) as { code: number; msg?: string };
            if (payload.code !== 0) throw new Error(payload.msg || "保存失败");
            message.success(editingCredential?.credential ? "密钥已更新" : "密钥已添加");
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
                        creditCost: 0,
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
                ? { id: model.id, credentialId: credential.id, modelName: model.modelName, displayName: model.displayName, capabilities: model.capabilities, creditCost: model.creditCost, enabled: model.enabled, sortOrder: model.sortOrder }
                : { credentialId: credential.id, modelName: "", displayName: "", capabilities: ["image"], creditCost: 0, enabled: true, sortOrder: credential.models.length },
        );
        setModelOpen(true);
    };

    const saveModel = async () => {
        const values = await modelForm.validateFields();
        setSaving(true);
        try {
            const payload = (await fetch("/go-api/admin/channels/models", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify(values),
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

    // 把某个模型设成某能力的默认模型（写全局配置里对应的 *Model 字段），再点一次取消。
    const setDefaultModel = async (credential: Credential, model: ChannelModel, capability: string) => {
        const key = MODEL_KEY_BY_CAPABILITY[capability];
        if (!key) return;
        const value = `${credential.id}::${model.modelName}`;
        const nextValue = String(config[key] || "") === value ? "" : value;
        try {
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

    const isDefault = (credential: Credential, model: ChannelModel, capability: string) => {
        const key = MODEL_KEY_BY_CAPABILITY[capability];
        return Boolean(key) && String(config[key] || "") === `${credential.id}::${model.modelName}`;
    };

    return (
        <AdminRequired>
            <main className="h-full overflow-auto bg-background text-fg">
                <div className="mx-auto flex w-full max-w-6xl flex-col gap-5 px-6 py-10">
                    <div className="flex flex-wrap items-end justify-between gap-3">
                        <div>
                            <h1 className="text-lg font-semibold text-fg">渠道管理</h1>
                            <p className="mt-1 max-w-3xl text-sm text-fg-muted">
                                一个渠道是一个上游地址，下面可以加多把密钥；每把密钥单独配协议，并各自拉取/维护模型。用户模型按密钥里的模型顺序做失败切换。
                            </p>
                        </div>
                        <Button type="primary" icon={<Plus className="size-4" />} onClick={() => openChannel()}>
                            添加渠道
                        </Button>
                    </div>

                    {loading && !channels.length ? <div className="py-16 text-center text-sm text-fg-muted">加载中…</div> : null}
                    {!loading && !channels.length ? <div className="rounded-xl border border-dashed border-line py-16 text-center text-sm text-fg-faint">还没有渠道，先添加一个</div> : null}

                    {channels.map((channel) => (
                        <div key={channel.id} className="rounded-xl border border-line bg-surface">
                            <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line px-4 py-3">
                                <div className="min-w-0">
                                    <div className="flex items-center gap-2">
                                        <span className="truncate text-sm font-semibold text-fg">{channel.name}</span>
                                        {!channel.enabled ? <Tag color="default">已停用</Tag> : null}
                                    </div>
                                    <div className="mt-0.5 truncate text-xs text-fg-muted">{channel.baseUrl}</div>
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

                            <div className="flex flex-col gap-4 p-4">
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
                                                    credential.models.map((model) => (
                                                        <div key={model.id} className="flex flex-wrap items-center gap-2 px-3 py-2">
                                                            <div className="min-w-0 flex-1">
                                                                <div className="flex items-center gap-2">
                                                                    <span className="truncate text-sm text-fg">{model.displayName || model.modelName}</span>
                                                                    {!model.enabled ? <Tag>停用</Tag> : null}
                                                                </div>
                                                                {model.displayName && model.displayName !== model.modelName ? <div className="truncate text-[11px] text-fg-faint">{model.modelName}</div> : null}
                                                            </div>
                                                            <div className="flex flex-wrap gap-1">
                                                                {model.capabilities.map((capability) => (
                                                                    <Tag key={capability} className="m-0 text-[11px]">
                                                                        {capabilityLabel(capability)}
                                                                    </Tag>
                                                                ))}
                                                            </div>
                                                            <span className="w-16 shrink-0 text-right text-xs tabular-nums text-fg-muted">{model.creditCost} 点</span>
                                                            <Dropdown
                                                                menu={{
                                                                    items: model.capabilities.map((capability) => ({
                                                                        key: capability,
                                                                        label: (
                                                                            <span className="inline-flex items-center gap-1.5">
                                                                                <Star className={isDefault(credential, model, capability) ? "size-3.5 text-amber-500" : "size-3.5 text-fg-faint"} />
                                                                                设为{capabilityLabel(capability)}默认
                                                                            </span>
                                                                        ),
                                                                    })),
                                                                    onClick: ({ key }) => void setDefaultModel(credential, model, key),
                                                                }}
                                                            >
                                                                <Button size="small" type="text">默认</Button>
                                                            </Dropdown>
                                                            <Tooltip title="编辑模型">
                                                                <Button size="small" type="text" icon={<Pencil className="size-3.5" />} onClick={() => openModel(credential, model)} />
                                                            </Tooltip>
                                                            <Tooltip title="删除模型">
                                                                <Button size="small" type="text" danger icon={<Trash2 className="size-3.5" />} onClick={() => void removeModel(model)} />
                                                            </Tooltip>
                                                        </div>
                                                    ))
                                                ) : (
                                                    <div className="px-3 py-4 text-xs text-fg-faint">这把密钥下还没有模型，点「拉取模型」或「添加模型」</div>
                                                )}
                                            </div>
                                        </div>
                                    ))
                                ) : (
                                    <div className="rounded-lg border border-dashed border-line px-3 py-6 text-center text-xs text-fg-faint">还没有密钥，先给这个渠道添加一把</div>
                                )}
                            </div>
                        </div>
                    ))}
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
                                <Select options={API_FORMAT_OPTIONS} />
                            </Form.Item>
                            <Form.Item name="apiFormatMode" label="协议选择方式">
                                <Select
                                    options={[
                                        { value: "auto", label: "自动" },
                                        { value: "manual", label: "手动指定" },
                                    ]}
                                />
                            </Form.Item>
                            <Form.Item name="imageResponseFormat" label="图片返回格式">
                                <Select
                                    options={[
                                        { value: "url", label: "URL" },
                                        { value: "b64_json", label: "Base64" },
                                    ]}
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
                        <Form.Item name="displayName" label="显示名（可选）">
                            <Input placeholder="留空则显示模型名" />
                        </Form.Item>
                        <Form.Item name="capabilities" label="能力" rules={[{ required: true, message: "至少选择一个能力" }]}>
                            <Select mode="multiple" options={CAPABILITY_OPTIONS.map((item) => ({ value: item.value, label: item.label }))} />
                        </Form.Item>
                        <div className="grid grid-cols-2 gap-3">
                            <Form.Item name="creditCost" label="每次消耗点数">
                                <InputNumber min={0} className="w-full" />
                            </Form.Item>
                            <Form.Item name="sortOrder" label="排序">
                                <InputNumber min={0} max={9999} className="w-full" />
                            </Form.Item>
                        </div>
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

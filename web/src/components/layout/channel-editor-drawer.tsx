import { Button, Drawer, Input, Modal, Segmented, Select, Space, Switch } from "antd";
import { ListPlus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";

import { defaultBaseUrlForApiFormat, guessCapability, incompatibleModelNames, inferChannelApiFormat, normalizeChannelModels, type ApiCallFormat, type ChannelModel, type ImageResponseFormat, type ModelCapability, type ModelChannel, type ReferenceImageRequestFormat } from "@/stores/use-config-store";
import { ModelScriptEditor } from "./model-script-editor";
import { ModelSelectModal } from "./model-select-modal";

const apiFormatOptions: Array<{ label: string; value: ApiCallFormat }> = [
    { label: "OpenAI", value: "openai" },
    { label: "Gemini", value: "gemini" },
    { label: "MiniMax H3", value: "minimax" },
    { label: "SD 视频（Seedance 2.0）", value: "sd" },
];

const capabilityOptions: Array<{ label: string; value: ModelCapability }> = [
    { label: "生图", value: "image" },
    { label: "视频", value: "video" },
    { label: "文本", value: "text" },
    { label: "音频", value: "audio" },
    { label: "文件", value: "file" },
];

const imageResponseFormatOptions: Array<{ label: string; value: ImageResponseFormat }> = [
    { label: "URL", value: "url" },
    { label: "Base64", value: "b64_json" },
];

const referenceImageRequestFormatOptions: Array<{ label: string; value: ReferenceImageRequestFormat }> = [
    { label: "FormData（上传文件）", value: "form-data" },
    { label: "JSON（公网 URL）", value: "json" },
];

type ScriptTarget = { name: string; capability: ModelCapability; value: string };

export function ChannelEditorDrawer({ open, channel, canManageUrl = true, onSave, onClose }: { open: boolean; channel: ModelChannel | null; canManageUrl?: boolean; onSave: (channel: ModelChannel) => void; onClose: () => void }) {
    const [draft, setDraft] = useState<ModelChannel | null>(channel);
    const [selectOpen, setSelectOpen] = useState(false);
    const [scriptTarget, setScriptTarget] = useState<ScriptTarget | null>(null);


    useEffect(() => {
        if (open && channel) setDraft(channel);
    }, [open, channel]);

    if (!draft) return null;

    const patch = (value: Partial<ModelChannel>) => setDraft((current) => (current ? { ...current, ...value } : current));
    const setModels = (models: ChannelModel[]) => {
        const normalizedModels = normalizeChannelModels(models);
        const inferredFormat = draft.apiFormatMode === "auto" ? inferChannelApiFormat(normalizedModels) : undefined;
        if (!inferredFormat || inferredFormat === draft.apiFormat) {
            patch({ models: normalizedModels });
            return;
        }
        const baseUrl = canManageUrl && (!draft.baseUrl.trim() || draft.baseUrl.trim() === defaultBaseUrlForApiFormat(draft.apiFormat)) ? defaultBaseUrlForApiFormat(inferredFormat) : draft.baseUrl;
        patch({ models: normalizedModels, apiFormat: inferredFormat, baseUrl });
    };

    const changeApiFormat = (apiFormat: ApiCallFormat) => {
        if (apiFormat === draft.apiFormat) return;
        const apply = () => {
            const baseUrl = canManageUrl && (!draft.baseUrl.trim() || draft.baseUrl.trim() === defaultBaseUrlForApiFormat(draft.apiFormat)) ? defaultBaseUrlForApiFormat(apiFormat) : draft.baseUrl;
            patch({ apiFormat, apiFormatMode: "manual", baseUrl, ...(apiFormat === "sd" ? { referenceImageRequestFormat: "json" } : {}) });
        };
        const incompatible = incompatibleModelNames(draft.models, apiFormat);
        if (!incompatible.length) {
            apply();
            return;
        }
        const preview = incompatible.slice(0, 3).join(", ");
        const suffix = incompatible.length > 3 ? ` 等 ${incompatible.length} 个模型` : "";
        Modal.confirm({
            title: "模型与调用协议可能不匹配",
            content: `当前模型列表包含 ${preview}${suffix}，可能不兼容 ${apiFormat === "gemini" ? "Gemini" : apiFormat === "minimax" ? "MiniMax H3" : apiFormat === "sd" ? "SD 视频（Seedance 2.0）" : "OpenAI"} 协议，确定仍要修改吗？`,
            okText: "确定修改",
            cancelText: "取消",
            onOk: apply,
        });
    };

    const applySelection = (names: string[]) => {
        const map = new Map(draft.models.map((model) => [model.name, model]));
        setModels(names.map((name) => map.get(name) || { name, capability: guessCapability(name) }));
    };

    const setCapability = (name: string, capability: ModelCapability) => setModels(draft.models.map((model) => (model.name === name ? { ...model, capability } : model)));
    const setScript = (name: string, script: string) => setModels(draft.models.map((model) => (model.name === name ? { ...model, script: script || undefined } : model)));
    const removeModel = (name: string) => setModels(draft.models.filter((model) => model.name !== name));

    const save = () => {
        onSave({ ...draft, name: draft.name.trim() || "未命名渠道", baseUrl: draft.baseUrl, models: normalizeChannelModels(draft.models) });
        onClose();
    };

    return (
        <Drawer
            open={open}
            width={640}
            title="编辑渠道"
            onClose={onClose}
            styles={{ body: { paddingTop: 16 } }}
            extra={
                <Space>
                    <Button onClick={onClose}>取消</Button>
                    <Button type="primary" onClick={save}>
                        保存
                    </Button>
                </Space>
            }
        >
            <div className="grid gap-4 md:grid-cols-2">
                <label className="block">
                    <span className="mb-1 block text-sm font-medium">渠道名称</span>
                    <Input value={draft.name} onChange={(event) => patch({ name: event.target.value })} />
                </label>
                <label className="block">
                    <span className="mb-1 block text-sm font-medium">协议</span>
                    <Select className="w-full" value={draft.apiFormat} options={apiFormatOptions} onChange={changeApiFormat} />
                </label>
                <label className="block md:col-span-2">
                    <span className="mb-1 block text-sm font-medium">接口地址</span>
                    <Input value={draft.baseUrl} disabled={!canManageUrl} onChange={(event) => patch({ baseUrl: event.target.value })} placeholder="https://api.example.com" />
                </label>
                <label className="block md:col-span-2">
                    <span className="mb-1 block text-sm font-medium">API Key</span>
                    <Input.Password value={draft.apiKey} onChange={(event) => patch({ apiKey: event.target.value })} placeholder="sk-..." />
                </label>
                <label className="block md:col-span-2">
                    <span className="mb-1 block text-sm font-medium">图片返回格式</span>
                    <Select className="w-full" value={draft.imageResponseFormat} options={imageResponseFormatOptions} onChange={(imageResponseFormat: ImageResponseFormat) => patch({ imageResponseFormat })} />
                    <span className="mt-1 block text-xs text-fg-muted">图片接口默认发送 response_format=url。</span>
                </label>
                {draft.apiFormat === "minimax" ? <label className="flex items-center justify-between gap-3 border-y border-line py-3 md:col-span-2">
                    <span className="text-sm font-medium">支持工作流（workflow_id）</span>
                    <Switch checked={draft.supportsWorkflowId} onChange={(supportsWorkflowId) => patch({ supportsWorkflowId })} />
                </label> : null}
                {draft.apiFormat === "openai" || draft.apiFormat === "minimax" || draft.apiFormat === "sd" ? <label className="block md:col-span-2">
                    <span className="mb-1 block text-sm font-medium">参考素材请求格式</span>
                    <Select className="w-full" value={draft.apiFormat === "sd" ? "json" : draft.referenceImageRequestFormat} options={draft.apiFormat === "sd" ? referenceImageRequestFormatOptions.filter((item) => item.value === "json") : referenceImageRequestFormatOptions} onChange={(referenceImageRequestFormat: ReferenceImageRequestFormat) => patch({ referenceImageRequestFormat })} />
                    <span className="mt-1 block text-xs text-fg-muted">{draft.apiFormat === "sd" ? "SD 视频协议仅支持 JSON；参考图片、视频和音频会转存为 WebDAV 公网 URL。" : "适用于 OpenAI 图生图、视频与 MiniMax 视频；JSON 模式会将参考图片、视频和音频转存为 WebDAV 公网 URL。"}</span>
                </label> : null}
            </div>

            <div className="mt-6 mb-3 flex flex-wrap items-center justify-between gap-2">
                <div>
                    <div className="text-sm font-semibold">渠道模型</div>
                    <div className="mt-0.5 text-xs text-fg-muted">已选 {draft.models.length} 个；为每个模型指定能力并可自定义调用脚本。</div>
                </div>
                <Button type="primary" icon={<ListPlus className="size-4" />} onClick={() => setSelectOpen(true)}>
                    选择模型
                </Button>
            </div>

            <div className="space-y-2 rounded-lg border border-line p-2">
                {draft.models.length ? (
                    draft.models.map((model) => (
                        <div key={model.name} className="flex flex-wrap items-center gap-3 rounded-md px-2 py-1.5 hover:bg-surface-hover/40">
                            <span className="min-w-0 flex-1 truncate text-sm" title={model.name}>
                                {model.name}
                            </span>
                            <div className="flex shrink-0 items-center gap-2">
                                <Segmented size="small" value={model.capability} options={capabilityOptions} onChange={(value) => setCapability(model.name, value as ModelCapability)} />
                                <Button size="small" disabled={model.capability === "file"} type={model.script ? "primary" : "default"} ghost={Boolean(model.script)} onClick={() => setScriptTarget({ name: model.name, capability: model.capability, value: model.script || "" })}>
                                    {model.script ? "脚本已设" : "调用脚本"}
                                </Button>
                                <Button size="small" danger type="text" icon={<Trash2 className="size-3.5" />} onClick={() => removeModel(model.name)} />
                            </div>
                        </div>
                    ))
                ) : (
                    <div className="px-2 py-8 text-center text-sm text-fg-muted">点击「选择模型」拉取或手动增加模型。</div>
                )}
            </div>

            <ModelSelectModal open={selectOpen} channel={draft} selectedNames={draft.models.map((model) => model.name)} onConfirm={applySelection} onClose={() => setSelectOpen(false)} />

            <ModelScriptEditor
                open={Boolean(scriptTarget)}
                capability={scriptTarget?.capability || "text"}
                modelName={scriptTarget?.name || ""}
                value={scriptTarget?.value || ""}
                onSave={(script) => scriptTarget && setScript(scriptTarget.name, script)}
                onClose={() => setScriptTarget(null)}
            />
        </Drawer>
    );
}

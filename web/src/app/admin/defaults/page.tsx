"use client";

import { useEffect, useState } from "react";
import { App, Button, Input, Segmented, Select, Switch } from "antd";
import { LoaderCircle, Save, Settings2 } from "lucide-react";

import { AdminRequired } from "@/components/layout/admin-required";
import { imageAspectOptions, imageQualityOptions, imageResolutionOptions } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { audioFormatOptions, audioVoiceOptions, normalizeAudioSpeedValue } from "@/lib/audio-generation";
import { useConfigStore, type AiConfig } from "@/stores/use-config-store";

/** 管理员可配置的全站默认偏好；新用户和访客拿到就是这套值。 */
const MODEL_FIELDS: Array<{ key: (typeof DEFAULT_FIELDS)[number]; label: string; capability: "image" | "video" | "text" | "audio" | "file" }> = [
    { key: "imageModel", label: "生图模型", capability: "image" },
    { key: "videoModel", label: "视频模型", capability: "video" },
    { key: "textModel", label: "文本模型", capability: "text" },
    { key: "audioModel", label: "音频模型", capability: "audio" },
    { key: "fileModel", label: "文件模型", capability: "file" },
];

const DEFAULT_FIELDS = ["imageModel", "videoModel", "textModel", "audioModel", "fileModel", "resolution", "size", "quality", "background", "count", "vquality", "videoSeconds", "videoMode", "videoGenerateAudio", "videoWatermark", "videoWorkflowId", "reasoningEffort", "canvasImageCount", "nodeRegenerateBehavior", "autoFocusOnSelect", "audioVoice", "audioFormat", "audioSpeed", "audioInstructions", "systemPrompt"] as const;

type DefaultsState = Partial<Pick<AiConfig, (typeof DEFAULT_FIELDS)[number]>>;

const EMPTY: DefaultsState = {};

const WORKFLOW_OPTIONS = [
    { value: "none", label: "无" },
    { value: "auto", label: "自动" },
    { value: "text-to-video", label: "文生视频" },
    { value: "fl2v", label: "首尾帧" },
    { value: "multi-reference", label: "多参考" },
    { value: "cf-fl2v", label: "CF 首尾帧" },
    { value: "cf-multi-reference", label: "CF 多参考" },
    { value: "cf-mj", label: "CF-MJ" },
];

const BOOLEAN_OPTIONS = [
    { value: "true", label: "开启" },
    { value: "false", label: "关闭" },
];

export default function AdminDefaultsPage() {
    const { message } = App.useApp();
    const config = useConfigStore((state) => state.config);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const [defaults, setDefaults] = useState<DefaultsState>(EMPTY);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        void fetch("/api/admin/defaults", { cache: "no-store" })
            .then((response) => response.json())
            .then((payload: { code?: number; msg?: string; data?: { config?: DefaultsState } }) => {
                if (payload.code !== 0) throw new Error(payload.msg || "读取失败");
                setDefaults(payload.data?.config || EMPTY);
            })
            .catch((error) => message.error(error instanceof Error ? error.message : "读取默认配置失败"))
            .finally(() => setLoading(false));
    }, [message]);

    const patch = (key: keyof DefaultsState, value: unknown) => setDefaults((current) => ({ ...current, [key]: value }));

    const save = async () => {
        setSaving(true);
        try {
            const response = await fetch("/api/admin/defaults", {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ config: defaults }),
            });
            const payload = (await response.json()) as { code?: number; msg?: string; data?: { config?: DefaultsState } };
            if (!response.ok || payload.code !== 0) throw new Error(payload.msg || "保存失败");
            setDefaults(payload.data?.config || defaults);
            message.success("默认配置已保存");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
        } finally {
            setSaving(false);
        }
    };

    return (
        <AdminRequired>
            <main className="h-full overflow-auto bg-background text-fg">
                <div className="mx-auto flex w-full max-w-4xl flex-col gap-6 px-6 py-10">
                    <div className="flex items-start justify-between gap-4">
                        <div>
                            <h1 className="text-lg font-semibold text-fg">默认配置</h1>
                            <p className="mt-1 text-sm text-fg-muted">新用户和未登录访客使用的默认模型与生成参数。已保存过偏好的老用户保持自己的设置，不受影响。</p>
                        </div>
                        <div className="flex items-center gap-2">
                            <Button icon={<Settings2 className="size-4" />} onClick={() => openConfigDialog(false)}>
                                高级设置
                            </Button>
                            <Button type="primary" icon={<Save className="size-4" />} loading={saving} onClick={() => void save()}>
                                保存
                            </Button>
                        </div>
                    </div>
                    <p className="text-xs text-fg-muted">高级设置里可以维护提示词来源、WebDAV、中转站（BYOK）和配置导入导出；其中「偏好设置」改的是管理员自己的偏好，不是全站默认。渠道与模型本身在「渠道管理」维护。</p>

                    {loading ? (
                        <div className="flex items-center justify-center py-20 text-fg-muted">
                            <LoaderCircle className="size-5 animate-spin" />
                        </div>
                    ) : (
                        <>
                            <section className="rounded-xl border border-line bg-surface p-4">
                                <h2 className="mb-3 text-sm font-semibold text-fg">默认模型</h2>
                                <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                                    {MODEL_FIELDS.map((field) => (
                                        <div key={field.key}>
                                            <div className="mb-1.5 text-xs text-fg-muted">{field.label}</div>
                                            <ModelPicker
                                                config={config}
                                                value={(defaults[field.key] as string) || ""}
                                                onChange={(value) => patch(field.key, value)}
                                                capability={field.capability}
                                                fullWidth
                                            />
                                        </div>
                                    ))}
                                </div>
                            </section>

                            <section className="rounded-xl border border-line bg-surface p-4">
                                <h2 className="mb-3 text-sm font-semibold text-fg">生图默认参数</h2>
                                <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
                                    <Labeled label="画质">
                                        <Select className="w-full" value={(defaults.resolution as string) || "auto"} options={imageResolutionOptions} onChange={(value) => patch("resolution", value)} />
                                    </Labeled>
                                    <Labeled label="比例">
                                        <Select className="w-full" value={(defaults.size as string) || "auto"} options={imageAspectOptions} onChange={(value) => patch("size", value)} />
                                    </Labeled>
                                    <Labeled label="质量">
                                        <Select className="w-full" value={(defaults.quality as string) || "auto"} options={imageQualityOptions} onChange={(value) => patch("quality", value)} />
                                    </Labeled>
                                    <Labeled label="张数">
                                        <Input type="number" min={1} max={500} value={(defaults.count as string) || "1"} onChange={(event) => patch("count", event.target.value)} />
                                    </Labeled>
                                    <Labeled label="背景（图片）">
                                        <Segmented
                                            block
                                            value={(defaults.background as string) || "opaque"}
                                            options={[
                                                { value: "opaque", label: "不透明" },
                                                { value: "transparent", label: "透明" },
                                            ]}
                                            onChange={(value) => patch("background", value === "transparent" ? "transparent" : "")}
                                        />
                                    </Labeled>
                                </div>
                            </section>

                            <section className="rounded-xl border border-line bg-surface p-4">
                                <h2 className="mb-1 text-sm font-semibold text-fg">视频默认参数</h2>
                                <p className="mb-3 text-xs text-fg-muted">清晰度、时长、模式等参数会按渠道协议自动收敛；工作流仅 MiniMax 协议生效，部分模型可能忽略不支持的参数。</p>
                                <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
                                    <Labeled label="视频清晰度">
                                        <Select
                                            className="w-full"
                                            value={(defaults.vquality as string) || "720"}
                                            options={[
                                                { value: "480", label: "480p" },
                                                { value: "720", label: "720p" },
                                                { value: "768", label: "768p" },
                                                { value: "1080", label: "1080p" },
                                                { value: "2K", label: "2K" },
                                                { value: "4K", label: "4K" },
                                            ]}
                                            onChange={(value) => patch("vquality", value)}
                                        />
                                    </Labeled>
                                    <Labeled label="视频时长（秒）">
                                        <Input type="number" min={1} value={(defaults.videoSeconds as string) || "5"} onChange={(event) => patch("videoSeconds", event.target.value)} />
                                    </Labeled>
                                    <Labeled label="生成模式">
                                        <Segmented
                                            block
                                            value={(defaults.videoMode as string) || "reference"}
                                            options={[
                                                { value: "reference", label: "全能参考" },
                                                { value: "frames", label: "首尾帧" },
                                            ]}
                                            onChange={(value) => patch("videoMode", value)}
                                        />
                                    </Labeled>
                                    <Labeled label="生成音频">
                                        <Segmented block value={(defaults.videoGenerateAudio as string) || "true"} options={BOOLEAN_OPTIONS} onChange={(value) => patch("videoGenerateAudio", value)} />
                                    </Labeled>
                                    <Labeled label="水印">
                                        <Segmented block value={(defaults.videoWatermark as string) || "false"} options={BOOLEAN_OPTIONS} onChange={(value) => patch("videoWatermark", value)} />
                                    </Labeled>
                                    <Labeled label="工作流（MiniMax）">
                                        <Select className="w-full" value={(defaults.videoWorkflowId as string) || "none"} options={WORKFLOW_OPTIONS} onChange={(value) => patch("videoWorkflowId", value)} />
                                    </Labeled>
                                </div>
                            </section>

                            <section className="rounded-xl border border-line bg-surface p-4">
                                <h2 className="mb-3 text-sm font-semibold text-fg">文本与画布默认参数</h2>
                                <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
                                    <Labeled label="文本思考强度">
                                        <Select
                                            className="w-full"
                                            value={(defaults.reasoningEffort as string) || "auto"}
                                            options={[
                                                { value: "auto", label: "自动" },
                                                { value: "low", label: "低" },
                                                { value: "medium", label: "中" },
                                                { value: "high", label: "高" },
                                                { value: "xhigh", label: "极高" },
                                            ]}
                                            onChange={(value) => patch("reasoningEffort", value)}
                                        />
                                    </Labeled>
                                    <Labeled label="画布一次生成张数">
                                        <Input type="number" min={1} max={10} value={(defaults.canvasImageCount as string) || "3"} onChange={(event) => patch("canvasImageCount", event.target.value)} />
                                    </Labeled>
                                    <Labeled label="画布节点再次生成">
                                        <Segmented
                                            block
                                            value={(defaults.nodeRegenerateBehavior as string) || "new-node"}
                                            options={[
                                                { value: "new-node", label: "新建节点" },
                                                { value: "overwrite", label: "原地覆盖" },
                                            ]}
                                            onChange={(value) => patch("nodeRegenerateBehavior", value)}
                                        />
                                    </Labeled>
                                    <Labeled label="画布选中节点自动聚焦">
                                        <div className="flex h-8 items-center">
                                            <Switch checked={Boolean(defaults.autoFocusOnSelect)} onChange={(checked) => patch("autoFocusOnSelect", checked)} />
                                        </div>
                                    </Labeled>
                                </div>
                            </section>

                            <section className="rounded-xl border border-line bg-surface p-4">
                                <h2 className="mb-3 text-sm font-semibold text-fg">音频默认参数</h2>
                                <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-3">
                                    <Labeled label="声音">
                                        <Select className="w-full" value={(defaults.audioVoice as string) || "alloy"} options={audioVoiceOptions} onChange={(value) => patch("audioVoice", value)} />
                                    </Labeled>
                                    <Labeled label="格式">
                                        <Select className="w-full" value={(defaults.audioFormat as string) || "mp3"} options={audioFormatOptions} onChange={(value) => patch("audioFormat", value)} />
                                    </Labeled>
                                    <Labeled label="语速（0.25–4）">
                                        <Input
                                            type="number"
                                            min={0.25}
                                            max={4}
                                            step={0.05}
                                            value={(defaults.audioSpeed as string) || "1"}
                                            onChange={(event) => patch("audioSpeed", event.target.value)}
                                            onBlur={(event) => patch("audioSpeed", normalizeAudioSpeedValue(event.target.value))}
                                        />
                                    </Labeled>
                                </div>
                                <div className="mt-4">
                                    <div className="mb-1.5 text-xs text-fg-muted">音频指令</div>
                                    <Input.TextArea rows={2} value={(defaults.audioInstructions as string) || ""} placeholder="例如：自然、温暖、适合旁白。" onChange={(event) => patch("audioInstructions", event.target.value)} />
                                </div>
                            </section>

                            <section className="rounded-xl border border-line bg-surface p-4">
                                <h2 className="mb-3 text-sm font-semibold text-fg">系统提示词</h2>
                                <Input.TextArea rows={4} value={(defaults.systemPrompt as string) || ""} placeholder="留空则不注入" onChange={(event) => patch("systemPrompt", event.target.value)} />
                            </section>
                        </>
                    )}
                </div>
            </main>
        </AdminRequired>
    );
}

function Labeled({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <div>
            <div className="mb-1.5 text-xs text-fg-muted">{label}</div>
            {children}
        </div>
    );
}

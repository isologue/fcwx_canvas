"use client";

import { useEffect, useState } from "react";
import { App, Button, Input, Segmented, Select } from "antd";
import { LoaderCircle, Save, Settings2 } from "lucide-react";

import { AdminRequired } from "@/components/layout/admin-required";
import { imageAspectOptions, imageQualityOptions, imageResolutionOptions } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { audioFormatOptions, audioVoiceOptions, normalizeAudioSpeedValue } from "@/lib/audio-generation";
import { useConfigStore, type AiConfig } from "@/stores/use-config-store";
import { fetchRelaySettings, saveRelaySettings, type RelaySettings } from "@/services/api/wallet";

/** 管理员可配置的全站默认偏好；新用户和访客拿到就是这套值。 */
const MODEL_FIELDS: Array<{ key: (typeof DEFAULT_FIELDS)[number]; label: string; capability: "image" | "video" | "text" | "audio" | "file" }> = [
    { key: "imageModel", label: "生图模型", capability: "image" },
    { key: "videoModel", label: "视频模型", capability: "video" },
    { key: "textModel", label: "文本模型", capability: "text" },
    { key: "audioModel", label: "音频模型", capability: "audio" },
    { key: "fileModel", label: "文件模型", capability: "file" },
];

const DEFAULT_FIELDS = ["imageModel", "videoModel", "textModel", "audioModel", "fileModel", "resolution", "size", "quality", "count", "vquality", "videoSeconds", "canvasImageCount", "nodeRegenerateBehavior", "audioVoice", "audioFormat", "audioSpeed", "audioInstructions", "systemPrompt"] as const;

type DefaultsState = Partial<Pick<AiConfig, (typeof DEFAULT_FIELDS)[number]>>;

const EMPTY: DefaultsState = {};

export default function AdminDefaultsPage() {
    const { message } = App.useApp();
    const config = useConfigStore((state) => state.config);
    const openConfigDialog = useConfigStore((state) => state.openConfigDialog);
    const [defaults, setDefaults] = useState<DefaultsState>(EMPTY);
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);
    // 高级配置：中转站（BYOK）地址，保存到服务端设置表，立即生效。
    const [relay, setRelay] = useState<RelaySettings>({ baseUrl: "", consoleUrl: "", hostSuffix: "" });
    const [savingRelay, setSavingRelay] = useState(false);

    useEffect(() => {
        void fetchRelaySettings()
            .then((settings) => setRelay({ baseUrl: settings.baseUrl || "", consoleUrl: settings.consoleUrl || "", hostSuffix: settings.hostSuffix || "" }))
            .catch(() => null);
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

    const saveRelay = async () => {
        setSavingRelay(true);
        try {
            const next = await saveRelaySettings(relay);
            setRelay({ baseUrl: next.baseUrl || "", consoleUrl: next.consoleUrl || "", hostSuffix: next.hostSuffix || "" });
            message.success("中转站配置已保存，立即生效");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存中转站配置失败");
        } finally {
            setSavingRelay(false);
        }
    };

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
                    <p className="text-xs text-fg-muted">高级设置里可以维护提示词来源、WebDAV 和配置导入导出；其中「偏好设置」改的是管理员自己的偏好，不是全站默认。渠道与模型本身在「渠道管理」维护。</p>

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
                                </div>
                            </section>

                            <section className="rounded-xl border border-line bg-surface p-4">
                                <h2 className="mb-3 text-sm font-semibold text-fg">视频与画布</h2>
                                <div className="grid gap-4 md:grid-cols-2 xl:grid-cols-4">
                                    <Labeled label="视频清晰度">
                                        <Select
                                            className="w-full"
                                            value={(defaults.vquality as string) || "720"}
                                            options={[
                                                { value: "480", label: "480p" },
                                                { value: "720", label: "720p" },
                                                { value: "1080", label: "1080p" },
                                            ]}
                                            onChange={(value) => patch("vquality", value)}
                                        />
                                    </Labeled>
                                    <Labeled label="视频时长（秒）">
                                        <Input type="number" min={1} value={(defaults.videoSeconds as string) || "5"} onChange={(event) => patch("videoSeconds", event.target.value)} />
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
                            <section className="rounded-xl border border-line bg-surface p-4">
                                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                                    <div>
                                        <h2 className="text-sm font-semibold text-fg">高级配置 · 中转站（BYOK）</h2>
                                        <p className="mt-1 text-xs text-fg-muted">用户绑定自己的中转站账号后，这些地址用于校验令牌、查询余额和跳转后台。修改后立即生效，不需要重启。</p>
                                    </div>
                                    <Button loading={savingRelay} onClick={() => void saveRelay()}>
                                        保存高级配置
                                    </Button>
                                </div>
                                <div className="grid gap-4 md:grid-cols-2">
                                    <Labeled label="中转站 Base URL">
                                        <Input value={relay.baseUrl} placeholder="https://direct-iav.moai.wiki" onChange={(event) => setRelay((current) => ({ ...current, baseUrl: event.target.value }))} />
                                    </Labeled>
                                    <Labeled label="后台日志地址（留空自动用 Base URL + /console/log）">
                                        <Input value={relay.consoleUrl} placeholder="https://direct-iav.moai.wiki/console/log" onChange={(event) => setRelay((current) => ({ ...current, consoleUrl: event.target.value }))} />
                                    </Labeled>
                                    <Labeled label="走 BYOK 的域名后缀">
                                        <Input value={relay.hostSuffix} placeholder="moai.wiki" onChange={(event) => setRelay((current) => ({ ...current, hostSuffix: event.target.value }))} />
                                    </Labeled>
                                    <div className="flex items-end text-xs text-fg-faint">
                                        只有域名在该后缀下的渠道会使用用户自己的 key；其它渠道（如 xigua.com）继续扣平台点数。改地址后，已绑定的用户需要重新绑定。
                                    </div>
                                </div>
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

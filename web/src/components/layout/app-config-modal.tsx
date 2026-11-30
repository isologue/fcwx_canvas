"use client";

import { App, Button, Checkbox, Form, Input, Modal, Select, Tabs } from "antd";
import { Cloud, Download, Pencil, Plus, RefreshCw, Trash2, Upload, Wifi } from "lucide-react";
import { useEffect, useRef, useState } from "react";

import { ModelPicker } from "@/components/model-picker";
import { ConfigPromptSources } from "@/components/layout/config-prompt-sources";
import { exportAppConfig, importAppConfig } from "@/services/config-file";
import { fetchRelaySettings, saveRelaySettings, type RelaySettings } from "@/services/api/wallet";
import { normalizeAudioSpeedValue } from "@/lib/audio-generation";
import { computeMediaSize, inferMediaRatio, inferMediaScale, mediaScaleOptions, parseVideoResolution } from "@/lib/media-size";
import { useConfigStore, type AiConfig, type ConfigTabKey, type ModelCapability } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";

type ModelGroup = {
    capability: ModelCapability;
    modelKey: "imageModel" | "videoModel" | "textModel" | "audioModel";
    defaultLabel: string;
};


export function AppConfigPanel({ showDoneButton = false, initialTab = "prompt-sources" }: { showDoneButton?: boolean; initialTab?: ConfigTabKey }) {
    const { message } = App.useApp();
    const configInputRef = useRef<HTMLInputElement>(null);
    const [activeTab, setActiveTab] = useState<ConfigTabKey>(initialTab);
    const [testingWebdav, setTestingWebdav] = useState(false);
    const [syncingWebdav, setSyncingWebdav] = useState(false);
    // 中转站（BYOK）配置，仅管理员可见，保存后立即生效。
    const [relaySettings, setRelaySettings] = useState<RelaySettings>({ baseUrl: "", consoleUrl: "", hostPatterns: "" });
    const [savingRelay, setSavingRelay] = useState(false);
    const config = useConfigStore((state) => state.config);
    const webdav = useConfigStore((state) => state.webdav);
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const replaceSharedConfig = useConfigStore((state) => state.replaceSharedConfig);
    const updateWebdavConfig = useConfigStore((state) => state.updateWebdavConfig);
    const canManageConfig = useConfigStore((state) => state.canManageConfig);
    const canManageUrl = useConfigStore((state) => state.canManageUrl);
    const canManagePromptSources = useUserStore((state) => state.user?.role === "admin");
    /*
     * 托管模式：渠道由管理员在后台维护，普通用户只关心选哪个模型。
     * 这时不展示渠道地址、密钥和自定义脚本，避免把平台密钥配置暴露成用户可改的表单。
     */
    const isManaged = useConfigStore((state) => state.config.channels.some((channel) => channel.managedKey));
    const isAdminUser = useUserStore((state) => state.user?.role === "admin");
    const managedForUser = isManaged && !isAdminUser;
    const shouldPromptContinue = useConfigStore((state) => state.shouldPromptContinue);
    const setConfigDialogOpen = useConfigStore((state) => state.setConfigDialogOpen);
    const clearPromptContinue = useConfigStore((state) => state.clearPromptContinue);
    const webdavReady = Boolean(webdav.url.trim() && webdav.username.trim() && webdav.publicUrlPrefix.trim() && (webdav.password.trim() || webdav.passwordConfigured));
    useEffect(() => setActiveTab((initialTab === "prompt-sources" || initialTab === "webdav" || initialTab === "relay") && !canManagePromptSources ? "webdav" : initialTab), [canManagePromptSources, initialTab]);
    useEffect(() => {
        if (!canManagePromptSources) return;
        void fetchRelaySettings()
            .then((settings) => setRelaySettings({ baseUrl: settings.baseUrl || "", consoleUrl: settings.consoleUrl || "", hostPatterns: settings.hostPatterns || "" }))
            .catch(() => null);
    }, [canManagePromptSources]);
    const saveConfig = (nextConfig: AiConfig) => {
        (Object.keys(nextConfig) as Array<keyof AiConfig>).forEach((key) => updateConfig(key, nextConfig[key]));
    };

    const finishConfig = async () => {
        if (!canManageConfig) {
            setConfigDialogOpen(false);
            return;
        }
        const nextConfig = { ...config };
        const ready = nextConfig.channels.some((channel) => channel.baseUrl.trim() && channel.apiKey.trim() && channel.models.length);
        try {
            const response = await fetch("/api/shared-config", {
                method: "PUT",
                headers: { "content-type": "application/json" },
                body: JSON.stringify({ config: nextConfig, webdav }),
            });
            const payload = (await response.json()) as { code?: number; msg?: string; data?: { config?: AiConfig; webdav?: typeof webdav } };
            if (!response.ok || payload.code !== 0) throw new Error(payload.msg || "保存失败");
            if (payload.data?.config && payload.data?.webdav) {
                replaceSharedConfig({
                    config: payload.data.config,
                    webdav: payload.data.webdav,
                    canManage: true,
                    canManageUrl,
                });
            } else {
                saveConfig(nextConfig);
            }
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
            return;
        }
        setConfigDialogOpen(false);
        if (!ready) return;
        message.success(shouldPromptContinue ? "配置已保存，可以继续操作" : "配置已保存");
        clearPromptContinue();
    };

    const loadConfigFile = async (file: File) => {
        try {
            await importAppConfig(file, canManagePromptSources);
            message.success("配置与用户偏好已导入");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "配置文件读取失败");
        } finally {
            if (configInputRef.current) configInputRef.current.value = "";
        }
    };

    const testWebdav = async () => {
        if (!webdavReady) {
            message.error("请先填写 WebDAV 地址");
            return;
        }
        setTestingWebdav(true);
        try {
            const response = await fetch("/go-api/admin/storage/webdav/test", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(webdav) });
            const payload = await response.json() as { code?: number; msg?: string };
            if (!response.ok || payload.code !== 0) throw new Error(payload.msg || "WebDAV 连接测试失败");
            message.success(payload.msg || "WebDAV 连接可用");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "WebDAV 连接测试失败");
        } finally {
            setTestingWebdav(false);
        }
    };

    const syncWebdav = async () => {
        if (!webdavReady) {
            message.error("请先填写 WebDAV 地址");
            return;
        }
        setSyncingWebdav(true);
        try {
            const response = await fetch("/go-api/admin/storage/webdav/sync", { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(webdav) });
            const payload = await response.json() as { code?: number; msg?: string };
            if (!response.ok || payload.code !== 0) throw new Error(payload.msg || "WebDAV 全量同步失败");
            updateWebdavConfig("lastSyncedAt", new Date().toISOString());
            message.success(payload.msg || "WebDAV 全量同步完成");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "WebDAV 全量同步失败");
        } finally {
            setSyncingWebdav(false);
        }
    };

    const saveRelay = async () => {
        setSavingRelay(true);
        try {
            const next = await saveRelaySettings(relaySettings);
            setRelaySettings({ baseUrl: next.baseUrl || "", consoleUrl: next.consoleUrl || "", hostPatterns: next.hostPatterns || "" });
            message.success("中转站配置已保存，立即生效");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存中转站配置失败");
        } finally {
            setSavingRelay(false);
        }
    };

    return (
        <>
            {/* 托管模式下没有渠道与密钥可导入导出，这套操作会误导用户，直接隐藏。 */}
            {managedForUser ? null : (
                <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
                    <div className="text-xs text-fg-muted">JSON 文件包含 API Key{canManagePromptSources ? " 和 WebDAV 凭据" : ""}，请妥善保管。</div>
                    <div className="flex gap-2">
                        <Button icon={<Upload className="size-4" />} onClick={() => configInputRef.current?.click()}>
                            导入配置
                        </Button>
                        <Button icon={<Download className="size-4" />} onClick={() => void exportAppConfig(canManagePromptSources).catch((error) => message.error(error instanceof Error ? error.message : "配置导出失败"))}>
                            导出配置
                        </Button>
                        <input ref={configInputRef} type="file" accept="application/json,.json" className="hidden" onChange={(event) => event.target.files?.[0] && void loadConfigFile(event.target.files[0])} />
                    </div>
                </div>
            )}
            <Tabs
                activeKey={activeTab}
                onChange={(key) => setActiveTab(key as ConfigTabKey)}
                items={[
                    /* 偏好设置已移到「管理 → 默认配置」，这里只保留管理员的高级项。 */
                    ...(canManagePromptSources
                        ? [
                              {
                                  key: "prompt-sources",
                                  label: "提示词来源",
                                  children: <ConfigPromptSources />,
                              },
                          ]
                        : []),
                    ...(canManagePromptSources
                        ? [{
                            key: "webdav",
                            label: "WebDAV",
                            children: (
                            <Form layout="vertical" requiredMark={false}>
                                <section className="rounded-lg border border-line p-3">
                                    <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
                                        <div>
                                            <div className="flex items-center gap-2 text-sm font-semibold">
                                                <Cloud className="size-4" />
                                                媒体存储
                                            </div>
                                            <div className="mt-1 text-xs text-fg-muted">图片、视频、音频保留本地副本；主动上传的参考资源同步至 WebDAV，生成资源是否自动同步由下方开关控制。</div>
                                        </div>
                                        <div className="text-xs text-fg-muted">{webdav.lastSyncedAt ? `上次同步 ${formatWebdavTime(webdav.lastSyncedAt)}` : "尚未同步"}</div>
                                    </div>
                                    <Form.Item className="mb-4">
                                        <Checkbox checked={webdav.enabled} onChange={(event) => updateWebdavConfig("enabled", event.target.checked)}>启用 WebDAV 媒体存储</Checkbox>
                                    </Form.Item>
                                    <Form.Item className="mb-4" extra="默认关闭：生成资源仅保存到本地，需要作为 JSON 请求的公网参考资源时才转存 WebDAV。开启后自动同步生成资源；全量同步也遵循此开关。">
                                        <Checkbox checked={webdav.uploadGeneratedResources === true} onChange={(event) => updateWebdavConfig("uploadGeneratedResources", event.target.checked)}>生成资源上传 WebDAV</Checkbox>
                                    </Form.Item>
                                    <Form.Item label="存储模式" className="mb-4">
                                        <Select value={webdav.storageMode} options={[{ value: "local", label: "本地" }, { value: "webdav", label: "WebDAV" }, { value: "local+webdav", label: "本地 + WebDAV" }]} onChange={(value) => updateWebdavConfig("storageMode", value)} />
                                    </Form.Item>
                                    <div className="grid gap-4 md:grid-cols-2">
                                        <Form.Item label="WebDAV URL" className="mb-4 md:col-span-2">
                                            <Input value={webdav.url} placeholder="https://nas.example.com/webdav" onChange={(event) => updateWebdavConfig("url", event.target.value)} />
                                        </Form.Item>
                                        <Form.Item label="用户名" className="mb-4">
                                            <Input value={webdav.username} autoComplete="username" onChange={(event) => updateWebdavConfig("username", event.target.value)} />
                                        </Form.Item>
                                        <Form.Item label="密码" className="mb-4">
                                            <Input.Password value={webdav.password} placeholder={webdav.passwordConfigured ? "已配置，留空不修改" : "请输入密码或应用密码"} autoComplete="new-password" onChange={(event) => updateWebdavConfig("password", event.target.value)} />
                                        </Form.Item>
                                        <Form.Item label="根路径" className="mb-4 md:col-span-2" extra="文件会写到这个 DAV 目录下面（按用户/文件分层）">
                                            <Input value={webdav.directory} placeholder="chatgpt2api/images" onChange={(event) => updateWebdavConfig("directory", event.target.value)} />
                                        </Form.Item>
                                        <Form.Item label="公开访问前缀" className="mb-0 md:col-span-2" extra="填「根路径这个目录」对应的公开地址，不要带目录本身。例如根路径是 chatgpt2api/images、公开地址是 https://host/images，生成结果就是 https://host/images/<用户ID>/<文件>。">
                                            <Input value={webdav.publicUrlPrefix} placeholder="https://cdn.example.com/images" onChange={(event) => updateWebdavConfig("publicUrlPrefix", event.target.value)} />
                                        </Form.Item>
                                    </div>
                                    <div className="mt-4 flex flex-wrap items-center gap-2">
                                        <Button icon={<Wifi className="size-4" />} disabled={!webdavReady || syncingWebdav} loading={testingWebdav} onClick={() => void testWebdav()}>
                                            测试 WebDAV
                                        </Button>
                                        <Button type="primary" icon={<RefreshCw className="size-4" />} disabled={!webdavReady || testingWebdav} loading={syncingWebdav} onClick={() => void syncWebdav()}>
                                            {syncingWebdav ? "同步中" : "全量同步"}
                                        </Button>
                                    </div>
                                </section>
                            </Form>
                            ),
                        }]
                        : []),
                    ...(canManagePromptSources
                        ? [{
                            key: "relay",
                            label: "中转站",
                            children: (
                                <section className="rounded-lg border border-line p-3">
                                    <div className="mb-3 flex flex-wrap items-start justify-between gap-3">
                                        <div>
                                            <div className="flex items-center gap-2 text-sm font-semibold">
                                                <Cloud className="size-4" />
                                                中转站（BYOK）
                                            </div>
                                            <div className="mt-1 text-xs text-fg-muted">
                                                用户绑定自己的中转站账号后，这些地址用于校验令牌、查询余额和跳转后台；保存后立即生效，不需要重启。
                                            </div>
                                        </div>
                                        <Button type="primary" loading={savingRelay} onClick={() => void saveRelay()}>
                                            保存
                                        </Button>
                                    </div>
                                    <div className="grid gap-4 md:grid-cols-2">
                                        <div>
                                            <div className="mb-1.5 text-xs text-fg-muted">中转站 Base URL</div>
                                            <Input value={relaySettings.baseUrl} placeholder="https://direct-iav.moai.wiki" onChange={(event) => setRelaySettings((current) => ({ ...current, baseUrl: event.target.value }))} />
                                        </div>
                                        <div>
                                            <div className="mb-1.5 text-xs text-fg-muted">后台日志地址（留空自动用 Base URL + /console/log）</div>
                                            <Input value={relaySettings.consoleUrl} placeholder="https://direct-iav.moai.wiki/console/log" onChange={(event) => setRelaySettings((current) => ({ ...current, consoleUrl: event.target.value }))} />
                                        </div>
                                        <div>
                                            <div className="mb-1.5 text-xs text-fg-muted">走 BYOK 的渠道域名匹配</div>
                                            <Input value={relaySettings.hostPatterns} placeholder="*.moai.wiki,*.xigua.com,direct.liulian.com" onChange={(event) => setRelaySettings((current) => ({ ...current, hostPatterns: event.target.value }))} />
                                        </div>
                                        <div className="flex items-end text-xs text-fg-faint">
                                            逗号分隔，支持 *. 前缀（如 *.moai.wiki 会匹配 moai.wiki 及其子域）。匹配到的渠道使用用户自己的 key，其它渠道继续扣平台点数。改 Base URL 后，已绑定的用户需要重新绑定。
                                        </div>
                                    </div>
                                </section>
                            ),
                        }]
                        : []),
                ]}
            />
            {showDoneButton ? (
                <div className="mt-4 flex justify-end">
                    <Button type="primary" onClick={finishConfig}>
                        完成
                    </Button>
                </div>
            ) : null}
        </>
    );
}

export function AppConfigModal() {
    const isConfigOpen = useConfigStore((state) => state.isConfigOpen);
    const configTab = useConfigStore((state) => state.configTab);
    const setConfigDialogOpen = useConfigStore((state) => state.setConfigDialogOpen);
    const managed = useConfigStore((state) => state.config.channels.some((channel) => channel.managedKey));
    const isAdminUser = useUserStore((state) => state.user?.role === "admin");
    const managedForUser = managed && !isAdminUser;
    return (
        <Modal
            title={
                <div>
                    <div className="text-lg font-semibold">高级设置</div>
                    <div className="mt-1 text-xs font-normal text-fg-muted">提示词来源、WebDAV、中转站与配置导入导出</div>
                </div>
            }
            open={isConfigOpen}
            width={980}
            centered
            onCancel={() => setConfigDialogOpen(false)}
            styles={{ body: { maxHeight: "72vh", overflowY: "auto", paddingRight: 12 } }}
            footer={null}
        >
            <AppConfigPanel showDoneButton initialTab={configTab} />
        </Modal>
    );
}


function formatWebdavTime(value: string) {
    return new Date(value).toLocaleString("zh-CN", { month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit" });
}

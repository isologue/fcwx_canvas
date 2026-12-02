import { App, Button, Modal, Select, Switch, Tag } from "antd";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, Eye, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";
import { useState } from "react";
import { useTranslation } from "react-i18next";

import { PromptSourceEditorDrawer } from "./prompt-source-editor-drawer";
import { PromptSourceContentModal } from "./prompt-source-content-modal";
import { deletePromptSource, fetchPromptSourceSettings, PROMPT_SOURCE_INTERVALS, refreshAllSources, refreshSource, savePromptSource, togglePromptSource, updatePromptHomepageVisibility, updatePromptSourceSchedule } from "@/services/api/prompts";
import { createPromptSource, type PromptSource } from "@/services/api/prompt-source-presets";

const SETTINGS_QUERY_KEY = ["prompt-source-settings"];

export function ConfigPromptSources() {
    const { message, modal } = App.useApp();
    const { i18n, t } = useTranslation();
    const queryClient = useQueryClient();
    const settingsQuery = useQuery({ queryKey: SETTINGS_QUERY_KEY, queryFn: fetchPromptSourceSettings });
    const settings = settingsQuery.data;
    const sources = settings?.sources || [];
    const schedule = settings?.schedule || { intervalMinutes: 30, lastFetchedAt: "" };
    const [editingSource, setEditingSource] = useState<PromptSource | null>(null);
    const [failureSource, setFailureSource] = useState<PromptSource | null>(null);
    const [viewingId, setViewingId] = useState("");
    const [refreshingId, setRefreshingId] = useState("");
    const [refreshingAll, setRefreshingAll] = useState(false);
    const [savingPublicHomepage, setSavingPublicHomepage] = useState(false);
    const viewingSource = sources.find((item) => item.id === viewingId) || null;
    const intervalOptions = PROMPT_SOURCE_INTERVALS.map((value) => ({ value, label: t(`config.promptSources.intervals.${intervalKey(value)}`) }));

    const invalidateAll = async () => {
        await Promise.all([
            queryClient.invalidateQueries({ queryKey: SETTINGS_QUERY_KEY }),
            queryClient.invalidateQueries({ queryKey: ["prompts"] }),
            queryClient.invalidateQueries({ queryKey: ["side-panel-prompts"] }),
            queryClient.invalidateQueries({ queryKey: ["admin-prompt-resources"] }),
        ]);
    };

    const handleSave = async (source: PromptSource) => {
        try {
            await savePromptSource(source);
            await invalidateAll();
            message.success(t("common.saved"));
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
            throw error;
        }
    };

    const handleDelete = (source: PromptSource) => {
        modal.confirm({
            title: t("config.promptSources.deleteTitle", { name: source.name }),
            content: "删除来源会同时物理删除该来源的全部提示词正文、图片和删除标记，且不可恢复。",
            okText: t("common.delete"),
            okButtonProps: { danger: true },
            cancelText: t("common.cancel"),
            onOk: async () => {
                await deletePromptSource(source.id);
                await invalidateAll();
                message.success("来源及其全部资源已删除");
            },
        });
    };

    const handleRefreshOne = async (source: PromptSource) => {
        setRefreshingId(source.id);
        try {
            const result = await refreshSource(source.id);
            await invalidateAll();
            message.success(t("config.promptSources.refreshed", { name: source.name, count: result.count }));
        } catch (error) {
            await invalidateAll();
            message.error(error instanceof Error ? error.message : t("config.promptSources.refreshFailedCached"));
        } finally {
            setRefreshingId("");
        }
    };

    const handleRefreshAll = async () => {
        setRefreshingAll(true);
        try {
            const result = await refreshAllSources();
            await invalidateAll();
            if (result.failureCount) message.warning(t("config.promptSources.refreshPartial", { success: result.successCount, failed: result.failureCount }));
            else message.success(t("config.promptSources.refreshAllSuccess", { sources: result.successCount, total: result.total }));
        } catch (error) {
            message.error(error instanceof Error ? error.message : t("config.promptSources.refreshFailed"));
        } finally {
            setRefreshingAll(false);
        }
    };

    return (
        <div>
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                    <Switch
                        size="small"
                        checked={Boolean(settings?.publicHomepage)}
                        loading={savingPublicHomepage}
                        onChange={async (checked) => {
                            setSavingPublicHomepage(true);
                            try {
                                await updatePromptHomepageVisibility(checked);
                                await invalidateAll();
                                message.success(checked ? "已允许游客在首页看到提示词封面" : "已关闭首页公开展示");
                            } catch (error) {
                                message.error(error instanceof Error ? error.message : "保存失败");
                            } finally {
                                setSavingPublicHomepage(false);
                            }
                        }}
                    />
                    <div>
                        <div className="text-sm font-medium">允许首页公开展示</div>
                        <div className="text-xs text-fg-muted">开启后，未登录访客也能在首页看到启用来源的提示词封面；正文仍需登录查看。</div>
                    </div>
                </div>
                <Button type="primary" icon={<Plus className="size-4" />} onClick={() => setEditingSource(createPromptSource())}>{t("config.promptSources.add")}</Button>
            </div>
            <div className="space-y-2">
                {sources.map((source) => {
                    const status = settings?.statuses[source.id];
                    const partial = Boolean(status?.lastError && (status.failedCount || 0) > 0 && (status.totalCount || 0) > 0);
                    return (
                        <div key={source.id} className="rounded-lg border border-line p-3">
                            <div className="flex flex-wrap items-start justify-between gap-3">
                                <div className="min-w-0 flex-1">
                                    <div className="flex items-center gap-2"><span className="truncate font-medium">{source.name}</span>{status?.lastError ? <Tag color={partial ? "warning" : "error"} className="m-0">{partial ? "部分失败" : "同步失败"}</Tag> : status?.lastSuccessAt ? <Tag color="success" className="m-0">已同步</Tag> : <Tag className="m-0">未同步</Tag>}</div>
                                    <div className="mt-1 truncate text-xs text-fg-muted">{source.url}</div>
                                    <div className="mt-1 text-xs text-fg-muted">{status ? `${status.count} 条${status.failedCount ? ` · 失败 ${status.failedCount} 项` : ""} · ${status.lastSuccessAt ? new Date(status.lastSuccessAt).toLocaleString(i18n.language) : "暂无成功同步"}` : "暂无同步记录"}</div>
                                    {status?.lastError ? <div className="mt-1 line-clamp-2 text-xs text-red-500">{status.lastError}</div> : null}
                                </div>
                                <Switch checked={source.enabled} onChange={async (enabled) => { try { await togglePromptSource(source.id, enabled); await invalidateAll(); } catch (error) { message.error(error instanceof Error ? error.message : "保存失败"); } }} />
                            </div>
                            <div className="mt-3 flex flex-wrap justify-end gap-2">
                                <Button size="small" icon={<Eye className="size-3.5" />} onClick={() => setViewingId(source.id)}>{t("config.promptSources.view")}</Button>
                                {status?.failures?.length ? <Button size="small" icon={<AlertTriangle className="size-3.5" />} onClick={() => setFailureSource(source)}>失败记录 {status.failures.length}</Button> : null}
                                <Button size="small" icon={<RefreshCw className="size-3.5" />} loading={refreshingId === source.id} onClick={() => void handleRefreshOne(source)}>{t("config.promptSources.refresh")}</Button>
                                <Button size="small" icon={<Pencil className="size-3.5" />} onClick={() => setEditingSource(source)}>{t("config.promptSources.edit")}</Button>
                                <Button size="small" danger icon={<Trash2 className="size-3.5" />} onClick={() => handleDelete(source)}>{t("common.delete")}</Button>
                            </div>
                        </div>
                    );
                })}
            </div>
            <div className="mt-5 flex flex-wrap items-center justify-between gap-3 border-t border-line pt-4">
                <div>
                    <div className="text-sm font-medium">{t("config.promptSources.schedule")}</div>
                    <div className="mt-0.5 text-xs text-fg-muted">{schedule.lastFetchedAt ? t("config.promptSources.lastFetched", { time: new Date(schedule.lastFetchedAt).toLocaleString(i18n.language) }) : t("config.promptSources.neverFetched")}</div>
                </div>
                <div className="flex items-center gap-2">
                    <Select className="w-36" value={schedule.intervalMinutes} options={intervalOptions} onChange={async (value) => { await updatePromptSourceSchedule(value); await invalidateAll(); }} />
                    <Button icon={<RefreshCw className="size-4" />} loading={refreshingAll} onClick={() => void handleRefreshAll()}>{t("config.promptSources.refreshAll")}</Button>
                </div>
            </div>
            <PromptSourceEditorDrawer open={Boolean(editingSource)} source={editingSource} onSave={handleSave} onClose={() => setEditingSource(null)} />
            <PromptSourceContentModal source={viewingSource} onClose={() => setViewingId("")} />
            <Modal
                open={Boolean(failureSource)}
                onCancel={() => setFailureSource(null)}
                footer={null}
                width={620}
                title={failureSource ? `${failureSource.name} · 失败记录` : "失败记录"}
            >
                <div className="thin-scrollbar max-h-[65vh] space-y-2 overflow-y-auto pr-1">
                    {(failureSource ? settings?.statuses[failureSource.id]?.failures || [] : []).map((failure) => (
                        <div key={`${failure.identityKey}-${failure.kind}`} className="rounded-lg border border-line p-3">
                            <div className="flex flex-wrap items-center gap-2">
                                <Tag color={failure.kind === "image" ? "warning" : "error"} className="m-0">
                                    {failure.kind === "image" ? "图片失败（提示词已导入）" : "提示词失败"}
                                </Tag>
                                <span className="font-medium text-fg">{failure.title || failure.promptId}</span>
                            </div>
                            <div className="mt-1 break-all text-xs text-fg-muted">{failure.error}</div>
                            <div className="mt-1 text-[11px] text-fg-faint">{failure.promptId}{failure.updatedAt ? ` · ${new Date(failure.updatedAt).toLocaleString(i18n.language)}` : ""}</div>
                        </div>
                    ))}
                    {!(failureSource && settings?.statuses[failureSource.id]?.failures?.length) ? <div className="py-10 text-center text-sm text-fg-faint">暂无失败记录</div> : null}
                </div>
            </Modal>
        </div>
    );
}

function intervalKey(value: number) {
    if (value === 0) return "disabled";
    if (value === 30) return "minutes30";
    if (value === 60) return "hour1";
    if (value === 360) return "hours6";
    return "hours24";
}

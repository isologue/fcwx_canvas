"use client";

import { useCallback, useEffect, useState } from "react";
import { App, Button, Input, Modal, Select, Space, Table, Tag } from "antd";
import type { ColumnsType } from "antd/es/table";
import { ChevronDown, ChevronUp, RefreshCw } from "lucide-react";

import { AdminRequired } from "@/components/layout/admin-required";

type AiCallKind = "image" | "video" | "audio" | "text" | "other";
type AiCallStatus = "pending" | "success" | "failed";

type AiCallLog = {
    id: string;
    userId: string;
    username: string;
    kind: AiCallKind;
    model: string;
    apiPath: string;
    status: AiCallStatus;
    reason: string;
    requestParams: unknown | null;
    responseResult: unknown | null;
    errorMessage: string | null;
    durationSeconds: number | null;
    upstreamDurationSeconds: number | null;
    localProcessingDurationSeconds: number | null;
    createdAt: string;
    updatedAt: string;
};

function callKindLabel(log: AiCallLog) {
    const kind = (log.requestParams as { fileKind?: string } | null)?.fileKind;
    return log.kind === "other" && (kind === "ppt" || kind === "psd" || kind === "svg") ? (kind === "ppt" ? "PPTX" : kind.toUpperCase()) + " 文件" : KIND_META[log.kind].label;
}

const KIND_META: Record<AiCallKind, { label: string; color: string }> = {
    image: { label: "图片", color: "blue" },
    video: { label: "视频", color: "purple" },
    audio: { label: "音频", color: "cyan" },
    text: { label: "文本", color: "geekblue" },
    other: { label: "其他（含文件）", color: "default" },
};

const STATUS_META: Record<AiCallStatus, { label: string; color: string }> = {
    pending: { label: "处理中", color: "processing" },
    success: { label: "成功", color: "success" },
    failed: { label: "失败", color: "error" },
};

export default function AdminAiLogsPage() {
    const { message } = App.useApp();
    const [logs, setLogs] = useState<AiCallLog[]>([]);
    const [loading, setLoading] = useState(false);
    const [total, setTotal] = useState(0);
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(20);
    const [kind, setKind] = useState<AiCallKind | undefined>(undefined);
    const [status, setStatus] = useState<AiCallStatus | undefined>(undefined);
    const [keyword, setKeyword] = useState("");
    const [detail, setDetail] = useState<AiCallLog | null>(null);

    const load = useCallback(async (silent = false) => {
        if (!silent) setLoading(true);
        try {
            const query = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
            if (kind) query.set("kind", kind);
            if (status) query.set("status", status);
            if (keyword.trim()) query.set("keyword", keyword.trim());
            const payload = (await fetch(`/go-api/admin/ai-logs?${query.toString()}`, { cache: "no-store" }).then((res) => res.json())) as {
                code: number;
                msg?: string;
                data?: { logs?: AiCallLog[]; total?: number };
            };
            if (payload.code !== 0) throw new Error(payload.msg || "加载失败");
            setLogs(payload.data?.logs || []);
            setTotal(payload.data?.total || 0);
        } catch (error) {
            if (!silent) message.error(error instanceof Error ? error.message : "加载失败");
        } finally {
            if (!silent) setLoading(false);
        }
    }, [page, pageSize, kind, status, keyword, message]);

    useEffect(() => {
        void load();
    }, [load]);

    // 画布里的异步任务会在后台完成，日志页保持静默刷新，切出去也能看到新记录。
    useEffect(() => {
        const timer = window.setInterval(() => {
            if (document.visibilityState === "visible") void load(true);
        }, 10_000);
        return () => window.clearInterval(timer);
    }, [load]);

    const columns: ColumnsType<AiCallLog> = [
        { title: "时间", dataIndex: "createdAt", key: "createdAt", width: 180, render: (value: string) => new Date(value).toLocaleString("zh-CN") },
        { title: "用户", dataIndex: "username", key: "username", width: 140 },
        {
            title: "类型",
            dataIndex: "kind",
            key: "kind",
            width: 90,
            render: (value: AiCallKind, log: AiCallLog) => <Tag color={KIND_META[value].color}>{callKindLabel(log)}</Tag>,
        },
        { title: "模型", dataIndex: "model", key: "model", ellipsis: true, render: (value: string) => value || <span className="text-fg-faint">—</span> },
        {
            title: "状态",
            dataIndex: "status",
            key: "status",
            width: 100,
            render: (value: AiCallStatus) => <Tag color={STATUS_META[value].color}>{STATUS_META[value].label}</Tag>,
        },
        {
            title: "上游结果耗时",
            dataIndex: "upstreamDurationSeconds",
            key: "upstreamDurationSeconds",
            width: 130,
            render: (value: number | null) => displayDurationSeconds(value),
        },
        {
            title: "本地处理耗时",
            dataIndex: "localProcessingDurationSeconds",
            key: "localProcessingDurationSeconds",
            width: 130,
            render: (value: number | null) => displayDurationSeconds(value),
        },
        {
            title: "操作",
            key: "actions",
            width: 90,
            render: (_, record) => (
                <Button size="small" onClick={() => setDetail(record)}>
                    详情
                </Button>
            ),
        },
    ];

    return (
        <AdminRequired>
            <main className="h-full overflow-auto bg-background text-fg">
                <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-6 py-10">
                    <div className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-6">
                        <div>
                            <div className="text-xs text-fg-muted">超级管理员</div>
                            <h1 className="mt-3 text-3xl font-semibold">AI 调用日志</h1>
                            <p className="mt-2 text-sm text-fg-muted">查看所有用户的 AI 生成调用记录，方便管理与排查。</p>
                        </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                        <Select
                            placeholder="全部类型"
                            allowClear
                            value={kind}
                            onChange={(value) => {
                                setKind(value);
                                setPage(1);
                            }}
                            className="w-32"
                            options={(Object.keys(KIND_META) as AiCallKind[]).map((k) => ({ label: KIND_META[k].label, value: k }))}
                        />
                        <Select
                            placeholder="全部状态"
                            allowClear
                            value={status}
                            onChange={(value) => {
                                setStatus(value);
                                setPage(1);
                            }}
                            className="w-32"
                            options={(Object.keys(STATUS_META) as AiCallStatus[]).map((s) => ({ label: STATUS_META[s].label, value: s }))}
                        />
                        <Input.Search
                            placeholder="搜索用户名 / 模型 / 原因 / 接口路径"
                            value={keyword}
                            onChange={(event) => setKeyword(event.target.value)}
                            onSearch={() => {
                                setPage(1);
                                void load();
                            }}
                            className="w-72"
                            allowClear
                        />
                        <Button icon={<RefreshCw className="size-4" />} onClick={() => void load()}>
                            刷新
                        </Button>
                    </div>

                    <Table
                        rowKey="id"
                        loading={loading}
                        columns={columns}
                        dataSource={logs}
                        pagination={{
                            current: page,
                            pageSize,
                            total,
                            showSizeChanger: true,
                            showTotal: (count) => `共 ${count} 条`,
                            onChange: (nextPage, nextSize) => {
                                setPage(nextPage);
                                setPageSize(nextSize);
                            },
                        }}
                    />
                </div>

                <Modal title="调用详情" open={Boolean(detail)} footer={null} onCancel={() => setDetail(null)} width={900} destroyOnHidden>
                    {detail ? (
                        <div className="flex flex-col gap-3 text-sm">
                            <DetailRow label="时间" value={new Date(detail.createdAt).toLocaleString("zh-CN")} />
                            <DetailRow label="用户" value={detail.username} />
                            <DetailRow label="类型" value={callKindLabel(detail)} />
                            <DetailRow label="模型" value={detail.model || "—"} />
                            <DetailRow label="API接口路径" value={detail.apiPath || "—"} />
                            <DetailRow label="状态" value={STATUS_META[detail.status].label} />
                            <DetailRow label="上游结果耗时" value={displayDurationSeconds(detail.upstreamDurationSeconds)} />
                            <DetailRow label="本地处理耗时" value={displayDurationSeconds(detail.localProcessingDurationSeconds)} />
                            <DetailRow label="生成总耗时" value={displayDurationSeconds(detail.durationSeconds)} />
                            <DetailRow label="原因" value={detail.reason || "—"} />
                            {detail.errorMessage ? <DetailRow label="错误信息" value={detail.errorMessage} /> : null}
                            <MediaPreview userId={detail.userId} kind={detail.kind} result={detail.responseResult} />
                            {detail.kind === "image" ? <ImageRequestSettings requestParams={detail.requestParams} /> : null}
                            <DetailBlock label="请求参数" value={detail.requestParams} />
                            <DetailBlock label="返回结果" value={detail.responseResult} />
                            {detail.requestParams === null && detail.responseResult === null ? (
                                <div className="rounded-lg border border-dashed border-line px-3 py-3 text-xs text-fg-muted">
                                    该记录没有请求参数和返回结果（可能是早期记录，或该次调用未上报）。
                                </div>
                            ) : null}
                        </div>
                    ) : null}
                </Modal>
            </main>
        </AdminRequired>
    );
}

function ImageRequestSettings({ requestParams }: { requestParams: unknown }) {
    const params = requestParams && typeof requestParams === "object" ? (requestParams as Record<string, unknown>) : {};
    const nestedParams = params.params && typeof params.params === "object" && !Array.isArray(params.params) ? (params.params as Record<string, unknown>) : {};
    const imageConfig = params.imageConfig && typeof params.imageConfig === "object" && !Array.isArray(params.imageConfig) ? (params.imageConfig as Record<string, unknown>) : {};
    const size = nestedParams.size ?? params.size;
    const quality = nestedParams.quality ?? params.quality;
    const aspectRatio = nestedParams.aspectRatio ?? params.aspectRatio ?? imageConfig.aspectRatio ?? imageRatioFromSize(size);
    return (
        <div className="flex flex-col gap-2">
            <div className="text-fg-muted">生图配置</div>
            <DetailRow label="尺寸" value={displayRequestParam(size)} />
            <DetailRow label="宽高比" value={displayRequestParam(aspectRatio)} />
            <DetailRow label="质量" value={displayRequestParam(quality)} />
        </div>
    );
}

function imageRatioFromSize(value: unknown) {
    if (typeof value !== "string") return undefined;
    const match = value.trim().match(/^(\d+)x(\d+)$/i);
    if (!match) return value.includes(":") ? value : undefined;
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (!width || !height) return undefined;
    const divisor = greatestCommonDivisor(width, height);
    return `${width / divisor}:${height / divisor}`;
}

function greatestCommonDivisor(a: number, b: number): number {
    return b ? greatestCommonDivisor(b, a % b) : a;
}

function displayDurationSeconds(value: number | null | undefined) {
    return typeof value === "number" && Number.isFinite(value) ? `${value.toLocaleString("zh-CN", { maximumFractionDigits: 3 })} s` : "—";
}

function displayRequestParam(value: unknown) {
    if (typeof value === "string" && value.trim()) return value;
    if (typeof value === "number" || typeof value === "boolean") return String(value);
    return "未传递";
}

function DetailRow({ label, value }: { label: string; value: string }) {
    return (
        <div className="flex gap-3">
            <div className="w-24 shrink-0 whitespace-nowrap text-fg-muted">{label}</div>
            <div className="min-w-0 break-words">{value}</div>
        </div>
    );
}

function DetailBlock({ label, value }: { label: string; value: unknown }) {
    const [expanded, setExpanded] = useState(false);
    if (value === null || value === undefined) return null;
    const curl = value && typeof value === "object" && (value as { __format?: unknown }).__format === "curl" && typeof (value as { command?: unknown }).command === "string"
        ? (value as { command: string }).command
        : "";
    const text = curl || (JSON.stringify(value, null, 2) ?? String(value));
    const canExpand = text.length > 4000;
    const displayed = canExpand && !expanded ? `${text.slice(0, 4000)}\n...` : text;
    return (
        <div className="flex flex-col gap-1">
            <div className="flex items-center justify-between gap-3">
                <div className="text-fg-muted">{label}{curl ? "（curl）" : ""}</div>
                {canExpand ? (
                    <Button type="text" size="small" icon={expanded ? <ChevronUp className="size-3.5" /> : <ChevronDown className="size-3.5" />} onClick={() => setExpanded((current) => !current)}>
                        {expanded ? "收起" : "展开全部"}
                    </Button>
                ) : null}
            </div>
            <pre className={`${expanded ? "max-h-[65vh]" : "max-h-64"} overflow-auto whitespace-pre-wrap break-all rounded-lg bg-subtle p-3 text-xs-hover`}>{displayed}</pre>
        </div>
    );
}

// 从日志响应的嵌套结构中抽出本地媒体 storageKey，兼容 upstreamResponse/localResult 包装。
function extractStorageKeys(result: unknown, depth = 0): string[] {
    if (!result || typeof result !== "object" || depth > 5) return [];
    const values = Array.isArray(result) ? result : Object.values(result as Record<string, unknown>);
    const direct = Array.isArray(result) ? [] : typeof (result as Record<string, unknown>).storageKey === "string" ? [(result as Record<string, unknown>).storageKey as string] : [];
    return [...new Set([...direct, ...values.flatMap((value) => extractStorageKeys(value, depth + 1))])];
}

function MediaPreview({ userId, kind, result }: { userId: string; kind: AiCallKind; result: unknown }) {
    const keys = extractStorageKeys(result);
    if (!keys.length) {
        if (kind === "audio") {
            return <div className="rounded-lg border border-dashed border-line px-3 py-2 text-xs text-fg-muted">音频调用未记录可回放文件，仅有下方元信息。</div>;
        }
        return null;
    }
    return (
        <div className="flex flex-col gap-2">
            <div className="text-fg-muted">生成结果预览</div>
            <div className="flex flex-wrap gap-3">
                {keys.map((key) => (
                    <MediaItem key={key} userId={userId} storageKey={key} kind={kind} />
                ))}
            </div>
        </div>
    );
}

function MediaItem({ userId, storageKey, kind }: { userId: string; storageKey: string; kind: AiCallKind }) {
    const [url, setUrl] = useState<string | null>(null);
    const [failed, setFailed] = useState(false);

    useEffect(() => {
        let revoked = false;
        let objectUrl = "";
        void (async () => {
            try {
                const res = await fetch(`/go-api/admin/storage?userId=${encodeURIComponent(userId)}&key=${encodeURIComponent(storageKey)}`, { cache: "no-store" });
                if (!res.ok) throw new Error("not found");
                const blob = await res.blob();
                if (revoked) return;
                objectUrl = URL.createObjectURL(blob);
                setUrl(objectUrl);
            } catch {
                if (!revoked) setFailed(true);
            }
        })();
        return () => {
            revoked = true;
            if (objectUrl) URL.revokeObjectURL(objectUrl);
        };
    }, [userId, storageKey]);

    if (failed) {
        return <div className="flex h-24 w-24 items-center justify-center rounded-lg border border-dashed border-line text-center text-xs text-fg-faint">文件已删除</div>;
    }
    if (!url) {
        return <div className="flex h-24 w-24 items-center justify-center rounded-lg bg-subtle text-xs text-fg-faint">加载中…</div>;
    }
    if (kind === "video") {
        return <video src={url} controls className="max-h-64 max-w-full rounded-lg" />;
    }
    if (kind === "audio") {
        return <audio src={url} controls className="w-full" />;
    }
    return (
        <a href={url} target="_blank" rel="noreferrer">
            <img src={url} alt="生成结果" className="max-h-48 rounded-lg border border-line object-contain" />
        </a>
    );
}

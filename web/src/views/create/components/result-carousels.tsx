"use client";

import { useEffect, useRef, useState } from "react";
import { Image, Tooltip } from "antd";
import { Brush, ChevronLeft, ChevronRight, Download, FileStack, Grid2x2 } from "lucide-react";
import { motion } from "motion/react";

import type { GeneratedImage, ImageGenerationLogItem, ItemRequestMeta, LogMediaResult } from "@/types/image-generation";
import { DotMatrixLoader } from "./dot-matrix-loader";

const TEXT_MUTED = "text-fg-muted";

const QUALITY_LABELS: Record<string, string> = { auto: "自动匹配", low: "低", medium: "中", high: "高", max: "最高" };
const KIND_LABELS: Record<string, string> = { ppt: "PPTX", psd: "PSD", svg: "SVG" };

/** 结果下方那行小字：用了什么模型、什么画质/分辨率/比例。 */
function MetaLine({ meta }: { meta?: ItemRequestMeta }) {
    if (!meta) return null;
    // 模型 ID 形如 "<channelId>::<modelName>"，只展示模型名本身。
    const model = meta.model ? meta.model.split("::").pop() : "";
    const resolution = meta.resolution ? (/^\d+$/.test(meta.resolution) ? `${meta.resolution}p` : meta.resolution === "auto" ? "自动" : meta.resolution) : "";
    const parts = [
        model,
        meta.kind ? KIND_LABELS[meta.kind] || meta.kind : "",
        meta.quality ? QUALITY_LABELS[meta.quality] || meta.quality : "",
        resolution,
        meta.seconds ? `${meta.seconds}s` : "",
        meta.size ? (meta.size === "auto" ? "自动" : meta.size) : "",
    ].filter(Boolean);
    if (!parts.length) return null;
    const text = parts.join(" · ");
    return (
        <div data-testid="result-meta" className="max-w-[560px] truncate px-1 text-center text-xs text-fg-faint" title={text}>
            {text}
        </div>
    );
}

export type QuickVideoResult = LogMediaResult;
export type QuickFileResult = LogMediaResult;
/** 耗时展示：60 秒内用秒，超过用分秒。 */
function formatElapsed(ms: number) {
    const total = Math.max(0, Math.round(ms / 1000));
    if (total < 60) return `${total}s`;
    return `${Math.floor(total / 60)}m${String(total % 60).padStart(2, "0")}s`;
}

/** 每秒刷新一次的时钟，只在生成中才走。 */
function useElapsedClock(active: boolean) {
    const [now, setNow] = useState(() => Date.now());
    useEffect(() => {
        if (!active) return;
        setNow(Date.now());
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [active]);
    return now;
}

/** 生成中的耗时文案：等待结果 X，本地处理阶段再补一段。 */
export function PendingElapsedText({ startedAt, resultReceivedAt, phase }: { startedAt?: number; resultReceivedAt?: number; phase?: string }) {
    const now = useElapsedClock(true);
    const waitingMs = startedAt ? Math.max(0, now - startedAt - (phase === "rendering" && resultReceivedAt ? now - resultReceivedAt : 0)) : 0;
    const renderMs = phase === "rendering" && resultReceivedAt ? Math.max(0, now - resultReceivedAt) : 0;
    return (
        <span className="text-[11px] tabular-nums text-fg-faint">
            等待结果 {formatElapsed(waitingMs)}
            {phase === "rendering" ? ` · 本地处理 ${formatElapsed(renderMs)}` : ""}
        </span>
    );
}

/** 图片生成中的卡片：阶段文案 + 等待耗时。 */
function ImagePendingCard({ item }: { item?: ImageGenerationLogItem }) {
    const pending = Boolean(item && item.status !== "success" && item.status !== "failed");
    const now = useElapsedClock(pending);
    const waitingMs = Math.max(item?.waitingDurationMs || 0, item?.taskCreatedAt ? now - item.taskCreatedAt : 0);
    const renderMs = item?.status === "rendering" && item.resultReceivedAt ? Math.max(item.renderDurationMs || 0, now - item.resultReceivedAt) : 0;
    const waitingOnly = item?.status === "rendering" ? Math.max(0, waitingMs - renderMs) : waitingMs;
    const progress = typeof item?.progress === "number" && item.progress > 0 ? item.progress : undefined;
    const label = item?.status === "creating" ? "正在创建任务" : item?.status === "rendering" ? "正在保存并渲染图片" : progress !== undefined ? `当前进度 ${progress}%` : "等待上游返回进度";
    return (
        <DotMatrixLoader
            label={label}
            detail={`等待结果 ${formatElapsed(waitingOnly)}${item?.status === "rendering" ? ` · 本地处理 ${formatElapsed(renderMs)}` : ""}`}
            progress={progress}
        />
    );
}

/** 视频生成中的卡片。 */
function VideoPendingCard({ video }: { video?: QuickVideoResult }) {
    const pending = Boolean(video && video.status === "pending");
    const now = useElapsedClock(pending);
    const startedAt = video?.taskCreatedAt || (video?.task as { createdAt?: number } | undefined)?.createdAt;
    const renderMs = video?.phase === "rendering" && video.resultReceivedAt ? Math.max(0, now - video.resultReceivedAt) : 0;
    const waitingMs = startedAt ? Math.max(0, now - startedAt - renderMs) : 0;
    const progress = typeof video?.progress === "number" && video.progress > 0 ? video.progress : undefined;
    const label = video?.phase === "rendering" ? "上游已完成，正在转存并渲染视频" : progress !== undefined ? `当前进度 ${progress}%` : "等待上游返回进度";
    return (
        <DotMatrixLoader
            label={label}
            detail={`等待结果 ${formatElapsed(waitingMs)}${video?.phase === "rendering" ? ` · 本地处理 ${formatElapsed(renderMs)}` : ""}`}
            progress={progress}
            onDark
        />
    );
}

/** 文件生成中的卡片。 */
function FilePendingCard({ file }: { file?: QuickFileResult }) {
    const pending = Boolean(file && file.status === "pending");
    const now = useElapsedClock(pending);
    const renderMs = file?.phase === "rendering" && file.resultReceivedAt ? Math.max(0, now - file.resultReceivedAt) : 0;
    const waitingMs = file?.taskCreatedAt ? Math.max(0, now - file.taskCreatedAt - renderMs) : 0;
    const progress = typeof file?.progress === "number" && file.progress > 0 ? file.progress : undefined;
    return (
        <DotMatrixLoader
            label={file?.phase === "rendering" ? "文件已完成，正在转存" : "正在生成文件，通常需要 3–7 分钟"}
            detail={`已等待 ${formatElapsed(waitingMs)}${file?.phase === "rendering" ? ` · 本地处理 ${formatElapsed(renderMs)}` : ""}`}
            progress={progress}
        />
    );
}

/**
 * 3D 封面流：中间完整展示，两侧 rotateY + 缩放 + 淡出，像退回背景。
 * 内容与尺寸由调用方给，图片/视频/文件三种结果共用同一套动效。
 */
function Coverflow({
    count,
    index,
    onIndex,
    sizeOf,
    renderCard,
    footer,
}: {
    count: number;
    index: number;
    onIndex: (index: number) => void;
    sizeOf: (index: number) => { width: number; height: number };
    renderCard: (index: number, active: boolean) => React.ReactNode;
    footer?: React.ReactNode;
}) {
    const move = (delta: number) => onIndex(Math.min(count - 1, Math.max(0, index + delta)));

    // 按住左右拖动切换：滑动超过一个阈值就翻一张。
    // 注意不要用 setPointerCapture：捕获之后 click 会被重定向到容器，
    // 里面 antd Image 的点击放大就收不到事件了。
    const dragRef = useRef<{ x: number } | null>(null);
    const draggedRef = useRef(false);
    const [dragging, setDragging] = useState(false);

    const endDrag = () => {
        dragRef.current = null;
        setDragging(false);
        // 拖完紧跟着的那次 click 不要当成点击（否则会误触预览或切换）。
        if (draggedRef.current) window.setTimeout(() => (draggedRef.current = false), 0);
    };

    return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2">
            <div
                className={`relative flex w-full flex-1 select-none items-center justify-center overflow-hidden ${count > 1 ? (dragging ? "cursor-grabbing" : "cursor-grab") : ""}`}
                style={{ perspective: "1700px" }}
                onPointerDown={(event) => {
                    if (count <= 1) return;
                    if ((event.target as HTMLElement).closest("button")) return;
                    dragRef.current = { x: event.clientX };
                    draggedRef.current = false;
                    setDragging(true);
                }}
                onPointerMove={(event) => {
                    const drag = dragRef.current;
                    if (!drag || draggedRef.current) return;
                    // 一次拖拽只翻一张：过阈值翻页后就不再响应，直到松手。
                    if (Math.abs(event.clientX - drag.x) < 60) return;
                    draggedRef.current = true;
                    if (event.clientX < drag.x) move(1);
                    else move(-1);
                }}
                onPointerUp={endDrag}
                onPointerCancel={endDrag}
                onPointerLeave={endDrag}
                onDragStart={(event) => event.preventDefault()}
                onClickCapture={(event) => {
                    if (!draggedRef.current) return;
                    event.stopPropagation();
                    event.preventDefault();
                }}
            >
                {Array.from({ length: count }, (_, i) => {
                    const offset = i - index;
                    const abs = Math.abs(offset);
                    const sign = Math.sign(offset);
                    const size = sizeOf(i);
                    return (
                        <motion.div
                            key={i}
                            className="absolute overflow-hidden rounded-xl border border-line bg-surface shadow-xl"
                            style={{ width: `min(${Math.round(size.width)}px, 44vw)`, height: `min(${Math.round(size.height)}px, 54vh)`, zIndex: 20 - abs }}
                            animate={{
                                x: sign * (abs === 1 ? 300 : abs === 2 ? 520 : 700),
                                rotateY: -sign * (abs === 1 ? 34 : 46),
                                scale: abs === 0 ? 1 : abs === 1 ? 0.82 : 0.68,
                                // 不淡出：两侧图保持原色，只靠透视和缩放表达前后关系。
                                opacity: 1,
                            }}
                            transition={{ type: "spring", stiffness: 240, damping: 28 }}
                            onClick={() => {
                                if (abs === 1 || abs === 2) onIndex(i);
                            }}
                        >
                            {renderCard(i, abs === 0)}
                        </motion.div>
                    );
                })}

                {count > 1 ? (
                    <>
                        <button
                            type="button"
                            aria-label="上一张"
                            disabled={index === 0}
                            onClick={() => move(-1)}
                            className="absolute left-1 top-1/2 z-30 flex size-10 -translate-y-1/2 items-center justify-center rounded-full border border-line bg-surface shadow-md transition hover:bg-surface-hover disabled:opacity-30 sm:left-4"
                        >
                            <ChevronLeft className="size-5 text-fg-muted" />
                        </button>
                        <button
                            type="button"
                            aria-label="下一张"
                            disabled={index === count - 1}
                            onClick={() => move(1)}
                            className="absolute right-1 top-1/2 z-30 flex size-10 -translate-y-1/2 items-center justify-center rounded-full border border-line bg-surface shadow-md transition hover:bg-surface-hover disabled:opacity-30 sm:right-4"
                        >
                            <ChevronRight className="size-5 text-fg-muted" />
                        </button>
                    </>
                ) : null}
            </div>

            {count > 1 ? (
                <div className="flex items-center gap-1.5">
                    {Array.from({ length: count }, (_, i) => (
                        <button
                            key={i}
                            type="button"
                            aria-label={`第 ${i + 1} 张`}
                            onClick={() => onIndex(i)}
                            className={`size-1.5 rounded-full transition ${i === index ? "bg-fg" : "bg-line-strong opacity-40"}`}
                        />
                    ))}
                </div>
            ) : null}

            {footer}
        </div>
    );
}

/** 追加新结果时，自动把视图切到第一张新内容。 */
function useFollowTail(count: number) {
    const [index, setIndex] = useState(0);
    const prev = useRef(count);
    useEffect(() => {
        if (count > prev.current) setIndex(prev.current);
        prev.current = count;
    }, [count]);
    useEffect(() => {
        if (index > count - 1) setIndex(Math.max(0, count - 1));
    }, [count, index]);
    return [index, setIndex] as const;
}

/** 图片结果。 */
export function ResultCarousel({
    items,
    fallbackMeta,
    onSave,
    onReference,
    onDownload,
    onRetry,
    onCancel,
    onRefresh,
    onSplit,
    onMaskEdit,
}: {
    items: ImageGenerationLogItem[];
    fallbackMeta?: ItemRequestMeta;
    onSave: (image: GeneratedImage) => void;
    onReference: (image: GeneratedImage) => void;
    onDownload: (image: GeneratedImage, index: number) => void;
    onRetry?: (item: ImageGenerationLogItem) => void;
    onCancel?: (item: ImageGenerationLogItem) => void;
    onRefresh?: (item: ImageGenerationLogItem) => void;
    /** 图片节点同款：按行列切分、蒙版局部修改。 */
    onSplit?: (item: ImageGenerationLogItem) => void;
    onMaskEdit?: (item: ImageGenerationLogItem) => void;
}) {
    const [index, setIndex] = useFollowTail(items.length);
    const active = items[index];
    return (
        <Coverflow
            count={items.length}
            index={index}
            onIndex={setIndex}
            sizeOf={(i) => {
                const image = items[i]?.image;
                const ratio = image?.width && image?.height ? image.width / image.height : 0.75;
                const width = Math.min(620, 430 * ratio);
                return { width, height: width / ratio };
            }}
            renderCard={(i, isActive) => {
                const item = items[i];
                return (
                    <div className="flex size-full items-center justify-center bg-subtle">
                        {item?.image?.dataUrl ? (
                            isActive ? (
                                // 只有中间那张挂预览，两侧点击用于切换。
                                <Image src={item.image.dataUrl} alt="" className="size-full object-contain" rootClassName="!size-full" preview={{ mask: null }} />
                            ) : (
                                <img src={item.image.dataUrl} alt="" className="size-full object-contain" draggable={false} />
                            )
                        ) : item?.image?.resourceDeleted ? (
                            <div className="px-4 text-center text-xs text-fg-faint">原图已清理</div>
                        ) : item?.status === "failed" ? (
                            <div className="px-4 text-center text-xs text-red-600">{item.error || "生成失败"}</div>
                        ) : (
                            <ImagePendingCard item={item} />
                        )}
                    </div>
                );
            }}
            footer={
                <div className="flex flex-col items-center gap-1">
                    <MetaLine meta={active?.requestMeta || fallbackMeta} />
                    {active && (active.status === "failed" || active.status === "waiting" || active.status === "creating") ? (
                        <div className="flex items-center gap-1">
                            {active.status === "failed" ? (
                                <button type="button" onClick={() => onRetry?.(active)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                                    <span className={TEXT_MUTED}>重试</span>
                                </button>
                            ) : (
                                <>
                                    <button type="button" onClick={() => onRefresh?.(active)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                                        <span className={TEXT_MUTED}>刷新</span>
                                    </button>
                                    <button type="button" onClick={() => onCancel?.(active)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                                        <span className={TEXT_MUTED}>取消</span>
                                    </button>
                                </>
                            )}
                        </div>
                    ) : null}
                    {active?.image ? (
                        <div className="flex items-center gap-1">
                            <button type="button" onClick={() => onSave(active.image!)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                                <span className={TEXT_MUTED}>存为资产</span>
                            </button>
                            <button type="button" onClick={() => onReference(active.image!)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                                <span className={TEXT_MUTED}>作参考</span>
                            </button>
                            <Tooltip title="按行列切分图片">
                                <button type="button" onClick={() => onSplit?.(active)} className="rounded p-1 transition hover:bg-surface-hover" aria-label="切分图片">
                                    <Grid2x2 className={`size-3.5 ${TEXT_MUTED}`} />
                                </button>
                            </Tooltip>
                            <Tooltip title="添加蒙版遮罩后局部修改">
                                <button type="button" onClick={() => onMaskEdit?.(active)} className="rounded p-1 transition hover:bg-surface-hover" aria-label="局部修改">
                                    <Brush className={`size-3.5 ${TEXT_MUTED}`} />
                                </button>
                            </Tooltip>
                            <button type="button" onClick={() => onDownload(active.image!, index)} className="rounded p-1 transition hover:bg-surface-hover" aria-label="下载">
                                <Download className={`size-3.5 ${TEXT_MUTED}`} />
                            </button>
                        </div>
                    ) : null}
                </div>
            }
        />
    );
}

/** 视频结果。 */
export function VideoCarousel({ videos, onDownload, onRetry, onCancel, onRefresh }: { videos: QuickVideoResult[]; onDownload: (url: string) => void; onRetry?: (video: QuickVideoResult) => void; onCancel?: (video: QuickVideoResult) => void; onRefresh?: (video: QuickVideoResult) => void }) {
    const [index, setIndex] = useFollowTail(videos.length);
    const active = videos[index];
    return (
        <Coverflow
            count={videos.length}
            index={index}
            onIndex={setIndex}
            sizeOf={() => ({ width: 720, height: 405 })}
            renderCard={(i) => {
                const video = videos[i];
                return (
                    <div className="flex size-full items-center justify-center bg-black">
                        {video?.status === "success" && video.url ? (
                            <video src={video.url} controls autoPlay className="size-full object-contain" />
                        ) : video?.status === "failed" ? (
                            <div className="px-4 text-center text-xs text-red-400">{video.error || "视频生成失败"}</div>
                        ) : (
                            <VideoPendingCard video={video} />
                        )}
                    </div>
                );
            }}
            footer={
                <div className="flex flex-col items-center gap-1">
                    <MetaLine meta={active?.meta} />
                    {active && active.status !== "success" ? (
                        <div className="flex items-center gap-1">
                            {active.status === "failed" ? (
                                <button type="button" onClick={() => onRetry?.(active)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                                    <span className={TEXT_MUTED}>重试</span>
                                </button>
                            ) : (
                                <>
                                    <button type="button" onClick={() => onRefresh?.(active)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                                        <span className={TEXT_MUTED}>刷新</span>
                                    </button>
                                    <button type="button" onClick={() => onCancel?.(active)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                                        <span className={TEXT_MUTED}>取消</span>
                                    </button>
                                </>
                            )}
                        </div>
                    ) : null}
                    {active?.status === "success" && active.url ? (
                        <div className="flex items-center gap-1">
                            <button type="button" onClick={() => onDownload(active.url!)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                                <span className={TEXT_MUTED}>下载</span>
                            </button>
                        </div>
                    ) : null}
                </div>
            }
        />
    );
}

/** PPT/PSD 结果。 */
export function FileCarousel({ files, onDownload, onDownloadZip, onRetry, onCancel, onRefresh }: { files: QuickFileResult[]; onDownload: (file: QuickFileResult) => void; onDownloadZip?: (file: QuickFileResult) => void; onRetry?: (file: QuickFileResult) => void; onCancel?: (file: QuickFileResult) => void; onRefresh?: (file: QuickFileResult) => void }) {
    const [index, setIndex] = useFollowTail(files.length);
    const active = files[index];
    return (
        <Coverflow
            count={files.length}
            index={index}
            onIndex={setIndex}
            sizeOf={() => ({ width: 420, height: 320 })}
            renderCard={(i) => {
                const file = files[i];
                return (
                    <div className="flex size-full flex-col items-center justify-center gap-3 bg-subtle px-6 text-center">
                        {file?.status === "success" ? (
                            <>
                                <FileStack className="size-10 text-fg-faint" />
                                <div className="text-sm text-fg">{file.name}</div>
                                <div className="text-xs text-fg-faint">浏览器无法直接预览 PPT/PSD，下载后用本地软件打开</div>
                            </>
                        ) : file?.status === "failed" ? (
                            <div className="text-xs text-red-600">{file.error || "文件生成失败"}</div>
                        ) : (
                            <FilePendingCard file={file} />
                        )}
                    </div>
                );
            }}
            footer={
                <div className="flex flex-col items-center gap-1">
                    <MetaLine meta={active?.meta} />
                    {active?.status === "success" ? (
                        <div className="flex items-center gap-1">
                            <button type="button" onClick={() => onDownload(active)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                                <span className={TEXT_MUTED}>下载</span>
                            </button>
                            {active.zipUrl ? (
                                <button type="button" onClick={() => onDownloadZip?.(active)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                                    <span className={TEXT_MUTED}>下载素材 ZIP</span>
                                </button>
                            ) : null}
                        </div>
                    ) : null}
                </div>
            }
        />
    );
}

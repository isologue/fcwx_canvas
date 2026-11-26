"use client";

import { useEffect, useRef, useState } from "react";
import { Image } from "antd";
import { ChevronLeft, ChevronRight, Download, FileStack, LoaderCircle } from "lucide-react";
import { motion } from "motion/react";

import type { GeneratedImage, ImageGenerationLogItem } from "@/types/image-generation";

const TEXT_MUTED = "text-fg-muted";

export type QuickVideoResult = { id: string; status: "pending" | "success" | "failed"; url?: string; error?: string };
export type QuickFileResult = { id: string; status: "pending" | "success" | "failed"; url?: string; name?: string; error?: string };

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
    return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2">
            <div className="relative flex w-full flex-1 items-center justify-center overflow-hidden" style={{ perspective: "1700px" }}>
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
                                opacity: abs === 0 ? 1 : abs === 1 ? 0.85 : abs === 2 ? 0.35 : 0,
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
    onSave,
    onReference,
    onDownload,
}: {
    items: ImageGenerationLogItem[];
    onSave: (image: GeneratedImage) => void;
    onReference: (image: GeneratedImage) => void;
    onDownload: (image: GeneratedImage, index: number) => void;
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
                            <div className="flex flex-col items-center gap-2 text-fg-faint">
                                <LoaderCircle className="size-5 animate-spin" />
                                <span className="text-xs">{item?.status === "waiting" ? "生成中" : item?.status === "rendering" ? "保存中" : "提交中"}</span>
                            </div>
                        )}
                    </div>
                );
            }}
            footer={
                active?.image ? (
                    <div className="flex items-center gap-1">
                        <button type="button" onClick={() => onSave(active.image!)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                            <span className={TEXT_MUTED}>存为资产</span>
                        </button>
                        <button type="button" onClick={() => onReference(active.image!)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                            <span className={TEXT_MUTED}>作参考</span>
                        </button>
                        <button type="button" onClick={() => onDownload(active.image!, index)} className="rounded p-1 transition hover:bg-surface-hover" aria-label="下载">
                            <Download className={`size-3.5 ${TEXT_MUTED}`} />
                        </button>
                    </div>
                ) : null
            }
        />
    );
}

/** 视频结果。 */
export function VideoCarousel({ videos, onDownload }: { videos: QuickVideoResult[]; onDownload: (url: string) => void }) {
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
                            <div className="flex flex-col items-center gap-2 text-white/70">
                                <LoaderCircle className="size-5 animate-spin" />
                                <span className="text-xs">视频生成中，通常需要 1–5 分钟</span>
                            </div>
                        )}
                    </div>
                );
            }}
            footer={
                active?.status === "success" && active.url ? (
                    <div className="flex items-center gap-1">
                        <button type="button" onClick={() => onDownload(active.url!)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                            <span className={TEXT_MUTED}>下载</span>
                        </button>
                    </div>
                ) : null
            }
        />
    );
}

/** PPT/PSD 结果。 */
export function FileCarousel({ files, onDownload }: { files: QuickFileResult[]; onDownload: (file: QuickFileResult) => void }) {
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
                            <>
                                <LoaderCircle className="size-5 animate-spin text-fg-faint" />
                                <div className="text-xs text-fg-faint">正在生成文件，通常需要 3–7 分钟</div>
                            </>
                        )}
                    </div>
                );
            }}
            footer={
                active?.status === "success" ? (
                    <div className="flex items-center gap-1">
                        <button type="button" onClick={() => onDownload(active)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                            <span className={TEXT_MUTED}>下载</span>
                        </button>
                    </div>
                ) : null
            }
        />
    );
}

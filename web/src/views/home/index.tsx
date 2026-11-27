"use client";

import { ArrowRight, ImageOff } from "lucide-react";
import { useState } from "react";
import { App, Button, Image, Modal, Tag } from "antd";
import { useEffect, useRef } from "react";
import { useRouter } from "next/navigation";

import { PromptCover } from "@/components/prompts/prompt-cover";
import { fetchPrompts } from "@/services/api/prompts";
import { fetchShowcase } from "@/services/api/showcase";
import { navigationTools } from "@/constant/navigation-tools";
import { cn } from "@/lib/utils";

type GalleryItem = {
    id: string;
    title: string;
    description: string;
    imageUrl: string;
    mediaType: "image" | "video";
    tags: string[];
};

export default function IndexPage() {
    const { message } = App.useApp();
    const router = useRouter();
    const [primaryTool] = navigationTools;
    const [items, setItems] = useState<GalleryItem[]>([]);
    const [source, setSource] = useState<"showcase" | "prompts">("showcase");
    const [previewIndex, setPreviewIndex] = useState(0);
    // 桌面手风琴当前展开的卡片；鼠标移入/聚焦时切换。
    const [activeIndex, setActiveIndex] = useState(0);
    // 视频单独用自己的预览弹窗；图片仍走 antd 的图片预览（可缩放）。
    const [videoPreview, setVideoPreview] = useState<GalleryItem | null>(null);
    const imageItems = items.filter((item) => item.mediaType !== "video");
    const openItem = (item: GalleryItem) => {
        if (item.mediaType === "video") {
            setVideoPreview(item);
            return;
        }
        setPreviewIndex(Math.max(0, imageItems.findIndex((entry) => entry.id === item.id)));
        setPreviewOpen(true);
    };
    const [previewOpen, setPreviewOpen] = useState(false);

    useEffect(() => {
        let cancelled = false;
        const load = async () => {
            try {
                // 优先用管理员在后台配置的作品；没配置时回落到提示词库，避免首页空着。
                const showcase = await fetchShowcase();
                if (cancelled) return;
                if (showcase.length) {
                    setItems(showcase.map((item) => ({ id: item.id, title: item.title, description: item.description, imageUrl: item.imageUrl, mediaType: item.mediaType === "video" ? "video" : "image", tags: item.tags })));
                    setSource("showcase");
                    return;
                }
                const prompts = await fetchPrompts({ pageSize: 12 });
                if (cancelled) return;
                setItems(prompts.items.map((item) => ({ id: item.id, title: item.title, description: item.prompt, imageUrl: item.coverUrl, mediaType: "image" as const, tags: item.tags })));
                setSource("prompts");
            } catch (error) {
                if (!cancelled) message.error(error instanceof Error ? error.message : "获取作品失败");
            }
        };
        void load();
        return () => {
            cancelled = true;
        };
    }, [message]);

    return (
        <main className="relative h-full overflow-y-auto bg-background text-fg">
            {/* 作品展示 */}
            <section className="mx-auto max-w-7xl px-6 pb-16 pt-6">
                <div className="mb-8 flex flex-wrap items-end justify-between gap-4">
                    <div>
                        <h2 className="text-2xl font-semibold text-fg sm:text-3xl">作品展示</h2>
                        <p className="mt-2 text-sm text-fg-muted">{source === "showcase" ? "由平台精选的创作成果，点击可查看大图。" : "来自提示词库的精选案例，点击可查看大图。"}</p>
                    </div>
                    <Button type="link" onClick={() => router.push(source === "showcase" ? "/canvas" : "/prompts")} icon={<ArrowRight className="size-4" />} iconPlacement="end" className="px-0">
                        {source === "showcase" ? "进入画布" : "查看提示词库"}
                    </Button>
                </div>

                {items.length ? (
                    <>
                        {/* 桌面/平板：横向手风琴，鼠标悬停展开当前卡片。 */}
                        <div className="hidden h-[320px] gap-2 md:flex lg:h-[440px]">
                            {items.slice(0, 7).map((item, index) => {
                                const active = index === activeIndex;
                                return (
                                    <button
                                        key={`accordion-${item.id}`}
                                        type="button"
                                        onMouseEnter={() => setActiveIndex(index)}
                                        onFocus={() => setActiveIndex(index)}
                                        onClick={() => openItem(item)}
                                        className={cn(
                                            "group relative min-w-0 cursor-pointer overflow-hidden rounded-xl border bg-surface text-left transition-[flex-grow] duration-500 ease-out",
                                            active ? "border-line-strong" : "border-line",
                                        )}
                                        style={{ flexBasis: 0, flexGrow: active ? (items.length <= 2 ? 2 : 4) : 1 }}
                                    >
                                        <ShowcaseMedia item={item} active={active} />
                                        {item.mediaType === "video" ? <span className="absolute right-2 top-2 z-10 rounded bg-black/60 px-1.5 py-0.5 text-[10px] text-white">视频</span> : null}
                                        <div className={cn("pointer-events-none absolute inset-0 bg-gradient-to-t from-black/85 via-black/30 to-transparent transition duration-500", active ? "opacity-100" : "opacity-0")} />
                                        <div className={cn("pointer-events-none absolute inset-x-0 bottom-0 p-4 text-white transition duration-500", active ? "translate-y-0 opacity-100" : "translate-y-2 opacity-0")}>
                                            {item.tags.length ? (
                                                <div className="mb-2 flex flex-wrap gap-1.5">
                                                    {item.tags.slice(0, 2).map((tag) => (
                                                        <Tag key={tag} variant="filled" className="m-0 bg-white/15 text-[11px] text-white backdrop-blur">
                                                            {tag}
                                                        </Tag>
                                                    ))}
                                                </div>
                                            ) : null}
                                            <h3 className="truncate text-sm font-medium">{item.title || "未命名作品"}</h3>
                                            {item.description ? <p className="mt-1 line-clamp-2 text-xs leading-5 text-white/75">{item.description}</p> : null}
                                        </div>
                                    </button>
                                );
                            })}
                        </div>
                        {/* 手机：横向滑动卡片。 */}
                        <div className="flex snap-x snap-mandatory gap-3 overflow-x-auto pb-2 md:hidden">
                            {items.map((item, index) => (
                                <button
                                    key={`mobile-${item.id}`}
                                    type="button"
                                    onClick={() => openItem(item)}
                                    className="relative aspect-[3/4] w-[72%] shrink-0 snap-center cursor-pointer overflow-hidden rounded-xl border border-line bg-surface text-left"
                                >
                                    {item.mediaType === "video" ? <ShowcaseVideo src={item.imageUrl} active className="size-full object-cover" /> : <PromptCover src={item.imageUrl} alt={item.title} className="size-full object-cover" />}
                                    <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/35 to-transparent p-4 text-white">
                                        <h3 className="truncate text-sm font-medium">{item.title || "未命名作品"}</h3>
                                    </div>
                                </button>
                            ))}
                        </div>
                    </>
                ) : (
                    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-line py-20 text-fg-faint">
                        <ImageOff className="size-8" />
                        <p className="mt-3 text-sm">暂无展示作品</p>
                    </div>
                )}
            </section>

            <Image.PreviewGroup
                preview={{
                    open: previewOpen,
                    current: previewIndex,
                    onOpenChange: setPreviewOpen,
                    onChange: setPreviewIndex,
                }}
            >
                <div className="hidden">
                    {imageItems.map((item) => (
                        <Image key={item.id} src={item.imageUrl} alt={item.title} />
                    ))}
                </div>
            </Image.PreviewGroup>

            <Modal open={Boolean(videoPreview)} onCancel={() => setVideoPreview(null)} footer={null} width={960} centered title={videoPreview?.title || "作品视频"} destroyOnHidden>
                {videoPreview ? <video src={videoPreview.imageUrl} controls autoPlay playsInline className="max-h-[76vh] w-full rounded-lg bg-black object-contain" /> : null}
            </Modal>
        </main>
    );
}

/**
 * 手风琴卡片媒体：收起时裁切填满，展开时按原始比例完整显示，
 * 空出来的地方用同一张图放大模糊做背景，避免出现难看的黑边。
 */
function ShowcaseMedia({ item, active }: { item: GalleryItem; active: boolean }) {
    if (item.mediaType === "video") {
        return <ShowcaseVideo src={item.imageUrl} active={active} className={cn("size-full transition duration-700", active ? "object-contain" : "scale-105 object-cover")} />;
    }
    if (!active) {
        return <PromptCover src={item.imageUrl} alt={item.title} className="size-full scale-105 object-cover transition duration-700" />;
    }
    return (
        <div className="relative size-full overflow-hidden bg-black/5">
            <PromptCover src={item.imageUrl} alt="" className="absolute inset-0 size-full scale-110 object-cover opacity-60 blur-2xl" />
            <PromptCover src={item.imageUrl} alt={item.title} className="relative z-10 size-full object-contain" />
        </div>
    );
}
/** 手风琴里的视频：展开时才播放，其他保持首帧，避免同时解码多个视频。 */
function ShowcaseVideo({ src, active, className }: { src: string; active: boolean; className?: string }) {
    const ref = useRef<HTMLVideoElement>(null);
    useEffect(() => {
        const video = ref.current;
        if (!video) return;
        if (active) void video.play().catch(() => undefined);
        else video.pause();
    }, [active]);
    return <video ref={ref} src={src} muted loop playsInline preload="metadata" className={className} />;
}
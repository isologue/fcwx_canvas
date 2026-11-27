"use client";

import { ArrowRight, ImageOff, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { App, Button, Image, Modal } from "antd";
import { useRouter } from "next/navigation";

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
    const [previewOpen, setPreviewOpen] = useState(false);
    const [previewIndex, setPreviewIndex] = useState(0);
    // 视频单独用自己的预览弹窗；图片仍走 antd 的图片预览（可缩放）。
    const [videoPreview, setVideoPreview] = useState<GalleryItem | null>(null);
    const imageItems = items.filter((item) => item.mediaType !== "video");
    const openItem = (item: GalleryItem | undefined) => {
        if (!item) return;
        if (item.mediaType === "video") {
            setVideoPreview(item);
            return;
        }
        setPreviewIndex(Math.max(0, imageItems.findIndex((entry) => entry.id === item.id)));
        setPreviewOpen(true);
    };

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
                <div className="mb-6 flex flex-wrap items-end justify-between gap-4">
                    <div>
                        <h2 className="text-2xl font-semibold text-fg sm:text-3xl">作品展示</h2>
                        <p className="mt-2 text-sm text-fg-muted">{source === "showcase" ? "由平台精选的创作成果，点击可查看大图。" : "来自提示词库的精选案例，点击可查看大图。"}</p>
                    </div>
                    <Button type="link" onClick={() => router.push(source === "showcase" ? "/canvas" : "/prompts")} icon={<ArrowRight className="size-4" />} iconPlacement="end" className="px-0">
                        {source === "showcase" ? "进入画布" : "查看提示词库"}
                    </Button>
                </div>

                {items.length ? (
                    <ShowcaseStage items={items} onOpen={openItem} />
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
 * 首页作品舞台：竖向堆叠的卡片轮播。
 * - 卡片固定尺寸，上下错位排布，自动循环切换；
 * - 鼠标悬停时当前卡片按图片原始比例展开，两侧用模糊图填充；
 * - 点当前卡片看大图，点其他卡片切到该作品。
 */
function ShowcaseStage({ items, onOpen }: { items: GalleryItem[]; onOpen: (item: GalleryItem) => void }) {
    const visible = items.slice(0, 7);
    const [active, setActive] = useState(0);
    const [hover, setHover] = useState(false);
    const [ratios, setRatios] = useState<Record<string, number>>({});
    const safeActive = visible.length ? active % visible.length : 0;
    const current = visible[safeActive];

    useEffect(() => {
        if (visible.length < 2 || hover) return;
        const timer = window.setInterval(() => setActive((value) => (value + 1) % visible.length), 4200);
        return () => window.clearInterval(timer);
    }, [visible.length, hover]);

    const rememberRatio = (id: string) => (event: React.SyntheticEvent<HTMLImageElement>) => {
        const image = event.currentTarget;
        if (!image.naturalWidth || !image.naturalHeight) return;
        setRatios((current) => (current[id] ? current : { ...current, [id]: image.naturalWidth / image.naturalHeight }));
    };

    const baseWidth = 360;
    const baseHeight = 470;
    const ratio = current ? ratios[current.id] || 0.75 : 0.75;
    // 悬停时按原始比例放大当前卡片（限制在盒子内）。
    const maxWidth = 480;
    const maxHeight = 560;
    const expandedWidth = ratio >= maxWidth / maxHeight ? maxWidth : maxHeight * ratio;
    const expandedHeight = expandedWidth / ratio;

    const next = () => setActive((value) => (value + 1) % Math.max(1, visible.length));

    return (
        <div className="relative overflow-hidden rounded-[28px] bg-fg text-background">
            {/* 桌面：左侧作品信息 + 右侧堆叠卡片。 */}
            <div className="hidden min-h-[740px] gap-8 p-10 md:grid md:grid-cols-[300px_minmax(0,1fr)] lg:p-14">
                <div className="relative z-10 flex flex-col justify-between">
                    <div className="space-y-1 text-[11px] uppercase tracking-[0.28em] text-background/45">
                        <div>PEOPLE</div>
                        <div>PLACES</div>
                        <div>STORIES</div>
                        <div>STYLE</div>
                    </div>
                    <div className="space-y-4">
                        <div className="text-6xl font-semibold leading-none tabular-nums">{String(safeActive + 1).padStart(2, "0")}</div>
                        <h3 className="max-w-[250px] text-3xl font-semibold uppercase leading-[1.1] tracking-tight">{current?.title || "未命名作品"}</h3>
                        {current?.description ? <p className="line-clamp-3 max-w-[260px] text-xs leading-5 text-background/55">{current.description}</p> : null}
                        <div className="flex flex-wrap gap-1.5">
                            {current?.tags.slice(0, 3).map((tag) => (
                                <span key={tag} className="rounded-full border border-background/20 px-2 py-0.5 text-[10px] uppercase tracking-wider text-background/60">
                                    {tag}
                                </span>
                            ))}
                        </div>
                    </div>
                    <div className="text-[10px] uppercase tracking-[0.24em] text-background/40">
                        {String(safeActive + 1).padStart(2, "0")} / {String(visible.length).padStart(2, "0")}
                    </div>
                </div>

                <div className="relative flex items-center justify-center" style={{ perspective: 1400 }} onMouseEnter={() => setHover(true)} onMouseLeave={() => setHover(false)}>
                    <div className="pointer-events-none absolute right-0 top-0 text-right text-[10px] uppercase leading-4 tracking-[0.24em] text-background/35">
                        <div>EST.</div>
                        <div>2026</div>
                    </div>
                    <div className="pointer-events-none absolute bottom-0 left-0 text-[10px] uppercase leading-4 tracking-[0.24em] text-background/35">
                        <div>PHOTOS</div>
                        <div>IDEAS</div>
                        <div>STAY</div>
                    </div>
                    {visible.map((item, index) => {
                        let rel = index - safeActive;
                        if (rel > visible.length / 2) rel -= visible.length;
                        if (rel < -visible.length / 2) rel += visible.length;
                        const abs = Math.abs(rel);
                        if (abs > 2) return null;
                        const isActive = rel === 0;
                        const width = isActive ? (hover ? expandedWidth : baseWidth) : baseWidth * 0.84;
                        const height = isActive ? (hover ? expandedHeight : baseHeight) : baseHeight * 0.84;
                        return (
                            <button
                                key={item.id}
                                type="button"
                                onClick={() => (isActive ? onOpen(item) : setActive(index))}
                                onMouseEnter={() => {
                                    if (!isActive) setActive(index);
                                }}
                                aria-label={isActive ? `查看作品：${item.title}` : `切换到作品：${item.title}`}
                                className={cn("absolute left-1/2 top-1/2 overflow-hidden rounded-2xl border shadow-2xl transition-[opacity,box-shadow]", isActive ? "border-background/25 opacity-100" : "border-transparent opacity-70 hover:opacity-90")}
                                style={{
                                    width,
                                    height,
                                    zIndex: 20 - abs,
                                    transform: `translate(-50%, -50%) translateY(${rel * 186}px) scale(${isActive ? 1 : abs === 1 ? 0.84 : 0.7}) rotateX(${rel * -5}deg)`,
                                    transition: "width 600ms cubic-bezier(.22,.61,.36,1), height 600ms cubic-bezier(.22,.61,.36,1), transform 700ms cubic-bezier(.22,.61,.36,1), opacity 500ms",
                                }}
                            >
                                {isActive && hover ? (
                                    <>
                                        <img src={item.imageUrl} alt="" aria-hidden className="absolute inset-0 size-full scale-110 object-cover opacity-60 blur-2xl" />
                                        <img src={item.imageUrl} alt={item.title} className="relative z-10 size-full object-contain" onLoad={rememberRatio(item.id)} />
                                    </>
                                ) : item.mediaType === "video" ? (
                                    <ShowcaseVideo src={item.imageUrl} active={isActive} className="size-full object-cover" />
                                ) : (
                                    <img src={item.imageUrl} alt={item.title} className="size-full object-cover" loading="lazy" onLoad={rememberRatio(item.id)} />
                                )}
                                {item.mediaType === "video" ? <span className="absolute right-2 top-2 z-20 rounded bg-black/60 px-1.5 py-0.5 text-[10px] text-white">视频</span> : null}
                            </button>
                        );
                    })}
                    <button
                        type="button"
                        onClick={next}
                        aria-label="下一个作品"
                        className="absolute -bottom-1 right-0 z-30 flex size-12 items-center justify-center rounded-full bg-background text-fg shadow-lg transition hover:scale-105"
                    >
                        <span className="text-fg">
                            <RefreshCw className="size-5" />
                        </span>
                    </button>
                </div>
            </div>

            {/* 手机：单张卡片 + 上下条。 */}
            <div className="flex flex-col gap-5 p-6 md:hidden">
                <button type="button" onClick={() => onOpen(current)} className="relative aspect-[3/4] overflow-hidden rounded-2xl border border-background/15 bg-background/10">
                    {current?.mediaType === "video" ? (
                        <ShowcaseVideo src={current.imageUrl} active className="size-full object-cover" />
                    ) : (
                        <img src={current?.imageUrl || ""} alt={current?.title || ""} className="size-full object-cover" />
                    )}
                    {current?.mediaType === "video" ? <span className="absolute right-2 top-2 rounded bg-black/60 px-1.5 py-0.5 text-[10px] text-white">视频</span> : null}
                </button>
                <div className="flex items-end justify-between gap-4">
                    <div>
                        <div className="text-[10px] uppercase tracking-[0.24em] text-background/40">
                            {String(safeActive + 1).padStart(2, "0")} / {String(visible.length).padStart(2, "0")}
                        </div>
                        <div className="mt-1 text-lg font-semibold uppercase leading-tight">{current?.title || "未命名作品"}</div>
                    </div>
                    <button type="button" onClick={next} className="rounded-full bg-background px-3 py-1.5 text-xs">
                        <span className="text-fg">下一条</span>
                    </button>
                </div>
            </div>
        </div>
    );
}

/** 堆叠卡片里的视频：当前卡片才播放，其他保持首帧，避免同时解码多个视频。 */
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

"use client";

import { ArrowRight, ImageOff, RefreshCw } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { App, Button, Image, Modal } from "antd";
import { useRouter } from "next/navigation";
import { useReducedMotion } from "motion/react";
import styles from "./home-motion.module.css";

import { fetchPrompts } from "@/services/api/prompts";
import { fetchHomepagePrompts, fetchShowcase, fetchShowcaseSettings } from "@/services/api/showcase";
import { cn } from "@/lib/utils";
import { useSiteLogo } from "@/components/layout/site-logo-provider";
import { SiteThemeBadge, SiteThemeDecoration } from "@/components/layout/site-theme-decoration";
import { useSiteTheme } from "@/components/layout/site-theme-provider";
import { DotMatrixLoader } from "@/views/create/components/dot-matrix-loader";

type GalleryItem = {
    id: string;
    title: string;
    description: string;
    imageUrl: string;
    thumbUrl?: string;
    mediaType: "image" | "video";
    tags: string[];
};

const PROMPT_BATCH_SIZE = 12;

function selectPromptBatch(pool: GalleryItem[], hours: number, offset: number) {
    if (!pool.length) return [];
    const batchCount = Math.ceil(pool.length / PROMPT_BATCH_SIZE);
    const timeSlot = hours > 0 ? Math.floor(Date.now() / (hours * 3600 * 1000)) : 0;
    const batch = ((timeSlot + offset) % batchCount + batchCount) % batchCount;
    return pool.slice(batch * PROMPT_BATCH_SIZE, (batch + 1) * PROMPT_BATCH_SIZE);
}

const prefetchedCovers = new Set<string>();

function prefetchCovers(items: GalleryItem[]) {
    // 首页堆叠卡片首屏只会真正渲染 3 张，预加载下一批前 3 张即可，避免提前下载整批。
    for (const item of items.slice(0, 3)) {
        const src = item.thumbUrl || item.imageUrl;
        if (prefetchedCovers.has(src)) continue;
        prefetchedCovers.add(src);
        const image = new window.Image();
        image.src = src;
    }
}

export default function IndexPage() {
    const { message } = App.useApp();
    const router = useRouter();
    const { logoUrl } = useSiteLogo();
    const { themeId, backgrounds } = useSiteTheme();
    const [items, setItems] = useState<GalleryItem[]>([]);
    const [loadingShowcase, setLoadingShowcase] = useState(true);
    const [promptPool, setPromptPool] = useState<GalleryItem[]>([]);
    const [batchHours, setBatchHours] = useState(0);
    const [batchOffset, setBatchOffset] = useState(0);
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
            setLoadingShowcase(true);
            try {
                // 优先用管理员在后台配置的作品；没配置时回落到提示词库，避免首页空着。
                const [showcase, settings] = await Promise.all([
                    fetchShowcase(),
                    fetchShowcaseSettings().catch(() => ({ promptBatchHours: 0 })),
                ]);
                if (cancelled) return;
                setBatchHours(settings.promptBatchHours || 0);
                if (showcase.length) {
                    setItems(showcase.map((item) => ({ id: item.id, title: item.title, description: item.description, imageUrl: item.imageUrl, mediaType: item.mediaType === "video" ? "video" : "image", tags: item.tags })));
                    return;
                }
                let pool: GalleryItem[] = [];
                const publicPrompts = await fetchHomepagePrompts(120);
                if (cancelled) return;
                pool = publicPrompts
                    .filter((item) => item.thumbUrl.trim())
                    .map((item) => ({ id: item.id, title: item.title, description: "", imageUrl: item.thumbUrl, thumbUrl: item.thumbUrl, mediaType: "image" as const, tags: [] as string[] }));
                if (!pool.length) {
                    // 未开启公开展示时，登录用户仍回落到提示词库；游客的请求会 401，静默返回空。
                    try {
                        const prompts = await fetchPrompts({ pageSize: 120, hasImage: true, compact: true });
                        pool = prompts.items
                            .filter((item) => item.coverUrl.trim())
                            .map((item) => ({ id: item.id, title: item.title, description: "", imageUrl: item.coverUrl, thumbUrl: item.thumbUrl, mediaType: "image" as const, tags: [] as string[] }));
                    } catch {
                        pool = [];
                    }
                }
                setPromptPool(pool);
                setItems(selectPromptBatch(pool, settings.promptBatchHours || 0, 0));
            } catch (error) {
                if (!cancelled) message.error(error instanceof Error ? error.message : "获取作品失败");
            } finally {
                if (!cancelled) setLoadingShowcase(false);
            }
        };
        void load();
        return () => {
            cancelled = true;
        };
    }, [message]);

    // 自动轮换按时间片计算；每小时检查一次，只有跨过配置的时间片才会换内容。
    useEffect(() => {
        if (!promptPool.length || batchHours <= 0) return;
        const timer = window.setInterval(() => setItems(selectPromptBatch(promptPool, batchHours, batchOffset)), 60_000);
        return () => window.clearInterval(timer);
    }, [batchHours, batchOffset, promptPool]);

    // 预加载下一批首屏会用到的图片，点击「换一批」时首张更快出图。
    useEffect(() => {
        if (!promptPool.length) return;
        prefetchCovers(selectPromptBatch(promptPool, batchHours, batchOffset + 1));
    }, [batchHours, batchOffset, items, promptPool]);

    const rotatePrompts = () => {
        const next = batchOffset + 1;
        setBatchOffset(next);
        setItems(selectPromptBatch(promptPool, batchHours, next));
    };

    return (
        <main className="relative isolate h-full overflow-x-hidden overflow-y-auto bg-transparent text-fg lg:overflow-hidden">
            {!backgrounds[themeId] ? <><div aria-hidden data-home-ambient className={styles.ambient} /><SiteThemeDecoration /></> : null}
            <section className="relative mx-auto flex min-h-full w-full max-w-7xl flex-col justify-center px-6 py-8 lg:h-full lg:min-h-0 lg:px-10">
                <div className="grid w-full items-center gap-12 lg:grid-cols-[minmax(0,1fr)_540px]">
                    {/* 左侧：品牌 + 入口 */}
                    <div>
                        <div className={cn("flex flex-wrap items-center gap-3 text-[11px] uppercase tracking-[0.32em] text-fg-faint", styles.brand)}>
                            {logoUrl ? (
                                <img src={logoUrl} alt="方寸万象" className="size-10 shrink-0 object-contain" />
                            ) : (
                                <>
                                    <img src="/logo-mark-color.svg" alt="方寸万象" className="size-10 shrink-0 object-contain dark:hidden" />
                                    <img src="/logo-mark-color-dark.svg" alt="" aria-hidden className="hidden size-10 shrink-0 object-contain dark:block" />
                                </>
                            )}
                            <span>FANGCUN</span>
                            <span className="h-px w-8 bg-line-strong" />
                            <span>AI STUDIO</span>
                            <SiteThemeBadge />
                        </div>
                        <h1 className={cn("mt-6 text-5xl font-semibold leading-[1.05] tracking-tight text-fg sm:text-6xl", styles.title)}>
                            方寸万象
                        </h1>
                        <p className={cn("mt-5 max-w-md text-sm leading-6 text-fg-muted", styles.intro)}>
                            从一句话开始生成图片、视频、音频和 PPT；参考图、切分、局部修改、画布编排都在同一个工作台里。
                        </p>
                        <div className={cn("mt-9 flex flex-wrap items-center gap-3", styles.actions)}>
                            <Button type="primary" size="large" className="group motion-safe:active:scale-[0.98]" icon={<ArrowRight className="size-4 motion-safe:transition-transform motion-safe:group-hover:translate-x-0.5" />} iconPlacement="end" onClick={() => router.push("/create")}>
                                <span className="text-accent-solid-fg">开始快速创作</span>
                            </Button>
                            <Button size="large" className="motion-safe:active:scale-[0.98]" onClick={() => router.push("/canvas")}>
                                打开画布
                            </Button>
                        </div>
                        <div className={cn("mt-10 flex flex-wrap items-center gap-4 text-[11px] uppercase tracking-[0.24em] text-fg-faint sm:gap-6", styles.labels)}>
                            <span>IMAGES</span>
                            <span>VIDEO</span>
                            <span>AUDIO</span>
                            <span>CANVAS</span>
                        </div>
                    </div>

                    {/* 右侧：堆叠卡片轮播 */}
                    <div className={cn("relative", styles.stage)}>
                        {loadingShowcase ? (
                            <div className="relative aspect-[4/3] overflow-hidden rounded-3xl border border-line bg-subtle">
                                <DotMatrixLoader monochrome />
                            </div>
                        ) : items.length ? (
                            <ShowcaseStage items={items} onOpen={openItem} />
                        ) : (
                            <div className="flex aspect-[4/3] items-center justify-center rounded-3xl border border-dashed border-line text-fg-faint">
                                <div className="flex flex-col items-center gap-2">
                                    <ImageOff className="size-7" />
                                    <span className="text-xs">暂无展示作品</span>
                                </div>
                            </div>
                        )}
                        {promptPool.length > PROMPT_BATCH_SIZE ? (
                            <Button size="small" icon={<RefreshCw className="size-3.5" />} onClick={rotatePrompts} className="absolute right-2 top-2 z-30 shadow-sm">
                                换一批
                            </Button>
                        ) : null}
                    </div>
                </div>
                <div className="mt-10 flex items-center justify-between text-[10px] uppercase tracking-[0.24em] text-fg-faint">
                    <span>© 2026 FANGCUN STUDIO</span>
                    <span>AI CREATIVE WORKSPACE</span>
                </div>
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
 * 首页堆叠卡片轮播：
 * - 卡片固定尺寸、竖向错位堆叠，空闲时自动切换（鼠标停在舞台上时暂停）；
 * - 只有鼠标停在「当前卡片」上才按原始比例展开，hover 其他卡片不会切换，避免来回滚；
 * - 点其他卡片切换，点当前卡片看大图。
 */
function ShowcaseStage({ items, onOpen }: { items: GalleryItem[]; onOpen: (item: GalleryItem) => void }) {
    const visible = items.slice(0, 7);
    const reducedMotion = useReducedMotion();
    const [active, setActive] = useState(0);
    const [hovering, setHovering] = useState(false);
    const [expandedId, setExpandedId] = useState<string | null>(null);
    const [ratios, setRatios] = useState<Record<string, number>>({});
    const [loaded, setLoaded] = useState<Record<string, boolean>>({});
    const stageRef = useRef<HTMLDivElement>(null);
    const markLoaded = (id: string) => setLoaded((current) => (current[id] ? current : { ...current, [id]: true }));
    const safeActive = visible.length ? active % visible.length : 0;
    const current = visible[safeActive];

    useEffect(() => {
        if (visible.length < 2 || hovering || reducedMotion) return;
        const timer = window.setInterval(() => setActive((value) => (value + 1) % visible.length), 5000);
        return () => window.clearInterval(timer);
    }, [visible.length, hovering, reducedMotion]);

    // 鼠标停在轮播区时，滚轮上下切换作品（阻止页面滚动，节流避免一次滚动跳好几张）。
    useEffect(() => {
        const element = stageRef.current;
        if (!element) return;
        let lastSwitch = 0;
        const onWheel = (event: WheelEvent) => {
            if (visible.length < 2 || Math.abs(event.deltaY) < 8) return;
            event.preventDefault();
            const now = Date.now();
            if (now - lastSwitch < 320) return;
            lastSwitch = now;
            const nextIndex = (safeActive + (event.deltaY > 0 ? 1 : visible.length - 1)) % visible.length;
            setActive(nextIndex);
            // 切换后指针没有移动，不会触发新卡片的 mouseenter，这里手动把展开状态交给新卡片，
            // 否则滚轮切换后 hover 效果会「失效」。
            setExpandedId(hovering ? visible[nextIndex]?.id ?? null : null);
        };
        element.addEventListener("wheel", onWheel, { passive: false });
        return () => element.removeEventListener("wheel", onWheel);
    }, [visible, safeActive, hovering]);
    const rememberRatio = (id: string) => (event: React.SyntheticEvent<HTMLImageElement>) => {
        const image = event.currentTarget;
        if (!image.naturalWidth || !image.naturalHeight) return;
        setRatios((current) => (current[id] ? current : { ...current, [id]: image.naturalWidth / image.naturalHeight }));
    };
    const handleImageLoad = (id: string, event: React.SyntheticEvent<HTMLImageElement>) => {
        rememberRatio(id)(event);
        markLoaded(id);
    };

    const baseWidth = 300;
    const baseHeight = 400;
    const ratio = current ? ratios[current.id] || 0.75 : 0.75;
    const maxWidth = 420;
    const maxHeight = 480;
    const expandedWidth = ratio >= maxWidth / maxHeight ? maxWidth : maxHeight * ratio;
    const expandedHeight = expandedWidth / ratio;

    const next = () => setActive((value) => (value + 1) % Math.max(1, visible.length));

    return (
        <div className="relative w-full">
            {/* 卡片后面的柔和光晕，避免大面积留白显得空。 */}
            <div aria-hidden className="pointer-events-none absolute left-1/2 top-1/2 size-[520px] -translate-x-1/2 -translate-y-[55%] rounded-full bg-subtle opacity-80 blur-3xl" />
            <div className="relative mx-auto w-full max-w-[520px]">
            <div
                ref={stageRef}
                className="relative h-[540px] w-full select-none"
                onMouseEnter={() => setHovering(true)}
                onMouseLeave={() => {
                    setHovering(false);
                    setExpandedId(null);
                }}
            >
                {visible.map((item, index) => {
                    let rel = index - safeActive;
                    if (rel > visible.length / 2) rel -= visible.length;
                    if (rel < -visible.length / 2) rel += visible.length;
                    const abs = Math.abs(rel);
                    if (abs > 1) return null;
                    const isActive = rel === 0;
                    const isExpanded = isActive && expandedId === item.id;
                    const imageSrc = item.thumbUrl || item.imageUrl;
                    const width = isExpanded ? expandedWidth : baseWidth;
                    const height = isExpanded ? expandedHeight : baseHeight;
                    return (
                        <button
                            key={item.id}
                            type="button"
                            onClick={() => (isActive ? onOpen(item) : setActive(index))}
                            onMouseEnter={() => {
                                if (isActive) setExpandedId(item.id);
                            }}
                            onMouseLeave={() => {
                                if (isActive) setExpandedId(null);
                            }}
                            aria-label={isActive ? `查看作品：${item.title}` : `切换到作品：${item.title}`}
                            className={cn(
                                "absolute left-1/2 top-1/2 overflow-hidden rounded-2xl border bg-surface shadow-[0_18px_50px_-20px_rgba(0,0,0,0.35)] transition-[opacity,box-shadow,border-color]",
                                isActive ? "border-line-strong" : "border-line opacity-80 hover:opacity-100",
                            )}
                            style={{
                                width,
                                height,
                                zIndex: 20 - abs,
                                transform: `translate(-50%, -50%) translateY(${rel * 100}px) scale(${isActive ? 1 : 0.82}) rotateX(${rel * -4}deg)`,
                                transition: reducedMotion ? "none" : "width 550ms cubic-bezier(.22,.61,.36,1), height 550ms cubic-bezier(.22,.61,.36,1), transform 650ms cubic-bezier(.22,.61,.36,1), opacity 400ms",
                            }}
                        >
                            {isExpanded ? (
                                <>
                                    <img src={imageSrc} alt="" aria-hidden className="absolute inset-0 size-full scale-110 object-cover opacity-50 blur-2xl" />
                                    <img src={imageSrc} alt={item.title} className="relative z-10 size-full object-contain" onLoad={(event) => handleImageLoad(item.id, event)} onError={() => markLoaded(item.id)} />
                                </>
                            ) : item.mediaType === "video" ? (
                                <ShowcaseVideo src={item.imageUrl} active={isActive && !reducedMotion} className="size-full object-cover" />
                            ) : (
                                <img src={imageSrc} alt={item.title} className="size-full object-cover" loading="lazy" onLoad={(event) => handleImageLoad(item.id, event)} onError={() => markLoaded(item.id)} />
                            )}
                            {!loaded[item.id] && item.mediaType !== "video" ? (
                                <div className="absolute inset-0 z-20 bg-subtle/70">
                                    <DotMatrixLoader monochrome />
                                </div>
                            ) : null}
                            {item.mediaType === "video" ? <span className="absolute right-2 top-2 z-20 rounded bg-black/60 px-1.5 py-0.5 text-[10px] text-white">视频</span> : null}
                            {isActive ? (
                                <div className="pointer-events-none absolute inset-x-0 bottom-0 z-20 bg-gradient-to-t from-black/70 via-black/20 to-transparent px-3 pb-2.5 pt-8">
                                    <div className="line-clamp-1 text-[11px] font-medium text-white">{item.title || "未命名作品"}</div>
                                </div>
                            ) : null}
                        </button>
                    );
                })}
            </div>
            <div className="mt-5 flex items-center justify-between">
                <div className="flex items-center gap-3 text-[10px] uppercase tracking-[0.24em] text-fg-faint">
                    <span>
                        {String(safeActive + 1).padStart(2, "0")} / {String(visible.length).padStart(2, "0")}
                    </span>
                    <span className="hidden text-fg-faint/70 sm:inline">滚轮切换</span>
                </div>
                <button type="button" onClick={next} aria-label="下一个作品" className="flex size-10 items-center justify-center rounded-full border border-line bg-surface text-fg-muted shadow-sm transition hover:bg-surface-hover hover:text-fg">
                    <span className="text-sm">›</span>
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

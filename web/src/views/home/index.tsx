"use client";

import { ArrowRight, ImageOff } from "lucide-react";
import { useEffect, useState } from "react";
import { App, Button, Image, Tag } from "antd";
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
    const [previewOpen, setPreviewOpen] = useState(false);

    useEffect(() => {
        let cancelled = false;
        const load = async () => {
            try {
                // 优先用管理员在后台配置的作品；没配置时回落到提示词库，避免首页空着。
                const showcase = await fetchShowcase();
                if (cancelled) return;
                if (showcase.length) {
                    setItems(showcase.map((item) => ({ id: item.id, title: item.title, description: item.description, imageUrl: item.imageUrl, tags: item.tags })));
                    setSource("showcase");
                    return;
                }
                const prompts = await fetchPrompts({ pageSize: 12 });
                if (cancelled) return;
                setItems(prompts.items.map((item) => ({ id: item.id, title: item.title, description: item.prompt, imageUrl: item.coverUrl, tags: item.tags })));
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
                                        onClick={() => {
                                            setPreviewIndex(index);
                                            setPreviewOpen(true);
                                        }}
                                        className={cn(
                                            "group relative min-w-0 cursor-pointer overflow-hidden rounded-xl border bg-surface text-left transition-[flex-grow] duration-500 ease-out",
                                            active ? "border-line-strong" : "border-line",
                                        )}
                                        style={{ flexBasis: 0, flexGrow: active ? (items.length <= 2 ? 2 : 4) : 1 }}
                                    >
                                        <PromptCover src={item.imageUrl} alt={item.title} className={cn("size-full object-cover transition duration-700", active ? "scale-100" : "scale-105")} />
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
                                    onClick={() => {
                                        setPreviewIndex(index);
                                        setPreviewOpen(true);
                                    }}
                                    className="relative aspect-[3/4] w-[72%] shrink-0 snap-center cursor-pointer overflow-hidden rounded-xl border border-line bg-surface text-left"
                                >
                                    <PromptCover src={item.imageUrl} alt={item.title} className="size-full object-cover" />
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
                    {items.map((item) => (
                        <Image key={item.id} src={item.imageUrl} alt={item.title} />
                    ))}
                </div>
            </Image.PreviewGroup>
        </main>
    );
}
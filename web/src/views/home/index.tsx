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
            {/* 首屏 */}
            <section className="relative overflow-hidden px-6 pb-16 pt-24 sm:pt-32">
                <div className="pointer-events-none absolute inset-0 bg-[radial-gradient(var(--line)_1px,transparent_1px)] [background-size:16px_16px]" />
                <div className="pointer-events-none absolute left-1/2 top-0 h-[420px] w-[900px] -translate-x-1/2 rounded-full bg-accent-solid/10 blur-3xl" />
                <div className="relative mx-auto max-w-5xl text-center">
                    <span className="inline-flex items-center gap-1.5 rounded-full border border-line bg-surface px-3 py-1 text-xs text-fg-muted">
                        AI 驱动的创作画布
                    </span>
                    <h1 className="ai-title-aurora mt-6 text-balance text-5xl font-semibold tracking-tight sm:text-6xl lg:text-7xl">无限画布</h1>
                    <p className="mx-auto mt-6 max-w-2xl text-balance text-base leading-8 text-fg-muted sm:text-lg">
                        在无限画布中生成、连接与重组图片、文字和图形，让创作从单次生成变成连续推演。
                    </p>
                    <div className="mt-10 flex flex-wrap items-center justify-center gap-3">
                        <Button type="primary" size="large" onClick={() => router.push(`/${primaryTool.slug}`)} icon={<ArrowRight className="size-4" />} iconPlacement="end">
                            开始使用
                        </Button>
                        <Button size="large" onClick={() => router.push("/canvas")}>
                            打开画布
                        </Button>
                    </div>
                </div>
            </section>

            {/* 作品展示 */}
            <section className="mx-auto max-w-7xl px-6 pb-24">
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
                    <div className="grid auto-rows-[190px] grid-cols-2 gap-3 sm:gap-4 md:grid-cols-4">
                        {items.map((item, index) => (
                            <button
                                key={item.id}
                                type="button"
                                onClick={() => {
                                    setPreviewIndex(index);
                                    setPreviewOpen(true);
                                }}
                                className={cn(
                                    "group relative cursor-pointer overflow-hidden rounded-xl border border-line bg-surface text-left transition hover:border-line-strong",
                                    index === 0 && "md:col-span-2 md:row-span-2",
                                    index === 3 && "md:col-span-2",
                                )}
                            >
                                <PromptCover src={item.imageUrl} alt={item.title} className="h-full w-full object-cover transition duration-500 group-hover:scale-[1.04]" />
                                <div className="absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/80 via-black/35 to-transparent p-4 text-white opacity-100 transition duration-300 md:opacity-0 md:group-hover:opacity-100">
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
                        ))}
                    </div>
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
import { ArrowUpRight, BookOpen, FileText, Search, Settings2 } from "lucide-react";
import { type UIEvent, useEffect, useState } from "react";
import { App, Button, Empty, Input, Modal } from "antd";
import { useTranslation } from "react-i18next";
import { cn } from "@/lib/utils";
import styles from "@/components/library/library-browser.module.css";
import { SiteThemeDecoration } from "@/components/layout/site-theme-decoration";

import { PromptCover } from "@/components/prompts/prompt-cover";
import { usePromptList } from "@/components/prompts/use-prompt-list";
import { ConfigPromptSources } from "@/components/layout/config-prompt-sources";
import { PromptDetailDialog } from "./components/prompt-detail-dialog";
import { useCopyText } from "@/hooks/use-copy-text";
import { useAssetStore } from "@/stores/use-asset-store";
import { useUserStore } from "@/stores/use-user-store";
import { ALL_PROMPTS_OPTION, uploadPromptCover, type Prompt } from "@/services/api/prompts";

/*
 * 提示词库：以图为主。
 * 顶部是搜索 + 分类/标签筛选，主体是封面图网格；点图打开详情，再用里面的按钮复制或加入资产。
 */
export default function PromptsPage() {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const [titleKeyword, setTitleKeyword] = useState("");
    const [selectedTags, setSelectedTags] = useState<string[]>([]);
    const [selectedCategory, setSelectedCategory] = useState(ALL_PROMPTS_OPTION);
    const [hasImage, setHasImage] = useState(true);
    const [sourceConfigOpen, setSourceConfigOpen] = useState(false);
    const [selectedPrompt, setSelectedPrompt] = useState<Prompt | null>(null);
    const addAsset = useAssetStore((state) => state.addAsset);
    const isAdmin = useUserStore((state) => state.user?.role === "admin");
    const copyText = useCopyText();
    const { query, items: promptItems, tags: promptTags, categories: promptCategoryOptions, total: totalPrompts } = usePromptList({ keyword: titleKeyword, tags: selectedTags, category: selectedCategory, hasImage });

    const uploadCover = async (file: File) => {
        if (!selectedPrompt) return;
        try {
            const coverUrl = await uploadPromptCover(selectedPrompt.sourceId, selectedPrompt.id, file);
            setSelectedPrompt((current) => (current ? { ...current, coverUrl } : current));
            await query.refetch();
            message.success("封面已更新");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "上传封面失败");
        }
    };

    useEffect(() => {
        if (query.isError) message.error(query.error instanceof Error ? query.error.message : t("prompts.loadFailed"));
    }, [message, query.error, query.isError, t]);

    const toggleTag = (tag: string) => {
        if (tag === ALL_PROMPTS_OPTION) return setSelectedTags([]);
        setSelectedTags((items) => (items.includes(tag) ? items.filter((item) => item !== tag) : [...items, tag]));
    };

    const savePromptAsset = (item: Prompt) => {
        addAsset({ kind: "text", title: item.title, coverUrl: item.coverUrl, tags: item.tags, source: item.category, data: { content: item.prompt }, metadata: { source: "prompt-library", promptId: item.id, githubUrl: item.githubUrl } });
        message.success(t("common.addedToAssets"));
    };

    const handleListScroll = (event: UIEvent<HTMLDivElement>) => {
        const target = event.currentTarget;
        if (query.hasNextPage && !query.isFetchingNextPage && target.scrollTop + target.clientHeight >= target.scrollHeight - 200) void query.fetchNextPage();
    };

    return (
        <div className="flex h-full flex-col overflow-hidden bg-background text-fg">
            <main className="min-h-0 flex-1 overflow-y-auto" onScroll={handleListScroll}>
                <div className="mx-auto w-full max-w-[1500px] px-4 py-6 sm:px-8 sm:py-8">
                    <header className={cn(styles.header, "relative isolate mb-5 flex flex-wrap items-end justify-between gap-4 overflow-hidden rounded-2xl border border-line px-5 py-6 sm:px-7")}>
                        <SiteThemeDecoration placement="corner" />
                        <div>
                            <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium tracking-widest text-site-theme-accent"><BookOpen className="size-4" /> 灵感收藏</div>
                            <h1 className="text-2xl font-semibold tracking-tight text-fg sm:text-3xl">{t("prompts.title")}</h1>
                            <p className="mt-1 text-[13px] text-fg-muted">{t("prompts.total", { count: totalPrompts })}</p>
                        </div>
                        <div className="flex w-full flex-wrap items-center gap-2 sm:w-auto">
                            <Input
                                className="!min-w-0 !flex-1 sm:!w-72 sm:!flex-none"
                                allowClear
                                prefix={<Search className="size-4 text-fg-faint" />}
                                value={titleKeyword}
                                placeholder={t("prompts.search")}
                                onChange={(event) => setTitleKeyword(event.target.value)}
                            />
                            {isAdmin ? (
                                <Button icon={<Settings2 className="size-4" />} onClick={() => setSourceConfigOpen(true)}>
                                    提示词来源
                                </Button>
                            ) : null}
                        </div>
                    </header>

                    <div className="space-y-2 pb-5">
                        <FilterRow label={t("prompts.category")}>
                            {promptCategoryOptions.map((option) => (
                                <PromptFilter key={option} checked={selectedCategory === option} onClick={() => setSelectedCategory(option)}>
                                    {option === ALL_PROMPTS_OPTION ? t("common.all") : option}
                                </PromptFilter>
                            ))}
                        </FilterRow>
                        <FilterRow label="图片">
                            <PromptFilter checked={hasImage} onClick={() => setHasImage(true)}>有图</PromptFilter>
                            <PromptFilter checked={!hasImage} onClick={() => setHasImage(false)}>无图</PromptFilter>
                        </FilterRow>
                        <FilterRow label={t("prompts.tags")}>
                            {promptTags.map((tag) => {
                                const active = tag === ALL_PROMPTS_OPTION ? selectedTags.length === 0 : selectedTags.includes(tag);
                                return (
                                    <PromptFilter key={tag} checked={active} onClick={() => toggleTag(tag)}>
                                        {tag === ALL_PROMPTS_OPTION ? t("common.all") : tag}
                                    </PromptFilter>
                                );
                            })}
                        </FilterRow>
                    </div>

                    <div className="mb-4 flex items-center justify-between gap-3 border-t border-line pt-4 text-xs text-fg-muted">
                        <span role="status" aria-live="polite">{query.isLoading ? "正在查找提示词…" : `已显示 ${promptItems.length} / ${totalPrompts} 项`}</span>
                        {titleKeyword || selectedTags.length || selectedCategory !== ALL_PROMPTS_OPTION || !hasImage ? <Button type="text" size="small" onClick={() => { setTitleKeyword(""); setSelectedTags([]); setSelectedCategory(ALL_PROMPTS_OPTION); setHasImage(true); }}>重置筛选</Button> : null}
                    </div>
                    {query.isLoading ? <div aria-label="正在加载提示词" className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">{Array.from({ length: 10 }, (_, i) => <div key={i} className="overflow-hidden rounded-xl border border-line bg-surface motion-safe:animate-pulse"><div className="aspect-[3/4] bg-subtle" /><div className="space-y-2 p-3"><div className="h-3 w-4/5 rounded bg-subtle" /><div className="h-2 w-1/3 rounded bg-subtle" /></div></div>)}</div> : null}
                    <div data-prompt-grid className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                        {promptItems.map((item) => (
                            <button
                                key={`${item.sourceId}:${item.id}`}
                                type="button"
                                onClick={() => setSelectedPrompt(item)}
                                aria-label={`查看提示词：${item.title}`}
                                className={cn(styles.card, styles.cardEntrance, "group flex min-w-0 flex-col overflow-hidden rounded-xl border border-line bg-surface text-left focus-visible:outline-2 focus-visible:outline-ring motion-safe:transition-[translate,border-color,box-shadow] motion-safe:hover:-translate-y-1 hover:border-line-strong")}
                            >
                                <div className="relative aspect-[3/4] w-full overflow-hidden bg-subtle">
                                    {item.thumbUrl || item.coverUrl ? <PromptCover key={item.thumbUrl || item.coverUrl} src={item.thumbUrl || item.coverUrl} alt={item.title} className="size-full object-cover motion-safe:transition-transform motion-safe:duration-300 motion-safe:group-hover:scale-[1.035]" /> : <div className={cn(styles.placeholder, "flex size-full flex-col justify-center gap-3 p-4")}><FileText className="size-6 text-site-theme-accent" strokeWidth={1.6}/><span className="line-clamp-5 break-words text-xs leading-5 text-fg-muted">{item.description || item.prompt}</span></div>}
                                    <span className="pointer-events-none absolute right-2 top-2 grid size-8 place-items-center rounded-lg border border-line bg-surface/95 text-site-theme-accent shadow-sm opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"><ArrowUpRight className="size-4" /></span>
                                </div>
                                <div className="w-full min-w-0 space-y-1 p-3">
                                    <div className="line-clamp-1 text-xs font-semibold leading-5 text-fg sm:text-sm" title={item.title}>{item.title}</div>
                                    <div className="truncate text-[11px] text-fg-muted">{[item.category, ...(item.tags || []).slice(0,2)].filter(Boolean).join(" · ") || "提示词"}</div>
                                </div>
                            </button>
                        ))}
                    </div>
                    {!query.isLoading && promptItems.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("prompts.empty")} className="py-16" /> : null}
                    <div className="mt-6 text-center text-xs text-fg-muted">{query.isFetchingNextPage ? t("prompts.loading") : query.hasNextPage ? t("prompts.loadMore") : promptItems.length > 0 ? t("prompts.end") : null}</div>
                </div>
            </main>

            <PromptDetailDialog prompt={selectedPrompt} onClose={() => setSelectedPrompt(null)} onCopy={(prompt) => copyText(prompt, t("common.promptCopied"))} onSaveAsset={savePromptAsset} onUploadCover={isAdmin ? uploadCover : undefined} />

            <Modal
                open={sourceConfigOpen}
                onCancel={() => setSourceConfigOpen(false)}
                footer={null}
                width={760}
                centered
                title="提示词来源"
                destroyOnHidden
                styles={{ body: { maxHeight: "68vh", overflowY: "auto", paddingTop: 8 } }}
            >
                <ConfigPromptSources />
            </Modal>
        </div>
    );
}

function PromptFilter({ checked, onClick, children }: { checked: boolean; onClick: () => void; children: React.ReactNode }) {
    return <button type="button" aria-pressed={checked} onClick={onClick} className={cn("shrink-0 whitespace-nowrap rounded-lg border border-transparent px-3 py-1.5 text-xs font-medium motion-safe:transition-[background-color,border-color,scale] motion-safe:active:scale-[.96] focus-visible:outline-2 focus-visible:outline-ring", checked ? styles.filterIndicator : "hover:bg-surface-hover")}><span className={checked ? "text-site-theme-accent" : "text-fg-muted"}>{children}</span></button>;
}

function FilterRow({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <div role="group" aria-label={label} className="flex items-start gap-3">
            <span className="shrink-0 pt-2 text-xs text-fg-faint">{label}</span>
            <div className="thin-scrollbar flex min-w-0 flex-1 gap-1.5 overflow-x-auto p-0.5 pb-1">{children}</div>
        </div>
    );
}

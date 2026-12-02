import { Search, Settings2 } from "lucide-react";
import { type UIEvent, useEffect, useState } from "react";
import { App, Button, Empty, Input, Modal, Spin, Tag } from "antd";
import { useTranslation } from "react-i18next";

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
                <div className="mx-auto w-full max-w-[1500px] px-8 py-8">
                    <header className="flex flex-wrap items-end justify-between gap-4 pb-5">
                        <div>
                            <h1 className="text-[22px] font-semibold tracking-tight text-fg">{t("prompts.title")}</h1>
                            <p className="mt-1 text-[13px] text-fg-muted">{t("prompts.total", { count: totalPrompts })}</p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            <Input
                                className="!w-72"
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
                                <Tag.CheckableTag key={option} checked={selectedCategory === option} className="prompt-filter-tag" onChange={() => setSelectedCategory(option)}>
                                    {option === ALL_PROMPTS_OPTION ? t("common.all") : option}
                                </Tag.CheckableTag>
                            ))}
                        </FilterRow>
                        <FilterRow label="图片">
                            <Tag.CheckableTag checked={hasImage} className="prompt-filter-tag" onChange={() => setHasImage(true)}>
                                有图
                            </Tag.CheckableTag>
                            <Tag.CheckableTag checked={!hasImage} className="prompt-filter-tag" onChange={() => setHasImage(false)}>
                                无图
                            </Tag.CheckableTag>
                        </FilterRow>
                        <FilterRow label={t("prompts.tags")}>
                            {promptTags.map((tag) => {
                                const active = tag === ALL_PROMPTS_OPTION ? selectedTags.length === 0 : selectedTags.includes(tag);
                                return (
                                    <Tag.CheckableTag key={tag} checked={active} className="prompt-filter-tag" onChange={() => toggleTag(tag)}>
                                        {tag === ALL_PROMPTS_OPTION ? t("common.all") : tag}
                                    </Tag.CheckableTag>
                                );
                            })}
                        </FilterRow>
                    </div>

                    {query.isLoading ? (
                        <div className="flex h-60 items-center justify-center">
                            <Spin />
                        </div>
                    ) : null}
                    <div className="grid grid-cols-2 gap-3 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
                        {promptItems.map((item) => (
                            <button
                                key={`${item.sourceId}:${item.id}`}
                                type="button"
                                onClick={() => setSelectedPrompt(item)}
                                className="group relative aspect-[3/4] overflow-hidden rounded-xl border border-line bg-subtle text-left transition hover:-translate-y-0.5 hover:shadow-md"
                            >
                                <PromptCover src={item.thumbUrl || item.coverUrl} alt={item.title} className="size-full object-cover transition duration-300 group-hover:scale-[1.03]" />
                                <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/25 to-transparent px-3 pb-2.5 pt-8 opacity-0 transition group-hover:opacity-100">
                                    <div className="line-clamp-2 text-xs font-medium leading-4 text-white">{item.title}</div>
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

function FilterRow({ label, children }: { label: string; children: React.ReactNode }) {
    return (
        <div className="flex items-start gap-3">
            <span className="shrink-0 pt-1 text-xs text-fg-faint">{label}</span>
            <div className="thin-scrollbar flex flex-1 gap-1.5 overflow-x-auto pb-1">{children}</div>
        </div>
    );
}

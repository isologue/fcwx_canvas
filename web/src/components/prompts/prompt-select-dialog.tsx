"use client";

import { useEffect, useState, type UIEvent } from "react";
import { Search } from "lucide-react";
import { App, Empty, Input, Modal, Spin, Tag } from "antd";
import { useTranslation } from "react-i18next";

import { ALL_PROMPTS_OPTION, formatPromptDate, type Prompt } from "@/services/api/prompts";
import { cn } from "@/lib/utils";
import { PromptCover } from "./prompt-cover";
import { usePromptList } from "./use-prompt-list";

/*
 * 提示词库选择器：以图为主。
 * - 网格只放封面图，鼠标悬浮才显示标题；
 * - 点图片先放大预览；
 * - 预览里点「使用此提示词」才填入输入框。
 */
export function PromptSelectDialog({ open, onOpenChange, onSelect }: { open: boolean; onOpenChange: (open: boolean) => void; onSelect: (prompt: string) => void }) {
    const { message } = App.useApp();
    const { t } = useTranslation();
    const [keyword, setKeyword] = useState("");
    const [selectedTags, setSelectedTags] = useState<string[]>([]);
    const [selectedCategory, setSelectedCategory] = useState(ALL_PROMPTS_OPTION);
    const [previewIndex, setPreviewIndex] = useState<number | null>(null);
    const [activeImage, setActiveImage] = useState("");
    const { query, items, tags: promptTags, categories: promptCategories } = usePromptList({ keyword, tags: selectedTags, category: selectedCategory, enabled: open });
    const preview = previewIndex === null ? undefined : items[previewIndex];
    const previewImages = preview ? Array.from(new Set([preview.coverUrl, ...preview.referenceImageUrls].filter(Boolean))) : [];

    useEffect(() => {
        if (!open) setPreviewIndex(null);
    }, [open]);

    useEffect(() => {
        setActiveImage(preview?.coverUrl || "");
    }, [preview]);

    useEffect(() => {
        if (query.isError) message.error(query.error instanceof Error ? query.error.message : t("prompts.loadFailed"));
    }, [message, query.error, query.isError, t]);

    const toggleTag = (tag: string) => {
        if (tag === ALL_PROMPTS_OPTION) return setSelectedTags([]);
        setSelectedTags((current) => (current.includes(tag) ? current.filter((item) => item !== tag) : [...current, tag]));
    };

    const usePrompt = (prompt?: Prompt) => {
        if (!prompt) return;
        onSelect(prompt.prompt);
        onOpenChange(false);
    };

    const copyPrompt = (prompt?: Prompt) => {
        if (!prompt) return;
        void navigator.clipboard
            .writeText(prompt.prompt)
            .then(() => message.success("已复制提示词"))
            .catch(() => message.error("复制失败，请手动选择文本"));
    };

    const handleListScroll = (event: UIEvent<HTMLDivElement>) => {
        const target = event.currentTarget;
        if (query.hasNextPage && !query.isFetchingNextPage && target.scrollTop + target.clientHeight >= target.scrollHeight - 160) void query.fetchNextPage();
    };

    return (
        <>
            <Modal title={null} open={open} onCancel={() => onOpenChange(false)} footer={null} width={1180} centered styles={{ body: { padding: 0 } }} destroyOnHidden>
                <div className="flex max-h-[80dvh] flex-col" data-canvas-no-zoom onWheelCapture={(event) => event.stopPropagation()}>
                    <div className="flex items-center justify-between gap-4 px-6 pt-5">
                        <h2 className="text-lg font-semibold text-fg">{t("prompts.library")}</h2>
                        <Input
                            size="middle"
                            allowClear
                            prefix={<Search className="size-4 text-fg-faint" />}
                            value={keyword}
                            onChange={(event) => setKeyword(event.target.value)}
                            placeholder={t("prompts.searchTitle")}
                            className="!w-72"
                        />
                    </div>
                    <div className="mt-4 space-y-2 px-6">
                        <FilterRow label={t("prompts.category")}>
                            {promptCategories.map((category) => (
                                <Tag.CheckableTag key={category} checked={selectedCategory === category} className={cn("prompt-filter-tag", selectedCategory === category && "is-active")} onChange={() => setSelectedCategory(category)}>
                                    {category === ALL_PROMPTS_OPTION ? t("common.all") : category}
                                </Tag.CheckableTag>
                            ))}
                        </FilterRow>
                        <FilterRow label={t("prompts.tags")}>
                            {promptTags.map((tag) => {
                                const active = tag === ALL_PROMPTS_OPTION ? selectedTags.length === 0 : selectedTags.includes(tag);
                                return (
                                    <Tag.CheckableTag key={tag} checked={active} className={cn("prompt-filter-tag", active && "is-active")} onChange={() => toggleTag(tag)}>
                                        {tag === ALL_PROMPTS_OPTION ? t("common.all") : tag}
                                    </Tag.CheckableTag>
                                );
                            })}
                        </FilterRow>
                    </div>
                    <div className="thin-scrollbar mt-4 min-h-0 flex-1 overflow-y-auto px-6 pb-6" data-canvas-no-zoom onScroll={handleListScroll} onWheelCapture={(event) => event.stopPropagation()}>
                        {query.isLoading ? (
                            <div className="flex h-48 items-center justify-center">
                                <Spin />
                            </div>
                        ) : null}
                        <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 lg:grid-cols-5">
                            {items.map((item, index) => (
                                <button
                                    key={item.id}
                                    type="button"
                                    onClick={() => setPreviewIndex(index)}
                                    className="group relative aspect-[3/4] overflow-hidden rounded-xl border border-line bg-subtle text-left transition hover:-translate-y-0.5 hover:shadow-md"
                                >
                                    <PromptCover src={item.coverUrl} alt={item.title} className="size-full object-cover transition duration-300 group-hover:scale-[1.03]" />
                                    <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/25 to-transparent px-3 pb-2.5 pt-8 opacity-0 transition group-hover:opacity-100">
                                        <div className="line-clamp-2 text-xs font-medium leading-4 text-white">{item.title}</div>
                                    </div>
                                </button>
                            ))}
                        </div>
                        {!query.isLoading && items.length === 0 ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={t("prompts.empty")} className="py-10" /> : null}
                        {query.isFetchingNextPage ? (
                            <div className="py-4 text-center">
                                <Spin size="small" />
                            </div>
                        ) : null}
                    </div>
                </div>
            </Modal>

            <Modal
                open={Boolean(preview)}
                onCancel={() => setPreviewIndex(null)}
                footer={null}
                width={1000}
                centered
                destroyOnHidden
                title={null}
                styles={{ body: { padding: 0 } }}
            >
                {preview ? (
                    <div className="flex h-[80dvh] max-h-[720px] min-h-0 flex-col sm:flex-row" data-canvas-no-zoom>
                        <div className="flex min-h-0 flex-1 flex-col gap-2 bg-subtle p-4">
                            <div className="flex min-h-0 flex-1 items-center justify-center">
                                <PromptCover src={activeImage || preview.coverUrl} alt={preview.title} className="max-h-full max-w-full object-contain" />
                            </div>
                            {previewImages.length > 1 ? (
                                <div className="thin-scrollbar flex shrink-0 gap-2 overflow-x-auto">
                                    {previewImages.slice(0, 8).map((url) => (
                                        <button
                                            key={url}
                                            type="button"
                                            onClick={() => setActiveImage(url)}
                                            className={`shrink-0 overflow-hidden rounded-md border-2 transition ${url === activeImage ? "border-accent-solid" : "border-transparent opacity-70 hover:opacity-100"}`}
                                            aria-label="切换查看这张图"
                                        >
                                            <PromptCover src={url} alt="" className="size-14 object-cover" />
                                        </button>
                                    ))}
                                </div>
                            ) : null}
                            {previewIndex !== null && previewIndex > 0 ? (
                                <button
                                    type="button"
                                    onClick={() => setPreviewIndex(previewIndex - 1)}
                                    className="absolute left-3 top-1/2 flex size-9 -translate-y-1/2 items-center justify-center rounded-full border border-line bg-surface/90 text-fg-muted shadow-sm transition hover:bg-surface"
                                    aria-label="上一张"
                                >
                                    ‹
                                </button>
                            ) : null}
                            {previewIndex !== null && previewIndex < items.length - 1 ? (
                                <button
                                    type="button"
                                    onClick={() => setPreviewIndex(previewIndex + 1)}
                                    className="absolute right-3 top-1/2 flex size-9 -translate-y-1/2 items-center justify-center rounded-full border border-line bg-surface/90 text-fg-muted shadow-sm transition hover:bg-surface"
                                    aria-label="下一张"
                                >
                                    ›
                                </button>
                            ) : null}
                        </div>
                        <div className="flex w-full shrink-0 flex-col gap-3 border-t border-line p-5 sm:w-[340px] sm:border-l sm:border-t-0">
                            <div>
                                <h3 className="text-base font-semibold text-fg">{preview.title}</h3>
                                <div className="mt-1 text-xs text-fg-faint">
                                    {[preview.category, formatPromptDate(preview.updatedAt)].filter(Boolean).join(" · ")}
                                </div>
                            </div>
                            {preview.tags.length ? (
                                <div className="flex flex-wrap gap-1.5">
                                    {preview.tags.map((tag) => (
                                        <Tag key={tag} className="m-0 text-[11px]">
                                            {tag}
                                        </Tag>
                                    ))}
                                </div>
                            ) : null}
                            <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto rounded-lg bg-subtle p-3 text-xs leading-6 text-fg-muted whitespace-pre-wrap">{preview.prompt}</div>
                            <div className="flex items-center gap-2">
                                <button
                                    type="button"
                                    onClick={() => usePrompt(preview)}
                                    className="flex-1 rounded-lg bg-accent-solid px-3 py-2 text-sm font-medium transition hover:opacity-90"
                                >
                                    <span className="text-accent-solid-fg">使用此提示词</span>
                                </button>
                                <button type="button" onClick={() => copyPrompt(preview)} className="rounded-lg border border-line px-3 py-2 text-sm text-fg-muted transition hover:bg-surface-hover">
                                    复制
                                </button>
                            </div>
                        </div>
                    </div>
                ) : null}
            </Modal>
        </>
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

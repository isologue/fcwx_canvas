import { Copy, FolderPlus, ImagePlus } from "lucide-react";
import { useEffect, useState } from "react";
import { Button, Modal, Tag, Upload } from "antd";
import { useTranslation } from "react-i18next";

import { PromptCover } from "@/components/prompts/prompt-cover";
import { formatPromptDate, type Prompt } from "@/services/api/prompts";

/*
 * 提示词详情：左边大图，右边标题/标签/提示词正文和操作按钮。
 * 以图为主，正文放在可滚动区域里，不撑高弹窗。
 */
export function PromptDetailDialog({ prompt, onClose, onCopy, onSaveAsset, onUploadCover }: { prompt: Prompt | null; onClose: () => void; onCopy: (prompt: string) => void; onSaveAsset?: (prompt: Prompt) => void; onUploadCover?: (file: File) => Promise<void> | void }) {
    const { i18n, t } = useTranslation();
    // 有多张参考图时可以点缩略图切换主图，默认显示封面。
    const [activeImage, setActiveImage] = useState("");
    const [uploading, setUploading] = useState(false);
    useEffect(() => {
        setActiveImage(prompt?.coverUrl || "");
    }, [prompt]);
    const images = prompt ? Array.from(new Set([prompt.coverUrl, ...prompt.referenceImageUrls].filter(Boolean))) : [];
    const references = images.slice(0, 8);
    const handleUploadCover = async (file: File) => {
        if (!onUploadCover) return;
        setUploading(true);
        try {
            await onUploadCover(file);
        } finally {
            setUploading(false);
        }
    };

    return (
        <Modal open={Boolean(prompt)} onCancel={onClose} footer={null} width={1080} centered title={null} styles={{ body: { padding: 0 } }} destroyOnHidden>
            {prompt ? (
                <div className="flex h-[80dvh] max-h-[760px] min-h-0 flex-col sm:flex-row">
                    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 bg-subtle p-4">
                        <div className="flex min-h-0 flex-1 items-center justify-center">
                            <PromptCover key={activeImage || prompt.coverUrl} src={activeImage || prompt.coverUrl} alt={prompt.title} className="workspace-fade-in max-h-full max-w-full object-contain" />
                        </div>
                        {references.length ? (
                            <div className="thin-scrollbar flex shrink-0 gap-2 overflow-x-auto">
                                {references.map((url) => (
                                    <button
                                        key={url}
                                        type="button"
                                        onClick={() => setActiveImage(url)}
                                        className={`shrink-0 overflow-hidden rounded-md border-2 motion-safe:transition-[opacity,border-color,scale] motion-safe:active:scale-[.96] ${url === activeImage ? "border-site-theme-accent" : "border-transparent opacity-70 hover:opacity-100"}`}
                                        aria-pressed={url === activeImage}
                                        aria-label="切换查看这张图"
                                    >
                                        <PromptCover src={url} alt="" className="size-16 object-cover" />
                                    </button>
                                ))}
                            </div>
                        ) : null}
                    </div>
                    <div className="flex min-h-0 w-full flex-1 flex-col gap-3 overflow-hidden border-t border-line p-4 sm:w-[360px] sm:flex-none sm:border-l sm:border-t-0 sm:p-5">
                        <div>
                            <h2 className="text-base font-semibold text-fg">{prompt.title}</h2>
                            <div className="mt-1 text-xs text-fg-faint">
                                {[prompt.category, prompt.updatedAt ? formatPromptDate(prompt.updatedAt, i18n.resolvedLanguage) : ""].filter(Boolean).join(" · ")}
                            </div>
                        </div>
                        {prompt.tags.length ? (
                            <div className="flex flex-wrap gap-1.5">
                                {prompt.tags.map((tag) => (
                                    <Tag key={tag} className="m-0 text-[11px]">
                                        {tag}
                                    </Tag>
                                ))}
                            </div>
                        ) : null}
                        <div className="thin-scrollbar min-h-0 flex-1 space-y-3 overflow-y-auto">
                            {prompt.description ? <p className="rounded-lg bg-subtle p-3 text-xs leading-6 text-fg-muted">{prompt.description}</p> : null}
                            <div className="whitespace-pre-wrap text-xs leading-6 text-fg">{prompt.prompt}</div>
                        </div>
                        <div className="space-y-2">
                            <Button type="primary" block icon={<Copy className="size-4" />} onClick={() => onCopy(prompt.prompt)}>
                                {t("common.copyPrompt")}
                            </Button>
                            {onSaveAsset || onUploadCover ? (
                                <div className="flex gap-2">
                                    {onSaveAsset ? (
                                        <Button className="!flex-1" icon={<FolderPlus className="size-4" />} onClick={() => onSaveAsset(prompt)}>
                                            {t("common.addToAssets")}
                                        </Button>
                                    ) : null}
                                    {onUploadCover ? (
                                        <Upload className="min-w-0 flex-1" accept="image/*" showUploadList={false} beforeUpload={(file) => { void handleUploadCover(file); return false; }}>
                                            <Button block icon={<ImagePlus className="size-4" />} loading={uploading}>
                                                上传封面
                                            </Button>
                                        </Upload>
                                    ) : null}
                                </div>
                            ) : null}
                        </div>
                    </div>
                </div>
            ) : null}
        </Modal>
    );
}

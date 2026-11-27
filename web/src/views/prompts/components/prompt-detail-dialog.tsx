import { Copy, FolderPlus } from "lucide-react";
import { Button, Modal, Tag } from "antd";
import { useTranslation } from "react-i18next";

import { PromptCover } from "@/components/prompts/prompt-cover";
import { formatPromptDate, type Prompt } from "@/services/api/prompts";

/*
 * 提示词详情：左边大图，右边标题/标签/提示词正文和操作按钮。
 * 以图为主，正文放在可滚动区域里，不撑高弹窗。
 */
export function PromptDetailDialog({ prompt, onClose, onCopy, onSaveAsset }: { prompt: Prompt | null; onClose: () => void; onCopy: (prompt: string) => void; onSaveAsset?: (prompt: Prompt) => void }) {
    const { i18n, t } = useTranslation();
    const references = prompt ? prompt.referenceImageUrls.filter((url) => url !== prompt.coverUrl).slice(0, 8) : [];

    return (
        <Modal open={Boolean(prompt)} onCancel={onClose} footer={null} width={1080} centered title={null} styles={{ body: { padding: 0 } }} destroyOnHidden>
            {prompt ? (
                <div className="flex h-[80dvh] max-h-[760px] min-h-0 flex-col sm:flex-row">
                    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-2 bg-subtle p-4">
                        <div className="flex min-h-0 flex-1 items-center justify-center">
                            <PromptCover src={prompt.coverUrl} alt={prompt.title} className="max-h-full max-w-full object-contain" />
                        </div>
                        {references.length ? (
                            <div className="thin-scrollbar flex shrink-0 gap-2 overflow-x-auto">
                                {references.map((url) => (
                                    <PromptCover key={url} src={url} alt="" className="size-16 shrink-0 rounded-md object-cover" />
                                ))}
                            </div>
                        ) : null}
                    </div>
                    <div className="flex w-full shrink-0 flex-col gap-3 border-t border-line p-5 sm:w-[360px] sm:border-l sm:border-t-0">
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
                        <div className="flex items-center gap-2">
                            <Button type="primary" className="!flex-1" icon={<Copy className="size-4" />} onClick={() => onCopy(prompt.prompt)}>
                                {t("common.copyPrompt")}
                            </Button>
                            {onSaveAsset ? (
                                <Button icon={<FolderPlus className="size-4" />} onClick={() => onSaveAsset(prompt)}>
                                    {t("common.addToAssets")}
                                </Button>
                            ) : null}
                        </div>
                    </div>
                </div>
            ) : null}
        </Modal>
    );
}

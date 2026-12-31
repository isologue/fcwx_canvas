import { getImageBlob } from "@/services/image-storage";
import { getMediaBlob } from "@/services/file-storage";
import { ArrowUpRight, AudioLines, Copy, Download, FileText, Group, ImageIcon, Layers3, PencilLine, Plus, Search, Trash2, Upload, Video } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Card, Drawer, Empty, Form, Image, Input, Modal, Pagination, Select, Space, Tag, Tooltip, Typography } from "antd";
import { saveAs } from "file-saver";
import { LayoutGroup, motion, useReducedMotion } from "motion/react";
import styles from "@/components/library/library-browser.module.css";
import { SiteThemeDecoration } from "@/components/layout/site-theme-decoration";

import { useCopyText } from "@/hooks/use-copy-text";
import { canvasGroupAssetSummary } from "@/lib/canvas/canvas-group-asset";
import { formatBytes, readFileAsDataUrl } from "@/lib/image-utils";
import { createVideoThumbnail, uploadImage } from "@/services/image-storage";
import { cn } from "@/lib/utils";
import { assetCoverUrl, useAssetStore, type Asset, type AssetKind, type ImageAsset } from "@/stores/use-asset-store";
import { exportAssets, readAssetPackage } from "./asset-transfer";

type AssetFormValues = {
    kind: AssetKind;
    title: string;
    coverUrl: string;
    tags: string[];
    source?: string;
    note?: string;
    content?: string;
};

type ImageDraft = ImageAsset["data"] | null;

const kindOptions = [
    { label: "全部", value: "all", icon: Layers3 },
    { label: "文本", value: "text", icon: FileText },
    { label: "图片", value: "image", icon: ImageIcon },
    { label: "视频", value: "video", icon: Video },
    { label: "音频", value: "audio", icon: AudioLines },
    { label: "组", value: "group", icon: Group },
] as const;

export default function AssetsPage() {
    const { message } = App.useApp();
    const copyText = useCopyText();
    const [form] = Form.useForm<AssetFormValues>();
    const coverInputRef = useRef<HTMLInputElement>(null);
    const imageInputRef = useRef<HTMLInputElement>(null);
    const assetInputRef = useRef<HTMLInputElement>(null);
    const reducedMotion = useReducedMotion();
    const hydrated = useAssetStore((state) => state.hydrated);
    const assets = useAssetStore((state) => state.assets);
    const addAsset = useAssetStore((state) => state.addAsset);
    const updateAsset = useAssetStore((state) => state.updateAsset);
    const removeAsset = useAssetStore((state) => state.removeAsset);
    const [keyword, setKeyword] = useState("");
    const [kindFilter, setKindFilter] = useState<AssetKind | "all">("all");
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(10);
    const [editingAsset, setEditingAsset] = useState<Asset | null>(null);
    const [isAssetOpen, setIsAssetOpen] = useState(false);
    const [previewAsset, setPreviewAsset] = useState<Asset | null>(null);
    const [deletingAsset, setDeletingAsset] = useState<Asset | null>(null);
    const [formKind, setFormKind] = useState<AssetKind>("text");
    const [imageDraft, setImageDraft] = useState<ImageDraft>(null);
    const coverUrl = Form.useWatch("coverUrl", form) || "";
    const title = Form.useWatch("title", form) || "";
    const tags = Form.useWatch("tags", form) || [];
    const content = Form.useWatch("content", form) || "";
    const validAssets = useMemo(() => assets.filter((asset) => asset.kind === "text" || asset.kind === "image" || asset.kind === "video" || asset.kind === "audio" || asset.kind === "group"), [assets]);

    const searchedAssets = useMemo(() => {
        const query = keyword.trim().toLowerCase();
        return query ? validAssets.filter((asset) => assetSearchText(asset).includes(query)) : validAssets;
    }, [validAssets, keyword]);
    const counts = useMemo(() => {
        const result = { all: searchedAssets.length, text: 0, image: 0, video: 0, audio: 0, group: 0 };
        for (const asset of searchedAssets) result[asset.kind]++;
        return result;
    }, [searchedAssets]);
    const filteredAssets = useMemo(() => kindFilter === "all" ? searchedAssets : searchedAssets.filter((asset) => asset.kind === kindFilter), [searchedAssets, kindFilter]);

    const visibleAssets = useMemo(() => {
        const start = (page - 1) * pageSize;
        return filteredAssets.slice(start, start + pageSize);
    }, [filteredAssets, page, pageSize]);

    useEffect(() => {
        const maxPage = Math.max(1, Math.ceil(filteredAssets.length / pageSize));
        setPage((value) => Math.min(value, maxPage));
    }, [filteredAssets.length, pageSize]);

    const openCreate = () => {
        setEditingAsset(null);
        setImageDraft(null);
        setFormKind("text");
        form.setFieldsValue({ kind: "text", title: "", coverUrl: "", tags: [], source: "手动添加", note: "", content: "" });
        setIsAssetOpen(true);
    };

    const openEdit = (asset: Asset) => {
        if (asset.kind === "group") {
            message.info("组资产请在画布中编辑后重新保存");
            return;
        }
        setEditingAsset(asset);
        setFormKind(asset.kind);
        setImageDraft(asset.kind === "image" ? asset.data : null);
        form.setFieldsValue({
            kind: asset.kind,
            title: asset.title,
            coverUrl: asset.coverUrl,
            tags: asset.tags || [],
            source: asset.source,
            note: asset.note,
            content: asset.kind === "text" ? asset.data.content : "",
        });
        setIsAssetOpen(true);
    };

    const saveAsset = async () => {
        const values = await form.validateFields();
        const base = {
            title: values.title.trim(),
            coverUrl: values.coverUrl?.trim() || (values.kind === "image" && imageDraft ? imageDraft.dataUrl : ""),
            tags: values.tags || [],
            source: values.source?.trim(),
            note: values.note?.trim(),
            metadata: editingAsset?.metadata || { source: "manual" },
        };

        if (values.kind === "text") {
            const asset = { ...base, kind: "text" as const, data: { content: (values.content || "").trim() } };
            editingAsset ? updateAsset(editingAsset.id, asset) : addAsset(asset);
        } else {
            if (!imageDraft) {
                message.error("请选择图片文件");
                return;
            }
            const asset = { ...base, kind: "image" as const, data: imageDraft };
            editingAsset ? updateAsset(editingAsset.id, asset) : addAsset(asset);
        }

        message.success(editingAsset ? "资产已更新" : "资产已保存");
        setIsAssetOpen(false);
    };

    const readCoverFile = async (file?: File) => {
        if (!file) return;
        const dataUrl = await readFileAsDataUrl(file);
        form.setFieldValue("coverUrl", dataUrl);
    };

    const readImageFile = async (file?: File) => {
        if (!file || !file.type.startsWith("image/")) return;
        const image = await uploadImage(file, { title: file.name, source: "asset-upload" });
        const draft = { dataUrl: image.url, storageKey: image.storageKey, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType };
        setImageDraft(draft);
        if (!form.getFieldValue("coverUrl")) form.setFieldValue("coverUrl", draft.dataUrl);
        if (!form.getFieldValue("title")) form.setFieldValue("title", file.name);
    };

    const copyAssetText = async (asset: Asset) => {
        if (asset.kind !== "text") return;
        copyText(asset.data.content, "文本已复制");
    };

    const downloadImage = (asset: Asset) => {
        if (asset.kind !== "image" && asset.kind !== "video" && asset.kind !== "audio") return;
        saveAs(asset.kind === "image" ? asset.data.dataUrl : asset.data.url, `${asset.title || "asset"}.${asset.data.mimeType.split("/")[1] || "bin"}`);
    };

    const exportAllAssets = async () => {
        if (!validAssets.length) {
            message.warning("暂无资产可导出");
            return;
        }
        await exportAssets(validAssets, "assets.zip");
    };

    const importAssetZip = async (file?: File) => {
        if (!file) return;
        try {
            const importedAssets = await readAssetPackage(file);
            importedAssets.forEach((asset) => {
                const payload = { ...asset } as Record<string, unknown>;
                delete payload.id;
                delete payload.createdAt;
                delete payload.updatedAt;
                addAsset(payload as Parameters<typeof addAsset>[0]);
            });
            message.success(`已导入 ${importedAssets.length} 个资产`);
        } catch {
            message.error("导入失败，请选择有效的资产压缩包");
        } finally {
            if (assetInputRef.current) assetInputRef.current.value = "";
        }
    };

    const confirmDelete = () => {
        if (!deletingAsset) return;
        removeAsset(deletingAsset.id);
        message.success("资产已删除");
        setDeletingAsset(null);
    };

    return (
        <div className="flex h-full flex-col overflow-hidden bg-background text-fg">
            <main className="min-h-0 flex-1 overflow-y-auto">
                <div className="mx-auto w-full max-w-[1440px] px-4 py-6 sm:px-8 sm:py-8">
                    <header className={cn(styles.header, "relative isolate mb-5 flex flex-wrap items-center justify-between gap-3 overflow-hidden rounded-2xl border border-line px-5 py-6 sm:px-7")}>
                        <SiteThemeDecoration placement="corner" />
                        <div>
                            <div className="mb-2 flex items-center gap-1.5 text-[11px] font-medium tracking-widest text-site-theme-accent"><Layers3 className="size-4" /> 创作收藏</div>
                            <h1 className="text-2xl font-semibold tracking-tight text-fg sm:text-3xl">我的资产</h1>
                            <p className="mt-1 text-[13px] text-fg-muted">收藏常用文本、媒体和画布组 · 共 <span className="font-medium tabular-nums text-fg">{validAssets.length}</span> 项</p>
                        </div>
                        <div className="flex items-center gap-1">
                            <button
                                type="button"
                                className="inline-flex size-8 items-center justify-center rounded-md text-fg-muted transition hover:bg-surface-hover hover:text-fg"
                                onClick={() => void exportAllAssets()}
                                aria-label="导出资产"
                                title="导出资产"
                            >
                                <Download className="size-4" />
                            </button>
                            <button
                                type="button"
                                className="inline-flex size-8 items-center justify-center rounded-md text-fg-muted transition hover:bg-surface-hover hover:text-fg"
                                onClick={() => assetInputRef.current?.click()}
                                aria-label="导入资产"
                                title="导入资产"
                            >
                                <Upload className="size-4" />
                            </button>
                            <Button type="primary" icon={<Plus className="size-4" />} onClick={openCreate} aria-label="新增资产">新增资产</Button>
                        </div>
                    </header>

                    <div className="flex flex-col gap-3 pb-4">
                        <Input.Search
                            className="w-full max-w-xl"
                            allowClear
                            prefix={<Search className="size-4 text-fg-faint" />}
                            value={keyword}
                            placeholder="搜索标题、内容、标签或来源"
                            onChange={(event) => {
                                setPage(1);
                                setKeyword(event.target.value);
                            }}
                            onSearch={(value) => {
                                setPage(1);
                                setKeyword(value);
                            }}
                        />
                        <LayoutGroup id="asset-kind-filter">
                            <div role="group" aria-label="资产类型筛选" className="thin-scrollbar flex max-w-full gap-1 overflow-x-auto rounded-xl border border-line bg-surface/80 p-1">
                                {kindOptions.map(({ value, label, icon: Icon }) => (
                                    <button key={value} type="button" aria-pressed={kindFilter === value} onClick={() => { setPage(1); setKindFilter(value); }} className="relative isolate flex shrink-0 items-center gap-1.5 rounded-lg px-3 py-2 text-xs focus-visible:outline-2 focus-visible:outline-ring motion-safe:active:scale-[.97]">
                                        {kindFilter === value ? <motion.span layoutId={reducedMotion ? undefined : "asset-kind-pill"} initial={false} transition={reducedMotion ? { duration: 0 } : { type: "spring", stiffness: 470, damping: 34 }} className={cn(styles.filterIndicator, "pointer-events-none absolute inset-0 -z-10 rounded-lg")} /> : null}
                                        <Icon className={cn("size-4", kindFilter === value ? "text-site-theme-accent" : "text-fg-muted")} />
                                        <span className={kindFilter === value ? "font-semibold text-fg" : "text-fg-muted"}>{label}</span>
                                        <span className="text-[10px] tabular-nums text-fg-muted">{counts[value]}</span>
                                    </button>
                                ))}
                            </div>
                        </LayoutGroup>
                    </div>

                    <div className="border-t border-line pt-4">
                        <div className="mb-4 flex items-center justify-between gap-3 text-xs text-fg-muted"><span role="status" aria-live="polite">{hydrated ? `显示 ${filteredAssets.length} 项资产` : "正在载入资产…"}</span>{keyword || kindFilter !== "all" ? <Button type="text" size="small" onClick={() => { setKeyword(""); setKindFilter("all"); setPage(1); }}>清除筛选</Button> : null}</div>
                        <div className="flex flex-col gap-5">
                            <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3 xl:grid-cols-4" data-asset-grid>
                                {visibleAssets.map((asset) => (
                                    <AssetCard key={asset.id} asset={asset} onOpen={() => setPreviewAsset(asset)} onEdit={() => openEdit(asset)} onCopy={copyAssetText} onDownload={downloadImage} onDelete={() => setDeletingAsset(asset)} />
                                ))}
                            </div>

                            {hydrated && !visibleAssets.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={validAssets.length ? "没有找到符合筛选条件的资产" : "还没有收藏资产"} className="workspace-fade-in py-14">{validAssets.length ? <Button onClick={() => { setKeyword(""); setKindFilter("all"); setPage(1); }}>清除筛选</Button> : <Button type="primary" onClick={openCreate}>新增资产</Button>}</Empty> : null}

                            <div className="flex justify-center">
                                <Pagination
                                    current={page}
                                    pageSize={pageSize}
                                    total={filteredAssets.length}
                                    showSizeChanger
                                    pageSizeOptions={[10, 20, 50, 100]}
                                    onChange={(nextPage, nextPageSize) => {
                                        setPage(nextPage);
                                        setPageSize(nextPageSize);
                                    }}
                                />
                            </div>
                        </div>
                    </div>
                </div>
            </main>

            <Modal title={editingAsset ? "编辑资产" : "新增资产"} open={isAssetOpen} width={980} onCancel={() => setIsAssetOpen(false)} onOk={() => void saveAsset()} okText="保存" cancelText="取消" destroyOnHidden>
                <div className="grid gap-6 pt-1 lg:grid-cols-[minmax(0,1fr)_320px]">
                    <Form form={form} layout="vertical" requiredMark={false} initialValues={{ kind: "text", tags: [] }}>
                        <Form.Item name="kind" label="类型">
                            <Select
                                options={[
                                    { label: "文本", value: "text" },
                                    { label: "图片", value: "image" },
                                ]}
                                onChange={(value) => setFormKind(value)}
                            />
                        </Form.Item>
                        <Form.Item name="title" label="标题" rules={[{ required: true, message: "请输入标题" }]}>
                            <Input size="large" placeholder="给资产起一个容易检索的名字" />
                        </Form.Item>
                        <Form.Item name="coverUrl" label="封面 URL">
                            <Space.Compact className="w-full">
                                <Input placeholder="可粘贴图片 URL，也可以上传本地封面" />
                                <Button icon={<Upload className="size-3.5" />} onClick={() => coverInputRef.current?.click()}>
                                    上传
                                </Button>
                            </Space.Compact>
                        </Form.Item>
                        <Form.Item name="tags" label="标签">
                            <Select mode="tags" tokenSeparators={[",", "，"]} placeholder="输入标签后回车" />
                        </Form.Item>
                        <div className="grid gap-4 sm:grid-cols-2">
                            <Form.Item name="source" label="来源">
                                <Input placeholder="手动添加 / 画布 / 提示词库" />
                            </Form.Item>
                            <Form.Item name="note" label="备注">
                                <Input placeholder="可选" />
                            </Form.Item>
                        </div>
                        {formKind === "text" ? (
                            <Form.Item name="content" label="文本内容" rules={[{ required: true, message: "请输入文本内容" }]}>
                                <Input.TextArea rows={8} placeholder="保存提示词、说明文案、参考描述等文本资产" />
                            </Form.Item>
                        ) : (
                            <Form.Item label="图片内容" required>
                                <div className="rounded-lg border border-dashed border-line-strong p-4">
                                    <Button icon={<Upload className="size-4" />} onClick={() => imageInputRef.current?.click()}>
                                        选择图片文件
                                    </Button>
                                    {imageDraft ? (
                                        <Typography.Text type="secondary" className="ml-3 text-xs">
                                            {imageDraft.width}x{imageDraft.height} · {formatBytes(imageDraft.bytes)}
                                        </Typography.Text>
                                    ) : (
                                        <Typography.Text type="secondary" className="ml-3 text-xs">
                                            未选择图片
                                        </Typography.Text>
                                    )}
                                </div>
                            </Form.Item>
                        )}
                    </Form>
                    <div className="rounded-xl border border-line bg-surface p-4">
                        <Typography.Text strong>预览</Typography.Text>
                        <div className="mt-3 overflow-hidden rounded-lg border border-line bg-background">
                            {coverUrl || imageDraft?.dataUrl ? (
                                <img src={coverUrl || imageDraft?.dataUrl} alt="" className="aspect-[4/3] w-full object-cover" />
                            ) : (
                                <div className="flex aspect-[4/3] items-center justify-center bg-subtle p-5 text-center text-sm text-fg-muted">{content || "暂无封面"}</div>
                            )}
                            <div className="p-4">
                                <Typography.Text strong ellipsis className="block">
                                    {title || "未命名资产"}
                                </Typography.Text>
                                <div className="mt-2 flex flex-wrap gap-1.5">
                                    {tags.length ? (
                                        tags.map((tag) => (
                                            <Tag key={tag} className="m-0">
                                                {tag}
                                            </Tag>
                                        ))
                                    ) : (
                                        <Tag className="m-0">未打标签</Tag>
                                    )}
                                </div>
                            </div>
                        </div>
                    </div>
                </div>
                <input
                    ref={coverInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(event) => {
                        void readCoverFile(event.target.files?.[0]);
                        event.target.value = "";
                    }}
                />
                <input
                    ref={imageInputRef}
                    type="file"
                    accept="image/*"
                    className="hidden"
                    onChange={(event) => {
                        void readImageFile(event.target.files?.[0]);
                        event.target.value = "";
                    }}
                />
            </Modal>

            <AssetDrawer asset={previewAsset} onClose={() => setPreviewAsset(null)} onCopy={copyAssetText} onDownload={downloadImage} />

            <input ref={assetInputRef} type="file" accept="application/zip,.zip" className="hidden" onChange={(event) => void importAssetZip(event.target.files?.[0])} />

            <Modal title="删除资产" open={Boolean(deletingAsset)} onCancel={() => setDeletingAsset(null)} onOk={confirmDelete} okText="删除" okButtonProps={{ danger: true }} cancelText="取消">
                确定删除「{deletingAsset?.title}」吗？删除后会从我的资产中移除。
            </Modal>
        </div>
    );
}

function AssetCard({ asset, onOpen, onEdit, onCopy, onDownload, onDelete }: { asset: Asset; onOpen: () => void; onEdit: () => void; onCopy: (asset: Asset) => void; onDownload: (asset: Asset) => void; onDelete: () => void }) {
    const cover = asset.coverUrl || (asset.kind === "image" ? asset.data.dataUrl : "");
    const [missing, setMissing] = useState(false);
    useEffect(() => setMissing(false), [asset.id, cover, asset.metadata?.resourceDeleted]);
    const deleted = asset.metadata?.resourceDeleted === true || missing;
    const summary = assetSummary(asset);
    const KindIcon = kindOptions.find((option) => option.value === asset.kind)?.icon || Layers3;
    return (
        <Card
            hoverable
            className={cn(styles.card, "group flex h-full flex-col overflow-hidden motion-safe:transition-[translate,box-shadow,border-color] motion-safe:hover:-translate-y-0.5 hover:border-line-strong")}
            styles={{ body: { padding: 0, display: "flex", flexDirection: "column", flex: 1 } }}
            cover={
                <button type="button" className="group relative block w-full overflow-hidden text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring" onClick={onOpen}>
                    {deleted ? (
                        <div className="flex aspect-[4/3] items-center justify-center bg-subtle text-sm text-fg-muted">资源已删除</div>
                    ) : cover ? (
                        <img src={cover} alt={asset.title} loading="lazy" decoding="async" onError={() => setMissing(true)} className="aspect-[4/3] w-full object-cover motion-safe:transition-transform motion-safe:duration-300 motion-safe:group-hover:scale-[1.04]" />
                    ) : (
                        <div className={cn(styles.placeholder, "flex aspect-[4/3] flex-col items-center justify-center gap-3 overflow-hidden p-5 text-center text-sm leading-6 text-fg-muted")}><KindIcon className="size-7 shrink-0 text-site-theme-accent" strokeWidth={1.5} /><span className="line-clamp-3 max-w-full break-words">{asset.kind === "text" ? asset.data.content : asset.kind === "group" ? canvasGroupAssetSummary(asset.data) : assetKindLabel(asset.kind)}</span></div>
                    )}
                    <span className="pointer-events-none absolute right-3 top-3 grid size-8 place-items-center rounded-lg border border-line bg-surface/95 text-site-theme-accent shadow-sm opacity-0 transition-opacity group-hover:opacity-100 group-focus-visible:opacity-100"><ArrowUpRight className="size-4" /></span>
                </button>
            }
        >
            <button type="button" className="block w-full flex-1 text-left focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring" onClick={onOpen}>
                <div className="p-4">
                    <div className="flex items-start justify-between gap-3">
                        <div className="min-w-0">
                            <h2 className="line-clamp-1 text-sm font-semibold text-fg">{asset.title}</h2>
                            <Typography.Text type="secondary" className="mt-1 block text-xs">
                                {asset.source || "未标注来源"}
                            </Typography.Text>
                        </div>
                        <Tag className="m-0 shrink-0 text-[11px]">{assetKindLabel(asset.kind)}</Tag>
                        {deleted ? <Tag color="red" className="m-0 shrink-0 text-[11px]">资源已删除</Tag> : null}
                    </div>
                    <Typography.Paragraph type="secondary" ellipsis={{ rows: 3 }} className="!mb-0 !mt-2 !text-xs !leading-5">
                        {summary}
                    </Typography.Paragraph>
                    <div className="mt-3 flex flex-wrap gap-1.5">
                        {(asset.tags || []).slice(0, 3).map((tag) => (
                            <Tag key={tag} className="m-0 text-[11px]">
                                {tag}
                            </Tag>
                        ))}
                        {!asset.tags?.length ? <Tag className="m-0 text-[11px]">无标签</Tag> : null}
                    </div>
                </div>
            </button>
            <div data-asset-card-actions className="mx-4 flex min-w-0 flex-wrap items-center gap-1 border-t border-line py-3">
                <Button type="text" size="small" className="!h-8 !px-2 !rounded-lg motion-safe:active:scale-[.96]" icon={<ArrowUpRight className="size-3.5 text-site-theme-accent" />} onClick={onOpen} aria-label="查看资产"><span className="font-medium text-fg">查看</span></Button>
                <div className="ml-auto flex items-center gap-1">
                    {(asset.kind === "text" || asset.kind === "image") ? <AssetCardAction label="编辑资产" icon={<PencilLine className="size-4" />} onClick={onEdit} /> : null}
                    {asset.kind === "text" ? <AssetCardAction label="复制文本" icon={<Copy className="size-4" />} onClick={() => void onCopy(asset)} /> : null}
                    {!deleted && (asset.kind === "image" || asset.kind === "video" || asset.kind === "audio") ? <AssetCardAction label="下载资产" icon={<Download className="size-4" />} onClick={() => onDownload(asset)} /> : null}
                    <span aria-hidden className="mx-0.5 h-4 w-px bg-line" />
                    <AssetCardAction label="删除资产" icon={<Trash2 className="size-4" />} onClick={onDelete} danger />
                </div>
            </div>
        </Card>
    );
}

function AssetCardAction({ label, icon, onClick, danger = false }: { label: string; icon: React.ReactNode; onClick: () => void; danger?: boolean }) {
    return <Tooltip title={label} mouseEnterDelay={0.3}><Button type="text" size="small" danger={danger} icon={icon} onClick={onClick} aria-label={label} className="!size-8 !min-w-8 !rounded-lg !p-0 motion-safe:transition-[background-color,scale] motion-safe:active:scale-[.92]" /></Tooltip>;
}

function AssetDrawer({ asset, onClose, onCopy, onDownload }: { asset: Asset | null; onClose: () => void; onCopy: (asset: Asset) => void; onDownload: (asset: Asset) => void }) {

    const cover = asset ? asset.coverUrl || (asset.kind === "image" ? asset.data.dataUrl : "") : "";
    const [missing, setMissing] = useState(false);
    const updateAsset = useAssetStore((state) => state.updateAsset);
    useEffect(() => setMissing(false), [asset?.id, asset?.metadata?.resourceDeleted]);
    useEffect(() => {
        if (!asset || asset.kind !== "video" || asset.coverUrl || asset.data.coverStorageKey || !asset.data.url || asset.metadata?.resourceDeleted) return;
        let active = true;
        void createVideoThumbnail(asset.data.url, asset.title).then((thumbnail) => {
            if (!active || !thumbnail) return;
            updateAsset(asset.id, { coverUrl: thumbnail.url, data: { ...asset.data, coverStorageKey: thumbnail.storageKey } });
        });
        return () => {
            active = false;
        };
    }, [asset, updateAsset]);
    const deleted = asset?.metadata?.resourceDeleted === true || missing;
    return (
        <Drawer title="资产详情" open={Boolean(asset)} size="large" onClose={onClose}>
            {asset ? (
                <div className="space-y-5">
                    {deleted ? (
                        <div className="rounded-lg border border-line bg-surface p-8 text-center text-sm text-fg-muted">资源已删除</div>
                    ) : cover ? (
                        <Image src={cover} alt={asset.title} onError={() => setMissing(true)} className="rounded-lg" />
                    ) : (
                        <div className="rounded-lg border border-line bg-surface p-5 text-sm leading-6 text-fg-muted">{asset.kind === "text" ? asset.data.content : asset.kind === "group" ? canvasGroupAssetSummary(asset.data) : "暂无封面"}</div>
                    )}
                    <div>
                        <Typography.Title level={4} className="!mb-2">
                            {asset.title}
                        </Typography.Title>
                        <Space size={[4, 4]} wrap>
                            <Tag>{assetKindLabel(asset.kind)}</Tag>
                            {(asset.tags || []).map((tag) => (
                                <Tag key={tag}>{tag}</Tag>
                            ))}
                        </Space>
                    </div>
                    {!deleted ? <div className="rounded-lg border border-line p-4">
                        <Typography.Text type="secondary" className="block text-xs">
                            内容
                        </Typography.Text>
                        {asset.kind === "text" ? (
                            <Typography.Paragraph className="mt-2 whitespace-pre-wrap">{asset.data.content}</Typography.Paragraph>
                        ) : asset.kind === "video" ? (
                            <video src={asset.data.url} controls onError={() => setMissing(true)} className="mt-2 aspect-video w-full rounded-lg bg-black" />
                        ) : asset.kind === "audio" ? (
                            <audio src={asset.data.url} controls onError={() => setMissing(true)} className="mt-2 w-full" />
                        ) : asset.kind === "group" ? (
                            <Typography.Text className="mt-2 block">{canvasGroupAssetSummary(asset.data)}。请在画布中插入后编辑。</Typography.Text>
                        ) : (
                            <Typography.Text className="mt-2 block">
                                {asset.data.width}x{asset.data.height} · {formatBytes(asset.data.bytes)} · {asset.data.mimeType}
                            </Typography.Text>
                        )}
                    </div> : null}
                    {asset.note ? (
                        <div>
                            <Typography.Text type="secondary">备注</Typography.Text>
                            <Typography.Paragraph className="mt-1">{asset.note}</Typography.Paragraph>
                        </div>
                    ) : null}
                    <Space>
                        {asset.kind === "text" ? (
                            <Button type="primary" icon={<Copy className="size-4" />} onClick={() => onCopy(asset)}>
                                复制文本
                            </Button>
                        ) : null}
                        {!deleted && (asset.kind === "image" || asset.kind === "video" || asset.kind === "audio") ? (
                            <Button type="primary" icon={<Download className="size-4" />} onClick={() => onDownload(asset)}>
                                {asset.kind === "video" ? "下载视频" : asset.kind === "audio" ? "下载音频" : "下载图片"}
                            </Button>
                        ) : null}
                    </Space>
                </div>
            ) : null}
        </Drawer>
    );
}

async function readAssetMediaBlob(asset: Extract<Asset, { kind: "image" | "video" }>) {
    const storageKey = asset.data.storageKey;
    if (storageKey) {
        const stored = asset.kind === "image" ? await getImageBlob(storageKey) : await getMediaBlob(storageKey);
        if (stored) return stored;
    }
    const url = asset.kind === "video" ? asset.data.url : asset.data.dataUrl || asset.coverUrl;
    if (!url) return null;
    const response = await fetch(url);
    return response.ok ? response.blob() : null;
}

function assetSummary(asset: Asset) {
    if (asset.kind === "text") return asset.data.content;
    if (asset.kind === "group") return canvasGroupAssetSummary(asset.data);
    if (asset.kind === "audio") return `${formatBytes(asset.data.bytes)} · ${asset.data.mimeType}`;
    return `${asset.data.width}x${asset.data.height} · ${formatBytes(asset.data.bytes)} · ${asset.data.mimeType}`;
}

function assetSearchText(asset: Asset) {
    const content = asset.kind === "text" ? asset.data.content : asset.kind === "group" ? canvasGroupAssetSummary(asset.data) : asset.data.mimeType;
    return [asset.title, asset.source || "", asset.note || "", (asset.tags || []).join(" "), content].join(" ").toLowerCase();
}

function assetKindLabel(kind: AssetKind) {
    return kind === "image" ? "图片" : kind === "video" ? "视频" : kind === "audio" ? "音频" : kind === "group" ? "组" : "文本";
}

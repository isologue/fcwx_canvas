"use client";

import { useEffect, useMemo, useState } from "react";
import { App, Button, Form, Input, InputNumber, Modal, Select, Switch, Tag, Tooltip, Upload } from "antd";
import type { UploadProps } from "antd";
import { ArrowDown, ArrowUp, Check, ImagePlus, Images, Pencil, Plus, RefreshCw, Trash2 } from "lucide-react";

import { AdminRequired } from "@/components/layout/admin-required";
import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { PromptCover } from "@/components/prompts/prompt-cover";
import { uploadResourceFile } from "@/services/api/resource-upload";
import { deleteShowcase, fetchAdminShowcase, fetchAdminShowcaseSettings, reorderShowcase, saveShowcase, saveShowcaseSettings, type ShowcaseItem } from "@/services/api/showcase";
import { saveSiteSettings } from "@/services/api/site";
import { useSiteLogo } from "@/components/layout/site-logo-provider";

type ShowcaseForm = {
    title: string;
    description?: string;
    tags?: string[];
    sortOrder: number;
    enabled: boolean;
};

export default function AdminShowcasePage() {
    const { message, modal } = App.useApp();
    const [form] = Form.useForm<ShowcaseForm>();
    const [items, setItems] = useState<ShowcaseItem[]>([]);
    const [loading, setLoading] = useState(false);
    const [open, setOpen] = useState(false);
    const [saving, setSaving] = useState(false);
    const [uploading, setUploading] = useState(false);
    const [editing, setEditing] = useState<ShowcaseItem | null>(null);
    const [imageUrl, setImageUrl] = useState("");
    // 保存时用公开路径，预览时用登录态路径或本地对象 URL——新图还没保存，公开接口查不到它。
    const [imagePreview, setImagePreview] = useState("");
    const [assetOpen, setAssetOpen] = useState(false);
    // 作品类型：图片或视频，首页按类型渲染。
    const [mediaType, setMediaType] = useState<"image" | "video">("image");
    // 批量删除：进入选择模式后点卡片勾选。
    const [selecting, setSelecting] = useState(false);
    const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
    const { logoUrl: siteLogo, setLogoUrl: setSiteLogo } = useSiteLogo();
    const [logoUploading, setLogoUploading] = useState(false);
    const [batchHours, setBatchHours] = useState(0);
    const [savingBatchHours, setSavingBatchHours] = useState(false);

    const load = async () => {
        setLoading(true);
        try {
            setItems(await fetchAdminShowcase());
        } catch (error) {
            message.error(error instanceof Error ? error.message : "加载作品失败");
        } finally {
            setLoading(false);
        }
    };

    useEffect(() => {
        void load();
        void fetchAdminShowcaseSettings()
            .then((settings) => setBatchHours(settings.promptBatchHours || 0))
            .catch(() => undefined);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const saveBatchHours = async () => {
        setSavingBatchHours(true);
        try {
            const settings = await saveShowcaseSettings({ promptBatchHours: batchHours });
            setBatchHours(settings.promptBatchHours);
            message.success("作品轮换设置已保存");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
        } finally {
            setSavingBatchHours(false);
        }
    };

    const openItem = (item?: ShowcaseItem) => {
        setEditing(item || null);
        setImageUrl(item?.imageUrl || "");
        setImagePreview(item?.imageUrl || "");
        setMediaType(item?.mediaType === "video" ? "video" : "image");
        form.setFieldsValue(
            item
                ? { title: item.title, description: item.description, tags: item.tags, sortOrder: item.sortOrder, enabled: item.enabled }
                : { title: "", description: "", tags: [], sortOrder: items.length, enabled: true },
        );
        setOpen(true);
    };


    // 站点 Logo：上传后存进站点配置，访客也能看到。
    const uploadLogo: UploadProps["customRequest"] = async ({ file, onSuccess, onError }) => {
        setLogoUploading(true);
        try {
            const blob = file as File;
            const key = `logo-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            await uploadResourceFile(key, blob, { title: "站点 Logo", source: "site-logo" }, undefined);
            const settings = await saveSiteSettings({ logoUrl: `/go-api/site/logo/${key}` });
            setSiteLogo(settings.logoUrl);
            message.success("Logo 已更新");
            onSuccess?.(settings.logoUrl);
        } catch (error) {
            const err = error instanceof Error ? error : new Error("上传失败");
            message.error(err.message);
            onError?.(err);
        } finally {
            setLogoUploading(false);
        }
    };

    const clearLogo = async () => {
        try {
            await saveSiteSettings({ logoUrl: "" });
            setSiteLogo("");
            message.success("已恢复默认 Logo");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "清除失败");
        }
    };

    /*
     * 批量创建作品：资产可能还没进服务端（本地 dataUrl / blob），先逐个上传再建作品。
     * 单条「添加作品」和批量选择都走这里，避免两套逻辑。
     */
    const createShowcaseItems = async (payloads: InsertAssetPayload[]) => {
        let created = 0;
        for (const payload of payloads) {
            if (payload.kind !== "image" && payload.kind !== "video") continue;
            const isVideo = payload.kind === "video";
            let publicUrl = "";
            if (payload.storageKey) {
                publicUrl = `/go-api/showcase/images/${payload.storageKey}`;
            } else {
                const source = isVideo ? payload.url : payload.dataUrl;
                const blob = await fetch(source).then((res) => res.blob());
                const key = `showcase-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
                await uploadResourceFile(key, blob, { title: payload.title, source: "showcase" }, undefined);
                publicUrl = `/go-api/showcase/images/${key}`;
            }
            await saveShowcase({
                title: payload.title || "未命名作品",
                description: "",
                imageUrl: publicUrl,
                mediaType: payload.kind,
                tags: [],
                sortOrder: items.length + created,
                enabled: true,
            });
            created += 1;
        }
        return created;
    };

    const handleInsertAssets = async (payloads: InsertAssetPayload[]) => {
        setAssetOpen(false);
        const batches = payloads.filter((payload) => payload.kind === "image" || payload.kind === "video");
        if (!batches.length) {
            message.warning("作品展示只支持图片和视频，其他资产请先在画布或生成页保存成图片");
            return;
        }
        try {
            const created = await createShowcaseItems(batches);
            message.success(`已添加 ${created} 个作品${batches.length > created ? `（跳过 ${batches.length - created} 个不支持的资产）` : ""}`);
            await load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "添加作品失败");
        }
    };
    // 批量上传：每个文件上传后直接建一条作品，标题默认用文件名。
    const uploadBatch: UploadProps["customRequest"] = async ({ file, onSuccess, onError }) => {
        setUploading(true);
        try {
            const blob = file as File;
            const key = `showcase-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            await uploadResourceFile(key, blob, { title: blob.name, source: "showcase" }, undefined);
            await saveShowcase({
                title: blob.name.replace(/\.[^.]+$/, "") || "未命名作品",
                description: "",
                imageUrl: `/go-api/showcase/images/${key}`,
                mediaType: blob.type.startsWith("video/") ? "video" : "image",
                tags: [],
                sortOrder: items.length,
                enabled: true,
            });
            message.success(`已添加「${blob.name}」`);
            await load();
            onSuccess?.(key);
        } catch (error) {
            const err = error instanceof Error ? error : new Error("上传失败");
            message.error(err.message);
            onError?.(err);
        } finally {
            setUploading(false);
        }
    };
    const uploadImage: UploadProps["customRequest"] = async ({ file, onSuccess, onError }) => {
        setUploading(true);
        try {
            const blob = file as File;
            const key = `showcase-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            await uploadResourceFile(key, blob, { title: blob.name, source: "showcase" }, undefined);
            // 首页对访客可见，所以用公开的作品图路由，而不是需要登录的 storage 路径。
            const publicUrl = `/go-api/showcase/images/${key}`;
            setImageUrl(publicUrl);
            setImagePreview(URL.createObjectURL(blob));
            setMediaType(blob.type.startsWith("video/") ? "video" : "image");
            onSuccess?.(publicUrl);
        } catch (error) {
            const err = error instanceof Error ? error : new Error("上传失败");
            message.error(err.message);
            onError?.(err);
        } finally {
            setUploading(false);
        }
    };

    const save = async () => {
        const values = await form.validateFields();
        if (!imageUrl.trim()) {
            message.warning("请先上传作品图片/视频或填写地址");
            return;
        }
        setSaving(true);
        try {
            // 手填的站内地址换成公开路由，否则访客看首页会拿到 401。
            const normalized = imageUrl.trim().replace(/^\/api\/showcase\/images\//, "/go-api/showcase/images/");
            await saveShowcase({
                id: editing?.id,
                title: values.title,
                description: values.description || "",
                imageUrl: normalized,
                mediaType,
                tags: values.tags || [],
                sortOrder: values.sortOrder ?? 0,
                enabled: values.enabled,
            });
            message.success(editing ? "作品已更新" : "作品已添加");
            setOpen(false);
            await load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
        } finally {
            setSaving(false);
        }
    };

    const remove = (item: ShowcaseItem) => {
        modal.confirm({
            title: "删除作品",
            content: `确定删除「${item.title || "未命名作品"}」吗？删除后首页不再展示。`,
            okText: "删除",
            okButtonProps: { danger: true },
            cancelText: "取消",
            onOk: async () => {
                try {
                    await deleteShowcase(item.id);
                    message.success("已删除");
                    await load();
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "删除失败");
                }
            },
        });
    };

    const move = async (index: number, direction: -1 | 1) => {
        const target = index + direction;
        if (target < 0 || target >= items.length) return;
        const next = [...items];
        [next[index], next[target]] = [next[target], next[index]];
        setItems(next);
        try {
            await reorderShowcase(next.map((item) => item.id));
        } catch (error) {
            message.error(error instanceof Error ? error.message : "调整顺序失败");
            await load();
        }
    };

    const toggleSelected = (id: string) => {
        setSelectedIds((current) => {
            const next = new Set(current);
            if (next.has(id)) next.delete(id);
            else next.add(id);
            return next;
        });
    };

    const exitSelecting = () => {
        setSelecting(false);
        setSelectedIds(new Set());
    };

    // 批量删除：后端只有单条删除接口，这里串行删掉选中的作品。
    const removeSelected = () => {
        if (!selectedIds.size) return;
        const ids = Array.from(selectedIds);
        modal.confirm({
            title: `删除 ${ids.length} 个作品？`,
            content: "删除后首页不再展示，配图不会自动清理。",
            okText: "删除",
            okButtonProps: { danger: true },
            cancelText: "取消",
            onOk: async () => {
                try {
                    for (const id of ids) await deleteShowcase(id);
                    message.success(`已删除 ${ids.length} 个作品`);
                    exitSelecting();
                    await load();
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "删除失败");
                    await load();
                }
            },
        });
    };
    return (
        <AdminRequired>
            <main className="h-full overflow-auto bg-background text-fg">
                <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-6 py-10">
                <div className="flex items-center justify-between">
                    <div>
                        <h1 className="text-lg font-semibold text-fg">作品展示</h1>
                        <p className="mt-1 text-sm text-fg-muted">这里配置的内容会出现在网站首页。顺序与启用状态即时生效，未配置时首页回落到提示词库。</p>
                    </div>
                    <div className="flex items-center gap-2">
                        {selecting ? (
                            <>
                                <span className="text-xs text-fg-muted">已选 {selectedIds.size} 个</span>
                                <Button onClick={() => setSelectedIds(new Set(items.map((item) => item.id)))}>全选</Button>
                                <Button danger disabled={!selectedIds.size} onClick={removeSelected}>
                                    删除所选
                                </Button>
                                <Button onClick={exitSelecting}>取消</Button>
                            </>
                        ) : (
                            <>
                                <Upload accept="image/*,video/*" multiple showUploadList={false} customRequest={uploadBatch}>
                                    <Button icon={<ImagePlus className="size-4" />} loading={uploading}>
                                        批量上传
                                    </Button>
                                </Upload>
                                <Button disabled={!items.length} onClick={() => setSelecting(true)}>
                                    批量删除
                                </Button>
                                <Button type="primary" icon={<Plus className="size-4" />} onClick={() => openItem()}>
                                    添加作品
                                </Button>
                            </>
                        )}
                    </div>
                </div>

                {/* 站点 Logo：只在管理员可见，保存后侧边栏与首页都会用。 */}
                <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-line bg-surface p-4">
                    <div className="flex items-center gap-4">
                        <div className="flex size-14 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-line bg-subtle">
                            {siteLogo ? <img src={siteLogo} alt="站点 Logo" className="size-full object-contain p-1" /> : <span className="text-xs text-fg-faint">默认</span>}
                        </div>
                        <div>
                            <div className="text-sm font-medium text-fg">站点 Logo</div>
                            <div className="mt-0.5 text-xs text-fg-muted">显示在侧边栏与页面标题旁，留空则使用内置图标。建议正方形、透明背景。</div>
                        </div>
                    </div>
                    <div className="flex gap-2">
                        <Upload accept="image/*" showUploadList={false} customRequest={uploadLogo}>
                            <Button icon={<ImagePlus className="size-4" />} loading={logoUploading}>
                                上传 Logo
                            </Button>
                        </Upload>
                        {siteLogo ? (
                            <Button danger onClick={() => void clearLogo()}>
                                恢复默认
                            </Button>
                        ) : null}
                    </div>
                </div>

                {/* 作品轮换：没有自定义作品时，首页从提示词库按批次展示。 */}
                <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-line bg-surface p-4">
                    <div>
                        <div className="flex items-center gap-2 text-sm font-medium text-fg">
                            <RefreshCw className="size-4" />
                            提示词轮换
                        </div>
                        <div className="mt-0.5 text-xs text-fg-muted">首页未配置自定义作品时，从提示词库轮换展示；0 表示不自动切换，例如 6 表示每 6 小时换一批。</div>
                    </div>
                    <div className="flex items-center gap-2">
                        <InputNumber min={0} max={720} value={batchHours} onChange={(value) => setBatchHours(Number(value) || 0)} addonAfter="小时" />
                        <Button type="primary" loading={savingBatchHours} onClick={() => void saveBatchHours()}>
                            保存
                        </Button>
                    </div>
                </div>

                {items.length ? (
                    <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
                        {items.map((item, index) => (
                            <div
                                key={item.id}
                                className={`break-inside-avoid overflow-hidden rounded-xl border bg-surface ${selecting ? "cursor-pointer" : ""} ${selectedIds.has(item.id) ? "border-accent-solid ring-2 ring-accent-solid/40" : "border-line"}`}
                                onClick={selecting ? () => toggleSelected(item.id) : undefined}
                            >
                                <div className="relative flex aspect-[4/3] items-center justify-center overflow-hidden bg-subtle">
                                    {item.mediaType === "video" ? (
                                        <video src={item.imageUrl} muted loop playsInline preload="metadata" className="size-full object-contain" />
                                    ) : (
                                        <>
                                            <PromptCover src={item.imageUrl} alt="" className="absolute inset-0 size-full scale-110 object-cover opacity-35 blur-xl" />
                                            <PromptCover src={item.imageUrl} alt={item.title} className="relative z-10 size-full object-contain" />
                                        </>
                                    )}
                                    {selecting ? (
                                        <span className={`absolute right-2 top-2 z-10 flex size-6 items-center justify-center rounded-full border ${selectedIds.has(item.id) ? "border-accent-solid bg-accent-solid text-accent-solid-fg" : "border-white/80 bg-black/35 text-white"}`}>
                                            {selectedIds.has(item.id) ? <Check className="size-3.5" /> : null}
                                        </span>
                                    ) : null}
                                    {item.mediaType === "video" ? <span className="absolute bottom-2 right-2 rounded bg-black/60 px-1.5 py-0.5 text-[11px] text-white">视频</span> : null}
                                    {!item.enabled ? (
                                        <span className="absolute left-2 top-2 rounded bg-black/60 px-2 py-0.5 text-[11px] text-white">已停用</span>
                                    ) : null}
                                </div>
                                <div className="flex flex-col gap-2 p-3">
                                    <div className="truncate text-sm font-medium text-fg">{item.title || "未命名作品"}</div>
                                    <div className="flex flex-wrap gap-1">
                                        {item.tags.slice(0, 2).map((tag) => (
                                            <Tag key={tag} className="m-0 text-[11px]">
                                                {tag}
                                            </Tag>
                                        ))}
                                    </div>
                                    {selecting ? null : (
                                        <div className="flex items-center justify-between">
                                            <div className="flex gap-1">
                                                <Tooltip title="上移">
                                                    <Button type="text" size="small" icon={<ArrowUp className="size-3.5" />} disabled={index === 0} onClick={() => void move(index, -1)} />
                                                </Tooltip>
                                                <Tooltip title="下移">
                                                    <Button type="text" size="small" icon={<ArrowDown className="size-3.5" />} disabled={index === items.length - 1} onClick={() => void move(index, 1)} />
                                                </Tooltip>
                                            </div>
                                            <div className="flex gap-1">
                                                <Button type="text" size="small" icon={<Pencil className="size-3.5" />} onClick={() => openItem(item)} />
                                                <Button type="text" size="small" danger icon={<Trash2 className="size-3.5" />} onClick={() => remove(item)} />
                                            </div>
                                        </div>
                                    )}
                                </div>
                            </div>
                        ))}
                    </div>
                ) : (
                    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-line py-20 text-fg-faint">
                        <ImagePlus className="size-8" />
                        <p className="mt-3 text-sm">{loading ? "加载中…" : "还没有配置作品，添加后首页会展示它们"}</p>
                    </div>
                )}
            </div>

            <Modal
                open={open}
                title={editing ? "编辑作品" : "添加作品"}
                okText="保存"
                cancelText="取消"
                confirmLoading={saving}
                onOk={() => void save()}
                onCancel={() => setOpen(false)}
                width={560}
            >
                <Form form={form} layout="vertical" className="mt-4">
                    <Form.Item label="作品图片 / 视频" required extra="支持上传图片或视频，也可以直接填写地址">
                        <div className="flex flex-col gap-3">
                            <div className="flex items-center gap-3">
                                <div className="size-24 overflow-hidden rounded-lg border border-line bg-subtle">
                                    {mediaType === "video" ? (
                                        <video src={imagePreview} muted loop playsInline controls className="h-full w-full object-contain" />
                                    ) : (
                                        <PromptCover src={imagePreview} alt="预览" className="h-full w-full object-cover" />
                                    )}
                                </div>
                                <Upload accept="image/*,video/*" showUploadList={false} customRequest={uploadImage}>
                                    <Button icon={<ImagePlus className="size-4" />} loading={uploading}>
                                        上传图片/视频
                                    </Button>
                                </Upload>
                                <Button icon={<Images className="size-4" />} onClick={() => setAssetOpen(true)}>
                                    从我的资产选择
                                </Button>
                            </div>
                            <Input value={imageUrl} onChange={(event) => { const value = event.target.value; setImageUrl(value); setImagePreview(value); if (/\\.(mp4|webm|mov|m4v)$/i.test(value.trim())) setMediaType("video"); }} placeholder="或粘贴图片/视频地址：https://… 或 /go-api/storage/files/…" />
                        </div>
                    </Form.Item>
                    <Form.Item name="title" label="标题" rules={[{ required: true, message: "请输入标题" }]}>
                        <Input placeholder="例如：赛博朋克城市夜景" />
                    </Form.Item>
                    <Form.Item name="description" label="描述" extra="选填，显示在作品图下方">
                        <Input.TextArea rows={2} placeholder="一句话描述这张作品的创作思路" />
                    </Form.Item>
                    <Form.Item name="tags" label="标签" extra="选填，最多展示前两个">
                        <Select mode="tags" placeholder="输入后回车添加，例如：建筑、夜景" open={false} suffixIcon={null} />
                    </Form.Item>
                    <div className="grid grid-cols-2 gap-3">
                        <Form.Item name="sortOrder" label="排序" extra="数字越小越靠前" initialValue={0}>
                            <InputNumber min={0} max={9999} className="w-full" />
                        </Form.Item>
                        <Form.Item name="enabled" label="展示在首页" valuePropName="checked" initialValue={true}>
                            <Switch />
                        </Form.Item>
                    </div>
                </Form>
            </Modal>

            <AssetPickerModal
                open={assetOpen}
                onClose={() => setAssetOpen(false)}
                onInsert={(payload) => void handleInsertAssets([payload])}
                multiSelectMax={20}
                multiSelectKinds={["image", "video"]}
                confirmLabel="添加为作品"
            />

            </main>
        </AdminRequired>
    );
}
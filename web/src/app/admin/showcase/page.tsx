"use client";

import { useEffect, useMemo, useState } from "react";
import { App, Button, Form, Input, InputNumber, Modal, Select, Switch, Tag, Tooltip, Upload } from "antd";
import type { UploadProps } from "antd";
import { ArrowDown, ArrowUp, ImagePlus, Images, Pencil, Plus, Trash2 } from "lucide-react";

import { AdminRequired } from "@/components/layout/admin-required";
import { PromptCover } from "@/components/prompts/prompt-cover";
import { uploadResourceFile } from "@/services/api/resource-upload";
import { deleteShowcase, fetchAdminShowcase, reorderShowcase, saveShowcase, type ShowcaseItem } from "@/services/api/showcase";
import { saveSiteSettings } from "@/services/api/site";
import { useSiteLogo } from "@/components/layout/site-logo-provider";
import { useAssetStore, type ImageAsset } from "@/stores/use-asset-store";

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
    const { logoUrl: siteLogo, setLogoUrl: setSiteLogo } = useSiteLogo();
    const [logoUploading, setLogoUploading] = useState(false);
    // 只列当前用户「我的资产」里的图片，不涉及其他用户。
    // selector 必须返回稳定引用，否则 zustand 会判定每次都变化而无限重渲染。
    const allAssets = useAssetStore((state) => state.assets);
    const assetImages = useMemo(() => allAssets.filter((asset): asset is ImageAsset => asset.kind === "image"), [allAssets]);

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
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    const openItem = (item?: ShowcaseItem) => {
        setEditing(item || null);
        setImageUrl(item?.imageUrl || "");
        setImagePreview(item?.imageUrl || "");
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

    // 选中「我的资产」里的一张图：已上传过的直接用它的 key，没上传的先传一次。
    const pickAsset = async (asset: ImageAsset) => {
        try {
            if (asset.data.storageKey) {
                setImageUrl(`/go-api/showcase/images/${asset.data.storageKey}`);
                setImagePreview(asset.coverUrl || asset.data.dataUrl);
                setAssetOpen(false);
                return;
            }
            // 本地资产还没进服务端，先上传一份才能被访客看到。
            const blob = await fetch(asset.data.dataUrl).then((res) => res.blob());
            const key = `showcase-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
            await uploadResourceFile(key, blob, { title: asset.title, source: "showcase" }, undefined);
            setImageUrl(`/go-api/showcase/images/${key}`);
            setImagePreview(asset.data.dataUrl);
            setAssetOpen(false);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "使用该资产失败");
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
            message.warning("请先上传作品图片或填写图片地址");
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

    return (
        <AdminRequired>
            <main className="h-full overflow-auto bg-background text-fg">
                <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-6 py-10">
                <div className="flex items-center justify-between">
                    <div>
                        <h1 className="text-lg font-semibold text-fg">作品展示</h1>
                        <p className="mt-1 text-sm text-fg-muted">这里配置的内容会出现在网站首页。顺序与启用状态即时生效，未配置时首页回落到提示词库。</p>
                    </div>
                    <Button type="primary" icon={<Plus className="size-4" />} onClick={() => openItem()}>
                        添加作品
                    </Button>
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

                {items.length ? (
                    <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4">
                        {items.map((item, index) => (
                            <div key={item.id} className="overflow-hidden rounded-xl border border-line bg-surface">
                                <div className="relative aspect-[4/3] bg-subtle">
                                    <PromptCover src={item.imageUrl} alt={item.title} className="h-full w-full object-cover" />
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
                    <Form.Item label="作品图片" required extra="支持上传，也可以直接填写图片地址">
                        <div className="flex flex-col gap-3">
                            <div className="flex items-center gap-3">
                                <div className="size-24 overflow-hidden rounded-lg border border-line bg-subtle">
                                    <PromptCover src={imagePreview} alt="预览" className="h-full w-full object-cover" />
                                </div>
                                <Upload accept="image/*" showUploadList={false} customRequest={uploadImage}>
                                    <Button icon={<ImagePlus className="size-4" />} loading={uploading}>
                                        上传图片
                                    </Button>
                                </Upload>
                                <Button icon={<Images className="size-4" />} onClick={() => setAssetOpen(true)}>
                                    从我的资产选择
                                </Button>
                            </div>
                            <Input value={imageUrl} onChange={(event) => { setImageUrl(event.target.value); setImagePreview(event.target.value); }} placeholder="或粘贴图片地址：https://… 或 /go-api/storage/files/…" />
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

            <Modal open={assetOpen} title="从我的资产选择" footer={null} onCancel={() => setAssetOpen(false)} width={960}>
                <p className="mb-3 text-xs text-fg-faint">图片按原始比例完整展示，点击选用。</p>
                {assetImages.length ? (
                    <div className="thin-scrollbar max-h-[62vh] overflow-y-auto pr-1">
                        <div className="columns-2 gap-3 sm:columns-3 lg:columns-4">
                            {assetImages.map((asset) => (
                                <button
                                    key={asset.id}
                                    type="button"
                                    onClick={() => void pickAsset(asset)}
                                    className="group relative mb-3 block w-full break-inside-avoid overflow-hidden rounded-xl border border-line bg-surface text-left transition hover:border-line-strong hover:shadow-md"
                                >
                                    <img src={asset.coverUrl || asset.data.dataUrl} alt={asset.title} className="block h-auto w-full" loading="lazy" />
                                    <div className="pointer-events-none absolute inset-x-0 bottom-0 bg-gradient-to-t from-black/75 via-black/20 to-transparent px-2.5 pb-2 pt-7 opacity-0 transition group-hover:opacity-100">
                                        <div className="line-clamp-2 text-[11px] font-medium text-white">{asset.title}</div>
                                    </div>
                                </button>
                            ))}
                        </div>
                    </div>
                ) : (
                    <div className="py-16 text-center text-sm text-fg-muted">「我的资产」里还没有图片，先在画布或生成页保存几张吧。</div>
                )}
            </Modal>
            </main>
        </AdminRequired>
    );
}
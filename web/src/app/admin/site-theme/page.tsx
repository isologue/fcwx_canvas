"use client";

import { useEffect, useRef, useState, type CSSProperties } from "react";
import { App, Button } from "antd";
import { Check, Gift, Grid3X3, ImagePlus, Moon, Snowflake, Sparkles, Sun, Trash2, Waves } from "lucide-react";
import { AdminRequired } from "@/components/layout/admin-required";
import { useSiteTheme } from "@/components/layout/site-theme-provider";
import { palette, siteThemePalette, type ThemeName } from "@/lib/design-tokens";
import { SiteThemeDecoration } from "@/components/layout/site-theme-decoration";
import { MAX_SITE_BACKGROUND_BYTES, siteThemes, type SiteThemeId } from "@/lib/site-theme";
import { deleteSiteBackground, saveSiteTheme, uploadSiteBackground } from "@/services/api/site";
import { useThemeStore } from "@/stores/use-theme-store";
import { cn } from "@/lib/utils";

export default function SiteThemePage() {
    const { message, modal } = App.useApp();
    const { themeId, setThemeId, backgrounds, setBackgrounds } = useSiteTheme();
    const [selectedId, setSelectedId] = useState<SiteThemeId>(themeId);
    const [saving, setSaving] = useState(false);
    const [backgroundBusy, setBackgroundBusy] = useState(false);
    const backgroundInput = useRef<HTMLInputElement>(null);
    const backgroundPanel = useRef<HTMLElement>(null);
    const colorMode = useThemeStore((state) => state.theme);
    const [previewMode, setPreviewMode] = useState<ThemeName | null>(null);
    const mode = previewMode ?? colorMode;
    const selectedTheme = siteThemes.find((item) => item.id === selectedId)!;
    const backgroundUrl = backgrounds[selectedId];

    const upload = async (file?: File) => {
        if (!file) return;
        const id = selectedId;
        if (file.size > MAX_SITE_BACKGROUND_BYTES || (file.type && !["image/png", "image/jpeg", "image/webp"].includes(file.type))) { message.error("请选择不超过 8 MB 的 PNG、JPEG 或 WebP 图片"); return; }
        setBackgroundBusy(true);
        try {
            const settings = await uploadSiteBackground(id, file);
            setBackgrounds(settings.backgrounds);
            message.success("背景已保存，启用此主题时自动显示");
        } catch (error) { message.error(error instanceof Error ? error.message : "上传背景失败"); }
        finally { setBackgroundBusy(false); }
    };
    const removeBackground = () => {
        const id = selectedId;
        modal.confirm({ title: `移除「${selectedTheme.name}」的自定义背景？`, content: "只移除此主题的背景图片，恢复原有主题光影，不影响其他主题。", okText: "移除", okButtonProps: { danger: true }, cancelText: "取消", onOk: async () => {
            setBackgroundBusy(true);
            try { const settings = await deleteSiteBackground(id); setBackgrounds(settings.backgrounds); message.success("已恢复预设背景"); }
            catch (error) { message.error(error instanceof Error ? error.message : "移除失败"); }
            finally { setBackgroundBusy(false); }
        } });
    };

    useEffect(() => setSelectedId(themeId), [themeId]);

    const save = async () => {
        setSaving(true);
        try {
            const settings = await saveSiteTheme(selectedId);
            setThemeId(settings.themeId);
            setBackgrounds(settings.backgrounds);
            setSelectedId(settings.themeId);
            message.success("站点主题已启用，用户刷新后生效");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存主题失败");
        } finally {
            setSaving(false);
        }
    };

    return (
        <AdminRequired>
            <main className="h-full overflow-auto bg-background text-fg">
                <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-6 py-10">
                    <header className="flex flex-wrap items-start justify-between gap-4">
                        <div>
                            <h1 className="text-xl font-semibold tracking-tight">站点主题</h1>
                            <p className="mt-2 max-w-xl text-sm leading-6 text-fg-muted">手动选择当前活动主题。保存后，访客和登录用户刷新页面即可看到新主题；不会覆盖用户的浅色或深色偏好。</p>
                        </div>
                        <div className="flex flex-wrap items-center gap-2">
                            <Button icon={<ImagePlus className="size-4" />} onClick={() => backgroundPanel.current?.scrollIntoView({ behavior: window.matchMedia("(prefers-reduced-motion: reduce)").matches ? "instant" : "smooth", block: "start" })}>背景设置</Button>
                            <Button type="primary" loading={saving} disabled={selectedId === themeId || backgroundBusy} onClick={() => void save()}>保存并启用</Button>
                        </div>
                    </header>
                    <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
                        <span className="text-xs text-fg-muted" role="status">{selectedId === themeId ? "当前主题已启用" : `待启用：${siteThemes.find((item) => item.id === selectedId)?.name}（尚未保存）`}</span>
                        <div role="group" aria-label="主题预览色调" className="flex items-center gap-1 rounded-lg border border-line bg-surface p-1">
                            <span className="px-2 text-xs text-fg-muted">预览</span>
                            {(["light", "dark"] as const).map((value) => { const Icon = value === "light" ? Sun : Moon; return <button key={value} type="button" aria-pressed={mode === value} onClick={() => setPreviewMode(value)} className={cn("flex items-center gap-1 rounded-md px-2 py-1.5 text-xs transition-colors", mode === value ? "bg-subtle" : "hover:bg-surface-hover")}><Icon className={cn("size-3.5", mode === value ? "text-site-theme-accent" : "text-fg-muted")} /><span className="text-fg">{value === "light" ? "浅色" : "深色"}</span></button>; })}
                        </div>
                    </div>
                    <div className="grid gap-4 sm:grid-cols-2 lg:grid-cols-3" role="radiogroup" aria-label="活动主题">
                        {siteThemes.map((theme) => {
                            const colors = siteThemePalette[theme.id][mode];
                            const selected = selectedId === theme.id;
                            const active = themeId === theme.id;
                            const Icon = { none: Grid3X3, fireworks: Sparkles, lanterns: Gift, snow: Snowflake, "dragon-boat": Waves }[theme.motif];
                            return (
                                <label key={theme.id} className="cursor-pointer">
                                    <input type="radio" name="site-theme" value={theme.id} checked={selected} disabled={saving || backgroundBusy} onChange={() => setSelectedId(theme.id)} className="peer sr-only" />
                                    <div data-theme-option={theme.id} className={cn("overflow-hidden rounded-xl border bg-surface motion-safe:transition-[translate,border-color,box-shadow] motion-safe:hover:-translate-y-0.5 peer-focus-visible:outline-2 peer-focus-visible:outline-offset-2 peer-focus-visible:outline-ring", selected ? "border-accent-solid ring-1 ring-accent-solid" : "border-line hover:border-line-strong")}>
                                        <div className="relative isolate flex aspect-[16/10] items-center justify-center overflow-hidden border-b border-line" style={{ "--site-theme-accent": colors.accent, "--site-theme-secondary": colors.secondary, background: `radial-gradient(ellipse at 72% 25%, color-mix(in srgb, ${colors.glow} 30%, transparent), transparent 60%), radial-gradient(ellipse at 15% 85%, color-mix(in srgb, ${colors.secondary} 22%, transparent), transparent 65%), ${palette[mode].bg}` } as CSSProperties}>
                                            {backgrounds[theme.id] ? <img src={backgrounds[theme.id]} alt="" className="pointer-events-none absolute inset-0 size-full object-cover opacity-65" /> : <SiteThemeDecoration themeId={theme.id} placement="preview" />}
                                            <div className="relative z-10 flex flex-col items-center gap-2" style={{ color: colors.accent }}>
                                                <Icon aria-hidden className="size-8" strokeWidth={1.5} />
                                                <span className="text-xs font-medium tracking-widest">{theme.greeting || "方寸万象"}</span>
                                            </div>
                                            {active ? <span className="absolute right-3 top-3 z-10 rounded-full border border-line bg-surface px-2 py-1 text-[10px] text-fg">当前启用</span> : null}
                                        </div>
                                        <div className="flex items-start justify-between gap-2 p-4">
                                            <div>
                                                <div className="text-sm font-semibold">{theme.name}</div>
                                                <p className="mt-1 text-xs leading-5 text-fg-muted">{theme.description}</p>
                                            </div>
                                            <span className={cn("mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-full border", selected ? "border-accent-solid bg-accent-solid text-accent-solid-fg" : "border-line-strong")}>
                                                {selected ? <Check className="size-3" /> : null}
                                            </span>
                                        </div>
                                    </div>
                                </label>
                            );
                        })}
                    </div>
                    <section ref={backgroundPanel} className="grid scroll-mt-6 gap-5 rounded-2xl border border-line bg-surface p-5 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)]" data-theme-background-settings>
                        <div className="flex min-w-0 flex-col justify-center gap-3">
                            <div className="flex items-center gap-2 text-site-theme-accent"><ImagePlus className="size-5"/><h2 className="text-base font-semibold text-fg">自定义大背景</h2></div>
                            <p className="text-sm text-fg">当前编辑：<span className="font-semibold">{selectedTheme.name}</span></p>
                            <p className="text-xs leading-6 text-fg-muted">每套主题独立保存背景。推荐 16:9 横图，PNG、JPEG 或 WebP，最大 8 MB。图片将对访客公开，上传后自动应用到首页和快速创作页；只启用当前选中的主题时显示，画布编辑区不会使用背景图片。</p>
                            <div className="flex flex-wrap items-center gap-2">
                                <Button type="primary" icon={<ImagePlus className="size-4"/>} loading={backgroundBusy} disabled={saving} onClick={() => backgroundInput.current?.click()}>{backgroundUrl ? "替换背景" : "上传背景"}</Button>
                                {backgroundUrl ? <Button danger icon={<Trash2 className="size-4"/>} disabled={backgroundBusy || saving} onClick={removeBackground}>移除背景</Button> : null}
                            </div>
                            <input ref={backgroundInput} type="file" accept="image/png,image/jpeg,image/webp" aria-label="上传站点背景" className="hidden" onChange={(event) => { const file = event.target.files?.[0]; event.target.value = ""; void upload(file); }} />
                        </div>
                        <div className="relative isolate aspect-video overflow-hidden rounded-xl border border-line bg-subtle" data-background-preview>
                            {backgroundUrl ? <img src={backgroundUrl} alt={`${selectedTheme.name}背景预览`} className="size-full object-cover" /> : <div className="grid size-full place-items-center text-sm text-fg-muted"><div className="flex flex-col items-center gap-2"><ImagePlus className="size-7 text-fg-faint"/>未上传背景，使用预设光影</div></div>}
                        </div>
                    </section>
                    <p className="text-xs leading-5 text-fg-muted">浅色/深色预览只改变这里的示意卡片。节日结束后，选择「默认主题」并保存即可恢复。活动装饰不干扰画布拖拽、生成和业务数据。</p>
                </div>
            </main>
        </AdminRequired>
    );
}

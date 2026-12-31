import type { CSSProperties } from "react";
import { canvasPalette, siteThemePalette } from "@/lib/design-tokens";

export type SiteThemeId = keyof typeof siteThemePalette;
export type SiteThemeBackgrounds = Partial<Record<SiteThemeId, string>>;
export const MAX_SITE_BACKGROUND_BYTES = 8 * 1024 * 1024;

/** Only versioned same-origin files from the dedicated site-background route may be rendered. */
export function normalizeThemeBackgrounds(value: unknown): SiteThemeBackgrounds {
    const result: SiteThemeBackgrounds = {};
    if (!value || typeof value !== "object") return result;
    for (const theme of siteThemes) {
        const url = (value as Record<string, unknown>)[theme.id];
        const prefix = `/go-api/site/background/${theme.id}/`;
        if (typeof url === "string" && url.startsWith(prefix) && /^[a-f0-9]{64}$/.test(url.slice(prefix.length))) result[theme.id] = url;
    }
    return result;
}

type SiteTheme = {
    id: SiteThemeId;
    name: string;
    description: string;
    greeting: string;
    motif: "none" | "fireworks" | "lanterns" | "snow" | "dragon-boat";
};

/** 主题包统一注册；新增节日只需增加预设、色板及可选装饰，不需要修改各业务页面。 */
export const siteThemes: readonly SiteTheme[] = [
    { id: "default", name: "默认主题", description: "极简黑白 · 方格光影", greeting: "", motif: "none" },
    { id: "new-year", name: "元旦 · 新年序章", description: "香槟金与冰蓝光影 · 星火绽放", greeting: "新年序章", motif: "fireworks" },
    { id: "new-years-eve", name: "除夕 · 岁序迎春", description: "朱红与暖金光影 · 灯笼迎新", greeting: "岁序迎春", motif: "lanterns" },
    { id: "christmas", name: "圣诞 · 冬日颂歌", description: "松绿与莓红光影 · 飘雪松枝", greeting: "冬日颂歌", motif: "snow" },
    { id: "dragon-boat", name: "端午 · 碧水粽香", description: "竹青与水蓝光影 · 龙舟碧浪", greeting: "端午安康", motif: "dragon-boat" },
];

export function normalizeSiteTheme(value: unknown): SiteThemeId {
    return siteThemes.find((theme) => theme.id === value)?.id ?? "default";
}

export function getSiteTheme(id: SiteThemeId) {
    return siteThemes.find((theme) => theme.id === id) ?? siteThemes[0];
}

export function siteThemeCssVars(id: SiteThemeId): CSSProperties & Record<`--${string}`, string> {
    const { light, dark } = siteThemePalette[id];
    return {
        "--site-theme-accent-light": light.accent,
        "--site-theme-accent-dark": dark.accent,
        "--site-theme-glow-light": light.glow,
        "--site-theme-glow-dark": dark.glow,
        "--site-theme-secondary-light": light.secondary,
        "--site-theme-secondary-dark": dark.secondary,
        "--site-theme-action-light": "action" in light ? light.action : light.accent,
        "--site-theme-action-dark": "action" in dark ? dark.action : dark.accent,
        "--canvas-selection-accent-light": id === "default" ? canvasPalette.light.nodeSelection : light.accent,
        "--canvas-selection-accent-dark": id === "default" ? canvasPalette.dark.nodeSelection : dark.accent,
        "--canvas-selection-box-light": id === "default" ? canvasPalette.light.selectionStroke : light.accent,
        "--canvas-selection-box-dark": id === "default" ? canvasPalette.dark.selectionStroke : dark.accent,
        "--canvas-selection-fill-light": id === "default" ? canvasPalette.light.selectionFill : `color-mix(in srgb, ${light.accent} 6%, transparent)`,
        "--canvas-selection-fill-dark": id === "default" ? canvasPalette.dark.selectionFill : `color-mix(in srgb, ${dark.accent} 10%, transparent)`,
    };
}

import type { ThemeConfig } from "antd";
import { theme as antdTheme } from "antd";

import { palette } from "@/lib/design-tokens";

/**
 * antd 主题 —— 色值全部取自 lib/design-tokens.ts，不要在这里重新定义颜色。
 * 弹层（Dropdown / Menu / Select / Table）的悬停与选中态统一在此配置。
 */
function antdColors(dark: boolean) {
    const c = dark ? palette.dark : palette.light;
    return {
        primary: c.accent,
        primaryHover: c.accentHover,
        primaryText: c.accentFg,
        elevatedBg: c.surface,
        itemHoverBg: dark ? "rgba(244,244,246,.08)" : "rgba(17,17,19,.05)",
        itemSelectedBg: dark ? "rgba(244,244,246,.12)" : "rgba(17,17,19,.08)",
        itemSelectedHoverBg: dark ? "rgba(244,244,246,.16)" : "rgba(17,17,19,.12)",
        itemText: c.fg,
        tableSelectedBg: dark ? "rgba(244,244,246,.08)" : "rgba(17,17,19,.04)",
        tableSelectedHoverBg: dark ? "rgba(244,244,246,.12)" : "rgba(17,17,19,.07)",
        border: c.line,
        text: c.fg,
        textSecondary: c.fgMuted,
        bgLayout: c.bg,
        bgContainer: c.surface,
    };
}

export function getAntThemeConfig(dark: boolean, reducedMotion = false): ThemeConfig {
    const color = antdColors(dark);
    const base = dark ? palette.dark : palette.light;
    const darkColor = antdColors(true);

    return {
        algorithm: dark ? antdTheme.darkAlgorithm : antdTheme.defaultAlgorithm,
        cssVar: { key: dark ? "fcwx-dark" : "fcwx-light" },
        token: {
            motion: !reducedMotion,
            colorPrimary: color.primary,
            colorInfo: color.primary,
            colorLink: color.primary,
            colorLinkHover: color.primaryHover,
            colorLinkActive: color.primary,
            colorTextLightSolid: color.primaryText,
            colorBgElevated: color.elevatedBg,
            colorBgLayout: color.bgLayout,
            colorBgContainer: color.bgContainer,
            colorBorder: color.border,
            colorBorderSecondary: color.border,
            colorText: color.text,
            colorTextSecondary: color.textSecondary,
            borderRadius: 8,
            controlItemBgHover: color.itemHoverBg,
            controlItemBgActive: color.itemSelectedBg,
            controlItemBgActiveHover: color.itemSelectedHoverBg,
        },
        components: {
            Button: {
                primaryShadow: "none",
                defaultShadow: "none",
                fontWeight: 500,
            },
            Dropdown: {
                colorBgElevated: color.elevatedBg,
                colorText: color.itemText,
                controlItemBgHover: color.itemHoverBg,
                controlItemBgActive: color.itemSelectedBg,
                controlItemBgActiveHover: color.itemSelectedHoverBg,
            },
            Menu: {
                popupBg: color.elevatedBg,
                itemActiveBg: color.itemSelectedBg,
                itemHoverBg: color.itemHoverBg,
                itemSelectedBg: color.itemSelectedBg,
                itemSelectedColor: color.itemText,
                darkPopupBg: darkColor.elevatedBg,
                darkItemHoverBg: darkColor.itemHoverBg,
                darkItemSelectedBg: darkColor.itemSelectedBg,
                darkItemSelectedColor: darkColor.itemText,
            },
            Select: {
                optionActiveBg: color.itemHoverBg,
                optionSelectedBg: color.itemSelectedBg,
                optionSelectedColor: color.itemText,
            },
            Table: {
                headerBg: base.subtle,
                rowSelectedBg: color.tableSelectedBg,
                rowSelectedHoverBg: color.tableSelectedHoverBg,
            },
            Modal: {
                contentBg: base.surface,
                headerBg: base.surface,
            },
            Drawer: {
                colorBgElevated: base.surface,
            },
            Card: {
                colorBgContainer: base.surface,
            },
            Input: {
                activeBorderColor: base.lineStrong,
                hoverBorderColor: base.lineStrong,
            },
        },
    };
}
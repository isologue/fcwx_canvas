export type ThemeName = "light" | "dark";

/**
 * 极简白 / 暗夜黑 —— 全站唯一的色值来源。
 *
 * 改配色只改这里。antd（app-theme.ts）、画布（canvas-theme.ts）和
 * Tailwind（styles/globals.css 的 CSS 变量）都必须与这里保持一致。
 */
export const palette = {
    light: {
        /** 页面底色 */
        bg: "#fafafa",
        /** 卡片、浮层、侧栏 */
        surface: "#ffffff",
        /** 悬停、次级填充 */
        surfaceHover: "#f4f4f5",
        /** 更浅的填充，用于分段控件、标签底 */
        subtle: "#f0f0f2",
        /** 常规分隔线 */
        line: "#e8e8ec",
        /** 需要强调的分隔线、输入框描边 */
        lineStrong: "#d6d6dc",
        /** 主文字 */
        fg: "#111113",
        /** 次要说明文字 */
        fgMuted: "#6c6c74",
        /** 占位、弱化文字 */
        fgFaint: "#9b9ba3",
        /** 主按钮底色（黑白即主色，不用彩色） */
        accent: "#111113",
        accentHover: "#000000",
        /** 主按钮文字 */
        accentFg: "#ffffff",
        danger: "#dc2626",
    },
    dark: {
        bg: "#0a0a0b",
        surface: "#141416",
        surfaceHover: "#1c1c1f",
        subtle: "#1c1c1f",
        line: "#26262a",
        lineStrong: "#3a3a40",
        fg: "#f4f4f6",
        fgMuted: "#9a9aa3",
        fgFaint: "#6c6c74",
        accent: "#f4f4f6",
        accentHover: "#ffffff",
        accentFg: "#141416",
        danger: "#f87171",
    },
} as const;

export type Palette = (typeof palette)[ThemeName];

/** 站点活动主题只提供装饰/氛围色，不覆盖业务主题、画布色或用户的深浅色选择。 */
export const siteThemePalette = {
    default: {
        light: { accent: palette.light.accent, glow: palette.light.fg, secondary: palette.light.fg },
        dark: { accent: palette.dark.accent, glow: palette.dark.fg, secondary: palette.dark.fg },
    },
    "new-year": {
        light: { accent: "#896525", glow: "#c8a15a", secondary: "#668a95", action: "#c3422b" },
        dark: { accent: "#f0cc88", glow: "#d4a45f", secondary: "#8eafc1", action: "#f2a18c" },
    },
    "new-years-eve": {
        light: { accent: "#a32b2c", glow: "#d56051", secondary: "#c49b48" },
        dark: { accent: "#f3a289", glow: "#df6356", secondary: "#d9b16a" },
    },
    christmas: {
        light: { accent: "#28644f", glow: "#a9c9c3", secondary: "#b84950" },
        dark: { accent: "#a6d9c3", glow: "#367b69", secondary: "#e5a1a6" },
    },
    "dragon-boat": {
        light: { accent: "#35674c", glow: "#a4bd87", secondary: "#579eac" },
        dark: { accent: "#b3d897", glow: "#658b55", secondary: "#77bbca" },
    },
} as const;

/** 画布专用色值，供 canvas 内联样式使用。 */
export const canvasPalette = {
    light: {
        bg: "#fbfbfc",
        dot: "rgba(17,17,19,.10)",
        line: "rgba(17,17,19,.06)",
        nodeSelection: "#2f80ff",
        selectionStroke: "#111113",
        selectionFill: "rgba(17,17,19,.06)",
        panel: "#ffffff",
        nodeFill: "#ffffff",
        nodeStroke: "#e8e8ec",
        nodeActive: "#111113",
        nodeLabel: "#3f3f46",
    },
    dark: {
        bg: "#0e0e10",
        dot: "rgba(244,244,246,.10)",
        line: "rgba(244,244,246,.06)",
        nodeSelection: "#2f80ff",
        selectionStroke: "#f4f4f6",
        selectionFill: "rgba(244,244,246,.10)",
        panel: "#19191c",
        nodeFill: "#17171a",
        nodeStroke: "#2a2a2e",
        nodeActive: "#f4f4f6",
        nodeLabel: "#a1a1aa",
    },
} as const;
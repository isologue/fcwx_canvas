import { canvasPalette, palette, type ThemeName } from "@/lib/design-tokens";

export type CanvasColorTheme = ThemeName;
export type CanvasBackgroundMode = "dots" | "lines" | "blank";

/**
 * 画布主题 —— 色值来自 lib/design-tokens.ts 的 canvasPalette / palette。
 * 极简白与暗夜黑是同一套版式的两次渲染，不要在这里加分支色。
 */
function build(theme: ThemeName) {
    const c = canvasPalette[theme];
    const p = palette[theme];
    return {
        canvas: {
            background: c.bg,
            dot: c.dot,
            line: c.line,
            selectionStroke: c.selectionStroke,
            selectionFill: c.selectionFill,
        },
        node: {
            label: c.nodeLabel,
            fill: c.nodeFill,
            panel: c.panel,
            stroke: c.nodeStroke,
            activeStroke: c.nodeActive,
            placeholder: p.fgFaint,
            text: p.fg,
            muted: p.fgMuted,
            faint: p.fgFaint,
        },
        toolbar: {
            panel: theme === "dark" ? "rgba(20,20,22,.92)" : "rgba(255,255,255,.92)",
            border: p.line,
            item: p.fgMuted,
            itemHover: p.surfaceHover,
            activeBg: p.subtle,
            activeText: p.fg,
        },
    };
}

export const canvasThemes = {
    light: build("light"),
    dark: build("dark"),
} as const;

export type CanvasTheme = (typeof canvasThemes)[CanvasColorTheme];
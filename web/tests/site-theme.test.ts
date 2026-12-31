import { describe, expect, test } from "bun:test";
import { canvasPalette, siteThemePalette } from "../src/lib/design-tokens";
import { getSiteTheme, normalizeSiteTheme, normalizeThemeBackgrounds, siteThemeCssVars, siteThemes } from "../src/lib/site-theme";

describe("站点活动主题", () => {
    test("默认与未知配置回退，不接受任意外部主题", () => {
        for (const value of [undefined, null, "", "unknown", "__proto__", "<script>"]) {
            expect(normalizeSiteTheme(value)).toBe("default");
        }
        expect(getSiteTheme("default").motif).toBe("none");
    });

    test("每个主题具备深浅色板，保持默认与用户原有主题一致", () => {
        expect(new Set(siteThemes.map((theme) => theme.id)).size).toBe(siteThemes.length);
        for (const theme of siteThemes) {
            expect(normalizeSiteTheme(theme.id)).toBe(theme.id);
            expect(siteThemeCssVars(theme.id)["--site-theme-accent-light"]).toBe(siteThemePalette[theme.id].light.accent);
            expect(siteThemeCssVars(theme.id)["--site-theme-accent-dark"]).toBe(siteThemePalette[theme.id].dark.accent);
        }
        expect(getSiteTheme("new-year").motif).toBe("fireworks");
        expect(getSiteTheme("new-years-eve").motif).toBe("lanterns");
        expect(getSiteTheme("christmas").motif).toBe("snow");
        expect(getSiteTheme("dragon-boat").motif).toBe("dragon-boat");
        expect(new Set(siteThemes.map((theme) => theme.id))).toEqual(new Set(Object.keys(siteThemePalette)));
    });
});

test("background URL is same-origin, digest-versioned and bound to its theme", () => {
    const digest = "a".repeat(64);
    const valid = `/go-api/site/background/new-year/${digest}`;
    expect(normalizeThemeBackgrounds({"new-year":valid, christmas:valid, default:"https://evil.example/a.png", "dragon-boat":`/go-api/site/background/dragon-boat/extra/${digest}`})).toEqual({"new-year":valid});
});

test("canvas selection follows each active theme in light and dark, default remains blue", () => {
    expect(siteThemeCssVars("default")["--canvas-selection-accent-light"]).toBe(canvasPalette.light.nodeSelection);
    expect(siteThemeCssVars("default")["--canvas-selection-accent-dark"]).toBe(canvasPalette.dark.nodeSelection);
    for (const theme of siteThemes.filter(t => t.id !== "default")) {
        expect(siteThemeCssVars(theme.id)["--canvas-selection-accent-light"]).toBe(siteThemePalette[theme.id].light.accent);
        expect(siteThemeCssVars(theme.id)["--canvas-selection-accent-dark"]).toBe(siteThemePalette[theme.id].dark.accent);
    }
});

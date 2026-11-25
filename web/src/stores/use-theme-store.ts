import { create } from "zustand";
import { persist } from "zustand/middleware";

import type { ThemeName } from "@/lib/design-tokens";

export type { ThemeName };

export const THEME_STORE_KEY = "infinite-canvas:theme_store";

type ThemeStore = {
    theme: ThemeName;
    setTheme: (theme: ThemeName) => void;
    toggleTheme: () => void;
};

/**
 * 两种配色：极简白（light，默认）/ 暗夜黑（dark）。
 * 首次进入跟随系统，系统偏好不明时回落极简白。
 */
function initialTheme(): ThemeName {
    if (typeof window === "undefined") return "light";
    return window.matchMedia?.("(prefers-color-scheme: dark)").matches ? "dark" : "light";
}

export const useThemeStore = create<ThemeStore>()(
    persist(
        (set) => ({
            theme: initialTheme(),
            setTheme: (theme) => set({ theme }),
            toggleTheme: () => set((state) => ({ theme: state.theme === "dark" ? "light" : "dark" })),
        }),
        { name: THEME_STORE_KEY },
    ),
);
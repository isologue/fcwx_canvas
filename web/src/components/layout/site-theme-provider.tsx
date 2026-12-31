"use client";

import { createContext, useContext, useEffect, useState, type ReactNode } from "react";
import { siteThemeCssVars, type SiteThemeId, type SiteThemeBackgrounds } from "@/lib/site-theme";

const SiteThemeContext = createContext<{ themeId: SiteThemeId; setThemeId: (id: SiteThemeId) => void; backgrounds: SiteThemeBackgrounds; setBackgrounds: (value: SiteThemeBackgrounds) => void }>({
    themeId: "default",
    setThemeId: () => undefined,
    backgrounds: {},
    setBackgrounds: () => undefined,
});

export function SiteThemeProvider({ initialThemeId, initialBackgrounds, children }: { initialThemeId: SiteThemeId; initialBackgrounds: SiteThemeBackgrounds; children: ReactNode }) {
    const [themeId, setThemeId] = useState(initialThemeId);
    const [backgrounds, setBackgrounds] = useState(initialBackgrounds);
    useEffect(() => setBackgrounds(initialBackgrounds), [initialBackgrounds]);

    useEffect(() => {
        setThemeId(initialThemeId);
    }, [initialThemeId]);

    useEffect(() => {
        const root = document.documentElement;
        root.dataset.siteTheme = themeId;
        for (const [name, value] of Object.entries(siteThemeCssVars(themeId))) root.style.setProperty(name, value);
    }, [themeId]);

    return <SiteThemeContext.Provider value={{ themeId, setThemeId, backgrounds, setBackgrounds }}>{children}</SiteThemeContext.Provider>;
}

export function useSiteTheme() {
    return useContext(SiteThemeContext);
}

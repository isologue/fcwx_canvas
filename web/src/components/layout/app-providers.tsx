"use client";

import type { ReactNode } from "react";
import { useEffect, useSyncExternalStore } from "react";
import { ProConfigProvider } from "@ant-design/pro-components";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { App, ConfigProvider } from "antd";
import enUS from "antd/es/locale/en_US";
import zhCN from "antd/es/locale/zh_CN";
import dayjs from "dayjs";
import "dayjs/locale/zh-cn";
import { useTranslation } from "react-i18next";

import { UploadProgressPanel } from "@/components/upload-progress-panel";
import { ClientRootInit } from "@/components/layout/client-root-init";
import { SiteLogoProvider } from "@/components/layout/site-logo-provider";
import { SiteThemeProvider } from "@/components/layout/site-theme-provider";
import type { SiteThemeId, SiteThemeBackgrounds } from "@/lib/site-theme";
import { getStoredAppLocale, type AppLocale } from "@/i18n";
import { getAntThemeConfig } from "@/lib/app-theme";
import { installCanvasPasteBuffer } from "@/lib/canvas/canvas-paste-buffer";
import { useThemeStore } from "@/stores/use-theme-store";

const motionPreference = "(prefers-reduced-motion: reduce)";
const subscribeMotionPreference = (onChange: () => void) => {
    const media = window.matchMedia(motionPreference);
    media.addEventListener("change", onChange);
    return () => media.removeEventListener("change", onChange);
};
const readMotionPreference = () => window.matchMedia(motionPreference).matches;
const serverMotionPreference = () => false;

const queryClient = new QueryClient({
    defaultOptions: {
        queries: {
            staleTime: 30_000,
            retry: false,
            refetchOnWindowFocus: false,
        },
    },
});

export function AppProviders({ children, initialSiteLogo = "", initialSiteTheme = "default", initialThemeBackgrounds = {} }: { children: ReactNode; initialSiteLogo?: string; initialSiteTheme?: SiteThemeId; initialThemeBackgrounds?: SiteThemeBackgrounds }) {
    const { i18n, t } = useTranslation();
    const theme = useThemeStore((state) => state.theme);
    const dark = theme === "dark";
    const reducedMotion = useSyncExternalStore(subscribeMotionPreference, readMotionPreference, serverMotionPreference);
    const locale = i18n.resolvedLanguage as AppLocale;

    useEffect(() => {
        document.documentElement.classList.toggle("dark", dark);
        document.documentElement.style.colorScheme = theme;
    }, [dark, theme]);

    /*
     * 画布路由 chunk 还没加载完时粘贴图片没有任何监听者，先在根组件缓冲，
     * 等画布组件挂载并加载完项目后再取走创建节点，避免「刚进画布粘贴丢图」。
     */
    useEffect(() => {
        installCanvasPasteBuffer();
    }, []);

    useEffect(() => {
        const storedLocale = getStoredAppLocale();
        if (storedLocale && storedLocale !== i18n.resolvedLanguage) void i18n.changeLanguage(storedLocale);
    }, [i18n]);

    useEffect(() => {
        document.documentElement.lang = locale;
        document.title = t("meta.title");
        document.querySelector('meta[name="description"]')?.setAttribute("content", t("meta.description"));
        dayjs.locale(locale === "zh-CN" ? "zh-cn" : "en");
    }, [locale, t]);

    return (
        <ConfigProvider locale={locale === "zh-CN" ? zhCN : enUS} theme={getAntThemeConfig(dark, reducedMotion)}>
            <ProConfigProvider dark={dark}>
                <App>
                    <QueryClientProvider client={queryClient}>
                        <SiteLogoProvider initialLogoUrl={initialSiteLogo}>
                            <SiteThemeProvider initialThemeId={initialSiteTheme} initialBackgrounds={initialThemeBackgrounds}>
                                <ClientRootInit>{children}</ClientRootInit>
                            </SiteThemeProvider>
                        </SiteLogoProvider>
                        <UploadProgressPanel />
                    </QueryClientProvider>
                </App>
            </ProConfigProvider>
        </ConfigProvider>
    );
}

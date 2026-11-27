"use client";

import type { ReactNode } from "react";
import { useEffect } from "react";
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
import { getStoredAppLocale, type AppLocale } from "@/i18n";
import { getAntThemeConfig } from "@/lib/app-theme";
import { installAiRequestGuard } from "@/services/ai-request-guard";
import { useThemeStore } from "@/stores/use-theme-store";

const queryClient = new QueryClient({
    defaultOptions: {
        queries: {
            staleTime: 30_000,
            retry: false,
            refetchOnWindowFocus: false,
        },
    },
});

export function AppProviders({ children, initialSiteLogo = "" }: { children: ReactNode; initialSiteLogo?: string }) {
    const { i18n, t } = useTranslation();
    const theme = useThemeStore((state) => state.theme);
    const dark = theme === "dark";
    const locale = i18n.resolvedLanguage as AppLocale;

    // 生成请求的未送达兜底：页面离开时通知服务端退回未送达的扣点。
    useEffect(() => {
        installAiRequestGuard();
    }, []);

    useEffect(() => {
        document.documentElement.classList.toggle("dark", dark);
        document.documentElement.style.colorScheme = theme;
    }, [dark, theme]);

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
        <ConfigProvider locale={locale === "zh-CN" ? zhCN : enUS} theme={getAntThemeConfig(dark)}>
            <ProConfigProvider dark={dark}>
                <App>
                    <QueryClientProvider client={queryClient}>
                        <SiteLogoProvider initialLogoUrl={initialSiteLogo}>
                            <ClientRootInit>{children}</ClientRootInit>
                        </SiteLogoProvider>
                        <UploadProgressPanel />
                    </QueryClientProvider>
                </App>
            </ProConfigProvider>
        </ConfigProvider>
    );
}

"use client";

import { createContext, useContext, useMemo, useState, type ReactNode } from "react";

type SiteLogoContextValue = {
    logoUrl: string;
    setLogoUrl: (url: string) => void;
};

const SiteLogoContext = createContext<SiteLogoContextValue>({ logoUrl: "", setLogoUrl: () => undefined });

/**
 * 站点 Logo 的全局来源。
 *
 * 初值由服务端 layout 注入，所以首屏渲染就是正确的 Logo，不会先闪一下内置图标；
 * 管理员上传后通过 setLogoUrl 立刻生效。
 */
export function SiteLogoProvider({ initialLogoUrl, children }: { initialLogoUrl: string; children: ReactNode }) {
    const [logoUrl, setLogoUrl] = useState(initialLogoUrl);
    const value = useMemo(() => ({ logoUrl, setLogoUrl }), [logoUrl]);
    return <SiteLogoContext.Provider value={value}>{children}</SiteLogoContext.Provider>;
}

export function useSiteLogo() {
    return useContext(SiteLogoContext);
}
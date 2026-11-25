import { create } from "zustand";

type SiteStore = {
    logoUrl: string;
    setLogoUrl: (url: string) => void;
};

/**
 * 站点外观配置。由 client-root-init 在启动时加载一次，
 * 侧边栏等全局位置直接读取，不再各自请求。
 */
export const useSiteStore = create<SiteStore>()((set) => ({
    logoUrl: "",
    setLogoUrl: (logoUrl) => set({ logoUrl }),
}));
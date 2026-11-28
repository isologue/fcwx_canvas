import type { ReactNode } from "react";
import { useCallback, useEffect, useRef } from "react";
import { App } from "antd";
import { usePathname } from "next/navigation";

import { migrateLocalDataToServer } from "@/services/local-data-migration";
import { useConfigStore, type AiConfig, type ModelChannel, type WebdavSyncConfig } from "@/stores/use-config-store";
import { useUserModelStore } from "@/stores/use-user-model-store";
import { useUserStore, type LocalUser } from "@/stores/use-user-store";

type SessionResponse = { code: number; data?: { user?: LocalUser | null } };
type SharedConfigResponse = { code: number; data?: { config?: AiConfig; webdav?: WebdavSyncConfig; canManage?: boolean; canManageUrl?: boolean } };
import { usePromptSourceScheduler } from "@/hooks/use-prompt-source-scheduler";

export function ClientRootInit({ children }: { children: ReactNode }) {
    const { message } = App.useApp();
    const booted = useRef(false);
    const pathname = usePathname();
    const replaceSharedConfig = useConfigStore((state) => state.replaceSharedConfig);
    const replaceChannels = useConfigStore((state) => state.replaceChannels);
    const setUser = useUserStore((state) => state.setUser);
    const setUserHydrated = useUserStore((state) => state.setHydrated);
    const refreshSession = useUserStore((state) => state.refreshSession);

    usePromptSourceScheduler();

    /*
     * 渠道 / 用户模型是在别处（后台）改的，当前页面不会自己知道。
     * 切页面、切回标签页时重新拉一次，保证模型选择器不用 F5 就能看到新增/删除的模型。
     */
    const refreshCatalog = useCallback(async () => {
        try {
            const [configRes] = await Promise.all([
                fetch("/api/shared-config", { cache: "no-store" }),
                useUserModelStore.getState().load(true),
            ]);
            const shared = (await configRes.json()) as SharedConfigResponse;
            const channels = shared.data?.config?.channels as ModelChannel[] | undefined;
            // 只同步渠道列表，避免把用户当前选中的模型覆盖回服务端旧值。
            if (Array.isArray(channels)) replaceChannels(channels);
        } catch {
            // 拉不到就沿用当前缓存，不打扰用户。
        }
    }, [replaceChannels]);

    useEffect(() => {
        if (!booted.current) return;
        void refreshCatalog();
    }, [pathname, refreshCatalog]);

    useEffect(() => {
        const onFocus = () => void refreshCatalog();
        const onVisible = () => {
            if (!document.hidden) void refreshCatalog();
        };
        window.addEventListener("focus", onFocus);
        document.addEventListener("visibilitychange", onVisible);
        return () => {
            window.removeEventListener("focus", onFocus);
            document.removeEventListener("visibilitychange", onVisible);
        };
    }, [refreshCatalog]);

    useEffect(() => {
        if (booted.current) return;
        booted.current = true;
        void (async () => {
            try {
                const [sessionRes, configRes] = await Promise.all([fetch("/go-api/auth/session", { cache: "no-store" }), fetch("/api/shared-config", { cache: "no-store" })]);
                const session = (await sessionRes.json()) as SessionResponse;
                const shared = (await configRes.json()) as SharedConfigResponse;

                if (session.data?.user) {
                    const migration = await migrateLocalDataToServer(session.data.user);
                    if (migration.migrated) message.success(`已迁移本地数据：${migration.projects} 个画布，${migration.assets} 个素材，${migration.imageLogs + migration.videoLogs} 条记录`);
                }

                setUser(session.data?.user || null);
                if (shared.data?.config && shared.data?.webdav) {
                    replaceSharedConfig({
                        config: shared.data.config,
                        webdav: shared.data.webdav,
                        canManage: Boolean(shared.data.canManage),
                        canManageUrl: Boolean(shared.data.canManageUrl),
                    });
                }
            } catch {
                message.error("读取共享配置失败");
            } finally {
                setUserHydrated(true);
            }
        })();
    }, [message, replaceSharedConfig, setUser, setUserHydrated]);

    return <>{children}</>;
}

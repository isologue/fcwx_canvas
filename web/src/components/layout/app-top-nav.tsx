"use client";

import { Bot, Menu } from "lucide-react";
import { Button, Tooltip } from "antd";
import { usePathname } from "next/navigation";
import { useTranslation } from "react-i18next";
import { useState } from "react";

import { AppConfigModal } from "@/components/layout/app-config-modal";
import { MobileNavDrawer } from "@/components/layout/mobile-nav-drawer";
import { UserStatusActions } from "@/components/layout/user-status-actions";
import { SiteThemeBadge } from "@/components/layout/site-theme-decoration";
import { useAgentStore } from "@/stores/use-agent-store";
import { useUserStore } from "@/stores/use-user-store";
import { useEffect, useRef } from "react";

/** 页面标题表：key 是路由前缀，value 是顶栏显示的标题。 */
const PAGE_TITLES: Array<{ prefix: string; title: string }> = [
    { prefix: "/create", title: "快速创作" },
    { prefix: "/files", title: "PPT/PSD" },
    { prefix: "/image", title: "图片创作" },
    { prefix: "/video", title: "视频创作" },
    { prefix: "/prompts", title: "提示词" },
    { prefix: "/assets", title: "素材" },
    { prefix: "/wallet", title: "钱包" },
    { prefix: "/credits", title: "点数记录" },
    { prefix: "/admin/showcase", title: "作品展示" },
    { prefix: "/admin/site-theme", title: "站点主题" },
    { prefix: "/admin/channels", title: "渠道管理" },
    { prefix: "/admin/defaults", title: "默认配置" },
    { prefix: "/admin/redeem-codes", title: "兑换码" },
    { prefix: "/admin/resources", title: "资源管理" },
    { prefix: "/admin/users", title: "用户管理" },
    { prefix: "/admin/ai-logs", title: "调用日志" },
    { prefix: "/admin/generation-jobs", title: "生成任务" },
    { prefix: "/canvas", title: "画布" },
];

export function AppTopNav({ transparent = false }: { transparent?: boolean } = {}) {
    const { t } = useTranslation();
    const pathname = usePathname();
    const [mobileNavOpen, setMobileNavOpen] = useState(false);
    const autoConnectRef = useRef(false);
    const agentToken = useAgentStore((state) => state.token);
    const agentEnabled = useAgentStore((state) => state.enabled);
    const agentConnected = useAgentStore((state) => state.connected);
    const connectAgent = useAgentStore((state) => state.connectAgent);
    const togglePanel = useAgentStore((state) => state.togglePanel);
    const panelOpen = useAgentStore((state) => state.panelOpen);
    useUserStore((state) => state.user);

    // 画布编辑页把整块横向空间让给画布，不显示顶栏。
    const hideHeader = /^\/canvas\/[^/]+/.test(pathname);
    const title = PAGE_TITLES.find((entry) => pathname === entry.prefix || pathname.startsWith(`${entry.prefix}/`))?.title ?? "";

    useEffect(() => {
        if (autoConnectRef.current || agentEnabled || agentConnected || !agentToken.trim()) return;
        autoConnectRef.current = true;
        connectAgent({ silent: true });
    }, [agentConnected, agentEnabled, agentToken, connectAgent]);

    return (
        <>
            {!hideHeader ? (
                <header className={`flex h-14 shrink-0 items-center justify-between gap-4 px-5 ${transparent ? "bg-transparent" : "border-b border-line bg-background"}`}>
                    <div className="flex min-w-0 items-center gap-2">
                        <button
                            type="button"
                            className="inline-flex size-8 shrink-0 items-center justify-center rounded-md text-fg-muted transition hover:bg-surface-hover hover:text-fg md:hidden"
                            onClick={() => setMobileNavOpen(true)}
                            aria-label="打开导航菜单"
                            title="导航菜单"
                        >
                            <Menu className="size-5" />
                        </button>
                        <span className="truncate text-[13px] font-medium text-fg">{title}</span>
                        {pathname !== "/" ? <SiteThemeBadge className="hidden sm:inline-flex" /> : null}
                    </div>

                    <div className="flex min-w-0 items-center justify-end gap-1.5 whitespace-nowrap">
                        <Tooltip title={panelOpen ? t("topNav.closeAgent") : t("topNav.openAgent")}>
                            <Button
                                type="text"
                                shape="circle"
                                className="!h-8 !w-8 !min-w-8 !text-fg-muted hover:!text-fg"
                                icon={<Bot className="size-4" />}
                                onClick={togglePanel}
                                aria-label={panelOpen ? t("topNav.closeAgent") : t("topNav.openAgent")}
                            />
                        </Tooltip>
                        <UserStatusActions />
                    </div>
                </header>
            ) : null}

            <MobileNavDrawer open={mobileNavOpen} onClose={() => setMobileNavOpen(false)} />
            <AppConfigModal />
        </>
    );
}
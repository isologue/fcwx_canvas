"use client";

import type { ReactNode } from "react";
import { Suspense, useLayoutEffect, useRef } from "react";
import { usePathname } from "next/navigation";

import { AuthRequired } from "@/components/layout/auth-required";
import { AgentPanel } from "@/components/agent/agent-panel";
import { AppConfigModal } from "@/components/layout/app-config-modal";
import { AppSidebar } from "@/components/layout/app-sidebar";
import { AppTopNav } from "@/components/layout/app-top-nav";
import { SiteBackground } from "@/components/layout/site-background";

export default function UserLayout({ children }: { children: ReactNode }) {
    const pathname = usePathname();
    const needAuth = pathname === "/assets" || pathname === "/create" || pathname === "/credits" || pathname === "/wallet" || pathname === "/canvas" || pathname.startsWith("/canvas/");
    // 画布编辑页把侧栏收成只显示图标，并把空间让给画布；顶栏交给画布自己的工具栏。
    const isCanvasEditor = pathname.startsWith("/canvas/");
    // 首页是品牌页：不显示左侧菜单栏，只保留顶栏。
    const isHome = pathname === "/";
    const isCreate = pathname === "/create";
    const contentRef = useRef<HTMLDivElement>(null);
    const previousPathname = useRef(pathname);

    // 不通过 pathname 作为 key 重挂载页面，也不延迟路由；只在内容切换完成后做短暂过渡。
    // 画布编辑器、首页独立入场和系统减少动态效果模式不参与该动画。
    useLayoutEffect(() => {
        const changed = previousPathname.current !== pathname;
        previousPathname.current = pathname;
        const content = contentRef.current;
        if (!changed || isCanvasEditor || isHome || !content?.animate || window.matchMedia("(prefers-reduced-motion: reduce)").matches) return;
        const animation = content.animate([{ opacity: 0.72 }, { opacity: 1 }], { duration: 180, easing: "cubic-bezier(0.22, 1, 0.36, 1)" });
        return () => animation.cancel();
    }, [pathname, isCanvasEditor, isHome]);

    if (isCanvasEditor) {
        return (
            <div className="flex h-dvh overflow-hidden bg-background text-foreground">
                <AppSidebar collapsed floating />
                <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
                    <AuthRequired title="请先登录后继续使用">{children}</AuthRequired>
                </div>
                <Suspense fallback={null}>
                    <AgentPanel />
                </Suspense>
                {/* 画布编辑页没有顶栏，配置弹窗要单独挂一份，否则点配置只会改状态、没人渲染。 */}
                <AppConfigModal />
            </div>
        );
    }

    if (isHome) {
        return (
            <div className="relative isolate flex h-dvh overflow-hidden bg-background text-foreground">
                <SiteBackground />
                <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                    <AppTopNav transparent />
                    <div className="min-h-0 flex-1 overflow-hidden">{children}</div>
                </div>
                <Suspense fallback={null}>
                    <AgentPanel />
                </Suspense>
                <AppConfigModal />
            </div>
        );
    }

    return (
        <div className="relative isolate flex h-dvh overflow-hidden bg-background text-foreground">
            {isCreate ? <SiteBackground showMotif /> : null}
            <AppSidebar floating />
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                <AppTopNav transparent={isCreate} />
                <div ref={contentRef} data-page-content className="min-h-0 flex-1 overflow-hidden">{needAuth ? <AuthRequired title="请先登录后继续使用">{children}</AuthRequired> : children}</div>
            </div>
            <Suspense fallback={null}>
                <AgentPanel />
            </Suspense>
        </div>
    );
}
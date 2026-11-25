"use client";

import type { ReactNode } from "react";
import { Suspense } from "react";
import { usePathname } from "next/navigation";

import { AuthRequired } from "@/components/layout/auth-required";
import { AgentPanel } from "@/components/agent/agent-panel";
import { AppSidebar } from "@/components/layout/app-sidebar";
import { AppTopNav } from "@/components/layout/app-top-nav";

export default function UserLayout({ children }: { children: ReactNode }) {
    const pathname = usePathname();
    const needAuth = pathname === "/assets" || pathname === "/image" || pathname === "/video" || pathname === "/files" || pathname === "/credits" || pathname === "/canvas" || pathname.startsWith("/canvas/");
    // 画布编辑页要尽可能多的画布区域，隐藏全局侧栏与顶栏，由画布自己的工具栏承担导航。
    const isCanvasEditor = pathname.startsWith("/canvas/");

    if (isCanvasEditor) {
        return (
            <div className="flex h-dvh overflow-hidden bg-background text-foreground">
                <div className="min-h-0 min-w-0 flex-1 overflow-hidden">
                    <AuthRequired title="请先登录后继续使用">{children}</AuthRequired>
                </div>
                <Suspense fallback={null}>
                    <AgentPanel />
                </Suspense>
            </div>
        );
    }

    return (
        <div className="flex h-dvh overflow-hidden bg-background text-foreground">
            <AppSidebar />
            <div className="flex min-w-0 flex-1 flex-col overflow-hidden">
                <AppTopNav />
                <div className="min-h-0 flex-1 overflow-hidden">{needAuth ? <AuthRequired title="请先登录后继续使用">{children}</AuthRequired> : children}</div>
            </div>
            <Suspense fallback={null}>
                <AgentPanel />
            </Suspense>
        </div>
    );
}
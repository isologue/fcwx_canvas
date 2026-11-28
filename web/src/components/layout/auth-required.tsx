"use client";

import type { ReactNode } from "react";
import { useEffect, useRef, useState } from "react";
import { Button } from "antd";

import { LoginModal } from "@/components/layout/login-modal";
import { useUserStore } from "@/stores/use-user-store";

export function AuthRequired({ children, title = "请先登录" }: { children: ReactNode; title?: string }) {
    const hydrated = useUserStore((state) => state.hydrated);
    const user = useUserStore((state) => state.user);
    const refreshSession = useUserStore((state) => state.refreshSession);
    const [open, setOpen] = useState(false);
    const [checked, setChecked] = useState(false);
    const checkedOnce = useRef(false);

    /*
     * 内存里的 user 可能是旧的：另一个标签页/窗口登录后，本页还是未登录状态。
     * 显示「请先登录」前先从服务端确认一次会话，确认没有才弹登录框。
     */
    useEffect(() => {
        if (!hydrated) return;
        if (user) {
            setChecked(true);
            return;
        }
        if (checkedOnce.current) {
            setChecked(true);
            return;
        }
        checkedOnce.current = true;
        void refreshSession().finally(() => setChecked(true));
    }, [hydrated, user, refreshSession]);

    useEffect(() => {
        if (hydrated && checked && !user) setOpen(true);
    }, [hydrated, checked, user]);

    if (!hydrated || !checked) return <main className="flex h-full items-center justify-center bg-background text-sm text-fg-muted">正在加载...</main>;
    if (!user) {
        return (
            <>
                <main className="flex h-full flex-col items-center justify-center gap-4 bg-background px-6 text-center">
                    <div className="text-xl font-semibold text-fg">{title}</div>
                    <div className="text-sm text-fg-muted">登录或注册后才可以访问此页面。</div>
                    <Button type="primary" onClick={() => setOpen(true)}>
                        登录 / 注册
                    </Button>
                </main>
                <LoginModal open={open} onClose={() => setOpen(false)} />
            </>
        );
    }
    return <>{children}</>;
}
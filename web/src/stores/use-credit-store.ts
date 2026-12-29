"use client";

import { create } from "zustand";
import { fetchCreditBalance } from "@/services/api/credits";
import { useUserStore } from "@/stores/use-user-store";

type Refresh = { userId: string; dirty: boolean; promise: Promise<void> };
let active: Refresh | undefined;

export const useCreditStore = create<{
    userId: string | null;
    balance: number | null;
    refresh: (userId?: string) => Promise<void>;
}>((set) => ({
    userId: useUserStore.getState().user?.id ?? null,
    balance: null,
    refresh: (userId = useUserStore.getState().user?.id) => {
        if (!userId || useUserStore.getState().user?.id !== userId) return Promise.resolve();
        if (active?.userId === userId) {
            active.dirty = true;
            return active.promise;
        }
        const task: Refresh = { userId, dirty: false, promise: Promise.resolve() };
        active = task;
        // 同批通知合并；读余额期间再有结算时，尾部补读，不能丢掉最后一次变更。
        task.promise = Promise.resolve().then(async () => {
            try {
                do {
                    if (active !== task || useUserStore.getState().user?.id !== userId) return;
                    task.dirty = false;
                    try {
                        const balance = await fetchCreditBalance();
                        if (active === task && !task.dirty && useUserStore.getState().user?.id === userId) set({ userId, balance });
                    } catch { /* 网络失败保留已知余额，联网或下次结算再同步。 */ }
                } while (active === task && task.dirty && useUserStore.getState().user?.id === userId);
            } finally { if (active === task) active = undefined; }
        });
        return task.promise;
    },
}));

useUserStore.subscribe((state, previous) => {
    if (state.user?.id === previous.user?.id) return;
    active = undefined;
    useCreditStore.setState({ userId: state.user?.id ?? null, balance: null });
});

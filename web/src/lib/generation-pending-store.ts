"use client";

import type { CreateGenerationJobInput } from "@/services/api/generation-jobs";

/**
 * 未确认提交快照：在真正 POST 前写入 IndexedDB（localforage）。
 * 保存完整的最终请求输入，断网/刷新后可以用同一个 submitId、同一份请求去核对或重试；
 * 页面卸载不丢，成功后由 createGenerationJob 清除。
 */
export type PendingGeneration = {
    submitId: string;
    userId?: string;
    createdAt: number;
    input: SerializableGenerationInput;
};

type SerializableGenerationInput = Omit<CreateGenerationJobInput, "body"> & { body?: unknown };

const STORE_NAME = "generation_pending_submit";

async function getStore() {
    if (typeof window === "undefined") return null;
    try {
        const { default: localforage } = await import("localforage");
        return localforage.createInstance({ name: "fcwx", storeName: STORE_NAME });
    } catch {
        return null;
    }
}

function serializableInput(input: CreateGenerationJobInput): SerializableGenerationInput | null {
    const { submitId: _submitId, ...rest } = input;
    if (typeof FormData !== "undefined" && rest.body instanceof FormData) {
        // FormData 无法原样 JSON 化；至少保留提交标识，恢复时只能按 submitId 查询，不能重放。
        return null;
    }
    return rest as SerializableGenerationInput;
}

export async function savePendingGeneration(input: CreateGenerationJobInput, userId?: string) {
    if (!input.submitId) return;
    const store = await getStore();
    if (!store) return;
    try {
        const serializable = serializableInput(input);
        if (!serializable) return;
        const record: PendingGeneration = { submitId: input.submitId, userId, createdAt: Date.now(), input: serializable };
        await store.setItem(input.submitId, record);
    } catch {
        // 本地持久化失败不能阻断提交；本次会话仍按正常流程走。
    }
}

export async function getPendingGeneration(submitId: string): Promise<PendingGeneration | null> {
    if (!submitId) return null;
    const store = await getStore();
    if (!store) return null;
    try {
        return (await store.getItem<PendingGeneration>(submitId)) || null;
    } catch {
        return null;
    }
}

export async function removePendingGeneration(submitId: string) {
    if (!submitId) return;
    const store = await getStore();
    if (!store) return;
    try {
        await store.removeItem(submitId);
    } catch {
        // 清理失败不影响结果。
    }
}

export async function listPendingGenerations(userId?: string): Promise<PendingGeneration[]> {
    const store = await getStore();
    if (!store) return [];
    try {
        const records: PendingGeneration[] = [];
        await store.iterate<PendingGeneration, void>((value) => {
            if (!value?.submitId) return;
            if (userId && value.userId && value.userId !== userId) return;
            records.push(value);
        });
        return records;
    } catch {
        return [];
    }
}

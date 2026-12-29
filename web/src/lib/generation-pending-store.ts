"use client";

import type { CreateGenerationJobInput } from "@/services/api/generation-jobs";
import type { GenerationLog, ImageGenerationLogItem, LogMediaResult } from "@/types/image-generation";

/**
 * 未确认提交快照：在真正 POST 前写入 IndexedDB（localforage）。
 * 保存完整的最终请求输入，断网/刷新后可以用同一个 submitId、同一份请求去核对或重试；
 * 页面卸载不丢，成功后由 createGenerationJob 清除。
 */
export type PendingGeneration = {
    submitId: string;
    userId?: string;
    createdAt: number;
    /** 所属快速创作日志/条目，用于刷新后没有对应日志时接回原条目。 */
    logId?: string;
    itemId?: string;
    input: SerializableGenerationInput;
};

export type RejectedGeneration = { userId: string; submitId: string; logId: string; itemId: string; kind: string; error: string; taskCreatedAt?: number; interrupted?: boolean };
const rejectionKey = (userId: string, submitId: string, taskCreatedAt?: number) => `rejected:${userId}:${submitId}${taskCreatedAt === undefined ? "" : `:${taskCreatedAt}`}`;

// 明确拒绝与“尚未查到”不同：保留回执到 failed 日志确认保存，FormData 也必须支持。
export async function saveRejectedGeneration(input: CreateGenerationJobInput, error: string, userId?: string, interrupted = false) {
    if (!userId || !input.submitId || !input.logId || !input.itemId) return;
    const store = await getStore();
    if (!store) throw new Error("无法保存生成拒绝回执，请勿关闭页面");
    await store.setItem(rejectionKey(userId, input.submitId, input.taskCreatedAt), {
        userId, submitId: input.submitId, logId: input.logId, itemId: input.itemId, kind: input.kind, error, taskCreatedAt: input.taskCreatedAt,
        ...(interrupted ? { interrupted: true } : {}),
    } satisfies RejectedGeneration);
    if (interrupted) {
        try { window.dispatchEvent?.(new Event("fcwx:generation-rejected")); } catch { /* 通知失败不影响已落盘回执。 */ }
    }
}

export async function listRejectedGenerations(userId: string): Promise<RejectedGeneration[]> {
    const store = await getStore();
    if (!store) return [];
    const receipts: RejectedGeneration[] = [];
    await store.iterate<RejectedGeneration, void>((value, key) => {
        if (key.startsWith("rejected:") && value.userId === userId) receipts.push(value);
    });
    return receipts;
}

export async function acknowledgeRejectedGeneration(userId: string, submitId: string, taskCreatedAt?: number) {
    const store = await getStore();
    await store?.removeItem(rejectionKey(userId, submitId, taskCreatedAt));
}

export function matchesRejectedGeneration(item: ImageGenerationLogItem | LogMediaResult, receipt: RejectedGeneration) {
    const meta = "requestMeta" in item ? item.requestMeta : (item as LogMediaResult).meta;
    return item.id === receipt.itemId && !item.jobId && meta?.submitId === receipt.submitId
        && (receipt.taskCreatedAt === undefined || item.taskCreatedAt === receipt.taskCreatedAt)
        && (item.status === "creating" || item.status === "pending" || item.status === "failed");
}

export function applyRejectedGenerations(logs: GenerationLog[], receipts: RejectedGeneration[]): GenerationLog[] {
    return logs.map((log) => {
        let result = log;
        for (const receipt of receipts.filter((entry) => entry.logId === log.id)) {
            const field = receipt.kind === "image" ? "items" : receipt.kind === "video" ? "videos" : receipt.kind === "audio" ? "audios" : "files";
            const entries = result[field] || [];
            result = { ...result, [field]: entries.map((item) => {
                if (!matchesRejectedGeneration(item, receipt)) return item;
                return { ...item, status: "failed", submissionPhase: undefined, cancelPending: false, notice: undefined, error: receipt.error };
            }) };
        }
        return result;
    });
}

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
        const record = buildPendingGenerationRecord(input, userId);
        if (!record) return;
        await store.setItem(input.submitId, record);
    } catch {
        // 本地持久化失败不能阻断提交；本次会话仍按正常流程走。
    }
}

/** 关键提交路径/回归可单独验证：快照必须同时保留 submitId 与所属日志条目映射。 */
export function buildPendingGenerationRecord(input: CreateGenerationJobInput, userId?: string, now = Date.now()): PendingGeneration | null {
    if (!input.submitId) return null;
    const serializable = serializableInput(input);
    if (!serializable) return null;
    return { submitId: input.submitId, userId, createdAt: now, logId: input.logId, itemId: input.itemId, input: serializable };
}

/** 只把快照归属到仍存在的日志条目；日志未落/条目不存在时不能伪接回。 */
export function pendingGenerationOwner(record: Pick<PendingGeneration, "logId" | "itemId">, logs: Array<{ id: string; items?: Array<{ id: string }> }>): { logId: string; itemId: string } | null {
    if (!record.logId || !record.itemId) return null;
    const log = logs.find((entry) => entry.id === record.logId);
    if (!log?.items?.some((item) => item.id === record.itemId)) return null;
    return { logId: log.id, itemId: record.itemId };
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

export async function removePendingGeneration(submitId: string, userId?: string) {
    if (!submitId) return;
    const store = await getStore();
    if (!store) return;
    try {
        if (userId) {
            const record = await store.getItem<PendingGeneration>(submitId);
            if (record?.userId && record.userId !== userId) return;
        }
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
        await store.iterate<PendingGeneration, void>((value, key) => {
            if (key.startsWith("rejected:")) return;
            if (!value?.submitId) return;
            if (userId && value.userId && value.userId !== userId) return;
            records.push(value);
        });
        return records;
    } catch {
        return [];
    }
}

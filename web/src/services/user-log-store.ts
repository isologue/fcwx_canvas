"use client";

type LogKind = "image" | "video";
const writeQueues = new Map<LogKind, Promise<unknown>>();
class LogRequestError extends Error {}

// 对比保存内容而非展示快照；稳定图片的预览 URL/删除标记由读取时重建。
function sameLogValue(a: any, b: any): boolean {
    if (a === b) return true;
    if (!a || !b || typeof a !== "object" || typeof b !== "object" || Array.isArray(a) !== Array.isArray(b)) return false;
    const keys = (value: any) => Object.keys(value).filter((key) => !(typeof value.storageKey === "string" && value.storageKey.trim() && ["dataUrl", "resourceDeleted"].includes(key)));
    const left = keys(a), right = keys(b);
    return left.length === right.length && left.every((key) => right.includes(key) && sameLogValue(a[key], b[key]));
}

function matchesLogWrite(current: any, base: any, next: any): boolean {
    if (!current || current.id !== next.id) return false;
    return Object.keys(next).every((key) => {
        if (sameLogValue(next[key], base?.[key]) || ["images", "thumbnails", "successCount", "failCount", "imageCount", "status", "durationMs"].includes(key) && Array.isArray(next.items)) return true;
        if (!["items", "videos", "audios", "files"].includes(key)) return sameLogValue(current[key], next[key]);
        const before = new Map((base?.[key] || []).map((item: any) => [item.id, item]));
        const stored = new Map((current[key] || []).map((item: any) => [item.id, item]));
        return next[key].every((item: any) => sameLogValue(item, before.get(item.id)) || sameLogValue(item, stored.get(item.id)))
            && [...before.keys()].every((id) => next[key].some((item: any) => item.id === id) || !stored.has(id));
    });
}

export function createUserLogStore<T extends { id: string }>(kind: LogKind) {
    // 每个页面只提交相对自己读到/保存成功的快照的变化，不能用旧会话覆盖其它标签页。
    const bases = new Map<string, T>();
    // 后续失败保存也可能丢回执，不能覆盖尚未裁决的原阶段写入。
    const uncertain = new Map<string, Array<{ base: T | null; log: T }>>();
    const request = async (method: string, body?: unknown) => {
        const response = await fetch(`/go-api/user/logs/${kind}`, {
            method, cache: "no-store",
            ...(body === undefined ? {} : { headers: { "content-type": "application/json" }, body: JSON.stringify(body) }),
        });
        const payload = await response.json();
        if (!response.ok || payload?.code !== 0) {
            const Rejection = response.status < 500 && (!response.ok || typeof payload?.code === "number") ? LogRequestError : Error;
            throw new Rejection(payload?.msg || `生成记录${method === "GET" ? "读取" : "保存"}失败（HTTP ${response.status}）`);
        }
        return payload;
    };
    const enqueue = (write: () => Promise<unknown>) => {
        const next = (writeQueues.get(kind) || Promise.resolve()).catch(() => undefined).then(write);
        writeQueues.set(kind, next);
        // 最后一次保存结束后清理队列，失败不会阻塞后续写入。
        void next.then(() => { if (writeQueues.get(kind) === next) writeQueues.delete(kind); }, () => { if (writeQueues.get(kind) === next) writeQueues.delete(kind); });
        return next.then(() => undefined);
    };
    const mutate = (method: string, body: unknown) => enqueue(() => request(method, body));
    const reconcile = async (id: string) => {
        const pending = uncertain.get(id);
        if (!pending) return;
        const payload = await request("GET");
        if (!Array.isArray(payload?.data?.logs)) throw new Error("生成记录格式错误");
        const current = payload.data.logs.find((log: T) => log.id === id);
        // 只推进本页这次确认写入的基线，不把其它页新增条目纳入可删除范围。
        const index = pending.findLastIndex(({ base, log }) => matchesLogWrite(current, base, log));
        if (index >= 0) {
            bases.set(id, pending[index].log);
            if (index === pending.length - 1) uncertain.delete(id);
            else uncertain.set(id, pending.slice(index + 1));
        }
    };
    return {
        async iterate<R>(callback: (value: T) => R | Promise<R>, options?: { readOnly?: boolean }) {
            await writeQueues.get(kind);
            const payload = await request("GET");
            if (!Array.isArray(payload?.data?.logs)) throw new Error("生成记录格式错误");
            for (const log of payload.data.logs as T[]) {
                // 删除回执核对不应用数据，不能让未展示的条目成为本页可删除的基线。
                if (!options?.readOnly) bases.set(log.id, structuredClone(log));
                await callback(log);
            }
        },
        async setItem(id: string, value: T) {
            const log = JSON.parse(JSON.stringify({ ...value, id })) as T;
            await enqueue(async () => {
                await reconcile(id);
                const base = bases.get(id) ?? null;
                try {
                    await request("PATCH", { log, base });
                    bases.set(id, log);
                    uncertain.delete(id);
                } catch (error) {
                    if (!(error instanceof LogRequestError)) {
                        uncertain.set(id, [...(uncertain.get(id) || []), { base, log }]);
                        await reconcile(id).catch(() => undefined);
                    }
                    // 即使核对已写入，也必须通知调用者中断；不能自动继续创建任务。
                    throw error;
                }
            });
        },
        removeItem(id: string) { return mutate("DELETE", { ids: [id] }); },
        removeItems(ids: string[]) { return ids.length ? mutate("DELETE", { ids }) : Promise.resolve(); },
        replaceAll(logs: T[]) { return mutate("PUT", { logs }); },
    };
}

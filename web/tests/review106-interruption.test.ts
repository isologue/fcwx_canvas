import { expect, test } from "bun:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import axios from "axios";
import type { CreateGenerationJobInput, GenerationJobKind } from "../src/services/api/generation-jobs";

function loadModule(path: string, env: Record<string, any>) {
    const source = fs.readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const exports: Record<string, any> = {};
    const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    vm.runInNewContext(code, { exports, ...env }, { filename: path });
    return exports;
}

function barrier() {
    let resolve!: () => void;
    const promise = new Promise<void>((done) => { resolve = done; });
    return { promise, resolve };
}

// VM 只替换 localforage 的 IndexedDB 适配器；账号、fetch 是边界夹具，生产存储/提交/日志函数不替换。
// fresh 重新执行全部模块，仅共享模拟磁盘，不共享任何模块内存或恢复结果。
function receiptHarness() {
    const h = {
        data: new Map<string, any>(),
        requests: [] as Array<{ url: string; init: RequestInit }>,
        operations: [] as string[],
        events: [] as Array<{ type: string; keys: string[] }>,
        userId: "account-A",
        onStoreOpen: undefined as (() => void) | undefined,
        beforeWrite: undefined as ((key: string, value: any) => void | Promise<void>) | undefined,
        respond: async (_url: string, _init: RequestInit): Promise<Response> => { throw new Error("unexpected fetch"); },
    };
    function fresh() {
        const adapter = {
            getItem: async (key: string) => structuredClone(h.data.get(key) ?? null),
            setItem: async (key: string, value: any) => {
                const snapshot = structuredClone(value);
                h.operations.push(`set:start:${key}`);
                await h.beforeWrite?.(key, snapshot);
                h.data.set(key, snapshot);
                h.operations.push(`set:done:${key}`);
                return structuredClone(snapshot);
            },
            removeItem: async (key: string) => { h.operations.push(`remove:${key}`); h.data.delete(key); },
            iterate: async (fn: Function) => {
                for (const [key, value] of h.data) {
                    const result = fn(structuredClone(value), key);
                    if (result !== undefined) return result;
                }
            },
        };
        const env: Record<string, any> = {
            FormData, Headers, URLSearchParams, Error, Date, Event, structuredClone, setTimeout, clearTimeout,
            window: { dispatchEvent: (event: Event) => {
                h.events.push({ type: event.type, keys: [...h.data.keys()] });
                h.operations.push(`event:${event.type}`);
                return true;
            } },
            require: (name: string) => {
                if (name !== "localforage") throw new Error(`unexpected store dependency: ${name}`);
                return { default: { createInstance: () => { h.onStoreOpen?.(); return adapter; } } };
            },
            fetch: async (url: string, init: RequestInit = {}) => {
                h.requests.push({ url, init });
                return h.respond(url, init);
            },
        };
        const pending = loadModule("../src/lib/generation-pending-store.ts", env);
        const jobs = loadModule("../src/services/api/generation-jobs.ts", { ...env, require: (name: string) => {
            if (name === "@/lib/generation-pending-store") return pending;
            if (name === "axios") return axios;
            if (name === "@/stores/use-user-store") return { useUserStore: { getState: () => ({ user: { id: h.userId } }) } };
            if (name === "@/stores/use-credit-store") return { useCreditStore: { getState: () => ({ refresh: async () => {} }) } };
            throw new Error(`unexpected jobs dependency: ${name}`);
        } });
        return { pending, jobs, logStore: () => loadModule("../src/services/user-log-store.ts", env).createUserLogStore("image") };
    }
    return Object.assign(h, fresh(), { fresh });
}

const timestamp = 1_800_000_000_000;
const capabilities: GenerationJobKind[] = ["image", "video", "audio", "file"];
const fieldFor = (kind: GenerationJobKind) => ({ image: "items", video: "videos", audio: "audios", file: "files" })[kind];
const metaFor = (kind: GenerationJobKind) => kind === "image" ? "requestMeta" : "meta";

function inputFor(kind: GenerationJobKind, multipart: boolean, taskCreatedAt = timestamp): CreateGenerationJobInput {
    const body = multipart ? new FormData() : { prompt: "frozen original input" };
    if (body instanceof FormData) body.set("prompt", "frozen original input");
    return { kind, model: "fixture-model", url: "https://example.invalid/generate", logId: "original-log", itemId: "target", submitId: "original-submit", taskCreatedAt, body };
}

function logFor(input: CreateGenerationJobInput): any {
    return { id: input.logId, items: [], [fieldFor(input.kind)]: [{
        id: input.itemId, status: input.kind === "image" ? "creating" : "pending",
        taskCreatedAt: input.taskCreatedAt, submissionPhase: "submitting", cancelPending: true, notice: "正在提交…",
        [metaFor(input.kind)]: { submitId: input.submitId, prompt: "frozen original input" },
        retryContext: { prompt: "保留原输入", references: [] },
    }] };
}

async function interrupt(h: ReturnType<typeof receiptHarness>, input: CreateGenerationJobInput, message: string) {
    await expect(h.jobs.createGenerationJob(input, { onBeforePost: async () => { throw new Error(message); } })).rejects.toThrow(message);
}

for (const kind of capabilities) for (const multipart of [false, true]) {
    const label = `106-P1-1 ${kind}/${multipart ? "multipart" : "JSON"}`;

    for (const stage of ["onBeforePost-failed", "signal-during-snapshot", "signal-after-onBeforePost"]) test(`${label}/${stage}回执先落盘再清pending，fresh恢复原版本，真实日志保存后仅明确ack删除`, async () => {
        const h = receiptHarness(), input = inputFor(kind, multipart), controller = new AbortController();
        const entered = barrier(), release = barrier();
        let beforeCalls = 0, postStarted = 0;
        // multipart 当前不保存请求体快照；额外用真实函数写入同号旧快照，验证它也只在回执落盘后清理。
        if (multipart) await h.pending.savePendingGeneration({ ...input, body: { prompt: "existing snapshot" } }, "account-A");
        h.operations.length = 0;
        h.beforeWrite = async (key) => { if (key.startsWith("rejected:")) { entered.resolve(); await release.promise; } };
        if (stage === "signal-during-snapshot") h.onStoreOpen = () => { h.onStoreOpen = undefined; controller.abort(); };
        const message = stage === "onBeforePost-failed" ? "submitting PATCH response lost" : "生成已取消";
        const outcome = h.jobs.createGenerationJob(input, {
            signal: controller.signal,
            onBeforePost: async () => { beforeCalls++; await Promise.resolve(); if (stage === "onBeforePost-failed") throw new Error(message); controller.abort(); },
            onPostStarted: () => { postStarted++; },
        }).then(() => null, (error: Error) => error);
        try {
            await entered.promise;
            expect(await h.pending.getPendingGeneration(input.submitId)).toMatchObject({ userId: "account-A", input: { taskCreatedAt: timestamp } });
            expect(await h.pending.listRejectedGenerations("account-A")).toEqual([]);
            expect(h.operations.filter((entry) => entry.startsWith("remove:"))).toEqual([]);
            expect(h.events).toEqual([]);
            expect(h.requests).toEqual([]);
            expect(postStarted).toBe(0);
        } finally { release.resolve(); }
        expect((await outcome)?.message).toBe(message);
        expect(beforeCalls).toBe(stage === "signal-during-snapshot" ? 0 : 1);
        expect(await h.pending.getPendingGeneration(input.submitId)).toBeNull();
        expect(await h.pending.listPendingGenerations("account-A")).toEqual([]);
        const key = `rejected:account-A:${input.submitId}:${timestamp}`;
        const committed = h.operations.indexOf(`set:done:${key}`), notified = h.operations.indexOf("event:fcwx:generation-rejected");
        expect(committed).toBeGreaterThanOrEqual(0);
        expect(notified).toBeGreaterThan(committed);
        expect(h.operations.indexOf(`remove:${input.submitId}`)).toBeGreaterThan(notified);
        expect(h.events).toEqual([{ type: "fcwx:generation-rejected", keys: [input.submitId, key] }]);
        expect(postStarted).toBe(0);
        expect(h.requests).toEqual([]);

        const fresh = h.fresh();
        expect(fresh.pending).not.toBe(h.pending);
        expect(fresh.jobs.GenerationSubmissionError).not.toBe(h.jobs.GenerationSubmissionError);
        const receipts = await fresh.pending.listRejectedGenerations("account-A");
        expect(receipts).toEqual([{ userId: "account-A", submitId: input.submitId, logId: input.logId, itemId: input.itemId, kind, error: message, taskCreatedAt: timestamp, interrupted: true }]);
        const original = logFor(input), field = fieldFor(kind), meta = metaFor(kind);
        const sibling = { ...structuredClone(original[field][0]), id: "other-item" };
        original[field].push(sibling);
        const logs = [original, { ...structuredClone(original), id: "other-log" }], baseline = structuredClone(logs);
        const restored = fresh.pending.applyRejectedGenerations(logs, receipts);
        expect(fresh.pending.matchesRejectedGeneration(original[field][0], receipts[0])).toBe(true);
        expect(restored[0][field][0]).toEqual({ ...original[field][0], status: "failed", submissionPhase: undefined, cancelPending: false, notice: undefined, error: message });
        expect(restored[0][field][0][meta]).toEqual(original[field][0][meta]);
        expect(restored[0][field][1]).toEqual(sibling);
        expect(restored[1]).toEqual(logs[1]);
        expect(logs).toEqual(baseline);
        expect(await h.fresh().pending.listRejectedGenerations("account-A")).toEqual(receipts);

        // 走真实日志队列/PATCH：应用回执、开始保存、保存成功都不等于持久回执已被明确确认。
        let saved = structuredClone(original);
        h.respond = async (url, init) => {
            expect(url).toBe("/go-api/user/logs/image");
            expect(await fresh.pending.listRejectedGenerations("account-A")).toEqual(receipts);
            if (init.method === "GET") return Response.json({ code: 0, data: { logs: [saved] } });
            expect(init.method).toBe("PATCH");
            const body = JSON.parse(String(init.body));
            expect(body.base).toEqual(original);
            saved = body.log;
            return Response.json({ code: 0 });
        };
        const store = fresh.logStore();
        await store.iterate(() => {});
        await store.setItem(input.logId, restored[0]);
        expect(saved[field][0]).toMatchObject({ status: "failed", error: message, taskCreatedAt: timestamp, [meta]: { submitId: input.submitId } });
        expect(await h.fresh().pending.listRejectedGenerations("account-A")).toEqual(receipts);
        await fresh.pending.acknowledgeRejectedGeneration("account-A", input.submitId, timestamp);
        expect(await h.fresh().pending.listRejectedGenerations("account-A")).toEqual([]);
        expect(h.requests.filter(({ init }) => init.method === "POST")).toEqual([]);
    });

    for (const failure of ["network", "network-after-abort", "500", "502", "invalid-json", "missing-job-id", "business-error"]) test(`${label}/真正POST-${failure}仍为uncertain，不得写中断回执`, async () => {
        const h = receiptHarness(), input = inputFor(kind, multipart), controller = new AbortController();
        let beforeCalls = 0, postStarted = 0;
        h.respond = async (_url, init) => {
            expect(init.method).toBe("POST");
            expect(await h.pending.listRejectedGenerations("account-A")).toEqual([]);
            if (failure === "network-after-abort") { controller.abort(); throw new TypeError("POST response lost after abort"); }
            if (failure === "network") throw new TypeError("POST response lost");
            if (failure === "invalid-json") return new Response("{truncated", { status: 200 });
            if (failure === "missing-job-id") return Response.json({ code: 0, data: {} });
            if (failure === "business-error") return Response.json({ code: 1, msg: "malformed successful response" });
            return Response.json({ code: Number(failure), msg: "gateway response lost" }, { status: Number(failure) });
        };
        const error = await h.jobs.createGenerationJob(input, { signal: controller.signal, onBeforePost: async () => { beforeCalls++; }, onPostStarted: () => { postStarted++; } }).then(() => null, (error: Error) => error);
        expect(error).toBeInstanceOf(h.jobs.GenerationSubmissionError);
        expect(error.kind).toBe("uncertain");
        expect(beforeCalls).toBe(1);
        expect(postStarted).toBe(1);
        expect(h.requests).toHaveLength(1);
        const request = h.requests[0];
        expect(new URL(request.url, "https://example.invalid").searchParams.has("taskCreatedAt")).toBe(false);
        expect(request.init.body).toBe(multipart ? input.body : JSON.stringify(input.body));
        const fresh = h.fresh();
        expect(await fresh.pending.listRejectedGenerations("account-A")).toEqual([]);
        expect(h.events).toEqual([]);
        expect(h.operations.some((entry) => entry.startsWith("remove:"))).toBe(false);
        const pending = await fresh.pending.getPendingGeneration(input.submitId);
        if (multipart) expect(pending).toBeNull(); // 不能误称 multipart 已保存可重放请求体。
        else expect(pending).toMatchObject({ submitId: input.submitId, userId: "account-A", input: { taskCreatedAt: timestamp, body: input.body } });
        const log = logFor(input);
        expect(fresh.pending.applyRejectedGenerations([log], await fresh.pending.listRejectedGenerations("account-A"))).toEqual([log]);
    });

    test(`${label}/真实429只记明确拒绝，不广播未提交中断抢断候选回退`, async () => {
        const h = receiptHarness(), input = inputFor(kind, multipart);
        h.respond = async () => Response.json({ code: 429, msg: "candidate full" }, { status: 429 });
        await expect(h.jobs.createGenerationJob(input)).rejects.toMatchObject({ kind: "rejected", status: 429 });
        expect(h.requests).toHaveLength(1);
        expect(h.events).toEqual([]);
        const receipts = await h.fresh().pending.listRejectedGenerations("account-A");
        expect(receipts).toHaveLength(1);
        expect(receipts[0].interrupted).toBeUndefined();
        expect(receipts[0].taskCreatedAt).toBe(timestamp);
    });

    test(`${label}/同submit新timestamp隔离，旧ack或缺少版本均不删新回执`, async () => {
        const h = receiptHarness(), oldInput = inputFor(kind, multipart), newInput = inputFor(kind, multipart, timestamp + 1);
        await interrupt(h, oldInput, "old interruption");
        await interrupt(h, newInput, "new interruption");
        const fresh = h.fresh(), receipts = await fresh.pending.listRejectedGenerations("account-A"), field = fieldFor(kind);
        expect(receipts).toHaveLength(2);
        for (const [input, message] of [[oldInput, "old interruption"], [newInput, "new interruption"]] as const) {
            const log = logFor(input);
            expect(receipts.filter((receipt: any) => fresh.pending.matchesRejectedGeneration(log[field][0], receipt))).toHaveLength(1);
            expect(fresh.pending.applyRejectedGenerations([log], receipts)[0][field][0].error).toBe(message);
        }
        await fresh.pending.acknowledgeRejectedGeneration("account-A", oldInput.submitId);
        await fresh.pending.acknowledgeRejectedGeneration("account-A", oldInput.submitId, timestamp - 1);
        expect(await fresh.pending.listRejectedGenerations("account-A")).toHaveLength(2);
        await fresh.pending.acknowledgeRejectedGeneration("account-A", oldInput.submitId, timestamp);
        await h.fresh().pending.acknowledgeRejectedGeneration("account-A", oldInput.submitId, timestamp);
        expect(await h.fresh().pending.listRejectedGenerations("account-A")).toEqual([expect.objectContaining({ taskCreatedAt: timestamp + 1, error: "new interruption" })]);
        await fresh.pending.acknowledgeRejectedGeneration("account-A", newInput.submitId, timestamp + 1);
        expect(await h.fresh().pending.listRejectedGenerations("account-A")).toEqual([]);
        expect(h.requests).toEqual([]);
    });

    test(`${label}/账号切换不改变原回执归属，同号同版本跨账号存取及ack隔离`, async () => {
        const h = receiptHarness(), input = inputFor(kind, multipart), field = fieldFor(kind);
        await expect(h.jobs.createGenerationJob(input, { onBeforePost: async () => { h.userId = "account-B"; throw new Error("A interruption"); } })).rejects.toThrow("A interruption");
        expect(await h.fresh().pending.listRejectedGenerations("account-B")).toEqual([]);
        await interrupt(h, input, "B interruption");
        const fresh = h.fresh(), a = await fresh.pending.listRejectedGenerations("account-A"), b = await fresh.pending.listRejectedGenerations("account-B");
        expect(a).toEqual([expect.objectContaining({ userId: "account-A", error: "A interruption" })]);
        expect(b).toEqual([expect.objectContaining({ userId: "account-B", error: "B interruption" })]);
        expect(fresh.pending.applyRejectedGenerations([logFor(input)], a)[0][field][0].error).toBe("A interruption");
        expect(fresh.pending.applyRejectedGenerations([logFor(input)], b)[0][field][0].error).toBe("B interruption");
        await fresh.pending.acknowledgeRejectedGeneration("unrelated-account", input.submitId, timestamp);
        expect(await fresh.pending.listRejectedGenerations("account-A")).toEqual(a);
        expect(await fresh.pending.listRejectedGenerations("account-B")).toEqual(b);
        await fresh.pending.acknowledgeRejectedGeneration("account-B", input.submitId, timestamp);
        expect(await h.fresh().pending.listRejectedGenerations("account-A")).toEqual(a);
        expect(await h.fresh().pending.listRejectedGenerations("account-B")).toEqual([]);
        expect(h.requests).toEqual([]);
    });

    test(`${label}/已bound、换submit或版本、换条目或会话、删除及成功均不被旧回执覆盖`, async () => {
        const h = receiptHarness(), input = inputFor(kind, multipart), field = fieldFor(kind), meta = metaFor(kind);
        await interrupt(h, input, "original interruption");
        const fresh = h.fresh(), receipts = await fresh.pending.listRejectedGenerations("account-A");
        const changes: Array<(log: any) => void> = [
            (log) => { log[field][0].jobId = "already-bound"; },
            (log) => { log[field][0][meta].submitId = "new-submit"; },
            (log) => { log[field][0].taskCreatedAt++; },
            (log) => { delete log[field][0].taskCreatedAt; },
            (log) => { log[field][0].id = "new-item"; },
            (log) => { log.id = "new-log"; },
            (log) => { log[field] = []; },
            (log) => { log[field][0].status = "success"; },
        ];
        for (const change of changes) {
            const log = logFor(input); change(log);
            const baseline = structuredClone(log);
            if (log[field][0] && log.id === input.logId) expect(fresh.pending.matchesRejectedGeneration(log[field][0], receipts[0])).toBe(false);
            expect(fresh.pending.applyRejectedGenerations([log], receipts)).toEqual([baseline]);
            expect(log).toEqual(baseline);
        }
        expect(fresh.pending.applyRejectedGenerations([], receipts)).toEqual([]);
        const failed = logFor(input); failed[field][0].status = "failed";
        expect(fresh.pending.matchesRejectedGeneration(failed[field][0], receipts[0])).toBe(true);
        expect(fresh.pending.applyRejectedGenerations([failed], receipts)[0][field][0].error).toBe("original interruption");
        expect(await h.fresh().pending.listRejectedGenerations("account-A")).toEqual(receipts);
        expect(h.requests).toEqual([]);
    });

    for (const stage of ["onBeforePost-failed", "signal-aborted"]) test(`${label}/${stage}回执落盘失败保留pending，零POST且不通知`, async () => {
        const h = receiptHarness(), input = inputFor(kind, multipart), controller = new AbortController();
        if (multipart) await h.pending.savePendingGeneration({ ...input, body: { prompt: "existing snapshot" } }, "account-A");
        h.beforeWrite = (key) => { if (key.startsWith("rejected:")) throw new Error("IndexedDB quota exceeded"); };
        let postStarted = 0;
        await expect(h.jobs.createGenerationJob(input, {
            signal: controller.signal,
            onBeforePost: async () => { if (stage === "signal-aborted") controller.abort(); else throw new Error("submitting PATCH failed"); },
            onPostStarted: () => { postStarted++; },
        })).rejects.toThrow("中断回执未能保存在本机");
        const fresh = h.fresh();
        expect(await fresh.pending.getPendingGeneration(input.submitId)).toMatchObject({ userId: "account-A", submitId: input.submitId, input: { taskCreatedAt: timestamp } });
        expect(await fresh.pending.listPendingGenerations("account-A")).toHaveLength(1);
        expect(await fresh.pending.listRejectedGenerations("account-A")).toEqual([]);
        expect(h.operations.some((entry) => entry.startsWith("remove:"))).toBe(false);
        expect(h.events).toEqual([]);
        expect(postStarted).toBe(0);
        expect(h.requests).toEqual([]);
    });

    for (const failure of ["503", "business-error", "offline"]) test(`${label}/失败日志PATCH-${failure}后fresh仍保留回执，重试保存成功也须显式ack`, async () => {
        const h = receiptHarness(), input = inputFor(kind, multipart);
        await interrupt(h, input, "pre-POST interruption");
        const fresh = h.fresh(), receipts = await fresh.pending.listRejectedGenerations("account-A");
        const original = logFor(input), restored = fresh.pending.applyRejectedGenerations([original], receipts)[0];
        let fail = true, saved = structuredClone(original);
        h.respond = async (url, init) => {
            expect(url).toBe("/go-api/user/logs/image");
            if (init.method === "GET") return Response.json({ code: 0, data: { logs: [saved] } });
            expect(init.method).toBe("PATCH");
            if (fail) {
                if (failure === "offline") throw new TypeError("PATCH offline");
                return Response.json({ code: 1, msg: "terminal save failed" }, { status: failure === "503" ? 503 : 200 });
            }
            saved = JSON.parse(String(init.body)).log;
            return Response.json({ code: 0 });
        };
        const store = fresh.logStore(); await store.iterate(() => {});
        await expect(store.setItem(input.logId, restored)).rejects.toThrow(failure === "offline" ? "PATCH offline" : "terminal save failed");
        expect(saved).toEqual(original);
        expect(await h.fresh().pending.listRejectedGenerations("account-A")).toEqual(receipts);
        fail = false;
        // 新模块/日志实例从旧远端日志重新应用回执，而不是复用上个实例的 failed 内存。
        const reloaded = h.fresh(), retryStore = reloaded.logStore();
        const logs: any[] = []; await retryStore.iterate((log: any) => { logs.push(log); });
        const restoredAgain = reloaded.pending.applyRejectedGenerations(logs, await reloaded.pending.listRejectedGenerations("account-A"));
        await retryStore.setItem(input.logId, restoredAgain[0]);
        expect(saved[fieldFor(kind)][0]).toMatchObject({ status: "failed", error: "pre-POST interruption", taskCreatedAt: timestamp });
        expect(await h.fresh().pending.listRejectedGenerations("account-A")).toEqual(receipts);
        await reloaded.pending.acknowledgeRejectedGeneration("account-A", input.submitId, timestamp);
        expect(await h.fresh().pending.listRejectedGenerations("account-A")).toEqual([]);
        expect(h.requests.filter(({ init }) => init.method === "POST")).toEqual([]);
    });
}

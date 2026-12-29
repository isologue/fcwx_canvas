import { expect, test } from "bun:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import axios from "axios";
import { createUserLogStore } from "../src/services/user-log-store";

function loadModule(path: string, env: Record<string, any>) {
    const source = fs.readFileSync(new URL(path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const exports: Record<string, any> = {};
    const code = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS } }).outputText;
    vm.runInNewContext(code, { exports, ...env });
    return exports;
}

// 仅替换 IndexedDB 适配器，真实快照、拒绝回执、过滤、恢复及确认清理函数全部执行。
function receiptHarness() {
    const data = new Map<string, any>();
    const adapter = { getItem: async (key: string) => data.get(key), setItem: async (key: string, value: any) => { data.set(key, structuredClone(value)); }, removeItem: async (key: string) => { data.delete(key); }, iterate: async (fn: Function) => { for (const [key, value] of data) fn(structuredClone(value), key); } };
    const env: any = { window: {}, FormData, Headers, URLSearchParams, Error, Date, setTimeout, clearTimeout, require: () => ({ default: { createInstance: () => adapter } }) };
    const pending = loadModule("../src/lib/generation-pending-store.ts", env);
    env.require = (name: string) => name.includes("generation-pending-store") ? pending : name === "axios" ? axios : name === "@/stores/use-credit-store" ? { useCreditStore: { getState: () => ({ refresh: async () => {} }) } } : { useUserStore: { getState: () => ({ user: { id: "account-A" } }) } };
    const requests: any[] = []; let status = 402;
    const jobs = loadModule("../src/services/api/generation-jobs.ts", { ...env, fetch: async (url: string, init: any) => { requests.push({ url, init }); return Response.json({ code: status, msg: "rejected-" + status }, { status }); } });
    return { pending, jobs, data, requests, status: (value: number) => { status = value; } };
}

for (const kind of ["image", "video", "audio", "file"]) for (const code of [402, 412, 500]) for (const multipart of [false, true]) test(`104-P2-1 ${kind}/${code}/multipart=${multipart}只保留明确拒绝，刷新后匹配原条目，持久化确认前不丢回执`, async () => {
    const h = receiptHarness(); h.status(code);
    const input = { kind, model: "model", url: "https://example.invalid", logId: "A", itemId: "target", submitId: "original", body: multipart ? new FormData() : { prompt: "original" } };
    await expect(h.jobs.createGenerationJob(input)).rejects.toThrow("rejected-" + code);
    const receipts = await h.pending.listRejectedGenerations("account-A");
    expect(receipts).toHaveLength(code < 500 ? 1 : 0);
    expect(await h.pending.listRejectedGenerations("account-B")).toEqual([]);
    const field = kind === "image" ? "items" : kind === "video" ? "videos" : kind === "audio" ? "audios" : "files";
    const meta = kind === "image" ? "requestMeta" : "meta";
    const log = { id: "A", items: [], [field]: [{ id: "target", status: kind === "image" ? "creating" : "pending", submissionPhase: "submitting", [meta]: { submitId: "original" } }] };
    const restored = h.pending.applyRejectedGenerations([log], receipts);
    expect(restored[0][field][0].status).toBe(code < 500 ? "failed" : kind === "image" ? "creating" : "pending");
    expect(h.requests).toHaveLength(1);
    const updated = structuredClone(log); updated[field][0][meta].submitId = "new-operation";
    expect(h.pending.applyRejectedGenerations([updated], receipts)).toEqual([updated]);
    const bound = structuredClone(log); bound[field][0].jobId = "already-found";
    expect(h.pending.applyRejectedGenerations([bound], receipts)).toEqual([bound]);
    if (code < 500) {
        expect(await h.pending.listRejectedGenerations("account-A")).toHaveLength(1);
        await h.pending.acknowledgeRejectedGeneration("account-B", "original");
        expect(await h.pending.listRejectedGenerations("account-A")).toHaveLength(1);
        await h.pending.acknowledgeRejectedGeneration("account-A", "original");
        expect(await h.pending.listRejectedGenerations("account-A")).toEqual([]);
    }
});

test("104-P1-2 实际日志库PATCH携带各页面基线；连续同页阶段写入只前移成功的基线，失败不前移", async () => {
    const original = globalThis.fetch, calls: any[] = [], initial = { id: "A", items: [{ id: "initial" }] };
    let failure = false;
    globalThis.fetch = (async (_url, init) => {
        if (init?.method === "PATCH") { calls.push(JSON.parse(String(init.body))); return Response.json({ code: failure ? 1 : 0, msg: "save failed" }); }
        return Response.json({ code: 0, data: { logs: [structuredClone(initial)] } });
    }) as typeof fetch;
    try {
        const a = createUserLogStore<typeof initial>("image"), b = createUserLogStore<typeof initial>("image");
        await a.iterate(() => {}); await b.iterate(() => {});
        const first = { ...initial, items: [...initial.items, { id: "first" }] };
        const second = { ...first, items: [...first.items, { id: "second" }] };
        await Promise.all([a.setItem("A", first), a.setItem("A", second)]);
        await b.setItem("A", { ...initial, items: [...initial.items, { id: "other-page" }] });
        expect(calls.map((call) => call.base.items.map((item: any) => item.id))).toEqual([["initial"], ["initial", "first"], ["initial"]]);
        failure = true; await expect(a.setItem("A", first)).rejects.toThrow("save failed");
        failure = false; await a.setItem("A", second);
        expect(calls.at(-1).base).toEqual(second);
    } finally { globalThis.fetch = original; }
});

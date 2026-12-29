import { afterEach, expect, test } from "bun:test";
import { createUserLogStore } from "../src/services/user-log-store";

const originalFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = originalFetch; });

for (const field of ["items", "videos", "audios", "files"]) for (const failure of ["before-write", "lost-receipt", "lost-receipt-offline-read"]) test(`105-P1-2 ${field}/${failure}日志未知回执只读确认原写入，失败收尾不接管他页条目`, async () => {
    const meta = field === "items" ? "requestMeta" : "meta";
    const initial: any = { id: "A", items: [], [field]: [{ id: "target", status: field === "items" ? "creating" : "pending", submissionPhase: "preparing", [meta]: { submitId: "original" } }] };
    let stored = structuredClone(initial), failed = false, offline = false;
    const patches: any[] = [];
    globalThis.fetch = (async (url, init) => {
        expect(String(url)).toBe("/go-api/user/logs/image");
        if (init?.method === "PATCH") {
            const body = JSON.parse(String(init.body)); patches.push(body);
            if (!failed) {
                failed = true;
                if (failure !== "before-write") stored = structuredClone(body.log);
                stored[field].push({ id: "other-page", status: "success", [meta]: { submitId: "other" } });
                offline = failure === "lost-receipt-offline-read";
                throw new TypeError("PATCH response lost");
            }
            expect(body.base[field][0].submissionPhase).toBe(failure === "before-write" ? "preparing" : "submitting");
            expect(body.base[field].map((item: any) => item.id)).toEqual(["target"]);
            // 模拟服务端保留他页新增项；真实 Go 合并另由同轮专项覆盖。
            stored = { ...body.log, [field]: [...body.log[field], stored[field].find((item: any) => item.id === "other-page")] };
        } else if (offline) throw new TypeError("GET offline");
        return Response.json({ code: 0, data: { logs: [stored] } });
    }) as typeof fetch;
    const store = createUserLogStore<any>("image");
    await store.iterate(() => {});
    const submitting = structuredClone(initial); submitting[field][0].submissionPhase = "submitting";
    await expect(store.setItem("A", submitting)).rejects.toThrow("PATCH response lost");
    offline = false;
    const terminal = structuredClone(submitting); terminal[field][0].status = "failed"; delete terminal[field][0].submissionPhase;
    await store.setItem("A", terminal);
    expect(patches).toHaveLength(2);
    expect(stored[field].map((item: any) => item.id)).toEqual(["target", "other-page"]);
    expect(stored[field][0].status).toBe("failed");
});

for (const changed of ["submitId", "jobId", "status", "deleted"]) test(`105-P1-2 核对发现${changed}变化不采纳他页操作为本页基线`, async () => {
    const initial: any = { id: "A", items: [{ id: "target", status: "creating", submissionPhase: "preparing", requestMeta: { submitId: "original" } }] };
    let stored = structuredClone(initial), calls = 0;
    const patches: any[] = [];
    globalThis.fetch = (async (_url, init) => {
        if (init?.method === "PATCH") {
            const body = JSON.parse(String(init.body)); patches.push(body);
            if (!calls++) {
                stored = structuredClone(body.log);
                if (changed === "submitId") stored.items[0].requestMeta.submitId = "other-operation";
                if (changed === "jobId") stored.items[0].jobId = "other-job";
                if (changed === "status") stored.items[0].status = "success";
                if (changed === "deleted") stored = undefined;
                throw new TypeError("response lost");
            }
            return Response.json({ code: 409, msg: "conflict" }, { status: 409 });
        }
        return Response.json({ code: 0, data: { logs: stored ? [stored] : [] } });
    }) as typeof fetch;
    const store = createUserLogStore<any>("image"); await store.iterate(() => {});
    const next = structuredClone(initial); next.items[0].submissionPhase = "submitting";
    await expect(store.setItem("A", next)).rejects.toThrow("response lost");
    next.items[0].status = "failed"; delete next.items[0].submissionPhase;
    await expect(store.setItem("A", next)).rejects.toThrow("conflict");
    expect(patches[1].base).toEqual(initial);
});

for (const response of ["502", "invalid-json", "stale-read"]) test(`105-P1-2 ${response}日志已提交的未知响应仍需核对；首次读旧快照不丢失原写入归属`, async () => {
    const initial: any = { id: "A", items: [{ id: "target", status: "creating", submissionPhase: "preparing", requestMeta: { submitId: "original" } }] };
    let stored = structuredClone(initial), attempted: any, writes = 0, reads = 0;
    globalThis.fetch = (async (_url, init) => {
        if (init?.method === "PATCH") {
            const body = JSON.parse(String(init.body));
            if (!writes++) {
                attempted = body.log;
                if (response !== "stale-read") stored = structuredClone(attempted);
                if (response === "502") return Response.json({ code: 502, msg: "gateway response lost" }, { status: 502 });
                if (response === "invalid-json") return new Response("truncated", { status: 200 });
                throw new TypeError("response lost");
            }
            expect(body.base.items[0].submissionPhase).toBe("submitting");
            stored = body.log;
        } else reads++;
        return Response.json({ code: 0, data: { logs: [stored] } });
    }) as typeof fetch;
    const store = createUserLogStore<any>("image"); await store.iterate(() => {});
    const next = structuredClone(initial); next.items[0].submissionPhase = "submitting";
    await expect(store.setItem("A", next)).rejects.toThrow();
    expect(reads).toBe(2);
    stored = structuredClone(attempted); // 原请求晚于第一次核对才提交。
    const failed = structuredClone(next); failed.items[0].status = "failed"; delete failed.items[0].submissionPhase;
    await store.setItem("A", failed);
    expect(stored.items[0].status).toBe("failed"); expect(writes).toBe(2);
});

for (const field of ["items", "videos", "audios", "files"]) for (const applied of [false, true]) test(`105-P1-2 ${field}/consecutive-unknown/B-applied=${applied}连续未知写入核对后可保存终态且不接管他页基线`, async () => {
    const meta = field === "items" ? "requestMeta" : "meta";
    const initial: any = { id: "A", items: [], [field]: [{
        id: "target", status: field === "items" ? "creating" : "pending", submissionPhase: "preparing",
        [meta]: { submitId: "original", model: "original-model" },
        retryContext: { prompt: "保留本次输入", references: [] },
    }] };
    let stored = structuredClone(initial), submitting: any, reads = 0;
    const patches: any[] = [], readPhases: any[] = [];
    const other = { id: "other-page", status: "failed", error: "他页原结果", [meta]: { submitId: "other-submit" } };
    const commitSubmitting = () => { stored = { ...structuredClone(submitting), [field]: [...structuredClone(submitting[field]), structuredClone(other)] }; };
    globalThis.fetch = (async (url, init) => {
        expect(String(url)).toBe("/go-api/user/logs/image");
        if (init?.method === "GET") {
            reads++;
            const snapshot = structuredClone(stored);
            readPhases.push(snapshot[field][0].submissionPhase ?? snapshot[field][0].status);
            // 未落库分支：两次核对均读 preparing，第二次读完后 A 才提交。
            // B 落库分支：提前在第一次核对读完后提交 A，让 B 使用已确认的 submitting 基线。
            // 否则真实 Go 会拒绝旧 preparing 基线，不能在夹具里伪造 B 落库。
            if (reads === (applied ? 2 : 3)) commitSubmitting();
            return Response.json({ code: 0, data: { logs: [snapshot] } });
        }
        expect(init?.method).toBe("PATCH");
        const body = JSON.parse(String(init?.body));
        patches.push(body);
        if (patches.length === 1) {
            submitting = structuredClone(body.log);
            throw new TypeError("A submitting response lost");
        }
        expect(body.base[field].map((item: any) => item.id)).toEqual(["target"]);
        expect(body.log[field].map((item: any) => item.id)).toEqual(["target"]);
        const stale = body.base[field][0].submissionPhase !== stored[field][0].submissionPhase;
        if (patches.length === 2) {
            expect(stale).toBe(!applied);
            if (applied) stored = { ...structuredClone(body.log), [field]: [...structuredClone(body.log[field]), structuredClone(other)] };
            // B 未落库时，服务端对旧基线的 409 回执本身也丢失；两种都只能记未知写入。
            throw new TypeError("B failed response lost");
        }
        if (stale) return Response.json({ code: 409, msg: "stale preparing baseline" }, { status: 409 });
        stored = { ...structuredClone(body.log), [field]: [...structuredClone(body.log[field]), structuredClone(other)] };
        return Response.json({ code: 0 });
    }) as typeof fetch;
    const store = createUserLogStore<any>("image");
    await store.iterate(() => {});
    const next = structuredClone(initial); next[field][0].submissionPhase = "submitting";
    await expect(store.setItem("A", next)).rejects.toThrow("A submitting response lost");
    const terminal = structuredClone(next); terminal[field][0].status = "failed";
    terminal[field][0].error = "日志保存中断，本次没有创建任务";
    delete terminal[field][0].submissionPhase;
    await expect(store.setItem("A", terminal)).rejects.toThrow("B failed response lost");
    expect(stored[field][0].status).toBe(applied ? "failed" : initial[field][0].status);
    expect(readPhases).toEqual(applied
        ? ["preparing", "preparing", "submitting", "failed"]
        : ["preparing", "preparing", "preparing", "submitting"]);
    // 核对命中 A 后仍须保留未知 B 再核对；不能用 B 覆盖 A 后永远携带 preparing。
    await store.setItem("A", terminal);
    expect(patches).toHaveLength(3);
    expect(patches[2].base).toEqual(applied ? terminal : next);
    expect(reads).toBe(applied ? 4 : 5);
    expect(stored[field]).toEqual([terminal[field][0], other]);
    expect(stored[field][0][meta]).toEqual({ submitId: "original", model: "original-model" });
    expect(stored[field][0].retryContext).toEqual(initial[field][0].retryContext);
    expect(stored[field][0].jobId).toBeUndefined();
    // 成功 PATCH 必须清空未裁决序列；后续正常保存不再多发核对 GET。
    const settledReads = reads;
    await store.setItem("A", { ...terminal, title: "终态后的本页修改" });
    expect(reads).toBe(settledReads);
    expect(patches).toHaveLength(4);
    expect(patches[3].base).toEqual(terminal);
    expect(stored[field]).toEqual([terminal[field][0], other]);
});

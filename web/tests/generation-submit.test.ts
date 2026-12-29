import { expect, test } from "bun:test";

import { childSubmitId, createSubmitId, hasUnresolvedSubmissions, SUBMIT_CONFIRM_MS, SUBMIT_SLOW_MS, submissionFeedback } from "../src/lib/generation-submit";
import { createGenerationJob, GenerationSubmissionError, getGenerationJobBySubmitId, pollGenerationBySubmitId, runGenerationJob } from "../src/services/api/generation-jobs";

test("submitId 带毫秒时间戳前缀，子任务共享时间戳但键不同", () => {
    const now = 1766386800000;
    const id = createSubmitId(now);
    const [prefix] = id.split("-");
    expect(parseInt(prefix, 36)).toBe(now);
    expect(prefix.length).toBeGreaterThanOrEqual(8);
    expect(childSubmitId(id, 2)).toBe(`${id}:2`);
    expect(createSubmitId(now)).not.toBe(id);
});

test("提交反馈按 800ms/3s 阈值变化，但计时只改文案", () => {
    expect(submissionFeedback("submitting", 0).label).toBe("正在提交…");
    expect(submissionFeedback("submitting", SUBMIT_SLOW_MS).label).toBe("网络较慢，仍在提交…");
    expect(submissionFeedback("submitting", SUBMIT_CONFIRM_MS).label).toBe("请勿重复点击，正在确认…");
    expect(submissionFeedback("submitting", 15_000).label).toBe("提交结果核对中…");
    expect(submissionFeedback("submitting", 30_000).label).toBe("提交结果待确认");
    expect(submissionFeedback("verifying", 60_000).label).toBe("提交结果待确认");
    expect(submissionFeedback("accepted", 0).label).toBe("再生成一组");
    expect(submissionFeedback("rejected", 0).label).toBe("生成");
    for (const stage of ["preparing", "submitting", "verifying"] as const) {
        expect(submissionFeedback(stage, 100).locked).toBe(true);
    }
});

test("createGenerationJob 提交 submitId 到请求头/查询串，并把同键缺省请求结果归一", async () => {
    const originalFetch = globalThis.fetch;
    const calls: Array<{ url: string; headers: Record<string, string> }> = [];
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
        calls.push({ url: String(input), headers: (init?.headers || {}) as Record<string, string> });
        return new Response(JSON.stringify({
            code: 0,
            data: {
                id: "job-1", kind: "image", model: "um:mj", status: "queued", stage: "queued",
                progress: 0, resultKind: "", result: null, storageKeys: null, errorMessage: "",
                byok: false, createdAt: "", finishedAt: null, submitId: "base-id",
            },
        }), { status: 200, headers: { "content-type": "application/json" } });
    }) as typeof fetch;
    try {
        const job = await createGenerationJob({
            kind: "image", model: "um:mj", url: "https://example.test", body: { prompt: "cat" },
            credentialId: "cred", userModelId: "um", submitId: "base-id",
        });
        expect(job.submitId).toBe("base-id");
        expect(calls[0].url).toContain("submitId=base-id");
        expect(calls[0].headers["Idempotency-Key"]).toBe("base-id");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("未确认提交全局检查所有记录与媒体类型：切到新建或别的模式也不能绕过", () => {
    const emptyNewLog = { items: [] };
    const oldImagePending = { items: [{ status: "creating", requestMeta: { submitId: "old-image-key" } }] };
    expect(hasUnresolvedSubmissions([emptyNewLog, oldImagePending])).toBe(true);

    // 当前模式/当前记录为空时，旧记录里的未确认视频、文件、音频也必须阻止新提交。
    expect(hasUnresolvedSubmissions([emptyNewLog, { videos: [{ status: "pending", meta: { submitId: "old-video-key" } }] }])).toBe(true);
    expect(hasUnresolvedSubmissions([emptyNewLog, { files: [{ status: "pending", meta: { submitId: "old-file-key" } }] }])).toBe(true);
    expect(hasUnresolvedSubmissions([emptyNewLog, { audios: [{ status: "pending", meta: { submitId: "old-audio-key" } }] }])).toBe(true);
    expect(hasUnresolvedSubmissions([emptyNewLog], [[{ status: "pending", meta: { submitId: "active-audio-key" } }]])).toBe(true);

    // 已拿到 jobId 或已过期失败的旧条目不算未确认。
    expect(hasUnresolvedSubmissions([{
        items: [
            { status: "creating", jobId: "job-done", requestMeta: { submitId: "done-key" } },
            { status: "failed", error: "原提交已过期", requestMeta: { submitId: "expired-key" } },
        ],
    }])).toBe(false);
});

test("保存待提交快照期间停止：不触发 onPostStarted、不发出 POST", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    let postStarted = 0;
    globalThis.fetch = (async () => {
        fetchCalls++;
        throw new Error("停止后不应发出 POST");
    }) as unknown as typeof fetch;
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const controller = new AbortController();
    const submitId = createSubmitId();
    const removed: string[] = [];
    try {
        const pending = runGenerationJob({
            kind: "image", model: "m", url: "https://example.test", body: { prompt: "cat" },
            submitId, signal: controller.signal,
            onPostStarted: () => { postStarted++; },
        }, {
            savePending: async (input) => {
                expect((input as { signal?: unknown }).signal).toBeUndefined();
                expect((input as { onPostStarted?: unknown }).onPostStarted).toBeUndefined();
                entered.resolve();
                await gate.promise;
            },
            removePending: async (id) => { removed.push(id); },
        });
        await entered.promise;
        controller.abort();
        gate.resolve();
        const error = await pending.catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain("生成已取消");
        expect(postStarted).toBe(0);
        expect(fetchCalls).toBe(0);
        expect(removed).toEqual([submitId]);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("onBeforePost 阶段钩子未完成前不发 POST；钩子内取消要清快照且不触发 onPostStarted", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    let postStarted = 0;
    globalThis.fetch = (async () => {
        fetchCalls += 1;
        throw new Error("阶段钩子未完成/取消后不应发出 POST");
    }) as unknown as typeof fetch;
    const entered = Promise.withResolvers<void>();
    const gate = Promise.withResolvers<void>();
    const controller = new AbortController();
    const submitId = createSubmitId();
    const removed: string[] = [];
    try {
        const pending = createGenerationJob(
            { kind: "image", model: "m", url: "https://example.test", body: { prompt: "cat" }, submitId },
            {
                signal: controller.signal,
                savePending: async () => undefined,
                removePending: async (id) => { removed.push(id); },
                onBeforePost: async () => {
                    entered.resolve();
                    await gate.promise;
                },
                onPostStarted: () => { postStarted += 1; },
            },
        );
        await entered.promise;
        expect(postStarted).toBe(0);
        expect(fetchCalls).toBe(0);
        controller.abort();
        gate.resolve();
        const error = await pending.catch((caught: unknown) => caught);
        expect(error).toBeInstanceOf(Error);
        expect((error as Error).message).toContain("生成已取消");
        expect(postStarted).toBe(0);
        expect(fetchCalls).toBe(0);
        expect(removed).toEqual([submitId]);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("onBeforePost 阶段保存失败：清掉已存快照、不发 POST", async () => {
    const originalFetch = globalThis.fetch;
    let fetchCalls = 0;
    let postStarted = 0;
    globalThis.fetch = (async () => {
        fetchCalls += 1;
        throw new Error("阶段保存失败后不应发出 POST");
    }) as unknown as typeof fetch;
    const submitId = createSubmitId();
    const removed: string[] = [];
    try {
        const error = await createGenerationJob(
            { kind: "image", model: "m", url: "https://example.test", body: { prompt: "cat" }, submitId },
            {
                savePending: async () => undefined,
                removePending: async (id) => { removed.push(id); },
                onBeforePost: async () => { throw new Error("生成记录保存失败：HTTP 503"); },
                onPostStarted: () => { postStarted += 1; },
            },
        ).catch((caught: unknown) => caught);
        expect((error as Error).message).toContain("生成记录保存失败");
        expect(postStarted).toBe(0);
        expect(fetchCalls).toBe(0);
        expect(removed).toEqual([submitId]);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("createGenerationJob 带 submitId 收到 2xx 但响应 JSON 损坏：按 uncertain 核对，不当成确定未创建", async () => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (async () => new Response("<html>truncated", { status: 200, headers: { "content-type": "text/html" } })) as typeof fetch;
    try {
        let caught: unknown;
        try {
            await createGenerationJob({
                kind: "image", model: "um:mj", url: "https://example.test", body: { prompt: "cat" },
                credentialId: "cred", userModelId: "um", submitId: "base-id",
            });
        } catch (error) {
            caught = error;
        }
        expect(caught).toBeInstanceOf(GenerationSubmissionError);
        expect((caught as GenerationSubmissionError).kind).toBe("uncertain");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("2xx 任务缺少有效 ID：创建不确认、不清快照，按提交号核对直到有效任务返回", async () => {
    const originalFetch = globalThis.fetch;
    const input = { kind: "image" as const, model: "m", url: "https://example.test", body: {}, submitId: createSubmitId() };
    const removed: string[] = [];
    let submitted = false;
    try {
        for (const data of [{}, { id: "" }, { id: "  " }, { id: 123 }]) {
            globalThis.fetch = (async () => Response.json({ code: 0, data })) as typeof fetch;
            const controller = new AbortController();
            const error = await runGenerationJob({
                ...input, signal: controller.signal,
                onSubmitted: () => { submitted = true; controller.abort(); },
            }, { removePending: async (id) => { removed.push(id); } }).catch((err) => err);
            expect(error).toMatchObject({ kind: "uncertain" });
            expect(submitted).toBe(false);
            expect(removed).toEqual([]);
            expect(await getGenerationJobBySubmitId(input.submitId).catch((err) => err)).toMatchObject({ kind: "uncertain" });
        }
        let reads = 0;
        globalThis.fetch = (async () => Response.json({ code: 0, data: ++reads === 1 ? {} : { id: "found" } })) as typeof fetch;
        expect(await pollGenerationBySubmitId(input.submitId, { intervalMs: 1, timeoutMs: 500 })).toMatchObject({ status: "found", job: { id: "found" } });
        expect(reads).toBe(2);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("createGenerationJob 明确 4xx 归为 rejected，5xx/断网归为 uncertain", async () => {
    const originalFetch = globalThis.fetch;
    try {
        globalThis.fetch = (async () => new Response(JSON.stringify({ code: 402, msg: "点数不足" }), { status: 402, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
        const rejected = await createGenerationJob({ kind: "image", model: "m", url: "https://example.test", body: {}, submitId: createSubmitId() }).catch((error) => error);
        expect(rejected).toBeInstanceOf(GenerationSubmissionError);
        expect(rejected.kind).toBe("rejected");

        globalThis.fetch = (async () => new Response(JSON.stringify({ code: 500, msg: "网关错误" }), { status: 502, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
        const uncertain = await createGenerationJob({ kind: "image", model: "m", url: "https://example.test", body: {}, submitId: createSubmitId() }).catch((error) => error);
        expect(uncertain).toBeInstanceOf(GenerationSubmissionError);
        expect(uncertain.kind).toBe("uncertain");

        globalThis.fetch = (async () => { throw new TypeError("network down"); }) as unknown as typeof fetch;
        const offline = await createGenerationJob({ kind: "image", model: "m", url: "https://example.test", body: {}, submitId: createSubmitId() }).catch((error) => error);
        expect(offline).toBeInstanceOf(GenerationSubmissionError);
        expect(offline.kind).toBe("uncertain");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("按 submitId 核对：404 返回 null，410 抛过期，5xx 抛不确定", async () => {
    const originalFetch = globalThis.fetch;
    try {
        globalThis.fetch = (async () => new Response(JSON.stringify({ code: 404, msg: "未找到该提交记录" }), { status: 404, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
        expect(await getGenerationJobBySubmitId("s")).toBeNull();

        globalThis.fetch = (async () => new Response(JSON.stringify({ code: 410, msg: "原提交已过期，请重新发起" }), { status: 410, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
        const expired = await getGenerationJobBySubmitId("s").catch((error) => error);
        expect(expired.kind).toBe("expired");

        globalThis.fetch = (async () => new Response(JSON.stringify({ code: 503, msg: "暂不可用" }), { status: 503, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
        const uncertain = await getGenerationJobBySubmitId("s").catch((error) => error);
        expect(uncertain.kind).toBe("uncertain");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("按 submitId 核对 helper：第一次 404 不立即失败，后续查到任务才算 recovered", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    const job = {
        id: "job-1", kind: "image", model: "m", status: "running", stage: "polling", progress: 30,
        resultKind: "", result: null, storageKeys: null, errorMessage: "", byok: false, createdAt: "", finishedAt: null,
    };
    globalThis.fetch = (async () => {
        calls += 1;
        if (calls === 1) return new Response(JSON.stringify({ code: 404, msg: "未找到该提交记录" }), { status: 404, headers: { "content-type": "application/json" } });
        return new Response(JSON.stringify({ code: 0, data: job }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    try {
        const result = await pollGenerationBySubmitId("s", { timeoutMs: 2000, intervalMs: 1 });
        expect(result.status).toBe("found");
        expect(result.status === "found" ? result.job.id : "").toBe("job-1");
        expect(calls).toBe(2);
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("按 submitId 核对 helper：持续 404 到窗口结束才返回 timeout，410 立即返回 expired", async () => {
    const originalFetch = globalThis.fetch;
    try {
        globalThis.fetch = (async () => new Response(JSON.stringify({ code: 404, msg: "未找到该提交记录" }), { status: 404, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
        const timeout = await pollGenerationBySubmitId("s", { timeoutMs: 20, intervalMs: 5 });
        expect(timeout.status).toBe("timeout");

        globalThis.fetch = (async () => new Response(JSON.stringify({ code: 410, msg: "原提交已过期" }), { status: 410, headers: { "content-type": "application/json" } })) as unknown as typeof fetch;
        const expired = await pollGenerationBySubmitId("s", { timeoutMs: 2000, intervalMs: 1 });
        expect(expired.status).toBe("expired");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("按 submitId 核对 helper：取消后不停止，继续查找到 jobId 为止（取消待确认）", async () => {
    const originalFetch = globalThis.fetch;
    let calls = 0;
    const controller = new AbortController();
    controller.abort();
    const job = {
        id: "job-canceled-late", kind: "video", model: "m", status: "queued", stage: "queued", progress: 0,
        resultKind: "", result: null, storageKeys: null, errorMessage: "", byok: false, createdAt: "", finishedAt: null,
    };
    globalThis.fetch = (async () => {
        calls += 1;
        if (calls === 1) return new Response(JSON.stringify({ code: 404, msg: "未找到该提交记录" }), { status: 404, headers: { "content-type": "application/json" } });
        return new Response(JSON.stringify({ code: 0, data: job }), { status: 200, headers: { "content-type": "application/json" } });
    }) as unknown as typeof fetch;
    try {
        // 正常窗口只有 5ms、轮询间隔 20ms；只有取消信号把 deadline 延长到取消窗口，第二次查询才会发生。
        const result = await pollGenerationBySubmitId("s", { timeoutMs: 5, intervalMs: 20, signal: controller.signal, cancelTimeoutMs: 1000 });
        expect(result.status).toBe("found");
        expect(result.status === "found" ? result.job.id : "").toBe("job-canceled-late");
        expect(calls).toBe(2);
    } finally {
        globalThis.fetch = originalFetch;
    }
});


for (const label of ["测试模型", "模型🐟", "MJ"]) test(`88-P1-1 ${label}确认头白名单裁剪服务端额外展示字段`, async () => {
    const base = globalThis.fetch; let started = 0, saved = 0;
    globalThis.fetch = (async (url, options) => {
        const request = new Request(new URL(String(url), "http://test"), options);
        expect(JSON.parse(request.headers.get("X-Canvas-Billing-Confirmation")!)).toEqual({ byok: false, points: 5 });
        return Response.json({ code: 0, data: { id: "job-chinese" } });
    }) as typeof fetch;
    try {
        const job = await createGenerationJob({ kind: "image", model: "ascii-model", url: "https://example.test", submitId: "chinese", billingConfirmation: { byok: false, points: 5, model: label } as any }, { savePending: async () => { saved++; }, removePending: async () => {}, onPostStarted: () => { started++; } });
        expect(job.id).toBe("job-chinese"); expect(saved).toBe(1); expect(started).toBe(1);
    } finally { globalThis.fetch = base; }
});

test("88-P1-1 已知非法请求头在保存与已发标记前拒绝，不进入提交核对", async () => {
    const base = globalThis.fetch; let saved = 0, started = 0, beforePost = 0, posts = 0;
    globalThis.fetch = (async () => { posts++; throw new Error("must not fetch"); }) as typeof fetch;
    try {
        await expect(createGenerationJob({ kind: "image", model: "ascii", url: "https://test", submitId: "invalid-header", headers: { "X-Invalid": "中文" } }, {
            savePending: async () => { saved++; }, onBeforePost: () => { beforePost++; }, onPostStarted: () => { started++; },
        })).rejects.toMatchObject({ kind: "rejected", status: 400 });
        expect([saved, beforePost, started, posts]).toEqual([0, 0, 0, 0]);
    } finally { globalThis.fetch = base; }
});

test("88-P1-1 真正fetch断网仍保留原submitId为uncertain，不误判本地拒绝", async () => {
    const base = globalThis.fetch; let saved = "", removed = 0, started = 0;
    globalThis.fetch = (async (url, options) => { new Request(new URL(String(url), "http://test"), options); throw new TypeError("network lost after sending"); }) as typeof fetch;
    try {
        await expect(createGenerationJob({ kind: "image", model: "ascii", url: "https://test", submitId: "network-original", body: { prompt: "cat" } }, {
            savePending: async (input) => { saved = input.submitId!; }, removePending: async () => { removed++; }, onPostStarted: () => { started++; },
        })).rejects.toMatchObject({ kind: "uncertain" });
        expect(saved).toBe("network-original"); expect(started).toBe(1); expect(removed).toBe(0);
    } finally { globalThis.fetch = base; }
});

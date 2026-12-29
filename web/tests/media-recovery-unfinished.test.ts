import { expect, test } from "bun:test";
import { GenerationSubmissionError, type GenerationJobView, type GenerationSubmitCheckResult } from "../src/services/api/generation-jobs";
import { createMediaGeneration, mediaFields, type MediaKind } from "../src/views/create/media-generation";
import type { GenerationLog, LogMediaResult } from "../src/types/image-generation";

function harness(kind: MediaKind) {
    const target = { kind, logId: "log", id: "item" };
    const job: GenerationJobView = {
        id: "job", status: "succeeded", kind, model: "m", stage: "done", resultKind: kind, result: {}, progress: 100,
        storageKeys: [{ storageKey: "key", bytes: 1, role: "primary", mimeType: "video/mp4" }],
        errorMessage: "", byok: false, createdAt: "", finishedAt: null,
    };
    if (kind === "file") job.storageKeys!.unshift({ storageKey: "archive", bytes: 1, role: "zip", mimeType: "application/zip" });
    const writes: LogMediaResult[] = [];
    const receipts: unknown[] = [];
    const cancelled: string[] = [];
    const checked: string[] = [];
    const log = { id: "log", items: [] } as GenerationLog;
    const item = () => log[mediaFields[kind]]![0];
    const store: Parameters<typeof createMediaGeneration>[0] = {
        read: () => log,
        put: (_, entry) => { log[mediaFields[kind]] = [entry]; },
        save: async () => { writes.push(structuredClone(item())); },
        mounted: () => true,
        handoff: (_, key, patch) => { receipts.push([key, patch.jobId]); },
    };
    const api = {
        waitGenerationJob: async (): Promise<GenerationJobView> => job,
        pollGenerationBySubmitId: async (key: string): Promise<GenerationSubmitCheckResult> => {
            checked.push(key);
            return { status: "found", job: { ...job, status: "running" } };
        },
        cancelGenerationJob: async (id: string): Promise<GenerationJobView> => {
            cancelled.push(id);
            return { ...job, status: "cancelled" };
        },
        removePendingGeneration: async () => {},
    };
    const reload = () => createMediaGeneration(store, api);
    const media = reload();
    const submission: Parameters<typeof media.start>[1] = {
        meta: { model: "m", submitId: "A" },
        prepare: async () => ({ prompt: "原提示", references: [], videoRefs: [], audioRefs: [], params: {} }),
        candidates: async () => ["first", "second"],
        request: async (_, __, options) => {
            await options.onBeforePost!();
            options.onPostStarted!();
            options.onSubmitted!(job);
            return { job };
        },
    };
    return { job, item, store, media, reload, submission, target, writes, receipts, api, checked, cancelled };
}

for (const kind of ["video", "audio", "file"] as const) {
    test(kind + " 查询异常保留任务号，刷新以服务端终态为准", async () => {
        const h = harness(kind);
        h.store.put(h.target, { id: "item", status: "pending", jobId: "job" });
        h.api.waitGenerationJob = async () => { throw new Error("断网"); };
        await h.media.resume(h.target);
        expect(h.item()).toMatchObject({ status: "pending", jobId: "job" });
        h.api.waitGenerationJob = async () => ({ ...h.job, status: "failed", errorMessage: "上游失败" });
        await h.media.resume(h.target, true);
        expect(h.item()).toMatchObject({ status: "failed", error: "上游失败" });
    });

    for (const stage of ["候选解析", "提交快照"]) {
        test(kind + " 在" + stage + "期间取消不会创建任务", async () => {
            const h = harness(kind);
            let posts = 0;
            h.submission.candidates = async () => {
                if (stage === "候选解析") h.media.cancel(h.target);
                return ["first", "second"];
            };
            h.store.save = async () => {
                if (stage === "提交快照" && h.item().submissionPhase === "submitting" && !h.item().cancelPending) h.media.cancel(h.target);
            };
            h.submission.request = async (_, __, opts) => {
                await opts.onBeforePost!();
                posts++;
                return { job: h.job };
            };
            await h.media.start(h.target, h.submission);
            expect(h.item()).toMatchObject({ status: "failed", error: "已取消生成" });
            // submitting 的本机中断回执需要原号直至失败日志保存确认；准备中取消仍清号。
            expect(h.item().meta?.submitId).toBe(stage === "提交快照" ? "A" : undefined);
            expect(h.item().submissionPhase).toBeUndefined();
            expect(posts).toBe(0);
            expect(h.checked).toEqual([]);
        });
    }

    for (const lost of [true, false]) {
        test(kind + " POST 时取消，" + (lost ? "丢回执用原号找回" : "迟到回执") + "只取消一次", async () => {
            const h = harness(kind);
            let cancellation: Promise<void> | undefined;
            h.submission.request = async (_, __, opts) => {
                await opts.onBeforePost!();
                opts.onPostStarted!();
                cancellation = h.media.cancel(h.target);
                if (lost) throw new GenerationSubmissionError("uncertain", "断网");
                opts.onSubmitted!(h.job);
                throw new Error("生成已取消");
            };
            await h.media.start(h.target, h.submission);
            await cancellation;
            expect(h.checked).toEqual(["A"]);
            expect(h.cancelled).toEqual(["job"]);
            expect(h.item()).toMatchObject({ status: "failed", jobId: "job", cancelPending: false, error: "已取消生成" });
        });
    }

    test(kind + " 候选 A 被拒，B 先存新号再 POST，丢回执刷新只查 B", async () => {
        const h = harness(kind);
        const posts: string[] = [];
        h.submission.request = async (model, _, opts) => {
            await opts.onBeforePost!();
            opts.onPostStarted!();
            posts.push(opts.submitId!);
            if (model === "first") throw new GenerationSubmissionError("rejected", "429", 429);
            throw new GenerationSubmissionError("uncertain", "断网");
        };
        const found = h.api.pollGenerationBySubmitId;
        h.api.pollGenerationBySubmitId = async () => ({ status: "timeout", canceled: false });
        await h.media.start(h.target, h.submission);
        expect(posts.length).toBe(2);
        expect(posts[1]).not.toBe("A");
        expect(h.writes.filter(x => x.submissionPhase === "submitting" && !x.error).map(x => x.meta?.submitId)).toEqual(posts);
        expect(h.item().status).toBe("pending");
        h.media.dispose();
        h.api.pollGenerationBySubmitId = found;
        await h.reload().resume(h.target);
        expect(h.checked).toEqual([posts[1]!]);
        expect(h.item()).toMatchObject({ status: "success", jobId: "job", storageKey: "key", url: "/go-api/storage/files/key" });
        if (kind === "file") expect(h.item()).toMatchObject({ zipStorageKey: "archive", zipUrl: "/go-api/storage/files/archive" });
    });

    test(kind + " 410 清除失效号，重试沿用本条输入、签发新号", async () => {
        const h = harness(kind);
        const request = h.submission.request;
        h.submission.request = async () => { throw new GenerationSubmissionError("expired", "过期", 410); };
        await h.media.start(h.target, h.submission);
        expect(h.item().meta?.submitId).toBeUndefined();
        h.submission.meta = { model: "new" };
        h.submission.prepare = async () => { throw new Error("不应读取新输入"); };
        h.submission.request = request;
        await h.media.start(h.target, h.submission);
        expect(h.item().status).toBe("success");
        expect(h.item().meta?.submitId).toBeTruthy();
        expect(h.item().meta?.submitId).not.toBe("A");
        expect(h.item().retryContext?.prompt).toBe("原提示");
    });

    test(kind + " 已受理后失败不换候选，旧页面卸载只交接回执", async () => {
        const h = harness(kind);
        const calls: string[] = [];
        h.submission.request = async (model, _, options) => {
            calls.push(model);
            await options.onBeforePost!();
            options.onPostStarted!();
            options.onSubmitted!(h.job);
            throw new Error("上游失败");
        };
        await h.media.start(h.target, h.submission);
        expect(calls).toEqual(["first"]);
        expect(h.item().status).toBe("failed");
        h.submission.meta = { model: "m", submitId: "next" };
        h.submission.request = async (_, __, options) => {
            await options.onBeforePost!();
            options.onPostStarted!();
            h.store.mounted = () => false;
            h.media.dispose();
            options.onSubmitted!(h.job);
            throw new Error("中断等待");
        };
        await h.media.start(h.target, h.submission);
        expect(h.receipts).toEqual([["next", "job"]]);
        expect(h.item().status).toBe("pending");
        expect(h.item().jobId).toBeUndefined();
    });
}

test("提交前日志保存失败：不发 POST，也不切换候选", async () => {
    const h = harness("video");
    const attempts: string[] = [];
    let posts = 0;
    h.store.save = async () => {
        if (h.item().submissionPhase === "submitting") throw new Error("保存失败");
    };
    h.submission.request = async (model, _, opts) => {
        attempts.push(model);
        await opts.onBeforePost!();
        posts++;
        return { job: h.job };
    };
    await h.media.start(h.target, h.submission);
    expect(posts).toBe(0);
    expect(attempts).toEqual(["first"]);
    expect(h.item()).toMatchObject({ status: "failed", error: "保存失败" });
});

test("取消返回异常时保留原任务，刷新后继续取消，成功先落库则保留结果", async () => {
    const h = harness("audio");
    h.store.put(h.target, { id: "item", status: "pending", jobId: "job", cancelPending: true });
    let attempts = 0;
    h.api.cancelGenerationJob = async () => {
        attempts++;
        if (attempts === 1) throw new Error("断网");
        return h.job;
    };
    const pending = h.media.resume(h.target);
    await Bun.sleep(10);
    expect(h.item()).toMatchObject({ jobId: "job", status: "pending", cancelPending: true });
    await h.media.start(h.target, h.submission);
    expect(h.item().jobId).toBe("job");
    await pending;
    expect(attempts).toBe(2);
    expect(h.item()).toMatchObject({ status: "success", cancelPending: false, storageKey: "key" });
});

test("切页交接回执与查号并发，查号超时不能盖掉已收到的 jobId", async () => {
    const h = harness("file");
    h.store.put(h.target, { id: "item", status: "pending", meta: { submitId: "A" }, submissionPhase: "submitting" });
    h.api.pollGenerationBySubmitId = async () => {
        h.store.put(h.target, { ...h.item(), jobId: "job", submissionPhase: undefined });
        return { status: "timeout", canceled: false };
    };
    await h.media.resume(h.target);
    expect(h.item()).toMatchObject({ status: "success", storageKey: "key", zipStorageKey: "archive" });
});

test("明确拒绝后更换模型重试使用新号；提交未确认不能再次创建", async () => {
    const h = harness("video");
    const ids: string[] = [];
    h.submission.request = async (_, __, opts) => {
        await opts.onBeforePost!();
        opts.onPostStarted!();
        ids.push(opts.submitId!);
        if (ids.length === 1) throw new GenerationSubmissionError("rejected", "点数不足", 402);
        throw new GenerationSubmissionError("uncertain", "断网");
    };
    await h.media.start(h.target, h.submission);
    expect(h.item().status).toBe("failed");
    h.api.pollGenerationBySubmitId = async () => ({ status: "timeout", canceled: false });
    h.submission.meta = { model: "other" };
    await h.media.start(h.target, h.submission);
    await h.media.start(h.target, h.submission);
    expect(h.item().status).toBe("pending");
    expect(ids).toHaveLength(2);
    expect(ids[1]).not.toBe(ids[0]);
});

function barrier() {
    let release!: () => void;
    const wait = new Promise<void>((resolve) => { release = resolve; });
    return { wait, release };
}

for (const kind of ["video", "audio", "file"] as const) {
    test(kind + " 取消立即解除准备锁，旧查询晚到不影响新提交", async () => {
        const h = harness(kind);
        const started = barrier(), blocked = barrier();
        const posts: string[] = [];
        const first = h.media.start(h.target, {
            ...h.submission,
            candidates: async () => { started.release(); await blocked.wait; return ["old"]; },
            request: async (model) => { posts.push(model); return { job: h.job }; },
        });
        await started.wait;
        h.media.cancel(h.target);
        // 必须先返回给页面释放按钮锁，不能等 blocked 解除。
        await first;
        expect(h.item().status).toBe("failed");
        await h.media.start(h.target, {
            ...h.submission, meta: { submitId: "new" },
            request: async (model, input, opts) => {
                posts.push(model);
                return h.submission.request(model, input, opts);
            },
        });
        blocked.release();
        await Bun.sleep(0);
        expect(posts).toEqual(["first"]);
        expect(h.item()).toMatchObject({ status: "success", meta: { submitId: "new" } });
    });

    for (const cancel of [true, false]) {
        test(kind + " POST 挂起时" + (cancel ? "取消" : "手动刷新") + "独立接管，迟到回执不覆盖终态", async () => {
            const h = harness(kind);
            const started = barrier(), response = barrier(), lookup = barrier();
            const found = h.api.pollGenerationBySubmitId;
            h.api.pollGenerationBySubmitId = async key => { await lookup.wait; return found(key); };
            let posts = 0, accepted = 0;
            const first = h.media.start(h.target, {
                ...h.submission, onAccepted: () => { accepted++; },
                request: async (_, __, opts) => {
                    await opts.onBeforePost!();
                    opts.onPostStarted!();
                    posts++;
                    started.release();
                    await response.wait;
                    opts.onSubmitted!(h.job);
                    return { job: h.job };
                },
            });
            await started.wait;
            const takeover = cancel ? h.media.cancel(h.target) : h.media.resume(h.target, true);
            await h.media.resume(h.target, true);
            lookup.release();
            await takeover;
            await first;
            expect(h.checked).toEqual(["A"]);
            expect(h.cancelled).toEqual(cancel ? ["job"] : []);
            expect(h.item().status).toBe(cancel ? "failed" : "success");
            const terminal = structuredClone(h.item());
            response.release();
            await Bun.sleep(0);
            expect(h.item()).toEqual(terminal);
            expect(accepted).toBe(0);
            expect(posts).toBe(1);
        });
    }
}

for (const kind of ["video", "audio", "file"] as const) {
    test(kind + " 刷新旁查期间首选 429，同档次选仍能成功，旧查询不能覆盖新结果", async () => {
        const h = harness(kind);
        const started = barrier(), release = barrier(), lookup = barrier();
        const posts: string[] = [];
        const request = h.submission.request;
        h.api.pollGenerationBySubmitId = async () => { await lookup.wait; return { status: "expired" }; };
        const first = h.media.start(h.target, {
            ...h.submission,
            request: async (model, input, opts) => {
                posts.push(model);
                if (model === "second") return request(model, input, opts);
                await opts.onBeforePost!();
                opts.onPostStarted!();
                started.release();
                await release.wait;
                throw new GenerationSubmissionError("rejected", "429", 429);
            },
        });
        await started.wait;
        const checking = h.media.resume(h.target, true);
        release.release();
        await first;
        lookup.release();
        await checking;
        expect(posts).toEqual(["first", "second"]);
        expect(h.item().status).toBe("success");
        expect(h.item().meta?.submitId).not.toBe("A");
        expect(h.cancelled).toEqual([]);
    });

    for (const first of ["lookup", "receipt"]) {
        test(kind + " 明确取消后切页，" + first + " 先返回也能在离页时完成取消，重进不重复取消", async () => {
            const h = harness(kind);
            const posted = barrier(), receipt = barrier(), lookup = barrier();
            h.store.userId = kind + first;
            const found = h.api.pollGenerationBySubmitId;
            h.api.pollGenerationBySubmitId = async key => { await lookup.wait; return found(key); };
            const running = h.media.start(h.target, {
                ...h.submission,
                request: async (_, __, opts) => {
                    await opts.onBeforePost!();
                    opts.onPostStarted!();
                    posted.release();
                    await receipt.wait;
                    opts.onSubmitted!({ ...h.job, status: "running" });
                    throw new Error("中断等待");
                },
            });
            await posted.wait;
            const stop = h.media.cancel(h.target);
            await running;
            const writes = h.writes.length;
            h.store.mounted = () => false;
            h.media.dispose();
            (first === "lookup" ? lookup : receipt).release();
            await Bun.sleep(0);
            expect(h.cancelled).toEqual(["job"]);
            lookup.release();
            receipt.release();
            await stop;
            await Bun.sleep(0);
            expect(h.writes.length).toBe(writes);
            expect(h.receipts).toEqual([["A", "job"]]);
            h.store.mounted = () => true;
            await h.reload().resume(h.target);
            expect(h.item()).toMatchObject({ status: "failed", error: "已取消生成", cancelPending: false });
            expect(h.cancelled).toEqual(["job"]);
        });
    }
}

test("换账号后不再执行上一账号挂起的取消", async () => {
    const h = harness("video");
    const gate = barrier();
    h.store.put(h.target, { id: "item", status: "pending", cancelPending: true, meta: { submitId: "A" }, submissionPhase: "submitting" });
    h.api.pollGenerationBySubmitId = async () => { await gate.wait; return { status: "found", job: { ...h.job, status: "running" } }; };
    const pending = h.media.resume(h.target);
    h.store.mounted = h.store.sameUser = () => false;
    h.media.dispose();
    gate.release();
    await pending;
    expect(h.cancelled).toEqual([]);
    expect(h.receipts).toEqual([]);
});

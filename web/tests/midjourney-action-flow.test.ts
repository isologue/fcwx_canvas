import { expect, test } from "bun:test";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

import { buildImageGenerationLog, canPollImageItem, compactImageLogTraces, effectiveImageCount, finalizeImageLog, generatedImageFromJobItem, imageJobExtraItems, PAGE_SWITCH_PAUSE_NOTICE, planInterruptedImageItem } from "../src/lib/image-generation-log";
import { withSystemPrompt } from "../src/lib/generation-prompt";
import { childSubmitId, createSubmitId } from "../src/lib/generation-submit";
import { midjourneyActionRetry, midjourneyResultMetaParts } from "../src/lib/midjourney-actions";
import { GenerationSubmissionError, generationJobItems, generationJobMidjourney, isGenerationUnfinishedError, isJobFinished, isSubmissionUncertain, type GenerationJobItem, type GenerationJobView } from "../src/services/api/generation-jobs";
import { resolveCanvasImagePlan } from "../src/lib/canvas/canvas-generation-plan";
import { resetInterruptedGeneration } from "../src/lib/canvas/canvas-generation-helpers";
import { imageMetadata, videoMetadata } from "../src/lib/canvas/canvas-node-factory";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";
import type { ImageGenerationLogItem } from "../src/types/image-generation";

/*
 * 第二轮外部复核暴露的是组件生命周期问题：
 * 隐藏数量仍生效、动作重试退化成普通生图、切页/超时/多图恢复/计费标识、画布连点与提交失败。
 * 这里按「从真实源码截取函数 + 注入最小依赖」的方式跑真实函数，不依赖行号，避免只测纯函数漏掉接线问题。
 */
const CREATE_PAGE = fileURLToPath(new URL("../src/views/create/index.tsx", import.meta.url));
const CANVAS_PAGE = fileURLToPath(new URL("../src/views/canvas/project.tsx", import.meta.url));
const QUERY_PAUSE_NOTICE = "暂时拿不到进度，任务可能仍在服务端执行，稍后会自动继续查询";

function sliceBetween(source: string, startMarker: string, endMarker: string) {
    const start = source.indexOf(startMarker);
    const end = source.indexOf(endMarker, start + startMarker.length);
    if (start < 0 || end < 0) throw new Error(`源码标记未找到：${startMarker} / ${endMarker}`);
    return source.slice(start, end);
}

function runInSandbox<T>(code: string, env: Record<string, unknown>, expose: string): T {
    const output = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText;
    const context = vm.createContext(env);
    return vm.runInContext(`${output}\n;(${expose});`, context, { filename: "midjourney-action-flow.vm.js" }) as T;
}

type JobExtras = { storageKeys?: GenerationJobItem[]; byok?: boolean; result?: unknown; status?: GenerationJobView["status"]; errorMessage?: string; midjourneyMode?: "relax" | "fast" };

function makeJob(id: string, extras: JobExtras = {}): GenerationJobView {
    return {
        id,
        kind: "image",
        model: "mj_imagine",
        status: extras.status ?? "succeeded",
        stage: "done",
        progress: 100,
        resultKind: "image",
        result: extras.result ?? { mj: { taskId: `up-${id}`, buttons: [{ customId: "MJ::JOB::upsample::1::x", label: "U1" }] } },
        storageKeys: extras.storageKeys ?? [{ storageKey: `key-${id}`, bytes: 1, mimeType: "image/png" }],
        errorMessage: extras.errorMessage ?? "",
        byok: extras.byok ?? false,
        ...(extras.midjourneyMode ? { midjourneyMode: extras.midjourneyMode } : {}),
        createdAt: "",
        finishedAt: null,
    };
}

function createHarness() {
    const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
    const code = [
        sliceBetween(page, "    const applyImageJobSuccess = (logId: string, itemId: string, job: GenerationJobView, durationMs: number) => {", "    /*\n     * 补转存"),
        // 从取消请求去重/统一取消入口开始截取，连同 runSlot / refreshImageItem / retryImageItem / executeMjAction / runMjAction 一起跑真实实现。
        sliceBetween(page, "    // 取消请求去重：同一个 job 同时只允许一个取消请求；结果统一按服务端终态落地。", "    const generate = async (overrideText?: string) => {"),
        sliceBetween(page, "    const generate = async (overrideText?: string) => {", "    const submit = () => {"),
        sliceBetween(page, "    const stop = () => {", "\n    /*\n     * Agent 入口"),
        sliceBetween(page, "    const confirmMaskEdit = async (payload: CanvasImageMaskEditPayload) => {", "    /** 视频模式：提交后端任务 → 等待结果；扣点、轮询、转存与结算都由服务端完成。 */"),
    ].join("\n");

    let seq = 0;
    let jobSeq = 0;
    let activeUserModel: { id: string; name: string; creditCost: number; billingMode: string; priceTiers?: Record<string, number> } | undefined = { id: "mj", name: "MJ", creditCost: 1, billingMode: "per_call", priceTiers: { "1K|medium": 1, "2K|high": 5 } };
    let jobByok = false;
    let jobMode: "relax" | "fast" | undefined = undefined;
    let actionError: Error | null = null;
    let actionRejectBeforeSubmit: Error | null = null;
    let pendingAction = false;
    let refreshJob: GenerationJobView | null = null;
    // 默认候选协议；测试里可切换为 openai 验证普通协议仍按数量创建。
    let candidateFormat: string | undefined = "midjourney_ii";
    let cancelResult: GenerationJobView | null = null;
    let cancelError: Error | null = null;
    const actionCalls: Array<{ taskId: string; customId: string; model: string }> = [];
    const imageCalls: Array<{ model: string; text: string; mjSpeed?: string; submitId?: string }> = [];
    const messages: string[] = [];
    const cancelCalls: string[] = [];
    const logsRef = { current: [] as Array<{ id: string; prompt: string; items: ImageGenerationLogItem[] } & Record<string, unknown>> };
    const itemAbortsRef = { current: new Map<string, AbortController>() };
    const itemCanceledRef = { current: new Set<string>() };
    const explicitStopRef = { current: false };
    const unmountingRef = { current: false };
    const mjActionBusyRef = { current: new Set<string>() };
    const abortRef = { current: null as AbortController | null };
    const submitLockRef = { current: false };
    const requestedSubmitIdRef = { current: null as string | null };
    const lastSlotUncertainRef = { current: false };
    const activeImageRunsRef = { current: 0 };
    const lastSlotSubmittedRef = { current: false };
    const lastSlotErrorRef = { current: "" };
    const lastSlotNonRetryableRef = { current: false };
    const candidateModels = ["cand1::mj", "cand2::mj"];
    const patchLog = (logId: string, updater: (log: (typeof logsRef.current)[number]) => (typeof logsRef.current)[number]) => {
        logsRef.current = logsRef.current.map((log) => (log.id === logId ? updater(log) : log));
    };
    const patchItem = (logId: string, itemId: string, patch: Partial<ImageGenerationLogItem>) => {
        patchLog(logId, (log) => ({ ...log, items: log.items.map((item) => (item.id === itemId ? { ...item, ...patch } : item)) }));
    };
    const itemController = (key: string) => {
        const controller = new AbortController();
        itemAbortsRef.current.set(key, controller);
        return controller;
    };
    const releaseItemController = (key: string) => {
        itemAbortsRef.current.delete(key);
    };
    const cancelItems = (keys: string[]) => keys.forEach((key) => itemAbortsRef.current.get(key)?.abort());

    const requestImageJob = async (config: { model?: string; mjSpeed?: string }, text: string, _refs: unknown, _mask: unknown, options?: { onSubmitted?: (job: GenerationJobView) => void; submitId?: string }) => {
        imageCalls.push({ model: String(config.model), text, mjSpeed: config.mjSpeed, submitId: options?.submitId });
        const job = makeJob(`img-${++jobSeq}`, { midjourneyMode: jobMode });
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys ?? [] };
    };
    const requestMidjourneyActionJob = async (config: { model?: string }, taskId: string, customId: string, options?: { signal?: AbortSignal; onSubmitted?: (job: GenerationJobView) => void }) => {
        actionCalls.push({ taskId, customId, model: String(config.model) });
        if (actionRejectBeforeSubmit) throw actionRejectBeforeSubmit;
        const job = makeJob(`act-${++jobSeq}`, { byok: jobByok });
        options?.onSubmitted?.(job);
        if (pendingAction) {
            await new Promise<never>((_, reject) => {
                options?.signal?.addEventListener("abort", () => reject(new Error("已取消生成")), { once: true });
            });
        }
        if (actionError) throw actionError;
        return { job, items: job.storageKeys ?? [] };
    };

    const env: Record<string, unknown> = {
        console,
        AbortController,
        Error,
        Date,
        setTimeout,
        clearTimeout,
        Promise,
        Math,
        JSON,
        Set,
        Map,
        URL,
        encodeURIComponent,
        // 真实纯函数 / 真实任务工具
        buildImageGenerationLog,
        canPollImageItem,
        compactImageLogTraces,
        effectiveImageCount,
        finalizeImageLog,
        generatedImageFromJobItem,
        imageJobExtraItems,
        PAGE_SWITCH_PAUSE_NOTICE,
        planInterruptedImageItem,
        generationJobMidjourney,
        withSystemPrompt,
        isGenerationUnfinishedError,
        // 组件状态与依赖
        QUERY_PAUSE_NOTICE,
        configLoaded: true,
        logs: [],
        mode: "image",
        prompt: "a cat --hd",
        references: [],
        effectiveConfig: { imageModel: "um:mj", model: "um:mj", count: "4", quality: "medium", resolution: "1K", baseUrl: "https://example.test" },
        effectiveCount: 1,
        count: 4,
        model: "um:mj",
        activeLogId: null as string | null,
        maskItem: null as unknown,
        setMaskItem: () => undefined,
        openConfigDialog: () => undefined,
        logsRef,
        itemAbortsRef,
        itemCanceledRef,
        explicitStopRef,
        unmountingRef,
        videosRef: { current: [] as unknown[] },
        filesRef: { current: [] as unknown[] },
        audiosRef: { current: [] as unknown[] },
        abortRef,
        submitLockRef,
        requestedSubmitIdRef,
        lastSlotUncertainRef,
        activeImageRunsRef,
        mjActionBusyRef,
        lastSlotSubmittedRef,
        lastSlotErrorRef,
        lastSlotNonRetryableRef,
        // 生成切片中的未确认提交门禁：默认无未确认条目，具体门禁行为由真实页面状态测试/类型检查覆盖。
        hasUnresolvedSubmission: false,
        IMAGE_CANCEL_RETRY_DELAYS_MS: [1_000, 2_000, 4_000, 8_000],
        patchLog,
        patchItem,
        persistLog: () => undefined,
        itemController,
        releaseItemController,
        cancelItems,
        isNonRetryableGenerationError: (error: unknown) => error instanceof Error && /点数不足|内容拒绝/.test(error.message),
        shortGenerationError: (text: string) => text,
        activeUserModel,
        userModelGroups: [],
        findUserModel: () => activeUserModel,
        userModelGate: () => null,
        isUserModelValue: (value: string) => value.startsWith("um:"),
        userModelIdOf: (value: string) => value.replace(/^um:/, ""),
        resolveUserModelCandidates: async () => candidateModels.map((modelId) => ({ modelId, channelId: "c", modelName: "mj", apiFormat: candidateFormat })),
        modelReady: () => true,
        referenceImagesError: async () => null,
        logStore: { setItem: () => undefined },
        setLogState: (next: typeof logsRef.current) => {
            logsRef.current = next;
        },
        setActiveLogId: () => undefined,
        setRunning: () => undefined,
        imageRecoveryTick: 0,
        setImageRecoveryTick: (updater: number | ((value: number) => number)) => {
            const current = Number(env.imageRecoveryTick || 0);
            env.imageRecoveryTick = typeof updater === "function" ? updater(current) : updater;
        },
        patchVideoById: () => undefined,
        patchFileById: () => undefined,
        patchAudioById: () => undefined,
        cancelRecoveredMediaJob: async () => undefined,
        setSubmissionState: (next: unknown) => {
            env.submissionState = next;
        },
        message: { warning: (text: string) => messages.push(text), error: (text: string) => messages.push(text) },
        nanoid: () => `n${++seq}`,
        requestImageJob,
        requestMidjourneyActionJob,
        createSubmitId,
        childSubmitId,
        isSubmissionUncertain,
        GenerationSubmissionError,
        getGenerationJobBySubmitId: async () => null,
        waitGenerationJob: async () => {
            if (!refreshJob) throw new Error("refreshJob not set");
            return refreshJob;
        },
        cancelGenerationJob: async (jobId: string) => {
            cancelCalls.push(jobId);
            if (cancelError) throw cancelError;
            if (cancelResult) return cancelResult;
            return { ...makeJob(`canceled-${jobId}`, { storageKeys: [] }), status: "cancelled", result: null };
        },
        generationJobFailure: (job: GenerationJobView) => job.errorMessage || "生成失败",
        generationJobItems: (job: GenerationJobView) => job.storageKeys || [],
        useRef: (value: unknown) => ({ current: value }),
        useEffect: () => undefined,
        useCallback: (fn: unknown) => fn,
        useMemo: (fn: () => unknown) => fn(),
    };

    const api = runInSandbox<{
        runMjAction: (logId: string, source: ImageGenerationLogItem, button: { customId: string; label: string }) => Promise<void>;
        retryImageItem: (logId: string, itemId: string) => Promise<void>;
        refreshImageItem: (logId: string, itemId: string) => Promise<void>;
        cancelImageItem: (logId: string, itemId: string) => void;
        confirmMaskEdit: (payload: { prompt: string; maskDataUrl: string }) => Promise<void>;
        generate: (text?: string) => Promise<void>;
        stop: () => void;
    }>(code, env, "{ runMjAction, retryImageItem, refreshImageItem, cancelImageItem, confirmMaskEdit, generate, stop }");

    const setLog = (items: ImageGenerationLogItem[], prompt = "a cat --hd") => {
        logsRef.current = [{ id: "log", prompt, items }];
        env.activeLogId = "log";
    };
    return {
        api,
        env,
        logsRef,
        itemAbortsRef,
        messages,
        actionCalls,
        imageCalls,
        cancelCalls,
        setLog,
        setJobByok: (value: boolean) => {
            jobByok = value;
        },
        setJobMode: (value: "relax" | "fast" | undefined) => {
            jobMode = value;
        },
        setActionError: (error: Error | null) => {
            actionError = error;
        },
        setActionRejectBeforeSubmit: (error: Error | null) => {
            actionRejectBeforeSubmit = error;
        },
        setPendingAction: (value: boolean) => {
            pendingAction = value;
        },
        setRefreshJob: (job: GenerationJobView | null) => {
            refreshJob = job;
        },
        setCandidateFormat: (value: string | undefined) => {
            candidateFormat = value;
        },
        setCancelResult: (job: GenerationJobView | null) => {
            cancelResult = job;
        },
        setCancelError: (error: Error | null) => {
            cancelError = error;
        },
        setActiveUserModel: (value: typeof activeUserModel) => {
            activeUserModel = value;
            env.activeUserModel = value;
        },
        source: (byok = true): ImageGenerationLogItem => ({ id: "source", status: "success", mj: { taskId: "A", buttons: [{ customId: "MJ::JOB::upsample::1::abc", label: "U1" }] }, requestMeta: { byok } }),
        button: { customId: "MJ::JOB::upsample::1::abc", label: "U1" },
    };
}

/** 等提交已经发生（onSubmitted 后挂起在等待里）再继续。 */
async function waitFor(predicate: () => boolean) {
    for (let i = 0; i < 100; i += 1) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 1));
    }
    throw new Error("等待条件超时");
}

test("Midjourney II 隐藏数量不生效：count=4 时只提交一个任务，日志记录与首条一致", async () => {
    const h = createHarness();
    h.setLog([]);
    h.env.effectiveConfig = { ...(h.env.effectiveConfig as object), count: "4", imageModel: "um:mj", apiFormat: "midjourney_ii" };
    h.env.effectiveCount = effectiveImageCount("midjourney_ii", 4);
    await h.api.generate("a cat --hd");
    expect(h.imageCalls).toHaveLength(1);
    expect(h.logsRef.current[0].items).toHaveLength(1);
    expect(h.logsRef.current[0].config).toMatchObject({ count: "1" });
});

test("普通协议仍按用户设置的数量创建任务", async () => {
    const h = createHarness();
    h.setLog([]);
    h.setCandidateFormat("openai");
    h.env.effectiveConfig = { ...(h.env.effectiveConfig as object), count: "4", imageModel: "um:mj", apiFormat: "openai" };
    h.env.effectiveCount = effectiveImageCount("openai", 4);
    await h.api.generate("a cat");
    expect(h.imageCalls).toHaveLength(4);
    expect(h.logsRef.current[0].items).toHaveLength(4);
});

test("Midjourney 结果记录最终提示词：元信息按 --ar/--hd 显示，不再沿用通用 2K/1:1/高", async () => {
    const h = createHarness();
    h.setLog([]);
    h.setCandidateFormat("midjourney_native");
    h.env.effectiveConfig = {
        ...(h.env.effectiveConfig as object),
        imageModel: "um:mj",
        apiFormat: "midjourney_native",
        count: "4",
        quality: "high",
        resolution: "2K",
        size: "1:1",
        systemPrompt: "--hd",
    };
    h.env.effectiveCount = effectiveImageCount("midjourney_native", 4);
    await h.api.generate("a cat --ar 9:16");
    const meta = h.logsRef.current[0].items[0].requestMeta;
    expect(meta?.midjourney).toBe(true);
    // 系统提示词会拼进最终请求，展示参数也要按同一份文本解析。
    expect(meta?.prompt).toBe("--hd\n\na cat --ar 9:16");
    expect(midjourneyResultMetaParts({ model: meta?.model, prompt: meta?.prompt, byok: meta?.byok })).toEqual(["MJ", "9:16", "HD"]);
});

test("MJ 多图任务落地：4 张单图各自记录序号，四宫格只作为原图保存、不混进分图", async () => {
    const h = createHarness();
    h.setLog([{ id: "main", status: "waiting", jobId: "job-multi", taskCreatedAt: Date.now() }]);
    const image = (storageKey: string, index: number) => ({ storageKey, bytes: index, mimeType: "image/png", width: 100, height: 100 });
    h.setRefreshJob(
        makeJob("job-multi", {
            storageKeys: [image("a", 1), image("b", 2), image("c", 3), image("d", 4), { ...image("grid", 5), role: "grid" }],
            result: {
                mj: {
                    taskId: "task-multi",
                    buttons: [
                        { customId: "MJ::JOB::upsample::1::x", label: "U1", operation: "upsample" },
                        { customId: "MJ::JOB::upsample::2::x", label: "U2", operation: "upsample" },
                        { customId: "MJ::JOB::variation::1::x", label: "V1", operation: "variation" },
                        { customId: "MJ::JOB::variation::2::x", label: "V2", operation: "variation" },
                        { customId: "MJ::JOB::reroll::0::x", label: "重新生成", operation: "reroll" },
                    ],
                },
            },
        }),
    );
    await h.api.refreshImageItem("log", "main");
    const items = h.logsRef.current[0].items;
    expect(items.map((item) => item.image?.storageKey)).toEqual(["a", "b", "c", "d"]);
    expect(items.map((item) => item.mjSlot)).toEqual([1, 2, 3, 4]);
    expect(items.map((item) => item.mjTotal)).toEqual([4, 4, 4, 4]);
    expect(items.every((item) => item.mj?.taskId === "task-multi" && item.mj.buttons.length === 5)).toBe(true);
    // 四宫格挂在主条目上供切换展示，不占分图条目，也不参与 U1–U4 序号。
    expect(items[0].mjGrid?.storageKey).toBe("grid");
    expect(items[1].mjGrid).toBeUndefined();
});

test("用户模型协议尚未加载完成时提交：按候选返回的真实协议重算数量，MJ II 只提交 1 个任务", async () => {
    const h = createHarness();
    h.setLog([]);
    // 模拟协议缓存未命中：渲染期的 effectiveCount 仍按旧协议算成 4，候选接口稍后才返回 midjourney_ii。
    h.setCandidateFormat("midjourney_ii");
    h.env.effectiveConfig = { ...(h.env.effectiveConfig as object), count: "4", imageModel: "um:mj", apiFormat: "openai" };
    h.env.effectiveCount = effectiveImageCount("openai", 4);
    expect(h.env.effectiveCount).toBe(4);
    await h.api.generate("a cat --hd");
    expect(h.imageCalls).toHaveLength(1);
    expect(h.logsRef.current[0].items).toHaveLength(1);
    expect(h.logsRef.current[0].config).toMatchObject({ count: "1" });
});

test("MJ 动作失败后重试：按原 taskId/customId 重新提交动作，不会变成普通生图，也不重试候选", async () => {
    const h = createHarness();
    h.setLog([h.source()]);
    h.setActionError(new Error("上游暂时不可用"));
    await h.api.runMjAction("log", h.source(), h.button);
    const actionItem = h.logsRef.current[0].items[1];
    expect(actionItem.status).toBe("failed");
    expect(actionItem.error).toBe("上游暂时不可用");
    expect(actionItem.mjAction).toEqual({ taskId: "A", customId: "MJ::JOB::upsample::1::abc", label: "U1" });
    // 候选 2 个，但服务端回源到源任务渠道，提交失败只尝试一次并保留真实错误。
    expect(h.actionCalls).toHaveLength(1);
    expect(h.imageCalls).toHaveLength(0);

    h.setActionError(null);
    await h.api.retryImageItem("log", actionItem.id);
    expect(h.actionCalls).toHaveLength(2);
    expect(h.actionCalls[1]).toMatchObject({ taskId: "A", customId: "MJ::JOB::upsample::1::abc" });
    expect(h.imageCalls).toHaveLength(0);
    const retried = h.logsRef.current[0].items[1];
    expect(retried.status).toBe("success");
    expect(retried.image?.storageKey).toBeTruthy();
    expect(retried.mj?.buttons?.length).toBeGreaterThan(0);
    expect(retried.mjAction).toEqual({ taskId: "A", customId: "MJ::JOB::upsample::1::abc", label: "U1" });
});

test("MJ 动作等待超时不再判失败：保留 jobId 与可恢复等待状态", async () => {
    const h = createHarness();
    h.setLog([h.source()]);
    h.setActionError(new Error("GENERATION_WAIT_EXPIRED:等待生成结果超时，任务可能仍在服务端执行，请稍后重试"));
    await h.api.runMjAction("log", h.source(), h.button);
    const item = h.logsRef.current[0].items[1];
    expect(item.status).toBe("waiting");
    expect(item.jobId).toBeTruthy();
    expect(item.error).toBeUndefined();
    expect(item.notice).toBe(QUERY_PAUSE_NOTICE);
    expect(canPollImageItem(item)).toBe(true);
});

test("MJ 动作成功：多图全部落地，byok 以本次任务为准（不继承源图片）", async () => {
    const h = createHarness();
    h.setLog([h.source(true)]);
    h.setJobByok(false);
    // 通过替换 storageKeys 模拟多图：makeJob 默认 1 张，这里给动作任务额外加一张。
    const jobMulti = makeJob("multi", { storageKeys: [{ storageKey: "a", bytes: 1, mimeType: "image/png" }, { storageKey: "b", bytes: 1, mimeType: "image/png" }], byok: false });
    h.env.requestMidjourneyActionJob = async (_config: unknown, taskId: string, customId: string, options?: { onSubmitted?: (job: GenerationJobView) => void }) => {
        options?.onSubmitted?.(jobMulti);
        return { job: jobMulti, items: jobMulti.storageKeys ?? [] };
    };
    await h.api.runMjAction("log", h.source(true), h.button);
    const items = h.logsRef.current[0].items;
    expect(items.slice(1).map((item) => item.image?.storageKey)).toEqual(["a", "b"]);
    expect(items[1].requestMeta?.byok).toBe(false);
});

test("切页等待中的动作在刷新恢复时补齐多张结果，并按 storageKey 去重", async () => {
    const h = createHarness();
    const waiting: ImageGenerationLogItem = { id: "resumed", status: "waiting", jobId: "job-resumed", requestMeta: { byok: true }, mjAction: { taskId: "A", customId: "MJ::JOB::upsample::1::abc", label: "U1" } };
    h.setLog([h.source(), waiting]);
    h.setRefreshJob(makeJob("resumed", { storageKeys: [{ storageKey: "a", bytes: 1, mimeType: "image/png" }, { storageKey: "b", bytes: 1, mimeType: "image/png" }], byok: false }));
    await h.api.refreshImageItem("log", "resumed");
    let items = h.logsRef.current[0].items;
    expect(items.slice(1).map((item) => item.image?.storageKey)).toEqual(["a", "b"]);
    expect(items[1].requestMeta?.byok).toBe(false);
    // 再次刷新（比如恢复流程重复触发）不能追加重复图片
    h.setRefreshJob(makeJob("resumed", { storageKeys: [{ storageKey: "a", bytes: 1, mimeType: "image/png" }, { storageKey: "b", bytes: 1, mimeType: "image/png" }], byok: false }));
    await h.api.refreshImageItem("log", "resumed");
    items = h.logsRef.current[0].items;
    expect(items.slice(1).map((item) => item.image?.storageKey)).toEqual(["a", "b"]);
});

test("切页中断只停本地等待，不取消后台动作任务；取消单条才取消", async () => {
    const h = createHarness();
    h.setLog([h.source()]);
    h.setPendingAction(true);
    const running = h.api.runMjAction("log", h.source(), h.button);
    await waitFor(() => h.logsRef.current[0].items.length === 2 && Boolean(h.logsRef.current[0].items[1].jobId));
    const itemId = h.logsRef.current[0].items[1].id;
    for (const controller of h.itemAbortsRef.current.values()) controller.abort();
    await running;
    let item = h.logsRef.current[0].items[1];
    expect(h.cancelCalls).toEqual([]);
    expect(item.status).toBe("waiting");
    expect(item.jobId).toBeTruthy();
    expect(item.notice).toBe(PAGE_SWITCH_PAUSE_NOTICE);

    // 取消单条：取消后台任务并落失败
    const h2 = createHarness();
    h2.setLog([h2.source()]);
    h2.setPendingAction(true);
    const running2 = h2.api.runMjAction("log", h2.source(), h2.button);
    await waitFor(() => h2.logsRef.current[0].items.length === 2 && Boolean(h2.logsRef.current[0].items[1].jobId));
    const secondId = h2.logsRef.current[0].items[1].id;
    h2.api.cancelImageItem("log", secondId);
    await running2;
    item = h2.logsRef.current[0].items[1];
    expect(item.status).toBe("failed");
    expect(item.error).toBe("已取消生成");
    // 只允许发一次取消请求；取消请求由中断分支统一发送，UI 入口不再重复发送。
    expect(h2.cancelCalls).toHaveLength(1);
});

test("取消接口返回 succeeded：按服务端终态展示结果，不能误标已取消", async () => {
    const h = createHarness();
    h.setLog([h.source()]);
    h.setPendingAction(true);
    const running = h.api.runMjAction("log", h.source(), h.button);
    await waitFor(() => h.logsRef.current[0].items.length === 2 && Boolean(h.logsRef.current[0].items[1].jobId));
    const itemId = h.logsRef.current[0].items[1].id;
    h.setCancelResult(makeJob("canceled-but-done", { storageKeys: [{ storageKey: "done", bytes: 1, mimeType: "image/png" }], byok: false }));
    h.api.cancelImageItem("log", itemId);
    await running;
    const item = h.logsRef.current[0].items[1];
    expect(h.cancelCalls).toHaveLength(1);
    expect(item.status).toBe("success");
    expect(item.image?.storageKey).toBe("done");
    expect(item.mj?.buttons?.length).toBeGreaterThan(0);
});

test("取消接口返回 failed：展示真实失败原因；返回 cancelled 才显示已取消", async () => {
    const h = createHarness();
    h.setLog([h.source()]);
    h.setPendingAction(true);
    const running = h.api.runMjAction("log", h.source(), h.button);
    await waitFor(() => h.logsRef.current[0].items.length === 2 && Boolean(h.logsRef.current[0].items[1].jobId));
    const itemId = h.logsRef.current[0].items[1].id;
    h.setCancelResult({ ...makeJob("declined", { storageKeys: [], status: "failed", errorMessage: "上游失败" }), result: null });
    h.api.cancelImageItem("log", itemId);
    await running;
    const item = h.logsRef.current[0].items[1];
    expect(h.cancelCalls).toHaveLength(1);
    expect(item.status).toBe("failed");
    expect(item.error).toBe("上游失败");
});

test("取消请求异常：保留 jobId 允许恢复查询，不直接判失败", async () => {
    const h = createHarness();
    h.setLog([h.source()]);
    h.setPendingAction(true);
    const running = h.api.runMjAction("log", h.source(), h.button);
    await waitFor(() => h.logsRef.current[0].items.length === 2 && Boolean(h.logsRef.current[0].items[1].jobId));
    const itemId = h.logsRef.current[0].items[1].id;
    h.setCancelError(new Error("network down"));
    h.api.cancelImageItem("log", itemId);
    await running;
    const item = h.logsRef.current[0].items[1];
    expect(h.cancelCalls).toHaveLength(1);
    expect(item.status).toBe("waiting");
    expect(item.jobId).toBeTruthy();
    expect(item.notice).toBe(QUERY_PAUSE_NOTICE);
    expect(canPollImageItem(item)).toBe(true);
});

test("刷新后历史里已有同源未完成动作：再次点击动作会被阻止，不会并发建第二个任务", async () => {
    const h = createHarness();
    const resumed: ImageGenerationLogItem = { id: "resumed-action", status: "waiting", jobId: "ongoing-job", mjAction: { taskId: "A", customId: "MJ::JOB::upsample::1::abc", label: "U1" } };
    h.setLog([h.source(), resumed]);
    // 模拟刷新后组件内存锁丢失（mjActionBusyRef 为空），只能靠记录里的未完成动作拦截。
    h.env.mjActionBusyRef = { current: new Set<string>() };
    await h.api.runMjAction("log", h.source(), h.button);
    expect(h.actionCalls).toHaveLength(0);
    expect(h.logsRef.current[0].items).toHaveLength(2);
    expect(h.messages.some((text) => text.includes("上一个动作还在执行中"))).toBe(true);
});

test("REQUIRES_REVIEW 待确认的任务不会被重试成新任务", async () => {
    const h = createHarness();
    const pending: ImageGenerationLogItem = {
        id: "review-item",
        status: "failed",
        mjAction: { taskId: "A", customId: "MJ::JOB::upsample::1::abc", label: "U1" },
        error: "任务结果待确认（REQUIRES_REVIEW）：请保留任务号并联系管理员核对，不要重复提交",
    };
    h.setLog([h.source(), pending]);
    await h.api.retryImageItem("log", "review-item");
    expect(h.actionCalls).toHaveLength(0);
    expect(h.imageCalls).toHaveLength(0);
    expect(h.messages.some((text) => text.includes("不要重复提交"))).toBe(true);
});

test("画布同一节点并发点击 U1：只提交一条动作任务", async () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "node", metadata: { status: "success", mj: { taskId: "A", buttons: [] }, content: "old.png" } }];
    h.setHandler(async (options) => {
        await new Promise((resolve) => setTimeout(resolve, 10));
        const job = makeJob("canvas-1");
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys ?? [] };
    });
    await Promise.all([h.api.handleMjAction(h.nodesRef.current[0], h.button), h.api.handleMjAction(h.nodesRef.current[0], h.button)]);
    expect(h.actionCalls).toHaveLength(1);
    expect(h.warnings.some((text) => text.includes("任务在进行中"))).toBe(true);
    expect(h.requests.current.size).toBe(0);
    expect(h.locks.current.size).toBe(0);
    expect(h.nodesRef.current[0].metadata.status).toBe("success");
});

test("画布动作提交阶段被拒（如点数不足）：节点恢复原状态，不卡在 loading，保留原图与 MJ 按钮", async () => {
    const h = canvasHarness();
    const original = { status: "success", mj: { taskId: "A", buttons: [{ customId: "MJ::JOB::upsample::1::abc", label: "U1" }] }, content: "old.png" };
    h.nodesRef.current = [{ id: "node", metadata: { ...original } }];
    h.setHandler(async () => {
        throw new Error("点数不足");
    });
    await h.api.handleMjAction(h.nodesRef.current[0], h.button);
    const node = h.nodesRef.current[0];
    expect(h.errors).toContain("点数不足");
    expect(node.metadata.status).toBe("success");
    expect(node.metadata.content).toBe("old.png");
    expect(node.metadata.mj).toEqual(original.mj);
    expect(node.metadata.generationTask).toBeUndefined();
    expect(h.requests.current.size).toBe(0);
    expect(h.locks.current.size).toBe(0);
});

test("画布动作提交中点击停止（jobId 迟到）：补发取消且不把任务写回节点", async () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "node", metadata: { status: "success", mj: { taskId: "A", buttons: [] }, content: "old.png" } }];
    let release: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
        release = resolve;
    });
    const lateJob = makeJob("late-job");
    h.setHandler(
        (options) =>
            new Promise((resolve, reject) => {
                void gate.then(() => {
                    options?.onSubmitted?.(lateJob);
                    if (options?.signal?.aborted) reject(new Error("已取消生成"));
                    else resolve({ job: lateJob, items: lateJob.storageKeys ?? [] });
                });
            }),
    );
    const running = h.api.handleMjAction(h.nodesRef.current[0], h.button);
    await waitFor(() => h.actionCalls.length === 1 && h.requests.current.size === 1);
    h.api.stopGenerationByRunningId("node");
    expect(h.nodesRef.current[0].metadata.status).toBe("idle");
    expect(h.nodesRef.current[0].metadata.generationTask).toBeUndefined();
    release();
    await running;
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(h.cancelCalls).toEqual(["late-job"]);
    expect(h.nodesRef.current[0].metadata.generationTask).toBeUndefined();
    expect(h.nodesRef.current[0].metadata.status).toBe("idle");
    expect(h.nodesRef.current[0].metadata.content).toBe("old.png");
    expect(h.requests.current.size).toBe(0);
    expect(h.locks.current.size).toBe(0);
});

test("画布动作进行中点击停止且取消接口返回 succeeded：恢复生成结果，不丢图", async () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "node", metadata: { status: "success", mj: { taskId: "A", buttons: [] }, content: "old.png" } }];
    const runningJob = makeJob("running-job");
    h.setHandler(
        (options) =>
            new Promise((_resolve, reject) => {
                options?.onSubmitted?.(runningJob);
                options?.signal?.addEventListener("abort", () => reject(new Error("已取消生成")), { once: true });
            }),
    );
    h.setCancelResult(makeJob("running-job", { storageKeys: [{ storageKey: "fresh", bytes: 1, mimeType: "image/png" }] }));
    const running = h.api.handleMjAction(h.nodesRef.current[0], h.button);
    await waitFor(() => Boolean(h.nodesRef.current[0].metadata.generationTask));
    h.api.stopGenerationByRunningId("node");
    await running;
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.cancelCalls).toEqual(["running-job"]);
    expect(h.nodesRef.current[0].metadata.status).toBe("success");
    expect(h.nodesRef.current[0].metadata.generationTask).toBeUndefined();
    expect(h.nodesRef.current[0].metadata.content).toBe("fresh");
    expect(h.requests.current.size).toBe(0);
    expect(h.locks.current.size).toBe(0);
});

test("画布动作失败后保留动作来源：重试按原动作重新提交，成功后清掉来源", async () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "node", metadata: { status: "success", mj: { taskId: "A", buttons: [] }, content: "old.png" } }];
    h.setHandler(async (options) => {
        const job = makeJob("failed-action");
        options?.onSubmitted?.(job);
        throw new Error("上游失败");
    });
    await h.api.handleMjAction(h.nodesRef.current[0], h.button);
    const failed = h.nodesRef.current[0];
    expect(failed.metadata.status).toBe("error");
    expect(failed.metadata.mjAction).toEqual({ taskId: "A", customId: h.button.customId, label: "U1" });
    // handleRetryNode 据此路由到原动作；普通生图不会发生（imageCalls 不在此 harness 内）。
    const retryAction = midjourneyActionRetry(failed.metadata);
    expect(retryAction).toEqual({ taskId: "A", customId: h.button.customId, label: "U1" });

    h.setHandler(async (options) => {
        const job = makeJob("retried-action");
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys ?? [] };
    });
    await h.api.handleMjAction(h.nodesRef.current[0], { customId: retryAction!.customId, label: retryAction!.label });
    expect(h.actionCalls).toHaveLength(2);
    expect(h.actionCalls[1]).toMatchObject({ taskId: "A", customId: h.button.customId });
    expect(h.nodesRef.current[0].metadata.status).toBe("success");
    expect(h.nodesRef.current[0].metadata.mjAction).toBeUndefined();
});

test("旧动作的取消和手动刷新先后迟到：不能覆盖同一节点上后来成功的动作结果", async () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "node", metadata: { status: "success", mj: { taskId: "A", buttons: [] }, content: "old.png" } }];
    const jobA = makeJob("job-a");
    h.setHandler(
        (options) =>
            new Promise((_resolve, reject) => {
                options?.onSubmitted?.(jobA);
                options?.signal?.addEventListener("abort", () => reject(new Error("已取消生成")), { once: true });
            }),
    );
    let resolveCancel: (job: GenerationJobView) => void = () => undefined;
    h.env.cancelGenerationJob = (jobId: string) => {
        h.cancelCalls.push(jobId);
        return new Promise((resolve) => {
            resolveCancel = resolve;
        });
    };
    const runningA = h.api.handleMjAction(h.nodesRef.current[0], h.button);
    await waitFor(() => h.nodesRef.current[0]?.metadata.generationTask?.id === "job-a");
    const refresh = Promise.withResolvers<GenerationJobView>();
    h.env.readGenerationJob = () => refresh.promise;
    const pending = h.api.pollCanvasGenerationTask("node", true);
    h.api.stopGenerationByRunningId("node");
    await runningA;

    // 同一节点继续做 V2，任务 B 成功落地新图。
    const jobB = makeJob("job-b", { storageKeys: [{ storageKey: "new-action.png", bytes: 1, mimeType: "image/png" }] });
    h.setHandler(async (options) => {
        options?.onSubmitted?.(jobB);
        return { job: jobB, items: jobB.storageKeys ?? [] };
    });
    await h.api.handleMjAction(h.nodesRef.current[0], { customId: "MJ::JOB::variation::2::abc", label: "V2" });
    expect(h.nodesRef.current[0].metadata.content).toBe("new-action.png");

    // A 的取消接口这时才返回「其实已完成」：属于旧操作，必须丢弃。
    resolveCancel({ ...makeJob("job-a", { storageKeys: [{ storageKey: "old-action.png", bytes: 1, mimeType: "image/png" }] }), status: "succeeded" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.nodesRef.current[0].metadata.content).toBe("new-action.png");
    refresh.resolve(jobA);
    await pending;
    expect(h.nodesRef.current[0].metadata.content).toBe("new-action.png");
    expect(h.nodesRef.current[0].metadata.status).toBe("success");
});

test("旧动作的取消响应迟到：不能覆盖用户手动替换的新图片", async () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "node", metadata: { status: "success", mj: { taskId: "A", buttons: [] }, content: "old.png" } }];
    const jobA = makeJob("job-a");
    h.setHandler(
        (options) =>
            new Promise((_resolve, reject) => {
                options?.onSubmitted?.(jobA);
                options?.signal?.addEventListener("abort", () => reject(new Error("已取消生成")), { once: true });
            }),
    );
    let resolveCancel: (job: GenerationJobView) => void = () => undefined;
    h.env.cancelGenerationJob = (jobId: string) => {
        h.cancelCalls.push(jobId);
        return new Promise((resolve) => {
            resolveCancel = resolve;
        });
    };
    const runningA = h.api.handleMjAction(h.nodesRef.current[0], h.button);
    await waitFor(() => h.nodesRef.current[0]?.metadata.generationTask?.id === "job-a");
    h.api.stopGenerationByRunningId("node");
    await runningA;

    // 用户手动替换图片：节点换成了新内容，操作版本被清空。
    h.nodesRef.current = [{ ...h.nodesRef.current[0], metadata: { status: "success", content: "replaced.png", storageKey: "replaced.png" } }];
    resolveCancel({ ...makeJob("job-a", { storageKeys: [{ storageKey: "old-action.png", bytes: 1, mimeType: "image/png" }] }), status: "succeeded" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.nodesRef.current[0].metadata.content).toBe("replaced.png");
    expect(h.nodesRef.current[0].metadata.status).toBe("success");
});

test("画布取消接口返回 failed：节点展示真实失败原因，不保留任务", async () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "node", metadata: { status: "success", mj: { taskId: "A", buttons: [] }, content: "old.png" } }];
    const jobA = makeJob("job-a");
    h.setHandler(
        (options) =>
            new Promise((_resolve, reject) => {
                options?.onSubmitted?.(jobA);
                options?.signal?.addEventListener("abort", () => reject(new Error("已取消生成")), { once: true });
            }),
    );
    h.setCancelResult({ ...makeJob("job-a", { storageKeys: [], status: "failed", errorMessage: "上游失败" }), result: null });
    const runningA = h.api.handleMjAction(h.nodesRef.current[0], h.button);
    await waitFor(() => h.nodesRef.current[0]?.metadata.generationTask?.id === "job-a");
    h.api.stopGenerationByRunningId("node");
    await runningA;
    await new Promise((resolve) => setTimeout(resolve, 10));
    const md = h.nodesRef.current[0].metadata;
    expect(md.status).toBe("error");
    expect(md.errorDetails).toBe("上游失败");
    expect(md.generationTask).toBeUndefined();
    expect(h.errors.some((text) => text.includes("上游失败"))).toBe(true);
    expect(h.polls).toHaveLength(0);
});

test("画布取消接口返回 running：保留任务 jobId 并继续轮询", async () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "node", metadata: { status: "success", mj: { taskId: "A", buttons: [] }, content: "old.png" } }];
    const jobA = makeJob("job-a");
    h.setHandler(
        (options) =>
            new Promise((_resolve, reject) => {
                options?.onSubmitted?.(jobA);
                options?.signal?.addEventListener("abort", () => reject(new Error("已取消生成")), { once: true });
            }),
    );
    h.setCancelResult({ ...jobA, status: "running" });
    const runningA = h.api.handleMjAction(h.nodesRef.current[0], h.button);
    await waitFor(() => h.nodesRef.current[0]?.metadata.generationTask?.id === "job-a");
    h.api.stopGenerationByRunningId("node");
    await runningA;
    await new Promise((resolve) => setTimeout(resolve, 10));
    const md = h.nodesRef.current[0].metadata;
    expect(h.cancelCalls).toEqual(["job-a"]);
    expect(md.status).toBe("loading");
    expect(md.generationTask?.id).toBe("job-a");
    expect(h.polls).toContain("node");
});

test("画布取消请求异常：保留任务 jobId 并恢复轮询，不能当作已取消", async () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "node", metadata: { status: "success", mj: { taskId: "A", buttons: [] }, content: "old.png" } }];
    const jobA = makeJob("job-a");
    h.setHandler(
        (options) =>
            new Promise((_resolve, reject) => {
                options?.onSubmitted?.(jobA);
                options?.signal?.addEventListener("abort", () => reject(new Error("已取消生成")), { once: true });
            }),
    );
    h.setCancelError(new Error("offline"));
    const runningA = h.api.handleMjAction(h.nodesRef.current[0], h.button);
    await waitFor(() => h.nodesRef.current[0]?.metadata.generationTask?.id === "job-a");
    h.api.stopGenerationByRunningId("node");
    await runningA;
    await new Promise((resolve) => setTimeout(resolve, 10));
    const md = h.nodesRef.current[0].metadata;
    expect(h.cancelCalls).toEqual(["job-a"]);
    expect(md.status).toBe("loading");
    expect(md.generationTask?.id).toBe("job-a");
    expect(h.polls).toContain("node");
    expect(h.warnings.some((text) => text.includes("取消请求失败"))).toBe(true);
    h.env.readGenerationJob = async () => { throw new Error("offline"); };
    h.polls.length = 0;
    for (let i = 0; i < 20; i++) await h.api.pollCanvasGenerationTask("node");
    expect(h.polls).toHaveLength(19);
    expect(h.nodesRef.current[0].metadata).toMatchObject({ status: "loading", generationTask: { id: "job-a", phase: "paused" } });
    expect(h.backgroundKeys.size).toBe(0);
    expect(h.warnings).toContain("暂时无法查询任务状态，稍后刷新");
    h.env.readGenerationJob = async (id: string) => makeJob(id);
    await h.api.pollCanvasGenerationTask("node", true);
    expect(h.nodesRef.current[0].metadata.content).toBe("key-job-a");
    expect(h.nodesRef.current[0].metadata.generationTask).toBeUndefined();
});

for (const stage of ["resolveUserModelCandidates", "referenceImagesError", "resolveGenerationModels"]) {
    test(`画布在 ${stage} 期间停止：不建任务、不补取消、不留下 loading`, async () => {
        const h = canvasHarness();
        const gate = Promise.withResolvers<void>();
        let entered = false;
        const original = h.env[stage] as () => unknown;
        h.env[stage] = async () => { entered = true; await gate.promise; return original(); };
        const node = { id: "node", type: CanvasNodeType.Image, position: { x: 0, y: 0 }, metadata: { status: "idle", mj: { taskId: "A", buttons: [] } } };
        h.nodesRef.current = [node];
        const pending = stage === "resolveGenerationModels" ? h.api.handleMjAction(node, h.button) : h.api.handleGenerateNode("node", "image", "a cat");
        await waitFor(() => entered);
        h.api.stopGenerationByRunningId("node");
        gate.resolve();
        await pending;
        expect(h.actionCalls).toHaveLength(0);
        expect(h.imageCalls).toHaveLength(0);
        expect(h.cancelCalls).toHaveLength(0);
        expect(h.nodesRef.current).toHaveLength(1);
        expect(h.nodesRef.current[0].metadata.status).toBe("idle");
        expect(h.requests.current.size).toBe(0);
    });
}

test("重进画布：有旧图的节点仍按原任务恢复，不把旧图当作新结果", () => {
    const node = { id: "node", type: CanvasNodeType.Image, metadata: { status: "loading", storageKey: "old", generationTask: { id: "job" } } } as CanvasNodeData;
    expect(resetInterruptedGeneration([node])[0].metadata?.status).toBe("loading");
});

test("画布旧轮询未结束时，新版本可独立刷新，旧错误不再触发重试", async () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "node", metadata: { generationTask: { id: "job" }, generationOperationId: "A", status: "loading" } }];
    const gate = Promise.withResolvers<GenerationJobView>();
    h.env.readGenerationJob = () => gate.promise;
    const pending = h.api.pollCanvasGenerationTask("node");
    h.nodesRef.current[0].metadata.generationOperationId = "B";
    h.env.readGenerationJob = async () => makeJob("job", { status: "failed", errorMessage: "真实失败" });
    await h.api.pollCanvasGenerationTask("node", true);
    gate.reject(new Error("offline"));
    await pending;
    expect(h.nodesRef.current[0].metadata.errorDetails).toBe("真实失败");
    expect(h.polls).toHaveLength(0);
});

test("画布普通图片查询超时：保留可刷新任务，不被外层收尾改成生成失败", async () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "node", type: CanvasNodeType.Image, metadata: { status: "idle" } }];
    h.setHandler(async (options) => {
        options?.onSubmitted?.(makeJob("waiting"));
        throw new Error("GENERATION_WAIT_EXPIRED:仍在执行");
    });
    await h.api.handleGenerateNode("node", "image", "a cat");
    expect(h.nodesRef.current[0].metadata).toMatchObject({ status: "loading", generationTask: { id: "waiting" } });
    expect(h.errors).toHaveLength(0);
    expect(h.polls).toEqual(["node"]);
});

test("普通生成等待结束时节点已换图：外层不再二次覆盖", async () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "node", type: CanvasNodeType.Image, metadata: { status: "idle" } }];
    h.setHandler(async (options) => {
        const job = makeJob("old");
        options?.onSubmitted?.(job);
        h.nodesRef.current[0].metadata = { ...h.nodesRef.current[0].metadata, ...imageMetadata({ url: "new", width: 10, height: 10, storageKey: "new", bytes: 1, mimeType: "image/png" }) };
        return { job, items: job.storageKeys || [] };
    });
    await h.api.handleGenerateNode("node", "image", "a cat");
    expect(h.nodesRef.current[0].metadata.content).toBe("new");
    expect(h.nodesRef.current[0].metadata.generationTask).toBeUndefined();
});

test("后台结果写回：同时匹配 jobId 和操作版本，React 提交更新时再次检查", () => {
    const h = canvasHarness();
    const owner = { nodeId: "node", task: { id: "job" }, operationId: "op" };
    const outcome = { kind: "error", error: "后台失败" };
    for (const [id, generationOperationId] of [["other", "op"], ["job", "other"], ["job", "op"]]) {
        h.nodesRef.current = [{ id: "node", metadata: { status: "loading", generationTask: { id }, generationOperationId } }];
        h.api.applyCanvasOutcome(owner, outcome);
        expect(h.nodesRef.current[0].metadata.status).toBe(id === "job" && generationOperationId === "op" ? "error" : "loading");
    }
});

test("提交回执晚于切页：新画布按 operationId 接上迟到 jobId 和后台图片", async () => {
    const h = canvasHarness();
    const original = { id: "node", type: CanvasNodeType.Image, metadata: { status: "success", content: "original.png", storageKey: "original", mj: { taskId: "A", buttons: [] } } };
    h.nodesRef.current = [original];
    const gate = Promise.withResolvers<{ job: GenerationJobView; items: GenerationJobItem[] }>();
    h.setHandler((options) => new Promise((resolve) => {
        h.env.pendingOptions = options;
        gate.promise.then(resolve);
    }));
    const oldPage = h.api.handleMjAction(original, h.button);
    await waitFor(() => Boolean(h.env.pendingOptions));
    const operationId = h.nodesRef.current[0].metadata.generationOperationId!;
    const saved = structuredClone(h.nodesRef.current);
    expect(saved[0].metadata).toMatchObject({ status: "loading", generationSubmissionPending: true, generationOperationId: operationId });
    const liveSetNodes = h.env.setNodes;
    h.env.canvasUnmountedRef.current = true;
    h.env.setNodes = () => undefined;
    h.nodesRef.current = resetInterruptedGeneration(saved) as CanvasNode[];
    expect(h.nodesRef.current[0].metadata.status).toBe("loading");

    const job = makeJob("late-job", { storageKeys: [{ storageKey: "result", bytes: 1, mimeType: "image/png" }] });
    (h.env.pendingOptions as { onSubmitted: (job: GenerationJobView) => void }).onSubmitted(job);
    expect([...h.api.canvasOperationHandoffs.entries()]).toEqual([[`project:node:${operationId}`, expect.objectContaining({ owner: expect.objectContaining({ operationId, task: expect.objectContaining({ id: "late-job" }) }) })]]);
    h.env.canvasUnmountedRef.current = false;
    h.env.setNodes = liveSetNodes;
    expect(h.nodesRef.current[0].metadata.generationOperationId).toBe(operationId);
    h.api.reconcileCanvasTaskHandoff("node", operationId);
    expect(h.nodesRef.current[0].metadata.generationTask?.id).toBe("late-job");
    gate.resolve({ job, items: job.storageKeys || [] });
    await oldPage;
    h.api.reconcileCanvasTaskHandoff("node", operationId);
    expect(h.nodesRef.current[0].metadata.content).toBe("result");
    expect(h.nodesRef.current[0].metadata.status).toBe("success");
});

test("提交回执和后台结果均先于返回画布：从交接缓存补回最新图片", async () => {
    const h = canvasHarness();
    const original = { id: "node", type: CanvasNodeType.Image, metadata: { status: "success", content: "original.png", storageKey: "original", mj: { taskId: "A", buttons: [] } } };
    h.nodesRef.current = [original];
    const gate = Promise.withResolvers<{ job: GenerationJobView; items: GenerationJobItem[] }>();
    h.setHandler((options) => new Promise((resolve) => {
        h.env.pendingOptions = options;
        gate.promise.then(resolve);
    }));
    const oldPage = h.api.handleMjAction(original, h.button);
    await waitFor(() => Boolean(h.env.pendingOptions));
    const operationId = h.nodesRef.current[0].metadata.generationOperationId!;
    const saved = structuredClone(h.nodesRef.current);
    const liveSetNodes = h.env.setNodes;
    h.env.canvasUnmountedRef.current = true;
    h.env.setNodes = () => undefined;
    const job = makeJob("completed-away", { storageKeys: [{ storageKey: "completed-image", bytes: 1, mimeType: "image/png" }] });
    (h.env.pendingOptions as { onSubmitted: (job: GenerationJobView) => void }).onSubmitted(job);
    gate.resolve({ job, items: job.storageKeys || [] });
    await oldPage;
    expect(h.api.canvasOperationHandoffs.get(`project:node:${operationId}`)?.outcome).toMatchObject({ kind: "image", image: { storageKey: "completed-image" } });

    h.nodesRef.current = resetInterruptedGeneration(saved) as CanvasNode[];
    h.env.setNodes = liveSetNodes;
    h.env.canvasUnmountedRef.current = false;
    h.api.reconcileCanvasTaskHandoff("node", operationId);
    expect(h.nodesRef.current[0].metadata.content).toBe("completed-image");
    expect(h.nodesRef.current[0].metadata.status).toBe("success");
});

test("取消确认期间切页：仅服务端确认 succeeded 后恢复结果", async () => {
    const h = canvasHarness();
    const original = { id: "node", type: CanvasNodeType.Image, metadata: { status: "success", content: "original.png", storageKey: "original", mj: { taskId: "A", buttons: [] } } };
    h.nodesRef.current = [original];
    const job = makeJob("cancel-race", { storageKeys: [{ storageKey: "cancel-result", bytes: 1, mimeType: "image/png" }] });
    h.setHandler((options) => new Promise((resolve, reject) => {
        options?.onSubmitted?.(job);
        options?.signal?.addEventListener("abort", () => reject(new Error("已取消生成")), { once: true });
        h.env.resolveHandler = () => resolve({ job, items: job.storageKeys || [] });
    }));
    let resolveCancel: (job: GenerationJobView) => void = () => undefined;
    h.env.cancelGenerationJob = (id: string) => {
        h.cancelCalls.push(id);
        return new Promise((resolve) => { resolveCancel = resolve; });
    };
    const oldPage = h.api.handleMjAction(original, h.button);
    await waitFor(() => h.nodesRef.current[0].metadata.generationTask?.id === "cancel-race");
    h.api.stopGenerationByRunningId("node");
    await oldPage;
    expect(h.nodesRef.current[0].metadata).toMatchObject({ status: "idle", generationCancellationPending: true, generationTask: { id: "cancel-race", phase: "cancelling" } });
    const saved = structuredClone(h.nodesRef.current);
    h.env.canvasUnmountedRef.current = true;
    h.nodesRef.current = resetInterruptedGeneration(saved) as CanvasNode[];
    h.env.canvasUnmountedRef.current = false;
    h.api.reconcileCanvasTaskHandoff("node", saved[0].metadata.generationOperationId!);
    resolveCancel({ ...job, status: "succeeded" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.nodesRef.current[0].metadata.content).toBe("cancel-result");
    expect(h.nodesRef.current[0].metadata.status).toBe("success");
    expect(h.nodesRef.current[0].metadata.generationTask).toBeUndefined();
});

test("取消接口先返回 succeeded、随后才返回画布：仍能从交接缓存恢复图片", async () => {
    const h = canvasHarness();
    const original = { id: "node", type: CanvasNodeType.Image, metadata: { status: "success", content: "original.png", storageKey: "original", mj: { taskId: "A", buttons: [] } } };
    h.nodesRef.current = [original];
    const job = makeJob("cancel-completed-away", { storageKeys: [{ storageKey: "cancelled-image", bytes: 1, mimeType: "image/png" }] });
    h.setHandler((options) => new Promise((resolve, reject) => {
        options?.onSubmitted?.(job);
        options?.signal?.addEventListener("abort", () => reject(new Error("已取消生成")), { once: true });
        h.env.resolveHandler = () => resolve({ job, items: job.storageKeys || [] });
    }));
    let resolveCancel: (job: GenerationJobView) => void = () => undefined;
    h.env.cancelGenerationJob = (id: string) => new Promise((resolve) => {
        h.cancelCalls.push(id);
        resolveCancel = resolve;
    });
    const oldPage = h.api.handleMjAction(original, h.button);
    await waitFor(() => h.nodesRef.current[0].metadata.generationTask?.id === job.id);
    h.api.stopGenerationByRunningId("node");
    await oldPage;
    const operationId = h.nodesRef.current[0].metadata.generationOperationId!;
    const saved = structuredClone(h.nodesRef.current);
    const liveSetNodes = h.env.setNodes;
    h.env.canvasUnmountedRef.current = true;
    h.env.setNodes = () => undefined;
    resolveCancel({ ...job, status: "succeeded" });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(h.api.canvasOperationHandoffs.get(`project:node:${operationId}`)?.outcome).toMatchObject({ kind: "image", image: { storageKey: "cancelled-image" } });
    h.nodesRef.current = resetInterruptedGeneration(saved) as CanvasNode[];
    h.env.setNodes = liveSetNodes;
    h.env.canvasUnmountedRef.current = false;
    h.api.reconcileCanvasTaskHandoff("node", operationId);
    expect(h.nodesRef.current[0].metadata.content).toBe("cancelled-image");
    expect(h.nodesRef.current[0].metadata.status).toBe("success");
});

test("画布续查收到其他 jobId 的成功响应：拒绝写图，继续查询原任务", async () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "node", metadata: { status: "loading", generationTask: { id: "job" }, generationOperationId: "op" } }];
    h.env.readGenerationJob = async () => makeJob("other");
    await h.api.pollCanvasGenerationTask("node");
    expect(h.nodesRef.current[0].metadata.generationTask?.id).toBe("job");
    expect(h.nodesRef.current[0].metadata.content).toBeUndefined();
    expect(h.polls).toEqual(["node"]);
});

test("参考图转换期间已取消：在实际 POST 前停止，不触发 onSubmitted", async () => {
    const jobs = fs.readFileSync(new URL("../src/services/api/generation-jobs.ts", import.meta.url), "utf8");
    const code = sliceBetween(jobs, "export async function runGenerationJob(", "/**").replace("export ", "");
    let calls = 0;
    const run = runInSandbox<(input: unknown) => Promise<unknown>>(code, {
        Error,
        createGenerationJob: () => { calls++; return makeJob("late"); },
    }, "runGenerationJob");
    await expect(run({ signal: AbortSignal.abort(), onSubmitted: () => { calls++; } })).rejects.toThrow("取消");
    expect(calls).toBe(0);
});

test("画布视频候选查询期间停止：不再向服务端提交", async () => {
    const h = canvasHarness();
    const controller = new AbortController();
    let calls = 0;
    h.env.resolveGenerationModels = async () => { controller.abort(); return ["video"]; };
    h.env.requestVideoJob = () => { calls++; throw new Error("不应执行"); };
    await expect(h.api.runCanvasVideoGeneration({ targetNodeId: "node", config: { model: "um:video" }, operationId: "op", signal: controller.signal })).rejects.toThrow("取消");
    expect(calls).toBe(0);
});

for (const stage of ["resolveGenerationModels", "flushCanvasProjectSaves"]) {
    test(`画布在 ${stage} 期间删除 MJ 节点：不提交、不留保存等待或动作锁`, async () => {
        const h = canvasHarness();
        const gate = Promise.withResolvers<void>();
        const entered = Promise.withResolvers<void>();
        h.env[stage] = async () => { entered.resolve(); await gate.promise; return ["cand::mj"]; };
        const node = { id: "node", type: CanvasNodeType.Image, metadata: { status: "success", mj: { taskId: "A", buttons: [] } } };
        h.nodesRef.current = [node];
        const pending = h.api.handleMjAction(node, h.button);
        await entered.promise;
        h.api.deleteNodes(new Set(["node"]));
        gate.resolve();
        await waitFor(() => !h.locks.current.size);
        await pending;
        expect(h.nodesRef.current).toHaveLength(0);
        expect(h.actionCalls).toHaveLength(0);
        expect(h.cancelCalls).toHaveLength(0);
        expect(h.pendingIntentSaves.current.size).toBe(0);
        expect(h.requests.current.size).toBe(0);
        expect(h.api.canvasOperationHandoffs.size).toBe(0);
    });
}

test("删除尚未进入保存队列的节点：释放提交等待，不需要等到页面卸载", async () => {
    const h = canvasHarness();
    const node = { id: "node", type: CanvasNodeType.Image, metadata: { status: "success", mj: { taskId: "A", buttons: [] } } };
    h.nodesRef.current = [node];
    // 模拟节点已提交渲染，但负责入队的 effect 尚未执行。
    h.env.setNodes = (update: (nodes: CanvasNode[]) => CanvasNode[]) => { h.nodesRef.current = update(h.nodesRef.current); };
    const pending = h.api.handleMjAction(node, h.button);
    await waitFor(() => h.pendingIntentSaves.current.size === 1);
    h.api.deleteNodes(new Set(["node"]));
    await pending;
    expect(h.pendingIntentSaves.current.size).toBe(0);
    expect(h.api.canvasOperationHandoffs.size).toBe(0);
    expect(h.actionCalls).toHaveLength(0);
    expect(h.locks.current.size).toBe(0);
});

test("画布批量保存时删除一个子节点：只提交另一个子节点", async () => {
    const h = canvasHarness();
    const gate = Promise.withResolvers<void>();
    let saving = 0;
    h.env.getGenerationCount = () => 2;
    h.env.resolveUserModelCandidates = async () => [{ modelId: "cand::image", apiFormat: "openai" }];
    h.env.flushCanvasProjectSaves = async () => { saving++; await gate.promise; };
    h.nodesRef.current = [{ id: "root", type: CanvasNodeType.Image, metadata: { status: "idle" } }];
    const pending = h.api.handleGenerateNode("root", "image", "a cat");
    await waitFor(() => saving === 2);
    const [, removed, kept] = h.nodesRef.current;
    h.api.deleteNodes(new Set([removed.id]));
    gate.resolve();
    await pending;
    expect(h.imageCalls).toEqual(["a cat"]);
    expect(h.nodesRef.current.map((node) => node.id)).toEqual(["root", kept.id]);
    expect(h.nodesRef.current[1].metadata).toMatchObject({ status: "success", content: "key-canvas-1" });
    expect(h.cancelCalls).toHaveLength(0);
    expect(h.requests.current.size).toBe(0);
    expect(h.api.canvasOperationHandoffs.size).toBe(0);
});

test("已收到 jobId 后删除节点：不追加取消，也不把结果写回已删除节点", async () => {
    const h = canvasHarness();
    const node = { id: "node", type: CanvasNodeType.Image, metadata: { status: "success", mj: { taskId: "A", buttons: [] } } };
    h.nodesRef.current = [node];
    const gate = Promise.withResolvers<void>();
    let signal: AbortSignal | undefined;
    h.setHandler(async (options) => {
        signal = options?.signal;
        const job = makeJob("submitted");
        options?.onSubmitted?.(job);
        await gate.promise;
        return { job, items: job.storageKeys ?? [] };
    });
    const pending = h.api.handleMjAction(node, h.button);
    await waitFor(() => h.nodesRef.current[0].metadata.generationTask?.id === "submitted");
    h.api.deleteNodes(new Set(["node"]));
    gate.resolve();
    await pending;
    expect(signal?.aborted).toBe(false);
    expect(h.nodesRef.current).toHaveLength(0);
    expect(h.errors).toHaveLength(0);
    expect(h.cancelCalls).toHaveLength(0);
    expect(h.api.canvasOperationHandoffs.size).toBe(0);
});

test("取消确认中整页重载后连续断网：显示暂停入口，按原任务刷新", async () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "node", type: CanvasNodeType.Image, metadata: {
        status: "idle", generationOperationId: "op", generationCancellationPending: true,
        generationTask: { id: "job-a", kind: "image", phase: "cancelling", createdAt: Date.now() },
    } }];
    h.env.readGenerationJob = async () => { throw new Error("offline"); };
    for (let i = 0; i < 20; i++) await h.api.pollCanvasGenerationTask("node");
    expect(h.nodesRef.current[0].metadata).toMatchObject({
        status: "loading", generationTask: { id: "job-a", phase: "paused" }, generationCancellationPending: true,
    });
    expect(h.polls).toHaveLength(19);
    h.env.readGenerationJob = async (id: string) => makeJob(id);
    await h.api.pollCanvasGenerationTask("node", true);
    expect(h.nodesRef.current[0].metadata).toMatchObject({ status: "success", content: "key-job-a", generationCancellationPending: false });
    expect(h.imageCalls).toHaveLength(0);
    expect(h.cancelCalls).toHaveLength(0);
});

type CanvasNode = {
    id: string;
    type?: CanvasNodeType;
    metadata: Record<string, unknown> & {
        status?: string;
        mj?: { taskId: string; buttons: Array<{ customId: string; label: string }> };
        content?: string;
        mjAction?: { taskId: string; customId: string; label: string };
        generationTask?: { id: string; kind?: string; phase?: string; createdAt?: number };
        generationOperationId?: string;
        generationSubmissionPending?: boolean;
        generationSubmitId?: string;
        generationCancellationPending?: boolean;
        errorDetails?: string;
    };
};

function canvasHarness() {
    const page = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n");
    const code = [
        sliceBetween(page, "type BackgroundCanvasTaskOutcome", "type CanvasClipboard"),
        sliceBetween(page, "function mediaFromJobItem", "export default function CanvasPage"),
        sliceBetween(page, "    const persistCanvasTaskIntent =", "    const startGenerationRequest ="),
        sliceBetween(page, "    const startGenerationRequest =", "    const clearCanvasTaskTimer ="),
        sliceBetween(page, "    // 旧实例卸载后", "    const updateCanvasJobProgress ="),
        sliceBetween(page, "    const updateCanvasJobProgress =", "    // 图片、视频和 MJ 动作共用提交"),
        sliceBetween(page, "    // 图片、视频和 MJ 动作共用提交", "    const runCanvasImageGeneration ="),
        sliceBetween(page, "    const runCanvasImageGeneration =", "    const stopGenerationByRunningId ="),
        sliceBetween(page, "    const stopGenerationByRunningId =", "    const confirmStopGeneration ="),
        sliceBetween(page, "    const deleteNodes =", "    const deleteSelection ="),
        sliceBetween(page, "    const handleGenerateNode =", "    const runGroup ="),
        sliceBetween(page, "    // Midjourney II：点击节点上的 U1–U4 / V1–V4 按钮，把动作结果写回同一个节点。", "    const refreshCanvasGenerationTask = useCallback("),
    ].join("\n");
    let jobSeq = 0;
    let opSeq = 0;
    const actionCalls: Array<{ taskId: string; customId: string; model: string }> = [];
    const cancelCalls: string[] = [];
    let cancelResult: GenerationJobView | null = null;
    let cancelError: Error | null = null;
    const warnings: string[] = [];
    const errors: string[] = [];
    const nodesRef = { current: [] as CanvasNode[] };
    const requests = { current: new Map<string, { targetNodeId: string; originNodeId: string; runningNodeId: string; controller: AbortController }>() };
    const awaited = { current: new Set<string>() };
    const running = { current: new Map<string, string>() };
    const locksRef = { current: new Set<string>() };
    const imageCalls: string[] = [];
    const polls: string[] = [];
    const canvasOperationHandoffs = new Map<string, { owner?: { nodeId: string; task: { id: string }; operationId?: string }; outcome?: unknown; cancellationPending: boolean; rejected?: string }>();
    const pendingIntentSaves = { current: new Map<string, (saved: boolean) => void>() };
    let runningNodeId: string | null = null;
    let handler: (options?: { onSubmitted?: (job: GenerationJobView) => void; signal?: AbortSignal }) => Promise<{ job: GenerationJobView; items: GenerationJobItem[] }> = async (options) => {
        const job = makeJob(`canvas-${++jobSeq}`);
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys ?? [] };
    };
    const env: Record<string, unknown> = {
        console,
        AbortController,
        Error,
        Date,
        setTimeout,
        clearTimeout,
        Promise,
        Math,
        JSON,
        Set,
        Map,
        CustomEvent: class { detail: unknown; constructor(_type: string, options: { detail: unknown }) { this.detail = options.detail; } },
        window: { dispatchEvent: () => true, setTimeout, clearTimeout },
        encodeURIComponent,
        effectiveConfig: { imageModel: "um:mj", model: "um:mj" },
        isUserModelValue: (value: string) => value.startsWith("um:"),
        userModelIdOf: (value: string) => value.replace(/^um:/, ""),
        useUserStore: { getState: () => ({ user: { role: "user" } }) },
        buildGenerationConfig: (config: Record<string, unknown>) => ({ ...config, model: config.imageModel }),
        message: { warning: (text: string) => warnings.push(text), error: (text: string) => errors.push(text) },
        isAiConfigReady: () => true,
        openConfigDialog: () => undefined,
        mjActionLocksRef: locksRef,
        createSubmitId,
        nodesRef,
        AbortSignal,
        resolveGenerationModels: async () => ["cand::mj"],
        setRunningNodeId: (value: string | null | ((current: string | null) => string | null)) => {
            runningNodeId = typeof value === "function" ? value(runningNodeId) : value;
        },
        setNodes: (updater: (prev: CanvasNode[]) => CanvasNode[]) => {
            nodesRef.current = updater(nodesRef.current.map((node) => ({ position: { x: 0, y: 0 }, width: 100, height: 100, ...node })));
            for (const node of nodesRef.current) {
                const operationId = node.metadata.generationOperationId;
                const key = operationId ? `project:${node.id}:${operationId}` : "";
                if (node.metadata.generationSubmissionPending && pendingIntentSaves.current.has(key)) {
                    pendingIntentSaves.current.get(key)?.(true);
                    pendingIntentSaves.current.delete(key);
                }
            }
        },
        requestImageJob: (_config: unknown, prompt: string, _refs: unknown, _mask: unknown, options: Parameters<typeof handler>[0]) => {
            imageCalls.push(prompt);
            return handler(options);
        },
        requestMidjourneyActionJob: async (config: { model?: string }, taskId: string, customId: string, options?: { onSubmitted?: (job: GenerationJobView) => void; signal?: AbortSignal }) => {
            actionCalls.push({ taskId, customId, model: String(config.model) });
            return handler(options);
        },
        getGenerationJobBySubmitId: async () => null,
        isSubmissionUncertain,
        awaitedCanvasJobIdsRef: awaited,
        runningCanvasJobIdsRef: running,
        generationRequestsRef: requests,
        canvasOperationHandoffs,
        canvasOperationKey: (projectId: string, nodeId: string, operationId: string) => `${projectId}:${nodeId}:${operationId}`,
        projectTitle: "test", projectCreatedAtRef: { current: "" }, chatSessions: [], activeChatId: null, backgroundMode: "dots", showImageInfo: false, viewport: { x: 0, y: 0, k: 1 },
        queueCanvasProjectSave: () => undefined,
        flushCanvasProjectSaves: async () => undefined,
        pendingIntentSaves,
        activeCanvasTaskIdsRef: { current: new Set() },
        canvasPollErrorsRef: { current: new Map() },
        canvasUnmountedRef: { current: false },
        useLayoutEffect: () => undefined,
        isJobFinished, imageMetadata, videoMetadata, CanvasNodeType, resolveCanvasImagePlan,
        getNodeDefinition: () => undefined,
        connectionsRef: { current: [] },
        buildNodeGenerationContext: () => ({ prompt: "a cat", referenceImages: [] }),
        hydrateNodeGenerationContext: async (value: unknown) => value,
        getGenerationCount: () => 1,
        resolveUserModelCandidates: async () => [{ modelId: "cand::mj", apiFormat: "midjourney_ii" }],
        referenceImagesError: async () => null,
        buildImageGenerationMetadata: () => ({}),
        NODE_DEFAULT_SIZE: { image: { width: 100, height: 100 } },
        setConnections: () => undefined,
        setSelectedNodeIds: () => undefined,
        setSelectedConnectionIds: () => undefined,
        setDialogNodeId: () => undefined,
        ...Object.fromEntries(["cleanupCanvasFiles", "setHoveredNodeId", "setToolbarNodeId", "setEditingNodeId", "setInfoNodeId",
            "setCropNodeId", "setMaskEditNodeId", "setAngleNodeId", "setPreviewNodeId", "setContextMenu"].map((key) => [key, () => undefined])),
        isNonRetryableGenerationError: () => false,
        fitNodeSize: () => ({ width: 100, height: 100 }),
        generationJobItemUrl: (item: GenerationJobItem) => item.storageKey,
        projectId: "project",
        generationJobFailure: (job: GenerationJobView) => job.errorMessage || "生成失败",
        generationJobItems: (job: GenerationJobView) => job.storageKeys || [],
        generationJobMidjourney,
        isGenerationUnfinishedError,
        scheduleCanvasTaskPoll: (nodeId: string) => polls.push(nodeId),
        isGenerationCanceled: (error: unknown) => error instanceof Error && /取消|cancel|abort/i.test(error.message),
        cancelGenerationJob: async (jobId: string) => {
            cancelCalls.push(jobId);
            if (cancelError) throw cancelError;
            if (cancelResult) return cancelResult;
            return makeJob(jobId, { storageKeys: [], status: "cancelled", result: null });
        },
        clearCanvasTaskTimer: () => undefined,
        NODE_STATUS_LOADING: "loading",
        NODE_STATUS_IDLE: "idle",
        NODE_STATUS_ERROR: "error",
        NODE_STATUS_SUCCESS: "success",
        useCallback: (fn: unknown) => fn,
        useRef: (value: unknown) => ({ current: value }),
        useEffect: () => undefined,
        nanoid: () => `op-${++opSeq}`,
    };
    const api = runInSandbox<{
        handleMjAction: (node: CanvasNode, button: { customId: string; label: string }) => Promise<void>;
        handleGenerateNode: (id: string, mode: string, prompt: string) => Promise<void>;
        applyCanvasOutcome: (owner: unknown, outcome: unknown) => void;
        runCanvasVideoGeneration: (params: unknown) => Promise<void>;
        pollCanvasGenerationTask: (id: string, manual?: boolean) => Promise<void>;
        backgroundCanvasTaskKeys: Set<string>;
        finishCanvasTask: (owner: unknown, outcome: unknown) => void;
        canvasOperationHandoffs: Map<string, { owner?: { nodeId: string; task: { id: string }; operationId?: string }; outcome?: unknown; cancellationPending: boolean; rejected?: string }>;
        reconcileCanvasTaskHandoff: (nodeId: string, operationId: string, entering?: boolean) => void;
        stopGenerationByRunningId: (runningId: string) => void;
        deleteNodes: (ids: Set<string>) => void;
    }>(code, env, "{ handleMjAction, stopGenerationByRunningId, handleGenerateNode, pollCanvasGenerationTask, backgroundCanvasTaskKeys, applyCanvasOutcome, runCanvasVideoGeneration, finishCanvasTask, canvasOperationHandoffs, reconcileCanvasTaskHandoff, deleteNodes }");
    return {
        api,
        env,
        nodesRef,
        imageCalls,
        backgroundKeys: api.backgroundCanvasTaskKeys,
        pendingIntentSaves,
        actionCalls,
        cancelCalls,
        warnings,
        errors,
        polls,
        requests,
        locks: locksRef,
        button: { customId: "MJ::JOB::upsample::1::abc", label: "U1" },
        setHandler: (next: typeof handler) => {
            handler = next;
        },
        setCancelResult: (job: GenerationJobView | null) => {
            cancelResult = job;
        },
        setCancelError: (error: Error | null) => {
            cancelError = error;
        },
    };
}

test("Midjourney 原生 Fast：生成请求带速度，结果元信息记录 Fast", async () => {
    const h = createHarness();
    h.setLog([]);
    h.setCandidateFormat("midjourney_native");
    h.env.effectiveConfig = { ...(h.env.effectiveConfig as object), imageModel: "um:mj", apiFormat: "midjourney_native", mjSpeed: "fast", count: "1" };
    h.env.effectiveCount = 1;
    await h.api.generate("a cat --hd");
    expect(h.imageCalls).toHaveLength(1);
    expect(h.imageCalls[0]).toMatchObject({ model: "cand1::mj", mjSpeed: "fast" });
    const item = h.logsRef.current[0].items[0];
    expect(item.requestMeta).toMatchObject({ midjourney: true, midjourneyMode: "fast" });
    expect(midjourneyResultMetaParts({ model: "MJ", prompt: "a cat --hd", midjourneyMode: "fast" })).toContain("Fast");
});

test("非 Midjourney 原生协议的生成记录不写 midjourneyMode", async () => {
    const h = createHarness();
    h.setLog([]);
    h.setCandidateFormat("midjourney_ii");
    h.env.effectiveConfig = { ...(h.env.effectiveConfig as object), imageModel: "um:mj", apiFormat: "midjourney_ii", mjSpeed: "fast", count: "1" };
    h.env.effectiveCount = 1;
    await h.api.generate("a cat --hd");
    expect(h.logsRef.current[0].items[0].requestMeta?.midjourneyMode).toBeUndefined();
});

test("Midjourney 原生重试沿用原请求速度，不被当前开关改写；旧记录缺省按 relax", async () => {
    const h = createHarness();
    h.setCandidateFormat("midjourney_native");
    h.env.effectiveConfig = { ...(h.env.effectiveConfig as object), imageModel: "um:mj", apiFormat: "midjourney_native", mjSpeed: "relax", count: "1" };
    h.setLog([{ id: "item", status: "failed", requestMeta: { userModelId: "mj", midjourneyMode: "fast" } }]);
    await h.api.retryImageItem("log", "item");
    expect(h.imageCalls[0].mjSpeed).toBe("fast");

    h.imageCalls.length = 0;
    h.env.effectiveConfig = { ...(h.env.effectiveConfig as object), mjSpeed: "fast" };
    h.setLog([{ id: "old-item", status: "failed", requestMeta: { userModelId: "mj" } }]);
    await h.api.retryImageItem("log", "old-item");
    expect(h.imageCalls[0].mjSpeed).toBe("relax");
});

test("刷新恢复时从任务视图补齐 midjourneyMode", async () => {
    const h = createHarness();
    h.setCandidateFormat("midjourney_native");
    h.setLog([{ id: "waiting", status: "waiting", jobId: "job-refresh", requestMeta: { model: "MJ", userModelId: "mj" } }]);
    h.setRefreshJob(makeJob("job-refresh", { midjourneyMode: "fast" }));
    await h.api.refreshImageItem("log", "waiting");
    expect(h.logsRef.current[0].items[0].requestMeta).toMatchObject({ midjourneyMode: "fast" });
});

test("快速创作同步单飞：第一次提交未返回前，第二次点击/Enter 不创建第二个任务", async () => {
    const h = createHarness();
    h.setLog([]);
    h.setCandidateFormat("midjourney_ii");
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    const original = h.env.requestImageJob as (...args: unknown[]) => unknown;
    h.env.requestImageJob = async (...args: unknown[]) => {
        calls += 1;
        await gate.promise;
        return original(...args);
    };
    const first = h.api.generate("a cat --hd");
    const second = h.api.generate("a cat --hd");
    await waitFor(() => calls === 1);
    gate.resolve();
    await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(h.imageCalls).toHaveLength(1);
    expect(h.logsRef.current[0].items).toHaveLength(1);
    expect(h.env.submissionState).toMatchObject({ phase: "accepted" });
});

test("画布同一节点同步节点锁：普通生成进行中再次点击不会提交第二个任务", async () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "node", type: CanvasNodeType.Image, metadata: { status: "idle" } }];
    const gate = Promise.withResolvers<void>();
    let calls = 0;
    h.setHandler(async (options) => {
        calls += 1;
        await gate.promise;
        const job = makeJob("locked-job");
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys || [] };
    });
    const first = h.api.handleGenerateNode("node", "image", "a cat");
    const second = h.api.handleGenerateNode("node", "image", "a cat");
    await waitFor(() => calls === 1);
    gate.resolve();
    await Promise.all([first, second]);
    expect(calls).toBe(1);
    expect(h.imageCalls).toHaveLength(1);
    expect(h.warnings.some((text) => text.includes("任务在进行中"))).toBe(true);
    expect(h.locks.current.size).toBe(0);
});

test("提交结果不确定：不换候选，用同一 submitId 核对并接回原任务", async () => {
    const h = createHarness();
    h.setLog([]);
    h.setCandidateFormat("midjourney_ii");
    let submitId = "";
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { submitId?: string } | undefined;
        submitId = options?.submitId || "";
        throw new GenerationSubmissionError("uncertain", "network lost");
    };
    const recovered = makeJob("recovered");
    h.env.getGenerationJobBySubmitId = async (key: string) => (key.startsWith(submitId) ? recovered : null);
    h.setRefreshJob(recovered);
    await h.api.generate("a cat --hd");
    await waitFor(() => h.logsRef.current[0]?.items[0]?.jobId === "recovered");
    expect(submitId).not.toBe("");
    expect(h.logsRef.current[0].items[0].requestMeta?.submitId).toBe(submitId);
    expect(h.env.submissionState).toMatchObject({ phase: "accepted" });
    expect(h.messages.some((text) => text.includes("失败"))).toBe(false);
});

test("提交结果待确认后的手动重试复用原 submitId，不生成新键", async () => {
    const h = createHarness();
    h.setCandidateFormat("midjourney_ii");
    h.setLog([{ id: "item", status: "failed", error: "提交结果待确认，请重试（不会重复扣点）", requestMeta: { userModelId: "mj", submitId: "old-submit-key" } }]);
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { submitId?: string; onSubmitted?: (job: GenerationJobView) => void } | undefined;
        h.imageCalls.push({ model: "cand1::mj", text: "a cat --hd", submitId: options?.submitId });
        const job = makeJob("retry-job");
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys || [] };
    };
    await h.api.retryImageItem("log", "item");
    expect(h.imageCalls[0].submitId).toBe("old-submit-key");
});

test("蒙版局部修改 POST 后断网：保留原 submitId 并只读找回，不重复提交", async () => {
    const h = createHarness();
    h.setLog([]);
    h.env.activeLogId = "log";
    h.env.maskItem = {
        id: "mask-source",
        status: "success",
        image: { id: "source-image", dataUrl: "data:image/png;base64,AAA", storageKey: "source-key" },
    };
    h.setCandidateFormat("midjourney_ii");
    let calls = 0;
    let submitId = "";
    h.env.requestImageJob = async (...args: unknown[]) => {
        calls++;
        const options = args[4] as { submitId?: string } | undefined;
        submitId = options?.submitId || "";
        throw new GenerationSubmissionError("uncertain", "HTTP 502");
    };
    const recovered = makeJob("mask-recovered");
    h.env.getGenerationJobBySubmitId = async (key: string) => (submitId && key === submitId ? recovered : null);
    h.setRefreshJob(recovered);

    await h.api.confirmMaskEdit({ prompt: "把背景换成蓝色", maskDataUrl: "data:image/png;base64,BBB" });
    await waitFor(() => h.logsRef.current[0]?.items[0]?.jobId === "mask-recovered");

    expect(submitId).not.toBe("");
    expect(calls).toBe(1);
    expect(h.logsRef.current[0].items[0].requestMeta?.submitId).toBe(submitId);
    expect(h.logsRef.current[0].items[0].jobId).toBe("mask-recovered");
});

test("同 submitId 409：先按原键核对并接回原任务，不换候选也不新建", async () => {
    const h = createHarness();
    h.setCandidateFormat("midjourney_ii");
    h.setLog([{ id: "item", status: "failed", error: "提交结果待确认，请重试（不会重复扣点）", requestMeta: { userModelId: "mj", submitId: "old-submit-key" } }]);
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { submitId?: string } | undefined;
        h.imageCalls.push({ model: "cand1::mj", text: "a cat --hd", submitId: options?.submitId });
        throw new GenerationSubmissionError("conflict", "提交标识已被用于其他请求");
    };
    h.env.getGenerationJobBySubmitId = async (key: string) => (key === "old-submit-key" ? makeJob("old-job") : null);
    h.setRefreshJob(makeJob("old-job"));
    await h.api.retryImageItem("log", "item");
    await waitFor(() => h.logsRef.current[0]?.items[0]?.jobId === "old-job");
    expect(h.imageCalls).toHaveLength(1);
    expect(h.imageCalls[0].submitId).toBe("old-submit-key");
});

test("存在未确认提交时主生成入口不创建新 submitId，避免旧任务晚到后双扣", async () => {
    const h = createHarness();
    h.setLog([]);
    h.env.hasUnresolvedSubmission = true;
    await h.api.generate("a cat --hd");
    expect(h.imageCalls).toHaveLength(0);
    expect(h.messages.some((text) => text.includes("仍待确认"))).toBe(true);
    expect((h.env.requestedSubmitIdRef as { current: string | null }).current).toBeNull();
});

test("图片 POST 延迟期间点击停止：立即释放提交锁、进入取消待确认并显式触发核对", async () => {
    const h = createHarness();
    h.setLog([]);
    h.setCandidateFormat("midjourney_ii");
    let submitId = "";
    let requestStarted = false;
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { submitId?: string; signal?: AbortSignal; onPostStarted?: () => void } | undefined;
        submitId = options?.submitId || "";
        options?.onPostStarted?.();
        requestStarted = true;
        await new Promise<never>((_resolve, reject) => {
            options?.signal?.addEventListener("abort", () => reject(new Error("生成已取消")), { once: true });
        });
    };
    const running = h.api.generate("a cat --hd");
    await waitFor(() => requestStarted);
    h.api.stop();
    await running;
    const item = h.logsRef.current[0]?.items[0];
    expect(item.status).toBe("creating");
    expect(item.jobId).toBeUndefined();
    expect(item.cancelPending).toBe(true);
    expect(item.requestMeta?.submitId).toBe(submitId);
    expect((h.env.submitLockRef as { current: boolean }).current).toBe(false);
    expect((h.env.submissionState as { phase?: string }).phase).toBe("rejected");
    expect(String((h.env.submissionState as { error?: string }).error)).toContain("取消待确认");
    expect(Number(h.env.imageRecoveryTick || 0)).toBeGreaterThan(0);
});

test("图片取消请求异常后自动退避重试：服务端确认 cancelled 才落终态", async () => {
    const h = createHarness();
    h.setLog([h.source()]);
    h.setPendingAction(true);
    h.env.IMAGE_CANCEL_RETRY_DELAYS_MS = [10, 10];
    let calls = 0;
    h.env.cancelGenerationJob = async (jobId: string) => {
        calls += 1;
        if (calls === 1) throw new Error("offline");
        return { ...makeJob(`canceled-${jobId}`, { storageKeys: [] }), status: "cancelled", result: null };
    };
    const running = h.api.runMjAction("log", h.source(), h.button);
    await waitFor(() => h.logsRef.current[0].items.length === 2 && Boolean(h.logsRef.current[0].items[1].jobId));
    const itemId = h.logsRef.current[0].items[1].id;
    h.api.cancelImageItem("log", itemId);
    await running;
    expect(calls).toBe(1);
    expect(h.logsRef.current[0].items[1].cancelPending).toBe(true);
    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(calls).toBe(2);
    expect(h.logsRef.current[0].items[1].status).toBe("failed");
    expect(h.logsRef.current[0].items[1].error).toBe("已取消生成");
    expect(h.logsRef.current[0].items[1].cancelPending).toBe(false);
});

test("画布取消请求异常后自动退避重试：服务端确认 cancelled 才回 idle", async () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "node", metadata: { status: "success", mj: { taskId: "A", buttons: [] }, content: "old.png" } }];
    const jobA = makeJob("job-a");
    h.setHandler(
        (options) =>
            new Promise((_resolve, reject) => {
                options?.onSubmitted?.(jobA);
                options?.signal?.addEventListener("abort", () => reject(new Error("已取消生成")), { once: true });
            }),
    );
    let calls = 0;
    h.env.cancelGenerationJob = async () => {
        calls += 1;
        if (calls === 1) throw new Error("offline");
        return { ...jobA, status: "cancelled", result: null };
    };
    const runningA = h.api.handleMjAction(h.nodesRef.current[0], h.button);
    await waitFor(() => h.nodesRef.current[0]?.metadata.generationTask?.id === "job-a");
    h.api.stopGenerationByRunningId("node");
    await runningA;
    await new Promise((resolve) => setTimeout(resolve, 1_200));
    expect(calls).toBe(2);
    const md = h.nodesRef.current[0].metadata;
    expect(md.status).toBe("idle");
    expect(md.generationTask).toBeUndefined();
    expect(md.generationCancellationPending).toBe(false);
});

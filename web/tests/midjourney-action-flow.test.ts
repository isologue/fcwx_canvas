import { expect, test } from "bun:test";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import localforage from "localforage";
import { createRoot } from "react-dom/client";
import { getNodeDefinition, registerNodeDefinitions, unregisterPluginNodes } from "../src/lib/canvas/node-registry";

import { buildImageGenerationLog, canPollImageItem, compactImageLogTraces, effectiveImageCount, finalizeImageLog, generatedImageFromJobItem, imageJobExtraItems, imageLogConfig, PAGE_SWITCH_PAUSE_NOTICE, planInterruptedImageItem } from "../src/lib/image-generation-log";
import { withSystemPrompt } from "../src/lib/generation-prompt";
import { buildImageRequestMeta } from "../src/lib/image-request-meta";
import { childSubmitId, clearSubmitIdMetadata, createSubmitId, hasUnresolvedSubmissions, isPendingSubmitCurrent, isPersistedPreparingSubmission, isStalePendingSnapshotForItem, preparingInterruptedItemPatch } from "../src/lib/generation-submit";
import { midjourneyActionRetry, midjourneyResultMetaParts } from "../src/lib/midjourney-actions";
import { classifyGenerationSubmissionFailure, GenerationJobTerminalError, GenerationSubmissionError, generationJobItems, generationJobMidjourney, isExpiredSubmissionError, isGenerationUnfinishedError, isJobFinished, isSubmissionUncertain, type GenerationJobItem, type GenerationJobView } from "../src/services/api/generation-jobs";
import { resolveCanvasImagePlan } from "../src/lib/canvas/canvas-generation-plan";
import { buildGenerationConfig, findRetrySourceNode, getGenerationCount, getTextGenerationCount, resetInterruptedGeneration, resolveMetadataReferences } from "../src/lib/canvas/canvas-generation-helpers";
import { applyNodeConfigPatch, audioMetadata, buildAudioGenerationMetadata, buildImageGenerationMetadata, imageMetadata, referenceUrl, videoMetadata } from "../src/lib/canvas/canvas-node-factory";
import { createMediaGeneration, mediaFields, type MediaKind } from "../src/views/create/media-generation";
import { clampVideoSeconds, videoTier } from "../src/lib/media-size";
import { buildVideoConfig, planVideoCandidates } from "../src/lib/video-config";
import { defaultConfig, resolveModelForCapability, resolveModelRequestConfig, useConfigStore } from "../src/stores/use-config-store";
import { syncWorkbenchTasks, useWorkbenchAgentStore } from "../src/stores/use-workbench-agent-store";
import { estimateUserModelCost, findUserModel, isUserModelValue, normalizeImagePricingParams, resolveUserModelCandidates, useUserModelStore, userModelIdOf, userModelImageUnitPrice, userModelMjFastMultiplier, userModelUnitPrice } from "../src/stores/use-user-model-store";
import type { GenerationLog, LogMediaResult } from "../src/types/image-generation";
import { hasNodeGenerationInput, hydrateNodeGenerationContext, buildNodeGenerationInputs, buildNodeGenerationContext, restoreNodeGenerationContext, buildNodeResponseMessages, canvasNodePrompt, canvasNodeGenerationMode, resolveCanvasImageReferences } from "../src/components/canvas/canvas-node-generation";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";
import type { ImageGenerationLogItem } from "../src/types/image-generation";
import type { ReferenceImage } from "../src/types/image";
import { assertImagePricingProtocol, assertModelPricingVersion, loadUserModelProtocol, modelProtocolPendingText, readModelProtocol, resolvePricedGenerationModels, synchronizeImageCandidateChannels, updateUserModelProtocol } from "../src/hooks/use-model-protocol";
import { assertMidjourneyPricing, captureMidjourneyPricing, matchesMidjourneyQuote, MidjourneyPricingConfirmationError, preferMidjourneyQuote, showMidjourneyQuote, loadMidjourneyQuote, invalidateMidjourneyQuotes, readMidjourneyQuoteOffer, useMidjourneyQuoteRevision } from "../src/services/api/midjourney-estimate";
import { prepareImageJobReferences } from "../src/services/api/image";
import { validateVideoJobConfig } from "../src/services/api/video";
import { requestVideoJob, prepareVideoJobRequest, createVideoReferencePreparation } from "../src/services/api/video";
import { requestAudioJob } from "../src/services/api/audio";
import { requestImageJob, requestImageQuestion, requestMidjourneyActionJob as requestRealMjActionJob } from "../src/services/api/image";
import axios from "axios";
import { storageFileUrl } from "../src/services/storage-url";
import { queueCanvasProjectSave, flushCanvasProjectSaves } from "../src/services/api/canvas-projects";
import { cancelGenerationJob, generationJobItemUrl, getGenerationJobBySubmitId, pollGenerationBySubmitId, readGenerationJob, runGenerationJob, waitGenerationJob } from "../src/services/api/generation-jobs";
import { fitNodeSize, nodeSizeFromRatio } from "../src/lib/canvas/canvas-node-size";
import { NODE_DEFAULT_SIZE } from "../src/constant/canvas";
import { requestFileJob } from "../src/services/api/editable-files";
import { useUserStore } from "../src/stores/use-user-store";
import { hasUnresolvedSubmissions } from "../src/lib/generation-submit";
import { isNonRetryableGenerationError } from "../src/lib/generation-retry";
import { createUserLogStore } from "../src/services/user-log-store";
import { referenceImagesError, referenceImageBytes, referenceImageFileError } from "../src/lib/reference-image-limits";
import { registerGeneratedTextResource } from "../src/services/api/resources";
import { acknowledgeRejectedGeneration, applyRejectedGenerations, listPendingGenerations, listRejectedGenerations, matchesRejectedGeneration, pendingGenerationOwner, removePendingGeneration } from "../src/lib/generation-pending-store";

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
    env.deletingLogIdsRef ??= { current: new Set() };
    env.imagePreparationsRef ??= { current: new Map() };
    env.modeInputsRef ??= { current: new Map() };
    env.mode ??= "image";
    env.fileKind ??= "ppt";
    env.referenceModeRef ??= { get current() { return env.mode; } };
    env.activeLogIdRef ??= { get current() { return env.activeLogId; } };
    env.listRejectedGenerations ??= async () => [];
    env.acknowledgeRejectedGeneration ??= async () => {};
    env.applyRejectedGenerations ??= applyRejectedGenerations;
    env.matchesRejectedGeneration ??= matchesRejectedGeneration;
    env.failedLogSavesRef ??= { current: new Set() };
    env.setLogSaveError ??= () => {};
    env.persistLog ??= () => {};
    env.setSplitItem ??= () => {};
    env.mediaFields ??= mediaFields;
    env.preparingInterruptedItemPatch ??= preparingInterruptedItemPatch;
    env.useCallback ??= (fn: Function) => fn;
    env.settlePendingSubmission ??= (id: string) => {
        (env.setPendingSubmitIds as Function)?.((ids: string[] | null) => ids?.filter((value) => value !== id) ?? null);
        void (env.removePendingGeneration as Function)?.(id);
    };
    const helper = (from: string, to: string, name: string) => vm.runInNewContext(ts.transpileModule(sliceBetween(fs.readFileSync(CREATE_PAGE, "utf8"), from, to), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText + ";" + name, env);
    if (code.includes("applyLogRejections(") && !code.includes("const applyLogRejections =")) env.applyLogRejections ??= helper("    const applyLogRejections =", "    const beginImagePreparation =", "applyLogRejections");
    if (code.includes("beginImagePreparation(") && !code.includes("const beginImagePreparation =")) env.beginImagePreparation ??= helper("    const beginImagePreparation =", "    const patchItem =", "beginImagePreparation");
    if (code.includes("restoreLogInputs(") && !code.includes("const restoreLogInputs =")) env.restoreLogInputs ??= helper("    const restoreLogInputs =", "    /** 点历史记录", "restoreLogInputs");
    env.logsLoaded ??= true;
    env.historyError ??= "";
    if (!("pendingSubmitIds" in env)) env.pendingSubmitIds = [];
    env.imagePreparationRef ??= { current: null };
    env.historyReloadRef ??= { current: () => {} };
    env.setHistoryError ??= () => {};
    env.setPendingSubmitIds ??= () => {};
    env.listPendingGenerations ??= async () => [];
    env.hasUnresolvedSubmissions ??= hasUnresolvedSubmissions;
    env.clearStoredDraft ??= () => {};
    env.clearStoredSession ??= () => {};
    env.ACTIVE_SESSION_KEY ??= "quick-create-active-session";
    env.sessionStorage ??= { setItem: () => {} };
    env.userId ??= "test";
    env.window ??= { addEventListener: () => {}, removeEventListener: () => {} };
    (env.window as any).addEventListener ??= () => {};
    (env.window as any).removeEventListener ??= () => {};
    env.hasPendingReferences ??= () => false;
    env.referencePreparationsRef ??= { current: new Map() };
    env.referenceAppendQueueRef ??= { current: new Map() };
    env.referenceMediaQueuesRef ??= { current: new Map() };
    env.referenceSessionVersionRef ??= { current: 0 };
    env.referenceImageSizesRef ??= { current: new WeakMap() };
    for (const [key, list] of [["referencesRef", "references"], ["videoRefsRef", "videoRefs"], ["audioRefsRef", "audioRefs"]]) {
        if (!env[key] || Object.getOwnPropertyDescriptor(env[key], "current")?.get) env[key] = { get current() { return env[list] || []; } };
    }
    env.referenceImageBytes ??= referenceImageBytes;
    env.referenceImageFileError ??= referenceImageFileError;
    env.referenceImagesError ??= referenceImagesError;
    env.unmountingRef ??= { current: false };
    env.useUserStore ??= useUserStore;
    env.getNodeDefinition ??= getNodeDefinition;
    env.createVideoReferencePreparation ??= createVideoReferencePreparation;
    env.captureMidjourneyPricing ??= captureMidjourneyPricing;
    env.preferMidjourneyQuote ??= preferMidjourneyQuote;
    env.MidjourneyPricingConfirmationError ??= MidjourneyPricingConfirmationError;
    env.imageLogConfig ??= imageLogConfig;
    env.matchesMidjourneyQuote ??= matchesMidjourneyQuote;
    if (code.includes("canvasGenerationModelError(")) {
        const page = fs.readFileSync(CANVAS_PAGE, "utf8");
        code = sliceBetween(page, "    const canvasGenerationModelError =", "    const handleGenerateNode =") + code;
    }
    const output = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None, jsx: ts.JsxEmit.React } }).outputText;
    env.React = React;
    const context = vm.createContext(env);
    return vm.runInContext(`${output}\n;(${expose});`, context, { filename: "midjourney-action-flow.vm.js" }) as T;
}

function pricingResolverFor(env: Record<string, unknown>) {
    const source = fs.readFileSync(new URL("../src/hooks/use-model-protocol.ts", import.meta.url), "utf8");
    env.assertModelPricingVersion = assertModelPricingVersion;
    return runInSandbox<Function>(sliceBetween(source, "export async function resolvePricedGenerationModels", "/** 候选决定预估").replace("export ", "").replace("function resolvePricedGenerationModels", "function resolvePricedForTest"), env, "resolvePricedForTest");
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

function createHarness(realImageStore = false) {
    const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
    const code = [
        ...(realImageStore ? [
            sliceBetween(page, "    const persistLogNow = useCallback(", "    /**\n     * 图片任务成功后的统一落地"),
            sliceBetween(page, "    useEffect(() => {\n        const onImageLogUpdated", "    const repairingRef ="),
        ] : []),
        sliceBetween(page, "    const applyImageJobSuccess = (logId: string, itemId: string, job: GenerationJobView, durationMs: number) => {", "    // 媒体条目只存在"),
        // 从取消请求去重/统一取消入口开始截取，连同 runSlot / refreshImageItem / retryImageItem / executeMjAction / runMjAction 一起跑真实实现。
        sliceBetween(page, "    // 取消请求去重：同一个 job 同时只允许一个取消请求；结果统一按服务端终态落地。", "    const generate = async (overrideText?: string,"),
        sliceBetween(page, "    const generate = async (overrideText?: string,", "    const submit = () => {"),
        sliceBetween(page, "    const stop = () => {", "\n    /*\n     * Agent 入口"),
        sliceBetween(page, "    const confirmMaskEdit = async (payload: CanvasImageMaskEditPayload) => {", "    const generateMedia = async ("),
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
    const persisted: Array<{ logId: string; status?: string; submitId?: string; requestMeta?: Record<string, unknown> }> = [];
    const removedPending: string[] = [];
    const effects: Array<() => void> = [];
    const itemAbortsRef = { current: new Map<string, AbortController>() };
    const itemCanceledRef = { current: new Set<string>() };
    const imageRetryLocksRef = { current: new Set<string>() };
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
    const recordPersisted = (logId: string) => {
        const item = logsRef.current.find((entry) => entry.id === logId)?.items[0];
        persisted.push({ logId, status: item?.status, submitId: item?.requestMeta?.submitId, requestMeta: item?.requestMeta ? { ...item.requestMeta } : undefined });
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
        logsLoaded: true,
        userId: "test-user",
        submissionReceipts: new Map(),
        putMedia: () => undefined,
        mediaKinds: ["video", "file", "audio"],
        planVideoCandidates: (config: unknown, models: string[]) => ({ config, models }),
        resolveModelRequestConfig: (config: unknown) => config,
        mediaFields: { video: "videos", file: "files", audio: "audios" },
        window: new EventTarget(),
        Event,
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
        maskEditPreparationRef: { current: null },
        setMaskItem: () => undefined,
        openConfigDialog: () => undefined,
        logsRef,
        itemAbortsRef,
        itemCanceledRef,
        imageRetryLocksRef,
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
        persistLog: recordPersisted,
        persistLogNow: async (logId: string) => recordPersisted(logId),
        removePendingGeneration: async (submitId: string) => {
            removedPending.push(submitId);
        },
        isPendingSubmitCurrent,
        isPersistedPreparingSubmission,
        isStalePendingSnapshotForItem,
        clearSubmitIdMetadata,
        itemController,
        releaseItemController,
        cancelItems,
        confirmGenerationCancel: (_key: string, _targets: unknown[], cancel: () => void) => cancel(),
        isNonRetryableGenerationError: (error: unknown) => error instanceof Error && /点数不足|内容拒绝/.test(error.message),
        shortGenerationError: (text: string) => text,
        activeUserModel,
        userModelGroups: [],
        findUserModel: () => activeUserModel,
        userModelGate: () => null,
        markRestorationInteraction: () => {}, advanceReferenceSession: () => {},
        imageProtocol: { apiFormat: "midjourney_ii", supportsWorkflowId: false, mixed: false },
        assertImagePricingProtocol, loadUserModelProtocol, updateUserModelProtocol, modelProtocolPendingText,
        resolvePricedGenerationModels,
        // 这些稀疏夹具替换了真实请求构造；带渠道/HTTP 的 round60Canvas 和第83轮使用真实同步函数。
        synchronizeImageCandidateChannels: async (channels: unknown) => channels,
        readModelProtocol: () => ({ apiFormat: candidateFormat || "openai", supportsWorkflowId: false, mixed: false }),
        isUserModelValue: (value: string) => value.startsWith("um:"),
        userModelIdOf: (value: string) => value.replace(/^um:/, ""),
        resolveUserModelCandidates: async () => candidateModels.map((modelId) => ({ modelId, channelId: "c", modelName: "mj", apiFormat: candidateFormat })),
        modelReady: () => true,
        referenceImagesError: async () => null,
        storageFileUrl,
        uploadImage: async (_data: string, options: { title: string }) => ({ storageKey: "stored-" + options.title, bytes: 100 }),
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
        buildImageRequestMeta,
        requestMidjourneyActionJob,
        createSubmitId,
        childSubmitId,
        isSubmissionUncertain,
        classifyGenerationSubmissionFailure,
        isExpiredSubmissionError,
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
        useEffect: (effect: () => void) => { effects.push(effect); },
        useCallback: (fn: unknown) => fn,
        useMemo: (fn: () => unknown) => fn(),
    };

    env.resolvePricedGenerationModels = pricingResolverFor(env);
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
        logsRef.current = [{ id: "log", prompt, config: imageLogConfig(env.effectiveConfig as any), items: items.map((item) =>
            !item.mjAction ? { retryContext: { kind: "image", prompt, references: [] }, ...item } : item,
        ) }];
        env.activeLogId = "log";
    };
    return {
        api,
        env,
        logsRef,
        itemAbortsRef,
        messages,
        persisted,
        removedPending,
        runEffect: (marker: string) => {
            const effect = effects.find((fn) => fn.toString().includes(marker));
            if (!effect) throw new Error("未找到 effect: " + marker);
            return effect();
        },
        recoverSubmissions: () => {
            const recover = effects.find((effect) => effect.toString().includes("pollGenerationBySubmitId("));
            if (!recover) throw new Error("未找到提交核对 effect");
            recover();
        },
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
            env.imageProtocol = { apiFormat: value || "openai", supportsWorkflowId: false, mixed: false };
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

function createGrokRaceHarness() {
    const h = createHarness();
    h.setCandidateFormat("grok");
    h.setActiveUserModel({ id: "grok", name: "Grok 图像", creditCost: 2, billingMode: "per_call", priceTiers: { "1K|low": 1, "1K|medium": 5 } });
    h.setLog([]);
    h.env.activeLogId = null;
    h.env.model = "um:grok";
    h.env.count = 1;
    h.env.effectiveCount = 1;
    h.env.effectiveConfig = { imageModel: "um:grok", model: "um:grok", count: "1", quality: "medium", resolution: "2K", size: "9:16", nodeRegenerateBehavior: "overwrite" };
    const request = { started: false, submitId: "" };
    return { h, request };
}

test("Strict Mode 清理后重放日志 effect：unmountingRef 必须复位，不会永久判卸载", () => {
    const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
    const code = sliceBetween(page, "    useEffect(() => {\n        // React Strict Mode", "    }, [setLogState]);");
    let captured: (() => unknown) | undefined;
    const env: Record<string, unknown> = {
        unmountingRef: { current: false },
        itemAbortsRef: { current: new Map<string, AbortController>() },
        logStore: { iterate: async () => undefined },
        setLogState: () => undefined,
        setLogsLoaded: () => undefined,
        useEffect: (fn: () => unknown) => {
            captured = fn;
        },
    };
    runInSandbox<void>(code, env, "undefined");
    expect(typeof captured).toBe("function");
    const unmountingRef = env.unmountingRef as { current: boolean };
    const cleanup1 = captured!() as () => void;
    expect(unmountingRef.current).toBe(false);
    cleanup1();
    expect(unmountingRef.current).toBe(true);
    const cleanup2 = captured!() as () => void;
    expect(unmountingRef.current).toBe(false);
    cleanup2();
});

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

test("MJ 动作回执丢失后再次点击 U1/V1：creating + submitId 视为未完成，不重复建任务", async () => {
    for (const format of ["midjourney_ii", "midjourney_native"]) {
        const h = createHarness();
        h.setCandidateFormat(format);
        h.setLog([h.source()]);
        h.setActionRejectBeforeSubmit(new GenerationSubmissionError("uncertain", "network lost"));
        await h.api.runMjAction("log", h.source(), h.button);
        expect(h.actionCalls).toHaveLength(1);
        const lost = h.logsRef.current[0].items[1];
        expect(lost.status).toBe("creating");
        expect(lost.jobId).toBeUndefined();
        expect(lost.requestMeta?.submitId).toBeTruthy();
        // 同一页面再点 U1；再模拟刷新后内存锁清空点 V1：都不能产生第二个提交请求。
        await h.api.runMjAction("log", h.source(), h.button);
        h.env.mjActionBusyRef = { current: new Set<string>() };
        await h.api.runMjAction("log", h.source(), { customId: "MJ::JOB::variation::1::abc", label: "V1" });
        expect(h.actionCalls).toHaveLength(1);
        expect(h.logsRef.current[0].items).toHaveLength(2);
        expect(h.messages.some((text) => text.includes("上一个动作还在执行中"))).toBe(true);
    }
});

test("MJ 动作取消同时收到明确 402：直接 failed 保留原因，不进入核对/不阻塞（单张+全局停止）", async () => {
    for (const globalStop of [false, true]) {
        const h = createHarness();
        h.setLog([h.source()]);
        let started = false;
        h.env.requestMidjourneyActionJob = async (...args: unknown[]) => {
            const options = args[3] as { signal?: AbortSignal; onPostStarted?: () => void } | undefined;
            h.actionCalls.push({ taskId: String(args[1]), customId: String(args[2]), model: "" });
            started = true;
            options?.onPostStarted?.();
            await new Promise<never>((_resolve, reject) => {
                const fail = () => reject(new GenerationSubmissionError("rejected", "点数不足（HTTP 402）", 402));
                if (options?.signal?.aborted) fail();
                else options?.signal?.addEventListener("abort", fail, { once: true });
            });
        };
        const running = h.api.runMjAction("log", h.source(), h.button);
        await waitFor(() => started);
        const item = h.logsRef.current[0].items[1];
        if (globalStop) h.api.stop();
        else h.api.cancelImageItem("log", item.id);
        await running;
        const finalItem = h.logsRef.current[0].items[1];
        expect(finalItem.status).toBe("failed");
        expect(finalItem.error).toContain("点数不足");
        expect(finalItem.cancelPending).toBe(false);
        expect(finalItem.submissionPhase).toBeUndefined();
        expect(finalItem.jobId).toBeUndefined();
        expect(h.actionCalls).toHaveLength(1);
        expect(h.cancelCalls).toHaveLength(0);
        expect(hasUnresolvedSubmissions(h.logsRef.current)).toBe(false);
        expect((h.env.itemCanceledRef as { current: Set<string> }).current.has(`log:${item.id}`)).toBe(false);
        expect((h.env.submitLockRef as { current: boolean }).current).toBe(false);
    }
});

test("MJ 动作在途取消 + 回执丢失：持久化取消意图，不丢 submitId 且阻止再次提交", async () => {
    for (const globalStop of [false, true]) {
        const h = createHarness();
        h.setLog([h.source()]);
        let started = false;
        h.env.requestMidjourneyActionJob = async (...args: unknown[]) => {
            const options = args[3] as { signal?: AbortSignal; submitId?: string; onPostStarted?: () => void } | undefined;
            h.actionCalls.push({ taskId: String(args[1]), customId: String(args[2]), model: "" });
            started = true;
            options?.onPostStarted?.();
            await new Promise<never>((_resolve, reject) => {
                const fail = () => reject(new GenerationSubmissionError("uncertain", "network lost"));
                if (options?.signal?.aborted) fail();
                else options?.signal?.addEventListener("abort", fail, { once: true });
            });
        };
        const running = h.api.runMjAction("log", h.source(), h.button);
        await waitFor(() => started);
        const item = h.logsRef.current[0].items[1];
        const submitId = item.requestMeta?.submitId;
        expect(submitId).toBeTruthy();
        if (globalStop) h.api.stop();
        else h.api.cancelImageItem("log", item.id);
        await running;
        const finalItem = h.logsRef.current[0].items[1];
        expect(finalItem.status).toBe("creating");
        expect(finalItem.jobId).toBeUndefined();
        expect(finalItem.submissionPhase).toBe("submitting");
        expect(finalItem.cancelPending).toBe(true);
        expect(finalItem.requestMeta?.submitId).toBe(submitId);
        expect((h.env.itemCanceledRef as { current: Set<string> }).current.has(`log:${item.id}`)).toBe(false);
        // 回执不确定且 cancelPending 仍在：再次点击同一动作必须被未完成动作检查拦住。
        await h.api.runMjAction("log", h.source(), h.button);
        expect(h.actionCalls).toHaveLength(1);
    }
});

test("MJ 新动作与动作失败重试：候选查询期间切页，返回后不提交", async () => {
    // 新动作
    const h = createHarness();
    h.setLog([h.source()]);
    let releaseNew: ((value: Array<{ modelId: string; channelId: string; modelName: string; apiFormat: string }>) => void) | undefined;
    h.env.resolveUserModelCandidates = () => new Promise((resolve) => {
        releaseNew = resolve;
    });
    let newRequests = 0;
    h.env.requestMidjourneyActionJob = async () => {
        newRequests += 1;
        throw new Error("should not request");
    };
    const runningNew = h.api.runMjAction("log", h.source(), h.button);
    await waitFor(() => Boolean(releaseNew));
    (h.env.unmountingRef as { current: boolean }).current = true;
    releaseNew!([{ modelId: "cand1::mj", channelId: "c", modelName: "mj", apiFormat: "midjourney_ii" }]);
    await runningNew;
    expect(newRequests).toBe(0);
    expect(h.logsRef.current[0].items).toHaveLength(1);

    // 动作失败重试
    const h2 = createHarness();
    const failedAction: ImageGenerationLogItem = { id: "failed-action", status: "failed", error: "上游失败", mjAction: { taskId: "A", customId: "MJ::JOB::upsample::1::abc", label: "U1" }, requestMeta: { submitId: "old-action-submit" } };
    h2.setLog([h2.source(), failedAction]);
    let releaseRetry: ((value: Array<{ modelId: string; channelId: string; modelName: string; apiFormat: string }>) => void) | undefined;
    h2.env.resolveUserModelCandidates = () => new Promise((resolve) => {
        releaseRetry = resolve;
    });
    let retryRequests = 0;
    h2.env.requestMidjourneyActionJob = async () => {
        retryRequests += 1;
        throw new Error("should not request");
    };
    const runningRetry = h2.api.retryImageItem("log", "failed-action");
    await waitFor(() => Boolean(releaseRetry));
    (h2.env.unmountingRef as { current: boolean }).current = true;
    releaseRetry!([{ modelId: "cand1::mj", channelId: "c", modelName: "mj", apiFormat: "midjourney_ii" }]);
    await runningRetry;
    expect(retryRequests).toBe(0);
    expect(h2.logsRef.current[0].items[1].status).toBe("failed");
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
    h.env.resolvePricedGenerationModels = async () => { controller.abort(); return ["video"]; };
    h.env.requestVideoJob = () => { calls++; throw new Error("不应执行"); };
    await expect(h.api.runCanvasVideoGeneration({ targetNodeId: "node", config: { model: "um:video" }, pricingProtocol: { apiFormat: "openai" }, operationId: "op", signal: controller.signal })).rejects.toThrow("取消");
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
    h.env.readModelProtocol = () => ({ apiFormat: "openai", supportsWorkflowId: false, mixed: false });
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

type CanvasHandoffState = { handoffs: Map<string, any>; background: Set<string>; texts?: Map<string, any> };

function canvasHarness(shared?: CanvasHandoffState) {
    const page = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n");
    const code = [
        sliceBetween(page, "type BackgroundCanvasTaskOutcome", "type CanvasClipboard"),
        sliceBetween(page, "function mediaFromJobItem", "export default function CanvasPage"),
        sliceBetween(page, "    const createHistoryEntry =", "    const cleanupCanvasFiles ="),
        sliceBetween(page, "    const persistCanvasTaskIntent =", "    const startGenerationRequest ="),
        sliceBetween(page, "    const startGenerationRequest =", "    const clearCanvasTaskTimer ="),
        sliceBetween(page, "    // 旧实例卸载后", "    const updateCanvasJobProgress ="),
        sliceBetween(page, "    const updateCanvasJobProgress =", "    // 图片、视频和 MJ 动作共用提交"),
        sliceBetween(page, "    // 图片、视频和 MJ 动作共用提交", "    const runCanvasImageGeneration ="),
        sliceBetween(page, "    const runCanvasImageGeneration =", "    const stopGenerationByRunningId ="),
        sliceBetween(page, "    const stopGenerationByRunningId =", "    useEffect(() => {\n        setProjectLoaded(false);"),
        sliceBetween(page, "    const invalidateCanvasGenerationRequests =", "    const disconnectNodeReference ="),
        sliceBetween(page, "    const maskEditImageNode = useCallback(", "    const upscaleImageNode ="),
        sliceBetween(page, "    const handleGenerateNode =", "    const runGroup ="),
        sliceBetween(page, "    const handleNodePromptChange =", "    const handleConfigNodeChange ="),
        sliceBetween(page, "    const handleNodeContentChange =", "    const handleNodeTitleChange ="),
        sliceBetween(page, "    const runGroup =", "    const handleRetryNode ="),
        sliceBetween(page, "    const handleRetryNode =", "    // Midjourney II：点击节点上的"),
        sliceBetween(page, "    // Midjourney II：点击节点上的 U1–U4 / V1–V4 按钮，把动作结果写回同一个节点。", "    const refreshCanvasGenerationTask = useCallback("),
    ].join("\n")
        .replace("const backgroundCanvasTaskKeys = new Set<string>();", "const backgroundCanvasTaskKeys = sharedBackground;")
        .replace("const canvasOperationHandoffs = new Map<string, CanvasOperationHandoff>();", "const canvasOperationHandoffs = sharedHandoffs;")
        .replace("const canvasTextHandoffs = new Map<string, CanvasTextHandoff>();", "const canvasTextHandoffs = sharedTexts;");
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
    const pendingIntentSaves = { current: new Map<string, { submitId: string; phase: string; resolve: (saved: boolean) => void }>() };
    let runningNodeId: string | null = null;
    let handler: (options?: { onSubmitted?: (job: GenerationJobView) => void; signal?: AbortSignal }) => Promise<{ job: GenerationJobView; items: GenerationJobItem[] }> = async (options) => {
        const job = makeJob(`canvas-${++jobSeq}`);
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys ?? [] };
    };
    const env: Record<string, unknown> = {
        sharedBackground: shared?.background ?? new Set<string>(),
        sharedHandoffs: shared?.handoffs ?? new Map(),
        sharedTexts: shared ? (shared.texts ??= new Map()) : new Map(),
        canvasHandoffVersion: 0,
        setCanvasHandoffVersion: () => {},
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
        window: { dispatchEvent: () => true, setTimeout, clearTimeout, requestAnimationFrame: (fn: Function) => setTimeout(fn, 0) },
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
        isNodeDragging: false,
        historyRef: { current: { past: [], future: [] } }, lastHistoryRef: { current: null },
        historyCommitTimerRef: { current: null }, setHistoryState: () => {},
        recoveringCanvasSubmissionsRef: { current: new Map() },
        resumedCanvasTaskIdsRef: { current: new Set() },
        selectedNodeIdsRef: { current: new Set() }, selectedConnectionIdsRef: { current: new Set() },
        AbortSignal,
        resolveGenerationModels: async () => ["cand::mj"],
        readModelProtocol: () => ({ apiFormat: "midjourney_ii", supportsWorkflowId: false, mixed: false }),
        assertImagePricingProtocol, loadUserModelProtocol, updateUserModelProtocol, modelProtocolPendingText, canvasNodePrompt, canvasNodeGenerationMode, findUserModel, estimateUserModelCost, useUserModelStore, videoTier, clampVideoSeconds,
        resolvePricedGenerationModels: async () => ["cand::mj"], prepareImageJobReferences, validateVideoJobConfig: () => {}, createVideoReferencePreparation, assertMidjourneyPricing: async () => {}, resolveModelRequestConfig,
        synchronizeImageCandidateChannels: async (channels: unknown) => channels,
        maskEditPreparationRef: { current: null }, setMaskEditNodeId: () => {},
        setRunningNodeId: (value: string | null | ((current: string | null) => string | null)) => {
            runningNodeId = typeof value === "function" ? value(runningNodeId) : value;
        },
        setNodes: (updater: (prev: CanvasNode[]) => CanvasNode[]) => {
            nodesRef.current = updater(nodesRef.current.map((node) => ({ position: { x: 0, y: 0 }, width: 100, height: 100, ...node })));
            for (const node of nodesRef.current) {
                const operationId = node.metadata.generationOperationId;
                const key = operationId ? `project:${node.id}:${operationId}` : "";
                const pending = pendingIntentSaves.current.get(key);
                if (node.metadata.generationSubmissionPending && pending && pending.submitId === node.metadata.generationSubmitId && pending.phase === (node.metadata as any).generationSubmitPhase) {
                    pending.resolve(true);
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
        GenerationJobTerminalError,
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
        resolveCanvasImageReferences, findRetrySourceNode: () => null, hasNodeGenerationInput, restoreNodeGenerationContext, referenceUrl, midjourneyActionRetry, mjActionRetryRef: { current: null },
        getNodeDefinition: () => undefined,
        connectionsRef: { current: [] },
        buildNodeGenerationContext: () => ({ prompt: "a cat", referenceImages: [], referenceVideos: [], referenceAudios: [] }),
        hydrateNodeGenerationContext: async (value: unknown) => value,
        getTextGenerationCount, buildNodeGenerationInputs,
        confirmGenerationCancel: (_key: string, _targets: unknown, cancel: Function) => cancel(),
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
        runGroup: (node: CanvasNode) => Promise<void>;
        handleRetryNode: (node: CanvasNode) => Promise<void>;
        handleGenerateNode: (id: string, mode: string, prompt: string, onSubmitted?: () => void) => Promise<void>;
        runCanvasMediaJob: (nodeId: string, operationId: string, signal: AbortSignal, models: string[], details: any, request: Function) => Promise<void>;
        maskEditImageNode: (node: CanvasNode, payload: { prompt: string; maskDataUrl: string }) => Promise<void>;
        applyCanvasOutcome: (owner: unknown, outcome: unknown) => void;
        runCanvasVideoGeneration: (params: unknown) => Promise<void>;
        pollCanvasGenerationTask: (id: string, manual?: boolean) => Promise<void>;
        backgroundCanvasTaskKeys: Set<string>;
        backgroundCanvasTaskKey: (projectId: string, owner: any) => string;
        finishCanvasTask: (owner: unknown, outcome: unknown) => void;
        canvasOperationHandoffs: Map<string, { owner?: { nodeId: string; task: { id: string }; operationId?: string }; outcome?: unknown; cancellationPending: boolean; rejected?: string }>;
        reconcileCanvasTaskHandoff: (nodeId: string, operationId: string, entering?: boolean) => void;
        stopGenerationByRunningId: (runningId: string) => void;
        confirmStopGeneration: (nodeId: string) => void;
        settleCanceledCanvasTask: (owner: unknown) => void;
        deleteNodes: (ids: Set<string>) => void;
        deleteSelection: () => void;
        handleNodePromptChange: (id: string, prompt: string) => void;
        handleNodeContentChange: (id: string, content: string) => void;
        canvasTextSaveReceipt: (nodes: CanvasNodeData[], projectId: string, userId?: string) => () => void;
    }>(code, env, "{ runGroup, handleRetryNode, handleMjAction, maskEditImageNode, confirmStopGeneration, settleCanceledCanvasTask, stopGenerationByRunningId, handleGenerateNode, handleNodePromptChange, handleNodeContentChange, canvasTextSaveReceipt, runCanvasMediaJob, pollCanvasGenerationTask, backgroundCanvasTaskKeys, backgroundCanvasTaskKey, applyCanvasOutcome, runCanvasVideoGeneration, finishCanvasTask, canvasOperationHandoffs, reconcileCanvasTaskHandoff, deleteNodes, deleteSelection }");
    env.canvasTextSaveReceipt = api.canvasTextSaveReceipt;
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

test("失败重试正常收到回执：提交前更新并持久化新 submitId、模型与 Grok 实际档位", async () => {
    const h = createHarness();
    h.setCandidateFormat("grok");
    h.setActiveUserModel({ id: "grok", name: "Grok 图像", creditCost: 2, billingMode: "per_call", priceTiers: { "1K|low": 1, "1K|medium": 5 } });
    h.env.model = "um:grok";
    h.env.effectiveConfig = { imageModel: "um:grok", model: "um:grok", count: "1", quality: "medium", resolution: "2K", size: "9:16", nodeRegenerateBehavior: "overwrite" };
    h.setLog([{ id: "item", status: "failed", jobId: "old-job", error: "上游失败", requestMeta: { submitId: "old-submit-A", model: "Grok 图像", userModelId: "grok", quality: "low", resolution: "1K", size: "9:16" } }]);
    let requestSubmitId = "";
    let metaAtRequest: Record<string, unknown> | undefined;
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { submitId?: string; onSubmitted?: (job: GenerationJobView) => void } | undefined;
        requestSubmitId = options?.submitId || "";
        metaAtRequest = h.logsRef.current[0].items[0].requestMeta ? { ...h.logsRef.current[0].items[0].requestMeta } : undefined;
        const job = makeJob("retry-ok");
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys || [] };
    };
    await h.api.retryImageItem("log", "item");
    const item = h.logsRef.current[0].items[0];
    expect(requestSubmitId).not.toBe("old-submit-A");
    expect(metaAtRequest).toMatchObject({ submitId: requestSubmitId, model: "Grok 图像", userModelId: "grok", quality: "medium", resolution: "2K", size: "9:16" });
    expect(item.requestMeta).toMatchObject({ submitId: requestSubmitId, model: "Grok 图像", quality: "medium", resolution: "2K" });
    expect(h.persisted.some((entry) => entry.submitId === requestSubmitId && entry.requestMeta?.quality === "medium" && entry.requestMeta?.resolution === "2K")).toBe(true);
});

test("失败重试回执丢失：恢复按新 submitId 与新档位核对，不再查旧键/显示旧档位", async () => {
    const h = createHarness();
    h.setCandidateFormat("grok");
    h.setActiveUserModel({ id: "grok", name: "Grok 图像", creditCost: 2, billingMode: "per_call", priceTiers: { "1K|low": 1, "1K|medium": 5 } });
    h.env.model = "um:grok";
    h.env.effectiveConfig = { imageModel: "um:grok", model: "um:grok", count: "1", quality: "medium", resolution: "2K", size: "9:16", nodeRegenerateBehavior: "overwrite" };
    h.setLog([{ id: "item", status: "failed", jobId: "old-job", error: "上游失败", requestMeta: { submitId: "old-submit-A", model: "Grok 图像", userModelId: "grok", quality: "low", resolution: "1K", size: "9:16" } }]);
    let requestSubmitId = "";
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { submitId?: string } | undefined;
        requestSubmitId = options?.submitId || "";
        throw new GenerationSubmissionError("uncertain", "network lost");
    };
    await h.api.retryImageItem("log", "item");
    const item = h.logsRef.current[0].items[0];
    expect(requestSubmitId).not.toBe("old-submit-A");
    expect(item.status).toBe("creating");
    expect(item.jobId).toBeUndefined();
    // 恢复 effect 只读 requestMeta.submitId，因此必须已切到本次真正提交的新键与实际档位。
    expect(item.requestMeta).toMatchObject({ submitId: requestSubmitId, quality: "medium", resolution: "2K", model: "Grok 图像" });
    expect(h.persisted.some((entry) => entry.submitId === requestSubmitId && entry.requestMeta?.quality === "medium" && entry.requestMeta?.resolution === "2K")).toBe(true);
});

test("快速创作仅参考图+空提示词：Grok 允许进入请求构造，其它协议仍前置拒绝", async () => {
    const h = createHarness();
    h.setCandidateFormat("grok");
    h.setActiveUserModel({ id: "grok", name: "Grok 图像", creditCost: 2, billingMode: "per_call", priceTiers: { "1K|low": 1, "1K|medium": 5 } });
    h.setLog([]);
    h.env.activeLogId = null;
    h.env.model = "um:grok";
    h.env.count = 1;
    h.env.effectiveCount = 1;
    h.env.effectiveConfig = { imageModel: "um:grok", model: "um:grok", count: "1", quality: "auto", resolution: "auto", size: "auto", nodeRegenerateBehavior: "overwrite" };
    h.env.references = [{ id: "ref", name: "ref.png", type: "image/png", dataUrl: "data:image/png;base64,AAA" }];
    let requestText: string | undefined;
    h.env.requestImageJob = async (...args: unknown[]) => {
        requestText = String(args[1] ?? "");
        const options = args[4] as { onSubmitted?: (job: GenerationJobView) => void } | undefined;
        const job = makeJob("grok-empty-prompt");
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys || [] };
    };
    await h.api.generate("");
    expect(requestText).toBe("");
    expect(h.messages.some((text) => text.includes("请先描述"))).toBe(false);
    expect(h.logsRef.current[0]?.items[0]?.requestMeta).toMatchObject({ quality: "medium", resolution: "1K", size: "auto" });

    const other = createHarness();
    other.setCandidateFormat("openai");
    other.setActiveUserModel({ id: "gpt", name: "GPT", creditCost: 2, billingMode: "per_call", priceTiers: {} });
    other.setLog([]);
    other.env.activeLogId = null;
    other.env.model = "um:gpt";
    other.env.count = 1;
    other.env.effectiveCount = 1;
    other.env.effectiveConfig = { imageModel: "um:gpt", model: "um:gpt", count: "1", quality: "auto", resolution: "auto", size: "auto", nodeRegenerateBehavior: "overwrite" };
    other.env.references = [{ id: "ref", name: "ref.png", type: "image/png", dataUrl: "data:image/png;base64,AAA" }];
    await other.api.generate("");
    expect(other.imageCalls).toHaveLength(0);
    expect(other.messages.some((text) => text.includes("请先描述"))).toBe(true);
});

test("生成切换候选前：requestMeta 同步新 submitId 与 Grok 归一化档位", async () => {
    const h = createHarness();
    h.setCandidateFormat("grok");
    h.setActiveUserModel({ id: "grok", name: "Grok 图像", creditCost: 2, billingMode: "per_call", priceTiers: { "1K|low": 1, "1K|medium": 5 } });
    h.setLog([]);
    h.env.activeLogId = null;
    h.env.model = "um:grok";
    h.env.count = 1;
    h.env.effectiveCount = 1;
    h.env.effectiveConfig = { imageModel: "um:grok", model: "um:grok", count: "1", quality: "auto", resolution: "auto", size: "auto", nodeRegenerateBehavior: "overwrite" };
    h.env.references = [{ id: "ref", name: "ref.png", type: "image/png", dataUrl: "data:image/png;base64,AAA" }];
    const calls: Array<{ submitId?: string; meta?: Record<string, unknown> }> = [];
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { submitId?: string; onSubmitted?: (job: GenerationJobView) => void } | undefined;
        calls.push({ submitId: options?.submitId, meta: h.logsRef.current[0].items[0].requestMeta ? { ...h.logsRef.current[0].items[0].requestMeta } : undefined });
        if (calls.length === 1) throw new Error("渠道暂时不可用");
        const job = makeJob("cand2-ok");
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys || [] };
    };
    await h.api.generate("");
    expect(calls).toHaveLength(2);
    expect(calls[0].submitId).not.toBe("");
    expect(calls[1].submitId).not.toBe(calls[0].submitId);
    expect(calls[1].meta).toMatchObject({ submitId: calls[1].submitId, model: "Grok 图像", quality: "medium", resolution: "1K" });
    expect(h.logsRef.current[0].items[0].requestMeta).toMatchObject({ submitId: calls[1].submitId, quality: "medium", resolution: "1K" });
});

test("失败图片连点两次重试：候选解析期间同步占用条目锁，只提交一次", async () => {
    const h = createHarness();
    h.setCandidateFormat("grok");
    h.setActiveUserModel({ id: "grok", name: "Grok 图像", creditCost: 2, billingMode: "per_call", priceTiers: { "1K|low": 1, "1K|medium": 5 } });
    h.setLog([{ id: "item", status: "failed", jobId: "old-job", error: "上游失败", requestMeta: { submitId: "old-submit-A", model: "Grok 图像", userModelId: "grok", quality: "low", resolution: "1K", size: "9:16" } }]);
    h.env.model = "um:grok";
    h.env.count = 1;
    h.env.effectiveConfig = { imageModel: "um:grok", model: "um:grok", count: "1", quality: "medium", resolution: "2K", size: "9:16", nodeRegenerateBehavior: "overwrite" };
    let releaseCandidates: ((value: Array<{ modelId: string; channelId: string; modelName: string; apiFormat: string }>) => void) | undefined;
    h.env.resolveUserModelCandidates = () => new Promise((resolve) => {
        releaseCandidates = resolve;
    });
    const submitted: string[] = [];
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { submitId?: string; onSubmitted?: (job: GenerationJobView) => void } | undefined;
        submitted.push(options?.submitId || "");
        const job = makeJob("retry-once");
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys || [] };
    };
    const first = h.api.retryImageItem("log", "item");
    await waitFor(() => Boolean(releaseCandidates));
    const second = h.api.retryImageItem("log", "item");
    await second;
    expect(submitted).toHaveLength(0);
    expect(h.logsRef.current[0].items[0].status).toBe("failed");
    releaseCandidates!([{ modelId: "cand1::mj", channelId: "c", modelName: "grok", apiFormat: "grok" }]);
    await first;
    expect(submitted).toHaveLength(1);
    expect(submitted[0]).not.toBe("old-submit-A");
    expect(h.logsRef.current[0].items[0].status).toBe("success");
});

test("重试提交前等待记录保存完成：保存期间不发 POST，完成后才带新提交号请求", async () => {
    const h = createHarness();
    h.setCandidateFormat("grok");
    h.setActiveUserModel({ id: "grok", name: "Grok 图像", creditCost: 2, billingMode: "per_call", priceTiers: { "1K|low": 1, "1K|medium": 5 } });
    h.setLog([{ id: "item", status: "failed", jobId: "old-job", error: "上游失败", requestMeta: { submitId: "old-submit-A", model: "Grok 图像", userModelId: "grok", quality: "low", resolution: "1K", size: "9:16" } }]);
    h.env.model = "um:grok";
    h.env.count = 1;
    h.env.effectiveConfig = { imageModel: "um:grok", model: "um:grok", count: "1", quality: "medium", resolution: "2K", size: "9:16", nodeRegenerateBehavior: "overwrite" };
    let releasePersist: (() => void) | undefined;
    const events: string[] = [];
    h.env.persistLogNow = async () => {
        events.push("save-start");
        await new Promise<void>((resolve) => {
            releasePersist = resolve;
        });
        events.push("save-done");
    };
    let submitted = "";
    h.env.requestImageJob = async (...args: unknown[]) => {
        events.push("request");
        const options = args[4] as { submitId?: string; onSubmitted?: (job: GenerationJobView) => void } | undefined;
        submitted = options?.submitId || "";
        const job = makeJob("retry-after-save");
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys || [] };
    };
    const running = h.api.retryImageItem("log", "item");
    await waitFor(() => Boolean(releasePersist));
    await Promise.resolve();
    expect(events).toEqual(["save-start"]);
    expect(submitted).toBe("");
    const duringWait = h.logsRef.current[0].items[0];
    expect(duringWait.status).toBe("creating");
    expect(duringWait.requestMeta).toMatchObject({ model: "Grok 图像", quality: "medium", resolution: "2K" });
    const submitB = duringWait.requestMeta?.submitId;
    expect(submitB).not.toBe("old-submit-A");
    releasePersist!();
    await running;
    expect(events).toEqual(["save-start", "save-done", "request"]);
    expect(submitted).toBe(submitB);
    expect(h.logsRef.current[0].items[0].requestMeta?.submitId).toBe(submitB);
});

test("重试等待记录保存期间被取消：保存完成后复查 signal，不发出 POST", async () => {
    const h = createHarness();
    h.setCandidateFormat("grok");
    h.setActiveUserModel({ id: "grok", name: "Grok 图像", creditCost: 2, billingMode: "per_call", priceTiers: { "1K|low": 1, "1K|medium": 5 } });
    h.setLog([{ id: "item", status: "failed", jobId: "old-job", error: "上游失败", requestMeta: { submitId: "old-submit-A", model: "Grok 图像", userModelId: "grok", quality: "low", resolution: "1K", size: "9:16" } }]);
    h.env.model = "um:grok";
    h.env.count = 1;
    h.env.effectiveConfig = { imageModel: "um:grok", model: "um:grok", count: "1", quality: "medium", resolution: "2K", size: "9:16", nodeRegenerateBehavior: "overwrite" };
    let releasePersist: (() => void) | undefined;
    h.env.persistLogNow = async () => {
        await new Promise<void>((resolve) => {
            releasePersist = resolve;
        });
    };
    let requested = false;
    h.env.requestImageJob = async () => {
        requested = true;
        throw new Error("should not request");
    };
    const running = h.api.retryImageItem("log", "item");
    await waitFor(() => Boolean(releasePersist));
    (h.env.itemCanceledRef as { current: Set<string> }).current.add("log:item");
    h.itemAbortsRef.current.get("log:item")?.abort();
    releasePersist!();
    await running;
    expect(requested).toBe(false);
    expect(h.logsRef.current[0].items[0].status).toBe("failed");
    expect(h.logsRef.current[0].items[0].jobId).toBeUndefined();
});

test("批量生成混合失败：明确 402 的条目保持 failed，只按 submitId 核对回执丢失的条目", async () => {
    const h = createHarness();
    h.setCandidateFormat("openai");
    h.setActiveUserModel({ id: "gpt", name: "GPT", creditCost: 2, billingMode: "per_call", priceTiers: {} });
    h.setLog([]);
    h.env.activeLogId = null;
    h.env.model = "um:gpt";
    h.env.count = 2;
    h.env.effectiveCount = 2;
    h.env.effectiveConfig = { imageModel: "um:gpt", model: "um:gpt", count: "2", quality: "auto", resolution: "auto", size: "auto", nodeRegenerateBehavior: "overwrite" };
    let calls = 0;
    let submitA = "";
    let submitB = "";
    h.env.requestImageJob = async (...args: unknown[]) => {
        calls += 1;
        const options = args[4] as { submitId?: string } | undefined;
        const submitId = options?.submitId || "";
        if (calls === 1) {
            submitA = submitId;
            throw new GenerationSubmissionError("rejected", "点数不足（HTTP 402）", 402);
        }
        submitB = submitId;
        throw new GenerationSubmissionError("uncertain", "network lost");
    };
    const queried: string[] = [];
    h.env.getGenerationJobBySubmitId = async (key: string) => {
        queried.push(key);
        return key === submitB ? makeJob("job-B") : null;
    };
    const jobB = makeJob("job-B");
    h.setRefreshJob(jobB);
    await h.api.generate("a cat");
    await waitFor(() => h.logsRef.current[0]?.items.some((item) => item.jobId === "job-B" && item.status === "success"));
    const items = h.logsRef.current[0].items;
    expect(items).toHaveLength(2);
    const failed = items.find((item) => item.requestMeta?.submitId === submitA);
    const recovered = items.find((item) => item.requestMeta?.submitId === submitB);
    expect(failed?.status).toBe("failed");
    expect(failed?.error).toContain("点数不足");
    expect(failed?.jobId).toBeUndefined();
    expect(recovered?.status).toBe("success");
    expect(recovered?.jobId).toBe("job-B");
    expect(queried).toEqual([submitB]);
    expect(queried).not.toContain(submitA);
    expect(h.messages.some((text) => text.includes("提交结果待确认"))).toBe(false);
    expect(h.env.submissionState).toMatchObject({ phase: "accepted" });
    expect((h.env.submitLockRef as { current: boolean }).current).toBe(false);
    expect(h.removedPending).toContain(submitB);
});

test("首次生成等待记录保存时取消条目：不切换第二候选继续生成", async () => {
    const h = createHarness();
    h.setCandidateFormat("grok");
    h.setActiveUserModel({ id: "grok", name: "Grok 图像", creditCost: 2, billingMode: "per_call", priceTiers: { "1K|low": 1, "1K|medium": 5 } });
    h.setLog([]);
    h.env.activeLogId = null;
    h.env.model = "um:grok";
    h.env.count = 1;
    h.env.effectiveCount = 1;
    h.env.effectiveConfig = { imageModel: "um:grok", model: "um:grok", count: "1", quality: "medium", resolution: "2K", size: "9:16", nodeRegenerateBehavior: "overwrite" };
    const basePersist = h.env.persistLogNow as (logId: string) => Promise<void>;
    let releaseSave: (() => void) | undefined;
    h.env.persistLogNow = async (logId: string) => {
        await new Promise<void>((resolve) => {
            releaseSave = resolve;
        });
        await basePersist(logId);
    };
    let requests = 0;
    h.env.requestImageJob = async () => {
        requests += 1;
        throw new Error("should not request");
    };
    const running = h.api.generate("a cat");
    await waitFor(() => Boolean(releaseSave));
    const log = h.logsRef.current[0];
    const item = log.items[0];
    expect(item.submissionPhase).toBe("preparing");
    expect(item.status).toBe("creating");
    h.api.cancelImageItem(log.id, item.id);
    releaseSave!();
    await running;
    expect(requests).toBe(0);
    expect(h.logsRef.current[0].items).toHaveLength(1);
    expect(h.logsRef.current[0].items[0].status).toBe("failed");
    expect(h.logsRef.current[0].items[0].error).toContain("已取消");
    expect((h.env.submitLockRef as { current: boolean }).current).toBe(false);
    expect(h.env.submissionState).toMatchObject({ phase: "rejected" });
});

test("批量 A 成功 + B 回执丢失后找回：不再停在 verifying/锁定", async () => {
    const h = createHarness();
    h.setCandidateFormat("openai");
    h.setActiveUserModel({ id: "gpt", name: "GPT", creditCost: 2, billingMode: "per_call", priceTiers: {} });
    h.setLog([]);
    h.env.activeLogId = null;
    h.env.model = "um:gpt";
    h.env.count = 2;
    h.env.effectiveCount = 2;
    h.env.effectiveConfig = { imageModel: "um:gpt", model: "um:gpt", count: "2", quality: "auto", resolution: "auto", size: "auto", nodeRegenerateBehavior: "overwrite" };
    let calls = 0;
    let submitB = "";
    h.env.requestImageJob = async (...args: unknown[]) => {
        calls += 1;
        const options = args[4] as { submitId?: string; onSubmitted?: (job: GenerationJobView) => void } | undefined;
        if (calls === 1) {
            const job = makeJob("job-A");
            options?.onSubmitted?.(job);
            return { job, items: job.storageKeys || [] };
        }
        submitB = options?.submitId || "";
        throw new GenerationSubmissionError("uncertain", "network lost");
    };
    h.env.getGenerationJobBySubmitId = async (key: string) => (key === submitB ? makeJob("job-B") : null);
    h.setRefreshJob(makeJob("job-B"));
    await h.api.generate("a cat");
    await waitFor(() => h.logsRef.current[0]?.items.some((item) => item.jobId === "job-B" && item.status === "success"));
    expect(h.logsRef.current[0].items.map((item) => item.status)).toEqual(["success", "success"]);
    expect(h.env.submissionState).toMatchObject({ phase: "accepted" });
    expect((h.env.submitLockRef as { current: boolean }).current).toBe(false);
    expect(h.removedPending).toContain(submitB);
});

test("批量 A 已提交但执行失败 + B 回执丢失后找回：按钮仍能结束 verifying", async () => {
    const h = createHarness();
    h.setCandidateFormat("openai");
    h.setActiveUserModel({ id: "gpt", name: "GPT", creditCost: 2, billingMode: "per_call", priceTiers: {} });
    h.setLog([]);
    h.env.activeLogId = null;
    h.env.model = "um:gpt";
    h.env.count = 2;
    h.env.effectiveCount = 2;
    h.env.effectiveConfig = { imageModel: "um:gpt", model: "um:gpt", count: "2", quality: "auto", resolution: "auto", size: "auto", nodeRegenerateBehavior: "overwrite" };
    let calls = 0;
    let submitB = "";
    h.env.requestImageJob = async (...args: unknown[]) => {
        calls += 1;
        const options = args[4] as { submitId?: string; onSubmitted?: (job: GenerationJobView) => void } | undefined;
        if (calls === 1) {
            const job = makeJob("job-A");
            options?.onSubmitted?.(job);
            throw new Error("上游生成失败");
        }
        submitB = options?.submitId || "";
        throw new GenerationSubmissionError("uncertain", "network lost");
    };
    h.env.getGenerationJobBySubmitId = async (key: string) => (key === submitB ? makeJob("job-B") : null);
    h.setRefreshJob(makeJob("job-B"));
    await h.api.generate("a cat");
    await waitFor(() => h.logsRef.current[0]?.items.some((item) => item.jobId === "job-B" && item.status === "success"));
    expect(h.logsRef.current[0].items.map((item) => item.status)).toEqual(["failed", "success"]);
    expect(h.env.submissionState).toMatchObject({ phase: "accepted" });
    expect((h.env.submitLockRef as { current: boolean }).current).toBe(false);
});

test("提交阶段持久化：先落 preparing，真正发包前切 submitting 并等待保存", async () => {
    const h = createHarness();
    h.setCandidateFormat("grok");
    h.setActiveUserModel({ id: "grok", name: "Grok 图像", creditCost: 2, billingMode: "per_call", priceTiers: { "1K|low": 1, "1K|medium": 5 } });
    h.setLog([{ id: "item", status: "failed", jobId: "old-job", error: "上游失败", requestMeta: { submitId: "old-submit-A", model: "Grok 图像", userModelId: "grok", quality: "low", resolution: "1K", size: "9:16" } }]);
    h.env.model = "um:grok";
    h.env.count = 1;
    h.env.effectiveConfig = { imageModel: "um:grok", model: "um:grok", count: "1", quality: "medium", resolution: "2K", size: "9:16", nodeRegenerateBehavior: "overwrite" };
    const basePersist = h.env.persistLogNow as (logId: string) => Promise<void>;
    const savedPhases: string[] = [];
    h.env.persistLogNow = async (logId: string) => {
        const current = h.logsRef.current[0].items[0];
        savedPhases.push(String(current.submissionPhase || "none"));
        await basePersist(logId);
    };
    const phasesAtRequest: string[] = [];
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { submitId?: string; onBeforePost?: () => Promise<void>; onSubmitted?: (job: GenerationJobView) => void } | undefined;
        await options?.onBeforePost?.();
        phasesAtRequest.push(String(h.logsRef.current[0].items[0].submissionPhase));
        const job = makeJob("phase-job");
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys || [] };
    };
    await h.api.retryImageItem("log", "item");
    expect(savedPhases.slice(0, 2)).toEqual(["preparing", "submitting"]);
    expect(phasesAtRequest).toEqual(["submitting"]);
    expect(h.logsRef.current[0].items[0].status).toBe("success");
    expect(h.logsRef.current[0].items[0].submissionPhase).toBeUndefined();
});

test("首次生成初始落库记录即带 preparing：刷新不会把尚未发包的 creating 误判为已提交", async () => {
    const h = createHarness();
    h.setCandidateFormat("openai");
    h.setActiveUserModel({ id: "gpt", name: "GPT", creditCost: 2, billingMode: "per_call", priceTiers: {} });
    h.setLog([]);
    h.env.activeLogId = null;
    h.env.model = "um:gpt";
    h.env.count = 1;
    h.env.effectiveCount = 1;
    h.env.effectiveConfig = { imageModel: "um:gpt", model: "um:gpt", count: "1", quality: "auto", resolution: "auto", size: "auto", nodeRegenerateBehavior: "overwrite" };
    const saved: Array<{ items?: Array<Record<string, unknown>> }> = [];
    h.env.logStore = { setItem: (_id: string, value: { items?: Array<Record<string, unknown>> }) => { saved.push(JSON.parse(JSON.stringify(value))); return Promise.resolve(); } };
    h.env.persistLogNow = async (id: string) => { await (h.env.logStore as any).setItem(id, h.logsRef.current.find((log) => log.id === id)); };
    h.env.persistLog = (id: string) => { void (h.env.persistLogNow as Function)(id); };
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { onSubmitted?: (job: GenerationJobView) => void } | undefined;
        const job = makeJob("initial-prep");
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys || [] };
    };
    await h.api.generate("a cat");
    expect(saved.length).toBeGreaterThan(0);
    expect(saved[0].items?.[0]).toMatchObject({ status: "creating", submissionPhase: "preparing" });
    expect(saved[0].items?.[0]?.requestMeta).toMatchObject({ submitId: expect.any(String) });
});

test("重试候选查询期间切换页面：候选返回后也不提交任务", async () => {
    const h = createHarness();
    h.setCandidateFormat("grok");
    h.setActiveUserModel({ id: "grok", name: "Grok 图像", creditCost: 2, billingMode: "per_call", priceTiers: { "1K|low": 1, "1K|medium": 5 } });
    h.setLog([{ id: "item", status: "failed", jobId: "old-job", error: "上游失败", requestMeta: { submitId: "old-submit-A", model: "Grok 图像", userModelId: "grok", quality: "low", resolution: "1K", size: "9:16" } }]);
    h.env.model = "um:grok";
    h.env.count = 1;
    h.env.effectiveConfig = { imageModel: "um:grok", model: "um:grok", count: "1", quality: "medium", resolution: "2K", size: "9:16", nodeRegenerateBehavior: "overwrite" };
    let releaseCandidates: ((value: Array<{ modelId: string; channelId: string; modelName: string; apiFormat: string }>) => void) | undefined;
    h.env.resolveUserModelCandidates = () => new Promise((resolve) => {
        releaseCandidates = resolve;
    });
    let requests = 0;
    h.env.requestImageJob = async () => {
        requests += 1;
        throw new Error("should not request");
    };
    const running = h.api.retryImageItem("log", "item");
    await waitFor(() => Boolean(releaseCandidates));
    (h.env.unmountingRef as { current: boolean }).current = true;
    releaseCandidates!([{ modelId: "cand1::mj", channelId: "c", modelName: "grok", apiFormat: "grok" }]);
    await running;
    expect(requests).toBe(0);
    expect(h.logsRef.current[0].items[0].status).toBe("failed");
});

test("取消 + 回执丢失 + 找回运行中任务：单张取消必须补发取消接口，不能展示成功", async () => {
    const { h, request } = createGrokRaceHarness();
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { signal?: AbortSignal; submitId?: string; onPostStarted?: () => void } | undefined;
        request.submitId = options?.submitId || "";
        request.started = true;
        options?.onPostStarted?.();
        await new Promise<never>((_resolve, reject) => {
            const fail = () => reject(new GenerationSubmissionError("uncertain", "network lost"));
            if (options?.signal?.aborted) fail();
            else options?.signal?.addEventListener("abort", fail, { once: true });
        });
    };
    h.env.getGenerationJobBySubmitId = async (key: string) => (key === request.submitId ? makeJob("lost-job", { status: "running" }) : null);
    const running = h.api.generate("a cat");
    await waitFor(() => request.started);
    const item = h.logsRef.current[0].items[0];
    h.api.cancelImageItem(h.logsRef.current[0].id, item.id);
    await running;
    await waitFor(() => h.cancelCalls.length === 1 && h.logsRef.current[0].items[0].status === "failed");
    expect(h.cancelCalls).toEqual(["lost-job"]);
    const finalItem = h.logsRef.current[0].items[0];
    expect(finalItem.status).toBe("failed");
    expect(finalItem.error).toBe("已取消生成");
    expect(finalItem.cancelPending).toBe(false);
    expect(hasUnresolvedSubmissions(h.logsRef.current)).toBe(false);
    expect((h.env.submitLockRef as { current: boolean }).current).toBe(false);
    expect(h.removedPending).toContain(request.submitId);
});

test("全局停止 + 回执丢失 + 找回运行中任务：必须补发取消接口并解锁", async () => {
    const { h, request } = createGrokRaceHarness();
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { signal?: AbortSignal; submitId?: string; onPostStarted?: () => void } | undefined;
        request.submitId = options?.submitId || "";
        request.started = true;
        options?.onPostStarted?.();
        await new Promise<never>((_resolve, reject) => {
            const fail = () => reject(new GenerationSubmissionError("uncertain", "network lost"));
            if (options?.signal?.aborted) fail();
            else options?.signal?.addEventListener("abort", fail, { once: true });
        });
    };
    h.env.getGenerationJobBySubmitId = async (key: string) => (key === request.submitId ? makeJob("lost-job", { status: "running" }) : null);
    const running = h.api.generate("a cat");
    await waitFor(() => request.started);
    h.api.stop();
    await running;
    await waitFor(() => h.cancelCalls.length === 1 && h.logsRef.current[0].items[0].status === "failed");
    expect(h.cancelCalls).toEqual(["lost-job"]);
    expect(h.logsRef.current[0].items[0].status).toBe("failed");
    expect(h.logsRef.current[0].items[0].error).toBe("已取消生成");
    expect(hasUnresolvedSubmissions(h.logsRef.current)).toBe(false);
    expect((h.env.submitLockRef as { current: boolean }).current).toBe(false);
});

test("回执丢失后核对已开始再点取消：迟到 jobId 仍按持久化取消意图补取消", async () => {
    const { h, request } = createGrokRaceHarness();
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { submitId?: string; onPostStarted?: () => void } | undefined;
        request.submitId = options?.submitId || "";
        request.started = true;
        options?.onPostStarted?.();
        throw new GenerationSubmissionError("uncertain", "network lost");
    };
    let lookupEntered = false;
    let releaseLookup: (() => void) | undefined;
    h.env.getGenerationJobBySubmitId = async (key: string) => {
        if (key !== request.submitId) return null;
        lookupEntered = true;
        await new Promise<void>((resolve) => {
            releaseLookup = resolve;
        });
        return makeJob("late-job", { status: "running" });
    };
    const running = h.api.generate("a cat");
    await waitFor(() => lookupEntered);
    const item = h.logsRef.current[0].items[0];
    h.api.cancelImageItem(h.logsRef.current[0].id, item.id);
    expect(h.logsRef.current[0].items[0].cancelPending).toBe(true);
    releaseLookup!();
    await running;
    await waitFor(() => h.cancelCalls.length === 1 && h.logsRef.current[0].items[0].status === "failed");
    expect(h.cancelCalls).toEqual(["late-job"]);
    expect(h.logsRef.current[0].items[0].status).toBe("failed");
    expect(h.logsRef.current[0].items[0].error).toBe("已取消生成");
});

test("取消 + 服务端已经成功：补发取消后按服务端结果展示成功，不误判失败", async () => {
    const { h, request } = createGrokRaceHarness();
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { signal?: AbortSignal; submitId?: string; onPostStarted?: () => void } | undefined;
        request.submitId = options?.submitId || "";
        request.started = true;
        options?.onPostStarted?.();
        await new Promise<never>((_resolve, reject) => {
            const fail = () => reject(new GenerationSubmissionError("uncertain", "network lost"));
            if (options?.signal?.aborted) fail();
            else options?.signal?.addEventListener("abort", fail, { once: true });
        });
    };
    h.env.getGenerationJobBySubmitId = async (key: string) => (key === request.submitId ? makeJob("done-job", { status: "running" }) : null);
    h.env.cancelGenerationJob = async (jobId: string) => {
        h.cancelCalls.push(jobId);
        return makeJob(jobId);
    };
    const running = h.api.generate("a cat");
    await waitFor(() => request.started);
    const item = h.logsRef.current[0].items[0];
    h.api.cancelImageItem(h.logsRef.current[0].id, item.id);
    await running;
    await waitFor(() => h.cancelCalls.length === 1 && h.logsRef.current[0].items[0].status === "success");
    expect(h.cancelCalls).toEqual(["done-job"]);
    expect(h.logsRef.current[0].items[0].status).toBe("success");
    expect(h.logsRef.current[0].items[0].cancelPending).toBe(false);
    expect(h.logsRef.current[0].items[0].error).toBeUndefined();
    expect(hasUnresolvedSubmissions(h.logsRef.current)).toBe(false);
    expect((h.env.submitLockRef as { current: boolean }).current).toBe(false);
});

test("取消 + 服务端明确 402 拒绝：直接 failed 并保留拒绝原因，不进入核对/不阻塞", async () => {
    const { h, request } = createGrokRaceHarness();
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { signal?: AbortSignal; submitId?: string; onPostStarted?: () => void } | undefined;
        request.submitId = options?.submitId || "";
        request.started = true;
        options?.onPostStarted?.();
        await new Promise<never>((_resolve, reject) => {
            const fail = () => reject(new GenerationSubmissionError("rejected", "点数不足（HTTP 402）", 402));
            if (options?.signal?.aborted) fail();
            else options?.signal?.addEventListener("abort", fail, { once: true });
        });
    };
    const lookups: string[] = [];
    h.env.getGenerationJobBySubmitId = async (key: string) => {
        lookups.push(key);
        return null;
    };
    const running = h.api.generate("a cat");
    await waitFor(() => request.started);
    const item = h.logsRef.current[0].items[0];
    h.api.cancelImageItem(h.logsRef.current[0].id, item.id);
    await running;
    const finalItem = h.logsRef.current[0].items[0];
    expect(finalItem.status).toBe("failed");
    expect(finalItem.error).toContain("点数不足");
    expect(finalItem.cancelPending).toBe(false);
    expect(finalItem.submissionPhase).toBeUndefined();
    expect(finalItem.jobId).toBeUndefined();
    expect(lookups).toHaveLength(0);
    expect(h.cancelCalls).toHaveLength(0);
    expect(hasUnresolvedSubmissions(h.logsRef.current)).toBe(false);
    expect((h.env.submitLockRef as { current: boolean }).current).toBe(false);
});

test("全局停止 + 服务端明确 402 拒绝：直接 failed，不留下取消待确认/不阻塞", async () => {
    const { h, request } = createGrokRaceHarness();
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { signal?: AbortSignal; submitId?: string; onPostStarted?: () => void } | undefined;
        request.submitId = options?.submitId || "";
        request.started = true;
        options?.onPostStarted?.();
        await new Promise<never>((_resolve, reject) => {
            const fail = () => reject(new GenerationSubmissionError("rejected", "点数不足（HTTP 402）", 402));
            if (options?.signal?.aborted) fail();
            else options?.signal?.addEventListener("abort", fail, { once: true });
        });
    };
    const lookups: string[] = [];
    h.env.getGenerationJobBySubmitId = async (key: string) => {
        lookups.push(key);
        return null;
    };
    const running = h.api.generate("a cat");
    await waitFor(() => request.started);
    h.api.stop();
    await running;
    const finalItem = h.logsRef.current[0].items[0];
    expect(finalItem.status).toBe("failed");
    expect(finalItem.error).toContain("点数不足");
    expect(finalItem.cancelPending).toBe(false);
    expect(finalItem.submissionPhase).toBeUndefined();
    expect(finalItem.jobId).toBeUndefined();
    expect(lookups).toHaveLength(0);
    expect(h.cancelCalls).toHaveLength(0);
    expect(hasUnresolvedSubmissions(h.logsRef.current)).toBe(false);
    expect((h.env.submitLockRef as { current: boolean }).current).toBe(false);
});

test("preparing 中断后重试：清掉旧提交号并生成新 submitId，不再复用已处理的恢复键", async () => {
    const { h, request } = createGrokRaceHarness();
    const interrupted = preparingInterruptedItemPatch({ requestMeta: { model: "Grok 图像", userModelId: "grok", quality: "medium", resolution: "2K", size: "9:16", submitId: "old-prep-submit" }, cancelPending: false });
    expect(interrupted.requestMeta.submitId).toBeUndefined();
    expect(interrupted.error).toContain("生成准备已中断");
    h.setLog([{ id: "item", status: "failed", error: interrupted.error, requestMeta: interrupted.requestMeta }]);
    let requested = "";
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { submitId?: string } | undefined;
        requested = options?.submitId || "";
        throw new GenerationSubmissionError("uncertain", "network lost");
    };
    await h.api.retryImageItem("log", "item");
    expect(requested).not.toBe("");
    expect(requested).not.toBe("old-prep-submit");
    expect(h.logsRef.current[0].items[0].requestMeta?.submitId).toBe(requested);
    expect(h.logsRef.current[0].items[0].status).toBe("creating");
});

test("失败重试在途取消 + 回执丢失：持久化取消意图且不再尝试下一候选", async () => {
    const { h, request } = createGrokRaceHarness();
    h.setLog([{ id: "item", status: "failed", jobId: "old-job", error: "上游失败", requestMeta: { submitId: "old-submit-A", model: "Grok 图像", userModelId: "grok", quality: "low", resolution: "1K", size: "9:16" } }]);
    let requests = 0;
    h.env.requestImageJob = async (...args: unknown[]) => {
        requests += 1;
        const options = args[4] as { signal?: AbortSignal; submitId?: string; onPostStarted?: () => void } | undefined;
        request.submitId = options?.submitId || "";
        request.started = true;
        options?.onPostStarted?.();
        await new Promise<never>((_resolve, reject) => {
            const fail = () => reject(new GenerationSubmissionError("uncertain", "network lost"));
            if (options?.signal?.aborted) fail();
            else options?.signal?.addEventListener("abort", fail, { once: true });
        });
    };
    const running = h.api.retryImageItem("log", "item");
    await waitFor(() => request.started);
    h.api.cancelImageItem("log", "item");
    await running;
    const item = h.logsRef.current[0].items[0];
    expect(requests).toBe(1);
    expect(item.status).toBe("creating");
    expect(item.cancelPending).toBe(true);
    expect(item.submissionPhase).toBe("submitting");
    expect(item.jobId).toBeUndefined();
    expect(item.requestMeta?.submitId).toBe(request.submitId);
    expect(item.requestMeta?.submitId).not.toBe("old-submit-A");
});

test("核对期间取消成功后再重试：旧取消标记已清除，新操作正常提交（单张+全局停止）", async () => {
    for (const globalStop of [false, true]) {
        const { h, request } = createGrokRaceHarness();
        h.env.requestImageJob = async (...args: unknown[]) => {
            const options = args[4] as { submitId?: string } | undefined;
            request.submitId = options?.submitId || "";
            request.started = true;
            throw new GenerationSubmissionError("uncertain", "network lost");
        };
        let lookupEntered = false;
        let releaseLookup: (() => void) | undefined;
        h.env.getGenerationJobBySubmitId = async (key: string) => {
            if (key !== request.submitId) return null;
            lookupEntered = true;
            await new Promise<void>((resolve) => {
                releaseLookup = resolve;
            });
            return makeJob("lost-job", { status: "running" });
        };
        const running = h.api.generate("a cat");
        await waitFor(() => lookupEntered);
        const log = h.logsRef.current[0];
        const item = log.items[0];
        if (globalStop) h.api.stop();
        else h.api.cancelImageItem(log.id, item.id);
        expect(h.logsRef.current[0].items[0].cancelPending).toBe(true);
        releaseLookup!();
        await running;
        await waitFor(() => h.cancelCalls.length === 1 && h.logsRef.current[0].items[0].status === "failed" && h.logsRef.current[0].items[0].error === "已取消生成");
        const itemCanceledRef = (h.env.itemCanceledRef as { current: Set<string> }).current;
        expect(itemCanceledRef.has(`${log.id}:${item.id}`)).toBe(false);

        let retryRequests = 0;
        let retrySubmit = "";
        h.env.requestImageJob = async (...args: unknown[]) => {
            retryRequests += 1;
            const options = args[4] as { submitId?: string; onSubmitted?: (job: GenerationJobView) => void } | undefined;
            retrySubmit = options?.submitId || "";
            const job = makeJob("retry-after-cancel");
            options?.onSubmitted?.(job);
            return { job, items: job.storageKeys || [] };
        };
        await h.api.retryImageItem(log.id, item.id);
        expect(retryRequests).toBe(1);
        expect(retrySubmit).not.toBe("");
        expect(retrySubmit).not.toBe(request.submitId);
        expect(h.logsRef.current[0].items[0].status).toBe("success");
        expect(itemCanceledRef.has(`${log.id}:${item.id}`)).toBe(false);
    }
});

test("旧任务 A 取消响应迟到：手动刷新终态后重试 B 不被旧回执改失败/再取消", async () => {
    const h = createHarness();
    h.setCandidateFormat("midjourney_ii");
    h.setLog([{ id: "item", status: "waiting", jobId: "job-A", cancelPending: true, requestMeta: { submitId: "submit-A", model: "MJ", userModelId: "mj", quality: "medium", resolution: "1K", size: "1K" }, taskCreatedAt: Date.now() - 1000 }]);
    let releaseCancelA: (() => void) | undefined;
    h.env.cancelGenerationJob = async (jobId: string) => {
        h.cancelCalls.push(jobId);
        await new Promise<void>((resolve) => {
            releaseCancelA = resolve;
        });
        return { ...makeJob(jobId, { storageKeys: [] }), status: "cancelled", result: null };
    };
    const cancelledA = { ...makeJob("job-A", { storageKeys: [], status: "cancelled" }), status: "cancelled" as const, result: null };
    h.setRefreshJob(cancelledA);

    // 新页面恢复续取消 A（响应较慢），同时手动刷新查到 A 已经取消。
    h.api.cancelImageItem("log", "item");
    await waitFor(() => Boolean(releaseCancelA));
    await h.api.refreshImageItem("log", "item");
    let item = h.logsRef.current[0].items[0];
    expect(item.status).toBe("failed");
    expect(item.cancelPending).toBe(false);

    // 重试创建 B，成功后 A 的取消响应才迟到。
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { submitId?: string; onSubmitted?: (job: GenerationJobView) => void } | undefined;
        const job = makeJob("job-B");
        h.imageCalls.push({ model: "mj", text: "a cat", submitId: options?.submitId });
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys || [] };
    };
    await h.api.retryImageItem("log", "item");
    item = h.logsRef.current[0].items[0];
    expect(item.status).toBe("success");
    expect(item.jobId).toBe("job-B");
    expect(item.cancelPending).toBe(false);
    releaseCancelA!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    item = h.logsRef.current[0].items[0];
    expect(item.status).toBe("success");
    expect(item.jobId).toBe("job-B");
    expect(item.cancelPending).toBe(false);
    expect(h.cancelCalls).toEqual(["job-A"]);
    expect(h.imageCalls).toHaveLength(1);
    expect(h.imageCalls[0].submitId).not.toBe("submit-A");
});

test("MJ 动作旧取消响应迟到：A 已被手动刷新确认，重试动作 B 成功后不被改失败/取消", async () => {
    const h = createHarness();
    h.setLog([h.source()]);
    const actionItem: ImageGenerationLogItem = {
        id: "action-A", status: "waiting", jobId: "job-A", cancelPending: true, taskCreatedAt: Date.now() - 1000,
        requestMeta: { submitId: "submit-A", model: "MJ", userModelId: "mj" },
        mjAction: { taskId: "A", customId: "MJ::JOB::upsample::1::abc", label: "U1" },
    };
    h.setLog([h.source(), actionItem]);
    let releaseCancelA: (() => void) | undefined;
    h.env.cancelGenerationJob = async (jobId: string) => {
        h.cancelCalls.push(jobId);
        await new Promise<void>((resolve) => {
            releaseCancelA = resolve;
        });
        return { ...makeJob(jobId, { storageKeys: [] }), status: "cancelled", result: null };
    };
    h.setRefreshJob({ ...makeJob("job-A", { storageKeys: [], status: "cancelled" }), status: "cancelled" as const, result: null });
    h.api.cancelImageItem("log", "action-A");
    await waitFor(() => Boolean(releaseCancelA));
    await h.api.refreshImageItem("log", "action-A");
    expect(h.logsRef.current[0].items[1]).toMatchObject({ status: "failed", cancelPending: false });

    let actionSubmit = "";
    h.env.requestMidjourneyActionJob = async (...args: unknown[]) => {
        const options = args[3] as { submitId?: string; onSubmitted?: (job: GenerationJobView) => void } | undefined;
        actionSubmit = options?.submitId || "";
        h.actionCalls.push({ taskId: String(args[1]), customId: String(args[2]), model: "mj" });
        const job = makeJob("action-job-B");
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys || [] };
    };
    await h.api.retryImageItem("log", "action-A");
    let finalAction = h.logsRef.current[0].items[1];
    expect(finalAction.status).toBe("success");
    expect(finalAction.jobId).toBe("action-job-B");
    expect(actionSubmit).not.toBe("submit-A");
    releaseCancelA!();
    await new Promise((resolve) => setTimeout(resolve, 10));
    finalAction = h.logsRef.current[0].items[1];
    expect(finalAction.status).toBe("success");
    expect(finalAction.jobId).toBe("action-job-B");
    expect(finalAction.cancelPending).toBe(false);
    expect(h.cancelCalls).toEqual(["job-A"]);
    expect(h.actionCalls).toHaveLength(1);
});

test("410 明确过期后清除失效提交号：Grok/MJ 原生普通重试与 MJ 动作重试都换新号", async () => {
    // Grok 与 Midjourney 原生普通图片重试
    for (const format of ["grok", "midjourney_native"]) {
        const { h, request } = createGrokRaceHarness();
        h.setCandidateFormat(format);
        h.setLog([{ id: "item", status: "failed", error: "原提交已过期，请重新发起", requestMeta: { submitId: "expired-A", model: "Grok 图像", userModelId: "grok", quality: "medium", resolution: "2K", size: "9:16" } }]);
        const submits: string[] = [];
        let attempt = 0;
        h.env.requestImageJob = async (...args: unknown[]) => {
            attempt += 1;
            const options = args[4] as { submitId?: string; onSubmitted?: (job: GenerationJobView) => void } | undefined;
            submits.push(options?.submitId || "");
            if (attempt === 1) throw new GenerationSubmissionError("expired", "原提交已过期，请重新发起", 410);
            const job = makeJob("job-new");
            options?.onSubmitted?.(job);
            return { job, items: job.storageKeys || [] };
        };
        await h.api.retryImageItem("log", "item");
        let item = h.logsRef.current[0].items[0];
        expect(item.status).toBe("failed");
        expect(item.error).toMatch(/过期/);
        expect(item.requestMeta?.submitId).toBeUndefined();
        expect(item.requestMeta).toMatchObject({ model: "Grok 图像", quality: "medium", resolution: "2K" });
        await h.api.retryImageItem("log", "item");
        item = h.logsRef.current[0].items[0];
        expect(submits).toHaveLength(2);
        expect(submits[0]).toBe("expired-A");
        expect(submits[1]).not.toBe("expired-A");
        expect(submits[1]).toBeTruthy();
        expect(item.status).toBe("success");
        expect(item.requestMeta?.submitId).toBe(submits[1]);
    }

    // MJ 动作失败重试
    for (const format of ["midjourney_ii", "midjourney_native"]) {
        const h = createHarness();
        h.setCandidateFormat(format);
        const failedAction: ImageGenerationLogItem = {
            id: "failed-action", status: "failed", error: "原提交已过期，请重新发起",
            requestMeta: { submitId: "expired-action-A", model: "MJ", userModelId: "mj", quality: "medium" },
            mjAction: { taskId: "A", customId: "MJ::JOB::upsample::1::abc", label: "U1" },
        };
        h.setLog([h.source(), failedAction]);
        const submits: string[] = [];
        let attempt = 0;
        h.env.requestMidjourneyActionJob = async (...args: unknown[]) => {
            attempt += 1;
            const options = args[3] as { submitId?: string; onSubmitted?: (job: GenerationJobView) => void } | undefined;
            submits.push(options?.submitId || "");
            h.actionCalls.push({ taskId: String(args[1]), customId: String(args[2]), model: "mj" });
            if (attempt === 1) throw new GenerationSubmissionError("expired", "原提交已过期，请重新发起", 410);
            const job = makeJob("action-new");
            options?.onSubmitted?.(job);
            return { job, items: job.storageKeys || [] };
        };
        await h.api.retryImageItem("log", "failed-action");
        let item = h.logsRef.current[0].items[1];
        expect(item.status).toBe("failed");
        expect(item.error).toMatch(/过期/);
        expect(item.requestMeta?.submitId).toBeUndefined();
        expect(item.requestMeta).toMatchObject({ model: "MJ", quality: "medium" });
        await h.api.retryImageItem("log", "failed-action");
        item = h.logsRef.current[0].items[1];
        expect(submits).toHaveLength(2);
        expect(submits[0]).toBe("expired-action-A");
        expect(submits[1]).not.toBe("expired-action-A");
        expect(item.status).toBe("success");
        expect(item.requestMeta?.submitId).toBe(submits[1]);
    }
});

test("按 submitId 核对明确返回 410 过期：清失效提交号，下次手动重试换新号", async () => {
    const { h, request } = createGrokRaceHarness();
    h.setCandidateFormat("grok");
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { submitId?: string } | undefined;
        request.submitId = options?.submitId || "";
        request.started = true;
        throw new GenerationSubmissionError("uncertain", "network lost");
    };
    h.env.getGenerationJobBySubmitId = async () => {
        // 明确 410 不依赖中文“过期”字样：结构化 expired 必须清号。
        throw new GenerationSubmissionError("expired", "Gone", 410);
    };
    await h.api.generate("a cat");
    const log = h.logsRef.current[0];
    let item = log.items[0];
    expect(request.submitId).toBeTruthy();
    expect(item.status).toBe("failed");
    expect(item.error).toMatch(/过期/);
    expect(item.requestMeta?.submitId).toBeUndefined();
    expect(item.requestMeta?.model).toBe("Grok 图像");

    let freshSubmit = "";
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { submitId?: string; onSubmitted?: (job: GenerationJobView) => void } | undefined;
        freshSubmit = options?.submitId || "";
        const job = makeJob("fresh-after-expired");
        options?.onSubmitted?.(job);
        return { job, items: job.storageKeys || [] };
    };
    await h.api.retryImageItem(log.id, item.id);
    item = h.logsRef.current[0].items[0];
    expect(freshSubmit).toBeTruthy();
    expect(freshSubmit).not.toBe(request.submitId);
    expect(item.status).toBe("success");
    expect(item.jobId).toBe("fresh-after-expired");
});

test("核对返回 401 登录已过期：按 uncertain 保留原 submitId，不误清号并继续核对找回", async () => {
    const { h, request } = createGrokRaceHarness();
    h.env.requestImageJob = async (...args: unknown[]) => {
        const options = args[4] as { submitId?: string } | undefined;
        request.submitId = options?.submitId || "";
        throw new GenerationSubmissionError("uncertain", "network lost");
    };
    let lookups = 0;
    h.env.getGenerationJobBySubmitId = async (key: string) => {
        lookups += 1;
        if (lookups === 1) throw new GenerationSubmissionError("uncertain", "登录已过期", 401);
        return key === request.submitId ? makeJob("job-after-login") : null;
    };
    h.setRefreshJob(makeJob("job-after-login"));
    await h.api.generate("a cat");
    await waitFor(() => h.logsRef.current[0]?.items[0]?.status === "success");
    const item = h.logsRef.current[0].items[0];
    expect(lookups).toBe(2);
    expect(item.status).toBe("success");
    expect(item.jobId).toBe("job-after-login");
    expect(item.error).toBeUndefined();
    expect(item.requestMeta?.submitId).toBe(request.submitId);
});

test("同任务手动刷新已确认终态：迟到取消请求超时不得改回 waiting/取消待确认", async () => {
    for (const terminal of ["success", "failed"] as const) {
        const h = createHarness();
        h.setCandidateFormat("midjourney_ii");
        h.setLog([{ id: "item", status: "waiting", jobId: "job-A", cancelPending: true, taskCreatedAt: Date.now() - 1000, requestMeta: { submitId: "submit-A", model: "MJ", userModelId: "mj", quality: "medium", resolution: "1K", size: "1K" } }]);
        let releaseCancel: (() => void) | undefined;
        h.env.cancelGenerationJob = async (jobId: string) => {
            h.cancelCalls.push(jobId);
            await new Promise<void>((_resolve, reject) => {
                releaseCancel = () => reject(new Error("取消接口超时"));
            });
            return makeJob("unreachable", { storageKeys: [] });
        };
        const settled = terminal === "success"
            ? makeJob("job-A", { storageKeys: [{ storageKey: "result-key", bytes: 1, mimeType: "image/png" }] })
            : { ...makeJob("job-A", { storageKeys: [] }), status: "cancelled" as const, result: null };
        h.setRefreshJob(settled);
        h.api.cancelImageItem("log", "item");
        await waitFor(() => h.cancelCalls.length === 1 && Boolean(releaseCancel));
        // 手动刷新先确认终态（success 或 cancelled）。
        await h.api.refreshImageItem("log", "item");
        let item = h.logsRef.current[0].items[0];
        expect(item.status).toBe(terminal);
        expect(item.cancelPending).toBe(false);
        // 原取消请求现在才超时失败：已终态任务不得倒退。
        releaseCancel!();
        await new Promise((resolve) => setTimeout(resolve, 15));
        item = h.logsRef.current[0].items[0];
        expect(item.status).toBe(terminal);
        expect(item.cancelPending).toBe(false);
        expect(item.notice).toBeUndefined();
        if (terminal === "success") {
            expect(item.jobId).toBe("job-A");
            expect(item.image?.storageKey).toBe("result-key");
            expect(item.error).toBeUndefined();
        } else {
            expect(item.error).toBeTruthy();
            expect(item.error).not.toContain("取消确认");
        }
        expect(h.cancelCalls).toEqual(["job-A"]);
        expect((h.env.itemCanceledRef as { current: Set<string> }).current.has("log:item")).toBe(false);
    }
});

test("批量两张回执丢失：A 核对 410 过期后退出，B 下轮找回，A 不得被超时改回 creating", async () => {
    const h = createHarness();
    h.setCandidateFormat("openai");
    h.setActiveUserModel({ id: "gpt", name: "GPT", creditCost: 2, billingMode: "per_call", priceTiers: {} });
    h.setLog([]);
    h.env.activeLogId = null;
    h.env.model = "um:gpt";
    h.env.count = 2;
    h.env.effectiveCount = 2;
    h.env.effectiveConfig = { imageModel: "um:gpt", model: "um:gpt", count: "2", quality: "auto", resolution: "auto", size: "auto", nodeRegenerateBehavior: "overwrite" };
    let requests = 0;
    let submitA = "";
    let submitB = "";
    h.env.requestImageJob = async (...args: unknown[]) => {
        requests += 1;
        const options = args[4] as { submitId?: string } | undefined;
        if (requests === 1) submitA = options?.submitId || "";
        else submitB = options?.submitId || "";
        throw new GenerationSubmissionError("uncertain", "network lost");
    };
    let lookupA = 0;
    let lookupB = 0;
    h.env.getGenerationJobBySubmitId = async (key: string) => {
        if (key === submitA) {
            lookupA += 1;
            throw new GenerationSubmissionError("expired", "原提交已过期，请重新发起", 410);
        }
        if (key === submitB) {
            lookupB += 1;
            return lookupB === 1 ? null : makeJob("job-B");
        }
        return null;
    };
    h.setRefreshJob(makeJob("job-B"));
    await h.api.generate("a cat");
    await waitFor(() => h.logsRef.current[0]?.items.some((item) => item.jobId === "job-B" && item.status === "success"));
    const items = h.logsRef.current[0].items;
    const a = items.find((item) => item.requestMeta?.submitId === submitA || item.error?.includes("过期"));
    const b = items.find((item) => item.requestMeta?.submitId === submitB || item.jobId === "job-B");
    expect(a?.status).toBe("failed");
    expect(a?.error).toMatch(/过期/);
    expect(a?.jobId).toBeUndefined();
    expect(a?.requestMeta?.submitId).toBeUndefined();
    expect(lookupA).toBe(1);
    expect(b?.status).toBe("success");
    expect(b?.jobId).toBe("job-B");
    expect(lookupB).toBe(2);
    expect(hasUnresolvedSubmissions(h.logsRef.current)).toBe(false);
    expect((h.env.submitLockRef as { current: boolean }).current).toBe(false);
});

type SubmitOptions = {
    itemId: string;
    submitId: string;
    onBeforePost: () => Promise<void>;
    onPostStarted: () => void;
    onSubmitted: (job: GenerationJobView) => void;
};

test("共享局部编辑提交：涂抹和半透明笔刷边缘挖空，未选区域不透明，空选区不提交", () => {
    const page = fs.readFileSync(new URL("../src/components/canvas/canvas-node-mask-edit-dialog.tsx", import.meta.url), "utf8");
    const submit = sliceBetween(page, "    const submit = (generate: boolean)", "    return (");
    const mask = page.slice(page.indexOf("function buildEditMask("));
    const data = new Uint8ClampedArray([0, 0, 0, 255, 0, 0, 0, 96, 0, 0, 0, 0]);
    const selection = { width: 3, height: 1, getContext: () => ({ getImageData: () => ({ data: data.slice() }) }) };
    let output: Uint8ClampedArray | undefined;
    const canvas = {
        width: 0, height: 0,
        getContext: () => ({ putImageData: (pixels: ImageData) => { output = pixels.data; } }),
        toDataURL: (type: string) => "data:" + type,
    };
    const calls: unknown[] = [];
    const confirm = runInSandbox<(generate: boolean) => void>(mask + "\n" + submit, {
        prompt: " 修改 ", maskCanvasRef: { current: selection }, document: { createElement: () => canvas },
        t: (key: string) => key, setError: (key: string) => calls.push(key), onConfirm: (value: unknown) => calls.push(value),
    }, "submit");
    confirm(true);
    expect(calls).toEqual([{ prompt: "修改", maskDataUrl: "data:image/png", generate: true }]);
    expect([canvas.width, canvas.height]).toEqual([3, 1]);
    expect([output![3], output![7], output![11]]).toEqual([0, 0, 255]);
    expect([data[3], data[7], data[11]]).toEqual([255, 96, 0]);
    data.fill(0);
    confirm(true);
    expect(calls[1]).toBe("canvas.editors.maskRequired");
});

/** 第84轮：使用实际候选解析/价表更新、页面入口与 JSON/multipart 建任务请求。 */
for (const surface of ["create", "canvas", "group", "quick-retry", "canvas-retry", "quick-mask", "canvas-mask"] as const) for (const from of ["openai", "gemini"] as const) {
    test(`84-P1-1 ${surface}/${from}旧价不得提交，刷新预估后携带冻结版本只扣一次`, async () => {
        const id = `r84-price-${surface}-${from}`, h = round63Canvas(id), savedConfig = useConfigStore.getState().config;
        Object.assign(h.config, { resolution: "auto", size: "16:9", quality: "high" });
        h.config.channels[0].apiFormat = from;
        h.config.channels[0].referenceImageRequestFormat = "form-data";
        const modelId = id + "-image", pricing = { creditCost: 1, billingMode: "per_call", priceTiers: { "2K|high": 4 }, defaultQuality: "", mjFastMultiplier: 2, pricingVersion: "price-four" };
        useUserModelStore.setState((state) => ({ groups: state.groups.map((g) => ({ ...g, models: g.models.map((m) => m.id === modelId ? { ...m, ...pricing, pricingVersion: "price-one", priceTiers: { "2K|high": 1 } } : m) })) }));
        const candidates = [{ channelId: "c-image", modelId: "c-image::pic", modelName: "pic", apiFormat: "openai", pricing }];
        updateUserModelProtocol(modelId, [{ ...candidates[0], apiFormat: from }]);
        const config = h.configNode("image", { groupId: "g", resolution: "auto", size: "16:9", quality: "high" });
        const source = { ...h.referenceNode("source-key"), position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { ...h.referenceNode("source-key").metadata, model: h.config.imageModel, resolution: "auto", size: "16:9", quality: "high", prompt: "original", status: "error" } } as any;
        const group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any;
        h.nodesRef.current = surface === "group" ? [group, config, { ...h.configNode("audio", { groupId: "g" }), id: "audio" }] : surface.includes("mask") || surface === "canvas-retry" ? [source] : [config];
        const q = maskHarness(); q.setLog(surface === "quick-retry" ? [{ id: "retry", status: "failed", retryContext: { kind: "image", prompt: "original", references: [] } }] : []);
        Object.assign(q.env, { effectiveConfig: h.config, count: 1, requestImageJob, synchronizeImageCandidateChannels, resolveUserModelCandidates, isNonRetryableGenerationError });
        Object.assign(h.env, { requestImageJob, requestAudioJob, resolveUserModelCandidates, buildImageGenerationMetadata, isNonRetryableGenerationError, uploadImage: async () => ({ storageKey: "mask-key", bytes: 3 }) });
        const base = globalThis.fetch, versions: string[] = []; let queries = 0;
        const fresh = structuredClone(h.config.channels); fresh[0].apiFormat = "openai";
        globalThis.fetch = (async (url, options) => {
            if (String(url).includes(`/user-models/${modelId}/candidates`)) { queries++; return Response.json({ code: 0, data: { candidates } }); }
            if (String(url) === "/api/shared-config") return Response.json({ code: 0, data: { config: { channels: fresh } } });
            if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST" && new URL(String(url), "http://test").searchParams.get("kind") === "image") versions.push(new Headers(options.headers).get("X-Canvas-Pricing-Version")!);
            return base(url, options);
        }) as typeof fetch;
        const render = () => { q.env.imageProtocol = readModelProtocol(h.config.imageModel, h.config.channels); q.env.userModelGroups = useUserModelStore.getState().groups; q.setActiveUserModel(findUserModel(useUserModelStore.getState().groups, h.config.imageModel)!); };
        const invoke = () => surface === "create" ? q.api.generate("original") : surface === "quick-retry" ? q.api.retryImageItem("log", "retry") : surface === "quick-mask" ? q.api.confirmMaskEdit(edit) : surface === "canvas-mask" ? h.api.maskEditImageNode(source, edit) : surface === "canvas-retry" ? h.api.handleRetryNode(source) : surface === "group" ? h.api.runGroup(group) : h.api.handleGenerateNode(config.id, "image", "original");
        try {
            render(); const snapshot = { ...(q.env.imageProtocol as any) };
            await invoke();
            expect(h.posted).toHaveLength(0); expect(queries).toBe(1);
            expect(snapshot.pricingVersion).toBe("price-one");
            expect(findUserModel(useUserModelStore.getState().groups, h.config.imageModel)?.priceTiers?.["2K|high"]).toBe(4);
            expect(round81View("create", h.config, readModelProtocol(h.config.imageModel, h.config.channels)).text).toContain("4 点");
            render(); await invoke();
            expect(h.posted.filter((p) => p.kind === "image")).toHaveLength(1);
            expect(h.posted.filter((p) => p.kind === "audio")).toHaveLength(surface === "group" ? 1 : 0);
            expect(versions).toEqual(["price-four"]);
            const posted = h.posted.find((p) => p.kind === "image")!;
            expect(posted.body).toMatchObject({ size: "1824x1024", quality: "high" });
            expect(new URL(posted.targetUrl!).pathname).toBe(surface.includes("mask") ? "/v1/images/edits" : "/v1/images/generations");
        } finally { globalThis.fetch = base; useConfigStore.setState({ config: savedConfig }); h.cleanup(); }
    });
}

for (const surface of ["create", "canvas"] as const) test(`84-P1-1 ${surface}预检后涨价412不切备用候选或进入查号`, async () => {
    const h = round63Canvas("r84-412-" + surface), q = createHarness(), base = globalThis.fetch;
    const node = h.configNode("image"); h.nodesRef.current = [node];
    const pricing = { creditCost: 1, billingMode: "per_call", pricingVersion: "confirmed" };
    useUserModelStore.setState((state) => ({ groups: state.groups.map((g) => ({ ...g, models: g.models.map((m) => ({ ...m, ...pricing })) })) }));
    const candidate = { channelId: "c-image", modelId: "c-image::pic", modelName: "pic", apiFormat: "openai", pricing };
    Object.assign(q.env, { effectiveConfig: h.config, count: 1, requestImageJob, synchronizeImageCandidateChannels, resolveUserModelCandidates, imageProtocol: readModelProtocol(h.config.imageModel, h.config.channels), isNonRetryableGenerationError });
    Object.assign(h.env, { requestImageJob, resolveUserModelCandidates, isNonRetryableGenerationError });
    let posts = 0, lookups = 0;
    globalThis.fetch = (async (url, options) => {
        if (String(url).includes("/candidates")) return Response.json({ code: 0, data: { candidates: [candidate, candidate] } });
        if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") { posts++; expect(new Headers(options.headers).get("X-Canvas-Pricing-Version")).toBe("confirmed"); return Response.json({ code: 412, msg: "模型价格已变化，请确认最新预估后重试，本次未扣点" }, { status: 412 }); }
        if (String(url).includes("/by-submit/")) lookups++;
        return base(url, options);
    }) as typeof fetch;
    try {
        await (surface === "create" ? q.api.generate("original") : h.api.handleGenerateNode(node.id, "image", "original"));
        expect(posts).toBe(1); expect(lookups).toBe(0); expect(h.posted).toHaveLength(0);
        expect(surface === "create" ? q.messages.join(" ") : h.errors.join(" ")).toContain("模型价格已变化");
    } finally { globalThis.fetch = base; h.cleanup(); }
});

for (const surface of ["create", "canvas"] as const) for (const stage of ["candidates", "catalog"] as const) for (const order of ["A-first", "B-first"] as const) {
    test(`84-P2-1 ${surface}/${stage}/${order}关闭A立即重开B，旧finally不解B锁，只提交B输入`, async () => {
        const id = `r84-mask-${surface}-${stage}-${order}`, h = round63Canvas(id), q = maskHarness(), savedConfig = useConfigStore.getState().config;
        h.config.channels[0].referenceImageRequestFormat = "form-data";
        const source = { ...h.referenceNode("source-key"), position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { ...h.referenceNode("source-key").metadata, naturalWidth: 1920, naturalHeight: 1080, model: h.config.imageModel } } as any;
        h.nodesRef.current = [source];
        const originalItem = q.env.maskItem;
        useUserModelStore.setState((state) => ({ groups: state.groups.map((group) => ({ ...group, models: group.models.map((model) => ({ ...model, pricingVersion: "mask-price" })) })) }));
        Object.assign(q.env, { effectiveConfig: h.config, count: 1, requestImageJob, synchronizeImageCandidateChannels, resolveUserModelCandidates, imageProtocol: readModelProtocol(h.config.imageModel, h.config.channels) });
        q.env.setMaskItem = (value: any) => { q.env.maskItem = typeof value === "function" ? value(q.env.maskItem) : value; };
        const uploaded: string[] = [];
        q.env.uploadImage = async (data: string, options: { title: string }) => { uploaded.push(data); return { storageKey: "stored-" + options.title, bytes: 3 }; };
        Object.assign(h.env, { requestImageJob, resolveUserModelCandidates, buildImageGenerationMetadata, uploadImage: async (data: string) => { uploaded.push(data); return { storageKey: "mask-B", bytes: 3 }; } });
        const candidates = [{ channelId: "c-image", modelId: "c-image::pic", modelName: "pic", apiFormat: "openai", pricing: { creditCost: 1, billingMode: "per_call", pricingVersion: "mask-price" } }];
        const fresh = structuredClone(h.config.channels);
        if (stage === "catalog") { fresh[0].baseUrl = "https://fresh.invalid/v1"; h.config.channels[0].apiFormat = "gemini"; }
        const gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()], signals: AbortSignal[] = [];
        const base = globalThis.fetch; let gets = 0, lookups = 0;
        globalThis.fetch = (async (url, options) => {
            const candidateQuery = String(url).includes(`/user-models/${id}-image/candidates`);
            if (candidateQuery) lookups++;
            if ((stage === "candidates" && candidateQuery) || (stage === "catalog" && String(url) === "/api/shared-config")) {
                const n = gets++; signals.push(options?.signal as AbortSignal); await gates[n].promise;
                // 故意无视AbortSignal返回迟到数据，验证取消后的额外防线。
                const result = n === 0 ? [{ ...candidates[0], apiFormat: "gemini", pricing: { ...candidates[0].pricing, creditCost: 99, pricingVersion: "late-A" } }] : candidates;
                const catalog = structuredClone(fresh); if (n === 0) catalog[0].baseUrl = "https://late-A.invalid/v1";
                return Response.json(stage === "candidates" ? { code: 0, data: { candidates: result } } : { code: 0, data: { config: { channels: catalog } } });
            }
            if (candidateQuery) return Response.json({ code: 0, data: { candidates } });
            return base(url, options);
        }) as typeof fetch;
        const invoke = (prompt: string) => {
            const payload = { prompt, maskDataUrl: "data:image/png;base64," + Buffer.from(prompt).toString("base64") };
            return surface === "create" ? q.api.confirmMaskEdit(payload) : h.api.maskEditImageNode(source, payload);
        };
        const page = fs.readFileSync(surface === "create" ? CREATE_PAGE : CANVAS_PAGE, "utf8");
        const jsx = page.match(/<CanvasNodeMaskEditDialog[\s\S]*?\/>/)![0];
        const dialog = runInSandbox<any>("const dialog = " + jsx, { ...(surface === "create" ? q.env : h.env), maskEditNode: source, CanvasNodeMaskEditDialog: () => null, confirmMaskEdit: q.api.confirmMaskEdit, maskEditImageNode: h.api.maskEditImageNode }, "dialog");
        const a = invoke("A指令"); let b: Promise<void> | undefined;
        try {
            await waitFor(() => gets === 1); dialog.props.onClose(); expect(signals[0].aborted).toBe(true);
            q.env.maskItem = originalItem; b = invoke("B指令");
            await waitFor(() => gets === 2); expect(signals[1].aborted).toBe(false);
            if (order === "A-first") { gates[0].resolve(); await a; }
            await invoke("C不应受理"); expect(gets).toBe(2); expect(lookups).toBe(2); expect(h.posted).toHaveLength(0);
            gates[1].resolve(); await b;
            gates[0].resolve(); await a;
            expect(h.posted).toHaveLength(1);
            expect(uploaded).toEqual(["data:image/png;base64," + Buffer.from("B指令").toString("base64")]);
            expect(readModelProtocol(h.config.imageModel, h.config.channels)).toMatchObject({ apiFormat: "openai", pricingVersion: "mask-price" });
            expect(findUserModel(useUserModelStore.getState().groups, h.config.imageModel)?.creditCost).toBe(1);
            const body = h.posted[0].body;
            if (surface === "canvas") expect(body.size).toBe("1536x864");
            expect(body.prompt).toContain("B指令"); expect(body.prompt).not.toContain("A指令"); expect(body.prompt).not.toContain("C不应受理");
            expect(Buffer.from(await body["image[]"].arrayBuffer())).toEqual(h.picture("source-key"));
            expect(Buffer.from(await body.mask.arrayBuffer())).toEqual(h.picture(surface === "canvas" ? "mask-B" : "stored-mask.png"));
            expect((surface === "create" ? q.env.imageRetryLocksRef : h.env.mjActionLocksRef as any).current.size).toBe(0);
            if (stage === "catalog") expect(useConfigStore.getState().config.channels[0].baseUrl).toBe(fresh[0].baseUrl);
        } finally { gates.forEach((gate) => gate.resolve()); await Promise.all([a, b]); globalThis.fetch = base; useConfigStore.setState({ config: savedConfig }); h.cleanup(); }
    });
}

for (const kind of ["video", "audio", "text"] as const) for (const entry of ["single", "group", "retry"] as const) for (const count of (kind === "text" && entry !== "retry" ? [1, 3, 15] : [1])) {
    test(`85-86 ${kind}/${entry}/${count}调价首次零写入，确认后共用冻结版本`, async () => {
        const id = `r8586-${kind}-${entry}-${count}`, h = round63Canvas(id), base = globalThis.fetch;
        const node = h.configNode(kind, { groupId: "group", textCount: count });
        const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any;
        h.nodesRef.current = entry === "group" ? [group, node, { ...h.configNode("image", { groupId: "group" }), id: "image" }] : [node];
        Object.assign(h.env, { requestImageJob, requestAudioJob, requestVideoJob, resolveUserModelCandidates, isNonRetryableGenerationError });
        useUserModelStore.setState((state) => ({ groups: state.groups.map((g) => ({ ...g, models: g.models.map((m) => ({ ...m, pricingVersion: "old", creditCost: 1, priceTiers: {} })) })) }));
        const versions: string[] = []; let queries = 0;
        globalThis.fetch = (async (url, options) => {
            if (String(url).includes(`/user-models/${id}-${kind}/candidates`)) {
                queries++; const response = await base(url, options), payload = await response.json();
                payload.data.candidates[0].pricing = { creditCost: 4, billingMode: kind === "video" ? "per_second" : "per_call", priceTiers: { "2K": 4 }, pricingVersion: "new" };
                return Response.json(payload);
            }
            if (options?.method === "POST" && ((String(url).startsWith("/go-api/generation/jobs?") && new URL(String(url), "http://test").searchParams.get("kind") === kind) || (kind === "text" && String(url).startsWith("/api/ai-proxy")))) versions.push(new Headers(options.headers).get("X-Canvas-Pricing-Version")!);
            return base(url, options);
        }) as typeof fetch;
        const invoke = () => entry === "group" ? h.api.runGroup(group) : entry === "retry" ? h.api.handleRetryNode(h.nodesRef.current.find((n) => n.id === node.id)!) : h.api.handleGenerateNode(node.id, kind, "original");
        if (entry === "retry") h.nodesRef.current = [{ ...node, type: { video: CanvasNodeType.Video, audio: CanvasNodeType.Audio, text: CanvasNodeType.Text }[kind], metadata: { ...node.metadata, status: "error", prompt: "original" } }];
        try {
            await invoke(); expect(h.posted).toHaveLength(0); expect(h.textRequests).toHaveLength(0); expect(queries).toBe(1);
            expect(findUserModel(useUserModelStore.getState().groups, h.config[kind + "Model"])?.creditCost).toBe(4);
            await invoke();
            expect(versions).toEqual(Array(count).fill("new"));
            expect(queries).toBe(2); // 整批文本不逐条重新查询并接受新价。
            if (kind === "text") { expect(h.textRequests).toHaveLength(count); for (const request of h.textRequests) expect(request.body.model).toBe("chat"); }
            else expect(h.posted.filter((p) => p.kind === kind)).toHaveLength(1);
            expect(h.posted.filter((p) => p.kind === "image")).toHaveLength(entry === "group" ? 1 : 0);
        } finally { globalThis.fetch = base; h.cleanup(); }
    });
}

for (const kind of ["video", "audio", "file"] as const) for (const retry of [false, true]) for (const fileKind of (kind === "file" ? ["ppt", "svg", "psd"] : ["ppt"])) {
    test(`85-86 quick-${kind}/${fileKind}/retry=${retry}调价与原始输入和业务号`, async () => {
        const id = `r8586-quick-${kind}-${fileKind}-${retry}`, h = round63Canvas(id), q = createHarness(), base = globalThis.fetch;
        if (kind === "file") { h.config.fileModel = h.config.imageModel; h.config.channels[0].models[0].capabilities.push("file"); }
        q.setLog([]); const log = q.logsRef.current[0] as any; log[mediaFields[kind]] = [];
        const ref = { id: "ref", name: "ref.png", storageKey: "source-key", dataUrl: storageFileUrl("source-key") };
        const oldInput = { prompt: "original", references: fileKind === "psd" ? [ref] : [], videoRefs: [], audioRefs: [], params: {}, fileKind };
        if (retry) log[mediaFields[kind]] = [{ id: "old", status: "failed", error: "old error", meta: { clientTaskId: "original-business-id" }, retryContext: oldInput }];
        const previous = retry ? log[mediaFields[kind]][0] : undefined;
        useUserModelStore.setState((state) => ({ groups: state.groups.map((g) => ({ ...g, models: g.models.map((m) => ({ ...m, pricingVersion: "old", creditCost: 1, priceTiers: {} })) })) }));
        const media = createMediaGeneration({ read: () => log, put: (_, item) => { log[mediaFields[kind]] = [item]; }, save: async () => {}, mounted: () => true, handoff: () => {} });
        Object.assign(q.env, { media, effectiveConfig: h.config, activeLogId: "log", references: fileKind === "psd" ? [ref] : [], videoRefs: [], audioRefs: [], fileKind,
            videoQualityValue: "2K", videoProtocol: readModelProtocol(h.config.videoModel, h.config.channels), readModelProtocol,
            planVideoCandidates, buildVideoConfig, resolveModelRequestConfig, requestVideoJob, requestAudioJob, requestFileJob, audioVoiceLabel: (voice: string) => voice, videoTier, clampVideoSeconds,
            ensureMediaLog: () => "log", storeImageInput: async (ref: unknown) => ref, resolvePricedGenerationModels,
            buildEditableFileImages: async (refs: any[]) => refs.map((ref) => ref.storageKey), });
        const generate = runInSandbox<Function>(sliceBetween(fs.readFileSync(CREATE_PAGE, "utf8"), "    const generateMedia = async (", "    // 只接管已有记录"), q.env, "generateMedia");
        const versions: string[] = [];
        globalThis.fetch = (async (url, options) => {
            if (String(url).includes("/candidates")) { const response = await base(url, options), payload = await response.json(); payload.data.candidates[0].pricing = { creditCost: 4, billingMode: "per_call", priceTiers: {}, pricingVersion: "new" }; return Response.json(payload); }
            if (options?.method === "POST" && String(url).startsWith("/go-api/generation/jobs?")) versions.push(new Headers(options.headers).get("X-Canvas-Pricing-Version")!);
            return base(url, options);
        }) as typeof fetch;
        try {
            await generate(kind, "original", previous); expect(h.posted).toHaveLength(0);
            q.env.videoProtocol = readModelProtocol(h.config.videoModel, h.config.channels);
            const failed = log[mediaFields[kind]][0];
            await generate(kind, "original", failed);
            expect(h.posted).toHaveLength(1); expect(versions).toEqual(["new"]);
            if (kind === "file") { expect(new URL(h.posted[0].targetUrl!).pathname).toBe(`/v1/${fileKind}/generations`); expect(h.posted[0].body.client_task_id).toBe(retry ? "original-business-id" : failed.meta.clientTaskId); if (fileKind === "psd") expect(h.posted[0].body.base64_images).toEqual(["source-key"]); }
            expect(log[mediaFields[kind]][0].status).toBe("success");
        } finally { globalThis.fetch = base; h.cleanup(); }
    });
}

for (const [kind, format, params] of [
    ["image", "grok", { quality: "high", resolution: "2K", size: "16:9" }],
    ["image", "grok", { quality: "medium", resolution: "4K", size: "16:9" }],
    ["image", "grok", { quality: "medium", resolution: "2K", size: "9:21" }],
    ["image", "openai", { size: "512x512" }],
    ["video", "sd", { size: "3:4" }], ["video", "sd", { size: "1024x1536" }],
] as const) test(`86-P2-2 ${format}/${JSON.stringify(params)}无效成员整组零POST，修正后各一次`, async () => {
    const h = round63Canvas("r86-invalid-" + JSON.stringify(params)), group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any;
    const channel = h.config.channels.find((c: any) => c.id === "c-" + kind); channel.apiFormat = format;
    const candidates = [{ channelId: channel.id, modelId: channel.id + "::" + channel.models[0].name, modelName: channel.models[0].name, apiFormat: format }];
    updateUserModelProtocol(userModelIdOf(h.config[kind + "Model"]), candidates);
    const target = h.configNode(kind, { ...params, groupId: "g" }), audio = { ...h.configNode("audio", { groupId: "g" }), id: "audio" };
    h.nodesRef.current = [group, target, audio];
    Object.assign(h.env, { requestImageJob, requestAudioJob, requestVideoJob });
    try {
        await h.api.runGroup(group); expect(h.posted).toHaveLength(0);
        h.nodesRef.current = [group, { ...target, metadata: { ...target.metadata, quality: "medium", resolution: "2K", size: "16:9" } }, audio];
        await h.api.runGroup(group); expect(h.posted.map((p) => p.kind).sort()).toEqual(["audio", kind].sort());
        expect(new Set(h.posted.map((p) => p.submitId)).size).toBe(2);
    } finally { h.cleanup(); }
});

for (const count of [1,4]) for (const entry of ["create", "canvas"] as const) for (const editImage of [false,true]) for (const basePrice of [1,4]) {
    test(`86-P1-1 old-MJ/${entry}/${count}/edit=${editImage}/base=${basePrice}按真实无尺寸正文估价并批量提交`, async () => {
        const h = round63Canvas(`r86-old-${entry}-${count}-${editImage}-${basePrice}`), q = createHarness();
        h.config.channels[0].apiFormat = "midjourney"; Object.assign(h.config, { count: String(count), canvasImageCount: String(count), resolution: "2K", quality: "high", size: "16:9" });
        const model = { ...findUserModel(useUserModelStore.getState().groups, h.config.imageModel)!, creditCost: basePrice, priceTiers: { "2K|high": basePrice === 1 ? 4 : 1 } };
        useUserModelStore.setState({ groups: [{ id:"g", name:"g", models:[model] }] });
        const node = h.configNode("image"), ref = { ...h.referenceNode("source-key"), position:{x:0,y:0},width:100,height:100 };
        h.nodesRef.current = editImage ? [node,ref] : [node]; if(editImage) (h.env.connectionsRef as any).current = [{id:"ref",fromNodeId:ref.id,toNodeId:node.id}];
        updateUserModelProtocol(model.id,[{channelId:"c-image",modelId:"c-image::pic",modelName:"pic",apiFormat:"midjourney"}]);
        q.setLog([]);Object.assign(q.env,{effectiveConfig:h.config,count,effectiveCount:count,requestImageJob,resolveUserModelCandidates,synchronizeImageCandidateChannels,imageProtocol:readModelProtocol(h.config.imageModel,h.config.channels),references:editImage?[{id:"ref",name:"ref.png",storageKey:"source-key",dataUrl:storageFileUrl("source-key")}]:[]});
        try {
            const prices=round79Prices(h.config,model,"midjourney"); expect(prices.quick.cost).toBe(basePrice*count); expect(prices.panels).toEqual([basePrice*count, basePrice*count]);
            await (entry==="create"?q.api.generate("original"):h.api.handleGenerateNode(node.id,"image","original"));
            expect(h.posted).toHaveLength(count);for(const p of h.posted){expect(p.body.size).toBeUndefined();expect(p.body.quality).toBeUndefined();expect(p.body.n).toBe(1);}
        } finally {h.cleanup();}
    });
}

for (const kind of ["image","video","audio","text","file"] as const) for (const state of ["second-only","both","none"] as const) {
    test(`86-P2-1 ${kind}/${state}真实解析后只向支持能力的候选提交`,async()=>{
        const h=round63Canvas(`r86-cap-${kind}-${state}`),base=globalThis.fetch, selected=h.config.imageModel;
        const channel=h.config.channels[0];channel.apiFormat="openai";
        channel.models=[{name:"first",capabilities:state==="both"?[kind]:[kind==="audio"?"image":"audio"]},{name:"second",capabilities:[kind]}];
        const candidates=channel.models.map((m:any)=>({channelId:channel.id,modelId:channel.id+"::"+m.name,modelName:m.name,apiFormat:"openai",capabilities:m.capabilities}));
        Object.assign(h.config,{[kind+"Model"]:selected,model:selected,videoSeconds:"6",vquality:"720",size:"16:9"});
        useUserModelStore.setState((s)=>({groups:s.groups.map(g=>({...g,models:g.models.map(m=>({...m,capabilities:[kind,"audio"]}))}))}));
        updateUserModelProtocol(userModelIdOf(selected),candidates);
        const node=h.configNode(kind);h.nodesRef.current=[node];
        Object.assign(h.env,{resolveUserModelCandidates,requestImageJob,requestAudioJob,requestVideoJob});
        globalThis.fetch=(async(url,options)=>String(url).includes("/candidates")?Response.json({code:0,data:{candidates:state==="none"?[candidates[0]]:candidates}}):base(url,options)) as typeof fetch;
        try{
            if(kind==="file"){
                const config={...h.config,model:selected,userModelId:userModelIdOf(selected)},models=await resolvePricedGenerationModels(config,"file",readModelProtocol(selected,h.config.channels));
                await requestFileJob(config,models[0],{kind:"ppt",prompt:"original",clientTaskId:"cap86",images:[]});
            }else await h.api.handleGenerateNode(node.id,kind,"original");
            if(state==="none"){expect(h.posted).toHaveLength(0);expect(h.textRequests).toHaveLength(0);}
            else{const name=state==="both"?"first":"second";if(kind==="text"){expect(h.textRequests).toHaveLength(1);expect(h.textRequests[0].body.model).toBe(name);}else{expect(h.posted).toHaveLength(1);expect(h.posted[0].body.model).toBe(name);}}
        }catch(error){if(state!=="none")throw error;expect(String(error)).toContain("没有可用渠道");expect(h.posted).toHaveLength(0);}finally{globalThis.fetch=base;h.cleanup();}
    });
}

function maskHarness() {
    const h = createHarness();
    h.setLog([], "会话原提示词");
    h.setCandidateFormat("openai");
    h.env.maskItem = { id: "source", status: "success", image: { id: "src", dataUrl: "blob:old", storageKey: "source-key" } };
    return h;
}

const edit = { prompt: "把背景换成蓝色", maskDataUrl: "data:image/png;base64,BBB" };

test("批量换候选：手动重试已接管 A，原批次只为 B 建任务", async () => {
    for (const retryPreparing of [false, true]) {
        const { h } = createGrokRaceHarness();
        h.env.activeLogId = "log";
        h.env.count = h.env.effectiveCount = 2;
        let releaseB!: () => void;
        const slowB = new Promise<void>((resolve) => { releaseB = resolve; });
        const accepted: string[] = [];
        let calls = 0;
        h.env.requestImageJob = async (cfg: { model: string }, _text: string, _refs: unknown, _mask: unknown, o: SubmitOptions) => {
            await o.onBeforePost();
            o.onPostStarted();
            calls++;
            if (cfg.model.startsWith("cand1")) {
                if (calls === 2) await slowB;
                throw new GenerationSubmissionError("rejected", "繁忙", 429);
            }
            accepted.push(o.itemId);
            const job = makeJob("job-" + accepted.length);
            o.onSubmitted(job);
            return { job, items: job.storageKeys };
        };
        const batch = h.api.generate("cat");
        const items = () => h.logsRef.current[0].items;
        await waitFor(() => calls === 2 && items()[0].status === "failed");
        const [a, b] = items();
        let releaseRetry!: () => void;
        if (retryPreparing) {
            const resolve = h.env.resolveUserModelCandidates as () => Promise<unknown>;
            h.env.resolveUserModelCandidates = async () => {
                await new Promise<void>((done) => { releaseRetry = done; });
                return resolve();
            };
        }
        const retry = h.api.retryImageItem("log", a.id);
        if (!retryPreparing) await retry;
        releaseB();
        await batch;
        if (retryPreparing) releaseRetry();
        await retry;
        expect(accepted).toEqual(retryPreparing ? [b.id, a.id] : [a.id, b.id]);
        expect(items()[0].jobId).toBe(retryPreparing ? "job-2" : "job-1");
        expect(items()[1].status).toBe("success");
    }
});

test("蒙版 POST 后切页：迟到回执只能交给同一待确认条目，不覆盖已找回结果和追加的新图", async () => {
    const originalFetch = globalThis.fetch;
    try {
        for (const result of ["already-found", "late-job", "rejected", "before-load", "cancel-pending", "superseded"]) {
            const old = createHarness(true);
            const next = createHarness(true);
            old.setCandidateFormat("openai");
            old.setLog([], "原会话");
            old.env.maskItem = { id: "src", image: { id: "src", storageKey: "source-key", dataUrl: "" } };
            next.env.window = old.env.window;
            next.env.submissionReceipts = old.env.submissionReceipts;
            next.env.activeLogId = "log";
            let saved = "";
            let staleWrites = 0;
            for (const h of [old, next]) {
                h.env.logStore = { setItem: async (_id: string, log: unknown) => {
                    if (h === old && (old.env.unmountingRef as { current: boolean }).current) staleWrites++;
                    saved = JSON.stringify(log);
                } };
            }
            const job = makeJob("job-A");
            let release: (() => void) | undefined;
            globalThis.fetch = (() => new Promise<Response>((resolve) => {
                release = () => resolve(result === "rejected"
                    ? Response.json({ code: 402, msg: "点数不足" }, { status: 402 })
                    : Response.json({ code: 0, data: job }));
            })) as typeof fetch;
            old.env.requestImageJob = (_cfg: unknown, _text: string, _refs: unknown, _mask: unknown, opts: SubmitOptions & { signal: AbortSignal }) =>
                runGenerationJob({ kind: "image", model: "image", url: "https://example.test", body: {}, ...opts });
            const pending = old.api.confirmMaskEdit(edit);
            await waitFor(() => Boolean(release));
            (old.env.unmountingRef as { current: boolean }).current = true;
            old.itemAbortsRef.current.forEach((controller) => controller.abort());
            next.logsRef.current = [JSON.parse(saved)];
            if (result !== "before-load") next.runEffect("onImageLogUpdated");
            if (result === "cancel-pending") next.api.cancelImageItem("log", next.logsRef.current[0].items[0].id);
            if (result === "superseded") next.logsRef.current[0].items[0].requestMeta = { submitId: "newer" };
            if (result === "already-found") {
                next.env.pollGenerationBySubmitId = async () => ({ status: "found", job });
                next.setRefreshJob(job);
                next.recoverSubmissions();
                await waitFor(() => next.logsRef.current[0].items[0].status === "success");
                await next.api.generate("新图");
                expect(JSON.parse(saved).items).toHaveLength(2);
            }
            release!();
            await pending;
            expect(staleWrites).toBe(0);
            if (result === "before-load") next.runEffect("onImageLogUpdated");
            expect((next.env.submissionReceipts as Map<string, unknown>).size).toBe(0);
            const log = JSON.parse(saved);
            if (result === "already-found") {
                expect(log.prompt).toBe("新图");
                expect(log.items.map((i: ImageGenerationLogItem) => i.status)).toEqual(["success", "success"]);
                expect(next.logsRef.current[0].items[0].status).toBe("success");
            } else if (result === "late-job" || result === "before-load") {
                expect(log.items[0]).toMatchObject({ jobId: "job-A", status: "waiting" });
            } else if (result === "cancel-pending") {
                expect(log.items[0]).toMatchObject({ jobId: "job-A", cancelPending: true });
                next.runEffect("resumedImageCancelRef.current.has");
                await waitFor(() => next.logsRef.current[0].items[0].status === "failed");
                expect(next.cancelCalls).toEqual(["job-A"]);
            } else if (result === "superseded") {
                const current = next.logsRef.current[0].items[0];
                expect(current.requestMeta?.submitId).toBe("newer");
                expect(current.jobId).toBeUndefined();
            } else {
                expect(log.items[0]).toMatchObject({ status: "failed", error: "点数不足" });
            }
        }
    } finally {
        globalThis.fetch = originalFetch;
    }
});

test("蒙版上传期间切页：旧实例退出不能覆盖新实例已保存的成功记录", async () => {
    const old = maskHarness();
    const { h: current } = createGrokRaceHarness();
    current.setLog([]);
    let saved = "";
    for (const h of [old, current]) {
        const save = () => { saved = JSON.stringify(h.logsRef.current[0]); };
        h.env.logStore = { setItem: save };
        h.env.persistLog = h.env.persistLogNow = save;
    }
    let finishUpload: (() => void) | undefined;
    old.env.uploadImage = () => new Promise((resolve) => {
        finishUpload = () => resolve({ storageKey: "mask-key" });
    });
    const pending = old.api.confirmMaskEdit(edit);
    await waitFor(() => Boolean(finishUpload));
    (old.env.unmountingRef as { current: boolean }).current = true;
    await current.api.generate("一只猫");
    const latest = saved;
    expect(JSON.parse(latest).items[0].status).toBe("success");
    finishUpload!();
    await pending;
    expect(old.imageCalls).toHaveLength(0);
    expect(saved).toBe(latest);
});

test("仅参考图空提示词：首次与重试切候选均不发给非 Grok，切模型重试保留失败记录", async () => {
    const { h } = createGrokRaceHarness();
    h.env.activeLogId = "log";
    h.env.references = [{ id: "ref", storageKey: "key", name: "ref.png", type: "image/png", dataUrl: "blob:temp" }];
    const grok = { apiFormat: "grok", modelId: "c1::grok" };
    const other = { apiFormat: "openai", modelId: "c2::image" };
    h.env.resolveUserModelCandidates = async () => [grok, other];
    const calls: string[] = [];
    h.env.requestImageJob = async (cfg: { model: string }) => {
        calls.push(cfg.model);
        throw new GenerationSubmissionError("rejected", "繁忙", 429);
    };
    await h.api.generate("");
    expect(calls).toEqual([]); expect(h.logsRef.current[0].items).toHaveLength(0);
    // 新建和失败重试都不能直接使用混合协议；恢复原协议并确认后才允许重试。
    h.env.resolveUserModelCandidates = async () => [grok];
    updateUserModelProtocol("grok", [grok] as any);
    await h.api.generate("");
    const id = h.logsRef.current[0].items[0].id;
    h.env.resolveUserModelCandidates = async () => [grok, other];
    await h.api.retryImageItem("log", id);
    expect(calls).toEqual([grok.modelId]);
    h.env.resolveUserModelCandidates = async () => [grok];
    await h.api.retryImageItem("log", id);
    const before = h.logsRef.current[0].items[0];
    h.env.resolveUserModelCandidates = async () => [other];
    await h.api.retryImageItem("log", id);
    expect(calls).toEqual([grok.modelId, grok.modelId]);
    expect(h.messages.at(-1)).toContain("确认更新后的预估");
    expect(h.logsRef.current[0].items[0]).toEqual(before);
});

test("同会话追加后重试：只使用原条目提示词与参考图，Grok auto 随原输入选档", async () => {
    for (const withRef of [true, false]) {
        const { h } = createGrokRaceHarness();
        h.env.activeLogId = "log";
        h.env.effectiveConfig = { model: "um:grok", imageModel: "um:grok", quality: "auto", resolution: "auto", size: "auto" };
        const refs = [{ id: "ref", name: "ref.png", type: "image/png", storageKey: "ref-key", dataUrl: "blob:temp", url: "data:image/png;base64,AAA" }];
        const calls: Array<{ text: string; keys: Array<string | undefined>; mask?: ReferenceImage }> = [];
        h.env.requestImageJob = async (_config: unknown, text: string, images: ReferenceImage[], mask: ReferenceImage | undefined, options: SubmitOptions) => {
            await options.onBeforePost();
            options.onPostStarted();
            calls.push({ text, keys: images.map((image) => image.storageKey), mask });
            const job = makeJob("job-" + calls.length);
            options.onSubmitted(job);
            if (calls.length === 1) throw new Error("上游失败");
            return { job, items: job.storageKeys };
        };
        h.env.references = withRef ? refs : [];
        await h.api.generate("海边的猫");
        h.env.references = withRef ? [] : refs;
        await h.api.generate("草地上的狗");
        const log = h.logsRef.current[0];
        expect(log.prompt).toBe("草地上的狗");
        expect(log.items[0].status).toBe("failed");
        expect(JSON.stringify(log.items[0].retryContext)).not.toMatch(/blob:|base64/);
        await h.api.retryImageItem("log", log.items[0].id);
        expect(calls[2]).toEqual({ text: "海边的猫", keys: withRef ? ["ref-key"] : [], mask: undefined });
        expect(h.logsRef.current[0].items[0].requestMeta?.quality).toBe(withRef ? "medium" : "low");
    }
});

test("蒙版失败刷新后重试：复用已保存的源图与透明蒙版，不重复上传也不退化成文生图", async () => {
    const h = maskHarness();
    const uploads: string[] = [];
    h.env.uploadImage = async (data: string, options: { compress: boolean }) => {
        expect(options.compress).toBe(false);
        uploads.push(data);
        return { storageKey: "mask-key", bytes: 3 };
    };
    const calls: Array<{ text: string; source?: string; mask?: string; submitId: string }> = [];
    h.env.requestImageJob = async (_config: unknown, text: string, refs: ReferenceImage[], mask: ReferenceImage | undefined, options: SubmitOptions) => {
        await options.onBeforePost();
        options.onPostStarted();
        calls.push({ text, source: refs[0]?.storageKey, mask: mask?.storageKey, submitId: options.submitId });
        const job = makeJob("job-" + calls.length);
        options.onSubmitted(job);
        if (calls.length === 1) throw new Error("上游失败");
        return { job, items: job.storageKeys };
    };
    await h.api.confirmMaskEdit(edit);
    const saved = JSON.stringify(compactImageLogTraces(h.logsRef.current[0] as Parameters<typeof compactImageLogTraces>[0]));
    expect(saved).not.toMatch(/blob:|base64/);
    h.logsRef.current = [JSON.parse(saved)];
    const item = h.logsRef.current[0].items[0];
    expect(item.status).toBe("failed");
    await h.api.retryImageItem("log", item.id);
    expect(uploads).toEqual([edit.maskDataUrl]);
    expect(calls).toHaveLength(2);
    expect(calls[1]).toMatchObject({ text: "只修改蒙版透明区域，其他区域保持不变。" + edit.prompt, source: "source-key", mask: "mask-key" });
    expect(calls[1].submitId).not.toBe(calls[0].submitId);
    expect(h.logsRef.current[0].items[0].status).toBe("success");
});

test("蒙版缺失、保存失败或保存期间停止时不发生成请求", async () => {
    const h = maskHarness();
    h.env.uploadImage = async () => { throw new Error("蒙版保存失败"); };
    await h.api.confirmMaskEdit(edit);
    expect(h.messages).toContain("蒙版保存失败");
    h.env.uploadImage = async () => { h.api.stop(); return { storageKey: "stopped-mask" }; };
    await h.api.confirmMaskEdit(edit);
    expect(h.logsRef.current[0].items).toHaveLength(0);
    h.setLog([{ id: "bad", status: "failed", retryContext: { kind: "mask", prompt: "修改", references: [{ id: "ref", name: "ref.png", type: "image/png", dataUrl: "", storageKey: "src" }], mask: { id: "m", name: "mask.png", type: "image/png", dataUrl: "" } } }]);
    await h.api.retryImageItem("log", "bad");
    expect(h.messages.at(-1)).toContain("重新编辑蒙版");
    expect(h.imageCalls).toHaveLength(0);
});

async function lostImageReceipt(_cfg: unknown, _text: string, _refs: unknown, _mask: unknown, options: SubmitOptions) {
    await options.onBeforePost();
    options.onPostStarted();
    throw new GenerationSubmissionError("uncertain", "network lost");
}

test("蒙版核对期间切页：旧实例的主动查询和恢复轮询都不能写回或删除待确认快照", async () => {
    const h = maskHarness();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => { release = resolve; });
    let active = false;
    let recovering = false;
    h.env.requestImageJob = lostImageReceipt;
    h.env.getGenerationJobBySubmitId = async () => {
        active = true;
        await gate;
        throw new GenerationSubmissionError("expired", "Gone", 410);
    };
    h.env.pollGenerationBySubmitId = async () => {
        recovering = true;
        await gate;
        return { status: "found", job: makeJob("late") };
    };
    const pending = h.api.confirmMaskEdit(edit);
    await waitFor(() => active);
    h.recoverSubmissions();
    await waitFor(() => recovering);
    const writes = h.persisted.length;
    (h.env.unmountingRef as { current: boolean }).current = true;
    release();
    await pending;
    expect(h.persisted).toHaveLength(writes);
    expect(h.removedPending).toEqual([]);
    expect(h.logsRef.current[0].items[0].status).toBe("creating");
});

test("蒙版主动核对迟到：404、401、410 均不能覆盖全局恢复已取得的结果", async () => {
    for (const code of [404, 401, 410]) {
        const h = maskHarness();
        let release!: () => void;
        const gate = new Promise<void>((resolve) => { release = resolve; });
        let lookup = "";
        h.env.requestImageJob = lostImageReceipt;
        h.env.getGenerationJobBySubmitId = async (key: string) => {
            lookup = key;
            await gate;
            if (code === 404) return null;
            throw new GenerationSubmissionError(code === 410 ? "expired" : "uncertain", "lookup", code);
        };
        const recovered = makeJob("found");
        h.env.pollGenerationBySubmitId = async () => ({ status: "found", job: recovered });
        h.setRefreshJob(recovered);
        const running = h.api.confirmMaskEdit(edit);
        await waitFor(() => Boolean(lookup));
        h.recoverSubmissions();
        const current = () => h.logsRef.current[0].items[0];
        await waitFor(() => current().status === "success");
        release();
        await running;
        expect(current()).toMatchObject({ status: "success", jobId: "found", requestMeta: { submitId: lookup }, image: { storageKey: "key-found" } });
    }
});

test("蒙版切候选后回执丢失：核对第二把键，核对时取消则找回后补取消", async () => {
    const h = maskHarness();
    const keys: string[] = [];
    h.env.requestImageJob = async (...args: Parameters<typeof lostImageReceipt>) => {
        keys.push(args[4].submitId);
        if (keys.length === 1) throw new Error("渠道不可用");
        return lostImageReceipt(...args);
    };
    let lookup = "";
    h.env.getGenerationJobBySubmitId = async (key: string) => {
        lookup = key;
        h.api.cancelImageItem("log", h.logsRef.current[0].items[0].id);
        return makeJob("late-job");
    };
    await h.api.confirmMaskEdit(edit);
    expect(keys).toHaveLength(2);
    expect(keys[1]).not.toBe(keys[0]);
    expect(lookup).toBe(keys[1]);
    expect(h.cancelCalls).toEqual(["late-job"]);
    expect(h.logsRef.current[0].items[0].image).toBeUndefined();
});

test("批量主动核对异常或最后一轮休眠期间，全局 410 清号后不得被超时收尾改回 creating", async () => {
    for (const stage of ["lookup", "sleep"]) {
        const { h } = createGrokRaceHarness();
        h.env.count = h.env.effectiveCount = 2;
        let now = 1000;
        h.env.Date = class extends Date { static now() { return now; } };
        let release: (() => void) | undefined;
        h.env.setTimeout = (fn: () => void) => { release = fn; };
        let calls = 0;
        h.env.requestImageJob = async (...args: Parameters<typeof lostImageReceipt>) => {
            if (++calls > 1) return lostImageReceipt(...args);
            const job = makeJob("job-A");
            args[4].onSubmitted(job);
            return { job, items: job.storageKeys };
        };
        h.env.getGenerationJobBySubmitId = async () => {
            if (stage === "sleep") return null;
            await new Promise<void>((resolve) => { release = resolve; });
            throw new GenerationSubmissionError("uncertain", "timeout");
        };
        h.env.pollGenerationBySubmitId = async () => ({ status: "expired" });
        const running = h.api.generate("cat");
        await waitFor(() => Boolean(release));
        const item = () => h.logsRef.current[0].items[1];
        h.recoverSubmissions();
        await waitFor(() => item().status === "failed");
        now += 31_000;
        release!();
        await running;
        expect(item().status).toBe("failed");
        expect(item().requestMeta?.submitId).toBeUndefined();
        expect(item().error).toContain("过期");
        expect(hasUnresolvedSubmissions(h.logsRef.current)).toBe(false);
    }
});

test("批量核对绑定实际候选的提交号：轮间切到新版本后不再查询或改写新版本", async () => {
    const { h } = createGrokRaceHarness();
    const keys: string[] = [];
    h.env.requestImageJob = async (...args: Parameters<typeof lostImageReceipt>) => {
        keys.push(args[4].submitId);
        if (keys.length === 1) throw new Error("渠道不可用");
        return lostImageReceipt(...args);
    };
    const lookups: string[] = [];
    h.env.getGenerationJobBySubmitId = async (key: string) => {
        lookups.push(key);
        if (lookups.length > 1) throw new GenerationSubmissionError("expired", "Gone", 410);
        return null;
    };
    h.env.setTimeout = (fn: () => void) => {
        const item = h.logsRef.current[0].items[0];
        item.requestMeta = { submitId: "new-version" };
        item.notice = "新操作";
        fn();
    };
    await h.api.generate("cat");
    expect(keys).toHaveLength(2);
    expect(lookups).toEqual([keys[1]]);
    expect(h.logsRef.current[0].items[0]).toMatchObject({ status: "creating", notice: "新操作", requestMeta: { submitId: "new-version" } });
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
    expect(h.removedPending).toContain("old-submit-key");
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

test("取消确认耗尽：保留待确认、拒绝重试，重进页面仍能补取消原任务", async () => {
    const h = createHarness();
    h.setLog([{ id: "item", status: "waiting", jobId: "job-A" }]);
    h.env.setTimeout = (fn: () => void) => fn();
    h.setCancelError(new Error("断网"));
    h.api.cancelImageItem("log", "item");
    await waitFor(() => h.cancelCalls.length === 5 && Boolean(h.logsRef.current[0].items[0].error || h.logsRef.current[0].items[0].notice?.includes("取消确认失败")));
    const item = h.logsRef.current[0].items[0];
    expect(item).toMatchObject({ status: "waiting", cancelPending: true, jobId: "job-A" });
    expect(item.error).toBeUndefined();
    expect(item.notice).toContain("取消确认失败");
    expect(canPollImageItem(item)).toBe(true);
    const next = createHarness();
    next.setLog([JSON.parse(JSON.stringify(item))]);
    next.runEffect("resumedImageCancelRef.current.has");
    await waitFor(() => next.logsRef.current[0].items[0].status === "failed");
    expect(next.cancelCalls).toEqual(["job-A"]);
    expect(next.logsRef.current[0].items[0].cancelPending).toBe(false);
    next.setLog([{ ...item, status: "failed", cancelPending: true }]);
    await next.api.retryImageItem("log", "item");
    expect(next.imageCalls).toHaveLength(0);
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

test("画布局部修改上游失败，序列化后仍带原图和透明蒙版；缺少蒙版不得提交", async () => {
    const src = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n");
    const code = [
        sliceBetween(src, "    const startGenerationRequest =", "    const clearCanvasTaskTimer ="),
        sliceBetween(src, "    const maskEditImageNode = useCallback(", "    const upscaleImageNode ="),
        sliceBetween(src, "    const handleRetryNode = useCallback(", "    // Midjourney II：点击节点上的"),
    ].join("\n");
    const source = { id: "src", title: "src", type: CanvasNodeType.Image, width: 100, height: 100, position: { x: 0, y: 0 },
        metadata: { content: "data:image/png;base64,AA==", mimeType: "image/png" } } as CanvasNodeData;
    const maskDataUrl = "data:image/png;base64,AQ==";
    const calls: string[][] = [];
    const uploads: unknown[] = [];
    const nodesRef = { current: [source] };
    const noop = () => {};
    const config = { model: "um:test", imageModel: "um:test" };
    const h = createHarness();
    let missing = false;
    const env = {
        ...h.env, CanvasNodeType, buildImageGenerationMetadata, resolveMetadataReferences, midjourneyActionRetry,
        canRetryCanvasImageWithEmptyPrompt: () => false, buildGenerationConfig: () => config, effectiveConfig: config,
        projectId: "p", useUserStore, isAiConfigReady: () => true, setMaskEditNodeId: noop, setRunningNodeId: noop, canvasUnmountedRef: { current: false },
        nodesRef, connectionsRef: { current: [] }, setNodes: (fn: (nodes: CanvasNodeData[]) => CanvasNodeData[]) => { nodesRef.current = fn(nodesRef.current); },
        setConnections: noop, setSelectedNodeIds: noop, setSelectedConnectionIds: noop, setDialogNodeId: noop,
        runCanvasVideoGeneration: noop, loadCanvasImagePricing: noop, loadCanvasVideoPricing: noop, handleGenerateNode: noop, canvasNodePrompt, canvasNodeGenerationMode,
        uploadImage: async (url: string, opts: { compress: boolean }) => {
            uploads.push([url, opts.compress]);
            return { storageKey: url === maskDataUrl ? "image:mask" : "image:src" };
        },
        getImageBlob: async () => missing ? null : new Blob(["mask"]), resolveImageUrl: storageFileUrl,
        runCanvasImageGeneration: async (p: { mask: ReferenceImage; references: ReferenceImage[]; prompt: string }) => {
            calls.push([p.references[0]?.storageKey || "", p.mask?.storageKey || "", p.prompt]);
            throw new Error("上游失败");
        },
        findRetrySourceNode: () => source, generationRequestsRef: { current: new Map() }, mjActionLocksRef: { current: new Set() }, isGenerationCanceled: () => false,
        NODE_STATUS_LOADING: "loading", NODE_STATUS_ERROR: "error",
    };
    const api = runInSandbox<{ maskEditImageNode: Function; handleRetryNode: Function }>(code, env, "({maskEditImageNode,handleRetryNode})");
    await api.maskEditImageNode(source, { prompt: "改背景", maskDataUrl });
    const child = JSON.parse(JSON.stringify(nodesRef.current[1]));
    expect(uploads).toEqual([[source.metadata!.content, false], [maskDataUrl, false]]);
    expect(child.metadata).toMatchObject({ status: "error", generationType: "mask", maskStorageKey: "image:mask" });
    await api.handleRetryNode(child);
    expect(calls).toEqual(Array(2).fill(["image:src", "image:mask", "只修改蒙版透明区域，其他区域保持不变。改背景"]));
    missing = true;
    await api.handleRetryNode(child);
    delete child.metadata.maskStorageKey;
    await api.handleRetryNode(child);
    expect(calls).toHaveLength(2);
    expect(h.messages.slice(-2)).toEqual(Array(2).fill("蒙版不可用，请重新编辑蒙版"));
});

for (const kind of ["video", "audio", "file"] as MediaKind[]) {
    test(kind + " 追加 B 后重试 A：使用 A 的原输入、文件业务号和当前模型", async () => {
        const src = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
        const code = sliceBetween(src, "    const generateMedia = async (", "    // 只接管已有记录");
        const items: LogMediaResult[] = [];
        const log = { id: "log", items: [], [mediaFields[kind]]: items } as GenerationLog;
        const media = createMediaGeneration({
            read: () => log, mounted: () => true, save: async () => {}, handoff: () => {},
            put: ({ id }, item) => {
                const i = items.findIndex(x => x.id === id);
                items[i < 0 ? items.length : i] = item;
            },
        });
        const calls: any[][] = [];
        const request = async (...args: any[]) => {
            const options = args.pop();
            await options.onBeforePost();
            options.onPostStarted();
            calls.push(args);
            options.onSubmitted(makeJob("job-" + calls.length));
            throw new Error("上游失败");
        };
        const config = { model: "first", videoSeconds: "8", audioVoice: "voice-A", apiKey: "never-persist" };
        const env = {
            ...createHarness().env, media, activeLogId: "log", logsRef: { current: [log] }, ensureMediaLog: () => "log",
            effectiveConfig: config, fileKind: "psd", references: [{ storageKey: "ref-A" }],
            videoRefs: [{ storageKey: "video-A", url: "blob:old" }], audioRefs: [{ storageKey: "audio-A", url: "blob:old" }],
            videoQualityValue: "720", videoProtocol: { apiFormat: "openai", mixed: false }, clampVideoSeconds, videoTier, audioVoiceLabel: String, storeImageInput: async (x: unknown) => x,
            buildVideoConfig: (x: unknown) => x, buildEditableFileImages: async (x: ReferenceImage[]) => x.map(ref => ref.storageKey),
            requestAudioJob: request, requestFileJob: request, requestVideoJob: request,
        };
        env.resolvePricedGenerationModels = pricingResolverFor(env);
        const generate = runInSandbox<Function>(code, env, "generateMedia");
        await generate(kind, "A");
        const first = items[0];
        expect(first.status).toBe("failed");
        expect(JSON.stringify(first.retryContext)).not.toMatch(/never-persist|blob:old/);
        env.fileKind = "ppt";
        env.references = [];
        env.videoRefs = [];
        env.audioRefs = [];
        Object.assign(config, { model: "second", videoSeconds: "12", audioVoice: "voice-B" });
        await generate(kind, "B");
        await generate(kind, "", first);
        expect(items).toHaveLength(2);
        expect(calls).toHaveLength(3);
        expect(calls[2][0].model).toBe("second");
        expect(items[0].retryContext).toEqual(first.retryContext);
        expect(items[0].meta?.submitId).not.toBe(first.meta?.submitId);
        if (kind === "file") {
            expect(calls[2][2]).toEqual({ kind: "psd", prompt: "A", clientTaskId: first.meta?.clientTaskId, images: ["ref-A"] });
        } else {
            expect(calls[2][1]).toBe("A");
            if (kind === "audio") expect(calls[2][0].audioVoice).toBe("voice-A");
            else {
                expect(calls[2][0].videoSeconds).toBe("8");
                expect(calls[2].slice(2)).toEqual([[{ storageKey: "ref-A" }], [{ storageKey: "video-A", url: storageFileUrl("video-A") }], [{ storageKey: "audio-A", url: storageFileUrl("audio-A") }]]);
            }
        }
    });
}

test("文件轮播：待确认可刷新和取消，失败可重试，成功只能下载文件和 ZIP", () => {
    const src = fs.readFileSync(new URL("../src/views/create/components/result-carousels.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const code = sliceBetween(src, "function MediaTaskActions(", "export function VideoCarousel(")
        + src.slice(src.indexOf("export function FileCarousel(")).replace("export function", "function");
    const js = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, jsx: ts.JsxEmit.React } }).outputText;
    const actions: string[] = [];
    const React = {
        createElement: (type: unknown, props: any, ...children: unknown[]) => {
            if (typeof type === "function") return type(props);
            if (type === "button") props.onClick();
            return children;
        },
    };
    const render = vm.runInNewContext(js + "\n;FileCarousel", {
        React, MetaLine: () => null, Coverflow: () => null, TEXT_MUTED: "", useFollowTail: () => [1, () => {}],
    });
    for (const status of ["pending", "failed", "success"]) {
        const record = (name: string) => (item: LogMediaResult) => actions.push(name + ":" + item.id);
        render({ files: [{ id: "old" }, { id: status, status, zipUrl: "/zip" }], onCancel: record("cancel"), onRefresh: record("refresh"),
            onRetry: record("retry"), onDownload: record("download"), onDownloadZip: record("zip") });
    }
    expect(actions).toEqual(["refresh:pending", "cancel:pending", "retry:failed", "download:success", "zip:success"]);
});

test("音频只切换模型：预估从 1 点切到 9 点，视频时长按请求使用 30 秒", () => {
    const page = fs.readFileSync(CREATE_PAGE, "utf8");
    const code = sliceBetween(page, "    const activeUserModel =", "    // 模型是否可用于生成");
    let index = 0;
    const memo: { deps: unknown[]; value: unknown }[] = [];
    const env = {
        useMemo: (fn: () => unknown, deps: unknown[]) => {
            const i = index++;
            if (!memo[i] || deps.some((x, j) => !Object.is(x, memo[i].deps[j]))) memo[i] = { deps, value: fn() };
            return memo[i].value;
        },
        mode: "audio", model: "um:image", size: "1:1", videoProtocol: { apiFormat: "minimax" },
        effectiveConfig: { audioModel: "um:A", videoModel: "um:V", videoSeconds: "30" },
        userModelGroups: [{ models: [{ id: "A", creditCost: 1 }, { id: "B", creditCost: 9 },
            { id: "V", creditCost: 2, billingMode: "per_second", priceTiers: { "1080p": 4 } }] }],
        findUserModel, estimateUserModelCost, userModelMjFastMultiplier, videoTier, clampVideoSeconds,
        isNativeMidjourneyImage: false, isMidjourneyIIImage: false, isGeminiImage: false,
        effectiveCount: 1, videoQualityValue: "1080", imagePricingParams: {},
    };
    const render = runInSandbox<() => number>("const render = () => {" + code + "return estimatedCost;}", env, "render");
    expect(render()).toBe(1);
    index = 0;
    env.effectiveConfig = { ...env.effectiveConfig, audioModel: "um:B" };
    expect(render()).toBe(9);
    index = 0;
    env.mode = "video";
    expect(render()).toBe(120);
});

test("Agent 视频只追踪本次条目：同提示词旧成功不能抵消失败，待确认不提前写终态", async () => {
    const page = fs.readFileSync(CREATE_PAGE, "utf8");
    const code = [
        sliceBetween(page, "    const generate = async (", "    const submit = () => {"),
        sliceBetween(page, "    const generateMedia = async (", "    // 只接管已有记录"),
        sliceBetween(page, "        const runAgent = async (", "        const applySettings ="),
    ].join("\n");
    const store = useWorkbenchAgentStore.getState();
    const log = { id: "log", prompt: "same", items: [{ id: "old", status: "success" }], videos: [], successCount: 1 } as GenerationLog;
    const media = createMediaGeneration({
        read: () => log, put: (_, item) => { log.videos = [item]; }, save: async () => {}, mounted: () => true, handoff: () => {},
    }, {
        pollGenerationBySubmitId: async () => ({ status: "timeout" }), waitGenerationJob: async () => makeJob("job"),
        cancelGenerationJob: async () => makeJob("job"), removePendingGeneration: async () => {},
    });
    let fail = true;
    const env = {
        ...createHarness().env, store, media, mode: "image", logsRef: { current: [log] }, activeLogId: "log",
        effectiveConfig: { model: "model", size: "1:1", videoSeconds: "30" }, videoTier, clampVideoSeconds,
        ensureMediaLog: () => "log", videoQualityValue: "720", videoProtocol: { apiFormat: "openai", mixed: false }, buildVideoConfig: (c: unknown) => c,
        videoRefs: [], audioRefs: [], fileKind: "ppt", storeImageInput: async (ref: ReferenceImage) => ref,
        requestVideoJob: async (...args: any[]) => {
            const opts = args.at(-1);
            await opts.onBeforePost();
            opts.onPostStarted();
            if (!fail) throw new GenerationSubmissionError("uncertain", "断网");
            opts.onSubmitted(makeJob("job"));
            throw new Error("上游失败");
        },
    };
    const run = runInSandbox<Function>(code, env, "runAgent");
    const previous = useWorkbenchAgentStore.getState();
    try {
        const check = async () => {
            const taskId = store.dispatchVideo({ prompt: "same", run: true });
            await run("video", { taskId, prompt: "same" });
            syncWorkbenchTasks([log]);
            return useWorkbenchAgentStore.getState().tasks[0];
        };
        expect(await check()).toMatchObject({ status: "failed", successCount: 0, failCount: 1, error: "上游失败" });
        fail = false;
        expect(await check()).toMatchObject({ status: "running", owner: { logId: "log", itemIds: [log.videos![0].id] } });
        log.videos![0].status = "success";
        syncWorkbenchTasks([log]);
        expect(useWorkbenchAgentStore.getState().tasks[0]).toMatchObject({ status: "succeeded", successCount: 1, failCount: 0 });
    } finally {
        useWorkbenchAgentStore.setState(previous);
    }
});

test("快速创作取消准备后立即释放主按钮，旧候选返回不能解锁下一次提交", async () => {
    const h = createHarness();
    const log = { id: "log", items: [], audios: [] } as GenerationLog;
    const media = createMediaGeneration({
        read: () => log, put: (_, entry) => { log.audios = [entry]; },
        mounted: () => true, save: async () => {}, handoff: () => {},
    });
    const releases: (() => void)[] = [];
    const posts: string[] = [];
    h.env.mode = "audio";
    h.env.generateMedia = async (kind: "audio", id: string, _: unknown, submitId: string, onAccepted: () => void) => {
        await media.start({ logId: log.id, kind, id }, {
            meta: { submitId }, onAccepted,
            prepare: async () => ({ prompt: id, references: [], audioRefs: [], videoRefs: [], params: {} }),
            candidates: () => new Promise(resolve => releases.push(() => resolve(["m"]))),
            request: async (_, input) => { posts.push(input.prompt); throw new Error("模拟失败"); },
        });
    };
    const lock = h.env.submitLockRef as { current: boolean };
    const first = h.api.generate("A");
    await waitFor(() => releases.length === 1);
    media.cancel({ logId: log.id, kind: "audio", id: "A" });
    await first;
    expect(lock.current).toBe(false);
    const second = h.api.generate("B");
    await waitFor(() => releases.length === 2);
    releases[0]();
    await Bun.sleep(0);
    expect(lock.current).toBe(true);
    releases[1]();
    await second;
    expect(posts).toEqual(["B"]);
    expect(lock.current).toBe(false);
});

test("Agent 图片命令绑定本批次条目：同会话历史不计入本次成功数", async () => {
    const h = createHarness();
    h.setLog([h.source()]);
    h.setCandidateFormat("openai");
    const bindings: string[][] = [];
    await (h.api.generate as Function)("same", "image", (logId: string, ids: string[]) => bindings.push([logId, ...ids]));
    expect(bindings).toHaveLength(1);
    expect(bindings[0]).toEqual(["log", ...h.logsRef.current[0].items.filter(item => item.id !== "source").map(item => item.id)]);
    expect(bindings[0].length).toBeGreaterThan(1);
});

test("Agent 从其它页面跳转：历史 4 张 4K 恢复后仍只提交命令指定的 1 张 1K", async () => {
    const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
    const tools = fs.readFileSync(new URL("../src/lib/agent/agent-site-tools.ts", import.meta.url), "utf8");
    const h = createHarness();
    h.setLog([]);
    h.setCandidateFormat("openai");
    const previous = useWorkbenchAgentStore.getState();
    const config = { ...h.env.effectiveConfig as object, apiKey: "not-in-command", count: "4", resolution: "4K", size: "9:16", quality: "high" };
    const updateConfig = (key: string, value: string) => {
        Object.assign(config, { [key]: value });
        if (key === "count") h.env.count = Number(value);
    };
    const configStore = { getState: () => ({ config, updateConfig }) };
    const dispatch = runInSandbox<Function>(sliceBetween(tools, "function runImageWorkbench(", "function getVideoConfig("),
        { useConfigStore: configStore, useWorkbenchAgentStore }, "runImageWorkbench");
    const noop = () => {};
    try {
        Object.assign(h.logsRef.current[0], { config: { ...config } });
        dispatch({ prompt: "only one", count: 1, size: "1:1", quality: "low", resolution: "1K" }, noop);
        const store = useWorkbenchAgentStore.getState();
        expect(JSON.stringify(store.imageCommand)).not.toContain("not-in-command");
        const restore = runInSandbox<Function>(sliceBetween(page, "    const selectLog = (logId", "    const removeLog ="), {
            ...h.env, updateConfig, setMobileSessionsOpen: noop, setPromptsByMode: noop, setReferences: noop, setVideoRefs: noop, setAudioRefs: noop, mode: "image",
            RESOLUTION_OPTIONS: [{ value: "4K" }], QUALITY_OPTIONS: [{ value: "high" }],
        }, "selectLog");
        restore("log");
        h.env.effectiveConfig = { ...config };
        expect(config.count).toBe("4");
        const run = runInSandbox<Function>(sliceBetween(page, "        const runAgent = async (", "        const applySettings ="),
            { store, generate: h.api.generate }, "runAgent");
        await run("image", store.imageCommand);
        expect(h.imageCalls).toHaveLength(1);
        expect(h.logsRef.current[0].items[0].requestMeta).toMatchObject({ size: "1:1", quality: "low", resolution: "1K" });
        expect(useWorkbenchAgentStore.getState().tasks[0].owner?.itemIds).toHaveLength(1);
    } finally {
        useWorkbenchAgentStore.setState(previous);
    }
});

test("删除会话：单删、批量删除都不得丢掉在途任务，终态后允许删除", async () => {
    const page = fs.readFileSync(CREATE_PAGE, "utf8");
    const h = createHarness();
    const deleted: string[][] = [];
    const logsRef = { current: [{ id: "live", items: [], videos: [{ id: "item", status: "pending", cancelPending: true }] }, { id: "done", items: [] }] };
    const remove = runInSandbox<Function>(sliceBetween(page, "    const removeLogs = async (", "    /** 上传占位"), {
        ...h.env, logsRef, logStore: { removeItems: (ids: string[]) => deleted.push(ids) },
        setLogState: (next: typeof logsRef.current) => { logsRef.current = next; },
    }, "removeLogs");
    await remove(["live"]);
    await remove(["done", "live"]);
    expect(deleted).toEqual([]);
    expect(logsRef.current).toHaveLength(2);
    expect(h.messages.length).toBe(2);
    Object.assign(logsRef.current[0].videos![0], { status: "failed", cancelPending: false });
    await remove(["done", "live"]);
    expect(deleted).toEqual([["done", "live"]]);
    expect(logsRef.current).toHaveLength(0);
});

test("Agent 视频参数覆盖旧会话，首选 429 后跳过异档并按同档候选落库", async () => {
    const src = fs.readFileSync(CREATE_PAGE, "utf8");
    const code = sliceBetween(src, "    const generateMedia = async (", "    // 只接管已有记录");
    const tools = fs.readFileSync(new URL("../src/lib/agent/agent-site-tools.ts", import.meta.url), "utf8");
    const channels = ["movie-768p", "movie-2K", "movie"].map((name, i) => ({
        id: "c" + i, apiFormat: "minimax", models: [{ name, capabilities: ["video"] }],
    }));
    const config = { ...defaultConfig, videoModel: "um:movie", size: "9:16", channels };
    const previous = useWorkbenchAgentStore.getState();
    const dispatch = runInSandbox<Function>(sliceBetween(tools, "function runVideoWorkbench(", "async function searchPrompts("), {
        useConfigStore: { getState: () => ({ config, updateConfig: (key: string, value: string) => Object.assign(config, { [key]: value }) }) },
        useWorkbenchAgentStore, clampVideoSeconds,
    }, "runVideoWorkbench");
    const log = { id: "log", items: [], videos: [] } as GenerationLog;
    const snapshots: LogMediaResult[] = [];
    const media = createMediaGeneration({
        mounted: () => true, read: () => log, handoff: () => {}, put: (_, item) => { log.videos = [item]; },
        save: async () => { snapshots.push(structuredClone(log.videos![0])); },
    });
    const attempts: string[] = [];
    try {
        dispatch({ prompt: "test", size: "1:1", seconds: "25", resolution: "768" }, () => {});
        const command = useWorkbenchAgentStore.getState().videoCommand!;
        const env = {
            ...createHarness().env, media, planVideoCandidates, resolveModelRequestConfig, buildVideoConfig, videoTier, clampVideoSeconds,
            effectiveConfig: { ...config, size: "9:16", vquality: "2K", videoSeconds: "6" },
            videoProtocol: { apiFormat: "minimax", modelName: "movie-768p" }, videoQualityValue: "2K",
            readModelProtocol: () => ({ apiFormat: "minimax", modelName: "movie-768p", mixed: false }),
            videoRefs: [], audioRefs: [], fileKind: "ppt", storeImageInput: async (x: unknown) => x, ensureMediaLog: () => "log",
            resolveUserModelCandidates: async () => channels.map(c => ({ modelId: c.id + "::" + c.models[0].name })),
            requestVideoJob: async (video: any, ...args: any[]) => {
                const opts = args.at(-1);
                await opts.onBeforePost();
                opts.onPostStarted();
                attempts.push([video.model, video.size, video.videoSeconds, video.vquality].join("/"));
                if (attempts.length === 1) throw new GenerationSubmissionError("rejected", "429", 429);
                const job = makeJob("success");
                opts.onSubmitted(job);
                return { job };
            },
        };
        env.resolvePricedGenerationModels = pricingResolverFor(env);
        const generate = runInSandbox<Function>(code, env, "generateMedia");
        await generate("video", command.prompt, undefined, "first", undefined, undefined, command.settings);
        expect(attempts).toEqual(["c0::movie-768p/1:1/25/768", "c2::movie/1:1/25/768"]);
        expect(log.videos![0]).toMatchObject({ status: "success", meta: { resolution: "768", size: "1:1", seconds: "25" } });
        const sent = snapshots.filter(item => item.submissionPhase === "submitting");
        expect(sent).toHaveLength(2);
        expect(sent[1].meta?.submitId).not.toBe(sent[0].meta?.submitId);
        expect(sent[1].meta?.resolution).toBe("768");
    } finally {
        useWorkbenchAgentStore.setState(previous);
    }
});

test("慢历史 GET 不覆盖已完成生成，也不覆盖同会话刚追加的条目", async () => {
    const { h } = createGrokRaceHarness();
    h.logsRef.current = [];
    const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
    const effect = sliceBetween(page, "    useEffect(() => {\n        // React Strict Mode", "    }, [setLogState]);");
    let release!: () => void;
    const delayed = new Promise<void>((resolve) => { release = resolve; });
    let initialized = false;
    let cleanup: (() => void) | undefined;
    const old = { id: "old", createdAt: 1, prompt: "历史", items: [] };
    const env = {
        ...h.env,
        mediaKinds: ["video", "audio", "file"], mediaFields,
        logStore: { iterate: async (receive: (log: object) => void) => {
            await delayed;
            // GET 在生成前发出，回来的同 ID 记录仍是旧快照。
            receive({ ...h.logsRef.current[0], items: [] });
            receive(old);
        } },
        useEffect: (fn: () => () => void) => { cleanup = fn(); },
        setLogsLoaded: (value: boolean) => { initialized = value; },
    };
    runInSandbox(effect, env, "undefined");
    await h.api.generate("慢网期间生成");
    const live = h.logsRef.current[0];
    expect(live.items[0].status).toBe("success");
    expect(initialized).toBe(false);
    release();
    await waitFor(() => initialized);
    expect(h.logsRef.current).toHaveLength(2);
    expect(h.logsRef.current.find((log) => log.id === live.id)).toBe(live);
    expect(h.logsRef.current.find((log) => log.id === live.id)?.items[0].jobId).toBe(live.items[0].jobId);
    expect(h.logsRef.current.some((log) => log.id === "old")).toBe(true);
    cleanup?.();
});

test("慢历史 GET 合并保留新视频/音频/文件的任务号、稳定地址和取消意图", async () => {
    const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
    const effect = sliceBetween(page, "    useEffect(() => {\n        // React Strict Mode", "    }, [setLogState]);");
    for (const kind of ["video", "audio", "file"] as const) {
        let release!: () => void;
        let initialized = false;
        const delayed = new Promise<void>((resolve) => { release = resolve; });
        const logsRef = { current: [] as GenerationLog[] };
        const env = {
            logsRef, unmountingRef: { current: false }, itemAbortsRef: { current: new Map() }, mediaKinds: [kind], mediaFields, storageFileUrl,
            logStore: { iterate: async (receive: (log: object) => void) => { await delayed; receive({ id: "media", createdAt: 1, items: [], [mediaFields[kind]]: [] }); } },
            useEffect: (fn: () => () => void) => fn(),
            setLogState: (logs: GenerationLog[]) => { logsRef.current = logs; },
            setLogsLoaded: (value: boolean) => { initialized = value; },
        };
        runInSandbox(effect, env, "undefined");
        const item = { id: "item", status: "pending", jobId: "job", cancelPending: true, storageKey: "stable", url: storageFileUrl("stable") };
        logsRef.current = [{ id: "media", items: [], createdAt: 2, [mediaFields[kind]]: [item] } as GenerationLog];
        release();
        await waitFor(() => initialized);
        expect(logsRef.current[0][mediaFields[kind]]?.[0]).toBe(item);
    }
});

test("104-P1-2 历史重读保留另一页面新增条目，本页新任务仍按原号等待，零新建", async () => {
    const h = createHarness(), item = { id: "local", status: "creating", submissionPhase: "submitting", requestMeta: { submitId: "local-submit" } };
    h.setLog([item as ImageGenerationLogItem]);
    const local = h.logsRef.current[0].items[0];
    const remote = { ...h.logsRef.current[0], items: [{ id: "remote", status: "success", jobId: "remote-job", requestMeta: { submitId: "remote-submit" } }] };
    let loaded = false;
    const env = { ...h.env, logStore: { iterate: async (receive: Function) => receive(remote) }, useEffect: (fn: Function) => fn(), setLogsLoaded: () => { loaded = true; } };
    const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
    runInSandbox(sliceBetween(page, "    useEffect(() => {\n        // React Strict Mode", "    }, [setLogState]);"), env, "undefined");
    await waitFor(() => loaded);
    expect(h.logsRef.current[0].items).toHaveLength(2);
    expect(h.logsRef.current[0].items.find((entry) => entry.id === "local")).toBe(local);
    expect(h.logsRef.current[0].items.find((entry) => entry.id === "remote")?.jobId).toBe("remote-job");
    expect(h.imageCalls).toHaveLength(0);
});

test("Strict Mode 重放后旧历史 GET 迟到，不得覆盖新快照或复活已删除会话", async () => {
    const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
    const effect = sliceBetween(page, "    useEffect(() => {\n        // React Strict Mode", "    }, [setLogState]);");
    const loads: Array<{ release: () => void; promise: Promise<void> }> = [];
    const logsRef = { current: [] as GenerationLog[] };
    let setup!: () => () => void;
    let commits = 0;
    const env = {
        logsRef, unmountingRef: { current: false }, itemAbortsRef: { current: new Map() }, mediaKinds: [], mediaFields,
        logStore: { iterate: async (receive: (log: object) => void) => {
            const index = loads.length;
            let release!: () => void;
            const promise = new Promise<void>((resolve) => { release = resolve; });
            loads.push({ release, promise });
            await promise;
            receive({ id: index === 0 ? "deleted" : "current", items: [], createdAt: 1 });
        } },
        useEffect: (fn: () => () => void) => { setup = fn; },
        setLogState: (logs: GenerationLog[]) => { logsRef.current = logs; commits++; },
        setLogsLoaded: () => {},
    };
    runInSandbox(effect, env, "undefined");
    const cleanup = setup();
    cleanup();
    const cleanupNew = setup();
    loads[1].release();
    await waitFor(() => commits === 1);
    loads[0].release();
    await loads[0].promise;
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(logsRef.current.map((log) => log.id)).toEqual(["current"]);
    expect(commits).toBe(1);
    cleanupNew();
});


/** Round 60: execute real group/single/retry entries and actual media HTTP builders. */
function round60Canvas(id: string, cold = false, shared?: CanvasHandoffState) {
    const h = canvasHarness(shared);
    const names = { image: "pic", video: "movie-2K", audio: "voice", text: "chat" };
    const cs = Object.entries(names).map(([kind, name]) => ({ id: "c-" + kind, name: kind, baseUrl: "https://example.invalid/v1", apiKey: "test", managedKey: true, apiFormat: kind === "video" ? "minimax" : "openai", models: [{ name, capabilities: [kind] }] }));
    const config = { ...defaultConfig, channels: cs, count: "2", canvasImageCount: "2", size: "1:1", vquality: "768", videoSeconds: "6", ...Object.fromEntries(Object.keys(names).map((kind) => [kind + "Model", "um:" + id + "-" + kind])) } as any;
    const previous = useUserModelStore.getState();
    useUserModelStore.setState({ loaded: true, groups: [{ id: "g", name: "test", models: Object.keys(names).map((kind) => ({ id: id + "-" + kind, name: kind, capabilities: [kind], creditCost: 1, billingMode: kind === "video" ? "per_second" : "per_call", priceTiers: { "2K": 8 } })) }] as any });
    const candidatesFor = (model: string) => {
        const kind = model.split("-").at(-1)! as keyof typeof names;
        return [{ channelId: "c-" + kind, modelId: "c-" + kind + "::" + names[kind], modelName: names[kind], apiFormat: kind === "video" ? "minimax" : "openai" }];
    };
    if (!cold) updateUserModelProtocol(id + "-video", candidatesFor("video"));
    updateUserModelProtocol(id + "-image", candidatesFor("image"));
    const posted: Array<{ kind: string; um: string; body: any; submitId: string | null; targetUrl: string | null; pricingVersion: string | null }> = [], successes: string[] = [], texts: any[] = [];
    const textRequests: Array<{ url: URL; body: any }> = [];
    const jobs = new Map<string, GenerationJobView>();
    let gets = 0;
    const originalFetch = globalThis.fetch, originalAdapter = axios.defaults.adapter;
    const originalReader = Object.getOwnPropertyDescriptor(globalThis, "FileReader");
    if (!originalReader) Object.defineProperty(globalThis, "FileReader", { configurable: true, value: class {
        result = ""; onload?: () => void;
        readAsDataURL(blob: Blob) { void blob.arrayBuffer().then((bytes) => { this.result = `data:${blob.type};base64,${Buffer.from(bytes).toString("base64")}`; this.onload?.(); }); }
    } });
    globalThis.fetch = (async (url, options) => {
        const address = new URL(String(url), "http://test.invalid");
        if (address.pathname.endsWith("/candidates")) {
            gets++;
            const candidates = candidatesFor(decodeURIComponent(address.pathname.split("/").at(-2)!));
            candidates[0].apiFormat = config.channels.find((c: any) => c.id === candidates[0].channelId)!.apiFormat;
            return Response.json({ code: 0, data: { candidates } });
        }
        if (address.pathname === "/go-api/user/ai-logs") return Response.json({ code: 0 });
        if (address.pathname === "/api/ai-proxy" && options?.method === "POST") {
            textRequests.push({ url: address, body: JSON.parse(String(options.body)) });
            const gemini = address.searchParams.get("url")?.includes(":streamGenerateContent");
            return new Response("data: " + JSON.stringify(gemini ? { candidates: [{ content: { parts: [{ text: "answer" }] } }] } : { type: "response.output_text.delta", delta: "answer" }) + "\n\n", { headers: { "Content-Type": "text/event-stream" } });
        }
        if (address.pathname !== "/go-api/generation/jobs" || options?.method !== "POST") throw new Error("unexpected request " + url);
        const kind = address.searchParams.get("kind")!;
        posted.push({ kind, um: address.searchParams.get("um")!, body: options.body instanceof FormData ? Object.fromEntries(options.body.entries()) : JSON.parse(String(options.body)), submitId: new Headers(options.headers).get("Idempotency-Key"), targetUrl: address.searchParams.get("url"), pricingVersion: new Headers(options.headers).get("X-Canvas-Pricing-Version") });
        const job = { ...makeJob("r60-" + posted.length), kind, model: names[kind as keyof typeof names], result: null, storageKeys: [{ storageKey: "result-" + posted.length, bytes: 1, mimeType: kind + "/test", width: 100, height: 100 }] } as GenerationJobView;
        jobs.set(job.id, job);
        return Response.json({ code: 0, data: job });
    }) as typeof fetch;
    axios.defaults.adapter = async (config) => ({ config, data: { code: 0, data: jobs.get(config.url!.split("/").at(-1)!) }, status: 200, statusText: "OK", headers: {} });
    Object.assign(h.env, {
        effectiveConfig: config, planVideoCandidates, buildGenerationConfig, getGenerationCount, readModelProtocol, loadUserModelProtocol, synchronizeImageCandidateChannels,
        resolvePricedGenerationModels, prepareImageJobReferences, validateVideoJobConfig, prepareVideoJobRequest, createVideoReferencePreparation, assertMidjourneyPricing, resolveModelRequestConfig,
        modelProtocolPendingText, canvasNodePrompt, canvasNodeGenerationMode, findUserModel, estimateUserModelCost, useUserModelStore,
        NODE_DEFAULT_SIZE: Object.fromEntries(Object.values(CanvasNodeType).map((type) => [type, { width: 100, height: 100 }])),
        VIDEO_NODE_MAX_WIDTH: 420, VIDEO_NODE_MAX_HEIGHT: 420, audioMetadata, buildAudioGenerationMetadata,
        nodeSizeFromRatio: () => null, generationReferenceUrls: () => [], isHiddenBatchChild: () => false,
        buildNodeGenerationContext: (nodeId: string, _nodes: unknown, _connections: unknown, prompt: string) => ({ prompt: prompt || h.nodesRef.current.find((n) => n.id === nodeId)?.metadata?.prompt || "", referenceImages: [], referenceVideos: [], referenceAudios: [] }),
        restoreNodeGenerationContext, referenceUrl,
        resolveGenerationModels: async (model: string) => candidatesFor(model).map((c) => c.modelId), resolveUserModelCandidates,
        buildNodeResponseMessages, registerGeneratedTextResource: async () => {},
        canRetryCanvasImageWithEmptyPrompt: () => false, sourceNodeReferenceImages: () => [],
        requestImageJob: (config: any, prompt: string, refs: any[], mask: any, options: any) => requestImageJob(config, prompt, refs, mask, { ...options, submitId: undefined }),
        requestVideoJob: (config: any, prompt: string, refs: any[], video: any[], audio: any[], options: any) => requestVideoJob(config, prompt, refs, video, audio, { ...options, submitId: undefined }),
        requestAudioJob: (config: any, prompt: string, options: any) => requestAudioJob(config, prompt, { ...options, submitId: undefined }),
        requestImageQuestion: async (config: any, messages: any[], delta: any, options: any) => { texts.push(config); return requestImageQuestion(config, messages, delta, options); },
    });
    h.env.resolvePricedGenerationModels = pricingResolverFor(h.env);
    h.env.setConnections = (fn: Function) => {
        const ref = h.env.connectionsRef as { current: any[] };
        ref.current = fn(ref.current);
    };
    (h.env.message as any).success = (text: string) => successes.push(text);
    return { ...h, config, posted, texts, textRequests, successes, jobs, get gets() { return gets; }, cleanup: () => { globalThis.fetch = originalFetch; axios.defaults.adapter = originalAdapter; useUserModelStore.setState(previous); if (originalReader) Object.defineProperty(globalThis, "FileReader", originalReader); else Reflect.deleteProperty(globalThis, "FileReader"); } };
}

for (const kind of ["image", "video", "audio", "text"] as const) for (const grouped of [false, true]) {
    test(`60-P1-1 配置节点 ${kind} ${grouped ? "组内" : "单独"}运行：模型与数量正确，图片数量2不串到视频`, async () => {
        const h = round60Canvas(`r60-${kind}-${grouped}`);
        const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any;
        const node = { id: "config", type: CanvasNodeType.Config, metadata: { generationMode: kind, prompt: "test", groupId: group.id } } as any;
        h.nodesRef.current = [group, node, { id: "empty", type: CanvasNodeType.Image, metadata: { groupId: group.id } } as any];
        try {
            if (grouped) await h.api.runGroup(group);
            else await h.api.handleGenerateNode(node.id, canvasNodeGenerationMode(node), "test");
            expect(h.errors).toEqual([]);
            if (kind === "text") {
                expect(h.posted).toHaveLength(0);
                expect(h.texts).toHaveLength(1);
                expect(h.textRequests).toHaveLength(1);
                for (const config of h.texts) { expect(config.model).toBe("c-text::chat"); expect(config.userModelId).toBe(userModelIdOf(h.config.textModel)); }
            } else {
                expect(h.posted).toHaveLength(kind === "image" ? 2 : 1);
                for (const post of h.posted) {
                    expect(post.kind).toBe(kind);
                    expect(post.um).toBe(h.config[kind + "Model"].slice(3));
                }
                if (kind === "video") expect(h.posted[0].body).toMatchObject({ size: "2K", seconds: "6" });
                if (kind === "image") expect(h.posted.map((p) => p.body.n)).toEqual([1, 1]);
            }
            if (grouped) expect(h.successes).toEqual(["已提交 1 个节点"]);
        } finally { h.cleanup(); }
    });
}

for (const entry of ["retry", "group"] as const) {
    test(`60-P2-1 冷启动 ${entry}：首次只查协议并提示2K/48点，再次确认只提交一个视频`, async () => {
        const h = round60Canvas("r60-cold-" + entry, true);
        const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any;
        const node = { id: "video", type: CanvasNodeType.Video, position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { prompt: "test", model: h.config.videoModel, groupId: "group" } } as any;
        h.nodesRef.current = [group, node];
        const run = () => entry === "retry" ? h.api.handleRetryNode(node) : h.api.runGroup(group);
        try {
            expect(h.gets).toBe(0);
            await run();
            expect(h.gets).toBe(1);
            expect(h.posted).toHaveLength(0);
            expect(h.successes).toHaveLength(0);
            expect(h.warnings.some((text) => text.includes("2K") && text.includes("48 点") && text.includes("再次点击"))).toBe(true);
            await run();
            expect(h.errors).toEqual([]);
            expect(h.posted).toHaveLength(1);
            expect(h.posted[0]).toMatchObject({ kind: "video", body: { size: "2K", seconds: "6" } });
            if (entry === "group") expect(h.successes).toEqual(["已提交 1 个节点"]);
        } finally { h.cleanup(); }
    });
}

test("60-P1-1 组内全部提交被拒绝时不提示已运行；一项受理只统计一项", async () => {
    for (const oneAccepted of [false, true]) {
        const h = round60Canvas("r60-accepted-" + oneAccepted);
        const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any;
        h.nodesRef.current = [group, ...["image", "video"].map((kind) => ({ id: kind, type: CanvasNodeType.Config, metadata: { groupId: "group", generationMode: kind, prompt: "test" } })) as any];
        const realFetch = globalThis.fetch;
        globalThis.fetch = ((url, options) => {
            if (options?.method === "POST" && (!oneAccepted || new URL(String(url), "http://test.invalid").searchParams.get("kind") === "image")) return Promise.resolve(Response.json({ code: 403, msg: "rejected" }, { status: 403 }));
            return realFetch(url, options);
        }) as typeof fetch;
        try {
            await h.api.runGroup(group);
            expect(h.successes).toEqual(oneAccepted ? ["已提交 1 个节点"] : []);
            if (!oneAccepted) expect(h.warnings).toContain("本次没有节点提交成功，请检查提示并确认后重试");
        } finally { h.cleanup(); }
    }
});


for (const state of ["cold", "changed", "ready"] as const) {
    test(`61-P1-1 混合组 ${state}：视频计价通过前整组零POST，确认后各提交一次`, async () => {
        const id = "r61-mixed-" + state, h = round60Canvas(id, state === "cold");
        h.config.count = "1"; h.config.canvasImageCount = "1";
        const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any;
        h.nodesRef.current = [group,
            { id: "image", type: CanvasNodeType.Config, metadata: { groupId: "group", generationMode: "image", composerContent: "draw" } },
            { id: "video", type: CanvasNodeType.Video, position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { groupId: "group", model: h.config.videoModel, prompt: "movie" } },
        ] as any;
        if (state === "changed") updateUserModelProtocol(id + "-video", [{ channelId: "c-video", modelId: "c-video::movie-768p", modelName: "movie-768p", apiFormat: "minimax" }]);
        try {
            await h.api.runGroup(group);
            if (state !== "ready") {
                expect(h.posted).toHaveLength(0);
                expect(h.successes).toHaveLength(0);
                expect(h.warnings).toContain("整组本次未提交任何任务，请确认各节点预估及参数后再次批量运行");
                await h.api.runGroup(group);
            }
            expect(h.errors).toEqual([]);
            expect(h.posted.map((p) => p.kind).sort()).toEqual(["image", "video"]);
            expect(h.posted.find((p) => p.kind === "video")?.body).toMatchObject({ size: "2K", seconds: "6" });
            expect(h.successes).toEqual(["已提交 2 个节点"]);
        } finally { h.cleanup(); }
    });
}

test("61-P1-1 延迟视频候选检查时图片不得抢先提交，同组连点不重复运行", async () => {
    const h = round60Canvas("r61-barrier");
    h.config.count = h.config.canvasImageCount = "1";
    const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any;
    h.nodesRef.current = [group, ...["image", "video"].map((kind) => ({ id: kind, type: CanvasNodeType.Config, metadata: { groupId: "group", generationMode: kind, composerContent: kind } }))] as any;
    const gate = Promise.withResolvers<void>();
    let queried = false;
    const resolve = h.env.resolvePricedGenerationModels as Function;
    h.env.resolvePricedGenerationModels = async (config: any, ...args: any[]) => { queried = true; await gate.promise; return resolve(config, ...args); };
    try {
        const running = h.api.runGroup(group);
        await waitFor(() => queried);
        expect(h.posted).toHaveLength(0);
        await h.api.runGroup(group);
        expect(h.posted).toHaveLength(0);
        gate.resolve(); await running;
        expect(h.posted.map((p) => p.kind).sort()).toEqual(["image", "video"]);
        expect(h.errors).toEqual([]);
    } finally { gate.resolve(); h.cleanup(); }
});

for (const kind of ["image", "video", "audio", "text"] as const) for (const input of ["editor", "upstream-empty", "upstream-unset"]) {
    const upstream = input !== "editor";
    test(`61-P1-2 ${kind} 配置节点本身重试：${input}、模式与节点类型不丢失`, async () => {
        const h = round60Canvas(`r61-retry-${kind}-${input}`);
        h.config.count = h.config.canvasImageCount = "1";
        const node = { id: "config", type: CanvasNodeType.Config, position: { x: 0, y: 0 }, width: 100, height: 100,
            metadata: { generationMode: kind, composerContent: input === "upstream-unset" ? undefined : upstream ? "" : "editor prompt" } } as any;
        const text = { id: "source", type: CanvasNodeType.Text, metadata: { content: "upstream words" } } as any;
        h.nodesRef.current = upstream ? [node, text] : [node];
        if (upstream) (h.env.connectionsRef as any).current = [{ id: "reference", fromNodeId: "source", toNodeId: "config" }];
        h.env.buildNodeGenerationContext = buildNodeGenerationContext;
        let rejected = false, textAttempts = 0;
        const baseFetch = globalThis.fetch, baseText = h.env.requestImageQuestion as Function;
        globalThis.fetch = ((url, options) => {
            if (kind !== "text" && !rejected && options?.method === "POST") { rejected = true; return Promise.resolve(Response.json({ code: 403, msg: "simulated initial failure" }, { status: 403 })); }
            return baseFetch(url, options);
        }) as typeof fetch;
        h.env.requestImageQuestion = async (...args: any[]) => { if (++textAttempts === 1) throw new Error("simulated initial failure"); return baseText(...args); };
        try {
            await h.api.handleGenerateNode(node.id, kind, canvasNodePrompt(node));
            expect(h.nodesRef.current.find((n) => n.id === "config")?.type).toBe(CanvasNodeType.Config);
            const retryNode = h.nodesRef.current.find((n) => n.id === "config")!;
            h.errors.length = 0;
            await h.api.handleRetryNode(retryNode);
            expect(h.errors).toEqual([]);
            expect(h.nodesRef.current.find((n) => n.id === "config")?.type).toBe(CanvasNodeType.Config);
            if (kind === "text") {
                expect(textAttempts).toBe(2);
                expect(h.texts).toHaveLength(1);
                expect(h.texts[0].model).toBe("c-text::chat"); expect(h.texts[0].userModelId).toBe(userModelIdOf(h.config.textModel));
            } else {
                expect(rejected).toBe(true);
                expect(h.posted).toHaveLength(1);
                expect(h.posted[0].kind).toBe(kind);
                expect(h.posted[0].um).toBe(h.config[kind + "Model"].slice(3));
                const sentPrompt = h.posted[0].body.prompt || h.posted[0].body.input;
                expect(sentPrompt).toContain(upstream ? "upstream words" : "editor prompt");
                if (upstream) expect(sentPrompt.split("upstream words")).toHaveLength(2);
            }
        } finally { h.cleanup(); }
    });
}

for (const kind of ["image", "text"] as const) {
    test(`61-P1-2 ${kind} 部分成功时保留成功子节点，配置重试只引导失败项，不整批重发`, async () => {
        const h = round60Canvas("r61-partial-" + kind);
        const node = { id: "config", type: CanvasNodeType.Config, position: { x: 0, y: 0 }, width: 100, height: 100,
            metadata: { generationMode: kind, composerContent: "two outputs", textCount: 2 } } as any;
        h.nodesRef.current = [node];
        const failure = Promise.withResolvers<void>();
        let calls = 0;
        const baseFetch = globalThis.fetch, baseText = h.env.requestImageQuestion as Function;
        if (kind === "image") globalThis.fetch = (async (url, options) => {
            if (options?.method === "POST" && ++calls === 2) { await failure.promise; return Response.json({ code: 403, msg: "second failed" }, { status: 403 }); }
            return baseFetch(url, options);
        }) as typeof fetch;
        else h.env.requestImageQuestion = async (...args: any[]) => { if (++calls === 2) { await failure.promise; throw new Error("second failed"); } return baseText(...args); };
        try {
            const pending = h.api.handleGenerateNode(node.id, kind, canvasNodePrompt(node));
            await waitFor(() => h.nodesRef.current.some((n) => n.id !== node.id && n.metadata.status === "success"));
            failure.resolve(); await pending;
            const delivered = h.nodesRef.current.find((n) => n.id !== node.id && n.metadata.status === "success")!;
            const saved = structuredClone(delivered);
            expect(saved).toBeTruthy();
            await h.api.handleRetryNode(h.nodesRef.current.find((n) => n.id === node.id)!);
            expect(calls).toBe(2);
            expect(h.warnings.some((text) => text.includes("仅重试失败的结果节点"))).toBe(true);
            expect(h.nodesRef.current.find((n) => n.id === saved.id)).toEqual(saved);
            expect(h.nodesRef.current.find((n) => n.id === node.id)?.type).toBe(CanvasNodeType.Config);
        } finally { failure.resolve(); h.cleanup(); }
    });
}

test("61-P1-1 混合组的已受理任务后来失败，不自动重跑其它节点", async () => {
    const h = round60Canvas("r61-accepted-failure");
    h.config.count = h.config.canvasImageCount = "1";
    const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any;
    h.nodesRef.current = [group, ...["image", "video"].map((kind) => ({ id: kind, type: CanvasNodeType.Config, metadata: { groupId: "group", generationMode: kind, composerContent: kind } }))] as any;
    const adapter = axios.defaults.adapter as Function;
    axios.defaults.adapter = async (config) => {
        const response = await adapter(config);
        if (response.data.data.kind === "image") { response.data.data.status = "failed"; response.data.data.errorMessage = "upstream rejected"; }
        return response;
    };
    try {
        await h.api.runGroup(group);
        expect(h.posted.map((p) => p.kind).sort()).toEqual(["image", "video"]);
        expect(h.successes).toEqual(["已提交 2 个节点"]);
        expect(h.errors.length).toBeGreaterThan(0);
        await new Promise((r) => setTimeout(r, 10));
        expect(h.posted).toHaveLength(2);
    } finally { h.cleanup(); }
});


for (const protocol of ["openai", "gemini"]) for (const reverse of [false, true]) for (const entry of ["single", "group", "retry"]) {
    test(`62-P1-1 文本真实流请求 ${protocol}/${entry}/reverse=${reverse}：渠道、模型、um 与协议不串用`, async () => {
        const h = round60Canvas(`r62-route-${protocol}-${reverse}-${entry}`);
        const channel = h.config.channels.find((c: any) => c.id === "c-text");
        channel.apiFormat = protocol;
        if (reverse) h.config.channels.reverse();
        const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any;
        const node = { id: "config", type: CanvasNodeType.Config, metadata: { groupId: group.id, generationMode: "text", composerContent: "hello" } } as any;
        h.nodesRef.current = [group, node];
        h.env.buildNodeGenerationContext = buildNodeGenerationContext;
        h.env.findRetrySourceNode = findRetrySourceNode;
        const base = globalThis.fetch;
        let rejected = false;
        if (entry === "retry") globalThis.fetch = (async (url, options) => {
            const response = await base(url, options);
            if (!rejected && String(url).startsWith("/api/ai-proxy")) { rejected = true; return new Response("temporary failure", { status: 503 }); }
            return response;
        }) as typeof fetch;
        try {
            if (entry === "group") await h.api.runGroup(group);
            else await h.api.handleGenerateNode(node.id, "text", canvasNodePrompt(node));
            if (entry === "retry") {
                expect(h.textRequests).toHaveLength(1); // 已提交请求失败，不自动换候选。
                const failed = h.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!;
                expect(failed.metadata.status).toBe("error");
                h.errors.length = 0;
                await h.api.handleRetryNode(failed);
            }
            expect(h.errors).toEqual([]);
            expect(h.textRequests).toHaveLength(entry === "retry" ? 2 : 1);
            for (const sent of h.textRequests) {
                expect(sent.url.searchParams.get("credential")).toBe("c-text");
                expect(sent.url.searchParams.get("um")).toBe(h.config.textModel.slice(3));
                const upstream = new URL(sent.url.searchParams.get("url")!);
                if (protocol === "gemini") {
                    expect(upstream.pathname).toBe("/v1/models/chat:streamGenerateContent");
                    expect(sent.body.contents[0].parts[0].text).toBe("hello");
                    expect(sent.body.input).toBeUndefined();
                } else {
                    expect(upstream.pathname).toBe("/v1/responses");
                    expect(sent.body.model).toBe("chat");
                    expect(sent.body.contents).toBeUndefined();
                }
            }
        } finally { h.cleanup(); }
    });
}

for (const outcome of ["empty", "unavailable", "candidate-error", "cancelled", "stream-error"]) {
    test(`62-P1-1 文本 ${outcome} 不回退首渠道、不自动重发，显式um不受全局残留影响`, async () => {
        const h = round60Canvas("r62-text-" + outcome);
        const base = globalThis.fetch;
        let submitted = 0, queried = 0;
        const controller = new AbortController();
        globalThis.fetch = (async (url, options) => {
            if (String(url).includes("/candidates")) {
                queried++;
                if (outcome === "cancelled") controller.abort();
                if (outcome === "candidate-error") return Response.json({ code: 500, msg: "candidate unavailable" }, { status: 500 });
                if (outcome === "empty" || outcome === "unavailable") return Response.json({ code: 0, data: { candidates: outcome === "empty" ? [] : [{ modelId: "missing::chat", apiFormat: "openai" }] } });
            }
            if (String(url).startsWith("/api/ai-proxy")) {
                submitted++;
                const sent = new URL(String(url), "http://test.invalid");
                expect(sent.searchParams.get("um")).toBe(h.config.textModel.slice(3));
                return new Response('data: {"type":"response.output_text.delta","delta":"partial"}\n\ndata: {"error":{"message":"stream failed"}}\n\n', { headers: { "Content-Type": "text/event-stream" } });
            }
            return base(url, options);
        }) as typeof fetch;
        try {
            await expect(requestImageQuestion({ ...h.config, model: h.config.textModel, userModelId: "stale-other-model" }, [{ role: "user", content: "hello" }], () => {}, { signal: controller.signal })).rejects.toThrow();
            expect(queried).toBe(1);
            expect(submitted).toBe(outcome === "stream-error" ? 1 : 0);
        } finally { h.cleanup(); }
    });
}

for (const grouped of [false, true]) for (const [imageCount, textCount] of [[4, undefined], [4, 1], [1, 3], [4, 15], [4, 99], [4, 0]]) {
    test(`62-P1-2 ${grouped ? "组" : "单独"} 图片${imageCount}/文本${textCount}：真实POST与结果数只看文本1-15次数`, async () => {
        const h = round60Canvas(`r62-count-${grouped}-${textCount}`);
        h.config.count = h.config.canvasImageCount = String(imageCount);
        const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any;
        const node = { id: "config", type: CanvasNodeType.Config, metadata: { generationMode: "text", groupId: "group", count: imageCount, textCount, composerContent: "hello" } } as any;
        h.nodesRef.current = [group, node];
        try {
            if (grouped) await h.api.runGroup(group);
            else await h.api.handleGenerateNode(node.id, "text", canvasNodePrompt(node));
            const expected = textCount ? Math.min(15, textCount) : 1;
            expect(h.errors).toEqual([]);
            expect(h.textRequests).toHaveLength(expected);
            expect(h.nodesRef.current.filter((n) => n.type === CanvasNodeType.Text && n.metadata.status === "success")).toHaveLength(expected);
            expect(h.posted).toHaveLength(0);
        } finally { h.cleanup(); }
    });
}

test("62-P1-2 普通文本节点无论图片/文本次数多少只生成一次", async () => {
    const h = round60Canvas("r62-plain-text");
    const node = { id: "text", type: CanvasNodeType.Text, metadata: { model: h.config.textModel, prompt: "hello", count: 4, textCount: 15 } } as any;
    h.nodesRef.current = [node];
    try {
        await h.api.handleGenerateNode(node.id, "text", "hello");
        expect(h.errors).toEqual([]);
        expect(h.textRequests).toHaveLength(1);
    } finally { h.cleanup(); }
});

for (const input of ["upstream", "editor-reference", "mixed", "modify-text"]) {
    test(`62-P2-1 ${input} 部分成功后只重试失败子节点，真实请求与首次相同且上游文字只出现一次`, async () => {
        const h = round60Canvas("r62-context-" + input);
        const source = { id: "source", type: CanvasNodeType.Text, metadata: { content: "unique-source" } } as any;
        const node = { id: "config", type: input === "modify-text" ? CanvasNodeType.Text : CanvasNodeType.Config, metadata: { generationMode: "text", model: h.config.textModel, textCount: 2, content: input === "modify-text" ? "original words" : undefined, composerContent: input === "upstream" ? "" : input === "editor-reference" ? "summarize @[node:source]" : "editor instruction" } } as any;
        h.nodesRef.current = [source, node];
        (h.env.connectionsRef as any).current = [{ id: "source-link", fromNodeId: "source", toNodeId: "config" }];
        h.env.buildNodeGenerationContext = buildNodeGenerationContext;
        h.env.findRetrySourceNode = findRetrySourceNode;
        const base = globalThis.fetch;
        let attempts = 0;
        globalThis.fetch = (async (url, options) => {
            const response = await base(url, options);
            if (String(url).startsWith("/api/ai-proxy") && ++attempts === (input === "modify-text" ? 1 : 2)) return new Response("upstream failed", { status: 503 });
            return response;
        }) as typeof fetch;
        try {
            await h.api.handleGenerateNode(node.id, "text", canvasNodePrompt(node));
            const failed = h.nodesRef.current.find((n) => n.id !== node.id && n.metadata.status === "error")!;
            const delivered = h.nodesRef.current.find((n) => n.id !== node.id && n.id !== source.id && n.metadata.status === "success");
            const saved = delivered && structuredClone(delivered);
            expect(failed).toBeTruthy();
            expect(h.textRequests).toHaveLength(input === "modify-text" ? 1 : 2);
            const initial = h.textRequests.at(-1)!.body.input;
            h.errors.length = 0;
            await h.api.handleRetryNode(failed);
            expect(h.errors).toEqual([]);
            expect(h.textRequests).toHaveLength(input === "modify-text" ? 2 : 3);
            expect(h.textRequests.at(-1)!.body.input).toEqual(initial);
            expect(JSON.stringify(initial).split("unique-source")).toHaveLength(2);
            if (saved) expect(h.nodesRef.current.find((n) => n.id === saved.id)).toEqual(saved);
        } finally { h.cleanup(); }
    });
}

for (const action of ["unchanged", "ungroup", "move", "delete", "add", "edit", "solo-pending", "solo-done"]) {
    test(`62-P2-3 组候选预检期间 ${action}：失效快照整组零提交，不重跑已完成的单独任务`, async () => {
        const h = round60Canvas("r62-group-" + action);
        h.config.count = h.config.canvasImageCount = "1";
        const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any;
        h.nodesRef.current = [group, ...["image", "video"].map((kind) => ({ id: kind, type: CanvasNodeType.Config, metadata: { groupId: "group", generationMode: kind, composerContent: kind } }))] as any;
        const gate = Promise.withResolvers<void>(), hydrateGate = Promise.withResolvers<void>();
        const resolve = h.env.resolvePricedGenerationModels as Function;
        let queried = false, hydrating = false;
        h.env.resolvePricedGenerationModels = async (config: any, ...args: any[]) => { queried = true; await gate.promise; return resolve(config, ...args); };
        try {
            const pending = h.api.runGroup(group);
            await waitFor(() => queried);
            expect(h.posted).toHaveLength(0);
            let solo: Promise<void> | undefined;
            if (action === "ungroup") h.nodesRef.current = h.nodesRef.current.filter((n) => n.id !== group.id);
            if (action === "move") h.nodesRef.current = h.nodesRef.current.map((n) => n.id === "video" ? { ...n, metadata: { ...n.metadata, groupId: "another-group" } } : n);
            if (action === "delete") h.nodesRef.current = h.nodesRef.current.filter((n) => n.id !== "video");
            if (action === "add") h.nodesRef.current.push({ id: "extra", type: CanvasNodeType.Config, metadata: { groupId: "group", generationMode: "image", composerContent: "extra" } } as any);
            if (action === "edit") h.nodesRef.current = h.nodesRef.current.map((n) => n.id === "image" ? { ...n, metadata: { ...n.metadata, composerContent: "edited" } } : n);
            if (action === "solo-pending") h.env.hydrateNodeGenerationContext = async (ctx: unknown) => { if (!hydrating) { hydrating = true; await hydrateGate.promise; } return ctx; };
            if (action.startsWith("solo")) {
                solo = h.api.handleGenerateNode("image", "image", "image");
                if (action === "solo-done") await solo;
                else await waitFor(() => hydrating);
            }
            gate.resolve(); await pending;
            if (action === "solo-pending") { expect(h.posted).toHaveLength(0); hydrateGate.resolve(); await solo; }
            expect(h.errors).toEqual([]);
            expect(h.posted.map((p) => p.kind).sort()).toEqual(action === "unchanged" ? ["image", "video"] : action.startsWith("solo") ? ["image"] : []);
            if (action !== "unchanged") expect(h.warnings).toContain("组或成员已变化，本次未提交任何任务，请重新批量运行");
        } finally { gate.resolve(); hydrateGate.resolve(); h.cleanup(); }
    });
}


for (const kind of ["image", "video", "audio", "text"] as const) for (const stage of ["references", "saved-intent"]) {
    if (kind === "text" && stage === "saved-intent") continue; // 文本直流无任务意图持久化，已在参考准备边界覆盖。
    test(`62-P2-3 ${kind} 组预检已通过，${stage}等待时解组，真正POST边界仍拦截`, async () => {
        const h = round60Canvas(`r62-last-boundary-${kind}-${stage}`);
        h.config.count = h.config.canvasImageCount = "1";
        const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any;
        h.nodesRef.current = [group, { id: "member", type: CanvasNodeType.Config, metadata: { groupId: "group", generationMode: kind, composerContent: "run once" } }] as any;
        const gate = Promise.withResolvers<void>();
        let waiting = false;
        if (stage === "references") h.env.hydrateNodeGenerationContext = async (ctx: unknown) => { waiting = true; await gate.promise; return ctx; };
        else h.env.flushCanvasProjectSaves = async () => { waiting = true; await gate.promise; };
        try {
            const pending = h.api.runGroup(group);
            await waitFor(() => waiting);
            expect(h.posted).toHaveLength(0);
            expect(h.textRequests).toHaveLength(0);
            h.nodesRef.current = h.nodesRef.current.filter((node) => node.id !== group.id);
            gate.resolve(); await pending;
            expect(h.posted).toHaveLength(0);
            expect(h.textRequests).toHaveLength(0);
            expect(h.successes).toEqual([]);
            expect([...h.errors, ...h.warnings].some((error) => error.includes("组或成员已变化"))).toBe(true);
            expect(h.nodesRef.current.some((node) => node.metadata.generationSubmissionPending)).toBe(false);
        } finally { gate.resolve(); h.cleanup(); }
    });
}


for (const kind of ["video", "audio"] as const) {
    test(`62-P2-3 原位生成空${kind}节点保留分组，正常组不会被自身状态更新误拦截`, async () => {
        const h = round60Canvas("r62-empty-" + kind);
        const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any;
        const node = { id: "empty", type: kind === "video" ? CanvasNodeType.Video : CanvasNodeType.Audio, position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { groupId: "group", model: h.config[kind + "Model"], prompt: "hello" } } as any;
        h.nodesRef.current = [group, node];
        try {
            await h.api.runGroup(group);
            expect(h.errors).toEqual([]);
            expect(h.posted.map((p) => p.kind)).toEqual([kind]);
            expect(h.nodesRef.current.find((n) => n.id === node.id)?.metadata.groupId).toBe("group");
        } finally { h.cleanup(); }
    });
}


for (const kind of ["video", "text"] as const) {
    test(`63-P1-1 ${kind} 失败结果重试按结果节点快照，不采信父配置的新价格`, async () => {
        const h = round60Canvas("r63-price-" + kind);
        h.config.count = "1";
        const configNode = { id: "config", type: CanvasNodeType.Config, metadata: { generationMode: kind, model: h.config[kind + "Model"], composerContent: "saved prompt", seconds: "6", vquality: "2K" } } as any;
        h.nodesRef.current = [configNode];
        const base = globalThis.fetch; let first = true;
        globalThis.fetch = (async (url, options) => {
            const response = await base(url, options);
            if (options?.method === "POST" && (String(url).includes("generation/jobs") || String(url).startsWith("/api/ai-proxy")) && first) { first = false; return new Response("rejected", { status: 403 }); }
            return response;
        }) as typeof fetch;
        try {
            await h.api.handleGenerateNode(configNode.id, kind, "saved prompt");
            const failed = h.nodesRef.current.find((item) => item.id !== configNode.id && item.metadata.status === "error")!;
            expect(failed).toBeTruthy();
            const selectedModel = h.config[kind + "Model"];
            h.config[kind + "Model"] = "um:replacement-" + kind;
            h.config.videoSeconds = "10"; h.config.vquality = "768";
            h.errors.length = 0;
            await h.api.handleRetryNode(failed);
            expect(h.errors).toEqual([]);
            if (kind === "video") {
                expect(h.posted).toHaveLength(2);
                expect(h.posted[1]).toMatchObject({ um: selectedModel.slice(3), body: { seconds: "6", size: "2K" } });
                expect(estimateUserModelCost(findUserModel(useUserModelStore.getState().groups, selectedModel), { capability: "video", seconds: 6, quality: "2K" })).toBe(48);
            } else {
                expect(h.textRequests).toHaveLength(2);
                expect(h.textRequests[1]!.url.searchParams.get("um")).toBe(selectedModel.slice(3));
            }
        } finally { globalThis.fetch = base; h.cleanup(); }
    });
}

for (const kind of ["video", "audio"] as const) {
    test(`63-P2-1 ${kind} 连续失败结果重试两次，上游文字不会重复追加`, async () => {
        const h = round60Canvas("r63-media-prompt-" + kind); h.config.count = "1";
        const source = { id: "source", type: CanvasNodeType.Text, metadata: { content: "unique-source" } } as any;
        const configNode = { id: "config", type: CanvasNodeType.Config, metadata: { generationMode: kind, composerContent: "", model: h.config[kind + "Model"], seconds: "6" } } as any;
        h.nodesRef.current = [source, configNode];
        (h.env.connectionsRef as any).current = [{ id: "source", fromNodeId: source.id, toNodeId: configNode.id }];
        h.env.buildNodeGenerationContext = buildNodeGenerationContext;
        const base = globalThis.fetch, prompts: string[] = []; let failureCount = 0;
        globalThis.fetch = (async (url, options) => {
            if (options?.method === "POST" && (String(url).includes("generation/jobs") || String(url).startsWith("/api/ai-proxy"))) {
                const body = options.body instanceof FormData ? Object.fromEntries(options.body.entries()) : JSON.parse(String(options.body));
                prompts.push(String(kind === "audio" ? body.input : body.prompt));
                if (failureCount++ < 2) return new Response("rejected", { status: 403 });
            }
            return base(url, options);
        }) as typeof fetch;
        try {
            await h.api.handleGenerateNode(configNode.id, kind, "");
            for (let retry = 0; retry < 2; retry++) {
                const result = h.nodesRef.current.find((item) => item.id !== configNode.id && item.type === (kind === "video" ? CanvasNodeType.Video : CanvasNodeType.Audio))!;
                expect(result.metadata.status).toBe("error");
                await h.api.handleRetryNode(result);
            }
            expect(prompts).toHaveLength(3);
            expect(prompts[0]).toContain("unique-source");
            expect(prompts[0]).toBe(prompts[1]); expect(prompts[1]).toBe(prompts[2]);
        } finally { globalThis.fetch = base; h.cleanup(); }
    });
}

test("63-P2-2 文本重试按首次选中的图片A恢复，即使编辑器清空且连接改成B", async () => {
    const h = round60Canvas("r63-text-refs"); h.config.count = "1";
    const a = { id: "a", type: CanvasNodeType.Image, metadata: { content: "https://reference.test/A.png", mimeType: "image/png" } } as any;
    const b = { id: "b", type: CanvasNodeType.Image, metadata: { content: "https://reference.test/B.png", mimeType: "image/png" } } as any;
    const node = { id: "config", type: CanvasNodeType.Config, metadata: { generationMode: "text", textCount: 2, composerContent: "sum @[node:a]", model: h.config.textModel } } as any;
    h.nodesRef.current = [a, b, node]; (h.env.connectionsRef as any).current = [{ id: "a", fromNodeId: "a", toNodeId: node.id }, { id: "b", fromNodeId: "b", toNodeId: node.id }];
    h.env.buildNodeGenerationContext = buildNodeGenerationContext;
    h.env.hydrateNodeGenerationContext = hydrateNodeGenerationContext;
    const base = globalThis.fetch; let proxy = 0;
    globalThis.fetch = (async (url, options) => {
        if (String(url).startsWith("https://reference.test/")) return new Response(String(url).includes("/A.") ? "PNG_A" : "PNG_B", { headers: { "content-type": "image/png" } });
        if (String(url).startsWith("/api/ai-proxy") && options?.method === "POST") { const response = await base(url, options); if (++proxy === 2) return new Response("failed", { status: 503 }); return response; }
        return base(url, options);
    }) as typeof fetch;
    try {
        await h.api.handleGenerateNode(node.id, "text", canvasNodePrompt(node));
        const failed = h.nodesRef.current.find((item) => item.type === CanvasNodeType.Text && item.metadata.status === "error")!;
        expect(failed.metadata.generationReferences?.images).toEqual(["https://reference.test/A.png"]);
        node.metadata.composerContent = ""; (h.env.connectionsRef as any).current = [{ id: "b", fromNodeId: "b", toNodeId: node.id }];
        const count = h.textRequests.length;
        await h.api.handleRetryNode(failed);
        const retry = JSON.stringify(h.textRequests[count]!.body.input);
        expect(h.textRequests).toHaveLength(count + 1);
        expect(retry).toContain("UE5HX0E="); expect(retry).not.toContain("UE5HX0I=");
    } finally { globalThis.fetch = base; h.cleanup(); }
});

for (const grouped of [false, true]) {
    test(`63-P2-3 纯图参考的图片+视频${grouped ? "组运行" : "单独运行"}都提交，空白负例不提交`, async () => {
        const h = round60Canvas("r63-ref-only-" + grouped); h.config.count = h.config.canvasImageCount = "1";
        const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any;
        const ref = { id: "ref", type: CanvasNodeType.Image, metadata: { content: "https://reference.test/only.png", mimeType: "image/png" } } as any;
        const image = { id: "image", type: CanvasNodeType.Config, metadata: { groupId: "group", generationMode: "image", composerContent: "", model: h.config.imageModel } } as any;
        const video = { id: "video", type: CanvasNodeType.Config, metadata: { groupId: "group", generationMode: "video", composerContent: "", model: h.config.videoModel } } as any;
        const blank = { id: "blank", type: CanvasNodeType.Config, metadata: { groupId: "group", generationMode: "image", composerContent: "" } } as any;
        h.nodesRef.current = grouped ? [group, ref, image, video, blank] : [ref, image, video, blank];
        (h.env.connectionsRef as any).current = [{ id: "ir", fromNodeId: ref.id, toNodeId: image.id }, { id: "vr", fromNodeId: ref.id, toNodeId: video.id }];
        h.env.buildNodeGenerationContext = buildNodeGenerationContext;
        const base = globalThis.fetch;
        globalThis.fetch = (async (url, options) => String(url) === "https://reference.test/only.png" ? new Response("PNG_ONLY", { headers: { "content-type": "image/png" } }) : base(url, options)) as typeof fetch;
        try {
            if (grouped) await h.api.runGroup(group);
            else { await h.api.handleGenerateNode(image.id, "image", ""); await h.api.handleGenerateNode(video.id, "video", ""); await h.api.handleGenerateNode(blank.id, "image", ""); }
            expect(h.errors).toEqual([]);
            expect(h.posted.map((item) => item.kind).sort()).toEqual(["image", "video"]);
            expect(h.posted.find((item) => item.kind === "video")?.body.prompt).toBe("");
        } finally { globalThis.fetch = base; h.cleanup(); }
    });
}

test("63-P2-3 纯图参考的视频首次失败后可按已保存输入重试", async () => {
    const h = round60Canvas("r63-video-ref-retry"); h.config.count = "1";
    const ref = { id: "ref", type: CanvasNodeType.Image, metadata: { content: "https://reference.test/retry.png", mimeType: "image/png" } } as any;
    const node = { id: "config", type: CanvasNodeType.Config, metadata: { generationMode: "video", composerContent: "", model: h.config.videoModel } } as any;
    h.nodesRef.current = [ref, node]; (h.env.connectionsRef as any).current = [{ id: "link", fromNodeId: ref.id, toNodeId: node.id }]; h.env.buildNodeGenerationContext = buildNodeGenerationContext;
    const base = globalThis.fetch; let rejected = false;
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "https://reference.test/retry.png") return new Response("PNG_RETRY", { headers: { "content-type": "image/png" } });
        const response = await base(url, options);
        if (options?.method === "POST" && String(url).includes("generation/jobs") && !rejected) { rejected = true; return new Response("rejected", { status: 403 }); }
        return response;
    }) as typeof fetch;
    try {
        await h.api.handleGenerateNode(node.id, "video", "");
        const failed = h.nodesRef.current.find((item) => item.type === CanvasNodeType.Video)!;
        expect(failed.metadata.status).toBe("error"); h.errors.length = 0;
        await h.api.handleRetryNode(failed);
        expect(h.errors).toEqual([]); expect(h.posted).toHaveLength(2);
        expect(h.posted[1]?.body.prompt).toBe("");
    } finally { globalThis.fetch = base; h.cleanup(); }
});

for (const newer of [false, true]) {
    test(`63-P2-4 最后文本失败项成功后，父配置${newer ? "新批次不受旧回执影响" : "清除错误"}`, async () => {
        const h = round60Canvas("r63-parent-" + newer); h.config.count = "1";
        const node = { id: "config", type: CanvasNodeType.Config, metadata: { generationMode: "text", textCount: 2, composerContent: "prompt", model: h.config.textModel } } as any;
        h.nodesRef.current = [node]; const base = globalThis.fetch; let calls = 0;
        globalThis.fetch = (async (url, options) => String(url).startsWith("/api/ai-proxy") && options?.method === "POST" && ++calls === 2 ? new Response("failed", { status: 503 }) : base(url, options)) as typeof fetch;
        try {
            await h.api.handleGenerateNode(node.id, "text", "prompt");
            const failed = h.nodesRef.current.find((item) => item.type === CanvasNodeType.Text && item.metadata.status === "error")!;
            const batchId = failed.metadata.generationBatchId!;
            expect(h.nodesRef.current.find((item) => item.id === node.id)?.metadata.status).toBe("error");
            if (newer) h.nodesRef.current = h.nodesRef.current.map((item) => item.id === node.id ? { ...item, metadata: { ...item.metadata, generationOperationId: "new-op", status: "loading", errorDetails: "new batch" } } : item);
            h.errors.length = 0; await h.api.handleRetryNode(failed);
            const parent = h.nodesRef.current.find((item) => item.id === node.id)!;
            expect(parent.metadata.generationOperationId).toBe(newer ? "new-op" : batchId);
            expect(parent.metadata.status).toBe(newer ? "loading" : "success");
            expect(parent.metadata.errorDetails).toBe(newer ? "new batch" : undefined);
            expect(calls).toBe(3);
        } finally { globalThis.fetch = base; h.cleanup(); }
    });
}


/** All traffic stays intercepted; exercise the real selection, storage hydration and HTTP constructors. */
function round63Canvas(id: string, shared?: CanvasHandoffState) {
    const h = round60Canvas(id, false, shared);
    h.config.count = h.config.canvasImageCount = "1";
    h.config.channels.forEach((channel: any) => { channel.referenceImageRequestFormat = "url"; });
    Object.assign(h.env, { buildNodeGenerationContext, hydrateNodeGenerationContext, findRetrySourceNode });
    const base = globalThis.fetch;
    const missing = new Set<string>();
    const readKeys: string[] = [];
    const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSk0AAAAASUVORK5CYII=", "base64");
    const picture = (key: string) => Buffer.concat([png, Buffer.from(key)]);
    let rejected = 0;
    globalThis.fetch = (async (url, options) => {
        const path = new URL(String(url), "http://test.invalid").pathname;
        if (path === "/go-api/storage/files/public-url") {
            const key = JSON.parse(String(options?.body)).storageKey;
            return missing.has(key) ? Response.json({ code: 404, msg: "reference missing" }, { status: 404 }) : Response.json({ code: 0, data: { url: "https://reference.test/" + encodeURIComponent(key) } });
        }
        if (path.startsWith("/go-api/storage/files/") || String(url).startsWith("https://reference.test/")) {
            const key = decodeURIComponent(path.split("/").at(-1)!);
            readKeys.push(key);
            return missing.has(key) ? new Response("missing", { status: 404 }) : new Response(picture(key), { headers: { "content-type": "image/png" } });
        }
        const response = await base(url, options);
        if (options?.method === "POST" && (path === "/go-api/generation/jobs" || path === "/api/ai-proxy") && rejected > 0) {
            rejected--;
            return new Response("test rejection", { status: 403 });
        }
        return response;
    }) as typeof fetch;
    const configNode = (kind: string, metadata: Record<string, unknown> = {}) => ({ id: "config", type: CanvasNodeType.Config, position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { generationMode: kind, composerContent: "original", model: h.config[kind + "Model"], ...metadata } } as any);
    const referenceNode = (id: string) => ({ id, type: CanvasNodeType.Image, metadata: { content: storageFileUrl(id), storageKey: id, mimeType: "image/png" } } as any);
    return { ...h, configNode, referenceNode, missing, readKeys, picture, rejectNext: (count: number) => { rejected = count; },
        outputs: () => h.nodesRef.current.filter((node) => node.metadata.generationConfig && node.id !== "config"),
        cleanup: () => { globalThis.fetch = base; h.cleanup(); },
    };
}

// Real shared hook + real canvas entrypoints; only dialogs and HTTP are controlled.
function round66Confirm(h: ReturnType<typeof round63Canvas>) {
    const dialogs: Array<{ resolve: (value: boolean) => void }> = [], warnings: string[] = [];
    const source = fs.readFileSync(new URL("../src/hooks/use-confirm-generation-cancel.ts", import.meta.url), "utf8")
        .replace(/^import .*;\r?\n/gm, "").replace(/export /g, "");
    h.env.confirmGenerationCancel = runInSandbox(source, {
        useRef: (current: unknown) => ({ current }), useEffect: () => {},
        useUserStore: { getState: () => ({ user: { id: "test-only" } }) },
        App: { useApp: () => ({ message: { warning: (text: string) => warnings.push(text) }, modal: { confirm: () => {
            const gate = Promise.withResolvers<boolean>(); dialogs.push(gate);
            return Object.assign(gate.promise, { destroy: () => gate.resolve(false) });
        } } }) },
        readGenerationJob: (id: string) => h.jobs.get(id), getGenerationJobBySubmitId: (id: string) => h.jobs.get(id),
    }, "useConfirmGenerationCancel()");
    return { dialogs, warnings };
}

function round66TextGate(charged: boolean, waitHeaders = false) {
    const base = globalThis.fetch, headers = Promise.withResolvers<void>();
    let posted = 0, body: ReadableStreamDefaultController<Uint8Array> | undefined, signal: AbortSignal | undefined;
    globalThis.fetch = (async (url, options) => {
        if (!String(url).startsWith("/api/ai-proxy")) return base(url, options);
        posted++; signal = options?.signal as AbortSignal;
        if (waitHeaders) await headers.promise;
        return new Response(new ReadableStream<Uint8Array>({ start(controller) {
            body = controller;
            if (signal?.aborted) controller.error(new DOMException("aborted", "AbortError"));
            else signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
        } }), { headers: { "content-type": "text/event-stream", "x-canvas-platform-charged": charged ? "1" : "0" } });
    }) as typeof fetch;
    return { get posted() { return posted; }, get signal() { return signal; }, headers,
        cleanup: () => { headers.resolve(); try { body?.close(); } catch {} globalThis.fetch = base; } };
}

function round66PanelButton(h: ReturnType<typeof round63Canvas>, node: CanvasNode) {
    const page = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n");
    const env: Record<string, any> = { ...h.env, nodes: h.nodesRef.current, connections: h.env.connectionsRef.current,
        runningNodeId: null, getNodeDefinition: () => undefined, connectedNodesByNodeId: new Map(), configInputsById: new Map(), mentionReferencesByNodeId: new Map(), EMPTY_REFERENCES: [],
        CanvasNodePromptPanel: "prompt-panel", CanvasConfigNodePanel: "config-panel", CanvasConfigComposer: "composer",
        getInputSummary: () => ({}), confirmStopGeneration: h.api.confirmStopGeneration, handleGenerateNode: h.api.handleGenerateNode,
        ...Object.fromEntries(["disconnectNodeReference", "startNodeReferenceSelection", "handleConfigNodeChange", "handleNodePromptChange", "renderPluginPanel"].map((name) => [name, () => {}])),
    };
    const render = runInSandbox<Function>(sliceBetween(page, "function canvasGenerationStopNodes", "export default function CanvasPage")
        + sliceBetween(page, "    const renderNodePanel =", "    if (!projectLoaded) return <CanvasRefreshShell />;"), env,
        node.type === CanvasNodeType.Config ? "renderNodeContentPanel" : "renderNodePanel");
    const props = render(node).props;
    const panel = fs.readFileSync(new URL(node.type === CanvasNodeType.Config ? "../src/components/canvas/canvas-config-node-panel.tsx" : "../src/components/canvas/canvas-node-prompt-panel.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const start = panel.indexOf("<Button\n"), end = panel.indexOf("</Button>", start) + "</Button>".length;
    const submit = node.type === CanvasNodeType.Config ? "" : sliceBetween(panel, "    const submit =", "    const openExpandedEditor =");
    const state = node.type === CanvasNodeType.Config ? "" : sliceBetween(panel, "    const isBatchOutputRunning =", "    const config =");
    return runInSandbox<React.ReactElement<any>>(state + submit + "\nconst button = (" + panel.slice(start, end) + ");", {
        ...env, ...props, Button: "button", LoaderCircle: "loader", Square: "square", Play: "play", ArrowUp: "arrow", t: (text: string) => text,
        config: h.config, mode: canvasNodeGenerationMode(node), prompt: canvasNodePrompt(node), canGenerateWithConnectedInput: true, canGenerate: true, videoPricingPending: false, pricingPending: false,
        activePicker: { loaded: true }, modelPicker: { loaded: true }, isUserModelValue: () => true, estimateLabel: "",
        isMidjourneyIIImage: false, activeUserModel: undefined, mjEstimate: { estimate: null },
    }, "button");
}

async function round68SavedNodes(h: ReturnType<typeof canvasHarness>, id: string) {
    const base = globalThis.fetch; let saved: any;
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/user/projects/" + id && options?.method === "PUT") {
            saved = JSON.parse(String(options.body)).project; return Response.json({ code: 0 });
        }
        return base(url, options);
    }) as typeof fetch;
    try {
        queueCanvasProjectSave({ id, title: "test", nodes: h.nodesRef.current, connections: [], chatSessions: [], activeChatId: null, backgroundMode: "lines", showImageInfo: false, viewport: { x: 0, y: 0, k: 1 }, createdAt: "", updatedAt: "" });
        await flushCanvasProjectSaves(id); expect(saved).toBeDefined();
        return JSON.parse(JSON.stringify(saved.nodes)) as CanvasNode[];
    } finally { globalThis.fetch = base; }
}

function round68Resume(h: ReturnType<typeof canvasHarness>, lookup: (submitId: string) => Promise<unknown> = async () => ({ status: "timeout" })) {
    const page = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n");
    runInSandbox(sliceBetween(page, "    useEffect(() => {\n        if (!projectLoaded) return;\n        nodesRef.current.forEach", "    useEffect(() => {\n        if (!projectLoaded) return;\n        const onTaskHandoff"), {
        ...h.env, ...h.api, projectLoaded: true, resumedCanvasTaskIdsRef: { current: new Set() },
        backgroundCanvasTaskKey: (project: string, owner: any) => `${project}:${owner.nodeId}:${owner.task.id}:${owner.operationId || ""}`,
        pollGenerationBySubmitId: lookup, useEffect: (fn: Function) => fn(),
    }, "undefined");
}

function round68CancelTimers(h: ReturnType<typeof canvasHarness>) {
    const retries: Function[] = [];
    Object.assign(h.env.window as object, { setTimeout: (fn: Function) => { retries.push(fn); return retries.length; }, clearTimeout: () => {} });
    return retries;
}

for (const scenario of ["network", "running", "poll-running", "cancelled"]) {
    test(`68-P1-1 ${scenario}仅取消A：实际保存→刷新恢复不污染B/C/X`, async () => {
        const h = round63Canvas("r68-scope-" + scenario), config = h.configNode("image", { generationOperationId: "batch" });
        const taskNode = (id: string, source: string, batch: string) => ({ id, type: CanvasNodeType.Image, position: { x: 0, y: 0 }, width: 100, height: 100,
            metadata: { status: "loading", prompt: id, generationSourceNodeId: source, generationBatchId: batch, generationOperationId: id + "-op", generationTask: { id: id + "-job", provider: "job", kind: "image", model: "pic", phase: "waiting", createdAt: 1, platformCharged: true } } }) as any;
        const original = [config, taskNode("A", config.id, "batch"), taskNode("B", config.id, "batch"), taskNode("C", "other-config", "other-batch"),
            { id: "X", type: CanvasNodeType.Image, position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { prompt: "idle input", status: "idle" } }] as CanvasNode[];
        h.nodesRef.current = structuredClone(original);
        const confirm = round66Confirm(h); round68CancelTimers(h);
        try {
            if (scenario === "poll-running") {
                const a = h.nodesRef.current[1]!; a.metadata = { ...a.metadata, generationCancellationPending: true, status: "idle" };
                h.env.readGenerationJob = async () => makeJob("A-job", { status: "running" });
                await h.api.pollCanvasGenerationTask("A");
            } else {
                if (scenario === "network") h.setCancelError(new Error("offline"));
                if (scenario === "running") h.setCancelResult(makeJob("A-job", { status: "running" }));
                round66PanelButton(h, h.nodesRef.current[1]!).props.onClick(); await waitFor(() => confirm.dialogs.length === 1);
                expect(h.cancelCalls).toEqual([]); confirm.dialogs[0]!.resolve(true);
                await new Promise((resolve) => setTimeout(resolve, 0)); expect(h.cancelCalls).toEqual(["A-job"]);
            }
            const saved = await round68SavedNodes(h, "r68-save-" + scenario);
            expect(saved.filter((node) => node.metadata.generationCancellationPending).map((node) => node.id)).toEqual(scenario === "cancelled" ? [] : ["A"]);
            for (const other of original.filter((node) => node.id !== "A")) expect(saved.find((node) => node.id === other.id)).toEqual(other);
            const restored = canvasHarness(); round68CancelTimers(restored);
            restored.nodesRef.current = resetInterruptedGeneration(saved);
            round68Resume(restored); await new Promise((resolve) => setTimeout(resolve, 0));
            expect(restored.cancelCalls).toEqual(scenario === "cancelled" ? [] : ["A-job"]);
            expect(restored.polls.filter((id) => id === "B" || id === "C")).toEqual(["B", "C"]);
            expect(round66PanelButton({ ...h, ...restored } as any, restored.nodesRef.current.find((node) => node.id === "X")!).props.danger).toBe(false);
            expect(h.posted).toHaveLength(0);
        } finally { h.cleanup(); }
    });
}

for (const changed of ["operation", "task"]) {
    test(`68-P1-1 取消A回执迟到时${changed}已更换：不写待取消、不重试新任务`, async () => {
        const h = round63Canvas("r68-cancel-stale-" + changed), gate = Promise.withResolvers<GenerationJobView>();
        h.nodesRef.current = [{ id: "A", type: CanvasNodeType.Image, position: { x: 0, y: 0 }, width: 100, height: 100,
            metadata: { prompt: "A", status: "loading", generationOperationId: "old-op", generationTask: { id: "old-job", provider: "job", kind: "image", model: "pic", phase: "waiting", createdAt: 1, platformCharged: true } } } as any];
        const retries = round68CancelTimers(h), confirm = round66Confirm(h);
        h.env.cancelGenerationJob = async (id: string) => { h.cancelCalls.push(id); return gate.promise; };
        try {
            round66PanelButton(h, h.nodesRef.current[0]!).props.onClick(); await waitFor(() => confirm.dialogs.length === 1);
            confirm.dialogs[0]!.resolve(true); await waitFor(() => h.cancelCalls.length === 1);
            h.nodesRef.current[0]!.metadata = { ...h.nodesRef.current[0]!.metadata, generationCancellationPending: false, status: "loading",
                ...(changed === "operation" ? { generationOperationId: "new-op" } : { generationTask: { ...h.nodesRef.current[0]!.metadata.generationTask!, id: "new-job" } }) };
            const before = structuredClone(h.nodesRef.current);
            gate.resolve(makeJob("old-job", { status: "running" })); await new Promise((resolve) => setTimeout(resolve, 0));
            retries.splice(0).forEach((retry) => retry()); await new Promise((resolve) => setTimeout(resolve, 0));
            expect(h.cancelCalls).toEqual(["old-job"]); expect(h.nodesRef.current).toEqual(before);
            const saved = await round68SavedNodes(h, "r68-old-cancel-" + changed);
            expect(saved[0]!.metadata.generationCancellationPending).toBe(false);
        } finally { gate.resolve(makeJob("old-job", { status: "running" })); h.cleanup(); }
    });
}

for (const order of ["cancel-first", "lookup-first"]) for (const result of ["found", "timeout", "expired"]) {
    if (order === "lookup-first" && result !== "found") continue;
    test(`68-P2-1 ${order}/${result}恢复查号与取消失败交换顺序：保留意图并按原号重试`, async () => {
        const h = round63Canvas(`r68-recovery-${order}-${result}`), gate = Promise.withResolvers<any>();
        h.nodesRef.current = [{ id: "result", type: CanvasNodeType.Image, position: { x: 0, y: 0 }, width: 100, height: 100,
            metadata: { prompt: "test", status: "loading", generationOperationId: "operation", generationSubmitId: "saved-submit", generationSubmissionPending: true } } as any];
        const job = { ...makeJob("original", { status: "running" }), platformCharged: true };
        h.jobs.set("saved-submit", job);
        const retries = round68CancelTimers(h), confirm = round66Confirm(h);
        h.env.cancelGenerationJob = async (id: string) => { h.cancelCalls.push(id); if (h.cancelCalls.length === 1) throw new Error("offline"); return makeJob(id, { status: "cancelled" }); };
        let lookupStarted = false;
        try {
            round68Resume(h, async () => { lookupStarted = true; return gate.promise; });
            expect(lookupStarted).toBe(true);
            if (order === "lookup-first") { gate.resolve({ status: "found", job }); await waitFor(() => Boolean(h.nodesRef.current[0]?.metadata.generationTask)); }
            round66PanelButton(h, h.nodesRef.current[0]!).props.onClick(); await waitFor(() => confirm.dialogs.length === 1);
            confirm.dialogs[0]!.resolve(true); await waitFor(() => retries.length === 1);
            expect(h.nodesRef.current[0]!.metadata.generationCancellationPending).toBe(true);
            if (order === "cancel-first") { gate.resolve(result === "found" ? { status: "found", job } : { status: result }); await new Promise((resolve) => setTimeout(resolve, 0)); }
            expect(h.nodesRef.current[0]!.metadata.generationCancellationPending).toBe(true);
            const saved = await round68SavedNodes(h, `r68-retry-${order}-${result}`);
            expect(saved[0]!.metadata.generationCancellationPending).toBe(true);
            expect(saved[0]!.metadata.generationTask?.id).toBe("original");
            retries.shift()!(); await waitFor(() => h.cancelCalls.length === 2);
            expect(h.cancelCalls).toEqual(["original", "original"]);
            expect(h.nodesRef.current[0]!.metadata.status).toBe("idle"); expect(h.posted).toHaveLength(0);
        } finally { gate.resolve({ status: "timeout" }); h.cleanup(); }
    });
}

for (const changed of ["operation", "submit", "task", "deleted"]) {
    test(`68-P2-1 旧恢复查号期间${changed}变化：不能绑定/轮询/取消新操作`, async () => {
        const h = round63Canvas("r68-stale-" + changed), gate = Promise.withResolvers<any>();
        h.nodesRef.current = [{ id: "result", type: CanvasNodeType.Image, metadata: { status: "loading", generationOperationId: "old-op", generationSubmitId: "old-submit", generationSubmissionPending: true } } as any];
        round68Resume(h, async () => gate.promise);
        try {
            if (changed === "deleted") h.nodesRef.current = [];
            else {
                const node = h.nodesRef.current[0]!;
                node.metadata = { ...node.metadata, ...(changed === "operation" ? { generationOperationId: "new-op" }
                    : changed === "submit" ? { generationSubmitId: "new-submit" } : { generationSubmissionPending: false, generationTask: { id: "other-job", provider: "job", kind: "image", model: "pic", createdAt: 1, phase: "waiting" } }) };
            }
            const before = structuredClone(h.nodesRef.current);
            gate.resolve({ status: "found", job: makeJob("old-job", { status: "running" }) }); await new Promise((resolve) => setTimeout(resolve, 0));
            expect(h.nodesRef.current).toEqual(before); expect(h.polls).toEqual([]); expect(h.cancelCalls).toEqual([]); expect(h.posted).toHaveLength(0);
        } finally { gate.resolve({ status: "timeout" }); h.cleanup(); }
    });
}

test("68-P2-1 查号期间只有持久取消意图新增、尚未绑定任务：接管原号取消而非普通轮询", async () => {
    const h = round63Canvas("r68-new-intent"), gate = Promise.withResolvers<any>();
    h.nodesRef.current = [{ id: "result", type: CanvasNodeType.Image, position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { status: "loading", generationOperationId: "op", generationSubmitId: "submit", generationSubmissionPending: true } } as any];
    round68Resume(h, async () => gate.promise);
    try {
        h.nodesRef.current[0]!.metadata = { ...h.nodesRef.current[0]!.metadata, status: "idle", generationCancellationPending: true };
        gate.resolve({ status: "found", job: makeJob("original", { status: "running" }) }); await new Promise((resolve) => setTimeout(resolve, 0));
        expect(h.cancelCalls).toEqual(["original"]); expect(h.polls).toEqual([]); expect(h.posted).toHaveLength(0);
        expect(h.nodesRef.current[0]!.metadata.status).toBe("idle"); expect(h.nodesRef.current[0]!.metadata.generationTask).toBeUndefined();
    } finally { gate.resolve({ status: "timeout" }); h.cleanup(); }
});

test("68-P2-1 取消已查回任务但 React 尚未提交绑定时立即断网：不能丢失原号重试", async () => {
    const h = round63Canvas("r68-deferred-bind"), writes: Function[] = [], commit = h.env.setNodes as Function;
    h.nodesRef.current = [{ id: "result", type: CanvasNodeType.Image, position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { prompt: "test", status: "loading", generationOperationId: "op", generationSubmitId: "submit", generationSubmissionPending: true } } as any];
    h.jobs.set("submit", { ...makeJob("original", { status: "running" }), platformCharged: true });
    const retries = round68CancelTimers(h), confirm = round66Confirm(h);
    h.env.cancelGenerationJob = async (id: string) => { h.cancelCalls.push(id); if (h.cancelCalls.length === 1) throw new Error("offline"); return makeJob(id, { status: "cancelled" }); };
    try {
        round66PanelButton(h, h.nodesRef.current[0]!).props.onClick(); await waitFor(() => confirm.dialogs.length === 1);
        h.env.setNodes = (update: Function) => writes.push(update);
        confirm.dialogs[0]!.resolve(true); await waitFor(() => retries.length === 1);
        let rendered = h.nodesRef.current; writes.forEach((update) => { rendered = update(rendered); }); h.nodesRef.current = rendered;
        h.env.setNodes = commit;
        expect(h.nodesRef.current[0]!.metadata.generationCancellationPending).toBe(true);
        retries.shift()!(); await new Promise((resolve) => setTimeout(resolve, 0));
        expect(h.cancelCalls).toEqual(["original", "original"]); expect(h.nodesRef.current[0]!.metadata.status).toBe("idle");
    } finally { h.env.setNodes = commit; h.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) for (const early of [0, 1]) for (const outcome of ["failed", "edited", "retry", "retry-pending"]) {
    test(`68-P2-${outcome === "edited" ? "3" : "2"} ${protocol}先完成项=${early}/${outcome}：停止/批次汇总不覆盖已交付状态`, async () => {
        const h = round63Canvas(`r68-text-${protocol}-${early}-${outcome}`), config = h.configNode("text", { textCount: 2, composerContent: "hello" });
        h.config.channels.find((channel: any) => channel.id === "c-text")!.apiFormat = protocol;
        h.nodesRef.current = [config];
        const confirm = round66Confirm(h), base = globalThis.fetch, gate = Promise.withResolvers<void>(), retryGate = Promise.withResolvers<void>();
        const streams: ReadableStreamDefaultController<Uint8Array>[] = [];
        const payload = protocol === "gemini" ? { candidates: [{ content: { parts: [{ text: "answer" }] } }] } : { type: "response.output_text.delta", delta: "answer" };
        const chunk = new TextEncoder().encode("data: " + JSON.stringify(payload) + "\n\n");
        let posts = 0, generating: Promise<void> | undefined, retrying: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            if (!String(url).startsWith("/api/ai-proxy")) return base(url, options);
            const index = posts++;
            if (index > 1) { if (outcome === "retry-pending") await retryGate.promise; return new Response(chunk, { headers: { "content-type": "text/event-stream", "x-canvas-platform-charged": "1" } }); }
            if (index === early && outcome !== "edited") { await gate.promise; return new Response("upstream failed", { status: 503 }); }
            return new Response(new ReadableStream<Uint8Array>({ start(body) {
                streams[index] = body;
                options?.signal?.addEventListener("abort", () => body.error(new DOMException("aborted", "AbortError")), { once: true });
            } }), { headers: { "content-type": "text/event-stream", "x-canvas-platform-charged": "1" } });
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(config.id, "text", "hello"); await waitFor(() => posts === 2);
            const first = h.outputs()[early]!, second = h.outputs()[1 - early]!;
            if (outcome !== "edited") {
                gate.resolve(); await waitFor(() => !h.requests.current.has(first.id));
                expect(h.nodesRef.current.find((node) => node.id === first.id)?.metadata.status).toBe("error");
                expect(h.nodesRef.current.find((node) => node.id === first.id)?.metadata.errorDetails).toContain("upstream failed");
                if (outcome === "failed") {
                    round66PanelButton(h, h.nodesRef.current[0]!).props.onClick(); await waitFor(() => confirm.dialogs.length === 1);
                    confirm.dialogs[0]!.resolve(true); await generating;
                    expect(h.requests.current.size).toBe(0); expect(h.nodesRef.current.some((node) => node.metadata.status === "loading")).toBe(false);
                    expect(h.nodesRef.current.find((node) => node.id === first.id)?.metadata.status).toBe("error");
                    expect(h.nodesRef.current.find((node) => node.id === second.id)?.metadata.status).toBe("idle");
                    await h.api.handleRetryNode(h.nodesRef.current.find((node) => node.id === first.id)!);
                } else {
                    retrying = h.api.handleRetryNode(h.nodesRef.current.find((node) => node.id === first.id)!);
                    await waitFor(() => posts === 3);
                    if (outcome === "retry") await retrying;
                    streams[1 - early]!.enqueue(chunk); streams[1 - early]!.close(); await generating;
                    if (outcome === "retry-pending") expect(h.nodesRef.current.find((node) => node.id === first.id)?.metadata.status).toBe("loading");
                    retryGate.resolve(); await retrying;
                    expect(h.nodesRef.current.every((node) => node.metadata.status === "success")).toBe(true);
                }
                expect(posts).toBe(3); expect(h.nodesRef.current.find((node) => node.id === first.id)?.metadata.status).toBe("success");
            } else {
                streams[early]!.enqueue(chunk); streams[early]!.close();
                await waitFor(() => h.nodesRef.current.find((node) => node.id === first.id)?.metadata.status === "success");
                h.api.handleNodeContentChange(first.id, "new edit");
                expect(h.nodesRef.current.find((node) => node.id === first.id)?.metadata.content).toBe("new edit");
                streams[1 - early]!.enqueue(chunk); streams[1 - early]!.close(); await generating;
                expect(h.nodesRef.current.find((node) => node.id === first.id)?.metadata.content).toBe("new edit"); expect(posts).toBe(2);
                expect(h.nodesRef.current.every((node) => node.metadata.status === "success")).toBe(true);
                const saved = await round68SavedNodes(h, `r68-edits-${protocol}-${early}`);
                expect(resetInterruptedGeneration(saved).find((node) => node.id === first.id)?.metadata.content).toBe("new edit");
            }
        } finally { gate.resolve(); retryGate.resolve(); streams.forEach((body) => { try { body.close(); } catch {} }); await generating; await retrying; globalThis.fetch = base; h.cleanup(); }
    });
}

test("68-P2-2 React 批量延后提交状态更新：从最新 prev 汇总，不能把已失败项和父配置留在loading", async () => {
    const h = round63Canvas("r68-batched-state"), config = h.configNode("text", { textCount: 2 });
    h.nodesRef.current = [config];
    const base = globalThis.fetch, gate = Promise.withResolvers<void>(), writes: Function[] = [];
    const commit = h.env.setNodes as Function;
    let posts = 0, body: ReadableStreamDefaultController<Uint8Array> | undefined, generating: Promise<void> | undefined;
    globalThis.fetch = (async (url, options) => {
        if (!String(url).startsWith("/api/ai-proxy")) return base(url, options);
        if (++posts === 1) { await gate.promise; return new Response("failed", { status: 503 }); }
        return new Response(new ReadableStream<Uint8Array>({ start(value) { body = value; } }), { headers: { "content-type": "text/event-stream", "x-canvas-platform-charged": "1" } });
    }) as typeof fetch;
    try {
        generating = h.api.handleGenerateNode(config.id, "text", "hello"); await waitFor(() => posts === 2);
        h.env.setNodes = (update: Function) => writes.push(update);
        gate.resolve(); await waitFor(() => !h.requests.current.has(h.outputs()[0]!.id));
        body!.enqueue(new TextEncoder().encode('data: {"type":"response.output_text.delta","delta":"answer"}\n\n')); body!.close();
        await generating;
        // React 在同一 render 中依次应用 updater，但 nodesRef 要到 layout effect 才同步。
        let rendered = h.nodesRef.current;
        writes.forEach((update) => { rendered = update(rendered); });
        h.nodesRef.current = rendered;
        expect(h.nodesRef.current[0]!.metadata.status).toBe("error");
        expect(h.outputs().map((node) => node.metadata.status)).toEqual(["error", "success"]);
        expect(h.nodesRef.current.some((node) => node.metadata.status === "loading")).toBe(false);
    } finally { gate.resolve(); try { body?.close(); } catch {} await generating; h.env.setNodes = commit; globalThis.fetch = base; h.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) for (const partial of [false, true]) for (const entry of ["panel", "generate", "retry"]) {
    test(`67-P1-1 ${protocol}/${entry}文本子项 partial=${partial}：不重发、不打断兄弟，整批正常完成`, async () => {
        const h = round63Canvas(`r67-child-${protocol}-${partial}`), node = h.configNode("text", { textCount: 2, composerContent: "hello" });
        h.config.channels.find((channel: any) => channel.id === "c-text")!.apiFormat = protocol;
        h.nodesRef.current = [node];
        const confirm = round66Confirm(h), base = globalThis.fetch;
        const streams: Array<{ body: ReadableStreamDefaultController<Uint8Array>; signal: AbortSignal }> = [];
        const payload = protocol === "gemini" ? { candidates: [{ content: { parts: [{ text: "answer" }] } }] } : { type: "response.output_text.delta", delta: "answer" };
        const chunk = new TextEncoder().encode("data: " + JSON.stringify(payload) + "\n\n");
        let posts = 0, generating: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            if (!String(url).startsWith("/api/ai-proxy")) return base(url, options);
            if (++posts > 2) return new Response(chunk, { headers: { "content-type": "text/event-stream", "x-canvas-platform-charged": "1" } });
            return new Response(new ReadableStream<Uint8Array>({ start(body) {
                const signal = options!.signal as AbortSignal;
                streams.push({ body, signal });
                signal.addEventListener("abort", () => body.error(new DOMException("aborted", "AbortError")), { once: true });
                if (partial) body.enqueue(chunk);
            } }), { headers: { "content-type": "text/event-stream", "x-canvas-platform-charged": "1" } });
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(node.id, "text", "hello");
            await waitFor(() => streams.length === 2 && [...h.requests.current.values()].filter((request: any) => request.platformCharged === true).length === 2);
            const child = h.outputs()[0]!, button = round66PanelButton(h, child);
            if (entry === "panel") {
                expect(button.props.disabled).toBe(true);
                expect(button.props.title).toContain("配置节点");
                // Native disabled buttons do not dispatch clicks; also check the defensive stop boundary.
                button.props.onClick();
            } else if (entry === "generate") await h.api.handleGenerateNode(child.id, "text", "duplicate");
            else await h.api.handleRetryNode(child);
            expect(posts).toBe(2); expect(streams.every((stream) => !stream.signal.aborted)).toBe(true);
            expect(confirm.dialogs).toHaveLength(0); expect(h.warnings.some((text) => text.includes("配置节点"))).toBe(true);
            const parentButton = round66PanelButton(h, h.nodesRef.current[0]!);
            parentButton.props.onClick(); await waitFor(() => confirm.dialogs.length === 1);
            expect(streams.every((stream) => !stream.signal.aborted)).toBe(true); expect(posts).toBe(2);
            confirm.dialogs[0]!.resolve(false); await new Promise((resolve) => setTimeout(resolve, 0));
            expect(streams.every((stream) => !stream.signal.aborted)).toBe(true);
            for (const stream of streams) { if (!partial) stream.body.enqueue(chunk); stream.body.close(); }
            await generating;
            expect(posts).toBe(2); expect(h.requests.current.size).toBe(0);
            expect(h.nodesRef.current.filter((item) => item.type === CanvasNodeType.Text)).toHaveLength(2);
            for (const item of h.nodesRef.current) {
                expect(item.metadata.status).toBe("success");
                if (item.type === CanvasNodeType.Text) expect(item.metadata.content).toBe("answer");
            }
            const completedButton = round66PanelButton(h, h.nodesRef.current.find((item) => item.id === child.id)!);
            expect(completedButton.props.disabled).toBe(false); expect(completedButton.props.danger).toBe(false);
        } finally {
            streams.forEach((stream) => { try { stream.body.close(); } catch {} }); await generating;
            globalThis.fetch = base; h.cleanup();
        }
    });
}

for (const panel of ["result", "config"]) for (const transition of ["same-job", "other-job", "unbound", "operation", "submit", "batch", "completed"]) for (const confirmed of [true, false]) {
    test(`67-P2-1 ${panel}确认期间${transition} confirmed=${confirmed}：仅同一任务可取消，零新建`, async () => {
        const h = round63Canvas(`r67-bind-${panel}-${transition}-${confirmed}`), config = h.configNode("image", { generationOperationId: "batch" });
        const result = { id: "result", type: CanvasNodeType.Image, position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { prompt: "valid", status: "loading", generationSourceNodeId: config.id, generationBatchId: "batch", generationOperationId: "operation", generationSubmitId: "saved-submit", generationSubmissionPending: true } } as any;
        h.nodesRef.current = JSON.parse(JSON.stringify([config, result]));
        h.jobs.set("saved-submit", { ...makeJob("original", { status: "running" }), platformCharged: true });
        const confirm = round66Confirm(h);
        try {
            const button = round66PanelButton(h, h.nodesRef.current[panel === "config" ? 0 : 1]!);
            button.props.onClick(); await waitFor(() => confirm.dialogs.length === 1);
            expect(h.cancelCalls).toEqual([]);
            if (transition === "same-job" || transition === "other-job") {
                const page = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n");
                const bind = runInSandbox<Function>(sliceBetween(page, "function bindCanvasTask", "type CanvasClipboard"), h.env, "bindCanvasTask");
                const owner = { nodeId: result.id, operationId: "operation", task: { id: transition === "same-job" ? "original" : "different", provider: "job", kind: "image", phase: "waiting", platformCharged: true } };
                h.env.setNodes((prev: CanvasNode[]) => prev.map((item) => bind(item, owner, false)));
            } else if (transition !== "unbound") {
                h.env.setNodes((prev: CanvasNode[]) => prev.map((item) => item.id !== result.id ? item : ({ ...item, metadata: { ...item.metadata,
                    ...(transition === "operation" ? { generationOperationId: "new-operation" } : transition === "submit" ? { generationSubmitId: "new-submit" }
                        : transition === "batch" ? { generationBatchId: "new-batch" } : { status: "success", generationSubmissionPending: false }),
                } })));
            }
            const before = structuredClone(h.nodesRef.current);
            confirm.dialogs[0]!.resolve(confirmed); await new Promise((resolve) => setTimeout(resolve, 0));
            const shouldCancel = confirmed && (transition === "same-job" || transition === "unbound");
            expect(h.cancelCalls).toEqual(shouldCancel ? ["original"] : []);
            if (!shouldCancel) expect(h.nodesRef.current).toEqual(before);
            expect(h.posted).toHaveLength(0); expect(h.textRequests).toHaveLength(0);
        } finally { h.cleanup(); }
    });
}

test("66-P1-2 真实双文本流：一个免费头已到，另一个头未到时不能停止整批", async () => {
    const h = round63Canvas("r66-parallel"), node = h.configNode("text", { textCount: 2 });
    h.nodesRef.current = [node];
    const confirm = round66Confirm(h), second = Promise.withResolvers<void>(), base = globalThis.fetch;
    const bodies: ReadableStreamDefaultController<Uint8Array>[] = [];
    let posted = 0, generating: Promise<void> | undefined;
    globalThis.fetch = (async (url, options) => {
        if (!String(url).startsWith("/api/ai-proxy")) return base(url, options);
        if (++posted === 2) await second.promise;
        const body = new ReadableStream<Uint8Array>({ start(controller) {
            bodies.push(controller);
            options?.signal?.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")), { once: true });
        } });
        return new Response(body, { headers: { "content-type": "text/event-stream", "x-canvas-platform-charged": posted === 1 ? "0" : "1" } });
    }) as typeof fetch;
    try {
        generating = h.api.handleGenerateNode(node.id, "text", "two streams");
        await waitFor(() => posted === 2 && [...h.requests.current.values()].some((request: any) => request.platformCharged === false));
        h.api.confirmStopGeneration(node.id); await new Promise((resolve) => setTimeout(resolve, 0));
        expect(confirm.warnings).toHaveLength(1); expect(confirm.dialogs).toHaveLength(0);
        expect([...h.requests.current.values()].every((request) => !request.controller.signal.aborted)).toBe(true);
        second.resolve(); await waitFor(() => [...h.requests.current.values()].some((request: any) => request.platformCharged === true));
        h.api.confirmStopGeneration(node.id); await waitFor(() => confirm.dialogs.length === 1);
        confirm.dialogs[0]!.resolve(true); await generating;
        expect(posted).toBe(2); expect(h.cancelCalls).toEqual([]);
    } finally { second.resolve(); bodies.forEach((body) => { try { body.close(); } catch {} }); await generating; globalThis.fetch = base; h.cleanup(); }
});

test("66-P1-2 真实文本仍在异步准备时允许即时停止，放行后零 POST", async () => {
    const h = round63Canvas("r66-preparing"), node = h.configNode("text");
    h.nodesRef.current = [node];
    const confirm = round66Confirm(h), gate = Promise.withResolvers<void>(); let preparing = false;
    h.env.hydrateNodeGenerationContext = async (context: any) => { preparing = true; await gate.promise; return context; };
    const generating = h.api.handleGenerateNode(node.id, "text", "prepare");
    try {
        await waitFor(() => preparing);
        const controller = h.requests.current.get(node.id)!.controller;
        h.api.confirmStopGeneration(node.id);
        expect(controller.signal.aborted).toBe(true); expect(confirm.dialogs).toHaveLength(0); expect(confirm.warnings).toHaveLength(0);
        gate.resolve(); await generating; expect(h.textRequests).toHaveLength(0); expect(h.posted).toHaveLength(0);
    } finally { gate.resolve(); await generating; h.cleanup(); }
});

for (const panel of ["result", "config"]) for (const paid of [true, false]) for (const state of ["running", "verifying", "cancelling"]) {
    test(`66-P2-1 刷新后${panel}/${state}真实面板主按钮 paid=${paid}：继续零取消，确认仅取消原任务且零新建`, async () => {
        const h = round63Canvas(`r66-panel-${panel}-${paid}`), config = h.configNode("image", { generationOperationId: "batch" });
        const result = { id: "result", type: CanvasNodeType.Image, position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { prompt: "still valid", status: "loading", generationSourceNodeId: config.id, generationBatchId: "batch", generationOperationId: "result-op", generationTask: { id: "original", provider: "job", kind: "image", phase: "waiting", platformCharged: paid } } } as any;
        if (state === "verifying") {
            delete result.metadata.generationTask;
            result.metadata.generationSubmissionPending = true;
            result.metadata.generationSubmitId = "saved-submit";
            h.jobs.set("saved-submit", { ...makeJob("original", { status: "running" }), platformCharged: paid });
        } else if (state === "cancelling") {
            result.metadata.status = "idle";
            result.metadata.generationCancellationPending = true;
            result.metadata.generationTask.phase = "cancelling";
        }
        const parallel = { ...structuredClone(result), id: "parallel", metadata: { ...structuredClone(result.metadata), generationSourceNodeId: "other-config", generationTask: { id: "other-job", provider: "job", kind: "image", phase: "waiting", platformCharged: true } } };
        h.nodesRef.current = resetInterruptedGeneration(JSON.parse(JSON.stringify([config, result, parallel])));
        const confirm = round66Confirm(h);
        try {
            const button = round66PanelButton(h, panel === "config" ? h.nodesRef.current[0]! : h.nodesRef.current[1]!);
            expect(button.props.danger).toBe(true); expect(button.props.disabled).toBe(false);
            if (panel === "result") expect(button.props["aria-label"]).toBe("canvas.promptPanel.stopGeneration");
            button.props.onClick(); await new Promise((resolve) => setTimeout(resolve, 0));
            if (paid) {
                expect(h.cancelCalls).toEqual([]); expect(confirm.dialogs).toHaveLength(1);
                confirm.dialogs[0]!.resolve(false); await new Promise((resolve) => setTimeout(resolve, 0));
                expect(h.cancelCalls).toEqual([]); expect(h.posted).toHaveLength(0);
                button.props.onClick(); await new Promise((resolve) => setTimeout(resolve, 0)); confirm.dialogs[1]!.resolve(true);
            } else expect(confirm.dialogs).toHaveLength(0);
            await waitFor(() => h.cancelCalls.length === 1);
            expect(h.cancelCalls).toEqual(["original"]); expect(h.posted).toHaveLength(0); expect(h.textRequests).toHaveLength(0);
            expect(h.nodesRef.current.find((item) => item.id === parallel.id)).toEqual(parallel);
        } finally { h.cleanup(); }
    });
}

for (const paid of [true, false]) for (const confirmed of [true, false]) {
    test(`66-P1-1 真实旧图片批次刷新后，新文本付费=${paid}/确认=${confirmed}只停止新批次`, async () => {
        const h = round63Canvas(`r66-batch-${paid}-${confirmed}`), node = h.configNode("image");
        h.nodesRef.current = [node];
        let generating: Promise<void> | undefined, gate: ReturnType<typeof round66TextGate> | undefined;
        try {
            await h.api.handleGenerateNode(node.id, "image", "old image");
            const result = h.nodesRef.current.find((item) => item.id !== node.id && item.type === CanvasNodeType.Image)!;
            // Persist the real accepted job/batch as if the page reloaded before observing its terminal state.
            result.metadata = { ...result.metadata, status: "loading", generationOperationId: "old-operation", generationTask: { id: h.jobs.keys().next().value!, provider: "job", kind: "image", model: "pic", createdAt: 1, phase: "waiting", platformCharged: true } };
            h.nodesRef.current = resetInterruptedGeneration(JSON.parse(JSON.stringify(h.nodesRef.current)));
            const old = structuredClone(h.nodesRef.current.find((item) => item.id === result.id)!);
            h.nodesRef.current[0]!.metadata = { ...h.nodesRef.current[0]!.metadata, generationMode: "text", model: h.config.textModel };
            const confirm = round66Confirm(h); gate = round66TextGate(paid);
            generating = h.api.handleGenerateNode(node.id, "text", "new text");
            await waitFor(() => Boolean(gate?.posted && [...h.requests.current.values()].some((request: any) => request.platformCharged === paid)));
            h.api.confirmStopGeneration(node.id); await new Promise((resolve) => setTimeout(resolve, 0));
            expect(h.cancelCalls).toEqual([]); expect(confirm.dialogs).toHaveLength(paid ? 1 : 0);
            if (paid) { expect(gate.signal?.aborted).toBe(false); confirm.dialogs[0]!.resolve(confirmed); }
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(gate.signal?.aborted).toBe(!paid || confirmed);
            expect(h.cancelCalls).toEqual([]); expect(h.nodesRef.current.find((item) => item.id === old.id)).toEqual(old);
            expect(h.posted).toHaveLength(1); // no replacement image task
        } finally { gate?.cleanup(); await generating; h.cleanup(); }
    });
}

for (const protocol of ["openai", "gemini"]) for (const retry of [false, true]) for (const paid of [false, true]) {
    test(`66-P1-2 ${protocol} retry=${retry} paid=${paid}：真实 POST 头前不停止，头后按实际扣点确认`, async () => {
        const h = round63Canvas(`r66-headers-${protocol}-${retry}-${paid}`), node = h.configNode("text");
        h.config.channels.find((channel: any) => channel.id === "c-text")!.apiFormat = protocol;
        h.nodesRef.current = [node];
        let generating: Promise<void> | undefined, gate: ReturnType<typeof round66TextGate> | undefined;
        try {
            if (retry) { h.rejectNext(1); await h.api.handleGenerateNode(node.id, "text", "original"); }
            const confirm = round66Confirm(h); gate = round66TextGate(paid, true);
            const target = retry ? h.outputs()[0]! : node;
            generating = retry ? h.api.handleRetryNode(target) : h.api.handleGenerateNode(node.id, "text", "new text");
            await waitFor(() => gate!.posted === 1);
            h.api.confirmStopGeneration(target.id); await new Promise((resolve) => setTimeout(resolve, 0));
            expect(confirm.dialogs).toHaveLength(0); expect(confirm.warnings).toHaveLength(1); expect(gate.signal?.aborted).toBe(false);
            gate.headers.resolve(); await waitFor(() => [...h.requests.current.values()].some((request: any) => request.platformCharged === paid));
            h.api.confirmStopGeneration(target.id); await new Promise((resolve) => setTimeout(resolve, 0));
            expect(confirm.dialogs).toHaveLength(paid ? 1 : 0);
            if (paid) { expect(gate.signal?.aborted).toBe(false); confirm.dialogs[0]!.resolve(true); }
            await waitFor(() => Boolean(gate!.signal?.aborted)); expect(gate.posted).toBe(1);
        } finally { gate?.cleanup(); await generating; h.cleanup(); }
    });
}

for (const kind of ["video", "audio", "text"] as const) {
    test(`63-P1-1 ${kind} 真实父配置和全局参数均改动后：旧重试保留快照，新生成才用新参数`, async () => {
        const h = round63Canvas("r63-new-vs-retry-" + kind);
        const oldModel = h.config[kind + "Model"], newModel = "um:r63-other-" + kind;
        if (kind === "video") updateUserModelProtocol(newModel.slice(3), [{ channelId: "c-video", modelId: "c-video::movie-2K", modelName: "movie-2K", apiFormat: "minimax" }]);
        useUserModelStore.setState({ groups: useUserModelStore.getState().groups.map((group) => ({ ...group, models: [...group.models, { ...group.models.find((model) => model.id === oldModel.slice(3))!, id: newModel.slice(3), creditCost: 3 }] })) });
        const node = h.configNode(kind, { seconds: "6", vquality: "768", audioVoice: "alloy", audioInstructions: "", reasoningEffort: "low" });
        h.config.apiKey = "do-not-persist-secret"; h.config.systemPrompt = "original system";
        h.nodesRef.current = [node]; h.rejectNext(1);
        const count = () => kind === "text" ? h.textRequests.length : h.posted.length;
        try {
            await h.api.handleGenerateNode(node.id, kind, "original");
            const failed = h.outputs()[0]!;
            expect(failed.metadata.status).toBe("error");
            const saved = structuredClone(failed.metadata.generationConfig);
            expect(JSON.stringify(saved)).not.toMatch(/do-not-persist-secret|apiKey|channels|baseUrl/);
            expect(saved).toMatchObject({ model: oldModel, videoSeconds: "6", audioInstructions: "", reasoningEffort: "low" });
            h.nodesRef.current = h.nodesRef.current.map((current) => current.id === node.id ? { ...current, metadata: { ...current.metadata, seconds: "10", model: newModel, composerContent: "new prompt", audioVoice: "nova", audioInstructions: "new voice style", reasoningEffort: "high" } } : current);
            h.config.videoSeconds = "10"; h.config.audioVoice = "nova"; h.config.audioInstructions = "global new style"; h.config.systemPrompt = "global new system";
            h.config[kind + "Model"] = newModel;
            h.errors.length = 0;
            await h.api.handleRetryNode(failed);
            expect(h.errors).toEqual([]); expect(count()).toBe(2);
            if (kind === "text") {
                expect(h.textRequests[1]!.url.searchParams.get("um")).toBe(oldModel.slice(3));
                expect(h.textRequests[1]!.body.reasoning).toEqual({ effort: "low" });
                expect(h.textRequests[1]!.body.input).toEqual(h.textRequests[0]!.body.input);
            } else {
                expect(h.posted[1]!.um).toBe(oldModel.slice(3));
                expect(h.posted[1]!.body).toEqual(h.posted[0]!.body);
                if (kind === "video") expect(h.posted[1]!.body).toMatchObject({ seconds: "6", size: "2K" });
                else expect(h.posted[1]!.body).toMatchObject({ voice: "alloy", input: "original" });
            }
            await h.api.handleGenerateNode(node.id, kind, "new prompt");
            expect(h.errors).toEqual([]); expect(count()).toBe(3);
            if (kind === "text") { expect(h.textRequests[2]!.url.searchParams.get("um")).toBe(newModel.slice(3)); expect(h.textRequests[2]!.body.reasoning).toEqual({ effort: "high" }); }
            else { expect(h.posted[2]!.um).toBe(newModel.slice(3)); expect(h.posted[2]!.body).toMatchObject(kind === "video" ? { seconds: "10" } : { voice: "nova", input: "new prompt", instructions: "new voice style" }); }
            if (kind === "video") {
                expect(estimateUserModelCost(findUserModel(useUserModelStore.getState().groups, oldModel), { capability: "video", quality: "2K", seconds: 6 })).toBe(48);
                expect(estimateUserModelCost(findUserModel(useUserModelStore.getState().groups, newModel), { capability: "video", quality: "2K", seconds: 10 })).toBe(80);
            }
        } finally { h.cleanup(); }
    });
}

for (const kind of ["video", "text"] as const) {
    test(`63-P1-1 ${kind} 原模型失效：明确提示重新确认，不能回退父配置`, async () => {
        const h = round63Canvas("r63-missing-model-" + kind), node = h.configNode(kind);
        h.nodesRef.current = [node]; h.rejectNext(1);
        try {
            await h.api.handleGenerateNode(node.id, kind, "original");
            const result = h.outputs()[0]!;
            h.env.isAiConfigReady = () => false;
            await h.api.handleRetryNode(result);
            expect(h.warnings).toContain("原模型或渠道已不可用，请重新选择并确认价格后生成");
            expect(kind === "text" ? h.textRequests.length : h.posted.length).toBe(1);
        } finally { h.cleanup(); }
    });
}

test("63-P1-1 视频旧2K候选不可用而全局缓存已变4K：旧结果重试不能静默升级", async () => {
    const h = round63Canvas("r63-tier-change"), node = h.configNode("video");
    h.nodesRef.current = [node]; h.rejectNext(1);
    try {
        await h.api.handleGenerateNode(node.id, "video", "original");
        const result = h.outputs()[0]!;
        expect(result.metadata.generationVideoProtocol?.modelName).toBe("movie-2K");
        h.config.channels.find((channel: any) => channel.id === "c-video").models.push({ name: "movie-4K", capabilities: ["video"] });
        const candidates = [{ channelId: "c-video", modelId: "c-video::movie-4K", modelName: "movie-4K", apiFormat: "minimax" }];
        updateUserModelProtocol(h.config.videoModel.slice(3), candidates);
        h.env.resolvePricedGenerationModels = async () => ["c-video::movie-4K"];
        h.errors.length = 0;
        await h.api.handleRetryNode(result);
        expect(h.posted).toHaveLength(1);
        expect(h.errors.some((error) => error.includes("请确认最新预估"))).toBe(true);
    } finally { h.cleanup(); }
});

for (const kind of ["video", "audio"] as const) for (const editor of ["", "additional instruction"]) {
    test(`63-P2-1 ${kind} ${editor || "空编辑器"} 原提示词及参考在刷新后连续两次重试仍完全相同`, async () => {
        const h = round63Canvas("r63-retry-repeat-" + kind + "-" + Boolean(editor)), node = h.configNode(kind, { composerContent: editor });
        const source = { id: "source", type: CanvasNodeType.Text, metadata: { content: "unique-source" } } as any;
        h.nodesRef.current = [source, node]; (h.env.connectionsRef as any).current = [{ id: "source", fromNodeId: "source", toNodeId: node.id }]; h.rejectNext(2);
        try {
            await h.api.handleGenerateNode(node.id, kind, editor);
            for (let retry = 0; retry < 2; retry++) {
                // Drop source and connections and round-trip persisted JSON; retries must not infer old input from the graph.
                h.nodesRef.current = JSON.parse(JSON.stringify(h.nodesRef.current.filter((item) => item.id !== "source")));
                (h.env.connectionsRef as any).current = [];
                await h.api.handleRetryNode(h.outputs()[0]!);
            }
            expect(h.posted).toHaveLength(3);
            expect(h.posted[1]!.body).toEqual(h.posted[0]!.body); expect(h.posted[2]!.body).toEqual(h.posted[0]!.body);
            expect(JSON.stringify(h.posted[2]!.body).split("unique-source")).toHaveLength(2);
        } finally { h.cleanup(); }
    });
}

for (const action of ["untouched", "clear-editor", "unlink-A", "delete-parent", "missing-A"] as const) {
    test(`63-P2-2 稳定key参考A、B按B/A顺序选择，${action}后实际input_image仍按原顺序，缺图零POST`, async () => {
        const h = round63Canvas("r63-stable-ref-" + action);
        const a = h.referenceNode("image:A"), b = h.referenceNode("image:B");
        const node = h.configNode("text", { composerContent: "sum @[node:image:B] then @[node:image:A]", textCount: 2 });
        h.nodesRef.current = [a, b, node]; (h.env.connectionsRef as any).current = [{ id: "a", fromNodeId: a.id, toNodeId: node.id }, { id: "b", fromNodeId: b.id, toNodeId: node.id }];
        // Leave first result successful and reject the second POST.
        const base = globalThis.fetch; let posts = 0;
        globalThis.fetch = (async (url, options) => { const response = await base(url, options); return String(url).startsWith("/api/ai-proxy") && ++posts === 2 ? new Response("rejected", { status: 403 }) : response; }) as typeof fetch;
        try {
            await h.api.handleGenerateNode(node.id, "text", canvasNodePrompt(node));
            const failed = h.outputs().find((item) => item.metadata.status === "error")!, delivered = structuredClone(h.outputs().find((item) => item.metadata.status === "success"));
            expect(failed.metadata.generationReferences).toEqual({ images: [b.id, a.id], videos: [], audios: [] });
            expect(JSON.stringify(failed.metadata.generationReferences)).not.toMatch(/data:|blob:/);
            if (action === "clear-editor") h.nodesRef.current = h.nodesRef.current.map((item) => item.id === node.id ? { ...item, metadata: { ...item.metadata, composerContent: "" } } : item);
            if (action === "unlink-A") (h.env.connectionsRef as any).current = [{ id: "b", fromNodeId: b.id, toNodeId: node.id }];
            if (action === "delete-parent") { h.nodesRef.current = h.nodesRef.current.filter((item) => item.id !== node.id && item.id !== a.id && item.id !== b.id); (h.env.connectionsRef as any).current = []; }
            if (action === "missing-A") h.missing.add(a.id);
            h.nodesRef.current = JSON.parse(JSON.stringify(h.nodesRef.current)); h.errors.length = 0;
            await h.api.handleRetryNode(h.nodesRef.current.find((item) => item.id === failed.id)!);
            expect(h.textRequests).toHaveLength(action === "missing-A" ? 2 : 3);
            if (action === "missing-A") expect(h.errors.some((error) => error.includes("读取参考图失败"))).toBe(true);
            else {
                expect(h.errors).toEqual([]);
                expect(h.textRequests[2]!.body.input).toEqual(h.textRequests[1]!.body.input);
                const images = h.textRequests[2]!.body.input[0].content.filter((part: any) => part.type === "input_image").map((part: any) => part.image_url);
                expect(images).toEqual([`data:image/png;base64,${h.picture(b.id).toString("base64")}`, `data:image/png;base64,${h.picture(a.id).toString("base64")}`]);
            }
            expect(h.nodesRef.current.find((item) => item.id === delivered.id)).toEqual(delivered);
        } finally { globalThis.fetch = base; h.cleanup(); }
    });
}

for (const kinds of [["image"], ["video"], ["image", "video", "text"]]) {
    test(`63-P2-3 纯参考输入组 ${kinds.join("+")} 准确统计受理，空白/无文字的文本音频不提交`, async () => {
        const h = round63Canvas("r63-ref-group-" + kinds.join("-"));
        const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any, ref = h.referenceNode("image:group");
        const nodes = kinds.map((kind) => ({ ...h.configNode(kind, { groupId: "group", composerContent: kind === "text" ? "real text" : "" }), id: kind }));
        const invalid = ["blank-image", "text", "audio"].map((kind) => ({ ...h.configNode(kind === "blank-image" ? "image" : kind, { groupId: "group", composerContent: "" }), id: "invalid-" + kind }));
        h.nodesRef.current = [group, ref, ...nodes, ...invalid];
        (h.env.connectionsRef as any).current = [...nodes, ...invalid.filter((item) => item.id !== "invalid-blank-image")].map((item) => ({ id: item.id, fromNodeId: ref.id, toNodeId: item.id }));
        try {
            await h.api.runGroup(group);
            expect(h.errors).toEqual([]);
            expect(h.posted.map((entry) => entry.kind).sort()).toEqual(kinds.filter((kind) => kind !== "text").sort());
            expect(h.textRequests).toHaveLength(kinds.includes("text") ? 1 : 0);
            expect(h.successes).toEqual([`已提交 ${kinds.length} 个节点`]);
            for (const entry of h.posted) expect(entry.body.images).toEqual(entry.kind === "image" ? [{ image_url: "https://reference.test/" + encodeURIComponent(ref.id) }] : ["https://reference.test/" + encodeURIComponent(ref.id)]);
        } finally { h.cleanup(); }
    });
}

test("63-P2-4 三个文本结果仍有失败时保持父错误，最后一项成功后才清除", async () => {
    const h = round63Canvas("r63-parent-three"), node = h.configNode("text", { textCount: 3 });
    h.nodesRef.current = [node]; h.rejectNext(3);
    try {
        await h.api.handleGenerateNode(node.id, "text", "original");
        const results = h.outputs();
        expect(results).toHaveLength(3);
        for (let index = 0; index < results.length; index++) {
            await h.api.handleRetryNode(h.nodesRef.current.find((item) => item.id === results[index]!.id)!);
            const parent = h.nodesRef.current.find((item) => item.id === node.id)!;
            expect(parent.metadata.status).toBe(index === 2 ? "success" : "error");
            expect(Boolean(parent.metadata.errorDetails)).toBe(index < 2);
        }
        expect(h.textRequests).toHaveLength(6);
    } finally { h.cleanup(); }
});

test("63-P2-4 旧失败项响应期间父配置真正启动新批次且参考准备未结束，不能清除新状态", async () => {
    const h = round63Canvas("r63-parent-new-preparing"), node = h.configNode("text", { textCount: 2 });
    h.nodesRef.current = [node]; h.rejectNext(2);
    const responseGate = Promise.withResolvers<void>(), prepareGate = Promise.withResolvers<void>();
    try {
        await h.api.handleGenerateNode(node.id, "text", "original");
        const results = h.outputs();
        await h.api.handleRetryNode(results[0]!);
        const base = globalThis.fetch; let retryPosted = false, preparing = false;
        globalThis.fetch = (async (url, options) => { if (String(url).startsWith("/api/ai-proxy")) { retryPosted = true; await responseGate.promise; } return base(url, options); }) as typeof fetch;
        const retrying = h.api.handleRetryNode(results[1]!);
        await waitFor(() => retryPosted);
        h.env.hydrateNodeGenerationContext = async (context: any) => { preparing = true; await prepareGate.promise; return hydrateNodeGenerationContext(context); };
        const generating = h.api.handleGenerateNode(node.id, "text", "new batch");
        await waitFor(() => preparing);
        const state = structuredClone(h.nodesRef.current.find((item) => item.id === node.id)!);
        expect(state.metadata.generationOperationId).not.toBe(results[1]!.metadata.generationBatchId);
        responseGate.resolve(); await retrying;
        expect(h.nodesRef.current.find((item) => item.id === node.id)).toEqual(state);
        prepareGate.resolve(); await generating;
        expect(h.nodesRef.current.find((item) => item.id === node.id)?.metadata.status).toBe("success");
        expect(h.textRequests).toHaveLength(6);
    } finally { responseGate.resolve(); prepareGate.resolve(); h.cleanup(); }
});

for (const kind of ["image", "video"] as const) for (const count of [1, 2, 3]) {
    test(`64-P1-1 ${count}张组内参考图连${kind}配置：只提交配置，原图不变`, async () => {
        const h = round63Canvas(`r64-group-${kind}-${count}`);
        const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any;
        const refs = Array.from({ length: count }, (_, index) => ({ ...h.referenceNode(`image:${index}`), metadata: { ...h.referenceNode(`image:${index}`).metadata, groupId: group.id } }));
        const node = h.configNode(kind, { groupId: group.id, composerContent: "" });
        h.nodesRef.current = [group, ...refs, node];
        (h.env.connectionsRef as any).current = refs.map((ref) => ({ id: ref.id, fromNodeId: ref.id, toNodeId: node.id }));
        const original = structuredClone(refs);
        try {
            await h.api.runGroup(group);
            expect(h.errors).toEqual([]);
            expect(h.posted).toHaveLength(1);
            expect(h.posted[0]!.kind).toBe(kind);
            const urls = refs.map((ref) => "https://reference.test/" + encodeURIComponent(ref.id));
            expect(h.posted[0]!.body.images).toEqual(kind === "image" ? urls.map((image_url) => ({ image_url })) : urls);
            for (const ref of original) expect(h.nodesRef.current.find((item) => item.id === ref.id)?.metadata).toEqual(ref.metadata);
            expect(h.successes).toEqual(["已提交 1 个节点"]);
        } finally { h.cleanup(); }
    });
}

for (const input of ["prompt", "upstream"] as const) {
    test(`64-P1-1 组内素材有自身${input}时仍是明确生成目标`, async () => {
        const h = round63Canvas("r64-explicit-" + input);
        const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any;
        const a = h.referenceNode("image:A"), b = h.referenceNode("image:B");
        a.metadata = { ...a.metadata, groupId: group.id, ...(input === "prompt" ? { composerContent: "redraw" } : {}) };
        b.metadata.groupId = group.id;
        const node = h.configNode("video", { groupId: group.id, composerContent: "" });
        const text = { id: "source", type: CanvasNodeType.Text, metadata: { content: "redraw" } } as any;
        h.nodesRef.current = [group, a, b, node, text];
        (h.env.connectionsRef as any).current = [a, b].map((ref) => ({ id: ref.id, fromNodeId: ref.id, toNodeId: node.id }));
        if (input === "upstream") (h.env.connectionsRef as any).current.push({ id: "source", fromNodeId: text.id, toNodeId: a.id });
        try {
            await h.api.runGroup(group);
            expect(h.errors).toEqual([]);
            expect(h.posted.map((post) => post.kind).sort()).toEqual(["image", "video"]);
            expect(h.nodesRef.current.find((item) => item.id === b.id)?.metadata.storageKey).toBe(b.metadata.storageKey);
            expect(h.successes).toEqual(["已提交 2 个节点"]);
        } finally { h.cleanup(); }
    });
}

for (const input of ["upload", "generated-overwrite", "generated-keep", "blank"] as const) {
    test(`64-P2-1 空提示词${input}：面板和真实生成按最终参考一致判断`, async () => {
        const h = round63Canvas("r64-single-" + input);
        const node = input === "blank" ? { id: "blank", type: CanvasNodeType.Image, metadata: {} } as any : h.referenceNode("image:single");
        if (input.startsWith("generated")) node.metadata.generationType = "generation";
        h.config.nodeRegenerateBehavior = input === "generated-keep" ? "new-node" : "overwrite";
        h.nodesRef.current = [node];
        const panel = fs.readFileSync(new URL("../src/components/canvas/canvas-node-prompt-panel.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
        const flags = sliceBetween(panel, "    // 有连线参考内容时", "    // Restore prompts");
        const contextCode = panel.includes("    const generationContext = useMemo(") ? sliceBetween(panel, "    const generationContext = useMemo(", "    // 有连入参考图时") : "";
        const submitCode = sliceBetween(panel, "    const submit = () => {", "    const openExpandedEditor");
        let generating: Promise<void> | undefined;
        const expected = input === "upload" || input === "generated-keep";
        try {
            const submit = runInSandbox<() => void>([contextCode, flags, submitCode].join("\n"), {
                node, nodes: h.nodesRef.current, connections: [], connectedNodes: [], mentionReferences: [{ nodeId: node.id }], mode: "image", prompt: "", config: h.config,
                useMemo: (fn: Function) => fn(), buildNodeGenerationContext, resolveCanvasImageReferences, hasNodeGenerationInput,
                hasTextContent: false, isRunning: false, videoPricingPending: false, pricingPending: false, modelPicker: { loaded: true }, isUserModelValue: () => true,
                isMidjourneyIIImage: false,
                onGenerate: (...args: any[]) => { generating = h.api.handleGenerateNode(...args); },
            }, "submit");
            submit(); await generating;
            expect(h.posted).toHaveLength(expected ? 1 : 0);
            if (expected) expect(h.posted[0]!.body.images).toEqual([{ image_url: "https://reference.test/" + encodeURIComponent(node.id) }]);
            else {
                // Direct invocation must also give explicit feedback, not silently return.
                await h.api.handleGenerateNode(node.id, "image", "");
                expect(h.posted).toHaveLength(0);
                expect(h.warnings.length).toBeGreaterThan(0);
            }
            expect(h.errors).toEqual([]);
        } finally { h.cleanup(); }
    });
}

for (const order of ["old-first", "new-first"] as const) {
    test(`64-P2-2 文本父配置切图片且候选失败，${order}旧重试不得清掉新错误`, async () => {
        const h = round63Canvas("r64-mode-" + order), node = h.configNode("text");
        h.nodesRef.current = [node]; h.rejectNext(1);
        const gate = Promise.withResolvers<void>();
        let posted = false;
        try {
            await h.api.handleGenerateNode(node.id, "text", "original");
            const result = h.outputs()[0]!;
            const base = globalThis.fetch;
            globalThis.fetch = (async (url, options) => {
                if (String(url).startsWith("/api/ai-proxy")) { posted = true; await gate.promise; }
                return base(url, options);
            }) as typeof fetch;
            const retry = h.api.handleRetryNode(result);
            await waitFor(() => posted);
            if (order === "old-first") { gate.resolve(); await retry; }
            h.nodesRef.current = h.nodesRef.current.map((item) => item.id === node.id ? { ...item, metadata: { ...item.metadata, generationMode: "image", model: h.config.imageModel, composerContent: "new image" } } : item);
            h.env.resolveUserModelCandidates = async () => [];
            await h.api.handleGenerateNode(node.id, "image", "new image");
            const failed = structuredClone(h.nodesRef.current.find((item) => item.id === node.id)!);
            expect(failed.metadata.status).toBe("error");
            expect(failed.metadata.errorDetails).toContain("没有可用渠道");
            expect(failed.metadata.generationOperationId).not.toBe(result.metadata.generationBatchId);
            gate.resolve(); await retry;
            expect(h.nodesRef.current.find((item) => item.id === node.id)).toEqual(failed);
            expect(h.nodesRef.current.find((item) => item.id === result.id)?.metadata.status).toBe("success");
            expect(h.posted).toHaveLength(0); expect(h.textRequests).toHaveLength(2);
        } finally { gate.resolve(); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) {
    test(`64-P2-2 文本切${kind}首次异步准备前已接管父版本，旧重试只更新自己`, async () => {
        const h = round63Canvas("r64-preparing-" + kind), node = h.configNode("text");
        h.nodesRef.current = [node]; h.rejectNext(1);
        const responseGate = Promise.withResolvers<void>(), prepareGate = Promise.withResolvers<void>();
        let posted = false, preparing = false;
        try {
            await h.api.handleGenerateNode(node.id, "text", "original");
            const result = h.outputs()[0]!;
            const base = globalThis.fetch;
            globalThis.fetch = (async (url, options) => {
                if (String(url).startsWith("/api/ai-proxy")) { posted = true; await responseGate.promise; }
                return base(url, options);
            }) as typeof fetch;
            const retry = h.api.handleRetryNode(result);
            await waitFor(() => posted);
            h.nodesRef.current = h.nodesRef.current.map((item) => item.id === node.id ? { ...item, metadata: { ...item.metadata, generationMode: kind, model: h.config[kind + "Model"], composerContent: "new generation" } } : item);
            h.env.hydrateNodeGenerationContext = async (context: any) => { preparing = true; await prepareGate.promise; return hydrateNodeGenerationContext(context); };
            const generating = h.api.handleGenerateNode(node.id, kind, "new generation");
            await waitFor(() => preparing);
            const state = structuredClone(h.nodesRef.current.find((item) => item.id === node.id)!);
            expect(state.metadata.generationOperationId).not.toBe(result.metadata.generationBatchId);
            responseGate.resolve(); await retry;
            expect(h.nodesRef.current.find((item) => item.id === node.id)).toEqual(state);
            expect(h.nodesRef.current.find((item) => item.id === result.id)?.metadata.status).toBe("success");
            prepareGate.resolve(); await generating;
            expect(h.errors).toHaveLength(1); // Only the original intentionally failed text submission.
            expect(h.posted.map((entry) => entry.kind)).toEqual([kind]);
            expect(h.nodesRef.current.find((item) => item.id === node.id)?.metadata.status).toBe("success");
        } finally { responseGate.resolve(); prepareGate.resolve(); h.cleanup(); }
    });
}

// 音频没有读图阶段；其删除/撤销由候选与保存阶段用例覆盖，96-P1-1 另验坏图零读取。
for (const kind of ["image", "video", "text"] as const) for (const removed of [false, true]) {
    test(`69-P1-1 ${kind}读取真实参考期间删除配置=${removed}：不追加悬空结果、不提交`, async () => {
        const h = round63Canvas(`r69-reference-${kind}-${removed}`), node = h.configNode(kind, { textCount: 2 }), ref = h.referenceNode("reference");
        h.nodesRef.current = [node, ref];
        (h.env.connectionsRef as any).current = [{ id: "ref-config", fromNodeId: ref.id, toNodeId: node.id }];
        const base = globalThis.fetch, gate = Promise.withResolvers<void>(); let reading = false;
        globalThis.fetch = (async (url, options) => {
            if (String(url).includes("/go-api/storage/files/") && !String(url).endsWith("public-url")) { reading = true; await gate.promise; }
            return base(url, options);
        }) as typeof fetch;
        try {
            const generating = h.api.handleGenerateNode(node.id, kind, "original");
            await waitFor(() => reading); expect(h.posted.length + h.textRequests.length).toBe(0);
            if (removed) h.api.deleteNodes(new Set([node.id]));
            gate.resolve(); await generating;
            expect(h.posted.length + h.textRequests.length).toBe(removed ? 0 : kind === "text" ? 2 : 1);
            if (removed) {
                expect(h.nodesRef.current.map((item) => item.id)).toEqual([ref.id]);
                expect((h.env.connectionsRef as any).current).toEqual([]);
            }
            expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0); expect(h.pendingIntentSaves.current.size).toBe(0);
        } finally { gate.resolve(); globalThis.fetch = base; h.cleanup(); }
    });
}

for (const protocol of ["openai", "gemini"]) for (const removed of [0, 1, 2]) {
    test(`69-P1-2 ${protocol}候选期间删除${removed}个文本结果：只POST并登记存活项`, async () => {
        const h = round63Canvas(`r69-delete-text-${protocol}-${removed}`), node = h.configNode("text", { textCount: 2 });
        h.config.channels.find((channel: any) => channel.id === "c-text")!.apiFormat = protocol;
        h.nodesRef.current = [node];
        const base = globalThis.fetch, gate = Promise.withResolvers<void>(), registered: string[] = []; let queries = 0;
        h.env.registerGeneratedTextResource = async (resource: any) => { registered.push(resource.metadata.nodeId); };
        globalThis.fetch = (async (url, options) => {
            if (String(url).includes("/candidates")) { queries++; await gate.promise; }
            return base(url, options);
        }) as typeof fetch;
        try {
            const generating = h.api.handleGenerateNode(node.id, "text", "original");
            await waitFor(() => queries === 1); // 整批共用一次报价查询，避免每条接受不同价格。
            const children = h.outputs(); expect(children).toHaveLength(2); expect(h.textRequests).toHaveLength(0);
            h.api.deleteNodes(new Set(children.slice(0, removed).map((item) => item.id)));
            gate.resolve(); await generating;
            expect(h.textRequests).toHaveLength(2 - removed);
            expect(registered.sort()).toEqual(children.slice(removed).map((item) => item.id).sort());
            expect(h.outputs().every((item) => item.metadata.status === "success")).toBe(true);
            expect(h.nodesRef.current[0]!.metadata.status).toBe(removed === 2 ? "idle" : "success");
            expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0); expect(h.cancelCalls).toEqual([]);
        } finally { gate.resolve(); globalThis.fetch = base; h.cleanup(); }
    });
}

for (const kind of ["video", "audio"] as const) {
    test(`69-P2-1 ${kind}候选期间删除结果：不等待已删除节点保存、父配置可再次生成`, async () => {
        const h = round63Canvas("r69-media-delete-" + kind), node = h.configNode(kind);
        h.nodesRef.current = [node];
        const resolve = h.env.resolvePricedGenerationModels as Function, gate = Promise.withResolvers<void>(); let querying = false, done = false;
        h.env.resolvePricedGenerationModels = async (config: any, ...args: any[]) => { querying = true; await gate.promise; return resolve(config, ...args); };
        let generating: Promise<void> | undefined;
        try {
            generating = h.api.handleGenerateNode(node.id, kind, "original").finally(() => { done = true; });
            await waitFor(() => querying); expect(h.outputs()).toHaveLength(1);
            h.api.deleteNodes(new Set([h.outputs()[0]!.id])); gate.resolve();
            await waitFor(() => done);
            expect(h.pendingIntentSaves.current.size).toBe(0); expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
            expect(h.posted).toHaveLength(0); expect(h.cancelCalls).toEqual([]);
            await h.api.handleGenerateNode(node.id, kind, "again");
            expect(h.posted).toHaveLength(1); expect(h.outputs()[0]!.metadata.status).toBe("success");
        } finally {
            gate.resolve(); h.pendingIntentSaves.current.forEach((pending) => pending.resolve(false)); await generating; h.cleanup();
        }
    });
}

for (const protocol of ["openai", "gemini"]) for (const order of ["retry-first", "batch-first"]) for (const retryFails of [false, true]) {
    test(`69-P2-2 ${protocol}/${order}/retryFails=${retryFails}：按最新子状态保存父批次，不回填已编辑正文`, async () => {
        const id = `r69-retry-${protocol}-${order}-${retryFails}`, h = round63Canvas(id), config = h.configNode("text", { textCount: 2 });
        h.config.channels.find((channel: any) => channel.id === "c-text")!.apiFormat = protocol;
        h.nodesRef.current = [config];
        const base = globalThis.fetch, retryGate = Promise.withResolvers<void>();
        let posts = 0, body: ReadableStreamDefaultController<Uint8Array> | undefined, generating: Promise<void> | undefined, retrying: Promise<void> | undefined;
        const payload = protocol === "gemini" ? { candidates: [{ content: { parts: [{ text: "answer" }] } }] } : { type: "response.output_text.delta", delta: "answer" };
        const chunk = new TextEncoder().encode("data: " + JSON.stringify(payload) + "\n\n");
        globalThis.fetch = (async (url, options) => {
            if (!String(url).startsWith("/api/ai-proxy")) return base(url, options);
            const index = posts++;
            if (index === 0) return new Response("initial failed", { status: 503 });
            if (index === 1) return new Response(new ReadableStream<Uint8Array>({ start(value) { body = value; } }), { headers: { "content-type": "text/event-stream" } });
            await retryGate.promise;
            return retryFails ? new Response("retry failed", { status: 503 }) : new Response(chunk, { headers: { "content-type": "text/event-stream" } });
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(config.id, "text", "original");
            await waitFor(() => posts === 2 && !h.requests.current.has(h.outputs()[0]!.id));
            const first = h.outputs()[0]!, second = h.outputs()[1]!;
            retrying = h.api.handleRetryNode(first); await waitFor(() => posts === 3);
            if (order === "retry-first") { retryGate.resolve(); await retrying; }
            body!.enqueue(chunk); body!.close(); await generating;
            h.api.handleNodeContentChange(second.id, "keep edited text");
            retryGate.resolve(); await retrying;
            const saved = await round68SavedNodes(h, id);
            expect(saved.map((item) => item.metadata.status)).toEqual([retryFails ? "error" : "success", retryFails ? "error" : "success", "success"]);
            expect(saved.find((item) => item.id === second.id)?.metadata.content).toBe("keep edited text");
            if (retryFails) expect(saved[0]!.metadata.errorDetails).toContain("retry failed");
            expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0); expect(posts).toBe(3);
        } finally { retryGate.resolve(); try { body?.close(); } catch {} await generating; await retrying; globalThis.fetch = base; h.cleanup(); }
    });
}

test("69-P1-1 图片候选返回前删除来源：不追加结果与悬空连线", async () => {
    const h = round63Canvas("r69-image-candidates"), config = h.configNode("image"), gate = Promise.withResolvers<void>();
    h.nodesRef.current = [config];
    const resolve = h.env.resolveUserModelCandidates as Function; let querying = false;
    h.env.resolveUserModelCandidates = async (model: string) => { querying = true; await gate.promise; return resolve(config, ...args); };
    try {
        const generating = h.api.handleGenerateNode(config.id, "image", "original");
        await waitFor(() => querying); h.api.deleteNodes(new Set([config.id])); gate.resolve(); await generating;
        expect(h.nodesRef.current).toEqual([]); expect((h.env.connectionsRef as any).current).toEqual([]); expect(h.posted).toEqual([]);
        expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
    } finally { gate.resolve(); h.cleanup(); }
});

for (const kind of ["video", "audio"] as const) for (const removed of [false, true]) {
    test(`69-P2-1 ${kind}新结果尚未挂载且删除=${removed}：区分 React 排队与目标失效`, async () => {
        const h = round63Canvas(`r69-not-mounted-${kind}-${removed}`), config = h.configNode(kind), gate = Promise.withResolvers<void>();
        h.nodesRef.current = [config];
        const commit = h.env.setNodes as Function, resolve = h.env.resolvePricedGenerationModels as Function, updates: Function[] = [];
        let querying = false, defer = false;
        h.env.setNodes = (update: Function) => { if (defer) updates.push(update); else commit(update); };
        h.env.hydrateNodeGenerationContext = async (context: any) => { const hydrated = await hydrateNodeGenerationContext(context); defer = true; return hydrated; };
        h.env.resolvePricedGenerationModels = async (config: any, ...args: any[]) => { querying = true; await gate.promise; return resolve(config, ...args); };
        try {
            const generating = h.api.handleGenerateNode(config.id, kind, "original"); await waitFor(() => querying);
            const childId = [...h.requests.current.keys()].find((id) => id !== config.id)!;
            expect(childId).toBeDefined(); expect(h.nodesRef.current.some((item) => item.id === childId)).toBe(false);
            if (removed) h.api.deleteNodes(new Set([childId]));
            gate.resolve(); await waitFor(() => h.pendingIntentSaves.current.size > 0 || h.requests.current.size === 0);
            defer = false; updates.forEach((update) => commit(update)); await generating;
            expect(h.posted).toHaveLength(removed ? 0 : 1);
            expect(h.pendingIntentSaves.current.size).toBe(0); expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
            expect(h.nodesRef.current.some((item) => item.id === childId)).toBe(!removed);
        } finally { gate.resolve(); defer = false; updates.splice(0).forEach((update) => commit(update)); h.pendingIntentSaves.current.forEach((pending) => pending.resolve(false)); h.env.setNodes = commit; h.cleanup(); }
    });
}

for (const protocol of ["openai", "gemini"]) {
    test(`69-P1-2 ${protocol}文本重试查询候选期间删除目标：零重试POST、零资源登记`, async () => {
        const h = round63Canvas("r69-retry-deleted-" + protocol), config = h.configNode("text");
        h.config.channels.find((channel: any) => channel.id === "c-text")!.apiFormat = protocol;
        h.nodesRef.current = [config]; h.rejectNext(1);
        const gate = Promise.withResolvers<void>(); let querying = false;
        let base: typeof fetch | undefined;
        const registered: string[] = []; h.env.registerGeneratedTextResource = async (resource: any) => { registered.push(resource.metadata.nodeId); };
        try {
            await h.api.handleGenerateNode(config.id, "text", "original"); expect(h.textRequests).toHaveLength(1);
            const child = h.outputs()[0]!; base = globalThis.fetch;
            globalThis.fetch = (async (url, options) => { if (String(url).includes("/candidates")) { querying = true; await gate.promise; } return base!(url, options); }) as typeof fetch;
            const retrying = h.api.handleRetryNode(child); await waitFor(() => querying);
            h.api.deleteNodes(new Set([child.id])); gate.resolve(); await retrying;
            expect(h.textRequests).toHaveLength(1); expect(registered).toEqual([]); expect(h.outputs()).toEqual([]);
            expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
        } finally { gate.resolve(); if (base) globalThis.fetch = base; h.cleanup(); }
    });

    test(`69-P2-2 ${protocol}旧重试失败时父已真正开始新图片批次：不能覆盖新状态`, async () => {
        const h = round63Canvas("r69-new-batch-" + protocol), config = h.configNode("text");
        h.config.channels.find((channel: any) => channel.id === "c-text")!.apiFormat = protocol;
        h.nodesRef.current = [config]; h.rejectNext(1);
        const gate = Promise.withResolvers<void>(); let posted = false, retrying: Promise<void> | undefined;
        let base: typeof fetch | undefined;
        try {
            await h.api.handleGenerateNode(config.id, "text", "original");
            const child = h.outputs()[0]!; base = globalThis.fetch;
            globalThis.fetch = (async (url, options) => {
                if (String(url).startsWith("/api/ai-proxy")) { posted = true; await gate.promise; return new Response("late retry failed", { status: 503 }); }
                return base!(url, options);
            }) as typeof fetch;
            retrying = h.api.handleRetryNode(child); await waitFor(() => posted);
            h.nodesRef.current = h.nodesRef.current.map((item) => item.id === config.id ? { ...item, metadata: { ...item.metadata, model: h.config.imageModel, generationMode: "image", composerContent: "new image" } } : item);
            await h.api.handleGenerateNode(config.id, "image", "new image");
            const parent = structuredClone(h.nodesRef.current.find((item) => item.id === config.id)!);
            expect(parent.metadata.generationOperationId).not.toBe(child.metadata.generationBatchId); expect(parent.metadata.status).toBe("success");
            gate.resolve(); await retrying;
            expect(h.nodesRef.current.find((item) => item.id === config.id)).toEqual(parent);
            expect(h.nodesRef.current.find((item) => item.id === child.id)?.metadata.status).toBe("error");
            expect(h.posted).toHaveLength(1); expect(h.requests.current.size).toBe(0);
        } finally { gate.resolve(); await retrying; if (base) globalThis.fetch = base; h.cleanup(); }
    });
}

function round70History(h: ReturnType<typeof round63Canvas>) {
    const page = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n");
    const effect = sliceBetween(page, "    useEffect(() => {\n        if (!projectLoaded || applyingHistoryRef.current", "    useEffect(() => {\n        if (!projectLoaded || historyPausedRef.current)");
    const commitNodes = h.env.setNodes as Function, commitConnections = h.env.setConnections as Function;
    const historyRef = { current: { past: [] as any[], future: [] as any[] } }, lastHistoryRef = { current: null as any }, timer = { current: null as ReturnType<typeof setTimeout> | null };
    Object.assign(h.env, { historyRef, lastHistoryRef, historyCommitTimerRef: timer });
    let effectCleanup: (() => void) | undefined;
    const env: Record<string, any> = {
        ...h.env, ...h.api, historyRef, lastHistoryRef, historyCommitTimerRef: timer,
        applyingHistoryRef: { current: false }, historyPausedRef: { current: false }, resumedCanvasTaskIdsRef: { current: new Set() },
        projectLoaded: true, setHistoryState: () => {}, setTimeout, clearTimeout,
        setChatSessions: (value: unknown) => { env.chatSessions = value; }, setActiveChatId: (value: unknown) => { env.activeChatId = value; },
        setBackgroundMode: (value: unknown) => { env.backgroundMode = value; }, setShowImageInfo: (value: unknown) => { env.showImageInfo = value; },
    };
    const historyCode = [
        sliceBetween(page, "function mediaFromJobItem", "export default function CanvasPage"),
        page.includes("    const invalidateCanvasGenerationRequests =") ? sliceBetween(page, "    const invalidateCanvasGenerationRequests =", "    const deleteNodes =") : "",
        sliceBetween(page, "    const createHistoryEntry =", "    const cleanupCanvasFiles ="),
        sliceBetween(page, "    const applyHistory =", "    const handleBatchDownload ="),
    ].join("\n");
    const api = runInSandbox<{ createHistoryEntry: () => any; undoCanvas: () => void; redoCanvas: () => void }>(historyCode, env, "{createHistoryEntry,undoCanvas,redoCanvas}");
    Object.assign(env, api);
    const record = () => {
        effectCleanup?.(); effectCleanup = undefined;
        runInSandbox(effect, { ...env, nodes: h.nodesRef.current, connections: (h.env.connectionsRef as any).current, useEffect: (fn: () => (() => void) | undefined) => { effectCleanup = fn(); } }, "undefined");
    };
    let queued = false, closed = false;
    const scheduleRecord = () => { if (queued) return; queued = true; queueMicrotask(() => { queued = false; if (!closed) record(); }); };
    h.env.setNodes = env.setNodes = (update: any) => { commitNodes(typeof update === "function" ? update : () => update); scheduleRecord(); };
    h.env.setConnections = env.setConnections = (update: any) => { commitConnections(typeof update === "function" ? update : () => update); scheduleRecord(); };
    lastHistoryRef.current = api.createHistoryEntry();
    return {
        historyRef, record,
        commit: async () => { await new Promise((resolve) => setTimeout(resolve, 210)); },
        undo: async () => { api.undoCanvas(); await new Promise((resolve) => setTimeout(resolve, 5)); },
        redo: async () => { api.redoCanvas(); await new Promise((resolve) => setTimeout(resolve, 5)); },
        cleanup: () => { closed = true; effectCleanup?.(); if (timer.current) clearTimeout(timer.current); h.env.setNodes = commitNodes; h.env.setConnections = commitConnections; },
    };
}

for (const kind of ["text", "video", "audio"] as const) for (const undone of [false, true]) {
    test(`70-P1-1 ${kind}候选期间实际撤销=${undone}：移除目标零POST、无保存等待，重做不自动提交`, async () => {
        const h = round63Canvas(`r70-candidates-${kind}-${undone}`), node = h.configNode(kind, { textCount: 2 });
        h.nodesRef.current = [node]; const history = round70History(h), base = globalThis.fetch, gate = Promise.withResolvers<void>();
        const resolve = h.env.resolvePricedGenerationModels as Function; let queries = 0, done = false, generating: Promise<void> | undefined;
        h.env.resolvePricedGenerationModels = async (config: any, ...args: any[]) => { queries++; await gate.promise; return resolve(config, ...args); };
        globalThis.fetch = (async (url, options) => { if (String(url).includes("/candidates")) { queries++; await gate.promise; } return base(url, options); }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(node.id, kind, "original").finally(() => { done = true; });
            await waitFor(() => queries > 0); await history.commit();
            expect(h.outputs()).toHaveLength(kind === "text" ? 2 : 1);
            if (undone) { await history.undo(); expect(h.outputs()).toHaveLength(0); }
            gate.resolve(); await waitFor(() => done); await generating;
            expect(h.posted.length + h.textRequests.length).toBe(undone ? 0 : kind === "text" ? 2 : 1);
            expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0); expect(h.pendingIntentSaves.current.size).toBe(0);
            if (undone) {
                await history.redo(); const saved = await round68SavedNodes(h, `r70-redo-${kind}`);
                expect(saved.some((item) => item.metadata.status === "loading" || item.metadata.generationSubmissionPending)).toBe(false);
                expect(h.posted.length + h.textRequests.length).toBe(0);
            }
            expect(h.cancelCalls).toEqual([]);
        } finally { gate.resolve(); h.pendingIntentSaves.current.forEach((pending) => pending.resolve(false)); await generating; history.cleanup(); globalThis.fetch = base; h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio", "text"] as const) {
    test(`70-P2-1 ${kind}成功后真实撤销/重做：保存不恢复无请求的loading，产物不丢失、不重发`, async () => {
        const id = "r70-terminal-" + kind, h = round63Canvas(id), config = h.configNode(kind, { textCount: 2 });
        const outputs = () => h.nodesRef.current.filter((item) => item.id !== config.id);
        h.nodesRef.current = [config]; const history = round70History(h), base = globalThis.fetch, gate = Promise.withResolvers<void>(); let posts = 0, generating: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            if (options?.method === "POST" && (String(url).startsWith("/api/ai-proxy") || String(url).startsWith("/go-api/generation/jobs"))) { posts++; await gate.promise; }
            return base(url, options);
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(config.id, kind, "original"); await waitFor(() => posts === (kind === "text" ? 2 : 1)); await history.commit();
            expect(outputs().some((item) => item.metadata.status === "loading")).toBe(true);
            gate.resolve(); await generating; await history.commit();
            const success = outputs().map((item) => ({ id: item.id, content: item.metadata.content, storageKey: item.metadata.storageKey }));
            expect(outputs().every((item) => item.metadata.status === "success")).toBe(true);
            await history.undo();
            let saved = await round68SavedNodes(h, id);
            expect(saved.some((item) => item.metadata.status === "loading" || item.metadata.generationSubmissionPending)).toBe(false);
            expect(outputs().map((item) => ({ id: item.id, content: item.metadata.content, storageKey: item.metadata.storageKey }))).toEqual(success);
            await history.redo(); await history.undo(); await history.undo(); await history.redo(); await history.redo();
            saved = await round68SavedNodes(h, id);
            expect(saved.some((item) => item.metadata.status === "loading" || item.metadata.generationSubmissionPending)).toBe(false);
            expect(outputs().map((item) => ({ id: item.id, content: item.metadata.content, storageKey: item.metadata.storageKey }))).toEqual(success);
            expect(posts).toBe(kind === "text" ? 2 : 1); expect(h.requests.current.size).toBe(0); expect(h.cancelCalls).toEqual([]);
        } finally { gate.resolve(); await generating; history.cleanup(); globalThis.fetch = base; h.cleanup(); }
    });
}

for (const protocol of ["openai", "gemini"]) for (const order of ["delete-first", "batch-first"]) for (const removeAll of [false, true]) {
    test(`70-P2-2 ${protocol}/${order}/删光=${removeAll}：删除重试子项同次更新存活批次`, async () => {
        const id = `r70-delete-retry-${protocol}-${order}-${removeAll}`, h = round63Canvas(id), config = h.configNode("text", { textCount: 2 });
        h.config.channels.find((channel: any) => channel.id === "c-text")!.apiFormat = protocol;
        h.nodesRef.current = [config]; const base = globalThis.fetch, gate = Promise.withResolvers<void>();
        let posts = 0, query = false, body: ReadableStreamDefaultController<Uint8Array> | undefined, generating: Promise<void> | undefined, retrying: Promise<void> | undefined;
        const payload = protocol === "gemini" ? { candidates: [{ content: { parts: [{ text: "answer" }] } }] } : { type: "response.output_text.delta", delta: "answer" };
        const chunk = new TextEncoder().encode("data: " + JSON.stringify(payload) + "\n\n");
        globalThis.fetch = (async (url, options) => {
            if (String(url).includes("/candidates") && posts === 2) { query = true; await gate.promise; }
            if (!String(url).startsWith("/api/ai-proxy")) return base(url, options);
            if (++posts === 1) return new Response("initial failed", { status: 503 });
            return new Response(new ReadableStream<Uint8Array>({ start(value) { body = value; } }), { headers: { "content-type": "text/event-stream" } });
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(config.id, "text", "original");
            await waitFor(() => posts === 2 && !h.requests.current.has(h.outputs()[0]!.id));
            const first = h.outputs()[0]!, second = h.outputs()[1]!;
            retrying = h.api.handleRetryNode(first); await waitFor(() => query);
            if (order === "batch-first") { body!.enqueue(chunk); body!.close(); await generating; }
            h.api.deleteNodes(new Set(removeAll ? [first.id, second.id] : [first.id]));
            expect(h.nodesRef.current[0]!.metadata.status).toBe(removeAll ? "idle" : order === "batch-first" ? "success" : "loading");
            if (order === "delete-first") { body!.enqueue(chunk); body!.close(); await generating; }
            gate.resolve(); await retrying;
            const saved = await round68SavedNodes(h, id);
            expect(saved.map((item) => item.metadata.status)).toEqual(removeAll ? ["idle"] : ["success", "success"]);
            expect(posts).toBe(2); expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
        } finally { gate.resolve(); try { body?.close(); } catch {} await generating; await retrying; globalThis.fetch = base; h.cleanup(); }
    });
}

for (const kind of ["image", "video", "text"] as const) {
    test(`70-P1-1 ${kind}实际读取参考期间撤销来源操作：零POST、零悬空结果`, async () => {
        const h = round63Canvas("r70-reference-" + kind), config = h.configNode(kind, { textCount: 2 }), ref = h.referenceNode("reference");
        h.nodesRef.current = [config, ref]; (h.env.connectionsRef as any).current = [{ id: "ref-config", fromNodeId: ref.id, toNodeId: config.id }];
        const history = round70History(h), base = globalThis.fetch, gate = Promise.withResolvers<void>(); let reading = false, generating: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            if (String(url).includes("/go-api/storage/files/") && !String(url).endsWith("public-url")) { reading = true; await gate.promise; }
            return base(url, options);
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(config.id, kind, "original"); await waitFor(() => reading); await history.commit();
            await history.undo(); gate.resolve(); await generating; await history.redo();
            expect(h.nodesRef.current.map((item) => item.id)).toEqual([config.id, ref.id]);
            expect(h.posted.length + h.textRequests.length).toBe(0); expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
            expect(h.pendingIntentSaves.current.size).toBe(0);
        } finally { gate.resolve(); await generating; history.cleanup(); globalThis.fetch = base; h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const stage of ["queue", "flush"]) {
    test(`70-P1-1 ${kind}保存${stage}期间撤销：释放等待、锁和请求，重做不提交`, async () => {
        const h = round63Canvas(`r70-save-${kind}-${stage}`), config = h.configNode(kind);
        h.nodesRef.current = [config];
        if (stage === "queue") h.env.setNodes = (update: Function) => { h.nodesRef.current = update(h.nodesRef.current); };
        const history = round70History(h), gate = Promise.withResolvers<void>(); let flushing = false, done = false, generating: Promise<void> | undefined;
        h.env.flushCanvasProjectSaves = async () => { flushing = true; await gate.promise; };
        try {
            generating = h.api.handleGenerateNode(config.id, kind, "original").finally(() => { done = true; });
            await waitFor(() => stage === "queue" ? h.pendingIntentSaves.current.size === 1 : flushing); await history.commit();
            await history.undo(); gate.resolve(); await waitFor(() => done); await generating;
            expect(h.pendingIntentSaves.current.size).toBe(0); expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0); expect(h.posted).toEqual([]);
            await history.redo(); const saved = await round68SavedNodes(h, `r70-save-${kind}-${stage}`);
            expect(saved.some((item) => item.metadata.status === "loading" || item.metadata.generationSubmissionPending)).toBe(false);
            expect(h.posted).toEqual([]); expect(h.cancelCalls).toEqual([]);
        } finally { gate.resolve(); h.pendingIntentSaves.current.forEach((pending) => pending.resolve(false)); await generating; history.cleanup(); h.cleanup(); }
    });
}

for (const protocol of ["openai", "gemini"]) for (const newer of [false, true]) {
    test(`70-P2-2 ${protocol}删除重试项保留失败兄弟、新批次=${newer}不受影响`, async () => {
        const h = round63Canvas(`r70-error-sibling-${protocol}-${newer}`), config = h.configNode("text", { textCount: 2 });
        h.config.channels.find((channel: any) => channel.id === "c-text")!.apiFormat = protocol;
        h.nodesRef.current = [config]; h.rejectNext(2); const gate = Promise.withResolvers<void>(); let query = false, retrying: Promise<void> | undefined;
        let base: typeof fetch | undefined;
        try {
            await h.api.handleGenerateNode(config.id, "text", "original"); const first = h.outputs()[0]!;
            base = globalThis.fetch; globalThis.fetch = (async (url, options) => { if (String(url).includes(`/user-models/${userModelIdOf(h.config.textModel)}/candidates`)) { query = true; await gate.promise; } return base!(url, options); }) as typeof fetch;
            retrying = h.api.handleRetryNode(first); await waitFor(() => query);
            if (newer) {
                h.nodesRef.current = h.nodesRef.current.map((item) => item.id === config.id ? { ...item, metadata: { ...item.metadata, generationMode: "image", model: h.config.imageModel } } : item);
                await h.api.handleGenerateNode(config.id, "image", "new image");
            }
            const parent = structuredClone(h.nodesRef.current[0]!); h.api.deleteNodes(new Set([first.id])); gate.resolve(); await retrying;
            expect(h.nodesRef.current[0]).toEqual(parent);
            expect(h.nodesRef.current[0]!.metadata.status).toBe(newer ? "success" : "error");
            expect(h.textRequests).toHaveLength(2); expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
        } finally { gate.resolve(); await retrying; if (base) globalThis.fetch = base; h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio", "text"] as const) {
    test(`70-P1-1 ${kind}POST已发但回执未到：历史不移除在途目标，不中断、不取消、不重发`, async () => {
        const h = round63Canvas("r70-submitted-" + kind), config = h.configNode(kind);
        h.nodesRef.current = [config]; const history = round70History(h), base = globalThis.fetch, gate = Promise.withResolvers<void>();
        let posts = 0, generating: Promise<void> | undefined, signal: AbortSignal | undefined;
        globalThis.fetch = (async (url, options) => {
            if (options?.method === "POST" && (String(url).startsWith("/api/ai-proxy") || String(url).startsWith("/go-api/generation/jobs"))) { posts++; signal = options.signal as AbortSignal; await gate.promise; }
            return base(url, options);
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(config.id, kind, "original"); await waitFor(() => posts === 1); await history.commit();
            const before = structuredClone(h.nodesRef.current), length = history.historyRef.current.past.length;
            await history.undo();
            expect(h.nodesRef.current).toEqual(before); expect(history.historyRef.current.past).toHaveLength(length); expect(history.historyRef.current.future).toHaveLength(0);
            expect(h.warnings.at(-1)).toContain("任务已提交");
            expect([...h.requests.current.values()].every((request) => !request.controller.signal.aborted)).toBe(true);
            if (kind === "text") expect(signal?.aborted).toBe(false);
            gate.resolve(); await generating;
            expect(h.nodesRef.current.filter((item) => item.id !== config.id).every((item) => item.metadata.status === "success")).toBe(true);
            expect(posts).toBe(1); expect(h.cancelCalls).toEqual([]);
        } finally { gate.resolve(); await generating; history.cleanup(); globalThis.fetch = base; h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio", "text"] as const) {
    test(`70-P2-1 ${kind}失败后撤销旧生成中快照：保留错误而非复活loading`, async () => {
        const h = round63Canvas("r70-failed-" + kind), config = h.configNode(kind);
        h.nodesRef.current = [config]; const history = round70History(h), base = globalThis.fetch, gate = Promise.withResolvers<void>();
        let posts = 0, generating: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            if (options?.method === "POST" && (String(url).startsWith("/api/ai-proxy") || String(url).startsWith("/go-api/generation/jobs"))) { posts++; await gate.promise; return new Response("upstream failed", { status: 403 }); }
            return base(url, options);
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(config.id, kind, "original"); await waitFor(() => posts === 1); await history.commit();
            gate.resolve(); await generating; await history.commit(); await history.undo();
            const saved = await round68SavedNodes(h, "r70-failed-" + kind);
            expect(saved.some((node) => node.metadata.status === "loading")).toBe(false);
            expect(saved.filter((node) => node.id !== config.id).every((node) => node.metadata.status === "error")).toBe(true);
            expect(posts).toBe(1); expect(h.cancelCalls).toEqual([]); expect(h.requests.current.size).toBe(0);
        } finally { gate.resolve(); await generating; history.cleanup(); globalThis.fetch = base; h.cleanup(); }
    });
}

test("70-P2-1 已完成文本的正文编辑仍可撤销/重做，不被终态保护覆盖", async () => {
    const h = round63Canvas("r70-user-edit"), config = h.configNode("text"); h.nodesRef.current = [config]; const history = round70History(h);
    try {
        await h.api.handleGenerateNode(config.id, "text", "original"); await history.commit();
        const child = h.outputs()[0]!;
        h.api.handleNodeContentChange(child.id, "user edit"); await history.commit(); await history.undo();
        expect(h.outputs()[0]!.metadata.content).toBe("answer"); expect(h.outputs()[0]!.metadata.status).toBe("success");
        await history.redo(); expect(h.outputs()[0]!.metadata.content).toBe("user edit");
        expect(h.textRequests).toHaveLength(1);
    } finally { history.cleanup(); h.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) {
    test(`70-P1-1 ${protocol}撤销后候选未返回就重做：旧请求不复活、父子均idle`, async () => {
        const h = round63Canvas("r70-redo-early-" + protocol), config = h.configNode("text", { textCount: 2 });
        h.config.channels.find((channel: any) => channel.id === "c-text")!.apiFormat = protocol;
        h.nodesRef.current = [config]; const history = round70History(h), base = globalThis.fetch, gate = Promise.withResolvers<void>(); let querying = false, generating: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => { if (String(url).includes("/candidates")) { querying = true; await gate.promise; } return base(url, options); }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(config.id, "text", "original"); await waitFor(() => querying); await history.commit();
            await history.undo(); await history.redo(); gate.resolve(); await generating;
            const saved = await round68SavedNodes(h, "r70-redo-early-" + protocol);
            expect(saved.map((node) => node.metadata.status)).toEqual(["idle", "idle", "idle"]);
            expect(h.textRequests).toHaveLength(0); expect(h.requests.current.size).toBe(0); expect(h.pendingIntentSaves.current.size).toBe(0);
        } finally { gate.resolve(); await generating; history.cleanup(); globalThis.fetch = base; h.cleanup(); }
    });
}

function round71Media(id: string, kind: "image" | "video" | "audio") {
    const h = round63Canvas(id), config = h.configNode(kind), getGate = Promise.withResolvers<void>(), cancelGate = Promise.withResolvers<void>();
    h.nodesRef.current = [config];
    const base = globalThis.fetch, adapter = axios.defaults.adapter, gets: string[] = [], cancels: string[] = [];
    globalThis.fetch = (async (url, options) => {
        const response = await base(url, options);
        if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") {
            const envelope = await response.json(), job = { ...envelope.data, platformCharged: true };
            h.jobs.set(job.id, job);
            return Response.json({ code: 0, data: { ...job, status: "running", storageKeys: [] } });
        }
        return response;
    }) as typeof fetch;
    axios.defaults.adapter = async (request) => {
        const url = request.url!;
        expect(url).toMatch(/^\/go-api\/generation\/jobs\/r60-1(?:\/cancel)?$/);
        if (url.endsWith("/cancel")) { expect(request.method).toBe("post"); cancels.push("r60-1"); await cancelGate.promise; }
        else { expect(request.method).toBe("get"); gets.push("r60-1"); if (gets.length === 1) await getGate.promise; }
        return { config: request, data: { code: 0, data: h.jobs.get("r60-1") }, status: 200, statusText: "OK", headers: {} };
    };
    const timers = { current: new Map<string, ReturnType<typeof setTimeout>>() };
    const page = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n");
    Object.assign(h.env, { readGenerationJob, cancelGenerationJob, generationJobItemUrl });
    const polling = runInSandbox<any>(sliceBetween(page, "    const clearCanvasTaskTimer =", "    // 旧实例卸载后"), {
        ...h.env, ...h.api, canvasTaskTimersRef: timers, pollCanvasTaskRef: { current: h.api.pollCanvasGenerationTask },
    }, "{clearCanvasTaskTimer,scheduleCanvasTaskPoll}");
    Object.assign(h.env, polling);
    return { ...h, config, getGate, cancelGate, gets, cancels,
        output: () => h.nodesRef.current.find((node) => node.id !== config.id),
        cleanup: () => { getGate.resolve(); cancelGate.resolve(); timers.current.forEach(clearTimeout); globalThis.fetch = base; axios.defaults.adapter = adapter; h.cleanup(); },
    };
}

async function round71Wait(predicate: () => boolean) {
    for (let i = 0; i < 200; i++) { if (predicate()) return; await new Promise((resolve) => setTimeout(resolve, 5)); }
    throw new Error("等待真实任务/历史恢复超时");
}

function round74SaveFlow(h: ReturnType<typeof round63Canvas>, id: string) {
    const page = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n");
    const source = sliceBetween(page, "    useEffect(() => {\n        if (!projectLoaded || historyPausedRef.current)", "    useEffect(() => () => {\n        void flushCanvasProjectSaves(projectId);");
    const previousNodes = h.env.setNodes, previousConnections = h.env.setConnections;
    const timers = new Set<ReturnType<typeof setTimeout>>(), pending: Function[] = [];
    let paused = false, dependencies: unknown[] | undefined;
    Object.assign(h.env, { projectId: id, flushCanvasProjectSaves, queueCanvasProjectSave, historyPausedRef: { current: false }, isNodeDragging: false });
    const effect = () => runInSandbox(source, { ...h.env, nodes: h.nodesRef.current, connections: (h.env.connectionsRef as any).current,
        projectLoaded: true, skipNextSaveRef: { current: false }, useEffect: (fn: Function, deps: unknown[]) => {
            if (!dependencies || deps.some((value, index) => !Object.is(value, dependencies![index]))) { dependencies = deps; fn(); }
        } }, "undefined");
    const schedule = () => { const timer = setTimeout(() => { timers.delete(timer); effect(); }, 0); timers.add(timer); };
    const commit = (fn: Function) => { if (paused) { pending.push(fn); return; } fn(); schedule(); };
    h.env.setNodes = (update: any) => commit(() => { h.nodesRef.current = typeof update === "function" ? update(h.nodesRef.current) : update; });
    h.env.setConnections = (update: any) => commit(() => { const ref = h.env.connectionsRef as any; ref.current = typeof update === "function" ? update(ref.current) : update; });
    return { render: schedule, pause: () => { paused = true; }, release: () => { paused = false; pending.splice(0).forEach((fn) => fn()); schedule(); },
        cleanup: () => { timers.forEach(clearTimeout); h.env.setNodes = previousNodes; h.env.setConnections = previousConnections; } };
}

// A real same-tab navigation shares BOTH module-level registries, not a copied handoff map.
function round76Events() {
    const listeners = new Set<Function>();
    return {
        CustomEvent: class { constructor(public type: string, public options: { detail: unknown }) {} get detail() { return this.options.detail; } },
        window: { dispatchEvent: (event: any) => { for (const listener of listeners) listener(event); return true; },
            addEventListener: (_: string, listener: Function) => listeners.add(listener), removeEventListener: (_: string, listener: Function) => listeners.delete(listener),
            setTimeout: (fn: () => void, delay: number) => setTimeout(fn, Math.min(delay, 5)), clearTimeout },
    };
}

function round76Resume(h: ReturnType<typeof round63Canvas>, id: string) {
    const page = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n"), timers = { current: new Map<string, ReturnType<typeof setTimeout>>() };
    const cleanups: Function[] = []; let revisionTimer: ReturnType<typeof setTimeout> | undefined, dependencies: unknown[] | undefined;
    Object.assign(h.env, { projectId: id, resumedCanvasTaskIdsRef: { current: new Set() }, canvasHandoffVersion: 0,
        readGenerationJob, cancelGenerationJob, generationJobItemUrl, pollGenerationBySubmitId });
    Object.assign(h.env, runInSandbox<any>(sliceBetween(page, "    const clearCanvasTaskTimer =", "    // 旧实例卸载后"), {
        ...h.env, ...h.api, canvasTaskTimersRef: timers, pollCanvasTaskRef: { current: h.api.pollCanvasGenerationTask },
    }, "{clearCanvasTaskTimer,scheduleCanvasTaskPoll}"));
    const render = () => { let effectIndex = 0; runInSandbox(sliceBetween(page, "    useEffect(() => {\n        if (!projectLoaded) return;\n        nodesRef.current.forEach", "    useLayoutEffect(() => {\n        canvasUnmountedRef.current = false;"), {
        ...h.env, ...h.api, projectLoaded: true, useEffect: (fn: Function, deps: unknown[]) => {
            // First effect is recovery; the second is the stable handoff event listener.
            if (effectIndex++ === 0) {
                if (!dependencies || deps.some((value, index) => !Object.is(value, dependencies![index]))) { dependencies = deps; fn(); }
            } else if (!cleanups.length) cleanups.push(fn());
        },
    }, "undefined"); };
    h.env.setCanvasHandoffVersion = (update: (value: number) => number) => {
        h.env.canvasHandoffVersion = update(Number(h.env.canvasHandoffVersion));
        clearTimeout(revisionTimer); revisionTimer = setTimeout(render, 0);
    };
    render();
    return () => { clearTimeout(revisionTimer); cleanups.forEach((cleanup) => cleanup?.()); timers.current.forEach(clearTimeout); };
}

function round76Flow(kind: "image" | "video" | "audio", name: string) {
    const id = "r76-" + kind + "-" + name, shared: CanvasHandoffState = { handoffs: new Map(), background: new Set() }, events = round76Events();
    const h = round63Canvas(id, shared), config = h.configNode(kind); h.nodesRef.current = [config];
    Object.assign(h.env, events, { requestImageJob, requestVideoJob, requestAudioJob, getGenerationJobBySubmitId, readGenerationJob, cancelGenerationJob, generationJobItemUrl });
    const flow = round74SaveFlow(h, id), receipt = Promise.withResolvers<void>(), lookup = Promise.withResolvers<void>(), base = globalThis.fetch, adapter = axios.defaults.adapter;
    let snapshot: any, submitId = "", lookups = 0, gets = 0, cancels = 0, activeGets = 0, maxActiveGets = 0, loseReceipt = true;
    let lookupHandler: (() => Promise<GenerationJobView | null>) | undefined, cancelHandler: (() => Promise<GenerationJobView>) | undefined;
    const readGate = Promise.withResolvers<void>(); let blockReads = false;
    let lookupJob: GenerationJobView | null, finalJob: GenerationJobView, finished = false, mounted: ReturnType<typeof round63Canvas> | undefined, availableAfter = Infinity;
    let mountFlow: ReturnType<typeof round74SaveFlow> | undefined, cleanupResume: (() => void) | undefined;
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/user/projects/" + id && options?.method === "PUT") { snapshot = JSON.parse(String(options.body)).project; return Response.json({ code: 0 }); }
        if (String(url).startsWith("/go-api/generation/jobs/by-submit/")) {
            expect(decodeURIComponent(String(url).split("/").at(-1)!)).toBe(submitId); lookups++;
            if (!lookupHandler) await lookup.promise;
            const job = lookupHandler ? await lookupHandler() : lookups > availableAfter ? { ...finalJob, status: "running", storageKeys: [] } : lookupJob;
            return job ? Response.json({ code: 0, data: job }) : Response.json({ code: 404 }, { status: 404 });
        }
        if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") {
            submitId = new Headers(options.headers).get("Idempotency-Key")!;
            await base(url, options); finalJob = h.jobs.get("r60-1")!; lookupJob = { ...finalJob, status: "running", storageKeys: [], platformCharged: true };
            await receipt.promise;
            if (loseReceipt) throw new TypeError("lost receipt");
            return Response.json({ code: 0, data: lookupJob });
        }
        return base(url, options);
    }) as typeof fetch;
    const intercepted = globalThis.fetch;
    axios.defaults.adapter = async (request) => {
        expect(request.url).toMatch(/^\/go-api\/generation\/jobs\/r60-1(?:\/cancel)?$/);
        if (request.url!.endsWith("/cancel")) { cancels++; expect(request.method).toBe("post"); return { config: request, data: { code: 0, data: cancelHandler ? await cancelHandler() : { ...finalJob, status: "cancelled", storageKeys: [] } }, status: 200, statusText: "OK", headers: {} }; }
        gets++; activeGets++; maxActiveGets = Math.max(maxActiveGets, activeGets);
        if (blockReads) await readGate.promise;
        await new Promise((resolve) => setTimeout(resolve, 2)); activeGets--;
        return { config: request, data: { code: 0, data: finalJob }, status: 200, statusText: "OK", headers: {} };
    };
    const capturedAdapter = axios.defaults.adapter;
    const generating = h.api.handleGenerateNode(config.id, kind, "original").then(() => { finished = true; });
    return { h, id, shared, receipt, lookup, readGate, events, get snapshot() { return snapshot; }, get lookups() { return lookups; }, get gets() { return gets; }, get cancels() { return cancels; },
        get maxActiveGets() { return maxActiveGets; }, get finished() { return finished; }, get submitId() { return submitId; },
        setLookup: (status: GenerationJobView["status"] | null) => { lookupJob = status ? { ...finalJob, status, ...(status === "succeeded" ? {} : { storageKeys: [] }) } : null; },
        availableAfter: (count: number) => { availableAfter = count; },
        waitForOriginal: () => { loseReceipt = false; blockReads = true; },
        blockTaskReads: () => { blockReads = true; },
        setLookupHandler: (handler: typeof lookupHandler) => { lookupHandler = handler; },
        setCancelHandler: (handler: typeof cancelHandler) => { cancelHandler = handler; },
        setTerminal: (status: GenerationJobView["status"], errorMessage?: string) => { finalJob = { ...finalJob, status, errorMessage }; },
        leave: async () => {
            round75Unmount(mounted!); cleanupResume?.(); await flushCanvasProjectSaves(id); mountFlow?.cleanup(); mounted?.cleanup();
            mounted = undefined; cleanupResume = undefined; mountFlow = undefined; globalThis.fetch = intercepted; axios.defaults.adapter = capturedAdapter;
        },
        mount: (fresh = false) => {
            const currentAdapter = axios.defaults.adapter;
            mounted = round63Canvas(id + "-new", fresh ? undefined : shared);
            Object.assign(mounted.env, events, { projectId: id }); mounted.nodesRef.current = resetInterruptedGeneration(structuredClone(snapshot.nodes));
            // Its HTTP fixtures are not another server; both instances talk to the same captured endpoints.
            globalThis.fetch = intercepted; axios.defaults.adapter = currentAdapter;
            mountFlow = round74SaveFlow(mounted, id); cleanupResume = round76Resume(mounted, id);
            return mounted;
        },
        cleanup: async () => { receipt.resolve(); lookup.resolve(); readGate.resolve(); await generating; cleanupResume?.(); await flushCanvasProjectSaves(id).catch(() => {}); mountFlow?.cleanup(); mounted?.cleanup(); flow.cleanup(); globalThis.fetch = base; axios.defaults.adapter = adapter; h.cleanup(); },
    };
}

for (const kind of ["image", "video", "audio"] as const) for (const status of ["queued", "running", "succeeded", "failed"] as const) for (const order of ["before-lookup", "after-lookup"]) {
    test(`76-P2-1 ${kind}/${status}/${order}同标签返回：自动交付且没有重复轮询`, async () => {
        const f = round76Flow(kind, status + "-" + order);
        try {
            await round71Wait(() => f.h.posted.length === 1); round75Unmount(f.h); f.receipt.resolve(); await round71Wait(() => f.lookups === 1);
            let restored = order === "before-lookup" ? f.mount() : undefined;
            expect(f.gets).toBe(0); f.setLookup(status); f.lookup.resolve(); await round71Wait(() => f.finished);
            restored ??= f.mount();
            await round71Wait(() => restored.nodesRef.current.some((node) => node.id !== "config" && node.metadata.status === (status === "failed" ? "error" : "success")));
            await round71Wait(() => f.snapshot.nodes.some((node: any) => node.id !== "config" && node.metadata.status === (status === "failed" ? "error" : "success")));
            if (status !== "failed") expect(f.snapshot.nodes.find((node: any) => node.id !== "config").metadata.storageKey).toBe("result-1");
            expect(f.gets).toBe(status === "queued" || status === "running" ? 1 : 0); expect(f.maxActiveGets).toBeLessThanOrEqual(1);
            expect(f.cancels).toBe(0); expect(f.h.posted).toHaveLength(1); expect(f.lookups).toBe(1);
            expect(f.shared.background.size).toBe(0); expect(f.h.requests.current.size).toBe(0); expect(f.h.locks.current.size).toBe(0);
        } finally { await f.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const order of ["before-receipt", "after-receipt"]) {
    test(`76-P2-2 ${kind}/${order}确认停止后离页丢回执：返回仅取消原任务一次`, async () => {
        const f = round76Flow(kind, "cancel-" + order), confirm = round66Confirm(f.h);
        try {
            await round71Wait(() => f.h.posted.length === 1);
            f.h.jobs.set(f.submitId, { ...f.h.jobs.get("r60-1")!, status: "running", platformCharged: true });
            f.h.api.confirmStopGeneration("config"); await round71Wait(() => confirm.dialogs.length === 1); confirm.dialogs[0].resolve(true);
            await round71Wait(() => f.snapshot.nodes.some((node: any) => node.metadata.generationCancellationPending));
            round75Unmount(f.h); f.lookup.resolve();
            let restored: ReturnType<typeof round63Canvas>;
            if (order === "before-receipt") { restored = f.mount(); expect(f.lookups).toBe(0); f.receipt.resolve(); }
            else { f.receipt.resolve(); await round71Wait(() => f.finished); restored = f.mount(); }
            await round71Wait(() => f.cancels === 1); await round71Wait(() => restored.nodesRef.current.every((node) => !node.metadata.generationCancellationPending));
            expect(f.h.posted).toHaveLength(1); expect(f.lookups).toBe(1); expect(f.gets).toBe(0);
            expect(restored.nodesRef.current.find((node) => node.id !== "config")?.metadata.status).toBe("idle");
        } finally { await f.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const choice of ["continue", "cancel", "fresh-cancel"] as const) {
    test(`76-P2-2 ${kind}/${choice}留页或整页刷新对照：保留原确认与任务`, async () => {
        const f = round76Flow(kind, choice), confirm = round66Confirm(f.h);
        try {
            await round71Wait(() => f.h.posted.length === 1);
            f.h.jobs.set(f.submitId, { ...f.h.jobs.get("r60-1")!, status: "running", platformCharged: true });
            f.h.api.confirmStopGeneration("config"); await round71Wait(() => confirm.dialogs.length === 1); confirm.dialogs[0].resolve(choice !== "continue");
            if (choice !== "continue") await round71Wait(() => f.snapshot.nodes.some((node: any) => node.metadata.generationCancellationPending));
            else await new Promise((resolve) => setTimeout(resolve, 0));
            if (choice !== "cancel") round75Unmount(f.h);
            f.setLookup(choice === "continue" ? "succeeded" : "running"); f.lookup.resolve(); f.receipt.resolve(); await round71Wait(() => f.finished);
            const restored = choice === "cancel" ? f.h : f.mount(choice === "fresh-cancel");
            await round71Wait(() => restored.nodesRef.current.some((node) => node.id !== "config" && node.metadata.status === (choice === "continue" ? "success" : "idle") && !node.metadata.generationCancellationPending));
            expect(f.cancels).toBe(choice === "continue" ? 0 : 1); expect(f.h.posted).toHaveLength(1); expect(f.gets).toBe(0);
        } finally { await f.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const order of ["before-timeout", "after-timeout"]) {
    test(`76-P2-2 ${kind}/${order}旧查号30秒暂停后：同标签返回重新只读核对`, async () => {
        const f = round76Flow(kind, order); let elapsed = 0;
        try {
            await round71Wait(() => f.h.posted.length === 1);
            f.h.env.Date = class extends Date { static now() { return Date.now() + elapsed; } };
            f.h.env.setTimeout = (fn: () => void, delay: number) => { elapsed += delay; return setTimeout(fn, 0); };
            round75Unmount(f.h); let restored = order === "before-timeout" ? f.mount() : undefined;
            f.setLookup(null); f.availableAfter(20); f.lookup.resolve(); f.receipt.resolve();
            await round71Wait(() => elapsed >= 30_000); await round71Wait(() => f.finished);
            restored ??= f.mount();
            await round71Wait(() => restored.nodesRef.current.some((node) => node.metadata.storageKey === "result-1"));
            expect(f.lookups).toBe(21); expect(f.gets).toBe(1); expect(f.cancels).toBe(0); expect(f.h.posted).toHaveLength(1);
            expect(f.shared.background.size).toBe(0);
        } finally { await f.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) {
    test(`76-P2-1 ${kind}旧请求仍在真实等待：返回与重复交接通知均不并行轮询`, async () => {
        const f = round76Flow(kind, "active-waiter");
        try {
            await round71Wait(() => f.h.posted.length === 1); f.waitForOriginal(); f.receipt.resolve(); await round71Wait(() => f.gets === 1);
            await round71Wait(() => f.snapshot.nodes.some((node: any) => node.metadata.generationTask?.id === "r60-1"));
            round75Unmount(f.h); const restored = f.mount(), node = restored.nodesRef.current.find((node) => node.id !== "config")!;
            for (let i = 0; i < 3; i++) f.events.window.dispatchEvent(new f.events.CustomEvent("fcwx:canvas-task-handoff", { detail: { projectId: f.id, nodeId: node.id, operationId: node.metadata.generationOperationId } }));
            await new Promise((resolve) => setTimeout(resolve, 20)); expect(f.gets).toBe(1); expect(f.lookups).toBe(0);
            f.readGate.resolve(); await round71Wait(() => restored.nodesRef.current.some((node) => node.metadata.storageKey === "result-1"));
            expect(f.maxActiveGets).toBe(1); expect(f.cancels).toBe(0); expect(f.h.posted).toHaveLength(1);
        } finally { await f.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const changed of ["operation", "job", "deleted"]) {
    test(`76-P2-2 ${kind}/${changed}接管页面已换目标：旧查号不得覆盖或误取消`, async () => {
        const f = round76Flow(kind, changed);
        try {
            await round71Wait(() => f.h.posted.length === 1); round75Unmount(f.h); f.receipt.resolve(); await round71Wait(() => f.lookups === 1);
            const restored = f.mount();
            restored.nodesRef.current = restored.nodesRef.current.flatMap((node) => {
                if (node.id === "config") return [node];
                if (changed === "deleted") return [];
                return [{ ...node, metadata: { ...node.metadata, ...(changed === "operation" ? { generationOperationId: "new-operation" } : { generationTask: { id: "new-job", kind, provider: "job", phase: "waiting", model: "new", createdAt: 1 } }) } } as any];
            });
            const before = structuredClone(restored.nodesRef.current); f.setLookup("running"); f.lookup.resolve(); await round71Wait(() => f.finished);
            await new Promise((resolve) => setTimeout(resolve, 20)); expect(restored.nodesRef.current).toEqual(before);
            expect(f.lookups).toBe(1); expect(f.gets).toBe(0); expect(f.cancels).toBe(0); expect(f.h.posted).toHaveLength(1);
        } finally { await f.cleanup(); }
    });
}

async function round77Stop(f: ReturnType<typeof round76Flow>, h: ReturnType<typeof round63Canvas>, confirm = true) {
    const dialog = round66Confirm(h), output = h.nodesRef.current.find((node) => node.id !== "config")!;
    const job = { ...f.h.jobs.get("r60-1")!, status: "running", platformCharged: true } as GenerationJobView;
    h.jobs.set(output.metadata.generationTask?.id || f.submitId, job);
    h.api.confirmStopGeneration(h === f.h ? "config" : output.id); await round71Wait(() => dialog.dialogs.length === 1); dialog.dialogs[0].resolve(confirm);
    if (confirm) await round71Wait(() => f.snapshot.nodes.some((node: any) => node.metadata.generationCancellationPending));
    else await new Promise((resolve) => setTimeout(resolve, 0));
}

for (const kind of ["image", "video", "audio"] as const) for (const order of ["old-first", "new-first", "together"]) {
    test(`77-P2-1 ${kind}/${order}查号中再次离页返回：只有当前实例补取消一次`, async () => {
        const f = round76Flow(kind, "r77-repeat-" + order), gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()], cancel = Promise.withResolvers<void>();
        let called = 0, active = 0, maxActive = 0;
        try {
            await round71Wait(() => f.h.posted.length === 1); await round77Stop(f, f.h); round75Unmount(f.h);
            f.receipt.resolve(); await round71Wait(() => f.finished);
            f.setLookupHandler(async () => { await gates[called++].promise; return { ...f.h.jobs.get("r60-1")!, status: "running" }; });
            f.setCancelHandler(async () => { active++; maxActive = Math.max(maxActive, active); await cancel.promise; active--; return { ...f.h.jobs.get("r60-1")!, status: "cancelled", storageKeys: [] }; });
            f.mount(); await round71Wait(() => f.lookups === 1); await f.leave(); const restored = f.mount(); await round71Wait(() => f.lookups === 2);
            if (order === "old-first") { gates[0].resolve(); await new Promise((resolve) => setTimeout(resolve, 20)); expect(f.cancels).toBe(0); gates[1].resolve(); }
            else if (order === "new-first") { gates[1].resolve(); await round71Wait(() => f.cancels === 1); gates[0].resolve(); }
            else gates.forEach((gate) => gate.resolve());
            await round71Wait(() => f.cancels > 0);
            const target = restored.nodesRef.current.find((node) => node.id !== "config")!;
            const owner = { nodeId: target.id, operationId: target.metadata.generationOperationId, task: target.metadata.generationTask };
            restored.api.settleCanceledCanvasTask(owner); restored.api.settleCanceledCanvasTask(owner);
            await new Promise((resolve) => setTimeout(resolve, 20)); expect(f.cancels).toBe(1); expect(maxActive).toBe(1);
            cancel.resolve(); await round71Wait(() => restored.nodesRef.current.every((node) => !node.metadata.generationCancellationPending));
            // 等待真实保存 effect 的 PUT，而非只等待内存终态；flush 不会触发尚未执行的 React effect。
            await round71Wait(() => f.snapshot.nodes.some((node: any) => node.id !== "config" && node.metadata.status === "idle" && node.metadata.generationCancellationPending === false));
            await flushCanvasProjectSaves(f.id); expect(f.h.posted).toHaveLength(1); expect(f.gets).toBe(0);
            expect(f.snapshot.nodes.find((node: any) => node.id !== "config").metadata).toMatchObject({ status: "idle", generationSubmissionPending: false, generationCancellationPending: false });
        } finally { gates.forEach((gate) => gate.resolve()); cancel.resolve(); await f.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const order of ["get-first", "cancel-first"]) for (const status of ["cancelled", "succeeded", "failed"] as const) {
    test(`77-P2-2 ${kind}/${order}/${status}跨页停止：按结构化终态保存，响应顺序不影响结果`, async () => {
        const f = round76Flow(kind, "r77-terminal-" + order), cancel = Promise.withResolvers<void>();
        try {
            await round71Wait(() => f.h.posted.length === 1); f.waitForOriginal(); f.receipt.resolve(); await round71Wait(() => f.gets === 1);
            await round71Wait(() => f.snapshot.nodes.some((node: any) => node.metadata.generationTask?.id === "r60-1"));
            round75Unmount(f.h); const restored = f.mount();
            const errorMessage = status === "cancelled" ? "termination #17" : status === "failed" ? "已取消，点数不予退回" : undefined;
            f.setCancelHandler(async () => { await cancel.promise; return { ...f.h.jobs.get("r60-1")!, status, errorMessage, ...(status === "succeeded" ? {} : { storageKeys: [] }) }; });
            await round77Stop(f, restored); await round71Wait(() => f.cancels === 1); f.setTerminal(status, errorMessage);
            if (order === "get-first") { f.readGate.resolve(); await round71Wait(() => f.finished); cancel.resolve(); }
            else { cancel.resolve(); await round71Wait(() => restored.nodesRef.current.every((node) => !node.metadata.generationCancellationPending)); f.readGate.resolve(); }
            await round71Wait(() => f.finished); await new Promise((resolve) => setTimeout(resolve, 20)); await flushCanvasProjectSaves(f.id);
            const md = f.snapshot.nodes.find((node: any) => node.id !== "config").metadata;
            expect(md.status).toBe(status === "cancelled" ? "idle" : status === "succeeded" ? "success" : "error");
            expect(md.errorDetails).toBe(status === "failed" ? errorMessage : undefined); expect(md.generationTask).toBeUndefined(); expect(md.generationCancellationPending).toBe(false);
            if (status === "succeeded") expect(md.storageKey).toBe("result-1");
            expect(f.gets).toBe(1); expect(f.cancels).toBe(1); expect(f.h.posted).toHaveLength(1);
            await f.leave(); const refreshed = f.mount(true); await new Promise((resolve) => setTimeout(resolve, 20));
            expect(refreshed.nodesRef.current.find((node) => node.id !== "config")?.metadata.status).toBe(md.status);
            expect(f.gets).toBe(1); expect(f.cancels).toBe(1);
        } finally { cancel.resolve(); await f.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) {
    test(`77-P2-1 ${kind}取消真实网络失败后：仍可退避重试，且无并发`, async () => {
        const f = round76Flow(kind, "r77-retry"), firstCancel = Promise.withResolvers<void>(); let active = 0, maxActive = 0;
        try {
            await round71Wait(() => f.h.posted.length === 1); await round77Stop(f, f.h); round75Unmount(f.h); f.receipt.resolve(); await round71Wait(() => f.finished);
            f.lookup.resolve(); f.setTerminal("running");
            f.setCancelHandler(async () => {
                active++; maxActive = Math.max(maxActive, active);
                if (f.cancels === 1) { await firstCancel.promise; active--; throw new Error("test cancel network failure"); }
                active--; return { ...f.h.jobs.get("r60-1")!, status: "cancelled", storageKeys: [] };
            });
            const restored = f.mount(); await round71Wait(() => f.cancels === 1);
            const target = restored.nodesRef.current.find((node) => node.id !== "config")!;
            restored.api.settleCanceledCanvasTask({ nodeId: target.id, operationId: target.metadata.generationOperationId, task: target.metadata.generationTask });
            expect(f.cancels).toBe(1); firstCancel.resolve(); await round71Wait(() => f.cancels === 2);
            await round71Wait(() => restored.nodesRef.current.every((node) => !node.metadata.generationCancellationPending));
            expect(maxActive).toBe(1); expect(f.h.posted).toHaveLength(1);
            expect(restored.nodesRef.current.find((node) => node.id !== "config")?.metadata.status).toBe("idle");
        } finally { firstCancel.resolve(); await f.cleanup(); }
    });

    test(`77-P2-1 ${kind}点继续后连续返回：原请求交付，始终零取消`, async () => {
        const f = round76Flow(kind, "r77-continue");
        try {
            await round71Wait(() => f.h.posted.length === 1); await round77Stop(f, f.h, false); f.waitForOriginal(); round75Unmount(f.h);
            f.mount(); await f.leave(); const restored = f.mount(); f.receipt.resolve(); await round71Wait(() => f.gets === 1); f.readGate.resolve();
            await round71Wait(() => restored.nodesRef.current.some((node) => node.metadata.storageKey === "result-1"));
            expect(f.cancels).toBe(0); expect(f.h.posted).toHaveLength(1); expect(f.gets).toBe(1);
        } finally { await f.cleanup(); }
    });

    test(`77-P2-2 ${kind}没有主动停止：服务端cancelled仍保留错误，不按终态一概当手动取消`, async () => {
        const f = round76Flow(kind, "r77-no-intent");
        try {
            await round71Wait(() => f.h.posted.length === 1); f.waitForOriginal(); f.receipt.resolve(); await round71Wait(() => f.gets === 1);
            await round71Wait(() => f.snapshot.nodes.some((node: any) => node.metadata.generationTask)); round75Unmount(f.h); const restored = f.mount();
            f.setTerminal("cancelled", "server policy stop"); f.readGate.resolve(); await round71Wait(() => f.finished);
            await round71Wait(() => restored.nodesRef.current.some((node) => node.metadata.status === "error"));
            expect(restored.nodesRef.current.find((node) => node.id !== "config")?.metadata.errorDetails).toBe("server policy stop"); expect(f.cancels).toBe(0);
        } finally { await f.cleanup(); }
    });

    test(`77-P2-2 ${kind}新页面暂停已清旧交接：仍按当前同任务的取消归属收尾`, async () => {
        const f = round76Flow(kind, "r77-current-cancel"), cancel = Promise.withResolvers<void>();
        try {
            await round71Wait(() => f.h.posted.length === 1); f.waitForOriginal(); f.receipt.resolve(); await round71Wait(() => f.gets === 1);
            await round71Wait(() => f.snapshot.nodes.some((node: any) => node.metadata.generationTask)); round75Unmount(f.h); const restored = f.mount();
            const target = restored.nodesRef.current.find((node) => node.id !== "config")!;
            restored.api.finishCanvasTask({ nodeId: target.id, operationId: target.metadata.generationOperationId, task: target.metadata.generationTask }, { kind: "paused" });
            f.setCancelHandler(async () => { await cancel.promise; return { ...f.h.jobs.get("r60-1")!, status: "cancelled" }; });
            await round77Stop(f, restored); await round71Wait(() => f.cancels === 1); f.setTerminal("cancelled", "termination #17");
            f.readGate.resolve(); await round71Wait(() => f.finished); cancel.resolve();
            await round71Wait(() => restored.nodesRef.current.every((node) => !node.metadata.generationCancellationPending));
            expect(restored.nodesRef.current.find((node) => node.id !== "config")?.metadata.status).toBe("idle"); expect(f.cancels).toBe(1);
        } finally { cancel.resolve(); await f.cleanup(); }
    });

    for (const replacement of ["operation", "job"]) test(`77-P2-2 ${kind}/${replacement}新目标已接管：旧GET与取消回执不覆盖新任务`, async () => {
        const f = round76Flow(kind, "r77-replaced-" + replacement), cancel = Promise.withResolvers<void>();
        try {
            await round71Wait(() => f.h.posted.length === 1); f.waitForOriginal(); f.receipt.resolve(); await round71Wait(() => f.gets === 1);
            await round71Wait(() => f.snapshot.nodes.some((node: any) => node.metadata.generationTask)); round75Unmount(f.h); const restored = f.mount();
            f.setCancelHandler(async () => { await cancel.promise; return { ...f.h.jobs.get("r60-1")!, status: "cancelled" }; });
            await round77Stop(f, restored); await round71Wait(() => f.cancels === 1);
            (restored.env.setNodes as Function)((nodes: CanvasNodeData[]) => nodes.map((node) => node.id === "config" ? node : { ...node, metadata: { ...node.metadata, status: "loading", generationOperationId: replacement === "operation" ? "new-operation" : node.metadata?.generationOperationId, generationCancellationPending: false, generationTask: { ...node.metadata?.generationTask, id: "new-job" } } }));
            const target = restored.nodesRef.current.find((node) => node.id !== "config")!;
            const key = `${f.id}:${target.id}:${target.metadata.generationOperationId}`;
            f.shared.handoffs.set(key, { owner: { nodeId: target.id, operationId: target.metadata.generationOperationId, task: target.metadata.generationTask }, cancellationPending: false });
            const before = structuredClone(restored.nodesRef.current); f.setTerminal("cancelled", "old task stopped"); f.readGate.resolve(); await round71Wait(() => f.finished); cancel.resolve();
            await new Promise((resolve) => setTimeout(resolve, 20)); await flushCanvasProjectSaves(f.id);
            expect(restored.nodesRef.current).toEqual(before); expect(f.shared.handoffs.get(key)?.owner.task.id).toBe("new-job");
            expect(f.cancels).toBe(1); expect(f.gets).toBe(1); expect(f.h.posted).toHaveLength(1);
        } finally { cancel.resolve(); await f.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const order of ["get-first", "cancel-first"]) for (const status of ["cancelled", "succeeded", "failed"] as const) {
    test(`78-P2-1 ${kind}/${order}/${status}恢复轮询后再次返回并停止：同终态保存一致`, async () => {
        const f = round76Flow(kind, "r78-poll-" + order + status), cancel = Promise.withResolvers<void>();
        try {
            await round71Wait(() => f.h.posted.length === 1); round75Unmount(f.h); f.lookup.resolve(); f.receipt.resolve(); await round71Wait(() => f.finished);
            f.blockTaskReads(); f.mount(); await round71Wait(() => f.gets === 1);
            await round71Wait(() => f.snapshot.nodes.some((node: any) => node.metadata.generationTask?.id === "r60-1"));
            await f.leave(); const restored = f.mount();
            const errorMessage = status === "cancelled" ? "termination #18" : status === "failed" ? "已取消，点数不予退回" : undefined;
            f.setCancelHandler(async () => { await cancel.promise; return { ...f.h.jobs.get("r60-1")!, status, errorMessage, ...(status === "succeeded" ? {} : { storageKeys: [] }) }; });
            await round77Stop(f, restored); await round71Wait(() => f.cancels === 1); f.setTerminal(status, errorMessage);
            if (order === "get-first") { f.readGate.resolve(); await round71Wait(() => restored.nodesRef.current.some((node) => node.id !== "config" && !node.metadata.generationTask)); cancel.resolve(); }
            else { cancel.resolve(); await round71Wait(() => restored.nodesRef.current.every((node) => !node.metadata.generationCancellationPending)); f.readGate.resolve(); }
            await new Promise((resolve) => setTimeout(resolve, 20)); await flushCanvasProjectSaves(f.id);
            const md = f.snapshot.nodes.find((node: any) => node.id !== "config").metadata;
            const expected = status === "cancelled" ? "idle" : status === "succeeded" ? "success" : "error";
            expect(md.status).toBe(expected); expect(md.errorDetails).toBe(status === "failed" ? errorMessage : undefined); expect(md.generationTask).toBeUndefined(); expect(md.generationCancellationPending).toBe(false);
            if (status === "succeeded") expect(md.storageKey).toBe("result-1");
            await f.leave(); const refreshed = f.mount(true); await new Promise((resolve) => setTimeout(resolve, 20));
            expect(refreshed.nodesRef.current.find((node) => node.id !== "config")?.metadata.status).toBe(expected);
            expect(f.h.posted).toHaveLength(1); expect(f.gets).toBe(1); expect(f.cancels).toBe(1);
        } finally { cancel.resolve(); await f.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const away of [false, true]) {
    test(`78-P3-1 ${kind}/away=${away}丢回执查到cancelled但未主动停止：保留原错误`, async () => {
        const f = round76Flow(kind, "r78-lookup-" + away);
        try {
            await round71Wait(() => f.h.posted.length === 1);
            if (away) round75Unmount(f.h);
            f.setLookupHandler(async () => ({ ...f.h.jobs.get("r60-1")!, status: "cancelled", errorMessage: "已取消，点数不予退回", storageKeys: [] }));
            f.receipt.resolve(); await round71Wait(() => f.finished); const restored = away ? f.mount() : f.h;
            await round71Wait(() => f.snapshot.nodes.some((node: any) => node.id !== "config" && ["idle", "error"].includes(node.metadata.status)));
            await flushCanvasProjectSaves(f.id);
            const md = f.snapshot.nodes.find((node: any) => node.id !== "config").metadata;
            expect(md.status).toBe("error"); expect(md.errorDetails).toBe("已取消，点数不予退回"); expect(md.generationTask).toBeUndefined(); expect(md.generationCancellationPending).toBe(false);
            expect(restored.nodesRef.current.find((node) => node.id !== "config")?.metadata.status).toBe("error");
            expect(f.h.posted).toHaveLength(1); expect(f.lookups).toBe(1); expect(f.gets).toBe(0); expect(f.cancels).toBe(0);
            if (away) { await f.leave(); const refreshed = f.mount(true); await new Promise((resolve) => setTimeout(resolve, 20)); expect(refreshed.nodesRef.current.find((node) => node.id !== "config")?.metadata.errorDetails).toBe(md.errorDetails); expect(f.cancels).toBe(0); }
        } finally { await f.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const route of ["create-wait", "recovered-poll"]) {
    test(`78-P3-1 ${kind}/${route}未确认停止的cancelled：与提交号核对保留同一错误`, async () => {
        const f = round76Flow(kind, "r78-no-intent-" + route);
        try {
            await round71Wait(() => f.h.posted.length === 1);
            let restored: ReturnType<typeof round63Canvas>;
            if (route === "create-wait") {
                f.waitForOriginal(); f.receipt.resolve(); await round71Wait(() => f.gets === 1);
                await round71Wait(() => f.snapshot.nodes.some((node: any) => node.metadata.generationTask)); round75Unmount(f.h); restored = f.mount();
            } else {
                round75Unmount(f.h); f.lookup.resolve(); f.receipt.resolve(); await round71Wait(() => f.finished);
                f.blockTaskReads(); restored = f.mount(); await round71Wait(() => f.gets === 1);
            }
            f.setTerminal("cancelled", "已取消，点数不予退回"); f.readGate.resolve();
            await round71Wait(() => restored.nodesRef.current.some((node) => node.id !== "config" && node.metadata.status === "error"));
            await round71Wait(() => f.snapshot.nodes.some((node: any) => node.id !== "config" && node.metadata.status === "error")); await flushCanvasProjectSaves(f.id);
            const md = f.snapshot.nodes.find((node: any) => node.id !== "config").metadata;
            expect(md.errorDetails).toBe("已取消，点数不予退回"); expect(md.generationTask).toBeUndefined(); expect(md.generationCancellationPending).toBe(false);
            expect(f.cancels).toBe(0); expect(f.h.posted).toHaveLength(1); expect(f.gets).toBe(1);
            await f.leave(); const refreshed = f.mount(true); await new Promise((resolve) => setTimeout(resolve, 20));
            expect(refreshed.nodesRef.current.find((node) => node.id !== "config")?.metadata.errorDetails).toBe(md.errorDetails); expect(f.cancels).toBe(0);
        } finally { await f.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const away of [false, true]) for (const status of ["cancelled", "succeeded", "failed"] as const) {
    test(`78-P3-1 ${kind}/away=${away}/${status}查号中才确认停止：按最新意图与实际终态保存`, async () => {
        const f = round76Flow(kind, "r78-late-intent-" + away + status), lookup = Promise.withResolvers<void>(), cancel = Promise.withResolvers<void>();
        try {
            await round71Wait(() => f.h.posted.length === 1);
            const errorMessage = status === "cancelled" ? "termination #18" : status === "failed" ? "已取消，点数不予退回" : undefined;
            const terminal = { ...f.h.jobs.get("r60-1")!, status, errorMessage, ...(status === "succeeded" ? {} : { storageKeys: [] }) };
            f.setLookupHandler(async () => { await lookup.promise; return terminal; });
            f.setCancelHandler(async () => { await cancel.promise; return terminal; });
            f.receipt.resolve(); await round71Wait(() => f.lookups === 1); await round77Stop(f, f.h);
            let restored = f.h;
            if (away) { round75Unmount(f.h); restored = f.mount(); }
            lookup.resolve(); await round71Wait(() => f.finished); cancel.resolve();
            const expected = status === "cancelled" ? "idle" : status === "succeeded" ? "success" : "error";
            await round71Wait(() => f.snapshot.nodes.some((node: any) => node.id !== "config" && node.metadata.status === expected && !node.metadata.generationTask)); await flushCanvasProjectSaves(f.id);
            const md = f.snapshot.nodes.find((node: any) => node.id !== "config").metadata;
            expect(md.errorDetails).toBe(status === "failed" ? errorMessage : undefined); expect(md.generationCancellationPending).toBe(false);
            expect(restored.nodesRef.current.find((node) => node.id !== "config")?.metadata.status).toBe(expected);
            if (status === "succeeded") expect(md.storageKey).toBe("result-1");
            expect(f.h.posted).toHaveLength(1); expect(f.lookups).toBe(1); expect(f.cancels).toBe(1); expect(f.gets).toBe(0);
        } finally { lookup.resolve(); cancel.resolve(); await f.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const replacement of ["operation", "job"]) {
    test(`78-P2-1 ${kind}/${replacement}旧恢复GET到达前已换目标：不覆盖新节点或交接`, async () => {
        const f = round76Flow(kind, "r78-replaced-" + replacement), cancel = Promise.withResolvers<void>();
        try {
            await round71Wait(() => f.h.posted.length === 1); round75Unmount(f.h); f.lookup.resolve(); f.receipt.resolve(); await round71Wait(() => f.finished);
            f.blockTaskReads(); f.mount(); await round71Wait(() => f.gets === 1);
            await round71Wait(() => f.snapshot.nodes.some((node: any) => node.metadata.generationTask)); await f.leave(); const restored = f.mount();
            f.setCancelHandler(async () => { await cancel.promise; return { ...f.h.jobs.get("r60-1")!, status: "cancelled" }; });
            await round77Stop(f, restored); await round71Wait(() => f.cancels === 1);
            (restored.env.setNodes as Function)((nodes: CanvasNodeData[]) => nodes.map((node) => node.id === "config" ? node : { ...node, metadata: { ...node.metadata, status: "loading", generationOperationId: replacement === "operation" ? "new-operation" : node.metadata?.generationOperationId, generationCancellationPending: false, generationTask: { ...node.metadata?.generationTask, id: "new-job" } } }));
            const target = restored.nodesRef.current.find((node) => node.id !== "config")!, key = `${f.id}:${target.id}:${target.metadata.generationOperationId}`;
            f.shared.handoffs.set(key, { owner: { nodeId: target.id, operationId: target.metadata.generationOperationId, task: target.metadata.generationTask }, cancellationPending: false });
            const before = structuredClone(restored.nodesRef.current); f.setTerminal("cancelled", "old result"); f.readGate.resolve(); await new Promise((resolve) => setTimeout(resolve, 20)); cancel.resolve();
            await new Promise((resolve) => setTimeout(resolve, 20)); await flushCanvasProjectSaves(f.id);
            expect(restored.nodesRef.current).toEqual(before); expect(f.shared.handoffs.get(key)?.owner.task.id).toBe("new-job");
            expect(f.h.posted).toHaveLength(1); expect(f.gets).toBe(1); expect(f.cancels).toBe(1);
        } finally { cancel.resolve(); await f.cleanup(); }
    });
}

function round81View(surface: "create" | "config" | "prompt", config: any, protocol: any) {
    const page = fs.readFileSync(surface === "create" ? CREATE_PAGE : new URL("../src/components/canvas/canvas-" + (surface === "config" ? "config-node-panel" : "node-prompt-panel") + ".tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    const declarations = sliceBetween(page, "    const videoPricingPending =", surface === "create" ? "    const isMiniMaxVideo =" : "    const isMidjourneyIIImage =");
    const env: Record<string, any> = { mode: "image", model: config.model, videoModel: config.model, config, imageProtocol: protocol, videoProtocol: {}, isUserModelValue,
        modelProtocolPendingText, loadUserModelProtocol, userModelIdOf, useMemo: (fn: Function) => fn(),
        isMidjourneyIIImage: false, isNativeMidjourneyImage: false, activeUserModel: {}, mjSpeed: "relax", mjFastMultiplier: 2,
        estimatedCost: estimateUserModelCost({ creditCost: 1, priceTiers: { "2K|high": 4 } } as any, { capability: "image", apiFormat: protocol.apiFormat, resolution: "auto", size: "16:9", quality: "high" }),
        // The VM renders an extracted JSX fragment, so the CSS module loader is absent.
        composerStyles: { action: "composer-action" },
        estimatedCostDetail: "test", theme: { node: {} }, Button: "button", Tooltip: "tooltip", LoaderCircle: "loader", ArrowUp: "arrow", Play: "play", Square: "square",
        node: { id: "n", metadata: {} }, prompt: "test", isRunning: false, isBatchOutputRunning: false, canGenerate: true, canGenerateWithConnectedInput: true, activePicker: { loaded: true }, modelPicker: { loaded: true },
        submitFeedback: null, submissionState: null, isOnline: true, hasUnresolvedSubmission: false, submit() {}, onGenerate() {}, onStop() {}, t: (text: string) => text,
    };
    let fragment: string;
    if (surface === "config") {
        fragment = sliceBetween(page, "    const fastSuffix =", "    // 普通用户");
        const begin = page.indexOf("<Button\n"), end = page.indexOf("</Button>", begin) + "</Button>".length;
        const retry = page.slice(page.indexOf("{pricingPending &&"), page.indexOf(" : null}", page.indexOf("{pricingPending &&")) + " : null}".length);
        fragment += "\nconst tree=(<div>" + page.slice(begin, end) + retry + "</div>);";
    } else {
        const start = page.indexOf("{pricingPending ? (");
        // 价格与主按钮的实际 JSX；外层布局不属于测试目标。
        const costEnd = surface === "create" ? page.indexOf("\n                                    <button\n                                        type=\"button\"\n                                        onClick=", start) : page.indexOf("\n                </div>\n                <Button", start);
        const buttonStart = surface === "create" ? costEnd : page.indexOf("<Button\n", costEnd);
        const buttonEnd = page.indexOf(surface === "create" ? "</button>" : "</Button>", buttonStart) + (surface === "create" ? "</button>" : "</Button>").length;
        if (start < 0 || costEnd < 0) throw new Error("价格 JSX 标记不存在");
        fragment = "const tree=(<div>" + page.slice(start, costEnd) + page.slice(buttonStart, buttonEnd) + "</div>);";
    }
    const tree = runInSandbox<any>(declarations + fragment, env, "tree"), elements: any[] = [];
    const visit = (value: any): string => Array.isArray(value) ? value.map(visit).join("") : React.isValidElement(value) ? (elements.push(value), visit((value.props as any).children)) : typeof value === "string" || typeof value === "number" ? String(value) : "";
    const text = visit(tree);
    return { text, main: elements.find((element) => "aria-busy" in element.props), retry: elements.find((element) => element.type === "button" && !("aria-busy" in element.props)) };
}

/** 执行子面板真实配置构造与协议 effect（缓存/请求仍用正式模块）。 */
function round83MountImagePanel(h: ReturnType<typeof round63Canvas>, node: CanvasNodeData) {
    const panel = fs.readFileSync(new URL("../src/components/canvas/canvas-node-prompt-panel.tsx", import.meta.url), "utf8");
    const hook = fs.readFileSync(new URL("../src/hooks/use-model-protocol.ts", import.meta.url), "utf8");
    const config = runInSandbox<Function>(sliceBetween(panel, "function buildNodeConfig(", "function videoConfigPatch("), { defaultConfig, resolveModelForCapability }, "buildNodeConfig")(h.config, node, "image");
    const cleanups: Function[] = [];
    runInSandbox<Function>(sliceBetween(hook, "export function useModelProtocol(", "/** 未就绪").replace("export ", ""), {
        useConfigStore: (select: Function) => select({ config: h.config }), useState: () => [0, () => {}],
        useUserModelStore: (select: Function) => select(useUserModelStore.getState()),
        useEffect: (fn: Function) => cleanups.push(fn()), listeners: new Set(), isUserModelValue, userModelIdOf, loadUserModelProtocol, readModelProtocol,
    }, "useModelProtocol")(config.model);
    return () => cleanups.forEach((cleanup) => cleanup());
}

for (const ready of [false, true]) for (const order of ["panel-first", "upload-first"] as const) test(`83-P1-1 画布首次蒙版 ready=${ready}/${order}：确认前无占位无上传，确认后复用候选`, async () => {
    const id = `r83-mask-${ready}-${order}`, h = round63Canvas(id), selected = "um:" + id + "-cold-image";
    h.config.imageModel = h.config.model = selected;
    Object.assign(h.config, { resolution: "auto", size: "16:9", quality: "high" });
    h.config.channels[0].referenceImageRequestFormat = "form-data";
    const source = { ...h.referenceNode("source-key"), position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { ...h.referenceNode("source-key").metadata, model: selected, size: "16:9", resolution: "auto", quality: "high" } } as any;
    h.nodesRef.current = [source];
    const model = { id: userModelIdOf(selected), name: "price", capabilities: ["image"], creditCost: 1, billingMode: "per_call", priceTiers: { "2K|high": 4 } };
    useUserModelStore.setState({ loaded: true, groups: [{ id: "g", name: "g", models: [model] }] as any });
    const candidates = [{ channelId: "c-image", modelId: "c-image::pic", modelName: "pic", apiFormat: "openai" }];
    const base = globalThis.fetch, upload = Promise.withResolvers<void>(); let queries = 0, uploads = 0, closed = 0;
    globalThis.fetch = (async (url, options) => {
        if (String(url).includes(`/user-models/${model.id}/candidates`)) {
            queries++;
            return !ready && queries === 1 ? new Response("retry", { status: 503 }) : Response.json({ code: 0, data: { candidates } });
        }
        return base(url, options);
    }) as typeof fetch;
    Object.assign(h.env, { resolveUserModelCandidates, buildImageGenerationMetadata, requestImageJob,
        setMaskEditNodeId: () => { closed++; },
        uploadImage: async () => { uploads++; await upload.promise; return { storageKey: "mask-key", bytes: 3 }; },
    });
    let running: Promise<void> | undefined, unmount = () => {};
    try {
        const dispose = round83MountImagePanel(h, source); await loadUserModelProtocol(model.id); dispose();
        expect(readModelProtocol(selected, h.config.channels).status).toBe(ready ? "ready" : "error");
        running = h.api.maskEditImageNode(source, edit);
        if (!ready) {
            await running;
            expect(h.posted).toHaveLength(0); expect(h.nodesRef.current).toEqual([source]);
            expect(closed).toBe(0); expect(uploads).toBe(0);
            expect(readModelProtocol(selected, h.config.channels).apiFormat).toBe("openai");
            running = h.api.maskEditImageNode(source, edit);
        }
        await waitFor(() => uploads === 1);
        expect(h.posted).toHaveLength(0); expect(h.nodesRef.current).toHaveLength(2);
        const child = h.nodesRef.current.find((node) => node.id !== source.id)!;
        if (order === "panel-first") unmount = round83MountImagePanel(h, child);
        upload.resolve(); await running;
        if (order === "upload-first") unmount = round83MountImagePanel(h, h.nodesRef.current.find((node) => node.id !== source.id)!);
        expect(h.posted).toHaveLength(1); expect(closed).toBe(1); expect(queries).toBe(ready ? 2 : 3);
        expect(h.posted[0].body).toMatchObject({ size: "1824x1024", quality: "high" });
        expect(h.posted[0].body.prompt).toContain(edit.prompt);
        expect(Buffer.from(await h.posted[0].body["image[]"].arrayBuffer())).toEqual(h.picture("source-key"));
        expect(Buffer.from(await h.posted[0].body.mask.arrayBuffer())).toEqual(h.picture("mask-key"));
        expect(h.errors).toEqual([]);
    } finally { upload.resolve(); await running; unmount(); h.cleanup(); }
});

for (const action of ["close", "unmount", "delete"] as const) test(`83-P1-1 蒙版预检连点和${action}：迟到候选不创建子节点或上传`, async () => {
    const h = round63Canvas("r83-mask-stop-" + action), source = { ...h.referenceNode("source-key"), position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { ...h.referenceNode("source-key").metadata, model: h.config.imageModel } } as any;
    h.nodesRef.current = [source];
    const gate = Promise.withResolvers<void>(); let queries = 0, uploads = 0;
    h.env.resolveUserModelCandidates = async () => { queries++; await gate.promise; return [{ channelId: "c-image", modelId: "c-image::pic", modelName: "pic", apiFormat: "openai" }]; };
    h.env.uploadImage = async () => { uploads++; throw new Error("停止后不能上传"); };
    const first = h.api.maskEditImageNode(source, edit), second = h.api.maskEditImageNode(source, edit);
    try {
        expect(queries).toBe(1);
        if (action === "close") {
            const jsx = fs.readFileSync(CANVAS_PAGE, "utf8").match(/<CanvasNodeMaskEditDialog dataUrl=\{maskEditNode.metadata.content\}[\s\S]*?\/>/)![0];
            const dialog = runInSandbox<any>("const dialog = " + jsx, { ...h.env, maskEditNode: source, CanvasNodeMaskEditDialog: () => null, maskEditImageNode: h.api.maskEditImageNode }, "dialog");
            dialog.props.onClose();
        } else if (action === "unmount") (h.env.canvasUnmountedRef as any).current = true;
        else h.nodesRef.current = [];
        gate.resolve(); await Promise.all([first, second]);
        expect(h.posted).toHaveLength(0); expect(uploads).toBe(0);
        expect(h.nodesRef.current).toHaveLength(action === "delete" ? 0 : 1);
        expect((h.env.mjActionLocksRef as any).current.size).toBe(0);
    } finally { gate.resolve(); await Promise.all([first, second]); h.cleanup(); }
});

for (const surface of ["create", "canvas", "group", "quick-retry", "canvas-retry"] as const) for (const from of ["openai", "gemini"] as const) for (const state of ["ready", "failure", "stale"] as const) {
    test(`83-P2-1 ${surface}/${from}/${state}同一渠道ID变协议：同步前零POST，通过后URL与候选一致`, async () => {
        const id = `r83-catalog-${surface}-${from}-${state}`, h = round63Canvas(id), oldStore = useConfigStore.getState().config;
        const to = from === "openai" ? "gemini" : "openai";
        h.config.channels[0].apiFormat = from;
        Object.assign(h.config, { resolution: "auto", size: "16:9", quality: "high" });
        const candidates = [{ channelId: "c-image", modelId: "c-image::pic", modelName: "pic", apiFormat: to }];
        updateUserModelProtocol(id + "-image", [{ ...candidates[0], apiFormat: from }]);
        const fresh = structuredClone(h.config.channels); fresh[0].apiFormat = to;
        const image = h.configNode("image", { groupId: "g", size: "16:9", resolution: "auto", quality: "high" });
        const audio = { ...h.configNode("audio", { groupId: "g" }), id: "audio" }, group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any;
        h.nodesRef.current = surface === "group" ? [group, image, audio] : [image];
        const q = createHarness(); q.setLog([]); q.setCandidateFormat(from);
        if (surface === "quick-retry") q.setLog([{ id: "retry", status: "failed", error: "old failure", retryContext: { kind: "image", prompt: "original", references: [] } }]);
        if (surface === "canvas-retry") h.nodesRef.current = [{ ...image, type: CanvasNodeType.Image, metadata: { model: h.config.imageModel, status: "error", prompt: "original", size: "16:9", resolution: "auto", quality: "high" } }];
        Object.assign(q.env, { effectiveConfig: h.config, count: 1, requestImageJob, synchronizeImageCandidateChannels, resolveUserModelCandidates: async () => candidates });
        Object.assign(h.env, { requestImageJob, requestAudioJob, resolveUserModelCandidates: async (id: string, options: any) => options?.capability === "audio" ? resolveUserModelCandidates(id, options) : candidates });
        const base = globalThis.fetch, gate = Promise.withResolvers<void>(); let catalogs = 0, recovered = false;
        globalThis.fetch = (async (url, options) => {
            if (String(url) === "/api/shared-config") {
                catalogs++; await gate.promise;
                if (!recovered && state === "failure") return Response.json({ code: 503 }, { status: 503 });
                return Response.json({ code: 0, data: { config: { channels: !recovered && state === "stale" ? h.config.channels : fresh, resolution: "4K", count: "15" } } });
            }
            return base(url, options);
        }) as typeof fetch;
        const invoke = () => surface === "create" ? q.api.generate("original") : surface === "quick-retry" ? q.api.retryImageItem("log", "retry") : surface === "canvas-retry" ? h.api.handleRetryNode(h.nodesRef.current[0]) : surface === "group" ? h.api.runGroup(group) : h.api.handleGenerateNode(image.id, "image", "original");
        let running: Promise<void> | undefined;
        try {
            await invoke(); expect(h.posted).toHaveLength(0);
            expect(readModelProtocol(h.config.imageModel, h.config.channels).apiFormat).toBe(to);
            q.env.imageProtocol = readModelProtocol(h.config.imageModel, h.config.channels);
            running = invoke(); await waitFor(() => catalogs === 1);
            expect(h.posted).toHaveLength(0); expect(h.successes).toEqual([]);
            gate.resolve(); await running;
            if (state !== "ready") {
                expect(h.posted).toHaveLength(0); expect(h.successes).toEqual([]);
                recovered = true; await invoke();
            }
            expect(h.posted.filter((post) => post.kind === "image")).toHaveLength(1);
            expect(h.posted.filter((post) => post.kind === "audio")).toHaveLength(surface === "group" ? 1 : 0);
            const actual = h.posted.find((post) => post.kind === "image")!;
            expect(actual.um).toBe(id + "-image");
            expect(new URL(actual.targetUrl!).pathname).toBe(to === "gemini" ? "/v1/models/pic:generateContent" : "/v1/images/generations");
            if (to === "gemini") expect(actual.body.contents[0].parts[0].text).toContain("original");
            else expect(actual.body).toMatchObject({ size: "1824x1024", quality: "high" });
            expect(useConfigStore.getState().config.channels[0].apiFormat).toBe(to);
            expect(useConfigStore.getState().config.resolution).toBe(oldStore.resolution);
            expect(useConfigStore.getState().config.count).toBe(oldStore.count);
            expect(h.config.channels[0].apiFormat).toBe(from); // 不修改已冻结的旧快照或偏好。
        } finally { gate.resolve(); await running; useConfigStore.setState({ config: oldStore }); h.cleanup(); }
    });
}

for (const state of ["same", "changed", "empty", "mixed", "error"] as const) test(`82-P1-1 混合组图片预检${state}：等待时全组零POST，确认后复用唯一候选计划`, async () => {
    const id = "r82-group-" + state, h = round63Canvas(id), gate = Promise.withResolvers<void>();
    const group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any;
    const image = h.configNode("image", { groupId: "g", resolution: "auto", size: "16:9", quality: "high" });
    const audio = { ...h.configNode("audio", { groupId: "g" }), id: "audio" };
    h.nodesRef.current = [group, image, audio];
    const candidates = [{ channelId: "c-image", modelId: "c-image::pic", modelName: "pic", apiFormat: "openai" }];
    if (state === "changed") updateUserModelProtocol(id + "-image", [{ ...candidates[0], apiFormat: "gemini" }]);
    let queries = 0, recovery = false;
    h.env.resolveUserModelCandidates = async (id: string, options: any) => {
        if (options?.capability === "audio") return resolveUserModelCandidates(id, options);
        queries++; await gate.promise;
        if (recovery || state === "same" || state === "changed") return candidates;
        if (state === "error") throw new Error("candidates 503");
        return state === "empty" ? [] : [candidates[0], { ...candidates[0], apiFormat: "gemini" }];
    };
    Object.assign(h.env, { requestImageJob, requestAudioJob });
    let running: Promise<void> | undefined;
    try {
        running = h.api.runGroup(group); await waitFor(() => queries === 1);
        expect(h.posted).toHaveLength(0); expect(h.successes).toEqual([]);
        gate.resolve(); await running;
        if (state !== "same") {
            expect(h.posted).toHaveLength(0); expect(h.successes).toEqual([]);
            recovery = true;
            if (state === "empty" || state === "mixed") {
                await h.api.runGroup(group); expect(h.posted).toHaveLength(0);
            }
            await h.api.runGroup(group);
        }
        expect(h.posted.map((post) => post.kind).sort()).toEqual(["audio", "image"]);
        expect(queries).toBe(state === "same" ? 1 : state === "empty" || state === "mixed" ? 3 : 2);
        const imagePost = h.posted.find((post) => post.kind === "image")!;
        expect(imagePost.body).toMatchObject({ size: "1824x1024", quality: "high", n: 1 });
        expect(h.posted.every((post) => Boolean(post.submitId))).toBe(true);
        expect(new Set(h.posted.map((post) => post.submitId)).size).toBe(2);
        expect(h.successes).toEqual(["已提交 2 个节点"]);
    } finally { gate.resolve(); await running; h.cleanup(); }
});

for (const surface of ["retry", "mask", "canvas"] as const) for (const state of ["cold", "changed", "mixed", "empty", "same"] as const) {
    test(`82-P1-2 ${surface}/${state}确认价格前不改条目和蒙版，确认后仅一次真实请求`, async () => {
        const id = `r82-${surface}-${state}`, h = round63Canvas(id), selected = state === "cold" ? "um:" + id + "-cold-image" : h.config.imageModel;
        Object.assign(h.config, { model: selected, imageModel: selected, resolution: "auto", size: "16:9", quality: "high" });
        h.config.channels[0].referenceImageRequestFormat = "form-data";
        const model = { id: userModelIdOf(selected), name: "price", capabilities: ["image"], creditCost: 1, billingMode: "per_call" as const, priceTiers: { "2K|high": 4 }, groupId: "g", groupName: "g" };
        useUserModelStore.setState({ loaded: true, groups: [{ id: "g", name: "g", models: [model] }] });
        const q = maskHarness(), candidates = [{ channelId: "c-image", modelId: "c-image::pic", modelName: "pic", apiFormat: "openai" }];
        const original = { id: "failed", status: "failed", error: "old failure", requestMeta: { submitId: createSubmitId() }, retryContext: { kind: "mask", prompt: "原始修改指令", references: [{ id: "src", name: "source.png", type: "image/png", storageKey: "source-key", dataUrl: storageFileUrl("source-key") }], mask: { id: "mask", name: "mask.png", type: "image/png", storageKey: "mask-key", dataUrl: storageFileUrl("mask-key") } } } as ImageGenerationLogItem;
        q.setLog([original]); q.setActiveUserModel(model);
        const maskItem = q.env.maskItem;
        Object.assign(q.env, { effectiveConfig: h.config, count: 1, requestImageJob, setMaskItem: (next: any) => { q.env.maskItem = typeof next === "function" ? next(q.env.maskItem) : next; }, uploadImage: async () => ({ storageKey: "mask-key", bytes: 3 }) });
        const node = { id: "failed", type: CanvasNodeType.Image, position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { status: "error", prompt: "原始修改指令", model: selected, quality: "high", resolution: "auto", size: "16:9", errorDetails: "old failure", generationOperationId: "old-operation" } } as any;
        h.nodesRef.current = [node]; Object.assign(h.env, { requestImageJob });
        let recovered = false, queries = 0;
        const base = globalThis.fetch;
        let httpQueries = 0;
        if (state === "cold") {
            globalThis.fetch = (async (url, options) => {
                if (String(url).includes(`/user-models/${model.id}/candidates`)) {
                    httpQueries++;
                    return httpQueries === 1 ? new Response("retry", { status: 503 }) : Response.json({ code: 0, data: { candidates } });
                }
                return base(url, options);
            }) as typeof fetch;
            await loadUserModelProtocol(model.id);
            expect(readModelProtocol(selected, h.config.channels).status).toBe("error");
        }
        const resolve = async () => {
            queries++;
            if (state === "cold") return resolveUserModelCandidates(model.id);
            if (recovered || state === "same" || state === "changed" || state === "cold") return candidates;
            return state === "empty" ? [] : [candidates[0], { ...candidates[0], apiFormat: "gemini" }];
        };
        q.env.resolveUserModelCandidates = h.env.resolveUserModelCandidates = resolve;
        const oldProtocol = state === "cold" ? { status: "error", supportsWorkflowId: false, mixed: false } : { apiFormat: state === "changed" ? "gemini" : "openai", supportsWorkflowId: false, mixed: false };
        q.env.imageProtocol = oldProtocol;
        const read = h.env.readModelProtocol as Function;
        h.env.readModelProtocol = (model: string, channels: any[]) => !recovered && model === selected ? oldProtocol : read(model, channels);
        const invoke = () => surface === "canvas" ? h.api.handleRetryNode(h.nodesRef.current[0]) : surface === "retry" ? q.api.retryImageItem("log", "failed") : q.api.confirmMaskEdit(edit);
        try {
            const first = invoke();
            if (state === "changed") {
                // 候选等待中其它入口更新缓存/渲染，不能覆盖本次点击的旧协议快照。
                updateUserModelProtocol(model.id, candidates);
                q.env.imageProtocol = readModelProtocol(selected, h.config.channels);
            }
            await first;
            if (state !== "same") {
                expect(h.posted).toHaveLength(0);
                expect(q.logsRef.current[0].items).toEqual([original]);
                expect(q.env.maskItem).toBe(maskItem);
                expect(h.nodesRef.current[0].metadata).toEqual(node.metadata);
                recovered = true;
                // 空/混合候选先恢复协议；本次仍不得提交，下一次明确确认才能生成。
                if (surface === "canvas" && (state === "empty" || state === "mixed")) {
                    h.env.readModelProtocol = readModelProtocol;
                    await invoke(); expect(h.posted).toHaveLength(0);
                }
                updateUserModelProtocol(model.id, candidates);
                q.env.imageProtocol = readModelProtocol(selected, h.config.channels);
                expect(round79Prices(h.config, model).quick.cost).toBe(4);
                await invoke();
            }
            expect(h.posted).toHaveLength(1); expect(h.posted[0].submitId).toBeTruthy();
            expect(h.posted[0].body).toMatchObject({ size: "1824x1024", quality: "high" });
            if (surface === "canvas") {
                expect(h.posted[0].body.prompt).toBe("原始修改指令");
            } else {
                const body = h.posted[0].body;
                expect(body.prompt).toContain(surface === "retry" ? "原始修改指令" : edit.prompt);
                expect(Buffer.from(await body["image[]"].arrayBuffer())).toEqual(h.picture("source-key"));
                expect(Buffer.from(await body.mask.arrayBuffer())).toEqual(h.picture("mask-key"));
                expect(q.logsRef.current[0].items.length).toBe(surface === "mask" ? 2 : 1);
                if (surface === "retry") expect(h.posted[0].submitId).toBe(original.requestMeta!.submitId);
                if (surface === "mask") expect(q.env.maskItem).toBeNull();
            }
            expect(queries).toBeGreaterThan(0);
            if (state === "cold") expect(httpQueries).toBe(3);
        } finally { h.cleanup(); }
    });
}

for (const format of ["openai", "midjourney_ii"] as const) test(`82-P1-1 ${format}冻结图片有效数量，组提交不再查询候选`, async () => {
    const id = "r82-count-" + format, h = round63Canvas(id), group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any;
    h.config.count = h.config.canvasImageCount = "3"; h.config.channels[0].apiFormat = format;
    const candidates = [{ channelId: "c-image", modelId: "c-image::pic", modelName: "pic", apiFormat: format }];
    updateUserModelProtocol(id + "-image", candidates);
    h.nodesRef.current = [group, h.configNode("image", { groupId: "g" }), { ...h.configNode("audio", { groupId: "g" }), id: "audio" }];
    let queries = 0;
    h.env.resolveUserModelCandidates = async (id: string, options: any) => { if (options?.capability === "audio") return resolveUserModelCandidates(id, options); queries++; if (queries > 1) throw new Error("提交阶段禁止重查候选"); return candidates; };
    try {
        await h.api.runGroup(group);
        expect(queries).toBe(1); expect(h.errors).toEqual([]);
        expect(h.posted.filter((post) => post.kind === "image")).toHaveLength(format === "openai" ? 3 : 1);
        expect(h.posted.filter((post) => post.kind === "audio")).toHaveLength(1);
    } finally { h.cleanup(); }
});

for (const change of ["input", "membership", "operation"] as const) test(`82-P1-1 图片预检等待期间改变${change}仍整组零提交`, async () => {
    const id = "r82-group-edit-" + change, h = round63Canvas(id), group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any;
    const image = h.configNode("image", { groupId: "g" }), audio = { ...h.configNode("audio", { groupId: "g" }), id: "audio" };
    h.nodesRef.current = [group, image, audio];
    const gate = Promise.withResolvers<void>(); let waiting = false;
    const resolve = h.env.resolveUserModelCandidates as Function;
    h.env.resolveUserModelCandidates = async (id: string) => { waiting = true; await gate.promise; return resolve(id); };
    let running: Promise<void> | undefined;
    try {
        running = h.api.runGroup(group); await waitFor(() => waiting); expect(h.posted).toHaveLength(0);
        h.nodesRef.current = h.nodesRef.current.map((node) => node.id === image.id ? { ...node, metadata: { ...node.metadata, ...(change === "input" ? { composerContent: "new prompt" } : change === "membership" ? { groupId: "other" } : { generationOperationId: "new-operation" }) } } : node);
        gate.resolve(); await running;
        expect(h.posted).toHaveLength(0); expect(h.successes).toEqual([]);
    } finally { gate.resolve(); await running; h.cleanup(); }
});

test("82-P1-2 蒙版价格预检期间连点只查询一次，拒绝后保留蒙版并释放锁", async () => {
    const h = maskHarness(), gate = Promise.withResolvers<void>(); let queries = 0;
    const before = h.env.maskItem;
    h.env.resolveUserModelCandidates = async () => { queries++; await gate.promise; return [{ channelId: "c", modelId: "c::pic", modelName: "pic", apiFormat: "gemini" }]; };
    h.env.setMaskItem = () => { throw new Error("计价确认前不能关闭蒙版"); };
    const first = h.api.confirmMaskEdit(edit), second = h.api.confirmMaskEdit(edit);
    try {
        expect(queries).toBe(1); expect(h.imageCalls).toHaveLength(0);
        gate.resolve(); await Promise.all([first, second]);
        expect(h.env.maskItem).toBe(before); expect(h.logsRef.current[0].items).toEqual([]);
        expect((h.env.imageRetryLocksRef as any).current.size).toBe(0);
    } finally { gate.resolve(); await Promise.all([first, second]); }
});

test("82-P1-2 预检中关闭蒙版弹窗，迟到候选不能继续上传或建任务", async () => {
    const h = maskHarness(), gate = Promise.withResolvers<void>();
    h.env.resolveUserModelCandidates = async () => { await gate.promise; return [{ channelId: "c", modelId: "c::pic", modelName: "pic", apiFormat: "openai" }]; };
    h.env.setMaskItem = (value: unknown) => { h.env.maskItem = value; };
    h.env.uploadImage = async () => { throw new Error("关闭后不得上传"); };
    const page = fs.readFileSync(CREATE_PAGE, "utf8");
    const jsx = page.match(/<CanvasNodeMaskEditDialog[\s\S]*?\/>/)![0];
    const dialog = runInSandbox<any>("const dialog = " + jsx, { ...h.env, CanvasNodeMaskEditDialog: () => null, confirmMaskEdit: h.api.confirmMaskEdit }, "dialog");
    const running = h.api.confirmMaskEdit(edit);
    try {
        dialog.props.onClose(); gate.resolve(); await running;
        expect(h.env.maskItem).toBeNull(); expect(h.imageCalls).toHaveLength(0);
        expect(h.logsRef.current[0].items).toEqual([]); expect(h.messages).toEqual([]);
        expect((h.env.imageRetryLocksRef as any).current.size).toBe(0);
    } finally { gate.resolve(); await running; }
});

for (const surface of ["create", "config", "prompt"] as const) for (const status of ["loading", "error", "empty", "mixed"] as const) {
    test(`81-P1-1 ${surface}/${status}不显示确定点数，主按钮禁用，失败提供协议重试`, () => {
        const config = { ...defaultConfig, model: "um:r81-ui", imageModel: "um:r81-ui" };
        const protocol = { status: status === "mixed" ? "ready" : status, mixed: status === "mixed", apiFormat: status === "mixed" ? "openai" : undefined };
        const pending = round81View(surface, config, protocol);
        expect(pending.main.props.disabled).toBe(true); expect(pending.text).not.toContain("≈"); expect(pending.text).not.toMatch(/\d+\s*点/);
        if (status === "error" || status === "empty") { expect(pending.retry).toBeDefined(); expect(pending.retry.props.disabled).not.toBe(true); }
        const ready = round81View(surface, config, { status: "ready", apiFormat: "openai", mixed: false });
        expect(ready.main.props.disabled).toBe(false); expect(ready.text).toContain("4 点");
    });
}

for (const surface of ["create", "canvas"] as const) for (const first of ["error", "loading"] as const) {
    test(`81-P1-1 ${surface}/${first}首次协议查询不可用：恢复只更新预估，再次确认才提交真实1824x1024`, async () => {
        const id = `r81-${surface}-${first}`, h = round63Canvas(id), coldId = id + "-cold-image", selected = "um:" + coldId;
        h.config.model = h.config.imageModel = selected; Object.assign(h.config, { resolution: "auto", size: "16:9", quality: "high" });
        const config = h.configNode("image", { model: selected, resolution: "auto", size: "16:9", quality: "high" }); h.nodesRef.current = [config];
        const model = { id: coldId, name: "price", capabilities: ["image"], creditCost: 1, billingMode: "per_call" as const, priceTiers: { "2K|high": 4 }, groupId: "g", groupName: "g" };
        useUserModelStore.setState({ loaded: true, groups: [{ id: "g", name: "g", models: [model] }] });
        const quick = surface === "create" ? createHarness() : null, base = globalThis.fetch, gate = Promise.withResolvers<void>(); let queries = 0, running: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            if (String(url).includes(`/user-models/${coldId}/candidates`)) {
                queries++;
                if (queries === 1) { if (first === "error") return new Response("retry", { status: 503 }); await gate.promise; }
                return Response.json({ code: 0, data: { candidates: [{ channelId: "c-image", modelId: "c-image::pic", modelName: "pic", apiFormat: "openai" }] } });
            }
            return base(url, options);
        }) as typeof fetch;
        const render = () => { if (quick) quick.env.imageProtocol = readModelProtocol(selected, h.config.channels); };
        if (quick) {
            quick.setLog([]); quick.setActiveUserModel(model); quick.setCandidateFormat("openai");
            Object.assign(quick.env, { effectiveConfig: h.config, count: 1, activeLogId: null, requestImageJob, resolveUserModelCandidates: async () => (await (await fetch(`/go-api/user-models/${coldId}/candidates`)).json()).data.candidates });
        }
        try {
            const initial = loadUserModelProtocol(coldId);
            if (first === "error") await initial;
            render();
            running = quick ? quick.api.generate("test") : h.api.handleGenerateNode(config.id, "image", "test");
            await Promise.resolve(); expect(h.posted).toHaveLength(0); gate.resolve(); await initial; await running;
            expect(h.posted).toHaveLength(0); expect(readModelProtocol(selected, h.config.channels).apiFormat).toBe("openai");
            expect(round81View("create", h.config, readModelProtocol(selected, h.config.channels)).text).toContain("4 点");
            expect(quick?.env.submitLockRef ? (quick.env.submitLockRef as any).current : h.requests.current.size).toBeFalsy();
            render(); await (quick ? quick.api.generate("test") : h.api.handleGenerateNode(config.id, "image", "test"));
            expect(h.posted).toHaveLength(1); expect(h.posted[0]).toMatchObject({ kind: "image", um: coldId, body: { size: "1824x1024", quality: "high", n: 1 } });
        } finally { gate.resolve(); await running; globalThis.fetch = base; h.cleanup(); }
    });
}

for (const surface of ["create", "canvas"] as const) test(`81-P1-1 ${surface}已确认协议与提交候选不同时，更新缓存且零建任务`, async () => {
    const id = `r81-changed-${surface}`, h = round63Canvas(id), candidates = [{ channelId: "c-image", modelId: "c-image::pic", modelName: "pic", apiFormat: "gemini" }];
    const node = h.configNode("image"); h.nodesRef.current = [node];
    try {
        if (surface === "create") {
            const q = createHarness(); q.setLog([]); q.setCandidateFormat("openai");
            Object.assign(q.env, { effectiveConfig: h.config, resolveUserModelCandidates: async () => candidates });
            await q.api.generate("test"); expect(q.messages.some((text) => text.includes("再次") || text.includes("再生成"))).toBe(true);
        } else { h.env.resolveUserModelCandidates = async () => candidates; await h.api.handleGenerateNode(node.id, "image", "test"); }
        expect(h.posted).toHaveLength(0); expect(readModelProtocol(h.config.imageModel, h.config.channels).apiFormat).toBe("gemini");
    } finally { h.cleanup(); }
});

test("81-P1-1 快速创作真实Enter入口不绕过确认：恢复预估前零请求，再按Enter仅提交一次", async () => {
    const h = createHarness(), source = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n"), modelId = "r81-enter-image";
    h.setLog([]); h.setCandidateFormat("openai");
    const before = globalThis.fetch; let lookups = 0, pending: Promise<void> | undefined;
    globalThis.fetch = (async () => { lookups++; return Response.json({ code: 0, data: { candidates: [{ channelId: "c", modelId: "cand1::mj", modelName: "mj", apiFormat: "openai" }] } }); }) as typeof fetch;
    Object.assign(h.env, { effectiveConfig: { ...(h.env.effectiveConfig as any), imageModel: "um:" + modelId, count: "1" }, count: 1, imageProtocol: { status: "error", mixed: false }, prompt: "test" });
    const submit = runInSandbox<Function>(sliceBetween(source, "    const submit = () => {", "    /*\n     * 按行列切分"), { ...h.env, generate: () => { pending = h.api.generate(); return pending; } }, "submit");
    const begin = source.indexOf("onKeyDown={(event) => {", source.indexOf("<textarea")), end = source.indexOf("                                    rows={2}", begin);
    const textarea = runInSandbox<any>("const input=(<textarea " + source.slice(begin, end) + "/>);", { submit }, "input");
    const event = () => ({ key: "Enter", shiftKey: false, nativeEvent: { isComposing: false }, preventDefault() {} });
    try {
        textarea.props.onKeyDown(event()); await pending;
        expect(lookups).toBe(1); expect(h.imageCalls).toHaveLength(0); expect(readModelProtocol("um:" + modelId, []).apiFormat).toBe("openai");
        h.env.imageProtocol = readModelProtocol("um:" + modelId, []);
        textarea.props.onKeyDown(event()); await pending;
        expect(h.imageCalls).toHaveLength(1);
    } finally { globalThis.fetch = before; }
});

test("81-P1-1 普通图片面板Enter与主按钮共用协议门禁，未就绪不调用生成", () => {
    const source = fs.readFileSync(new URL("../src/components/canvas/canvas-node-prompt-panel.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
    let calls = 0;
    const env = { prompt: "test", canGenerateWithConnectedInput: true, isRunning: false, pricingPending: true, isMidjourneyIIImage: false, modelPicker: { loaded: true }, config: { model: "um:pic" }, isUserModelValue, node: { id: "pic" }, mode: "image", onGenerate: () => calls++ };
    const run = () => runInSandbox<Function>(sliceBetween(source, "    const submit =", "    const openExpandedEditor ="), { ...env }, "submit")();
    run(); expect(calls).toBe(0); env.pricingPending = false; run(); expect(calls).toBe(1);
});

test("81-P1-1 混合组图片协议未知时全组零提交，确认后图片音频各提交一次", async () => {
    const h = round63Canvas("r81-group"), group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any;
    const image = h.configNode("image", { groupId: "g", resolution: "auto", size: "16:9", quality: "high" }), audio = { ...h.configNode("audio", { groupId: "g" }), id: "audio" };
    h.nodesRef.current = [group, image, audio];
    h.env.readModelProtocol = (model: string, channels: any[]) => model === h.config.imageModel ? { status: "loading", supportsWorkflowId: false, mixed: false } : readModelProtocol(model, channels);
    try {
        await h.api.runGroup(group); expect(h.posted).toHaveLength(0);
        h.env.readModelProtocol = readModelProtocol;
        await h.api.runGroup(group); expect(h.posted.map((post) => post.kind).sort()).toEqual(["audio", "image"]); expect(h.errors).toEqual([]);
    } finally { h.cleanup(); }
});

for (const content of ["", "原有正文", "生成结果"]) test(`81-P2-1 普通文本${content || "空白"}不提供次数，仍只发一个真实文本请求`, async () => {
    const h = round63Canvas("r81-text-" + content), node = { ...h.configNode("text"), id: "text", type: CanvasNodeType.Text, metadata: { prompt: "hello", content, model: h.config.textModel, textCount: 3 } };
    h.nodesRef.current = [node];
    const source = fs.readFileSync(new URL("../src/components/canvas/canvas-node-prompt-panel.tsx", import.meta.url), "utf8");
    const jsx = source.match(/<CanvasTextSettingsPopover.+?\/>/s)![0];
    const element = runInSandbox<any>("const settings=(" + jsx + ");", { CanvasTextSettingsPopover: "settings", config: h.config, node, onConfigChange() {} }, "settings");
    expect(element.props.count).toBeUndefined(); expect(element.props.onCountChange).toBeUndefined(); expect(element.props.onConfigChange).toBeFunction();
    try { await h.api.handleGenerateNode(node.id, "text", "hello"); expect(h.textRequests).toHaveLength(1); expect(h.errors).toEqual([]); }
    finally { h.cleanup(); }
});

test("81-P1-1 结果节点冷启动快捷重试：只加载协议，再次确认才提交", async () => {
    const h = round63Canvas("r81-result"), selected = "um:r81-result-cold-image";
    h.config.imageModel = h.config.model = selected;
    const node = { id: "result", type: CanvasNodeType.Image, position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { status: "error", prompt: "test", model: selected } } as any;
    h.nodesRef.current = [node];
    useUserModelStore.setState({ loaded: true, groups: [{ id: "g", name: "g", models: [{ id: userModelIdOf(selected), name: "price", capabilities: ["image"], creditCost: 1, billingMode: "per_call", groupId: "g", groupName: "g" }] }] });
    try {
        await h.api.handleRetryNode(node); expect(h.posted).toHaveLength(0); expect(readModelProtocol(selected, h.config.channels).apiFormat).toBe("openai");
        expect(h.warnings.some((text) => text.includes("确认预估"))).toBe(true); h.warnings.length = 0;
        await h.api.handleRetryNode(h.nodesRef.current[0]); expect(h.posted).toHaveLength(1); expect(h.errors).toEqual([]);
    } finally { h.cleanup(); }
});

for (const count of [1, 3, 15]) test(`81-P2-1 文本配置${count}次：控件回调、预估和真实SSE请求数一致`, async () => {
    const h = round63Canvas("r81-text-config-" + count), node = h.configNode("text", { textCount: 1 }); h.nodesRef.current = [node];
    const source = fs.readFileSync(new URL("../src/components/canvas/canvas-config-node-panel.tsx", import.meta.url), "utf8");
    const jsx = source.match(/<CanvasTextSettingsPopover.+?\/>/s)![0];
    const element = runInSandbox<any>("const settings=(" + jsx + ");", { CanvasTextSettingsPopover: "settings", config: h.config, node, getTextGenerationCount, onConfigChange: (_id: string, patch: any) => { node.metadata = { ...node.metadata, ...patch }; } }, "settings");
    element.props.onCountChange(count); expect(node.metadata.textCount).toBe(count);
    const actual = buildGenerationConfig(h.config, node, "text");
    const model = findUserModel(useUserModelStore.getState().groups, h.config.textModel)!;
    expect(round79Prices(actual, model, "openai", "text").panels[0]).toBe(count);
    try { await h.api.handleGenerateNode(node.id, "text", "hello"); expect(h.textRequests).toHaveLength(count); expect(h.errors).toEqual([]); }
    finally { h.cleanup(); }
});

for (const [basePrice, videoPrice] of [[1, 5], [5, 1]]) for (const billingMode of ["per_call", "per_second"] as const) for (const mode of ["image", "audio"] as const) for (const count of [1, 4]) {
    test(`80-P1-1 ${basePrice}/${videoPrice}/${billingMode}/${mode}/${count}非视频不读取视频默认价，三入口预估与真实请求一致`, async () => {
        const id = `r80-${basePrice}-${videoPrice}-${billingMode}-${mode}-${count}`, h = round63Canvas(id);
        const model = { id: id + "-" + mode, name: "multi", capabilities: ["image", "video", "audio"], creditCost: basePrice, billingMode, defaultQuality: "720p", priceTiers: { "720p": videoPrice, "1K|high": 2, "2K|high": 4 }, groupId: "g", groupName: "g" };
        const settings = { ...h.config, resolution: "auto", size: "auto", quality: "high", count: String(count), canvasImageCount: String(count), videoSeconds: "30" };
        Object.assign(h.config, settings); useUserModelStore.setState({ groups: [{ id: "g", name: "g", models: [model] }], loaded: true });
        const config = h.configNode(mode, { count, resolution: "auto", size: "auto", quality: "high" }); h.nodesRef.current = [config];
        try {
            const units = mode === "image" ? count : 1, prices = round79Prices(settings, model, "openai", mode);
            expect(prices.quick).toEqual({ cost: basePrice * units, detail: `${basePrice} 点/次 × ${units}` });
            expect(prices.panels).toEqual([basePrice * units, basePrice * units]);
            await h.api.handleGenerateNode(config.id, mode, "test");
            expect(h.errors).toEqual([]); expect(h.posted).toHaveLength(units);
            for (const post of h.posted) { expect(post.kind).toBe(mode); expect(post.um).toBe(model.id); expect(post.body.size).toBeUndefined(); expect(post.body.seconds).toBeUndefined(); expect(post.body.duration).toBeUndefined(); }
        } finally { h.cleanup(); }
    });
}

for (const count of [1, 4]) for (const seconds of [6, 30]) test(`80-P2-1 纯音频保留隐藏${count}张/${seconds}秒：三入口只计一个请求`, async () => {
    const id = `r80-audio-${count}-${seconds}`, h = round63Canvas(id);
    const model = { id: id + "-audio", name: "voice", capabilities: ["audio"], creditCost: 2, billingMode: "per_second" as const, groupId: "g", groupName: "g" };
    Object.assign(h.config, { count: String(count), canvasImageCount: String(count), videoSeconds: String(seconds) });
    useUserModelStore.setState({ groups: [{ id: "g", name: "g", models: [model] }], loaded: true });
    const config = applyNodeConfigPatch(h.configNode("image", { count }), { generationMode: "audio", model: h.config.audioModel }); h.nodesRef.current = [config];
    try {
        const prices = round79Prices(h.config, model, "openai", "audio");
        expect(prices.quick).toEqual({ cost: 2, detail: "2 点/次 × 1" }); expect(prices.panels).toEqual([2, 2]);
        for (const file of ["canvas-config-node-panel.tsx", "canvas-node-prompt-panel.tsx"]) {
            const source = fs.readFileSync(new URL("../src/components/canvas/" + file, import.meta.url), "utf8").replace(/\r\n/g, "\n");
            const build = runInSandbox<Function>(sliceBetween(source, "function buildNodeConfig(", "function videoConfigPatch("), { resolveModelForCapability, defaultConfig, getTextGenerationCount }, "buildNodeConfig");
            const actual = build(h.config, config, "audio");
            expect(actual.count).toBe(String(count));
            expect(round79Prices(actual, model, "openai", "audio").panels).toEqual([2, 2]);
        }
        await h.api.handleGenerateNode(config.id, "audio", "hello");
        expect(h.errors).toEqual([]); expect(h.posted).toHaveLength(1); expect(h.posted[0].body.input).toContain("hello");
        expect(h.posted[0].body.seconds).toBeUndefined(); expect(h.posted[0].body.n).toBeUndefined();
        expect(h.config.count).toBe(String(count)); expect(h.config.videoSeconds).toBe(String(seconds));
    } finally { h.cleanup(); }
});

for (const billingMode of ["per_call", "per_second"] as const) test(`80-P1-1 ${billingMode}视频保留默认及显式档位，文本文件仅基础价`, () => {
    const model = { id: "multi", name: "multi", capabilities: ["image", "video", "audio", "text", "file"], groupId: "g", groupName: "g", creditCost: 1, billingMode, defaultQuality: "720p", priceTiers: { "720p": 5, "1080p": 7, "1K|high": 2 } };
    expect(estimateUserModelCost(model, { capability: "video", seconds: 6 })).toBe(billingMode === "per_second" ? 30 : 5);
    expect(estimateUserModelCost(model, { capability: "video", quality: "1080p", seconds: 6 })).toBe(billingMode === "per_second" ? 42 : 7);
    expect(userModelImageUnitPrice(model)).toBe(1);
    expect(estimateUserModelCost(model, { capability: "image", resolution: "1K", quality: "high", count: 4 })).toBe(8);
    for (const capability of ["text", "file", "audio"] as const) expect(estimateUserModelCost(model, { capability })).toBe(1);
});

function round79Prices(config: Record<string, any>, activeUserModel: any, apiFormat = "openai", mode = "image") {
    const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
    const env = {
        config, effectiveConfig: config, mode, activeUserModel, imageProtocol: { apiFormat }, videoProtocol: { apiFormat: "openai" },
        useMemo: (fn: Function) => fn(), estimateUserModelCost, normalizeImagePricingParams, userModelImageUnitPrice, userModelUnitPrice,
        effectiveCount: effectiveImageCount(apiFormat, Number(config.count)), effectiveImageCountValue: effectiveImageCount(apiFormat, Number(config.count)),
        imageForEdit: false, isGeminiImage: apiFormat === "gemini", isGrokImage: apiFormat === "grok", grokEstimateForEdit: false, autoSize: undefined,
        isMidjourneyIIImage: ["midjourney_ii", "midjourney_native"].includes(apiFormat), isNativeMidjourneyImage: apiFormat === "midjourney_native",
        videoSecondsValue: Number(config.videoSeconds), videoPriceTier: "720", clampVideoSeconds, videoTier,
    };
    const quick = runInSandbox<{ cost: number; detail: string }>(
        sliceBetween(page, "    const imagePricingParams =", "    const videoProtocol =")
        + sliceBetween(page, "    const estimatedCost =", "    // 模型是否可用于生成")
        + sliceBetween(page, "    const estimatedCostDetail =", "    // Midjourney II 预估价"), { ...env }, "({cost:estimatedCost,detail:estimatedCostDetail})");
    const panels = ["canvas-config-node-panel.tsx", "canvas-node-prompt-panel.tsx"].map((file) => {
        const source = fs.readFileSync(new URL("../src/components/canvas/" + file, import.meta.url), "utf8").replace(/\r\n/g, "\n");
        const begin = source.indexOf("    const estimatedCost ="), end = source.indexOf("\n    const ", begin + 10);
        return runInSandbox<number>(source.slice(begin, end), { ...env }, "estimatedCost");
    });
    return { quick, panels };
}

for (const billingMode of ["per_call", "per_second"] as const) for (const count of [1, 4]) for (const [resolution, size, expectedSize, unit] of [
    ["auto", "16:9", "1824x1024", 4], ["auto", "1:1", "1024x1024", 2], ["1K", "2048x2048", "2048x2048", 4],
    ["auto", "auto", undefined, 1], ["1K", "16:9", "1536x864", 2], ["2K", "16:9", "2048x1152", 4], ["4K", "1024x1024", "1024x1024", 2],
] as const) {
    test(`79-P1-1/P2-1 ${billingMode}/${count}/${resolution}/${size}三个入口价格和详情一致，真实画布按条提交`, async () => {
        const id = `r79-${billingMode}-${count}-${resolution}-${size.replaceAll(":", "-")}`, h = round63Canvas(id);
        const settings = { ...h.config, resolution, size, quality: "high", count: String(count), canvasImageCount: String(count), videoSeconds: "30" };
        const model = { id: id + "-image", name: "price", capabilities: ["image"], creditCost: 1, billingMode, priceTiers: { "1K|high": 2, "2K|high": 4 }, groupId: "g", groupName: "g" };
        Object.assign(h.config, settings); useUserModelStore.setState({ groups: [{ id: "g", name: "g", models: [model] }], loaded: true });
        const config = h.configNode("image", { resolution, size, quality: "high", count }); h.nodesRef.current = [config];
        Object.assign(h.env, { requestImageJob });
        try {
            const prices = round79Prices(settings, model);
            expect(prices.quick).toEqual({ cost: count * unit, detail: `${unit} 点/次 × ${count}` }); expect(prices.panels).toEqual([count * unit, count * unit]);
            await h.api.handleGenerateNode(config.id, "image", "test");
            expect(h.errors).toEqual([]); expect(h.posted).toHaveLength(count);
            for (const post of h.posted) { expect(post.kind).toBe("image"); expect(post.um).toBe(model.id); expect(post.body.size).toBe(expectedSize); expect(post.body.n).toBe(1); expect(post.body.quality).toBe("high"); }
        } finally { h.cleanup(); }
    });
}

test("79-P2-1 切回视频：三个入口均按6秒单任务，不乘隐藏图片4张", () => {
    const model = { creditCost: 1, billingMode: "per_second", priceTiers: { "720p": 3 } };
    const prices = round79Prices({ ...defaultConfig, count: "4", videoSeconds: "6", size: "16:9", vquality: "720", resolution: "2K", quality: "high" }, model, "openai", "video");
    expect(prices.quick).toEqual({ cost: 18, detail: "3 点/秒 × 6s" }); expect(prices.panels).toEqual([18, 18]);
});

for (const apiFormat of ["midjourney_ii", "midjourney_native"]) test(`79-P2-1 ${apiFormat}实际单任务协议不乘隐藏4张`, async () => {
    const h = round63Canvas("r79-fixed-" + apiFormat);
    const channel = h.config.channels.find((entry: any) => entry.id === "c-image")!; channel.apiFormat = apiFormat;
    updateUserModelProtocol("r79-fixed-" + apiFormat + "-image", [{ channelId: "c-image", modelId: "c-image::pic", modelName: "pic", apiFormat }]);
    h.env.resolveUserModelCandidates = async () => [{ channelId: "c-image", modelId: "c-image::pic", modelName: "pic", apiFormat }];
    const config = h.configNode("image", { count: 4 }); h.nodesRef.current = [config];
    Object.assign(h.config, { count: "4", canvasImageCount: "4" });
    try { await h.api.handleGenerateNode(config.id, "image", "test"); expect(h.posted).toHaveLength(1); expect(h.errors).toEqual([]); }
    finally { h.cleanup(); }
});

function round75Unmount(h: ReturnType<typeof canvasHarness>) {
    const page = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n"); let cleanup!: () => void;
    const start = page.indexOf("    useLayoutEffect(() => {\n        canvasUnmountedRef.current = false;");
    runInSandbox(page.slice(start, page.indexOf("    }, []);", start) + "    }, []);".length), {
        ...h.env, useLayoutEffect: (fn: Function) => { cleanup = fn(); },
    }, "undefined");
    cleanup(); h.env.setNodes = () => {};
}

function round75Drag(h: ReturnType<typeof round63Canvas>, flow: ReturnType<typeof round74SaveFlow>) {
    const page = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n"), dragRef = { current: {} as any }, handlers = new Map<string, Function>();
    h.env.setIsNodeDragging = (value: boolean) => { h.env.isNodeDragging = value; flow.render(); };
    const api = runInSandbox<any>(sliceBetween(page, "    const handleNodeMouseDown =", "    const handleGlobalMouseMove ="), {
        ...h.env, dragRef, pendingSelectionRef: { current: null }, referencePickerNodeId: null, selectionMode: null,
        selectNodeByEvent: (_: unknown, id: string) => ({ nextSelected: new Set([id]) }), rafRef: { current: null }, viewportRef: { current: { k: 1 } },
        nodeDraggingRef: { current: false }, setDropTargetGroupId: () => {}, findGroupDropTarget: () => null, findContainingGroupId: () => undefined,
    }, "{handleNodeMouseDown,finishNodeDrag}");
    runInSandbox(sliceBetween(page, "    useEffect(() => {\n        const cancelNodeDrag =", "    const createImageFileNode ="), {
        ...h.env, ...api, useEffect: (fn: Function) => fn(), handleGlobalMouseMove: () => {}, handleGlobalMouseUp: () => {}, handleGlobalPointerMove: () => {},
        window: { addEventListener: (event: string, handler: Function) => handlers.set(event, handler), removeEventListener: () => {} },
    }, "undefined");
    return { down: () => api.handleNodeMouseDown({ stopPropagation() {}, clientX: 20, clientY: 30 }, "config"),
        up: (moved = false) => { dragRef.current.hasMoved = moved; api.finishNodeDrag(moved ? 100 : 20, moved ? 130 : 30); }, blur: () => handlers.get("blur")!() };
}

for (const kind of ["image", "video", "audio"] as const) {
    test(`75-P2-1 ${kind}离页后首选才429：旧请求释放等待与锁，返回显示原拒绝`, async () => {
        const id = `r75-unmounted-${kind}`, h = round63Canvas(id), config = h.configNode(kind); h.nodesRef.current = [config];
        const channel = h.config.channels.find((item: any) => item.id === "c-" + kind)!, first = channel.models[0].name, second = kind === "video" ? "backup-2K" : first + "-backup";
        channel.models.push({ name: second, capabilities: [kind] }); const candidates = [first, second].map((modelName) => ({ channelId: channel.id, modelId: channel.id + "::" + modelName, modelName, apiFormat: channel.apiFormat }));
        Object.assign(h.env, { requestImageJob, requestVideoJob, requestAudioJob, resolveGenerationModels: async () => candidates.map((item) => item.modelId), resolveUserModelCandidates: async () => candidates });
        const flow = round74SaveFlow(h, id), gate = Promise.withResolvers<void>(), base = globalThis.fetch; let snapshot: any, posts = 0, finished = false, generating: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            if (String(url) === "/go-api/user/projects/" + id && options?.method === "PUT") { snapshot = JSON.parse(String(options.body)).project; return Response.json({ code: 0 }); }
            if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") { posts++; await gate.promise; return Response.json({ code: 429, msg: "first queue full" }, { status: 429 }); }
            return base(url, options);
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(config.id, kind, "original").then(() => { finished = true; }); await round71Wait(() => posts === 1);
            round75Unmount(h); gate.resolve(); await round71Wait(() => finished);
            expect(h.pendingIntentSaves.current.size).toBe(0); expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0); expect(posts).toBe(1);
            const restored = canvasHarness(); restored.env.projectId = id; restored.nodesRef.current = resetInterruptedGeneration(snapshot.nodes);
            for (const [key, value] of h.api.canvasOperationHandoffs) restored.api.canvasOperationHandoffs.set(key, value);
            round68Resume(restored); await new Promise((resolve) => setTimeout(resolve, 0));
            const output = restored.nodesRef.current.find((node) => node.id !== config.id)!;
            expect(output.metadata.status).toBe("error"); expect(output.metadata.errorDetails).toContain("first queue full"); expect(output.metadata.generationSubmissionPending).toBe(false);
            expect(restored.polls).toEqual([]); expect(restored.cancelCalls).toEqual([]);
        } finally { gate.resolve(); h.pendingIntentSaves.current.forEach((pending) => pending.resolve(false)); await generating; await flushCanvasProjectSaves(id).catch(() => {}); flow.cleanup(); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const response of ["success", "uncertain", "reject-before-unmount"]) {
    test(`75-P2-1 ${kind}/${response}离页交接：释放旧请求、不重发，成功及不明回执保留接管`, async () => {
        const id = `r75-handoff-${kind}-${response}`, h = round63Canvas(id), config = h.configNode(kind); h.nodesRef.current = [config];
        const channel = h.config.channels.find((item: any) => item.id === "c-" + kind)!, names = [channel.models[0].name, kind === "video" ? "backup-2K" : "backup"];
        channel.models.push({ name: names[1], capabilities: [kind] }); const candidates = names.map((modelName) => ({ channelId: channel.id, modelId: channel.id + "::" + modelName, modelName, apiFormat: channel.apiFormat }));
        Object.assign(h.env, { requestImageJob, requestVideoJob, requestAudioJob, resolveGenerationModels: async () => candidates.map((item) => item.modelId), resolveUserModelCandidates: async () => candidates,
            getGenerationJobBySubmitId: async () => h.jobs.get("r60-1") });
        const flow = round74SaveFlow(h, id), base = globalThis.fetch, gate = Promise.withResolvers<void>(); let snapshot: any, backupSaving = false, posts = 0, finished = false, generating: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            if (String(url) === "/go-api/user/projects/" + id && options?.method === "PUT") {
                snapshot = JSON.parse(String(options.body)).project; if (posts === 1 && response === "reject-before-unmount") { backupSaving = true; await gate.promise; } return Response.json({ code: 0 });
            }
            if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") {
                posts++;
                if (response === "reject-before-unmount") return Response.json({ code: 429, msg: "first queue full" }, { status: 429 });
                const result = await base(url, options); await gate.promise; if (response === "uncertain") throw new TypeError("lost receipt"); return result;
            }
            return base(url, options);
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(config.id, kind, "original").then(() => { finished = true; }); await round71Wait(() => response === "reject-before-unmount" ? backupSaving : posts === 1);
            round75Unmount(h); gate.resolve(); await round71Wait(() => finished);
            expect(h.pendingIntentSaves.current.size).toBe(0); expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0); expect(posts).toBe(1);
            const restored = round63Canvas(id + "-restored"); restored.env.projectId = id; restored.nodesRef.current = resetInterruptedGeneration(snapshot.nodes);
            for (const [key, value] of h.api.canvasOperationHandoffs) restored.api.canvasOperationHandoffs.set(key, value);
            try {
                round68Resume(restored); await new Promise((resolve) => setTimeout(resolve, 0)); const output = restored.nodesRef.current.find((node) => node.id !== config.id)!;
                expect(output.metadata.status).toBe(response === "reject-before-unmount" ? "error" : "success"); expect(output.metadata.generationSubmissionPending).toBe(false);
                if (response !== "reject-before-unmount") expect(output.metadata.storageKey).toBe("result-1");
                expect(restored.posted).toEqual([]); expect(restored.cancelCalls).toEqual([]); expect(restored.polls).toEqual([]);
            } finally { restored.cleanup(); }
        } finally { gate.resolve(); h.pendingIntentSaves.current.forEach((pending) => pending.resolve(false)); await generating; await flushCanvasProjectSaves(id).catch(() => {}); flow.cleanup(); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const stage of ["preparing", "submitting"]) for (const release of ["still", "move", "blur", "stop"]) {
    test(`75-P2-2 ${kind}/${stage}/${release}按住节点：结束拖动无需编辑补保存，停止零提交`, async () => {
        const id = `r75-drag-${kind}-${stage}-${release}`, h = round63Canvas(id), config = h.configNode(kind); h.nodesRef.current = [config];
        Object.assign(h.env, { requestImageJob, requestVideoJob, requestAudioJob }); const flow = round74SaveFlow(h, id), drag = round75Drag(h, flow), gate = Promise.withResolvers<void>(), base = globalThis.fetch;
        const phases: string[] = []; let preparing = false, generating: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            if (String(url) === "/go-api/user/projects/" + id && options?.method === "PUT") {
                const project = JSON.parse(String(options.body)).project, phase = project.nodes.find((node: any) => node.metadata.generationSubmissionPending)?.metadata.generationSubmitPhase;
                if (phase) phases.push(phase); if (phase === "preparing") { preparing = true; await gate.promise; } return Response.json({ code: 0 });
            }
            return base(url, options);
        }) as typeof fetch;
        try {
            if (stage === "preparing") drag.down();
            generating = h.api.handleGenerateNode(config.id, kind, "original");
            if (stage === "submitting") { await round71Wait(() => preparing); drag.down(); gate.resolve(); }
            await round71Wait(() => h.nodesRef.current.some((node) => (node.metadata as any).generationSubmitPhase === stage) && h.pendingIntentSaves.current.size === 1);
            await new Promise((resolve) => setTimeout(resolve, 10)); expect(h.posted).toEqual([]);
            if (release === "stop") h.api.stopGenerationByRunningId(config.id);
            if (release === "blur") drag.blur(); else drag.up(release === "move");
            gate.resolve(); await round71Wait(() => release === "stop" ? h.requests.current.size === 0 : h.posted.length === 1); await generating;
            expect(phases).toEqual(release === "stop" ? stage === "preparing" ? [] : ["preparing"] : ["preparing", "submitting"]);
            expect(h.posted).toHaveLength(release === "stop" ? 0 : 1); expect(h.pendingIntentSaves.current.size).toBe(0); expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
        } finally { gate.resolve(); h.pendingIntentSaves.current.forEach((pending) => pending.resolve(false)); await generating; await flushCanvasProjectSaves(id).catch(() => {}); flow.cleanup(); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const stage of ["preparing", "submitting"]) for (const attempt of ["first", "backup"]) {
    test(`75-P3-1 ${kind}/${stage}/${attempt}PUT失败：保存清pending，配置重试只提交一次`, async () => {
        const id = `r75-save-${kind}-${stage}-${attempt}`, h = round63Canvas(id), config = h.configNode(kind); h.nodesRef.current = [config];
        const channel = h.config.channels.find((item: any) => item.id === "c-" + kind)!, names = [channel.models[0].name, kind === "video" ? "backup-2K" : "backup"];
        channel.models.push({ name: names[1], capabilities: [kind] }); const candidates = names.map((modelName) => ({ channelId: channel.id, modelId: channel.id + "::" + modelName, modelName, apiFormat: channel.apiFormat }));
        Object.assign(h.env, { requestImageJob, requestVideoJob, requestAudioJob, resolveGenerationModels: async () => candidates.map((item) => item.modelId), resolveUserModelCandidates: async () => candidates });
        const flow = round74SaveFlow(h, id), base = globalThis.fetch; let failed = false, posts = 0;
        globalThis.fetch = (async (url, options) => {
            if (String(url) === "/go-api/user/projects/" + id && options?.method === "PUT") {
                const project = JSON.parse(String(options.body)).project, phase = project.nodes.find((node: any) => node.metadata.generationSubmissionPending)?.metadata.generationSubmitPhase;
                if (!failed && phase === stage && (attempt === "first" || posts === 1)) { failed = true; return Response.json({ msg: stage + " save failed" }, { status: 500 }); } return Response.json({ code: 0 });
            }
            if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") {
                posts++; if (attempt === "backup" && !failed && posts === 1) return Response.json({ code: 429, msg: "first queue full" }, { status: 429 });
            }
            return base(url, options);
        }) as typeof fetch;
        try {
            await h.api.handleGenerateNode(config.id, kind, "original"); expect(h.posted).toEqual([]);
            const output = h.nodesRef.current.find((node) => node.id !== config.id)!; expect(output.metadata.status).toBe("error"); expect(output.metadata.generationSubmissionPending).toBe(false); expect((output.metadata as any).generationSubmitPhase).toBeUndefined(); expect(output.metadata.errorDetails).toContain(stage + " save failed");
            const saved = await round73SavedProject(h, id), restored = resetInterruptedGeneration(saved.nodes); expect(restored.find((node: any) => node.id === output.id).metadata).toMatchObject({ status: "error", generationSubmissionPending: false });
            await h.api.handleRetryNode(h.nodesRef.current.find((node) => node.id === config.id)!); expect(h.posted).toHaveLength(1); expect(posts).toBe(attempt === "first" ? 1 : 2); expect(h.cancelCalls).toEqual([]);
        } finally { await flushCanvasProjectSaves(id).catch(() => {}); flow.cleanup(); h.cleanup(); }
    });
}

test("75-P3-1 同批图片一项成功一项保存失败：配置重试仍拦截，失败项可单独重试", async () => {
    const id = "r75-partial", h = round63Canvas(id), config = h.configNode("image"); h.config.count = h.config.canvasImageCount = "2"; h.nodesRef.current = [config];
    const flow = round74SaveFlow(h, id), base = globalThis.fetch; let calls = 0, failed = false;
    h.env.requestImageJob = async (...args: any[]) => { const current = ++calls; if (current === 2) await round71Wait(() => h.nodesRef.current.some((node) => node.metadata.storageKey === "result-1")); return (requestImageJob as Function)(...args); };
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/user/projects/" + id && options?.method === "PUT") {
            const project = JSON.parse(String(options.body)).project;
            if (!failed && project.nodes.some((node: any) => node.metadata.storageKey === "result-1") && project.nodes.some((node: any) => node.metadata.generationSubmissionPending && node.metadata.generationSubmitPhase === "submitting")) { failed = true; return Response.json({ msg: "second save failed" }, { status: 500 }); }
            return Response.json({ code: 0 });
        }
        return base(url, options);
    }) as typeof fetch;
    try {
        await h.api.handleGenerateNode(config.id, "image", "original"); const item = h.nodesRef.current.find((node) => node.metadata.errorDetails?.includes("second save failed"))!;
        expect(item).toBeDefined(); expect(item.metadata.generationSubmissionPending).toBe(false); expect(h.posted).toHaveLength(1);
        const saved = await round73SavedProject(h, id); expect(saved.nodes.some((node: any) => node.metadata.storageKey === "result-1")).toBe(true); expect(saved.nodes.find((node: any) => node.id === item.id).metadata.generationSubmissionPending).toBe(false);
        await h.api.handleRetryNode(h.nodesRef.current.find((node) => node.id === config.id)!); expect(h.warnings.at(-1)).toContain("仅重试失败"); expect(h.posted).toHaveLength(1);
        await h.api.handleRetryNode(item); expect(h.posted).toHaveLength(2); expect(h.nodesRef.current.find((node) => node.id === item.id)?.metadata.status).toBe("success"); expect(h.cancelCalls).toEqual([]);
    } finally { await flushCanvasProjectSaves(id).catch(() => {}); flow.cleanup(); h.cleanup(); }
});

for (const kind of ["image", "video", "audio"] as const) for (const blocked of ["render", "put", "submit-put", "save-fails", "stop", "delete"]) {
    test(`74-P1-1 ${kind}/${blocked}候选B提交前必须真实保存B，刷新只查B`, async () => {
        const id = `r74-candidate-${kind}-${blocked}`, h = round63Canvas(id), config = h.configNode(kind); h.nodesRef.current = [config];
        const channel = h.config.channels.find((item: any) => item.id === "c-" + kind)!, original = channel.models[0].name;
        const second = kind === "video" ? "backup-2K" : original + "-backup"; channel.models.push({ name: second, capabilities: [kind] });
        const candidates = [original, second].map((name) => ({ channelId: channel.id, modelId: channel.id + "::" + name, modelName: name, apiFormat: channel.apiFormat }));
        Object.assign(h.env, { resolveGenerationModels: async () => candidates.map((item) => item.modelId), resolveUserModelCandidates: async () => candidates,
            requestImageJob, requestVideoJob, requestAudioJob });
        const flow = round74SaveFlow(h, id), base = globalThis.fetch, putGate = Promise.withResolvers<void>(), receipt = Promise.withResolvers<void>();
        const posts: string[] = [], events: string[] = [], saved: any[] = [], lookups: string[] = []; let putBlocked = false, cleaning = false, generating: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            const path = new URL(String(url), "http://test.invalid").pathname;
            if (path === "/go-api/user/projects/" + id && options?.method === "PUT") {
                const project = JSON.parse(String(options.body)).project, md = project.nodes.find((node: any) => node.metadata?.generationSubmissionPending)?.metadata;
                if (blocked !== "render" && posts.length === 1 && md?.generationSubmitId !== posts[0] && (blocked !== "submit-put" || md?.generationSubmitPhase === "submitting")) {
                    putBlocked = true; await putGate.promise;
                    if (blocked === "save-fails" && !cleaning) return Response.json({ msg: "save failed" }, { status: 500 });
                }
                saved.push(project); events.push("PUT:" + md?.generationSubmitId); return Response.json({ code: 0 });
            }
            if (path === "/go-api/generation/jobs" && options?.method === "POST") {
                const key = new Headers(options.headers).get("Idempotency-Key")!; posts.push(key); events.push("POST:" + key);
                if (posts.length === 1) { if (blocked === "render") flow.pause(); return Response.json({ code: 429, msg: "queue full" }, { status: 429 }); }
                const result = await base(url, options); await receipt.promise; return result;
            }
            return base(url, options);
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(config.id, kind, "original"); await round71Wait(() => posts.length >= 1);
            if (blocked === "render") { await new Promise((resolve) => setTimeout(resolve, 25)); expect(posts).toHaveLength(1); flow.release(); }
            else {
                await round71Wait(() => putBlocked); expect(posts).toHaveLength(1);
                if (blocked === "stop") h.api.stopGenerationByRunningId(config.id);
                if (blocked === "delete") h.api.deleteNodes(new Set([h.nodesRef.current.find((node) => node.metadata.generationSubmissionPending)!.id]));
                putGate.resolve();
                if (["save-fails", "stop", "delete"].includes(blocked)) {
                    await generating; expect(posts).toHaveLength(1); expect(h.cancelCalls).toEqual([]); expect(h.pendingIntentSaves.current.size).toBe(0);
                    if (blocked === "save-fails") expect(h.nodesRef.current.find((node) => node.id !== config.id)?.metadata.status).toBe("error");
                    return;
                }
            }
            await round71Wait(() => posts.length === 2); expect(posts[0]).not.toBe(posts[1]);
            expect(events.indexOf("PUT:" + posts[1])).toBeLessThan(events.indexOf("POST:" + posts[1]));
            const snapshot = saved.at(-1), output = snapshot.nodes.find((node: any) => node.id !== config.id);
            expect(output.metadata.generationSubmitId).toBe(posts[1]); expect(output.metadata.generationSubmitPhase).toBe("submitting");
            const restored = canvasHarness(); restored.env.projectId = id + "-restore"; restored.nodesRef.current = resetInterruptedGeneration(snapshot.nodes);
            round68Resume(restored, async (key) => { lookups.push(key); return { status: "found", job: makeJob("original-job") }; }); await new Promise((resolve) => setTimeout(resolve, 0));
            expect(lookups).toEqual([posts[1]!]); expect(restored.polls).toEqual([output.id]); expect(restored.cancelCalls).toEqual([]);
            receipt.resolve(); await generating; expect(posts).toHaveLength(2); expect(h.cancelCalls).toEqual([]);
        } finally { cleaning = true; flow.release(); putGate.resolve(); receipt.resolve(); await generating; await flushCanvasProjectSaves(id).catch(() => {}); flow.cleanup(); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const stage of ["save", "body", "unmounted"]) {
    test(`74-P2-1 ${kind}/${stage}准备快照刷新：不查号、可删除且不自动重发`, async () => {
        const id = `r74-preparing-${kind}-${stage}`, h = round63Canvas(id), config = h.configNode(kind); h.nodesRef.current = [config];
        const flow = round74SaveFlow(h, id), base = globalThis.fetch, gate = Promise.withResolvers<void>(); let snapshot: any, generating: Promise<void> | undefined;
        let building = false;
        if (stage !== "save") {
            const api = kind === "image" ? requestImageJob : kind === "video" ? requestVideoJob : requestAudioJob;
            h.env[`request${kind[0]!.toUpperCase() + kind.slice(1)}Job`] = async (...args: any[]) => { building = true; await gate.promise; return (api as Function)(...args); };
        }
        globalThis.fetch = (async (url, options) => {
            if (String(url) === "/go-api/user/projects/" + id && options?.method === "PUT") { snapshot = JSON.parse(String(options.body)).project; if (stage === "save") await gate.promise; return Response.json({ code: 0 }); }
            return base(url, options);
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(config.id, kind, "original"); await round71Wait(() => Boolean(snapshot) && (stage === "save" || building)); expect(h.posted).toEqual([]);
            expect(snapshot.nodes.find((node: any) => node.metadata.generationSubmissionPending).metadata.generationSubmitPhase).toBe("preparing");
            const restored = canvasHarness(); restored.env.projectId = id + "-restore"; restored.nodesRef.current = resetInterruptedGeneration(snapshot.nodes);
            const child = restored.nodesRef.current.find((node) => node.id !== config.id)!; let lookups = 0;
            round68Resume(restored, async () => { lookups++; return { status: "timeout" }; }); await new Promise((resolve) => setTimeout(resolve, 0));
            expect(lookups).toBe(0); expect(restored.nodesRef.current.find((node) => node.id === child.id)?.metadata.generationSubmissionPending).toBeFalsy();
            restored.api.deleteNodes(new Set([child.id])); expect(restored.nodesRef.current.some((node) => node.id === child.id)).toBe(false); expect(restored.cancelCalls).toEqual([]);
            if (stage === "unmounted") { (h.env.canvasUnmountedRef as any).current = true; h.env.setNodes = () => {}; }
            else h.api.deleteNodes(new Set([h.nodesRef.current.find((node) => node.id !== config.id)!.id]));
            let finished = false; void generating.then(() => { finished = true; }); gate.resolve(); await round71Wait(() => finished); await generating; expect(h.posted).toEqual([]);
        } finally { gate.resolve(); flow.release(); h.pendingIntentSaves.current.forEach((pending) => pending.resolve(false)); await generating; await flushCanvasProjectSaves(id).catch(() => {}); flow.cleanup(); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio", "text"] as const) for (const delivered of [0, 90, 210]) for (const deleted of [0, 90, 210]) {
    test(`74-P2-2 ${kind}/${delivered}/${deleted}ms删除快速撤销：恢复正文、键、连线和父状态`, async () => {
        const id = `r74-history-${kind}-${delivered}-${deleted}`, h = round63Canvas(id), config = h.configNode(kind, { textCount: 2 }); h.nodesRef.current = [config];
        const history = round70History(h), base = globalThis.fetch, gate = Promise.withResolvers<void>(); let entered = 0, generating: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            if (options?.method === "POST" && (String(url).startsWith("/go-api/generation/jobs?") || String(url).startsWith("/api/ai-proxy"))) { entered++; await gate.promise; }
            return base(url, options);
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(config.id, kind, "original"); await round71Wait(() => entered === (kind === "text" ? 2 : 1)); await history.commit(); gate.resolve(); await generating;
            if (delivered) await new Promise((resolve) => setTimeout(resolve, delivered)); const nodes = structuredClone(h.nodesRef.current), links = structuredClone((h.env.connectionsRef as any).current), output = nodes.find((node) => node.id !== config.id)!;
            h.api.deleteNodes(new Set([output.id])); if (deleted) await new Promise((resolve) => setTimeout(resolve, deleted)); await history.undo();
            expect(h.nodesRef.current).toEqual(nodes); expect((h.env.connectionsRef as any).current).toEqual(links);
            const saved = await round73SavedProject(h, id); expect(saved.nodes.find((node: any) => node.id === output.id).metadata).toMatchObject(kind === "text" ? { content: "answer", status: "success" } : { storageKey: "result-1", status: "success" });
            expect(saved.connections).toEqual(links); await history.redo(); expect(h.nodesRef.current.some((node) => node.id === output.id)).toBe(false); await history.undo(); expect(h.nodesRef.current).toEqual(nodes);
            expect(h.cancelCalls).toEqual([]); expect(entered).toBe(kind === "text" ? 2 : 1);
        } finally { gate.resolve(); await generating; history.cleanup(); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) {
    test(`74-P2-1 ${kind}已发POST丢回执：404不等于准备中，按原号接回迟到成功`, async () => {
        const id = `r74-late-${kind}`, saved = await round73PendingProject(kind, id), h = round71Media(id, kind), gate = Promise.withResolvers<void>(), base = globalThis.fetch;
        h.env.projectId = id; h.nodesRef.current = resetInterruptedGeneration(saved.project.nodes); h.jobs.set(saved.job.id, saved.job); h.getGate.resolve();
        const key = h.output()!.metadata.generationSubmitId!, nodeId = h.output()!.id, lookups: string[] = [];
        globalThis.fetch = (async (url, options) => {
            if (String(url).startsWith("/go-api/generation/jobs/by-submit/")) {
                lookups.push(String(url)); if (lookups.length === 1) return Response.json({ code: 404 }, { status: 404 });
                await gate.promise; return Response.json({ code: 0, data: saved.job });
            }
            return base(url, options);
        }) as typeof fetch;
        try {
            expect(h.output()?.metadata.generationSubmitPhase).toBe("submitting");
            round68Resume(h, (submitId) => pollGenerationBySubmitId(submitId, { timeoutMs: 1000, intervalMs: 5 })); await round71Wait(() => lookups.length === 2);
            h.api.deleteNodes(new Set([nodeId])); expect(h.output()?.id).toBe(nodeId); expect(h.warnings.at(-1)).toContain("回执");
            gate.resolve(); await round71Wait(() => h.output()?.metadata.status === "success"); expect(h.output()?.metadata.storageKey).toBe("result-1");
            expect(lookups).toEqual([`/go-api/generation/jobs/by-submit/${encodeURIComponent(key)}`, `/go-api/generation/jobs/by-submit/${encodeURIComponent(key)}`]);
            expect(h.gets).toHaveLength(1); expect(h.posted).toEqual([]); expect(h.cancels).toEqual([]);
        } finally { gate.resolve(); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio", "text"] as const) for (const delay of [0, 90, 210]) {
    test(`74-P2-2 ${kind}/${delay}ms刚加载且历史为空：删除第一次撤销就恢复原内容和连接`, async () => {
        const id = `r74-empty-history-${kind}-${delay}`, h = round63Canvas(id), config = h.configNode(kind, { textCount: 2 }); h.nodesRef.current = [config];
        await h.api.handleGenerateNode(config.id, kind, "original"); const nodes = structuredClone(h.nodesRef.current), links = structuredClone((h.env.connectionsRef as any).current), output = nodes.find((node) => node.id !== config.id)!;
        const history = round70History(h);
        try {
            expect(history.historyRef.current.past).toHaveLength(0); h.api.deleteNodes(new Set([output.id])); if (delay) await new Promise((resolve) => setTimeout(resolve, delay)); await history.undo();
            expect(h.nodesRef.current).toEqual(nodes); expect((h.env.connectionsRef as any).current).toEqual(links); await history.redo(); expect(h.nodesRef.current.some((node) => node.id === output.id)).toBe(false);
            await history.undo(); expect(h.nodesRef.current).toEqual(nodes); expect(kind === "text" ? h.textRequests.length : h.posted.length).toBe(kind === "text" ? 2 : 1); expect(h.cancelCalls).toEqual([]);
        } finally { history.cleanup(); h.cleanup(); }
    });
}

test("74-P1-1 批量兄弟独立保存提交号：A切备用等待PUT时兄弟仍成功", async () => {
    const id = "r74-siblings", h = round63Canvas(id), config = h.configNode("image"); h.config.count = h.config.canvasImageCount = "2"; h.nodesRef.current = [config];
    const channel = h.config.channels.find((item: any) => item.id === "c-image")!; channel.models.push({ name: "pic-backup", capabilities: ["image"] });
    const candidates = ["pic", "pic-backup"].map((modelName) => ({ channelId: channel.id, modelId: channel.id + "::" + modelName, modelName, apiFormat: "openai" }));
    Object.assign(h.env, { requestImageJob, resolveGenerationModels: async () => candidates.map((item) => item.modelId), resolveUserModelCandidates: async () => candidates });
    const flow = round74SaveFlow(h, id), base = globalThis.fetch, gate = Promise.withResolvers<void>(); let firstKey = "", targetId = "", blocked = false, latest: any, posts = 0, generating: Promise<void> | undefined;
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/user/projects/" + id && options?.method === "PUT") {
            const project = JSON.parse(String(options.body)).project;
            const target = project.nodes.find((node: any) => node.id === targetId);
            if (target?.metadata.generationSubmissionPending && target.metadata.generationSubmitId !== firstKey) { blocked = true; await gate.promise; }
            latest = project; return Response.json({ code: 0 });
        }
        if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") {
            const key = new Headers(options.headers).get("Idempotency-Key")!; posts++;
            const target = latest.nodes.find((node: any) => node.metadata.generationSubmitId === key);
            expect(target?.metadata.generationSubmitPhase).toBe("submitting");
            if (!firstKey) { firstKey = key; targetId = target.id; return Response.json({ code: 429, msg: "queue full" }, { status: 429 }); }
        }
        return base(url, options);
    }) as typeof fetch;
    try {
        generating = h.api.handleGenerateNode(config.id, "image", "original"); await round71Wait(() => blocked);
        await round71Wait(() => h.nodesRef.current.some((node) => node.id !== targetId && node.metadata?.status === "success" && node.metadata?.storageKey)); expect(posts).toBe(2);
        gate.resolve(); await generating; expect(posts).toBe(3); expect(h.nodesRef.current.filter((node) => node.metadata?.batchRootId && node.metadata.status === "success")).toHaveLength(2); expect(h.cancelCalls).toEqual([]);
    } finally { gate.resolve(); flow.release(); await generating; await flushCanvasProjectSaves(id).catch(() => {}); flow.cleanup(); h.cleanup(); }
});

async function round73SavedProject(h: ReturnType<typeof canvasHarness>, id: string) {
    const base = globalThis.fetch; let saved: any;
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/user/projects/" + encodeURIComponent(id) && options?.method === "PUT") {
            saved = JSON.parse(String(options.body)).project; return Response.json({ code: 0 });
        }
        return base(url, options);
    }) as typeof fetch;
    try {
        queueCanvasProjectSave({ id, title: "test", nodes: h.nodesRef.current, connections: (h.env.connectionsRef as any).current, chatSessions: [], activeChatId: null, backgroundMode: "lines", showImageInfo: false, viewport: { x: 0, y: 0, k: 1 }, createdAt: "", updatedAt: "" });
        await flushCanvasProjectSaves(id); expect(saved).toBeDefined(); return JSON.parse(JSON.stringify(saved));
    } finally { globalThis.fetch = base; }
}

async function round73PendingProject(kind: "image" | "video" | "audio", id: string) {
    const h = round71Media(id + "-source", kind), gate = Promise.withResolvers<void>(), base = globalThis.fetch;
    let entered = false, generating: Promise<void> | undefined;
    globalThis.fetch = (async (url, options) => {
        const response = await base(url, options);
        if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") { entered = true; await gate.promise; }
        return response;
    }) as typeof fetch;
    try {
        generating = h.api.handleGenerateNode(h.config.id, kind, "original"); await round71Wait(() => entered);
        return { project: await round73SavedProject(h, id + "-snapshot"), job: structuredClone(h.jobs.get("r60-1")!) };
    } finally { gate.resolve(); h.getGate.resolve(); await generating; h.cleanup(); }
}

for (const kind of ["image", "video", "audio"] as const) for (const result of ["found", "timeout", "expired"] as const) for (const action of ["resize", "delete-before", "delete-after"]) {
    test(`73-P1-1 ${kind}/${result}/${action}真实PUT刷新查号：历史不丢pending，删除等待明确回执`, async () => {
        const id = `r73-refresh-${kind}-${result}-${action}`, saved = await round73PendingProject(kind, id), h = round71Media(id, kind);
        h.nodesRef.current = resetInterruptedGeneration(saved.project.nodes); (h.env.connectionsRef as any).current = saved.project.connections;
        h.jobs.set(saved.job.id, saved.job); h.getGate.resolve(); const history = round70History(h), gate = Promise.withResolvers<void>(), base = globalThis.fetch;
        const lookups: string[] = []; let lookupFinished = false;
        const childId = h.output()!.id, submitId = h.output()!.metadata.generationSubmitId!;
        globalThis.fetch = (async (url, options) => {
            if (String(url).startsWith("/go-api/generation/jobs/by-submit/")) {
                lookups.push(String(url)); await gate.promise;
                return result === "found" ? Response.json({ code: 0, data: saved.job }) : Response.json({ code: result === "expired" ? 410 : 404, msg: result }, { status: result === "expired" ? 410 : 404 });
            }
            return base(url, options);
        }) as typeof fetch;
        const resize = runInSandbox<Function>(sliceBetween(fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n"), "    const handleNodeResize =", "    const handleNodeResizeStart ="), h.env, "handleNodeResize");
        try {
            round68Resume(h, async (key) => {
                expect(key).toBe(submitId); const value = await pollGenerationBySubmitId(key, { timeoutMs: 0, intervalMs: 1 }); lookupFinished = true; return value;
            });
            await round71Wait(() => lookups.length > 0);
            if (action === "resize") {
                const original = structuredClone(h.nodesRef.current.find((node) => node.id === h.config.id)!);
                resize(h.config.id, 525, 360); await history.commit(); await history.undo();
                expect(h.nodesRef.current.find((node) => node.id === h.config.id)!.width).toBe(original.width);
                expect(h.output()?.metadata.generationSubmissionPending).toBe(true);
                await history.redo(); expect(h.output()?.metadata.generationSubmissionPending).toBe(true);
            } else if (action === "delete-before") {
                h.api.deleteNodes(new Set([childId])); expect(h.output()?.id).toBe(childId); expect(h.warnings.at(-1)).toContain("回执");
            }
            gate.resolve(); await round71Wait(() => lookupFinished); await new Promise((resolve) => setTimeout(resolve, 0));
            if (result === "found") {
                await round71Wait(() => h.output()?.metadata.status === "success");
                expect(h.output()?.metadata.storageKey).toBe("result-1"); expect(h.gets).toEqual([saved.job.id]);
            } else if (result === "expired") {
                expect(h.output()?.metadata.status).toBe("error"); expect(h.output()?.metadata.generationSubmissionPending).toBe(false); expect(h.output()?.metadata.errorDetails).toContain("过期");
            } else {
                expect(h.output()?.metadata.generationSubmissionPending).toBe(true);
                resize(h.config.id, 530, 370); await history.commit(); await history.undo(); expect(h.output()?.metadata.generationSubmissionPending).toBe(true);
            }
            if (action === "delete-after") {
                h.api.deleteNodes(new Set([childId]));
                if (result === "timeout") { expect(h.output()?.id).toBe(childId); expect(h.warnings.at(-1)).toContain("回执"); }
                else { await history.commit(); await history.undo(); expect(h.output()?.id).toBe(childId); }
            }
            const persisted = await round73SavedProject(h, id);
            expect(persisted.nodes.find((node: any) => node.id === childId).metadata).toMatchObject(result === "found" ? { status: "success", storageKey: "result-1" } : result === "expired" ? { status: "error", generationSubmissionPending: false } : { status: "loading", generationSubmissionPending: true, generationSubmitId: submitId });
            expect(lookups).toHaveLength(1); expect(h.posted).toEqual([]); expect(h.cancels).toEqual([]);
        } finally { gate.resolve(); history.cleanup(); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const selection of ["all", "mixed", "lines"]) {
    test(`73-P2-1 ${kind}/${selection}实际Delete及PUT：整次拦截不修改任何连线，单独删线正常`, async () => {
        const id = `r73-connections-${kind}-${selection}`, h = round71Media(id, kind), gate = Promise.withResolvers<void>(), base = globalThis.fetch;
        let entered = false, generating: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            const response = await base(url, options);
            if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") { entered = true; await gate.promise; }
            return response;
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(h.config.id, kind, "original"); await round71Wait(() => entered);
            const links = h.env.connectionsRef as any; links.current = [...links.current, { id: "other", fromNodeId: "A", toNodeId: "B" }];
            const nodes = structuredClone(h.nodesRef.current), connections = structuredClone(links.current), childId = h.output()!.id;
            (h.env.selectedNodeIdsRef as any).current = new Set(selection === "all" ? nodes.map((node) => node.id) : selection === "mixed" ? [childId] : []);
            (h.env.selectedConnectionIdsRef as any).current = new Set(connections.map((link: any) => link.id));
            h.api.deleteSelection();
            expect(h.nodesRef.current).toEqual(nodes); expect(links.current).toEqual(selection === "lines" ? [] : connections);
            const persisted = await round73SavedProject(h, id); expect(persisted.connections).toEqual(selection === "lines" ? [] : connections);
            gate.resolve(); h.getGate.resolve(); await generating;
            (h.env.selectedNodeIdsRef as any).current = new Set([childId]); h.api.deleteSelection();
            expect(h.nodesRef.current.some((node) => node.id === childId)).toBe(false); expect(h.cancels).toEqual([]); expect(h.posted).toHaveLength(1);
        } finally { gate.resolve(); h.getGate.resolve(); await generating; h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio", "text"] as const) for (const delay of [0, 90, 210]) for (const result of ["success", "error"]) {
    test(`73-P2-2 ${kind}/${delay}ms/${result}终态刚交付删除撤销：保留正文、键和父子状态`, async () => {
        const id = `r73-terminal-${kind}-${delay}-${result}`, h = round63Canvas(id), config = h.configNode(kind, { textCount: 2 });
        h.nodesRef.current = [config]; const history = round70History(h), gate = Promise.withResolvers<void>(), base = globalThis.fetch;
        let entered = 0, generating: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            if (options?.method === "POST" && (String(url).startsWith("/go-api/generation/jobs?") || String(url).startsWith("/api/ai-proxy"))) {
                entered++; await gate.promise;
                if (result === "error") return Response.json({ code: 403, msg: "original failure" }, { status: 403 });
            }
            return base(url, options);
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(config.id, kind, "original"); await round71Wait(() => entered === (kind === "text" ? 2 : 1)); await history.commit();
            gate.resolve(); await generating; const output = h.nodesRef.current.find((node) => node.id !== config.id)!;
            expect(output.metadata.status).toBe(result); const before = structuredClone(h.nodesRef.current); if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
            h.api.deleteNodes(new Set([output.id])); await history.commit(); await history.undo();
            expect(h.nodesRef.current).toEqual(before);
            const persisted = await round73SavedProject(h, id), restored = resetInterruptedGeneration(persisted.nodes);
            expect(restored.find((node) => node.id === output.id)?.metadata).toMatchObject(kind === "text" && result === "success" ? { status: "success", content: "answer" } : result === "success" ? { status: "success", storageKey: "result-1" } : { status: "error" });
            expect(persisted.nodes.find((node: any) => node.id === config.id).metadata.status).toBe(before.find((node) => node.id === config.id)!.metadata.status);
            if (kind === "text") expect(persisted.nodes.find((node: any) => node.id === config.id).metadata.status).toBe(result);
            await history.redo(); expect(h.nodesRef.current.some((node) => node.id === output.id)).toBe(false); await history.undo(); expect(h.nodesRef.current).toEqual(before);
            expect(entered).toBe(kind === "text" ? 2 : 1); expect(h.cancelCalls).toEqual([]);
        } finally { gate.resolve(); await generating; history.cleanup(); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio", "text"] as const) {
    test(`73-P2-2 ${kind}成功后编辑再立即删除：撤销删除保留编辑，继续撤销仅还原编辑`, async () => {
        const id = `r73-edited-${kind}`, h = round63Canvas(id), config = h.configNode(kind); h.nodesRef.current = [config]; const history = round70History(h);
        const page = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n");
        const resize = runInSandbox<Function>(sliceBetween(page, "    const handleNodeResize =", "    const handleNodeResizeStart ="), h.env, "handleNodeResize");
        try {
            await h.api.handleGenerateNode(config.id, kind, "original"); await history.commit(); const output = h.nodesRef.current.find((node) => node.id !== config.id)!, original = structuredClone(output);
            if (kind === "text") h.api.handleNodeContentChange(output.id, "user edited answer"); else resize(output.id, 230, 170, { x: 700, y: 300 });
            const edited = structuredClone(h.nodesRef.current.find((node) => node.id === output.id));
            h.api.deleteNodes(new Set([output.id])); await history.commit(); await history.undo(); expect(h.nodesRef.current.find((node) => node.id === output.id)).toEqual(edited);
            const saved = await round73SavedProject(h, id); expect(saved.nodes.find((node: any) => node.id === output.id)).toMatchObject(kind === "text" ? { metadata: { content: "user edited answer", status: "success" } } : { width: 230, height: 170, position: { x: 700, y: 300 }, metadata: { storageKey: "result-1" } });
            await history.undo(); expect(h.nodesRef.current.find((node) => node.id === output.id)).toEqual(original);
            await history.redo(); expect(h.nodesRef.current.find((node) => node.id === output.id)).toEqual(edited); expect(h.cancelCalls).toEqual([]);
            expect(kind === "text" ? h.textRequests.length : h.posted.length).toBe(1);
        } finally { history.cleanup(); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const changed of ["operation", "submit", "task"]) {
    test(`73-P1-1 ${kind}/${changed}刷新查号晚于新操作：拒绝旧回执，不查询或取消新任务`, async () => {
        const id = `r73-stale-${kind}-${changed}`, saved = await round73PendingProject(kind, id), h = round71Media(id, kind), gate = Promise.withResolvers<any>();
        h.nodesRef.current = resetInterruptedGeneration(saved.project.nodes); const childId = h.output()!.id;
        try {
            round68Resume(h, async () => gate.promise);
            h.nodesRef.current = h.nodesRef.current.map((node) => node.id !== childId ? node : { ...node, metadata: { ...node.metadata,
                ...(changed === "operation" ? { generationOperationId: "new-operation" } : changed === "submit" ? { generationSubmitId: "new-submit" } : { generationSubmissionPending: false, generationTask: { id: "new-job", provider: "job", kind, model: "new-model", phase: "waiting", createdAt: 1 } }) } } as any);
            const expected = structuredClone(h.nodesRef.current); gate.resolve({ status: "found", job: saved.job }); await new Promise((resolve) => setTimeout(resolve, 0));
            expect(h.nodesRef.current).toEqual(expected); expect(h.gets).toEqual([]); expect(h.cancels).toEqual([]); expect(h.posted).toEqual([]);
        } finally { gate.resolve({ status: "timeout" }); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const result of ["found", "expired"]) {
    test(`73-P1-1 ${kind}/${result}查号已返回但React尚未提交：删除仍等待，不落入准备态`, async () => {
        const id = `r73-react-${kind}-${result}`, saved = await round73PendingProject(kind, id), h = round71Media(id, kind), gate = Promise.withResolvers<any>();
        h.nodesRef.current = resetInterruptedGeneration(saved.project.nodes); h.jobs.set(saved.job.id, saved.job); h.getGate.resolve();
        const history = round70History(h), childId = h.output()!.id, commit = h.env.setNodes as Function, writes: any[] = [];
        h.env.setNodes = (update: any) => { writes.push(update); };
        try {
            round68Resume(h, async () => gate.promise); gate.resolve(result === "found" ? { status: "found", job: saved.job } : { status: "expired" });
            await round71Wait(() => writes.length > 0); h.api.deleteNodes(new Set([childId]));
            expect(h.warnings.at(-1)).toContain("回执"); expect(writes).toHaveLength(1); expect(h.output()?.metadata.generationSubmissionPending).toBe(true);
            h.env.setNodes = commit; writes.forEach((update) => commit(update));
            const page = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n");
            runInSandbox(sliceBetween(page, "    useLayoutEffect(() => {\n        nodesRef.current = nodes;", "    useLayoutEffect(() => {\n        selectionBoxRef.current"), { ...h.env, nodes: h.nodesRef.current, connections: (h.env.connectionsRef as any).current,
                selectedNodeIds: new Set(), selectedConnectionIds: new Set(), useLayoutEffect: (fn: Function) => fn(),
                ...Object.fromEntries(["viewport", "connectingParams", "connectionTargetNodeId", "pendingConnectionCreate"].flatMap((key) => [[key, null], [key + "Ref", { current: null }]])) }, "undefined");
            expect((h.env.recoveringCanvasSubmissionsRef as any).current.size).toBe(0);
            if (result === "found") await round71Wait(() => h.output()?.metadata.status === "success"); else expect(h.output()?.metadata.status).toBe("error");
            expect(h.cancels).toEqual([]); expect(h.posted).toEqual([]);
        } finally { gate.resolve({ status: "timeout" }); h.env.setNodes = commit; history.cleanup(); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) {
    test(`73-P2-2 ${kind}原POST回执已登记但绑定未渲染时删除：撤销只读接回原号`, async () => {
        const id = `r73-original-react-${kind}`, h = round71Media(id, kind), history = round70History(h), gate = Promise.withResolvers<void>(), base = globalThis.fetch;
        const commit = h.env.setNodes as Function, writes: any[] = []; let entered = false, generating: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            const response = await base(url, options);
            if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") { entered = true; await gate.promise; }
            return response;
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(h.config.id, kind, "original"); await round71Wait(() => entered); await history.commit(); const childId = h.output()!.id;
            h.env.setNodes = (update: any) => writes.push(update); gate.resolve(); await round71Wait(() => h.gets.length === 1);
            expect(h.output()?.metadata.generationTask).toBeUndefined(); expect((h.requests.current.get(childId) as any)?.owner?.task.id).toBe("r60-1");
            h.api.deleteNodes(new Set([childId])); h.env.setNodes = commit; writes.forEach((update) => commit(update)); await history.commit();
            expect(h.output()).toBeUndefined(); h.getGate.resolve(); await generating; await history.undo();
            await round71Wait(() => h.output()?.metadata.status === "success"); expect(h.output()?.metadata.storageKey).toBe("result-1");
            const persisted = await round73SavedProject(h, id); expect(persisted.nodes.find((node: any) => node.id === childId).metadata.storageKey).toBe("result-1");
            expect(h.gets).toHaveLength(2); expect(h.posted).toHaveLength(1); expect(h.cancels).toEqual([]);
        } finally { gate.resolve(); h.getGate.resolve(); h.env.setNodes = commit; await generating; history.cleanup(); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const stage of ["preparing", "receipt", "lost", "polling"]) {
    test(`72-P1-1 ${kind}/${stage}真实Delete：删除不是停止，零取消、零重发`, async () => {
        const h = round71Media(`r72-delete-${kind}-${stage}`, kind), confirm = round66Confirm(h);
        const gate = Promise.withResolvers<void>(), base = globalThis.fetch;
        const lookup: string[] = []; let postSubmitId: string | null = null;
        let entered = false, generating: Promise<void> | undefined;
        Object.assign(h.env, { requestImageJob, requestVideoJob, requestAudioJob, getGenerationJobBySubmitId });
        if (stage === "preparing") h.env.flushCanvasProjectSaves = async () => { entered = true; await gate.promise; };
        globalThis.fetch = (async (url, options) => {
            if (String(url).startsWith("/go-api/generation/jobs/by-submit/")) {
                lookup.push(decodeURIComponent(String(url).split("/").at(-1)!));
                return Response.json({ code: 0, data: h.jobs.get("r60-1") });
            }
            if (options?.method === "POST") postSubmitId = new Headers(options.headers).get("Idempotency-Key");
            const response = await base(url, options);
            if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST" && stage !== "polling") {
                entered = true; await gate.promise;
                if (stage === "lost") throw new TypeError("Failed to fetch");
            }
            return response;
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(h.config.id, kind, "original");
            await round71Wait(() => stage === "polling" ? h.gets.length === 1 : entered);
            const childId = h.output()!.id;
            (h.env.selectedNodeIdsRef as any).current = new Set([childId]); h.api.deleteSelection();
            if (stage === "receipt" || stage === "lost") {
                expect(h.output()?.id).toBe(childId); expect(h.warnings.at(-1)).toContain("回执");
            } else expect(h.nodesRef.current.some((node) => node.id === childId)).toBe(false);
            gate.resolve(); h.getGate.resolve(); await generating;
            if (stage === "receipt" || stage === "lost") expect(h.output()?.metadata.status).toBe("success");
            expect(h.posted).toHaveLength(stage === "preparing" ? 0 : 1);
            expect(h.cancels).toEqual([]); expect(confirm.dialogs).toEqual([]);
            if (stage === "lost") { expect(postSubmitId).toBeTruthy(); expect(lookup).toEqual([postSubmitId!]); }
            expect(h.requests.current.size).toBe(0); expect(h.pendingIntentSaves.current.size).toBe(0);
        } finally { gate.resolve(); h.getGate.resolve(); h.cancelGate.resolve(); await generating; h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) {
    test(`72-P1-1 ${kind}回执未知时真正停止仍需确认，删除被阻止后继续生成`, async () => {
        const h = round71Media(`r72-stop-${kind}`, kind), confirm = round66Confirm(h), gate = Promise.withResolvers<void>(), base = globalThis.fetch;
        let entered = false, generating: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            const response = await base(url, options);
            if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") {
                const envelope = await response.clone().json();
                h.jobs.set(envelope.data.id, { ...envelope.data, status: "running", storageKeys: [] }); entered = true; await gate.promise;
            }
            return response;
        }) as typeof fetch;
        h.env.getGenerationJobBySubmitId = async () => h.jobs.get("r60-1");
        try {
            generating = h.api.handleGenerateNode(h.config.id, kind, "original"); await round71Wait(() => entered);
            const childId = h.output()!.id; h.api.deleteNodes(new Set([childId])); expect(h.output()?.id).toBe(childId);
            h.jobs.set(h.output()!.metadata.generationSubmitId!, h.jobs.get("r60-1")!);
            round66PanelButton(h, h.nodesRef.current.find((node) => node.id === h.config.id)!).props.onClick(); await round71Wait(() => confirm.dialogs.length === 1);
            expect(h.cancels).toEqual([]); expect([...h.api.canvasOperationHandoffs.values()].some((item) => item.cancellationPending)).toBe(false);
            confirm.dialogs[0]!.resolve(false); await new Promise((resolve) => setTimeout(resolve, 5));
            expect(h.cancels).toEqual([]);
            round66PanelButton(h, h.nodesRef.current.find((node) => node.id === h.config.id)!).props.onClick(); await round71Wait(() => confirm.dialogs.length === 2);
            h.jobs.set("r60-1", { ...h.jobs.get("r60-1")!, status: "cancelled" });
            confirm.dialogs[1]!.resolve(true); await new Promise((resolve) => setTimeout(resolve, 5));
            gate.resolve(); h.getGate.resolve(); h.cancelGate.resolve(); await generating; await round71Wait(() => h.cancels.length === 1);
            expect(h.posted).toHaveLength(1); expect(h.cancels).toEqual(["r60-1"]);
        } finally { gate.resolve(); h.getGate.resolve(); h.cancelGate.resolve(); await generating; h.cleanup(); }
    });
}

test("72-P1-1 批量图片回执未知时删除单项：保留两个目标，兄弟任务不取消或重发", async () => {
    const h = round63Canvas("r72-siblings"), config = h.configNode("image"), gate = Promise.withResolvers<void>(), base = globalThis.fetch;
    h.config.count = h.config.canvasImageCount = "2"; h.nodesRef.current = [config];
    Object.assign(h.env, { requestImageJob }); let receipts = 0, generating: Promise<void> | undefined;
    globalThis.fetch = (async (url, options) => {
        const response = await base(url, options);
        if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") { receipts++; await gate.promise; }
        return response;
    }) as typeof fetch;
    try {
        generating = h.api.handleGenerateNode(config.id, "image", "original"); await round71Wait(() => receipts === 2);
        const outputs = h.nodesRef.current.filter((node) => node.metadata.generationSubmissionPending), ids = outputs.map((node) => node.id);
        h.api.deleteNodes(new Set([ids[0]!])); expect(h.nodesRef.current.filter((node) => ids.includes(node.id))).toHaveLength(2);
        gate.resolve(); await generating;
        expect(h.nodesRef.current.filter((node) => ids.includes(node.id) && node.metadata.status === "success")).toHaveLength(2);
        expect(h.posted).toHaveLength(2); expect(h.cancelCalls).toEqual([]);
    } finally { gate.resolve(); await generating; h.cleanup(); }
});

for (const kind of ["image", "video", "audio"] as const) for (const delay of [0, 90, 210]) for (const order of ["before", "after"]) for (const result of ["succeeded", "failed"]) {
    test(`72-P2-1 ${kind}/${delay}ms/${order}/${result}删除撤销：历史立即保留原jobId`, async () => {
        const id = `r72-receipt-${kind}-${delay}-${order}-${result}`, h = round71Media(id, kind), history = round70History(h);
        const gate = Promise.withResolvers<void>(), base = globalThis.fetch; let entered = false, generating: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            const response = await base(url, options);
            if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") { entered = true; await gate.promise; }
            return response;
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(h.config.id, kind, "original"); await round71Wait(() => entered); await history.commit();
            const childId = h.output()!.id; gate.resolve(); await round71Wait(() => h.gets.length === 1);
            if (delay) await new Promise((resolve) => setTimeout(resolve, delay));
            h.api.deleteNodes(new Set([childId])); await history.commit();
            if (result === "failed") h.jobs.set("r60-1", { ...h.jobs.get("r60-1")!, status: "failed", storageKeys: [], errorMessage: "upstream failed" });
            if (order === "before") await history.undo();
            h.getGate.resolve(); await generating; if (order === "after") await history.undo();
            await round71Wait(() => h.output()?.metadata.status === (result === "succeeded" ? "success" : "error"));
            const saved = await round68SavedNodes(h, id), output = saved.find((node) => node.id === childId)!;
            expect(output.metadata.status).toBe(result === "succeeded" ? "success" : "error");
            if (result === "succeeded") expect(output.metadata.storageKey).toBe("result-1"); else expect(output.metadata.errorDetails).toContain("upstream failed");
            expect(output.metadata.generationTask).toBeUndefined(); expect(output.metadata.generationSubmissionPending).toBeFalsy();
            const restored = canvasHarness(); restored.nodesRef.current = resetInterruptedGeneration(saved); round68Resume(restored);
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(restored.cancelCalls).toEqual([]); expect(restored.polls).toEqual([]);
            expect(h.gets).toHaveLength(order === "before" ? 1 : 2); expect(h.cancels).toEqual([]); expect(h.posted).toHaveLength(1);
        } finally { gate.resolve(); h.getGate.resolve(); await generating; history.cleanup(); h.cleanup(); }
    });
}

for (const ratio of ["9:16", "16:9"]) for (const order of ["waiting", "moved-before-success", "moved-after-success"]) {
    test(`72-P2-2 ${ratio}/${order}真实拖动撤销：各快照保留自己的中心和适配尺寸`, async () => {
        const id = `r72-drag-${ratio.replace(":", "-")}-${order}`, h = round71Media(id, "image");
        Object.assign(h.env, { fitNodeSize, nodeSizeFromRatio, NODE_DEFAULT_SIZE, buildImageGenerationMetadata }); h.config.size = ratio;
        const history = round70History(h); let generating: Promise<void> | undefined;
        const page = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n");
        const dragRef = { current: {} as any };
        const drag = runInSandbox<Function>(sliceBetween(page, "    const finishNodeDrag =", "    const handleGlobalMouseMove ="), {
            ...h.env, dragRef, rafRef: { current: null }, viewportRef: { current: { x: 0, y: 0, k: 1 } }, historyPausedRef: { current: false },
            nodeDraggingRef: { current: false }, selectionMode: false, setIsNodeDragging: () => {}, setDropTargetGroupId: () => {},
            findGroupDropTarget: () => null, findContainingGroupId: () => undefined,
        }, "finishNodeDrag");
        const geometry = (node: any) => ({ width: node.width, height: node.height, position: { ...node.position } });
        const center = (node: any) => ({ x: node.position.x + node.width / 2, y: node.position.y + node.height / 2 });
        const move = () => {
            const node = h.output()!;
            dragRef.current = { isDraggingNode: true, hasMoved: true, startX: 0, startY: 0, initialSelectedNodes: [{ id: node.id, x: node.position.x, y: node.position.y }] };
            drag(260, 100);
        };
        try {
            generating = h.api.handleGenerateNode(h.config.id, "image", "original"); await round71Wait(() => h.gets.length === 1); await history.commit();
            const original = geometry(h.output()), originalCenter = center(h.output());
            const job = h.jobs.get("r60-1")!; job.storageKeys![0] = { ...job.storageKeys![0]!, width: ratio === "9:16" ? 360 : 640, height: ratio === "9:16" ? 640 : 360 };
            if (order !== "moved-after-success") { move(); await history.commit(); }
            if (order === "waiting") {
                await history.undo(); expect(geometry(h.output())).toEqual(original);
                const saved = await round68SavedNodes(h, id); expect(saved.find((node) => node.id === h.output()?.id)?.position).toEqual(original.position);
                await history.redo(); expect(h.output()!.position).toEqual({ x: original.position.x + 260, y: original.position.y + 100 });
            }
            h.getGate.resolve(); await generating; await history.commit();
            if (order === "moved-after-success") { move(); await history.commit(); }
            const moved = geometry(h.output()); await history.undo();
            if (order !== "moved-after-success") await history.undo();
            expect(center(h.output())).toEqual(originalCenter); expect(h.output()!.width / h.output()!.height).toBeCloseTo(ratio === "9:16" ? 9 / 16 : 16 / 9);
            expect(h.output()?.metadata.storageKey).toBe("result-1");
            const saved = await round68SavedNodes(h, id); expect(saved.find((node) => node.id === h.output()?.id)).toMatchObject({ ...geometry(h.output()), metadata: { storageKey: "result-1" } });
            await history.redo(); if (order !== "moved-after-success") await history.redo();
            expect(geometry(h.output())).toEqual(moved); expect(h.posted).toHaveLength(1); expect(h.gets).toHaveLength(1); expect(h.cancels).toEqual([]);
        } finally { h.getGate.resolve(); await generating; history.cleanup(); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const order of ["before", "after"]) for (const result of ["succeeded", "cancelled"] as const) {
    test(`71-P1-1/P2-1 ${kind}/${order}/${result}取消回执与真实撤销：不丢目标、产物，刷新零补取消`, async () => {
        const id = `r71-cancel-${kind}-${order}-${result}`, h = round71Media(id, kind), history = round70History(h), confirm = round66Confirm(h);
        let generating: Promise<void> | undefined;
        try {
            generating = h.api.handleGenerateNode(h.config.id, kind, "original"); await round71Wait(() => h.gets.length === 1); await history.commit();
            const childId = h.output()!.id;
            round66PanelButton(h, h.nodesRef.current.find((node) => node.id === h.config.id)!).props.onClick(); await round71Wait(() => confirm.dialogs.length === 1);
            confirm.dialogs[0]!.resolve(true); await round71Wait(() => h.cancels.length === 1); await history.commit();
            expect(h.output()?.metadata.generationCancellationPending).toBe(true);
            if (order === "before") {
                await history.undo(); await history.undo();
                expect(h.nodesRef.current.some((node) => node.id === childId)).toBe(true);
                expect(h.warnings.at(-1)).toContain("任务已提交");
            }
            if (result === "cancelled") h.jobs.set("r60-1", { ...h.jobs.get("r60-1")!, status: "cancelled", storageKeys: [] });
            h.cancelGate.resolve(); await round71Wait(() => h.output()?.metadata.status === (result === "succeeded" ? "success" : "idle") && !h.output()?.metadata.generationCancellationPending);
            h.getGate.resolve(); await generating; await history.commit();
            await history.undo();
            expect(h.nodesRef.current.find((node) => node.id === childId)?.metadata.content).toBe(result === "succeeded" ? storageFileUrl("result-1") : undefined);
            const saved = await round68SavedNodes(h, id), child = saved.find((node) => node.id === childId)!;
            expect(child).toBeDefined(); expect(child.metadata.status).toBe(result === "succeeded" ? "success" : "idle");
            expect(child.metadata.storageKey).toBe(result === "succeeded" ? "result-1" : undefined);
            // 实际保存按项目约定清空可重建的 URL，稳定文件键才是持久化依据。
            expect(child.metadata.content).toBe(result === "succeeded" ? "" : undefined);
            expect(child.metadata.generationTask).toBeUndefined(); expect(child.metadata.generationSubmissionPending).toBeFalsy(); expect(child.metadata.generationCancellationPending).toBeFalsy();
            await history.redo();
            const restored = canvasHarness(); restored.nodesRef.current = resetInterruptedGeneration(saved); round68Resume(restored);
            await new Promise((resolve) => setTimeout(resolve, 0));
            expect(restored.cancelCalls).toEqual([]); expect(restored.polls).toEqual([]);
            expect(round66PanelButton({ ...h, ...restored } as any, restored.nodesRef.current.find((node) => node.id === childId)!).props.danger).toBe(false);
            expect(h.cancels).toEqual(["r60-1"]); expect(h.posted).toHaveLength(1);
        } finally { h.cancelGate.resolve(); h.getGate.resolve(); await generating; history.cleanup(); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio"] as const) for (const order of ["before", "after"]) for (const result of ["succeeded", "failed"] as const) {
    test(`71-P2-2 ${kind}/${order}/${result}删除受理目标后撤销：只读接回原任务，不重复轮询或提交`, async () => {
        const id = `r71-deleted-${kind}-${order}-${result}`, h = round71Media(id, kind), history = round70History(h);
        let generating: Promise<void> | undefined;
        try {
            generating = h.api.handleGenerateNode(h.config.id, kind, "original"); await round71Wait(() => h.gets.length === 1); await history.commit();
            const childId = h.output()!.id; h.api.deleteNodes(new Set([childId])); await history.commit();
            if (result === "failed") h.jobs.set("r60-1", { ...h.jobs.get("r60-1")!, status: "failed", storageKeys: [], errorMessage: "upstream failed" });
            if (order === "before") await history.undo();
            h.getGate.resolve(); await generating;
            if (order === "after") await history.undo();
            await round71Wait(() => h.output()?.metadata.status === (result === "succeeded" ? "success" : "error"));
            const saved = await round68SavedNodes(h, id), output = saved.find((node) => node.id === childId)!;
            expect(output.metadata.status).toBe(result === "succeeded" ? "success" : "error");
            if (result === "succeeded") expect(output.metadata.storageKey).toBe("result-1"); else expect(output.metadata.errorDetails).toContain("upstream failed");
            expect(h.gets).toHaveLength(order === "before" ? 1 : 2); expect(h.cancels).toEqual([]); expect(h.posted).toHaveLength(1); expect(h.requests.current.size).toBe(0);
        } finally { h.getGate.resolve(); h.cancelGate.resolve(); await generating; history.cleanup(); h.cleanup(); }
    });
}

for (const ratio of ["9:16", "16:9"]) for (const edited of [false, true]) {
    test(`71-P2-3 ${ratio}/用户缩放=${edited}真实尺寸适配与历史：交付前快照保留产物尺寸，手动缩放可撤销`, async () => {
        const id = `r71-size-${ratio.replace(":", "-")}-${edited}`, h = round63Canvas(id), config = h.configNode("image");
        h.config.size = ratio; Object.assign(h.env, { fitNodeSize, nodeSizeFromRatio, NODE_DEFAULT_SIZE, buildImageGenerationMetadata });
        h.nodesRef.current = [config]; const history = round70History(h), base = globalThis.fetch, gate = Promise.withResolvers<void>(); let posts = 0, generating: Promise<void> | undefined;
        globalThis.fetch = (async (url, options) => {
            if (options?.method === "POST" && String(url).startsWith("/go-api/generation/jobs")) {
                posts++; await gate.promise; const response = await base(url, options), envelope = await response.json();
                envelope.data.storageKeys[0] = { ...envelope.data.storageKeys[0], width: ratio === "9:16" ? 360 : 640, height: ratio === "9:16" ? 640 : 360 };
                h.jobs.set(envelope.data.id, envelope.data); return Response.json(envelope);
            }
            return base(url, options);
        }) as typeof fetch;
        try {
            generating = h.api.handleGenerateNode(config.id, "image", "original"); await waitFor(() => posts === 1); await history.commit();
            gate.resolve(); await generating; await history.commit();
            const output = h.nodesRef.current.find((node) => node.id !== config.id)!, expected = { width: output.width, height: output.height, position: structuredClone(output.position) };
            expect(output.width / output.height).toBeCloseTo(ratio === "9:16" ? 9 / 16 : 16 / 9);
            if (edited) {
                const page = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n");
                const resize = runInSandbox<Function>(sliceBetween(page, "    const handleNodeResize =", "    const handleNodeResizeStart ="), h.env, "handleNodeResize");
                resize(output.id, 500, 500, { x: 123, y: 456 });
                await history.commit(); await history.undo();
                expect(h.nodesRef.current.find((node) => node.id === output.id)).toMatchObject(expected);
            }
            await history.undo(); const saved = await round68SavedNodes(h, id);
            expect(saved.find((node) => node.id === output.id)).toMatchObject({ ...expected, metadata: { status: "success", storageKey: "result-1" } });
            await history.redo(); if (edited) { await history.redo(); expect(h.nodesRef.current.find((node) => node.id === output.id)).toMatchObject({ width: 500, height: 500, position: { x: 123, y: 456 } }); }
            expect(posts).toBe(1); expect(h.cancelCalls).toEqual([]);
        } finally { gate.resolve(); await generating; history.cleanup(); globalThis.fetch = base; h.cleanup(); }
    });
}

for (const receipt of ["job", "submit"]) {
    test(`71-P1-1 持久化${receipt}取消待确认且无活跃请求：几何撤销不清意图，不能撤销移除目标`, async () => {
        const h = round63Canvas("r71-persisted-" + receipt), history = round70History(h);
        const task = { id: "original-job", kind: "image", provider: "job", phase: "cancelling", model: "pic", createdAt: 1 };
        const node = { id: "result", type: CanvasNodeType.Image, width: 100, height: 100, position: { x: 0, y: 0 }, metadata: { status: "idle", generationOperationId: "op", generationCancellationPending: true,
            ...(receipt === "job" ? { generationTask: task } : { generationSubmitId: "original-submit", generationSubmissionPending: true }) } } as any;
        try {
            (h.env.setNodes as Function)(() => [node]); await history.commit();
            (h.env.setNodes as Function)((nodes: CanvasNode[]) => nodes.map((item) => ({ ...item, position: { x: 20, y: 30 } }))); await history.commit();
            await history.undo(); expect(h.nodesRef.current[0]!.metadata.generationCancellationPending).toBe(true);
            if (receipt === "submit") expect(h.nodesRef.current[0]!.metadata.generationSubmitId).toBe("original-submit");
            await history.undo(); expect(h.nodesRef.current).toHaveLength(1); expect(h.warnings.at(-1)).toContain("任务已提交");
            expect(h.posted).toEqual([]); expect(h.cancelCalls).toEqual([]);
        } finally { history.cleanup(); h.cleanup(); }
    });
}

for (const changed of ["operation", "task"]) {
    test(`71-P2-2 恢复后只读续查计时前${changed}已替换：不查询或覆盖新目标`, async () => {
        const h = round71Media("r71-restored-stale-" + changed, "image"), history = round70History(h); let generating: Promise<void> | undefined;
        try {
            generating = h.api.handleGenerateNode(h.config.id, "image", "original"); await round71Wait(() => h.gets.length === 1); await history.commit();
            const childId = h.output()!.id; h.api.deleteNodes(new Set([childId])); await history.commit(); h.getGate.resolve(); await generating;
            await history.undo();
            h.nodesRef.current = h.nodesRef.current.map((node) => node.id === childId ? { ...node, metadata: { ...node.metadata,
                ...(changed === "operation" ? { generationOperationId: "new-op" } : { generationTask: { ...node.metadata.generationTask!, id: "new-job" } }) } } : node);
            const expected = structuredClone(h.nodesRef.current); await new Promise((resolve) => setTimeout(resolve, 160));
            expect(h.nodesRef.current).toEqual(expected); expect(h.gets).toEqual(["r60-1"]); expect(h.cancels).toEqual([]); expect(h.posted).toHaveLength(1);
        } finally { h.getGate.resolve(); await generating; history.cleanup(); h.cleanup(); }
    });
}

function round65Group(id: string, input: "text" | "image" | "empty" | "whitespace" = "image") {
    const h = round63Canvas(id);
    const group = { id: "group", type: CanvasNodeType.Group, metadata: {} } as any;
    const a = h.referenceNode("image:A"), b = h.referenceNode("image:B"), c = input === "image" ? h.referenceNode("image:C") : { id: "text:C", type: CanvasNodeType.Text, metadata: { content: input === "text" ? "make green" : input === "whitespace" ? "  \n " : "" } } as any;
    a.metadata.groupId = b.metadata.groupId = group.id;
    const node = h.configNode("video", { groupId: group.id, composerContent: "" });
    h.nodesRef.current = [group, a, b, node, c];
    const links = h.env.connectionsRef as { current: any[] };
    links.current = [{ id: "a-v", fromNodeId: a.id, toNodeId: node.id }, { id: "b-v", fromNodeId: b.id, toNodeId: node.id }, { id: "c-a", fromNodeId: c.id, toNodeId: a.id }];
    const publicUrl = (id: string) => "https://reference.test/" + encodeURIComponent(id);
    return { ...h, group, a, b, c, node, links, publicUrl };
}

for (const input of ["text", "image", "empty", "whitespace"] as const) for (const grouped of [false, true]) {
    test(`65-P1-1 ${input}直接输入不能被同级B取代（${grouped ? "组运行" : "单节点"}）`, async () => {
        const h = round65Group(`r65-input-${input}-${grouped}`, input);
        try {
            if (grouped) await h.api.runGroup(h.group);
            else await h.api.handleGenerateNode(h.a.id, "image", "");
            expect(h.errors).toEqual([]);
            const images = h.posted.filter((entry) => entry.kind === "image"), videos = h.posted.filter((entry) => entry.kind === "video");
            const validInput = input === "text" || input === "image";
            // Explicit single-image generation may still use its own uploaded image.
            expect(images).toHaveLength(grouped && !validInput ? 0 : 1);
            if (images.length) {
                expect(images[0]!.body.images).toEqual([{ image_url: h.publicUrl(input === "image" ? h.c.id : h.a.id) }]);
                expect(String(images[0]!.body.prompt).includes("make green")).toBe(input === "text");
            } else expect(h.nodesRef.current.find((item) => item.id === h.a.id)?.metadata.storageKey).toBe(h.a.id);
            expect(videos).toHaveLength(grouped ? 1 : 0);
            if (grouped) expect(videos[0]!.body.images).toEqual([h.publicUrl(h.a.id), h.publicUrl(h.b.id)]);
        } finally { h.cleanup(); }
    });
}

for (const action of ["unchanged", "disconnect", "replace", "reorder", "replace-file", "empty-becomes-valid"] as const) {
    test(`65-P1-2 视频预检等待期间${action}：相关输入变更整组零POST`, async () => {
        const h = round65Group("r65-preflight-" + action, action === "empty-becomes-valid" ? "empty" : "image");
        const d = h.referenceNode("image:D"); h.nodesRef.current.push(d);
        const gate = Promise.withResolvers<void>(); let queried = false;
        const resolve = h.env.resolvePricedGenerationModels as Function;
        h.env.resolvePricedGenerationModels = async (config: any, ...args: any[]) => { queried = true; await gate.promise; return resolve(config, ...args); };
        try {
            const running = h.api.runGroup(h.group);
            await waitFor(() => queried);
            expect(h.posted).toHaveLength(0);
            if (action === "disconnect") h.links.current = h.links.current.filter((link) => link.id !== "c-a");
            if (action === "replace") h.links.current = h.links.current.map((link) => link.id === "c-a" ? { ...link, fromNodeId: d.id } : link);
            if (action === "reorder") h.links.current = [...h.links.current].reverse();
            if (action === "replace-file") h.nodesRef.current = h.nodesRef.current.map((item) => item.id === h.c.id ? { ...item, metadata: { ...item.metadata, content: storageFileUrl(d.id), storageKey: d.id } } : item);
            if (action === "empty-becomes-valid") h.nodesRef.current = h.nodesRef.current.map((item) => item.id === h.c.id ? { ...item, metadata: { ...item.metadata, content: "make green" } } : item);
            gate.resolve(); await running;
            expect(h.errors).toEqual([]);
            expect(h.posted.map((entry) => entry.kind).sort()).toEqual(action === "unchanged" ? ["image", "video"] : []);
            if (action === "unchanged") {
                expect(h.posted.find((entry) => entry.kind === "image")!.body.images).toEqual([{ image_url: h.publicUrl(h.c.id) }]);
                expect(h.posted.find((entry) => entry.kind === "video")!.body.images).toEqual([h.publicUrl(h.a.id), h.publicUrl(h.b.id)]);
            } else {
                expect(h.nodesRef.current.find((item) => item.id === h.a.id)?.metadata.storageKey).toBe(h.a.id);
                expect(h.warnings.some((warning) => warning.includes("重新批量运行"))).toBe(true);
            }
        } finally { gate.resolve(); h.cleanup(); }
    });
}

for (const stage of ["request-prepare", "save"] as const) for (const action of ["unchanged", "disconnect", "replace", "replace-file"] as const) {
    test(`65-P1-2 视频已受理、图片${stage}等待期间${action}：仅拦截受影响的未提交项`, async () => {
        const h = round65Group("r65-submit-" + stage + "-" + action);
        const d = h.referenceNode("image:D"); h.nodesRef.current.push(d);
        const gate = Promise.withResolvers<void>(); let waiting = false;
        if (stage === "request-prepare") {
            const request = h.env.requestImageJob as Function;
            h.env.requestImageJob = async (...args: any[]) => { waiting = true; await gate.promise; return request(...args); };
        }
        else {
            const request = h.env.requestImageJob as Function;
            h.env.requestImageJob = async (...args: any[]) => { await waitFor(() => h.posted.some((entry) => entry.kind === "video")); return request(...args); };
            h.env.flushCanvasProjectSaves = async () => {
                if (h.posted.some((entry) => entry.kind === "video") && h.nodesRef.current.find((item) => item.id === h.a.id)?.metadata.generationSubmissionPending) { waiting = true; await gate.promise; }
            };
        }
        try {
            const running = h.api.runGroup(h.group);
            await waitFor(() => waiting && h.posted.some((entry) => entry.kind === "video"));
            if (action === "disconnect") h.links.current = h.links.current.filter((link) => link.id !== "c-a");
            if (action === "replace") h.links.current = h.links.current.map((link) => link.id === "c-a" ? { ...link, fromNodeId: d.id } : link);
            if (action === "replace-file") h.nodesRef.current = h.nodesRef.current.map((item) => item.id === h.c.id ? { ...item, metadata: { ...item.metadata, content: storageFileUrl(d.id), storageKey: d.id } } : item);
            gate.resolve(); await running;
            expect(h.posted.map((entry) => entry.kind).sort()).toEqual(action === "unchanged" ? ["image", "video"] : ["video"]);
            expect(h.cancelCalls).toEqual([]);
            expect(h.successes).toEqual([`已提交 ${action === "unchanged" ? 2 : 1} 个节点`]);
            if (action !== "unchanged") {
                expect(h.errors.some((error) => error.includes("输入") && error.includes("变化"))).toBe(true);
                expect(h.nodesRef.current.find((item) => item.id === h.a.id)?.metadata.storageKey).toBe(h.a.id);
            }
        } finally { gate.resolve(); h.cleanup(); }
    });
}

for (const kind of ["image", "video", "audio", "text"] as const) {
    test(`65-P2-1 ${kind}本批进行中时配置重试仍被阻止，返回后保留批次号`, async () => {
        const h = round63Canvas("r65-current-" + kind), node = h.configNode(kind);
        h.nodesRef.current = [node];
        const gate = Promise.withResolvers<void>(); let posted = false;
        const base = globalThis.fetch;
        globalThis.fetch = (async (url, options) => {
            if (options?.method === "POST" && (String(url).startsWith("/go-api/generation/jobs") || String(url).startsWith("/api/ai-proxy"))) { posted = true; await gate.promise; }
            return base(url, options);
        }) as typeof fetch;
        try {
            const generating = h.api.handleGenerateNode(node.id, kind, "original");
            await waitFor(() => posted);
            const parent = h.nodesRef.current.find((item) => item.id === node.id)!;
            const output = h.nodesRef.current.find((item) => item.id !== node.id)!;
            expect(output.metadata.generationBatchId).toBe(parent.metadata.generationOperationId);
            await h.api.handleRetryNode(parent);
            expect(h.warnings.at(-1)).toContain("仅重试失败的结果节点");
            gate.resolve(); await generating;
            expect(kind === "text" ? h.textRequests.length : h.posted.length).toBe(1);
            expect(h.nodesRef.current.find((item) => item.id === output.id)?.metadata.generationBatchId).toBe(parent.metadata.generationOperationId);
            (h.env.connectionsRef as any).current = [];
            await h.api.handleRetryNode(h.nodesRef.current.find((item) => item.id === node.id)!);
            expect(h.warnings.at(-1)).toContain("仅重试失败的结果节点");
            expect(kind === "text" ? h.textRequests.length : h.posted.length).toBe(1);
        } finally { gate.resolve(); globalThis.fetch = base; h.cleanup(); }
    });
}

for (const history of ["text", "image", "video", "audio"] as const) {
    test(`65-P2-1 保留历史${history}成功结果，图片本轮候选失败后可重试一次`, async () => {
        const h = round63Canvas("r65-history-" + history), node = h.configNode(history);
        h.nodesRef.current = [node];
        try {
            await h.api.handleGenerateNode(node.id, history, "original");
            const oldResults = structuredClone(h.nodesRef.current.filter((item) => item.id !== node.id));
            expect(oldResults.length).toBeGreaterThan(0);
            h.nodesRef.current = h.nodesRef.current.map((item) => item.id === node.id ? { ...item, metadata: { ...item.metadata, model: h.config.imageModel, generationMode: "image", composerContent: "new image" } } : item);
            const resolve = h.env.resolveUserModelCandidates;
            h.env.resolveUserModelCandidates = async () => [];
            await h.api.handleGenerateNode(node.id, "image", "new image");
            expect(h.nodesRef.current.find((item) => item.id === node.id)?.metadata.status).toBe("error");
            const count = h.posted.length;
            h.env.resolveUserModelCandidates = resolve;
            await h.api.handleRetryNode(h.nodesRef.current.find((item) => item.id === node.id)!);
            expect(h.posted).toHaveLength(count);
            expect(readModelProtocol(h.config.imageModel, h.config.channels).apiFormat).toBe("openai");
            await h.api.handleRetryNode(h.nodesRef.current.find((item) => item.id === node.id)!);
            expect(h.posted).toHaveLength(count + 1);
            expect(h.posted.at(-1)!.body.prompt).toBe("new image");
            for (const old of oldResults) expect(h.nodesRef.current.find((item) => item.id === old.id)).toEqual(old);
            // A successful result in this current batch must still prevent resubmission.
            await h.api.handleRetryNode(h.nodesRef.current.find((item) => item.id === node.id)!);
            expect(h.posted).toHaveLength(count + 1);
            expect(h.warnings.at(-1)).toContain("仅重试失败的结果节点");
        } finally { h.cleanup(); }
    });
}


function round87MJ(protocol: string, id: string, realImageStore = false) {
    const h = round63Canvas(id), q = createHarness(realImageStore), base = globalThis.fetch;
    invalidateMidjourneyQuotes();
    const userModelId = userModelIdOf(h.config.imageModel), prompt = "a cat --hd";
    Object.assign(h.config.channels[0], { apiFormat: protocol, models: [{ name: "mj", capabilities: ["image"] }] });
    h.config.channels.push({ ...h.config.channels[0], id: "c-backup" });
    const candidates = h.config.channels.filter((c: any) => ["c-image", "c-backup"].includes(c.id)).map((c: any) => ({ channelId: c.id, modelId: c.id + "::mj", modelName: "mj", apiFormat: protocol, capabilities: ["image"], pricing: { creditCost: 5, billingMode: "per_call", pricingVersion: "r87" } }));
    useUserModelStore.setState((s) => ({ groups: s.groups.map((g) => ({ ...g, models: g.models.map((m) => ({ ...m, creditCost: 5, pricingVersion: "r87" })) })) }));
    updateUserModelProtocol(userModelId, candidates, "image"); updateUserModelProtocol(userModelId, candidates);
    Object.assign(h.config, { model: h.config.imageModel, count: "1", canvasImageCount: "1", pricingVersion: "r87", userModelId, mjSpeed: "relax", systemPrompt: "" });
    Object.assign(h.env, { requestImageJob, isNonRetryableGenerationError });
    q.setCandidateFormat(protocol); q.setActiveUserModel({ id: userModelId, name: "MJ", creditCost: 5, billingMode: "per_call" } as any);
    Object.assign(q.env, { effectiveConfig: h.config, model: h.config.imageModel, count: 1, effectiveCount: 1, requestImageJob, resolveUserModelCandidates, resolveModelRequestConfig, isNonRetryableGenerationError, imageProtocol: readModelProtocol(h.config.imageModel, h.config.channels, "image") });
    const estimates: string[] = [], posts: any[] = [];
    const state = { firstBYOK: false, bound: true, rejectFirst: false, modelLabel: "mj" };
    const input = (credentialId: string) => ({ userModelId, credentialId, modelName: "mj", prompt, pricingVersion: "r87", ...(protocol === "midjourney_native" ? { speed: "relax" as const } : {}) });
    globalThis.fetch = (async (url, options) => {
        const address = new URL(String(url), "http://test");
        if (address.pathname.endsWith("/candidates") && address.pathname.includes(userModelId)) return Response.json({ code: 0, data: { candidates } });
        if (address.pathname === "/go-api/generation/estimate") {
            const quote = JSON.parse(String(options?.body)); estimates.push(quote.credentialId);
            const byok = state.bound && (quote.credentialId === "c-image" ? state.firstBYOK : !state.firstBYOK);
            return Response.json({ code: 0, data: { points: byok ? 0 : 5, byok, model: state.modelLabel } });
        }
        if (address.pathname === "/go-api/generation/jobs" && options?.method === "POST") {
            const credential = address.searchParams.get("credential"); posts.push({ credential, confirmation: JSON.parse(new Headers(options.headers).get("X-Canvas-Billing-Confirmation") || "null") });
            if (state.rejectFirst && credential === "c-image") return Response.json({ code: 429, msg: "rate limited" }, { status: 429 });
        }
        return base(url, options);
    }) as typeof fetch;
    return { h, q, input, posts, estimates, prompt, state, cleanup: () => { globalThis.fetch = base; h.cleanup(); invalidateMidjourneyQuotes(); } };
}

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["create", "canvas"]) for (const warm of [false, true]) test(`87-P1-1 ${protocol}/${entry}/warm=${warm}冷重试只展示实际首选报价`, async () => {
    const f = round87MJ(protocol, `r87-retry-${protocol}-${entry}-${warm}`), { h, q } = f;
    q.setLog([{ id: "failed", status: "failed", error: "original failure" }], f.prompt); q.env.prompt = "different draft";
    const node = { ...h.configNode("image"), type: CanvasNodeType.Image, metadata: { model: h.config.imageModel, status: "error", prompt: f.prompt } } as any; h.nodesRef.current = [node];
    const invoke = () => entry === "create" ? q.api.retryImageItem("log", "failed") : h.api.handleRetryNode(h.nodesRef.current.find((n) => n.id === node.id)!);
    try {
        if (warm) await loadMidjourneyQuote(f.input("c-backup")); f.estimates.length = 0;
        await invoke(); expect(f.posts).toHaveLength(0); expect(f.estimates).toEqual(["c-image"]);
        const messages = entry === "create" ? q.messages : [...h.errors, ...h.warnings];
        expect(messages.some((m) => String(m).includes("5 点"))).toBe(true); expect(messages.some((m) => String(m).includes("使用 MOAI 余额"))).toBe(false);
        await invoke(); expect(f.posts).toHaveLength(1); expect(f.posts[0]).toMatchObject({ credential: "c-image", confirmation: { byok: false, points: 5 } });
    } finally { f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["create", "canvas"]) test(`87-P1-1 ${protocol}/${entry}BYOK首选429不能自动切到已缓存付费备用`, async () => {
    const f = round87MJ(protocol, `r87-backup-${protocol}-${entry}`), { h, q } = f;
    const node = h.configNode("image"); h.nodesRef.current = [node]; q.setLog([]); f.state.firstBYOK = true; f.state.rejectFirst = true;
    const invoke = () => entry === "create" ? q.api.generate(f.prompt) : h.api.handleGenerateNode(node.id, "image", f.prompt);
    try {
        await loadMidjourneyQuote(f.input("c-backup")); showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image")));
        await invoke(); expect(f.posts.map((p) => p.credential)).toEqual(["c-image"]); expect(f.posts[0].confirmation).toMatchObject({ byok: true, points: 0 });
        await invoke(); expect(f.posts.map((p) => p.credential)).toEqual(["c-image", "c-backup"]); expect(f.posts[1].confirmation).toMatchObject({ byok: false, points: 5 });
    } finally { f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) test(`87-P1-2 ${protocol}单候选解绑后旧BYOK报价不得提交平台付费`, async () => {
    const f = round87MJ(protocol, "r87-unbind-" + protocol); f.state.firstBYOK = true;
    try {
        showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image"))); f.state.bound = false;
        const config = { ...f.h.config, model: "c-image::mj" };
        await expect(requestImageJob(config, f.prompt)).rejects.toMatchObject({ status: 412 }); expect(f.posts).toHaveLength(0);
        await requestImageJob(config, f.prompt); expect(f.posts).toHaveLength(1); expect(f.posts[0].confirmation).toMatchObject({ byok: false, points: 5 });
    } finally { f.cleanup(); }
});

for (const originalTier of ["768p", "2K"]) for (const available of ["both", "variable", "missing"]) test(`87-P1-3 ${originalTier}/${available}视频失败后重排、刷新重试保留原档`, async () => {
    const h = round63Canvas(`r87-video-${originalTier}-${available}`), q = createHarness(), base = globalThis.fetch;
    const channel = h.config.channels.find((c: any) => c.id === "c-video")!; channel.models = ["movie-768p", "movie-2K", "movie"].map((name) => ({ name, capabilities: ["video"] }));
    Object.assign(h.config, { size: "16:9", vquality: originalTier === "768p" ? "768" : "2K", videoSeconds: "6" });
    const candidate = (name: string) => ({ channelId: channel.id, modelId: channel.id + "::" + name, modelName: name, apiFormat: "minimax" });
    let candidates = [candidate("movie-" + originalTier)], reject = true;
    updateUserModelProtocol(userModelIdOf(h.config.videoModel), candidates, "video");
    const log: any = { id: "log", items: [], videos: [] }; q.logsRef.current = [log];
    const media = createMediaGeneration({ read: () => log, put: (_, item) => { log.videos = [item]; }, save: async () => {}, mounted: () => true, handoff: () => {} });
    Object.assign(q.env, { media, effectiveConfig: h.config, activeLogId: "log", references: [], videoRefs: [], audioRefs: [], fileKind: "ppt", videoQualityValue: h.config.vquality, videoProtocol: readModelProtocol(h.config.videoModel, h.config.channels, "video"), readModelProtocol, planVideoCandidates, buildVideoConfig, resolveModelRequestConfig, requestVideoJob, videoTier, clampVideoSeconds, ensureMediaLog: () => "log", resolvePricedGenerationModels });
    const generate = runInSandbox<Function>(sliceBetween(fs.readFileSync(CREATE_PAGE, "utf8"), "    const generateMedia = async (", "    // 只接管已有记录"), q.env, "generateMedia");
    globalThis.fetch = (async (url, options) => {
        if (String(url).includes("/candidates")) return Response.json({ code: 0, data: { candidates } });
        if (reject && String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") return Response.json({ code: 403, msg: "test rejection" }, { status: 403 });
        return base(url, options);
    }) as typeof fetch;
    try {
        await generate("video", "original"); expect(log.videos[0].status).toBe("failed"); expect(log.videos[0].retryContext.videoProtocol.modelName).toBe("movie-" + originalTier);
        candidates = [candidate("movie-" + (originalTier === "768p" ? "2K" : "768p")), ...(available === "both" ? [candidate("movie-" + originalTier)] : available === "variable" ? [candidate("movie")] : [])];
        updateUserModelProtocol(userModelIdOf(h.config.videoModel), candidates, "video"); q.env.videoProtocol = readModelProtocol(h.config.videoModel, h.config.channels, "video");
        log.videos = JSON.parse(JSON.stringify(log.videos)); reject = false; await generate("video", "", log.videos[0]);
        expect(h.posted).toHaveLength(available === "missing" ? 0 : 1);
        if (available !== "missing") { expect(h.posted[0].body.model).toBe(available === "both" ? "movie-" + originalTier : "movie"); expect(log.videos[0].meta.resolution).toBe(originalTier === "768p" ? "768" : originalTier); expect(h.posted[0].body.size).toBe(originalTier === "768p" ? "1376x768" : "2K"); expect(h.posted[0].body.seconds).toBe("6"); }
    } finally { globalThis.fetch = base; h.cleanup(); }
});

for (const kind of ["image", "video", "audio", "text"] as const) test(`87-P2-1 ${kind}无模型整组零提交，修正后各一次`, async () => {
    const h = round63Canvas("r87-no-model-" + kind), group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any;
    const target = h.configNode(kind, { groupId: "g", model: "" }), goodKind = kind === "audio" ? "image" : "audio", sibling = { ...h.configNode(goodKind, { groupId: "g", count: 1 }), id: "good" };
    h.nodesRef.current = [group, target, sibling]; Object.assign(h.env, { requestImageJob, requestAudioJob, requestVideoJob });
    const selected = h.config[kind + "Model"]; h.config[kind + "Model"] = ""; h.config.model = "";
    try {
        await h.api.runGroup(group); expect(h.posted).toHaveLength(0); expect(h.textRequests).toHaveLength(0); expect(h.warnings.some((m) => m.includes("config") && m.includes("整组"))).toBe(true);
        h.config[kind + "Model"] = selected; h.nodesRef.current = [group, { ...target, metadata: { ...target.metadata, model: selected, count: 1 } }, sibling];
        await h.api.runGroup(group); expect(h.posted.length + h.textRequests.length).toBe(2);
    } finally { h.cleanup(); }
});

for (const selected of [5, 6]) test(`87-P2-1 Grok连6张选${selected}张，预检使用最终参考数量`, async () => {
    const h = round63Canvas("r87-grok-" + selected), group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any;
    h.config.channels[0].apiFormat = "grok"; updateUserModelProtocol(userModelIdOf(h.config.imageModel), [{ channelId: "c-image", modelId: "c-image::pic", modelName: "pic", apiFormat: "grok" }], "image");
    const refs = Array.from({ length: 6 }, (_, i) => h.referenceNode("ref-" + i));
    const target = h.configNode("image", { groupId: "g", composerContent: refs.slice(0, selected).map((n) => `@[node:${n.id}]`).join(" "), quality: "medium", resolution: "2K", size: "16:9", count: 1 });
    const audio = { ...h.configNode("audio", { groupId: "g" }), id: "audio" }; h.nodesRef.current = [group, target, audio, ...refs]; (h.env.connectionsRef as any).current = refs.map((n) => ({ id: n.id, fromNodeId: n.id, toNodeId: target.id })); Object.assign(h.env, { requestImageJob, requestAudioJob });
    try {
        await h.api.runGroup(group); expect(h.posted).toHaveLength(selected === 6 ? 0 : 2);
        if (selected === 6) { expect(h.warnings.some((m) => m.includes("5 张参考图"))).toBe(true); h.nodesRef.current = h.nodesRef.current.map((n) => n.id === target.id ? { ...n, metadata: { ...n.metadata, composerContent: refs.slice(0, 5).map((n) => `@[node:${n.id}]`).join(" ") } } : n); await h.api.runGroup(group); expect(h.posted).toHaveLength(2); }
        expect(new Set(h.posted.map((p) => p.submitId)).size).toBe(2); expect(h.posted.find((p) => p.kind === "image")!.body.images).toHaveLength(5);
    } finally { h.cleanup(); }
});


function round88Entry(protocol: string, entry: string, suffix: string, realImageStore = false) {
    const f = round87MJ(protocol, `r88-${entry}-${suffix}-${protocol}`, realImageStore), { h, q } = f;
    const group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any;
    const node = h.configNode("image", { composerContent: f.prompt, groupId: "g", count: 1 });
    q.setLog(entry === "create-retry" ? [{ id: "failed", status: "failed", error: "original failure" }] : [], f.prompt);
    const target = entry === "canvas-retry" ? { ...node, type: CanvasNodeType.Image, metadata: { model: h.config.imageModel, status: "error", prompt: f.prompt } } as any : node;
    h.nodesRef.current = entry === "group" ? [group, target, { ...h.configNode("audio", { groupId: "g" }), id: "audio" }] : [target];
    const invoke = () => entry === "create-retry" ? q.api.retryImageItem("log", "failed") : entry === "create-main" ? q.api.generate(f.prompt)
        : entry === "canvas-retry" ? h.api.handleRetryNode(h.nodesRef.current.find((n) => n.id === target.id)!)
        : entry === "group" ? h.api.runGroup(group) : h.api.handleGenerateNode(target.id, "image", f.prompt);
    return { ...f, invoke };
}

// Real hook, retaining its actual 250ms debounce and effect cleanup instead of injecting offers.
function round88Panel(f: ReturnType<typeof round88Entry>) {
    const source = fs.readFileSync(new URL("../src/hooks/use-midjourney-estimate.ts", import.meta.url), "utf8").replace(/^import .*$/gm, "").replace(/^export /gm, "");
    const states: any[] = [], events = new EventTarget(); let index = 0, deps: any[] = [], cleanup: (() => void) | undefined;
    const hook = runInSandbox<Function>(source, {
        AbortController,
        useEffectiveConfig: () => f.h.config, withSystemPrompt, findUserModel, isUserModelValue, userModelIdOf, resolveUserModelCandidates,
        loadMidjourneyQuote, readMidjourneyQuoteOffer, showMidjourneyQuote, invalidateMidjourneyQuotes,
        useUserModelStore: (select: Function) => select(useUserModelStore.getState()), useUserStore: (select: Function) => select(useUserStore.getState()),
        useMidjourneyQuoteRevision: (select: Function) => select(useMidjourneyQuoteRevision.getState()),
        useState: (initial: any) => { const i = index++; if (!(i in states)) states[i] = initial; return [states[i], (value: any) => { states[i] = typeof value === "function" ? value(states[i]) : value; }]; },
        useEffect: (effect: Function, next: any[]) => { if (next.length !== deps.length || next.some((v, i) => !Object.is(v, deps[i]))) { cleanup?.(); deps = next; cleanup = effect(); } },
        window: { setTimeout, clearTimeout, addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) },
    }, "useMidjourneyEstimate");
    const input = (prompt = f.prompt) => ({ enabled: true, model: f.h.config.imageModel, prompt, ...(f.h.config.channels[0].apiFormat === "midjourney_native" ? { speed: "relax" } : {}) });
    return { render: (prompt?: string) => { index = 0; return hook(input(prompt)); }, focus: () => events.dispatchEvent(new Event("focus")), cleanup: () => cleanup?.() };
}

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["create-main", "create-retry", "canvas-main", "canvas-retry"]) for (const label of ["测试模型", "模型🐟", "MJ"]) test(`88-P1-1 ${protocol}/${entry}/${label}真实Request确认头仅含两字段，完成后无孤立核对`, async () => {
    const f = round88Entry(protocol, entry, "label-" + ["测试模型", "模型🐟", "MJ"].indexOf(label)), base = globalThis.fetch; f.state.modelLabel = label;
    const headers: any[] = [];
    globalThis.fetch = (async (url, options) => {
        if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") {
            const request = new Request(new URL(String(url), "http://test"), options);
            headers.push(JSON.parse(request.headers.get("X-Canvas-Billing-Confirmation") || "null"));
        }
        return base(url, options);
    }) as typeof fetch;
    try {
        showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image")));
        await f.invoke(); expect(f.posts).toHaveLength(1); expect(headers).toEqual([{ byok: false, points: 5 }]);
        if (entry.startsWith("create")) { expect(hasUnresolvedSubmissions(f.q.logsRef.current)).toBe(false); expect(f.q.logsRef.current[0].items.at(-1)?.status).toBe("success"); }
        else expect(f.h.nodesRef.current.filter((n) => n.metadata.generationSubmissionPending)).toHaveLength(0);
    } finally { globalThis.fetch = base; f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["create-main", "create-retry", "canvas-main", "canvas-retry", "group"]) for (const change of ["unbind", "bind", "unchanged"] as const) for (const order of ["refresh-first", "original-first"] as const) test(`88-P1-2 ${protocol}/${entry}/${change}/${order}慢候选与回页报价交换响应，不替旧点击确认付款`, async () => {
    const f = round88Entry(protocol, entry, change + order), panel = round88Panel(f), base = globalThis.fetch, gate = Promise.withResolvers<void>();
    f.state.firstBYOK = change !== "bind";
    let entered = false, release = false, attempt: Promise<void> | undefined;
    try {
        panel.render(); await round71Wait(() => panel.render().estimate !== null);
        expect(panel.render().estimate.byok).toBe(f.state.firstBYOK);
        globalThis.fetch = (async (url, options) => {
            if (!entered && String(url).includes(`/user-models/${f.input("c-image").userModelId}/candidates`)) { entered = true; await gate.promise; release = true; }
            return base(url, options);
        }) as typeof fetch;
        attempt = f.invoke(); await round71Wait(() => entered); expect(release).toBe(false);
        if (change === "bind") f.state.firstBYOK = true; else if (change === "unbind") f.state.bound = false;
        if (order === "refresh-first") {
            panel.focus(); expect(panel.render().estimate).toBeNull(); await round71Wait(() => panel.render().estimate !== null);
            expect(panel.render().estimate.byok).toBe(change === "bind" || change === "unchanged");
            gate.resolve(); await attempt;
        } else {
            gate.resolve(); await attempt; panel.focus(); panel.render(); await round71Wait(() => panel.render().estimate !== null);
        }
        const changed = change !== "unchanged";
        expect(f.posts.filter((p) => p.credential === "c-image")).toHaveLength(changed ? 0 : 1);
        if (changed) {
            if (entry === "group") expect(f.h.posted).toHaveLength(0);
            if (entry.startsWith("create")) expect(hasUnresolvedSubmissions(f.q.logsRef.current)).toBe(false);
            await f.invoke(); expect(f.posts.filter((p) => p.credential === "c-image")).toHaveLength(1);
        }
        expect(f.posts.find((p) => p.credential === "c-image")?.confirmation).toMatchObject({ byok: change !== "unbind", points: change === "unbind" ? 5 : 0 });
        if (entry === "group") expect(f.h.posted.map((p) => p.kind).sort()).toEqual(["audio", "image"]);
    } finally { gate.resolve(); await attempt; panel.cleanup(); globalThis.fetch = base; f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const fail of ["none", "second", "first", "412"] as const) test(`88-P2-1 ${protocol}/${fail}组预检首选只询价一次，预检失败整组零任务`, async () => {
    const f = round88Entry(protocol, "group", fail), base = globalThis.fetch;
    let estimates = 0, rejectFirst = fail === "first";
    try {
        showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image")));
        globalThis.fetch = (async (url, options) => {
            if (String(url) === "/go-api/generation/estimate") {
                estimates++; if (rejectFirst || (fail === "second" && estimates === 2)) return Response.json({ code: 503, msg: "estimate unavailable" }, { status: 503 });
            }
            if (fail === "412" && String(url).startsWith("/go-api/generation/jobs?") && new URL(String(url), "http://test").searchParams.get("kind") === "image") return Response.json({ code: 412, msg: "付款方式或金额已变化" }, { status: 412 });
            return base(url, options);
        }) as typeof fetch;
        await f.invoke(); expect(estimates).toBe(1);
        if (fail === "first") {
            expect(f.h.posted).toHaveLength(0); expect(f.h.textRequests).toHaveLength(0); rejectFirst = false; estimates = 0; await f.invoke(); expect(estimates).toBe(1);
        }
        expect(f.h.posted.filter((p) => p.kind === "audio")).toHaveLength(1);
        expect(f.h.posted.filter((p) => p.kind === "image")).toHaveLength(fail === "412" ? 0 : 1);
        expect(f.estimates.filter((credential) => credential === "c-backup")).toHaveLength(0);
    } finally { globalThis.fetch = base; f.cleanup(); }
});


for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["create-main", "create-retry", "canvas-main", "canvas-retry", "group"]) test(`88-P1-2 ${protocol}/${entry}点击时无报价，等待期间首次展示的新价也不能代替确认`, async () => {
    const f = round88Entry(protocol, entry, "no-offer"), base = globalThis.fetch, gate = Promise.withResolvers<void>(); let entered = false, attempt: Promise<void> | undefined;
    globalThis.fetch = (async (url, options) => {
        if (!entered && String(url).includes(`/user-models/${f.input("c-image").userModelId}/candidates`)) { entered = true; await gate.promise; }
        return base(url, options);
    }) as typeof fetch;
    try {
        attempt = f.invoke(); await round71Wait(() => entered);
        showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image")));
        gate.resolve(); await attempt; expect(f.h.posted).toHaveLength(0); expect(f.posts).toHaveLength(0);
        await f.invoke(); expect(f.posts.filter((p) => p.credential === "c-image")).toHaveLength(1);
    } finally { gate.resolve(); await attempt; globalThis.fetch = base; f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["create-main", "create-retry", "canvas-main", "canvas-retry"]) test(`88-P1-2 ${protocol}/${entry}参考准备或提交保存等待期间变更付款，仍只比较点击快照`, async () => {
    const f = round88Entry(protocol, entry, "reference-wait"), gate = Promise.withResolvers<void>(); let entered = false, attempt: Promise<void> | undefined;
    f.state.firstBYOK = true;
    const original = entry === "create-main" ? f.q.env.referenceImagesError : entry === "create-retry" ? f.q.env.persistLogNow : f.h.env.hydrateNodeGenerationContext;
    const blocked = async (...args: any[]) => { if (!entered) { entered = true; await gate.promise; } return (original as Function)(...args); };
    if (entry === "create-main") f.q.env.referenceImagesError = blocked;
    else if (entry === "create-retry") f.q.env.persistLogNow = blocked;
    else f.h.env.hydrateNodeGenerationContext = blocked;
    try {
        showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image")));
        attempt = f.invoke(); await round71Wait(() => entered); f.state.bound = false; invalidateMidjourneyQuotes();
        showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image")));
        gate.resolve(); await attempt; expect(f.posts).toHaveLength(0);
        await f.invoke(); expect(f.posts).toHaveLength(1); expect(f.posts[0].confirmation).toMatchObject({ byok: false, points: 5 });
    } finally { gate.resolve(); await attempt; f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["create-main", "canvas-main"]) test(`88-P1-2 ${protocol}/${entry}同价同付款备用允许429后接续，本次点击不借全局新报价`, async () => {
    const f = round88Entry(protocol, entry, "same-price"), base = globalThis.fetch; f.state.rejectFirst = true; f.state.bound = false;
    try {
        showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image")));
        await f.invoke(); expect(f.posts.map((p) => p.credential)).toEqual(["c-image", "c-backup"]);
        for (const post of f.posts) expect(post.confirmation).toMatchObject({ byok: false, points: 5 });
    } finally { globalThis.fetch = base; f.cleanup(); }
});

function round89Failed(f: ReturnType<typeof round88Entry>, entry: string) {
    if (entry.startsWith("create")) {
        const log = f.q.logsRef.current[0], item = log.items.find((item) => item.midjourneyQuote)!;
        expect(item).toBeDefined();
        return { confirmation: item.midjourneyQuote!, retry: () => f.q.api.retryImageItem(log.id, item.id), current: () => f.q.logsRef.current[0].items.find((value) => value.id === item.id)?.midjourneyQuote };
    }
    const node = f.h.nodesRef.current.find((node) => node.metadata.midjourneyQuote)!;
    expect(node).toBeDefined();
    return { confirmation: node.metadata.midjourneyQuote!, retry: () => f.h.api.handleRetryNode(f.h.nodesRef.current.find((value) => value.id === node.id)!), current: () => f.h.nodesRef.current.find((value) => value.id === node.id)?.metadata.midjourneyQuote };
}

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["create-main", "create-retry", "canvas-main", "canvas-retry", "group"]) for (const refresh of [false, true]) for (const firstBYOK of [false, true]) test(`89-P1-1 ${protocol}/${entry}/回页=${refresh}/首选BYOK=${firstBYOK}失败条目独立确认付款，不读取面板报价`, async () => {
    const f = round88Entry(protocol, entry, `item-${refresh}-${firstBYOK}`), panel = round88Panel(f);
    f.state.firstBYOK = firstBYOK; f.state.rejectFirst = true;
    try {
        panel.render(); await round71Wait(() => panel.render().estimate !== null);
        await f.invoke(); expect(f.posts.filter((post) => post.credential !== "c-audio").map((post) => post.credential)).toEqual(["c-image"]);
        const failed = round89Failed(f, entry);
        expect(failed.confirmation).toMatchObject({ input: { credentialId: "c-backup", prompt: f.prompt }, quote: { byok: !firstBYOK, points: firstBYOK ? 5 : 0 } });
        // 真正序列化/回读条目或画布保存；面板回页后可以展示另一个候选，但不能替原条目授权。
        if (entry.startsWith("create")) f.q.logsRef.current = JSON.parse(JSON.stringify(f.q.logsRef.current));
        else f.h.nodesRef.current = await round68SavedNodes(f.h, "r89-item-save-" + entry + protocol + refresh + firstBYOK) as any;
        if (refresh) { panel.focus(); panel.render(); await round71Wait(() => panel.render().estimate !== null); expect(panel.render().estimate.byok).toBe(firstBYOK); }
        f.q.env.prompt = "a different unsubmitted draft"; f.state.rejectFirst = false; f.posts.length = 0;
        await failed.retry();
        expect(f.posts).toEqual([{ credential: "c-backup", confirmation: { byok: !firstBYOK, points: firstBYOK ? 5 : 0 } }]);
        expect(failed.current()).toBeUndefined();
    } finally { panel.cleanup(); f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["create-main", "canvas-main"]) for (const change of ["disabled", "payment", "account"] as const) test(`89-P1-1 ${protocol}/${entry}/${change}本条报价失效只更新本条，下一次点击才能提交`, async () => {
    const f = round88Entry(protocol, entry, "invalid-" + change), base = globalThis.fetch, oldUser = useUserStore.getState().user;
    f.state.rejectFirst = true;
    try {
        showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image")));
        await f.invoke(); const failed = round89Failed(f, entry); f.state.rejectFirst = false; f.posts.length = 0;
        if (change === "payment") f.state.bound = false;
        if (change === "account") useUserStore.setState({ user: { ...oldUser, id: "r89-other-account" } as any });
        globalThis.fetch = (async (url, options) => {
            const response = await base(url, options);
            if (change === "disabled" && String(url).includes("/candidates")) {
                const payload = await response.json(); payload.data.candidates = payload.data.candidates.filter((candidate: any) => candidate.channelId !== "c-backup");
                return Response.json(payload);
            }
            return response;
        }) as typeof fetch;
        // 即使全局已显示合法报价，也不能覆盖当前卡片的待确认报价。
        showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image"), true));
        await failed.retry(); expect(f.posts).toHaveLength(0);
        expect(failed.current()).toMatchObject({ input: { credentialId: change === "payment" ? "c-backup" : "c-image" }, quote: { byok: false, points: 5 } });
        await failed.retry(); expect(f.posts).toHaveLength(1); expect(f.posts[0].confirmation).toEqual({ byok: false, points: 5 });
    } finally { useUserStore.setState({ user: oldUser }); globalThis.fetch = base; f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) test(`89-P1-1 ${protocol}同提示词不同条目持有相反报价，互不替换确认`, async () => {
    const f = round88Entry(protocol, "create-main", "siblings"); f.state.rejectFirst = true;
    try {
        showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image")));
        await f.invoke(); const failed = round89Failed(f, "create-main"), log = f.q.logsRef.current[0], original = log.items[0];
        const platform = { ...original, id: "platform-item", midjourneyQuote: { ...failed.confirmation, input: f.input("c-image"), quote: { points: 5, byok: false, model: "mj" } } };
        log.items.push(platform); f.state.rejectFirst = false; f.posts.length = 0;
        showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image"), true));
        await failed.retry(); await f.q.api.retryImageItem(log.id, platform.id);
        expect(f.posts).toEqual([{ credential: "c-backup", confirmation: { byok: true, points: 0 } }, { credential: "c-image", confirmation: { byok: false, points: 5 } }]);
    } finally { f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) test(`89-P1-1 ${protocol}同提示词画布节点分别保存自己的付款报价`, async () => {
    const f = round88Entry(protocol, "canvas-main", "canvas-siblings"); f.state.rejectFirst = true;
    try {
        showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image")));
        await f.invoke(); const failed = round89Failed(f, "canvas-main"), original = f.h.nodesRef.current.find((node) => node.metadata.midjourneyQuote)!;
        const sibling = { ...original, id: "platform-node", metadata: { ...original.metadata, midjourneyQuote: { ...failed.confirmation, input: f.input("c-image"), quote: { points: 5, byok: false, model: "mj" } } } };
        f.h.nodesRef.current.push(sibling); f.state.rejectFirst = false; f.posts.length = 0;
        showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image"), true));
        await failed.retry(); await f.h.api.handleRetryNode(f.h.nodesRef.current.find((node) => node.id === sibling.id)!);
        expect(f.posts).toEqual([{ credential: "c-backup", confirmation: { byok: true, points: 0 } }, { credential: "c-image", confirmation: { byok: false, points: 5 } }]);
    } finally { f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["create-main", "create-retry"]) test(`89-P1-1 ${protocol}/${entry}待确认付款经真实PATCH和GET恢复后仍属于原卡片`, async () => {
    const f = round88Entry(protocol, entry, "persisted-confirmation", true), base = globalThis.fetch, saved = new Map<string, GenerationLog>(), patches: string[] = [];
    const store = createUserLogStore<GenerationLog>("image"); f.q.env.logStore = store; f.state.rejectFirst = true;
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/user/logs/image") {
            if (options?.method === "PATCH") { patches.push(String(options.body)); const { log } = JSON.parse(String(options.body)); saved.set(log.id, log); }
            return Response.json({ code: 0, data: { logs: [...saved.values()] } });
        }
        return base(url, options);
    }) as typeof fetch;
    try {
        showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image")));
        await f.invoke(); const failed = round89Failed(f, entry);
        const read: GenerationLog[] = []; await store.iterate((log) => { read.push(log); });
        expect(read[0].items.find((item) => item.midjourneyQuote)?.midjourneyQuote).toEqual(JSON.parse(JSON.stringify(failed.confirmation)));
        expect(patches.some((patch) => patch.includes('"midjourneyQuote"'))).toBe(true); expect(patches.every((patch) => !patch.includes('"midjourneyPricing"'))).toBe(true);
        f.q.logsRef.current = read as any; invalidateMidjourneyQuotes(); showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image")));
        f.state.rejectFirst = false; f.posts.length = 0; f.q.env.prompt = "new unrelated draft";
        await failed.retry(); expect(f.posts).toEqual([{ credential: "c-backup", confirmation: { byok: true, points: 0 } }]);
        await store.iterate(() => undefined);
    } finally { await store.iterate(() => undefined).catch(() => undefined); globalThis.fetch = base; f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["create-main", "create-retry", "canvas-main", "canvas-retry"]) test(`89-P2-1 ${protocol}/${entry}取消挂起询价A立即解锁，A迟到不阻塞或解锁B`, async () => {
    const f = round88Entry(protocol, entry, "abort-quote"), base = globalThis.fetch, a = Promise.withResolvers<void>(), b = Promise.withResolvers<void>();
    let queries = 0, finishedA = false, finishedB = false, attemptA: Promise<void> | undefined, attemptB: Promise<void> | undefined, waitingInput: Parameters<typeof loadMidjourneyQuote>[0];
    try {
        showMidjourneyQuote(f.input("c-image"), await loadMidjourneyQuote(f.input("c-image")));
        globalThis.fetch = (async (url, options) => {
            if (String(url) === "/go-api/generation/estimate") {
                // 故意忽略底层 signal；验证取消者能自行退出，旧回执不能删掉B的去重登记。
                const n = ++queries; if (n === 2) waitingInput = JSON.parse(String(options?.body)); await (n === 1 ? a.promise : b.promise);
                if (n === 1) return Response.json({ code: 0, data: { points: 999, byok: false, model: "stale-A" } });
            }
            return base(url, options);
        }) as typeof fetch;
        attemptA = f.invoke().then(() => { finishedA = true; }); await round71Wait(() => queries === 1);
        if (entry.startsWith("create")) { const log = f.q.logsRef.current[0]; f.q.api.cancelImageItem(log.id, log.items.at(-1)!.id); }
        else f.h.api.confirmStopGeneration("config");
        await round71Wait(() => finishedA); expect(f.posts).toHaveLength(0);
        if (entry.startsWith("create")) { expect(hasUnresolvedSubmissions(f.q.logsRef.current)).toBe(false); expect(f.q.itemAbortsRef.current.size).toBe(0); expect((f.q.env.submitLockRef as any).current).toBe(false); }
        else { expect(f.h.requests.current.size).toBe(0); expect(f.h.locks.current.size).toBe(0); }
        attemptB = f.invoke().then(() => { finishedB = true; }); await round71Wait(() => queries === 2);
        a.resolve(); await new Promise((resolve) => setTimeout(resolve, 10)); expect(finishedB).toBe(false); expect(f.posts).toHaveLength(0);
        if (entry.startsWith("create")) expect(f.q.itemAbortsRef.current.size).toBe(1); else expect(f.h.locks.current.size).toBeGreaterThan(0);
        const sharedB = loadMidjourneyQuote(waitingInput!, true); await new Promise((resolve) => setTimeout(resolve, 5)); expect(queries).toBe(2);
        b.resolve(); await attemptB; expect(await sharedB).toMatchObject({ points: 5, byok: false }); expect(f.posts).toHaveLength(1);
        expect(await loadMidjourneyQuote(waitingInput!)).toMatchObject({ points: 5 });
        expect(f.h.cancelCalls).toHaveLength(0); expect(f.q.cancelCalls).toHaveLength(0);
    } finally { a.resolve(); b.resolve(); await attemptA; await attemptB; globalThis.fetch = base; f.cleanup(); }
});

test("89-P2-1 共享询价取消一个等待者不终止兄弟，最后一个取消才释放底层", async () => {
    const base = globalThis.fetch, gate = Promise.withResolvers<void>(), a = new AbortController(), b = new AbortController(); let calls = 0, upstream: AbortSignal | undefined;
    const input = { userModelId: "r89-shared", credentialId: "c", modelName: "mj", prompt: "same" };
    invalidateMidjourneyQuotes();
    globalThis.fetch = (async (_url, options) => { calls++; upstream = options?.signal as AbortSignal; await gate.promise; return Response.json({ code: 0, data: { points: 5, byok: false, model: "mj" } }); }) as typeof fetch;
    try {
        const first = loadMidjourneyQuote(input, true, a.signal), sibling = loadMidjourneyQuote(input, true, b.signal);
        a.abort(); await expect(first).rejects.toMatchObject({ name: "AbortError" }); expect(calls).toBe(1); expect(upstream!.aborted).toBe(false);
        gate.resolve(); expect(await sibling).toMatchObject({ points: 5 }); expect(calls).toBe(1);
        const aborted = new AbortController(); aborted.abort(); await expect(loadMidjourneyQuote(input, false, aborted.signal)).rejects.toMatchObject({ name: "AbortError" }); expect(calls).toBe(1);
    } finally { gate.resolve(); globalThis.fetch = base; invalidateMidjourneyQuotes(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const existing of [false, true]) for (const useOpenAI of [false, true]) test(`89-P2-2 ${protocol}/已有会话=${existing}/换OpenAI=${useOpenAI}真实历史PATCH与GET不含未提交草稿或报价缓存`, async () => {
    const f = round87MJ(protocol, `r89-drafts-${existing}-${useOpenAI}-${protocol}`, true), base = globalThis.fetch, drafts = ["r89-private-draft-A", "r89-private-draft-B"], patches: any[] = [], saved = new Map<string, any>();
    const store = createUserLogStore<GenerationLog>("image"); f.q.env.logStore = store;
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/user/logs/image") {
            if (options?.method === "PATCH") { const value = JSON.parse(String(options.body)); patches.push(value); saved.set(value.log.id, value.log); }
            return Response.json({ code: 0, data: { logs: [...saved.values()] } });
        }
        return base(url, options);
    }) as typeof fetch;
    try {
        for (const prompt of drafts) { const input = { ...f.input("c-image"), prompt }; showMidjourneyQuote(input, await loadMidjourneyQuote(input)); }
        if (useOpenAI) {
            f.h.config.channels.filter((channel: any) => ["c-image", "c-backup"].includes(channel.id)).forEach((channel: any) => { channel.apiFormat = "openai"; });
            const candidates = f.h.config.channels.filter((channel: any) => ["c-image", "c-backup"].includes(channel.id)).map((channel: any) => ({ channelId: channel.id, modelId: channel.id + "::mj", modelName: "mj", apiFormat: "openai", capabilities: ["image"], pricing: { creditCost: 5, billingMode: "per_call", pricingVersion: "r87" } }));
            updateUserModelProtocol(f.input("c-image").userModelId, candidates, "image"); f.q.env.imageProtocol = readModelProtocol(f.h.config.imageModel, f.h.config.channels, "image");
            const parent = globalThis.fetch;
            globalThis.fetch = (async (url, options) => String(url).includes("/candidates") ? Response.json({ code: 0, data: { candidates } }) : parent(url, options)) as typeof fetch;
        }
        const prompt = "r89-actually-submitted-C";
        if (!useOpenAI) { const input = { ...f.input("c-image"), prompt }; showMidjourneyQuote(input, await loadMidjourneyQuote(input)); }
        f.q.env.prompt = prompt;
        f.q.logsRef.current = existing ? [buildImageGenerationLog({ prompt: "already submitted", model: f.h.config.imageModel, config: f.h.config, references: [], durationMs: 0, successCount: 0, failCount: 0, status: "失败", images: [], items: [] })] as any : [];
        f.q.env.activeLogId = existing ? f.q.logsRef.current[0].id : null;
        await f.q.api.generate(prompt);
        const recovered: GenerationLog[] = []; await store.iterate((log) => { recovered.push(log); });
        expect(patches.length).toBeGreaterThan(2); expect(f.posts).toHaveLength(1); expect(recovered).toHaveLength(1);
        for (const patch of patches) { const text = JSON.stringify(patch); for (const draft of drafts) expect(text).not.toContain(draft); expect(text).not.toContain("midjourneyPricing"); expect(Object.keys(patch.log.config).sort()).toEqual(["count", "imageModel", "model", "quality", "resolution", "size"]); }
        expect(recovered[0].prompt).toBe(prompt); expect(recovered[0].items[0].retryContext?.prompt).toBe(prompt); expect(recovered[0].items[0].status).toBe("success");
        // 即使另一个调用方传入完整运行配置，真正序列化的保存边界仍执行相同白名单。
        await store.setItem(recovered[0].id, compactImageLogTraces({ ...recovered[0], config: { ...f.h.config, midjourneyPricing: captureMidjourneyPricing() } } as any));
        expect(JSON.stringify(patches.at(-1))).not.toContain(drafts[0]); expect(JSON.stringify(patches.at(-1))).not.toContain("midjourneyPricing");
    } finally { await store.iterate(() => undefined).catch(() => undefined); globalThis.fetch = base; f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["create-retry", "canvas-retry"]) for (const nextProtocol of ["openai", "gemini", "grok"]) test(`90-P1-3 ${protocol}/${entry}旧 MJ 待确认报价遇到新 ${nextProtocol} 协议，重试首次零提交`, async () => {
    const f = round88Entry(protocol, entry, "protocol-change-" + nextProtocol), confirmation = { userId: useUserStore.getState().user?.id, input: f.input("c-backup"), quote: { points: 0, byok: true, model: "mj" } };
    const channels = f.h.config.channels.filter((channel: any) => ["c-image", "c-backup"].includes(channel.id));
    channels.forEach((channel: any) => { channel.apiFormat = nextProtocol; });
    const candidates = channels.map((channel: any) => ({ channelId: channel.id, modelId: channel.id + "::mj", modelName: "mj", apiFormat: nextProtocol, capabilities: ["image"], pricing: { creditCost: 5, billingMode: "per_call", pricingVersion: "r87" } }));
    updateUserModelProtocol(f.input("c-image").userModelId, candidates, "image");
    f.q.setCandidateFormat(nextProtocol); f.q.env.imageProtocol = readModelProtocol(f.h.config.imageModel, f.h.config.channels, "image");
    if (entry === "create-retry") f.q.logsRef.current[0].items[0].midjourneyQuote = confirmation;
    else f.h.nodesRef.current[0].metadata.midjourneyQuote = confirmation;
    f.state.bound = false;
    const base = globalThis.fetch;
    globalThis.fetch = (async (url, options) => String(url).includes("/candidates") ? Response.json({ code: 0, data: { candidates } }) : base(url, options)) as typeof fetch;
    try {
        await f.invoke(); expect(f.posts).toHaveLength(0);
        if (entry === "create-retry") expect(f.q.messages.some((text) => text.includes("原 Midjourney 付款报价"))).toBe(true);
        else expect(f.h.warnings.some((text) => text.includes("原 Midjourney 付款报价"))).toBe(true);
    } finally { globalThis.fetch = base; f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) test(`90-P1-3 ${protocol}快创切换到另一个用户模型时旧条目零提交`, async () => {
    const f = round88Entry(protocol, "create-retry", "other-user-model"), item = f.q.logsRef.current[0].items[0];
    item.midjourneyQuote = { userId: useUserStore.getState().user?.id, input: f.input("c-backup"), quote: { points: 0, byok: true, model: "mj" } };
    f.q.env.effectiveConfig.imageModel = "um:another-image-model"; f.q.env.effectiveConfig.model = "um:another-image-model";
    f.q.setCandidateFormat(protocol);
    try { await f.invoke(); expect(f.posts).toHaveLength(0); expect(f.q.messages.at(-1)).toContain("原 Midjourney 付款报价"); }
    finally { f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) test(`90-P1-1 ${protocol}父配置重试发现原批次待确认子结果时不重新运行整批`, async () => {
    const f = round88Entry(protocol, "canvas-main", "parent-retry"); f.state.rejectFirst = true;
    try {
        await f.invoke();
        const parent = f.h.nodesRef.current.find((node) => node.type === CanvasNodeType.Config)!;
        const failed = f.h.nodesRef.current.find((node) => node.metadata.midjourneyQuote)!;
        expect(failed).toBeDefined(); expect(failed.metadata.generationSourceNodeId).toBe(parent.id);
        const count = f.posts.length;
        await f.h.api.handleRetryNode(parent);
        expect(f.posts).toHaveLength(count);
        expect(f.h.warnings.at(-1)).toContain("重试对应结果节点");
    } finally { f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) test(`90-P1-2 ${protocol}画布离页 handoff 保存结构化付款确认并交给原节点`, async () => {
    const shared: CanvasHandoffState = { handoffs: new Map(), background: new Set() }, h = canvasHarness(shared);
    const quote = { userId: "test-only", input: { userModelId: "mj", credentialId: "c-backup", modelName: "mj", prompt: "a cat --hd", ...(protocol === "midjourney_native" ? { speed: "relax" as const } : {}), pricingVersion: "v1" }, quote: { byok: true, points: 0, model: "mj" } };
    const config = { id: "config", type: CanvasNodeType.Image, metadata: { generationMode: "image", model: "um:mj", prompt: "a cat --hd", composerContent: "a cat --hd", status: "loading", generationOperationId: "op-1" } } as any; h.nodesRef.current = [config];
    const entered = Promise.withResolvers<void>(), response = Promise.withResolvers<void>();
    const running = h.api.runCanvasMediaJob(config.id, "op-1", new AbortController().signal, ["c-image"], { kind: "image" }, async (_model: string, options: any) => {
        await options.onBeforePost(); options.onPostStarted(); entered.resolve(); await response.promise; throw new MidjourneyPricingConfirmationError(quote);
    });
    await entered.promise;
    const pendingSnapshot = await round68SavedNodes(h, `r90-handoff-${protocol}`);
    expect(pendingSnapshot[0].metadata.midjourneyQuote).toBeUndefined();
    h.env.canvasUnmountedRef = { current: true }; h.env.setNodes = () => {};
    response.resolve(); await running.catch(() => undefined);
    const operationId = pendingSnapshot[0].metadata.generationOperationId!;
    expect(shared.handoffs.get(`project:${config.id}:${operationId}`)).toMatchObject({ quote, rejected: expect.any(String) });
    const restored = canvasHarness(shared); restored.nodesRef.current = pendingSnapshot;
    restored.api.reconcileCanvasTaskHandoff(config.id, operationId, true);
    expect(restored.nodesRef.current[0].metadata).toMatchObject({ status: "error", midjourneyQuote: quote, generationSubmissionPending: false });
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) test(`90-P2-1 ${protocol}面板切 A→B→A 后重开报价不等旧请求，迟到旧回执不覆盖新值`, async () => {
    const f = round88Entry(protocol, "create-main", "panel-ab-a"), panel = round88Panel(f), base = globalThis.fetch, old = Promise.withResolvers<void>(), next = Promise.withResolvers<void>();
    let aCount = 0, oldSignal: AbortSignal | undefined;
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/generation/estimate") {
            const prompt = JSON.parse(String(options?.body)).prompt;
            if (prompt === f.prompt) { aCount++; if (aCount === 1) { oldSignal = options?.signal as AbortSignal; await old.promise; } if (aCount === 2) await next.promise; return Response.json({ code: 0, data: { points: aCount === 1 ? 0 : 5, byok: false, model: "mj" } }); }
            return Response.json({ code: 0, data: { points: 3, byok: false, model: "mj" } });
        }
        return base(url, options);
    }) as typeof fetch;
    try {
        panel.render(); await round71Wait(() => aCount === 1);
        panel.render("panel-B"); await round71Wait(() => panel.render("panel-B").estimate?.points === 3);
        expect(oldSignal?.aborted).toBe(true);
        panel.render(); await round71Wait(() => aCount === 2);
        expect(panel.render().loading).toBe(true);
        next.resolve(); await round71Wait(() => panel.render().estimate?.points === 5);
        old.resolve(); await new Promise((resolve) => setTimeout(resolve, 5));
        expect(panel.render().estimate).toMatchObject({ points: 5, byok: false }); expect(aCount).toBe(2);
    } finally { old.resolve(); next.resolve(); panel.cleanup(); globalThis.fetch = base; f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) test(`90-P2-1 ${protocol}两个面板共享 A，只在最后一个关闭后允许新查询`, async () => {
    const f = round88Entry(protocol, "create-main", "panel-shared"), first = round88Panel(f), second = round88Panel(f), base = globalThis.fetch, old = Promise.withResolvers<void>();
    let estimates = 0, oldSignal: AbortSignal | undefined;
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/generation/estimate") {
            estimates++;
            if (estimates === 1) { oldSignal = options?.signal as AbortSignal; await old.promise; }
            return Response.json({ code: 0, data: { points: estimates === 1 ? 0 : 5, byok: false, model: "mj" } });
        }
        return base(url, options);
    }) as typeof fetch;
    try {
        first.render(); await round71Wait(() => estimates === 1); second.render(); await new Promise((resolve) => setTimeout(resolve, 300));
        expect(estimates).toBe(1); first.cleanup(); expect(oldSignal?.aborted).toBe(false);
        second.cleanup(); expect(oldSignal?.aborted).toBe(true);
        const next = round88Panel(f); next.render(); await round71Wait(() => estimates === 2);
        await round71Wait(() => next.render().estimate?.points === 5);
        old.resolve(); await new Promise((resolve) => setTimeout(resolve, 5)); expect(next.render().estimate).toMatchObject({ points: 5, byok: false });
        next.cleanup();
    } finally { old.resolve(); globalThis.fetch = base; f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["canvas-main", "group"]) for (const action of ["delete", "stop"]) for (const firstBYOK of [false, true]) test(`91-P1-1 ${protocol}/${entry}/${action}/首选BYOK=${firstBYOK}父级不沿用已消失的付款提示重试，明确新生成才提交`, async () => {
    const f = round88Entry(protocol, entry, `orphan-${action}-${firstBYOK}`), panel = round88Panel(f), gate = Promise.withResolvers<void>();
    f.state.firstBYOK = firstBYOK; f.state.rejectFirst = true;
    let base = globalThis.fetch, waiting: Promise<void> | undefined;
    try {
        panel.render(); await round71Wait(() => panel.render().estimate !== null);
        await f.invoke();
        const result = f.h.nodesRef.current.find((n) => n.metadata.midjourneyQuote)!, parent = f.h.nodesRef.current.find((n) => n.id === "config")!;
        expect(parent.metadata.status).toBe("error"); expect(parent.metadata.errorDetails).toContain(firstBYOK ? "5 点" : "MOAI");
        f.posts.length = 0; f.state.rejectFirst = false;
        if (action === "delete") f.h.api.deleteNodes(new Set([result.id]));
        else {
            let entered = false;
            globalThis.fetch = (async (url, options) => { if (String(url) === "/go-api/generation/estimate") { entered = true; await gate.promise; } return base(url, options); }) as typeof fetch;
            waiting = f.h.api.handleRetryNode(result); await round71Wait(() => entered);
            f.h.api.confirmStopGeneration(result.id); await waiting;
            expect(f.h.nodesRef.current.find((n) => n.id === result.id)?.metadata.status).toBe("idle");
            globalThis.fetch = base;
        }
        const cleanParent = f.h.nodesRef.current.find((n) => n.id === parent.id)!;
        expect(cleanParent.metadata.status).toBe("idle"); expect(cleanParent.metadata.errorDetails).toBeUndefined();
        f.h.nodesRef.current = await round68SavedNodes(f.h, `r91-orphan-${protocol}-${entry}-${action}-${firstBYOK}`) as any;
        panel.focus(); panel.render(); await round71Wait(() => panel.render().estimate !== null);
        expect(panel.render().estimate.byok).toBe(firstBYOK);
        await f.h.api.handleRetryNode(parent); expect(f.posts).toHaveLength(0); // stale toolbar callback must also be harmless
        await f.h.api.handleGenerateNode(parent.id, "image", f.prompt);
        expect(f.posts).toEqual([{ credential: "c-image", confirmation: { byok: firstBYOK, points: firstBYOK ? 0 : 5 } }]);
    } finally { gate.resolve(); await waiting; globalThis.fetch = base; panel.cleanup(); f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["canvas-main", "group"]) test(`91-P1-1 ${protocol}/${entry}删除撤销恢复本条报价，成功结果不重发，新批次不被旧报价阻塞`, async () => {
    const f = round88Entry(protocol, entry, "orphan-undo"), panel = round88Panel(f);
    f.state.rejectFirst = true; let history: ReturnType<typeof round70History> | undefined;
    try {
        panel.render(); await round71Wait(() => panel.render().estimate !== null); await f.invoke();
        const result = f.h.nodesRef.current.find((n) => n.metadata.midjourneyQuote)!;
        history = round70History(f.h); f.h.api.deleteNodes(new Set([result.id])); await history.commit(); await history.undo();
        expect(f.h.nodesRef.current.find((n) => n.id === result.id)?.metadata.midjourneyQuote).toEqual(result.metadata.midjourneyQuote);
        f.state.rejectFirst = false; f.posts.length = 0;
        await f.h.api.handleRetryNode(f.h.nodesRef.current.find((n) => n.id === "config")!); expect(f.posts).toHaveLength(0);
        await f.h.api.handleRetryNode(f.h.nodesRef.current.find((n) => n.id === result.id)!);
        expect(f.posts).toEqual([{ credential: "c-backup", confirmation: { byok: true, points: 0 } }]);
        await f.h.api.handleRetryNode(f.h.nodesRef.current.find((n) => n.id === "config")!); expect(f.posts).toHaveLength(1);
        panel.focus(); panel.render(); await round71Wait(() => panel.render().estimate !== null);
        await f.h.api.handleGenerateNode("config", "image", f.prompt); expect(f.posts).toHaveLength(2);
        expect(f.posts[1]).toEqual({ credential: "c-image", confirmation: { byok: false, points: 5 } });
    } finally { history?.cleanup(); panel.cleanup(); f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["canvas-main", "group"]) for (const changedPrompt of [false, true]) for (const firstBYOK of [false, true]) test(`91-P1-2 ${protocol}/${entry}/改提示词=${changedPrompt}/首选BYOK=${firstBYOK}原地新操作询价503不继承上次付款确认，保存读回后可重试`, async () => {
    const f = round88Entry(protocol, entry, `new-op-${changedPrompt}-${firstBYOK}`), panel = round88Panel(f);
    f.state.firstBYOK = firstBYOK; f.state.rejectFirst = true;
    const base = globalThis.fetch; let fail = false; const bodies: any[] = [];
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/generation/estimate" && fail) return Response.json({ code: 503, msg: "estimate unavailable" }, { status: 503 });
        if (new URL(String(url), "http://test").pathname === "/go-api/generation/jobs" && options?.method === "POST") bodies.push(JSON.parse(String(options.body)));
        return base(url, options);
    }) as typeof fetch;
    try {
        panel.render(); await round71Wait(() => panel.render().estimate !== null); await f.invoke();
        const result = f.h.nodesRef.current.find((n) => n.metadata.midjourneyQuote)!, previousOperation = result.metadata.generationOperationId;
        expect(result.metadata.midjourneyQuote?.input.credentialId).toBe("c-backup");
        const prompt = changedPrompt ? "a dog --hd" : f.prompt;
        panel.render(prompt); panel.focus(); panel.render(prompt); await round71Wait(() => panel.render(prompt).estimate !== null);
        f.state.rejectFirst = false; f.posts.length = 0; bodies.length = 0; fail = true;
        await f.h.api.handleGenerateNode(result.id, "image", prompt);
        const current = f.h.nodesRef.current.find((n) => n.id === result.id)!;
        expect(current.metadata.generationOperationId).not.toBe(previousOperation); expect(current.metadata.status).toBe("error");
        expect(current.metadata.prompt).toBe(prompt); expect(current.metadata.midjourneyQuote).toBeUndefined(); expect(f.posts).toHaveLength(0);
        f.h.nodesRef.current = await round68SavedNodes(f.h, `r91-new-op-${protocol}-${entry}-${changedPrompt}-${firstBYOK}`) as any;
        expect(f.h.nodesRef.current.find((n) => n.id === result.id)?.metadata.midjourneyQuote).toBeUndefined();
        fail = false;
        if (changedPrompt) {
            // A fresh page has no panel offers: the new operation must acquire its own confirmation, not revive B/cat.
            panel.cleanup(); invalidateMidjourneyQuotes();
            await f.h.api.handleRetryNode(f.h.nodesRef.current.find((n) => n.id === result.id)!);
            expect(f.posts).toHaveLength(0);
            expect(f.h.nodesRef.current.find((n) => n.id === result.id)?.metadata.midjourneyQuote).toMatchObject({ input: { credentialId: "c-image", prompt }, quote: { byok: firstBYOK, points: firstBYOK ? 0 : 5 } });
        }
        await f.h.api.handleRetryNode(f.h.nodesRef.current.find((n) => n.id === result.id)!);
        expect(f.posts).toEqual([{ credential: "c-image", confirmation: { byok: firstBYOK, points: firstBYOK ? 0 : 5 } }]);
        expect(bodies).toHaveLength(1); expect(bodies[0].prompt).toBe(prompt);
    } finally { globalThis.fetch = base; panel.cleanup(); f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["create-retry", "canvas-retry"]) for (const points of [2, 8]) test(`91-P2-1 ${protocol}/${entry}/首选调价5到${points}已显示的新主面板价格不能替旧条目确认`, async () => {
    const f = round88Entry(protocol, entry, "primary-version-" + points), base = globalThis.fetch, pricingVersion = "r91-primary-" + points;
    const confirmation = { userId: useUserStore.getState().user?.id, input: f.input("c-image"), quote: { byok: false, points: 5, model: "mj" } };
    if (entry === "create-retry") f.q.logsRef.current[0].items[0].midjourneyQuote = confirmation;
    else f.h.nodesRef.current[0].metadata.midjourneyQuote = confirmation;
    const failed = round89Failed(f, entry); f.state.bound = false;
    globalThis.fetch = (async (url, options) => {
        const path = new URL(String(url), "http://test").pathname, response = await base(url, options);
        if (path.endsWith("/candidates")) { const payload = await response.json(); payload.data.candidates.forEach((c: any) => Object.assign(c.pricing, { creditCost: points, pricingVersion })); return Response.json(payload); }
        if (path === "/go-api/generation/estimate") return Response.json({ code: 0, data: { byok: false, points, model: "mj" } });
        return response;
    }) as typeof fetch;
    const panel = round88Panel(f);
    try {
        const candidates = await resolveUserModelCandidates(confirmation.input.userModelId, { capability: "image" });
        updateUserModelProtocol(confirmation.input.userModelId, candidates, "image"); updateUserModelProtocol(confirmation.input.userModelId, candidates);
        f.q.env.imageProtocol = readModelProtocol(f.h.config.imageModel, f.h.config.channels, "image");
        panel.render(); await round71Wait(() => panel.render().estimate?.points === points); f.estimates.length = 0;
        await failed.retry(); expect(f.estimates).toEqual(["c-image"]); expect(f.posts).toHaveLength(0);
        expect(failed.current()).toMatchObject({ input: { pricingVersion, credentialId: "c-image" }, quote: { points, byok: false } });
        await failed.retry(); expect(f.posts).toEqual([{ credential: "c-image", confirmation: { byok: false, points } }]);
    } finally { globalThis.fetch = base; panel.cleanup(); f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["create-main", "canvas-main", "group"]) for (const change of ["raise", "lower", "same", "503"]) test(`91-P2-1 ${protocol}/${entry}/${change}旧条目只调版本可重询原候选，首次不提交，第二次只按新报价提交一次`, async () => {
    const f = round88Entry(protocol, entry, "version-" + change), panel = round88Panel(f), base = globalThis.fetch;
    f.state.firstBYOK = true; f.state.rejectFirst = true;
    try {
        panel.render(); await round71Wait(() => panel.render().estimate !== null); await f.invoke();
        const failed = round89Failed(f, entry); expect(failed.confirmation.quote).toMatchObject({ points: 5, byok: false });
        f.state.rejectFirst = false; f.posts.length = 0; f.estimates.length = 0;
        const points = change === "lower" ? 2 : change === "same" ? 5 : 8, pricingVersion = "r91-" + change;
        let fail = change === "503";
        globalThis.fetch = (async (url, options) => {
            const path = new URL(String(url), "http://test").pathname;
            if (path === "/go-api/generation/estimate" && fail) return Response.json({ code: 503, msg: "estimate unavailable" }, { status: 503 });
            const response = await base(url, options);
            if (path.endsWith("/candidates")) { const payload = await response.json(); payload.data.candidates.forEach((c: any) => Object.assign(c.pricing, { creditCost: points, pricingVersion })); return Response.json(payload); }
            if (path === "/go-api/generation/estimate") { const payload = await response.json(); if (!payload.data.byok) payload.data.points = points; return Response.json(payload); }
            return response;
        }) as typeof fetch;
        const candidates = await resolveUserModelCandidates(failed.confirmation.input.userModelId, { capability: "image" });
        updateUserModelProtocol(failed.confirmation.input.userModelId, candidates, "image"); updateUserModelProtocol(failed.confirmation.input.userModelId, candidates);
        Object.assign(f.h.config, { pricingVersion });
        f.q.env.imageProtocol = readModelProtocol(f.h.config.imageModel, f.h.config.channels, "image"); // React rerender after the page has read the new price table
        if (fail) { await failed.retry(); expect(f.posts).toHaveLength(0); expect(failed.current()).toEqual(failed.confirmation); fail = false; }
        await failed.retry();
        expect(f.estimates).toEqual(["c-backup"]); expect(f.posts).toHaveLength(0);
        expect(failed.current()).toMatchObject({ input: { credentialId: "c-backup", prompt: f.prompt, pricingVersion }, quote: { byok: false, points } });
        if (entry.startsWith("create")) f.q.logsRef.current = JSON.parse(JSON.stringify(f.q.logsRef.current));
        else f.h.nodesRef.current = await round68SavedNodes(f.h, `r91-price-${protocol}-${entry}-${change}`) as any;
        await failed.retry();
        expect(f.posts).toEqual([{ credential: "c-backup", confirmation: { byok: false, points } }]); expect(failed.current()).toBeUndefined();
    } finally { globalThis.fetch = base; panel.cleanup(); f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const entry of ["canvas-main", "group"]) for (const action of ["new-success", "new-503", "retry-delete"]) for (const changedPrompt of [false, true]) test(`92-P1-1 ${protocol}/${entry}/${action}/改提示词=${changedPrompt}旧父级不保留付款错误，也不按当前面板另扣费`, async () => {
    const f = round88Entry(protocol, entry, `parent-${action}-${changedPrompt}`), panel = round88Panel(f), base = globalThis.fetch;
    f.state.rejectFirst = true;
    try {
        panel.render(); await round71Wait(() => panel.render().estimate !== null); await f.invoke();
        const result = f.h.nodesRef.current.find((n) => n.metadata.midjourneyQuote)!, parent = f.h.nodesRef.current.find((n) => n.id === "config")!;
        expect(parent.metadata.errorDetails).toContain("MOAI");
        expect(parent.metadata.generationQuotePendingBatchId).toBe(parent.metadata.generationOperationId);
        f.state.rejectFirst = false; f.posts.length = 0;
        if (action === "retry-delete") {
            await f.h.api.handleRetryNode(result);
            const delivered = f.h.nodesRef.current.find((n) => n.id === result.id)!;
            expect(delivered.metadata.midjourneyQuote).toBeUndefined(); expect(delivered.metadata.status).toBe("success");
            expect(f.h.nodesRef.current.find((n) => n.id === parent.id)?.metadata.errorDetails).toBeUndefined();
            f.h.api.deleteNodes(new Set([result.id]));
        } else {
            const prompt = changedPrompt ? "a dog --hd" : f.prompt;
            panel.focus(); panel.render(prompt); await round71Wait(() => panel.render(prompt).estimate !== null);
            globalThis.fetch = (async (url, options) => action === "new-503" && String(url) === "/go-api/generation/estimate" ? Response.json({ code: 503, msg: "estimate unavailable" }, { status: 503 }) : base(url, options)) as typeof fetch;
            await f.h.api.handleGenerateNode(result.id, "image", prompt);
            expect(f.h.nodesRef.current.find((n) => n.id === result.id)?.metadata.status).toBe(action === "new-success" ? "success" : "error");
        }
        const count = f.posts.length;
        const liveParent = f.h.nodesRef.current.find((n) => n.id === parent.id)!;
        if (action !== "retry-delete") { expect(liveParent.metadata.status).toBe("idle"); expect(liveParent.metadata.errorDetails).toBeUndefined(); }
        else { expect(liveParent.metadata.status).toBe("idle"); expect(liveParent.metadata.errorDetails).toBeUndefined(); }
        f.h.nodesRef.current = await round68SavedNodes(f.h, `r92-parent-${protocol}-${entry}-${action}-${changedPrompt}`) as any;
        globalThis.fetch = base; panel.focus(); panel.render(); await round71Wait(() => panel.render().estimate !== null);
        await f.h.api.handleRetryNode(parent); await f.h.api.handleRetryNode(f.h.nodesRef.current.find((n) => n.id === parent.id)!);
        expect(f.posts).toHaveLength(count);
    } finally { globalThis.fetch = base; panel.cleanup(); f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const action of ["new", "delete", "new-parent"]) test(`92-P1-1 ${protocol}/${action}原批次仍有待确认兄弟或父级已换批次时不清错状态`, async () => {
    const f = round88Entry(protocol, "canvas-main", "parent-sibling-" + action), panel = round88Panel(f);
    f.state.rejectFirst = true;
    try {
        panel.render(); await round71Wait(() => panel.render().estimate !== null); await f.invoke();
        const result = f.h.nodesRef.current.find((n) => n.metadata.midjourneyQuote)!;
        f.h.nodesRef.current.push({ ...structuredClone(result), id: "sibling" });
        f.state.rejectFirst = false; f.posts.length = 0;
        if (action === "new-parent") f.h.nodesRef.current = f.h.nodesRef.current.map((n) => n.id === "config" ? { ...n, metadata: { ...n.metadata, generationOperationId: "next-parent-op", status: "error", errorDetails: "new batch failed" } } : n);
        if (action === "new") {
            panel.focus(); panel.render(); await round71Wait(() => panel.render().estimate !== null);
            await f.h.api.handleGenerateNode(result.id, "image", f.prompt);
        } else f.h.api.deleteNodes(new Set([result.id]));
        const parent = f.h.nodesRef.current.find((n) => n.id === "config")!;
        expect(parent.metadata.status).toBe("error"); expect(parent.metadata.errorDetails).toContain(action === "new-parent" ? "new batch" : "MOAI");
        if (action !== "new-parent") { const count = f.posts.length; await f.h.api.handleRetryNode(parent); expect(f.posts).toHaveLength(count); }
    } finally { panel.cleanup(); f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) test(`92-P1-1 ${protocol}独立生成或成功后删除再撤销，不复活父级旧付款入口`, async () => {
    const f = round88Entry(protocol, "canvas-main", "parent-history"), panel = round88Panel(f);
    f.state.rejectFirst = true; let history: ReturnType<typeof round70History> | undefined;
    try {
        panel.render(); await round71Wait(() => panel.render().estimate !== null); await f.invoke();
        const result = f.h.nodesRef.current.find((n) => n.metadata.midjourneyQuote)!;
        f.state.rejectFirst = false; f.posts.length = 0;
        await f.h.api.handleRetryNode(result);
        history = round70History(f.h); f.h.api.deleteNodes(new Set([result.id])); await history.commit(); await history.undo();
        const restored = f.h.nodesRef.current.find((n) => n.id === result.id)!;
        expect(restored.metadata.status).toBe("success"); expect(restored.metadata.midjourneyQuote).toBeUndefined();
        expect(f.h.nodesRef.current.find((n) => n.id === "config")?.metadata.errorDetails).toBeUndefined();
        const count = f.posts.length; await f.h.api.handleRetryNode(f.h.nodesRef.current.find((n) => n.id === "config")!); expect(f.posts).toHaveLength(count);
    } finally { history?.cleanup(); panel.cleanup(); f.cleanup(); }
});

for (const protocol of ["openai", "gemini", "grok"]) for (const scenario of ["503", "offline", "404", "known-404", "empty", "second-read"]) test(`95-P1-1 ${protocol}/${scenario}混合组先读有效参考，创建复用快照而不重复下载`, async () => {
    const f = round88Entry(protocol, "group", "r95-reference-" + scenario), mib = 1024 * 1024;
    const refs = round94References(f, scenario === "second-read" ? [mib] : [13 * mib, 13 * mib, 13 * mib, scenario === "known-404" ? 13 * mib : undefined]);
    const key = refs.at(-1)!.id, base = globalThis.fetch; let reads = 0;
    globalThis.fetch = (async (url, options) => {
        if (String(url).includes("/go-api/storage/files/") && decodeURIComponent(String(url).split("/").at(-1)!) === key) {
            reads++;
            if (scenario === "offline") throw new TypeError("offline");
            if (scenario === "empty") return new Response(new Blob([]));
            if (scenario === "503" || scenario.includes("404") || (scenario === "second-read" && reads > 1)) return new Response("missing", { status: scenario === "503" ? 503 : 404 });
        }
        return base(url, options);
    }) as typeof fetch;
    try {
        await f.invoke();
        expect(f.posts).toHaveLength(scenario === "second-read" ? 2 : 0);
        expect(reads).toBe(scenario === "known-404" ? 0 : 1); // Known 52MiB rejects before any download.
        if (scenario !== "second-read") {
            f.h.env.connectionsRef.current = f.h.env.connectionsRef.current.slice(0, 3);
            await f.invoke();
        }
        expect(f.posts.filter((p) => p.credential === "c-image")).toHaveLength(1);
        expect(f.posts.filter((p) => p.credential === "c-audio")).toHaveLength(1);
        expect(f.h.requests.current.size).toBe(0); expect(f.h.locks.current.size).toBe(0);
    } finally { globalThis.fetch = base; f.cleanup(); }
});

for (const protocol of ["openai", "gemini", "grok"]) test(`95-P1-1 ${protocol}已知小图404也必须拦住兄弟，缺bytes读取实际13MiB后拦住52MiB`, async () => {
    const f = round88Entry(protocol, "group", "r95-known-missing"), base = globalThis.fetch, mib = 1024 * 1024;
    const refs = round94References(f, [mib]); let missing = true, reads = 0;
    globalThis.fetch = (async (url, options) => {
        if (String(url).includes("/go-api/storage/files/") && decodeURIComponent(String(url).split("/").at(-1)!) === refs[0].id) {
            reads++;
            return missing ? new Response("missing", { status: 404 }) : new Response(Buffer.concat([f.h.picture(refs[0].id), Buffer.alloc(13 * mib)]));
        }
        return base(url, options);
    }) as typeof fetch;
    try {
        await f.invoke(); expect(reads).toBe(1); expect(f.posts).toHaveLength(0);
        missing = false;
        f.h.nodesRef.current = f.h.nodesRef.current.map((n) => n.id === refs[0].id ? { ...n, metadata: { ...n.metadata, bytes: undefined } } : n);
        const extra = [1, 2, 3].map((i) => ({ ...f.h.referenceNode(`image:r95-extra-${i}`), metadata: { ...f.h.referenceNode(`image:r95-extra-${i}`).metadata, bytes: 13 * mib } }));
        f.h.nodesRef.current.push(...extra); f.h.env.connectionsRef.current.push(...extra.map((n) => ({ id: n.id, fromNodeId: n.id, toNodeId: "config" })));
        await f.invoke(); expect(f.posts).toHaveLength(0); expect(reads).toBe(2);
        f.h.env.connectionsRef.current = []; await f.invoke(); expect(f.posts).toHaveLength(2);
    } finally { globalThis.fetch = base; f.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) for (const original of ["main", "retry"]) for (const entry of ["main", "retry"]) for (const edit of ["", "A", "user revised"]) for (const resourceFailure of [false, true]) test(`98-P1-1 ${protocol}/${original}刷新后${entry}/正文=${edit}/登记失败=${resourceFailure}新操作不继承旧自动正文`, async () => {
    const id = `r98-refresh-${protocol}-${original}-${entry}-${edit}-${resourceFailure}`, h = round95Text(id, protocol, { handoffs: new Map(), background: new Set() });
    h.nodesRef.current = [h.configNode("text")];
    if (original === "retry") { h.rejectNext(1); await h.api.handleGenerateNode("config", "text", "original"); }
    const stream = round95TextStream(protocol), running = original === "retry" ? h.api.handleRetryNode(h.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!) : h.api.handleGenerateNode("config", "text", "original");
    let restored: typeof h | undefined, next: ReturnType<typeof round95TextStream> | undefined;
    try {
        await waitFor(() => stream.posts.length === 1); stream.send("A"); await waitFor(() => h.nodesRef.current.some((n) => n.metadata.content === "A"));
        const saved = await round73SavedProject(h, id), oldTarget = saved.nodes.find((n: any) => n.type === CanvasNodeType.Text);
        expect(oldTarget.metadata.generationTextContent).toBe("A");
        round75Unmount(h); stream.fail(); await running;
        // 真正刷新：新实例没有旧模块的交接表，不能用站内返回冒充。
        restored = round95Text(id, protocol, { handoffs: new Map(), background: new Set() }); restored.nodesRef.current = resetInterruptedGeneration(saved.nodes) as any;
        let freshId = 0; restored.env.nanoid = () => `r98-new-${++freshId}`;
        restored.env.connectionsRef.current = saved.connections;
        restored.api.handleNodeContentChange(oldTarget.id, edit); restored.api.handleNodePromptChange(oldTarget.id, "new prompt");
        next = round95TextStream(protocol); if (resourceFailure) next.failResource();
        const run = entry === "retry" ? restored.api.handleRetryNode(restored.nodesRef.current.find((n) => n.id === oldTarget.id)!) : restored.api.handleGenerateNode(oldTarget.id, "text", "new prompt");
        await waitFor(() => next!.posts.length === 1); next.send("redone"); next.close(); await run;
        expect(next.resources[0].content).toBe("redone");
        const delivered = restored.nodesRef.current.find((n) => n.metadata.content === "redone"); expect(delivered).toBeDefined();
        expect(delivered!.metadata.status).toBe("success"); expect(delivered!.metadata.generationTextContent).toBeUndefined(); expect(delivered!.metadata.generationTextPending).toBeUndefined();
        if (resourceFailure) expect(delivered!.metadata.errorDetails).toContain("资源登记失败");
        const final = await round73SavedProject(restored, id);
        expect(final.nodes.find((n: any) => n.id === delivered!.id).metadata.content).toBe("redone");
        expect(next.posts).toHaveLength(1);
    } finally { next?.cleanup(); restored?.cleanup(); stream.cleanup(); h.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) for (const entry of ["main", "retry"]) test(`98-P1-1 ${protocol}/${entry}旧标记只在新操作开始重建，在途正文编辑仍受保护`, async () => {
    const id = `r98-baseline-${protocol}-${entry}`, h = round95Text(id, protocol, { handoffs: new Map(), background: new Set() });
    h.nodesRef.current = [h.configNode("text")]; h.rejectNext(1); await h.api.handleGenerateNode("config", "text", "original");
    const target = h.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!;
    target.metadata = { ...target.metadata, generationTextContent: "old A", generationTextPending: true, content: "" };
    const stream = round95TextStream(protocol), running = entry === "retry" ? h.api.handleRetryNode(target) : h.api.handleGenerateNode(target.id, "text", "new prompt");
    try {
        await waitFor(() => stream.posts.length === 1); h.api.handleNodeContentChange(target.id, "in-flight edit");
        stream.send("redone"); stream.close(); await running;
        const saved = await round73SavedProject(h, id), final = saved.nodes.find((n: any) => n.id === target.id);
        expect(final.metadata.content).toBe("in-flight edit"); expect(final.metadata.status).toBe("success"); expect(final.metadata.generationTextPending).toBeUndefined();
        expect(stream.resources[0].content).toBe("redone"); expect(stream.posts).toHaveLength(1);
    } finally { stream.cleanup(); h.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) for (const entry of ["main", "retry"]) for (const timing of ["before-leave", "after-return"]) for (const stop of [false, true]) test(`98-P2-2 ${protocol}/${entry}/${timing}/停止=${stop}手动正文不阻止同操作恢复和收尾`, async () => {
    const id = `r98-resume-edit-${protocol}-${entry}-${timing}-${stop}`, shared: CanvasHandoffState = { handoffs: new Map(), background: new Set() }, events = new EventTarget(), h = round95Text(id, protocol, shared);
    h.nodesRef.current = [h.configNode("text")];
    if (entry === "retry") { h.rejectNext(1); await h.api.handleGenerateNode("config", "text", "original"); }
    const stream = round95TextStream(protocol), unbind = round95TextMount(h, events);
    const running = entry === "retry" ? h.api.handleRetryNode(h.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!) : h.api.handleGenerateNode("config", "text", "original");
    let restored: typeof h | undefined, cleanup = () => {};
    try {
        await waitFor(() => stream.posts.length === 1); stream.send("A"); await waitFor(() => h.nodesRef.current.some((n) => n.metadata.content === "A"));
        const target = h.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!;
        if (timing === "before-leave") h.api.handleNodeContentChange(target.id, "my text");
        const saved = await round73SavedProject(h, id); round75Unmount(h); unbind(); const previousFetch = globalThis.fetch;
        restored = round95Text(id, protocol, shared); restored.nodesRef.current = resetInterruptedGeneration(saved.nodes) as any; restored.env.connectionsRef.current = saved.connections;
        const nextFetch = globalThis.fetch; globalThis.fetch = ((url, options) => String(url) === "/go-api/user/resources/text" ? previousFetch(url, options) : nextFetch(url, options)) as typeof fetch;
        cleanup = round95TextMount(restored, events);
        expect(restored.nodesRef.current.find((n) => n.id === target.id)?.metadata.status).toBe("loading");
        expect(restored.nodesRef.current.find((n) => n.id === target.id)?.metadata.errorDetails).toBeUndefined();
        if (timing === "after-return") restored.api.handleNodeContentChange(target.id, "my text");
        stream.send("B"); stream.send("C"); await waitFor(() => [...shared.texts!.values()][0].content === "ABC");
        if (stop) {
            const confirm = round66Confirm(restored); restored.api.confirmStopGeneration(entry === "retry" ? target.id : "config");
            await waitFor(() => confirm.dialogs.length === 1); confirm.dialogs[0].resolve(true);
        } else stream.close();
        await running;
        const final = await round73SavedProject(restored, id), text = final.nodes.find((n: any) => n.id === target.id);
        expect(text.metadata).toMatchObject({ content: "my text", status: stop ? "idle" : "success" });
        expect(text.metadata.errorDetails).toBeUndefined(); expect(text.metadata.generationTextPending).toBeUndefined(); expect(text.metadata.generationTextContent).toBeUndefined();
        const reopened = resetInterruptedGeneration(final.nodes); expect(reopened.find((n) => n.id === target.id)?.metadata).toMatchObject({ content: "my text", status: stop ? "idle" : "success" });
        expect(stream.posts).toHaveLength(1); expect(restored.requests.current.size).toBe(0);
    } finally { unbind(); cleanup(); restored?.cleanup(); stream.cleanup(); h.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) for (const entry of ["main", "retry"]) for (const returned of [false, true]) test(`99-P1-1 ${protocol}/${entry}/回页=${returned}手动正文同步后无新片段保持数组引用稳定`, async () => {
    const id = `r99-render-${protocol}-${entry}-${returned}`, shared: CanvasHandoffState = { handoffs: new Map(), background: new Set() }, events = new EventTarget(), h = round95Text(id, protocol, shared);
    h.nodesRef.current = [h.configNode("text")];
    if (entry === "retry") { h.rejectNext(1); await h.api.handleGenerateNode("config", "text", "original"); }
    const stream = round95TextStream(protocol), unbind = round95TextMount(h, events);
    const running = entry === "retry" ? h.api.handleRetryNode(h.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!) : h.api.handleGenerateNode("config", "text", "original");
    let restored: typeof h | undefined, cleanup = () => {};
    try {
        await waitFor(() => stream.posts.length === 1); stream.send("A"); await waitFor(() => h.nodesRef.current.some((n) => n.metadata.content === "A"));
        const target = h.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!; h.api.handleNodeContentChange(target.id, "my text");
        let current = h;
        if (returned) {
            const saved = await round73SavedProject(h, id); round75Unmount(h); unbind(); const previousFetch = globalThis.fetch;
            restored = round95Text(id, protocol, shared); restored.nodesRef.current = resetInterruptedGeneration(saved.nodes) as any; restored.env.connectionsRef.current = saved.connections;
            const nextFetch = globalThis.fetch; globalThis.fetch = ((url, options) => String(url) === "/go-api/user/resources/text" ? previousFetch(url, options) : nextFetch(url, options)) as typeof fetch;
            current = restored;
        }
        let update!: (nodes: typeof h.nodesRef.current) => typeof h.nodesRef.current;
        const originalSet = current.env.setNodes;
        current.env.setNodes = (fn: typeof update) => { update = fn; originalSet(fn); };
        cleanup = round95TextMount(current, events);
        expect(current.nodesRef.current.find((n) => n.id === target.id)?.metadata).toMatchObject({ content: "my text", status: "loading", generationTextPending: true });
        let nodes = current.nodesRef.current;
        for (let i = 0; i < 64; i++) { const next = update(nodes); expect(Object.is(next, nodes)).toBe(true); nodes = next; }
        const savedWindow = globalThis.window, previousAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
        const document: any = { nodeType: 9, addEventListener() {}, removeEventListener() {} };
        const hostWindow: any = { document, HTMLIFrameElement: class {} }; document.defaultView = hostWindow;
        const container: any = { nodeType: 1, nodeName: "DIV", tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: document, addEventListener() {}, removeEventListener() {} };
        let commits = 0;
        function RenderProbe() {
            const [value, setValue] = React.useState(nodes);
            React.useEffect(() => { commits++; if (commits < 40) setValue(update); }, [value]);
            return null;
        }
        globalThis.window = hostWindow; (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
        const root = createRoot(container);
        try { await React.act(async () => { root.render(React.createElement(RenderProbe)); }); expect(commits).toBe(1); }
        finally { await React.act(async () => root.unmount()); globalThis.window = savedWindow; (globalThis as any).IS_REACT_ACT_ENVIRONMENT = previousAct; }
        stream.send("BC"); await waitFor(() => [...shared.texts!.values()][0].content === "ABC");
        nodes = update(nodes); expect(Object.is(update(nodes), nodes)).toBe(true);
        stream.close(); await running;
        const saved = await round73SavedProject(current, id);
        expect(saved.nodes.find((n: any) => n.id === target.id).metadata).toMatchObject({ content: "my text", status: "success" });
        expect(saved.nodes.find((n: any) => n.id === target.id).metadata.generationTextPending).toBeUndefined(); expect(stream.posts).toHaveLength(1);
    } finally { unbind(); cleanup(); restored?.cleanup(); stream.cleanup(); h.cleanup(); }
});

for (const protocol of ["openai", "minimax", "gemini"]) for (const kind of ["image", "video", "audio"] as const) for (const entry of ["single", "retry", "quick", "quick-retry"]) test(`99-P2-1 ${protocol}/${kind}/${entry}首选429后复用原内容，第二次下载503不影响备用`, async () => {
    const f = round98Video(protocol, kind, 1, `r99-fallback-${protocol}-${kind}-${entry}`), { h } = f;
    const backup = { ...f.channel, id: "c-video-backup" }; h.config.channels.push(backup);
    const candidates = [...f.candidates, { ...f.candidates[0], channelId: backup.id, modelId: backup.id + "::movie-2K" }];
    updateUserModelProtocol(userModelIdOf(h.config.videoModel), candidates, "video");
    const quick = entry.startsWith("quick") ? round98QuickVideo(f) : undefined, base = globalThis.fetch;
    let warmup = entry.endsWith("retry"), reads = 0; const bodies: any[] = [], credentials: string[] = [];
    globalThis.fetch = (async (url, options) => {
        if (String(url).includes(f.id + "-video/candidates")) return Response.json({ code: 0, data: { candidates } });
        if (String(url).startsWith("/go-api/storage/files/") && String(url).includes(encodeURIComponent(f.refs[0].id))) {
            reads++; if (!warmup && reads > 1) return new Response("second read failed", { status: 503 });
        }
        if (String(url).startsWith("/go-api/generation/jobs?") && String(url).includes("kind=video")) {
            if (warmup) return Response.json({ code: 402, msg: "first attempt rejected" }, { status: 402 });
            const credential = new URL(String(url), "http://test.invalid").searchParams.get("credential")!;
            credentials.push(credential); bodies.push(options?.body);
            if (credential === "c-video") return Response.json({ code: 429, msg: "primary full" }, { status: 429 });
        }
        return base(url, options);
    }) as typeof fetch;
    try {
        if (warmup) { if (quick) await quick.generate(); else await h.api.handleGenerateNode("config", "video", f.prompt()); warmup = false; reads = 0; }
        if (quick) await quick.generate(entry === "quick-retry" ? quick.log.videos[0] : undefined);
        else if (entry === "retry") await h.api.handleRetryNode(h.nodesRef.current.find((n) => n.type === CanvasNodeType.Video && n.id !== f.refs[0].id)!);
        else await h.api.handleGenerateNode("config", "video", f.prompt());
        expect(reads).toBe(1); expect(credentials).toEqual(["c-video", "c-video-backup"]);
        if (bodies[0] instanceof FormData) {
            const field = kind === "image" ? protocol === "minimax" ? "images" : "input_reference[]" : kind === "video" ? "reference_videos" : "reference_audios";
            const a = bodies[0].get(field) as File, b = bodies[1].get(field) as File;
            expect(a.name).toBe(b.name); expect(await a.text()).toBe(await b.text()); expect(a.size).toBeGreaterThan(0);
        } else expect(JSON.parse(String(bodies[1])).instances).toEqual(JSON.parse(String(bodies[0])).instances);
        if (quick) { expect(quick.log.videos[0].status).toBe("success"); expect(JSON.stringify(quick.log)).not.toContain("dataUrlPrepared"); }
        expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
    } finally { globalThis.fetch = base; h.cleanup(); }
});

for (const protocol of ["openai", "minimax", "gemini"]) for (const kind of ["image", "video", "audio"] as const) for (const entry of ["single", "quick"]) test(`99-P2-1 ${protocol}/${kind}/${entry}首次素材503零提交，明确重试新建准备scope`, async () => {
    const f = round98Video(protocol, kind, 1, `r99-fresh-${protocol}-${kind}-${entry}`), { h } = f;
    const quick = entry === "quick" ? round98QuickVideo(f) : undefined, base = globalThis.fetch; let broken = true, reads = 0, posts = 0;
    globalThis.fetch = (async (url, options) => {
        if (String(url).startsWith("/go-api/storage/files/") && String(url).includes(encodeURIComponent(f.refs[0].id))) { reads++; if (broken) return new Response("unavailable", { status: 503 }); }
        if (String(url).startsWith("/go-api/generation/jobs?") && String(url).includes("kind=video")) posts++;
        return base(url, options);
    }) as typeof fetch;
    try {
        if (quick) await quick.generate(); else await h.api.handleGenerateNode("config", "video", f.prompt());
        expect(posts).toBe(0); expect(reads).toBe(1); broken = false;
        if (quick) await quick.generate(quick.log.videos[0]);
        else {
            const failed = h.nodesRef.current.find((n) => n.type === CanvasNodeType.Video && n.id !== f.refs[0].id);
            if (failed) await h.api.handleRetryNode(failed);
            else { expect(h.nodesRef.current.find((n) => n.id === "config")?.metadata.status).toBe("error"); await h.api.handleGenerateNode("config", "video", f.prompt()); }
        }
        expect(reads).toBe(2); expect(posts).toBe(1);
        if (quick) expect(quick.log.videos[0].status).toBe("success");
        expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
    } finally { globalThis.fetch = base; h.cleanup(); }
});

for (const protocol of ["openai", "minimax", "sd"]) for (const kind of ["image", "video", "audio"] as const) for (const entry of ["single", "quick"]) for (const fallback of [false, true]) {
    if (protocol === "sd" && fallback) continue;
    test(`99-P2-1 ${protocol}/${kind}/${entry}/URL回退=${fallback}非组候选共享公网解析及按需文件`, async () => {
        const f = round98Video(protocol, kind, 1, `r99-public-${protocol}-${kind}-${entry}-${fallback}`), { h } = f;
        f.channel.referenceImageRequestFormat = "url"; const backup = { ...f.channel, id: "c-video-backup" }; h.config.channels.push(backup);
        const candidates = [...f.candidates, { ...f.candidates[0], channelId: backup.id, modelId: backup.id + "::movie-2K" }]; updateUserModelProtocol(userModelIdOf(h.config.videoModel), candidates, "video");
        const quick = entry === "quick" ? round98QuickVideo(f) : undefined, base = globalThis.fetch; let urls = 0, reads = 0; const posts: string[] = [];
        globalThis.fetch = (async (url, options) => {
            if (String(url).includes(f.id + "-video/candidates")) return Response.json({ code: 0, data: { candidates } });
            if (String(url) === "/go-api/storage/files/public-url" && String(options?.body).includes(f.refs[0].id)) {
                urls++; if (fallback || urls > 1) return Response.json({ code: 503 }, { status: 503 });
            }
            if (String(url).startsWith("/go-api/storage/files/") && String(url).includes(encodeURIComponent(f.refs[0].id))) { reads++; if (reads > 1) return new Response("second read failed", { status: 503 }); }
            if (String(url).startsWith("/go-api/generation/jobs?") && String(url).includes("kind=video")) {
                const credential = new URL(String(url), "http://test.invalid").searchParams.get("credential")!; posts.push(credential);
                if (credential === "c-video") return Response.json({ code: 429, msg: "primary full" }, { status: 429 });
            }
            return base(url, options);
        }) as typeof fetch;
        try {
            if (quick) await quick.generate(); else await h.api.handleGenerateNode("config", "video", f.prompt());
            expect(urls).toBe(1); expect(reads).toBe(fallback || (kind === "image" && !quick) ? 1 : 0); expect(posts).toEqual(["c-video", "c-video-backup"]);
            if (quick) expect(quick.log.videos[0].status).toBe("success");
        } finally { globalThis.fetch = base; h.cleanup(); }
    });
}

for (const protocol of ["openai", "minimax", "gemini", "sd"]) for (const sizes of [[16], [13, 13, 13, 13], [12, 12, 12, 12]]) test(`99-P2-2 ${protocol}/${sizes.join("+")}MiB快速创作实际generate及原条目重试不读取当前面板参考`, async () => {
    const f = round98Video(protocol, "image", sizes.length, `r99-page-${protocol}-${sizes.join("-")}`), quick = round98QuickVideo(f), { h } = f;
    f.channel.referenceImageRequestFormat = protocol === "sd" ? "url" : "form-data";
    const refs = quick.q.env.references as ReferenceImage[]; refs.forEach((image, i) => { image.bytes = sizes[i] * 1024 * 1024; });
    Object.assign(quick.q.env, { mode: "video", referenceImagesError });
    const base = globalThis.fetch; let posts = 0, reads = 0;
    globalThis.fetch = (async (url, options) => {
        if (refs.some((ref) => String(url) === storageFileUrl(ref.storageKey))) reads++;
        if (String(url).startsWith("/go-api/generation/jobs?") && String(url).includes("kind=video")) { posts++; return Response.json({ code: 402, msg: "test rejection" }, { status: 402 }); }
        return base(url, options);
    }) as typeof fetch;
    try {
        await quick.q.api.generate("original video");
        const rejected = sizes.some((n) => n > 15) || sizes.reduce((sum, n) => sum + n, 0) > 50;
        expect(posts).toBe(rejected ? 0 : 1); if (rejected) expect(reads).toBe(0);
        const item = quick.log.videos[0]; expect(item.status).toBe("failed");
        expect(item.retryContext.references.map((image: ReferenceImage) => image.bytes)).toEqual(refs.map((image) => image.bytes));
        quick.q.env.references = []; await quick.generate(item);
        expect(posts).toBe(rejected ? 0 : 2); if (rejected) { expect(reads).toBe(0); expect(quick.log.videos[0].error).toContain("限制"); }
        expect(JSON.stringify(quick.log)).not.toContain("dataUrlPrepared"); expect(JSON.stringify(quick.log)).not.toContain("base64");
    } finally { globalThis.fetch = base; h.cleanup(); }
});

for (const failure of ["503", "empty", "stale"]) test(`99-P2-2 复用结果缺少bytes/${failure}读取失败或换会话不追加，释放准备等待`, async () => {
    const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n"), gate = Promise.withResolvers<void>(), base = globalThis.fetch, messages: string[] = [];
    const env: any = { references: [], nanoid: () => "reuse", storageFileUrl, referenceImagesError,
        referenceSessionVersionRef: { current: 0 }, restorationPendingRef: { current: 0 }, setRestorationTick: () => {}, markRestorationInteraction: () => {},
        setReferences: (fn: Function) => { env.references = fn(env.references); }, message: { warning: (msg: string) => messages.push(msg), error: (msg: string) => messages.push(msg), success: (msg: string) => messages.push(msg) } };
    const add = runInSandbox<Function>(sliceBetween(page, "    const withReferencePreparation =", "    // 一次明确提交的同步单飞锁") + sliceBetween(page, "    const reuseAsReference =", "    // 仅由参数控件调用"), env, "reuseAsReference"); let reading = false;
    globalThis.fetch = (async (url, options) => { if (String(url) === storageFileUrl("r99-bad")) { reading = true; await gate.promise; return new Response(failure === "empty" ? "" : "file", { status: failure === "503" ? 503 : 200 }); } return base(url, options); }) as typeof fetch;
    try {
        const adding = add({ storageKey: "r99-bad", dataUrl: "blob:old" }); await waitFor(() => reading);
        if (failure === "stale") { env.referenceSessionVersionRef.current++; env.restorationPendingRef.current = 0; }
        gate.resolve(); await adding;
        expect(env.references).toHaveLength(0); expect(env.restorationPendingRef.current).toBe(0); expect(messages.length).toBe(failure === "stale" ? 0 : 1);
    } finally { gate.resolve(); globalThis.fetch = base; }
});

for (const sizes of [[16], [13, 13, 13, 13], [12, 12, 12, 12], [15, 15, 15, 5]]) for (const known of [true, false]) test(`99-P2-2 结果加入参考/${sizes.join("+")}MiB/已知=${known}超限提示，范围内保留稳定地址`, async () => {
    const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n"), messages: string[] = [], base = globalThis.fetch;
    const env: any = { references: [] as ReferenceImage[], nanoid: (() => { let n = 0; return () => "reuse-" + ++n; })(), storageFileUrl, referenceImagesError,
        referenceSessionVersionRef: { current: 0 }, restorationPendingRef: { current: 0 }, setRestorationTick: () => {}, markRestorationInteraction: () => {},
        message: { warning: (msg: string) => messages.push(msg), error: (msg: string) => messages.push(msg), success: (msg: string) => messages.push(msg) },
        setReferences: (fn: Function) => { env.references = fn(env.references); } };
    const add = runInSandbox<Function>(sliceBetween(page, "    const withReferencePreparation =", "    // 一次明确提交的同步单飞锁")
        + sliceBetween(page, "    const reuseAsReference =", "    // 仅由参数控件调用"), env, "reuseAsReference"); let reads = 0;
    globalThis.fetch = (async (url, options) => {
        const i = sizes.findIndex((_, index) => String(url) === storageFileUrl(`r99-reuse-${index}`));
        if (i >= 0) { reads++; return new Response(new Blob([new Uint8Array(sizes[i] * 1024 * 1024)], { type: "image/png" })); }
        return base(url, options);
    }) as typeof fetch;
    try {
        for (const [i, size] of sizes.entries()) await add({ storageKey: `r99-reuse-${i}`, dataUrl: "blob:old", mimeType: "image/png", bytes: known ? size * 1024 * 1024 : undefined });
        const rejected = sizes.some((n) => n > 15) || sizes.reduce((sum, n) => sum + n, 0) > 50;
        expect(env.references).toHaveLength(sizes.length - (rejected ? 1 : 0));
        if (rejected) expect(messages.some((msg) => msg.includes("限制"))).toBe(true);
        if (known) expect(reads).toBe(0); else expect(reads).toBeGreaterThan(0);
        expect(env.references.every((ref: ReferenceImage) => ref.dataUrl === storageFileUrl(ref.storageKey))).toBe(true); expect(env.restorationPendingRef.current).toBe(0);
    } finally { globalThis.fetch = base; }
});

for (const protocol of ["openai", "minimax", "gemini", "sd"]) for (const sizes of [[16], [13, 13, 13, 13], [15], [12, 12, 12, 12], [15, 15, 15, 5]]) for (const known of [true, false]) test(`99-P2-2 ${protocol}/${sizes.join("+")}MiB/已知=${known}视频提交边界校验图片字节并复用读取`, async () => {
    const f = round98Video(protocol, "image", sizes.length, `r99-limits-${protocol}-${sizes.join("-")}-${known}`), { h } = f;
    f.channel.referenceImageRequestFormat = protocol === "sd" ? "url" : "form-data";
    const references = f.refs.map((n, i) => ({ id: n.id, name: n.title!, type: "image/png", storageKey: n.id, dataUrl: storageFileUrl(n.id), bytes: known ? sizes[i] * 1024 * 1024 : undefined }));
    const base = globalThis.fetch, reads = new Map<string, number>(); let posts = 0;
    globalThis.fetch = (async (url, options) => {
        const index = references.findIndex((ref) => String(url) === storageFileUrl(ref.storageKey));
        if (index >= 0) {
            const key = references[index].id, count = (reads.get(key) || 0) + 1; reads.set(key, count);
            if (count > 1) return new Response("second image read failed", { status: 503 });
            return new Response(new Blob([new Uint8Array(known ? 10 : sizes[index] * 1024 * 1024)], { type: "image/png" }));
        }
        if (String(url).startsWith("/go-api/generation/jobs?") && String(url).includes("kind=video")) posts++;
        return base(url, options);
    }) as typeof fetch;
    try {
        let error: unknown;
        try { await requestVideoJob({ ...h.config, model: "c-video::movie-2K" }, "use original references", references); } catch (caught) { error = caught; }
        const rejected = sizes.some((n) => n > 15) || sizes.reduce((sum, n) => sum + n, 0) > 50;
        expect(posts).toBe(rejected ? 0 : 1);
        if (rejected) { expect(String(error)).toContain("限制"); if (known) expect(reads.size).toBe(0); }
        else expect(error).toBeUndefined();
        for (const count of reads.values()) expect(count).toBe(1);
    } finally { globalThis.fetch = base; h.cleanup(); }
});

function round100References(protocol: string, id: string) {
    const f = round98Video(protocol, "image", 0, id), quick = round98QuickVideo(f), env: any = quick.q.env;
    const source = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n"), uploads: Array<{ name: string; gate: ReturnType<typeof Promise.withResolvers<any>>; progress: (percent: number) => void }> = [];
    let owner = "r100-user", sequence = 0, ids = 0;
    Object.assign(env, { mode: "video", prompt: "use selected references", references: [], videoRefs: [], audioRefs: [], referenceImagesError, referenceImageBytes, referenceImageFileError,
        useUserStore: { getState: () => ({ user: { id: owner } }) }, useState: (value: any) => [value, () => {}],
        setReferences: (fn: any) => { env.references = typeof fn === "function" ? fn(env.references) : fn; },
        setVideoRefs: (fn: any) => { env.videoRefs = typeof fn === "function" ? fn(env.videoRefs) : fn; }, setAudioRefs: (fn: any) => { env.audioRefs = typeof fn === "function" ? fn(env.audioRefs) : fn; },
        pendingUploads: [], setPendingUploads: (fn: Function) => { env.pendingUploads = fn(env.pendingUploads); }, setAssetPickerOpen: () => {},
        uploadImage: async (_data: string, options: any) => { const gate = Promise.withResolvers<any>(); uploads.push({ name: options.title, gate, progress: options.onProgress }); return gate.promise; },
        uploadMediaFile: async (file: File, _kind: string, options: any) => { const gate = Promise.withResolvers<any>(); uploads.push({ name: file.name, gate, progress: options.onProgress }); return gate.promise; },
        FileReader: class { result = "data:image/png;base64,YQ=="; onload?: Function; readAsDataURL() { this.onload?.(); } },
        nanoid: () => "r100-" + ++sequence, createSubmitId: () => { ids++; return createSubmitId(); },
    });
    env.message.success = (msg: string) => quick.q.messages.push(msg);
    const api = runInSandbox<any>(sliceBetween(source, "    const restorationTouchedRef =", "    // 一次明确提交的同步单飞锁")
        + sliceBetween(source, "    const trackPendingUpload =", "    const saveToAssets =")
        + sliceBetween(source, "    const reuseAsReference =", "    // 仅由参数控件调用")
        + sliceBetween(source, "    const submit = () => {", "    /*\n     * 按行列切分"), env,
        "{ addReferenceFiles, insertPickedAsset, reuseAsReference, moveReference, submit, hasPendingReferences, advanceReferenceSession, restorationPendingRef }");
    const add = (entry: string, name = "A") => entry === "reuse" ? api.reuseAsReference({ id: name, storageKey: `r100-${name}`, dataUrl: "blob:old" })
        : entry === "asset" ? api.insertPickedAsset({ kind: "image", title: name, dataUrl: `https://example.invalid/${name}.png`, mimeType: "image/png" })
        : api.addReferenceFiles([new File([name], name, { type: entry === "video" ? "video/mp4" : entry === "audio" ? "audio/mpeg" : "image/png" })]);
    const complete = (index: number, bytes = 1) => uploads[index].gate.resolve({ storageKey: `r100-${uploads[index].name}`, url: storageFileUrl(`r100-${uploads[index].name}`), bytes, mimeType: "image/png" });
    return { f, quick, env, api, uploads, add, complete, ids: () => ids, owner: (value: string) => { owner = value; }, cleanup: () => { uploads.forEach(({ gate }) => gate.resolve(undefined)); f.h.cleanup(); } };
}

function round102QuickImage(protocol: string, id: string) {
    const r = round100References(protocol, id), { env } = r;
    env.mode = "image"; env.count = 1; env.imageProtocol = { apiFormat: protocol, mixed: false }; env.requestImageJob = requestImageJob;
    const channel = r.f.h.config.channels.find((c: any) => c.id === "c-image")!; channel.apiFormat = protocol;
    env.resolveUserModelCandidates = resolveUserModelCandidates; env.findUserModel = findUserModel;
    const candidates = [{ channelId: channel.id, modelId: channel.id + "::pic", modelName: "pic", apiFormat: protocol }];
    updateUserModelProtocol(userModelIdOf(r.f.h.config.imageModel), candidates, "image");
    const logs = r.quick.q.logsRef;
    logs.current = ["A", "B"].map((name) => ({ ...r.quick.log, id: name, prompt: name + " prompt", items: [], references: [], createdAt: 1 }));
    env.activeLogId = "A";
    env.setActiveLogId = (value: string | null) => { env.activeLogId = value; };
    env.setPromptsByMode = (fn: any) => { env.promptsByMode = typeof fn === "function" ? fn(env.promptsByMode || {}) : fn; env.prompt = env.promptsByMode.image; };
    env.advanceReferenceSession = r.api.advanceReferenceSession;
    env.RESOLUTION_OPTIONS = []; env.QUALITY_OPTIONS = []; env.setMobileSessionsOpen = () => {};
    env.deleteStoredImages = async () => {}; env.logStore.removeItems = async () => {};
    const source = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
    const sessions = runInSandbox<any>(sliceBetween(source, "    const ensureMediaLog =", "    // 只更新仍在等待同一回执") + sliceBetween(source, "    const reset =", "    /** 上传占位"), env, "{ reset, selectLog, removeLogs, removeLog, ensureMediaLog }");
    env.ensureMediaLog = sessions.ensureMediaLog;
    return { ...r, logs, sessions, candidates };
}

const round104ImageEntries = ["openai", "gemini", "mask", "midjourney_ii-action", "midjourney_native-action", "midjourney_ii-retry", "midjourney_native-retry"];
for (const kind of ["image", "video", "audio", "file"]) for (const failure of ["503", "business", "offline"]) test(`104-P2-1 ${kind}/${failure}真实记录队列失败不丢拒绝回执，刷新先修原状态、仅重试保存且不建任务`, async () => {
    const h = createHarness(true), base = globalThis.fetch, submitId = createSubmitId(), field = kind === "image" ? "items" : mediaFields[kind as MediaKind], meta = kind === "image" ? "requestMeta" : "meta";
    let saved: any = { id: "A", createdAt: 1, config: {}, items: [], [field]: [{ id: "entry", status: kind === "image" ? "creating" : "pending", submissionPhase: "submitting", [meta]: { submitId } }] };
    const receipt = { userId: "test-user", logId: "A", itemId: "entry", kind, submitId, error: "点数不足" };
    let receipts = [receipt], healthy = false, writes = 0, cleanup: Function | undefined;
    Object.assign(h.env, { listRejectedGenerations: async () => receipts, acknowledgeRejectedGeneration: async (userId: string, id: string) => { expect(userId).toBe("test-user"); expect(id).toBe(submitId); receipts = []; },
        logsLoaded: false, setLogsLoaded: (loaded: boolean) => { h.env.logsLoaded = loaded; }, setLogSaveError: (error: string) => { h.env.logSaveError = error; },
        logStore: createUserLogStore("image"), useEffect: (fn: Function) => { cleanup = fn(); },
    });
    h.logsRef.current = [];
    globalThis.fetch = (async (url, init) => {
        if (String(url) !== "/go-api/user/logs/image") throw new Error("unexpected generation request " + url);
        if (init?.method === "PATCH") {
            writes++;
            if (!healthy) { if (failure === "offline") throw new TypeError("offline"); return Response.json({ code: 1, msg: "save failed" }, { status: failure === "503" ? 503 : 200 }); }
            saved = JSON.parse(String(init.body)).log;
        }
        return Response.json({ code: 0, data: { logs: [saved] } });
    }) as typeof fetch;
    try {
        const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
        runInSandbox(sliceBetween(page, "    useEffect(() => {\n        // React Strict Mode", "    }, [setLogState]);"), h.env, "undefined");
        await waitFor(() => h.env.logsLoaded === true && Boolean(h.env.logSaveError));
        expect((h.logsRef.current[0] as any)[field][0]).toMatchObject({ status: "failed", error: "点数不足" });
        expect(hasUnresolvedSubmissions(h.logsRef.current as any)).toBe(false); expect(receipts).toHaveLength(1);
        expect(saved[field][0].submissionPhase).toBe("submitting");
        healthy = true; await runInSandbox<Function>("", h.env, "persistLogNow")("A");
        expect(saved[field][0]).toMatchObject({ status: "failed", error: "点数不足" }); expect(saved[field][0].submissionPhase).toBeUndefined();
        expect(receipts).toEqual([]); expect(h.env.logSaveError).toBe(""); expect(writes).toBe(2); expect(h.imageCalls).toHaveLength(0);
    } finally { healthy = true; cleanup?.(); globalThis.fetch = base; }
});

for (const kind of ["image", "video", "audio", "file"]) for (const outcome of ["expired", "found-delete", "preparing"]) test(`103-P2-1 ${kind}/${outcome}结案同步清启动集合，只保留另一未裁决号，删除后不误锁`, async () => {
    const r = round102QuickImage("openai", "r104-settle-" + kind + outcome), { env } = r;
    const old = createSubmitId(), orphan = createSubmitId(), page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
    env.userId = "r100-user"; env.pendingSubmitIds = [old, orphan];
    env.setPendingSubmitIds = (fn: Function) => { env.pendingSubmitIds = fn(env.pendingSubmitIds); };
    const settle = runInSandbox<Function>(sliceBetween(page, "    const settlePendingSubmission =", "    const beginImagePreparation ="), env, "settlePendingSubmission");
    env.patchItem = runInSandbox<Function>(sliceBetween(page, "    const patchItem =", "    /**\n     * 图片任务成功后的统一落地"), env, "patchItem");
    const field = kind === "image" ? "items" : mediaFields[kind as MediaKind];
    const meta = kind === "image" ? "requestMeta" : "meta";
    r.logs.current[0][field] = [{ id: "old", status: kind === "image" ? "creating" : "pending", submissionPhase: outcome === "preparing" ? "preparing" : "submitting", [meta]: { submitId: old } }] as any;
    const job = { ...makeJob("settled"), kind } as any;
    env.pollGenerationBySubmitId = async () => outcome === "expired" ? { status: "expired" } : { status: "found", job };
    env.waitGenerationJob = async () => job;
    try {
        if (kind === "image") {
            r.quick.q.runEffect("const backoff =");
            await waitFor(() => ["failed", "success"].includes(r.logs.current[0].items[0].status));
        } else {
            const media = createMediaGeneration({ read: (id) => r.logs.current.find((log) => log.id === id), mounted: () => true, settled: (id) => settle(id), handoff: () => {}, save: async () => {},
                put: ({ logId, kind, id }, item) => { const log: any = r.logs.current.find((log) => log.id === logId); log[mediaFields[kind]] = log[mediaFields[kind]].map((entry: any) => entry.id === id ? item : entry); },
            }, { pollGenerationBySubmitId: env.pollGenerationBySubmitId, waitGenerationJob: env.waitGenerationJob, removePendingGeneration: env.removePendingGeneration, cancelGenerationJob: env.cancelGenerationJob } as any);
            await media.resume({ logId: "A", kind: kind as MediaKind, id: "old" }); media.dispose();
        }
        expect(env.pendingSubmitIds).toEqual([orphan]);
        expect(await r.sessions.removeLog("A")).toBe(true);
        const check = () => runInSandbox<boolean>("function pendingCheck() {" + sliceBetween(page, "    const hasUnresolvedSubmission =", "    const submitFeedback =") + "return hasUnresolvedSubmission; }", env, "pendingCheck()");
        expect(check()).toBe(true); env.hasUnresolvedSubmission = check(); await r.quick.q.api.generate("still blocked"); expect(r.f.h.posted).toHaveLength(0);
        settle(orphan); expect(check()).toBe(false); env.hasUnresolvedSubmission = false; r.sessions.selectLog("B");
        await r.quick.q.api.generate("explicit new"); expect(r.f.h.posted).toHaveLength(1);
    } finally { r.cleanup(); }
});

for (const entry of round104ImageEntries) for (const deletion of ["single", "batch", "forced"]) test(`104-P1-1 ${entry}/${deletion}候选准备登记保护会话，原目标消失零POST，释放后可删除`, async () => {
    const protocol = entry.startsWith("midjourney") ? entry.split("-")[0] : entry === "mask" ? "openai" : entry;
    const r = round102QuickImage(protocol, "r104-image-" + entry + deletion), { env } = r, base = globalThis.fetch;
    const source: any = { id: "source", status: entry.endsWith("action") ? "success" : "failed", retryContext: { kind: entry === "mask" ? "mask" : "image", prompt: "original input", references: entry === "mask" ? [{ id: "input", storageKey: "input", type: "image/png", dataUrl: storageFileUrl("input") }] : [], ...(entry === "mask" ? { mask: { id: "mask", storageKey: "mask", type: "image/png", dataUrl: storageFileUrl("mask") } } : {}) } };
    if (entry.startsWith("midjourney")) { source.mj = { taskId: "parent" }; if (entry.endsWith("retry")) source.mjAction = { taskId: "parent", customId: "U1", label: "U1" }; }
    r.logs.current[0].items = [source]; env.requestMidjourneyActionJob = requestRealMjActionJob;
    const gate = Promise.withResolvers<void>(); let waiting = false, pending: Promise<any> | undefined;
    const writes: any[] = []; env.persistLogNow = async (id: string) => { const log = r.logs.current.find((log) => log.id === id); if (!log) throw new Error("missing target"); writes.push(JSON.parse(JSON.stringify(log))); };
    env.persistLog = (id: string) => { void env.persistLogNow(id).catch(() => {}); };
    globalThis.fetch = (async (url, options) => {
        if (String(url).includes(userModelIdOf(r.f.h.config.imageModel) + "/candidates")) { waiting = true; await gate.promise; return Response.json({ code: 0, data: { candidates: r.candidates } }); }
        return base(url, options);
    }) as typeof fetch;
    try {
        pending = entry.endsWith("action") ? r.quick.q.api.runMjAction("A", source, { customId: "U1", label: "U1" }) : r.quick.q.api.retryImageItem("A", source.id);
        await waitFor(() => waiting); expect(r.f.h.posted).toHaveLength(0);
        if (deletion === "forced") r.logs.current = r.logs.current.filter((log) => log.id !== "A");
        else { expect(await (deletion === "single" ? r.sessions.removeLog("A") : r.sessions.removeLogs(["A", "B"]))).toBe(false); expect(r.logs.current).toHaveLength(2); }
        gate.resolve(); await pending;
        expect(r.f.h.posted).toHaveLength(deletion === "forced" ? 0 : 1);
        if (deletion !== "forced") {
            expect(r.f.h.posted[0].submitId).toBeTruthy();
            expect(writes.some((log) => log.items.some((item: any) => item.submissionPhase === "submitting" && item.requestMeta?.submitId === r.f.h.posted[0].submitId))).toBe(true);
            expect(await r.sessions.removeLog("A")).toBe(true);
        }
        expect(env.imagePreparationsRef.current.size).toBe(0);
    } finally { gate.resolve(); await pending; globalThis.fetch = base; r.cleanup(); }
});

for (const deletion of ["single", "batch"]) for (const failure of ["503", "business", "offline", "lost-success"]) test(`104-P2-2 ${deletion}/${failure}删除结果确认前保留记录，失败可见，慢删不清新会话`, async () => {
    const r = round102QuickImage("openai", "r104-delete-" + deletion + failure), { env } = r, base = globalThis.fetch;
    const gate = Promise.withResolvers<void>(); let deletes = 0, pending: Promise<boolean> | undefined, rows = JSON.parse(JSON.stringify(r.logs.current));
    env.logStore = createUserLogStore("image");
    globalThis.fetch = (async (url, options) => {
        if (String(url) !== "/go-api/user/logs/image") return base(url, options);
        if (options?.method === "DELETE") {
            deletes++; await gate.promise;
            if (failure === "lost-success") rows = rows.filter((log: any) => !JSON.parse(String(options.body)).ids.includes(log.id));
            if (failure === "offline" || failure === "lost-success") throw new TypeError("offline");
            return Response.json({ code: 1, msg: "delete unavailable" }, { status: failure === "503" ? 503 : 200 });
        }
        return Response.json({ code: 0, data: { logs: rows } });
    }) as typeof fetch;
    try {
        pending = deletion === "single" ? r.sessions.removeLog("A") : r.sessions.removeLogs(["A", "B"]);
        await waitFor(() => deletes === 1); expect(r.logs.current).toHaveLength(2);
        expect(await r.sessions.removeLog("A")).toBe(false); expect(deletes).toBe(1);
        await r.quick.q.api.generate("must not create"); expect(r.f.h.posted).toHaveLength(0);
        if (deletion === "single") r.sessions.selectLog("B");
        gate.resolve(); expect(await pending).toBe(failure === "lost-success");
        expect(r.logs.current).toHaveLength(failure === "lost-success" ? deletion === "single" ? 1 : 0 : 2);
        expect(env.activeLogId).toBe(deletion === "single" ? "B" : failure === "lost-success" ? null : "A");
        if (failure !== "lost-success") expect(r.quick.q.messages.join(" ")).toMatch(/delete unavailable|offline/);
    } finally { gate.resolve(); await pending; await env.logStore.iterate(() => {}).catch(() => {}); globalThis.fetch = base; r.cleanup(); }
});

for (const kind of ["image", "video", "audio"]) for (const deletion of ["single", "batch", "other", "failed"]) test(`104-P2-3 ${kind}/${deletion}删除仅成功且仍选中原会话时作废上传，不让迟到素材进入新输入`, async () => {
    const r = round102QuickImage("openai", "r104-upload-" + kind + deletion), { env } = r;
    env.mode = "video";
    const pending = r.add(kind === "image" ? "file" : kind, "old-upload"); await waitFor(() => r.uploads.length === 1);
    if (deletion === "failed") { env.logStore.removeItems = async () => { throw new Error("delete failed"); }; env.logStore.iterate = async (fn: Function) => r.logs.current.forEach(fn); }
    try {
        const removed = await (deletion === "batch" ? r.sessions.removeLogs(["A", "B"]) : r.sessions.removeLog(deletion === "other" ? "B" : "A"));
        const cleared = deletion === "single" || deletion === "batch";
        expect(removed).toBe(deletion !== "failed");
        if (cleared) { expect(env.activeLogId).toBeNull(); expect(env.pendingUploads).toEqual([]); expect(r.api.hasPendingReferences("video")).toBe(false); }
        r.complete(0); await pending;
        const refs = [...env.references, ...env.videoRefs, ...env.audioRefs];
        expect(refs).toHaveLength(cleared ? 0 : 1);
        expect(r.f.h.posted).toHaveLength(0);
    } finally { r.complete(0); await pending; r.cleanup(); }
});

for (const kind of ["image", "video"]) for (const failure of ["slow", "503", "business", "offline"]) for (const recovery of ["online", "manual"]) test(`102-P1-1 ${kind}/${failure}/${recovery}历史未就绪零新号，恢复只读找回原号再明确生成一次`, async () => {
    const r = round102QuickImage("openai", `r102-history-${kind}-${failure}-${recovery}`), { env } = r, base = globalThis.fetch, adapter = axios.defaults.adapter, gate = Promise.withResolvers<void>();
    const oldId = createSubmitId(), oldJob = { ...makeJob("old-job"), kind, storageKeys: [{ storageKey: "old-result", mimeType: kind + "/test" }] } as any;
    const old: any = { id: "A", createdAt: 1, prompt: "same", config: {}, items: [], videos: [] };
    if (kind === "image") old.items = [{ id: "old", status: "creating", submissionPhase: "submitting", requestMeta: { submitId: oldId }, retryContext: { kind: "image", prompt: "same", references: [] } }];
    else old.videos = [{ id: "old", status: "pending", submissionPhase: "submitting", meta: { submitId: oldId }, retryContext: { prompt: "same", references: [], videoRefs: [], audioRefs: [], params: {} } }];
    let gets = 0, healthy = false, cleanup: (() => void) | undefined; const queries: string[] = [], browser = new EventTarget();
    r.logs.current = []; env.logsLoaded = false; env.pendingSubmitIds = null; env.activeLogId = null; env.mode = kind;
    const store = createUserLogStore<GenerationLog>("image"); env.logStore = store;
    Object.assign(env, {
        window: browser, historyReloadRef: { current: () => {} }, historyError: "", listPendingGenerations: async () => [{ logId: "A", itemId: "old", submitId: oldId }],
        setPendingSubmitIds: (value: any) => { env.pendingSubmitIds = typeof value === "function" ? value(env.pendingSubmitIds) : value; },
        setHistoryError: (value: string) => { env.historyError = value; }, setLogsLoaded: (value: boolean) => { env.logsLoaded = value; },
        useEffect: (fn: () => () => void) => { cleanup = fn(); }, pollGenerationBySubmitId, waitGenerationJob,
        persistLogNow: async (id: string) => { const log = r.logs.current.find((log) => log.id === id); if (log) await store.setItem(id, compactImageLogTraces(log)); },
        generate: (...args: any[]) => r.quick.q.api.generate(...args),
    });
    env.persistLog = (id: string) => { void env.persistLogNow(id); };
    env.media = createMediaGeneration({ read: (id) => r.logs.current.find((log) => log.id === id), put: (target, item) => { const log: any = r.logs.current.find((log) => log.id === target.logId); log[mediaFields[target.kind]] = [...(log[mediaFields[target.kind]] || []).filter((entry: any) => entry.id !== target.id), item]; }, save: env.persistLogNow, mounted: () => true, handoff: () => {} });
    globalThis.fetch = (async (url, options) => {
        if (String(url).startsWith("/go-api/generation/jobs/by-submit/")) { queries.push(decodeURIComponent(String(url).split("/").at(-1)!)); return Response.json({ code: 0, data: oldJob }); }
        if (String(url) === "/go-api/user/logs/image") {
            if (options?.method === "GET") {
                gets++; if (failure === "slow") await gate.promise;
                if (!healthy) { if (failure === "offline") throw new TypeError("offline"); return Response.json({ code: failure === "business" ? 1 : 503, msg: "history unavailable" }, { status: failure === "business" ? 200 : 503 }); }
                return Response.json({ code: 0, data: { logs: [old] } });
            }
            return Response.json({ code: 0 });
        }
        if (String(url).includes(userModelIdOf(r.f.h.config.imageModel) + "/candidates")) return Response.json({ code: 0, data: { candidates: r.candidates } });
        return base(url, options);
    }) as typeof fetch;
    axios.defaults.adapter = async (config) => { if (String(config.url).endsWith("/old-job")) return { data: { code: 0, data: oldJob }, status: 200, statusText: "OK", headers: {}, config }; return (await axios.getAdapter(adapter!))(config); };
    try {
        const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
        runInSandbox(sliceBetween(page, "    useEffect(() => {\n        // React Strict Mode", "    }, [setLogState]);"), env, "undefined");
        await waitFor(() => gets === 1); if (failure !== "slow") await waitFor(() => Boolean(env.historyError));
        r.api.submit(); await r.quick.q.api.generate("same", kind); if (kind === "video") await r.quick.generate();
        expect(r.ids()).toBe(0); expect(r.f.h.posted).toHaveLength(0); expect(env.logsLoaded).toBe(false);
        healthy = true; gate.resolve();
        if (failure !== "slow") { await new Promise((resolve) => setTimeout(resolve, 0)); if (recovery === "manual") env.historyReloadRef.current(); else browser.dispatchEvent(new Event("online")); env.historyReloadRef.current(); browser.dispatchEvent(new Event("online")); }
        await waitFor(() => env.logsLoaded); expect(gets).toBe(failure === "slow" ? 1 : 2);
        await r.quick.q.api.generate("same", kind); expect(r.ids()).toBe(0); expect(r.f.h.posted).toHaveLength(0);
        env.activeLogId = "A";
        if (kind === "image") { r.quick.q.runEffect("const backoff ="); await waitFor(() => r.logs.current[0].items[0].status === "success"); }
        else await env.media.resume({ logId: "A", kind: "video", id: "old" });
        const recovered: any = r.logs.current[0]; expect((kind === "image" ? recovered.items : recovered.videos)[0].jobId).toBe("old-job");
        expect((kind === "image" ? recovered.items : recovered.videos)[0].status).toBe("success"); expect(queries).toEqual([oldId]);
        expect(r.f.h.posted).toHaveLength(0); expect(r.ids()).toBe(0);
        await r.quick.q.api.generate("same", kind); expect(r.ids()).toBe(1); expect(r.f.h.posted).toHaveLength(1);
        const newSubmitId = kind === "image" ? r.logs.current[0].items.at(-1)?.requestMeta?.submitId : (r.logs.current[0] as any).videos.at(-1).meta.submitId;
        expect(newSubmitId).not.toBe(oldId);
    } finally { gate.resolve(); env.media.dispose(); cleanup?.(); await store.iterate(() => {}).catch(() => {}); globalThis.fetch = base; axios.defaults.adapter = adapter; r.cleanup(); }
});

for (const kind of ["image", "video"]) test(`102-P1-1 ${kind}历史确无旧任务但本地快照尚未读取时也零新号，两者就绪后仅明确生成一次`, async () => {
    const r = round102QuickImage("openai", "r102-empty-" + kind), { env } = r, gate = Promise.withResolvers<any[]>(), base = globalThis.fetch; let cleanup: (() => void) | undefined;
    const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n"); r.logs.current = []; env.logsLoaded = false; env.pendingSubmitIds = null;
    Object.assign(env, { listPendingGenerations: () => gate.promise, setPendingSubmitIds: (value: any) => { env.pendingSubmitIds = value; }, setLogsLoaded: (value: boolean) => { env.logsLoaded = value; }, useEffect: (fn: () => () => void) => { cleanup = fn(); }, logStore: createUserLogStore("image") });
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/user/logs/image") return Response.json({ code: 0, data: { logs: [] } });
        if (String(url).includes(userModelIdOf(r.f.h.config.imageModel) + "/candidates")) return Response.json({ code: 0, data: { candidates: r.candidates } });
        return base(url, options);
    }) as typeof fetch;
    try {
        runInSandbox(sliceBetween(page, "    useEffect(() => {\n        // React Strict Mode", "    }, [setLogState]);"), env, "undefined");
        await new Promise((resolve) => setTimeout(resolve, 5)); await r.quick.q.api.generate("new", kind); expect(r.ids()).toBe(0); expect(r.f.h.posted).toHaveLength(0);
        gate.resolve([]); await waitFor(() => env.logsLoaded); expect(r.f.h.posted).toHaveLength(0);
        env.activeLogId = null; await r.quick.q.api.generate("new", kind); expect(r.ids()).toBe(1); expect(r.f.h.posted).toHaveLength(1);
    } finally { gate.resolve([]); cleanup?.(); globalThis.fetch = base; r.cleanup(); }
});

for (const status of ["found", "timeout", "expired"]) test(`102-P1-1 本地快照无对应记录/${status}只读核对原号，未裁决不开放新生成`, async () => {
    const r = round102QuickImage("openai", "r102-orphan-" + status), { env } = r, submitId = createSubmitId(), source = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
    const queries: string[] = []; r.logs.current = []; env.pendingSubmitIds = [submitId]; env.restoreReady = true;
    Object.assign(env, { listPendingGenerations: async () => [{ logId: "missing", itemId: "old", submitId }], pendingGenerationOwner, useEffect: (fn: Function) => fn(),
        setPendingSubmitIds: (fn: Function) => { env.pendingSubmitIds = fn(env.pendingSubmitIds); },
        pollGenerationBySubmitId: async (id: string) => { queries.push(id); return status === "found" ? { status, job: makeJob("orphan") } : { status }; },
    });
    const check = () => runInSandbox<boolean>("function evaluatePending() {" + sliceBetween(source, "    const hasUnresolvedSubmission =", "    const submitFeedback =") + "return hasUnresolvedSubmission; }", env, "evaluatePending()");
    try {
        env.hasUnresolvedSubmission = check(); await r.quick.q.api.generate("new"); expect(r.ids()).toBe(0);
        runInSandbox(sliceBetween(source, "    const pendingScanRef =", "    const cancelMediaItem ="), env, "undefined"); await waitFor(() => queries.length === 1); await new Promise((resolve) => setTimeout(resolve, 0));
        expect(queries).toEqual([submitId]); expect(r.f.h.posted).toHaveLength(0); env.hasUnresolvedSubmission = check();
        expect(env.hasUnresolvedSubmission).toBe(status !== "expired");
        if (status !== "expired") { await r.quick.q.api.generate("new"); expect(r.ids()).toBe(0); }
    } finally { r.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) for (const stage of ["candidate", "reference", "storage", "save", "receipt"]) for (const action of ["select", "new", "delete", "batch-delete"]) test(`102-P1-2 ${protocol}/${stage}/${action}原图片操作不抢回选中项、删除不丢归属且下一条属于B`, async () => {
    const r = round102QuickImage(protocol, `r102-owner-${protocol}-${stage}-${action}`), { env } = r, gate = Promise.withResolvers<void>(), base = globalThis.fetch;
    let waiting = false, pending: Promise<void> | undefined; const saved: any[] = [];
    env.references = stage === "reference" || stage === "storage" ? [{ id: "inputA", type: "image/png", ...(stage === "storage" ? { dataUrl: "data:image/png;base64,YQ==", bytes: 1 } : { dataUrl: storageFileUrl("inputA"), storageKey: "inputA" }) }] : [];
    if (stage === "storage") env.uploadImage = async () => { waiting = true; await gate.promise; return { storageKey: "inputA", bytes: 1, mimeType: "image/png" }; };
    const store = createUserLogStore<GenerationLog>("image"); env.logStore = store;
    env.persistLogNow = async (logId: string) => { const log = r.logs.current.find((entry) => entry.id === logId); if (log) await store.setItem(logId, compactImageLogTraces(log)); };
    env.persistLog = (logId: string) => { void env.persistLogNow(logId); };
    globalThis.fetch = (async (url, options) => {
        const address = new URL(String(url), "http://test.invalid");
        if (address.pathname === "/go-api/user/logs/image") {
            if (options?.method === "PATCH") { saved.push(JSON.parse(String(options.body)).log); if (stage === "save") { waiting = true; await gate.promise; } }
            return Response.json({ code: 0, data: { logs: r.logs.current } });
        }
        if (address.pathname.endsWith("/candidates") && address.pathname.includes(userModelIdOf(r.f.h.config.imageModel))) {
            if (stage === "candidate") { waiting = true; await gate.promise; }
            return Response.json({ code: 0, data: { candidates: r.candidates } });
        }
        if (stage === "reference" && String(url) === storageFileUrl("inputA")) { waiting = true; await gate.promise; }
        const response = await base(url, options);
        if (stage === "receipt" && address.pathname === "/go-api/generation/jobs" && options?.method === "POST") { waiting = true; await gate.promise; }
        return response;
    }) as typeof fetch;
    try {
        pending = r.quick.q.api.generate("originalA"); await waitFor(() => waiting);
        expect(r.f.h.posted).toHaveLength(stage === "receipt" ? 1 : 0);
        if (action === "select") r.sessions.selectLog("B");
        else if (action === "new") r.sessions.reset();
        else {
            expect(await (action === "delete" ? r.sessions.removeLog("A") : r.sessions.removeLogs(["A", "B"]))).toBe(false);
            expect(r.logs.current.map((log) => log.id)).toEqual(["A", "B"]);
            expect(r.quick.q.messages.join(" ")).toContain("任务正在进行");
        }
        const expected = action === "select" ? "B" : action === "new" ? null : "A";
        expect(env.activeLogId).toBe(expected); gate.resolve(); await pending;
        expect(env.activeLogId).toBe(expected); expect(r.f.h.posted).toHaveLength(1);
        expect(r.logs.current.find((log) => log.id === "A")!.items).toHaveLength(1);
        expect(r.logs.current.find((log) => log.id === "B")!.items).toHaveLength(0);
        expect(env.imagePreparationRef.current).toBeNull(); expect(env.submitLockRef.current).toBe(false);
        r.sessions.selectLog("B"); await r.quick.q.api.generate("newDraftB");
        expect(r.f.h.posted).toHaveLength(2); expect(env.activeLogId).toBe("B");
        expect(r.logs.current.find((log) => log.id === "A")!.items).toHaveLength(1);
        expect(r.logs.current.find((log) => log.id === "B")!.items[0].retryContext?.prompt).toBe("newDraftB");
        const stored: GenerationLog[] = []; await store.iterate((log) => { stored.push(log); });
        expect(stored.find((log) => log.id === "B")!.items[0].retryContext?.prompt).toBe("newDraftB"); expect(saved.length).toBeGreaterThan(0);
    } finally { gate.resolve(); await pending; await store.iterate(() => {}).catch(() => {}); globalThis.fetch = base; r.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) test(`102-P1-2 ${protocol}原会话意外消失时不得转为新会话提交，准备锁可释放`, async () => {
    const r = round102QuickImage(protocol, "r102-removed-" + protocol), base = globalThis.fetch, gate = Promise.withResolvers<void>(); let pending: Promise<void> | undefined, waiting = false;
    globalThis.fetch = (async (url, options) => { if (String(url).includes(userModelIdOf(r.f.h.config.imageModel) + "/candidates")) { waiting = true; await gate.promise; return Response.json({ code: 0, data: { candidates: r.candidates } }); } return base(url, options); }) as typeof fetch;
    try {
        pending = r.quick.q.api.generate("A"); await waitFor(() => waiting); r.logs.current = r.logs.current.filter((log) => log.id !== "A");
        gate.resolve(); await pending; expect(r.f.h.posted).toHaveLength(0); expect(r.logs.current.map((log) => log.id)).toEqual(["B"]);
        expect(r.env.submitLockRef.current).toBe(false); expect(r.env.imagePreparationRef.current).toBeNull();
        r.sessions.selectLog("B"); await r.quick.q.api.generate("B"); expect(r.f.h.posted).toHaveLength(1);
    } finally { gate.resolve(); await pending; globalThis.fetch = base; r.cleanup(); }
});

for (const entry of ["file", "asset", "reuse"]) for (const outcome of ["503", "capacity"]) for (const action of ["remove", "replace", "keep", "session"]) test(`102-P2-2 ${entry}/${outcome}/${action}旧图读取返回后按最新集合判断，不误拒已移除素材`, async () => {
    const r = round100References("openai", `r102-current-${entry}-${outcome}-${action}`), gate = Promise.withResolvers<void>(), base = globalThis.fetch;
    const old = { id: "unknown", type: "image/png", dataUrl: "https://example.invalid/unknown" }, bytes = 6 * 1024 * 1024;
    const known = outcome === "capacity" ? [1, 2, 3].map((id) => ({ id: "known" + id, type: "image/png", storageKey: "known" + id, dataUrl: storageFileUrl("known" + id), bytes: 13 * 1024 * 1024 })) : [];
    r.env.references = [...known, old]; let reads = 0, pending: Promise<void> | undefined;
    globalThis.fetch = (async (url, options) => {
        if (String(url) === old.dataUrl) { reads++; await gate.promise; return new Response(outcome === "503" ? "missing" : new Uint8Array(8 * 1024 * 1024), { status: outcome === "503" ? 503 : 200 }); }
        return base(url, options);
    }) as typeof fetch;
    try {
        pending = entry === "reuse" ? r.api.reuseAsReference({ storageKey: "new", bytes, mimeType: "image/png" })
            : entry === "asset" ? r.api.insertPickedAsset({ kind: "image", title: "new", bytes, dataUrl: "https://example.invalid/new" })
            : r.api.addReferenceFiles([new File([new Uint8Array(bytes)], "new", { type: "image/png" })]);
        await waitFor(() => reads === 1);
        if (action === "remove") r.env.setReferences((refs: any[]) => refs.filter((ref) => ref.id !== old.id));
        if (action === "replace") r.env.setReferences([...known, { ...old, dataUrl: "data:image/png;base64,YQ==", bytes: 1 }]);
        if (action === "session") { r.api.advanceReferenceSession(); r.env.setReferences([]); }
        gate.resolve();
        const accepted = action === "remove" || action === "replace";
        if (accepted && entry !== "reuse") { await waitFor(() => r.uploads.length === 1); r.complete(0, bytes); }
        await pending; expect(reads).toBe(1); expect(r.api.restorationPendingRef.current).toBe(0);
        expect(r.env.references).toHaveLength(action === "session" ? 0 : known.length + (action === "replace" || action === "keep" ? 1 : 0) + Number(accepted));
        expect(r.uploads).toHaveLength(accepted && entry !== "reuse" ? 1 : 0);
        if (action === "keep") expect(r.quick.q.messages.join(" ")).toContain(outcome === "503" ? "503" : "50MB");
        else expect(r.quick.q.messages.some((msg) => /503|50MB/.test(msg))).toBe(false);
        expect(r.f.h.posted).toHaveLength(0);
    } finally { gate.resolve(); r.uploads.forEach(({ gate }) => gate.resolve(undefined)); await pending; globalThis.fetch = base; r.cleanup(); }
});

for (const entry of ["file", "asset", "reuse"]) test(`102-P2-2 ${entry}并行准备期间移除旧坏图，共享旧读取一次并分别加入有效新图`, async () => {
    const r = round100References("openai", "r102-parallel-" + entry), gate = Promise.withResolvers<void>(), base = globalThis.fetch; let reads = 0;
    r.env.references = [{ id: "old", type: "image/png", dataUrl: "https://example.invalid/old" }];
    globalThis.fetch = (async (url, options) => { if (String(url) === "https://example.invalid/old") { reads++; await gate.promise; return new Response("missing", { status: 503 }); } return base(url, options); }) as typeof fetch;
    const pending = [r.add(entry, "A"), r.add(entry, "B")];
    try {
        await waitFor(() => reads === 1); r.env.setReferences([]); gate.resolve();
        if (entry !== "reuse") { await waitFor(() => r.uploads.length === 2); r.complete(1); r.complete(0); }
        await Promise.all(pending); expect(reads).toBe(1); expect(r.env.references.map((ref: any) => ref.storageKey)).toEqual(["r100-A", "r100-B"]);
        expect(r.quick.q.messages.some((msg) => msg.includes("503"))).toBe(false); expect(r.api.restorationPendingRef.current).toBe(0);
    } finally { gate.resolve(); r.uploads.forEach(({ gate }) => gate.resolve(undefined)); await Promise.allSettled(pending); globalThis.fetch = base; r.cleanup(); }
});

for (const protocol of ["openai", "minimax", "sd"]) for (const kind of ["video", "audio"]) for (const scenario of ["ordered", "reverse", "fail-first", "same-batch"]) test(`101-P2-1 ${protocol}/${kind}/${scenario}音视频并行上传仍按选择顺序进入快照和真实请求`, async () => {
    const r = round100References(protocol, `r101-order-${protocol}-${kind}-${scenario}`), base = globalThis.fetch;
    let a: Promise<void> | undefined, b: Promise<void> | undefined, body: any;
    globalThis.fetch = (async (url, options) => {
        if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") body = options.body;
        return base(url, options);
    }) as typeof fetch;
    try {
        if (scenario === "same-batch") a = r.api.addReferenceFiles(["A", "B"].map((name) => new File([name], name, { type: kind + "/test" })));
        else { a = r.add(kind, "A"); b = r.add(kind, "B"); }
        await waitFor(() => r.uploads.length === 2);
        if (scenario === "ordered") { r.complete(0); await a; r.complete(1); }
        else { r.complete(1); await new Promise((resolve) => setTimeout(resolve, 5)); expect(r.env[kind + "Refs"]).toHaveLength(0);
            if (scenario === "fail-first") r.uploads[0].gate.reject(new Error("A failed")); else r.complete(0); }
        await Promise.all([a, b]); const expected = scenario === "fail-first" ? ["B"] : ["A", "B"];
        expect(r.env[kind + "Refs"].map((ref: any) => ref.name)).toEqual(expected); expect(r.api.hasPendingReferences("video")).toBe(false);
        await r.quick.q.api.generate("ordered references"); expect(r.f.h.posted).toHaveLength(1);
        expect(r.quick.log.videos[0].retryContext[kind + "Refs"].map((ref: any) => ref.name)).toEqual(expected);
        if (body instanceof FormData) {
            const files = body.getAll("reference_" + (kind === "video" ? "videos" : "audios")) as File[];
            expect(files).toHaveLength(expected.length);
            for (let i = 0; i < files.length; i++) expect(await files[i].text()).toContain("r100-" + expected[i]);
        } else expect(JSON.parse(body).input.media.filter((item: any) => item.type === (kind === "video" ? "reference_video" : "reference_voice")).map((item: any) => decodeURIComponent(item.url.split("/").at(-1)))).toEqual(expected.map((name) => "r100-" + name));
    } finally { r.uploads.forEach(({ gate }) => gate.resolve(undefined)); await Promise.allSettled([a, b]); globalThis.fetch = base; r.cleanup(); }
});

for (const kind of ["video", "audio"]) for (const change of ["session", "account", "other-kind"]) test(`101-P2-1 ${kind}/${change}旧队列及另一类型不阻塞新素材，迟到回执无权追加`, async () => {
    const r = round100References("openai", `r101-scope-${kind}-${change}`); let a: Promise<void> | undefined, b: Promise<void> | undefined;
    try {
        a = r.add(kind, "old"); await waitFor(() => r.uploads.length === 1);
        if (change === "session") r.api.advanceReferenceSession();
        if (change === "account") r.owner("new-owner");
        const target = change === "other-kind" ? kind === "video" ? "audio" : "video" : kind;
        b = r.add(target, "new"); await waitFor(() => r.uploads.length === 2); r.complete(1); await b;
        expect(r.env[target + "Refs"].map((ref: any) => ref.name)).toEqual(["new"]);
        r.complete(0); await a; expect(r.env[target + "Refs"].map((ref: any) => ref.name)).toEqual(["new"]);
        expect(r.api.restorationPendingRef.current).toBe(0);
    } finally { r.uploads.forEach(({ gate }) => gate.resolve(undefined)); await Promise.allSettled([a, b]); r.cleanup(); }
});

for (const entry of ["reuse", "file", "asset"]) for (const scenario of ["second-503", "parallel", "retry-failure", "replace", "remove", "session"]) test(`101-P2-2 ${entry}/${scenario}旧图大小共享读取和成功值，失败可重试且不复用更换素材`, async () => {
    const r = round100References("openai", `r101-bytes-${entry}-${scenario}`), base = globalThis.fetch, gate = Promise.withResolvers<void>();
    const old = { id: "old", type: "image/png", dataUrl: "https://example.invalid/old.png" };
    r.env.references = [old]; let reads = 0, broken = scenario === "retry-failure", pending: Promise<void>[] = [];
    globalThis.fetch = (async (url, options) => {
        if (String(url) === old.dataUrl) { reads++; await gate.promise; return new Response("old", { status: broken || (scenario === "second-503" && reads > 1) ? 503 : 200 }); }
        return base(url, options);
    }) as typeof fetch;
    try {
        pending = Array.from({ length: scenario === "parallel" ? 4 : 1 }, (_, i) => r.add(entry, String(i)));
        await waitFor(() => reads > 0); expect(reads).toBe(1); gate.resolve();
        if (broken) {
            await Promise.all(pending); expect(r.env.references).toEqual([old]); expect(r.uploads).toHaveLength(0);
            expect(r.quick.q.messages.some((msg) => msg.includes("503"))).toBe(true); broken = false; pending = [r.add(entry, "recovered")];
        }
        if (entry !== "reuse") { await waitFor(() => r.uploads.length === pending.length); r.uploads.forEach((_, i) => r.complete(i)); }
        await Promise.all(pending); expect(reads).toBe(scenario === "retry-failure" ? 2 : 1);
        expect(r.env.references).toHaveLength(1 + pending.length); expect(r.api.restorationPendingRef.current).toBe(0);
        if (["replace", "remove", "session"].includes(scenario)) {
            if (scenario === "session") r.api.advanceReferenceSession();
            r.env.references = scenario === "remove" ? [] : [{ ...old, ...(scenario === "replace" ? { dataUrl: "https://example.invalid/replaced.png" } : {}) }];
            let replacements = 0; const previous = globalThis.fetch;
            globalThis.fetch = (async (url, options) => { if (String(url).endsWith("replaced.png")) { replacements++; return new Response("replacement"); } return previous(url, options); }) as typeof fetch;
            const before = r.uploads.length; pending = [r.add(entry, "next")];
            if (entry !== "reuse") { await waitFor(() => r.uploads.length === before + 1); r.complete(before); } await Promise.all(pending);
            expect(reads).toBe(scenario === "session" ? 2 : 1); expect(replacements).toBe(scenario === "replace" ? 1 : 0);
            expect(r.env.references).toHaveLength(scenario === "remove" ? 1 : 2);
        }
    } finally { gate.resolve(); r.uploads.forEach(({ gate }) => gate.resolve(undefined)); await Promise.allSettled(pending); globalThis.fetch = base; r.cleanup(); }
});

for (const entry of ["file", "asset"]) for (const size of [11, 12]) test(`101-P2-3 ${entry}/39+${size}MiB已知容量在读文件或上传前拒绝，恰好上限可加入`, async () => {
    const r = round100References("openai", `r101-capacity-${entry}-${size}`); let pending: Promise<void> | undefined, fileReads = 0;
    r.env.references = ["old1", "old2", "old3"].map((id) => ({ id, dataUrl: "https://example.invalid/" + id, bytes: 13 * 1024 * 1024 }));
    r.env.FileReader = class { result = "data:image/png;base64,YQ=="; onload?: Function; readAsDataURL() { fileReads++; this.onload?.(); } };
    try {
        pending = entry === "file" ? r.api.addReferenceFiles([new File([new Uint8Array(size * 1024 * 1024)], "new.png", { type: "image/png" })])
            : r.api.insertPickedAsset({ kind: "image", title: "new", bytes: size * 1024 * 1024, dataUrl: "https://example.invalid/new.png" });
        if (size === 11) { await waitFor(() => r.uploads.length === 1); r.complete(0, size * 1024 * 1024); }
        else { await waitFor(() => r.uploads.length > 0 || r.quick.q.messages.some((msg) => msg.includes("50MB"))); expect(r.uploads).toHaveLength(0); }
        await pending;
        expect(r.uploads).toHaveLength(size === 11 ? 1 : 0); expect(fileReads).toBe(entry === "file" && size === 11 ? 1 : 0);
        expect(r.env.references).toHaveLength(size === 11 ? 4 : 3); expect(r.api.restorationPendingRef.current).toBe(0);
        if (size === 12) expect(r.quick.q.messages.some((msg) => msg.includes("50MB"))).toBe(true);
    } finally { r.uploads.forEach(({ gate }) => gate.resolve(undefined)); await pending; r.cleanup(); }
});

for (const kind of ["file", "video", "audio"]) for (const finishOldFirst of [false, true]) test(`101-P3-1 ${kind}/旧先完成=${finishOldFirst}切会话即清占位，旧进度和收尾不影响同名新上传`, async () => {
    const r = round100References("openai", `r101-placeholder-${kind}-${finishOldFirst}`); let a: Promise<void> | undefined, b: Promise<void> | undefined;
    try {
        a = r.add(kind, "same"); await waitFor(() => r.uploads.length === 1); r.uploads[0].progress(17);
        expect(r.env.pendingUploads[0].progress).toBe(17); r.api.advanceReferenceSession(); expect(r.env.pendingUploads).toEqual([]);
        b = r.add(kind, "same"); await waitFor(() => r.uploads.length === 2); r.uploads[1].progress(31);
        const current = JSON.stringify(r.env.pendingUploads); r.uploads[0].progress(99); expect(JSON.stringify(r.env.pendingUploads)).toBe(current);
        if (finishOldFirst) { r.complete(0); await a; expect(JSON.stringify(r.env.pendingUploads)).toBe(current); }
        r.complete(1); await b; expect(r.env.pendingUploads).toEqual([]); expect(r.api.hasPendingReferences("video")).toBe(false);
        if (!finishOldFirst) { r.complete(0); await a; } expect(r.env.pendingUploads).toEqual([]);
        expect(r.env[kind === "file" ? "references" : kind + "Refs"]).toHaveLength(1);
    } finally { r.uploads.forEach(({ gate }) => gate.resolve(undefined)); await Promise.allSettled([a, b]); r.cleanup(); }
});

for (const protocol of ["openai", "minimax", "gemini", "sd"]) for (const entry of ["reuse", "file", "asset", "video", "audio"]) for (const action of ["submit", "direct"]) test(`100-P1-1 ${protocol}/${entry}/${action}准备中零提交且不签发提交号，完成后明确提交包含素材`, async () => {
    const r = round100References(protocol, `r100-gate-${protocol}-${entry}-${action}`), base = globalThis.fetch, gate = Promise.withResolvers<void>(); let reading = false, pending: Promise<void> | undefined;
    globalThis.fetch = (async (url, options) => { if (String(url) === storageFileUrl("r100-A")) { reading = true; await gate.promise; } return base(url, options); }) as typeof fetch;
    try {
        pending = r.add(entry); await waitFor(() => reading || r.uploads.length === 1);
        expect(r.api.hasPendingReferences("video")).toBe(true); expect(r.api.restorationPendingRef.current).toBe(1);
        if (action === "submit") r.api.submit(); else await r.quick.q.api.generate("use selected references");
        expect(r.f.h.posted).toHaveLength(0); expect(r.ids()).toBe(0); expect(r.quick.q.messages.some((msg) => msg.includes("参考素材准备中"))).toBe(true);
        gate.resolve(); if (r.uploads.length) r.complete(0); await pending;
        expect(r.f.h.posted).toHaveLength(0); expect(r.api.hasPendingReferences("video")).toBe(false);
        await r.quick.q.api.generate("use selected references");
        expect(r.f.h.posted).toHaveLength(1); expect(r.quick.log.videos[0].status).toBe("success");
        const input = r.quick.log.videos[0].retryContext;
        expect(input.references.length + input.videoRefs.length + input.audioRefs.length).toBe(1); expect(JSON.stringify(input)).toContain("r100-A");
    } finally { gate.resolve(); r.uploads.forEach((_, index) => r.complete(index)); await pending; globalThis.fetch = base; r.cleanup(); }
});

for (const entry of ["reuse", "file", "asset"]) for (const scenario of ["ordered", "reverse", "fail-first", "remove", "reorder", "capacity"]) test(`100-P2-1 ${entry}/${scenario}并行准备按选择顺序追加并按最新集合校验，真实首尾帧一致`, async () => {
    const r = round100References("openai", `r100-order-${entry}-${scenario}`), base = globalThis.fetch, gates = [Promise.withResolvers<void>(), Promise.withResolvers<void>()]; let reads = 0, a: Promise<void> | undefined, b: Promise<void> | undefined;
    r.env.effectiveConfig.videoMode = "frames";
    const original = ["old1", "old2", "old3"].map((name) => ({ id: name, name, bytes: 13 * 1024 * 1024, type: "image/png", storageKey: name, dataUrl: storageFileUrl(name) }));
    if (scenario === "capacity" || scenario === "remove") r.env.references = [...original];
    if (scenario === "reorder") r.env.references = original.slice(0, 2);
    globalThis.fetch = (async (url, options) => {
        const index = ["A", "B"].findIndex((name) => String(url) === storageFileUrl(`r100-${name}`));
        if (entry === "reuse" && index >= 0) { reads++; await gates[index].promise; if (index === 0 && scenario === "fail-first") return new Response("bad", { status: 503 }); const bytes = new Uint8Array(scenario === "capacity" || scenario === "remove" ? 6 * 1024 * 1024 : 32); bytes.set(new TextEncoder().encode("r100-" + ["A", "B"][index])); return new Response(bytes); }
        return base(url, options);
    }) as typeof fetch;
    try {
        a = r.add(entry, "A"); b = r.add(entry, "B"); await waitFor(() => entry === "reuse" ? reads === 2 : r.uploads.length === 2);
        if (scenario === "remove") r.env.setReferences((items: ReferenceImage[]) => items.filter((item) => item.id !== "old1"));
        if (scenario === "reorder") r.api.moveReference(0, 1);
        if (scenario === "ordered") { if (entry === "reuse") gates[0].resolve(); else r.complete(0); await a; }
        if (entry === "reuse") gates[1].resolve(); else r.complete(1, scenario === "capacity" || scenario === "remove" ? 6 * 1024 * 1024 : 1);
        await new Promise((resolve) => setTimeout(resolve, 5)); expect(r.env.references.some((ref: ReferenceImage) => ref.storageKey === "r100-B")).toBe(scenario === "ordered");
        if (entry === "reuse") gates[0].resolve(); else if (scenario === "fail-first") r.uploads[0].gate.reject(new Error("A failed")); else r.complete(0, scenario === "capacity" || scenario === "remove" ? 6 * 1024 * 1024 : 1);
        await Promise.all([a, b]);
        const keys = r.env.references.map((ref: ReferenceImage) => ref.storageKey);
        const expected = scenario === "capacity" ? ["old1", "old2", "old3", "r100-A"] : scenario === "remove" ? ["old2", "old3", "r100-A", "r100-B"]
            : scenario === "reorder" ? ["old2", "old1", "r100-A", "r100-B"] : scenario === "fail-first" ? ["r100-B"] : ["r100-A", "r100-B"];
        expect(keys).toEqual(expected); expect(r.env.references.reduce((sum: number, ref: ReferenceImage) => sum + (ref.bytes || 0), 0)).toBeLessThanOrEqual(50 * 1024 * 1024);
        if (scenario === "capacity") expect(r.quick.q.messages.some((msg) => msg.includes("50MB"))).toBe(true);
        expect(r.api.restorationPendingRef.current).toBe(0); await r.quick.q.api.generate("frames");
        const body = r.f.h.posted[0].body; expect(await body.first_frame.text()).toContain(expected[0]); if (expected[1]) expect(await body.last_frame.text()).toContain(expected[1]);
    } finally { gates.forEach((gate) => gate.resolve()); r.uploads.forEach(({ gate }) => gate.resolve(undefined)); await Promise.allSettled([a, b]); globalThis.fetch = base; r.cleanup(); }
});

for (const pendingKind of ["image", "video", "audio"]) test(`100-P1-1 ${pendingKind}准备只拦相关能力，原条目重试和新会话不继承旧等待`, async () => {
    const r = round100References("openai", `r100-scope-${pendingKind}`), base = globalThis.fetch, gate = Promise.withResolvers<void>(); let reading = false, pending: Promise<void> | undefined;
    globalThis.fetch = (async (url, options) => { if (String(url) === storageFileUrl("r100-A")) { reading = true; await gate.promise; } return base(url, options); }) as typeof fetch;
    try {
        await r.quick.generate(); r.quick.log.videos[0].status = "failed"; const retry = r.quick.log.videos[0]; r.f.h.posted.length = 0;
        pending = r.add(pendingKind === "image" ? "reuse" : pendingKind); await waitFor(() => reading || r.uploads.length === 1);
        expect(r.api.hasPendingReferences("audio")).toBe(false); expect(r.api.hasPendingReferences("image")).toBe(false); expect(r.api.hasPendingReferences("file")).toBe(false); expect(r.api.hasPendingReferences("video")).toBe(true);
        await r.quick.generate(retry); expect(r.f.h.posted).toHaveLength(1); expect(r.quick.log.videos[0].retryContext.references).toEqual([]);
        r.api.advanceReferenceSession(); expect(r.api.hasPendingReferences("video")).toBe(false);
        gate.resolve(); if (r.uploads.length) r.complete(0); await pending;
        expect(r.env.references).toEqual([]); expect(r.env.videoRefs).toEqual([]); expect(r.env.audioRefs).toEqual([]);
    } finally { gate.resolve(); r.uploads.forEach((_, index) => r.complete(index)); await pending; globalThis.fetch = base; r.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) for (const entry of ["reuse", "file", "asset"]) test(`100-P1-1 ${protocol}/图片/${entry}Enter和直接生成均等待参考，完成后走编辑输入`, async () => {
    const r = round100References(protocol, `r100-image-${protocol}-${entry}`), base = globalThis.fetch, gate = Promise.withResolvers<void>(); let reading = false, pending: Promise<void> | undefined;
    r.env.mode = "image"; r.env.imageProtocol = { apiFormat: protocol, mixed: false }; r.env.requestImageJob = requestImageJob;
    r.env.count = 1;
    const channel = r.f.h.config.channels.find((c: any) => c.id === "c-image")!; channel.apiFormat = protocol;
    r.env.resolveUserModelCandidates = resolveUserModelCandidates; r.env.findUserModel = findUserModel;
    const candidates = [{ channelId: channel.id, modelId: channel.id + "::pic", modelName: "pic", apiFormat: protocol }];
    updateUserModelProtocol(userModelIdOf(r.f.h.config.imageModel), candidates, "image");
    globalThis.fetch = (async (url, options) => { if (String(url).includes(userModelIdOf(r.f.h.config.imageModel) + "/candidates")) return Response.json({ code: 0, data: { candidates } }); if (String(url) === storageFileUrl("r100-A")) { reading = true; await gate.promise; } return base(url, options); }) as typeof fetch;
    try {
        pending = r.add(entry); await waitFor(() => reading || r.uploads.length === 1);
        r.api.submit(); await r.quick.q.api.generate("edit"); expect(r.f.h.posted).toHaveLength(0); expect(r.ids()).toBe(0);
        gate.resolve(); if (r.uploads.length) r.complete(0); await pending;
        await r.quick.q.api.generate("edit"); expect(r.f.h.posted).toHaveLength(1); expect(r.f.h.posted[0].kind).toBe("image");
        if (protocol === "openai") expect(r.f.h.posted[0].targetUrl).toContain("/images/edits"); else expect(JSON.stringify(r.f.h.posted[0].body)).toContain("inlineData");
    } finally { gate.resolve(); r.uploads.forEach((_, i) => r.complete(i)); await pending; globalThis.fetch = base; r.cleanup(); }
});

for (const entry of ["reuse", "file", "asset", "video", "audio"]) for (const action of ["failure", "session", "account", "unmount"]) test(`100-P1-1 ${entry}/${action}失败释放准备、旧回执不污染新会话或阻塞新追加`, async () => {
    const r = round100References("openai", `r100-release-${entry}-${action}`), base = globalThis.fetch, gate = Promise.withResolvers<void>(); let reading = false, pending: Promise<void> | undefined, next: Promise<void> | undefined;
    globalThis.fetch = (async (url, options) => { if (String(url) === storageFileUrl("r100-A")) { reading = true; await gate.promise; if (action === "failure") return new Response("bad", { status: 503 }); } return base(url, options); }) as typeof fetch;
    try {
        pending = r.add(entry); await waitFor(() => reading || r.uploads.length === 1);
        // 直接业务入口也必须在建号之前拒绝，不只依赖主按钮。
        await r.quick.generate(); expect(r.f.h.posted).toHaveLength(0); expect(r.ids()).toBe(0);
        if (action === "session") r.api.advanceReferenceSession();
        if (action === "account") r.owner("r100-next-user");
        if (action === "unmount") r.env.unmountingRef.current = true;
        if (action === "session" || action === "account") {
            next = r.add("file", "B"); await waitFor(() => r.uploads.length === (entry === "reuse" ? 1 : 2));
            r.complete(r.uploads.length - 1); await next;
            expect(r.env.references.map((ref: ReferenceImage) => ref.storageKey)).toEqual(["r100-B"]); expect(r.api.hasPendingReferences("video")).toBe(false);
        }
        gate.resolve(); if (entry !== "reuse") { if (action === "failure") r.uploads[0].gate.reject(new Error("upload unavailable")); else r.complete(0); } await pending;
        expect(r.api.hasPendingReferences("video")).toBe(false); expect(r.api.restorationPendingRef.current).toBe(0);
        expect(r.env.references.map((ref: ReferenceImage) => ref.storageKey)).toEqual(action === "session" || action === "account" ? ["r100-B"] : []);
        expect(r.env.videoRefs).toEqual([]); expect(r.env.audioRefs).toEqual([]); expect(r.f.h.posted).toHaveLength(0);
        if (action === "failure") { await r.quick.q.api.generate("explicit new click"); expect(r.f.h.posted).toHaveLength(1); }
    } finally { gate.resolve(); r.uploads.forEach(({ gate }) => gate.resolve(undefined)); await Promise.allSettled([pending, next]); globalThis.fetch = base; r.cleanup(); }
});

for (const kind of ["video", "audio"]) test(`100-P1-1 同批图片已完成但${kind}仍准备：图片和文件入口不被无关等待拦住`, async () => {
    const r = round100References("openai", "r100-mixed-" + kind); let pending: Promise<void> | undefined;
    try {
        pending = r.api.addReferenceFiles([new File(["I"], "I", { type: "image/png" }), new File(["M"], "M", { type: kind + "/test" })]);
        await waitFor(() => r.uploads.length === 2); expect(r.api.restorationPendingRef.current).toBe(2);
        r.complete(r.uploads.findIndex((item) => item.name === "I"));
        await waitFor(() => r.env.references.length === 1 && r.api.restorationPendingRef.current === 1);
        expect(r.api.hasPendingReferences("video")).toBe(true); expect(r.api.hasPendingReferences("image")).toBe(false); expect(r.api.hasPendingReferences("file")).toBe(false); expect(r.api.hasPendingReferences("audio")).toBe(false);
        r.complete(r.uploads.findIndex((item) => item.name === "M")); await pending; expect(r.api.hasPendingReferences("video")).toBe(false);
    } finally { r.uploads.forEach(({ gate }) => gate.resolve(undefined)); await pending; r.cleanup(); }
});

for (const kind of ["image", "video", "audio"]) test(`100-P1-1 ${kind}准备刚提交状态但React尚未重渲染：实际请求使用同步参考快照`, async () => {
    const r = round100References("openai", "r100-commit-gap-" + kind);
    const ref = { id: "committed", name: "committed", type: kind + "/test", bytes: 1, storageKey: "r100-committed", dataUrl: storageFileUrl("r100-committed"), url: storageFileUrl("r100-committed") };
    try {
        // 渲染闭包仍是空列表，模拟 setter 已更新 ref 而 React 批次尚未提交。
        r.env[kind === "image" ? "referencesRef" : kind === "video" ? "videoRefsRef" : "audioRefsRef"] = { current: [ref] };
        expect(r.env.references.length + r.env.videoRefs.length + r.env.audioRefs.length).toBe(0);
        await r.quick.generate(); expect(r.f.h.posted).toHaveLength(1);
        const context = r.quick.log.videos[0].retryContext; expect(JSON.stringify(context)).toContain("r100-committed");
        expect(context.references.length + context.videoRefs.length + context.audioRefs.length).toBe(1);
    } finally { r.cleanup(); }
});

test("100-P1-1 音视频真实状态setter在批量提交前同步引用，追加不丢失", () => {
    const source = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
    const api = runInSandbox<any>(sliceBetween(source, "    const [videoRefs, setVideoReferenceState]", "    const [fileKind,"), {
        useState: () => [[], () => {}], useRef: (value: any) => ({ current: value }),
    }, "{ setVideoRefs, setAudioRefs, videoRefsRef, audioRefsRef }");
    for (const field of ["Video", "Audio"]) { api[`set${field}Refs`]((items: any[]) => [...items, { id: "A" }]); api[`set${field}Refs`]((items: any[]) => [...items, { id: "B" }]); expect(api[field.toLowerCase() + "RefsRef"].current.map((item: any) => item.id)).toEqual(["A", "B"]); }
});

test("100-P2-1 真实参考状态 setter 在React批量提交前同步最新集合，追加删除和重排不丢更新", () => {
    const source = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n"), queued: ReferenceImage[][] = [];
    const api = runInSandbox<any>(sliceBetween(source, "    const [references, setReferenceState]", "    const [pendingUploads,"), {
        useState: () => [[], (next: ReferenceImage[]) => queued.push(next)], useRef: (value: any) => ({ current: value }),
    }, "{ setReferences, referencesRef }");
    api.setReferences((items: any[]) => [...items, { id: "A" }]); api.setReferences((items: any[]) => [...items, { id: "B" }]);
    expect(api.referencesRef.current.map((item: any) => item.id)).toEqual(["A", "B"]);
    api.setReferences((items: any[]) => [...items].reverse()); api.setReferences((items: any[]) => items.filter((item) => item.id !== "A"));
    expect(api.referencesRef.current.map((item: any) => item.id)).toEqual(["B"]); expect(queued.at(-1)).toBe(api.referencesRef.current);
});

function round98Video(protocol: string, kind: "image" | "video" | "audio", count: number, id: string) {
    const h = round63Canvas(id), group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any;
    const channel = h.config.channels.find((c: any) => c.id === "c-video")!;
    channel.apiFormat = protocol; channel.referenceImageRequestFormat = "form-data";
    const candidates = [{ channelId: channel.id, modelId: "c-video::movie-2K", modelName: "movie-2K", apiFormat: protocol }];
    updateUserModelProtocol(userModelIdOf(h.config.videoModel), candidates, "video");
    const refs = Array.from({ length: count }, (_, i) => ({ id: `${kind}:${id}-${i}`, title: `素材${i + 1}`, type: kind === "image" ? CanvasNodeType.Image : kind === "video" ? CanvasNodeType.Video : CanvasNodeType.Audio,
        metadata: { storageKey: `${kind}:${id}-${i}`, content: storageFileUrl(`${kind}:${id}-${i}`), mimeType: kind + "/test", ...(kind === "image" ? { bytes: 100 } : {}) } } as any));
    const prompt = (selected = refs) => "use " + selected.map((ref) => `@[node:${ref.id}]`).join(" ");
    h.nodesRef.current = [group, h.configNode("video", { groupId: "g", composerContent: prompt() }), { ...h.configNode("audio", { groupId: "g" }), id: "sibling" }, ...refs];
    h.env.connectionsRef.current = refs.map((ref, i) => ({ id: "ref" + i, fromNodeId: ref.id, toNodeId: "config" }));
    return { h, group, refs, prompt, channel, candidates, id, kind, protocol };
}

function round98QuickVideo(f: ReturnType<typeof round98Video>) {
    const q = createHarness(), log: any = { id: "log", items: [], videos: [] }; q.logsRef.current = [log];
    const input = buildNodeGenerationContext("config", f.h.nodesRef.current as any, f.h.env.connectionsRef.current, f.prompt());
    const media = createMediaGeneration({ read: () => log, put: (_, item) => { log.videos = [item]; }, save: async () => {}, mounted: () => true, handoff: () => {} });
    Object.assign(q.env, { media, effectiveConfig: f.h.config, activeLogId: "log", references: input.referenceImages, videoRefs: input.referenceVideos, audioRefs: input.referenceAudios,
        fileKind: "ppt", videoQualityValue: f.h.config.vquality, videoProtocol: readModelProtocol(f.h.config.videoModel, f.h.config.channels, "video"),
        readModelProtocol, planVideoCandidates, buildVideoConfig, resolveModelRequestConfig, requestVideoJob, videoTier, clampVideoSeconds,
        ensureMediaLog: () => "log", resolvePricedGenerationModels, storeImageInput: async (ref: ReferenceImage) => ref });
    const generate = runInSandbox<Function>(sliceBetween(fs.readFileSync(CREATE_PAGE, "utf8"), "    const generateMedia = async (", "    // 只接管已有记录"), q.env, "generateMedia");
    return { q, log, generate: (retry?: any) => generate("video", input.prompt, retry) };
}

const round105Captured: any[] = [];

for (const [kind, protocol] of [["image", "openai"], ["image", "gemini"], ["video", "openai"], ["audio", "openai"], ["file", "openai"]] as const)
for (const flow of ["refresh-online", "refresh-offline", "online", "manual", "late", "other-pending"]) test(`106-P1-1 ${kind}/${protocol}/${flow}持续断网中断落本机，真实回页仅补保存原操作`, async () => {
    const r = round102QuickImage(protocol, `r106-${kind}-${protocol}-${flow}`), base = globalThis.fetch, originalInstance = localforage.createInstance;
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window"), originalUser = useUserStore.getState().user;
    const browser = new EventTarget(), data = new Map<string, any>(), receiptGate = Promise.withResolvers<void>();
    const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n"), field = kind === "image" ? "items" : mediaFields[kind];
    const account = "r100-user", queries: string[] = [], patches: any[] = [];
    let offline = false, interrupted = false, receiptsSaving = false, posts = 0, offlineReads = 0, saved: any;
    let oldRun: Promise<void> | undefined, fresh: ReturnType<typeof createHarness> | undefined;
    const cleanups: Array<() => void> = [], stores: ReturnType<typeof createUserLogStore<GenerationLog>>[] = [];
    r.logs.current[0].config = imageLogConfig(r.f.h.config);
    if (kind === "file") { r.f.h.config.fileModel = r.f.h.config.imageModel; r.f.h.config.channels[0].models[0].capabilities.push("file"); }
    saved = structuredClone(r.logs.current[0]);
    const initial = structuredClone(saved);
    const setup = (h: ReturnType<typeof createHarness>, old = false) => {
        const env: any = h.env, store = createUserLogStore<GenerationLog>("image"); stores.push(store);
        Object.assign(env, { userId: account, window: browser, useUserStore, logStore: store,
            listPendingGenerations, listRejectedGenerations, acknowledgeRejectedGeneration, removePendingGeneration,
            effectiveConfig: r.f.h.config, count: 1, imageProtocol: { apiFormat: protocol, mixed: false }, requestImageJob, requestAudioJob, requestFileJob,
            audioVoiceLabel: (value: string) => value || "default", buildEditableFileImages: async (refs: ReferenceImage[]) => refs.map((ref) => ref.storageKey),
            resolvePricedGenerationModels, findUserModel, resolveUserModelCandidates,
            userModelGroups: useUserModelStore.getState().groups, activeLogId: "A", logsLoaded: true,
            setPendingSubmitIds: (value: any) => { env.pendingSubmitIds = typeof value === "function" ? value(env.pendingSubmitIds) : value; },
            setLogsLoaded: (value: boolean) => { env.logsLoaded = value; }, setHistoryError: (value: string) => { env.historyError = value; },
            setLogSaveError: (value: string) => { env.logSaveError = value; },
        });
        if (old) Object.assign(env, runInSandbox<any>(sliceBetween(page, "    const persistLogNow = useCallback(", "    const beginImagePreparation ="), env, "{ persistLogNow, persistLog, settlePendingSubmission, applyLogRejections }"));
        return { env, store };
    };
    const history = (h: ReturnType<typeof createHarness>) => {
        h.env.useEffect = (fn: () => () => void) => { cleanups.push(fn()); };
        runInSandbox(sliceBetween(page, "    useEffect(() => {\n        // React Strict Mode", "    }, [setLogState]);"), h.env, "undefined");
    };
    const events = (h: ReturnType<typeof createHarness>) => {
        h.env.useEffect = (fn: () => () => void) => { cleanups.push(fn()); };
        runInSandbox(sliceBetween(page, "    useEffect(() => {\n        const onImageLogUpdated", "    const repairingRef ="), h.env, "undefined");
    };
    localforage.createInstance = (() => ({
        getItem: async (key: string) => structuredClone(data.get(key)),
        setItem: async (key: string, value: any) => { if (key.startsWith("rejected:") && flow === "late") { receiptsSaving = true; await receiptGate.promise; } data.set(key, structuredClone(value)); },
        removeItem: async (key: string) => { data.delete(key); },
        iterate: async (fn: Function) => { for (const [key, value] of [...data]) fn(structuredClone(value), key); },
    })) as any;
    Object.defineProperty(globalThis, "window", { configurable: true, value: browser });
    useUserStore.setState({ user: { ...originalUser, id: account } as any });
    const old = setup(r.quick.q, true);
    old.env.media = createMediaGeneration({ userId: account, read: (id) => r.logs.current.find((entry) => entry.id === id), put: (target, item) => {
        const log: any = r.logs.current.find((entry) => entry.id === target.logId), key = mediaFields[target.kind];
        log[key] = [...(log[key] || []).filter((entry: any) => entry.id !== target.id), item];
    }, save: old.env.persistLogNow, mounted: () => !old.env.unmountingRef.current, handoff: () => {} });
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/user/logs/image") {
            if (offline) { if (options?.method === "GET") offlineReads++; throw new TypeError("network remains offline"); }
            if (options?.method === "PATCH") {
                const patch = JSON.parse(String(options.body)); patches.push({ ...patch, applied: true }); saved = structuredClone(patch.log);
                if (!interrupted && patch.log[field]?.some((entry: any) => entry.submissionPhase === "submitting")) {
                    interrupted = true; offline = true; throw new TypeError("submitting was committed but response lost");
                }
            }
            return Response.json({ code: 0, data: { logs: [saved] } });
        }
        if (String(url).startsWith("/go-api/generation/jobs/by-submit/")) { queries.push(String(url)); return Response.json({ code: 404 }, { status: 404 }); }
        if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") posts++;
        return base(url, options);
    }) as typeof fetch;
    try {
        await old.store.iterate(() => {});
        oldRun = r.quick.q.api.generate("original pending input", kind);
        if (flow === "late") await waitFor(() => receiptsSaving); else {
            await oldRun;
            await waitFor(() => Boolean(old.env.logSaveError));
            expect(offlineReads).toBeGreaterThanOrEqual(2);
            expect(r.logs.current[0][field].at(-1).status).toBe("failed");
        }
        expect(posts).toBe(0); expect(saved[field].at(-1).submissionPhase).toBe("submitting");
        const originalItem = structuredClone(saved[field].at(-1)), submitId = (kind === "image" ? originalItem.requestMeta : originalItem.meta).submitId;
        const otherSubmitId = createSubmitId();
        if (flow === "other-pending") {
            saved.items.push({ id: "other-pending", status: "creating", submissionPhase: "submitting", requestMeta: { submitId: otherSubmitId }, taskCreatedAt: 1 });
            data.set(otherSubmitId, { submitId: otherSubmitId, userId: account, logId: "A", itemId: "other-pending", createdAt: 1, input: {} });
        }
        if (flow === "manual" || flow === "online") {
            if (flow === "online") events(r.quick.q);
            offline = false;
            if (flow === "manual") await old.env.persistLogNow("A"); else browser.dispatchEvent(new Event("online"));
            await waitFor(() => saved[field].find((item: any) => item.id === originalItem.id)?.status === "failed");
        } else {
            old.env.unmountingRef.current = true;
            offline = flow === "refresh-offline";
            fresh = createHarness(true); const next = setup(fresh); next.env.logsLoaded = false; next.env.pendingSubmitIds = null; fresh.logsRef.current = [];
            history(fresh);
            if (offline) { await waitFor(() => Boolean(next.env.historyError)); expect(await listRejectedGenerations(account)).toHaveLength(1); offline = false; browser.dispatchEvent(new Event("online")); }
            await waitFor(() => next.env.logsLoaded);
            if (flow === "late") { expect((fresh.logsRef.current[0] as any)[field].at(-1).submissionPhase).toBe("submitting"); events(fresh); receiptGate.resolve(); await oldRun; }
            await waitFor(() => saved[field].find((item: any) => item.id === originalItem.id)?.status === "failed");
            await next.store.iterate(() => {});
            expect(hasUnresolvedSubmissions(fresh.logsRef.current as any)).toBe(flow === "other-pending");
            expect(next.env.pendingSubmitIds).toEqual(flow === "other-pending" ? [otherSubmitId] : []);
        }
        await waitFor(() => ![...data.keys()].some((key) => key.startsWith("rejected:")));
        const settled = saved[field].find((item: any) => item.id === originalItem.id);
        expect(settled.taskCreatedAt).toBe(originalItem.taskCreatedAt);
        expect((kind === "image" ? settled.requestMeta : settled.meta).submitId).toBe(submitId);
        expect(settled.retryContext.prompt).toBe("original pending input");
        expect(settled.submissionPhase).toBeUndefined(); expect(queries).toEqual([]); expect(posts).toBe(0);
        const active = fresh || r.quick.q;
        await active.api.generate("next explicit click", "image");
        if (flow === "other-pending") { expect(posts).toBe(0); expect(saved.items.find((item: any) => item.id === "other-pending").status).toBe("creating"); return; }
        await waitFor(() => posts === 1);
        await stores.at(-1)!.iterate(() => {});
        expect(posts).toBe(1);
        const captured = { name: `${kind}/${protocol}/${flow}`, initial, patches, wantBusy: false };
        if (process.env.FCWX_REVIEW106_PATCHES) {
            const path = process.env.FCWX_REVIEW106_PATCHES, captures = fs.existsSync(path) ? JSON.parse(fs.readFileSync(path, "utf8")) : [];
            captures.push(captured); fs.writeFileSync(path, JSON.stringify(captures));
        }
    } finally {
        receiptGate.resolve(); offline = false; await oldRun; cleanups.reverse().forEach((cleanup) => cleanup()); old.env.media.dispose();
        for (const store of stores) await store.iterate(() => {}).catch(() => {});
        localforage.createInstance = originalInstance; useUserStore.setState({ user: originalUser });
        if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow); else Reflect.deleteProperty(globalThis, "window");
        globalThis.fetch = base; r.cleanup();
    }
});

for (const kind of ["image", "video", "audio", "file"] as const) for (const failure of ["before-write", "lost-receipt", "create-receipt-lost", "preview"]) test(`105-P1-${failure === "preview" ? "1" : "2"} ${kind}/${failure}真实页面预览与两阶段日志保存、创建丢回执分流`, async () => {
    const r = round102QuickImage("openai", `r105-${kind}-${failure}`), { env } = r, base = globalThis.fetch;
    r.logs.current[0].config = imageLogConfig(r.f.h.config);
    if (kind === "file") { r.f.h.config.fileModel = r.f.h.config.imageModel; r.f.h.config.channels[0].models[0].capabilities.push("file"); }
    if (failure === "preview") r.logs.current[0] = finalizeImageLog({ ...r.logs.current[0], items: [{ id: "original-image", status: "success", progress: 100, image: { id: "original-image", storageKey: "original-key", dataUrl: storageFileUrl("original-key"), width: 1024, height: 1024, durationMs: 1 } }] });
    const store = createUserLogStore<GenerationLog>("image"), field = kind === "image" ? "items" : mediaFields[kind];
    const initial: any = structuredClone(r.logs.current[0]);
    let saved = structuredClone(initial), injected = false, posts = 0, acceptNew = failure === "preview";
    let previewCleanup: Function | undefined;
    let elapsed = 0;
    const patches: any[] = [], queries: string[] = [];
    Object.assign(env, { logStore: store, requestAudioJob, requestFileJob, audioVoiceLabel: (value: string) => value || "default", createVideoReferencePreparation,
        buildEditableFileImages: async (refs: ReferenceImage[]) => refs.map((ref) => ref.storageKey),
        Date: class extends Date { static now() { return Date.now() + elapsed; } },
        setTimeout: (fn: Function, ms: number) => { if (ms === 1500) { elapsed += 31000; return setTimeout(fn, 0); } return setTimeout(fn, ms); },
        getGenerationJobBySubmitId: async (id: string) => { queries.push(id); return null; },
        persistLogNow: async (id: string) => { const log = r.logs.current.find((entry) => entry.id === id)!; await store.setItem(id, compactImageLogTraces(log)); },
        pollGenerationBySubmitId: async (id: string) => { queries.push(id); return { status: "timeout" }; },
    });
    env.persistLog = (id: string) => { void env.persistLogNow(id).catch(() => {}); };
    env.media = createMediaGeneration({ read: (id) => r.logs.current.find((entry) => entry.id === id), put: (target, item) => {
        const log: any = r.logs.current.find((entry) => entry.id === target.logId);
        const key = mediaFields[target.kind]; log[key] = [...(log[key] || []).filter((entry: any) => entry.id !== target.id), item];
    }, save: env.persistLogNow, mounted: () => true, handoff: () => {} }, {
        cancelGenerationJob, waitGenerationJob, removePendingGeneration: async () => {},
        pollGenerationBySubmitId: env.pollGenerationBySubmitId,
    });
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/user/logs/image") {
            if (options?.method === "PATCH") {
                const patch = JSON.parse(String(options.body)), submitting = patch.log[field]?.some((item: any) => item.submissionPhase === "submitting");
                const lose = !injected && ["before-write", "lost-receipt"].includes(failure) && submitting;
                patches.push({ ...patch, applied: !(lose && failure === "before-write") });
                if (!(lose && failure === "before-write")) saved = structuredClone(patch.log);
                if (lose) { injected = true; throw new TypeError("log PATCH response lost"); }
            }
            const restored = structuredClone(saved);
            if (failure === "preview") for (const item of restored.items) if (item.image?.storageKey) item.image = { ...item.image, dataUrl: "", resourceDeleted: false };
            return Response.json({ code: 0, data: { logs: [failure === "preview" ? finalizeImageLog(restored) : restored] } });
        }
        if (String(url).startsWith("/go-api/generation/jobs?") && options?.method === "POST") { posts++; if (!acceptNew) throw new TypeError("creation response lost"); }
        return base(url, options);
    }) as typeof fetch;
    try {
        await store.iterate((log) => { if (failure === "preview") r.logs.current = r.logs.current.map((entry) => entry.id === log.id ? log : entry); });
        if (failure === "preview") {
            Object.assign(env, { resolveImageUrl: async (key: string) => storageFileUrl(key), useEffect: (fn: Function) => { previewCleanup = fn(); } });
            const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
            const start = page.lastIndexOf("    useEffect(() => {", page.indexOf("        const missing = log?.items.filter"));
            runInSandbox(sliceBetween(page.slice(start), "    useEffect(() => {", "    useEffect(() => {\n        const el = scrollRef.current;"), env, "undefined");
            await waitFor(() => Boolean(r.logs.current[0].items[0].image?.dataUrl));
            expect(r.logs.current[0].items[0].image?.resourceDeleted).toBe(false);
        }
        await r.quick.q.api.generate("explicit original prompt", kind);
        await store.iterate(() => {}); // 等待后台失败/核对状态也保存完毕。
        const item = saved[field]?.at(-1);
        expect(item, JSON.stringify({ messages: r.quick.q.messages, saved, logs: r.logs.current })).toBeDefined();
        const submitId = kind === "image" ? item.requestMeta.submitId : item.meta.submitId;
        if (failure === "preview") {
            expect(posts).toBe(1); expect(item.status).toBe("success");
            expect(saved.items[0].image.storageKey).toBe("original-key");
            expect(patches[0].base.items[0].image.dataUrl).toBe("");
            expect(patches[0].log.items[0].image.dataUrl).toBe(storageFileUrl("original-key"));
        } else if (failure !== "create-receipt-lost") {
            expect(injected, JSON.stringify(item)).toBe(true); expect(posts).toBe(0); expect(queries).toEqual([]);
            expect(item.status).toBe("failed"); expect(item.submissionPhase).toBeUndefined();
            expect(hasUnresolvedSubmissions([saved])).toBe(false);
            const write = patches.find((patch) => patch.log[field]?.some((entry: any) => entry.submissionPhase === "submitting"));
            const terminal = patches.at(-1);
            expect(terminal.base[field].at(-1).submissionPhase).toBe(failure === "lost-receipt" ? "submitting" : "preparing");
            expect(write.log[field].at(-1)[kind === "image" ? "requestMeta" : "meta"].submitId).toBe(submitId);
        } else {
            expect(posts).toBe(1); expect(queries).toEqual([submitId]);
            expect(item.status).toBe(kind === "image" ? "creating" : "pending");
            expect(item.submissionPhase).toBe("submitting"); expect(hasUnresolvedSubmissions([saved])).toBe(true);
        }
        expect(env.submitLockRef.current).toBe(false);
        round105Captured.push({ name: `${kind}/${failure}`, initial, patches: structuredClone(patches), wantBusy: failure === "create-receipt-lost" });
        if (process.env.FCWX_REVIEW105_PATCHES) fs.writeFileSync(process.env.FCWX_REVIEW105_PATCHES, JSON.stringify(round105Captured));
        if (failure !== "preview") {
            acceptNew = true;
            await r.quick.q.api.generate("next explicit click", kind);
            await store.iterate(() => {});
            expect(posts).toBe(1);
            if (failure !== "create-receipt-lost") expect(saved[field].at(-1).status).toBe("success");
        }
    } finally { previewCleanup?.(); env.media.dispose(); await store.iterate(() => {}).catch(() => {}); globalThis.fetch = base; r.cleanup(); }
});

const round98Limits = ["openai", "minimax", "sd", "gemini"].flatMap((protocol) => (["image", "video", "audio"] as const)
    .filter((kind) => protocol !== "gemini" || kind !== "image").map((kind) => ({ protocol, kind, limit: kind === "image" ? protocol === "openai" ? 7 : 9 : protocol === "gemini" ? 1 : 3 })));

for (const { protocol, kind, limit } of round98Limits) for (const entry of ["group", "single", "retry", "quick"]) test(`98-P1-2 ${protocol}/${kind}/${entry}超出现有可发送数量明确报错，所有入口零POST`, async () => {
    const f = round98Video(protocol, kind, limit + 1, `r98-count-${protocol}-${kind}-${entry}`), { h } = f;
    let quick: ReturnType<typeof round98QuickVideo> | undefined;
    try {
        if (entry === "group") await h.api.runGroup(f.group);
        else if (entry === "quick") { quick = round98QuickVideo(f); await quick.generate(); expect(quick.log.videos[0].status).toBe("failed"); }
        else {
            await h.api.handleGenerateNode("config", "video", f.prompt());
            if (entry === "retry") await h.api.handleRetryNode(h.nodesRef.current.find((n) => n.type === CanvasNodeType.Video && n.metadata.generationConfig)!);
        }
        expect(h.posted).toHaveLength(0); expect(h.textRequests).toHaveLength(0);
        const errors = entry === "quick" ? quick!.log.videos[0].error : [...h.errors, ...h.warnings].join(" ");
        expect(errors).toContain("请移除超出的素材"); expect(errors).toContain(`素材${limit + 1}`);
        expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
    } finally { h.cleanup(); }
});

for (const { protocol, kind, limit } of round98Limits) for (const extraUnselected of [false, true]) test(`98-P1-2 ${protocol}/${kind}/未选中额外素材=${extraUnselected}边界数量全部按原顺序发送`, async () => {
    const f = round98Video(protocol, kind, limit + Number(extraUnselected), `r98-boundary-${protocol}-${kind}-${extraUnselected}`), { h } = f;
    const selected = f.refs.slice(0, limit); h.nodesRef.current.find((n) => n.id === "config")!.metadata.composerContent = f.prompt(selected);
    const base = globalThis.fetch; let body: any;
    globalThis.fetch = (async (url, options) => {
        if (String(url).startsWith("/go-api/generation/jobs?") && String(url).includes("kind=video")) body = options?.body;
        return base(url, options);
    }) as typeof fetch;
    try {
        await h.api.runGroup(f.group); expect(h.posted.map((p) => p.kind).sort()).toEqual(["audio", "video"]);
        if (body instanceof FormData) {
            const files = body.getAll(kind === "image" ? protocol === "openai" ? "input_reference[]" : "images" : "reference_" + (kind === "video" ? "videos" : "audios")) as File[];
            expect(files).toHaveLength(limit);
            for (let i = 0; i < files.length; i++) expect(Buffer.from(await files[i].arrayBuffer()).includes(Buffer.from(selected[i].id))).toBe(true);
        } else {
            const data = JSON.parse(body);
            if (protocol === "gemini") {
                const inline = data.instances[0][kind]; expect(Buffer.from(inline.bytesBase64Encoded, "base64").includes(Buffer.from(selected[0].id))).toBe(true);
            } else expect(data.input.media.filter((item: any) => item.type === (kind === "image" ? "reference_image" : kind === "video" ? "reference_video" : "reference_voice")).map((item: any) => decodeURIComponent(item.url.split("/").at(-1)))).toEqual(selected.map((ref) => ref.id));
        }
        expect(h.errors).toEqual([]);
    } finally { globalThis.fetch = base; h.cleanup(); }
});

test("98-P1-2 Gemini三张参考图仍完整发送，不推断或新增图片张数上限", async () => {
    const f = round98Video("gemini", "image", 3, "r98-gemini-three");
    try {
        await f.h.api.runGroup(f.group); const body = f.h.posted.find((p) => p.kind === "video")!.body;
        expect(body.instances[0].referenceImages).toHaveLength(3); expect(f.h.posted).toHaveLength(2);
        for (let i = 0; i < 3; i++) expect(Buffer.from(body.instances[0].referenceImages[i].image.bytesBase64Encoded, "base64").includes(Buffer.from(f.refs[i].id))).toBe(true);
    } finally { f.h.cleanup(); }
});

for (const protocol of ["openai", "minimax", "gemini", "sd"]) for (const format of ["form-data", "url"]) for (const kind of ["video", "audio"] as const) for (const scenario of ["primary", "backup", "read-fails", "url-file"]) {
    if ((protocol === "gemini" && format === "url") || (protocol === "sd" && format !== "url") || (scenario === "url-file" && (format !== "url" || protocol === "sd"))) continue;
    test(`98-P2-1 ${protocol}/${format}/${kind}/${scenario}两个候选共享本次素材Promise，下次点击可重读`, async () => {
        const f = round98Video(protocol, kind, 1, `r98-shared-${protocol}-${format}-${kind}-${scenario}`), { h } = f;
        f.channel.referenceImageRequestFormat = format;
        const backup = { ...f.channel, id: "c-video-backup" }; h.config.channels.push(backup);
        const candidates = [...f.candidates, { ...f.candidates[0], channelId: backup.id, modelId: backup.id + "::movie-2K" }];
        updateUserModelProtocol(userModelIdOf(h.config.videoModel), candidates, "video");
        const base = globalThis.fetch, gate = Promise.withResolvers<void>(), attempts: string[] = []; let reads = 0, urls = 0, attemptReads = 0, attemptUrls = 0, failedRead = scenario === "read-fails", firstRejected = false;
        globalThis.fetch = (async (url, options) => {
            if (String(url).includes(f.id + "-video/candidates")) return Response.json({ code: 0, data: { candidates } });
            if (String(url) === "/go-api/storage/files/public-url" && String(options?.body).includes(f.refs[0].id)) {
                urls++; attemptUrls++; await gate.promise;
                if (failedRead || scenario === "url-file" || attemptUrls > 1) return Response.json({ code: 404 }, { status: 404 });
            }
            if (String(url).startsWith("/go-api/storage/files/") && String(url).includes(encodeURIComponent(f.refs[0].id))) {
                reads++; attemptReads++; await gate.promise;
                if (failedRead || attemptReads > 1) return new Response("missing", { status: 404 });
            }
            if (String(url).startsWith("/go-api/generation/jobs?") && String(url).includes("kind=video")) {
                const credential = new URL(String(url), "http://test.invalid").searchParams.get("credential")!; attempts.push(credential);
                if (scenario === "backup" && credential === "c-video" && !firstRejected) { firstRejected = true; return Response.json({ code: 429, msg: "primary full" }, { status: 429 }); }
            }
            return base(url, options);
        }) as typeof fetch;
        try {
            const run = h.api.runGroup(f.group); await waitFor(() => reads + urls > 0);
            await new Promise((resolve) => setTimeout(resolve, 5)); expect(reads + urls).toBe(1);
            gate.resolve(); await run;
            expect(urls).toBe(format === "url" ? 1 : 0);
            expect(reads).toBe(format !== "url" || (protocol !== "sd" && ["url-file", "read-fails"].includes(scenario)) ? 1 : 0);
            if (scenario === "read-fails") {
                expect(h.posted).toHaveLength(0); expect(attempts).toHaveLength(0);
                failedRead = false; attemptReads = 0; attemptUrls = 0; await h.api.runGroup(f.group);
                expect(format === "url" ? urls : reads).toBe(2);
            }
            expect(h.posted.filter((p) => p.kind === "video")).toHaveLength(1); expect(h.posted.filter((p) => p.kind === "audio")).toHaveLength(1);
            expect(attempts).toEqual(scenario === "backup" ? ["c-video", "c-video-backup"] : ["c-video"]);
            expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
        } finally { gate.resolve(); globalThis.fetch = base; h.cleanup(); }
    });
}

for (const protocol of ["openai", "gemini"]) for (const entry of ["main", "three", "retry", "direct", "reference"]) for (const draft of ["next draft", ""]) test(`97-P1-1 ${protocol}/${entry}/清空=${!draft}提交前改草稿不影响原输入和交付`, async () => {
    const id = `r97-before-${protocol}-${entry}-${!draft}`, shared: CanvasHandoffState = { handoffs: new Map(), background: new Set() }, h = round95Text(id, protocol, shared);
    const direct = entry === "direct" || entry === "reference";
    h.nodesRef.current = [direct ? { ...h.configNode("text"), type: CanvasNodeType.Text, metadata: { model: h.config.textModel, prompt: "original" } } : h.configNode("text", { textCount: entry === "three" ? 3 : 1 })];
    if (entry === "reference") {
        const ref = h.referenceNode("image:r97-before"); h.nodesRef.current.push(ref);
        h.env.connectionsRef.current = [{ id: "ref", fromNodeId: ref.id, toNodeId: "config" }];
    }
    if (entry === "retry") { h.rejectNext(1); await h.api.handleGenerateNode("config", "text", "original"); }
    const base = globalThis.fetch, gate = Promise.withResolvers<void>(); let waiting = false;
    globalThis.fetch = (async (url, options) => {
        if (entry === "reference" ? String(url).includes("/go-api/storage/files/") : String(url).includes(id + "-text/candidates")) { waiting = true; await gate.promise; }
        return base(url, options);
    }) as typeof fetch;
    const stream = round95TextStream(protocol);
    const running = entry === "retry" ? h.api.handleRetryNode(h.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!) : h.api.handleGenerateNode("config", "text", "original");
    try {
        await waitFor(() => waiting); expect(stream.posts).toHaveLength(0);
        const target = h.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!;
        h.api.handleNodePromptChange(target.id, draft);
        gate.resolve(); const count = entry === "three" ? 3 : 1; await waitFor(() => stream.posts.length === count);
        for (let i = 0; i < count; i++) { stream.send("answer" + i, i); stream.close(i); }
        await running;
        const saved = await round73SavedProject(h, id), nodes = resetInterruptedGeneration(saved.nodes);
        expect(nodes.find((n) => n.id === target.id)?.metadata).toMatchObject({ composerContent: draft, content: "answer0", status: "success" });
        expect(nodes.some((n) => n.metadata?.status === "loading" || n.metadata?.generationTextPending)).toBe(false);
        expect(stream.resources).toHaveLength(count);
        expect(JSON.stringify(stream.posts)).toContain("original"); expect(JSON.stringify(stream.posts)).not.toContain("next draft");
    } finally { gate.resolve(); await running; stream.cleanup(); globalThis.fetch = base; h.cleanup(); }
});

test("97-P1-1 未提交普通文本的可见草稿仍可作为上游文字，已提交结果不引用新草稿", () => {
    const h = canvasHarness();
    h.nodesRef.current = [{ id: "source", type: CanvasNodeType.Text, metadata: { prompt: "" } } as any];
    h.api.handleNodePromptChange("source", "visible draft");
    const source = h.nodesRef.current[0] as any;
    const target = { id: "target", type: CanvasNodeType.Config, metadata: { generationMode: "text" } } as any;
    const connection = [{ id: "ref", fromNodeId: source.id, toNodeId: target.id }];
    expect(buildNodeGenerationContext(target.id, [source, target], connection, "summarize").prompt).toContain("visible draft");
    source.metadata = { ...source.metadata, generationPrompt: "submitted", prompt: "submitted", composerContent: "unsubmitted new draft" };
    const context = buildNodeGenerationContext(target.id, [source, target], connection, "summarize");
    expect(context.prompt).toContain("submitted"); expect(context.prompt).not.toContain("unsubmitted new draft");
});

for (const protocol of ["openai", "gemini"]) for (const stage of ["reference", "candidate"]) test(`97-P1-1 ${protocol}/${stage}编辑后停止A再开始B，迟到A不覆盖新草稿和交付`, async () => {
    const id = `r97-stop-draft-${protocol}-${stage}`, h = round95Text(id, protocol, { handoffs: new Map(), background: new Set() }), ref = h.referenceNode("image:" + id);
    h.nodesRef.current = [{ ...h.configNode("text"), type: CanvasNodeType.Text, metadata: { model: h.config.textModel, prompt: "original" } }, ref];
    h.env.connectionsRef.current = [{ id: "ref", fromNodeId: ref.id, toNodeId: "config" }];
    const base = globalThis.fetch, gate = Promise.withResolvers<void>(); let waiting = false;
    globalThis.fetch = (async (url, options) => {
        if (!waiting && (stage === "reference" ? String(url).startsWith("/go-api/storage/files/") : String(url).includes(id + "-text/candidates"))) { waiting = true; await gate.promise; }
        return base(url, options);
    }) as typeof fetch;
    const stream = round95TextStream(protocol), first = h.api.handleGenerateNode("config", "text", "original"); let second: Promise<void> | undefined;
    try {
        await waitFor(() => waiting); h.api.handleNodePromptChange("config", "new draft");
        h.api.confirmStopGeneration("config"); second = h.api.handleGenerateNode("config", "text", "new draft");
        await waitFor(() => stream.posts.length === 1); const operation = h.nodesRef.current.find((n) => n.id === "config")!.metadata.generationOperationId;
        gate.resolve(); await first;
        expect(h.nodesRef.current.find((n) => n.id === "config")!.metadata).toMatchObject({ composerContent: "new draft", generationOperationId: operation, status: "loading" });
        stream.send("B answer"); stream.close(); await second;
        const saved = await round73SavedProject(h, id);
        expect(saved.nodes.find((n: any) => n.id === "config").metadata).toMatchObject({ composerContent: "new draft", content: "B answer", status: "success" });
        expect(stream.posts).toHaveLength(1); expect(JSON.stringify(stream.posts)).not.toContain("original");
        expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
    } finally { gate.resolve(); await first; await second; stream.cleanup(); globalThis.fetch = base; h.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) for (const direct of [false, true]) for (const draft of ["draftB", ""]) test(`97-P1-3 ${protocol}/普通=${direct}/清空=${!draft}无正文失败草稿唯一，重开重试原输入、新生成用新草稿`, async () => {
    const id = `r97-failed-${protocol}-${direct}-${!draft}`, shared: CanvasHandoffState = { handoffs: new Map(), background: new Set() }, h = round95Text(id, protocol, shared);
    h.nodesRef.current = [direct ? { ...h.configNode("text"), type: CanvasNodeType.Text, metadata: { model: h.config.textModel, prompt: "original" } } : h.configNode("text")];
    const stream = round95TextStream(protocol), running = h.api.handleGenerateNode("config", "text", "original"); let restored: typeof h | undefined, next: ReturnType<typeof round95TextStream> | undefined;
    try {
        await waitFor(() => stream.posts.length === 1); const output = h.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!;
        h.api.handleNodePromptChange(output.id, "draftA"); stream.fail(); await running;
        h.api.handleNodePromptChange(output.id, draft); const saved = await round73SavedProject(h, id);
        restored = round95Text(id, protocol, shared); restored.nodesRef.current = resetInterruptedGeneration(saved.nodes) as any;
        const failed = restored.nodesRef.current.find((n) => n.id === output.id)!;
        expect(canvasNodePrompt(failed as any)).toBe(draft); expect(failed.metadata.prompt).toBe("original");
        next = round95TextStream(protocol); const retry = restored.api.handleRetryNode(failed);
        await waitFor(() => next!.posts.length === 1);
        expect(JSON.stringify(next.posts[0])).toContain("original"); expect(JSON.stringify(next.posts[0])).not.toContain("draft");
        next.send("retried"); next.close(); await retry;
        const current = restored.nodesRef.current.find((n) => n.id === failed.id)!;
        expect(current.metadata.composerContent).toBe(draft);
        // 新的主生成始终使用编辑器可见值；清空且去掉原正文后，必须零 POST。
        current.metadata.content = "";
        const generated = restored.api.handleGenerateNode(current.id, "text", canvasNodePrompt(current as any));
        if (draft) { await waitFor(() => next!.posts.length === 2); expect(JSON.stringify(next.posts[1])).toContain(draft); expect(JSON.stringify(next.posts[1])).not.toContain("original"); next.send("new", 1); next.close(1); }
        await generated; expect(next.posts).toHaveLength(draft ? 2 : 1);
        const final = await round73SavedProject(restored, id); expect(final.nodes.find((n: any) => n.id === current.id).metadata.composerContent).toBe(draft);
    } finally { next?.cleanup(); restored?.cleanup(); stream.cleanup(); h.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) for (const entry of ["main", "retry", "three"]) for (const state of ["frame", "before-frame", "edited"]) test(`97-P2-1 ${protocol}/${entry}/${state}回页实时交付并在停止前同步最新正文`, async () => {
    const id = `r97-progress-${protocol}-${entry}-${state}`, shared: CanvasHandoffState = { handoffs: new Map(), background: new Set() }, events = new EventTarget(), h = round95Text(id, protocol, shared);
    h.nodesRef.current = [h.configNode("text", { textCount: entry === "three" ? 3 : 1 })];
    if (entry === "retry") { h.rejectNext(1); await h.api.handleGenerateNode("config", "text", "original"); }
    const stream = round95TextStream(protocol), unbind = round95TextMount(h, events), frames: Function[] = [];
    h.env.window.requestAnimationFrame = (fn: Function) => { frames.push(fn); return frames.length; };
    const running = entry === "retry" ? h.api.handleRetryNode(h.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!) : h.api.handleGenerateNode("config", "text", "original");
    let restored: typeof h | undefined, cleanup = () => {};
    try {
        const count = entry === "three" ? 3 : 1; await waitFor(() => stream.posts.length === count);
        for (let i = 0; i < count; i++) stream.send("A", i);
        await waitFor(() => h.nodesRef.current.filter((n) => n.type === CanvasNodeType.Text).every((n) => n.metadata.content === "A"));
        const saved = await round73SavedProject(h, id); round75Unmount(h); unbind(); const previousFetch = globalThis.fetch;
        restored = round95Text(id, protocol, shared); restored.nodesRef.current = resetInterruptedGeneration(saved.nodes) as any;
        const nextFetch = globalThis.fetch; globalThis.fetch = ((url, options) => String(url) === "/go-api/user/resources/text" ? previousFetch(url, options) : nextFetch(url, options)) as typeof fetch;
        cleanup = round95TextMount(restored, events);
        const outputs = restored.nodesRef.current.filter((n) => n.type === CanvasNodeType.Text);
        if (state === "edited") outputs[0].metadata.content = "user edited";
        for (let i = 0; i < count; i++) { stream.send("B", i); stream.send("C", i); }
        await waitFor(() => [...shared.texts!.values()].every((handoff) => handoff.content === "ABC"));
        expect(frames).toHaveLength(count); // 同一帧内每条流只通知一次。
        if (state !== "before-frame") {
            frames.splice(0).forEach((frame) => frame());
            expect(restored.nodesRef.current.filter((n) => n.type === CanvasNodeType.Text).map((n) => n.metadata.content)).toEqual(outputs.map((_, i) => state === "edited" && i === 0 ? "user edited" : "ABC"));
        }
        const confirm = round66Confirm(restored), stopId = entry === "retry" ? outputs[0].id : "config";
        restored.api.confirmStopGeneration(stopId); await waitFor(() => confirm.dialogs.length === 1); confirm.dialogs[0].resolve(true);
        await running; frames.splice(0).forEach((frame) => frame());
        const final = await round73SavedProject(restored, id), texts = final.nodes.filter((n: any) => n.type === CanvasNodeType.Text);
        expect(texts.map((n: any) => n.metadata.content)).toEqual(outputs.map((_, i) => state === "edited" && i === 0 ? "user edited" : "ABC"));
        expect(texts.every((n: any) => n.metadata.status === "idle" && !n.metadata.generationTextPending)).toBe(true);
        expect(stream.posts).toHaveLength(count); expect(restored.textRequests).toHaveLength(0);
    } finally { unbind(); cleanup(); restored?.cleanup(); stream.cleanup(); h.cleanup(); }
});

for (const protocol of ["openai", "minimax", "gemini", "sd"]) for (const kind of ["video", "audio"]) for (const scenario of ["404", "empty", "offline", "second-read", "public-url", "url-fallback"]) test(`97-P1-2 ${protocol}/${kind}/${scenario}真实视频请求预构造，坏参考整组零POST且不重复读取`, async () => {
    const id = `r97-media-${protocol}-${kind}-${scenario}`, h = round63Canvas(id), group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any;
    const channel = h.config.channels.find((c: any) => c.id === "c-video")!;
    channel.apiFormat = protocol; channel.referenceImageRequestFormat = ["public-url", "url-fallback"].includes(scenario) ? "url" : "form-data";
    updateUserModelProtocol(id + "-video", [{ channelId: channel.id, modelId: "c-video::movie-2K", modelName: "movie-2K", apiFormat: protocol }]);
    const ref = { id: `${kind}:${id}`, type: kind === "video" ? CanvasNodeType.Video : CanvasNodeType.Audio, metadata: { content: storageFileUrl(`${kind}:${id}`), storageKey: `${kind}:${id}`, mimeType: kind + "/test" } } as any;
    h.nodesRef.current = [group, h.configNode("video", { groupId: "g" }), { ...h.configNode("audio", { groupId: "g" }), id: "sibling" }, ref];
    h.env.connectionsRef.current = [{ id: "ref", fromNodeId: ref.id, toNodeId: "config" }];
    const base = globalThis.fetch, files: File[] = []; let reads = 0, publics = 0, broken = true;
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/storage/files/public-url" && String(options?.body).includes(ref.id)) {
            publics++;
            if (scenario !== "public-url" && broken) return Response.json({ code: 404 }, { status: 404 });
        }
        if (String(url).startsWith("/go-api/storage/files/") && String(url).includes(encodeURIComponent(ref.id))) {
            reads++;
            if (broken && (scenario !== "second-read" || reads > 1)) {
                if (scenario === "offline") throw new TypeError("offline");
                return new Response(scenario === "empty" ? "" : "missing", { status: scenario === "empty" ? 200 : 404 });
            }
            return new Response("reference bytes", { headers: { "content-type": kind + "/test" } });
        }
        if (String(url).startsWith("/go-api/generation/jobs?") && options?.body instanceof FormData)
            files.push(...options.body.getAll("reference_" + (kind === "video" ? "videos" : "audios")) as File[]);
        return base(url, options);
    }) as typeof fetch;
    try {
        await h.api.runGroup(group);
        // SD 只接受公网地址；非 URL 模式仍只解析 URL；Gemini 只使用文件。
        const accepts = protocol === "sd" ? scenario === "public-url" : protocol === "gemini" ? scenario === "second-read" : ["second-read", "public-url"].includes(scenario);
        if (accepts) expect(h.errors).toEqual([]);
        expect(h.posted).toHaveLength(accepts ? 2 : 0);
        if (protocol !== "sd") expect(reads).toBe(scenario === "public-url" && protocol !== "gemini" ? 0 : 1);
        if (!accepts) { broken = false; await h.api.runGroup(group); }
        expect(h.errors).toEqual([]);
        expect(h.posted.filter((p) => p.kind === "video")).toHaveLength(1); expect(h.posted.filter((p) => p.kind === "audio")).toHaveLength(1);
        if (files.length) expect(files.every((file) => file.size === "reference bytes".length)).toBe(true);
        if (scenario === "public-url" && protocol !== "gemini") { expect(publics).toBeGreaterThan(0); expect(reads).toBe(0); }
        expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
    } finally { globalThis.fetch = base; h.cleanup(); }
});

for (const kind of ["video", "text"]) for (const boundary of ["single", "total", "unknown-single", "unknown-total", "exact", "unselected"]) test(`97-P2-2 ${kind}/${boundary}所有图片使用者共享大小预检，已知超限零读取`, async () => {
    const id = `r97-limit-${kind}-${boundary}`, h = round63Canvas(id), group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any, mib = 1024 * 1024;
    const sizes = boundary.includes("single") ? [16 * mib] : boundary === "exact" ? [15 * mib, 15 * mib, 10 * mib, 10 * mib] : [13 * mib, 13 * mib, 13 * mib, 13 * mib];
    const refs = sizes.map((bytes, i) => ({ ...h.referenceNode(`image:${id}-${i}`), metadata: { ...h.referenceNode(`image:${id}-${i}`).metadata, bytes: boundary.startsWith("unknown") && i === sizes.length - 1 ? undefined : bytes } }));
    const prompt = boundary === "unselected" ? `original @[node:${refs[0].id}]` : "original";
    h.nodesRef.current = [group, h.configNode(kind, { groupId: "g", composerContent: prompt }), { ...h.configNode("audio", { groupId: "g" }), id: "sibling" }, ...refs];
    if (boundary === "unselected") refs[0].metadata.bytes = mib;
    h.env.connectionsRef.current = refs.map((ref, i) => ({ id: "ref" + i, fromNodeId: ref.id, toNodeId: "config" }));
    const base = globalThis.fetch; let reads = 0;
    globalThis.fetch = (async (url, options) => {
        if (String(url).includes("/go-api/storage/files/") && String(url) !== "/go-api/storage/files/public-url") {
            reads++; const index = refs.findIndex((ref) => String(url).includes(encodeURIComponent(ref.id)));
            if (index >= 0 && boundary.startsWith("unknown") && index === sizes.length - 1) return new Response(new Blob([Buffer.alloc(sizes[index])], { type: "image/png" }));
        }
        return base(url, options);
    }) as typeof fetch;
    try {
        await h.api.runGroup(group); const allowed = ["exact", "unselected"].includes(boundary);
        expect(h.posted.length + h.textRequests.length).toBe(allowed ? 2 : 0);
        expect(reads).toBe(["single", "total"].includes(boundary) ? 0 : boundary === "unselected" ? 1 : sizes.length);
        if (!allowed) { h.env.connectionsRef.current = []; await h.api.runGroup(group); }
        expect(h.posted.length + h.textRequests.length).toBe(2);
        expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
    } finally { globalThis.fetch = base; h.cleanup(); }
});

for (const kind of ["video", "text"]) for (const retry of [false, true]) test(`97-P2-2 ${kind}/重试=${retry}独立入口单张超限不提交`, async () => {
    const id = `r97-single-limit-${kind}-${retry}`, h = round63Canvas(id), ref = h.referenceNode("image:" + id), mib = 1024 * 1024;
    h.nodesRef.current = [h.configNode(kind), ref]; h.env.connectionsRef.current = [{ id: "ref", fromNodeId: ref.id, toNodeId: "config" }];
    const base = globalThis.fetch; let large = false, reads = 0;
    globalThis.fetch = (async (url, options) => {
        if (large && String(url).includes(encodeURIComponent(ref.id))) { reads++; return new Response(new Blob([Buffer.alloc(16 * mib)], { type: "image/png" })); }
        return base(url, options);
    }) as typeof fetch;
    try {
        if (retry) { h.rejectNext(1); await h.api.handleGenerateNode("config", kind, "original"); }
        large = true; const before = h.posted.length + h.textRequests.length;
        if (!retry) ref.metadata.bytes = 16 * mib;
        if (retry) await h.api.handleRetryNode(h.nodesRef.current.find((n) => n.type === (kind === "video" ? CanvasNodeType.Video : CanvasNodeType.Text))!);
        else await h.api.handleGenerateNode("config", kind, "original");
        expect(h.posted.length + h.textRequests.length).toBe(before); expect(reads).toBe(retry ? 1 : 0);
        expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
    } finally { globalThis.fetch = base; h.cleanup(); }
});

for (const kind of ["video", "text", "audio"]) for (const failure of ["404", "503", "offline", "empty", "second-read"]) test(`96-P1-1 ${kind}/${failure}混合组按实际输入预读，失败零提交且成功复用快照`, async () => {
    const h = round63Canvas(`r96-group-${kind}-${failure}`), group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any;
    const sibling = kind === "audio" ? "image" : "audio", reference = h.referenceNode("image:r96");
    reference.metadata.bytes = 100;
    h.nodesRef.current = [group, h.configNode(kind, { groupId: "g" }), { ...h.configNode(sibling, { groupId: "g" }), id: "sibling" }, reference];
    h.env.connectionsRef.current = [{ id: "ref", fromNodeId: reference.id, toNodeId: "config" }];
    const base = globalThis.fetch; let broken = true, reads = 0;
    globalThis.fetch = (async (url, options) => {
        if (String(url).includes(encodeURIComponent(reference.id))) {
            reads++;
            if (broken && (failure !== "second-read" || reads > 1)) {
                if (failure === "offline") throw new TypeError("offline");
                return new Response(failure === "empty" ? "" : "missing", { status: failure === "empty" ? 200 : failure === "503" ? 503 : 404 });
            }
        }
        return base(url, options);
    }) as typeof fetch;
    try {
        await h.api.runGroup(group);
        const accepted = kind === "audio" || failure === "second-read";
        expect(h.posted.length + h.textRequests.length).toBe(accepted ? 2 : 0);
        expect(reads).toBe(kind === "audio" ? 0 : 1);
        if (!accepted) { broken = false; await h.api.runGroup(group); }
        expect(h.posted.length + h.textRequests.length).toBe(2);
        expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
    } finally { globalThis.fetch = base; h.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) for (const entry of ["main", "retry", "direct"]) for (const leave of [false, true]) test(`96-P1-2 ${protocol}/${entry}/回页=${leave}首段前编辑保留草稿、原正文与终态`, async () => {
    const id = `r96-prompt-${protocol}-${entry}-${leave}`, shared: CanvasHandoffState = { handoffs: new Map(), background: new Set() }, events = new EventTarget();
    const h = round95Text(id, protocol, shared);
    h.nodesRef.current = [entry === "direct" ? { ...h.configNode("text"), type: CanvasNodeType.Text, metadata: { model: h.config.textModel, prompt: "original" } } : h.configNode("text")];
    if (entry === "retry") { h.rejectNext(1); await h.api.handleGenerateNode("config", "text", "original"); }
    const stream = round95TextStream(protocol), unbind = round95TextMount(h, events);
    const running = entry === "retry" ? h.api.handleRetryNode(h.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!) : h.api.handleGenerateNode("config", "text", "original");
    let restored: typeof h | undefined, cleanup = () => {};
    try {
        await waitFor(() => stream.posts.length === 1);
        let target = h;
        if (leave) {
            const saved = await round73SavedProject(h, id); round75Unmount(h); unbind();
            const previousFetch = globalThis.fetch;
            restored = round95Text(id, protocol, shared); restored.nodesRef.current = resetInterruptedGeneration(saved.nodes) as any;
            const nextFetch = globalThis.fetch;
            globalThis.fetch = ((url, options) => String(url) === "/go-api/user/resources/text" ? previousFetch(url, options) : nextFetch(url, options)) as typeof fetch;
            cleanup = round95TextMount(restored, events); target = restored;
        }
        const output = target.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!;
        target.api.handleNodePromptChange(output.id, "new draft");
        expect(target.nodesRef.current.find((n) => n.id === output.id)?.metadata.prompt).toBe("original");
        stream.send("full "); stream.send("answer"); stream.close(); await running;
        expect(stream.resources[0].content).toBe("full answer");
        expect(target.nodesRef.current.find((n) => n.id === output.id)?.metadata).toMatchObject({ content: "full answer", composerContent: "new draft", status: "success" });
        const saved = await round73SavedProject(target, id), loaded = resetInterruptedGeneration(saved.nodes);
        expect(loaded.find((n) => n.id === output.id)?.metadata.generationTextPending).toBeUndefined();
        expect(loaded.find((n) => n.id === output.id)?.metadata.generationTextContent).toBeUndefined();
        expect(loaded.some((n) => n.metadata?.status === "loading")).toBe(false);
        expect(stream.posts).toHaveLength(1);
    } finally { unbind(); cleanup(); restored?.cleanup(); stream.cleanup(); h.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) test(`96-P2-1 ${protocol}两批长文本仅保留有限快照，真实保存成功后回收`, async () => {
    const id = "r96-memory-" + protocol, shared: CanvasHandoffState = { handoffs: new Map(), background: new Set() }, h = round95Text(id, protocol, shared);
    const base = globalThis.fetch, saved: any[] = []; let gate = Promise.withResolvers<void>(), block = false;
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/user/projects/" + id && options?.method === "PUT") {
            if (block) await gate.promise;
            saved.push(JSON.parse(String(options.body)).project); return Response.json({ code: 0 });
        }
        return base(url, options);
    }) as typeof fetch;
    const flow = round74SaveFlow(h, id), stream = round95TextStream(protocol);
    try {
        for (let batch = 0; batch < 2; batch++) {
            gate = Promise.withResolvers<void>();
            h.nodesRef.current = [h.configNode("text", { textCount: 3 })];
            const running = h.api.handleGenerateNode("config", "text", "original");
            await waitFor(() => stream.posts.length === (batch + 1) * 3);
            for (let i = 0; i < 600; i++) for (let member = 0; member < 3; member++) stream.send("abcdefgh", batch * 3 + member);
            await waitFor(() => h.nodesRef.current.filter((n) => n.type === CanvasNodeType.Text).every((n) => n.metadata.content?.length === 4800));
            expect(shared.texts!.size).toBe(3);
            expect([...shared.texts!.values()].every((handoff) => !("contents" in handoff))).toBe(true);
            block = true;
            for (let member = 0; member < 3; member++) stream.close(batch * 3 + member);
            await running; flow.render(); await new Promise((resolve) => setTimeout(resolve, 20));
            expect(shared.texts!.size).toBe(3);
            const flushing = flushCanvasProjectSaves(id); gate.resolve(); await flushing; block = false;
            expect(shared.texts!.size).toBe(0);
            expect(saved.at(-1).nodes.filter((n: any) => n.type === CanvasNodeType.Text).map((n: any) => n.metadata.content.length)).toEqual([4800, 4800, 4800]);
            h.api.deleteNodes(new Set(h.nodesRef.current.filter((n) => n.type === CanvasNodeType.Text).map((n) => n.id)));
            flow.render(); await new Promise((resolve) => setTimeout(resolve, 20)); await flushCanvasProjectSaves(id);
            expect(shared.texts!.size).toBe(0);
        }
    } finally { gate.resolve(); await flushCanvasProjectSaves(id).catch(() => {}); flow.cleanup(); stream.cleanup(); globalThis.fetch = base; h.cleanup(); }
});

for (const entry of ["file", "asset"]) for (const failure of ["404", "offline", "empty"]) for (const stale of [false, true]) test(`96-P2-2 ${entry}/${failure}/换会话=${stale}追加坏参考明确报错并释放等待，可再次添加`, async () => {
    const page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n"), errors: string[] = [], uploads: string[] = [];
    const bad = { id: "bad", dataUrl: "/go-api/storage/files/bad", storageKey: "bad" }, good = { id: "good", bytes: 10, dataUrl: "data:image/png;base64,YQ==" };
    const gate = Promise.withResolvers<void>(), base = globalThis.fetch; let broken = true, reading = false;
    const env: any = {
        Error, Promise, referenceImageBytes, referenceImageFileError, storageFileUrl, mode: "image", references: [bad, good],
        referenceSessionVersionRef: { current: 0 }, restorationPendingRef: { current: 0 }, setRestorationTick: () => {},
        message: { error: (text: string) => errors.push(text), warning: (text: string) => errors.push(text) },
        setReferences: (update: Function) => { env.references = update(env.references); }, setAssetPickerOpen: () => {}, markRestorationInteraction: () => {}, nanoid: () => "new",
        trackPendingUpload: (_: string, __: string, run: Function) => run(() => {}),
        uploadImage: async (_: string, options: any) => { uploads.push(options.title); return { bytes: 1, storageKey: "new", mimeType: "image/png" }; },
        FileReader: class { result = "data:image/png;base64,YQ=="; onload?: Function; readAsDataURL() { this.onload?.(); } },
    };
    const api = runInSandbox<any>(sliceBetween(page, "    const withReferencePreparation =", "    // 一次明确提交")
        + sliceBetween(page, "    const addReferenceFiles =", "    const moveReference =")
        + sliceBetween(page, "    const insertPickedAsset =", "    const saveToAssets ="), env, "{addReferenceFiles,insertPickedAsset}");
    globalThis.fetch = (async () => {
        reading = true; if (stale) await gate.promise;
        if (!broken) return new Response("image");
        if (failure === "offline") throw new TypeError("offline");
        return new Response(failure === "empty" ? "" : "missing", { status: failure === "404" ? 404 : 200 });
    }) as typeof fetch;
    const invoke = () => entry === "file" ? api.addReferenceFiles([new File(["image"], "new.png", { type: "image/png" })])
        : api.insertPickedAsset({ kind: "image", title: "new.png", bytes: 1, dataUrl: "data:image/png;base64,YQ==" });
    try {
        const adding = invoke(); await waitFor(() => reading);
        if (stale) { env.referenceSessionVersionRef.current++; env.restorationPendingRef.current = 0; }
        gate.resolve(); await adding;
        expect(uploads).toHaveLength(0); expect(env.references).toEqual([bad, good]); expect(env.restorationPendingRef.current).toBe(0);
        expect(errors).toHaveLength(stale ? 0 : 1);
        if (!stale) expect(errors[0]).toContain("移除或重新选择失效的参考图");
        if (failure === "offline") broken = false; else env.references = [good];
        await invoke(); expect(uploads).toEqual(["new.png"]); expect(env.references.at(-1).storageKey).toBe("new");
        expect(env.references).toContain(good); expect(env.restorationPendingRef.current).toBe(0);
    } finally { gate.resolve(); globalThis.fetch = base; }
});

for (const failure of ["http", "business"]) test(`96-P2-1 ${failure}保存失败不释放交接，成功重试才清理且旧回执不删新操作`, async () => {
    const id = "r96-save-" + failure, shared: CanvasHandoffState = { handoffs: new Map(), background: new Set() }, h = round95Text(id, "openai", shared);
    h.nodesRef.current = [h.configNode("text")];
    const base = globalThis.fetch; let reject = true;
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/user/projects/" + id && options?.method === "PUT") return Response.json({ code: reject ? 503 : 0 }, { status: reject && failure === "http" ? 503 : 200 });
        return base(url, options);
    }) as typeof fetch;
    const stream = round95TextStream("openai"), flow = round74SaveFlow(h, id);
    try {
        const running = h.api.handleGenerateNode("config", "text", "original"); await waitFor(() => stream.posts.length === 1);
        stream.send("complete"); stream.close(); await running; flow.render(); await new Promise((resolve) => setTimeout(resolve, 20));
        await expect(flushCanvasProjectSaves(id)).rejects.toThrow(); expect(shared.texts!.size).toBe(1);
        const receipt = h.api.canvasTextSaveReceipt(h.nodesRef.current as any, id, "r95-user");
        reject = false; await flushCanvasProjectSaves(id); expect(shared.texts!.size).toBe(0);
        shared.texts!.set("key", { projectId: id, userId: "r95-user", nodeId: "deleted", metadata: {}, request: {}, outcome: { status: "success" } });
        const oldReceipt = h.api.canvasTextSaveReceipt(h.nodesRef.current as any, id, "r95-user"), replacement = {};
        shared.texts!.set("key", replacement); oldReceipt(); receipt(); expect(shared.texts!.get("key")).toBe(replacement);
    } finally { reject = false; await flushCanvasProjectSaves(id).catch(() => {}); flow.cleanup(); stream.cleanup(); globalThis.fetch = base; h.cleanup(); }
});

function round95Text(id: string, protocol: string, shared: CanvasHandoffState) {
    const h = round63Canvas(id, shared);
    h.env.projectId = id;
    h.env.useUserStore = { getState: () => ({ user: { id: "r95-user", role: "user" } }) };
    h.config.channels.find((channel: any) => channel.id === "c-text")!.apiFormat = protocol;
    h.env.registerGeneratedTextResource = registerGeneratedTextResource;
    return h;
}

function round95TextMount(h: ReturnType<typeof round95Text>, events: EventTarget) {
    const source = fs.readFileSync(CANVAS_PAGE, "utf8").replace(/\r\n/g, "\n"); let cleanup: () => void = () => {};
    Object.assign(h.env.window, { addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events), dispatchEvent: events.dispatchEvent.bind(events) });
    h.env.CustomEvent = class extends Event { detail: any; constructor(type: string, options: any) { super(type); this.detail = options.detail; } };
    runInSandbox(sliceBetween(source, "    // 文本跨页只交接原请求", "    useEffect(() => {\n        if (!projectLoaded || !["), {
        ...h.env, projectLoaded: true, nodes: h.nodesRef.current, useEffect: (fn: Function) => { cleanup = fn(); },
        canvasTextHandoffs: h.env.sharedTexts,
        ownsCanvasTextHandoff: runInSandbox<Function>(sliceBetween(source, "function ownsCanvasTextHandoff", "// 只把已发送文本"), { ...h.env }, "ownsCanvasTextHandoff"),
        applyCanvasTextHandoffs: runInSandbox<Function>(sliceBetween(source, "type BackgroundCanvasTaskOutcome", "type CanvasClipboard")
            .replace("const canvasTextHandoffs = new Map<string, CanvasTextHandoff>();", "const canvasTextHandoffs = sharedTexts;")
            + sliceBetween(source, "function mediaFromJobItem", "export default function CanvasPage"), { ...h.env }, "applyCanvasTextHandoffs"),
    }, "undefined");
    return cleanup;
}

function round95TextStream(protocol: string) {
    const base = globalThis.fetch, posts: unknown[] = [], resources: any[] = [], bodies: ReadableStreamDefaultController<Uint8Array>[] = []; let resourceFailure = false;
    globalThis.fetch = (async (url, options) => {
        if (String(url).startsWith("/api/ai-proxy") && options?.method === "POST") {
            posts.push(JSON.parse(String(options.body)));
            return new Response(new ReadableStream<Uint8Array>({ start(controller) { bodies.push(controller); options.signal?.addEventListener("abort", () => { try { controller.error(new DOMException("aborted", "AbortError")); } catch {} }, { once: true }); } }), { headers: { "content-type": "text/event-stream", "x-canvas-platform-charged": "1" } });
        }
        if (String(url) === "/go-api/user/resources/text") {
            resources.push(JSON.parse(String(options?.body)));
            return Response.json({ code: resourceFailure ? 503 : 0, msg: "resource unavailable" }, { status: resourceFailure ? 503 : 200 });
        }
        return base(url, options);
    }) as typeof fetch;
    return { posts, resources,
        send: (text: string, index = 0) => bodies[index].enqueue(new TextEncoder().encode("data: " + JSON.stringify(protocol === "gemini" ? { candidates: [{ content: { parts: [{ text }] } }] } : { type: "response.output_text.delta", delta: text }) + "\n\n")),
        close: (index = 0) => bodies[index].close(), fail: () => bodies[0].error(new Error("stream disconnected")), failResource: () => { resourceFailure = true; }, cleanup: () => { globalThis.fetch = base; },
    };
}

for (const protocol of ["openai", "gemini"]) for (const entry of ["main1", "main3", "group1", "group3", "retry"]) test(`95-P1-2 ${protocol}/${entry}候选挂起时离页，旧回执零POST，回页明确生成正常`, async () => {
    const id = `r95-unmount-${protocol}-${entry}`, shared: CanvasHandoffState = { handoffs: new Map(), background: new Set() };
    const h = round95Text(id, protocol, shared), group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any, gate = Promise.withResolvers<void>();
    const count = entry.endsWith("3") ? 3 : 1, node = h.configNode("text", { textCount: count, groupId: "g" });
    h.nodesRef.current = [group, node, ...(entry.startsWith("group") ? [{ ...h.configNode("audio", { groupId: "g" }), id: "audio" }] : [])];
    const base = globalThis.fetch; let querying = false, block = false, textPosts = 0, reject = entry === "retry", running: Promise<void> | undefined;
    globalThis.fetch = (async (url, options) => {
        if (block && String(url).includes(id + "-text/candidates")) { querying = true; await gate.promise; }
        if (String(url).startsWith("/api/ai-proxy") && options?.method === "POST") { textPosts++; if (reject) return new Response("need balance", { status: 402 }); }
        return base(url, options);
    }) as typeof fetch;
    try {
        if (entry === "retry") { await h.api.handleGenerateNode("config", "text", "original"); textPosts = 0; reject = false; }
        block = true;
        const failed = h.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!;
        running = entry === "retry" ? h.api.handleRetryNode(failed) : entry.startsWith("group") ? h.api.runGroup(group) : h.api.handleGenerateNode("config", "text", "original");
        await waitFor(() => querying);
        const saved = await round73SavedProject(h, id); round75Unmount(h);
        gate.resolve(); await running;
        expect(textPosts).toBe(0); expect(h.posted).toHaveLength(0); expect(h.cancelCalls).toHaveLength(0);
        const restored = round95Text(id, protocol, shared);
        try {
            restored.nodesRef.current = resetInterruptedGeneration(saved.nodes) as any; restored.env.connectionsRef.current = saved.connections;
            if (entry === "retry") await restored.api.handleRetryNode(restored.nodesRef.current.find((n) => n.id === failed.id)!);
            else await restored.api.handleGenerateNode("config", "text", "original");
            expect(restored.textRequests).toHaveLength(count);
        } finally { restored.cleanup(); }
    } finally { gate.resolve(); await running; globalThis.fetch = base; h.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) for (const entry of ["main", "group", "retry"]) for (const leave of ["headers", "part1"]) for (const returnBeforeEnd of [false, true]) test(`95-P2-1 ${protocol}/${entry}/${leave}/先回页=${returnBeforeEnd}文本终态交接全文，保存后再开无重发`, async () => {
    const id = `r95-text-${protocol}-${entry}-${leave}-${returnBeforeEnd}`, shared: CanvasHandoffState = { handoffs: new Map(), background: new Set() }, events = new EventTarget();
    const h = round95Text(id, protocol, shared), group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any;
    h.nodesRef.current = [group, h.configNode("text", { groupId: "g" }), ...(entry === "group" ? [{ ...h.configNode("audio", { groupId: "g" }), id: "audio" }] : [])];
    if (entry === "retry") { h.rejectNext(1); await h.api.handleGenerateNode("config", "text", "original"); }
    const stream = round95TextStream(protocol); let restored: ReturnType<typeof round95Text> | undefined, stopListening = () => {};
    const unbind = round95TextMount(h, events);
    const running = entry === "retry" ? h.api.handleRetryNode(h.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!) : entry === "group" ? h.api.runGroup(group) : h.api.handleGenerateNode("config", "text", "original");
    try {
        await waitFor(() => stream.posts.length === 1);
        if (leave === "part1") { stream.send("part1"); await waitFor(() => h.nodesRef.current.some((n) => n.metadata.content === "part1")); }
        const saved = await round73SavedProject(h, id); round75Unmount(h); unbind();
        const mount = () => {
            const previousFetch = globalThis.fetch;
            restored = round95Text(id, protocol, shared); restored.nodesRef.current = resetInterruptedGeneration(saved.nodes) as any; restored.env.connectionsRef.current = saved.connections;
            const nextFetch = globalThis.fetch;
            globalThis.fetch = ((url, options) => String(url) === "/go-api/user/resources/text" ? previousFetch(url, options) : nextFetch(url, options)) as typeof fetch;
            stopListening = round95TextMount(restored, events);
        };
        if (returnBeforeEnd) {
            mount();
            if (entry !== "retry") await restored!.api.handleGenerateNode("config", "text", "duplicate");
            await restored!.api.handleRetryNode(restored!.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!);
            expect(stream.posts).toHaveLength(1); expect(restored!.textRequests).toHaveLength(0);
        }
        if (leave === "headers") stream.send("part1");
        stream.send(" part2"); stream.close(); await running;
        if (!restored) mount();
        expect(stream.posts).toHaveLength(1); expect(stream.resources).toHaveLength(1); expect(stream.resources[0].content).toBe("part1 part2");
        const output = restored!.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!;
        expect(output.metadata).toMatchObject({ content: "part1 part2", status: "success" });
        expect(output.metadata.generationTextPending).toBeUndefined();
        expect(restored!.nodesRef.current.find((n) => n.id === "config")?.metadata.status).toBe("success");
        const final = await round73SavedProject(restored!, id), again = resetInterruptedGeneration(final.nodes);
        expect(again.find((n) => n.id === output.id)?.metadata).toMatchObject({ content: "part1 part2", status: "success" });
        expect(restored!.textRequests).toHaveLength(0); expect(h.cancelCalls).toHaveLength(0);
        expect(restored!.requests.current.size).toBe(0);
    } finally { unbind(); stopListening(); restored?.cleanup(); stream.cleanup(); h.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) for (const changed of ["deleted", "operation", "edited", "batch", "user", "project", "resource", "failed"]) test(`95-P2-1 ${protocol}/${changed}交接不覆盖新目标，登记或流失败保留真实结果`, async () => {
    const id = `r95-protect-${protocol}-${changed}`, shared: CanvasHandoffState = { handoffs: new Map(), background: new Set() }, events = new EventTarget();
    const h = round95Text(id, protocol, shared); h.nodesRef.current = [h.configNode("text")];
    const stream = round95TextStream(protocol), running = h.api.handleGenerateNode("config", "text", "original"), unbind = round95TextMount(h, events);
    let restored: ReturnType<typeof round95Text> | undefined, stopListening = () => {};
    try {
        await waitFor(() => stream.posts.length === 1); stream.send("part1"); await waitFor(() => h.nodesRef.current.some((n) => n.metadata.content === "part1"));
        const saved = await round73SavedProject(h, id); round75Unmount(h); unbind();
        const previousFetch = globalThis.fetch;
        restored = round95Text(id, protocol, shared); restored.nodesRef.current = resetInterruptedGeneration(saved.nodes) as any;
        const nextFetch = globalThis.fetch;
        globalThis.fetch = ((url, options) => String(url) === "/go-api/user/resources/text" ? previousFetch(url, options) : nextFetch(url, options)) as typeof fetch;
        const output = restored.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!;
        if (changed === "deleted") restored.nodesRef.current = restored.nodesRef.current.filter((n) => n.id !== output.id);
        if (["operation", "edited", "batch"].includes(changed)) output.metadata = { ...output.metadata, ...(changed === "edited" ? { content: "user edited" } : changed === "operation" ? { generationOperationId: "new" } : { generationBatchId: "new" }) };
        if (changed === "user") restored.env.useUserStore = { getState: () => ({ user: { id: "other-user" } }) };
        if (changed === "project") restored.env.projectId = "other-project";
        if (changed === "resource") stream.failResource();
        const before = structuredClone(restored.nodesRef.current); stopListening = round95TextMount(restored, events);
        if (changed === "failed") stream.fail(); else { stream.send(" part2"); stream.close(); }
        await running;
        if (["resource", "failed"].includes(changed)) {
            expect(restored.nodesRef.current.find((n) => n.id === output.id)?.metadata).toMatchObject(changed === "resource"
                ? { content: "part1 part2", status: "success", errorDetails: expect.stringContaining("资源登记失败") }
                : { content: "part1", status: "error", errorDetails: expect.stringContaining("disconnected") });
        } else if (changed === "edited") {
            expect(restored.nodesRef.current.find((n) => n.id === output.id)?.metadata).toMatchObject({ content: "user edited", status: "success" });
            expect(restored.nodesRef.current.find((n) => n.id === output.id)?.metadata.generationTextPending).toBeUndefined();
        } else expect(restored.nodesRef.current).toEqual(before);
        expect(stream.posts).toHaveLength(1); expect(restored.textRequests).toHaveLength(0);
    } finally { unbind(); stopListening(); restored?.cleanup(); stream.cleanup(); h.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) test(`95-P2-1 ${protocol}三条并行文本离页后全部交付，父批次成功且零重发`, async () => {
    const id = "r95-text-three-" + protocol, shared: CanvasHandoffState = { handoffs: new Map(), background: new Set() }, events = new EventTarget();
    const h = round95Text(id, protocol, shared); h.nodesRef.current = [h.configNode("text", { textCount: 3 })];
    const stream = round95TextStream(protocol), running = h.api.handleGenerateNode("config", "text", "original"), unbind = round95TextMount(h, events);
    let restored: ReturnType<typeof round95Text> | undefined, cleanup = () => {};
    try {
        await waitFor(() => stream.posts.length === 3);
        for (let i = 0; i < 3; i++) stream.send(`part${i}`, i);
        await waitFor(() => h.nodesRef.current.filter((n) => n.metadata.content).length === 3);
        const saved = await round73SavedProject(h, id); round75Unmount(h); unbind();
        for (let i = 0; i < 3; i++) { stream.send(" end", i); stream.close(i); }
        await running;
        restored = round95Text(id, protocol, shared); restored.nodesRef.current = resetInterruptedGeneration(saved.nodes) as any; cleanup = round95TextMount(restored, events);
        expect(restored.nodesRef.current.filter((n) => n.type === CanvasNodeType.Text).map((n) => [n.metadata.content, n.metadata.status])).toEqual([0, 1, 2].map((i) => [`part${i} end`, "success"]));
        expect(restored.nodesRef.current[0].metadata.status).toBe("success"); expect(stream.posts).toHaveLength(3); expect(stream.resources).toHaveLength(3);
        const savedAgain = await round73SavedProject(restored, id); expect(savedAgain.nodes.filter((n: any) => n.metadata.status === "loading")).toHaveLength(0);
    } finally { unbind(); cleanup(); restored?.cleanup(); stream.cleanup(); h.cleanup(); }
});

for (const protocol of ["openai", "gemini"]) for (const confirm of [false, true]) test(`95-P2-1 ${protocol}/确认停止=${confirm}回页接回本条真实扣点与控制器，继续不取消`, async () => {
    const id = `r95-text-stop-${protocol}-${confirm}`, shared: CanvasHandoffState = { handoffs: new Map(), background: new Set() }, events = new EventTarget();
    const h = round95Text(id, protocol, shared); h.nodesRef.current = [h.configNode("text")];
    const stream = round95TextStream(protocol), running = h.api.handleGenerateNode("config", "text", "original"), unbind = round95TextMount(h, events);
    let restored: ReturnType<typeof round95Text> | undefined, cleanup = () => {};
    try {
        await waitFor(() => stream.posts.length === 1); stream.send("part1"); await waitFor(() => h.nodesRef.current.some((n) => n.metadata.content === "part1"));
        const saved = await round73SavedProject(h, id); round75Unmount(h); unbind();
        restored = round95Text(id, protocol, shared); restored.nodesRef.current = resetInterruptedGeneration(saved.nodes) as any; cleanup = round95TextMount(restored, events);
        const dialog = round66Confirm(restored); await restored.api.confirmStopGeneration("config");
        await waitFor(() => dialog.dialogs.length === 1);
        const request = [...restored.requests.current.values()][0]; expect(request.controller.signal.aborted).toBe(false);
        dialog.dialogs[0].resolve(confirm); await new Promise((resolve) => setTimeout(resolve, 0));
        expect(request.controller.signal.aborted).toBe(confirm);
        if (!confirm) { stream.send(" part2"); stream.close(); }
        await running;
        const output = restored.nodesRef.current.find((n) => n.type === CanvasNodeType.Text)!;
        expect(output.metadata.status).toBe(confirm ? "idle" : "success");
        expect(stream.posts).toHaveLength(1); expect(restored.textRequests).toHaveLength(0);
    } finally { unbind(); cleanup(); restored?.cleanup(); stream.cleanup(); h.cleanup(); }
});

function round94References(f: ReturnType<typeof round88Entry>, sizes: Array<number | undefined>) {
    f.h.env.referenceImagesError = referenceImagesError;
    const references = sizes.map((bytes, i) => ({ ...f.h.referenceNode(`image:r94-${i}`), metadata: { ...f.h.referenceNode(`image:r94-${i}`).metadata, bytes } }));
    f.h.nodesRef.current.push(...references);
    f.h.env.connectionsRef.current = references.map((node, i) => ({ id: `ref-${i}`, fromNodeId: node.id, toNodeId: "config" }));
    return references;
}

for (const protocol of ["openai", "gemini", "grok"]) for (const boundary of ["total", "single", "exact", "unselected", "unknown"]) test(`94-P1-1 ${protocol}/${boundary}真实参考大小预检先于整组POST，修正后各一次`, async () => {
    const f = round88Entry(protocol, "group", "limits-" + boundary), mib = 1024 * 1024;
    const sizes = boundary === "single" ? [16 * mib] : boundary === "exact" ? [15 * mib, 15 * mib, 10 * mib, 10 * mib]
        : boundary === "unselected" ? [mib, 16 * mib] : boundary === "unknown" ? [undefined] : [13 * mib, 13 * mib, 13 * mib, 13 * mib];
    const refs = round94References(f, sizes), rejected = ["total", "single"].includes(boundary);
    if (boundary === "unselected") f.h.nodesRef.current[1].metadata.composerContent = `a cat @[node:${refs[0].id}]`;
    try {
        await f.invoke();
        expect(f.posts).toHaveLength(rejected ? 0 : 2);
        expect(f.h.requests.current.size).toBe(0); expect(f.h.locks.current.size).toBe(0);
        if (rejected) {
            expect(f.h.warnings.some((warning) => warning.includes(boundary === "single" ? "单张" : "总大小"))).toBe(true);
            f.h.env.connectionsRef.current = boundary === "single" ? [] : f.h.env.connectionsRef.current.slice(0, 3);
            await f.invoke();
        }
        expect(f.posts.filter((p) => p.credential === "c-image")).toHaveLength(1);
        expect(f.posts.filter((p) => p.credential === "c-audio")).toHaveLength(1);
        const saved = await round68SavedNodes(f.h, `r94-limits-${protocol}-${boundary}`);
        expect(saved.find((n) => n.id === "config")?.metadata.status).not.toBe("loading");
    } finally { f.cleanup(); }
});

for (const kind of ["image", "video", "text"] as const) test(`94-P1-2 ${kind}真实参考404收尾父状态，保存恢复后修正输入整组各一次`, async () => {
    const h = round63Canvas("r94-read-" + kind), group = { id: "g", type: CanvasNodeType.Group, metadata: {} } as any;
    const source = h.configNode(kind, { groupId: "g" }), sibling = { ...h.configNode("audio", { groupId: "g" }), id: "sibling" }, ref = h.referenceNode("image:r94-bad-" + kind);
    h.nodesRef.current = [group, source, sibling, ref];
    h.env.connectionsRef.current = [{ id: "ref", fromNodeId: ref.id, toNodeId: source.id }];
    h.env.referenceImagesError = referenceImagesError; h.missing.add(ref.id);
    try {
        await h.api.handleGenerateNode(source.id, kind, "original");
        expect(h.nodesRef.current.find((n) => n.id === source.id)?.metadata).toMatchObject({ status: "error", errorDetails: expect.any(String) });
        expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
        expect(h.posted).toHaveLength(0); expect(h.textRequests).toHaveLength(0);
        h.nodesRef.current = resetInterruptedGeneration(await round68SavedNodes(h, `r94-read-${kind}`) as any) as any;
        h.missing.clear(); await h.api.runGroup(h.nodesRef.current.find((n) => n.id === "g")!);
        expect(h.posted.filter((p) => p.kind === "audio")).toHaveLength(1);
        if (kind === "text") expect(h.textRequests).toHaveLength(1);
        else expect(h.posted.filter((p) => p.kind === kind)).toHaveLength(1);
        expect(h.nodesRef.current.find((n) => n.id === source.id)?.metadata.status).not.toBe("loading");
    } finally { h.cleanup(); }
});

for (const protocol of ["openai", "gemini", "grok"]) test(`94-P1-2 ${protocol}单节点超限收尾，修正后组内图片音频各一次`, async () => {
    const f = round88Entry(protocol, "group", "single-oversize"); round94References(f, [16 * 1024 * 1024]);
    try {
        await f.h.api.handleGenerateNode("config", "image", f.prompt);
        expect(f.posts).toHaveLength(0);
        expect(f.h.nodesRef.current.find((n) => n.id === "config")?.metadata.status).toBe("error");
        expect(f.h.requests.current.size).toBe(0); expect(f.h.locks.current.size).toBe(0);
        f.h.env.connectionsRef.current = []; await f.invoke();
        expect(f.posts.filter((p) => p.credential === "c-image")).toHaveLength(1);
        expect(f.posts.filter((p) => p.credential === "c-audio")).toHaveLength(1);
    } finally { f.cleanup(); }
});

for (const kind of ["image", "video", "audio", "text"] as const) for (const stale of [false, true]) test(`94-P1-2 ${kind}/旧回执=${stale}准备早退恢复空闲，旧finally不覆盖新操作`, async () => {
    const h = round63Canvas(`r94-early-${kind}-${stale}`), node = h.configNode(kind), gate = Promise.withResolvers<void>(), next = Promise.withResolvers<void>(); let entered = 0, newer: Promise<void> | undefined;
    h.nodesRef.current = [node];
    h.env.hydrateNodeGenerationContext = async (context: any) => {
        if (++entered === 1) { await gate.promise; return { ...context, prompt: "", referenceImages: [] }; }
        await next.promise; return hydrateNodeGenerationContext(context);
    };
    try {
        const running = h.api.handleGenerateNode(node.id, kind, "original"); await waitFor(() => entered === 1);
        if (stale) {
            await h.api.confirmStopGeneration(node.id);
            newer = h.api.handleGenerateNode(node.id, kind, "new input"); await waitFor(() => entered === 2);
        }
        const operationId = h.nodesRef.current[0].metadata.generationOperationId;
        gate.resolve(); await running;
        expect(h.nodesRef.current[0].metadata.status).toBe(stale ? "loading" : "idle");
        expect(h.nodesRef.current[0].metadata.generationOperationId).toBe(operationId);
        expect(h.posted).toHaveLength(0); expect(h.textRequests).toHaveLength(0);
        if (stale) {
            expect(h.requests.current.has(node.id)).toBe(true); expect(h.locks.current.has(node.id)).toBe(true);
            await h.api.handleGenerateNode(node.id, kind, "duplicate"); expect(entered).toBe(2);
            const saved = await round68SavedNodes(h, `r94-late-${kind}`);
            expect(saved[0].metadata).toMatchObject({ status: "loading", generationOperationId: operationId, generationPreparationPending: true });
            next.resolve(); await newer;
            expect(kind === "text" ? h.textRequests.length : h.posted.length).toBe(1);
        }
        expect(h.requests.current.size).toBe(0); expect(h.locks.current.size).toBe(0);
    } finally { gate.resolve(); next.resolve(); await newer; h.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const grouped of [false, true]) test(`94/93-P1-1 ${protocol}/组=${grouped}准备中保存刷新为空闲，旧悬浮重试零提交而主面板确认可生成`, async () => {
    const f = round88Entry(protocol, grouped ? "group" : "canvas-main", "refresh-preparation"), panel = round88Panel(f), base = globalThis.fetch, gate = Promise.withResolvers<void>();
    let entered = false, block = false;
    globalThis.fetch = (async (url, options) => { if (block && String(url).includes("/candidates")) { entered = true; await gate.promise; } return base(url, options); }) as typeof fetch;
    let running: Promise<void> | undefined;
    try {
        f.state.rejectFirst = true; panel.render(); await round71Wait(() => panel.render().estimate !== null); await f.invoke();
        const parent = () => f.h.nodesRef.current.find((n) => n.id === "config")!;
        expect(parent().metadata.status).toBe("error"); const previousPosts = f.posts.length;
        f.state.rejectFirst = false; block = true;
        running = f.h.api.handleGenerateNode("config", "image", f.prompt); await waitFor(() => entered);
        const saved = await round68SavedNodes(f.h, `r94-refresh-${protocol}-${grouped}`);
        expect(saved.find((n) => n.id === "config")?.metadata.generationPreparationPending).toBe(true);
        f.h.env.canvasUnmountedRef.current = true; f.h.env.setNodes = () => {};
        gate.resolve(); await running; expect(f.posts).toHaveLength(previousPosts);
        const modelState = useUserModelStore.getState(), restored = round63Canvas(`r94-new-${protocol}-${grouped}`), restoredFetch = globalThis.fetch;
        useUserModelStore.setState(modelState);
        globalThis.fetch = ((url, options) => String(url).includes("/candidates") || String(url).includes("/generation/estimate") ? base(url, options) : restoredFetch(url, options)) as typeof fetch;
        try {
            Object.assign(restored.config, f.h.config); Object.assign(restored.env, { requestImageJob, isNonRetryableGenerationError });
            restored.nodesRef.current = resetInterruptedGeneration(saved as any) as any;
            round68Resume(restored); block = false;
            expect(restored.nodesRef.current.find((n) => n.id === "config")?.metadata.status).toBe("idle");
            panel.focus(); await round71Wait(() => panel.render().estimate?.points === 5);
            await restored.api.handleRetryNode(restored.nodesRef.current.find((n) => n.id === "config")!);
            expect(restored.posted).toHaveLength(0);
            await restored.api.handleGenerateNode("config", "image", f.prompt);
            expect(restored.posted.filter((p) => p.kind === "image")).toHaveLength(1);
        } finally { restored.cleanup(); }
    } finally { gate.resolve(); await running; globalThis.fetch = base; panel.cleanup(); f.cleanup(); }
});

test("94准备恢复不清除已建结果的正常失败重试、已受理任务或提交待确认", () => {
    const nodes = [
        { id: "preparing", type: CanvasNodeType.Config, metadata: { status: "loading", generationPreparationPending: true } },
        { id: "failed", type: CanvasNodeType.Config, metadata: { status: "error", errorDetails: "real failure" } },
        { id: "accepted", type: CanvasNodeType.Image, metadata: { status: "loading", generationTask: { id: "job" } } },
        { id: "unknown", type: CanvasNodeType.Image, metadata: { status: "loading", generationSubmissionPending: true } },
        { id: "text", type: CanvasNodeType.Config, metadata: { status: "loading" } },
    ] as any;
    const restored = resetInterruptedGeneration(nodes);
    expect(restored[0].metadata?.status).toBe("idle");
    expect(restored.slice(1, 4)).toEqual(nodes.slice(1, 4));
    expect(restored[4].metadata?.status).toBe("error");
});

function round92Panorama(f: ReturnType<typeof round88Entry>) {
    const plugin = fs.readFileSync(new URL("../../plugins/canvas/panorama/src/index.tsx", import.meta.url), "utf8");
    const prefix = vm.runInNewContext(plugin.match(/const PANORAMA_SYSTEM_PROMPT\s*=[\s\S]*?;/)![0] + "\n;PANORAMA_SYSTEM_PROMPT;") as string;
    const type = "panorama:viewer", owner = "round92-panorama";
    registerNodeDefinitions([{ type, title: "全景", defaultSize: { width: 480, height: 300 }, defaultMetadata: {}, useBuiltinPanel: { mode: "image", promptPrefix: prefix, writeBackToSelf: true } }] as any, owner);
    f.h.env.getNodeDefinition = getNodeDefinition;
    f.h.env.buildImageGenerationMetadata = buildImageGenerationMetadata;
    f.h.env.resolveMetadataReferences = resolveMetadataReferences;
    f.h.nodesRef.current = f.h.nodesRef.current.map((n) => n.id === "config" ? { ...n, type, metadata: { ...n.metadata, prompt: f.prompt, composerContent: undefined } } as any : n);
    const node = () => f.h.nodesRef.current.find((n) => n.id === "config")!;
    const estimatePrompt = () => buildNodeGenerationContext("config", f.h.nodesRef.current, (f.h.env.connectionsRef as any).current, canvasNodePrompt(node())).prompt.trim();
    // Capture the actual panel expression, rather than manufacturing a prefixed quote in the test.
    const panelSource = fs.readFileSync(new URL("../src/components/canvas/canvas-node-prompt-panel.tsx", import.meta.url), "utf8");
    const panelPrompt = () => runInSandbox<Function>(sliceBetween(panelSource, "    const estimatePrompt =", "    const mjEstimate ="), {
        isMidjourneyIIImage: true, buildNodeGenerationContext, node: node(), nodes: f.h.nodesRef.current, connections: (f.h.env.connectionsRef as any).current,
        prompt: canvasNodePrompt(node()), useMemo: (fn: Function) => fn(),
    }, "() => estimatePrompt")();
    return { prefix, type, node, estimatePrompt, panelPrompt, cleanup: () => unregisterPluginNodes(owner) };
}

function round92PostedPrompt(post: any): string {
    return post.body.prompt || post.body.contents?.[0]?.parts?.find((p: any) => p.text)?.text || "";
}

for (const protocol of ["openai", "gemini", "grok", "midjourney_ii", "midjourney_native"]) for (const references of [false, true]) test(`92-P1-2 ${protocol}/参考=${references}全景悬浮重试保留类型、最终输入与付款，前缀仅一次并保存读回`, async () => {
    const f = round88Entry(protocol, "canvas-main", "panorama-retry-" + references), panorama = round92Panorama(f), base = globalThis.fetch;
    const mj = protocol.startsWith("midjourney"), panel = round88Panel(f);
    let reject = !mj; const attempts: Array<{ url: string; body: any }> = [];
    globalThis.fetch = (async (url, options) => {
        const address = new URL(String(url), "http://test");
        if (address.pathname === "/go-api/generation/jobs" && options?.method === "POST") {
            attempts.push({ url: address.searchParams.get("url")!, body: options.body instanceof FormData ? Object.fromEntries(options.body.entries()) : JSON.parse(String(options.body)) });
            if (reject) return Response.json({ code: 402, msg: "insufficient credits" }, { status: 402 });
        }
        return base(url, options);
    }) as typeof fetch;
    try {
        if (references) { f.h.nodesRef.current.push(f.h.referenceNode("image:r92-original")); (f.h.env.connectionsRef as any).current = [{ id: "ref", fromNodeId: "image:r92-original", toNodeId: "config" }]; }
        expect(panorama.panelPrompt()).toBe(panorama.estimatePrompt());
        if (mj) { panel.render(panorama.panelPrompt()); await round71Wait(() => panel.render(panorama.panelPrompt()).estimate !== null); f.state.rejectFirst = true; }
        await f.h.api.handleGenerateNode("config", "image", f.prompt);
        expect(panorama.node().type).toBe(panorama.type); expect(panorama.node().metadata.status).toBe("error");
        const expectedPrompt = panorama.node().metadata.generationPrompt;
        expect(expectedPrompt).toBe(panorama.prefix + f.prompt); expect(expectedPrompt?.split(panorama.prefix)).toHaveLength(2);
        if (mj) expect(panorama.node().metadata.midjourneyQuote?.input.prompt).toBe(expectedPrompt);
        reject = false; f.state.rejectFirst = false;
        f.h.nodesRef.current = await round68SavedNodes(f.h, `r92-plugin-${protocol}-${references}`) as any;
        // Change the live source; retry must use persisted references and scene rather than today's connections.
        (f.h.env.connectionsRef as any).current = []; f.h.nodesRef.current = f.h.nodesRef.current.filter((n) => n.id !== "image:r92-original");
        await f.h.api.handleRetryNode(panorama.node());
        expect(attempts).toHaveLength(2); expect(round92PostedPrompt(attempts[0]).endsWith(expectedPrompt!)).toBe(true); expect(round92PostedPrompt(attempts[1]).endsWith(expectedPrompt!)).toBe(true);
        expect(round92PostedPrompt(attempts[1]).split(panorama.prefix)).toHaveLength(2);
        expect(attempts[1].body).toEqual(attempts[0].body);
        expect(panorama.node().type).toBe(panorama.type); expect(panorama.node().metadata.status).toBe("success"); expect(panorama.node().metadata.prompt).toBe(f.prompt);
        if (mj) expect(f.posts.at(-1)).toEqual({ credential: "c-backup", confirmation: { byok: true, points: 0 } });
        const saved = await round68SavedNodes(f.h, `r92-plugin-success-${protocol}-${references}`);
        expect(saved.find((n: any) => n.id === "config")).toMatchObject({ type: panorama.type, metadata: { storageKey: expect.any(String), generationPrompt: expectedPrompt } });
    } finally { globalThis.fetch = base; panel.cleanup(); panorama.cleanup(); f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const scenario of ["ready", "503", "missing", "changed"]) test(`92-P1-3 ${protocol}/${scenario}全景面板与组预检共用最终提示词，询价失败或待确认整组零任务`, async () => {
    const f = round88Entry(protocol, "group", "panorama-group-" + scenario), panorama = round92Panorama(f), panel = round88Panel(f), base = globalThis.fetch;
    const estimates: string[] = []; let fail = false;
    globalThis.fetch = (async (url, options) => {
        if (String(url) === "/go-api/generation/estimate") { estimates.push(JSON.parse(String(options?.body)).prompt); if (fail) return Response.json({ code: 503, msg: "estimate unavailable" }, { status: 503 }); }
        return base(url, options);
    }) as typeof fetch;
    try {
        expect(panorama.panelPrompt()).toBe(panorama.prefix + f.prompt);
        if (scenario !== "missing") { panel.render(panorama.panelPrompt()); await round71Wait(() => panel.render(panorama.panelPrompt()).estimate !== null); }
        if (scenario === "changed") f.h.nodesRef.current = f.h.nodesRef.current.map((n) => n.id === "config" ? { ...n, metadata: { ...n.metadata, prompt: "a dog --hd" } } : n);
        fail = scenario === "503"; estimates.length = 0;
        await f.h.api.runGroup(f.h.nodesRef.current.find((n) => n.type === CanvasNodeType.Group)!);
        expect(estimates).toEqual([panorama.estimatePrompt()]);
        expect(f.posts).toHaveLength(scenario === "ready" ? 2 : 0);
        if (scenario !== "ready") { fail = false; panel.render(panorama.panelPrompt()); await round71Wait(() => panel.render(panorama.panelPrompt()).estimate !== null); estimates.length = 0; await f.h.api.runGroup(f.h.nodesRef.current.find((n) => n.type === CanvasNodeType.Group)!); }
        expect(estimates).toEqual([panorama.estimatePrompt()]);
        expect(f.posts.filter((p) => p.credential === "c-audio")).toHaveLength(1); expect(f.posts.filter((p) => p.credential === "c-image")).toHaveLength(1);
        expect(panorama.node().type).toBe(panorama.type); expect(panorama.node().metadata.status).toBe("success");
        expect(f.h.requests.current.size).toBe(0); expect(f.h.locks.current.size).toBe(0);
    } finally { globalThis.fetch = base; panel.cleanup(); panorama.cleanup(); f.cleanup(); }
});

for (const protocol of ["openai", "gemini", "grok"]) for (const grouped of [false, true]) test(`92-P2-1 ${protocol}/组=${grouped}全景纯参考可生成，无输入早退释放锁，补写场景不用刷新`, async () => {
    const f = round88Entry(protocol, grouped ? "group" : "canvas-main", "panorama-empty-" + grouped), panorama = round92Panorama(f);
    try {
        f.h.nodesRef.current = f.h.nodesRef.current.map((n) => n.id === "config" ? { ...n, metadata: { ...n.metadata, prompt: "" } } : n);
        // The direct entry must reject truly empty input without leaking its lock.
        await f.h.api.handleGenerateNode("config", "image", ""); expect(f.posts).toHaveLength(0); expect(f.h.locks.current.size).toBe(0); expect(f.h.requests.current.size).toBe(0);
        f.h.nodesRef.current.push(f.h.referenceNode("panorama-ref")); (f.h.env.connectionsRef as any).current = [{ id: "r", fromNodeId: "panorama-ref", toNodeId: "config" }];
        const expected = panorama.panelPrompt(); expect(expected).toBe(panorama.prefix.trim());
        if (grouped) await f.h.api.runGroup(f.h.nodesRef.current.find((n) => n.type === CanvasNodeType.Group)!);
        else await f.h.api.handleGenerateNode("config", "image", "");
        expect(f.h.posted.filter((p) => p.kind === "image")).toHaveLength(1); expect(panorama.node().metadata.status).toBe("success"); expect(panorama.node().type).toBe(panorama.type);
        expect(f.h.locks.current.size).toBe(0); expect(f.h.requests.current.size).toBe(0);
        await f.h.api.handleGenerateNode("config", "image", "a beach");
        expect(f.h.posted.filter((p) => p.kind === "image")).toHaveLength(2); expect(panorama.node().metadata.generationPrompt).toBe(panorama.prefix + "a beach");
    } finally { panorama.cleanup(); f.cleanup(); }
});

for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const grouped of [false, true]) test(`92-P1-3/P2-1 ${protocol}/组=${grouped}全景纯参考与上游文字使用同一份完整输入，实际图片和语音各一次`, async () => {
    const f = round88Entry(protocol, grouped ? "group" : "canvas-main", "panorama-inputs-" + grouped), panorama = round92Panorama(f), panel = round88Panel(f), base = globalThis.fetch;
    const queried: string[] = [], posted: string[] = [];
    globalThis.fetch = (async (url, options) => {
        const address = new URL(String(url), "http://test");
        if (address.pathname === "/go-api/generation/estimate") queried.push(JSON.parse(String(options?.body)).prompt);
        if (address.pathname === "/go-api/generation/jobs" && options?.method === "POST" && address.searchParams.get("kind") === "image") posted.push(JSON.parse(String(options.body)).prompt);
        return base(url, options);
    }) as typeof fetch;
    try {
        f.h.nodesRef.current = f.h.nodesRef.current.map((n) => n.id === "config" ? { ...n, metadata: { ...n.metadata, prompt: "" } } : n);
        f.h.nodesRef.current.push(f.h.referenceNode("image:r92-input")); (f.h.env.connectionsRef as any).current = [{ id: "ref", fromNodeId: "image:r92-input", toNodeId: "config" }];
        panel.render(panorama.panelPrompt()); await round71Wait(() => panel.render(panorama.panelPrompt()).estimate !== null); queried.length = 0;
        if (grouped) await f.h.api.runGroup(f.h.nodesRef.current.find((n) => n.type === CanvasNodeType.Group)!);
        else await f.h.api.handleGenerateNode("config", "image", "");
        expect(queried).toEqual([panorama.prefix.trim()]); expect(posted).toHaveLength(1); expect(posted[0].endsWith(panorama.prefix.trim())).toBe(true);
        expect(f.posts.filter((p) => p.credential === "c-audio")).toHaveLength(grouped ? 1 : 0);
        // Connect text as well: it must enter panel, preflight and final request exactly once, not masquerade as an image reference.
        f.h.nodesRef.current.push({ id: "words", type: CanvasNodeType.Text, metadata: { content: "r92 upstream scene" } } as any);
        (f.h.env.connectionsRef as any).current.push({ id: "text", fromNodeId: "words", toNodeId: "config" });
        const expected = panorama.panelPrompt(); expect(expected).toContain("r92 upstream scene");
        panel.render(expected); await round71Wait(() => panel.render(expected).estimate !== null); queried.length = 0;
        await f.h.api.handleGenerateNode("config", "image", "");
        expect(queried).toEqual([expected]); expect(posted).toHaveLength(2); expect(posted[1].endsWith(expected)).toBe(true);
        expect(posted[1].split(panorama.prefix)).toHaveLength(2); expect(posted[1].split("r92 upstream scene")).toHaveLength(2);
        expect(f.h.requests.current.size).toBe(0); expect(f.h.locks.current.size).toBe(0);
    } finally { globalThis.fetch = base; panel.cleanup(); panorama.cleanup(); f.cleanup(); }
});

function round106ReceiptEvents() {
    const base = globalThis.fetch, originalInstance = localforage.createInstance, originalUser = useUserStore.getState().user;
    const originalWindow = Object.getOwnPropertyDescriptor(globalThis, "window"), browser = new EventTarget(), data = new Map<string, any>();
    const userId = "r106-receipt-events", page = fs.readFileSync(CREATE_PAGE, "utf8").replace(/\r\n/g, "\n");
    localforage.createInstance = (() => ({
        getItem: async (key: string) => structuredClone(data.get(key)),
        setItem: async (key: string, value: any) => { data.set(key, structuredClone(value)); },
        removeItem: async (key: string) => { data.delete(key); },
        iterate: async (fn: Function) => { for (const [key, value] of [...data]) fn(structuredClone(value), key); },
    })) as any;
    Object.defineProperty(globalThis, "window", { configurable: true, value: browser });
    useUserStore.setState({ user: { ...originalUser, id: userId } as any });
    return { browser, data, userId, page, cleanup: () => {
        globalThis.fetch = base; localforage.createInstance = originalInstance; useUserStore.setState({ user: originalUser });
        if (originalWindow) Object.defineProperty(globalThis, "window", originalWindow); else Reflect.deleteProperty(globalThis, "window");
    } };
}

for (const event of ["online", "fcwx:generation-rejected"]) for (const explicitFalse of [false, true])
test(`106-P1-1 事件隔离/${event}/interrupted=${explicitFalse ? "false" : "缺省"}真实429不终止备用，仅应用中断回执`, async () => {
    const f = round106ReceiptEvents(), submitId = "r106-fallback", taskCreatedAt = 200, settled: string[] = [], saves: string[] = [];
    const logsRef: { current: any[] } = { current: [{ id: "A", config: {}, items: [], videos: [
        { id: "entry", status: "pending", submissionPhase: "submitting", taskCreatedAt, meta: { submitId } },
        { id: "sibling", status: "pending", submissionPhase: "submitting", taskCreatedAt, meta: { submitId: "unrelated" } },
    ] }] };
    let cleanup = () => {}, reads = 0, posts = 0;
    const env: any = { userId: f.userId, useUserStore, logsRef, window: f.browser, logsLoaded: true, submissionReceipts: new Map(),
        setLogState: (logs: any[]) => { logsRef.current = logs; }, finalizeImageLog,
        listRejectedGenerations: async (id: string) => { reads++; return listRejectedGenerations(id); },
        settlePendingSubmission: (id: string) => { settled.push(id); }, persistLog: (id: string) => { saves.push(id); },
        patchItem: () => { throw new Error("unexpected image mutation"); }, putMedia: () => { throw new Error("unexpected handoff"); },
        useEffect: (effect: () => () => void) => { cleanup = effect(); },
    };
    globalThis.fetch = (async (url, options) => {
        expect(new URL(String(url), "http://test").pathname).toBe("/go-api/generation/jobs"); expect(options?.method).toBe("POST"); posts++;
        return Response.json({ code: 1, msg: "too many requests" }, { status: 429 });
    }) as typeof fetch;
    try {
        await expect(runGenerationJob({ kind: "video", model: "fallback-A", url: "https://example.test/video", body: { prompt: "original" },
            submitId, logId: "A", itemId: "entry", taskCreatedAt })).rejects.toMatchObject({ kind: "rejected", status: 429 });
        expect(posts).toBe(1);
        const [key, receipt] = [...f.data.entries()].find(([key]) => key.startsWith("rejected:"))!;
        expect(receipt.error).toBe("too many requests"); expect(receipt.interrupted).toBeUndefined();
        if (explicitFalse) f.data.set(key, { ...receipt, interrupted: false });
        runInSandbox(sliceBetween(f.page, "    useEffect(() => {\n        const onImageLogUpdated", "    const repairingRef ="), env, "undefined");
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(reads).toBe(1);
        f.browser.dispatchEvent(new Event(event)); await new Promise((resolve) => setTimeout(resolve, 0));
        expect(reads).toBe(2); expect(logsRef.current[0].videos[0]).toMatchObject({ status: "pending", submissionPhase: "submitting", taskCreatedAt, meta: { submitId } });
        expect(settled).toEqual([]); expect(saves).toEqual([]); expect(f.data.has(key)).toBe(true);
        f.data.set(key, { ...receipt, interrupted: true, error: "生成准备已中断" });
        f.browser.dispatchEvent(new Event(event)); await new Promise((resolve) => setTimeout(resolve, 0));
        expect(reads).toBe(3); expect(logsRef.current[0].videos[0]).toMatchObject({ status: "failed", error: "生成准备已中断", meta: { submitId } });
        expect(logsRef.current[0].videos[0].submissionPhase).toBeUndefined();
        expect(logsRef.current[0].videos[1]).toMatchObject({ status: "pending", submissionPhase: "submitting", meta: { submitId: "unrelated" } });
        expect(settled).toEqual([submitId]); expect(saves).toEqual(["A"]); expect(posts).toBe(1); expect(f.data.has(key)).toBe(true);
        cleanup(); const before = reads;
        f.browser.dispatchEvent(new Event(event)); await new Promise((resolve) => setTimeout(resolve, 0)); expect(reads).toBe(before);
    } finally { cleanup(); f.cleanup(); }
});

for (const kind of ["image", "video"] as const) for (const snapshot of ["preparing", "old-version"])
test(`106-P1-1 延迟ack/${kind}/${snapshot}只确认实际保存的同版本无阶段failed快照`, async () => {
    const f = round106ReceiptEvents(), submitId = "r106-same-submit", field = kind === "image" ? "items" : "videos", meta = kind === "image" ? "requestMeta" : "meta";
    const gate = Promise.withResolvers<void>(), patches: any[] = [], acks: unknown[][] = [];
    const makeLog = (status: string, taskCreatedAt: number, submissionPhase?: string) => ({ id: "A", config: {}, items: [],
        [field]: [{ id: "entry", status, taskCreatedAt, ...(submissionPhase ? { submissionPhase } : {}), [meta]: { submitId } }],
    });
    let saved = makeLog(snapshot === "preparing" ? kind === "image" ? "creating" : "pending" : "failed", snapshot === "preparing" ? 200 : 100, snapshot === "preparing" ? "preparing" : undefined);
    const logsRef = { current: [structuredClone(saved)] }, store = createUserLogStore<GenerationLog>("image");
    const env: any = { userId: f.userId, logsRef, logStore: store, compactImageLogTraces, listRejectedGenerations,
        acknowledgeRejectedGeneration: async (...args: [string, string, number?]) => { acks.push(args); await acknowledgeRejectedGeneration(...args); },
    };
    globalThis.fetch = (async (url, options) => {
        expect(String(url)).toBe("/go-api/user/logs/image");
        if (options?.method === "PATCH") {
            const patch = JSON.parse(String(options.body)); patches.push(patch);
            if (patches.length === 1) await gate.promise;
            saved = structuredClone(patch.log);
        } else expect(options?.method).toBe("GET");
        return Response.json({ code: 0, data: { logs: [saved] } });
    }) as typeof fetch;
    let saving: Promise<void> | undefined;
    try {
        await store.iterate(() => {});
        const persist = runInSandbox<(id: string) => Promise<void>>(sliceBetween(f.page, "    const persistLogNow = useCallback(", "    // 普通进度更新仍可后台写"), env, "persistLogNow");
        saving = persist("A"); await waitFor(() => patches.length === 1);
        const { saveRejectedGeneration } = await import("../src/lib/generation-pending-store");
        await saveRejectedGeneration({ kind, submitId, logId: "A", itemId: "entry", taskCreatedAt: 200, model: "fixture", url: "https://example.test" }, "生成准备已中断", f.userId, true);
        logsRef.current = [makeLog("failed", 200)];
        expect(acks).toEqual([]); expect(await listRejectedGenerations(f.userId)).toHaveLength(1);
        gate.resolve(); await saving;
        expect(saved[field][0]).toMatchObject(snapshot === "preparing" ? { taskCreatedAt: 200, submissionPhase: "preparing" } : { status: "failed", taskCreatedAt: 100 });
        expect(acks).toEqual([]); expect(await listRejectedGenerations(f.userId)).toHaveLength(1);
        logsRef.current = [makeLog("failed", 200, "submitting")]; await persist("A");
        expect(saved[field][0].submissionPhase).toBe("submitting"); expect(acks).toEqual([]); expect(await listRejectedGenerations(f.userId)).toHaveLength(1);
        logsRef.current = [makeLog("failed", 200)]; await persist("A");
        expect(patches).toHaveLength(3); expect(saved[field][0]).toMatchObject({ status: "failed", taskCreatedAt: 200, [meta]: { submitId } });
        expect(saved[field][0].submissionPhase).toBeUndefined(); expect(acks).toEqual([[f.userId, submitId, 200]]);
        expect(await listRejectedGenerations(f.userId)).toEqual([]);
    } finally { gate.resolve(); await saving?.catch(() => {}); f.cleanup(); }
});

type Round107Entry = { logId: string; kind: "image" | MediaKind; mismatch?: "old-version" | "bound" | "deleted" };

async function round107ReceiptBatch(entries: Round107Entry[]) {
    const f = round106ReceiptEvents(), store = createUserLogStore<GenerationLog>("image"), patches: any[] = [], removed: string[] = [], settled: string[] = [];
    const pending = await import("../src/lib/generation-pending-store"), receipts: any[] = [], adapter = localforage.createInstance;
    localforage.createInstance = ((options: any) => {
        const disk: any = adapter(options);
        return { ...disk, removeItem: async (key: string) => { removed.push(key); return disk.removeItem(key); } };
    }) as any;
    const logs = new Map<string, any>();
    for (const [index, entry] of entries.entries()) {
        const { logId, kind, mismatch } = entry, field = kind === "image" ? "items" : mediaFields[kind], meta = kind === "image" ? "requestMeta" : "meta";
        const submitId = `r107-${logId}-${index}`, taskCreatedAt = 200 + index;
        const log = logs.get(logId) || { id: logId, createdAt: 1, prompt: "batch recovery", config: {}, items: [], videos: [], audios: [], files: [] };
        if (mismatch !== "deleted") log[field].push({ id: `entry-${index}`, status: kind === "image" ? "creating" : "pending", submissionPhase: "submitting",
            taskCreatedAt: mismatch === "old-version" ? taskCreatedAt + 1000 : taskCreatedAt, ...(mismatch === "bound" ? { jobId: `bound-${index}` } : {}), [meta]: { submitId } });
        logs.set(logId, log);
        const input = { kind, submitId, logId, itemId: `entry-${index}`, taskCreatedAt, model: "fixture", url: "https://example.test/generate", body: { prompt: "batch recovery" } };
        await pending.savePendingGeneration(input, f.userId);
        await pending.saveRejectedGeneration(input, "生成准备已中断", f.userId, true);
        receipts.push((await listRejectedGenerations(f.userId)).find((receipt) => receipt.submitId === submitId)!);
    }
    const unrelated = "r107-unresolved", first = logs.values().next().value!;
    first.audios.push({ id: "unresolved", status: "pending", submissionPhase: "submitting", taskCreatedAt: 9999, meta: { submitId: unrelated } });
    await pending.savePendingGeneration({ kind: "audio", submitId: unrelated, logId: first.id, itemId: "unresolved", taskCreatedAt: 9999, model: "fixture", url: "https://example.test/audio" }, f.userId);
    const logsRef = { current: [...logs.values()] }, saved = new Map(logsRef.current.map((log) => [log.id, structuredClone(log)]));
    let failure = "", pendingIds = [...receipts.map((receipt) => receipt.submitId), unrelated];
    const env: any = { userId: f.userId, useUserStore, logsRef, logStore: store, compactImageLogTraces, listRejectedGenerations, acknowledgeRejectedGeneration, removePendingGeneration,
        finalizeImageLog, setLogState: (next: any[]) => { logsRef.current = next; }, setPendingSubmitIds: (update: (ids: string[]) => string[]) => {
            const next = update(pendingIds); settled.push(...pendingIds.filter((id) => !next.includes(id))); pendingIds = next;
        },
    };
    globalThis.fetch = (async (url, options) => {
        expect(String(url)).toBe("/go-api/user/logs/image");
        if (options?.method === "PATCH") {
            const patch = JSON.parse(String(options.body)); patches.push(patch);
            if (failure === "offline") throw new TypeError("network offline");
            if (failure) return Response.json({ code: 1, msg: "batch save failed" }, { status: failure === "503" ? 503 : 200 });
            saved.set(patch.log.id, structuredClone(patch.log));
        } else {
            expect(options?.method).toBe("GET");
            if (failure === "offline") throw new TypeError("network offline");
        }
        return Response.json({ code: 0, data: { logs: [...saved.values()] } });
    }) as typeof fetch;
    const drain = async () => { await store.iterate(() => {}).catch(() => {}); await new Promise((resolve) => setTimeout(resolve, 0)); };
    try {
        await store.iterate(() => {});
        const source = process.env.FCWX_ROUND107_PAGE ? fs.readFileSync(process.env.FCWX_ROUND107_PAGE, "utf8").replace(/\r\n/g, "\n") : f.page;
        const api = runInSandbox<{ applyLogRejections: (logs: any[], receipts: any[]) => void }>(
            sliceBetween(source, "    const persistLogNow = useCallback(", "    const beginImagePreparation ="), env, "{ applyLogRejections }");
        return { ...f, env, receipts, patches, removed, settled, logsRef, saved, drain, pendingIds: () => pendingIds,
            fail: (value: string) => { failure = value; }, apply: () => api.applyLogRejections(logsRef.current, receipts),
            cleanup: async () => { await drain(); f.cleanup(); },
        };
    } catch (error) { f.cleanup(); throw error; }
}

function round107AssertBatch(h: Awaited<ReturnType<typeof round107ReceiptBatch>>) {
    expect(h.pendingIds()).toContain("r107-unresolved"); expect(h.settled).not.toContain("r107-unresolved");
    expect(h.data.has("r107-unresolved")).toBe(true); expect(hasUnresolvedSubmissions(h.logsRef.current)).toBe(true);
    const first = h.logsRef.current[0];
    expect(first.audios.find((item: any) => item.id === "unresolved")).toMatchObject({ status: "pending", submissionPhase: "submitting", meta: { submitId: "r107-unresolved" } });
}

for (const count of [1, 10, 20]) test(`107-P3-1 同会话/${count}项真实回执逐条settle且实际PATCH仅一份`, async () => {
    const h = await round107ReceiptBatch(Array.from({ length: count }, () => ({ logId: "A", kind: "image" as const })));
    try {
        h.apply(); await h.drain();
        expect(h.patches).toHaveLength(1); expect(h.patches[0].log.id).toBe("A"); expect(h.patches[0].base.items).toHaveLength(count);
        expect(h.patches[0].log.items).toHaveLength(count);
        expect(h.settled).toEqual(h.receipts.map((receipt) => receipt.submitId));
        for (const item of h.saved.get("A").items) { expect(item.status).toBe("failed"); expect(item.submissionPhase).toBeUndefined(); }
        expect(await listRejectedGenerations(h.userId)).toEqual([]);
        expect(h.removed.filter((key) => key.startsWith("rejected:"))).toHaveLength(count);
        round107AssertBatch(h);
    } finally { await h.cleanup(); }
});

test("107-P3-1 两会话交错回执每会话实际PATCH一份且精确ack全部版本", async () => {
    const h = await round107ReceiptBatch(Array.from({ length: 10 }, (_, index) => ({ logId: index % 2 ? "B" : "A", kind: "image" as const })));
    try {
        h.apply(); await h.drain();
        expect(h.patches.map((patch) => patch.log.id).sort()).toEqual(["A", "B"]);
        for (const patch of h.patches) { expect(patch.log.items).toHaveLength(5); expect(patch.base.id).toBe(patch.log.id); }
        expect(h.settled).toEqual(h.receipts.map((receipt) => receipt.submitId)); expect(await listRejectedGenerations(h.userId)).toEqual([]);
        expect(h.removed.filter((key) => key.startsWith("rejected:")).sort()).toEqual(h.receipts.map((r) => `rejected:${h.userId}:${r.submitId}:${r.taskCreatedAt}`).sort());
        round107AssertBatch(h);
    } finally { await h.cleanup(); }
});

for (const failure of ["503", "business", "offline"]) test(`107-P3-1 保存${failure}不ack，下一次显式恢复每会话一次PATCH后精确ack`, async () => {
    const h = await round107ReceiptBatch(Array.from({ length: 10 }, () => ({ logId: "A", kind: "image" as const })));
    try {
        h.fail(failure); h.apply(); await h.drain();
        expect(h.patches).toHaveLength(1); expect(await listRejectedGenerations(h.userId)).toHaveLength(10);
        expect(h.removed.filter((key) => key.startsWith("rejected:"))).toEqual([]); expect(h.env.failedLogSavesRef.current.has("A")).toBe(true);
        expect(h.saved.get("A").items.every((item: any) => item.status === "creating")).toBe(true);
        expect(h.settled).toEqual(h.receipts.map((receipt) => receipt.submitId)); round107AssertBatch(h);
        h.fail(""); await h.drain(); expect(h.patches).toHaveLength(1); expect(await listRejectedGenerations(h.userId)).toHaveLength(10);
        h.apply(); await h.drain();
        expect(h.patches).toHaveLength(2); expect(h.patches.map((patch) => patch.log.id)).toEqual(["A", "A"]);
        expect(h.saved.get("A").items.every((item: any) => item.status === "failed" && !item.submissionPhase)).toBe(true);
        expect(await listRejectedGenerations(h.userId)).toEqual([]); expect(h.env.failedLogSavesRef.current.size).toBe(0);
        expect(h.removed.filter((key) => key.startsWith("rejected:")).sort()).toEqual(h.receipts.map((r) => `rejected:${h.userId}:${r.submitId}:${r.taskCreatedAt}`).sort());
        round107AssertBatch(h);
    } finally { await h.cleanup(); }
});

test("107-P3-1 仅旧版本bound和deleted回执不匹配时零PATCH零ack零settle", async () => {
    const h = await round107ReceiptBatch((["old-version", "bound", "deleted"] as const).map((mismatch) => ({ logId: "A", kind: "image", mismatch })));
    try {
        const original = structuredClone(h.logsRef.current[0].items); h.apply(); await h.drain();
        expect(h.patches).toEqual([]); expect(h.settled).toEqual([]); expect(h.removed).toEqual([]);
        expect(h.logsRef.current[0].items).toEqual(original); expect(await listRejectedGenerations(h.userId)).toHaveLength(3);
        expect(h.pendingIds()).toHaveLength(4); round107AssertBatch(h);
    } finally { await h.cleanup(); }
});

test("107-P3-1 匹配与旧版本bound和deleted混合仅保存匹配会话且不ack不匹配回执", async () => {
    const h = await round107ReceiptBatch([{ logId: "A", kind: "image" }, { logId: "A", kind: "video", mismatch: "old-version" },
        { logId: "B", kind: "audio", mismatch: "bound" }, { logId: "B", kind: "file", mismatch: "deleted" }]);
    try {
        h.apply(); await h.drain();
        expect(h.patches.map((patch) => patch.log.id)).toEqual(["A"]); expect(h.settled).toEqual([h.receipts[0].submitId]);
        expect((await listRejectedGenerations(h.userId)).map((r) => r.submitId)).toEqual(h.receipts.slice(1).map((r) => r.submitId));
        expect(h.removed.filter((key) => key.startsWith("rejected:"))).toEqual([`rejected:${h.userId}:${h.receipts[0].submitId}:${h.receipts[0].taskCreatedAt}`]);
        expect(h.saved.get("A").videos[0].status).toBe("pending"); expect(h.saved.get("B").audios[0].jobId).toBe("bound-2");
        round107AssertBatch(h);
    } finally { await h.cleanup(); }
});

test("107-P3-1 同会话四能力混合二十项共用一次PATCH且每条回执均settle和ack", async () => {
    const kinds = ["image", "video", "audio", "file"] as const;
    const h = await round107ReceiptBatch(Array.from({ length: 20 }, (_, index) => ({ logId: "A", kind: kinds[index % kinds.length] })));
    try {
        h.apply(); await h.drain(); expect(h.patches).toHaveLength(1);
        expect(h.settled).toEqual(h.receipts.map((receipt) => receipt.submitId));
        for (const field of ["items", "videos", "audios", "files"]) expect(h.saved.get("A")[field].filter((item: any) => item.id !== "unresolved").every((item: any) => item.status === "failed" && !item.submissionPhase)).toBe(true);
        expect(await listRejectedGenerations(h.userId)).toEqual([]); expect(h.removed.filter((key) => key.startsWith("rejected:"))).toHaveLength(20);
        round107AssertBatch(h);
    } finally { await h.cleanup(); }
});

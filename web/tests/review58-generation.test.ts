import { captureMidjourneyPricing, matchesMidjourneyQuote } from "../src/services/api/midjourney-estimate";
import { hasNodeGenerationInput } from "../src/components/canvas/canvas-node-generation";
import { expect, test } from "bun:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import axios from "axios";
import * as React from "react";
import { defaultConfig, resolveModelForCapability, resolveModelRequestConfig, useConfigStore, type AiConfig } from "../src/stores/use-config-store";
import { estimateUserModelCost, findUserModel, isUserModelValue, useUserModelStore, userModelsByCapability, type UserModelItem } from "../src/stores/use-user-model-store";
import { loadUserModelProtocol, modelProtocolPendingText, readModelProtocol, resolvePricedGenerationModels, updateUserModelProtocol } from "../src/hooks/use-model-protocol";
import { buildVideoConfig, planVideoCandidates } from "../src/lib/video-config";
import { clampVideoSeconds, videoTier } from "../src/lib/media-size";
import { requestVideoJob, createVideoReferencePreparation } from "../src/services/api/video";
import { referenceImagesError, referenceImageBytes, referenceImageFileError } from "../src/lib/reference-image-limits";
import { createMediaGeneration } from "../src/views/create/media-generation";
import { createSubmitId, hasUnresolvedSubmissions } from "../src/lib/generation-submit";
import { applyNodeConfigPatch } from "../src/lib/canvas/canvas-node-factory";
import { buildGenerationConfig } from "../src/lib/canvas/canvas-generation-helpers";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";
import type { GenerationLog } from "../src/types/image-generation";
import { storageFileUrl } from "../src/services/storage-url";
import { applyRejectedGenerations, matchesRejectedGeneration } from "../src/lib/generation-pending-store";

const read = (p: string) => fs.readFileSync(new URL("../src/" + p, import.meta.url), "utf8").replace(/\r\n/g, "\n");
function between(src: string, from: string, to: string) {
    const a = src.indexOf(from), b = src.indexOf(to, a + from.length);
    if (a < 0 || b < 0) throw new Error("缺少源码标记：" + from);
    return src.slice(a, b);
}
function run<T>(src: string, env: Record<string, any>, expose: string): T {
    env.deletingLogIdsRef ??= { current: new Set() };
    env.modeInputsRef ??= { current: new Map() };
    env.mode ??= "image";
    env.fileKind ??= "ppt";
    env.referenceModeRef ??= { get current() { return env.mode; } };
    env.listRejectedGenerations ??= async () => [];
    env.applyRejectedGenerations ??= applyRejectedGenerations;
    env.matchesRejectedGeneration ??= matchesRejectedGeneration;
    if (src.includes("applyLogRejections(") && !src.includes("const applyLogRejections =")) src = between(read("views/create/index.tsx"), "    const applyLogRejections =", "    const beginImagePreparation =") + src;
    env.mediaKinds ??= ["video", "file", "audio"];
    env.mediaFields ??= { video: "videos", file: "files", audio: "audios" };
    if (src.includes("restoreLogInputs(") && !src.includes("const restoreLogInputs =")) src = between(read("views/create/index.tsx"), "    const restoreLogInputs =", "    /** 点历史记录") + src;
    env.logsLoaded ??= true;
    env.promptsByMode ??= {};
    env.activeLogId ??= null;
    env.logsRef ??= { current: [] };
    env.historyError ??= "";
    env.pendingSubmitIds ??= [];
    env.hasUnresolvedSubmissions ??= hasUnresolvedSubmissions;
    env.hasUnresolvedSubmission ??= false;
    env.imagePreparationRef ??= { current: null };
    env.clearStoredDraft ??= () => {};
    env.clearStoredSession ??= () => {};
    env.ACTIVE_SESSION_KEY ??= "session";
    env.sessionStorage ??= { setItem: () => {} };
    env.hasPendingReferences ??= () => false;
    env.referenceSessionVersionRef ??= { current: 0 };
    env.referencePreparationsRef ??= { current: new Map() };
    env.referenceAppendQueueRef ??= { current: new Map() };
    env.referenceMediaQueuesRef ??= { current: new Map() };
    env.referenceImageSizesRef ??= { current: new WeakMap() };
    for (const [key, list] of [["referencesRef", "references"], ["videoRefsRef", "videoRefs"], ["audioRefsRef", "audioRefs"]]) {
        if (!env[key] || Object.getOwnPropertyDescriptor(env[key], "current")?.get) env[key] = { get current() { return env[list] || []; } };
    }
    env.referenceImageBytes ??= referenceImageBytes;
    env.referenceImageFileError ??= referenceImageFileError;
    env.referenceImagesError ??= referenceImagesError;
    env.unmountingRef ??= { current: false };
    env.useUserStore ??= { getState: () => ({ user: { id: env.userId } }) };
    env.createVideoReferencePreparation = createVideoReferencePreparation;
    env.captureMidjourneyPricing = captureMidjourneyPricing;
    env.matchesMidjourneyQuote = matchesMidjourneyQuote;
    env.React = React;
    const js = ts.transpileModule(src, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None, jsx: ts.JsxEmit.React } }).outputText;
    return vm.runInNewContext(js + "\n;(" + expose + ");", env);
}
async function until(predicate: () => boolean) {
    for (let i = 0; i < 100; i++) {
        if (predicate()) return;
        await new Promise((resolve) => setTimeout(resolve, 1));
    }
    throw new Error("等待测试时序超时");
}
const channels = ["movie-2K", "movie-768p"].map((name, i) => ({
    id: "r58-c" + i, name: "test", apiFormat: "minimax", baseUrl: "https://example.invalid/v1", apiKey: "test",
    referenceImageRequestFormat: "url", models: [{ name, capabilities: ["video"] }],
})) as AiConfig["channels"];
const candidates = channels.map((c) => ({ channelId: c.id, modelId: c.id + "::" + c.models[0].name, modelName: c.models[0].name, apiFormat: c.apiFormat }));
const priceModel = { id: "r58", creditCost: 2, billingMode: "per_second", priceTiers: { "720p": 3, "768p": 3, "2K": 8 } } as UserModelItem;
const createPage = read("views/create/index.tsx");

test("58-P1-1 两次候选查询分别延迟：未知协议显示计算中且零 POST，就绪后按 2K 预估 48 点并提交", async () => {
    const originalFetch = globalThis.fetch;
    const gate1 = Promise.withResolvers<void>(), gate2 = Promise.withResolvers<void>();
    const id = "r58-delayed-protocol";
    const config = { ...defaultConfig, channels, videoModel: "um:" + id, model: "um:" + id, size: "1:1", vquality: "720", videoSeconds: "6" };
    const log = { id: "log", items: [], videos: [] } as unknown as GenerationLog;
    const posts: any[] = [], warnings: string[] = [];
    let gets = 0;
    globalThis.fetch = (async (url, options) => {
        if (String(url).includes("/candidates")) {
            gets++;
            await (gets === 1 ? gate1.promise : gate2.promise);
            return Response.json({ code: 0, data: { candidates: [candidates[0]] } });
        }
        posts.push(JSON.parse(String(options?.body)));
        return Response.json({ code: 402, msg: "captured" }, { status: 402 });
    }) as typeof fetch;
    try {
        const media = createMediaGeneration({ read: () => log, put: (_, item) => { log.videos = [item]; }, save: async () => {}, mounted: () => true, handoff: () => {} });
        const env = {
            media, effectiveConfig: config, activeLogId: "log", references: [], videoRefs: [], audioRefs: [], fileKind: "ppt",
            videoQualityValue: "720", videoProtocol: {} as any,
            userModelGate: () => null, modelReady: () => true, ensureMediaLog: () => "log",
            isUserModelValue, userModelIdOf: (value: string) => value.slice(3), findUserModel: () => priceModel, userModelGroups: [],
            readModelProtocol, resolvePricedGenerationModels, resolveModelRequestConfig, planVideoCandidates, buildVideoConfig, requestVideoJob, videoTier, clampVideoSeconds,
            storeImageInput: async (value: unknown) => value,
            resolveUserModelCandidates: async (value: string) => (await (await fetch("/go-api/user-models/" + value + "/candidates")).json()).data.candidates,
            message: { warning: (msg: string) => warnings.push(msg) }, nanoid: () => "item",
        };
        const generate = run<Function>(between(createPage, "    const generateMedia = async (", "    // 只接管已有记录"), env, "generateMedia");
        const protocolLoad = loadUserModelProtocol(id);
        await until(() => gets === 1);
        const pending = !readModelProtocol(config.model, config.channels).apiFormat;
        const costCode = between(createPage, "pricingPending ? (\n", "                                    <button\n").trim().replace(/\}$/, "");
        const ui = run<React.ReactElement>("const ui = " + costCode + ";", {
            pricingPending: pending, pendingProtocol: {}, modelProtocolPendingText, estimatedCost: 18, estimatedCostDetail: "", Tooltip: "tooltip",
        }, "ui");
        expect(ui.props.children.props.children).toBe("计算中");
        const disabled = createPage.match(/disabled=\{([^\n]+submitFeedback\?\.locked[^\n]+)\}/)![1];
        expect(run("const disabled = " + disabled, { submitFeedback: null, isOnline: true, hasUnresolvedSubmission: false, pricingPending: true }, "disabled")).toBe(true);
        await generate("video", "test");
        expect(posts).toHaveLength(0);
        expect(gets).toBe(1);
        expect(warnings[0]).toContain("尚未就绪");
        gate1.resolve();
        env.videoProtocol = await protocolLoad;
        env.videoQualityValue = "2K";
        const tier = videoTier(env.videoProtocol.apiFormat, config.size, env.videoQualityValue, env.videoProtocol.modelName);
        expect(estimateUserModelCost(priceModel, { capability: "video", quality: tier, seconds: 6 })).toBe(48);
        const submission = generate("video", "test");
        await until(() => gets === 2);
        expect(posts).toHaveLength(0);
        gate2.resolve();
        await submission;
        expect(posts).toHaveLength(1);
        expect(posts[0]).toMatchObject({ model: "movie-2K", size: "2K", seconds: "6" });
        expect(log.videos![0].meta).toMatchObject({ resolution: "2K", seconds: "6" });
    } finally {
        gate1.resolve(); gate2.resolve();
        globalThis.fetch = originalFetch;
    }
});

test("58-P1-1 候选在查询期间由 768p 变为 2K：拒绝本次提交，更新预估后需用户重新确认", () => {
    const id = "r58-changed-protocol";
    const config = { ...defaultConfig, channels, model: "um:" + id, vquality: "768", size: "1:1", videoSeconds: "6" };
    const clicked = updateUserModelProtocol(id, [candidates[1]]);
    expect(estimateUserModelCost(priceModel, { capability: "video", quality: videoTier(clicked.apiFormat, config.size, config.vquality, clicked.modelName), seconds: 6 })).toBe(18);
    expect(() => planVideoCandidates(config, [candidates[0].modelId], clicked)).toThrow("确认最新预估");
    const latest = readModelProtocol(config.model, channels);
    expect(latest.modelName).toBe("movie-2K");
    const confirmed = planVideoCandidates(config, [candidates[0].modelId], latest);
    expect(confirmed.config.vquality).toBe("2K");
    expect(estimateUserModelCost(priceModel, { capability: "video", quality: confirmed.config.vquality, seconds: 6 })).toBe(48);
    // 即使缓存已被刷新，也不能用新缓存覆盖第一次点击的快照。
    expect(() => planVideoCandidates(config, [candidates[0].modelId], clicked)).toThrow("确认最新预估");
});

test("58-P1-1 画布协议未就绪时不查询提交候选，也不会创建任务", async () => {
    const canvas = read("views/canvas/project.tsx");
    let calls = 0;
    const job = run<Function>(between(canvas, "    const runCanvasVideoGeneration =", "    const stopGenerationByRunningId ="), {
        useCallback: (fn: unknown) => fn, runCanvasMediaJob: () => { calls++; },
        readModelProtocol, resolveGenerationModels: async () => { calls++; return []; },
    }, "runCanvasVideoGeneration");
    await expect(job({ pricingProtocol: {}, config: { ...defaultConfig, channels, model: "um:r58-unloaded-canvas" }, signal: new AbortController().signal })).rejects.toThrow("尚未就绪");
    expect(calls).toBe(0);
});

const caps = ["image", "video", "audio", "text"] as const;
const modelGroups = [{ id: "r58-g", name: "test", models: caps.flatMap((cap) => ["A", "B"].map((suffix) => ({
    id: cap + suffix, name: cap + suffix, capabilities: [cap], creditCost: 1, billingMode: "per_call", groupId: "r58-g", groupName: "test",
} as UserModelItem))) }];

test("58-P2-2 延迟真实用户模型列表：四种模式和连续切换均保留 B 偏好，不选择列表首项 A", async () => {
    const savedConfig = useConfigStore.getState(), savedModels = useUserModelStore.getState(), originalFetch = globalThis.fetch;
    try {
        for (const modes of [...caps.map((cap) => [cap]), [...caps]]) {
            const gate = Promise.withResolvers<void>();
            globalThis.fetch = (async () => { await gate.promise; return Response.json({ code: 0, data: { groups: modelGroups } }); }) as typeof fetch;
            const config = { ...defaultConfig, ...Object.fromEntries(caps.map((cap) => [cap + "Model", "um:" + cap + "B"])) } as AiConfig;
            useConfigStore.setState({ config });
            useUserModelStore.setState({ loaded: false, loading: false, groups: [] });
            const nodesRef = { current: [{ id: "node", type: CanvasNodeType.Config, metadata: { generationMode: "image", model: "um:imageB" } } as CanvasNodeData] };
            const change = run<Function>(between(read("views/canvas/project.tsx"), "    const handleConfigNodeChange =", "    const downloadNodeImage ="), {
                useCallback: (fn: unknown) => fn, nodesRef, CanvasNodeType, useConfigStore, useUserModelStore, isUserModelValue, resolveModelForCapability, applyNodeConfigPatch,
                setNodes: (fn: (nodes: CanvasNodeData[]) => CanvasNodeData[]) => { nodesRef.current = fn(nodesRef.current); },
            }, "handleConfigNodeChange");
            const loading = useUserModelStore.getState().load();
            for (const mode of modes) {
                change("node", { generationMode: mode });
                expect(nodesRef.current[0].metadata?.model).toBe("um:" + mode + "B");
                for (const cap of caps) expect(useConfigStore.getState().config[`${cap}Model`]).toBe("um:" + cap + "B");
            }
            gate.resolve();
            await loading;
            const mode = modes.at(-1)!;
            const node = nodesRef.current[0], selected = buildGenerationConfig(config, node, mode);
            const auto = between(read("components/canvas/canvas-config-node-panel.tsx"), "    // 普通用户拿着渠道模型", "    const chipStyle =");
            run(auto, {
                useEffect: (fn: () => void) => fn(), channelModelMode: false, node, globalConfig: config, config: selected, mode, isAdmin: false, isUserModelValue,
                activePicker: { loaded: true, groups: userModelsByCapability(modelGroups, mode), items: modelGroups[0].models.filter((m) => m.capabilities.includes(mode)) },
                onConfigChange: change,
            }, "undefined");
            expect(buildGenerationConfig(config, nodesRef.current[0], mode).model).toBe("um:" + mode + "B");
            for (const cap of caps) expect(useConfigStore.getState().config[`${cap}Model`]).toBe("um:" + cap + "B");
        }
    } finally {
        globalThis.fetch = originalFetch;
        useConfigStore.setState(savedConfig); useUserModelStore.setState(savedModels);
    }
});

test("58-P1-2 历史迟到至输入、改参数、新建、选会话、提交中或成功之后：不恢复旧选择与草稿", async () => {
    for (const action of ["input", "params", "reference", "new", "select", "submitting", "success", "untouched", "tab", "blank", "focus", "same-input", "same-param"]) {
        const a = { id: "A", prompt: "旧会话", references: [{ dataUrl: "https://example.invalid/old" }], config: { count: "4", resolution: "4K", size: "9:16" } };
        const b = { id: "B", prompt: "新会话", references: [], config: { count: "1", resolution: "1K", size: "1:1" } };
        const state = { active: null as string | null, prompt: "新输入", mode: "image", refs: ["新参考"], config: { count: "1", resolution: "1K", size: "1:1" } };
        const effects: Array<() => void> = [];
        const gate = Promise.withResolvers<void>();
        const env: Record<string, any> = {
            advanceReferenceSession: () => {}, restorationPendingRef: { current: 0 }, restorationTick: 0, restorationTouchedRef: { current: false }, draftRestoredRef: { current: false },
            restoreReady: false, logsLoaded: false, userId: "test", logs: [a, b], logsRef: { current: [a, b] },
            mode: "image", references: [], submitLockRef: { current: false }, requestedSubmitIdRef: { current: null }, hasUnresolvedSubmission: false,
            createSubmitId, setSubmissionState: () => {}, message: { error: () => {} }, clearStoredDraft: () => {},
            setActiveLogId: (value: string | null) => { state.active = value; },
            setPromptsByMode: (value: any) => { state.prompt = (typeof value === "function" ? value({ [state.mode]: state.prompt }) : value)[state.mode] || ""; }, setPrompt: (value: string) => { state.prompt = value; },
            setReferences: (value: any) => { state.refs = value; }, setVideoRefs: () => {}, setAudioRefs: () => {},
            setMobileSessionsOpen: () => {}, updateConfig: (key: string, value: string) => { state.config[key] = value; },
            RESOLUTION_OPTIONS: [{ value: "1K" }, { value: "4K" }], QUALITY_OPTIONS: [], storageFileUrl,
            readStoredSession: () => ({ userId: "test", logId: "A" }), clearStoredSession: () => {},
            setRestoreReady: (value: boolean) => { env.restoreReady = value; },
            readStoredDraft: () => ({ userId: "test", logId: "A", mode: "file", fileKind: "ppt", prompts: { image: "旧草稿", file: "旧文件草稿" }, references: [], videoRefs: [], audioRefs: [] }),
            setMode: (value: string) => { state.mode = value; }, setFileKind: () => {}, setDraftReady: (value: boolean) => { env.draftReady = value; },
            useEffect: (fn: () => void) => effects.push(fn),
            generateMedia: async (_kind: string, _prompt: string, _retry: unknown, _submit: string, accepted: () => void) => { state.active = "B"; await gate.promise; accepted(); },
        };
        const mark = between(createPage, "    const markRestorationInteraction =", "\n");
        const reset = between(createPage, "    const reset = () =>", "    /** 点历史记录");
        const select = between(createPage, "    const selectLog =", "    const removeLog =");
        const session = between(createPage, "    useEffect(() => {\n        if (restoreReady", "    // 草稿恢复必须");
        const draft = between(createPage, "    // 草稿恢复必须", "    // 状态变化就存草稿");
        const generate = between(createPage, "    const generate = async (", "    const submit = () => {");
        const api = run<{ reset: () => void; selectLog: (id: string) => void; generate: Function; markRestorationInteraction: () => void }>([mark, reset, select, session, draft, generate].join("\n"), env, "{ reset, selectLog, generate, markRestorationInteraction }");
        env.markRestorationInteraction = api.markRestorationInteraction;
        const prompts = between(createPage, "    const setPrompt =", "    const setPromptForMode =");
        env.prompt = "";
        const editPrompt = run<Function>(prompts, env, "setPrompt");
        const editConfig = run<Function>(between(createPage, "    const changeConfig:", "    const changeFileKind ="), {
            ...env, useConfigStore: { getState: () => ({ config: state.config }) },
        }, "changeConfig");
        // These events have no business handlers: focus/navigation must not mark the draft dirty.
        const surface = new EventTarget();
        const preRestore = between(createPage, "    // 草稿恢复（模式", "    // 提示词放大浮层");
        run(preRestore, {
            restorationTouchedRef: env.restorationTouchedRef, useState: () => [false, () => {}], useRef: () => env.draftRestoredRef,
            window: surface, useEffect: (fn: () => void) => fn(),
        }, "undefined");
        if (["tab", "blank", "focus"].includes(action)) surface.dispatchEvent(new Event({ tab: "keydown", blank: "pointerdown", focus: "focus" }[action]!));
        let pending: Promise<void> | undefined;
        if (action === "input") editPrompt("真实输入");
        if (action === "same-input") editPrompt("");
        if (action === "same-param") editConfig("count", "1");
        if (action === "params") editConfig("count", "2");
        if (action === "reference") {
            const reuse = run<Function>(between(createPage, "    const withReferencePreparation =", "    // 一次明确提交的同步单飞锁")
                + between(createPage, "    const reuseAsReference =", "    // 仅由参数控件调用"), {
                ...env, message: { error: (text: string) => { throw new Error(text); }, warning: (text: string) => { throw new Error(text); }, success: () => {} }, nanoid: () => "ref", activeLog: null,
                referenceImagesError, referenceSessionVersionRef: { current: 0 }, setRestorationTick: () => {},
                setReferences: (fn: Function) => { state.refs = fn([]); },
            }, "reuseAsReference");
            await reuse({ dataUrl: "https://example.invalid/new", bytes: 1 });
        }
        if (action === "new") api.reset();
        if (action === "select") api.selectLog("B");
        if (action === "submitting" || action === "success") {
            // 已完成首次核对后，后台刷新历史仍不得覆盖新操作；冷启动拦截由第102轮独立覆盖。
            env.logsLoaded = true;
            pending = api.generate("新输入", "video");
            if (action === "success") { gate.resolve(); await pending; }
        }
        const expected = structuredClone(state);
        env.logsLoaded = true;
        effects[0](); effects[1]();
        if (["untouched", "tab", "blank", "focus", "same-input", "same-param"].includes(action)) {
            expect(state.active).toBe("A");
            expect(state.config).toMatchObject({ count: "4", resolution: "4K", size: "9:16" });
            expect(state.mode).toBe("file");
            expect(state.prompt).toBe("旧文件草稿");
        } else expect(state).toEqual(expected);
        expect(env.draftReady).toBe(true);
        const storage = new Map<string, string>();
        const persist = between(createPage, "    // 状态变化就存草稿", "    const activeLog =");
        run(persist, {
            ...env, mode: state.mode, promptsByMode: { [state.mode]: state.prompt }, references: [], videoRefs: [], audioRefs: [], fileKind: "ppt",
            activeLogId: state.active, DRAFT_KEY: "draft", ACTIVE_SESSION_KEY: "session", window: { setTimeout, clearTimeout },
            clearStoredSession: () => storage.delete("session"), sessionStorage: { setItem: (k: string, v: string) => storage.set(k, v) },
            useEffect: (fn: () => void) => fn(),
        }, "undefined");
        await new Promise((resolve) => setTimeout(resolve, 330));
        expect(JSON.parse(storage.get("draft")!).prompts[state.mode]).toBe(state.prompt);
        expect(storage.has("session") ? JSON.parse(storage.get("session")!).logId : null).toBe(state.active);
        gate.resolve();
        await pending;
    }
});


for (const retry of [false, true]) for (const changed of [true, false]) {
    test(`59-P1-1 真实画布${retry ? "重试" : "生成"}：${changed ? "并发改价拒绝，重确认才发2K" : "未改价并发成功"}`, async () => {
        const canvas = read("views/canvas/project.tsx"), id = `r59-canvas-${retry}-${changed}`;
        const config = { ...defaultConfig, channels, model: "um:" + id, videoModel: "um:" + id, vquality: "768", size: "1:1", videoSeconds: "6" };
        updateUserModelProtocol(id, [candidates[1]]);
        const gate = Promise.withResolvers<void>();
        const nodesRef = { current: ["A", "B"].map((id) => ({ id, type: CanvasNodeType.Video, position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { prompt: "test" } })) };
        const posts: any[] = [], errors: string[] = [];
        let hydrates = 0, sequence = 0, successes = 0;
        const originalFetch = globalThis.fetch, originalAdapter = axios.defaults.adapter;
        axios.defaults.adapter = async (config) => ({ data: { code: 0, data: { id: config.url!.split("/").at(-1), status: "succeeded", storageKeys: [{ storageKey: "video", mimeType: "video/mp4" }] } }, status: 200, statusText: "OK", headers: {}, config });
        globalThis.fetch = (async (url, options) => {
            expect(String(url)).toContain("/go-api/generation/jobs?");
            expect(options?.method).toBe("POST");
            posts.push(JSON.parse(String(options?.body)));
            return Response.json({ code: 0, data: { id: "job-" + posts.length, status: "succeeded", storageKeys: [{ storageKey: "video", mimeType: "video/mp4" }] } });
        }) as typeof fetch;
        const env: Record<string, any> = {
            Error, AbortController, useCallback: (fn: unknown) => fn, effectiveConfig: config, nodesRef, generationRequestsRef: { current: new Map() }, connectionsRef: { current: [] },
            buildGenerationConfig, readModelProtocol, isUserModelValue, userModelIdOf: (s: string) => s.slice(3),
            useUserStore: { getState: () => ({ user: { role: "user" } }) }, isAiConfigReady: () => true, openConfigDialog: () => {},
            message: { error: (s: string) => errors.push(s), warning: (s: string) => errors.push(s) },
            mjActionLocksRef: { current: new Set() }, mjActionRetryRef: { current: null }, midjourneyActionRetry: () => null,
            findRetrySourceNode: () => null, sourceNodeReferenceImages: () => [], canRetryCanvasImageWithEmptyPrompt: () => false,
            getNodeDefinition: () => null, setRunningNodeId: () => {}, canvasUnmountedRef: { current: false },
            setNodes: (fn: Function) => { nodesRef.current = fn(nodesRef.current); }, setConnections: () => {},
            hasNodeGenerationInput, buildNodeGenerationContext: () => ({ prompt: "test", referenceImages: [], referenceVideos: [], referenceAudios: [] }),
            hydrateNodeGenerationContext: async (ctx: unknown) => { if (++hydrates === 1) await gate.promise; return ctx; },
            resolveGenerationModels: async () => [candidates[changed ? 0 : 1].modelId],
            resolvePricedGenerationModels: async () => [candidates[changed ? 0 : 1].modelId],
            planVideoCandidates, requestVideoJob, CanvasNodeType, nanoid: () => "op-" + ++sequence,
            NODE_DEFAULT_SIZE: { [CanvasNodeType.Video]: { width: 100, height: 100 } }, nodeSizeFromRatio: () => null, generationReferenceUrls: () => [],
            NODE_STATUS_LOADING: "loading", NODE_STATUS_IDLE: "idle", NODE_STATUS_SUCCESS: "success", NODE_STATUS_ERROR: "error", setDialogNodeId: () => {},
            isGenerationCanceled: () => false, isGenerationUnfinishedError: () => false, runCanvasImageGeneration: () => {}, loadCanvasImagePricing: () => {}, loadCanvasVideoPricing: () => {}, canvasNodeGenerationMode: () => "video", projectId: "test",
            // Only replace persistence/polling; execute actual page entry, planner and HTTP builder.
            runCanvasMediaJob: async (_node: string, _op: string, _signal: AbortSignal, models: string[], _ctx: unknown, submit: Function) => {
                const result = await submit(models[0], {});
                if (result.job.status === "succeeded") successes++;
                return result;
            },
        };
        const code = [
            between(canvas, "    const startGenerationRequest =", "    const clearCanvasTaskTimer ="),
            between(canvas, "    const runCanvasVideoGeneration =", "    const stopGenerationByRunningId ="),
            between(canvas, "    const canvasGenerationModelError =", "    const handleGenerateNode ="),
            between(canvas, "    const handleGenerateNode =", "    const runGroup ="),
            between(canvas, "    const handleRetryNode =", "    // Midjourney II：点击节点上的"),
        ].join("\n");
        const api = run<{ handleGenerateNode: Function; handleRetryNode: Function }>(code, env, "{handleGenerateNode,handleRetryNode}");
        const invoke = (id: string) => retry ? api.handleRetryNode(nodesRef.current.find((n) => n.id === id)) : api.handleGenerateNode(id, "video", "test");
        try {
            const a = invoke("A");
            await until(() => hydrates === 1);
            await invoke("B");
            if (changed) {
                expect(posts).toHaveLength(0);
                expect(readModelProtocol(config.model, channels).modelName).toBe("movie-2K");
            }
            gate.resolve(); await a;
            if (changed) {
                expect(posts).toHaveLength(0);
                expect(errors.filter((e) => e.includes("确认最新预估"))).toHaveLength(2);
                await invoke("A");
                expect(posts).toHaveLength(1);
                expect(posts[0]).toMatchObject({ size: "2K", seconds: "6" });
                expect(successes).toBe(1);
            } else {
                expect(errors).toEqual([]);
                expect(posts).toHaveLength(2);
                expect(successes).toBe(2);
                for (const body of posts) expect(body).toMatchObject({ size: "1024x1024", seconds: "6" });
            }
        } finally { gate.resolve(); globalThis.fetch = originalFetch; axios.defaults.adapter = originalAdapter; }
    });
}

for (const failure of ["network", "empty", "api-error", "http-error"]) for (const recovery of ["select", "click"]) {
    test(`59-P2-1 ${failure} 后${recovery}恢复预估，不自动建任务`, async () => {
        const id = "r59-protocol-" + failure, originalFetch = globalThis.fetch;
        let calls = 0, posts = 0, notifications = 0;
        const gate = Promise.withResolvers<void>();
        globalThis.fetch = (async (_url, options) => {
            if (options?.method === "POST") posts++;
            calls++;
            if (calls === 1) {
                await gate.promise;
                if (failure === "network") throw new Error("offline");
                if (failure === "api-error") return Response.json({ code: 500 });
                if (failure === "http-error") return Response.json({ code: 0, data: { candidates: [candidates[0]] } }, { status: 503 });
                return Response.json({ code: 0, data: { candidates: [] } });
            }
            return Response.json({ code: 0, data: { candidates: [candidates[0]] } });
        }) as typeof fetch;
        let cleanup: Function | undefined;
        const module = run<any>(read("hooks/use-model-protocol.ts").replace(/^import .*;$/gm, "").replace(/^export /gm, ""), {
            useUserModelStore: Object.assign((select: Function) => select(useUserModelStore.getState()), { getState: useUserModelStore.getState }), findUserModel,
            useConfigStore: (select: Function) => select({ config: { channels } }),
            useState: () => [0, (fn: Function) => { notifications = fn(notifications); }],
            useEffect: (fn: Function) => { cleanup?.(); cleanup = fn(); }, isUserModelValue, userModelIdOf: (s: string) => s.slice(3),
            resolveUserModelCandidates: async (id: string, options: unknown) => {
                const store = await import("../src/stores/use-user-model-store");
                return store.resolveUserModelCandidates(id, options as any);
            },
        }, "{useModelProtocol,loadUserModelProtocol,readModelProtocol,modelProtocolPendingText}");
        try {
            module.useModelProtocol("um:" + id, "video");
            expect(module.readModelProtocol("um:" + id, channels, "video").status).toBe("loading");
            const first = module.loadUserModelProtocol(id, "video");
            gate.resolve();
            const failed = await first;
            expect(failed.status).toBe(failure === "empty" ? "empty" : "error");
            expect(module.modelProtocolPendingText(failed)).toContain("点击重试");
            expect(calls).toBe(1);
            if (recovery === "select") {
                module.useModelProtocol(undefined, "video");
                module.useModelProtocol("um:" + id, "video");
            } else {
                const pendingUI = run<React.ReactElement>("const ui = " + between(createPage, "pricingPending ? (\n", "                                    <button\n").trim().replace(/\}$/, ""), {
                    pricingPending: true, pendingProtocol: failed, mode: "video", estimatedCost: 0, videoModel: "um:" + id,
                    modelProtocolPendingText: module.modelProtocolPendingText, loadUserModelProtocol: module.loadUserModelProtocol,
                    userModelIdOf: (v: string) => v.slice(3),
                }, "ui");
                expect(pendingUI.props.disabled).toBe(false);
                pendingUI.props.onClick();
            }
            const recovered = await module.loadUserModelProtocol(id, "video");
            expect(recovered.status).toBe("ready");
            expect(recovered.apiFormat).toBe("minimax");
            expect(recovered.modelName).toBe("movie-2K");
            expect(estimateUserModelCost(priceModel, { capability: "video", quality: videoTier(recovered.apiFormat, "1:1", "720", recovered.modelName), seconds: 6 })).toBe(48);
            expect(!recovered.apiFormat || recovered.mixed).toBe(false);
            expect(calls).toBe(2);
            await module.loadUserModelProtocol(id, "video");
            expect(calls).toBe(2);
            expect(notifications).toBeGreaterThan(0);
            expect(posts).toBe(0);
        } finally { gate.resolve(); cleanup?.(); globalThis.fetch = originalFetch; }
    });
}

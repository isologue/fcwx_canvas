import { captureMidjourneyPricing, matchesMidjourneyQuote } from "../src/services/api/midjourney-estimate";
import { expect, test } from "bun:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { createSubmitId, hasUnresolvedSubmissions } from "../src/lib/generation-submit";
import { storageFileUrl } from "../src/services/storage-url";
import { defaultConfig, resolveModelRequestConfig } from "../src/stores/use-config-store";
import { findUserModel } from "../src/stores/use-user-model-store";
import { clampVideoSeconds, videoTier } from "../src/lib/media-size";
import { buildVideoConfig, planVideoCandidates } from "../src/lib/video-config";
import { requestVideoJob, createVideoReferencePreparation } from "../src/services/api/video";
import { referenceImagesError } from "../src/lib/reference-image-limits";
import { readModelProtocol, resolvePricedGenerationModels } from "../src/hooks/use-model-protocol";
import axios from "axios";
import { buildEditableFileImages } from "../src/lib/editable-file-references";
import { requestFileJob } from "../src/services/api/editable-files";

const page = fs.readFileSync(new URL("../src/views/create/index.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
function between(source: string, from: string, to: string) {
    const a = source.indexOf(from), b = source.indexOf(to, a + from.length);
    if (a < 0 || b < 0) throw new Error("missing source " + from);
    return source.slice(a, b);
}
function run<T>(source: string, env: Record<string, any>, exposed: string): T {
    env.deletingLogIdsRef ??= { current: new Set() };
    env.modeInputsRef ??= { current: new Map() };
    env.referenceModeRef ??= { get current() { return env.mode || "image"; } };
    env.fileKind ??= "ppt";
    env.mediaFields ??= { video: "videos", file: "files", audio: "audios" };
    env.mediaKinds ??= ["video", "file", "audio"];
    env.historyError ??= "";
    env.pendingSubmitIds ??= [];
    env.hasUnresolvedSubmissions ??= hasUnresolvedSubmissions;
    env.imagePreparationRef ??= { current: null };
    for (const [key, list] of [["referencesRef", "references"], ["videoRefsRef", "videoRefs"], ["audioRefsRef", "audioRefs"]]) {
        if (!env[key] || Object.getOwnPropertyDescriptor(env[key], "current")?.get) env[key] = { get current() { return env[list] || []; } };
    }
    env.referenceImagesError ??= referenceImagesError;
    env.unmountingRef ??= { current: false };
    env.useUserStore ??= { getState: () => ({ user: { id: env.userId } }) };
    env.createVideoReferencePreparation = createVideoReferencePreparation;
    env.captureMidjourneyPricing = captureMidjourneyPricing;
    env.matchesMidjourneyQuote = matchesMidjourneyQuote;
    return vm.runInNewContext(ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText + `\n;(${exposed});`, env);
}
async function until(check: () => boolean) {
    for (let i = 0; i < 100; i++) { if (check()) return; await new Promise((r) => setTimeout(r, 1)); }
    throw new Error("missing upload");
}

/** Actual storage readers, input handlers, recovery effects and debounced persistence, with delayed uploads only. */
function draftHarness(mode = "image") {
    const sessionKey = "quick-create-active-session", draftKey = "quick-create-draft";
    const original = { userId: "test", logId: "A", mode: "image", fileKind: "ppt", prompts: { image: "未提交草稿", video: "原视频提示词", file: "", audio: "" }, references: [{ id: "old", dataUrl: "https://example.invalid/old.png", type: "image/png" }], videoRefs: [], audioRefs: [] };
    Object.assign(original, { inputsByMode: { image: { references: original.references, videoRefs: [], audioRefs: [], fileKind: "ppt" } } });
    const storage = new Map([[sessionKey, JSON.stringify({ userId: "test", logId: "A" })], [draftKey, JSON.stringify(original)]]);
    const effects: Array<() => void | (() => void)> = [], cleanups: Array<() => void> = [];
    const uploads: Array<ReturnType<typeof Promise.withResolvers<any>>> = [];
    let sequence = 0, api: any;
    const env: Record<string, any> = {
        Error, Promise, Number, Object, Boolean, Array, Math, Date, JSON,
        mode, referenceModeRef: { current: mode }, prompt: "", promptsByMode: { image: "", video: "", file: "", audio: "" }, references: [], videoRefs: [], audioRefs: [], fileKind: "ppt",
        activeLogId: null, restoreReady: false, draftReady: false, logsLoaded: false, userId: "test", pendingUploads: [],
        logs: [{ id: "A" }], logsRef: { current: [{ id: "A", prompt: "历史提示词", references: [], config: { count: "4", size: "9:16", resolution: "4K" } }] },
        draftRestoredRef: { current: false }, setRestoreReady: (v: boolean) => { env.restoreReady = v; }, setDraftReady: (v: boolean) => { env.draftReady = v; },
        setPromptsByMode: (v: any) => { env.promptsByMode = typeof v === "function" ? v(env.promptsByMode) : v; env.prompt = env.promptsByMode[env.mode]; },
        setMode: (v: string) => { env.mode = v; env.prompt = env.promptsByMode[v]; if (api) api.referenceModeRef.current = v; }, setFileKind: (v: string) => { env.fileKind = v; },
        setActiveLogId: (v: string | null) => { env.activeLogId = v; }, setMobileSessionsOpen: () => {}, setAssetPickerOpen: () => {},
        setReferences: (v: any) => { env.references = typeof v === "function" ? v(env.references) : v; },
        setVideoRefs: (v: any) => { env.videoRefs = typeof v === "function" ? v(env.videoRefs) : v; },
        setAudioRefs: (v: any) => { env.audioRefs = typeof v === "function" ? v(env.audioRefs) : v; },
        setPendingUploads: (fn: Function) => { env.pendingUploads = fn(env.pendingUploads); },
        updateConfig: () => {}, RESOLUTION_OPTIONS: [{ value: "4K" }], QUALITY_OPTIONS: [], storageFileUrl,
        useRef: (v: unknown) => ({ current: v }), useState: (v: unknown) => [v, () => {}], useEffect: (fn: () => void) => effects.push(fn),
        window: { setTimeout, clearTimeout }, sessionStorage: { getItem: (k: string) => storage.get(k) ?? null, setItem: (k: string, v: string) => storage.set(k, v), removeItem: (k: string) => storage.delete(k) },
        message: { warning: () => {}, error: () => {} }, nanoid: () => "ref-" + ++sequence,
        referenceImageBytes: async () => 1, referenceImageFileError: () => null,
        referenceImagesError: async (images: any[]) => referenceImagesError(await Promise.all(images.map(async (ref) => ({ ...ref, bytes: await env.referenceImageBytes(ref) })))),
        uploadImage: async () => { const gate = Promise.withResolvers<any>(); uploads.push(gate); return gate.promise; },
        uploadMediaFile: async () => { const gate = Promise.withResolvers<any>(); uploads.push(gate); return gate.promise; },
        FileReader: class { result = "data:image/png;base64,AA=="; onload?: Function; readAsDataURL() { this.onload?.(); } },
        submitLockRef: { current: false }, requestedSubmitIdRef: { current: null }, hasUnresolvedSubmission: false, createSubmitId,
    };
    const code = [
        between(page, 'const ACTIVE_SESSION_KEY =', 'const PANEL_MOTION_SECONDS ='),
        between(page, '    const restorationTouchedRef =', '    // 一次明确提交'),
        between(page, '    const setPrompt =', '    const setPromptForMode ='),
        between(page, '    const reset =', '    /** 点历史记录'),
        between(page, '    const selectLog =', '    const removeLog ='),
        between(page, '    useEffect(() => {\n        if (restoreReady', '    const activeLog ='),
        between(page, '    const trackPendingUpload =', '    /** 调整参考图顺序'),
        between(page, '    const insertPickedAsset =', '    const saveToAssets ='),
        between(page, '    const reuseAsReference =', '    // 仅由参数控件调用'),
        between(page, '    const generate = async (', '    const submit = () => {'),
        between(page, '    const generateMedia = async (', '    // 只接管已有记录'),
    ].join("\n");
    api = run<any>(code, env, '{addReferenceFiles,insertPickedAsset,reuseAsReference,generate,generateMedia,setPrompt,reset,selectLog,changeMode,restorationTouchedRef,restorationPendingRef,referenceSessionVersionRef,referenceModeRef,hasPendingReferences}');
    api.referenceModeRef.current = mode;
    function recover() {
        for (const stop of cleanups.splice(0)) stop();
        for (const effect of effects) { const cleanup = effect(); if (cleanup) cleanups.push(cleanup); }
    }
    return { env, api, storage, original, uploads, sessionKey, draftKey, recover, saved: () => JSON.parse(storage.get(draftKey)!),
        complete: (index: number, success: boolean) => success ? uploads[index].resolve({ storageKey: "new-" + index, url: "https://example.invalid/new", mimeType: "image/png", bytes: 1 }) : uploads[index].reject(new Error("upload failed")),
        cleanup: () => { for (const stop of cleanups) stop(); },
    };
}

async function round102DraftVideo(h: ReturnType<typeof draftHarness>) {
    const base = globalThis.fetch, adapter = axios.defaults.adapter, requests: any[] = [];
    const job = { id: "draft-job", kind: "video", status: "succeeded", storageKeys: [] };
    const channel = { ...defaultConfig.channels[0], id: "draft", apiKey: "test", baseUrl: "https://example.invalid/v1", apiFormat: "openai", referenceImageRequestFormat: "url", models: [{ name: "movie", capabilities: ["video"] }] };
    const effectiveConfig = { ...defaultConfig, model: "draft::movie", videoModel: "draft::movie", channels: [channel], vquality: "720", referenceImageRequestFormat: "url" };
    Object.assign(h.env, {
        effectiveConfig, videoProtocol: { apiFormat: "openai", modelName: "movie", mixed: false }, videoQualityValue: "720",
        userModelGate: () => null, modelReady: () => true, isUserModelValue: () => false, userModelGroups: [], findUserModel,
        ensureMediaLog: () => h.env.activeLogId, mediaFields: { video: "videos" }, storeImageInput: async (ref: unknown) => ref,
        clampVideoSeconds, videoTier, planVideoCandidates, buildVideoConfig, resolveModelRequestConfig, requestVideoJob, resolvePricedGenerationModels,
        media: { start: async (_target: unknown, spec: any) => { const input = await spec.prepare(); for (const model of await spec.candidates()) await spec.request(model, input, {}); } },
    });
    globalThis.fetch = (async (url, options) => {
        if (String(url).includes("/go-api/generation/jobs?")) { requests.push(JSON.parse(String(options?.body))); return Response.json({ code: 0, data: job }); }
        if (String(url) === "/go-api/storage/files/public-url") return Response.json({ code: 0, data: { url: "https://example.invalid/" + JSON.parse(String(options?.body)).storageKey } });
        return new Response("image");
    }) as typeof fetch;
    axios.defaults.adapter = async (config) => ({ config, data: { code: 0, data: job }, status: 200, statusText: "OK", headers: {} });
    try { await h.api.generateMedia("video", h.env.prompt); return requests; }
    finally { globalThis.fetch = base; axios.defaults.adapter = adapter; }
}

for (const oldMode of ["image", "video", "audio", "file"]) for (const selectMode of ["image", "video", "audio", "file"].filter((value) => value !== oldMode)) test(`104-P2-4 ${oldMode}草稿经${selectMode}选择A后不能复活B文字，同会话切换保留新编辑`, () => {
    const h = draftHarness(oldMode);
    const context = (prompt: string) => ({ prompt, references: [], videoRefs: [], audioRefs: [], params: {} });
    h.env.logsRef.current = [{ id: "A", prompt: "last", config: {}, references: [], items: [{ id: "i", retryContext: { ...context("A-image"), kind: "image" } }], videos: [{ retryContext: context("A-video") }], audios: [{ retryContext: context("A-audio") }], files: [{ retryContext: { ...context("A-file"), fileKind: "svg" } }] }];
    try {
        h.api.setPrompt("B-unsent"); h.api.changeMode(selectMode); h.api.selectLog("A"); h.api.changeMode(oldMode);
        expect(h.env.prompt).toBe("A-" + oldMode); expect(Object.values(h.env.promptsByMode)).not.toContain("B-unsent");
        h.api.setPrompt("A-new-edit"); h.api.changeMode(selectMode); h.api.changeMode(oldMode); expect(h.env.prompt).toBe("A-new-edit");
    } finally { h.cleanup(); }
});

for (const type of ["psd", "ppt", "svg"]) for (const hasImage of [false, true]) test(`104-P2-4 ${type}/旧图片=${hasImage}从文件原输入恢复Y而非图片X，切模式再回来不丢新参考`, async () => {
    const h = draftHarness("file");
    const baseFetch = globalThis.fetch, adapter = axios.defaults.adapter;
    const ref = (id: string) => ({ id, type: "image/png", storageKey: id, dataUrl: storageFileUrl(id) });
    const context = { prompt: "file input Y", references: [ref("Y")], videoRefs: [], audioRefs: [], params: {}, fileKind: type };
    h.env.logsRef.current = [{ id: "A", prompt: "last", config: {}, references: hasImage ? [ref("X")] : [], items: [], files: [{ id: "file", retryContext: context }] }];
    try {
        h.api.selectLog("A"); expect(h.env.references.map((r: any) => r.id)).toEqual(["Y"]); expect(h.env.fileKind).toBe(type); expect(h.env.prompt).toBe(context.prompt);
        h.env.references = [ref("new-Y")]; h.api.changeMode("image"); expect(h.env.references.map((r: any) => r.id)).toEqual(hasImage ? ["X"] : []);
        h.api.changeMode("file"); expect(h.env.references.map((r: any) => r.id)).toEqual(["new-Y"]);
        // 实际媒体入口调用最终文件请求，不从历史图片 log.references 取图。
        const posts: any[] = [];
        const job = { id: "file-job", status: "succeeded", kind: "file", storageKeys: [] };
        globalThis.fetch = (async (url, init) => {
            if (String(url) === "/go-api/storage/files/public-url") return Response.json({ code: 0, data: { url: "https://example.invalid/" + JSON.parse(String(init?.body)).storageKey } });
            if (String(url).startsWith("/go-api/generation/jobs?")) { posts.push({ url: new URL(String(url), "http://test").searchParams.get("url"), ...JSON.parse(String(init?.body)) }); return Response.json({ code: 0, data: job }); }
            throw new Error("unexpected request " + url);
        }) as typeof fetch;
        axios.defaults.adapter = async (config) => ({ config, data: { code: 0, data: job }, status: 200, statusText: "OK", headers: {} });
        const channel = { ...defaultConfig.channels[0], id: "test", baseUrl: "https://example.invalid/v1", apiKey: "test-key", apiFormat: "openai", models: [{ name: "file", capabilities: ["file"] }] };
        Object.assign(h.env, { logsLoaded: true, effectiveConfig: { ...defaultConfig, channels: [channel], referenceImageRequestFormat: "url", model: "test::file", fileModel: "test::file" }, modelReady: () => true, userModelGate: () => null,
            findUserModel, readModelProtocol, isUserModelValue: () => false, userModelGroups: [], ensureMediaLog: () => "A", storeImageInput: async (ref: any) => ref,
            buildEditableFileImages, requestFileJob,
            media: { start: async (_target: any, spec: any) => { const input = await spec.prepare(); await spec.request("test::file", input, {}); } },
        });
        await h.api.generateMedia("file", h.env.prompt);
        expect(posts).toHaveLength(1); expect(posts[0]).toMatchObject({ url: `https://example.invalid/v1/${type}/generations`, prompt: context.prompt, base64_images: ["https://example.invalid/new-Y"] });
    } finally { h.cleanup(); globalThis.fetch = baseFetch; axios.defaults.adapter = adapter; }
});

for (const mode of ["image", "video"]) for (const delay of [0, 100, 420]) for (const hasReferences of [false, true]) test(`102-P2-1 ${mode}/${delay}ms/参考=${hasReferences}切B立即离页不把A草稿恢复进B，真实请求只含B`, async () => {
    const h = draftHarness(mode); let refreshed: ReturnType<typeof draftHarness> | undefined;
    const b = { id: "B", prompt: "B prompt", references: hasReferences ? [{ id: "B-ref", type: "image/png", dataUrl: "https://example.invalid/B.png", bytes: 1 }] : [], config: {} };
    if (mode === "video") Object.assign(b, { videos: [{ id: "B-video", status: "success", retryContext: { prompt: "B prompt", references: b.references, videoRefs: [], audioRefs: [], params: {} } }] });
    try {
        h.env.logsLoaded = true; h.recover(); h.env.setMode(mode); h.api.setPrompt("A draft"); h.recover(); await new Promise((resolve) => setTimeout(resolve, 330));
        expect(h.saved().prompts[mode]).toBe("A draft"); h.env.logsRef.current.push(b); h.env.logs.push({ id: "B" });
        h.api.selectLog("B"); expect(JSON.parse(h.storage.get(h.sessionKey)!).logId).toBe("B"); h.recover();
        if (delay) await new Promise((resolve) => setTimeout(resolve, delay)); h.cleanup();
        refreshed = draftHarness(mode); refreshed.storage.clear(); for (const [key, value] of h.storage) refreshed.storage.set(key, value);
        refreshed.env.logsRef.current.push(b); refreshed.env.logs.push({ id: "B" }); refreshed.env.logsLoaded = true; refreshed.recover();
        expect(refreshed.env.activeLogId).toBe("B"); expect(refreshed.env.prompt).toBe("B prompt"); expect(refreshed.env.references).toEqual(b.references);
        const requests = await round102DraftVideo(refreshed); expect(requests).toHaveLength(1); expect(requests[0].prompt).toBe("B prompt");
        expect(requests[0].images || []).toEqual(b.references.map((ref) => ref.dataUrl)); expect(JSON.stringify(requests)).not.toContain("old.png");
    } finally { refreshed?.cleanup(); h.cleanup(); }
});

for (const mode of ["image", "video"]) test(`102-P2-1 ${mode}不切会话时仍恢复A未提交草稿与参考，空新会话立即离页也不复活A`, async () => {
    const h = draftHarness(mode); let refreshed: ReturnType<typeof draftHarness> | undefined, fresh: ReturnType<typeof draftHarness> | undefined;
    try {
        h.env.logsLoaded = true; h.recover(); h.env.setMode(mode); h.api.setPrompt("unsent A"); h.recover(); await new Promise((resolve) => setTimeout(resolve, 340));
        refreshed = draftHarness(mode); for (const [key, value] of h.storage) refreshed.storage.set(key, value); refreshed.env.logsLoaded = true; refreshed.recover();
        expect(refreshed.env.activeLogId).toBe("A"); expect(refreshed.env.prompt).toBe("unsent A"); expect(refreshed.env.references).toEqual(h.env.references);
        refreshed.api.reset(); expect(refreshed.storage.has(h.sessionKey)).toBe(false); expect(refreshed.storage.has(h.draftKey)).toBe(false); refreshed.cleanup();
        fresh = draftHarness(mode); fresh.storage.clear(); for (const [key, value] of refreshed.storage) fresh.storage.set(key, value); fresh.env.logsLoaded = true; fresh.recover();
        expect(fresh.env.activeLogId).toBeNull(); expect(fresh.env.prompt).toBe(""); expect(fresh.env.references).toEqual([]);
    } finally { fresh?.cleanup(); refreshed?.cleanup(); h.cleanup(); }
});

for (const history of ["slow", "error"]) for (const editFirst of [true, false]) test(`102-P1-1 ${history}/先编辑=${editFirst}历史异常不停止草稿保存，读回旧历史也不能覆盖当前输入`, async () => {
    const h = draftHarness(); let refreshed: ReturnType<typeof draftHarness> | undefined;
    try {
        if (history === "error") h.env.historyError = "HTTP 503";
        if (editFirst) h.api.setPrompt("input while history pending"); h.recover();
        if (!editFirst) { h.api.setPrompt("input while history pending"); h.recover(); }
        expect(h.env.draftReady).toBe(true); await new Promise((resolve) => setTimeout(resolve, 420));
        expect(h.saved().prompts.image).toBe("input while history pending");
        refreshed = draftHarness(); for (const [key, value] of h.storage) refreshed.storage.set(key, value);
        if (!h.storage.has(h.sessionKey)) refreshed.storage.delete(refreshed.sessionKey);
        refreshed.env.logsLoaded = true; refreshed.recover(); expect(refreshed.env.prompt).toBe("input while history pending"); refreshed.cleanup();
        const input = h.env.prompt; h.env.logsLoaded = true; h.env.historyError = ""; h.recover(); expect(h.env.prompt).toBe(input);
        h.recover(); await new Promise((resolve) => setTimeout(resolve, 330)); h.cleanup();
        refreshed = draftHarness(); refreshed.storage.clear(); for (const [key, value] of h.storage) refreshed.storage.set(key, value); refreshed.env.logsLoaded = true; refreshed.recover();
        expect(refreshed.env.prompt).toBe(input); expect(refreshed.env.references).toEqual(h.env.references);
    } finally { refreshed?.cleanup(); h.cleanup(); }
});

for (const kind of ["video", "audio"]) for (const scenario of ["ordered", "reverse", "fail-first"]) test(`101-P2-1 ${kind}/${scenario}分次添加后真实草稿保存及刷新保持选择顺序`, async () => {
    const h = draftHarness("video"); let a: Promise<void> | undefined, b: Promise<void> | undefined, refreshed: ReturnType<typeof draftHarness> | undefined;
    try {
        h.env.logsLoaded = true; h.recover(); h.env.setMode("video");
        a = h.api.addReferenceFiles([new File(["A"], "A", { type: kind + "/test" })]);
        b = h.api.addReferenceFiles([new File(["B"], "B", { type: kind + "/test" })]); await until(() => h.uploads.length === 2);
        if (scenario === "ordered") { h.complete(0, true); await a; h.complete(1, true); }
        else { h.complete(1, true); await new Promise((resolve) => setTimeout(resolve, 5)); expect(h.env[kind + "Refs"]).toHaveLength(0); h.complete(0, scenario !== "fail-first"); }
        await Promise.all([a, b]); h.recover(); await new Promise((resolve) => setTimeout(resolve, 340));
        const expected = scenario === "fail-first" ? ["new-1"] : ["new-0", "new-1"];
        expect(h.saved()[kind + "Refs"].map((ref: any) => ref.storageKey)).toEqual(expected);
        refreshed = draftHarness("video"); for (const [key, value] of h.storage) refreshed.storage.set(key, value);
        refreshed.env.logsLoaded = true; refreshed.recover(); expect(refreshed.env[kind + "Refs"].map((ref: any) => ref.storageKey)).toEqual(expected);
    } finally { h.uploads.forEach((_, i) => h.complete(i, false)); await Promise.allSettled([a, b]); refreshed?.cleanup(); h.cleanup(); }
});

for (const kind of ["image", "video", "audio"]) for (const action of ["reset", "select"]) test(`101-P3-1 ${kind}/${action}真实新建和切会话清旧占位，新草稿只保存本会话素材`, async () => {
    const h = draftHarness("video"); let a: Promise<void> | undefined, b: Promise<void> | undefined;
    const add = () => h.api.addReferenceFiles([new File(["content"], "same", { type: kind + "/test" })]);
    try {
        h.env.logsLoaded = true; h.recover(); h.env.setMode("video"); a = add(); await until(() => h.uploads.length === 1);
        expect(h.env.pendingUploads).toHaveLength(1);
        if (action === "reset") h.api.reset();
        else { h.env.logsRef.current.push({ id: "B", prompt: "new", references: [] }); h.api.selectLog("B"); }
        expect(h.env.pendingUploads).toEqual([]); b = add(); await until(() => h.uploads.length === 2);
        const current = JSON.stringify(h.env.pendingUploads); h.complete(0, true); await a; expect(JSON.stringify(h.env.pendingUploads)).toBe(current);
        h.complete(1, true); await b; expect(h.env.pendingUploads).toEqual([]);
        h.recover(); await new Promise((resolve) => setTimeout(resolve, 340));
        expect(h.saved()[kind === "image" ? "references" : kind + "Refs"].map((ref: any) => ref.storageKey)).toEqual(["new-1"]);
    } finally { h.uploads.forEach((_, i) => h.complete(i, false)); await Promise.allSettled([a, b]); h.cleanup(); }
});

for (const entry of ["reuse", "file", "asset", "video", "audio"]) for (const interrupted of [false, true]) test(`100-P2-2 ${entry}/离页=${interrupted}参考准备中编辑超过保存延时，刷新恢复新文字及原有效素材`, async () => {
    const h = draftHarness("video"), gate = Promise.withResolvers<void>(); let pending: Promise<void> | undefined, reading = false, refreshed: ReturnType<typeof draftHarness> | undefined;
    try {
        h.env.logsLoaded = true; h.recover(); h.env.setMode("video"); h.api.setPrompt("old"); h.recover(); await new Promise((resolve) => setTimeout(resolve, 330));
        const before = h.saved(); expect(before.prompts.video).toBe("old");
        h.env.referenceImageBytes = async (ref: any) => { if (ref.storageKey === "r100-reuse") { reading = true; await gate.promise; } return 1; };
        pending = entry === "reuse" ? h.api.reuseAsReference({ storageKey: "r100-reuse", dataUrl: "blob:temporary", mimeType: "image/png" })
            : entry === "asset" ? h.api.insertPickedAsset({ kind: "image", title: "new", dataUrl: "https://example.invalid/new" })
            : h.api.addReferenceFiles([new File(["new"], "new", { type: entry === "video" ? "video/mp4" : entry === "audio" ? "audio/mpeg" : "image/png" })]);
        await until(() => reading || h.uploads.length === 1); expect(h.api.restorationPendingRef.current).toBe(1);
        h.api.setPrompt("new draft"); h.recover(); await new Promise((resolve) => setTimeout(resolve, 420));
        const stored = h.saved(); expect(stored.prompts.video).toBe("new draft"); expect(stored.references).toEqual(before.references);
        expect(JSON.stringify(stored)).not.toContain("temporary"); expect(JSON.stringify(stored)).not.toContain("base64"); expect(stored.pendingUploads).toBeUndefined();
        if (interrupted) { h.cleanup(); h.env.unmountingRef.current = true; }
        gate.resolve(); if (h.uploads.length) h.complete(0, true); await pending;
        if (interrupted) expect(h.saved()).toEqual(stored);
        refreshed = draftHarness(); for (const [key, value] of h.storage) refreshed.storage.set(key, value);
        refreshed.env.logsLoaded = true; refreshed.recover();
        expect(refreshed.env.promptsByMode.video).toBe("new draft"); expect(refreshed.env.references).toEqual(stored.references);
    } finally { gate.resolve(); h.uploads.forEach((_, i) => h.complete(i, false)); await pending; refreshed?.cleanup(); h.cleanup(); }
});

for (const change of ["account", "session"]) test(`100-P2-2 准备中保存计时后换${change}，旧定时器与迟到上传不得覆盖新草稿`, async () => {
    const h = draftHarness("video"); let pending: Promise<void> | undefined, owner = "test";
    h.env.useUserStore = { getState: () => ({ user: { id: owner } }) };
    try {
        h.env.logsLoaded = true; h.recover(); h.env.setMode("video"); h.api.setPrompt("old"); h.recover(); await new Promise((resolve) => setTimeout(resolve, 330));
        const old = h.saved(); pending = h.api.addReferenceFiles([new File(["new"], "late", { type: "video/mp4" })]); await until(() => h.uploads.length === 1);
        h.api.setPrompt("old account pending draft"); h.recover();
        if (change === "account") owner = "new-user";
        else { h.api.reset(); h.api.setPrompt("new session draft"); h.recover(); }
        await new Promise((resolve) => setTimeout(resolve, 420)); const saved = h.saved();
        if (change === "account") expect(saved).toEqual(old); else expect(saved.prompts.video).toBe("new session draft");
        h.complete(0, true); await pending; expect(h.saved()).toEqual(saved); expect(h.env.videoRefs).toEqual([]);
    } finally { h.uploads.forEach((_, i) => h.complete(i, false)); await pending; h.cleanup(); }
});

test("100-P2-2 已就绪草稿只保存稳定素材，不保存临时Blob地址、base64或准备占位", async () => {
    const h = draftHarness();
    try {
        h.env.logsLoaded = true; h.recover(); h.env.references = [
            { id: "stored", storageKey: "stored", dataUrl: "blob:temporary" }, { id: "remote", dataUrl: "https://example.invalid/original.png" },
            { id: "data", dataUrl: "data:image/png;base64,YQ==" }, { id: "blob", dataUrl: "blob:temporary" },
        ];
        h.env.videoRefs = [{ storageKey: "movie", url: "blob:temporary" }, { url: "blob:unstored" }]; h.env.audioRefs = [{ storageKey: "voice", url: "blob:temporary" }];
        h.recover(); await new Promise((resolve) => setTimeout(resolve, 330)); const saved = h.saved();
        expect(saved.references.map((ref: any) => ref.id)).toEqual(["stored", "remote"]); expect(saved.videoRefs).toHaveLength(1); expect(saved.audioRefs).toHaveLength(1);
        expect(JSON.stringify(saved)).not.toContain("blob:"); expect(JSON.stringify(saved)).not.toContain("base64"); expect(JSON.stringify(saved)).toContain(storageFileUrl("movie"));
    } finally { h.cleanup(); }
});

test("100-P2-2 草稿定时器已登记后才开始上传，计时到达仍保存新文字", async () => {
    const h = draftHarness("video"); let pending: Promise<void> | undefined;
    try {
        h.env.logsLoaded = true; h.recover(); h.env.setMode("video"); h.api.setPrompt("timer draft"); h.recover();
        pending = h.api.addReferenceFiles([new File(["new"], "late", { type: "video/mp4" })]); await until(() => h.uploads.length === 1);
        await new Promise((resolve) => setTimeout(resolve, 420)); expect(h.saved().prompts.video).toBe("timer draft");
        h.complete(0, true); await pending;
    } finally { h.uploads.forEach((_, i) => h.complete(i, false)); await pending; h.cleanup(); }
});

for (const action of ["empty-files", "unsupported", "invalid-image", "empty-submit", "invalid-asset"]) {
    test(`60-P1-2 ${action} 不接管恢复，自动保存后原会话和完整草稿仍在`, async () => {
        const h = draftHarness();
        try {
            if (action === "empty-submit") await h.api.generate();
            else if (action === "invalid-asset") await h.api.insertPickedAsset({ kind: "video", title: "invalid" });
            else {
                if (action === "invalid-image") h.env.referenceImageFileError = () => "too large";
                await h.api.addReferenceFiles(action === "empty-files" ? [] : [new File(["x"], "test", { type: action === "unsupported" ? "text/plain" : "image/png" })]);
            }
            expect(h.api.restorationTouchedRef.current).toBe(false);
            expect(h.uploads).toHaveLength(0);
            h.env.logsLoaded = true; h.recover();
            await new Promise((r) => setTimeout(r, 330));
            expect(h.env.activeLogId).toBe("A");
            expect(h.saved()).toEqual(h.original);
            expect(JSON.parse(h.storage.get(h.sessionKey)!).logId).toBe("A");
        } finally { h.cleanup(); }
    });
}

for (const mime of ["image/png", "video/mp4", "audio/mpeg"]) for (const success of [false, true]) for (const earlyHistory of [false, true]) {
    test(`60-P1-2 ${mime} 上传${success ? "成功" : "失败"}，历史${earlyHistory ? "先" : "后"}返回：等待准备结束再决定恢复`, async () => {
        const h = draftHarness(mime.startsWith("image") ? "image" : "video");
        try {
            const pending = h.api.addReferenceFiles([new File(["x"], "ref", { type: mime })]);
            await until(() => h.uploads.length === 1);
            expect(h.api.restorationTouchedRef.current).toBe(false);
            if (earlyHistory) {
                h.env.logsLoaded = true; h.recover();
                await new Promise((r) => setTimeout(r, 330));
                expect(h.env.restoreReady).toBe(false);
                expect(h.env.draftReady).toBe(false);
                expect(h.saved()).toEqual(h.original);
                expect(JSON.parse(h.storage.get(h.sessionKey)!).logId).toBe("A");
            }
            h.complete(0, success); await pending;
            h.env.logsLoaded = true; h.recover();
            await new Promise((r) => setTimeout(r, 330));
            expect(h.api.restorationPendingRef.current).toBe(0);
            if (success) {
                expect(h.api.restorationTouchedRef.current).toBe(true);
                expect(h.env.activeLogId).toBeNull();
                const field = mime.startsWith("image") ? "references" : mime.startsWith("video") ? "videoRefs" : "audioRefs";
                expect(h.saved()[field][0].storageKey).toBe("new-0");
                expect(h.saved().prompts.image).toBe("");
            } else {
                expect(h.env.activeLogId).toBe("A");
                expect(h.saved()).toEqual(h.original);
            }
        } finally { h.cleanup(); }
    });
}

for (const edit of ["prompt", "new"]) {
    test(`60-P1-2 上传失败前用户${edit}，不能再用原草稿覆盖明确编辑`, async () => {
        const h = draftHarness();
        try {
            const pending = h.api.addReferenceFiles([new File(["x"], "ref", { type: "image/png" })]);
            await until(() => h.uploads.length === 1);
            if (edit === "prompt") h.api.setPrompt("新的真实输入"); else h.api.reset();
            h.env.logsLoaded = true; h.recover();
            h.complete(0, false); await pending; h.recover();
            await new Promise((r) => setTimeout(r, 330));
            expect(h.saved().prompts.image).toBe(edit === "prompt" ? "新的真实输入" : "");
            expect(h.env.activeLogId).toBeNull();
        } finally { h.cleanup(); }
    });
}

test("60-P1-2 两份并行上传必须等全部结束；先失败、后成功仍保留成功参考", async () => {
    const h = draftHarness();
    try {
        const file = new File(["x"], "ref", { type: "image/png" });
        const first = h.api.addReferenceFiles([file]), second = h.api.addReferenceFiles([file]);
        await until(() => h.uploads.length === 2);
        h.complete(0, false); await first;
        h.env.logsLoaded = true; h.recover();
        expect(h.env.restoreReady).toBe(false);
        expect(h.api.restorationPendingRef.current).toBe(1);
        h.complete(1, true); await second; h.recover();
        await new Promise((r) => setTimeout(r, 330));
        expect(h.saved().references[0].storageKey).toBe("new-1");
        expect(h.saved().prompts.image).toBe("");
        expect(h.env.activeLogId).toBeNull();
    } finally { h.cleanup(); }
});


for (const source of ["image", "video", "audio", "asset"]) for (const action of ["new", "select", "twice-new"]) {
    test(`61-P2-1 ${source} 上传期间 ${action}：旧回执不能污染新会话，完成前新草稿也可保存`, async () => {
        const h = draftHarness();
        let pending: Promise<void> | undefined;
        try {
            h.env.logsLoaded = true; h.recover();
            const mode = source === "video" || source === "audio" ? "video" : "image";
            h.env.setMode(mode);
            const mime = source === "video" ? "video/mp4" : source === "audio" ? "audio/mpeg" : "image/png";
            pending = source === "asset"
                ? h.api.insertPickedAsset({ kind: "image", title: "old asset", dataUrl: "https://example.invalid/old", mimeType: "image/png" })
                : h.api.addReferenceFiles([new File(["x"], "old", { type: mime })]);
            await until(() => h.uploads.length === 1);
            if (action === "select") {
                h.env.logsRef.current.push({ id: "B", prompt: "B prompt", references: [], config: {} });
                h.api.selectLog("B");
            } else {
                h.api.reset();
                if (action === "twice-new") h.api.reset();
            }
            h.api.setPrompt("新的独立提示词");
            h.recover();
            await new Promise((r) => setTimeout(r, 330));
            const before = h.saved(), selected = h.env.activeLogId;
            expect(h.api.restorationPendingRef.current).toBe(0);
            expect(before.prompts[mode]).toBe("新的独立提示词");
            expect(before.references).toEqual([]);
            expect(before.videoRefs).toEqual([]);
            expect(before.audioRefs).toEqual([]);
            h.complete(0, true); await pending; h.recover();
            await new Promise((r) => setTimeout(r, 330));
            expect(h.env.activeLogId).toBe(selected);
            expect(h.saved()).toEqual(before);
            expect(h.api.restorationPendingRef.current).toBe(0);
        } finally { if (h.uploads.length) h.complete(0, false); await pending; h.cleanup(); }
    });
}

test("61-P2-1 旧回执不能释放新会话的上传等待；新上传成功后只保存新键", async () => {
    const h = draftHarness();
    try {
        h.env.logsLoaded = true; h.recover();
        const file = new File(["x"], "ref", { type: "image/png" });
        const old = h.api.addReferenceFiles([file]);
        await until(() => h.uploads.length === 1);
        h.api.reset(); h.api.setPrompt("new");
        const current = h.api.addReferenceFiles([file]);
        await until(() => h.uploads.length === 2);
        expect(h.api.restorationPendingRef.current).toBe(1);
        h.complete(0, true); await old;
        expect(h.api.restorationPendingRef.current).toBe(1);
        expect(h.env.references).toEqual([]);
        h.complete(1, true); await current; h.recover();
        await new Promise((r) => setTimeout(r, 330));
        expect(h.saved().references.map((ref: any) => ref.storageKey)).toEqual(["new-1"]);
        expect(h.saved().prompts.image).toBe("new");
        expect(h.api.restorationPendingRef.current).toBe(0);
    } finally { h.cleanup(); }
});

for (const source of ["file-reader", "asset-validation"]) {
    test(`61-P2-1 ${source} 准备尚未完成就新建，旧流程不再启动上传`, async () => {
        const h = draftHarness(), prepared = Promise.withResolvers<void>();
        let ready = false, releaseReader: (() => void) | undefined;
        try {
            h.env.logsLoaded = true; h.recover();
            if (source === "file-reader") h.env.FileReader = class {
                result = "data:image/png;base64,AA=="; onload?: Function;
                readAsDataURL() { ready = true; releaseReader = () => this.onload?.(); }
            };
            else h.env.referenceImageBytes = async () => { ready = true; await prepared.promise; return 1; };
            const pending = source === "file-reader"
                ? h.api.addReferenceFiles([new File(["x"], "ref", { type: "image/png" })])
                : h.api.insertPickedAsset({ kind: "image", title: "asset", dataUrl: "https://example.invalid/ref" });
            await until(() => ready);
            h.api.reset(); h.api.setPrompt("fresh");
            prepared.resolve(); releaseReader?.(); await pending;
            expect(h.uploads).toHaveLength(0);
            expect(h.api.restorationPendingRef.current).toBe(0);
            h.recover();
            await new Promise((r) => setTimeout(r, 330));
            expect(h.saved().prompts.image).toBe("fresh");
            expect(h.saved().references).toEqual([]);
        } finally { prepared.resolve(); releaseReader?.(); h.cleanup(); }
    });
}


for (const mime of ["image/png", "video/mp4", "audio/mpeg"]) for (const hasOwnReferences of [false, true]) {
    test(`62-P2-2 ${mime} 已上传完成再切B（自有参考=${hasOwnReferences}）：完整草稿、刷新和实际视频POST不得带A素材`, async () => {
        const h = draftHarness();
        let refreshed: ReturnType<typeof draftHarness> | undefined;
        const baseFetch = globalThis.fetch, adapter = axios.defaults.adapter;
        const requests: any[] = [];
        const bInput = { prompt: "B prompt", references: [], videoRefs: [{ id: "bv", storageKey: "B-video", url: "blob:old-b", name: "B.mp4", type: "video/mp4" }], audioRefs: [{ id: "ba", storageKey: "B-audio", url: "blob:old-b", name: "B.mp3", type: "audio/mpeg" }], params: {} };
        const bLog = { id: "B", prompt: "B prompt", references: [], config: {}, videos: hasOwnReferences ? [{ id: "B-video-job", status: "success", retryContext: bInput }] : [] };
        const job = { id: "B-job", kind: "video", status: "succeeded", storageKeys: [] };
        globalThis.fetch = (async (url, options) => {
            if (String(url) === "/go-api/storage/files/public-url") {
                const key = JSON.parse(String(options?.body)).storageKey;
                expect(key).not.toBe("new-0");
                return Response.json({ code: 0, data: { url: "https://example.invalid/" + key } });
            }
            expect(String(url).split("?")[0]).toBe("/go-api/generation/jobs");
            requests.push(JSON.parse(String(options?.body)));
            return Response.json({ code: 0, data: job });
        }) as typeof fetch;
        axios.defaults.adapter = async (config) => ({ config, data: { code: 0, data: job }, status: 200, statusText: "OK", headers: {} });
        async function submit(harness: ReturnType<typeof draftHarness>) {
            const channel = { ...defaultConfig.channels[0], id: "B-channel", apiKey: "test-key", baseUrl: "https://example.invalid/v1", apiFormat: "openai", referenceImageRequestFormat: "url", models: [{ name: "movie", capabilities: ["video"] }] };
            const effectiveConfig = { ...defaultConfig, model: "B-channel::movie", videoModel: "B-channel::movie", channels: [channel], vquality: "720", referenceImageRequestFormat: "url" };
            Object.assign(harness.env, {
                effectiveConfig, videoProtocol: { apiFormat: "openai", modelName: "movie", mixed: false }, videoQualityValue: "720",
                userModelGate: () => null, modelReady: () => true, isUserModelValue: () => false, userModelGroups: [],
                findUserModel, ensureMediaLog: () => "B", mediaFields: { video: "videos" }, storeImageInput: async (ref: unknown) => ref,
                clampVideoSeconds, videoTier, planVideoCandidates, buildVideoConfig, resolveModelRequestConfig, requestVideoJob, resolvePricedGenerationModels,
                media: { start: async (_target: unknown, spec: any) => { const input = await spec.prepare(); for (const model of await spec.candidates()) await spec.request(model, input, {}); } },
            });
            await harness.api.generateMedia("video", "B prompt");
            const body = requests.at(-1);
            expect(body.prompt).toBe("B prompt");
            expect(body.reference_videos || []).toEqual(hasOwnReferences ? ["https://example.invalid/B-video"] : []);
            expect(body.reference_audios || []).toEqual(hasOwnReferences ? ["https://example.invalid/B-audio"] : []);
            expect(JSON.stringify(body)).not.toContain("new-0");
        }
        try {
            h.env.logsLoaded = true; h.recover(); h.env.setMode("video");
            const upload = h.api.addReferenceFiles([new File(["x"], "A-ref", { type: mime })]);
            await until(() => h.uploads.length === 1);
            h.complete(0, true); await upload;
            expect([...h.env.references, ...h.env.videoRefs, ...h.env.audioRefs].some((ref) => ref.storageKey === "new-0")).toBe(true);
            h.env.logsRef.current.push(bLog); h.api.selectLog("B"); h.recover();
            await new Promise((r) => setTimeout(r, 330));
            expect(h.saved().references).toEqual([]);
            expect(h.saved().videoRefs.map((ref: any) => ref.storageKey)).toEqual(hasOwnReferences ? ["B-video"] : []);
            expect(h.saved().audioRefs.map((ref: any) => ref.storageKey)).toEqual(hasOwnReferences ? ["B-audio"] : []);
            expect(JSON.stringify(h.saved())).not.toMatch(/new-0|blob:/);
            await submit(h);
            refreshed = draftHarness();
            refreshed.storage.set(refreshed.sessionKey, h.storage.get(h.sessionKey)!);
            refreshed.storage.set(refreshed.draftKey, h.storage.get(h.draftKey)!);
            refreshed.env.logsRef.current.push(bLog); refreshed.env.logs.push({ id: "B" });
            refreshed.env.logsLoaded = true; refreshed.recover();
            await new Promise((r) => setTimeout(r, 330));
            expect(refreshed.env.activeLogId).toBe("B");
            expect(refreshed.saved()).toEqual(h.saved());
            await submit(refreshed);
            expect(requests).toHaveLength(2);
        } finally { h.cleanup(); refreshed?.cleanup(); globalThis.fetch = baseFetch; axios.defaults.adapter = adapter; }
    });
}

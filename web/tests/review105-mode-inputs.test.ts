import { expect, test } from "bun:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import { createRoot } from "react-dom/client";
import axios from "axios";
import { defaultConfig, resolveModelRequestConfig } from "../src/stores/use-config-store";
import { findUserModel } from "../src/stores/use-user-model-store";
import { readModelProtocol, resolvePricedGenerationModels } from "../src/hooks/use-model-protocol";
import { storageFileUrl } from "../src/services/storage-url";
import { referenceImageBytes, referenceImageFileError, referenceImagesError } from "../src/lib/reference-image-limits";
import { buildEditableFileImages } from "../src/lib/editable-file-references";
import { requestFileJob } from "../src/services/api/editable-files";
import { createVideoReferencePreparation, requestVideoJob } from "../src/services/api/video";
import { requestImageJob } from "../src/services/api/image";
import { clampVideoSeconds, videoTier } from "../src/lib/media-size";
import { buildVideoConfig, planVideoCandidates } from "../src/lib/video-config";
import { hasUnresolvedSubmissions } from "../src/lib/generation-submit";

const page = fs.readFileSync(new URL("../src/views/create/index.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
function between(from: string, to: string) {
    const start = page.indexOf(from), end = page.indexOf(to, start + from.length);
    if (start < 0 || end < 0) throw new Error("missing page source: " + from);
    return page.slice(start, end);
}
const ref = (key: string) => ({ id: key, name: key, type: "image/png", storageKey: key, dataUrl: storageFileUrl(key), bytes: 1, width: 1920, height: 1080 });
const mediaRef = (key: string) => ({ id: key, name: key, type: "video/mp4", storageKey: key, url: storageFileUrl(key), bytes: 1 });

/** Real React state, dependency-driven effects, page handlers and final HTTP builders; only transport/DOM are fixtures. */
async function mountedDraft(storage = new Map<string, string>()) {
    const oldWindow = globalThis.window, oldAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT;
    const oldFetch = globalThis.fetch, oldAdapter = axios.defaults.adapter;
    const owner = { id: "round105" }, frame: { current: any } = { current: null };
    const uploads: Array<{ name: string; gate: ReturnType<typeof Promise.withResolvers<any>>; progress: (value: number) => void }> = [];
    const posts: any[] = [], inputs: any[] = [], messages: string[] = [];
    let sequence = 0;
    const context = (prompt: string) => ({ prompt, references: [ref("old-X")], videoRefs: [], audioRefs: [], params: {} });
    const logs = [{ id: "A", prompt: "old prompt", references: [ref("old-X")], config: {}, items: [{ id: "old-image", status: "success", retryContext: context("old image") }],
        videos: [{ id: "old-video", status: "success", retryContext: { ...context("old video"), videoRefs: [mediaRef("old-video")] } }],
        files: [{ id: "old-file", status: "success", retryContext: { ...context("old file"), fileKind: "ppt" } }] },
    { id: "B", prompt: "B", references: [], config: {}, items: [] }];
    const channel = { ...defaultConfig.channels[0], id: "r105", baseUrl: "https://example.invalid/v1", apiKey: "test", apiFormat: "openai", referenceImageRequestFormat: "url", models: [{ name: "model", capabilities: ["image", "video", "file"] }] };
    const config = { ...defaultConfig, channels: [channel], model: "r105::model", imageModel: "r105::model", videoModel: "r105::model", fileModel: "r105::model", referenceImageRequestFormat: "url", vquality: "720" };
    const document: any = { nodeType: 9, addEventListener() {}, removeEventListener() {} };
    const hostWindow: any = { document, HTMLIFrameElement: class {}, setTimeout, clearTimeout }; document.defaultView = hostWindow;
    const container: any = { nodeType: 1, nodeName: "DIV", tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: document, addEventListener() {}, removeEventListener() {} };
    const upload = async (name: string, progress: (value: number) => void) => {
        const gate = Promise.withResolvers<any>(); uploads.push({ name, gate, progress }); return gate.promise;
    };
    const env: any = {
        ...React, owner, frame, logs, Promise, Map, WeakMap, Symbol, Error, Number, Object, Array, Boolean, Math, Date, JSON,
        window: hostWindow, sessionStorage: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
        useUserStore: { getState: () => ({ user: owner }) }, nanoid: () => "r105-" + ++sequence,
        message: { warning: (value: string) => messages.push(value), error: (value: string) => messages.push(value), success() {} },
        storageFileUrl, referenceImageBytes, referenceImageFileError, referenceImagesError, hasUnresolvedSubmissions,
        mediaFields: { video: "videos", file: "files", audio: "audios" }, mediaKinds: ["video", "file", "audio"],
        setMobileSessionsOpen() {}, setAssetPickerOpen() {}, updateConfig() {}, RESOLUTION_OPTIONS: [], QUALITY_OPTIONS: [],
        effectiveConfig: config, videoProtocol: { apiFormat: "openai", modelName: "model", mixed: false }, videoQualityValue: "720", hasUnresolvedSubmission: false,
        userModelGate: () => null, modelReady: () => true, isUserModelValue: () => false, userModelGroups: [], findUserModel,
        readModelProtocol, resolvePricedGenerationModels, resolveModelRequestConfig, clampVideoSeconds, videoTier, buildVideoConfig, planVideoCandidates,
        createVideoReferencePreparation, requestVideoJob, buildEditableFileImages, requestFileJob, storeImageInput: async (value: unknown) => value,
        ensureMediaLog: () => frame.current.activeLogId,
        media: { start: async (_target: any, spec: any) => { const input = await spec.prepare(); inputs.push(input); for (const model of await spec.candidates()) await spec.request(model, input, {}); } },
        uploadImage: (_data: string, options: any) => upload(options.title, options.onProgress), uploadMediaFile: (file: File, _kind: string, options: any) => upload(file.name, options.onProgress),
        FileReader: class { result = "data:image/png;base64,WA=="; onload?: Function; readAsDataURL() { this.onload?.(); } },
    };
    const code = between("const ACTIVE_SESSION_KEY =", "const PANEL_MOTION_SECONDS =") + `
        function PageFlow() {
            const userId = owner.id, logsRef = useRef(logs), unmountingRef = useRef(false);
            ${between("    const restorationTouchedRef =", "    // 一次明确提交")}
            ${between('    const [mode, setMode]', '    const [logs, setLogs]')}
            ${between('    const [activeLogId, setActiveLogState]', '    // 提示词放大浮层')}
            ${between('    const [videoRefs, setVideoReferenceState]', '    /*\n     * 参数直接')}
            ${between('    const reset =', '    const removeLog =')}
            ${between('    useEffect(() => {\n        if (restoreReady', '    const activeLog =')}
            ${between('    const trackPendingUpload =', '    /** 调整参考图顺序')}
            ${between('    const generateMedia = async (', '    // 只接管已有记录')}
            useEffect(() => () => { unmountingRef.current = true; }, []);
            frame.current = {mode, prompt, promptsByMode, references, videoRefs, audioRefs, fileKind, activeLogId, pendingUploads,
                setPrompt, setReferences, setVideoRefs, setAudioRefs, setFileKind, changeMode, selectLog, reset, addReferenceFiles,
                generateMedia, hasPendingReferences, setLogsLoaded, setPendingSubmitIds, modeInputsRef};
            return null;
        }; PageFlow;`;
    const Component = vm.runInNewContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText, env);
    globalThis.window = hostWindow; (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    globalThis.fetch = (async (url, init) => {
        if (String(url) === "/go-api/storage/files/public-url") return Response.json({ code: 0, data: { url: "https://example.invalid/" + JSON.parse(String(init?.body)).storageKey } });
        if (String(url).startsWith("/go-api/generation/jobs?")) {
            const parsed = new URL(String(url), "https://example.invalid");
            posts.push({ url: parsed.searchParams.get("url"), kind: parsed.searchParams.get("kind"), body: JSON.parse(String(init?.body)) });
            return Response.json({ code: 0, data: { id: "job-" + posts.length, kind: parsed.searchParams.get("kind"), status: "succeeded", storageKeys: [] } });
        }
        if (String(url).startsWith("/go-api/storage/files/")) return new Response("X", { headers: { "Content-Type": "image/png" } });
        throw new Error("unexpected request: " + url);
    }) as typeof fetch;
    axios.defaults.adapter = async (config) => ({ config, data: { code: 0, data: { id: String(config.url).split("/").at(-1), status: "succeeded", storageKeys: [] } }, status: 200, statusText: "OK", headers: {} });
    const root = createRoot(container);
    const act = async (fn: () => any) => { await React.act(async () => { await fn(); }); };
    await act(() => root.render(React.createElement(Component)));
    await act(() => { frame.current.setLogsLoaded(true); frame.current.setPendingSubmitIds([]); });
    return {
        get value() { return frame.current; }, owner, storage, uploads, posts, inputs, messages, act,
        saved: () => JSON.parse(storage.get("quick-create-draft")!),
        waitSave: () => act(() => new Promise((resolve) => setTimeout(resolve, 340))),
        select: (id = "A") => act(() => frame.current.selectLog(id)), mode: (mode: string) => act(() => frame.current.changeMode(mode)),
        edit: (mode: string) => act(() => { frame.current.setPrompt("new " + mode); frame.current.setReferences([ref("Y-" + mode)]); if (mode === "file") frame.current.setFileKind("psd"); if (mode === "video") { frame.current.setVideoRefs([mediaRef("Y-video")]); frame.current.setAudioRefs([mediaRef("Y-audio")]); } }),
        complete: (index: number, success = true) => { const entry = uploads[index]; if (!success) entry.gate.reject(new Error("upload failed")); else entry.gate.resolve({ storageKey: entry.name, url: storageFileUrl(entry.name), mimeType: entry.name.endsWith("mp4") ? "video/mp4" : entry.name.endsWith("mp3") ? "audio/mpeg" : "image/png", bytes: 1, width: 1080, height: 1920 }); },
        send: async () => { const value = frame.current; if (value.mode === "image") await requestImageJob(config as any, value.prompt, value.references); else await value.generateMedia(value.mode, value.prompt); },
        async close() { await act(() => root.unmount()); globalThis.window = oldWindow; (globalThis as any).IS_REACT_ACT_ENVIRONMENT = oldAct; globalThis.fetch = oldFetch; axios.defaults.adapter = oldAdapter; },
    };
}

for (const mode of ["image", "video", "file"]) for (const switched of [false, true]) test(`105-P2-1 React ${mode}/切模式=${switched}编辑后刷新，下一真实请求保留新参考及PSD`, async () => {
    let h = await mountedDraft();
    try {
        await h.select(); await h.mode(mode); await h.edit(mode);
        if (switched) await h.mode("audio");
        await h.waitSave(); const storage = h.storage; await h.close(); h = await mountedDraft(storage); await h.mode(mode);
        expect(h.value.prompt).toBe("new " + mode); expect(h.value.references.map((r: any) => r.storageKey)).toEqual(["Y-" + mode]);
        if (mode === "file") expect(h.value.fileKind).toBe("psd");
        if (mode === "video") { expect(h.value.videoRefs[0].storageKey).toBe("Y-video"); expect(h.value.audioRefs[0].storageKey).toBe("Y-audio"); }
        await h.send(); expect(h.posts).toHaveLength(1); expect(JSON.stringify(h.posts)).not.toContain("old-X"); expect(JSON.stringify(h.posts)).toContain("Y-" + mode);
        if (mode === "image") expect(h.posts[0].body.size).toBe("1536x864");
        if (mode === "file") expect(h.posts[0].url).toEndWith("/psd/generations");
    } finally { await h.close(); }
});

test("105-P2-1 React 同会话三模式全部编辑/显式清空后刷新不复活历史，切B不带A草稿", async () => {
    let h = await mountedDraft();
    try {
        await h.select();
        for (const mode of ["image", "video", "file"]) { await h.mode(mode); await h.edit(mode); }
        await h.mode("audio"); await h.waitSave(); const storage = h.storage; await h.close(); h = await mountedDraft(storage);
        for (const mode of ["image", "video", "file"]) { await h.mode(mode); expect(h.value.prompt).toBe("new " + mode); expect(h.value.references[0].storageKey).toBe("Y-" + mode); }
        for (const mode of ["image", "video", "file"]) { await h.mode(mode); await h.act(() => { h.value.setPrompt(""); h.value.setReferences([]); h.value.setVideoRefs([]); h.value.setAudioRefs([]); }); }
        await h.mode("audio"); await h.waitSave(); await h.close(); h = await mountedDraft(storage);
        for (const mode of ["image", "video", "file"]) { await h.mode(mode); expect(h.value.prompt).toBe(""); expect(h.value.references).toEqual([]); expect(h.value.videoRefs).toEqual([]); expect(h.value.audioRefs).toEqual([]); }
        await h.select("B"); await h.mode("file"); await h.waitSave(); expect(h.saved().logId).toBe("B"); expect(JSON.stringify(h.saved())).not.toContain("Y-");
    } finally { await h.close(); }
});

const uploadCases = [["image", "image", "image/png"], ["file", "image", "image/png"], ["video", "image", "image/png"], ["video", "video", "video/mp4"], ["video", "audio", "audio/mpeg"]];
for (const [mode, kind, mime] of uploadCases) for (const timing of ["before", "away", "returned"]) test(`105-P2-2 React ${mode}/${kind}/${timing}成功回写原模式，等待态及下一真实请求`, async () => {
    const h = await mountedDraft(); let adding: Promise<void> | undefined;
    try {
        await h.select(); await h.mode(mode); await h.edit(mode);
        const name = kind === "image" ? "upload.png" : kind === "video" ? "upload.mp4" : "upload.mp3";
        await h.act(() => { adding = h.value.addReferenceFiles([new File(["X"], name, { type: mime })]); });
        expect(h.uploads).toHaveLength(1); expect(h.value.hasPendingReferences(mode)).toBe(true);
        if (mode !== "image") { await h.send(); expect(h.posts).toHaveLength(0); }
        if (timing === "before") await h.act(async () => { h.complete(0); await adding; });
        await h.mode("audio"); expect(h.value.hasPendingReferences("audio")).toBe(false); expect(h.value.references).toEqual([]);
        if (timing === "away") await h.act(async () => { h.uploads[0].progress(75); h.complete(0); await adding; });
        await h.mode(mode);
        if (timing === "returned") { expect(h.value.pendingUploads.filter((entry: any) => entry.mode === mode)).toHaveLength(1); expect(h.value.hasPendingReferences(mode)).toBe(true); await h.act(async () => { h.complete(0); await adding; }); }
        expect(h.value.hasPendingReferences(mode)).toBe(false); expect(h.value.pendingUploads).toHaveLength(0);
        const field = kind === "image" ? "references" : kind + "Refs"; expect(h.value[field].at(-1).storageKey).toBe(name);
        await h.send(); expect(h.posts).toHaveLength(1); expect(JSON.stringify(h.posts)).toContain(name);
    } finally { h.uploads.forEach((_, index) => h.complete(index, false)); await adding; await h.close(); }
});

test("105-P2-2 React 跨模式上传互不阻塞，同模式追加顺序不受交换回执影响，隐藏模式完成仍持久化", async () => {
    let h = await mountedDraft(); let a: Promise<void> | undefined, b: Promise<void> | undefined, c: Promise<void> | undefined;
    try {
        await h.select(); await h.mode("video");
        await h.act(() => { a = h.value.addReferenceFiles([new File(["A"], "A.mp4", { type: "video/mp4" })]); b = h.value.addReferenceFiles([new File(["B"], "B.mp4", { type: "video/mp4" })]); });
        await h.mode("file"); await h.edit("file");
        await h.act(() => { c = h.value.addReferenceFiles([new File(["C"], "C.png", { type: "image/png" })]); });
        await h.act(async () => { h.complete(2); await c; }); expect(h.value.references.at(-1).storageKey).toBe("C.png"); expect(h.value.hasPendingReferences("file")).toBe(false);
        await h.act(() => { h.complete(1); }); await h.mode("audio"); await h.act(async () => { h.complete(0); await Promise.all([a, b]); });
        await h.waitSave(); expect(h.saved().inputsByMode.video.videoRefs.map((r: any) => r.storageKey)).toEqual(["old-video", "A.mp4", "B.mp4"]);
        const storage = h.storage; await h.close(); h = await mountedDraft(storage); await h.mode("video"); expect(h.value.videoRefs.map((r: any) => r.storageKey)).toEqual(["old-video", "A.mp4", "B.mp4"]);
    } finally { h.uploads.forEach((_, index) => h.complete(index, false)); await Promise.allSettled([a, b, c]); await h.close(); }
});

for (const change of ["select", "reset", "account", "unmount"]) test(`105-P2-2 React ${change}仍使原模式上传失效，旧回执不污染新输入`, async () => {
    const h = await mountedDraft(); let adding: Promise<void> | undefined, closed = false;
    try {
        await h.select(); await h.mode("video"); await h.act(() => { adding = h.value.addReferenceFiles([new File(["X"], "stale.mp4", { type: "video/mp4" })]); }); await h.mode("audio");
        if (change === "select") await h.select("B");
        else if (change === "reset") await h.act(() => h.value.reset());
        else if (change === "account") { h.owner.id = "other"; await h.mode("file"); }
        else { await h.close(); closed = true; }
        if (!closed) await h.mode("video");
        await h.act(async () => { h.complete(0); await adding; });
        if (!closed) { expect(h.value.videoRefs).toEqual([]); expect(h.value.hasPendingReferences("video")).toBe(false); expect(h.value.pendingUploads).toEqual([]); }
        expect(JSON.stringify(h.value.modeInputsRef.current.get("video") || {})).not.toContain("stale.mp4");
    } finally { h.uploads.forEach((_, index) => h.complete(index, false)); await adding; if (!closed) await h.close(); }
});

test("105-P2-1 React 所有模式持久化只留稳定URL和白名单字段，不存Blob/base64/File", async () => {
    const h = await mountedDraft();
    try {
        await h.select();
        for (const mode of ["image", "file", "video"]) {
            await h.mode(mode); await h.act(() => {
                h.value.setReferences([{ ...ref("stable-" + mode), dataUrl: "blob:temporary", blob: new Blob(["large"]), file: new File(["large"], "large"), dataUrlPrepared: true }, { id: "temporary", dataUrl: "data:image/png;base64,WA==" }]);
                h.value.setVideoRefs([{ ...mediaRef("stable-video-" + mode), file: new File(["large"], "large") }, { ...mediaRef("temporary"), storageKey: undefined, url: "blob:temporary" }]);
                h.value.setAudioRefs([{ ...mediaRef("stable-audio-" + mode), blob: new Blob(["large"]) }]);
            });
        }
        await h.mode("audio"); await h.waitSave();
        expect(JSON.stringify(h.saved())).not.toMatch(/blob:|base64|dataUrlPrepared|"blob"\s*:/);
        for (const input of Object.values(h.saved().inputsByMode) as any[]) for (const item of [...input.references, ...input.videoRefs, ...input.audioRefs]) expect(item).not.toHaveProperty("file");
        for (const mode of ["image", "file", "video"]) expect(h.saved().inputsByMode[mode].references.map((r: any) => r.storageKey)).toEqual(["stable-" + mode]);
    } finally { await h.close(); }
});

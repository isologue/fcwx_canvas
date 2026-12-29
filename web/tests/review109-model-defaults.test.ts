import { expect, test } from "bun:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import { createRoot } from "react-dom/client";
import { defaultConfig, useConfigStore } from "../src/stores/use-config-store";
import { estimateUserModelCost, findUserModel, isUserModelValue, resolveUserModelCandidates, userModelIdOf, userModelsByCapability, useUserModelStore, type UserModelGroup } from "../src/stores/use-user-model-store";
import { assertImagePricingProtocol, readModelProtocol, resolvePricedGenerationModels, synchronizeImageCandidateChannels, updateUserModelProtocol } from "../src/hooks/use-model-protocol";
import { captureMidjourneyPricing } from "../src/services/api/midjourney-estimate";
import { createSubmitId, hasUnresolvedSubmissions } from "../src/lib/generation-submit";
import { clampVideoSeconds, videoTier } from "../src/lib/media-size";
import { createVideoReferencePreparation } from "../src/services/api/video";

const source = fs.readFileSync(process.env.FCWX_ROUND109_PAGE || new URL("../src/views/create/index.tsx", import.meta.url), "utf8").replace(/\r\n/g, "\n");
const kinds = ["image", "video", "file", "audio"] as const;
type Kind = typeof kinds[number];
function between(start: string, end: string) {
    const from = source.indexOf(start), to = source.indexOf(end, from + start.length);
    if (from < 0 || to < 0) throw new Error("missing page function: " + start);
    return source.slice(from, to);
}
const groups: UserModelGroup[] = [{ id: "g", name: "计价模型", models: kinds.flatMap((kind) => ["first", "preferred"].map((suffix) => ({
    id: `r109-${kind}-${suffix}`, name: `${kind}-${suffix}`, capabilities: [kind], creditCost: 1.23, pricingVersion: "r109",
    billingMode: "per_call" as const, groupId: "g", groupName: "计价模型",
}))) }];
const firstValue = (kind: Kind) => `um:r109-${kind}-first`;
const preferredValue = (kind: Kind) => `um:r109-${kind}-preferred`;

/** Execute the page's actual effects with React state, then its actual generate/generateMedia entry and candidate HTTP preflight. */
async function mountedModels(kind: Kind, options: { value?: string; base?: string; groups?: UserModelGroup[]; configLoaded?: boolean; userModelsLoaded?: boolean; admin?: boolean; channel?: boolean } = {}) {
    const oldWindow = Object.getOwnPropertyDescriptor(globalThis, "window"), oldAct = (globalThis as any).IS_REACT_ACT_ENVIRONMENT, oldFetch = globalThis.fetch;
    const oldModels = useUserModelStore.getState(), activeGroups = options.groups ?? groups;
    const updates: Array<[string, string]> = [], queries: string[] = [], messages: string[] = [], mediaInputs: any[] = [], frames: any[] = [], frame: { current: any } = { current: null };
    const channel = { ...defaultConfig.channels[0], id: "r109-channel", baseUrl: "https://example.test/v1", apiKey: "fixture", apiFormat: "openai" as const,
        models: [{ name: "fixture", capabilities: [...kinds] }], referenceImageRequestFormat: "url" as const };
    const channelValue = "r109-channel::fixture", protocol = { apiFormat: "openai", mixed: false, supportsWorkflowId: false, pricingVersion: "r109" };
    const config = { ...defaultConfig, channels: [channel], model: options.base ?? channelValue,
        imageModel: "", videoModel: "", fileModel: "", audioModel: "", [`${kind}Model`]: options.value ?? "" };
    const candidates = [{ channelId: channel.id, modelId: channelValue, modelName: "fixture", apiFormat: "openai", capabilities: [...kinds] }];
    useUserModelStore.setState({ groups: activeGroups, loaded: options.userModelsLoaded ?? true });
    for (const model of activeGroups.flatMap((group) => group.models)) updateUserModelProtocol(model.id, candidates, model.capabilities[0]);
    const document: any = { nodeType: 9, addEventListener() {}, removeEventListener() {} };
    const hostWindow: any = { document, HTMLIFrameElement: class {}, setTimeout, clearTimeout }; document.defaultView = hostWindow;
    const container: any = { nodeType: 1, nodeName: "DIV", tagName: "DIV", namespaceURI: "http://www.w3.org/1999/xhtml", ownerDocument: document, addEventListener() {}, removeEventListener() {} };
    const env: any = { ...React, React, frame, frames, initialConfig: config, initialGroups: activeGroups, kind, options, updates,
        userModelsByCapability, findUserModel, isUserModelValue, isAiConfigReady: useConfigStore.getState().isAiConfigReady,
        resolveUserModelCandidates, userModelIdOf, assertImagePricingProtocol, synchronizeImageCandidateChannels, captureMidjourneyPricing,
        readModelProtocol, resolvePricedGenerationModels, createSubmitId, hasUnresolvedSubmissions, clampVideoSeconds, videoTier, createVideoReferencePreparation,
        isAdmin: options.admin ?? false, mode: kind, prompt: "first generation", imageProtocol: protocol, videoProtocol: protocol,
        userId: "r109-user", useUserStore: { getState: () => ({ user: { id: "r109-user" } }) }, logsLoaded: true, pendingSubmitIds: [], hasUnresolvedSubmission: false,
        deletingLogIdsRef: { current: new Set() }, referencesRef: { current: [] }, videoRefsRef: { current: [] }, audioRefsRef: { current: [] }, logsRef: { current: [] },
        submitLockRef: { current: false }, requestedSubmitIdRef: { current: null }, explicitStopRef: { current: false }, imagePreparationRef: { current: null },
        referenceSessionVersionRef: { current: 0 }, unmountingRef: { current: false }, activeLogId: null,
        setSubmissionState() {}, markRestorationInteraction() {}, hasPendingReferences: () => false,
        message: { warning: (text: string) => messages.push(text), error: (text: string) => messages.push(text) },
        // Stop after the real image candidate/pricing checks; this task must not create paid jobs.
        referenceImagesError: async () => "r109-preflight-complete", openConfigDialog: () => messages.push("configuration dialog"),
        fileKind: "ppt", videoQualityValue: "720", audioVoiceLabel: (value: string) => value || "default", nanoid: () => "r109-entry", ensureMediaLog: () => "r109-log",
        mediaFields: { video: "videos", file: "files", audio: "audios" }, media: { start: async (target: any, spec: any) => {
            const models = await spec.candidates(); mediaInputs.push({ target, meta: spec.meta, models });
        } }, planVideoCandidates: (value: any, models: string[]) => ({ config: value, models }),
    };
    const code = `function ModelDefaults() {
        const [effectiveConfig, setConfig] = useState(initialConfig);
        const [userModelGroups, setGroups] = useState(initialGroups);
        const [configLoaded, setConfigLoaded] = useState(options.configLoaded ?? true);
        const [userModelsLoaded, setUserModelsLoaded] = useState(options.userModelsLoaded ?? true);
        const [channelMode, setChannelMode] = useState({image: !!options.channel, video: !!options.channel, file: !!options.channel, audio: !!options.channel});
        const updateConfig = (key, value) => { updates.push([key, value]); setConfig(current => current[key] === value ? current : {...current, [key]: value}); };
        const imageUserGroups = useMemo(() => userModelsByCapability(userModelGroups, "image"), [userModelGroups]);
        const videoUserGroups = useMemo(() => userModelsByCapability(userModelGroups, "video"), [userModelGroups]);
        const fileUserGroups = useMemo(() => userModelsByCapability(userModelGroups, "file"), [userModelGroups]);
        const audioUserGroups = useMemo(() => userModelsByCapability(userModelGroups, "audio"), [userModelGroups]);
        ${between("    const modelReady = useCallback(", "    const estimatedCostDetail =")}
        ${between("    // 用户模型存在、但当前值还是渠道模型时", "    // 历史会话与图片创作页共用")}
        ${between("    const generateMedia = async (", "    // 只接管已有记录")}
        ${between("    const generate = async (", "    const submit = () =>")}
        frames.push(effectiveConfig);
        frame.current = {effectiveConfig, userModelGate, modelReady, generate, generateMedia, setConfig, setGroups, setConfigLoaded, setUserModelsLoaded, setChannelMode};
        return null;
    }; ModelDefaults;`;
    const Component = vm.runInNewContext(ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None } }).outputText, env);
    globalThis.fetch = (async (url, init) => {
        const address = String(url); queries.push(address);
        expect(init?.method).not.toBe("POST"); expect(address).toMatch(/^\/go-api\/user-models\/r109-[a-z]+-(first|preferred)\/candidates\?capability=[a-z]+$/);
        return Response.json({ code: 0, data: { candidates } });
    }) as typeof fetch;
    Object.defineProperty(globalThis, "window", { configurable: true, value: hostWindow }); (globalThis as any).IS_REACT_ACT_ENVIRONMENT = true;
    const root = createRoot(container), act = async (fn: () => any) => { await React.act(async () => { await fn(); }); };
    const cleanup = async () => {
        await act(() => root.unmount()); globalThis.fetch = oldFetch; useUserModelStore.setState(oldModels);
        (globalThis as any).IS_REACT_ACT_ENVIRONMENT = oldAct;
        if (oldWindow) Object.defineProperty(globalThis, "window", oldWindow); else Reflect.deleteProperty(globalThis, "window");
    };
    try { await act(() => root.render(React.createElement(Component))); }
    catch (error) { await cleanup(); throw error; }
    return { get value() { return frame.current; }, updates, frames, queries, messages, mediaInputs, act, cleanup, channelValue,
        send: () => act(() => frame.current.generate("first generation", kind)),
    };
}

for (const kind of kinds) for (const initial of ["no-preference", "channel-only", "valid-um", "wrong-capability", "deleted-um"] as const)
test(`109-P2-1 React ${kind}/${initial}按picker白名单选默认且真实用户入口查询所选计价模型`, async () => {
    const value = initial === "valid-um" ? preferredValue(kind) : initial === "wrong-capability" ? firstValue(kind === "image" ? "video" : "image") : initial === "deleted-um" ? "um:r109-deleted" : "";
    const h = await mountedModels(kind, { value, ...(initial === "channel-only" ? { value: "r109-channel::fixture" } : {}), ...(initial === "no-preference" ? { base: "" } : {}) });
    try {
        const expected = initial === "valid-um" ? preferredValue(kind) : firstValue(kind);
        expect(h.value.effectiveConfig[`${kind}Model`]).toBe(expected); expect(h.value.userModelGate(kind, expected)).toBeNull();
        expect(h.updates.filter(([key]) => key === `${kind}Model`)).toEqual(initial === "valid-um" ? [] : [[`${kind}Model`, expected]]);
        expect(h.frames.length).toBeLessThanOrEqual(3);
        expect(estimateUserModelCost(findUserModel(groups, expected), { capability: kind, count: 1 })).toBe(1.23);
        await h.send(); expect(h.queries).toEqual([`/go-api/user-models/${userModelIdOf(expected)}/candidates?capability=${kind}`]);
        expect(h.messages).not.toContain("请先选择模型"); expect(h.messages).not.toContain("暂无可用模型，请联系管理员");
        if (kind === "image") expect(h.messages).toEqual(["r109-preflight-complete"]);
        else expect(h.mediaInputs[0]).toMatchObject({ target: { kind }, meta: { userModelId: userModelIdOf(expected) }, models: [h.channelValue] });
    } finally { await h.cleanup(); }
});

for (const kind of kinds) test(`109-P2-1 React ${kind}/无可用模型清空显示值且直接生成仍拒绝渠道回退`, async () => {
    const wrongGroups = groups.map((group) => ({ ...group, models: group.models.filter((model) => !model.capabilities.includes(kind)) }));
    const h = await mountedModels(kind, { value: "r109-channel::fixture", groups: wrongGroups });
    try {
        expect(h.value.effectiveConfig[`${kind}Model`]).toBe("");
        expect(userModelsByCapability(wrongGroups, kind)).toEqual([]);
        expect(h.updates.filter(([key]) => key === `${kind}Model`)).toEqual([[`${kind}Model`, ""]]);
        expect(h.frames.length).toBeLessThanOrEqual(3); await h.send();
        expect(h.queries).toEqual([]); expect(h.mediaInputs).toEqual([]); expect(h.messages).toContain("暂无可用模型，请联系管理员");
    } finally { await h.cleanup(); }
});

for (const kind of kinds) for (const loading of ["configLoaded", "userModelsLoaded"] as const)
test(`109-P2-1 React ${kind}/${loading}=false加载时不写偏好，就绪后修复默认`, async () => {
    const h = await mountedModels(kind, { value: "r109-channel::fixture", [loading]: false });
    try {
        expect(h.updates).toEqual([]); expect(h.value.effectiveConfig[`${kind}Model`]).toBe(h.channelValue); expect(h.queries).toEqual([]);
        await h.act(() => h.value[loading === "configLoaded" ? "setConfigLoaded" : "setUserModelsLoaded"](true));
        expect(h.value.effectiveConfig[`${kind}Model`]).toBe(firstValue(kind));
        expect(h.updates.filter(([key]) => key === `${kind}Model`)).toEqual([[`${kind}Model`, firstValue(kind)]]);
    } finally { await h.cleanup(); }
});

for (const kind of kinds) test(`109-P2-1 React ${kind}/管理员channel debug保留渠道，退出后恢复有效用户模型`, async () => {
    const h = await mountedModels(kind, { value: "r109-channel::fixture", admin: true, channel: true });
    try {
        expect(h.updates).toEqual([]); expect(h.value.effectiveConfig[`${kind}Model`]).toBe(h.channelValue);
        expect(h.value.modelReady(h.channelValue)).toBe(true); expect(h.value.userModelGate(kind, h.channelValue)).toBeNull();
        await h.act(() => h.value.setChannelMode({ image: false, video: false, file: false, audio: false }));
        expect(h.value.effectiveConfig[`${kind}Model`]).toBe(firstValue(kind));
    } finally { await h.cleanup(); }
});

for (const kind of kinds) test(`109-P2-1 React ${kind}/错能力um直接调用门禁仍拒绝，加载后的有效偏好不被其它能力覆盖`, async () => {
    const wrong = firstValue(kind === "image" ? "video" : "image"), h = await mountedModels(kind, { value: preferredValue(kind) });
    try {
        expect(h.value.userModelGate(kind, wrong)).toBe("请先选择模型"); expect(h.value.userModelGate(kind, "um:r109-deleted")).toBe("请先选择模型");
        expect(h.value.userModelGate(kind, h.channelValue)).toBe("请先选择模型");
        await h.act(() => h.value.generate("first generation", kind, undefined, { [`${kind}Model`]: wrong }));
        expect(h.messages).toContain("请先选择模型"); expect(h.queries).toEqual([]); expect(h.mediaInputs).toEqual([]);
        await h.act(() => h.value.setGroups([...groups]));
        expect(h.value.effectiveConfig[`${kind}Model`]).toBe(preferredValue(kind)); expect(h.updates.filter(([key]) => key === `${kind}Model`)).toEqual([]);
    } finally { await h.cleanup(); }
});

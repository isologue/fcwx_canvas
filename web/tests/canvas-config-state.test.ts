import { expect, test } from "bun:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";
import { getNodeDefinition } from "../src/lib/canvas/node-registry";
import { defaultConfig, resolveModelForCapability, resolveModelRequestConfig, useConfigStore, type AiConfig, type ModelCapability } from "../src/stores/use-config-store";
import { estimateUserModelCost, useUserModelStore, type UserModelItem } from "../src/stores/use-user-model-store";
import { readModelProtocol } from "../src/hooks/use-model-protocol";
import { applyNodeConfigPatch } from "../src/lib/canvas/canvas-node-factory";
import { buildGenerationConfig, getTextGenerationCount } from "../src/lib/canvas/canvas-generation-helpers";
import { clampVideoSeconds, miniMaxModelResolution, miniMaxSizes, miniMaxVideoRatio, normalizeVideoResolutionValue } from "../src/lib/media-size";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";

const read = (path: string) => fs.readFileSync(new URL("../src/" + path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
function between(src: string, start: string, end: string) {
    const a = src.indexOf(start), b = src.indexOf(end, a + start.length);
    if (a < 0 || b < 0) throw new Error("源码标记不存在：" + start);
    return src.slice(a, b);
}
function run<T>(code: string, env: Record<string, unknown>, name: string): T {
    const output = ts.transpileModule(code, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None, jsx: ts.JsxEmit.React } }).outputText;
    return vm.runInNewContext(output + "\n;(" + name + ");", { React, getNodeDefinition, ...env });
}
const caps = ["image", "video", "audio", "text"] as const;
const groups = [{ id: "test", name: "test", models: [
    ...caps.flatMap((cap) => [cap, cap + "2"].map((id) => ({ id, capabilities: [cap] }))),
    { id: "multi", capabilities: ["image", "video"] },
].map((model) => ({ ...model, name: model.id, creditCost: 1, billingMode: "per_call", groupId: "test", groupName: "test" } as UserModelItem)) }];
const config = { ...defaultConfig, ...Object.fromEntries(caps.map((cap) => [cap + "Model", "um:" + cap])) } as AiConfig;

test("配置节点切换图片/视频/音频/文本：按能力换模型，只保存对应偏好", () => {
    const savedConfig = useConfigStore.getState();
    const savedModels = useUserModelStore.getState();
    try {
        useConfigStore.setState({ config });
        useUserModelStore.setState({ loaded: true, groups });
        const nodesRef = { current: [{ id: "node", type: CanvasNodeType.Config, metadata: { model: "um:image", generationMode: "image" } } as CanvasNodeData] };
        const code = between(read("views/canvas/project.tsx"), "    const handleConfigNodeChange =", "    const downloadNodeImage =");
        const change = run<(id: string, patch: object) => void>(code, {
            useCallback: (fn: unknown) => fn, nodesRef, CanvasNodeType, useConfigStore, useUserModelStore, isUserModelValue: (value: string) => value.startsWith("um:"), resolveModelForCapability, applyNodeConfigPatch,
            setNodes: (update: (prev: CanvasNodeData[]) => CanvasNodeData[]) => { nodesRef.current = update(nodesRef.current); },
        }, "handleConfigNodeChange");
        for (const mode of ["video", "audio", "text", "image"] as const) {
            const before = useConfigStore.getState().config;
            change("node", { generationMode: mode });
            const selected = buildGenerationConfig(useConfigStore.getState().config, nodesRef.current[0], mode);
            expect(nodesRef.current[0].metadata).toMatchObject({ model: "um:" + mode, generationMode: mode });
            expect(selected.model).toBe("um:" + mode);
            expect(useConfigStore.getState().isAiConfigReady(selected, selected.model)).toBe(true);
            change("node", { model: "um:" + mode + "2" });
            for (const cap of caps) expect(useConfigStore.getState().config[`${cap}Model`]).toBe(cap === mode ? "um:" + mode + "2" : before[`${cap}Model`]);
            // 下一轮仍从确定的单能力模型开始，避免多能力模型被合理保留。
            change("node", { model: "um:" + mode });
        }
    } finally {
        useConfigStore.setState(savedConfig);
        useUserModelStore.setState(savedModels);
    }
});

test("用户模型能力解析保留多能力选择，不把已删除模型静默替换为默认值", () => {
    const saved = useUserModelStore.getState();
    try {
        useUserModelStore.setState({ loaded: true, groups });
        for (const cap of caps) {
            expect(resolveModelForCapability(config, "um:missing", cap)).toBe("um:missing");
            expect(useConfigStore.getState().isAiConfigReady(config, "um:missing")).toBe(false);
            expect(resolveModelForCapability(config, "um:" + (cap === "image" ? "video" : "image"), cap)).toBe("um:" + cap);
        }
        expect(resolveModelForCapability(config, "um:multi", "video")).toBe("um:multi");
    } finally { useUserModelStore.setState(saved); }
});

test("打开旧节点视频设置：显式绑定本节点模型，不使用其它节点的全局固定 2K", () => {
    const channels = ["movie", "movie-2K"].map((name, i) => ({ id: "c" + i, apiFormat: "minimax", models: [{ name, capabilities: ["video"] }] }));
    const local = { ...defaultConfig, channels, model: "c0::movie", videoModel: "c1::movie-2K", size: "1:1", vquality: "768" } as AiConfig;
    const panel = read("components/video-settings-panel.tsx");
    const portalCode = read("components/canvas/canvas-video-settings-popover.tsx").split("function VideoSettingsPortal(")[1];
    const portal = run<(props: object) => React.ReactElement>("function VideoSettingsPortal(" + portalCode, {
        createPortal: (element: unknown) => element, document: { body: {} }, window: { innerHeight: 1000, innerWidth: 1200 },
        VideoSettingsPanel: "video-panel",
    }, "VideoSettingsPortal");
    const tree = portal({ config: local, onConfigChange: () => {}, panelRef: {}, placement: "bottom", buttonRect: { top: 100, bottom: 200, left: 0, right: 356, width: 356 }, theme: { toolbar: {}, node: {} } });
    const props = (tree.props as any).children.props;
    expect(props.model).toBe(local.model);
    const main = run<(props: object) => React.ReactElement>(between(panel, "export function VideoSettingsPanel(", "function MiniMaxVideoSettingsPanel(").replace("export ", ""), {
        useTranslation: () => ({ t: (value: string) => value }),
        useModelProtocol: (value: string) => readModelProtocol(value, local.channels),
        resolveModelRequestConfig, MiniMaxVideoSettingsPanel: "minimax-panel",
    }, "VideoSettingsPanel");
    const child = main(props);
    expect((child.props as any).model).toBe("movie");
    const writes: unknown[] = [];
    const mini = run<(props: object) => { resolution: string }>(between(panel, "function MiniMaxVideoSettingsPanel(", "    return (\n        <ImageSettingsTheme") + "return { resolution }; }", {
        useTranslation: () => ({ t: (v: string) => v }), useEffect: (fn: () => void) => fn(),
        miniMaxModelResolution, miniMaxVideoRatio, normalizeVideoResolutionValue, clampVideoSeconds,
        miniMaxResolutionOptions: ["480", "768", "1080", "2K", "4K"], miniMaxHighResolutionWorkflows: new Set(["none"]),
        miniMaxSizeFor: (ratio: string, resolution: string) => miniMaxSizes[ratio][resolution],
        isMiniMaxHighResolution: (value: string) => value === "2K" || value === "4K",
        readSizeDimensions: () => ({ width: 1024, height: 1024 }),
    }, "MiniMaxVideoSettingsPanel");
    expect(mini({ ...child.props as object, onConfigChange: (...args: unknown[]) => writes.push(args) }).resolution).toBe("768");
    expect(writes).toEqual([]);
    expect(local.vquality).toBe("768");
});

test("同一视频面板切模型的首帧不能继承上次的协议和固定档位", () => {
    const channels = [
        { id: "old", apiFormat: "minimax", models: [{ name: "movie-2K", capabilities: ["video"] }] },
        { id: "new", apiFormat: "openai", models: [{ name: "video", capabilities: ["video"] }] },
    ] as AiConfig["channels"];
    let stored: any = readModelProtocol("old::movie-2K", channels);
    const hook = run<(model: string) => ReturnType<typeof readModelProtocol>>(read("hooks/use-model-protocol.ts").split("export function useModelProtocol(")[1].replace(/^/, "function useModelProtocol(").replace(/^export /gm, ""), {
        useConfigStore: (selector: (state: object) => unknown) => selector({ config: { channels } }),
        useUserModelStore: (select: Function) => select(useUserModelStore.getState()),
        useState: () => [stored, (value: unknown) => { stored = value; }], useEffect: () => {},
        readModelProtocol,
    }, "useModelProtocol");
    expect(hook("new::video")).toMatchObject({ apiFormat: "openai", modelName: "video" });
});


for (const textCount of [undefined, 1, 3, 15, 99, 0, -3, NaN]) for (const billingMode of ["per_call", "per_second"]) {
    test(`62-P1-2 文本次数${textCount}/${billingMode}：设置显示、执行配置及按钮价格同源，切图片不串数量`, () => {
        const source = read("components/canvas/canvas-config-node-panel.tsx");
        const panelConfig = run<(config: AiConfig, node: CanvasNodeData, mode: string) => AiConfig>(between(source, "function buildNodeConfig(", "function videoConfigPatch("), { resolveModelForCapability, defaultConfig, getTextGenerationCount }, "buildNodeConfig");
        const node = { id: "config", type: CanvasNodeType.Config, metadata: { textCount, count: 4 } } as CanvasNodeData;
        const panel = panelConfig(config, node, "text");
        const expected = Number.isFinite(textCount) && textCount! > 0 ? Math.min(15, textCount!) : 1;
        expect(panel.count).toBe(String(expected));
        expect(buildGenerationConfig(config, node, "text").count).toBe(panel.count);
        expect(panelConfig(config, node, "image").count).toBe("4");
        const render = run<() => { estimatedCost: number; estimateLabel: string }>("const render = () => {" + between(source, "    const estimatedCost =", "    // 普通用户") + "return { estimatedCost, estimateLabel }; }", {
            config: panel, mode: "text", activeUserModel: { creditCost: 0.17, billingMode }, estimateUserModelCost,
            useMemo: (fn: Function) => fn(), effectiveImageCountValue: 1, isGeminiImage: false, grokEstimateForEdit: false, autoSize: undefined, imageProtocol: {}, videoProtocol: {},
            isNativeMidjourneyImage: false, isMidjourneyIIImage: false, mjSpeed: "relax", mjFastMultiplier: 2, videoPricingPending: false, pricingPending: false,
        }, "render");
        expect(render()).toEqual({ estimatedCost: Math.round(17 * expected) / 100, estimateLabel: `≈ ${Math.round(17 * expected) / 100} 点` });
    });
}

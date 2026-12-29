import { expect, test } from "bun:test";
import fs from "node:fs";
import { fileURLToPath } from "node:url";
import vm from "node:vm";
import ts from "typescript";

// 第四轮复核：统一计费函数只保证「同样的文本得到同样的价格」，但预估与正式生成如果用了不同提示词
// （系统提示词 / 画布上游文本节点），仍会出现预估 1 点、实际扣 5 点。这里直接对比预估文本与真实请求体。
const storage = new Map<string, string>();
const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
});
process.on("exit", () => {
    if (previousStorage) Object.defineProperty(globalThis, "localStorage", previousStorage);
});

const { buildMidjourneyIIRequest } = await import("../src/services/api/image");
const { buildMidjourneyNativeRequest } = await import("../src/services/api/image");
const { withSystemPrompt } = await import("../src/lib/generation-prompt");
const { buildNodeGenerationContext } = await import("../src/components/canvas/canvas-node-generation");

const HOOK_FILE = fileURLToPath(new URL("../src/hooks/use-midjourney-estimate.ts", import.meta.url));

function runEstimateHook(input: { enabled: boolean; model: string; prompt: string; speed?: "relax" | "fast" }) {
    const source = fs.readFileSync(HOOK_FILE, "utf8").replace(/\r\n/g, "\n").replace(/^import .*$/gm, "").replace(/^export /gm, "");
    const js = ts.transpileModule(source + "\n;({ useMidjourneyEstimate })", { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
    let requestBody: Record<string, unknown> | null = null;
    let fetchCalls = 0;
    const env = {
        console,
        AbortController,
        Promise,
        JSON,
        Error,
        setTimeout,
        clearTimeout,
        useState: (initial: unknown) => [typeof initial === "function" ? (initial as () => unknown)() : initial, () => undefined],
        useEffect: (effect: () => void) => {
            effect();
        },
        useEffectiveConfig: () => ({ systemPrompt: "--hd" }),
        useUserModelStore: () => undefined,
        useUserStore: () => undefined,
        useMidjourneyQuoteRevision: (select: Function) => select({ revision: 0 }),
        readMidjourneyQuoteOffer: () => undefined, showMidjourneyQuote: () => undefined, invalidateMidjourneyQuotes: () => undefined,
        loadMidjourneyQuote: async (input: unknown) => (await (await env.fetch("/go-api/generation/estimate", { body: JSON.stringify(input) })).json()).data,
        isUserModelValue: (value: string) => value.startsWith("um:"),
        userModelIdOf: (value: string) => value.replace(/^um:/, ""),
        resolveUserModelCandidates: async () => [{ channelId: "cred", modelName: "mj_imagine", modelId: "one::mj", apiFormat: "midjourney_ii" }],
        withSystemPrompt,
        window: { setTimeout: (fn: () => void) => setTimeout(fn, 0), clearTimeout },
        fetch: async (url: string, options: { body: string }) => {
            fetchCalls += 1;
            expect(url).toBe("/go-api/generation/estimate");
            requestBody = JSON.parse(options.body) as Record<string, unknown>;
            return { ok: true, json: async () => ({ code: 0, data: { points: 5, byok: false, model: "mj_imagine" } }) };
        },
    };
    const hook = vm.runInNewContext(js, env) as { useMidjourneyEstimate: (value: typeof input) => unknown };
    hook.useMidjourneyEstimate(input);
    return {
        flush: () => new Promise((resolve) => setTimeout(resolve, 10)),
        body: () => requestBody,
        fetchCalls: () => fetchCalls,
    };
}

const textNode = { id: "txt", type: "text", title: "文本节点", position: { x: 0, y: 0 }, width: 100, height: 100, metadata: { content: "--hd", status: "success" } };
const imageNode = { id: "img", type: "image", title: "图片节点", position: { x: 240, y: 0 }, width: 100, height: 100, metadata: { status: "idle" } };
const connections = [{ id: "c1", fromNodeId: "txt", toNodeId: "img" }];

test("快速创作预估文本与真实请求一致：系统提示词拼进最终提示词", async () => {
    const config = { systemPrompt: "--hd", baseUrl: "https://example.test" };
    const estimatePrompt = withSystemPrompt(config.systemPrompt, "a cat");
    expect(estimatePrompt).toBe("--hd\n\na cat");
    const request = await buildMidjourneyIIRequest(config, "a cat", []);
    expect((request.body as { prompt: string }).prompt).toBe(estimatePrompt);
});

test("画布预估文本与真实请求一致：上游文本节点里的 --hd 必须进入预估", async () => {
    const contextPrompt = buildNodeGenerationContext("img", [textNode, imageNode] as never, connections as never, "a cat").prompt.trim();
    expect(contextPrompt).toBe("a cat\n\n【文本1】\n--hd");
    const config = { systemPrompt: "", baseUrl: "https://example.test" };
    const estimatePrompt = withSystemPrompt(config.systemPrompt, contextPrompt);
    expect(estimatePrompt).toBe("a cat\n\n【文本1】\n--hd");
    const request = await buildMidjourneyIIRequest(config, contextPrompt, []);
    expect((request.body as { prompt: string }).prompt).toBe(estimatePrompt);
});

test("系统提示词与画布上游文本同时存在时，预估与正式请求仍使用同一份最终文本", async () => {
    const contextPrompt = buildNodeGenerationContext("img", [textNode, imageNode] as never, connections as never, "a cat").prompt.trim();
    const config = { systemPrompt: "--hd", baseUrl: "https://example.test" };
    const estimatePrompt = withSystemPrompt(config.systemPrompt, contextPrompt);
    expect(estimatePrompt).toBe("--hd\n\na cat\n\n【文本1】\n--hd");
    const request = await buildMidjourneyIIRequest(config, contextPrompt, []);
    expect((request.body as { prompt: string }).prompt).toBe(estimatePrompt);
});

test("预估 hook 请求体与真实请求体一致：自动带上系统提示词", async () => {
    const hook = runEstimateHook({ enabled: true, model: "um:mj", prompt: "a cat" });
    await hook.flush();
    expect(hook.fetchCalls()).toBe(1);
    const body = hook.body()!;
    expect(body).toMatchObject({ userModelId: "mj", credentialId: "cred", modelName: "mj_imagine", prompt: "--hd\n\na cat" });
    const request = await buildMidjourneyIIRequest({ systemPrompt: "--hd", baseUrl: "https://example.test" }, "a cat", []);
    expect((request.body as { prompt: string }).prompt).toBe(body.prompt);
});

test("Midjourney 原生协议：预估文本与原生请求体一致（系统提示词 + 画布上游文本）", async () => {
    const contextPrompt = buildNodeGenerationContext("img", [textNode, imageNode] as never, connections as never, "a cat").prompt.trim();
    const config = { systemPrompt: "--hd", baseUrl: "https://anymodelx.com" };
    const estimatePrompt = withSystemPrompt(config.systemPrompt, contextPrompt);
    expect(estimatePrompt).toBe("--hd\n\na cat\n\n【文本1】\n--hd");
    const request = await buildMidjourneyNativeRequest(config as never, contextPrompt, []);
    expect((request.body as { prompt: string; model: string }).prompt).toBe(estimatePrompt);
    expect((request.body as { model: string }).model).toBe("midjourney");
    expect(request.url).toBe("https://anymodelx.com/v1/midjourney/tasks");
});

test("Midjourney 原生预估传递速度：Fast 请求带 speed=fast，未选时不带", async () => {
    const fast = runEstimateHook({ enabled: true, model: "um:mj", prompt: "a cat", speed: "fast" });
    await fast.flush();
    expect(fast.fetchCalls()).toBe(1);
    expect(fast.body()).toMatchObject({ speed: "fast", prompt: "--hd\n\na cat" });

    const relax = runEstimateHook({ enabled: true, model: "um:mj", prompt: "a cat", speed: "relax" });
    await relax.flush();
    expect(relax.body()).toMatchObject({ speed: "relax" });

    const legacy = runEstimateHook({ enabled: true, model: "um:mj", prompt: "a cat" });
    await legacy.flush();
    expect(legacy.body()?.speed).toBeUndefined();
});

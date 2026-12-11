import { afterEach, beforeEach, expect, test } from "bun:test";

// 新版图片生成只把「要发给上游的请求」提交给后端任务，协议选择集中在 buildImageJobRequest。
// 这里验证：不同渠道协议拼出的上游地址与请求体不会互相串用，协议错误也不会偷偷换端点。

const storage = new Map<string, string>();
const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
});

const { defaultConfig } = await import("../src/stores/use-config-store");
const { requestImageJob } = await import("../src/services/api/image");
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSk0AAAAASUVORK5CYII=";

type Sub = { url: string; body: Record<string, unknown> };
const submitted: Sub[] = [];
const originalFetch = globalThis.fetch;
const originalLocalStorage = previousStorage;

function config(protocol: "openai" | "gemini", name: string) {
    const channel = { ...defaultConfig.channels[0], id: "test", apiFormat: protocol, apiKey: "test-key", baseUrl: "https://example.com", models: [{ name, capabilities: ["image"] }] };
    return {
        ...defaultConfig,
        model: `test::${name}`,
        imageModel: `test::${name}`,
        channels: [channel],
        apiFormat: protocol,
        apiKey: "test-key",
        baseUrl: "https://example.com",
        size: "16:9",
        resolution: "2K",
        count: "1",
        quality: "high",
    } as typeof defaultConfig;
}

// 提交地址是相对路径加查询参数，这里取出上游地址。
function upstreamUrl(url: string) {
    const query = url.includes("?") ? url.slice(url.indexOf("?") + 1) : "";
    return new URLSearchParams(query).get("url") || "";
}

function stubFetch() {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        // FormData 没法当 JSON 读，图片编辑的 multipart 分支单独处理。
        const raw = init?.body;
        const body = typeof raw === "string" ? (JSON.parse(raw) as Record<string, unknown>) : { __formData: true };
        submitted.push({ url: String(url), body });
        return Response.json({ code: 0, data: { id: "job-1", status: "succeeded", stage: "done", progress: 100, storageKeys: [] } });
    }) as typeof fetch;
}

const axiosModule = (await import("axios")).default;
const originalGet = axiosModule.get;

beforeEach(() => {
    submitted.length = 0;
    stubFetch();
    // 提交后要轮询任务，直接返回成功，避免真发请求。
    axiosModule.get = (async () => ({ data: { code: 0, data: { id: "job-1", status: "succeeded", stage: "done", progress: 100, storageKeys: [] } } })) as unknown as typeof axiosModule.get;
});
afterEach(() => {
    globalThis.fetch = originalFetch;
    axiosModule.get = originalGet;
    if (originalLocalStorage) Object.defineProperty(globalThis, "localStorage", originalLocalStorage);
    else Reflect.deleteProperty(globalThis, "localStorage");
});

for (const protocol of ["openai", "gemini"] as const) {
    for (const status of [400, 404, 405, 415, 422, 500]) {
        test(`${protocol} image submission stays on its own endpoint regardless of upstream ${status}`, async () => {
            // 上游报错不影响前端拼请求：请求仍然只发给当前协议对应的端点，不会改投另一种协议。
            await requestImageJob(config(protocol, `custom-image-${status}`), "test").catch(() => undefined);
            expect(submitted).toHaveLength(1);
            const target = upstreamUrl(submitted[0].url);
            expect(target.includes(":generateContent")).toBe(protocol === "gemini");
            expect(target.includes("/images/")).toBe(protocol === "openai");
            // 也不会带上另一种协议的标志字段。
            if (protocol === "gemini") {
                expect(submitted[0].body).toHaveProperty("contents");
                expect(submitted[0].body).not.toHaveProperty("prompt");
            } else {
                expect(submitted[0].body).toHaveProperty("prompt");
                expect(submitted[0].body).not.toHaveProperty("contents");
            }
        });
    }
}

test("Gemini rejects mask editing before any request is sent", async () => {
    const cfg = config("gemini", "custom-image-mask");
    const ref = { id: "mask", name: "mask.png", type: "image/png", dataUrl: png };
    await expect(requestImageJob(cfg, "test", [ref], ref)).rejects.toThrow("Gemini 调用格式暂不支持蒙版编辑");
    expect(submitted).toHaveLength(0);
});

test("openai text-only generation sends prompt and never a Gemini body", async () => {
    await requestImageJob(config("openai", "custom-plain"), "a cat");
    expect(submitted).toHaveLength(1);
    expect(upstreamUrl(submitted[0].url)).toContain("/images/generations");
    expect(submitted[0].body).toMatchObject({ prompt: "a cat" });
    expect(submitted[0].body).not.toHaveProperty("contents");
});

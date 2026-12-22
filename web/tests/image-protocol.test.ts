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
const { requestMidjourneyActionJob } = await import("../src/services/api/image");
const { textGenerationApiPath } = await import("../src/services/api/image");
const { createModelChannel } = await import("../src/stores/use-config-store");
const { generationJobFailure, generationJobMidjourney } = await import("../src/services/api/generation-jobs");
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

// ── Midjourney II（MJ Proxy）：/mj/submit/imagine 提交 + /mj/submit/action 动作 ──

function mjConfig() {
    const channel = { ...defaultConfig.channels[0], id: "mj-test", apiFormat: "midjourney_ii" as const, apiKey: "test-key", baseUrl: "https://api2.duolapi.cn", models: [{ name: "midjourney", capabilities: ["image"] }] };
    return {
        ...defaultConfig,
        model: "mj-test::midjourney",
        imageModel: "mj-test::midjourney",
        channels: [channel],
        apiFormat: "midjourney_ii" as const,
        apiKey: "test-key",
        baseUrl: "https://api2.duolapi.cn",
        size: "16:9",
        resolution: "2K",
        count: "1",
        quality: "high",
    } as typeof defaultConfig;
}

function jobQuery(url: string) {
    const query = url.includes("?") ? url.slice(url.indexOf("?") + 1) : "";
    return new URLSearchParams(query);
}

test("midjourney_ii imagine posts /mj/submit/imagine with prompt and no OpenAI fields", async () => {
    await requestImageJob(mjConfig(), "a cat --ar 21:9 --hd");
    expect(submitted).toHaveLength(1);
    const query = jobQuery(submitted[0].url);
    expect(query.get("url")).toBe("https://api2.duolapi.cn/mj/submit/imagine");
    expect(query.get("model")).toBe("midjourney");
    expect(submitted[0].body).toEqual({ prompt: "a cat --ar 21:9 --hd" });
    expect(submitted[0].body).not.toHaveProperty("model");
    expect(submitted[0].body).not.toHaveProperty("size");
    expect(submitted[0].body).not.toHaveProperty("quality");
});

test("midjourney_ii imagine sends references as base64Array and keeps logs small", async () => {
    const ref = { id: "ref-1", name: "ref.png", type: "image/png", dataUrl: png };
    await requestImageJob(mjConfig(), "a cat", [ref]);
    expect(submitted).toHaveLength(1);
    expect(submitted[0].body.prompt).toBe("a cat");
    const base64Array = submitted[0].body.base64Array as string[];
    expect(base64Array).toHaveLength(1);
    expect(base64Array[0].startsWith("data:image/png;base64,")).toBe(true);
    const requestParams = JSON.parse(jobQuery(submitted[0].url).get("requestParams") || "{}");
    expect(requestParams.base64Array).toEqual(["[参考图 1]"]);
});

test("midjourney_ii rejects mask editing before any request is sent", async () => {
    const ref = { id: "mask", name: "mask.png", type: "image/png", dataUrl: png };
    await expect(requestImageJob(mjConfig(), "test", [ref], ref)).rejects.toThrow("Midjourney II 协议不支持蒙版局部重绘");
    expect(submitted).toHaveLength(0);
});

test("midjourney_ii action posts taskId and customId to /mj/submit/action", async () => {
    await requestMidjourneyActionJob(mjConfig(), "task-1", "MJ::JOB::upsample::1::task-1");
    expect(submitted).toHaveLength(1);
    const query = jobQuery(submitted[0].url);
    expect(query.get("url")).toBe("https://api2.duolapi.cn/mj/submit/action");
    expect(query.get("model")).toBe("midjourney");
    expect(submitted[0].body).toEqual({ taskId: "task-1", customId: "MJ::JOB::upsample::1::task-1" });
});

test("midjourney_ii channel is not downgraded to old midjourney by auto inference", () => {
    const channel = createModelChannel({ id: "mj", baseUrl: "https://api2.duolapi.cn", apiFormat: "midjourney_ii", apiFormatMode: "auto", models: [{ name: "midjourney", capabilities: ["image"] }] });
    expect(channel.apiFormat).toBe("midjourney_ii");
});

test("generationJobMidjourney reads taskId and U/V buttons from job result", () => {
    const job = {
        id: "job-1",
        kind: "image",
        model: "midjourney",
        status: "succeeded",
        stage: "done",
        progress: 100,
        resultKind: "image",
        result: {
            items: [],
            mj: {
                taskId: "task-1",
                buttons: [
                    { customId: "MJ::JOB::upsample::1::task-1", label: "U1" },
                    { customId: "MJ::JOB::variation::2::task-1", label: "V2" },
                ],
            },
        },
        storageKeys: [],
        errorMessage: "",
        byok: false,
        createdAt: "",
        finishedAt: null,
    } as Parameters<typeof generationJobMidjourney>[0];
    expect(generationJobMidjourney(job)).toEqual({
        taskId: "task-1",
        buttons: [
            { customId: "MJ::JOB::upsample::1::task-1", label: "U1" },
            { customId: "MJ::JOB::variation::2::task-1", label: "V2" },
        ],
    });
    expect(generationJobMidjourney({ ...job, result: { items: [] } })).toBeNull();
});

test("text generation log path is taken from the real upstream URL, keeping the base URL path prefix", () => {
    const cfg = (apiFormat: "openai" | "gemini", baseUrl: string, model = "m") => ({ apiFormat, baseUrl, model, managedKey: true, channelId: "cred" }) as unknown as Parameters<typeof textGenerationApiPath>[0];
    expect(textGenerationApiPath(cfg("openai", "https://example.test/team/v1"))).toBe("/team/v1/responses");
    expect(textGenerationApiPath(cfg("openai", "https://example.test"))).toBe("/v1/responses");
    expect(textGenerationApiPath(cfg("gemini", "https://example.test/team/v1"))).toBe("/team/v1/models/m:streamGenerateContent");
    expect(textGenerationApiPath(cfg("gemini", "https://example.test", "models/m"))).toBe("/v1beta/models/m:streamGenerateContent");
});

// ── Midjourney 原生异步协议（AnyModelX）：/v1/midjourney/tasks 提交 + /tasks/<id>/actions 动作 ──

function nativeMjConfig() {
    const channel = { ...defaultConfig.channels[0], id: "native-test", apiFormat: "midjourney_native" as const, apiKey: "test-key", baseUrl: "https://anymodelx.com", managedKey: true, models: [{ name: "mj_imagine", capabilities: ["image"] }] };
    return {
        ...defaultConfig,
        model: "native-test::mj_imagine",
        imageModel: "native-test::mj_imagine",
        channels: [channel],
        apiFormat: "midjourney_native" as const,
        apiKey: "test-key",
        baseUrl: "https://anymodelx.com",
        systemPrompt: "--hd",
        size: "16:9",
        resolution: "2K",
        count: "1",
        quality: "high",
    } as typeof defaultConfig;
}

test("midjourney_native imagine posts /v1/midjourney/tasks with model=midjourney and no OpenAI fields", async () => {
    await requestImageJob(nativeMjConfig(), "a cat --v 8.2");
    expect(submitted).toHaveLength(1);
    const query = jobQuery(submitted[0].url);
    expect(query.get("url")).toBe("https://anymodelx.com/v1/midjourney/tasks");
    expect(query.get("model")).toBe("mj_imagine");
    expect(query.get("credential")).toBe("native-test");
    expect(submitted[0].body).toMatchObject({ model: "midjourney", prompt: "--hd\n\na cat --v 8.2" });
    expect(submitted[0].body).not.toHaveProperty("mode");
    expect(submitted[0].body).not.toHaveProperty("size");
    expect(submitted[0].body).not.toHaveProperty("quality");
    expect(submitted[0].body).not.toHaveProperty("output_format");
});

test("midjourney_native imagine sends references as base64Array and rejects mask", async () => {
    const ref = { id: "ref-1", name: "ref.png", type: "image/png", dataUrl: png };
    await requestImageJob(nativeMjConfig(), "a cat", [ref]);
    expect(submitted).toHaveLength(1);
    expect(submitted[0].body.prompt).toBe("--hd\n\na cat");
    const base64Array = submitted[0].body.base64Array as string[];
    expect(base64Array).toHaveLength(1);
    expect(base64Array[0].startsWith("data:image/png;base64,")).toBe(true);
    submitted.length = 0;
    await expect(requestImageJob(nativeMjConfig(), "test", [ref], ref)).rejects.toThrow("Midjourney 原生协议不支持蒙版局部重绘");
    expect(submitted).toHaveLength(0);
});

test("midjourney_native action posts to /v1/midjourney/tasks/{id}/actions with action id", async () => {
    await requestMidjourneyActionJob(nativeMjConfig(), "task-1", "MJ::JOB::upsample::1::task-1");
    expect(submitted).toHaveLength(1);
    const query = jobQuery(submitted[0].url);
    expect(query.get("url")).toBe("https://anymodelx.com/v1/midjourney/tasks/task-1/actions");
    expect(query.get("model")).toBe("mj_imagine");
    expect(submitted[0].body).toEqual({ model: "midjourney", action: "MJ::JOB::upsample::1::task-1", taskId: "task-1" });
});

test("midjourney_native channel is not downgraded to old midjourney by auto inference", () => {
    const channel = createModelChannel({ id: "mj-native", baseUrl: "https://anymodelx.com", apiFormat: "midjourney_native", apiFormatMode: "auto", models: [{ name: "mj_imagine", capabilities: ["image"] }] });
    expect(channel.apiFormat).toBe("midjourney_native");
    expect(channel.baseUrl).toBe("https://anymodelx.com");
});

test("generationJobMidjourney keeps operation for native action buttons", () => {
    const job = {
        result: {
            items: [],
            mj: {
                taskId: "task-1",
                buttons: [
                    { customId: "MJ::JOB::upsample::1::task-1", label: "U1", operation: "upsample" },
                    { customId: "MJ::JOB::upscale_hd::1::task-1", label: "Upscale (Creative)", operation: "upscale_hd" },
                ],
            },
        },
    } as Parameters<typeof generationJobMidjourney>[0];
    expect(generationJobMidjourney(job)?.buttons).toEqual([
        { customId: "MJ::JOB::upsample::1::task-1", label: "U1", operation: "upsample" },
        { customId: "MJ::JOB::upscale_hd::1::task-1", label: "Upscale (Creative)", operation: "upscale_hd" },
    ]);
});

test("REQUIRES_REVIEW failure exposes the upstream task id for manual review", () => {
    const base = {
        id: "job-review",
        kind: "image" as const,
        model: "Midjourney",
        status: "failed" as const,
        stage: "polling",
        progress: 100,
        resultKind: "image",
        result: null,
        storageKeys: null,
        errorMessage: "",
        reviewTaskId: "task_review_123",
        byok: false,
        createdAt: "",
        finishedAt: null,
    };
    const text = generationJobFailure(base);
    expect(text).toContain("REQUIRES_REVIEW");
    expect(text).toContain("task_review_123");
    expect(text).toContain("不要重复提交");
    // 后端已把任务号拼进 errorMessage 时优先原样展示。
    const backendMessage = "任务结果待确认（REQUIRES_REVIEW）：任务号 task_review_456，请保留任务号并联系管理员核对，不要重复提交";
    expect(generationJobFailure({ ...base, errorMessage: backendMessage, reviewTaskId: "task_review_456" })).toBe(backendMessage);
    expect(generationJobFailure({ ...base, reviewTaskId: undefined })).toBe("生成失败，请稍后重试");
});

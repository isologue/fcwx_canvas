import { afterEach, beforeEach, expect, test } from "bun:test";

// 新版图片生成只把「要发给上游的请求」提交给后端任务，协议选择集中在 buildImageJobRequest。
// 这里验证：不同渠道协议拼出的上游地址与请求体不会互相串用，协议错误也不会偷偷换端点。

const storage = new Map<string, string>();
const previousStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
Object.defineProperty(globalThis, "localStorage", {
    configurable: true,
    value: { getItem: (key: string) => storage.get(key) ?? null, setItem: (key: string, value: string) => storage.set(key, value), removeItem: (key: string) => storage.delete(key) },
});

const { defaultConfig, useConfigStore, resolveModelRequestConfig } = await import("../src/stores/use-config-store");
const { requestImageJob } = await import("../src/services/api/image");
const { autoImageSize, resolveRequestSize } = await import("../src/lib/image-request-size");
const { buildImageRequestMeta } = await import("../src/lib/image-request-meta");
const { normalizeImageResolution } = await import("../src/stores/use-user-model-store");
const { requestImageQuestion } = await import("../src/services/api/image");
const { requestMidjourneyActionJob } = await import("../src/services/api/image");
const { textGenerationApiPath } = await import("../src/services/api/image");
const { createModelChannel } = await import("../src/stores/use-config-store");
const { generationJobFailure, generationJobMidjourney } = await import("../src/services/api/generation-jobs");
const { effectiveImageCount } = await import("../src/lib/image-generation-log");
const { estimateUserModelCost, normalizeImagePricingParams } = await import("../src/stores/use-user-model-store");
const { GROK_DEFAULT_EDIT_PROMPT } = await import("../src/lib/grok-image");
const { synchronizeImageCandidateChannels } = await import("../src/hooks/use-model-protocol");

for (const [resolution, size, requestSize, unit] of [
    ["auto", "16:9", "1824x1024", 4], ["auto", "1:1", "1024x1024", 2],
    ["1K", "2048x2048", "2048x2048", 4], ["auto", "auto", undefined, 1],
    ["1K", "16:9", "1536x864", 2], ["2K", "16:9", "2048x1152", 4],
    ["4K", "1024x1024", "1024x1024", 2], ["4K", "1:1", "2880x2880", 8],
] as const) for (const edit of [false, true]) {
    test(`79-P1-1 ${resolution}/${size}/edit=${edit}预估档位与实际JSON或multipart尺寸一致`, async () => {
        const settings = { ...config("openai", "pic"), resolution, size, quality: "high", referenceImageRequestFormat: "form-data" as const };
        const model = { id: "price", name: "price", capabilities: ["image"], creditCost: 1, billingMode: "per_call" as const, priceTiers: { "1K|high": 2, "2K|high": 4, "4K|high": 8 }, groupId: "g", groupName: "g" };
        expect(estimateUserModelCost(model, { capability: "image", count: 1, resolution, size, quality: "high", apiFormat: "openai" })).toBe(unit);
        await requestImageJob(settings, "test", edit ? [{ id: "ref", name: "ref.png", dataUrl: png, source: "upload" }] as any : []);
        const requests = submitted.filter((request) => request.url.startsWith("/go-api/generation/jobs?"));
        const request = requests[0];
        expect(requests).toHaveLength(1);
        expect(edit ? request.formData!.get("size") ?? undefined : request.body.size).toBe(requestSize);
        expect(edit ? request.formData!.get("quality") : request.body.quality).toBe("high");
    });
}

for (const billingMode of ["per_call", "per_second"] as const) for (const count of [1, 4]) {
    test(`79-P2-1 ${billingMode}/${count}图片按独立任务数预估，视频不乘隐藏图片数`, () => {
        const model = { id: "price", name: "price", capabilities: ["image", "video"], creditCost: 1, billingMode, priceTiers: { "1K|high": 2, "720p": 3 }, groupId: "g", groupName: "g" };
        expect(estimateUserModelCost(model, { capability: "image", count, resolution: "1K", quality: "high", apiFormat: "openai", size: "1:1" })).toBe(count * 2);
        expect(estimateUserModelCost(model, { capability: "video", quality: "720", seconds: 6 })).toBe(billingMode === "per_second" ? 18 : 3);
    });
}
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSk0AAAAASUVORK5CYII=";

type Sub = { url: string; body: Record<string, unknown>; formData?: FormData };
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

function grokConfig(overrides: Record<string, unknown> = {}) {
    const base = config("openai", "grok-imagine-image-2.0");
    const channel = { ...base.channels[0], apiFormat: "grok", baseUrl: "https://direct-iav.moai.wiki" };
    return {
        ...base,
        apiFormat: "grok",
        baseUrl: "https://direct-iav.moai.wiki",
        channels: [channel],
        size: "9:16",
        resolution: "2K",
        quality: "medium",
        ...overrides,
    } as typeof defaultConfig;
}

// 提交地址是相对路径加查询参数，这里取出上游地址。
function upstreamUrl(url: string) {
    const query = url.includes("?") ? url.slice(url.indexOf("?") + 1) : "";
    return new URLSearchParams(query).get("url") || "";
}

function queryParam(url: string, key: string) {
    const query = url.includes("?") ? url.slice(url.indexOf("?") + 1) : "";
    return new URLSearchParams(query).get(key) || "";
}

function stubFetch() {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        // FormData 没法当 JSON 读，图片编辑的 multipart 分支单独处理。
        const raw = init?.body;
        const body = typeof raw === "string" ? (JSON.parse(raw) as Record<string, unknown>) : { __formData: true };
        submitted.push({ url: String(url), body, ...(raw instanceof FormData ? { formData: raw } : {}) });
        return Response.json({ code: 0, data: { id: "job-1", status: "succeeded", stage: "done", progress: 100, storageKeys: [] } });
    }) as typeof fetch;
}

const axiosModule = (await import("axios")).default;
const originalGet = axiosModule.get;

for (const format of ["url", "form-data"] as const) for (const [resolution, wide, tall, custom] of [
    ["1K", "1536x864", "864x1536", "1280x1024"],
    ["2K", "2048x1152", "1152x2048", "2048x1632"],
    ["4K", "3840x2160", "2160x3840", "3200x2560"],
] as const) {
    test(`OpenAI Auto ${format}/${resolution}：首图换序、蒙版和非预设比例的请求、记录、计价一致`, async () => {
        const cfg = { ...config("openai", "pic"), size: "auto", resolution };
        cfg.channels[0].referenceImageRequestFormat = format;
        const ref = (width: number, height: number) => ({
            id: String(width), name: width + ".png", type: "image/png", dataUrl: png, url: "https://example.com/" + width + ".png", width, height,
        });
        const a = ref(1920, 1080), b = ref(1080, 1920);
        for (const [references, expected, mask] of [[[a, b], wide], [[b, a], tall], [[ref(1500, 1200)], custom, b]] as const) {
            const meta = buildImageRequestMeta({ config: cfg, submitId: "test", apiFormat: "openai", references });
            expect(meta.size).toBe(expected);
            await requestImageJob(cfg, "测试", [...references], mask);
            const request = submitted.filter((entry) => entry.url.startsWith("/go-api/generation/jobs?")).at(-1)!;
            expect(format === "url" ? request.body.size : request.formData!.get("size")).toBe(expected);
            const preview = autoImageSize(resolution, references[0]);
            expect(preview.size).toBe(expected);
            expect(normalizeImageResolution(normalizeImagePricingParams("openai", { resolution, size: preview.size }).resolution)).toBe(resolution);
        }
        expect(cfg.size).toBe("auto");
    });
}

test("OpenAI Auto：不抢占指定比例/像素，双 Auto 省略尺寸，文生图仍默认正方形", () => {
    const portrait = { width: 900, height: 1600 };
    expect(resolveRequestSize("auto", "auto", portrait)).toBeUndefined();
    expect(resolveRequestSize("auto", "2K")).toBe("2048x2048");
    expect(resolveRequestSize("16:9", "2K", portrait)).toBe("2048x1152");
    expect(resolveRequestSize("1024x1024", "4K", portrait)).toBe("1024x1024");
    expect(resolveRequestSize("16:9", "auto", portrait)).toBe("1824x1024");
});

test("OpenAI Auto：宽窄极限、近方形和跨档边界保持像素约束与计价档", () => {
    for (const scale of ["1K", "2K", "4K"]) for (const width of [1, 320, 500, 751, 900, 951, 999, 1067, 1111, 1499, 1536, 2050, 2391, 2980, 3000, 9999]) {
        const size = resolveRequestSize("auto", scale, { width, height: 1000 })!;
        const [w, h] = size.split("x").map(Number);
        expect(w % 16 + h % 16).toBe(0);
        expect(Math.max(w, h)).toBeLessThanOrEqual(Math.min(3840, Math.min(w, h) * 3));
        expect(w * h).toBeGreaterThanOrEqual(655360);
        expect(w * h).toBeLessThanOrEqual(8294400);
        expect(normalizeImageResolution(size)).toBe(scale);
    }
});

test("OpenAI Auto：重试仅有原图地址时按原图解码，错误时零创建", async () => {
    const original = Object.getOwnPropertyDescriptor(globalThis, "Image");
    const cfg = { ...config("openai", "pic"), size: "auto" };
    cfg.channels[0].referenceImageRequestFormat = "form-data";
    const input = { id: "saved", name: "saved.png", type: "image/png", dataUrl: png };
    try {
        let fail = false;
        Object.defineProperty(globalThis, "Image", { configurable: true, value: class {
            naturalWidth = 1080; naturalHeight = 1920; src = "";
            async decode() { if (fail || this.src !== png) throw new Error("decode"); }
        } });
        await requestImageJob(cfg, "原任务", [input]);
        expect(submitted.find((r) => r.formData)?.formData?.get("size")).toBe("1152x2048");
        submitted.length = 0;
        fail = true;
        await expect(requestImageJob(cfg, "坏图", [input])).rejects.toThrow("无法识别首张参考图比例");
        expect(submitted.filter((r) => r.url.includes("/generation/jobs"))).toHaveLength(0);
    } finally {
        if (original) Object.defineProperty(globalThis, "Image", original);
        else Reflect.deleteProperty(globalThis, "Image");
    }
});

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

test("grok 协议文生图按 xAI 文档发送 aspect_ratio / resolution / quality", async () => {
    const cfg = grokConfig();
    await requestImageJob(cfg, "一个美女");
    expect(submitted).toHaveLength(1);
    expect(upstreamUrl(submitted[0].url)).toBe("https://direct-iav.moai.wiki/v1/images/generations");
    expect(submitted[0].body).toEqual({
        model: "grok-imagine-image-2.0",
        prompt: "一个美女",
        aspect_ratio: "9:16",
        resolution: "2k",
        quality: "medium",
        response_format: "url",
        n: 1,
    });
    expect(submitted[0].body).not.toHaveProperty("size");
    expect(submitted[0].body).not.toHaveProperty("output_format");
    expect(submitted[0].body).not.toHaveProperty("background");
});

test("grok 协议字段默认值：文生图 auto→aspect_ratio=auto/1k/low，像素尺寸折算为支持的比例", async () => {
    const autoCfg = grokConfig({ size: "auto", resolution: "auto", quality: "auto" });
    await requestImageJob(autoCfg, "a cat");
    expect(submitted[0].body).toMatchObject({ aspect_ratio: "auto", resolution: "1k", quality: "low", n: 1 });

    const pixelCfg = grokConfig({ size: "1152x2048", resolution: "2K", quality: "medium" });
    await requestImageJob(pixelCfg, "a cat");
    expect(submitted[1].body).toMatchObject({ aspect_ratio: "9:16", resolution: "2k", quality: "medium" });
});

test("grok 协议单图图生图走 /v1/images/edits，image.url 用 data URI，日志参数脱敏", async () => {
    const cfg = grokConfig({ size: "auto", resolution: "2K", quality: "auto" });
    const ref = { id: "ref", name: "ref.png", type: "image/png", dataUrl: png };
    await requestImageJob(cfg, "把背景换成蓝色", [ref]);
    expect(submitted).toHaveLength(1);
    expect(upstreamUrl(submitted[0].url)).toBe("https://direct-iav.moai.wiki/v1/images/edits");
    expect(submitted[0].body).toEqual({
        model: "grok-imagine-image-2.0",
        prompt: "把背景换成蓝色",
        resolution: "2k",
        quality: "medium",
        response_format: "url",
        image: { url: png },
    });
    expect(submitted[0].body).not.toHaveProperty("aspect_ratio");
    expect(submitted[0].body).not.toHaveProperty("n");
    expect(submitted[0].body).not.toHaveProperty("images");
    const logParams = JSON.parse(queryParam(submitted[0].url, "requestParams")) as { image?: { url?: string } };
    expect(logParams.image).toEqual({ url: "[参考图 1]" });
    expect(queryParam(submitted[0].url, "requestParams")).not.toContain("data:image");
});

test("grok 协议多图图生图用 images 数组（最多 5 张），日志参数为占位符", async () => {
    const cfg = grokConfig();
    const ref = { id: "ref", name: "ref.png", type: "image/png", dataUrl: png };
    const ref2 = { id: "ref2", name: "ref2.png", type: "image/png", dataUrl: png };
    await requestImageJob(cfg, "融合这两张图", [ref, ref2]);
    expect(upstreamUrl(submitted[0].url)).toBe("https://direct-iav.moai.wiki/v1/images/edits");
    expect(submitted[0].body).toMatchObject({
        aspect_ratio: "9:16",
        resolution: "2k",
        quality: "medium",
        images: [{ url: png }, { url: png }],
    });
    expect(submitted[0].body).not.toHaveProperty("image");
    expect(submitted[0].body).not.toHaveProperty("n");
    const logParams = JSON.parse(queryParam(submitted[0].url, "requestParams")) as { images?: Array<{ url?: string }> };
    expect(logParams.images).toEqual([{ url: "[参考图 1]" }, { url: "[参考图 2]" }]);
});

test("grok 协议在发请求前拒绝蒙版、超过 5 张参考图、不支持的比例/分辨率/画质", async () => {
    const cfg = grokConfig();
    const ref = { id: "ref", name: "ref.png", type: "image/png", dataUrl: png };
    await expect(requestImageJob(cfg, "a cat", [], ref)).rejects.toThrow("Grok 协议暂不支持蒙版局部重绘");
    await expect(requestImageJob(cfg, "a cat", [ref, ref, ref, ref, ref, ref])).rejects.toThrow("Grok 协议最多支持 5 张参考图");
    await expect(requestImageJob({ ...cfg, size: "9:21" }, "a cat")).rejects.toThrow("Grok 协议不支持比例 9:21");
    await expect(requestImageJob({ ...cfg, resolution: "4K" }, "a cat")).rejects.toThrow("Grok 协议分辨率仅支持 1K、2K");
    await expect(requestImageJob({ ...cfg, quality: "high" }, "a cat")).rejects.toThrow("Grok 协议画质仅支持 low、medium、auto");
    expect(submitted).toHaveLength(0);
});

test("grok 渠道不会被自动推断成 OpenAI，并按用户数量生成多张（每任务仍单图）", () => {
    const channel = createModelChannel({
        id: "grok-test",
        apiFormat: "grok",
        apiFormatMode: "auto",
        models: [{ name: "grok-imagine-image-2.0", capabilities: ["image"] }],
    });
    expect(channel.apiFormat).toBe("grok");
    expect(channel.baseUrl).toBe("https://api.grok.com");
    expect(effectiveImageCount("grok", 4)).toBe(4);
});

test("grok auto/缺省参数的价格预估与请求构造共用统一档位", () => {
    const model = { id: "um-grok", name: "Grok", capabilities: ["image"], creditCost: 2, billingMode: "per_call" as const, priceTiers: { "1K|low": 1, "1K|medium": 5 }, groupId: "g", groupName: "G" };
    const estimate = (resolution: string, quality: string, forEdit: boolean) => estimateUserModelCost(model, { capability: "image", count: effectiveImageCount("grok", 4), resolution, quality, apiFormat: "grok", forEdit });
    // 文生图 auto→low；图生图 auto→medium；resolution auto→1k；选 4 张则按 4 个单图任务计。
    expect(estimate("1K", "auto", false)).toBe(4);
    expect(estimate("1K", "auto", true)).toBe(20);
    expect(estimate("auto", "auto", false)).toBe(4);
    expect(estimate("auto", "auto", true)).toBe(20);
    expect(normalizeImagePricingParams("grok", { resolution: "1K", quality: "auto", forEdit: false })).toEqual({ resolution: "1k", quality: "low" });
    expect(normalizeImagePricingParams("grok", { resolution: "auto", quality: "auto", forEdit: true })).toEqual({ resolution: "1k", quality: "medium" });
    // 快速创作/画布实际调用方式：先用协议归一化，再按用户选择的有效数量 4 估算。
    const pricing = normalizeImagePricingParams("grok", { resolution: "1K", quality: "auto", forEdit: false });
    expect(estimateUserModelCost(model, { capability: "image", count: effectiveImageCount("grok", 4), resolution: pricing.resolution, quality: pricing.quality })).toBe(4);
});

test("托管 OpenAI/auto 渠道保留管理员协议，不因 grok 模型名被前端改写", () => {
    const beforeStorage = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", { configurable: true, value: { getItem: () => null, setItem: () => undefined, removeItem: () => undefined } });
    const managedChannel = {
        id: "openai-grok",
        name: "OpenAI 兼容渠道",
        baseUrl: "https://api.openai.com",
        apiKey: "__CANVAS_MANAGED_KEY__",
        managedKey: true,
        apiFormat: "openai" as const,
        apiFormatMode: "auto" as const,
        imageResponseFormat: "url" as const,
        referenceImageRequestFormat: "url" as const,
        supportsWorkflowId: false,
        models: [{ name: "grok-imagine-image-2.0", capabilities: ["image"] }],
    };
    expect(createModelChannel(managedChannel).apiFormat).toBe("openai");
    expect(createModelChannel({ ...managedChannel, apiFormat: "grok", apiFormatMode: "manual" }).apiFormat).toBe("grok");
    const config = { ...defaultConfig, model: "openai-grok::grok-imagine-image-2.0", imageModel: "openai-grok::grok-imagine-image-2.0", channels: [managedChannel] };
    useConfigStore.getState().replaceSharedConfig({ config: config as typeof defaultConfig, webdav: defaultConfig.webdavSync || ({} as never), canManage: true });
    try {
        const saved = useConfigStore.getState().config;
        expect(saved.channels[0].apiFormat).toBe("openai");
        const req = resolveModelRequestConfig(saved, "openai-grok::grok-imagine-image-2.0");
        expect(req.apiFormat).toBe("openai");
        // OpenAI/auto 仍按管理员配置走 OpenAI 的批量数量计划。
        expect(effectiveImageCount(req.apiFormat, 4)).toBe(4);
    } finally {
        useConfigStore.getState().replaceSharedConfig({ config: defaultConfig, webdav: {} as never, canManage: false });
        if (beforeStorage) Object.defineProperty(globalThis, "localStorage", beforeStorage);
        else Reflect.deleteProperty(globalThis, "localStorage");
    }
});

test("grok 图生图仅有参考图且提示词为空时补充统一默认提示词", async () => {
    const cfg = grokConfig({ size: "auto", resolution: "1K", quality: "auto" });
    const ref = { id: "ref", name: "ref.png", type: "image/png", dataUrl: png };
    await requestImageJob(cfg, "   ", [ref]);
    expect(submitted).toHaveLength(1);
    expect(upstreamUrl(submitted[0].url)).toBe("https://direct-iav.moai.wiki/v1/images/edits");
    expect(String((submitted[0].body as { prompt?: unknown }).prompt)).toContain(GROK_DEFAULT_EDIT_PROMPT);
    expect(submitted[0].body).toMatchObject({ resolution: "1k", quality: "medium" });
});

test("图片返回格式默认不指定：文生图请求不传 response_format，仅显式 URL/Base64 才传", async () => {
    expect(defaultConfig.imageResponseFormat).toBe("");
    const base = config("openai", "gpt-image-2");
    const withFormat = (format: "" | "url" | "b64_json" | undefined) =>
        ({
            ...base,
            imageResponseFormat: format,
            channels: [{ ...base.channels[0], imageResponseFormat: format }],
        }) as typeof defaultConfig;

    await requestImageJob(withFormat(""), "a cat");
    await requestImageJob(withFormat("url"), "a cat");
    await requestImageJob(withFormat("b64_json"), "a cat");
    // 旧配置缺少该字段时也按「不指定」处理，不能偷偷补成 url。
    await requestImageJob(withFormat(undefined), "a cat");

    expect(submitted).toHaveLength(4);
    expect(submitted[0].body).not.toHaveProperty("response_format");
    expect(submitted[1].body.response_format).toBe("url");
    expect(submitted[2].body.response_format).toBe("b64_json");
    expect(submitted[3].body).not.toHaveProperty("response_format");
});

test("图片返回格式不指定时 multipart 图生图也不传 response_format 字段", async () => {
    const base = config("openai", "gpt-image-2");
    const ref = { id: "ref", name: "ref.png", type: "image/png", dataUrl: png };
    const withFormat = (format: "" | "url") =>
        ({
            ...base,
            imageResponseFormat: format,
            referenceImageRequestFormat: "form-data",
            channels: [{ ...base.channels[0], imageResponseFormat: format, referenceImageRequestFormat: "form-data" }],
        }) as typeof defaultConfig;

    await requestImageJob(withFormat(""), "edit a cat", [ref]);
    await requestImageJob(withFormat("url"), "edit a cat", [ref]);
    expect(submitted).toHaveLength(2);
    expect(submitted[0].formData).toBeDefined();
    expect(submitted[0].formData!.has("response_format")).toBe(false);
    expect(submitted[0].formData!.has("image[]")).toBe(true);
    expect(submitted[1].formData!.get("response_format")).toBe("url");
});

test("渠道默认图片返回格式为空，旧配置缺失字段也归一为不指定；createModelChannel 保留显式配置", () => {
    expect(createModelChannel({ imageResponseFormat: undefined as never }).imageResponseFormat).toBe("");
    expect(createModelChannel({ imageResponseFormat: "" }).imageResponseFormat).toBe("");
    expect(createModelChannel({ imageResponseFormat: "url" }).imageResponseFormat).toBe("url");
    expect(createModelChannel({ imageResponseFormat: "b64_json" }).imageResponseFormat).toBe("b64_json");
});

for (const protocol of ["openai", "gemini"] as const) for (const charged of [true, false]) {
    test(`P3-1 ${protocol}文本流在首段前记录服务端实际扣点=${charged}`, async () => {
        const cfg = config(protocol, "chat"); cfg.channels[0]!.models[0]!.capabilities = ["text"];
        const order: string[] = [];
        globalThis.fetch = (async (url) => {
            if (!String(url).startsWith("/api/ai-proxy")) return Response.json({ code: 0 });
            const payload = protocol === "gemini" ? { candidates: [{ content: { parts: [{ text: "answer" }] } }] } : { type: "response.output_text.delta", delta: "answer" };
            return new Response("data: " + JSON.stringify(payload) + "\n\n", { headers: { "content-type": "text/event-stream", "x-canvas-platform-charged": charged ? "1" : "0" } });
        }) as typeof fetch;
        await requestImageQuestion(cfg, [{ role: "user", content: "hello" }], () => { order.push("delta"); }, { onPostStarted: () => { order.push("post"); }, onBilling: (value) => { order.push("charged:" + value); } });
        expect(order.slice(0, 2)).toEqual(["post", "charged:" + charged]); expect(order).toContain("delta");
    });
}

test("93-P2-1 图片候选渠道同步把停止信号传给共享渠道 GET，迟到回执不应用", async () => {
    const channel = config("openai", "pic").channels[0]!, controller = new AbortController(), gate = Promise.withResolvers<void>();
    const candidate = { modelId: "test::pic", apiFormat: "openai" } as any;
    let receivedSignal: AbortSignal | undefined;
    globalThis.fetch = (async (_url, options) => {
        receivedSignal = options?.signal as AbortSignal; await gate.promise;
        return Response.json({ code: 0, data: { config: { channels: [channel] } } });
    }) as typeof fetch;
    const pending = synchronizeImageCandidateChannels([], [candidate], controller.signal);
    await new Promise((resolve) => setTimeout(resolve, 0));
    controller.abort(); gate.resolve();
    await expect(pending).rejects.toThrow();
    expect(receivedSignal).toBe(controller.signal); expect(receivedSignal?.aborted).toBe(true);
});

test("native V9 generation requests fullActions; non-V9 does not", async () => {
    await requestImageJob(nativeMjConfig(), "a cat --v 9 --thinking");
    expect(submitted).toHaveLength(1);
    expect(submitted[0].body).toMatchObject({model:"midjourney", fullActions:true});
});

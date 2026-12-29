import { expect, test } from "bun:test";
import { buildVideoConfig, planVideoCandidates } from "../src/lib/video-config";
import { miniMaxSizes, videoTier } from "../src/lib/media-size";
import { requestVideoJob } from "../src/services/api/video";
import { defaultConfig, type AiConfig } from "../src/stores/use-config-store";
import { estimateUserModelCost, type UserModelItem } from "../src/stores/use-user-model-store";

async function capture(format: AiConfig["apiFormat"], size: string, seconds: string, vquality: string, multipart = false, raw = false) {
    const channel = {
        id: "c", name: "c", apiFormat: format, baseUrl: "https://example.invalid/v1", apiKey: "test",
        referenceImageRequestFormat: multipart ? "form-data" : "url", models: [{ name: "video", capabilities: ["video"] }],
    };
    const originalConfig = { ...defaultConfig, model: "video", size, vquality, videoSeconds: seconds, channels: [channel] } as AiConfig;
    const config = raw ? originalConfig : buildVideoConfig(originalConfig, "video");
    const original = globalThis.fetch;
    let body;
    try {
        globalThis.fetch = (async (_url, options) => {
            const payload = options!.body;
            body = payload instanceof FormData ? Object.fromEntries(payload.entries()) : JSON.parse(String(payload));
            return Response.json({ code: 429, msg: "captured" }, { status: 429 });
        }) as typeof fetch;
        await requestVideoJob(config, "test");
    } catch (error) {
        if (!(error instanceof Error) || error.message !== "captured") throw error;
    } finally {
        globalThis.fetch = original;
    }
    return body;
}

test("快速创作 OpenAI JSON / multipart 保留 1–30 秒和真实比例", async () => {
    for (const form of [false, true]) {
        for (const seconds of ["1", "20", "25", "30"]) {
            const body = await capture("openai", "1:1", seconds, "720", form);
            expect(body).toMatchObject({ seconds, duration: form ? seconds : Number(seconds), size: "720x720", aspect_ratio: "1:1" });
        }
        expect(await capture("openai", "9:16", "25", "1080", form)).toMatchObject({ size: "1080x1920", aspect_ratio: "9:16" });
    }
});

test("SD 方形视频保持 1:1，不支持的比例不得悄悄切回 16:9", async () => {
    expect((await capture("sd", "1:1", "30", "720")).parameters).toMatchObject({ ratio: "1:1", duration: 30 });
    await expect(capture("sd", "3:2", "6", "720")).rejects.toThrow("不支持当前比例");
});

test("MiniMax 24 个预设、固定档位与自定义尺寸的实际请求和预估一致", async () => {
    for (const [ratio, sizes] of Object.entries(miniMaxSizes)) {
        for (const [tier, pixels] of Object.entries(sizes)) {
            const body = await capture("minimax", ratio, "30", tier);
            expect(body).toMatchObject({ size: pixels, seconds: "30" });
            expect(videoTier("minimax", pixels, "720")).toBe(tier);
        }
    }
    expect(videoTier("minimax", "1:1", "768", "model-1080p")).toBe("1080");
    expect(await capture("minimax", "16:9", "25", "1080", true)).toMatchObject({ size: "1920x1088", seconds: "25" });
    expect(await capture("minimax", "1:1", "6", "4K")).toMatchObject({ size: "4K", aspect_ratio: "1:1" });
});

test("画布像素预设：SD 及 MiniMax 高清保持原方向，SD 不支持的自定义像素不提交", async () => {
    for (const [size, ratio] of [["1024x1792", "9:16"], ["1792x1024", "16:9"], ["720x1280", "9:16"], ["1024x1024", "1:1"]]) {
        expect((await capture("sd", size, "6", "720")).parameters.ratio).toBe(ratio);
        expect((await capture("minimax", size, "6", "2K")).aspect_ratio).toBe(ratio);
        expect((await capture("minimax", size, "6", "4K", true)).aspect_ratio).toBe(ratio);
    }
    await expect(capture("sd", "900x1200", "6", "720")).rejects.toThrow("不支持当前比例");
});

test("MiniMax 换候选只保留同价档，后备可选档位模型继承首选固定档位", () => {
    const channels = ["movie-768p", "movie-2K", "movie-768p", "movie"].map((name, index) => ({
        id: "c" + index, apiFormat: "minimax", models: [{ name, capabilities: ["video"] }],
    }));
    const models = channels.map(c => c.id + "::" + c.models[0].name);
    const config = { ...defaultConfig, model: models[0], channels, vquality: "1080", size: "1:1" } as AiConfig;
    const plan = planVideoCandidates(config, models);
    expect(plan.models).toEqual([models[0], models[2], models[3]]);
    expect(plan.config.vquality).toBe("768");
    expect(() => planVideoCandidates(config, [models[1]])).toThrow("当前清晰度没有可用渠道");
    expect(planVideoCandidates({ ...config, model: models[1] }, models).models).toEqual([models[1], models[3]]);
});

test("画布切协议不经页面预处理：真实 API 请求与预估统一使用目标协议清晰度", async () => {
    const prices = { "720p": 3, "1080p": 4, "2K": 8, "4K": 10 };
    const model = { creditCost: 2, billingMode: "per_second", priceTiers: prices } as UserModelItem;
    for (const format of ["openai", "sd"] as const) {
        for (const [stored, tier] of [["2K", "1080"], ["4K", "1080"], ["768", "720"], ["768p", "720"], ["720p", "720"]]) {
            for (const form of format === "openai" ? [false, true] : [false]) {
                const body = await capture(format, "9:16", "6", stored, form, true);
                const expected = tier + "p";
                if (format === "openai") expect(body).toMatchObject({ resolution: expected, size: tier + "x" + (tier === "1080" ? "1920" : "1280"), aspect_ratio: "9:16", seconds: "6" });
                else expect(body.parameters).toMatchObject({ resolution: expected, ratio: "9:16", duration: 6 });
                const preview = videoTier(format, "9:16", stored);
                expect(preview).toBe(tier);
                expect(estimateUserModelCost(model, { capability: "video", seconds: 6, quality: preview })).toBe(prices[expected] * 6);
            }
        }
    }
    // 归一化只针对所选协议；不能把仍在使用 MiniMax 的高清请求降级。
    for (const tier of ["2K", "4K"]) {
        expect((await capture("minimax", "9:16", "6", tier, false, true)).size).toBe(tier);
        expect(videoTier("minimax", "9:16", tier)).toBe(tier);
    }
});

test("58-P2-1 MiniMax 预设与自定义像素都按 768p 匹配，JSON/multipart 保留原始尺寸", async () => {
    const names = ["movie-768p", "movie-1080p", "movie-2K"];
    const channels = names.map((name, i) => ({
        id: "custom-c" + i, name: "test", apiFormat: "minimax", baseUrl: "https://example.invalid/v1", apiKey: "test",
        referenceImageRequestFormat: "url", models: [{ name, capabilities: ["video"] }],
    })) as AiConfig["channels"];
    const models = channels.map((c, i) => c.id + "::" + names[i]);
    const originalFetch = globalThis.fetch;
    try {
        for (const [size, expected] of [["3:4", "896x1184"], ["896x1184", "896x1184"], ["768x1024", "768x1024"], ["768x1366", "768x1366"]]) {
            for (const form of [false, true]) {
                const config = { ...defaultConfig, model: models[0], channels, size, vquality: "768", videoSeconds: "6" };
                const plan = planVideoCandidates(config, models);
                expect(plan.models).toEqual([models[0]]);
                expect(videoTier("minimax", size, "768")).toBe("768");
                let sent: Record<string, unknown> | undefined;
                globalThis.fetch = (async (_url, options) => {
                    sent = options!.body instanceof FormData ? Object.fromEntries(options!.body.entries()) : JSON.parse(String(options!.body));
                    return Response.json({ code: 402, msg: "captured" }, { status: 402 });
                }) as typeof fetch;
                const request = { ...plan.config, channels: channels.map((c) => ({ ...c, referenceImageRequestFormat: form ? "form-data" : "url" })) } as AiConfig;
                await expect(requestVideoJob(request, "test")).rejects.toThrow("captured");
                expect(sent).toMatchObject({ model: "movie-768p", size: expected, seconds: "6" });
                const uiTier = videoTier("minimax", size, "768", "movie-768p");
                expect(uiTier).toBe("768");
            }
        }
    } finally { globalThis.fetch = originalFetch; }
});

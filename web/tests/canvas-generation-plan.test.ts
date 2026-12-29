import { expect, test } from "bun:test";

import { resolveCanvasImagePlan } from "../src/lib/canvas/canvas-generation-plan";

// 第四轮复核：画布候选渠道第一次查询失败（resolveUserModelCandidates 网络异常时返回空数组）后，
// 不能退回旧协议的批量数量继续创建多个任务；候选只解析一次，数量与实际提交复用同一份结果。
test("画布用户模型候选首次查询失败：直接报错停止，不按旧数量回退；恢复后只按真实协议固定 1 个任务", async () => {
    let lookups = 0;
    const resolveCandidates = async () => {
        lookups += 1;
        if (lookups === 1) return [];
        return [{ modelId: "one::mj", apiFormat: "midjourney_ii" }];
    };
    await expect(resolveCanvasImagePlan({ model: "um:mj", requestedCount: 4, channels: [], resolveCandidates })).rejects.toThrow("这个模型暂时没有可用渠道");
    expect(lookups).toBe(1);

    const plan = await resolveCanvasImagePlan({ model: "um:mj", requestedCount: 4, channels: [], resolveCandidates });
    expect(plan).toEqual({ models: ["one::mj"], count: 1 });
    expect(lookups).toBe(2);
});

test("画布普通协议与 Grok 按用户数量，MJ II 固定 1；管理员渠道模型按渠道协议判断", async () => {
    const normal = await resolveCanvasImagePlan({
        model: "um:gpt",
        requestedCount: 4,
        channels: [],
        resolveCandidates: async () => [{ modelId: "one::gpt", apiFormat: "openai" }],
    });
    expect(normal).toEqual({ models: ["one::gpt"], count: 4 });

    const grok = await resolveCanvasImagePlan({
        model: "um:grok",
        requestedCount: 4,
        channels: [],
        resolveCandidates: async () => [{ modelId: "one::grok-imagine-image-2.0", apiFormat: "grok" }],
    });
    expect(grok).toEqual({ models: ["one::grok-imagine-image-2.0"], count: 4 });

    const channel = await resolveCanvasImagePlan({
        model: "cred::mj_imagine",
        requestedCount: 4,
        channels: [{ id: "cred", apiFormat: "midjourney_ii" }],
        resolveCandidates: async () => [],
    });
    expect(channel).toEqual({ models: ["cred::mj_imagine"], count: 1 });
});

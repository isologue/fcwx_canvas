import { expect, test } from "bun:test";

import { defaultConfig } from "../src/stores/use-config-store";
import { buildGenerationConfig } from "../src/lib/canvas/canvas-generation-helpers";
import { buildImageGenerationMetadata } from "../src/lib/canvas/canvas-node-factory";
import { midjourneyRequestSpeed } from "../src/services/api/image";
import { midjourneySpeedLabel } from "../src/lib/midjourney-actions";
import { userModelMjFastMultiplier } from "../src/stores/use-user-model-store";
import { createGenerationJob } from "../src/services/api/generation-jobs";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";

const imageNode = (metadata: CanvasNodeData["metadata"]): CanvasNodeData => ({
    id: "n1",
    type: CanvasNodeType.Image,
    title: "测速节点",
    position: { x: 0, y: 0 },
    width: 100,
    height: 100,
    metadata,
});

test("Midjourney 速度请求参数只对原生协议生效", () => {
    expect(midjourneyRequestSpeed({ apiFormat: "midjourney_native", mjSpeed: "fast" })).toBe("fast");
    expect(midjourneyRequestSpeed({ apiFormat: "midjourney_native", mjSpeed: "relax" })).toBe("relax");
    expect(midjourneyRequestSpeed({ apiFormat: "midjourney_native" })).toBe("relax");
    expect(midjourneyRequestSpeed({ apiFormat: "midjourney_ii", mjSpeed: "fast" })).toBeUndefined();
    expect(midjourneyRequestSpeed({ apiFormat: "openai", mjSpeed: "fast" })).toBeUndefined();
});

test("Fast 按钮文案展示用户模型倍率，缺省按 2 倍", () => {
    expect(midjourneySpeedLabel("relax", 2)).toBe("Relax");
    expect(midjourneySpeedLabel("fast", 2)).toBe("Fast ×2");
    expect(midjourneySpeedLabel("fast", 1.5)).toBe("Fast ×1.50");
    expect(midjourneySpeedLabel("fast", 2.25)).toBe("Fast ×2.25");
    expect(midjourneySpeedLabel("fast", 0)).toBe("Fast ×2");
});

test("用户模型 Fast 倍率解析：缺省/非法按 2，合法保留", () => {
    expect(userModelMjFastMultiplier(undefined)).toBe(2);
    expect(userModelMjFastMultiplier({ mjFastMultiplier: 1.5 })).toBe(1.5);
    expect(userModelMjFastMultiplier({ mjFastMultiplier: 10 })).toBe(10);
    expect(userModelMjFastMultiplier({ mjFastMultiplier: 0 })).toBe(2);
    expect(userModelMjFastMultiplier({ mjFastMultiplier: 99 })).toBe(2);
});

test("画布节点级 mjSpeed 覆盖全局配置，并写入生成元数据供重试沿用", () => {
    const globalConfig = { ...defaultConfig, imageModel: "um:mj", model: "um:mj", mjSpeed: "relax" as const };
    const fastNode = imageNode({ mjSpeed: "fast" });
    expect(buildGenerationConfig(globalConfig, fastNode, "image").mjSpeed).toBe("fast");
    expect(buildGenerationConfig({ ...globalConfig, mjSpeed: "fast" }, imageNode({}), "image").mjSpeed).toBe("fast");
    expect(buildGenerationConfig(globalConfig, imageNode({}), "image").mjSpeed).toBe("relax");
    const meta = buildImageGenerationMetadata("generation", { ...globalConfig, mjSpeed: "fast" }, 1, []);
    expect(meta.mjSpeed).toBe("fast");
    expect(meta.model).toBe("um:mj");
});

test("创建任务请求把 speed=fast 传给服务端，不带时查询串没有 speed", async () => {
    const originalFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (input: string | URL | Request) => {
        urls.push(String(input));
        return new Response(
            JSON.stringify({
                code: 0,
                data: {
                    id: "job-1",
                    kind: "image",
                    model: "um:mj",
                    status: "queued",
                    stage: "queued",
                    progress: 0,
                    resultKind: "",
                    result: null,
                    storageKeys: null,
                    errorMessage: "",
                    byok: false,
                    createdAt: "",
                    finishedAt: null,
                },
            }),
            { status: 200, headers: { "content-type": "application/json" } },
        );
    }) as typeof fetch;
    try {
        const base = {
            kind: "image" as const,
            model: "um:mj",
            url: "https://anymodelx.com/v1/midjourney/tasks",
            body: { model: "midjourney", prompt: "a cat" },
            credentialId: "cred",
            userModelId: "um",
        };
        await createGenerationJob({ ...base, speed: "fast" });
        expect(urls[0]).toContain("/go-api/generation/jobs?");
        expect(urls[0]).toContain("speed=fast");
        await createGenerationJob(base);
        expect(urls[1]).not.toContain("speed=");
    } finally {
        globalThis.fetch = originalFetch;
    }
});

import { expect, test } from "bun:test";
import { compactImageLogTraces, canPollImageItem } from "../src/lib/image-generation-log";
import type { GeneratedImage, GenerationLog, ImageGenerationLogItem } from "../src/types/image-generation";

// 图片资源恢复由后端生成任务 + jobId 续查负责。
// 这里覆盖仍然有效的两条：切页暂停的可续查判定，以及历史记录压缩不丢关键信息。

const image: GeneratedImage = { id: "image", dataUrl: "", storageKey: "image:result", width: 1, height: 1, bytes: 68, durationMs: 0 };
const waiting = (): ImageGenerationLogItem => ({ id: "slot", status: "waiting", taskCreatedAt: 123, task: { id: "task", model: "test", provider: "openai" } as ImageGenerationLogItem["task"] });
const log = (item: ImageGenerationLogItem): GenerationLog => ({ id: "log", items: [item], images: [], createdAt: 100 } as unknown as GenerationLog);

test("waiting items with a recoverable task stay pollable, saved results do not", () => {
    expect(canPollImageItem(waiting())).toBe(true);
    // 已经拿到图片的条目不该再轮询。
    expect(canPollImageItem({ ...waiting(), image })).toBe(false);
    // 已失败或被明确拒绝的条目也不该继续轮询。
    expect(canPollImageItem({ ...waiting(), status: "failed" })).toBe(false);
    expect(canPollImageItem({ ...waiting(), error: "内容被拒绝" })).toBe(false);
});

test("history compacts binary traces without losing images, task identity or error details", () => {
    const binary = "A".repeat(8192);
    const error = "内容被拒绝：请修改提示词";
    const original = log({
        ...waiting(),
        image: { ...image, dataUrl: `data:image/png;base64,${binary}` },
        requestParams: { prompt: "参考图", image: `data:image/png;base64,${binary}` },
        responseResult: { data: [{ b64_json: binary }], error: { message: error } },
        task: { ...waiting().task!, createResponse: { data: binary } },
    });
    const compact = compactImageLogTraces(original);
    expect(compact.items[0].image).toEqual(original.items[0].image);
    expect(compact.items[0].task?.id).toBe("task");
    expect((compact.items[0].responseResult as any).error.message).toBe(error);
    expect((compact.items[0].responseResult as any).data[0].b64_json).toContain("base64 内容已省略");
    expect((compact.items[0].requestParams as any).prompt).toBe("参考图");
    expect(JSON.stringify(compact.items[0].task)).not.toContain(binary);
    expect((original.items[0].responseResult as any).data[0].b64_json).toBe(binary);
    expect(compactImageLogTraces(compact)).toEqual(compact);
});

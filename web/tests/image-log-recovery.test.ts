import { expect, test } from "bun:test";
import { compactImageLogTraces, canPollImageItem, effectiveImageCount, imageJobExtraItems, PAGE_SWITCH_PAUSE_NOTICE, planInterruptedImageItem } from "../src/lib/image-generation-log";
import type { GeneratedImage, GenerationLog, ImageGenerationLogItem } from "../src/types/image-generation";
import { defaultConfig } from "../src/stores/use-config-store";

// 图片资源恢复由后端生成任务 + jobId 续查负责。
// 这里覆盖仍然有效的两条：切页暂停的可续查判定，以及历史记录压缩不丢关键信息。

const image: GeneratedImage = { id: "image", dataUrl: "", storageKey: "image:result", width: 1, height: 1, bytes: 68, durationMs: 0 };
const waiting = (): ImageGenerationLogItem => ({ id: "slot", status: "waiting", taskCreatedAt: 123, task: { id: "task", model: "test", provider: "openai" } as ImageGenerationLogItem["task"] });
const log = (item: ImageGenerationLogItem): GenerationLog => ({ id: "log", config: { ...defaultConfig }, items: [item], images: [], createdAt: 100 } as unknown as GenerationLog);

test("waiting items with a recoverable task stay pollable, saved results do not", () => {
    expect(canPollImageItem(waiting())).toBe(true);
    // 已经拿到图片的条目不该再轮询。
    expect(canPollImageItem({ ...waiting(), image })).toBe(false);
    // 已失败或被明确拒绝的条目也不该继续轮询。
    expect(canPollImageItem({ ...waiting(), status: "failed" })).toBe(false);
    expect(canPollImageItem({ ...waiting(), error: "内容被拒绝" })).toBe(false);
});

test("leaving the page keeps the task waiting, explicit stop or cancel cancels the backend task", () => {
    // 切页面/卸载中断：任务仍在服务端跑，保留 jobId 标成等待，回来续查，不能取消后台任务。
    expect(planInterruptedImageItem({ explicitStop: false, itemCanceled: false, hasJobId: true })).toEqual({ cancelBackend: false, status: "waiting", error: undefined, notice: PAGE_SWITCH_PAUSE_NOTICE });
    // 用户点停止或取消单条：取消服务端任务并落失败。
    expect(planInterruptedImageItem({ explicitStop: true, itemCanceled: false, hasJobId: true })).toEqual({ cancelBackend: true, status: "failed", error: "已取消生成", notice: undefined });
    expect(planInterruptedImageItem({ explicitStop: false, itemCanceled: true, hasJobId: true })).toEqual({ cancelBackend: true, status: "failed", error: "已取消生成", notice: undefined });
    // 还没提交成功就被中断：没有 jobId 可续查，落失败让用户重试。
    expect(planInterruptedImageItem({ explicitStop: false, itemCanceled: false, hasJobId: false })).toEqual({ cancelBackend: false, status: "failed", error: "生成已中断，请重试", notice: undefined });
    expect(planInterruptedImageItem({ explicitStop: true, itemCanceled: false, hasJobId: false })).toEqual({ cancelBackend: false, status: "failed", error: "已取消生成", notice: undefined });
    // POST 已开始但还没拿到 jobId：中断不能落普通失败，保留 creating + submitId 交给恢复核对。
    expect(planInterruptedImageItem({ explicitStop: false, itemCanceled: false, hasJobId: false, postStarted: true })).toEqual({
        cancelBackend: false, status: "creating", error: undefined, notice: "提交结果待确认，回来继续核对…", cancelPending: false,
    });
    expect(planInterruptedImageItem({ explicitStop: true, itemCanceled: false, hasJobId: false, postStarted: true })).toEqual({
        cancelBackend: false, status: "creating", error: undefined, notice: "取消待确认：正在按提交标识核对原任务…", cancelPending: true,
    });
});

test("Midjourney II / 原生协议 always use a single task even when the hidden count is 4", () => {
    expect(effectiveImageCount("midjourney_ii", 4)).toBe(1);
    expect(effectiveImageCount("midjourney_native", 4)).toBe(1);
    expect(effectiveImageCount("midjourney_ii", 1)).toBe(1);
    // 其它协议（含旧 midjourney）仍按用户设置的数量；切回普通模型不丢原来的偏好。
    expect(effectiveImageCount("openai", 4)).toBe(4);
    expect(effectiveImageCount("midjourney", 4)).toBe(4);
    expect(effectiveImageCount(undefined, 3)).toBe(3);
});

test("extra job images are appended once and refresh/recovery does not duplicate them", () => {
    const jobItems = [
        { storageKey: "a", bytes: 1, mimeType: "image/png" },
        { storageKey: "b", bytes: 1, mimeType: "image/png" },
    ];
    const existing: ImageGenerationLogItem[] = [{ id: "main", status: "success", image: { id: "a", dataUrl: "", storageKey: "a", durationMs: 0, width: 0, height: 0, bytes: 1 } }];
    const extras = imageJobExtraItems(existing, "main", jobItems, 10);
    expect(extras.map((item) => item.image?.storageKey)).toEqual(["b"]);
    // 恢复时记录里已经有 b：不能再追加一次。
    expect(imageJobExtraItems([...existing, ...extras], "main", jobItems, 10)).toEqual([]);
    // 主条目自身不参与去重；没有现有记录时只补除第一张外的候选图。
    expect(imageJobExtraItems([], "main", jobItems, 10).map((item) => item.image?.storageKey)).toEqual(["b"]);
});

test("Midjourney action source survives history compaction so retry can resubmit the same action", () => {
    const action = { taskId: "task-A", customId: "MJ::JOB::upsample::1::hash", label: "U1" };
    const compact = compactImageLogTraces(log({ ...waiting(), status: "failed", error: "上游失败", mjAction: action } as ImageGenerationLogItem));
    expect(compact.items[0].mjAction).toEqual(action);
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


test("V9 draft retains every one of the 24 previews on recovery", () => {
    const results = Array.from({length:24},(_,i)=>({storageKey:`draft-${i+1}`, bytes:1,mimeType:"image/png"}));
    const existing: ImageGenerationLogItem[] = [{id:"main",status:"success",image:{...image,storageKey:"draft-1"}}];
    const extras = imageJobExtraItems(existing,"main",results,10);
    expect(extras).toHaveLength(23);
    expect(extras[22].image?.storageKey).toBe("draft-24");
    expect(imageJobExtraItems([...existing,...extras],"main",results,10)).toEqual([]);
});

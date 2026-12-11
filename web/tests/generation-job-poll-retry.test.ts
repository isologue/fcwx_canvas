import { expect, test } from "bun:test";
import { GENERATION_QUERY_UNAVAILABLE, GENERATION_WAIT_EXPIRED, isGenerationUnfinishedError } from "../src/services/api/generation-jobs";

/**
 * 「前端没拿到结果」不等于「生成失败」。
 *
 * 两种情况都必须保留 jobId 让调用方稍后接管，而不是走生成失败分支：
 * ① 任务状态查询暂时失败（网络抖动 / 5xx）；
 * ② 前端等待到期，但任务仍在服务端排队或执行（服务端可配排队 24 小时、执行 12 小时）。
 *
 * 任务已在服务端扣点执行，一旦判定为 failed 就清掉 jobId，
 * 页面显示失败而后台照样出图扣费，用户重新生成会二次消费。
 *
 * 注意：这里不替换 axios 模块。`mock.module("axios", ...)` 会污染同一进程内
 * 其它测试文件（它们依赖真实 axios 的 isCancel/isAxiosError 等成员），
 * 曾导致 canvas 的 Gemini 蒙版用例失败。轮询重试行为由调用方契约+手工验收覆盖。
 */

test("查询异常被标记为可识别类型，调用方据此保留 jobId", () => {
    const queried = new Error(`${GENERATION_QUERY_UNAVAILABLE}:暂时查询不到生成结果，任务可能仍在服务端执行，请稍后重试`);
    expect(isGenerationUnfinishedError(queried)).toBe(true);
});

test("前端等待到期也要保留可恢复状态，不能判失败", () => {
    // 服务端排在 24 小时、执行 12 小时时，任务可能超过前端等待上限仍在 running。
    // 这一类超时同样必须让 jobId 保留下来以便之后接管。
    const expired = new Error(`${GENERATION_WAIT_EXPIRED}:等待生成结果超时，任务可能仍在服务端执行，请稍后重试`);
    expect(isGenerationUnfinishedError(expired)).toBe(true);
});

test("真正的生成失败不会被误判成未完成状态", () => {
    // 后端明确返回终态失败时，必须走生成失败分支（清任务、按失败展示）。
    for (const message of ["上游响应不是有效的媒体文件", "队列等待超时，点数已退回", "生成任务失败，点数已退回", "内容拒绝", "生成任务失败"]) {
        expect(isGenerationUnfinishedError(new Error(message))).toBe(false);
    }
});

test("非 Error 值不被当成未完成状态", () => {
    expect(isGenerationUnfinishedError("字符串错误")).toBe(false);
    expect(isGenerationUnfinishedError(undefined)).toBe(false);
    expect(isGenerationUnfinishedError(null)).toBe(false);
});

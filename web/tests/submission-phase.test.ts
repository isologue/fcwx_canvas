import { expect, test } from "bun:test";

import { createSubmitId, isPendingSubmitCurrent, isPersistedPreparingSubmission, isStalePendingSnapshotForItem, preparingInterruptedItemPatch, submitIdIssuedAt } from "../src/lib/generation-submit";

test("submitId 签发时间与准备阶段识别：preparing 未发 POST 可判中断", () => {
    const prepared = { status: "creating", submissionPhase: "preparing", requestMeta: { submitId: createSubmitId(1000) } };
    expect(submitIdIssuedAt(prepared.requestMeta.submitId)).toBe(1000);
    expect(isPersistedPreparingSubmission(prepared)).toBe(true);
    expect(isPersistedPreparingSubmission({ ...prepared, jobId: "job-A" })).toBe(false);
    expect(isPersistedPreparingSubmission({ ...prepared, submissionPhase: "submitting" })).toBe(false);
    expect(isPersistedPreparingSubmission({ status: "failed", submissionPhase: "preparing" })).toBe(false);
});

test("异步核对版本：只有同一 submitId、creating 且未准备中断的条目才允许写回", () => {
    const submitId = createSubmitId(1000);
    const current = { status: "creating", submissionPhase: "submitting", requestMeta: { submitId } };
    expect(isPendingSubmitCurrent(current, submitId)).toBe(true);
    expect(isPendingSubmitCurrent({ ...current, requestMeta: { submitId: createSubmitId(2000) } }, submitId)).toBe(false);
    expect(isPendingSubmitCurrent({ ...current, jobId: "job-A" }, submitId)).toBe(false);
    expect(isPendingSubmitCurrent({ ...current, status: "success" }, submitId)).toBe(false);
    expect(isPendingSubmitCurrent({ ...current, submissionPhase: "preparing" }, submitId)).toBe(false);
});

test("旧快照不得覆盖更新提交/已有 jobId/成功/准备中的条目；新快照可补旧日志", () => {
    const oldId = createSubmitId(1000);
    const newId = createSubmitId(2000);
    // 旧 A 快照遇到已重试成功的 B（或有 B jobId）：不得接回/覆盖。
    expect(isStalePendingSnapshotForItem(oldId, { status: "success", jobId: "job-B", requestMeta: { submitId: newId } })).toBe(true);
    expect(isStalePendingSnapshotForItem(oldId, { status: "waiting", jobId: "job-B", requestMeta: { submitId: newId } })).toBe(true);
    expect(isStalePendingSnapshotForItem(oldId, { status: "failed", requestMeta: { submitId: newId } })).toBe(true);
    // 旧快照遇到正在 submitting 的新 B：不得覆盖。
    expect(isStalePendingSnapshotForItem(oldId, { status: "creating", submissionPhase: "submitting", requestMeta: { submitId: newId } })).toBe(true);
    // 新 B 快照遇到仍停在旧 A 的失败日志（落库延迟兜底）：允许接回，但已有 jobId/成功时不行。
    expect(isStalePendingSnapshotForItem(newId, { status: "failed", requestMeta: { submitId: oldId } })).toBe(false);
    expect(isStalePendingSnapshotForItem(newId, { status: "failed", jobId: "job-A", requestMeta: { submitId: oldId } })).toBe(true);
    expect(isStalePendingSnapshotForItem(newId, { status: "success", requestMeta: { submitId: oldId } })).toBe(true);
    // 准备阶段未发 POST：快照直接清理，由条目恢复标中断。
    expect(isStalePendingSnapshotForItem(newId, { status: "creating", submissionPhase: "preparing", requestMeta: { submitId: newId } })).toBe(true);
    // 同版本但已有 jobId/成功也不应再被快照覆盖。
    expect(isStalePendingSnapshotForItem(newId, { status: "waiting", jobId: "job-B", requestMeta: { submitId: newId } })).toBe(true);
    // preparing 中断已清掉旧提交号并落 failed：旧快照不能把它复活成 creating。
    expect(isStalePendingSnapshotForItem(newId, { status: "failed" })).toBe(true);
});

test("preparing 中断补丁清旧提交号、保留其它元信息，取消场景给已取消文案", () => {
    const patch = preparingInterruptedItemPatch({ requestMeta: { model: "Grok 图像", quality: "medium", submitId: "old-prep-submit" }, cancelPending: false });
    expect(patch.status).toBe("failed");
    expect(patch.error).toBe("生成准备已中断，请重试");
    expect(patch.requestMeta).toMatchObject({ model: "Grok 图像", quality: "medium" });
    expect(patch.requestMeta.submitId).toBeUndefined();
    const canceled = preparingInterruptedItemPatch({ requestMeta: { submitId: "old-prep-submit" }, cancelPending: true });
    expect(canceled.error).toBe("已取消生成");
});

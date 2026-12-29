/**
 * 一次生成提交的标识与反馈时间点。
 * submitId 带毫秒时间戳（base36），服务端在幂等记录被清理后仍能拒绝过期的旧键。
 */
export const SUBMIT_SLOW_MS = 800;
export const SUBMIT_CONFIRM_MS = 3_000;
export const SUBMIT_VERIFY_MS = 15_000;
export const SUBMIT_UNCERTAIN_MS = 30_000;

export function createSubmitId(now = Date.now()) {
    const random = typeof crypto !== "undefined" && typeof crypto.randomUUID === "function"
        ? crypto.randomUUID().replace(/-/g, "").slice(0, 16)
        : Math.random().toString(36).slice(2, 12) + Math.random().toString(36).slice(2, 8);
    return `${now.toString(36)}-${random}`;
}

/** 一次点击创建多个任务时，每个任务使用独立的子键（仍共享同一个时间戳前缀）。 */
export function childSubmitId(base: string, index: number) {
    return `${base}:${index}`;
}

export type SubmissionFeedback = {
    /** 当前按钮/占位主文案。 */
    label: string;
    /** 是否仍处于不可再次提交的锁定阶段。 */
    locked: boolean;
    /** 是否应显示"请勿重复点击"类弱提示。 */
    slow: boolean;
    /** 当前阶段（供 aria-busy 与样式）。 */
    stage: "preparing" | "submitting" | "verifying" | "accepted" | "rejected";
};

export type GenerationSubmissionState = {
    phase: SubmissionFeedback["stage"];
    submitId: string;
    startedAt: number;
    error?: string;
};

export function submissionFeedback(stage: SubmissionFeedback["stage"], elapsedMs: number): SubmissionFeedback {
    if (stage === "preparing") {
        if (elapsedMs >= SUBMIT_SLOW_MS) return { stage, label: "正在准备参数…", locked: true, slow: true };
        return { stage, label: "正在准备…", locked: true, slow: false };
    }
    if (stage === "submitting") {
        if (elapsedMs >= SUBMIT_UNCERTAIN_MS) return { stage, label: "提交结果待确认", locked: true, slow: true };
        if (elapsedMs >= SUBMIT_VERIFY_MS) return { stage, label: "提交结果核对中…", locked: true, slow: true };
        if (elapsedMs >= SUBMIT_CONFIRM_MS) return { stage, label: "请勿重复点击，正在确认…", locked: true, slow: true };
        if (elapsedMs >= SUBMIT_SLOW_MS) return { stage, label: "网络较慢，仍在提交…", locked: true, slow: true };
        return { stage, label: "正在提交…", locked: true, slow: false };
    }
    if (stage === "verifying") {
        if (elapsedMs >= SUBMIT_UNCERTAIN_MS) return { stage, label: "提交结果待确认", locked: true, slow: true };
        return { stage, label: "提交结果核对中…", locked: true, slow: true };
    }
    if (stage === "accepted") return { stage, label: "再生成一组", locked: false, slow: false };
    return { stage, label: "生成", locked: false, slow: false };
}

type PendingImageLike = { status: string; jobId?: string; requestMeta?: { submitId?: string } };
type PendingMediaLike = { status: string; jobId?: string; meta?: { submitId?: string } };
export type PendingSubmissionLogLike = {
    items?: PendingImageLike[];
    videos?: PendingMediaLike[];
    files?: PendingMediaLike[];
    audios?: PendingMediaLike[];
};

/**
 * 未确认提交（有 submitId、无 jobId）必须全局检查所有记录与所有媒体类型：
 * 只检查当前 activeLog/当前 mode 会在切到“新建”或别的模式后放开新 submitId，旧请求晚到即重复扣费。
 */
export function hasUnresolvedSubmissions(logs: PendingSubmissionLogLike[], activeMedia: PendingMediaLike[][] = []): boolean {
    const mediaPending = (list?: PendingMediaLike[]) => (list || []).some((item) => item.status === "pending" && !item.jobId && Boolean(item.meta?.submitId));
    return logs.some((log) =>
        (log.items || []).some((item) => item.status === "creating" && !item.jobId && Boolean(item.requestMeta?.submitId))
        || mediaPending(log.videos)
        || mediaPending(log.files)
        || mediaPending(log.audios),
    ) || activeMedia.some(mediaPending);
}

/** submitId 前缀里的签发毫秒数（子键 `base:index` 也取 base）；无法解析返回 null。 */
export function submitIdIssuedAt(submitId?: string): number | null {
    const base = (submitId || "").split(":")[0];
    const prefix = base.split("-")[0];
    if (!prefix || !/^[0-9a-z]+$/i.test(prefix)) return null;
    const value = Number.parseInt(prefix, 36);
    return Number.isFinite(value) && value > 0 ? value : null;
}

/** 持久化记录仍是准备阶段：尚未切到 submitting，POST 一定还没发出。 */
export function isPersistedPreparingSubmission(item: { status?: string; jobId?: string; submissionPhase?: string }): boolean {
    return !item.jobId && item.status === "creating" && item.submissionPhase === "preparing";
}

/** 异步核对完成后，条目仍是同一提交且未拿到 jobId 才允许写回结果。 */
export function isPendingSubmitCurrent(
    item: { requestMeta?: { submitId?: string }; jobId?: string; status?: string; submissionPhase?: string },
    submitId: string,
): boolean {
    return !item.jobId
        && item.status === "creating"
        && item.submissionPhase !== "preparing"
        && item.requestMeta?.submitId === submitId;
}

/**
 * 旧待提交快照是否必须放弃，不能覆盖当前条目：
 * 已有 jobId/已成功、准备阶段未发 POST、或条目已经是更新的提交号。
 */
export function isStalePendingSnapshotForItem(
    snapshotSubmitId: string,
    item: { requestMeta?: { submitId?: string }; jobId?: string; status?: string; submissionPhase?: string },
): boolean {
    if (item.jobId || item.status === "success" || item.status === "rendering") return true;
    if (isPersistedPreparingSubmission(item)) return true;
    const current = item.requestMeta?.submitId;
    // preparing 中断恢复会清掉旧提交号并把条目置为 failed；此后再读到的旧快照绝不能把它复活成 creating。
    if (!current) return item.status === "failed";
    if (current === snapshotSubmitId) return false;
    const snapshotAt = submitIdIssuedAt(snapshotSubmitId);
    const currentAt = submitIdIssuedAt(current);
    if (snapshotAt !== null && currentAt !== null) return snapshotAt <= currentAt;
    return true;
}

/**
 * 持久化为 preparing 的条目已证明从未发 POST：恢复时判中断可重试，并清掉旧提交号，
 * 避免重试复用该提交号后撞上 preparing 恢复阶段留下的去重标记（真正回执不确定仍必须复用）。
 */
export function preparingInterruptedItemPatch(item: { requestMeta?: { submitId?: string }; cancelPending?: boolean }) {
    const requestMeta = clearSubmitIdMetadata(item.requestMeta);
    return {
        status: "failed" as const,
        error: item.cancelPending ? "已取消生成" : "生成准备已中断，请重试",
        notice: undefined,
        jobId: undefined,
        cancelPending: false,
        submissionPhase: undefined,
        requestMeta,
    };
}

/** 服务端明确 410 过期后清掉失效提交号；其它元信息保留，用户主动重试才会拿到新号。 */
export function clearSubmitIdMetadata<T extends { submitId?: string }>(meta?: T): Omit<T, "submitId"> {
    const next = { ...(meta || {}) } as T;
    delete next.submitId;
    return next as Omit<T, "submitId">;
}

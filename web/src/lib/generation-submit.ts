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

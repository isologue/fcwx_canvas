import { clearSubmitIdMetadata, createSubmitId } from "@/lib/generation-submit";
import { removePendingGeneration } from "@/lib/generation-pending-store";
import { isNonRetryableGenerationError } from "@/lib/generation-retry";
import { cancelGenerationJob, classifyGenerationSubmissionFailure, generationJobFailure, generationJobItemUrl, generationJobItems, isGenerationUnfinishedError, isJobFinished, pollGenerationBySubmitId, waitGenerationJob, type GenerationJobView, type MediaJobOptions } from "@/services/api/generation-jobs";
import { importEditableFileUrls } from "@/services/api/editable-files";
import { storageFileUrl } from "@/services/storage-url";
import type { EditableFileResult } from "@/types/file-generation";
import type { GenerationLog, ItemRequestMeta, LogMediaResult, MediaRetryContext } from "@/types/image-generation";

export const mediaFields = { video: "videos", file: "files", audio: "audios" } as const;
export type MediaKind = keyof typeof mediaFields;
export type MediaTarget = { logId: string; kind: MediaKind; id: string };
type MediaPatch = Partial<LogMediaResult>;
type Attempt = { controller: AbortController; postStarted: boolean; checking?: string; detach?: () => void };
type MediaStore = {
    userId?: string;
    read: (logId: string) => GenerationLog | undefined;
    put: (target: MediaTarget, item: LogMediaResult) => void;
    save: (logId: string) => Promise<void>;
    settled?: (submitId: string) => void;
    mounted: () => boolean;
    sameUser?: () => boolean;
    handoff: (target: MediaTarget, submitId: string, patch: MediaPatch) => void;
};
type Submission = {
    meta: ItemRequestMeta;
    prepare: () => Promise<MediaRetryContext>;
    candidates: () => Promise<string[]>;
    request: (model: string, input: MediaRetryContext, options: MediaJobOptions) => Promise<{ job: GenerationJobView }>;
    onAccepted?: () => void;
};

const jobs = { cancelGenerationJob, pollGenerationBySubmitId, waitGenerationJob, removePendingGeneration };
// 旧页与重进页面同时拿到任务号时共用取消请求。仅交接终态，不缓存失败的请求。
const cancelReceipts = new Map<string, Promise<GenerationJobView | null>>();
const cancelDelays = [1000, 2000, 4000, 8000];
const expiredError = "原提交已过期，请重新发起";

async function mediaResult(kind: MediaKind, item: LogMediaResult, job: GenerationJobView): Promise<MediaPatch> {
    const items = generationJobItems(job);
    const name = (item.retryContext?.prompt.slice(0, 20) || (kind === "audio" ? "音频" : "文件")).replace(/\s+/g, "-");
    if (kind !== "file") {
        const first = items[0];
        if (!first) throw new Error("任务已完成，但没有返回媒体文件");
        return { storageKey: first.storageKey, url: generationJobItemUrl(first), name: kind === "audio" ? `${name}.${item.meta?.kind || "mp3"}` : undefined };
    }
    const type = item.retryContext?.fileKind || (item.meta?.kind === "psd" || item.meta?.kind === "svg" ? item.meta.kind : "ppt");
    const primary = items.find((entry) => entry.role !== "zip");
    const zip = items.find((entry) => entry.role === "zip");
    const raw = (job.result ?? {}) as EditableFileResult & { id?: string; result?: EditableFileResult };
    const primaryURL = raw.result?.primary_url || raw.primary_url || "";
    const zipURL = raw.result?.zip_url || raw.zip_url;
    if (!primary && !primaryURL) throw new Error("任务已完成，但没有返回主文件");
    // 已有站内产物时绝不重复转存。只有上游地址时保留原有下载兜底。
    const stored = primary ? null : await importEditableFileUrls(raw.id || job.id, type, primaryURL, zipURL).catch(() => null);
    const storageKey = primary?.storageKey || stored?.primary?.storageKey;
    const zipStorageKey = zip?.storageKey || stored?.zip?.storageKey;
    return {
        name: `${name}.${type === "ppt" ? "pptx" : type}`, storageKey, zipStorageKey,
        url: storageKey ? storageFileUrl(storageKey) : primaryURL,
        zipUrl: zipStorageKey ? storageFileUrl(zipStorageKey) : zipURL,
    };
}

// 每个页面实例独立持有控制器。所有异步写回都检查原会话、条目及本次提交号，不读取正在浏览的会话。
export function createMediaGeneration(store: MediaStore, api = jobs) {
    const running = new Map<string, Attempt>();
    const cancelling = new Set<string>();
    const handedOff = new Set<string>();
    const resumed = new Set<string>();
    const keyOf = ({ logId, kind, id }: MediaTarget) => JSON.stringify([logId, kind, id]);
    const read = ({ logId, kind, id }: MediaTarget) => store.read(logId)?.[mediaFields[kind]]?.find((entry) => entry.id === id);
    const settled = (submitId?: string) => {
        if (!submitId) return;
        store.settled?.(submitId);
        void api.removePendingGeneration(submitId);
    };

    function owner(target: MediaTarget, submitId?: string, taskCreatedAt = read(target)?.taskCreatedAt) {
        const current = () => {
            const item = read(target);
            return item?.status === "pending" && item.meta?.submitId === submitId && item.taskCreatedAt === taskCreatedAt ? item : undefined;
        };
        const patch = (changes: MediaPatch, save = true) => {
            const item = current();
            if (!item) return;
            if (!store.mounted()) {
                const key = JSON.stringify([submitId, taskCreatedAt]);
                if (submitId && !item.jobId && !handedOff.has(key) && (changes.jobId || changes.status === "failed")) {
                    handedOff.add(key);
                    store.handoff(target, submitId, { ...changes, taskCreatedAt });
                }
                return;
            }
            store.put(target, { ...item, ...changes });
            if (save) void store.save(target.logId).catch(() => undefined);
        };
        const fail = (error: string, clear = false) => {
            const item = current();
            if (!item) return;
            settled(submitId);
            patch({ status: "failed", cancelPending: false, submissionPhase: undefined, error, meta: clear ? clearSubmitIdMetadata(item.meta) : item.meta });
        };
        const finish = async (job: GenerationJobView) => {
            const item = current();
            if (!item || item.jobId !== job.id || !store.mounted()) return;
            if (job.status !== "succeeded") return fail(job.status === "cancelled" ? "已取消生成" : generationJobFailure(job));
            try {
                const result = await mediaResult(target.kind, item, job);
                patch({ ...result, status: "success", cancelPending: false, error: undefined, progress: 100, resultReceivedAt: Date.now() });
            } catch (error) {
                fail(error instanceof Error ? error.message : "读取生成结果失败");
            }
        };
        const cancelJob = async (jobId: string) => {
            // 切页只结束 UI 所有权，不能撤回用户已明确发出的取消。旧实例不写回整条日志。
            const stillRequested = () => {
                const item = current();
                return item?.cancelPending && (!item.jobId || item.jobId === jobId) && store.sameUser?.() !== false;
            };
            if (!stillRequested() || cancelling.has(jobId)) return;
            const key = store.userId ? JSON.stringify([store.userId, submitId, jobId]) : "";
            cancelling.add(jobId);
            try {
                for (let attempt = 0; ; attempt++) {
                    const request = cancelReceipts.get(key) || api.cancelGenerationJob(jobId).catch(() => null);
                    if (key) cancelReceipts.set(key, request);
                    const job = await request;
                    const terminal = job?.id === jobId && isJobFinished(job);
                    if (key && cancelReceipts.get(key) === request) {
                        if (!terminal || store.mounted() || !stillRequested()) cancelReceipts.delete(key);
                        else setTimeout(() => { if (cancelReceipts.get(key) === request) cancelReceipts.delete(key); }, 120_000);
                    }
                    if (!stillRequested()) return;
                    if (terminal) return await finish(job);
                    const delay = cancelDelays[attempt];
                    patch({ cancelPending: true, error: delay ? "取消确认中…" : "取消确认失败，请稍后再次点击取消或刷新页面" });
                    if (!delay) return;
                    await new Promise((resolve) => setTimeout(resolve, delay));
                    if (!stillRequested()) return;
                }
            } finally {
                cancelling.delete(jobId);
            }
        };
        const progress = (job: GenerationJobView) => {
            const item = current();
            if (item?.jobId === job.id && !item.cancelPending && (item.progress !== job.progress || item.error)) patch({ progress: job.progress, error: undefined }, false);
        };
        const bind = (job: GenerationJobView) => {
            settled(submitId);
            patch({ jobId: job.id, submissionPhase: undefined, progress: job.progress, error: undefined, meta: { ...(current()?.meta || {}), platformCharged: job.platformCharged, byok: Boolean(job.byok) } });
        };
        const recover = async (signal: AbortSignal, onAccepted?: () => void) => {
            let item = current();
            if (!item) return;
            if (!item.jobId) {
                if (!submitId || item.submissionPhase === "preparing") return fail(item.cancelPending ? "已取消生成" : "生成准备已中断，请重试", true);
                const result = await api.pollGenerationBySubmitId(submitId, { signal }).catch(() => ({ status: "timeout" as const }));
                item = current();
                if (!item || store.sameUser?.() === false) return;
                if (!store.mounted()) {
                    if (item.cancelPending && result.status === "found") {
                        bind(result.job);
                        await cancelJob(result.job.id);
                    }
                    return;
                }
                // 核对期间旧页面的 POST 回执可能已经被新页面接管。
                if (item.jobId) return recover(signal);
                if (result.status === "expired") {
                    void api.removePendingGeneration(submitId);
                    return fail(expiredError, true);
                }
                if (result.status !== "found") {
                    patch({ error: item.cancelPending ? "取消待确认，请刷新继续核对" : "提交结果待确认，请刷新继续核对" });
                    return;
                }
                void api.removePendingGeneration(submitId);
                bind(result.job);
                if (!signal.aborted) onAccepted?.();
                if (isJobFinished(result.job)) return finish(result.job);
                item = current();
            }
            if (!item?.jobId) return;
            if (item.cancelPending) return cancelJob(item.jobId);
            if (signal.aborted || !store.mounted()) return;
            try {
                const job = await api.waitGenerationJob(item.jobId, { signal, onProgress: progress });
                if (!signal.aborted) await finish(job);
            } catch {
                if (!signal.aborted) patch({ error: "暂时查询不到结果，请稍后刷新" });
            }
        };
        return { current, patch, fail, finish, cancelJob, progress, bind, recover };
    }

    async function start(target: MediaTarget, submission: Submission) {
        const previous = read(target);
        const key = keyOf(target);
        if (!store.mounted() || (previous && (previous.status !== "failed" || previous.cancelPending))) return;
        // 原回执可能在只读查号结束前就已确认失败；不要用旧查询锁住明确可重试的条目。
        if (running.has(key) && !previous) return;
        running.get(key)?.controller.abort();
        const attempt: Attempt = { controller: new AbortController(), postStarted: false };
        // 不可中断的候选查询、日志写入或 POST 不能锁住下一次操作；旧回执仍按原提交号交接。
        const detached = new Promise<void>((resolve) => {
            attempt.detach = () => {
                if (running.get(key) !== attempt) return;
                running.delete(key);
                attempt.controller.abort();
                resolve();
            };
        });
        running.set(key, attempt);
        try {
            await Promise.race([submit(target, submission, attempt, previous), detached]);
        } finally {
            if (running.get(key) === attempt) running.delete(key);
        }
    }

    async function submit(target: MediaTarget, submission: Submission, attempt: Attempt, previous?: LogMediaResult) {
        const { id, logId } = target;
        const { signal } = attempt.controller;
        // 未确认的请求保持 pending，只能走 recover。允许重试的都是已明确结束的意图。
        let submitId = submission.meta.submitId || createSubmitId();
        const taskCreatedAt = Date.now();
        let state = owner(target, submitId, taskCreatedAt);
        const meta = { ...submission.meta, submitId };
        store.put(target, { id, status: "pending", submissionPhase: "preparing", meta, taskCreatedAt, retryContext: previous?.retryContext });
        try {
            const input = previous?.retryContext || await submission.prepare();
            if (signal.aborted || !state.current()) return;
            state.patch({ retryContext: input }, false);
            await store.save(logId);
            if (signal.aborted || !state.current()) return;
            const candidates = await submission.candidates();
            if (!candidates.length) throw new Error("这个模型暂时没有可用渠道，请联系管理员");
            for (const [index, model] of candidates.entries()) {
                if (signal.aborted || !state.current() || !store.mounted()) return;
                attempt.postStarted = false;
                if (index > 0) {
                    submitId = createSubmitId();
                    state.patch({ submissionPhase: "preparing", meta: { ...meta, submitId } }, false);
                    state = owner(target, submitId, taskCreatedAt);
                    await store.save(logId);
                }
                if (signal.aborted || !state.current()) return;
                let saving = false;
                try {
                    const result = await submission.request(model, input, {
                        signal, submitId, logId, itemId: id, taskCreatedAt,
                        onBeforePost: async () => {
                            if (signal.aborted || !store.mounted() || !state.current()) throw new Error("生成准备已中断");
                            saving = true;
                            state.patch({ submissionPhase: "submitting", meta: { ...submission.meta, submitId } }, false);
                            await store.save(logId);
                            if (signal.aborted || !store.mounted() || !state.current()) throw new Error("生成准备已中断");
                            saving = false;
                        },
                        onPostStarted: () => { attempt.postStarted = true; },
                        onSubmitted: (job) => {
                            if (state.current()?.jobId) return;
                            state.bind(job);
                            if (!signal.aborted && store.mounted()) submission.onAccepted?.();
                            if (state.current()?.cancelPending) void state.cancelJob(job.id);
                        },
                        onProgress: state.progress,
                    });
                    if (!signal.aborted) await state.finish(result.job);
                    return;
                } catch (error) {
                    const item = state.current();
                    if (!item) return;
                    const failure = classifyGenerationSubmissionFailure(error, { signalAborted: signal.aborted });
                    if (item.jobId) {
                        if (signal.aborted || isGenerationUnfinishedError(error)) return;
                        throw error;
                    }
                    if (!attempt.postStarted && signal.aborted) return;
                    if (failure === "expired") return state.fail(expiredError, true);
                    if (failure === "uncertain" || failure === "conflict" || (attempt.postStarted && failure !== "rejected")) {
                        // 手动刷新 / 取消已接管，不能重复查号或释放新操作的锁。
                        if (!signal.aborted && store.mounted()) {
                            attempt.detach = undefined;
                            await state.recover(signal, submission.onAccepted);
                        }
                        return;
                    }
                    if (saving || signal.aborted || index === candidates.length - 1 || isNonRetryableGenerationError(error)) throw error;
                }
            }
        } catch (error) {
            state.fail(error instanceof Error ? error.message : "生成失败");
        } finally {
            if (!attempt.postStarted && signal.aborted) state.fail("生成准备已中断", state.current()?.submissionPhase === "preparing");
        }
    }

    async function resume(target: MediaTarget, manual = false) {
        const item = read(target);
        const id = keyOf(target);
        if (!item || item.status !== "pending") return;
        const active = running.get(id);
        if (active) {
            if (!manual || item.jobId || !active.postStarted || !active.detach) return;
            // 刷新只读旁查，不中断仍可能明确拒绝并换候选的 POST。查到原任务后才接管。
            if (!item.cancelPending) {
                const submitId = item.meta?.submitId;
                if (!submitId || active.checking === submitId) return;
                active.checking = submitId;
                const state = owner(target, submitId);
                const result = await api.pollGenerationBySubmitId(submitId).catch(() => null);
                if (active.checking === submitId) active.checking = undefined;
                const latest = state.current();
                if (!latest || latest.jobId || latest.cancelPending || !store.mounted() || running.get(id) !== active || !active.detach) return;
                if (result?.status === "expired") {
                    active.detach();
                    void api.removePendingGeneration(submitId);
                    return state.fail(expiredError, true);
                }
                if (result?.status !== "found") return;
                void api.removePendingGeneration(submitId);
                state.bind(result.job);
                if (isJobFinished(result.job)) {
                    active.detach();
                    return state.finish(result.job);
                }
            }
            active.detach();
        }
        const key = id + ":" + (item.jobId || item.meta?.submitId || "") + ":" + Boolean(item.cancelPending) + ":" + item.taskCreatedAt;
        if (!manual && resumed.has(key)) return;
        resumed.add(key);
        const controller = new AbortController();
        running.set(id, { controller, postStarted: true });
        if (item.cancelPending) controller.abort();
        try {
            await owner(target, item.meta?.submitId).recover(controller.signal);
        } finally {
            if (running.get(id)?.controller === controller) running.delete(id);
        }
    }

    function cancel(target: MediaTarget) {
        const item = read(target);
        if (!item || item.status !== "pending") return;
        const state = owner(target, item.meta?.submitId);
        const attempt = running.get(keyOf(target));
        attempt?.controller.abort();
        if (!item.jobId && (item.submissionPhase === "preparing" || attempt?.postStarted === false)) {
            state.fail("已取消生成", item.submissionPhase === "preparing");
            attempt?.detach?.();
            return;
        }
        state.patch({ cancelPending: true, error: "取消待确认，正在核对任务…" });
        if (item.jobId) return state.cancelJob(item.jobId);
        return resume(target, true);
    }

    return { start, resume, cancel, dispose: () => { running.forEach(({ controller }) => controller.abort()); running.clear(); } };
}

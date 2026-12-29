import axios from "axios";
import { removePendingGeneration, savePendingGeneration, saveRejectedGeneration } from "@/lib/generation-pending-store";
import { useUserStore } from "@/stores/use-user-store";
import { useCreditStore } from "@/stores/use-credit-store";

/**
 * 后端生成任务客户端。
 *
 * 非流式生成（图片 / 视频 / 音频 / 可编辑文件）提交给服务端后由服务端持有执行：
 * 浏览器只拿到 jobId，之后轮询状态即可。切页、刷新、关闭都不会中断任务，
 * 结果也已经由服务端转存到本站存储，前端直接用 storageKey 展示。
 *
 * 提交接口直接接收「本来要发给上游的原始请求体」，上游地址和渠道线索走查询参数，
 * 因此不需要在这里按各家协议重新实现一遍请求体序列化。
 */
export type GenerationJobStatus = "queued" | "running" | "succeeded" | "failed" | "cancelled";
export type GenerationJobKind = "image" | "video" | "audio" | "file";

export type GenerationJobItem = {
    storageKey: string;
    bytes: number;
    mimeType: string;
    width?: number;
    height?: number;
    url?: string;
    role?: string;
};

export type GenerationJobView = {
    id: string;
    kind: GenerationJobKind;
    model: string;
    status: GenerationJobStatus;
    stage: string;
    progress: number;
    resultKind: string;
    result: unknown;
    storageKeys: GenerationJobItem[] | null;
    errorMessage: string;
    /** 仅 REQUIRES_REVIEW 失败任务返回上游任务号；同时会拼进 errorMessage 供用户保留。 */
    reviewTaskId?: string;
	/** true 表示这次生成用的是用户自己的 MOAI 额度，不扣平台点数。 */
	byok: boolean;
	/** 服务端建任务时是否实际扣过平台点数；不从当前模型价格推测。 */
	platformCharged?: boolean;
	/** 仅 Midjourney 原生任务返回：relax / fast；动作任务继承源任务。 */
	midjourneyMode?: "relax" | "fast";
	/** 本次提交的幂等键；旧任务没有。 */
	submitId?: string;
	createdAt: string;
    finishedAt: string | null;
};

export type GenerationJobMidjourneyButton = { customId: string; label: string; operation?: string };
/** Midjourney II：上游任务号与可执行动作（U1–U4 放大、V1–V4 变体等）。 */
export type GenerationJobMidjourneyActions = { taskId: string; buttons: GenerationJobMidjourneyButton[] };

/** 从任务结果里取 Midjourney 动作信息，非 MJ 任务返回 null。 */
export function generationJobMidjourney(job: GenerationJobView): GenerationJobMidjourneyActions | null {
    const result = job.result;
    if (!result || typeof result !== "object") return null;
    const mj = (result as { mj?: unknown }).mj;
    if (!mj || typeof mj !== "object") return null;
    const record = mj as { taskId?: unknown; buttons?: unknown };
    const taskId = typeof record.taskId === "string" ? record.taskId : "";
    const buttons = Array.isArray(record.buttons)
        ? record.buttons.flatMap((item) => {
              if (!item || typeof item !== "object") return [];
              const entry = item as { customId?: unknown; label?: unknown; operation?: unknown };
              if (typeof entry.customId !== "string" || !entry.customId) return [];
              return [{ customId: entry.customId, label: typeof entry.label === "string" ? entry.label : "", ...(typeof entry.operation === "string" && entry.operation ? { operation: entry.operation } : {}) }];
          })
        : [];
    if (!taskId && !buttons.length) return null;
    return { taskId, buttons };
}

/** 提交任务的入参：请求体由调用方按现有协议构造，服务端原样重放。 */
export type CreateGenerationJobInput = {
    kind: GenerationJobKind;
    model: string;
    /** 上游目标地址（未包代理的真实地址）。 */
    url: string;
    method?: "POST" | "PUT";
    /** JSON 对象或 FormData；原样作为请求体发送。 */
    body?: unknown;
    /** 上游要求的鉴权头；托管渠道带占位符即可，本地渠道带用户自己的密钥。 */
    headers?: Record<string, string>;
    /** 托管密钥 ID，服务端据此注入真实密钥并做「密钥 + 模型」候选校验。 */
    credentialId?: string;
    /** 用户模型 ID，决定按哪个定价扣点。 */
    userModelId?: string;
    pricingVersion?: string;
    /** MJ 本次已展示并确认的付款方式和点数，服务端只比较、不据此决定扣费。 */
    billingConfirmation?: { byok: boolean; points: number };
	/** 只写进调用日志，不参与计费。 */
	requestParams?: unknown;
	/** 仅 Midjourney 原生任务：Relax / Fast；不传按 relax，其它协议传 fast 会被拒绝。 */
	speed?: "relax" | "fast";
	/** 一次明确点击的幂等键：同键同请求返回原任务，不重复扣点。 */
	submitId?: string;
	/** 仅写入本地待提交快照的日志归属，用于异常恢复时接回原图片条目；不发送上游。 */
	logId?: string;
	itemId?: string;
    /** 快速创作条目的操作版本，仅用于本机中断恢复，不发送到服务端。 */
    taskCreatedAt?: number;
};

export type MediaJobOptions = {
    signal?: AbortSignal;
    submitId?: string;
    logId?: string;
    itemId?: string;
    taskCreatedAt?: number;
    onBeforePost?: () => Promise<void>;
    onPostStarted?: () => void;
    onSubmitted?: (job: GenerationJobView) => void;
    onProgress?: (job: GenerationJobView) => void;
};

type CreateGenerationJobOptions = {
    signal?: AbortSignal;
    /** 快照保存完成并复查信号后、真正 POST 前调用；调用方据此持久化“submitting”阶段。 */
    onBeforePost?: () => void | Promise<void>;
    /** 仅在保存完待提交快照、复查 signal 后、真正 fetch POST 前触发。 */
    onPostStarted?: () => void;
    /** 测试注入慢速快照保存；生产使用真实 IndexedDB 持久化。 */
    savePending?: typeof savePendingGeneration;
    removePending?: typeof removePendingGeneration;
};

export type GenerationSubmissionErrorKind = "rejected" | "uncertain" | "conflict" | "expired" | "not_found" | "in_progress";

/**
 * 提交阶段的错误分类：只有 rejected 能确定未创建、可直接重试/换候选；
 * uncertain / in_progress 表示服务端可能已建任务，必须保留 submitId 去核对，不能自动重发。
 */
export class GenerationSubmissionError extends Error {
    readonly kind: GenerationSubmissionErrorKind;
    readonly status?: number;

    constructor(kind: GenerationSubmissionErrorKind, message: string, status?: number) {
        super(message);
        this.name = "GenerationSubmissionError";
        this.kind = kind;
        this.status = status;
    }
}

export function isSubmissionUncertain(error: unknown) {
    return error instanceof GenerationSubmissionError && (error.kind === "uncertain" || error.kind === "in_progress");
}

/**
 * 提交失败统一分类（普通图片 runSlot 与 MJ 动作 executeMjAction 共用同一顺序）：
 * 1. 回执不确定/处理中 → 必须按 submitId 核对，不能重发；
 * 2. 明确过期/拒绝/未找到 → 没有任务，直接失败；
 * 3. 409 冲突 → 先核对该键是否已有任务；
 * 4. 其余才按中止信号、查询超时等错误处理。
 * 调用方再结合取消意图：明确拒绝优先于“已取消待确认”，回执不确定则持久化取消意图。
 */
export type GenerationSubmissionFailureKind = "uncertain" | "expired" | "conflict" | "rejected" | "aborted" | "unfinished" | "error";

export function classifyGenerationSubmissionFailure(error: unknown, context: { signalAborted: boolean }): GenerationSubmissionFailureKind {
    if (isSubmissionUncertain(error)) return "uncertain";
    if (error instanceof GenerationSubmissionError) {
        if (error.kind === "expired") return "expired";
        if (error.kind === "conflict") return "conflict";
        if (error.kind === "rejected" || error.kind === "not_found") return "rejected";
    }
    if (context.signalAborted) return "aborted";
    if (isGenerationUnfinishedError(error)) return "unfinished";
    return "error";
}

/** 仅结构化 expired（明确 410/提交号过期）才算；401 登录过期、断网等 uncertain 绝不能清提交号。 */
export function isExpiredSubmissionError(error: unknown): error is GenerationSubmissionError {
    return error instanceof GenerationSubmissionError && error.kind === "expired";
}

const JOB_POLL_INTERVAL_MS = 1_500;
/**
 * 前端等待上限要覆盖服务端最坏情况（排队 + 执行），否则任务还在跑就被前端判失败。
 * 服务端把两项都做成可配置：排队上限最多 86400 秒（24 小时）、
 * 执行上限最多 43200 秒（12 小时），这里按服务端上限取，再加 5 分钟余量。
 *
 * 即便真的超过了这个上限也不能判定任务失败——超时只是「前端不再等」，
 * 服务端可能仍在执行并结算，见下方 waitGenerationJob 的超时处理。
 */
const JOB_QUEUE_TIMEOUT_SECONDS = 86_400;
const JOB_RUN_TIMEOUT_SECONDS = 43_200;
const JOB_POLL_TIMEOUT_MS = (JOB_QUEUE_TIMEOUT_SECONDS + JOB_RUN_TIMEOUT_SECONDS + 300) * 1_000;
/** 调用日志参数走查询参数，太长会撑爆 URL，超出部分直接丢掉。 */
const JOB_REQUEST_PARAMS_LIMIT = 2_500;

type Envelope<T> = { code: number; msg?: string; data?: T };

function hasJobId(job?: GenerationJobView): job is GenerationJobView {
    return typeof job?.id === "string" && job.id.trim().length > 0;
}

/**
 * 「任务状态查询不通」与「任务本身失败」是两回事。
 *
 * 调用方据此判断：前者应保留 jobId 让用户稍后接着查，后者才是真的生成失败。
 */
export const GENERATION_QUERY_UNAVAILABLE = "GENERATION_QUERY_UNAVAILABLE";

/**
 * 「前端等待到期」也不是任务失败：任务可能仍在服务端排队/执行，
 * 之后照样会出图并结算，只是前端不再继续等。
 *
 * 与 GENERATION_QUERY_UNAVAILABLE 一样，调用方必须保留 jobId 和可恢复状态，
 * 不能持久化成 failed（否则后台成功了页面还显示失败，用户重新生成会二次扣费）。
 */
export const GENERATION_WAIT_EXPIRED = "GENERATION_WAIT_EXPIRED";

export function isGenerationUnfinishedError(error: unknown) {
    return error instanceof Error && (error.message.includes(GENERATION_QUERY_UNAVAILABLE) || error.message.includes(GENERATION_WAIT_EXPIRED));
}

async function readEnvelope<T>(promise: Promise<{ data: Envelope<T> }>): Promise<T> {
    let response;
    try {
        response = await promise;
    } catch (error) {
        if (axios.isAxiosError<Envelope<T>>(error)) {
            const payload = error.response?.data;
            throw new Error(payload?.msg || (error.response?.status ? `生成任务请求失败（HTTP ${error.response.status}）` : error.message));
        }
        throw error;
    }
    const payload = response.data;
    if (payload?.code !== 0 || !payload.data) throw new Error(payload?.msg || "生成任务请求失败");
    return payload.data;
}

/** 把请求体转成 fetch 能直接发出去的 BodyInit 与 Content-Type。 */
function encodeBody(body: unknown): { payload?: BodyInit; contentType: string } {
    if (body === undefined || body === null) return { contentType: "" };
    if (typeof FormData !== "undefined" && body instanceof FormData) {
        // 交给浏览器补齐带 boundary 的 multipart 头，服务端按收到的原始字节重放。
        return { payload: body, contentType: "" };
    }
    return { payload: JSON.stringify(body), contentType: "application/json" };
}

export async function createGenerationJob(input: CreateGenerationJobInput, options?: CreateGenerationJobOptions): Promise<GenerationJobView> {
    const ownerUserId = useUserStore.getState().user?.id;
    if (options?.signal?.aborted) throw new Error("生成已取消");
    const { payload, contentType } = encodeBody(input.body);
    const query = new URLSearchParams({
        kind: input.kind,
        model: input.model,
        url: input.url,
        method: input.method || "POST",
		...(input.credentialId ? { credential: input.credentialId } : {}),
		...(input.userModelId ? { um: input.userModelId } : {}),
		...(input.speed ? { speed: input.speed } : {}),
        ...(input.submitId ? { submitId: input.submitId } : {}),
        ...(input.requestParams ? { requestParams: JSON.stringify(input.requestParams).slice(0, JOB_REQUEST_PARAMS_LIMIT) } : {}),
    });
    const headers = {
        ...(contentType ? { "content-type": contentType } : {}),
        ...(input.headers || {}),
        ...(input.pricingVersion ? { "X-Canvas-Pricing-Version": input.pricingVersion } : {}),
        ...(input.billingConfirmation ? { "X-Canvas-Billing-Confirmation": JSON.stringify({ byok: input.billingConfirmation.byok, points: input.billingConfirmation.points }) } : {}),
        ...(input.submitId ? { "Idempotency-Key": input.submitId } : {}),
    };
    try {
        new Headers(headers);
    } catch (error) {
        throw new GenerationSubmissionError("rejected", error instanceof Error ? `请求头无效：${error.message}` : "请求头无效", 400);
    }
    if (input.submitId) {
        // 必须在第一次网络请求前持久化：刷新/断网恢复后仍用同一个 submitId 与同一份请求。
        await (options?.savePending || savePendingGeneration)(input, useUserStore.getState().user?.id);
    }
    try {
        if (options?.signal?.aborted) throw new Error("生成已取消");
        await options?.onBeforePost?.();
        if (options?.signal?.aborted) throw new Error("生成已取消");
    } catch (error) {
        // 已确定尚未 POST：先落本机中断回执，再清快照。网络持续不可用也可在回页后修原日志。
        if (typeof input.taskCreatedAt === "number" && Number.isFinite(input.taskCreatedAt) && input.taskCreatedAt > 0) {
            try { await saveRejectedGeneration(input, error instanceof Error ? error.message : "生成准备已中断，本次未提交", ownerUserId, true); }
            catch { throw new Error(`${error instanceof Error ? error.message : "生成准备已中断"}（中断回执未能保存在本机，请保持页面并重试保存记录）`); }
        }
        if (input.submitId) await (options?.removePending || removePendingGeneration)(input.submitId);
        throw error;
    }
    options?.onPostStarted?.();
    let response;
    try {
        response = await fetch(`/go-api/generation/jobs?${query.toString()}`, {
            method: "POST",
            headers,
            body: payload,
        });
    } catch (error) {
        throw new GenerationSubmissionError("uncertain", error instanceof Error ? `提交生成任务失败：${error.message}` : "提交生成任务失败");
    } finally {
        if (ownerUserId) void useCreditStore.getState().refresh(ownerUserId);
    }
    const result = (await response.json().catch(() => null)) as Envelope<GenerationJobView> | null;
    if (response.ok && result?.code === 0 && hasJobId(result.data)) {
        if (input.submitId) void (options?.removePending || removePendingGeneration)(input.submitId);
        return result.data;
    }
    if (response.ok) {
        // 2xx 但响应体损坏或没有任务号：服务端可能已建任务，保留提交号与快照继续核对。
        if (input.submitId) {
            throw new GenerationSubmissionError("uncertain", result?.msg || "提交响应异常，正在核对结果", response.status);
        }
        throw new GenerationSubmissionError("rejected", result?.msg || `提交生成任务失败（HTTP ${response.status}）`, response.status);
    }
    const message = result?.msg || `提交生成任务失败（HTTP ${response.status}）`;
    const status = response.status;
    if (status === 409) {
        if (/其他请求|冲突/.test(message)) {
            if (input.submitId) void removePendingGeneration(input.submitId);
            throw new GenerationSubmissionError("conflict", message, status);
        }
        throw new GenerationSubmissionError("in_progress", message, status);
    }
    if (status === 410) {
        if (input.submitId) void removePendingGeneration(input.submitId);
        throw new GenerationSubmissionError("expired", message, status);
    }
    if (status === 404) {
        if (input.submitId) void removePendingGeneration(input.submitId);
        throw new GenerationSubmissionError("not_found", message, status);
    }
    if (status >= 500 || status === 408) {
        // 网关/服务端错误可能发生在服务端已建任务之后，不能当成确定失败重试。
        throw new GenerationSubmissionError("uncertain", message, status);
    }
    let rejectionMessage = message;
    try { await saveRejectedGeneration(input, message, ownerUserId); }
    catch { rejectionMessage += "（拒绝回执未能保存在本机，请保持页面并重试保存记录）"; }
    if (input.submitId) void removePendingGeneration(input.submitId);
    throw new GenerationSubmissionError("rejected", rejectionMessage, status);
}

/**
 * 用 submitId 只读核对：返回原任务 / null（未找到）/ 抛错（过期、网络不确定）。
 * 注意 404 只代表"此刻查不到"；重试仍必须复用同一个 submitId，避免并发时重复创建。
 */
export async function getGenerationJobBySubmitId(submitId: string): Promise<GenerationJobView | null> {
    const ownerUserId = useUserStore.getState().user?.id;
    let response: Response;
    try {
        response = await fetch(`/go-api/generation/jobs/by-submit/${encodeURIComponent(submitId)}`, { cache: "no-store" });
    } catch (error) {
        throw new GenerationSubmissionError("uncertain", error instanceof Error ? `核对提交结果失败：${error.message}` : "核对提交结果失败");
    }
    const result = (await response.json().catch(() => null)) as Envelope<GenerationJobView> | null;
    if (response.ok && result?.code === 0 && hasJobId(result.data)) {
        if (ownerUserId) void useCreditStore.getState().refresh(ownerUserId);
        return result.data;
    }
    const message = result?.msg || `核对提交结果失败（HTTP ${response.status}）`;
    if (response.status === 404) return null;
    if (response.status === 410) throw new GenerationSubmissionError("expired", message, response.status);
    if (response.status === 409) throw new GenerationSubmissionError("in_progress", message, response.status);
    throw new GenerationSubmissionError("uncertain", message, response.status);
}

export type GenerationSubmitCheckResult =
    | { status: "found"; job: GenerationJobView }
    | { status: "expired" }
    | { status: "timeout"; canceled?: boolean }
    | { status: "aborted" };

/**
 * 按 submitId 只读核对，404/409/网络异常都视为“此刻还不能确认”，持续轮询直到查到、明确过期或超时。
 * 绝不在这里发 POST；调用方只能用它恢复任务，不能把它当成重新提交的依据。
 */
export async function pollGenerationBySubmitId(
    submitId: string,
    options: { timeoutMs?: number; intervalMs?: number; signal?: AbortSignal; cancelTimeoutMs?: number } = {},
): Promise<GenerationSubmitCheckResult> {
    const timeoutMs = options.timeoutMs ?? 30_000;
    const intervalMs = options.intervalMs ?? 1_500;
    let deadline = Date.now() + timeoutMs;
    let cancelDeadline = 0;
    for (;;) {
        const canceled = Boolean(options.signal?.aborted);
        if (canceled) {
            // 用户已明确取消：不能因核对超时直接结束，否则任务稍后创建就没人取消。
            // 在取消待确认窗口内继续用 submitId 查，查到 jobId 后由调用方立即取消。
            if (cancelDeadline === 0) cancelDeadline = Date.now() + (options.cancelTimeoutMs ?? 120_000);
            deadline = Math.max(deadline, cancelDeadline);
        }
        try {
            const job = await getGenerationJobBySubmitId(submitId);
            if (job) return { status: "found", job };
        } catch (error) {
            if (error instanceof GenerationSubmissionError && error.kind === "expired") return { status: "expired" };
            // 404、409「正在处理」、查询网络异常都不是确定未创建；继续核对到窗口结束。
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) return { status: "timeout", canceled };
        await new Promise<void>((resolve) => setTimeout(resolve, Math.min(intervalMs, remaining)));
    }
}

export async function readGenerationJob(id: string): Promise<GenerationJobView> {
    const ownerUserId = useUserStore.getState().user?.id;
    const job = await readEnvelope(axios.get<Envelope<GenerationJobView>>(`/go-api/generation/jobs/${encodeURIComponent(id)}`));
    if (ownerUserId && isJobFinished(job)) void useCreditStore.getState().refresh(ownerUserId);
    return job;
}

export async function cancelGenerationJob(id: string): Promise<GenerationJobView> {
    const ownerUserId = useUserStore.getState().user?.id;
    try {
        return await readEnvelope(axios.post<Envelope<GenerationJobView>>(`/go-api/generation/jobs/${encodeURIComponent(id)}/cancel`));
    } finally {
        if (ownerUserId) void useCreditStore.getState().refresh(ownerUserId);
    }
}

export function isJobFinished(job: GenerationJobView) {
    return job.status === "succeeded" || job.status === "failed" || job.status === "cancelled";
}

/**
 * 轮询到任务结束；signal 中断只是不再等，服务端任务继续执行。
 *
 * 查询失败不能等同于生成失败：任务已经在服务端扣点执行，一次网络抖动或 5xx
 * 就让前端判失败会清掉 jobId，页面显示失败而后台照样出图扣费，刷新也没法续查。
 * 因此这里只把「后端明确返回终态失败」当失败，查询异常按轮询间隔继续重试，
 * 直到终态、被取消或超过整体等待上限。
 */
export async function waitGenerationJob(id: string, options?: { signal?: AbortSignal; onProgress?: (job: GenerationJobView) => void }): Promise<GenerationJobView> {
    const deadline = Date.now() + JOB_POLL_TIMEOUT_MS;
    let lastQueryError: unknown = null;
    while (true) {
        if (options?.signal?.aborted) throw new Error("生成已取消");
        let job: GenerationJobView;
        try {
            job = await readGenerationJob(id);
            if (options?.signal?.aborted) throw new Error("生成已取消");
            if (job.id !== id) throw new Error("返回的任务 ID 不匹配");
            lastQueryError = null;
            options?.onProgress?.(job);
        } catch (error) {
            // 查询失败：可能只是这一轮同不上网，保留任务继续等，不要判生成失败。
            if (options?.signal?.aborted) throw new Error("生成已取消");
            if (Date.now() > deadline) {
                // 一直查不到也不谎报「生成失败」，说明情况让用户稍后回来查。
                throw new Error(`${GENERATION_QUERY_UNAVAILABLE}:暂时查询不到生成结果，任务可能仍在服务端执行，请稍后重试`);
            }
            lastQueryError = error;
            await new Promise((resolve) => setTimeout(resolve, JOB_POLL_INTERVAL_MS));
            continue;
        }
        if (isJobFinished(job)) return job;
        if (Date.now() > deadline) {
            // 任务还在 queued/running 就到期：不是失败终态，带上标识让调用方
            // 保留 jobId 以便稍后接管，不要当成生成失败持久化。
            throw new Error(`${GENERATION_WAIT_EXPIRED}:等待生成结果超时，任务可能仍在服务端执行，请稍后重试`);
        }
        await new Promise((resolve) => setTimeout(resolve, JOB_POLL_INTERVAL_MS));
    }
}

/** 取出任务产物；服务端已经转存好，直接给本站地址。 */
export function generationJobItems(job: GenerationJobView): GenerationJobItem[] {
    return job.storageKeys || [];
}

export function generationJobFailure(job: GenerationJobView) {
    if (job.status === "cancelled") return job.errorMessage || "生成已取消";
    if (!job.errorMessage && job.reviewTaskId) return `任务结果待确认（REQUIRES_REVIEW）：任务号 ${job.reviewTaskId}，请保留任务号并联系管理员核对，不要重复提交`;
    return job.errorMessage || "生成失败，请稍后重试";
}

/** 保留服务端终态，调用方不能靠中文报错猜测失败还是主动取消。 */
export class GenerationJobTerminalError extends Error {
    constructor(readonly job: GenerationJobView) {
        super(generationJobFailure(job));
        this.name = "GenerationJobTerminalError";
    }
}

/** 本站存储地址，预览图/视频/音频都直接用这个。 */
export function generationJobItemUrl(item: GenerationJobItem) {
    return `/go-api/storage/files/${encodeURIComponent(item.storageKey)}`;
}

/**
 * 浏览器只携带托管占位符，服务端根据 credential 选择真实密钥。
 */
export function jobAuthHeaders(config: { apiKey?: string; apiFormat?: string }): Record<string, string> | undefined {
    const apiKey = (config.apiKey || "").trim();
    if (!apiKey) return undefined;
    if (config.apiFormat === "gemini") return { "x-goog-api-key": apiKey };
    return { authorization: `Bearer ${apiKey}` };
}

/**
 * 提交任务并等到出结果，是调用方最常用的入口。
 *
 * 结果已经由服务端转存好，这里直接返回存储清单；失败/取消会抛出带中文原因的异常。
 * signal 中断只是不再等待，服务端任务照常跑完，重新进来还能查回结果。
 * onSubmitted 用来在等待前先把 jobId 落进页面记录，这样刷新/切页后能续上。
 */
export async function runGenerationJob(
    input: CreateGenerationJobInput & {
        signal?: AbortSignal;
        onProgress?: (job: GenerationJobView) => void;
        onSubmitted?: (job: GenerationJobView) => void;
        onPostStarted?: () => void;
        onBeforePost?: () => void | Promise<void>;
    },
    options?: { savePending?: typeof savePendingGeneration; removePending?: typeof removePendingGeneration },
): Promise<{ job: GenerationJobView; items: GenerationJobItem[] }> {
    // 构造请求体可能异步读取参考图。发出 POST 前再查一次；发出后仍要接收 jobId 以便补取消。
    const { signal, onProgress, onSubmitted, onPostStarted, onBeforePost, ...requestInput } = input;
    if (signal?.aborted) throw new Error("生成已取消");
    // 快照只保存纯请求字段，不能把 signal/回调一起写入；POST 前标记与取消复查在 createGenerationJob 内部完成。
    const created = await createGenerationJob(requestInput, { signal, onPostStarted, onBeforePost, savePending: options?.savePending, removePending: options?.removePending });
    onSubmitted?.(created);
    const job = await waitGenerationJob(created.id, { signal, onProgress });
    if (job.status !== "succeeded") throw new GenerationJobTerminalError(job);
    return { job, items: generationJobItems(job) };
}

/**
 * 管理员可调的任务队列参数。
 *
 * 保存在后端 shared_configs，保存后即时生效；后端把 0 当作「沿用默认值」，
 * 页面回填时会折成具体默认值，避免出现 0 让表单校验不通过。
 */
export type GenerationJobSettings = {
    /** 全站同时执行的任务数上限，默认 1314。 */
    maxConcurrent: number;
    /** 单个用户同时执行的任务数上限，默认 520。 */
    maxConcurrentPerUser: number;
    /** 单个用户未结束（排队 + 执行）任务数上限，默认 100；超过后提交返回 429。 */
    maxPendingPerUser: number;
    /** 排队等待上限（秒），默认 600；超时按失败处理并退点。 */
    queueTimeoutSeconds: number;
    /** 单个任务执行上限（秒），默认 10800（3 小时）；超时会中断并退点。 */
    runTimeoutSeconds: number;
    /** 上游异步任务的轮询间隔（秒），默认 3。 */
    pollIntervalSeconds: number;
    /** 已结束任务记录的保留天数，默认 7。 */
    retentionDays: number;
};

/** 读取任务队列参数（管理员）。 */
export async function readGenerationJobSettings(): Promise<GenerationJobSettings> {
    return readEnvelope(axios.get<Envelope<GenerationJobSettings>>("/go-api/admin/generation-jobs/settings"));
}

/** 保存任务队列参数（管理员），保存后立即生效。 */
export async function saveGenerationJobSettings(input: GenerationJobSettings): Promise<GenerationJobSettings> {
    return readEnvelope(axios.put<Envelope<GenerationJobSettings>>("/go-api/admin/generation-jobs/settings", input));
}

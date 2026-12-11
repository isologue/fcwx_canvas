import axios from "axios";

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
    /** true 表示这次生成用的是用户自己的 MOAI 额度，不扣平台点数。 */
    byok: boolean;
    createdAt: string;
    finishedAt: string | null;
};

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
    /** 只写进调用日志，不参与计费。 */
    requestParams?: unknown;
};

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

export async function createGenerationJob(input: CreateGenerationJobInput): Promise<GenerationJobView> {
    const { payload, contentType } = encodeBody(input.body);
    const query = new URLSearchParams({
        kind: input.kind,
        model: input.model,
        url: input.url,
        method: input.method || "POST",
        ...(input.credentialId ? { credential: input.credentialId } : {}),
        ...(input.userModelId ? { um: input.userModelId } : {}),
        ...(input.requestParams ? { requestParams: JSON.stringify(input.requestParams).slice(0, JOB_REQUEST_PARAMS_LIMIT) } : {}),
    });
    let response;
    try {
        response = await fetch(`/go-api/generation/jobs?${query.toString()}`, {
            method: "POST",
            headers: {
                ...(contentType ? { "content-type": contentType } : {}),
                ...(input.headers || {}),
            },
            body: payload,
        });
    } catch (error) {
        throw new Error(error instanceof Error ? `提交生成任务失败：${error.message}` : "提交生成任务失败");
    }
    const result = (await response.json().catch(() => null)) as Envelope<GenerationJobView> | null;
    if (!response.ok || result?.code !== 0 || !result.data) throw new Error(result?.msg || `提交生成任务失败（HTTP ${response.status}）`);
    return result.data;
}

export async function readGenerationJob(id: string): Promise<GenerationJobView> {
    return readEnvelope(axios.get<Envelope<GenerationJobView>>(`/go-api/generation/jobs/${encodeURIComponent(id)}`));
}

export async function cancelGenerationJob(id: string): Promise<GenerationJobView> {
    return readEnvelope(axios.post<Envelope<GenerationJobView>>(`/go-api/generation/jobs/${encodeURIComponent(id)}/cancel`));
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
    return job.errorMessage || "生成失败，请稍后重试";
}

/** 本站存储地址，预览图/视频/音频都直接用这个。 */
export function generationJobItemUrl(item: GenerationJobItem) {
    return `/go-api/storage/files/${encodeURIComponent(item.storageKey)}`;
}

/**
 * 从已解析的渠道配置里取上游鉴权头。
 *
 * 托管渠道浏览器只有占位符，服务端会用 credential 换真实密钥，这里带不带都行；
 * 用户自己填密钥的渠道没有 credential，真实密钥只能由这里带过去，服务端收到后原样重放。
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
    },
): Promise<{ job: GenerationJobView; items: GenerationJobItem[] }> {
    const created = await createGenerationJob(input);
    input.onSubmitted?.(created);
    const job = await waitGenerationJob(created.id, { signal: input.signal, onProgress: input.onProgress });
    if (job.status !== "succeeded") throw new Error(generationJobFailure(job));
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

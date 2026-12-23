import { assertModelAvailable } from "@/stores/use-config-store";
import { computeVideoSize, inferVideoRatio } from "@/lib/media-size";
import { resolveMediaUrl } from "@/services/file-storage";
import i18n from "@/i18n";
import { readFileAsDataUrl } from "@/lib/image-utils";
import axios from "axios";
import { nanoid } from "nanoid";

import { dataUrlToFile } from "@/lib/image-utils";
import { ensurePublicMediaUrl, getMediaBlob, uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { createPublicImageUrlResolver, imageToDataUrl } from "@/services/image-storage";
import { buildAiErrorResponseResult, generationDurationSeconds, prepareAiLogValue, reportAiCall } from "@/services/ai-call-log";
import { jobAuthHeaders, runGenerationJob, type GenerationJobItem, type GenerationJobView } from "@/services/api/generation-jobs";
import { formDataToCurl } from "@/lib/formdata-curl";
import { buildAiProxyUrl, buildApiUrl, modelOptionName, proxyChannelId, proxyUserModelId, resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";

type VideoResponse = { id: string; status?: string; progress?: number | string; error?: { message?: string }; url?: string; result_url?: string; video_url?: string; content?: { video_url?: string; url?: string } | null };
type MiniMaxVideoResponse = { task_id?: string; id?: string; message?: string; status?: string; progress?: number | string; fail_reason?: string; error?: { message?: string } | string; url?: string; video_url?: string; result_url?: string; content?: { video_url?: string; url?: string } | null };
type SdVideoResponse = { task_id?: string; id?: string; object?: string; status?: string; progress?: number | string; created_at?: number; seconds?: number };
type ApiVideoResponse = VideoResponse | { code?: number | string; data?: VideoResponse | null; msg?: string; message?: string; error?: { message?: string } };
type RequestOptions = { signal?: AbortSignal };

/** 后端生成任务的返回：任务视图 + 服务端已经转存好的产物清单。 */
export type GenerationJobOutcome = { job: GenerationJobView; items: GenerationJobItem[] };

/** 一次「本来要发给上游」的视频请求：地址、请求体和调用日志参数。 */
type VideoJobRequest = { url: string; body: unknown; logParams: unknown };

function boolConfig(value: string | undefined, fallback: boolean) {
    if (value === "true") return true;
    if (value === "false") return false;
    return fallback;
}

export type VideoGenerationResult = { blob?: Blob; url?: string; mimeType?: string; responseResult?: unknown };
export type VideoGenerationTask = { id: string; provider: "openai" | "gemini" | "minimax" | "sd"; model: string; createdAt: number; logModel?: string; logParams?: unknown; logReported?: boolean; chargeRequestId?: string };
export type VideoGenerationTaskState = { status: "pending"; progress?: number } | { status: "completed"; result: VideoGenerationResult } | { status: "failed"; error: string; responseResult?: unknown };
type VideoGenerationTaskHandle = Pick<VideoGenerationTask, "id" | "provider" | "model" | "chargeRequestId">;
type CaptureRequestParams = (params: unknown) => void;

/** Results for scripted (plugin) video models, which run their own create+poll in one shot at task creation. */

// 旧直连路径的读接口地址：经 /api/ai-proxy 注入密钥。
function aiApiUrl(config: AiConfig, path: string) {
    return buildAiProxyUrl(buildApiUrl(config.baseUrl, path), proxyChannelId(config), proxyUserModelId(config));
}

// 旧直连路径的 URL：仍经 /api/ai-proxy 注入密钥，并在查询串带上秒数供 Go 端按秒计费。
// 新的后端任务路径直接提交上游真实地址，密钥注入与计费都由服务端处理。
function legacyProxyVideoUrl(config: AiConfig, rawUrl: string) {
    const url = buildAiProxyUrl(rawUrl, proxyChannelId(config), proxyUserModelId(config));
    const seconds = normalizeVideoSeconds(config.videoSeconds);
    return `${url}${url.includes("?") ? "&" : "?"}seconds=${seconds}`;
}

// 旧直连路径的请求头：multipart 必须交给浏览器补带 boundary 的 Content-Type。
function videoPostHeaders(config: AiConfig, body: unknown) {
    return aiHeaders(config, body instanceof FormData ? undefined : "application/json");
}

function aiHeaders(config: AiConfig, contentType?: string) {
    return {
        Authorization: `Bearer ${config.apiKey}`,
        ...(contentType ? { "Content-Type": contentType } : {}),
    };
}

/**
 * 提交后端视频生成任务（新架构主入口）。
 *
 * 前端只按渠道协议拼好「真正要发给上游的请求体」并提交，轮询、状态回写、
 * 密钥注入、异步查询、结果转存、点数结算与调用日志全部由服务端完成。
 * 返回的 items 已经是本站资源（storageKey），直接用 generationJobItemUrl 展示。
 *
 * options.deferChargeSettlement 已无意义：扣点与退点都由服务端负责，这里忽略它。
 */
export async function requestVideoJob(
    config: AiConfig,
    prompt: string,
    references: ReferenceImage[] = [],
    videoReferences: ReferenceVideo[] = [],
    audioReferences: ReferenceAudio[] = [],
    options?: { signal?: AbortSignal; onProgress?: (job: GenerationJobView) => void; onSubmitted?: (job: GenerationJobView) => void; onPostStarted?: () => void; deferChargeSettlement?: boolean; submitId?: string },
): Promise<GenerationJobOutcome> {
    const selectedModel = (config.model || config.videoModel).trim();
    assertModelAvailable(config, selectedModel);
    const requestConfig = resolveModelRequestConfig(config, selectedModel);
    assertVideoConfig(requestConfig, requestConfig.model);
    const requestOptions: RequestOptions = { signal: options?.signal };
    const request =
        requestConfig.apiFormat === "minimax"
            ? await buildMiniMaxVideoRequest(requestConfig, selectedModel, prompt, references, videoReferences, audioReferences, requestOptions)
            : requestConfig.apiFormat === "sd"
              ? await buildSdVideoRequest(requestConfig, selectedModel, prompt, references, videoReferences, audioReferences)
              : requestConfig.apiFormat === "gemini"
                ? await buildGeminiVideoRequest(requestConfig, selectedModel, prompt, references, videoReferences, audioReferences, requestOptions)
                : await buildOpenAIVideoRequest(requestConfig, selectedModel, prompt, references, videoReferences, audioReferences, requestOptions);
    return runGenerationJob({
        kind: "video",
        model: requestConfig.model,
        url: request.url,
        method: "POST",
        body: request.body,
        headers: jobAuthHeaders(requestConfig),
        // credentialId 让服务端注入托管密钥并校验「密钥 + 模型」；userModelId 决定按哪个定价扣点。
        credentialId: proxyChannelId(requestConfig),
        userModelId: proxyUserModelId(config),
        // 仅用于调用日志；计费参数由服务端从请求体里自己解析。
          requestParams: request.logParams,
          submitId: options?.submitId,
        signal: options?.signal,
        onProgress: options?.onProgress,
        onSubmitted: options?.onSubmitted,
        onPostStarted: options?.onPostStarted,
    });
}

/** 视频请求同时带 resolution 和 size 时，size 必须按所选清晰度生成，避免两个字段互相冲突。 */
function requestVideoSize(config: AiConfig) {
    const size = normalizeVideoSize(config.size);
    if (!size || size === "auto") return "";
    const match = size.match(/^(\d+)x(\d+)$/);
    if (!match) return size;
    return computeVideoSize(normalizeVideoResolution(config.vquality), `${match[1]}:${match[2]}`);
}
/** 按 OpenAI 视频协议构造请求体；参考图拿不到公网地址时退回 multipart。 */
async function buildOpenAIVideoRequest(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions, requestFormat = config.referenceImageRequestFormat): Promise<VideoJobRequest> {
    const url = buildApiUrl(config.baseUrl, "/videos");
    const resolvePublicImageUrl = createPublicImageUrlResolver();
    if (requestFormat === "url") {
        const seconds = normalizeVideoSeconds(config.videoSeconds);
        let images: string[];
        let referenceVideos: string[];
        let referenceAudios: string[];
        try {
            [images, referenceVideos, referenceAudios] = await Promise.all([
                Promise.all(references.slice(0, 7).map(resolvePublicImageUrl)),
                Promise.all(videoReferences.slice(0, 3).map(ensurePublicMediaUrl)),
                Promise.all(audioReferences.slice(0, 3).map(ensurePublicMediaUrl)),
            ]);
        } catch (error) {
            if (options?.signal?.aborted) throw error;
            return buildOpenAIVideoRequest(config, model, prompt, references, videoReferences, audioReferences, options, "form-data");
        }
        const size = requestVideoSize(config);
        const body = {
            model: modelOptionName(model),
            prompt,
            ...(images.length ? { images } : {}),
            ...(config.videoMode === "frames" ? { mode: "frames", first_frame: images[0], last_frame: images[1] } : {}),
            ...(referenceVideos.length ? { reference_videos: referenceVideos } : {}),
            ...(referenceAudios.length ? { reference_audios: referenceAudios } : {}),
            ...(size ? { size } : {}),
            aspect_ratio: normalizeVideoAspectRatio(config.size),
            resolution: normalizeVideoResolution(config.vquality),
            duration: Number(seconds),
            seconds,
            n: 1,
        };
        return { url, body, logParams: prepareAiLogValue(body) };
    }
    const body = new FormData();
    body.append("model", modelOptionName(model));
    body.append("prompt", prompt);
    body.append("aspect_ratio", normalizeVideoAspectRatio(config.size));
    const seconds = normalizeVideoSeconds(config.videoSeconds);
    body.append("seconds", seconds);
    body.append("duration", seconds);
    const requestSize = requestVideoSize(config);
    if (requestSize) body.append("size", requestSize);
    body.append("resolution", normalizeVideoResolution(config.vquality));
    body.append("preset", "normal");
    const files = await Promise.all(references.slice(0, 7).map(async (image) => dataUrlToFile({ ...image, dataUrl: await imageToDataUrl(image) })));
    files.forEach((file) => body.append("input_reference[]", file));
    if (config.videoMode === "frames") {
        body.append("mode", "frames");
        if (files[0]) body.append("first_frame", files[0]);
        if (files[1]) body.append("last_frame", files[1]);
    }
    const videoFiles = await Promise.all(videoReferences.slice(0, 3).map((video) => referenceMediaFile(video.storageKey, video.url, video.name, video.type)));
    videoFiles.forEach((file) => body.append("reference_videos", file));
    const audioFiles = await Promise.all(audioReferences.slice(0, 3).map((audio) => referenceMediaFile(audio.storageKey, audio.url, audio.name, audio.type)));
    audioFiles.forEach((file) => body.append("reference_audios", file));
    const logParams = formDataToCurl(body, { url: legacyProxyVideoUrl(config, url), headers: { Authorization: "Bearer ***" } });
    return { url, body, logParams };
}

/** 按 MiniMax H3 协议构造请求体；参考素材拿不到公网地址时退回 multipart。 */
async function buildMiniMaxVideoRequest(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions, requestFormat = config.referenceImageRequestFormat): Promise<VideoJobRequest> {
    const url = buildApiUrl(config.baseUrl, "/videos");
    const resolvePublicImageUrl = createPublicImageUrlResolver();
    const quality = miniMaxModelResolution(model) || config.vquality;
    const highResolution = isMiniMaxHighResolution(quality);
    const workflowId = config.supportsWorkflowId ? resolveMiniMaxWorkflow(config.videoWorkflowId, references.length, videoReferences.length, audioReferences.length, highResolution) : "";
    const size = normalizeMiniMaxSize(config.size, quality);
    const aspectRatio = highResolution ? normalizeMiniMaxAspectRatio(config.size) : undefined;
    const seconds = String(Math.max(1, Math.min(30, Number(normalizeVideoSeconds(config.videoSeconds)))));
    if (requestFormat === "url") {
        let images: string[];
        let referenceVideos: string[];
        let referenceAudios: string[];
        try {
            [images, referenceVideos, referenceAudios] = await Promise.all([
                Promise.all(references.slice(0, 9).map(resolvePublicImageUrl)),
                Promise.all(videoReferences.slice(0, 3).map(ensurePublicMediaUrl)),
                Promise.all(audioReferences.slice(0, 3).map(ensurePublicMediaUrl)),
            ]);
        } catch (error) {
            if (options?.signal?.aborted) throw error;
            return buildMiniMaxVideoRequest(config, model, prompt, references, videoReferences, audioReferences, options, "form-data");
        }
        const body = {
            model: modelOptionName(model),
            prompt,
            seconds,
            ...(workflowId ? { workflow_id: workflowId } : {}),
            size,
            ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
            ...(images.length ? { images } : {}),
            ...(referenceVideos.length ? { reference_videos: referenceVideos } : {}),
            ...(referenceAudios.length ? { reference_audios: referenceAudios } : {}),
        };
        return { url, body, logParams: prepareAiLogValue(body) };
    }
    const body = new FormData();
    body.append("model", modelOptionName(model));
    body.append("prompt", prompt);
    body.append("seconds", seconds);
    if (workflowId) body.append("workflow_id", workflowId);
    body.append("size", size);
    if (aspectRatio) body.append("aspect_ratio", aspectRatio);
    const imageFiles = await Promise.all(references.slice(0, 9).map(async (image) => dataUrlToFile({ ...image, dataUrl: await imageToDataUrl(image) })));
    imageFiles.forEach((file) => body.append("images", file));
    const videoFiles = await Promise.all(videoReferences.slice(0, 3).map((video) => referenceMediaFile(video.storageKey, video.url, video.name, video.type)));
    videoFiles.forEach((file) => body.append("reference_videos", file));
    const audioFiles = await Promise.all(audioReferences.slice(0, 3).map((audio) => referenceMediaFile(audio.storageKey, audio.url, audio.name, audio.type)));
    audioFiles.forEach((file) => body.append("reference_audios", file));
    const logParams = formDataToCurl(body, { url: legacyProxyVideoUrl(config, url), headers: { Authorization: "Bearer ***" } });
    return { url, body, logParams };
}

/** 按 SD 视频协议构造请求体（参考素材只认公网地址）。 */
async function buildSdVideoRequest(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[]): Promise<VideoJobRequest> {
    const url = buildApiUrl(config.baseUrl, "/videos");
    const resolvePublicImageUrl = createPublicImageUrlResolver();
    const [images, videos, audios] = await Promise.all([
        Promise.all(references.slice(0, 9).map(resolvePublicImageUrl)),
        Promise.all(videoReferences.slice(0, 3).map(ensurePublicMediaUrl)),
        Promise.all(audioReferences.slice(0, 3).map(ensurePublicMediaUrl)),
    ]);
    const media = [
        ...images.map((value) => ({ type: "reference_image", url: value })),
        ...audios.map((value) => ({ type: "reference_voice", url: value })),
        ...videos.map((value) => ({ type: "reference_video", url: value })),
    ];
    const body = {
        model: modelOptionName(model),
        input: { prompt, ...(media.length ? { media } : {}) },
        parameters: {
            resolution: normalizeVideoResolution(config.vquality),
            ratio: normalizeSdVideoRatio(config.size),
            duration: Number(normalizeVideoSeconds(config.videoSeconds)),
        },
    };
    return { url, body, logParams: prepareAiLogValue(body) };
}

async function referenceMediaFile(storageKey: string | undefined, url: string | undefined, name: string, type: string) {
    const blob = storageKey ? await getMediaBlob(storageKey) : url ? await (await fetch(url)).blob() : null;
    if (!blob) throw new Error(`读取参考素材失败：${name}`);
    return new File([blob], name || "reference", { type: blob.type || type || "application/octet-stream" });
}

function resolveMiniMaxWorkflow(value: string, imageCount: number, videoCount: number, audioCount: number, highResolution = false) {
    if (!value || value === "none") return "";
    const workflow = value && value !== "auto" ? value : videoCount || audioCount || imageCount > 2 ? "multi-reference" : imageCount ? "fl2v" : "text-to-video";
    if (highResolution) return ["cf-multi-reference", "cf-fl2v", "cf-mj"].includes(workflow) ? workflow : "cf-multi-reference";
    return workflow;
}

function normalizeMiniMaxSize(value: string, quality: string) {
    const resolution = String(quality).trim().toUpperCase();
    if (resolution === "2K" || resolution === "4K") return resolution;
    if (/^\d+x\d+$/i.test(value || "")) return value;
    const ratio = normalizeVideoAspectRatio(value);
    const level = Number(String(quality).replace(/p$/i, "")) || 768;
    const sizes: Record<string, Record<string, string>> = {
        "16:9": { "480": "864x480", "720": "1376x768", "768": "1376x768", "1080": "1920x1088" },
        "9:16": { "480": "480x864", "720": "768x1376", "768": "768x1376", "1080": "1088x1920" },
        "1:1": { "480": "640x640", "720": "1024x1024", "768": "1024x1024", "1080": "1440x1440" },
        "2:3": { "480": "544x800", "720": "832x1248", "768": "832x1248", "1080": "1184x1760" },
        "3:2": { "480": "800x544", "720": "1248x832", "768": "1248x832", "1080": "1760x1184" },
        "3:4": { "480": "576x736", "720": "896x1184", "768": "896x1184", "1080": "1248x1664" },
        "4:3": { "480": "736x576", "720": "1184x896", "768": "1184x896", "1080": "1664x1248" },
        "21:9": { "480": "992x416", "720": "1568x672", "768": "1568x672", "1080": "2208x960" },
    };
    return sizes[ratio]?.[String(level)] || sizes[ratio]?.["768"] || "1376x768";
}

function isMiniMaxHighResolution(value: string) {
    return /^(2K|4K)$/i.test(value.trim());
}

function miniMaxModelResolution(model: string) {
    const matched = model.match(/(?:^|[^a-z0-9])(480|768|1080)p?(?:$|[^a-z0-9])|(?:^|[^a-z0-9])(2k|4k)(?:$|[^a-z0-9])/i);
    if (!matched) return undefined;
    return (matched[1] || matched[2]).toUpperCase();
}

function normalizeMiniMaxAspectRatio(value: string) {
    const ratio = normalizeVideoAspectRatio(value);
    return ["1:1", "2:3", "3:2", "3:4", "4:3", "9:16", "16:9", "21:9"].includes(ratio) ? ratio : "16:9";
}

function unwrapMiniMaxResponse(payload: MiniMaxVideoResponse | { data?: MiniMaxVideoResponse }) {
    let response = payload as MiniMaxVideoResponse & { data?: unknown; task?: unknown; result?: unknown };
    for (let depth = 0; depth < 5; depth += 1) {
        if (response.status || response.task_id || response.id || response.result_url || response.video_url || response.url) return response;
        let nested = response.data || response.task || response.result;
        if (!nested && typeof response.message === "string") {
            try { nested = JSON.parse(response.message); } catch { return response; }
        }
        if (!nested || typeof nested !== "object") return response;
        response = nested as typeof response;
    }
    return response;
}

function miniMaxTaskId(payload: MiniMaxVideoResponse) {
    const visit = (value: unknown, depth = 0): string => {
        if (!value || typeof value !== "object" || depth > 4) return "";
        const record = value as Record<string, unknown>;
        if (typeof record.task_id === "string" && record.task_id) return record.task_id;
        if (typeof record.id === "string" && record.id) return record.id;
        return visit(record.data, depth + 1) || visit(record.task, depth + 1) || visit(record.result, depth + 1);
    };
    return visit(payload);
}

function assertVideoConfig(config: AiConfig, model: string) {
    if (!model) throw new Error("请先配置视频模型");
    if (!config.baseUrl.trim()) throw new Error("请先配置 Base URL");
    if (!config.apiKey.trim()) throw new Error("请先配置 API Key");
}

function normalizeVideoSeconds(value: string) {
    const seconds = Math.floor(Number(value) || 6);
    return String(Math.max(1, Math.min(30, seconds)));
}

function normalizeVideoSize(value: string) {
    if (value === "auto") return null;
    const size = value || "1280x720";
    if (/^\d+x\d+$/.test(size)) return size;
    return ["9:16", "2:3", "3:4"].includes(size) ? "720x1280" : "1280x720";
}

function normalizeVideoAspectRatio(value: string) {
    if (/^\d+:\d+$/.test(value)) return value;
    const [width, height] = (normalizeVideoSize(value) || "1280x720").split("x").map(Number);
    const gcd = (a: number, b: number): number => (b ? gcd(b, a % b) : a);
    const divisor = gcd(width, height);
    return `${width / divisor}:${height / divisor}`;
}

function normalizeSdVideoRatio(value: string) {
    const ratio = normalizeVideoAspectRatio(value);
    return ["1:1", "16:9", "9:16"].includes(ratio) ? ratio : "16:9";
}

function normalizeVideoResolution(value: string) {
    if (value === "low") return "480p";
    if (value === "auto" || value === "high" || value === "medium") return "720p";
    const resolution = value.replace(/p$/i, "") || "720";
    return `${resolution}p`;
}

function sdFailureMessage(status: string | undefined) {
    return status?.replace(/^FAILED\s*:?\s*/i, "").trim() || "SD 视频生成失败";
}

function unwrapVideoResponse(payload: ApiVideoResponse) {
    if (!payload) throw new Error("接口没有返回视频任务");
    if (typeof payload === "object" && "code" in payload && payload.code !== undefined) {
        if (!isSuccessCode(payload.code)) throw videoResponseError(readApiErrorMessage(payload) || "请求失败", payload);
        return payload.data !== undefined && payload.data !== null ? payload.data : (payload as VideoResponse);
    }
    return payload as VideoResponse;
}

function isSuccessCode(value: unknown) {
    return value === 0 || (typeof value === "string" && ["0", "success", "ok"].includes(value.trim().toLowerCase()));
}

function videoResponseError(message: string, responseResult?: unknown) {
    const error = new Error(message) as Error & { responseResult?: unknown };
    if (responseResult !== undefined) error.responseResult = responseResult;
    return error;
}

function videoResultUrl(payload: VideoResponse) {
    const urls: unknown[] = [];
    const visit = (value: unknown, depth = 0) => {
        if (!value || depth > 3 || typeof value !== "object") return;
        const record = value as Record<string, unknown>;
        urls.push(record.video_url, record.result_url, record.url, (record.content as Record<string, unknown> | undefined)?.video_url, (record.content as Record<string, unknown> | undefined)?.url);
        visit(record.data, depth + 1);
    };
    visit(payload);
    return urls.find((url): url is string => typeof url === "string" && (isPublicMediaUrl(url) || /\.mp4(\?|#|$)/i.test(url)));
}

function readApiErrorMessage(value: unknown): string {
    if (!value) return "";
    if (typeof value === "string") {
        try {
            const parsed = JSON.parse(value);
            const inner = readApiErrorMessage(parsed) || value;
            if (inner === value && typeof parsed === "object" && Object.keys(parsed).length === 0) return "";
            return inner;
        } catch {
            if (/<[a-z][\s\S]*>/i.test(value)) return `服务返回了 HTML 错误页面（${value.slice(0, 80)}...）`;
            return value;
        }
    }
    if (typeof value !== "object") return "";
    const payload = value as { msg?: unknown; message?: unknown; error?: unknown; detail?: unknown };
    // error 可能是字符串或含 message 的对象
    const errorMsg =
        typeof payload.error === "string"
            ? payload.error
            : (payload.error as { message?: unknown })?.message;
    return (
        readApiErrorMessage(payload.msg) ||
        readApiErrorMessage(payload.message) ||
        readApiErrorMessage(errorMsg) ||
        readApiErrorMessage(payload.detail) ||
        ""
    );
}

function readAxiosError(error: unknown, fallback: string) {
    if (axios.isCancel(error)) return "请求已取消";
    if (axios.isAxiosError<{ error?: { message?: string }; msg?: string; message?: string; code?: number | string }>(error)) {
        const responseData = error.response?.data;
        return readApiErrorMessage(responseData) || statusMessage(error.response?.status, fallback);
    }
    if (error instanceof DOMException && error.name === "AbortError") return "请求已取消";
    return error instanceof Error ? readApiErrorMessage(error.message) || error.message : fallback;
}

function statusMessage(status: number | undefined, fallback: string) {
    if (status === 401 || status === 403) return "鉴权失败，请检查 API Key、套餐权限或模型权限";
    if (status === 429) return "请求被限流或额度不足，请稍后重试";
    return status ? `${fallback}（${status}）` : fallback;
}

async function assertVideoBlob(blob: Blob, url?: string) {
    if (!blob.type.includes("json")) return;
    let payload: { code?: number | string; msg?: string; error?: { message?: string } };
    try {
        payload = JSON.parse(await blob.text()) as { code?: number | string; msg?: string; error?: { message?: string } };
    } catch {
        return;
    }
    const responseResult = url ? { stage: "video_download", url, data: payload } : payload;
    if (payload.code !== undefined && !isSuccessCode(payload.code)) throw videoResponseError(readApiErrorMessage(payload) || "视频下载失败", responseResult);
    if (payload.error?.message) throw videoResponseError(readApiErrorMessage(payload.error.message) || payload.error.message, responseResult);
}

function isPublicMediaUrl(value: string) {
    return /^https?:\/\//i.test(value || "");
}

function normalizeProgress(value: unknown) {
    if (typeof value === "string") {
        const text = value.trim();
        if (!text) return undefined;
        const parsed = Number(text.replace(/%$/, ""));
        if (!Number.isFinite(parsed)) return undefined;
        value = parsed;
    }
    if (typeof value !== "number" || !Number.isFinite(value)) return undefined;
    const percent = value >= 0 && value <= 1 ? value * 100 : value;
    return Math.round(Math.max(0, Math.min(100, percent)));
}

type ApiEnvelope<T> = T | { code?: number | string; data?: T | null; msg?: string; message?: string; error?: { message?: string } };

type VideoMediaOptions = RequestOptions & { videos?: ReferenceVideo[]; audios?: ReferenceAudio[] };
const apiText = (key: string, options?: Record<string, unknown>) => i18n.t(`apiErrors.${key}`, options);


type GeminiInlineData = { bytesBase64Encoded: string; mimeType: string };
type GeminiVideoOperation = {
    name?: string;
    done?: boolean;
    error?: { message?: string };
    response?: { generateVideoResponse?: { generatedSamples?: Array<{ video?: { uri?: string } }> } };
};

function geminiVideoBaseUrl(config: Pick<AiConfig, "baseUrl">) {
    const normalizedBaseUrl = config.baseUrl.trim().replace(/\/+$/, "");
    const lowerBaseUrl = normalizedBaseUrl.toLowerCase();
    return lowerBaseUrl.endsWith("/v1") || lowerBaseUrl.endsWith("/v1beta") ? normalizedBaseUrl : `${normalizedBaseUrl}/v1beta`;
}


/** Gemini 视频上游真实地址，新的后端任务路径直接提交它。 */
function geminiVideoRawUrl(config: AiConfig, model: string, action: string) {
    return `${geminiVideoBaseUrl(config)}/models/${encodeURIComponent(modelOptionName(model).replace(/^models\//, ""))}:${action}`;
}


// 旧直连路径的创建地址：经代理注入密钥，并在查询串带上秒数供 Go 端按秒计费。
function geminiVideoUrl(config: AiConfig, model: string, action: string) {
    return legacyProxyVideoUrl(config, geminiVideoRawUrl(config, model, action));
}


function geminiOperationUrl(config: AiConfig, name: string) {
    return buildAiProxyUrl(`${geminiVideoBaseUrl(config)}/${name.replace(/^\//, "")}`, proxyChannelId(config), proxyUserModelId(config));
}


function geminiVideoHeaders(config: Pick<AiConfig, "apiKey">) {
    return { "x-goog-api-key": config.apiKey, "Content-Type": "application/json" };
}


function videoAspectRatio(size: string) {
    const ratio = inferVideoRatio(size);
    return ratio === "auto" ? "16:9" : ratio;
}


function parseDataUrlInline(dataUrl: string, fallbackType = "image/png"): GeminiInlineData {
    const match = dataUrl.match(/^data:([^;]+);base64,(.*)$/);
    return { bytesBase64Encoded: match?.[2] || "", mimeType: match?.[1] || fallbackType };
}


async function fileToGeminiInline(file: File): Promise<GeminiInlineData> {
    return parseDataUrlInline(await readFileAsDataUrl(file), file.type || "application/octet-stream");
}


async function referenceMediaToFile(item: { name: string; type?: string; url?: string; storageKey?: string }, fallbackName: string, errorKey: "invalidReferenceVideo" | "invalidReferenceAudio", options?: RequestOptions) {
    let blob = item.storageKey ? await getMediaBlob(item.storageKey) : null;
    if (!blob) {
        const url = item.storageKey ? await resolveMediaUrl(item.storageKey, item.url || "") : item.url || "";
        if (!url) throw new Error(apiText(errorKey));
        try {
            blob = await (await fetch(url, { signal: options?.signal })).blob();
        } catch (error) {
            if (error instanceof DOMException && error.name === "AbortError") throw error;
            throw new Error(apiText(errorKey));
        }
    }
    if (!blob.size) throw new Error(apiText(errorKey));
    return new File([blob], item.name || fallbackName, { type: item.type || blob.type || "application/octet-stream" });
}


function unwrapEnvelope<T>(payload: ApiEnvelope<T>, emptyMessage: string): T {
    if (!payload) throw new Error(emptyMessage);
    if (typeof payload === "object" && "code" in payload && payload.code !== undefined) {
        if (payload.code !== 0 && payload.code !== "0") throw new Error(readApiErrorMessage(payload) || apiText("requestFailed"));
        if (!payload.data) throw new Error(emptyMessage);
        return payload.data;
    }
    return payload as T;
}


function resolveVideoMode(mode: string | undefined, imageCount: number) {
    if (mode === "reference" || imageCount > 2) return "reference";
    return "frames";
}


/** 按 Gemini predictLongRunning 协议构造请求体。 */
async function buildGeminiVideoRequest(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions): Promise<VideoJobRequest> {
    const images = await Promise.all(references.map((image) => imageToDataUrl(image)));
    const mode = resolveVideoMode(config.videoMode, images.length);
    const instance: Record<string, unknown> = { prompt };
    if (mode === "frames") {
        if (images[0]) instance.image = parseDataUrlInline(images[0]);
        if (images[1]) instance.lastFrame = parseDataUrlInline(images[1]);
    } else instance.referenceImages = images.map((image) => ({ image: parseDataUrlInline(image), referenceType: "asset" }));
    if (videoReferences[0]) instance.video = await fileToGeminiInline(await referenceMediaToFile(videoReferences[0], "ref.mp4", "invalidReferenceVideo", options));
    if (audioReferences[0]) instance.audio = await fileToGeminiInline(await referenceMediaToFile(audioReferences[0], "ref.mp3", "invalidReferenceAudio", options));
    const body = { instances: [instance], parameters: { aspectRatio: videoAspectRatio(config.size), durationSeconds: Number(normalizeVideoSeconds(config.videoSeconds)), resolution: normalizeVideoResolution(config.vquality), generateAudio: boolConfig(config.videoGenerateAudio, true), addWatermark: boolConfig(config.videoWatermark, false) } };
    return { url: geminiVideoRawUrl(config, model, "predictLongRunning"), body, logParams: prepareAiLogValue(body) };
}

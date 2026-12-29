import { assertModelAvailable } from "@/stores/use-config-store";
import { buildVideoConfig } from "@/lib/video-config";
import { clampVideoSeconds, computeVideoSize, inferVideoRatio, miniMaxModelResolution, miniMaxSizes, miniMaxVideoRatio, sdVideoRatio, supportsVideoRatio } from "@/lib/media-size";
import i18n from "@/i18n";
import { readFileAsDataUrl } from "@/lib/image-utils";
import axios from "axios";
import { nanoid } from "nanoid";

import { dataUrlToFile } from "@/lib/image-utils";
import { ensurePublicMediaUrl, uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { createPublicImageUrlResolver, imageToDataUrl } from "@/services/image-storage";
import { referenceImagesError } from "@/lib/reference-image-limits";
import { buildAiErrorResponseResult, generationDurationSeconds, prepareAiLogValue, reportAiCall } from "@/services/ai-call-log";
import { jobAuthHeaders, runGenerationJob, type GenerationJobItem, type GenerationJobView, type MediaJobOptions } from "@/services/api/generation-jobs";
import { formDataToCurl } from "@/lib/formdata-curl";
import { buildAiProxyUrl, buildApiUrl, modelOptionName, proxyChannelId, proxyUserModelId, resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";

type VideoResponse = { id: string; status?: string; progress?: number | string; error?: { message?: string }; url?: string; result_url?: string; video_url?: string; content?: { video_url?: string; url?: string } | null };
type MiniMaxVideoResponse = { task_id?: string; id?: string; message?: string; status?: string; progress?: number | string; fail_reason?: string; error?: { message?: string } | string; url?: string; video_url?: string; result_url?: string; content?: { video_url?: string; url?: string } | null };
type SdVideoResponse = { task_id?: string; id?: string; object?: string; status?: string; progress?: number | string; created_at?: number; seconds?: number };
type ApiVideoResponse = VideoResponse | { code?: number | string; data?: VideoResponse | null; msg?: string; message?: string; error?: { message?: string } };
export type VideoReferencePreparation = {
    imageUrl: ReturnType<typeof createPublicImageUrlResolver>;
    imageData: Map<string, Promise<string>>;
    mediaUrls: Map<string, Promise<string>>;
    files: Map<string, Promise<Blob>>;
};
type RequestOptions = { signal?: AbortSignal; preparation?: VideoReferencePreparation };

/** 只在一次准备内共享，失败 Promise 也复用；下次点击创建新的登记。 */
export function createVideoReferencePreparation(): VideoReferencePreparation {
    return { imageUrl: createPublicImageUrlResolver(), imageData: new Map(), mediaUrls: new Map(), files: new Map() };
}

function videoReferenceImageData(image: ReferenceImage, options?: RequestOptions) {
    const key = image.storageKey || image.dataUrl || image.url || "", cache = options?.preparation?.imageData;
    let pending = cache?.get(key);
    if (!pending) { pending = imageToDataUrl(image); cache?.set(key, pending); }
    return pending;
}

function videoReferenceUrl(media: ReferenceVideo | ReferenceAudio, options?: RequestOptions) {
    const key = JSON.stringify([media.storageKey, media.storageKey ? undefined : media.url]);
    const cache = options?.preparation?.mediaUrls;
    let pending = cache?.get(key);
    if (!pending) { pending = ensurePublicMediaUrl(media); cache?.set(key, pending); }
    return pending;
}

function validateVideoReferences(format: AiConfig["apiFormat"], images: ReferenceImage[], videos: ReferenceVideo[], audios: ReferenceAudio[]) {
    const limits = format === "gemini" ? [Infinity, 1, 1] : [format === "minimax" || format === "sd" ? 9 : 7, 3, 3];
    [images, videos, audios].forEach((items, index) => {
        if (items.length <= limits[index]) return;
        const label = ["图片", "视频", "音频"][index];
        throw new Error(`当前 ${format} 视频协议最多发送 ${limits[index]} 份参考${label}，已选 ${items.length} 份；请移除超出的素材：${items.slice(limits[index]).map((item) => item.name).join("、")}`);
    });
}

/** 后端生成任务的返回：任务视图 + 服务端已经转存好的产物清单。 */
export type GenerationJobOutcome = { job: GenerationJobView; items: GenerationJobItem[] };

/** 一次「本来要发给上游」的视频请求：地址、请求体和调用日志参数。 */
export type VideoJobRequest = { url: string; body: unknown; logParams: unknown };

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
    const seconds = clampVideoSeconds(config.videoSeconds);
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
    options?: MediaJobOptions & { deferChargeSettlement?: boolean; preparedRequest?: VideoJobRequest; preparation?: VideoReferencePreparation },
): Promise<GenerationJobOutcome> {
    const selectedModel = (config.model || config.videoModel).trim();
    assertModelAvailable(config, selectedModel);
    // 画布、快速创作和恢复重试都必须经过同一归一化入口。
    config = buildVideoConfig(config, selectedModel);
    const requestConfig = resolveModelRequestConfig(config, selectedModel);
    validateVideoJobConfig(config, selectedModel);
    const request = options?.preparedRequest || await prepareVideoJobRequest(config, prompt, references, videoReferences, audioReferences, options);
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
        pricingVersion: config.pricingVersion,
        // 仅用于调用日志；计费参数由服务端从请求体里自己解析。
        requestParams: request.logParams,
        submitId: options?.submitId,
        logId: options?.logId,
        itemId: options?.itemId,
        taskCreatedAt: options?.taskCreatedAt,
        onBeforePost: options?.onBeforePost,
        signal: options?.signal,
        onProgress: options?.onProgress,
        onSubmitted: options?.onSubmitted,
        onPostStarted: options?.onPostStarted,
    });
}

/** 组运行在任何生成 POST 前构造真实请求；执行只使用本次准备的请求体。 */
export async function prepareVideoJobRequest(config: AiConfig, prompt: string, references: ReferenceImage[], videos: ReferenceVideo[], audios: ReferenceAudio[], options?: RequestOptions): Promise<VideoJobRequest> {
    const model = (config.model || config.videoModel).trim();
    assertModelAvailable(config, model);
    config = buildVideoConfig(config, model);
    validateVideoJobConfig(config, model);
    const requestConfig = resolveModelRequestConfig(config, model);
    validateVideoReferences(requestConfig.apiFormat, references, videos, audios);
    options = { ...options, preparation: options?.preparation || createVideoReferencePreparation() };
    const knownError = await referenceImagesError(references.filter((image) => Number(image.bytes) > 0 || image.dataUrl?.startsWith("data:")));
    if (knownError) throw new Error(knownError);
    references = await Promise.all(references.map(async (image) => Number(image.bytes) > 0 || image.dataUrl?.startsWith("data:") ? image
        : { ...image, url: image.url || (/^https?:\/\//i.test(image.dataUrl) ? image.dataUrl : undefined), dataUrl: await videoReferenceImageData(image, options), dataUrlPrepared: true as const }));
    const referenceError = await referenceImagesError(references);
    if (referenceError) throw new Error(referenceError);
    if (requestConfig.apiFormat === "minimax") return buildMiniMaxVideoRequest(requestConfig, model, prompt, references, videos, audios, options);
    if (requestConfig.apiFormat === "sd") return buildSdVideoRequest(requestConfig, model, prompt, references, videos, audios, options);
    if (requestConfig.apiFormat === "gemini") return buildGeminiVideoRequest(requestConfig, model, prompt, references, videos, audios, options);
    return buildOpenAIVideoRequest(requestConfig, model, prompt, references, videos, audios, options);
}

/** 视频请求同时带 resolution 和 size 时，size 必须按所选清晰度生成，避免两个字段互相冲突。 */
function requestVideoSize(config: AiConfig) {
    if (/^\d+:\d+$/.test(config.size)) return computeVideoSize(normalizeVideoResolution(config.vquality), config.size);
    const size = normalizeVideoSize(config.size);
    if (!size || size === "auto") return "";
    const match = size.match(/^(\d+)x(\d+)$/);
    if (!match) return size;
    return computeVideoSize(normalizeVideoResolution(config.vquality), `${match[1]}:${match[2]}`);
}
/** 按 OpenAI 视频协议构造请求体；参考图拿不到公网地址时退回 multipart。 */
async function buildOpenAIVideoRequest(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions, requestFormat = config.referenceImageRequestFormat): Promise<VideoJobRequest> {
    const url = buildApiUrl(config.baseUrl, "/videos");
    const resolvePublicImageUrl = options?.preparation?.imageUrl || createPublicImageUrlResolver();
    if (requestFormat === "url") {
        const seconds = clampVideoSeconds(config.videoSeconds);
        let images: string[];
        let referenceVideos: string[];
        let referenceAudios: string[];
        try {
            [images, referenceVideos, referenceAudios] = await Promise.all([
                Promise.all(references.map(resolvePublicImageUrl)),
                Promise.all(videoReferences.map((media) => videoReferenceUrl(media, options))),
                Promise.all(audioReferences.map((media) => videoReferenceUrl(media, options))),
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
    const seconds = clampVideoSeconds(config.videoSeconds);
    body.append("seconds", seconds);
    body.append("duration", seconds);
    const requestSize = requestVideoSize(config);
    if (requestSize) body.append("size", requestSize);
    body.append("resolution", normalizeVideoResolution(config.vquality));
    body.append("preset", "normal");
    const files = await Promise.all(references.map(async (image) => dataUrlToFile({ ...image, dataUrl: await videoReferenceImageData(image, options) })));
    files.forEach((file) => body.append("input_reference[]", file));
    if (config.videoMode === "frames") {
        body.append("mode", "frames");
        if (files[0]) body.append("first_frame", files[0]);
        if (files[1]) body.append("last_frame", files[1]);
    }
    const videoFiles = await Promise.all(videoReferences.map((video) => referenceMediaFile(video.storageKey, video.url, video.name, video.type, options)));
    videoFiles.forEach((file) => body.append("reference_videos", file));
    const audioFiles = await Promise.all(audioReferences.map((audio) => referenceMediaFile(audio.storageKey, audio.url, audio.name, audio.type, options)));
    audioFiles.forEach((file) => body.append("reference_audios", file));
    const logParams = formDataToCurl(body, { url: legacyProxyVideoUrl(config, url), headers: { Authorization: "Bearer ***" } });
    return { url, body, logParams };
}

/** 按 MiniMax H3 协议构造请求体；参考素材拿不到公网地址时退回 multipart。 */
async function buildMiniMaxVideoRequest(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions, requestFormat = config.referenceImageRequestFormat): Promise<VideoJobRequest> {
    const url = buildApiUrl(config.baseUrl, "/videos");
    const resolvePublicImageUrl = options?.preparation?.imageUrl || createPublicImageUrlResolver();
    const quality = miniMaxModelResolution(modelOptionName(model)) || config.vquality;
    const highResolution = isMiniMaxHighResolution(quality);
    const workflowId = config.supportsWorkflowId ? resolveMiniMaxWorkflow(config.videoWorkflowId, references.length, videoReferences.length, audioReferences.length, highResolution) : "";
    const size = normalizeMiniMaxSize(config.size, quality);
    const aspectRatio = highResolution ? miniMaxVideoRatio(config.size) : undefined;
    const seconds = clampVideoSeconds(config.videoSeconds);
    if (requestFormat === "url") {
        let images: string[];
        let referenceVideos: string[];
        let referenceAudios: string[];
        try {
            [images, referenceVideos, referenceAudios] = await Promise.all([
                Promise.all(references.map(resolvePublicImageUrl)),
                Promise.all(videoReferences.map((media) => videoReferenceUrl(media, options))),
                Promise.all(audioReferences.map((media) => videoReferenceUrl(media, options))),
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
    const imageFiles = await Promise.all(references.map(async (image) => dataUrlToFile({ ...image, dataUrl: await videoReferenceImageData(image, options) })));
    imageFiles.forEach((file) => body.append("images", file));
    const videoFiles = await Promise.all(videoReferences.map((video) => referenceMediaFile(video.storageKey, video.url, video.name, video.type, options)));
    videoFiles.forEach((file) => body.append("reference_videos", file));
    const audioFiles = await Promise.all(audioReferences.map((audio) => referenceMediaFile(audio.storageKey, audio.url, audio.name, audio.type, options)));
    audioFiles.forEach((file) => body.append("reference_audios", file));
    const logParams = formDataToCurl(body, { url: legacyProxyVideoUrl(config, url), headers: { Authorization: "Bearer ***" } });
    return { url, body, logParams };
}

/** 按 SD 视频协议构造请求体（参考素材只认公网地址）。 */
async function buildSdVideoRequest(config: AiConfig, model: string, prompt: string, references: ReferenceImage[], videoReferences: ReferenceVideo[], audioReferences: ReferenceAudio[], options?: RequestOptions): Promise<VideoJobRequest> {
    const url = buildApiUrl(config.baseUrl, "/videos");
    const resolvePublicImageUrl = options?.preparation?.imageUrl || createPublicImageUrlResolver();
    const [images, videos, audios] = await Promise.all([
        Promise.all(references.map(resolvePublicImageUrl)),
        Promise.all(videoReferences.map((media) => videoReferenceUrl(media, options))),
        Promise.all(audioReferences.map((media) => videoReferenceUrl(media, options))),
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
            ratio: sdVideoRatio(config.size),
            duration: Number(clampVideoSeconds(config.videoSeconds)),
        },
    };
    return { url, body, logParams: prepareAiLogValue(body) };
}

async function referenceMediaFile(storageKey: string | undefined, url: string | undefined, name: string, type: string, options?: RequestOptions) {
    const source = storageKey ? `/go-api/storage/files/${encodeURIComponent(storageKey)}` : url;
    const cache = options?.preparation?.files, key = source || "";
    let pending = cache?.get(key);
    if (!pending) {
        pending = (async () => {
            const response = source ? await fetch(source, { signal: options?.signal }) : null;
            if (!response?.ok) throw new Error(`读取参考素材失败：${name}`);
            const blob = await response.blob();
            if (!blob.size) throw new Error(`参考素材内容为空：${name}`);
            return blob;
        })();
        cache?.set(key, pending);
    }
    const blob = await pending;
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
    return miniMaxSizes[ratio]?.[String(level)] || miniMaxSizes[ratio]?.["768"] || "1376x768";
}

function isMiniMaxHighResolution(value: string) {
    return /^(2K|4K)$/i.test(value.trim());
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

export function validateVideoJobConfig(config: AiConfig, model: string) {
    const actual = resolveModelRequestConfig(config, model);
    assertVideoConfig(actual, actual.model);
    if (!supportsVideoRatio(actual.apiFormat, config.size)) throw new Error("所选视频协议不支持当前比例，请更换比例");
}

function assertVideoConfig(config: AiConfig, model: string) {
    if (!model) throw new Error("请先配置视频模型");
    if (!config.baseUrl.trim()) throw new Error("请先配置 Base URL");
    if (!config.apiKey.trim()) throw new Error("请先配置 API Key");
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
    try { return await referenceMediaFile(item.storageKey, item.url, item.name || fallbackName, item.type || "application/octet-stream", options); }
    catch (error) {
        if (options?.signal?.aborted) throw error;
        throw new Error(apiText(errorKey));
    }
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
    const images = await Promise.all(references.map((image) => videoReferenceImageData(image, options)));
    const mode = resolveVideoMode(config.videoMode, images.length);
    const instance: Record<string, unknown> = { prompt };
    if (mode === "frames") {
        if (images[0]) instance.image = parseDataUrlInline(images[0]);
        if (images[1]) instance.lastFrame = parseDataUrlInline(images[1]);
    } else instance.referenceImages = images.map((image) => ({ image: parseDataUrlInline(image), referenceType: "asset" }));
    if (videoReferences[0]) instance.video = await fileToGeminiInline(await referenceMediaToFile(videoReferences[0], "ref.mp4", "invalidReferenceVideo", options));
    if (audioReferences[0]) instance.audio = await fileToGeminiInline(await referenceMediaToFile(audioReferences[0], "ref.mp3", "invalidReferenceAudio", options));
    const body = { instances: [instance], parameters: { aspectRatio: videoAspectRatio(config.size), durationSeconds: Number(clampVideoSeconds(config.videoSeconds)), resolution: normalizeVideoResolution(config.vquality), generateAudio: boolConfig(config.videoGenerateAudio, true), addWatermark: boolConfig(config.videoWatermark, false) } };
    return { url: geminiVideoRawUrl(config, model, "predictLongRunning"), body, logParams: prepareAiLogValue(body) };
}

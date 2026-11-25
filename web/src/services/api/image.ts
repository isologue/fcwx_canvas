import { assertModelAvailable } from "@/stores/use-config-store";
import { imageSizePresets, inferMediaScale } from "@/lib/media-size";
import axios from "axios";

import { buildAiProxyUrl, buildApiUrl, inferModelApiFormat, modelOptionName, proxyChannelId, resolveModelRequestConfig, resolveModelScript, type AiConfig, type ModelChannel } from "@/stores/use-config-store";
import { normalizePluginImages, runModelPlugin } from "./model-plugin";
import { nanoid } from "nanoid";
import { buildImageReferencePromptText } from "@/lib/image-reference-prompt";
import { dataUrlToFile, normalizeImageSource } from "@/lib/image-utils";
import { createPublicImageUrlResolver, imageToDataUrl } from "@/services/image-storage";
import { buildAiErrorResponseResult, buildReferenceAssetLogParams, generationDurationSeconds, prepareAiLogValue, reportAiCall, type AiCallLogKind } from "@/services/ai-call-log";
import type { ReferenceImage } from "@/types/image";

export type AiTextMessage = {
    role: "system" | "user" | "assistant";
    content: string | Array<{ type: "text"; text: string } | { type: "image_url"; image_url: { url: string } }>;
};

type ResponseToolCall = {
    id: string;
    type: "function";
    function: { name: string; arguments: string };
    thoughtSignature?: string;
};

type ResponseInputMessage =
    | AiTextMessage
    | { type: "function_call"; call_id: string; name: string; arguments: string; thoughtSignature?: string }
    | { role: "tool"; tool_call_id: string; content: string };

type ResponseFunctionTool = {
    type: "function";
    function: {
        name: string;
        description?: string;
        parameters: Record<string, unknown>;
        strict?: boolean;
    };
};

type ToolResponseResult = {
    content: string;
    toolCalls: ResponseToolCall[];
};

type ToolChoice = "auto" | "required" | { type: "function"; name: string };
type ResponseMessageContent = AiTextMessage["content"] | string;
type ResponseInputContent = { type: "input_text"; text: string } | { type: "input_image"; image_url: string };
type ResponseInputItem =
    | { role: "system" | "user" | "assistant"; content: string | ResponseInputContent[] }
    | { type: "function_call"; call_id: string; name: string; arguments: string }
    | { type: "function_call_output"; call_id: string; output: string };
type ResponseApiToolDefinition = {
    type: "function";
    name: string;
    description?: string;
    parameters: Record<string, unknown>;
    strict?: boolean;
};
type ResponseApiOutputItem =
    | { type?: "message"; content?: Array<{ type?: string; text?: string }> }
    | { type?: "function_call"; id?: string; call_id?: string; name?: string; arguments?: string };
type ResponseApiPayload = {
    id?: string;
    output?: ResponseApiOutputItem[];
    output_text?: string;
    error?: { message?: string };
    code?: number;
    msg?: string;
};
type ResponseStreamState = { buffer: string; text: string; payload?: ResponseApiPayload; error?: string };

export type GeneratedImage = { id: string; dataUrl: string };
export type ImageGenerationTask = { id: string; provider: "openai" | "gemini"; model: string; requestParams: unknown; createResponse?: unknown; pollPath?: "/images/edits" | "/images/generations"; pollUrl?: string };
export type ImageGenerationStart =
    | { mode: "immediate"; images: GeneratedImage[]; requestParams: unknown; responseResult: unknown }
    | { mode: "task"; task: ImageGenerationTask };
export type ImageGenerationTaskState =
    | { status: "pending"; progress?: number }
    | { status: "completed"; images: GeneratedImage[]; responseResult: unknown }
    | { status: "failed"; error: string; responseResult?: unknown };
type GeminiPart = {
    text?: string;
    inlineData?: { mimeType?: string; data?: string };
    inline_data?: { mime_type?: string; mimeType?: string; data?: string };
    fileData?: { mimeType?: string; fileUri?: string };
    file_data?: { mime_type?: string; file_uri?: string };
    functionCall?: { id?: string; name?: string; args?: Record<string, unknown> };
    functionResponse?: { id?: string; name?: string; response?: Record<string, unknown> };
    thoughtSignature?: string;
    thought_signature?: string;
};
type GeminiContent = { role?: "user" | "model"; parts: GeminiPart[] };
type GeminiPayload = {
    candidates?: Array<{ content?: { parts?: GeminiPart[] }; finishReason?: string }>;
    models?: Array<{ name?: string }>;
    error?: { message?: string };
    promptFeedback?: { blockReason?: string };
};
type GeminiStreamState = { buffer: string; text: string; toolCalls: ResponseToolCall[]; error?: string };
type RequestOptions = { signal?: AbortSignal };
type OpenAiImagePollPath = "/images/edits" | "/images/generations";

const IMAGE_QUALITY_VALUES = ["low", "medium", "high", "xhigh", "max", "standard", "hd"];
const DEFAULT_IMAGE_SHORT_SIDE = 1024;
const IMAGE_SIZE_STEP = 16;
const IMAGE_MIN_PIXELS = 655360;
const IMAGE_MAX_PIXELS = 8294400;
const IMAGE_MAX_EDGE = 3840;
const IMAGE_MAX_RATIO = 3;
const IMAGE_OUTPUT_FORMAT = "png";
const IMAGE_REQUEST_TIMEOUT_MS = 10 * 60_000;
const IMAGE_TASK_POLL_INTERVAL_MS = 2500;
const IMAGE_TASK_MAX_ATTEMPTS = 240;
const IMAGE_TASK_MAX_CONSECUTIVE_ERRORS = 5;
const IMAGE_TASK_MAX_INITIAL_NOT_FOUND = 3;
const asyncUnsupported = new Set<string>();

type ImageTaskExecutionError = Error & { imageTaskExecution?: true };

const GEMINI_SUPPORTED_RATIOS = ["1:1", "1:4", "1:8", "2:3", "3:2", "3:4", "4:1", "4:3", "4:5", "5:4", "8:1", "9:16", "16:9", "21:9", "9:21"];

function normalizeQuality(quality: string) {
    const value = quality.trim().toLowerCase();
    return IMAGE_QUALITY_VALUES.includes(value) ? value : undefined;
}

/** Only "transparent" is forwarded; any other value (incl. empty) means keep the default opaque background. */
function normalizeBackground(background: string | undefined) {
    return background?.trim().toLowerCase() === "transparent" ? "transparent" : undefined;
}

function normalizeImageResponseFormat(value: AiConfig["imageResponseFormat"]) {
    return value === "b64_json" ? "b64_json" : "url";
}

/** Resolution and aspect ratio determine dimensions independently of quality. */
function resolveSize(resolution: string | undefined, ratio: string): string {
    const parsedRatio = parseImageRatio(ratio);
    const preset = imageSizePresets[resolution?.toLowerCase() || ""]?.[ratio];
    if (preset) return preset;
    const isLandscape = parsedRatio.width >= parsedRatio.height;
    const longRatio = isLandscape ? parsedRatio.width / parsedRatio.height : parsedRatio.height / parsedRatio.width;
    const shortSide = DEFAULT_IMAGE_SHORT_SIDE;
    const longSide = Math.round((shortSide * longRatio) / IMAGE_SIZE_STEP) * IMAGE_SIZE_STEP;

    const width = isLandscape ? longSide : shortSide;
    const height = isLandscape ? shortSide : longSide;
    validateImageSize(width, height);
    return `${width}x${height}`;
}

function parseRatioValue(value: string) {
    const parts = value.split(":");
    if (parts.length !== 2) throw new Error("图像尺寸格式不支持，请使用 auto、9:16 或 1024x1024");
    const w = Number(parts[0]);
    const h = Number(parts[1]);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) throw new Error("图像比例必须是正数，例如 9:16");
    return { width: w, height: h };
}

function parseImageRatio(value: string) {
    const ratio = parseRatioValue(value);
    if (Math.max(ratio.width, ratio.height) / Math.min(ratio.width, ratio.height) > IMAGE_MAX_RATIO) throw new Error("图像宽高比不能超过 3:1，请调整尺寸");
    return ratio;
}

function parseImageDimensions(value: string) {
    const match = value.match(/^(\d+)x(\d+)$/i);
    if (!match) return null;
    return { width: Number(match[1]), height: Number(match[2]) };
}

function validateImageSize(width: number, height: number) {
    if (!Number.isInteger(width) || !Number.isInteger(height) || width <= 0 || height <= 0) throw new Error("图像尺寸必须是正整数，例如 1024x1024");
    if (width % IMAGE_SIZE_STEP !== 0 || height % IMAGE_SIZE_STEP !== 0) throw new Error("图像尺寸的宽高必须是 16 的倍数，请调整尺寸");
    if (Math.max(width, height) > IMAGE_MAX_EDGE) throw new Error("图像尺寸最长边不能超过 3840px，请调整尺寸");
    if (Math.max(width, height) / Math.min(width, height) > IMAGE_MAX_RATIO) throw new Error("图像宽高比不能超过 3:1，请调整尺寸");
    const pixels = width * height;
    if (pixels < IMAGE_MIN_PIXELS || pixels > IMAGE_MAX_PIXELS) throw new Error("图像总像素需在 655360 到 8294400 之间，请调整尺寸");
}

function resolveRequestSize(size: string, resolution?: string) {
    const value = size.trim();
    const scale = resolution?.toLowerCase();
    if (!value || value.toLowerCase() === "auto") return scale && scale !== "auto" ? resolveSize(scale, "1:1") : undefined;
    const dimensions = parseImageDimensions(value);
    if (dimensions) {
        validateImageSize(dimensions.width, dimensions.height);
        return `${dimensions.width}x${dimensions.height}`;
    }
    if (value.includes(":")) return resolveSize(scale, value);
    throw new Error("图像尺寸格式不支持，请使用 auto、9:16 或 1024x1024");
}

function resolveGeminiImageConfig(config: AiConfig) {
    const value = config.size.trim();
    const dimensions = parseImageDimensions(value);
    const ratio = dimensions ? `${dimensions.width}:${dimensions.height}` : value;
    const aspectRatio = value && value.toLowerCase() !== "auto" ? closestGeminiAspectRatio(ratio) : undefined;
    const imageSize = resolveGeminiImageSize(config.resolution === "auto" ? "auto" : config.resolution || inferMediaScale(config.size));
    const image = { ...(aspectRatio ? { aspectRatio } : {}), ...(imageSize ? { imageSize } : {}) };
    return Object.keys(image).length ? { imageConfig: image } : {};
}

function closestGeminiAspectRatio(value: string) {
    const ratio = parseImageRatio(value);
    const target = ratio.width / ratio.height;
    return GEMINI_SUPPORTED_RATIOS.reduce((best, item) => {
        const current = parseRatioValue(item);
        const bestRatio = parseRatioValue(best);
        return Math.abs(current.width / current.height - target) < Math.abs(bestRatio.width / bestRatio.height - target) ? item : best;
    });
}

function resolveGeminiImageSize(value: string) {
    const normalized = value.trim().toUpperCase();
    return normalized === "1K" || normalized === "2K" || normalized === "4K" ? normalized : undefined;
}

function resolveImageDataUrl(item: Record<string, unknown>) {
    if (typeof item.b64_json === "string" && item.b64_json) {
        return `data:image/png;base64,${item.b64_json}`;
    }
    if (typeof item.url === "string" && item.url) {
        return normalizeImageSource(item.url);
    }
    return null;
}

function imageTaskKey(config: AiConfig, endpoint: string) {
    return `${config.apiFormat}:${config.baseUrl.trim().replace(/\/+$/, "")}:${endpoint}:${config.model}`;
}

function attachImageRequestParams(error: unknown, requestParams: unknown) {
    if (error && typeof error === "object") {
        (error as { requestParams?: unknown }).requestParams = requestParams;
        return error;
    }
    return Object.assign(new Error(String(error || "图片请求失败")), { requestParams });
}

async function startImagesWithAsyncFallback(input: {
    key: string;
    config: AiConfig;
    create: (asyncMode: boolean) => Promise<unknown>;
    requestParams: (asyncMode: boolean) => unknown;
    parseImmediate: (payload: unknown) => GeneratedImage[] | null;
    pollPath?: OpenAiImagePollPath;
}): Promise<ImageGenerationStart> {
    const create = async (asyncMode: boolean) => {
        const requestParams = prepareAiLogValue(input.requestParams(asyncMode));
        try {
            return { payload: await input.create(asyncMode), requestParams };
        } catch (error) {
            throw attachImageRequestParams(error, requestParams);
        }
    };
    const finishImmediate = (payload: unknown, requestParams: unknown): ImageGenerationStart => {
        const responseResult = prepareAiLogValue(payload);
        try {
            return { mode: "immediate", images: parseRequiredImages(payload, input.parseImmediate), requestParams, responseResult };
        } catch (error) {
            throw Object.assign(error instanceof Error ? error : new Error("图片接口没有返回图片"), { requestParams, responseResult });
        }
    };
    if (asyncUnsupported.has(input.key)) {
        const result = await create(false);
        return finishImmediate(result.payload, result.requestParams);
    }
    let result: { payload: unknown; requestParams: unknown };
    try {
        result = await create(true);
    } catch (error) {
        if (!shouldFallbackWithoutAsync(error)) throw error;
        const fallback = await create(false);
        asyncUnsupported.add(input.key);
        return finishImmediate(fallback.payload, fallback.requestParams);
    }
    try {
        const images = input.parseImmediate(result.payload);
        if (images?.length) return { mode: "immediate", images, requestParams: result.requestParams, responseResult: prepareAiLogValue(result.payload) };
    } catch (error) {
        if (!shouldFallbackWithoutAsync(error)) {
            throw Object.assign(attachImageRequestParams(error, result.requestParams), { responseResult: prepareAiLogValue(result.payload) });
        }
        const fallback = await create(false);
        asyncUnsupported.add(input.key);
        return finishImmediate(fallback.payload, fallback.requestParams);
    }
    const taskId = imageTaskId(result.payload);
    if (taskId) {
        const pollUrl = imageTaskPollUrl(result.payload);
        return {
            mode: "task",
            task: {
                id: taskId,
                provider: input.config.apiFormat === "gemini" ? "gemini" : "openai",
                model: input.config.model,
                requestParams: result.requestParams,
                createResponse: prepareAiLogValue(result.payload),
                ...(input.pollPath ? { pollPath: input.pollPath } : {}),
                ...(pollUrl ? { pollUrl } : {}),
            },
        };
    }
    const reason = readTaskFailure(result.payload);
    if (reason) throw attachImageRequestParams(responsePayloadError(reason, result.payload), result.requestParams);
    const fallback = await create(false);
    asyncUnsupported.add(input.key);
    return finishImmediate(fallback.payload, fallback.requestParams);
}

async function requestImagesWithAsyncFallback(input: {
    key: string;
    config: AiConfig;
    create: (asyncMode: boolean) => Promise<unknown>;
    requestParams: (asyncMode: boolean) => unknown;
    parseImmediate: (payload: unknown) => GeneratedImage[] | null;
    options?: RequestOptions;
}) {
    const start = await startImagesWithAsyncFallback(input);
    if (start.mode === "immediate") return start.images;
    try {
        return await pollImageTask({ ...input.config, apiFormat: start.task.provider }, start.task, input.parseImmediate, input.options);
    } catch (error) {
        throw markImageTaskExecutionError(error);
    }
}

function alternateImageApiFormat(apiFormat: AiConfig["apiFormat"]): "openai" | "gemini" | undefined {
    if (apiFormat === "openai") return "gemini";
    if (apiFormat === "gemini") return "openai";
    return undefined;
}

function shouldTryAlternateImageApiFormat(config: AiConfig, alternate: "openai" | "gemini") {
    const inferred = inferModelApiFormat(config.model);
    return !inferred || inferred === alternate;
}

function markImageTaskExecutionError(error: unknown) {
    if (error instanceof Error) {
        (error as ImageTaskExecutionError).imageTaskExecution = true;
        return error;
    }
    const wrapped = new Error(String(error || "图片任务执行失败")) as ImageTaskExecutionError;
    wrapped.imageTaskExecution = true;
    return wrapped;
}

function imageRequestErrorStatus(error: unknown) {
    const validStatus = (value: unknown) => typeof value === "number" && value >= 100 && value <= 599 ? value : undefined;
    if (axios.isAxiosError(error)) return validStatus(error.response?.status);
    if (isRecord(error)) {
        const status = validStatus(error.status);
        if (status) return status;
        if (isRecord(error.responseResult)) return validStatus(error.responseResult.code);
    }
    return undefined;
}

function imageRequestErrorText(error: unknown) {
    const messages = [error instanceof Error ? error.message : "", readAxiosError(error, "")];
    if (axios.isAxiosError(error)) messages.push(readApiErrorMessage(error.response?.data));
    if (isRecord(error) && error.responseResult) {
        try {
            messages.push(JSON.stringify(error.responseResult));
        } catch {
            // Ignore non-serializable response payloads.
        }
    }
    return messages.filter(Boolean).join(" ");
}

function isLikelyProtocolMismatchError(error: unknown) {
    if (isRequestCancelled(error) || isRecord(error) && error.imageContentRefused) return false;
    const status = imageRequestErrorStatus(error);
    const text = imageRequestErrorText(error);
    if (/gemini.*(?:(?:mask|蒙版).*(?:unsupported|not support|不支持)|(?:unsupported|not support|不支持).*(?:mask|蒙版))/i.test(text)) return true;
    if (status && [401, 403, 408, 425, 429].includes(status)) return false;
    if (status && status >= 500) return false;
    if (status && ![400, 404, 405, 415, 422].includes(status)) return false;
    if (status && [404, 405, 415].includes(status)) return true;
    return /(?:field|parameter|body|json|schema|payload|request|image|images|contents|parts|endpoint|method|unsupported|unmarshal|parse|invalid)/i.test(text);
}

async function withImageApiFormatFallback<T>(config: AiConfig, run: (requestConfig: AiConfig) => Promise<T>, options?: { hasMask?: boolean }) {
    try {
        return await run(config);
    } catch (error) {
        const alternate = alternateImageApiFormat(config.apiFormat);
        if (isRecord(error) && error.imageTaskExecution) throw error;
        if (!alternate || !shouldTryAlternateImageApiFormat(config, alternate) || !isLikelyProtocolMismatchError(error) || (options?.hasMask && alternate === "gemini")) throw error;
        return run({ ...config, apiFormat: alternate });
    }
}

function parseRequiredImages(payload: unknown, preferred: (payload: unknown) => GeneratedImage[] | null) {
    const images = preferred(payload) || findTaskImages(payload);
    if (!images?.length) throw responsePayloadError(readTaskFailure(payload) || "接口没有返回图片", payload);
    return images;
}

function tryParseOpenAiImages(payload: unknown) {
    if (!isRecord(payload)) return null;
    const message = readPayloadError(payload);
    if (message) {
        const error = responsePayloadError(message, payload) as Error & { status?: number };
        if (typeof payload.code === "number") error.status = payload.code;
        throw error;
    }
    const imageList = [payload.data, payload.images, payload.results].find(Array.isArray);
    if (!Array.isArray(imageList)) return null;
    const images = imageList.map((item) => isRecord(item) ? resolveImageDataUrl(item) : null).filter((value): value is string => Boolean(value)).map((dataUrl) => ({ id: nanoid(), dataUrl }));
    return images.length ? images : null;
}

function parseImagePayload(payload: unknown) {
    const images = tryParseOpenAiImages(payload);
    if (images?.length) return images;
    const rawKeys = isRecord(payload) ? Object.keys(payload).filter((key) => !["code", "msg", "error"].includes(key)) : [];
    throw new Error(rawKeys.length
        ? `接口返回了未知格式的数据（字段：${rawKeys.join("、")}），请检查模型或接口兼容性`
        : "接口没有返回图片，请检查提示词是否触发安全审核或模型是否支持该操作");
}

function tryParseGeminiImages(payload: unknown) {
    if (!isRecord(payload)) return null;
    validateGeminiPayload(payload as GeminiPayload);
    if (!Array.isArray(payload.candidates)) return null;
    const images = (payload as GeminiPayload).candidates
        ?.flatMap((candidate) => candidate.content?.parts || [])
        .map((part) => {
            const inlineData = part.inlineData || (part.inline_data ? { mimeType: part.inline_data.mimeType || part.inline_data.mime_type, data: part.inline_data.data } : undefined);
            if (inlineData?.data) return `data:${inlineData.mimeType || "image/png"};base64,${inlineData.data}`;
            const fileUri = part.fileData?.fileUri || part.file_data?.file_uri;
            return fileUri ? normalizeImageSource(fileUri) : null;
        })
        .filter((value): value is string => Boolean(value))
        .map((dataUrl) => ({ id: nanoid(), dataUrl })) || [];
    return images.length ? images : null;
}

function findTaskImages(payload: unknown, depth = 0): GeneratedImage[] | null {
    if (depth > 4) return null;
    const direct = tryParseOpenAiImages(payload) || tryParseGeminiImages(payload);
    if (direct?.length) return direct;
    if (Array.isArray(payload)) {
        const images = payload.map((item) => isRecord(item) ? resolveImageDataUrl(item) : null).filter((value): value is string => Boolean(value)).map((dataUrl) => ({ id: nanoid(), dataUrl }));
        return images.length ? images : null;
    }
    if (!isRecord(payload)) return null;
    for (const key of ["images", "data", "result", "output", "response", "finalResponse"]) {
        const images = findTaskImages(payload[key], depth + 1);
        if (images?.length) return images;
    }
    return null;
}

function imageTaskId(payload: unknown): string {
    if (!isRecord(payload)) return "";
    if (typeof payload.task === "string" || typeof payload.task === "number") return String(payload.task).trim();
    for (const key of ["task_id", "taskId"]) {
        if (typeof payload[key] === "string" || typeof payload[key] === "number") return String(payload[key]).trim();
    }
    // Gemini async generateContent returns an operation resource as `name`.
    if (typeof payload.name === "string" && payload.name.trim()) return payload.name.trim();
    for (const key of ["task", "data", "result", "response"]) {
        const id: string = imageTaskId(payload[key]);
        if (id) return id;
    }
    return typeof payload.id === "string" || typeof payload.id === "number" ? String(payload.id).trim() : "";
}

function imageTaskPollUrl(payload: unknown): string {
    if (!isRecord(payload)) return "";
    for (const key of ["poll_url", "pollUrl"]) {
        if (typeof payload[key] === "string" && /^https?:\/\//i.test(payload[key].trim())) return payload[key].trim();
    }
    for (const key of ["task", "data", "result", "response"]) {
        const url = imageTaskPollUrl(payload[key]);
        if (url) return url;
    }
    return "";
}

function imageTaskStatus(payload: unknown): string {
    if (!isRecord(payload)) return "";
    for (const key of ["status", "state"]) {
        if (typeof payload[key] === "string") return payload[key].trim().toLowerCase();
    }
    if (payload.done === true) return "completed";
    for (const key of ["task", "data", "result", "response"]) {
        const status = imageTaskStatus(payload[key]);
        if (status) return status;
    }
    return "";
}

function imageTaskProgress(payload: unknown): number | undefined {
    if (!isRecord(payload)) return undefined;
    for (const key of ["progress", "percentage", "percent"]) {
        const raw = payload[key];
        const value = typeof raw === "string" ? Number(raw.replace("%", "")) : raw;
        if (typeof value === "number" && Number.isFinite(value)) return Math.max(0, Math.min(100, Math.round(value <= 1 ? value * 100 : value)));
    }
    for (const key of ["task", "data", "result", "response"]) {
        const progress = imageTaskProgress(payload[key]);
        if (progress !== undefined) return progress;
    }
    return undefined;
}

export async function pollImageGenerationTask(config: AiConfig, task: ImageGenerationTask, options?: RequestOptions): Promise<ImageGenerationTaskState> {
    assertModelAvailable(config, config.model || task.model);
    const taskConfig = { ...resolveModelRequestConfig(config, task.model), apiFormat: task.provider };
    try {
        const response = await requestImageTaskStatus(taskConfig, task, options);
        const payload = response.data;
        const errorMessage = readPayloadError(payload);
        if (errorMessage) return { status: "failed", error: errorMessage, responseResult: payload };
        const images = findTaskImages(payload);
        const status = imageTaskStatus(payload);
        if (images?.length && (!status || IMAGE_TASK_SUCCESS.has(status))) return { status: "completed", images, responseResult: payload };
        if (IMAGE_TASK_FAILED.has(status)) return { status: "failed", error: readTaskFailure(payload) || `图片任务${status === "expired" ? "已过期" : "失败"}`, responseResult: payload };
        if (IMAGE_TASK_SUCCESS.has(status)) return { status: "failed", error: readTaskFailure(payload) || "图片任务已完成，但没有返回图片", responseResult: payload };
        return { status: "pending", progress: imageTaskProgress(payload) };
    } catch (error) {
        if (axios.isAxiosError(error) && error.response && !isTransientTaskError(error)) {
            return { status: "failed", error: readAxiosError(error, "图片任务查询失败"), responseResult: error.response.data };
        }
        throw requestError(error, "图片任务查询失败");
    }
}

async function pollImageTask(config: AiConfig, task: ImageGenerationTask, preferred: (payload: unknown) => GeneratedImage[] | null, options?: RequestOptions) {
    let consecutiveErrors = 0;
    let initialNotFound = 0;
    for (let attempt = 0; attempt < IMAGE_TASK_MAX_ATTEMPTS; attempt += 1) {
        if (options?.signal?.aborted) throw new DOMException("Aborted", "AbortError");
        try {
            const response = await requestImageTaskStatus(config, task, options);
            consecutiveErrors = 0;
            const payload = response.data;
            const errorMessage = readPayloadError(payload);
            if (errorMessage) throw responsePayloadError(errorMessage, payload);
            const images = preferred(payload) || findTaskImages(payload);
            const status = imageTaskStatus(payload);
            if (images?.length && (!status || IMAGE_TASK_SUCCESS.has(status))) return images;
            if (IMAGE_TASK_FAILED.has(status)) throw responsePayloadError(readTaskFailure(payload) || `图片任务${status === "expired" ? "已过期" : "失败"}`, payload);
            if (IMAGE_TASK_SUCCESS.has(status)) throw responsePayloadError(readTaskFailure(payload) || "图片任务已完成，但没有返回图片", payload);
        } catch (error) {
            if (isRequestCancelled(error)) throw error;
            const status = axios.isAxiosError(error) ? error.response?.status : undefined;
            if (status === 404 && initialNotFound < IMAGE_TASK_MAX_INITIAL_NOT_FOUND) {
                initialNotFound += 1;
            } else if (isTransientTaskError(error) && consecutiveErrors < IMAGE_TASK_MAX_CONSECUTIVE_ERRORS) {
                consecutiveErrors += 1;
            } else {
                throw error;
            }
        }
        await waitForImageTask(IMAGE_TASK_POLL_INTERVAL_MS, options?.signal);
    }
    throw new Error("图片生成任务超时，请稍后重试");
}

const IMAGE_TASK_SUCCESS = new Set(["success", "successful", "succeeded", "completed", "done", "finished"]);
const IMAGE_TASK_FAILED = new Set(["failed", "failure", "error", "cancelled", "canceled", "expired"]);

function readImageRefusal(payload: unknown, depth = 0): string {
    if (!isRecord(payload) || depth > 4) return "";
    const refusal = typeof payload.refusal === "string" ? payload.refusal.trim() : "";
    const refused = Boolean(refusal) || payload.outcome === "content_refused";
    const message = refused ? (typeof payload.message === "string" ? payload.message.trim() : "") || refusal : "";
    if (message) return message;
    for (const key of ["result", "data", "response", "finalResponse", "task"]) {
        const nestedMessage = readImageRefusal(payload[key], depth + 1);
        if (nestedMessage) return nestedMessage;
    }
    return refused ? "上游拒绝了本次图片生成请求" : "";
}

function readPayloadError(payload: unknown) {
    if (!isRecord(payload)) return "";
    const refusal = readImageRefusal(payload);
    if (refusal) return refusal;
    if (typeof payload.code === "number" && payload.code !== 0) return typeof payload.msg === "string" ? payload.msg : isRecord(payload.error) && typeof payload.error.message === "string" ? payload.error.message : "请求失败";
    if (isRecord(payload.error) && typeof payload.error.message === "string") return payload.error.message;
    return "";
}

function readTaskFailure(payload: unknown): string {
    if (!isRecord(payload)) return readApiErrorMessage(payload);
    const error = readPayloadError(payload);
    if (error) return error;
    for (const key of ["fail_reason", "failReason", "failure_reason", "failureReason", "error_message", "reason", "status_message", "detail", "message", "msg"]) {
        const message = readApiErrorMessage(payload[key]);
        if (message) return message;
    }
    for (const key of ["error", "task", "data", "result", "response"]) {
        const message = readTaskFailure(payload[key]);
        if (message) return message;
    }
    return "";
}

function shouldFallbackWithoutAsync(error: unknown) {
    if (isRequestCancelled(error) || isRecord(error) && error.imageContentRefused) return false;
    const status = axios.isAxiosError(error) ? error.response?.status : isRecord(error) && typeof error.status === "number" ? error.status : undefined;
    if (status && [401, 403, 429].includes(status)) return false;
    if (status && [400, 404, 405, 415, 422].includes(status)) return true;
    return /(?:unknown|unsupported|not support|unrecognized|unexpected).{0,40}async|async.{0,40}(?:unknown|unsupported|not support|unrecognized|unexpected)/i.test(readAxiosError(error, ""));
}

function isTransientTaskError(error: unknown) {
    if (!axios.isAxiosError(error)) return false;
    const status = error.response?.status;
    return !error.response || status === 408 || status === 425 || status === 429 || Boolean(status && status >= 500);
}

function isRequestCancelled(error: unknown) {
    return axios.isCancel(error) || error instanceof DOMException && error.name === "AbortError";
}

function waitForImageTask(ms: number, signal?: AbortSignal) {
    return new Promise<void>((resolve, reject) => {
        if (signal?.aborted) {
            reject(new DOMException("Aborted", "AbortError"));
            return;
        }
        let timer: ReturnType<typeof setTimeout>;
        const onAbort = () => {
            clearTimeout(timer);
            reject(new DOMException("Aborted", "AbortError"));
        };
        timer = setTimeout(() => {
            signal?.removeEventListener("abort", onAbort);
            resolve();
        }, ms);
        signal?.addEventListener("abort", onAbort, { once: true });
    });
}

function readApiErrorMessage(value: unknown): string {
    if (!value) return "";
    if (typeof value === "string") {
        try {
            const parsed = JSON.parse(value);
            const inner = readApiErrorMessage(parsed) || value;
            if (inner === value && typeof parsed === "object" && parsed && Object.keys(parsed).length === 0) return "";
            return inner;
        } catch {
            if (/<[a-z][\s\S]*>/i.test(value)) return `服务返回了 HTML 错误页面（${value.slice(0, 80)}...）`;
            return value;
        }
    }
    if (typeof value !== "object") return "";
    const payload = value as { msg?: unknown; message?: unknown; error?: unknown; detail?: unknown };
    const errorMessage = typeof payload.error === "string" ? payload.error : (payload.error as { message?: unknown })?.message;
    return readApiErrorMessage(payload.msg) || readApiErrorMessage(payload.message) || readApiErrorMessage(errorMessage) || readApiErrorMessage(payload.detail) || "";
}

function readAxiosError(error: unknown, fallback: string) {
    if (axios.isCancel(error)) return "请求已取消";
    if (axios.isAxiosError(error)) {
        const apiMessage = readApiErrorMessage(error.response?.data);
        if (apiMessage) return apiMessage;
        const statusMessage = readStatusError(error.response?.status, fallback);
        return statusMessage || error.message || fallback;
    }
    if (error instanceof DOMException && error.name === "AbortError") return "请求已取消";
    return error instanceof Error ? readApiErrorMessage(error.message) || error.message : fallback;
}

function requestError(error: unknown, fallback: string) {
    return new Error(readAxiosError(error, fallback), { cause: error });
}

function responsePayloadError(message: string, responseResult: unknown) {
    const error = new Error(message) as Error & { responseResult: unknown };
    error.responseResult = responseResult;
    if (readImageRefusal(responseResult)) Object.assign(error, { imageContentRefused: true });
    return error;
}

function readStatusError(status: number | undefined, fallback: string) {
    if (status === 401 || status === 403) return "鉴权失败，请检查 API Key、套餐权限或模型权限";
    if (status === 429) return "请求被限流或额度不足，请稍后重试";
    if (status === 404) return "接口地址不存在（404），请检查 Base URL 和模型选择";
    if (status === 502) return "网关错误（502），接口服务暂时不可用，请稍后重试";
    if (status === 503) return "服务繁忙（503），请稍后重试";
    return status ? `请求失败（HTTP ${status}），请检查 Base URL 和 API Key 是否正确` : fallback;
}

function withSystemPrompt(config: AiConfig, prompt: string) {
    const systemPrompt = config.systemPrompt.trim();
    return systemPrompt ? `${systemPrompt}\n\n${prompt}` : prompt;
}

function aiApiUrl(config: AiConfig, path: string) {
    return buildAiProxyUrl(buildApiUrl(config.baseUrl, path), proxyChannelId(config));
}

async function requestImageTaskStatus(config: AiConfig, task: ImageGenerationTask, options?: RequestOptions) {
    if (task.pollUrl) {
        return axios.get<unknown>(buildAiProxyUrl(task.pollUrl, proxyChannelId(config)), {
            headers: config.apiFormat === "gemini" ? geminiHeaders(config) : aiHeaders(config),
            signal: options?.signal,
        });
    }
    if (config.apiFormat !== "gemini" && task.pollPath) {
        try {
            return await axios.get<unknown>(imageTaskApiUrl(config, task.id), {
                headers: aiHeaders(config),
                signal: options?.signal,
            });
        } catch (error) {
            const status = axios.isAxiosError(error) ? error.response?.status : undefined;
            if (!status || ![400, 404, 405, 415, 422].includes(status)) throw error;
            return axios.post<unknown>(aiApiUrl(config, task.pollPath), { model: task.model, task_id: task.id }, {
                headers: aiHeaders(config, "application/json"),
                signal: options?.signal,
            });
        }
    }
    return axios.get<unknown>(imageTaskApiUrl(config, task.id), {
        headers: config.apiFormat === "gemini" ? geminiHeaders(config) : aiHeaders(config),
        signal: options?.signal,
    });
}

function imageTaskApiUrl(config: AiConfig, taskId: string) {
    if (config.apiFormat !== "gemini") return aiApiUrl(config, `/images/tasks/${encodeURIComponent(taskId)}`);
    const baseUrl = config.baseUrl.trim().replace(/\/+$/, "").replace(/\/(?:v1beta|v1)$/i, "");
    if (/^(?:v1beta\/)?operations\//i.test(taskId)) {
        const operation = taskId.replace(/^v1beta\//i, "");
        return buildAiProxyUrl(`${baseUrl}/v1beta/${operation}`, proxyChannelId(config));
    }
    return buildAiProxyUrl(`${baseUrl}/v1/images/tasks/${encodeURIComponent(taskId)}`, proxyChannelId(config));
}

function aiHeaders(config: AiConfig, contentType?: string) {
    return {
        Authorization: `Bearer ${config.apiKey}`,
        ...(contentType ? { "Content-Type": contentType } : {}),
    };
}

function aiLogKindFromReason(kind: string): AiCallLogKind {
    if (kind.startsWith("image")) return "image";
    if (kind.startsWith("text")) return "text";
    return "other";
}

// 从生成参数里挑出适合入日志的字段（不含 base64 图片，避免日志膨胀）。
function buildImageRequestParams(config: AiConfig, extra?: Record<string, unknown>) {
    return {
        model: modelOptionName(config.model),
        count: config.count,
        size: (config as { size?: unknown }).size,
        quality: (config as { quality?: unknown }).quality,
        resolution: (config as { resolution?: unknown }).resolution,
        prompt: (config as { prompt?: unknown }).prompt,
        ...extra,
    };
}

// 包裹生成调用并上报 AI 调用日志。图片类日志由页面层在拿到 storageKey 后上报（这里只有 base64），此处只报文本等非图片类型。
async function withGenerationLog<T>(config: AiConfig, kind: string, run: () => Promise<T>, extra?: Record<string, unknown>) {
    const model = modelOptionName(config.model);
    const logKind = aiLogKindFromReason(kind);
    const requestParams = buildImageRequestParams(config, extra);
    const startedAt = Date.now();
    try {
        const result = await run();
        if (logKind !== "image") {
            void reportAiCall({ kind: logKind, model, status: "success", reason: kind, durationSeconds: generationDurationSeconds(startedAt), upstreamDurationSeconds: generationDurationSeconds(startedAt), requestParams });
        }
        return result;
    } catch (error) {
        if (logKind !== "image") {
            void reportAiCall({ kind: logKind, model, status: "failed", reason: kind, durationSeconds: generationDurationSeconds(startedAt), upstreamDurationSeconds: generationDurationSeconds(startedAt), requestParams, responseResult: buildAiErrorResponseResult(error), errorMessage: error instanceof Error ? error.message : String(error) });
        }
        throw error;
    }
}

function geminiBaseUrl(config: Pick<AiConfig, "baseUrl">) {
    const normalizedBaseUrl = config.baseUrl.trim().replace(/\/+$/, "");
    const lowerBaseUrl = normalizedBaseUrl.toLowerCase();
    return lowerBaseUrl.endsWith("/v1") || lowerBaseUrl.endsWith("/v1beta") ? normalizedBaseUrl : `${normalizedBaseUrl}/v1beta`;
}

function geminiModelName(model: string) {
    return model.trim().replace(/^models\//, "");
}

function geminiApiUrl(config: Pick<AiConfig, "baseUrl" | "model" | "managedKey" | "channelId">, action?: "generateContent" | "streamGenerateContent", search = "") {
    const baseUrl = geminiBaseUrl(config);
    const targetUrl = action ? `${baseUrl}/models/${encodeURIComponent(geminiModelName(config.model))}:${action}${search}` : `${baseUrl}/models${search}`;
    return buildAiProxyUrl(targetUrl, proxyChannelId(config));
}

function geminiHeaders(config: Pick<AiConfig, "apiKey">) {
    return {
        Authorization: `Bearer ${config.apiKey}`,
        "x-goog-api-key": config.apiKey,
        "Content-Type": "application/json",
    };
}

function withSystemMessage<T extends ResponseInputMessage>(config: AiConfig, messages: T[]): ResponseInputMessage[] {
    const systemPrompt = config.systemPrompt.trim();
    return systemPrompt ? [{ role: "system" as const, content: systemPrompt }, ...messages] : messages;
}

function toResponseInput(messages: ResponseInputMessage[]): ResponseInputItem[] {
    return messages.flatMap((message): ResponseInputItem[] => {
        if ("type" in message) return [message];
        if (message.role === "tool") return [{ type: "function_call_output", call_id: message.tool_call_id, output: message.content }];
        return [{ role: message.role, content: toResponseContent(message.content || "") }];
    });
}

function toResponseContent(content: ResponseMessageContent): string | ResponseInputContent[] {
    if (!Array.isArray(content)) return String(content || "");
    return content.map((item) => (item.type === "text" ? { type: "input_text" as const, text: item.text } : { type: "input_image" as const, image_url: item.image_url.url }));
}

function toResponseTool(tool: ResponseFunctionTool): ResponseApiToolDefinition {
    return {
        type: "function",
        name: tool.function.name,
        description: tool.function.description,
        parameters: tool.function.parameters,
        strict: tool.function.strict,
    };
}

function parseToolResponse(payload: ResponseApiPayload): ToolResponseResult {
    const output = payload.output || [];
    const content =
        payload.output_text ||
        output
            .flatMap((item) => (item.type === "message" ? item.content || [] : []))
            .map((item) => item.text || "")
            .join("");
    const toolCalls = output
        .filter((item): item is Extract<ResponseApiOutputItem, { type?: "function_call" }> => item.type === "function_call")
        .map((item) => ({
            id: item.call_id || item.id || "",
            type: "function" as const,
            function: { name: item.name || "", arguments: item.arguments || "{}" },
        }))
        .filter((item) => item.id && item.function.name);
    return { content, toolCalls };
}

function isRecord(value: unknown): value is Record<string, unknown> {
    return Boolean(value && typeof value === "object" && !Array.isArray(value));
}

function responseErrorMessage(value: unknown) {
    if (!isRecord(value)) return "";
    const error = isRecord(value.error) ? value.error : undefined;
    const response = isRecord(value.response) ? value.response : undefined;
    const responseError = response && isRecord(response.error) ? response.error : undefined;
    return stringValue(value.msg) || stringValue(error?.message) || stringValue(responseError?.message);
}

function stringValue(value: unknown) {
    return typeof value === "string" ? value : "";
}

function validateResponsePayload(payload: ResponseApiPayload) {
    if (typeof payload.code === "number" && payload.code !== 0) throw new Error(payload.msg || "Request failed");
    if (payload.error?.message) throw new Error(payload.error.message);
}

function validateGeminiPayload(payload: GeminiPayload) {
    if (payload.error?.message) throw new Error(payload.error.message);
    if (payload.promptFeedback?.blockReason) throw new Error(`Gemini refused this request: ${payload.promptFeedback.blockReason}`);
}

async function readFetchError(response: Response, fallback: string) {
    const text = await response.text();
    if (!text) return readStatusError(response.status, fallback);
    try {
        return responseErrorMessage(JSON.parse(text)) || readStatusError(response.status, fallback);
    } catch {
        return text.slice(0, 300) || readStatusError(response.status, fallback);
    }
}

function consumeResponseStreamBlock(block: string, state: ResponseStreamState, onDelta?: (text: string) => void) {
    const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n")
        .trim();
    if (!data || data === "[DONE]") return;
    const event = JSON.parse(data) as Record<string, unknown>;
    const type = stringValue(event.type);
    const errorMessage = responseErrorMessage(event);
    if (errorMessage) state.error = errorMessage;
    if (type === "response.output_text.delta" && typeof event.delta === "string") {
        state.text += event.delta;
        onDelta?.(state.text);
    }
    if (type === "response.output_text.done" && !state.text && typeof event.text === "string") {
        state.text = event.text;
        onDelta?.(state.text);
    }
    if (type === "response.completed" && isRecord(event.response)) {
        state.payload = event.response as ResponseApiPayload;
    } else if (Array.isArray(event.output)) {
        state.payload = event as ResponseApiPayload;
    }
}

function consumeResponseStreamText(state: ResponseStreamState, text: string, onDelta?: (text: string) => void, flush = false) {
    state.buffer += text;
    for (;;) {
        const match = state.buffer.match(/\r?\n\r?\n/);
        if (!match) break;
        const index = match.index ?? 0;
        consumeResponseStreamBlock(state.buffer.slice(0, index), state, onDelta);
        state.buffer = state.buffer.slice(index + match[0].length);
    }
    if (flush && state.buffer.trim()) {
        consumeResponseStreamBlock(state.buffer, state, onDelta);
        state.buffer = "";
    }
}

async function requestStreamingResponse(config: AiConfig, body: Record<string, unknown>, onDelta?: (text: string) => void, options?: RequestOptions): Promise<ToolResponseResult> {
    const response = await fetch(aiApiUrl(config, "/responses"), {
        method: "POST",
        headers: { ...aiHeaders(config, "application/json"), Accept: "text/event-stream" },
        body: JSON.stringify({ ...body, stream: true }),
        signal: options?.signal,
    });
    if (!response.ok) throw new Error(await readFetchError(response, "Request failed"));
    if (!response.body) {
        const payload = (await response.json()) as ResponseApiPayload;
        validateResponsePayload(payload);
        return parseToolResponse(payload);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const state: ResponseStreamState = { buffer: "", text: "" };
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        consumeResponseStreamText(state, decoder.decode(value, { stream: true }), onDelta);
        if (state.error) throw new Error(state.error);
    }
    consumeResponseStreamText(state, decoder.decode(), onDelta, true);
    if (state.error) throw new Error(state.error);
    if (!state.payload) return { content: state.text, toolCalls: [] };
    validateResponsePayload(state.payload);
    const result = parseToolResponse(state.payload);
    return { ...result, content: state.text || result.content };
}

function toGeminiBody(config: AiConfig, messages: ResponseInputMessage[], extra?: Record<string, unknown>) {
    const systemText = [
        config.systemPrompt.trim(),
        ...messages.flatMap((message) => (!("type" in message) && message.role === "system" ? [geminiTextContent(message.content)] : [])),
    ]
        .filter(Boolean)
        .join("\n\n");
    const contents = toGeminiContents(messages.filter((message) => ("type" in message ? true : message.role !== "system")));
    return {
        contents,
        ...(systemText ? { systemInstruction: { parts: [{ text: systemText }] } } : {}),
        ...extra,
    };
}

function toGeminiContents(messages: ResponseInputMessage[]): GeminiContent[] {
    const callNameById = new Map<string, string>();
    return messages.flatMap((message): GeminiContent[] => {
        if ("type" in message) {
            callNameById.set(message.call_id, message.name);
            return [{ role: "model", parts: [{ functionCall: { id: message.call_id, name: message.name, args: jsonObject(message.arguments) }, ...(message.thoughtSignature ? { thoughtSignature: message.thoughtSignature } : {}) }] }];
        }
        if (message.role === "tool") {
            const name = callNameById.get(message.tool_call_id) || "tool_result";
            return [{ role: "user", parts: [{ functionResponse: { id: message.tool_call_id, name, response: { result: jsonValue(message.content) } } }] }];
        }
        return [{ role: message.role === "assistant" ? "model" : "user", parts: toGeminiParts(message.content) }];
    });
}

function toGeminiParts(content: ResponseMessageContent): GeminiPart[] {
    if (!Array.isArray(content)) return [{ text: String(content || "") }];
    return content.map((item) => (item.type === "text" ? { text: item.text } : toGeminiImagePart(item.image_url.url)));
}

function toGeminiImagePart(url: string): GeminiPart {
    const match = url.match(/^data:([^;,]+);base64,(.+)$/);
    if (match) return { inlineData: { mimeType: match[1], data: match[2] } };
    return { fileData: { fileUri: url } };
}

function geminiTextContent(content: ResponseMessageContent) {
    if (!Array.isArray(content)) return String(content || "");
    return content.map((item) => (item.type === "text" ? item.text : item.image_url.url)).join("\n");
}

function jsonObject(value: string): Record<string, unknown> {
    const parsed = jsonValue(value);
    return isRecord(parsed) ? parsed : {};
}

function jsonValue(value: string): unknown {
    try {
        return JSON.parse(value);
    } catch {
        return value;
    }
}

function toGeminiToolOptions(tools: ResponseFunctionTool[], toolChoice: ToolChoice) {
    if (!tools.length) return {};
    const functionDeclarations = tools.map((tool) => ({
        name: tool.function.name,
        description: tool.function.description,
        parameters: tool.function.parameters,
    }));
    const functionCallingConfig =
        typeof toolChoice === "object"
            ? { mode: "ANY", allowedFunctionNames: [toolChoice.name] }
            : { mode: toolChoice === "required" ? "ANY" : "AUTO" };
    return {
        tools: [{ functionDeclarations }],
        toolConfig: { functionCallingConfig },
    };
}

async function requestGeminiStreamingResponse(config: AiConfig, body: Record<string, unknown>, onDelta?: (text: string) => void, options?: RequestOptions): Promise<ToolResponseResult> {
    const response = await fetch(geminiApiUrl(config, "streamGenerateContent", "?alt=sse"), {
        method: "POST",
        headers: geminiHeaders(config),
        body: JSON.stringify(body),
        signal: options?.signal,
    });
    if (!response.ok) throw new Error(await readFetchError(response, "Request failed"));
    if (!response.body) {
        const payload = (await response.json()) as GeminiPayload;
        return parseGeminiToolResponse(payload);
    }

    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    const state: GeminiStreamState = { buffer: "", text: "", toolCalls: [] };
    for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        consumeGeminiStreamText(state, decoder.decode(value, { stream: true }), onDelta);
        if (state.error) throw new Error(state.error);
    }
    consumeGeminiStreamText(state, decoder.decode(), onDelta, true);
    if (state.error) throw new Error(state.error);
    return { content: state.text, toolCalls: state.toolCalls };
}

function consumeGeminiStreamText(state: GeminiStreamState, text: string, onDelta?: (text: string) => void, flush = false) {
    state.buffer += text;
    for (;;) {
        const match = state.buffer.match(/\r?\n\r?\n/);
        if (!match) break;
        const index = match.index ?? 0;
        consumeGeminiStreamBlock(state.buffer.slice(0, index), state, onDelta);
        state.buffer = state.buffer.slice(index + match[0].length);
    }
    if (flush && state.buffer.trim()) {
        consumeGeminiStreamBlock(state.buffer, state, onDelta);
        state.buffer = "";
    }
}

function consumeGeminiStreamBlock(block: string, state: GeminiStreamState, onDelta?: (text: string) => void) {
    const data = block
        .split(/\r?\n/)
        .filter((line) => line.startsWith("data:"))
        .map((line) => line.slice(5).replace(/^ /, ""))
        .join("\n")
        .trim();
    if (!data || data === "[DONE]") return;
    const result = parseGeminiToolResponse(JSON.parse(data) as GeminiPayload);
    if (result.content) {
        state.text += result.content;
        onDelta?.(state.text);
    }
    state.toolCalls.push(...result.toolCalls);
}

function parseGeminiToolResponse(payload: GeminiPayload): ToolResponseResult {
    validateGeminiPayload(payload);
    const parts = payload.candidates?.flatMap((candidate) => candidate.content?.parts || []) || [];
    const content = parts.map((part) => part.text || "").join("");
    const toolCalls = parts
        .map((part) => part.functionCall)
        .filter((call): call is NonNullable<GeminiPart["functionCall"]> => Boolean(call?.name))
        .map((call) => {
            const part = parts.find((item) => item.functionCall === call);
            const thoughtSignature = part?.thoughtSignature || part?.thought_signature;
            return {
                id: call.id || nanoid(),
                type: "function" as const,
                function: { name: call.name || "", arguments: JSON.stringify(call.args || {}) },
                ...(thoughtSignature ? { thoughtSignature } : {}),
            };
        });
    return { content, toolCalls };
}

async function requestGeminiImages(config: AiConfig, prompt: string, references: ReferenceImage[], count: number, options?: RequestOptions) {
    const requests = Array.from({ length: count }, () => requestGeminiImagesOnce(config, prompt, references, options));
    return (await Promise.all(requests)).flat();
}

async function startGeminiImagesOnce(config: AiConfig, prompt: string, references: ReferenceImage[], options?: RequestOptions) {
    const parts: GeminiPart[] = [{ text: prompt }];
    for (const image of references) {
        parts.push(toGeminiImagePart(await imageToDataUrl(image)));
    }
    const body = {
        ...toGeminiBody(config, [{ role: "user", content: prompt }], { generationConfig: { responseModalities: ["TEXT", "IMAGE"], ...resolveGeminiImageConfig(config) } }),
        contents: [{ role: "user", parts }],
    };
    return startImagesWithAsyncFallback({
        key: imageTaskKey(config, "gemini:generateContent"),
        config,
        create: async (asyncMode) => (await axios.post<unknown>(geminiApiUrl(config, "generateContent"), asyncMode ? { ...body, async: true } : body, { headers: geminiHeaders(config), signal: options?.signal, timeout: IMAGE_REQUEST_TIMEOUT_MS })).data,
        requestParams: (asyncMode) => (asyncMode ? { ...body, async: true } : body),
        parseImmediate: (payload) => tryParseGeminiImages(payload) || tryParseOpenAiImages(payload),
    });
}

async function requestGeminiImagesOnce(config: AiConfig, prompt: string, references: ReferenceImage[], options?: RequestOptions) {
    return finishImageGenerationStart(config, await startGeminiImagesOnce(config, prompt, references, options), options);
}

function parseGeminiImagePayload(payload: GeminiPayload) {
    const images = tryParseGeminiImages(payload);
    if (!images?.length) throw new Error("Gemini returned no image");
    return images;
}

async function startOpenAiGeneration(config: AiConfig, prompt: string, n: number, options?: RequestOptions) {
    const quality = normalizeQuality(config.quality);
    const requestSize = resolveRequestSize(config.size, config.resolution);
    const background = normalizeBackground(config.background);
    const responseFormat = normalizeImageResponseFormat(config.imageResponseFormat);
    const body = {
        model: config.model,
        prompt: withSystemPrompt(config, prompt),
        n,
        ...(quality ? { quality } : {}),
        ...(requestSize ? { size: requestSize } : {}),
        ...(background ? { background } : {}),
        ...(responseFormat ? { response_format: responseFormat } : {}),
        output_format: IMAGE_OUTPUT_FORMAT,
    };
    return startImagesWithAsyncFallback({
        key: imageTaskKey(config, "/images/generations"),
        config,
        create: async (asyncMode) => (await axios.post<unknown>(aiApiUrl(config, "/images/generations"), asyncMode ? { ...body, async: true } : body, { headers: aiHeaders(config, "application/json"), signal: options?.signal, timeout: IMAGE_REQUEST_TIMEOUT_MS })).data,
        requestParams: (asyncMode) => (asyncMode ? { ...body, async: true } : body),
        parseImmediate: (payload) => tryParseOpenAiImages(payload) || tryParseGeminiImages(payload),
        pollPath: "/images/generations",
    });
}

async function requestOpenAiGeneration(config: AiConfig, prompt: string, n: number, options?: RequestOptions) {
    return finishImageGenerationStart(config, await startOpenAiGeneration(config, prompt, n, options), options);
}

async function startOpenAiEdit(config: AiConfig, prompt: string, references: ReferenceImage[], mask: ReferenceImage | undefined, n: number, options?: RequestOptions, requestFormat = config.referenceImageRequestFormat) {
    const quality = normalizeQuality(config.quality);
    const requestSize = resolveRequestSize(config.size, config.resolution);
    const background = normalizeBackground(config.background);
    const responseFormat = normalizeImageResponseFormat(config.imageResponseFormat);
    const requestPrompt = withSystemPrompt(config, prompt);

    if (requestFormat === "form-data") {
        const files = await Promise.all(references.map(async (image) => dataUrlToFile({ ...image, dataUrl: await imageToDataUrl(image) })));
        const maskFile = mask ? dataUrlToFile({ ...mask, dataUrl: await imageToDataUrl(mask) }) : undefined;
        const createBody = (asyncMode: boolean) => {
            const body = new FormData();
            body.set("model", config.model);
            body.set("prompt", requestPrompt);
            body.set("n", String(n));
            if (responseFormat) body.set("response_format", responseFormat);
            body.set("output_format", IMAGE_OUTPUT_FORMAT);
            if (quality) body.set("quality", quality);
            if (requestSize) body.set("size", requestSize);
            if (background) body.set("background", background);
            if (asyncMode) body.set("async", "true");
            files.forEach((file) => body.append("image[]", file, file.name));
            if (maskFile) body.set("mask", maskFile, maskFile.name);
            return body;
        };
        return startImagesWithAsyncFallback({
            key: imageTaskKey(config, "/images/edits:multipart"),
            config,
            create: async (asyncMode) => (await axios.post<unknown>(aiApiUrl(config, "/images/edits"), createBody(asyncMode), { headers: aiHeaders(config), signal: options?.signal, timeout: IMAGE_REQUEST_TIMEOUT_MS })).data,
            requestParams: (asyncMode) => formDataRequestParams(createBody(asyncMode)),
            parseImmediate: (payload) => tryParseOpenAiImages(payload) || tryParseGeminiImages(payload),
            pollPath: "/images/edits",
        });
    }

    let refs: string[];
    let maskUrl: string | undefined;
    const resolvePublicImageUrl = createPublicImageUrlResolver();
    try {
        [refs, maskUrl] = await Promise.all([
            Promise.all(references.map(resolvePublicImageUrl)),
            mask ? resolvePublicImageUrl(mask) : Promise.resolve(undefined),
        ]);
    } catch (error) {
        if (options?.signal?.aborted) throw error;
        return startOpenAiEdit(config, prompt, references, mask, n, options, "form-data");
    }
    const body = {
        model: config.model,
        prompt: requestPrompt,
        n,
        ...(responseFormat ? { response_format: responseFormat } : {}),
        output_format: IMAGE_OUTPUT_FORMAT,
        images: refs.map((image_url) => ({ image_url })),
        ...(maskUrl ? { mask: { image_url: maskUrl } } : {}),
        ...(quality ? { quality } : {}),
        ...(requestSize ? { size: requestSize } : {}),
        ...(background ? { background } : {}),
    };
    return startImagesWithAsyncFallback({
        key: imageTaskKey(config, "/images/edits"),
        config,
        create: async (asyncMode) => (await axios.post<unknown>(aiApiUrl(config, "/images/edits"), asyncMode ? { ...body, async: true } : body, { headers: aiHeaders(config, "application/json"), signal: options?.signal, timeout: IMAGE_REQUEST_TIMEOUT_MS })).data,
        requestParams: (asyncMode) => (asyncMode ? { ...body, async: true } : body),
        parseImmediate: (payload) => tryParseOpenAiImages(payload) || tryParseGeminiImages(payload),
        pollPath: "/images/edits",
    });
}

function formDataRequestParams(formData: FormData) {
    const params: Record<string, unknown> = {};
    for (const [key, value] of formData.entries()) {
        const item = value instanceof File ? { name: value.name, type: value.type, bytes: value.size } : value;
        if (!(key in params)) params[key] = item;
        else if (Array.isArray(params[key])) (params[key] as unknown[]).push(item);
        else params[key] = [params[key], item];
    }
    return params;
}

async function requestOpenAiEdit(config: AiConfig, prompt: string, references: ReferenceImage[], mask: ReferenceImage | undefined, n: number, options?: RequestOptions) {
    return finishImageGenerationStart(config, await startOpenAiEdit(config, prompt, references, mask, n, options), options);
}

async function finishImageGenerationStart(config: AiConfig, start: ImageGenerationStart, options?: RequestOptions) {
    if (start.mode === "immediate") return start.images;
    try {
        return await pollImageTask({ ...config, apiFormat: start.task.provider }, start.task, (payload) => tryParseOpenAiImages(payload) || tryParseGeminiImages(payload), options);
    } catch (error) {
        throw markImageTaskExecutionError(error);
    }
}

export async function createImageGenerationTask(config: AiConfig, prompt: string, references: ReferenceImage[] = [], mask?: ReferenceImage, options?: RequestOptions): Promise<ImageGenerationStart> {
    const model = config.model || config.imageModel;
    assertModelAvailable(config, model);
    const requestConfig = { ...resolveModelRequestConfig(config, model), count: "1" };
    const script = resolveModelScript(config, model);
    if (script) {
        const quality = normalizeQuality(config.quality);
        const requestSize = resolveRequestSize(config.size, config.resolution);
        const background = normalizeBackground(config.background);
        const requestPrompt = references.length ? buildImageReferencePromptText(prompt, references) : prompt;
        const images = references.length ? await Promise.all(references.map((image) => imageToDataUrl(image))) : [];
        const result = await runModelPlugin({
            capability: "image",
            script,
            config: requestConfig,
            prompt: withSystemPrompt(requestConfig, requestPrompt),
            images,
            params: { size: requestSize, quality, resolution: config.resolution, count: 1, ...(background ? { background } : {}) },
            signal: options?.signal,
        });
        return {
            mode: "immediate",
            images: normalizePluginImages(result).map((dataUrl) => ({ id: nanoid(), dataUrl })),
            requestParams: prepareAiLogValue({
                capability: "image",
                model: requestConfig.model,
                prompt: withSystemPrompt(requestConfig, requestPrompt),
                images,
                params: { size: requestSize, quality, resolution: config.resolution, count: 1, ...(background ? { background } : {}) },
            }),
            responseResult: prepareAiLogValue(result),
        };
    }
    const requestPrompt = references.length ? buildImageReferencePromptText(prompt, references) : prompt;
    try {
        const start = await withImageApiFormatFallback(requestConfig, async (activeConfig) => {
            if (activeConfig.apiFormat === "gemini") {
                if (mask) throw new Error("Gemini 调用格式暂不支持蒙版编辑");
                return startGeminiImagesOnce(activeConfig, requestPrompt, references, options);
            }
            return references.length ? startOpenAiEdit(activeConfig, requestPrompt, references, mask, 1, options) : startOpenAiGeneration(activeConfig, prompt, 1, options);
        }, { hasMask: Boolean(mask) });
        return start.mode === "task" ? { ...start, task: { ...start.task, model } } : start;
    } catch (error) {
        throw requestError(error, "请求失败");
    }
}

export async function requestGeneration(config: AiConfig, prompt: string, options?: RequestOptions) {
    assertModelAvailable(config, config.model || config.imageModel);
    const requestConfig = resolveModelRequestConfig(config, config.model || config.imageModel);
    const n = Math.max(1, Math.min(500, Math.floor(Math.abs(Number(config.count)) || 1)));
    return withGenerationLog({ ...config, model: config.model || config.imageModel, count: String(n) }, "image generation", async () => {
        const script = resolveModelScript(config, config.model || config.imageModel);
        if (script) {
            const quality = normalizeQuality(config.quality);
            const requestSize = resolveRequestSize(config.size, config.resolution);
            const background = normalizeBackground(config.background);
            try {
                const result = await runModelPlugin({
                    capability: "image",
                    script,
                    config: requestConfig,
                    prompt: withSystemPrompt(requestConfig, prompt),
                    images: [],
                    params: { size: requestSize, quality, resolution: config.resolution, count: n, ...(background ? { background } : {}) },
                    signal: options?.signal,
                });
                return normalizePluginImages(result).map((dataUrl) => ({ id: nanoid(), dataUrl }));
            } catch (error) {
                throw requestError(error, "请求失败");
            }
        }
        try {
            return await withImageApiFormatFallback(requestConfig, async (activeConfig) => {
                if (activeConfig.apiFormat === "gemini") return requestGeminiImages(activeConfig, prompt, [], n, options);
                return requestOpenAiGeneration(activeConfig, prompt, n, options);
            });
        } catch (error) {
            throw requestError(error, "请求失败");
        }
    });
}

export async function requestEdit(config: AiConfig, prompt: string, references: ReferenceImage[], mask?: ReferenceImage, options?: RequestOptions) {
    assertModelAvailable(config, config.model || config.imageModel);
    const requestConfig = resolveModelRequestConfig(config, config.model || config.imageModel);
    const n = Math.max(1, Math.min(500, Math.floor(Math.abs(Number(config.count)) || 1)));
    const requestPrompt = buildImageReferencePromptText(prompt, references);
    return withGenerationLog({ ...config, model: config.model || config.imageModel, count: String(n) }, "image edit", async () => {
        const script = resolveModelScript(config, config.model || config.imageModel);
        if (script) {
            const quality = normalizeQuality(config.quality);
            const requestSize = resolveRequestSize(config.size, config.resolution);
            const background = normalizeBackground(config.background);
            const refs = await Promise.all(references.map((image) => imageToDataUrl(image)));
            try {
                const result = await runModelPlugin({
                    capability: "image",
                    script,
                    config: requestConfig,
                    prompt: withSystemPrompt(requestConfig, requestPrompt),
                    images: refs,
                    params: { size: requestSize, quality, resolution: config.resolution, count: n, ...(background ? { background } : {}) },
                    signal: options?.signal,
                });
                return normalizePluginImages(result).map((dataUrl) => ({ id: nanoid(), dataUrl }));
            } catch (error) {
                throw requestError(error, "请求失败");
            }
        }
        try {
            return await withImageApiFormatFallback(requestConfig, async (activeConfig) => {
                if (activeConfig.apiFormat === "gemini") {
                    if (mask) throw new Error("Gemini 调用格式暂不支持蒙版编辑");
                    return requestGeminiImages(activeConfig, requestPrompt, references, n, options);
                }
                return requestOpenAiEdit(activeConfig, requestPrompt, references, mask, n, options);
            }, { hasMask: Boolean(mask) });
        } catch (error) {
            throw requestError(error, "请求失败");
        }
    });
}

function countMessageReferenceImages(messages: ResponseInputMessage[]) {
    return messages.reduce((total, message) => {
        if (!("content" in message) || !Array.isArray(message.content)) return total;
        return total + message.content.filter((item) => item.type === "image_url").length;
    }, 0);
}

export async function requestImageQuestion(config: AiConfig, messages: AiTextMessage[], onDelta: (text: string) => void, options?: RequestOptions) {
    const requestConfig = resolveModelRequestConfig(config, config.model || config.textModel);
    return withGenerationLog({ ...config, model: config.model || config.textModel, count: "1" }, "text generation", async () => {
        const script = resolveModelScript(config, config.model || config.textModel);
        if (script) {
            try {
                const answer = await runModelPlugin<string>({
                    capability: "text",
                    script,
                    config: requestConfig,
                    messages: withSystemMessage(requestConfig, messages),
                    signal: options?.signal,
                    onDelta,
                });
                const text = String(answer ?? "").trim() || "没有返回内容";
                if (text === "没有返回内容") onDelta(text);
                return text;
            } catch (error) {
                throw requestError(error, "请求失败");
            }
        }
        try {
            if (requestConfig.apiFormat === "gemini") {
                const answer = (await requestGeminiStreamingResponse(requestConfig, toGeminiBody(requestConfig, messages), onDelta, options)).content || "没有返回内容";
                if (answer === "没有返回内容") onDelta(answer);
                return answer;
            }
            const answer = (await requestStreamingResponse(requestConfig, {
                model: requestConfig.model,
                input: toResponseInput(withSystemMessage(requestConfig, messages)),
                ...(requestConfig.reasoningEffort === "auto" ? {} : { reasoning: { effort: requestConfig.reasoningEffort } }),
            }, onDelta, options)).content || "没有返回内容";
            if (answer === "没有返回内容") onDelta(answer);
            return answer;
        } catch (error) {
            throw requestError(error, "请求失败");
        }
    }, buildReferenceAssetLogParams({ images: countMessageReferenceImages(messages) }));
}

export async function requestToolResponse(config: AiConfig, messages: ResponseInputMessage[], tools: ResponseFunctionTool[], toolChoice: ToolChoice = "auto", onDelta?: (text: string) => void, options?: RequestOptions): Promise<ToolResponseResult> {
    const requestConfig = resolveModelRequestConfig(config, config.model || config.textModel);
    return withGenerationLog({ ...config, model: config.model || config.textModel, count: "1" }, "text tool call", async () => {
        try {
            if (requestConfig.apiFormat === "gemini") {
                return await requestGeminiStreamingResponse(requestConfig, toGeminiBody(requestConfig, messages, toGeminiToolOptions(tools, toolChoice)), onDelta, options);
            }
            return await requestStreamingResponse(requestConfig, {
                model: requestConfig.model,
                input: toResponseInput(withSystemMessage(requestConfig, messages)),
                tools: tools.map(toResponseTool),
                tool_choice: toolChoice,
                parallel_tool_calls: false,
                ...(requestConfig.reasoningEffort === "auto" ? {} : { reasoning: { effort: requestConfig.reasoningEffort } }),
            }, onDelta, options);
        } catch (error) {
            throw requestError(error, "request failed");
        }
    }, buildReferenceAssetLogParams({ images: countMessageReferenceImages(messages) }));
}

export async function fetchImageModels(config: Pick<AiConfig, "baseUrl" | "apiKey" | "apiFormat" | "managedKey" | "channelId">) {
    try {
        if (config.apiFormat === "gemini") {
            const response = await axios.get<GeminiPayload>(geminiApiUrl({ ...defaultGeminiConfig, ...config }), { headers: geminiHeaders({ ...defaultGeminiConfig, ...config }) });
            validateGeminiPayload(response.data);
            return (response.data.models || [])
                .map((model) => model.name?.replace(/^models\//, ""))
                .filter((id): id is string => Boolean(id))
                .sort((a, b) => a.localeCompare(b));
        }
        const response = await axios.get<{ data?: Array<{ id?: string }>; error?: { message?: string } }>(buildAiProxyUrl(buildApiUrl(config.baseUrl, "/models"), proxyChannelId(config)), {
            headers: {
                Authorization: `Bearer ${config.apiKey}`,
            },
        });
        return (response.data.data || [])
            .map((model) => model.id)
            .filter((id): id is string => Boolean(id))
            .sort((a, b) => a.localeCompare(b));
    } catch (error) {
        throw requestError(error, "读取模型失败");
    }
}

export async function fetchChannelModels(channel: ModelChannel) {
    return fetchImageModels({ baseUrl: channel.baseUrl, apiKey: channel.apiKey, apiFormat: channel.apiFormat });
}

const defaultGeminiConfig: Pick<AiConfig, "baseUrl" | "apiKey" | "apiFormat" | "model" | "systemPrompt"> = {
    baseUrl: "https://generativelanguage.googleapis.com",
    apiKey: "",
    apiFormat: "gemini",
    model: "",
    systemPrompt: "",
};

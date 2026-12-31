import { assertModelAvailable } from "@/stores/use-config-store";
import { readModelProtocol, resolvePricedGenerationModels } from "@/hooks/use-model-protocol";
import { assertMidjourneyPricing } from "@/services/api/midjourney-estimate";
import { isUserModelValue, resolveUserModelCandidates, userModelIdOf } from "@/stores/use-user-model-store";
import { inferMediaScale } from "@/lib/media-size";
import { useUserStore } from "@/stores/use-user-store";
import { useCreditStore } from "@/stores/use-credit-store";
import { followsReferenceSize, hasImageDimensions, parseImageDimensions, parseImageRatio, parseRatioValue, readReferenceDimensions, resolveRequestSize } from "@/lib/image-request-size";
import axios from "axios";

import { buildAiProxyUrl, buildApiUrl, modelOptionName, proxyChannelId, proxyUserModelId, resolveModelRequestConfig, type AiConfig, type ModelChannel } from "@/stores/use-config-store";
import { nanoid } from "nanoid";
import { buildImageReferencePromptText } from "@/lib/image-reference-prompt";
import { GROK_DEFAULT_EDIT_PROMPT, GROK_MAX_REFERENCE_IMAGES, resolveGrokRequestParams } from "@/lib/grok-image";
import { dataUrlToFile, normalizeImageSource } from "@/lib/image-utils";
import { createPublicImageUrlResolver, imageToDataUrl } from "@/services/image-storage";
import { buildAiErrorResponseResult, buildReferenceAssetLogParams, generationDurationSeconds, prepareAiLogValue, reportAiCall, type AiCallLogKind } from "@/services/ai-call-log";
import { formDataToCurl } from "@/lib/formdata-curl";
import { withSystemPrompt as withPromptSystem } from "@/lib/generation-prompt";
import type { ReferenceImage } from "@/types/image";
import { GenerationJobTerminalError, GenerationSubmissionError, runGenerationJob, jobAuthHeaders, type GenerationJobItem, type GenerationJobView } from "@/services/api/generation-jobs";

/** 后端任务返回的产物与任务信息。 */
export type GenerationJobOutcome = { job: GenerationJobView; items: GenerationJobItem[] };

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
export type ImageGenerationTask = { id: string; provider: "openai" | "gemini"; model: string; requestParams: unknown; createResponse?: unknown; pollPath?: "/images/edits" | "/images/generations"; pollUrl?: string; chargeRequestId?: string; byok?: boolean };
export type ImageGenerationStart =
    | { mode: "immediate"; images: GeneratedImage[]; requestParams: unknown; responseResult: unknown; chargeRequestId?: string; byok?: boolean }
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
type RequestOptions = { signal?: AbortSignal; deferChargeSettlement?: boolean; onBeforePost?: () => void; onPostStarted?: () => void; onBilling?: (platformCharged: boolean) => void };
type OpenAiImagePollPath = "/images/edits" | "/images/generations";

const IMAGE_QUALITY_VALUES = ["low", "medium", "high", "xhigh", "max", "standard", "hd"];
const IMAGE_OUTPUT_FORMAT = "png";
const IMAGE_REQUEST_TIMEOUT_MS = 10 * 60_000;
const IMAGE_TASK_POLL_INTERVAL_MS = 2500;
const IMAGE_TASK_MAX_ATTEMPTS = 240;
const IMAGE_TASK_MAX_CONSECUTIVE_ERRORS = 5;
const IMAGE_TASK_MAX_INITIAL_NOT_FOUND = 3;
const asyncUnsupported = new Set<string>();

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
    // 不指定（空串/旧配置缺失）时不传 response_format；仅显式选择 URL/Base64 才带该参数。
    return value === "b64_json" || value === "url" ? value : undefined;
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
  // 提交分类与任务终态原样透传，不能包装后丢失核对/取消依据。
  if (error instanceof GenerationSubmissionError || error instanceof GenerationJobTerminalError) return error;
  return new Error(readAxiosError(error, fallback), { cause: error });
}

function readStatusError(status: number | undefined, fallback: string) {
    if (status === 401 || status === 403) return "鉴权失败，请检查 API Key、套餐权限或模型权限";
    if (status === 429) return "请求被限流或额度不足，请稍后重试";
    if (status === 404) return "接口地址不存在（404），请检查 Base URL 和模型选择";
    if (status === 502) return "网关错误（502），接口服务暂时不可用，请稍后重试";
    if (status === 503) return "服务繁忙（503），请稍后重试";
    if (status === 500) return "请求失败（HTTP 500），上游或代理服务异常，请查看调用日志或稍后重试";
    if (status === 504) return "网关超时（504），上游长时间没有响应，请稍后重试";
    return status ? `请求失败（HTTP ${status}），请检查 Base URL 和 API Key 是否正确` : fallback;
}

function withSystemPrompt(config: AiConfig, prompt: string) {
    // 与费用预估共用同一份拼接逻辑，保证预估和真实提交的提示词一致。
    return withPromptSystem(config.systemPrompt, prompt);
}

function aiApiUrl(config: AiConfig, path: string) {
    return buildAiProxyUrl(buildApiUrl(config.baseUrl, path), proxyChannelId(config), proxyUserModelId(config));
}

// 文本流式生成（/responses SSE）仍走这条链路，需要给上游带上渠道密钥头。
function aiHeaders(config: AiConfig, contentType?: string): Record<string, string> {
    return {
        ...(config.pricingVersion ? { "X-Canvas-Pricing-Version": config.pricingVersion } : {}),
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

/**
 * 文本生成日志记录的「API接口路径」：取实际请求地址的 pathname。
 * Base URL 带路径前缀（如 https://host/team/v1）时日志也必须是 /team/v1/...，不能手拼 /v1/...。
 */
export function textGenerationApiPath(config: AiConfig): string {
    const upstreamUrl =
        config.apiFormat === "gemini"
            ? `${geminiBaseUrl(config)}/models/${encodeURIComponent(geminiModelName(config.model))}:streamGenerateContent`
            : buildApiUrl(config.baseUrl, "/responses");
    try {
        return new URL(upstreamUrl, "https://placeholder.invalid").pathname;
    } catch {
        return "";
    }
}

// 包裹生成调用并上报 AI 调用日志。图片类日志由页面层在拿到 storageKey 后上报（这里只有 base64），此处只报文本等非图片类型。
async function withGenerationLog<T>(config: AiConfig, kind: string, run: () => Promise<T>, extra?: Record<string, unknown>) {
    const model = modelOptionName(config.model);
    const logKind = aiLogKindFromReason(kind);
    const requestParams = buildImageRequestParams(config, extra);
    const requestConfig = resolveModelRequestConfig(config, config.model || config.textModel);
    const apiPath = textGenerationApiPath(requestConfig);
    const startedAt = Date.now();
    try {
        const result = await run();
        if (logKind !== "image") {
            void reportAiCall({ kind: logKind, model, apiPath, status: "success", reason: kind, durationSeconds: generationDurationSeconds(startedAt), upstreamDurationSeconds: generationDurationSeconds(startedAt), requestParams });
        }
        return result;
    } catch (error) {
        if (logKind !== "image") {
            void reportAiCall({ kind: logKind, model, apiPath, status: "failed", reason: kind, durationSeconds: generationDurationSeconds(startedAt), upstreamDurationSeconds: generationDurationSeconds(startedAt), requestParams, responseResult: buildAiErrorResponseResult(error), errorMessage: error instanceof Error ? error.message : String(error) });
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

function geminiApiUrl(config: Pick<AiConfig, "baseUrl" | "model" | "managedKey" | "channelId" | "userModelId">, action?: "generateContent" | "streamGenerateContent", search = "") {
    const baseUrl = geminiBaseUrl(config);
    const targetUrl = action ? `${baseUrl}/models/${encodeURIComponent(geminiModelName(config.model))}:${action}${search}` : `${baseUrl}/models${search}`;
    return buildAiProxyUrl(targetUrl, proxyChannelId(config), proxyUserModelId(config));
}

function geminiHeaders(config: Pick<AiConfig, "apiKey" | "pricingVersion">) {
    return {
        ...(config.pricingVersion ? { "X-Canvas-Pricing-Version": config.pricingVersion } : {}),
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
    options?.onBeforePost?.();
    options?.signal?.throwIfAborted();
    options?.onPostStarted?.();
    const ownerUserId = useUserStore.getState().user?.id;
    try {
        const response = await fetch(aiApiUrl(config, "/responses"), {
            method: "POST",
            headers: { ...aiHeaders(config, "application/json"), Accept: "text/event-stream" },
            body: JSON.stringify({ ...body, stream: true }),
            signal: options?.signal,
        });
        if (!response.ok) throw new Error(await readFetchError(response, "Request failed"));
        options?.onBilling?.(response.headers.get("x-canvas-platform-charged") === "1");
        if (ownerUserId) void useCreditStore.getState().refresh(ownerUserId);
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
    } finally {
        if (ownerUserId) void useCreditStore.getState().refresh(ownerUserId);
    }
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

async function requestGeminiStreamingResponse(config: AiConfig, body: Record<string, unknown>, onDelta?: (text: string) => void, options?: RequestOptions): Promise<ToolResponseResult> {
    options?.onBeforePost?.();
    options?.signal?.throwIfAborted();
    options?.onPostStarted?.();
    const ownerUserId = useUserStore.getState().user?.id;
    try {
        const response = await fetch(geminiApiUrl(config, "streamGenerateContent", "?alt=sse"), {
            method: "POST",
            headers: geminiHeaders(config),
            body: JSON.stringify(body),
            signal: options?.signal,
        });
        if (!response.ok) throw new Error(await readFetchError(response, "Request failed"));
        options?.onBilling?.(response.headers.get("x-canvas-platform-charged") === "1");
        if (ownerUserId) void useCreditStore.getState().refresh(ownerUserId);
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
    } finally {
        if (ownerUserId) void useCreditStore.getState().refresh(ownerUserId);
    }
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
/**
 * 生成一张图片并交给后端任务执行。
 *
 * 前端只负责按渠道协议拼好请求体，异步任务、结果下载、点数结算、调用日志都在服务端完成，
 * 所以这里不再关心 async 开关、轮询与转存。
 */
export async function requestImageJob(
    config: AiConfig,
    prompt: string,
    references: ReferenceImage[] = [],
    mask?: ReferenceImage,
    options?: { signal?: AbortSignal; onProgress?: (job: GenerationJobView) => void; onSubmitted?: (job: GenerationJobView) => void; onPostStarted?: () => void; onBeforePost?: () => void | Promise<void>; submitId?: string; logId?: string; itemId?: string; taskCreatedAt?: number },
): Promise<GenerationJobOutcome> {
    const model = config.model || config.imageModel;
    assertModelAvailable(config, model);
    const requestConfig = { ...resolveModelRequestConfig(config, model), count: "1" };
    try {
        const billingConfirmation = await assertMidjourneyPricing(config, prompt, model, options?.signal);
        options?.signal?.throwIfAborted();
        const request = await buildImageJobRequest(requestConfig, prompt, references, mask);
        const speed = midjourneyRequestSpeed(requestConfig);
        const outcome = await runGenerationJob({
            kind: "image",
            model: requestConfig.model,
            url: request.url,
            method: "POST",
            body: request.body,
            headers: jobAuthHeaders(requestConfig),
            credentialId: proxyChannelId(requestConfig),
            userModelId: proxyUserModelId(requestConfig),
            pricingVersion: requestConfig.pricingVersion,
            billingConfirmation,
            requestParams: request.requestParams,
              speed,
              submitId: options?.submitId,
              logId: options?.logId,
              itemId: options?.itemId,
              taskCreatedAt: options?.taskCreatedAt,
              signal: options?.signal,
                onProgress: options?.onProgress,
                onSubmitted: options?.onSubmitted,
                onPostStarted: options?.onPostStarted,
                onBeforePost: options?.onBeforePost,
        });
        return outcome;
    } catch (error) {
        throw requestError(error, "请求失败");
    }
}

/** 只有 MJ 原生协议才把速度传给服务端；其它协议不带 speed，避免被后端拒绝。 */
export function midjourneyRequestSpeed(config: { apiFormat?: string; mjSpeed?: "relax" | "fast" }): "relax" | "fast" | undefined {
    if (config.apiFormat !== "midjourney_native") return undefined;
    return config.mjSpeed === "fast" ? "fast" : "relax";
}

/**
 * 执行 Midjourney 动作（U1–U4 放大、V1–V4 变体等）并等待结果。
 *
 * 动作是 MJ Proxy 任务链上的一个新任务：服务端重放 /mj/submit/action，
 * 再按返回的新任务号轮询 /mj/task/<id>/fetch。
 */
export async function requestMidjourneyActionJob(
    config: AiConfig,
    taskId: string,
    customId: string,
    options?: { signal?: AbortSignal; onProgress?: (job: GenerationJobView) => void; onSubmitted?: (job: GenerationJobView) => void; onPostStarted?: () => void; onBeforePost?: () => void | Promise<void>; submitId?: string; logId?: string; itemId?: string; taskCreatedAt?: number },
): Promise<GenerationJobOutcome> {
    const model = config.model || config.imageModel;
    assertModelAvailable(config, model);
    const requestConfig = { ...resolveModelRequestConfig(config, model), count: "1" };
    try {
        const isNative = requestConfig.apiFormat === "midjourney_native";
        // 原生异步协议：动作挂在父任务上（POST /v1/midjourney/tasks/{父任务 ID}/actions），
        // body 里的 action 必须是父任务返回的 actions[].id；taskId 只用于服务端回源校验。
        const body = isNative ? { model: "midjourney", action: customId, taskId } : { taskId, customId };
        const outcome = await runGenerationJob({
            kind: "image",
            model: requestConfig.model,
            url: isNative ? buildApiUrl(requestConfig.baseUrl, `/midjourney/tasks/${encodeURIComponent(taskId)}/actions`) : midjourneyApiUrl(requestConfig.baseUrl, "/mj/submit/action"),
            method: "POST",
            body,
            headers: jobAuthHeaders(requestConfig),
            credentialId: proxyChannelId(requestConfig),
            userModelId: proxyUserModelId(requestConfig),
            requestParams: body,
            submitId: options?.submitId,
              logId: options?.logId,
              itemId: options?.itemId,
              taskCreatedAt: options?.taskCreatedAt,
              signal: options?.signal,
              onProgress: options?.onProgress,
              onSubmitted: options?.onSubmitted,
              onPostStarted: options?.onPostStarted,
              onBeforePost: options?.onBeforePost,
        });
        return outcome;
    } catch (error) {
        throw requestError(error, "请求失败");
    }
}

/** MJ Proxy 协议的接口地址：Base URL 直接拼 /mj/...，不补 /v1。 */
function midjourneyApiUrl(baseUrl: string, path: string) {
    const normalized = baseUrl.trim().replace(/\/+$/, "").replace(/\/v1$/i, "");
    return `${normalized}${path}`;
}

/** 按 MJ Proxy 协议拼「文生图 / 垫图」请求：提交 /mj/submit/imagine，参考图走 base64Array。 */
export async function buildMidjourneyIIRequest(
    config: AiConfig,
    prompt: string,
    references: ReferenceImage[],
    mask?: ReferenceImage,
): Promise<{ url: string; body: unknown; requestParams: unknown }> {
    if (mask) throw new Error("Midjourney II 协议不支持蒙版局部重绘");
    const text = withSystemPrompt(config, prompt);
    const base64Array = references.length ? await Promise.all(references.map((image) => imageToDataUrl(image))) : [];
    const body: Record<string, unknown> = { prompt: text };
    if (base64Array.length) body.base64Array = base64Array;
    // 日志里不塞整段 base64，只保留参考图张数占位；服务端会用真实请求体里的 prompt 覆盖。
    const requestParams = base64Array.length
        ? { prompt: text, base64Array: base64Array.map((_, index) => `[参考图 ${index + 1}]`) }
        : { prompt: text };
    return { url: midjourneyApiUrl(config.baseUrl, "/mj/submit/imagine"), body, requestParams };
}

/**
 * 按 Midjourney 原生异步协议（AnyModelX）拼「文生图 / 垫图」请求：
 * POST {base}/v1/midjourney/tasks，body {model:"midjourney", prompt, base64Array?}。
 * 速度和最终 model 由服务端按请求的 speed 写入（避免浏览器伪造 mode 影响计费）。
 */
export async function buildMidjourneyNativeRequest(
    config: AiConfig,
    prompt: string,
    references: ReferenceImage[],
    mask?: ReferenceImage,
): Promise<{ url: string; body: unknown; requestParams: unknown }> {
    if (mask) throw new Error("Midjourney 原生协议不支持蒙版局部重绘");
    const text = withSystemPrompt(config, prompt);
    if (references.length > 4) throw new Error("Midjourney 最多支持 4 张参考图");
    const base64Array = references.length ? await Promise.all(references.map((image) => imageToDataUrl(image))) : [];
    if (base64Array.reduce((sum, value) => sum + value.length, 0) > 8 * 1024 * 1024) throw new Error("Midjourney 参考图编码总长超过 8 MiB");
    const v9 = /(?:^|\s)--(?:v|version)(?:\s+|=)9(?=\s|$)/i.test(text);
    const body: Record<string, unknown> = { model: "midjourney", prompt: text, ...(v9 ? { fullActions: true } : {}) };
    if (base64Array.length) body.base64Array = base64Array;
    // 日志里不塞整段 base64，只保留参考图张数占位；服务端会用真实请求体里的 prompt 覆盖。
    const requestParams = base64Array.length ? { prompt: text, base64Array: base64Array.map((_, index) => `[参考图 ${index + 1}]`) } : { prompt: text };
    return { url: buildApiUrl(config.baseUrl, "/midjourney/tasks"), body, requestParams };
}

/**
 * Grok 图像协议（xAI 文档）：
 * - 文生图 POST {base}/v1/images/generations：aspect_ratio + resolution + quality + n=1 + response_format=url；
 * - 图生图 POST {base}/v1/images/edits（JSON，不是 multipart）：1 张用 image:{url}，2~5 张用 images:[{url}]，
 *   参考图以 data URI 发送；日志参数用占位符避免写入大段 base64。
 * 蒙版未在 xAI 图像接口中提供，直接拒绝；n 固定 1，response_format 固定 url。
 */
export async function buildGrokImageRequest(
    config: AiConfig,
    prompt: string,
    references: ReferenceImage[],
    mask?: ReferenceImage,
): Promise<{ url: string; body: unknown; requestParams: unknown }> {
    if (mask) throw new Error("Grok 协议暂不支持蒙版局部重绘");
    const forEdit = references.length > 0;
    validateImageJobConfig(config, forEdit, references.length);
    const { aspectRatio, resolution, quality } = resolveGrokRequestParams(config, forEdit);
    // 画布/快速创作有参考图即可生成，不强制填写提示词；空提示词沿用统一补充文案。
    const text = withSystemPrompt(config, prompt.trim() ? prompt : forEdit ? GROK_DEFAULT_EDIT_PROMPT : prompt);
    const common = {
        model: config.model,
        prompt: text,
        ...(aspectRatio ? { aspect_ratio: aspectRatio } : {}),
        resolution,
        quality,
        response_format: "url",
    };
    if (!forEdit) {
        const body = { ...common, n: 1 };
        return { url: buildApiUrl(config.baseUrl, "/images/generations"), body, requestParams: body };
    }
    const images = await Promise.all(references.map((image) => imageToDataUrl(image)));
    const body = {
        ...common,
        ...(images.length === 1 ? { image: { url: images[0] } } : { images: images.map((url) => ({ url })) }),
    };
    const requestParams = {
        ...common,
        ...(images.length === 1
            ? { image: { url: "[参考图 1]" } }
            : { images: images.map((_, index) => ({ url: `[参考图 ${index + 1}]` })) }),
    };
    return { url: buildApiUrl(config.baseUrl, "/images/edits"), body, requestParams };
}

/** 按渠道协议拼出「本来要发给上游」的图片请求体。 */
export function validateImageJobConfig(config: AiConfig, forEdit: boolean, referenceCount = forEdit ? 1 : 0) {
    if (config.apiFormat === "grok") {
        if (referenceCount > GROK_MAX_REFERENCE_IMAGES) throw new Error(`Grok 协议最多支持 ${GROK_MAX_REFERENCE_IMAGES} 张参考图`);
        resolveGrokRequestParams(config, forEdit);
    }
    else if (!["gemini", "midjourney", "midjourney_ii", "midjourney_native"].includes(config.apiFormat)) resolveRequestSize(config.size, config.resolution);
}

/** 组预检和单次提交都从实际发送的首图取尺寸，恢复任务也不读当前面板。 */
export async function prepareImageJobReferences<T extends ReferenceImage>(config: AiConfig, references: T[]): Promise<T[]> {
    validateImageJobConfig(config, references.length > 0, references.length);
    let first = references[0];
    if (!first || hasImageDimensions(first) || !followsReferenceSize(config.apiFormat, config.size, config.resolution)) return references;
    if (config.referenceImageRequestFormat === "form-data" || !first.dataUrl) {
        first = { ...first, dataUrl: await imageToDataUrl(first), dataUrlPrepared: true };
    }
    const dimensions = await readReferenceDimensions(first.dataUrl);
    return [{ ...first, ...dimensions }, ...references.slice(1)];
}

async function buildImageJobRequest(config: AiConfig, prompt: string, references: ReferenceImage[], mask?: ReferenceImage): Promise<{ url: string; body: unknown; requestParams: unknown }> {
    references = await prepareImageJobReferences(config, references);
    if (config.apiFormat === "grok") {
        return buildGrokImageRequest(config, prompt, references, mask);
    }
    if (config.apiFormat === "midjourney_native") {
        return buildMidjourneyNativeRequest(config, prompt, references, mask);
    }
    if (config.apiFormat === "midjourney_ii") {
        return buildMidjourneyIIRequest(config, prompt, references, mask);
    }
    if (config.apiFormat === "gemini") {
        if (mask) throw new Error("Gemini 调用格式暂不支持蒙版编辑");
        const parts: GeminiPart[] = [{ text: prompt }];
        for (const image of references) parts.push(toGeminiImagePart(await imageToDataUrl(image)));
        const body = {
            ...toGeminiBody(config, [{ role: "user", content: prompt }], { generationConfig: { responseModalities: ["TEXT", "IMAGE"], ...resolveGeminiImageConfig(config) } }),
            contents: [{ role: "user", parts }],
        };
        return { url: geminiApiTarget(config, "generateContent"), body, requestParams: body };
    }
    const isMidjourney = config.apiFormat === "midjourney";
    if (isMidjourney && mask) throw new Error("Midjourney 协议不支持蒙版局部重绘");
    const quality = isMidjourney ? "" : normalizeQuality(config.quality);
    const requestSize = isMidjourney ? "" : resolveRequestSize(config.size, config.resolution, config.apiFormat === "openai" ? references[0] : undefined);
    const background = isMidjourney ? "" : normalizeBackground(config.background);
    const responseFormat = normalizeImageResponseFormat(config.imageResponseFormat);
    const requestPrompt = references.length ? buildImageReferencePromptText(prompt, references) : prompt;
    if (!references.length) {
        // 参考图为空时走纯文生图，prompt 前要带上渠道的系统提示词。
        const body = {
            model: config.model,
            prompt: withSystemPrompt(config, prompt),
            n: isMidjourney ? 1 : 1,
            ...(quality ? { quality } : {}),
            ...(requestSize ? { size: requestSize } : {}),
            ...(background ? { background } : {}),
            ...(responseFormat ? { response_format: responseFormat } : {}),
            ...(isMidjourney ? {} : { output_format: IMAGE_OUTPUT_FORMAT }),
        };
        return { url: buildApiUrl(config.baseUrl, "/images/generations"), body, requestParams: body };
    }
    const editPrompt = withSystemPrompt(config, requestPrompt);
    if (config.referenceImageRequestFormat === "form-data") {
        const files = await Promise.all(references.map(async (image) => dataUrlToFile({ ...image, dataUrl: await imageToDataUrl(image) })));
        const maskFile = mask ? dataUrlToFile({ ...mask, dataUrl: await imageToDataUrl(mask) }) : undefined;
        const body = new FormData();
        body.set("model", config.model);
        body.set("prompt", editPrompt);
        body.set("n", isMidjourney ? "1" : "1");
        if (responseFormat) body.set("response_format", responseFormat);
        if (!isMidjourney) {
            body.set("output_format", IMAGE_OUTPUT_FORMAT);
            if (quality) body.set("quality", quality);
            if (requestSize) body.set("size", requestSize);
            if (background) body.set("background", background);
        }
        files.forEach((file) => body.append("image[]", file, file.name));
        if (maskFile && !isMidjourney) body.set("mask", maskFile, maskFile.name);
        return { url: buildApiUrl(config.baseUrl, "/images/edits"), body, requestParams: formDataToCurl(body, { url: buildApiUrl(config.baseUrl, "/images/edits"), headers: { Authorization: "Bearer ***" } }) };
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
        // 参考图无法转成公网地址时退回 multipart，上游可以直接收文件。
        return buildImageJobRequest({ ...config, referenceImageRequestFormat: "form-data" }, prompt, references, mask);
    }
    const body = {
        model: config.model,
        prompt: editPrompt,
        n: isMidjourney ? 1 : 1,
        ...(responseFormat ? { response_format: responseFormat } : {}),
        ...(isMidjourney ? {} : { output_format: IMAGE_OUTPUT_FORMAT }),
        images: refs.map((image_url) => ({ image_url })),
        ...(maskUrl && !isMidjourney ? { mask: { image_url: maskUrl } } : {}),
        ...(quality ? { quality } : {}),
        ...(requestSize ? { size: requestSize } : {}),
        ...(background ? { background } : {}),
    };
    return { url: buildApiUrl(config.baseUrl, "/images/edits"), body, requestParams: body };
}

/** Gemini 目标地址（不带代理包装），供后端任务直接重放。 */
function geminiApiTarget(config: Pick<AiConfig, "baseUrl" | "model">, action: "generateContent") {
    return `${geminiBaseUrl(config)}/models/${encodeURIComponent(geminiModelName(config.model))}:${action}`;
}

function countMessageReferenceImages(messages: ResponseInputMessage[]) {
    return messages.reduce((total, message) => {
        if (!("content" in message) || !Array.isArray(message.content)) return total;
        return total + message.content.filter((item) => item.type === "image_url").length;
    }, 0);
}

export async function requestImageQuestion(config: AiConfig, messages: AiTextMessage[], onDelta: (text: string) => void, options?: RequestOptions) {
    const selected = config.model || config.textModel;
    config = { ...config };
    // 文本同样先把用户模型展开为真实候选；只提交一次，流开始后绝不换渠道重发。
    const model = isUserModelValue(selected) ? (await resolvePricedGenerationModels(config, "text", readModelProtocol(selected, config.channels, "text"), options?.signal))[0] : selected;
    if (!model) throw new Error("这个模型暂时没有可用渠道，请联系管理员");
    assertModelAvailable(config, model);
    if (options?.signal?.aborted) throw new DOMException("生成已取消", "AbortError");
    const concreteConfig = { ...config, model, userModelId: isUserModelValue(selected) ? userModelIdOf(selected) : config.userModelId ?? "" };
    const requestConfig = resolveModelRequestConfig(concreteConfig, model);
    return withGenerationLog({ ...concreteConfig, count: "1" }, "text generation", async () => {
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

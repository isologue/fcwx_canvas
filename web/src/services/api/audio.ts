import i18n from "@/i18n";
import axios from "axios";

import { audioMimeType, normalizeAudioFormatValue, normalizeAudioSpeedValue, normalizeAudioVoiceValue } from "@/lib/audio-generation";
import { uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { generationDurationSeconds, reportAiCall } from "@/services/ai-call-log";
import { jobAuthHeaders, runGenerationJob, type MediaJobOptions } from "@/services/api/generation-jobs";
import type { GenerationJobOutcome } from "@/services/api/video";
import { buildAiProxyUrl, buildApiUrl, modelOptionName, proxyChannelId, proxyUserModelId, resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";

type RequestOptions = { signal?: AbortSignal };

/**
 * 按 OpenAI /audio/speech 协议构造请求体。
 * 旧直连路径与后端任务路径共用，避免两处各写一遍参数拼装。
 */
function buildAudioRequest(config: AiConfig, prompt: string) {
    const requestConfig = resolveModelRequestConfig(config, config.model || config.audioModel);
    const model = requestConfig.model.trim();
    const format = normalizeAudioFormatValue(config.audioFormat);
    assertAudioConfig(requestConfig, model);
    const instructions = config.audioInstructions.trim();
    const voice = normalizeAudioVoiceValue(config.audioVoice);
    const speed = Number(normalizeAudioSpeedValue(config.audioSpeed));
    return {
        requestConfig,
        model,
        format,
        url: buildApiUrl(requestConfig.baseUrl, "/audio/speech"),
        body: {
            model,
            input: prompt,
            voice,
            response_format: format,
            speed,
            ...(instructions ? { instructions } : {}),
        },
        logParams: { model, voice, format, speed, promptLength: prompt.length },
    };
}

/**
 * 提交后端音频生成任务（新架构主入口）。
 *
 * 前端只拼 /audio/speech 请求体并提交任务；密钥注入、结果转存、点数结算、调用日志都由服务端完成。
 * 返回的 items 已经是本站资源，用 generationJobItemUrl 取播放地址。
 */
export async function requestAudioJob(
    config: AiConfig,
    prompt: string,
    options?: MediaJobOptions,
): Promise<GenerationJobOutcome> {
    const { requestConfig, model, url, body, logParams } = buildAudioRequest(config, prompt);
    return runGenerationJob({
        kind: "audio",
        model,
        url,
        method: "POST",
        body,
        headers: jobAuthHeaders(requestConfig),
        // credentialId 让服务端注入托管密钥；userModelId 决定按哪个定价扣点。
        credentialId: proxyChannelId(requestConfig),
        userModelId: proxyUserModelId(config),
        pricingVersion: config.pricingVersion,
        // 仅用于调用日志；计费参数由服务端从请求体里自己解析。
        requestParams: logParams,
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

async function audioPluginResult(result: unknown, format: string): Promise<Blob | string> {
    if (result instanceof Blob) return audioResponseResult(result, format);
    const source = audioResultSource(result);
    if (!source) throw new Error("模型调用脚本没有返回音频");
    if (/^https?:\/\//i.test(source)) return source;
    const url = source.startsWith("data:") ? source : `data:${audioMimeType(format)};base64,${source}`;
    const blob = await (await fetch(url)).blob();
    return blob.type.startsWith("audio/") ? blob : new Blob([blob], { type: audioMimeType(format) });
}

function assertAudioConfig(config: AiConfig, model: string) {
    if (!model) throw new Error("请先配置音频模型");
    if (!config.baseUrl.trim()) throw new Error("请先配置 Base URL");
    if (!config.apiKey.trim()) throw new Error("请先配置 API Key");
    if (config.apiFormat === "gemini") throw new Error("Gemini 调用格式暂不支持音频生成，请使用 OpenAI 格式渠道");
}

async function audioResponseResult(blob: Blob, format: string): Promise<Blob | string> {
    if (!blob.type.includes("json")) return blob.type.startsWith("audio/") ? blob : new Blob([blob], { type: audioMimeType(format) });
    let payload: { code?: number; msg?: string; error?: { message?: string } };
    try {
        payload = JSON.parse(await blob.text()) as { code?: number; msg?: string; error?: { message?: string } };
    } catch {
        throw new Error("音频接口返回了无效 JSON");
    }
    if (typeof payload.code === "number" && payload.code !== 0) throw new Error(payload.msg || "音频生成失败");
    if (payload.error?.message) throw new Error(payload.error.message);
    return audioPluginResult(payload, format);
}

function audioResultSource(value: unknown): string {
    if (typeof value === "string") return value;
    if (Array.isArray(value)) {
        for (const item of value) {
            const source = audioResultSource(item);
            if (source) return source;
        }
        return "";
    }
    if (!value || typeof value !== "object") return "";
    const record = value as Record<string, unknown>;
    for (const key of ["url", "audio_url", "result_url", "b64_json", "audio", "result", "data"]) {
        const source = audioResultSource(record[key]);
        if (source) return source;
    }
    return "";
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
    if (axios.isAxiosError(error)) {
        if (!error.response && error.code === "ERR_NETWORK") return apiText("requestFailed");
        const responseData = error.response?.data;
        const apiMsg = readApiErrorMessage(responseData);
        if (apiMsg) return apiMsg;
        const statusMsg = statusMessage(error.response?.status, fallback);
        if (statusMsg) return statusMsg;
        return error.message || fallback;
    }
    if (error instanceof DOMException && error.name === "AbortError") return "请求已取消";
    return error instanceof Error ? readApiErrorMessage(error.message) || error.message : fallback;
}

function statusMessage(status: number | undefined, fallback: string) {
    if (status === 401 || status === 403) return "鉴权失败，请检查 API Key、套餐权限或模型权限";
    if (status === 429) return "请求被限流或额度不足，请稍后重试";
    if (status === 404) return "接口地址不存在（404），请检查 Base URL 和模型选择";
    if (status === 502) return "网关错误（502），接口服务暂时不可用，请稍后重试";
    if (status === 503) return "服务繁忙（503），请稍后重试";
    if (status === 500) return "请求失败（HTTP 500），上游或代理服务异常，请查看调用日志或稍后重试";
    if (status === 504) return "网关超时（504），上游长时间没有响应，请稍后重试";
    return status ? `请求失败（HTTP ${status}），请检查 Base URL 和 API Key 是否正确` : fallback;
}

const apiText = (key: string, options?: Record<string, unknown>) => i18n.t(`apiErrors.${key}`, options);

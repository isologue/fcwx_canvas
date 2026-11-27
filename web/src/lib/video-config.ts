import { normalizeVideoResolutionValue, normalizeVideoSizeValue } from "@/components/video-settings-panel";
import { resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";

/** 视频请求参数归一化：把配置里可能五花八门的时长/尺寸/清晰度收敛到渠道能接受的取值。 */
export function buildVideoConfig(config: AiConfig, model: string): AiConfig {
    const requestConfig = resolveModelRequestConfig({ ...config, model }, model);
    const minimax = requestConfig.apiFormat === "minimax";
    return {
        ...config,
        model,
        videoModel: model,
        size: minimax ? normalizeMiniMaxVideoSize(config.size) : normalizeVideoSize(config.size),
        videoSeconds: normalizeVideoSeconds(config.videoSeconds),
        vquality: normalizeResolution(clampVideoQuality(config.vquality, requestConfig.apiFormat) || config.vquality),
        videoGenerateAudio: config.videoGenerateAudio || "true",
        videoWatermark: config.videoWatermark || "false",
    };
}

export function normalizeMiniMaxVideoSize(value: string) {
    if (/^\d+:\d+$/.test(value || "") || /^\d+x\d+$/i.test(value || "")) return value;
    return normalizeVideoSize(value);
}

export function normalizeVideoSeconds(value: string) {
    if (String(value).trim() === "-1") return "-1";
    const seconds = Math.floor(Number(value) || 6);
    return String(Math.max(1, Math.min(20, seconds)));
}

export function normalizeVideoSize(value: string) {
    return normalizeVideoSizeValue(value);
}

export function normalizeResolution(value: string) {
    return normalizeVideoResolutionValue(value);
}

// 不同协议支持的清晰度不同：MiniMax 有 768p/2K/4K，OpenAI / SD 只有 480p/720p/1080p。
// 换了协议重试时把上一套取值收敛到目标协议能接受的范围，避免上游直接报参数错误。
export function clampVideoQuality(value: string | undefined, apiFormat: string | undefined) {
    const quality = (value || "").trim().toUpperCase();
    if (!quality) return value;
    if (apiFormat === "minimax") {
        if (quality === "720" || quality === "720P") return "768";
        if (["480", "768", "1080", "2K", "4K"].includes(quality.replace(/P$/, ""))) return quality;
        return "768";
    }
    if (quality === "768") return "720";
    if (quality === "2K" || quality === "4K") return "1080";
    return value;
}
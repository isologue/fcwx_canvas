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
        vquality: normalizeResolution(config.vquality),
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

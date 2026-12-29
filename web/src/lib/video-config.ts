import { clampVideoQuality, clampVideoSeconds, miniMaxModelResolution, videoTier } from "@/lib/media-size";
import { readModelProtocol, updateUserModelProtocol, type ModelProtocol } from "@/hooks/use-model-protocol";
import { isUserModelValue, userModelIdOf } from "@/stores/use-user-model-store";
import { resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";

// 只允许同档位自动换渠道。首选模型固定的清晰度也要传给可变档位的后备模型。
export function planVideoCandidates(config: AiConfig, models: string[], protocol: ModelProtocol = readModelProtocol(config.model, config.channels, "video")) {
    if (!protocol.apiFormat || protocol.mixed) throw new Error("视频计价信息尚未就绪，请等待模型协议加载后再生成");
    const changed = () => {
        if (isUserModelValue(config.model) && models.length) {
            const candidates = models.map((model) => {
            const actual = resolveModelRequestConfig(config, model);
            return { modelId: model, modelName: actual.model, channelId: actual.channelId || "", apiFormat: actual.apiFormat };
            });
            updateUserModelProtocol(userModelIdOf(config.model), candidates);
            updateUserModelProtocol(userModelIdOf(config.model), candidates, "video");
        }
    };
    const format = models.length ? resolveModelRequestConfig(config, models[0]).apiFormat : protocol.apiFormat;
    if (format !== protocol.apiFormat) {
        changed();
        throw new Error("视频协议已变更，请确认最新预估后重新生成");
    }
    if (format !== "minimax") return { models, config };
    const quality = miniMaxModelResolution(protocol.modelName) || config.vquality;
    const tier = videoTier(format, config.size, quality);
    const compatible = models.filter((model) => {
        const actual = resolveModelRequestConfig(config, model);
        if (actual.apiFormat !== format) return false;
        const fixed = miniMaxModelResolution(actual.model);
        return !fixed || fixed === tier;
    });
    if (models.length && !compatible.length) {
        changed();
        throw new Error("当前清晰度没有可用渠道，请确认最新预估后重新选择模型或清晰度");
    }
    return { models: compatible, config: { ...config, vquality: quality } };
}

/** 视频请求参数归一化：把配置里可能五花八门的时长/尺寸/清晰度收敛到渠道能接受的取值。 */
export function buildVideoConfig(config: AiConfig, model: string): AiConfig {
    const requestConfig = resolveModelRequestConfig({ ...config, model }, model);
    return {
        ...config,
        model,
        videoModel: model,
        // 保留原始比例，交给协议构造器按实际清晰度换算像素。
        videoSeconds: clampVideoSeconds(config.videoSeconds),
        vquality: clampVideoQuality(config.vquality, requestConfig.apiFormat),
        videoGenerateAudio: config.videoGenerateAudio || "true",
        videoWatermark: config.videoWatermark || "false",
    };
}

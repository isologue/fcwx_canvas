import { withSystemPrompt } from "@/lib/generation-prompt";
import { autoImageSize, followsReferenceSize, hasImageDimensions } from "@/lib/image-request-size";
import type { ReferenceImage } from "@/types/image";
import type { AiConfig } from "@/stores/use-config-store";
import { normalizeImagePricingParams } from "@/stores/use-user-model-store";
import type { ItemRequestMeta } from "@/types/image-generation";

export type ImageRequestMetaInput = {
    submitId: string;
    modelLabel?: string;
    userModelId?: string;
    apiFormat?: string;
    config: Pick<AiConfig, "quality" | "resolution" | "size" | "mjSpeed" | "systemPrompt">;
    prompt?: string;
    references?: readonly ReferenceImage[];
    forEdit?: boolean;
};

/**
 * 一次图片提交（首次/切换候选/失败重试）的展示元信息。
 * 必须和实际请求使用同一套 Grok auto/缺省档位归一化，并在发请求前持久化，
 * 否则回执丢失后恢复会拿旧 submitId/旧档位核对，正常回执也会显示旧参数。
 */
export function buildImageRequestMeta(input: ImageRequestMetaInput): ItemRequestMeta {
    const forEdit = input.forEdit ?? Boolean(input.references?.length);
    const first = input.references?.[0];
    const autoSize = followsReferenceSize(input.apiFormat, input.config.size, input.config.resolution) && (!first || hasImageDimensions(first))
        ? autoImageSize(input.config.resolution, first).size : undefined;
    const grokPricing = input.apiFormat === "grok" ? normalizeImagePricingParams(input.apiFormat, { resolution: input.config.resolution, quality: input.config.quality, forEdit }) : null;
    const isMidjourney = input.apiFormat === "midjourney" || input.apiFormat === "midjourney_ii" || input.apiFormat === "midjourney_native";
    return {
        model: input.modelLabel,
        userModelId: input.userModelId,
        quality: grokPricing?.quality ?? input.config.quality,
        resolution: grokPricing?.resolution ? grokPricing.resolution.toUpperCase() : input.config.resolution,
        size: autoSize ?? input.config.size,
        submitId: input.submitId,
        ...(isMidjourney ? { midjourney: true, prompt: withSystemPrompt(input.config.systemPrompt, input.prompt || "") } : {}),
        ...(input.apiFormat === "midjourney_native" ? { midjourneyMode: input.config.mjSpeed === "fast" ? "fast" : "relax" } : {}),
    };
}

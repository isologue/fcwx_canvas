/**
 * Grok 图像协议（xAI）的公共参数归一化。
 * 请求构造、价格预估、生成记录展示必须共用这里的默认值与严格校验，
 * 避免 auto 参数在预估/展示按原始值、实际请求按上游默认档位而出现不一致。
 */
export const GROK_ASPECT_RATIOS = new Set([
    "1:1", "3:4", "4:3", "9:16", "16:9", "2:3", "3:2", "9:19.5", "19.5:9",
    "9:20", "20:9", "1:2", "2:1", "21:9", "5:2", "auto",
]);
export const GROK_MAX_REFERENCE_IMAGES = 5;
/** 仅有参考图且未填写提示词时，沿用「有参考内容即可直接生成」的产品规则。 */
export const GROK_DEFAULT_EDIT_PROMPT = "参考输入图片生成一张新的图片，保持原图的主体和整体风格。";

export type GrokImagePricingParams = {
    resolution: string;
    quality: string;
};

export type GrokImageRequestParams = {
    aspectRatio?: string;
    resolution: "1k" | "2k";
    quality: "low" | "medium";
};

function greatestCommonDivisor(a: number, b: number): number {
    return b === 0 ? a : greatestCommonDivisor(b, a % b);
}

function parsePixelDimensions(value: string) {
    const match = value.match(/^(\d+)x(\d+)$/i);
    if (!match) return null;
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
    return { width, height };
}

/** xAI 的 aspect_ratio 枚举；生成默认 auto，图生图默认跟随第一张输入图（省略字段）。 */
export function grokImageAspectRatio(value: string | undefined, forEdit: boolean) {
    const raw = (value || "").trim();
    if (!raw || raw.toLowerCase() === "auto") return forEdit ? undefined : "auto";
    let ratio = raw;
    if (!raw.includes(":")) {
        const dimensions = parsePixelDimensions(raw);
        if (!dimensions) throw new Error("Grok 协议图片尺寸仅支持比例（如 9:16）或自动");
        const divisor = greatestCommonDivisor(dimensions.width, dimensions.height);
        ratio = `${dimensions.width / divisor}:${dimensions.height / divisor}`;
    }
    if (!GROK_ASPECT_RATIOS.has(ratio)) {
        throw new Error(`Grok 协议不支持比例 ${raw}，请选择 1:1、9:16、16:9 等上游支持的比例`);
    }
    return ratio;
}

/**
 * 文档默认值：resolution 省略/auto → 1k；quality 省略/auto → 文生图 low、图生图 medium。
 * 这里不做合法范围抛错，供价格预估/展示安全调用；请求构造前再用 resolveGrokRequestParams 严格校验。
 */
export function normalizeGrokImagePricing(input: { resolution?: string; quality?: string }, forEdit: boolean): GrokImagePricingParams {
    const resolutionRaw = (input.resolution || "").trim().toLowerCase();
    const qualityRaw = (input.quality || "").trim().toLowerCase();
    return {
        resolution: !resolutionRaw || resolutionRaw === "auto" ? "1k" : resolutionRaw,
        quality: !qualityRaw || qualityRaw === "auto" ? (forEdit ? "medium" : "low") : qualityRaw,
    };
}

/** 请求构造与日志参数共用的严格归一化；非法参数在发请求前明确拒绝。 */
export function resolveGrokRequestParams(input: { size?: string; resolution?: string; quality?: string }, forEdit: boolean): GrokImageRequestParams {
    const { resolution, quality } = normalizeGrokImagePricing(input, forEdit);
    if (resolution !== "1k" && resolution !== "2k") throw new Error("Grok 协议分辨率仅支持 1K、2K");
    if (quality !== "low" && quality !== "medium") throw new Error("Grok 协议画质仅支持 low、medium、auto");
    return {
        aspectRatio: grokImageAspectRatio(input.size, forEdit),
        resolution,
        quality,
    };
}

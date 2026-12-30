import { imageSizePresets, mediaRatioOptions } from "@/lib/media-size";
import type { ReferenceImage } from "@/types/image";

const DEFAULT_IMAGE_SHORT_SIDE = 1024;
const IMAGE_SIZE_STEP = 16;
const IMAGE_MIN_PIXELS = 655360;
const IMAGE_MAX_PIXELS = 8294400;
const IMAGE_MAX_EDGE = 3840;
const IMAGE_MAX_RATIO = 3;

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

export function parseRatioValue(value: string) {
    const parts = value.split(":");
    if (parts.length !== 2) throw new Error("图像尺寸格式不支持，请使用 auto、9:16 或 1024x1024");
    const w = Number(parts[0]);
    const h = Number(parts[1]);
    if (!Number.isFinite(w) || !Number.isFinite(h) || w <= 0 || h <= 0) throw new Error("图像比例必须是正数，例如 9:16");
    return { width: w, height: h };
}

export function parseImageRatio(value: string) {
    const ratio = parseRatioValue(value);
    if (Math.max(ratio.width, ratio.height) / Math.min(ratio.width, ratio.height) > IMAGE_MAX_RATIO) throw new Error("图像宽高比不能超过 3:1，请调整尺寸");
    return ratio;
}

export function parseImageDimensions(value: string) {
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

type Dimensions = Pick<ReferenceImage, "width" | "height">;

export function hasImageDimensions(input: Dimensions) {
    return Number(input.width) > 0 && Number(input.height) > 0 && Number.isFinite(input.width) && Number.isFinite(input.height);
}

export function followsReferenceSize(format: string | undefined, size?: string, resolution?: string) {
    return format === "openai" && /^(auto)?$/i.test(size?.trim() || "") && /^[124]k$/i.test(resolution || "");
}

/** 旧记录只有原图地址时才需要解码。无法读取不能按正方形静默提交。 */
export async function readReferenceDimensions(src: string) {
    const image = new Image();
    image.src = src;
    await image.decode().catch(() => { throw new Error("无法识别首张参考图比例，请重新选择图片或手动指定比例"); });
    if (!image.naturalWidth || !image.naturalHeight) throw new Error("首张参考图尺寸无效，请重新选择图片");
    return { width: image.naturalWidth, height: image.naturalHeight };
}

/** OpenAI 只有 size。优先复用标准预设；其他比例取最接近的合法尺寸并保持原计费档。 */
export function autoImageSize(resolution: string, reference?: Dimensions) {
    const scale = resolution.toLowerCase();
    const { width, height } = reference ?? { width: 1, height: 1 };
    if (!width || !height || width <= 0 || height <= 0) throw new Error("首张参考图尺寸无效，请重新选择图片");
    const ratio = mediaRatioOptions.find((r) => r.width && (Math.abs(width * r.height / (height * r.width) - 1) < 0.001
        || imageSizePresets[scale][r.value] === `${width}x${height}`));
    if (ratio) return { ratio: ratio.value, size: imageSizePresets[scale][ratio.value] };

    const aspect = Math.min(IMAGE_MAX_RATIO, Math.max(width, height) / Math.min(width, height));
    const step = IMAGE_SIZE_STEP;
    // 非预设的 1536、3072 长边分别进入 2K、4K。近方形 4K 受像素上限限制，选更接近的合法边界。
    const min4k = 3072;
    const maxShort = Math.floor(IMAGE_MAX_PIXELS / min4k / step) * step;
    if (scale === "4k" && aspect < Math.sqrt(min4k / maxShort)) return { ratio: "1:1", size: imageSizePresets["4k"]["1:1"] };
    let long = 2048;
    if (scale === "1k") long = Math.min(1536 - step, Math.round(DEFAULT_IMAGE_SHORT_SIDE * aspect / step) * step);
    if (scale === "4k") {
        // 以 3200×2560 的面积为目标，给短边对齐留出余量。
        const target = Math.floor(Math.sqrt(3200 * 2560 * aspect) / step) * step;
        long = Math.max(min4k, Math.min(IMAGE_MAX_EDGE, target));
    }
    const minSteps = Math.ceil(long / IMAGE_MAX_RATIO / step);
    const maxSteps = Math.floor(IMAGE_MAX_PIXELS / long / step);
    const short = Math.max(minSteps, Math.min(Math.round(long / aspect / step), maxSteps)) * step;
    validateImageSize(long, short);
    const landscape = width >= height;
    const size = landscape ? `${long}x${short}` : `${short}x${long}`;
    if (width * 4 === height * 5 || height * 4 === width * 5) return { size, ratio: landscape ? "5:4" : "4:5" };
    const label = Number((long / short).toFixed(2));
    return { size, ratio: landscape ? `${label}:1` : `1:${label}` };
}

export function resolveRequestSize(size: string, resolution?: string, first?: Dimensions) {
    const value = size.trim();
    const scale = resolution?.toLowerCase();
    if (!value || value.toLowerCase() === "auto") {
        if (!scale || scale === "auto") return;
        return imageSizePresets[scale] ? autoImageSize(scale, first).size : resolveSize(scale, "1:1");
    }
    const dimensions = parseImageDimensions(value);
    if (dimensions) {
        validateImageSize(dimensions.width, dimensions.height);
        return `${dimensions.width}x${dimensions.height}`;
    }
    if (value.includes(":")) return resolveSize(scale, value);
    throw new Error("图像尺寸格式不支持，请使用 auto、9:16 或 1024x1024");
}

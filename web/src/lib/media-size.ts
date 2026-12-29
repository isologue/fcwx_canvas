export const mediaScaleOptions = ["1k", "2k", "4k", "auto"] as const;
export const mediaRatioOptions = [
    { value: "1:1", width: 1, height: 1 },
    { value: "2:3", width: 2, height: 3 },
    { value: "3:2", width: 3, height: 2 },
    { value: "4:3", width: 4, height: 3 },
    { value: "3:4", width: 3, height: 4 },
    { value: "16:9", width: 16, height: 9 },
    { value: "9:16", width: 9, height: 16 },
    { value: "21:9", width: 21, height: 9 },
    { value: "9:21", width: 9, height: 21 },
    { value: "auto", width: 0, height: 0 },
] as const;

export const imageSizePresets: Record<string, Record<string, string>> = {
    "1k": { "1:1": "1024x1024", "2:3": "1024x1536", "3:2": "1536x1024", "4:3": "1024x768", "3:4": "768x1024", "16:9": "1536x864", "9:16": "864x1536", "21:9": "2016x864", "9:21": "864x2016" },
    "2k": { "1:1": "2048x2048", "2:3": "1360x2048", "3:2": "2048x1360", "4:3": "2048x1536", "3:4": "1536x2048", "16:9": "2048x1152", "9:16": "1152x2048", "21:9": "2688x1152", "9:21": "1152x2688" },
    "4k": { "1:1": "2880x2880", "2:3": "2336x3520", "3:2": "3520x2336", "4:3": "3312x2480", "3:4": "2480x3312", "16:9": "3840x2160", "9:16": "2160x3840", "21:9": "3840x1648", "9:21": "1648x3840" },
};

export function parsePixelSize(value: string) {
    const match = String(value || "").match(/^(\d+)x(\d+)$/i);
    if (!match) return null;
    return { width: Number(match[1]), height: Number(match[2]) };
}

export function parseAspectRatio(value: string) {
    const match = String(value || "").match(/^(\d+(?:\.\d+)?):(\d+(?:\.\d+)?)$/);
    if (!match) return null;
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (!width || !height) return null;
    return { width, height };
}

export const videoRatioOptions = [
    { value: "1:1", width: 1, height: 1 },
    { value: "3:4", width: 3, height: 4 },
    { value: "4:3", width: 4, height: 3 },
    { value: "16:9", width: 16, height: 9 },
    { value: "9:16", width: 9, height: 16 },
    { value: "21:9", width: 21, height: 9 },
    { value: "auto", width: 0, height: 0 },
] as const;

export const VIDEO_SECONDS_MIN = 1;
export const VIDEO_SECONDS_MAX = 30;

// 与 Go NormalizeMiniMaxVideoTiers 一一对应；Settings、请求和预估共用同一份预设。
export const miniMaxSizes: Record<string, Record<string, string>> = {
    "16:9": { "480": "864x480", "768": "1376x768", "1080": "1920x1088" },
    "9:16": { "480": "480x864", "768": "768x1376", "1080": "1088x1920" },
    "1:1": { "480": "640x640", "768": "1024x1024", "1080": "1440x1440" },
    "2:3": { "480": "544x800", "768": "832x1248", "1080": "1184x1760" },
    "3:2": { "480": "800x544", "768": "1248x832", "1080": "1760x1184" },
    "3:4": { "480": "576x736", "768": "896x1184", "1080": "1248x1664" },
    "4:3": { "480": "736x576", "768": "1184x896", "1080": "1664x1248" },
    "21:9": { "480": "992x416", "768": "1568x672", "1080": "2208x960" },
};

export function miniMaxModelResolution(model: string | undefined) {
    const matched = String(model || "").match(/(?:^|[^a-z0-9])(480|768|1080)p?(?:$|[^a-z0-9])|(?:^|[^a-z0-9])(2k|4k)(?:$|[^a-z0-9])/i);
    if (!matched) return undefined;
    return (matched[1] || matched[2]).toUpperCase();
}

/** 清晰度在面板、预估和请求入口共用；跨协议切换时不把 2K 写成 2Kp。 */
export function normalizeVideoResolutionValue(value: string) {
    if (value === "480p" || value === "low") return "480";
    if (value === "720p" || value === "auto" || value === "high" || value === "medium") return "720";
    return value.replace(/p$/i, "") || "720";
}

export function clampVideoQuality(value: string | undefined, apiFormat: string | undefined) {
    const resolution = normalizeVideoResolutionValue(value || "").trim().toUpperCase();
    if (apiFormat === "minimax") return ["480", "768", "1080", "2K", "4K"].includes(resolution) ? resolution : "768";
    if (resolution === "768") return "720";
    if (resolution === "2K" || resolution === "4K") return "1080";
    return resolution;
}

export function videoTier(format: string | undefined, size: string, quality: string, model?: string) {
    if (format !== "minimax") return clampVideoQuality(quality, format);
    const selected = miniMaxModelResolution(model) || quality.toUpperCase().replace(/P$/, "");
    if (selected === "2K" || selected === "4K") return selected;
    if (/^\d+x\d+$/i.test(size)) {
        for (const sizes of Object.values(miniMaxSizes)) {
            const match = Object.entries(sizes).find(([, pixels]) => pixels === size.toLowerCase());
            if (match) return match[0];
        }
        // 自定义像素沿用服务端 NormalizePriceQuality 的短边规则，尺寸本身仍原样提交。
        const pixels = parsePixelSize(size);
        const edge = Math.min(pixels!.width, pixels!.height);
        return edge === 1440 ? "2K" : edge === 2160 ? "4K" : String(edge);
    }
    return selected === "480" || selected === "1080" ? selected : "768";
}

// SD 只有三种比例。画布的宽屏、竖长预设分别接近 16:9、9:16；其它自定义像素必须匹配支持的比例。
export function sdVideoRatio(value: string) {
    if (!value || value === "auto") return "16:9";
    const pixels = parsePixelSize(value);
    if (!pixels) return value;
    const { width, height } = pixels;
    if (!width || !height) return "";
    if (width === height) return "1:1";
    if (width * 9 === height * 16 || width * 4 === height * 7) return "16:9";
    if (width * 16 === height * 9 || width * 7 === height * 4) return "9:16";
    return "";
}

export function miniMaxVideoRatio(value: string) {
    if (miniMaxSizes[value]) return value;
    const pixels = parsePixelSize(value);
    if (!pixels || !pixels.width || !pixels.height) return "16:9";
    const target = pixels.width / pixels.height;
    const distance = (key: string) => {
        const [w, h] = key.split(":").map(Number);
        return Math.abs(w / h - target);
    };
    return Object.keys(miniMaxSizes).reduce((best, key) => distance(key) < distance(best) ? key : best);
}

export function supportsVideoRatio(format: string | undefined, ratio: string) {
    if (format === "sd") return ["1:1", "16:9", "9:16"].includes(sdVideoRatio(ratio));
    if (ratio === "auto" || !parseAspectRatio(ratio)) return true;
    if (format === "minimax") return Boolean(miniMaxSizes[ratio]);
    if (format === "gemini") return videoRatioOptions.some((item) => item.value === ratio);
    return true;
}

export function normalizeMediaScale(value: string | undefined) {
    const scale = String(value || "").trim().toLowerCase();
    if (scale === "2k" || scale === "2048") return "2k";
    if (scale === "4k" || scale === "3840") return "4k";
    if (scale === "auto") return "auto";
    if (mediaScaleOptions.includes(scale as (typeof mediaScaleOptions)[number])) return scale;
    return "1k";
}

export function inferMediaScale(size: string, storedScale?: string) {
    if (storedScale) return normalizeMediaScale(storedScale);
    if (!size || size === "auto") return "auto";
    if (parseAspectRatio(size)) return "auto";
    const pixels = parsePixelSize(size);
    if (!pixels) return "auto";
    const presetScale = Object.keys(imageSizePresets).find((scale) => Object.values(imageSizePresets[scale]).includes(`${pixels.width}x${pixels.height}`));
    if (presetScale) return presetScale;
    const longSide = Math.max(pixels.width, pixels.height);
    if (longSide >= 3072) return "4k";
    if (longSide >= 1536) return "2k";
    return "1k";
}

export function inferMediaRatio(size: string, fallback = "1:1") {
    if (!size || size === "auto") return "auto";
    if (mediaRatioOptions.some((item) => item.value === size)) return size;
    const pixels = parsePixelSize(size) || parseAspectRatio(size);
    if (!pixels) return fallback;
    const target = pixels.width / pixels.height;
    return mediaRatioOptions
        .filter((item) => item.value !== "auto")
        .reduce((best, item) => {
            const current = item.width / item.height;
            const bestOption = mediaRatioOptions.find((option) => option.value === best);
            const bestRatio = (bestOption?.width || 1) / Math.max(1, bestOption?.height || 1);
            return Math.abs(current - target) < Math.abs(bestRatio - target) ? item.value : best;
        }, fallback);
}

export function computeMediaSize(scale: string, ratio: string) {
    if (ratio === "auto" || !ratio) return "auto";
    const normalizedScale = normalizeMediaScale(scale);
    if (normalizedScale === "auto") return ratio;
    return imageSizePresets[normalizedScale][ratio];
}

export function readMediaDimensions(size: string, scale: string, ratio: string) {
    const pixels = parsePixelSize(size);
    if (pixels) return pixels;
    const computed = computeMediaSize(scale === "auto" ? "1k" : scale, ratio === "auto" ? "1:1" : ratio);
    return parsePixelSize(computed) || { width: 0, height: 0 };
}

export function clampVideoSeconds(value: string) {
    const seconds = Math.floor(Number(value) || 6);
    return String(Math.max(VIDEO_SECONDS_MIN, Math.min(VIDEO_SECONDS_MAX, seconds)));
}

export function parseVideoResolution(value: string | undefined) {
    const raw = String(value || "").trim().toLowerCase();
    if (raw === "low") return "480";
    if (raw === "auto" || raw === "high" || raw === "medium") return "720";
    const number = raw.replace(/p$/i, "");
    return /^\d+$/.test(number) && Number(number) > 0 ? number : "720";
}

export function inferVideoRatio(size: string) {
    if (!size || size === "auto") return "auto";
    if (videoRatioOptions.some((item) => item.value === size)) return size;
    const pixels = parsePixelSize(size) || parseAspectRatio(size);
    if (!pixels) return "16:9";
    const target = pixels.width / pixels.height;
    return videoRatioOptions
        .filter((item) => item.value !== "auto")
        .reduce((best, item) => {
            const current = item.width / item.height;
            const bestOption = videoRatioOptions.find((option) => option.value === best);
            const bestRatio = (bestOption?.width || 16) / (bestOption?.height || 9);
            return Math.abs(current - target) < Math.abs(bestRatio - target) ? item.value : best;
        }, "16:9");
}

export function computeVideoSize(resolution: string, ratio: string) {
    if (ratio === "auto" || !ratio) return "auto";
    const parsed = parseAspectRatio(ratio);
    if (!parsed) return "auto";
    const p = Math.max(1, Math.floor(Number(parseVideoResolution(resolution)) || 720));
    const landscape = parsed.width >= parsed.height;
    const width = evenRound(landscape ? (p * parsed.width) / parsed.height : p);
    const height = evenRound(landscape ? p : (p * parsed.height) / parsed.width);
    return `${width}x${height}`;
}

export function readVideoDimensions(size: string, resolution: string, ratio: string) {
    const pixels = parsePixelSize(size);
    if (pixels) return pixels;
    const computed = computeVideoSize(resolution, ratio === "auto" ? "16:9" : ratio);
    return parsePixelSize(computed) || { width: 0, height: 0 };
}

function evenRound(value: number) {
    return Math.max(2, Math.round(value / 2) * 2);
}

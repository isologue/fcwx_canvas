/** 优先采用真实结果比例，其次采用请求尺寸（1:1、9:16、1024x1536）。 */
export function resultImageRatio(image?: { width: number; height: number }, requested?: string): number {
    if (image && Number.isFinite(image.width) && Number.isFinite(image.height) && image.width > 0 && image.height > 0) return image.width / image.height;
    const match = requested?.trim().match(/^(\d+(?:\.\d+)?)\s*[:x×]\s*(\d+(?:\.\d+)?)$/i);
    if (match && Number(match[1]) > 0 && Number(match[2]) > 0) return Number(match[1]) / Number(match[2]);
    return 0.75;
}

/** 用同一缩放系数约束宽高，避免独立 min() 压扁竖版或宽屏结果。 */
export function fitResultCard(size: { width: number; height: number }, stage: { width: number; height: number }, count: number) {
    const maxWidth = Math.max(1, Math.min(stage.width - 24, stage.width * (count > 1 ? 0.72 : 0.94)));
    const maxHeight = Math.max(1, stage.height - 24);
    const scale = Math.min(1, maxWidth / size.width, maxHeight / size.height);
    return { width: size.width * scale, height: size.height * scale };
}

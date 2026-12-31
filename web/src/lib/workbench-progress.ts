/** 仅展示上游明确返回的有效进度。0、缺失或无效值按未知处理，不推算假进度。 */
export function reportedProgress(value: unknown): number | undefined {
    return typeof value === "number" && Number.isFinite(value) && value > 0 && value <= 100 ? value : undefined;
}

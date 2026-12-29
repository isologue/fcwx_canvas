/**
 * 判断一次生成失败是否值得换渠道/模型重试。
 *
 * 用户模型的分组里会按顺序尝试候选渠道，但有些失败和渠道无关：
 * 点数不足、内容拒绝、未登录等，换渠道只会白白多请求几次，还会让用户
 * 以为「一直在静默重试」。这类错误直接停止并展示真实原因。
 */
export function isNonRetryableGenerationError(error: unknown): boolean {
    const record = (typeof error === "object" && error !== null ? error : {}) as {
        imageContentRefused?: boolean;
        cause?: unknown;
        response?: { status?: number };
        status?: number;
    };
    if (record.imageContentRefused) return true;

    const status =
        record.status ??
        record.response?.status ??
        ((record.cause as { response?: { status?: number } } | undefined)?.response?.status);
    // 402 是我们代理层返回的「点数不足」。
    if (status === 402 || status === 412) return true;

    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    return /点数不足|余额不足|请先登录|未登录|内容拒绝|拒绝生成|违反|违规|审核未通过|模型价格已变化/.test(message);
}

/** 从失败原因里提取一段适合展示的短文案。 */
export function shortGenerationError(error: unknown, fallback = "生成失败"): string {
    const message = error instanceof Error ? error.message : typeof error === "string" ? error : "";
    const text = (message || fallback).replace(/\s+/g, " ").trim();
    return text.length > 120 ? `${text.slice(0, 120)}…` : text;
}

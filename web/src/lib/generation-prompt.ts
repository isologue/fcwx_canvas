/**
 * 拼接系统提示词与用户提示词。
 * 真实请求（image.ts）与费用预估（useMidjourneyEstimate）必须共用这一份实现，
 * 否则预估看到的文本和实际提交的文本不一致，会出现「预估 1 点、实际扣 5 点」。
 */
export function withSystemPrompt(systemPrompt: string | undefined, prompt: string): string {
    const prefix = (systemPrompt || "").trim();
    return prefix ? `${prefix}\n\n${prompt}` : prompt;
}

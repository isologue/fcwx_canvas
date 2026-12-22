"use client";

import { useEffect, useState } from "react";
import { useEffectiveConfig, type MidjourneySpeed } from "@/stores/use-config-store";
import { isUserModelValue, resolveUserModelCandidates, userModelIdOf } from "@/stores/use-user-model-store";
import { withSystemPrompt } from "@/lib/generation-prompt";

export type MidjourneyEstimate = {
    /** 平台点数；byok 时为 0。 */
    points: number;
    /** 本次使用用户自己的 MOAI 余额，不扣平台点数。 */
    byok: boolean;
    model: string;
};

/**
 * Midjourney II 文生图费用预估：档位由提示词里的 --ar / --hd / --q 决定，
 * 统一由后端按真实计费规则计算（与扣点同一套实现），前端不再自己维护 MJ 计价。
 * 预估失败或加载中返回 null，由调用方显示「按实际参数计费」兜底。
 */
export function useMidjourneyEstimate(input: { enabled: boolean; model: string; prompt: string; speed?: MidjourneySpeed }): { estimate: MidjourneyEstimate | null; loading: boolean } {
    const { enabled, model, prompt, speed } = input;
    // 与真实请求共用系统提示词拼接逻辑：预估文本必须包含系统提示词。
    const systemPrompt = useEffectiveConfig().systemPrompt;
    const estimatePrompt = withSystemPrompt(systemPrompt, prompt);
    const [estimate, setEstimate] = useState<MidjourneyEstimate | null>(null);
    const [loading, setLoading] = useState(false);

    useEffect(() => {
        if (!enabled || !isUserModelValue(model)) {
            setEstimate(null);
            setLoading(false);
            return;
        }
        let cancelled = false;
        setEstimate(null);
        setLoading(true);
        // 轻微防抖：输入提示词/切换参数时不要每个字符都打一次预估接口。
        const timer = window.setTimeout(() => {
            void (async () => {
                try {
                    const candidates = await resolveUserModelCandidates(userModelIdOf(model));
                    const candidate = candidates[0];
                    if (!candidate) throw new Error("没有可用渠道");
                    const response = await fetch("/go-api/generation/estimate", {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify({
                            userModelId: userModelIdOf(model),
                            credentialId: candidate.channelId,
                            modelName: candidate.modelName,
                            prompt: estimatePrompt,
                            ...(speed ? { speed } : {}),
                        }),
                    });
                    const payload = (await response.json()) as { code: number; data?: MidjourneyEstimate };
                    if (cancelled) return;
                    if (!response.ok || payload.code !== 0 || !payload.data) throw new Error("预估失败");
                    setEstimate(payload.data);
                } catch {
                    if (!cancelled) setEstimate(null);
                } finally {
                    if (!cancelled) setLoading(false);
                }
            })();
        }, 250);
        return () => {
            cancelled = true;
            window.clearTimeout(timer);
        };
    }, [enabled, model, prompt, estimatePrompt, speed]);

    return { estimate, loading };
}

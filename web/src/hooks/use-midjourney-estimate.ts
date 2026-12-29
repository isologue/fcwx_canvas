"use client";

import { useEffect, useState } from "react";
import { useEffectiveConfig, type MidjourneySpeed } from "@/stores/use-config-store";
import { findUserModel, isUserModelValue, resolveUserModelCandidates, useUserModelStore, userModelIdOf } from "@/stores/use-user-model-store";
import { withSystemPrompt } from "@/lib/generation-prompt";
import { invalidateMidjourneyQuotes, loadMidjourneyQuote, readMidjourneyQuoteOffer, showMidjourneyQuote, useMidjourneyQuoteRevision } from "@/services/api/midjourney-estimate";
import { useUserStore } from "@/stores/use-user-store";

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
export function useMidjourneyEstimate(input: { enabled: boolean; model: string; prompt: string; speed?: MidjourneySpeed }): { estimate: MidjourneyEstimate | null; loading: boolean; retry: () => void } {
    const { enabled, model, prompt, speed } = input;
    // 与真实请求共用系统提示词拼接逻辑：预估文本必须包含系统提示词。
    const systemPrompt = useEffectiveConfig().systemPrompt;
    const estimatePrompt = withSystemPrompt(systemPrompt, prompt);
    const pricingVersion = useUserModelStore((state) => findUserModel(state.groups, model)?.pricingVersion);
    const quoteRevision = useMidjourneyQuoteRevision((state) => state.revision);
    const ownerId = useUserStore((state) => state.user?.id);
    const offered = useMidjourneyQuoteRevision(() => isUserModelValue(model) ? readMidjourneyQuoteOffer({ userModelId: userModelIdOf(model), credentialId: "", modelName: "", prompt: estimatePrompt, speed, pricingVersion }) : undefined);
    const key = JSON.stringify([ownerId, quoteRevision, enabled, model, estimatePrompt, speed, pricingVersion]);
    const [result, setResult] = useState<{ key: string; estimate: MidjourneyEstimate | null } | null>(null);
    const [loading, setLoading] = useState(false);
    const [revision, setRevision] = useState(0);

    useEffect(() => {
        if (!enabled || !isUserModelValue(model)) {
            setResult(null);
            setLoading(false);
            return;
        }
        let cancelled = false;
        const controller = new AbortController();
        setResult(null);
        setLoading(true);
        // 轻微防抖：输入提示词/切换参数时不要每个字符都打一次预估接口。
        const timer = window.setTimeout(() => {
            void (async () => {
                try {
                    const candidates = await resolveUserModelCandidates(userModelIdOf(model), { capability: "image", signal: controller.signal });
                    const candidate = candidates[0];
                    if (!candidate) throw new Error("没有可用渠道");
                    if (cancelled || (candidate.pricing?.pricingVersion && candidate.pricing.pricingVersion !== pricingVersion)) return;
                    const quoteInput = {
                            userModelId: userModelIdOf(model),
                            credentialId: candidate.channelId,
                            modelName: candidate.modelName,
                            prompt: estimatePrompt,
                            ...(speed ? { speed } : {}),
                            pricingVersion,
                    };
                    const estimate = await loadMidjourneyQuote(quoteInput, false, controller.signal);
                    if (cancelled) return;
                    showMidjourneyQuote(quoteInput, estimate);
                    setResult({ key, estimate });
                } catch {
                    if (!cancelled) setResult({ key, estimate: null });
                } finally {
                    if (!cancelled) setLoading(false);
                }
            })();
        }, 250);
        const refresh = () => invalidateMidjourneyQuotes();
        const visible = () => { if (document.visibilityState === "visible") refresh(); };
        window.addEventListener?.("focus", refresh);
        if (typeof document !== "undefined") document.addEventListener("visibilitychange", visible);
        return () => {
            window.removeEventListener?.("focus", refresh);
            if (typeof document !== "undefined") document.removeEventListener("visibilitychange", visible);
            cancelled = true;
            controller.abort();
            window.clearTimeout(timer);
        };
    }, [enabled, model, prompt, estimatePrompt, speed, pricingVersion, key, revision]);

    return { estimate: result?.key === key ? offered?.quote || result.estimate : null, loading: enabled && (loading || result?.key !== key), retry: () => setRevision((value) => value + 1) };
}

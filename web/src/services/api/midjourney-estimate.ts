import { GenerationSubmissionError } from "@/services/api/generation-jobs";
import { create } from "zustand";
import { withSystemPrompt } from "@/lib/generation-prompt";
import { proxyUserModelId, resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";

export type MidjourneyEstimate = { points: number; byok: boolean; model: string };
export type MidjourneyQuoteInput = { userModelId: string; credentialId: string; modelName: string; prompt: string; speed?: "relax" | "fast"; pricingVersion?: string };
type QuoteOffer = { input: MidjourneyQuoteInput; quote: MidjourneyEstimate };
export type MidjourneyQuoteConfirmation = QuoteOffer & { userId?: string };
export class MidjourneyPricingConfirmationError extends GenerationSubmissionError {
    constructor(public confirmation: MidjourneyQuoteConfirmation) {
        const { quote } = confirmation;
        super("rejected", `MJ 最新预估：${quote.byok ? "使用 MOAI 余额" : `${quote.points} 点`}，请确认后再次生成，本次未提交任务`, 412);
    }
}
export type MidjourneyPricingSnapshot = { userId?: string; offers: QuoteOffer[]; checked: QuoteOffer[]; confirmation?: MidjourneyQuoteConfirmation };
const quotes = new Map<string, MidjourneyEstimate>();
const pending = new Map<string, { task: Promise<MidjourneyEstimate>; controller: AbortController; waiters: number }>();
const offers = new Map<string, QuoteOffer>();
export const useMidjourneyQuoteRevision = create(() => ({ revision: 0, offersRevision: 0 }));
const ownerKey = () => [useUserStore.getState().user?.id, useMidjourneyQuoteRevision.getState().revision];
export const midjourneyQuoteKey = (input: MidjourneyQuoteInput) => JSON.stringify([ownerKey(), input]);
const offerKey = (input: MidjourneyQuoteInput) => JSON.stringify([ownerKey(), input.userModelId, input.prompt, input.speed || "relax", input.pricingVersion]);

/** 在入口第一次 await 前保存；后续回页的新报价不能替本次点击授权。 */
export function captureMidjourneyPricing(confirmation?: MidjourneyQuoteConfirmation): MidjourneyPricingSnapshot {
    const userId = useUserStore.getState().user?.id;
    return {
        userId,
        offers: (confirmation ? confirmation.userId === userId ? [confirmation] : [] : [...offers.entries()].filter(([key, value]) => key === offerKey(value.input)).map(([, value]) => value))
            .map((value) => ({ input: { ...value.input }, quote: { ...value.quote } })),
        checked: [],
        confirmation,
    };
}

function matchingOffer(snapshot: MidjourneyPricingSnapshot, input: MidjourneyQuoteInput) {
    return snapshot.offers.find(({ input: candidate }) => candidate.userModelId === input.userModelId && candidate.prompt === input.prompt
        && (candidate.speed || "relax") === (input.speed || "relax") && candidate.pricingVersion === input.pricingVersion);
}

export function invalidateMidjourneyQuotes() {
    quotes.clear(); pending.clear(); offers.clear();
    useMidjourneyQuoteRevision.setState(({ revision }) => ({ revision: revision + 1 }));
}

/** 缓存只用于展示；取过备用报价不等于用户确认过它的付款方式。 */
export function showMidjourneyQuote(input: MidjourneyQuoteInput, quote: MidjourneyEstimate) {
    const key = offerKey(input), previous = offers.get(key);
    if (previous && previous.input.credentialId === input.credentialId && previous.input.modelName === input.modelName && previous.quote.byok === quote.byok && previous.quote.points === quote.points) return;
    offers.set(key, { input, quote });
    useMidjourneyQuoteRevision.setState(({ offersRevision }) => ({ offersRevision: offersRevision + 1 }));
}

export const readMidjourneyQuoteOffer = (input: MidjourneyQuoteInput) => offers.get(offerKey(input));

export function loadMidjourneyQuote(input: MidjourneyQuoteInput, refresh = false, signal?: AbortSignal): Promise<MidjourneyEstimate> {
    if (signal?.aborted) return Promise.reject(new DOMException("生成已取消", "AbortError"));
    const key = midjourneyQuoteKey(input);
    const cached = quotes.get(key);
    if (!refresh && cached) return Promise.resolve(cached);
    let running = pending.get(key);
    if (!running) {
        const controller = new AbortController();
        const task = (async () => {
            const response = await fetch("/go-api/generation/estimate", {
                method: "POST", cache: "no-store",
                signal: controller.signal,
                headers: { "Content-Type": "application/json", ...(input.pricingVersion ? { "X-Canvas-Pricing-Version": input.pricingVersion } : {}) },
                body: JSON.stringify(input),
            });
            const payload = await response.json() as { code: number; msg?: string; data?: MidjourneyEstimate };
            if (!response.ok || payload.code !== 0 || !payload.data) throw new Error(payload.msg || "预估失败，请重试");
            if (!controller.signal.aborted && pending.get(key) === running && key === midjourneyQuoteKey(input)) quotes.set(key, payload.data);
            return payload.data;
        })();
        running = { task, controller, waiters: 0 };
        pending.set(key, running);
    }
    const entry = running;
    entry.waiters++;
    return new Promise((resolve, reject) => {
        let finished = false;
        const finish = (error: unknown, quote?: MidjourneyEstimate) => {
            if (finished) return;
            finished = true;
            signal?.removeEventListener("abort", abort);
            if (--entry.waiters === 0) {
                if (pending.get(key) === entry) pending.delete(key);
                entry.controller.abort();
            }
            if (error) reject(error); else resolve(quote!);
        };
        const abort = () => finish(new DOMException("生成已取消", "AbortError"));
        signal?.addEventListener("abort", abort, { once: true });
        entry.task.then((quote) => finish(undefined, quote), (error) => finish(error));
        if (signal?.aborted) abort();
    });
}

function quoteInput(config: AiConfig, prompt: string, model: string): MidjourneyQuoteInput | null {
    if (!config.pricingVersion || !proxyUserModelId(config)) return null;
    const actual = resolveModelRequestConfig(config, model);
    if (!["midjourney_ii", "midjourney_native"].includes(actual.apiFormat)) return null;
    return {
        userModelId: proxyUserModelId(config)!, credentialId: actual.channelId || "", modelName: actual.model,
        prompt: withSystemPrompt(config.systemPrompt, prompt),
        ...(actual.apiFormat === "midjourney_native" ? { speed: config.mjSpeed === "fast" ? "fast" as const : "relax" as const } : {}),
        pricingVersion: config.pricingVersion,
    };
}

/** 只检查原请求范围；价表、候选和账号变化交给重新询价，不授权旧报价。 */
export function matchesMidjourneyQuote(config: AiConfig, prompt: string, model: string, confirmation: MidjourneyQuoteConfirmation) {
    const input = quoteInput(config, prompt, model);
    // Candidate/account changes must reach assertMidjourneyPricing so it can compare and show the new quote; only reject a different request scope or non-MJ protocol here.
    return Boolean(input && input.userModelId === confirmation.input.userModelId && input.prompt === confirmation.input.prompt
        && (input.speed || "relax") === (confirmation.input.speed || "relax"));
}

/** 付款方式不同的备用报价展示后，下次点击必须从用户刚确认的候选开始。 */
export function preferMidjourneyQuote(config: AiConfig, prompt: string, models: string[]): string[] {
    const input = models.length ? quoteInput(config, prompt, models[0]) : null;
    const snapshot = config.midjourneyPricing;
    // 同账号的原候选只用于重询排序；授权仍由含版本的 matchingOffer 严格核对。
    const confirmation = snapshot?.confirmation?.userId === snapshot?.userId ? snapshot?.confirmation : undefined;
    const offered = input && (snapshot ? confirmation || matchingOffer(snapshot, input) : offers.get(offerKey(input)));
    const preferred = offered && models.find((model) => {
        const actual = resolveModelRequestConfig(config, model);
        return actual.channelId === offered.input.credentialId && actual.model === offered.input.modelName;
    });
    // 条目上待确认的候选已停用时，必须先展示替代报价，不能用面板缓存替它授权。
    if (!preferred && config.midjourneyPricing?.confirmation) config.midjourneyPricing.offers = [];
    return preferred ? [preferred, ...models.filter((model) => model !== preferred)] : models;
}

/** 每次提交重新读取实际付款路径；没有已展示报价或付款方式/金额变化时不可切候选。 */
export async function assertMidjourneyPricing(config: AiConfig, prompt: string, model: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    const input = quoteInput(config, prompt, model);
    if (!input) return;
    const snapshot = config.midjourneyPricing || captureMidjourneyPricing();
    const sameUser = () => snapshot.userId === useUserStore.getState().user?.id;
    if (!sameUser()) throw new GenerationSubmissionError("rejected", "账号已变化，请确认最新预估后再次生成", 412);
    // 仅复用本次点击已通过组预检的同一候选、提示词、速度及价格版本；备用仍需另行询价。
    const checked = snapshot.checked.find((value) => midjourneyQuoteKey(value.input) === midjourneyQuoteKey(input));
    if (checked) return checked.quote;
    const offered = matchingOffer(snapshot, input);
    const quote = await loadMidjourneyQuote(input, true, signal);
    signal?.throwIfAborted();
    if (!sameUser()) throw new GenerationSubmissionError("rejected", "账号已变化，请确认最新预估后再次生成", 412);
    if (offered && offered.quote.byok === quote.byok && offered.quote.points === quote.points) {
        snapshot.checked.push({ input: { ...input }, quote: { ...quote } });
        return quote;
    }
    showMidjourneyQuote(input, quote);
    throw new MidjourneyPricingConfirmationError({ userId: snapshot.userId, input: { ...input }, quote: { ...quote } });
}

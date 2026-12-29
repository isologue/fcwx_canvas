"use client";

import { create } from "zustand";

import { normalizeGrokImagePricing } from "@/lib/grok-image";
import { imageSizePresets } from "@/lib/media-size";
import { resolveRequestSize } from "@/lib/image-request-size";

export type UserModelItem = {
    id: string;
    name: string;
    capabilities: string[];
    creditCost: number;
    billingMode: "per_call" | "per_second";
    pricingVersion?: string;
	priceTiers?: Record<string, number>;
	defaultQuality?: string;
	/** MJ 原生协议 Fast 倍率（例如 2 表示 Fast 按 Relax 价格 ×2）；后台默认 2。 */
	mjFastMultiplier?: number;
    groupId: string;
    groupName: string;
};

export type UserModelGroup = {
    id: string;
    name: string;
    models: UserModelItem[];
};

export type ResolvedCandidate = { channelId: string; modelId: string; modelName: string; apiFormat?: string; capabilities?: string[]; pricing?: Pick<UserModelItem, "creditCost" | "billingMode" | "priceTiers" | "defaultQuality" | "mjFastMultiplier" | "pricingVersion"> };

/** 用户模型的取值前缀，避免和渠道模型 id（"<channelId>::<model>"）混淆。 */
export const USER_MODEL_PREFIX = "um:";

export function isUserModelValue(value?: string | null) {
    return Boolean(value && value.startsWith(USER_MODEL_PREFIX));
}

export function userModelIdOf(value: string) {
    return value.slice(USER_MODEL_PREFIX.length);
}

type UserModelState = {
    groups: UserModelGroup[];
    loading: boolean;
    loaded: boolean;
    load: (force?: boolean) => Promise<void>;
};

export const useUserModelStore = create<UserModelState>((set, get) => ({
    groups: [],
    loading: false,
    loaded: false,
    load: async (force = false) => {
        if (get().loading) return;
        if (get().loaded && !force) return;
        set({ loading: true });
        try {
            const payload = (await fetch("/go-api/user-models", { cache: "no-store" }).then((res) => res.json())) as {
                code: number;
                data?: { groups?: UserModelGroup[] };
            };
            set({ groups: payload.code === 0 ? payload.data?.groups || [] : [], loaded: true });
        } catch {
            set({ groups: [], loaded: true });
        } finally {
            set({ loading: false });
        }
    },
}));

export function userModelsByCapability(groups: UserModelGroup[], capability?: string) {
    return groups
        .map((group) => ({
            label: group.name,
            options: group.models
                .filter((model) => !capability || model.capabilities.includes(capability))
                .map((model) => ({
                    value: `${USER_MODEL_PREFIX}${model.id}`,
                    // 标签带上点数，用户选之前就知道要花多少。
                    label: model.creditCost > 0 ? `${model.name} · ${formatUserModelCost(model)}` : model.name,
                })),
        }))
        .filter((group) => group.options.length > 0);
}

/** 点数展示文案：按次显示「N 点/次」，按秒显示「N 点/秒」。 */
function formatCreditValue(value: number) {
    return value.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}

export function formatUserModelCost(model?: Pick<UserModelItem, "creditCost" | "billingMode" | "priceTiers">) {
    if (!model) return "免费";
    const tierValues = Object.values(model.priceTiers || {}).filter((value) => typeof value === "number" && value > 0);
    const value = tierValues.length ? Math.min(...tierValues) : model.creditCost;
    if (value <= 0) return "免费";
    return model.billingMode === "per_second" ? `${formatCreditValue(value)} 点/秒${tierValues.length ? "起" : ""}` : `${formatCreditValue(value)} 点/次${tierValues.length ? "起" : ""}`;
}

/** MJ Fast 倍率：未配置/非法按默认 2.00，与后端一致。 */
export function userModelMjFastMultiplier(model?: Pick<UserModelItem, "mjFastMultiplier">) {
    const value = Number(model?.mjFastMultiplier);
    return Number.isFinite(value) && value >= 1 && value <= 10 ? value : 2;
}

/**
 * 预估一次生成消耗的点数：
 * - 每任务单价 × 独立任务数（图片张数）
 * - 按秒计费另外 × 每任务时长（缺省 1 秒）
 * 没有用户模型（渠道调试模式）或免费时返回 0。
 */
export function normalizeUserModelQuality(value?: string) {
    const text = (value || "").trim().toUpperCase();
    if (!text) return "";
    if (text === "2K" || text === "4K") return text;
    const size = text.toLowerCase().split("x").map(Number);
    const pixels = size.length === 2 && size.every((item) => Number.isFinite(item) && item > 0) ? Math.min(size[0], size[1]) : Number(text.replace(/P$/, ""));
    if (!Number.isFinite(pixels)) return "";
    if (pixels === 2160) return "4K";
    if (pixels === 1440) return "2K";
    if (pixels === 1080) return "1080p";
    if (pixels === 768) return "768p";
    if (pixels === 720) return "720p";
    if (pixels === 480) return "480p";
    return "";
}

/** 当前清晰度对应的单价；没有匹配档位时回落到默认档位或基础价。 */
export function normalizeImageResolution(value?: string) {
    const text = (value || "").trim().toUpperCase();
    if (text === "1K" || text === "2K" || text === "4K") return text;
    const size = text.toLowerCase().split("x").map(Number);
    if (size.length === 2 && size.every((item) => Number.isFinite(item) && item > 0)) {
        const preset = Object.entries(imageSizePresets).find(([, sizes]) => Object.values(sizes).includes(`${size[0]}x${size[1]}`));
        if (preset) return preset[0].toUpperCase();
    }
    const pixels = size.length === 2 && size.every((item) => Number.isFinite(item) && item > 0) ? Math.max(size[0], size[1]) : Number(text);
    if (!Number.isFinite(pixels)) return "";
    if (pixels >= 3072) return "4K";
    if (pixels >= 1536) return "2K";
    if (pixels >= 768) return "1K";
    return "";
}

export function normalizeImageQuality(value?: string) {
    const text = (value || "").trim().toLowerCase();
    if (["low", "medium", "high", "xhigh"].includes(text)) return text;
    if (text === "veryhigh" || text === "very_high") return "xhigh";
    if (text === "highest") return "max";
    if (text === "max") return "max";
    return "";
}

/** 当前图片清晰度 + 质量对应的单价。 */
export function userModelImageUnitPrice(model: UserModelItem | undefined, resolution?: string, quality?: string) {
    if (!model) return 0;
    const imageResolution = normalizeImageResolution(resolution);
    const imageQuality = normalizeImageQuality(quality);
    if (imageResolution && imageQuality) {
        const value = model.priceTiers?.[`${imageResolution}|${imageQuality}`];
        return typeof value === "number" ? value : model.creditCost;
    }
    // 协议没有质量字段（例如 Gemini imageSize）或质量无法识别时，后端会按该清晰度的所有质量档位取最高价；
    // 未配置的档位继承基础价，所以基础价也要参与比较。
    if (imageResolution) {
        const qualities = ["low", "medium", "high", "xhigh", "max"];
        const values = qualities.map((key) => model.priceTiers?.[`${imageResolution}|${key}`]).filter((value): value is number => typeof value === "number");
        const hasMissingTier = values.length < qualities.length;
        // 后端只让未配置的档位继承基础价；全部配置时不再把基础价作为额外候选。
        return hasMissingTier ? Math.max(model.creditCost, ...values) : Math.max(...values);
    }
    return model.creditCost;
}

/** 视频单价（含默认视频档）；其它能力不得调用此函数取默认价。 */
export function userModelUnitPrice(model: UserModelItem | undefined, quality?: string) {
    if (!model) return 0;
    const key = normalizeUserModelQuality(quality);
    if (key) {
        const value = model.priceTiers?.[key];
        return typeof value === "number" ? value : model.creditCost;
    }
    const fallback = normalizeUserModelQuality(model.defaultQuality);
    if (fallback && typeof model.priceTiers?.[fallback] === "number") return model.priceTiers[fallback];
    return model.creditCost;
}

/**
 * 图片计费参数归一化：OpenAI 复用请求的最终像素，Grok 复用协议默认值；
 * 其它协议保持原始参数（由后端按各自规则解析）。
 */
export function normalizeImagePricingParams(apiFormat: string | undefined, options: { resolution?: string; quality?: string; size?: string; forEdit?: boolean } = {}) {
    if (apiFormat === "midjourney") return { resolution: undefined, quality: undefined };
    if (apiFormat === "grok") return normalizeGrokImagePricing(options, Boolean(options.forEdit));
    if (apiFormat === "openai" && options.size !== undefined) {
        // 与真正 JSON / multipart 请求共用尺寸解析；Auto + 比例与自定义像素不能按选择器上的档位估价。
        let size: string | undefined;
        try { size = resolveRequestSize(options.size, options.resolution); } catch { /* 编辑中的非法尺寸仍由提交入口拒绝，不让预估导致页面崩溃。 */ }
        return { resolution: size, quality: options.quality };
    }
    return { resolution: options.resolution, quality: options.quality };
}

export type UserModelCostOptions = {
    capability?: "image" | "video" | "audio" | "text" | "file";
    count?: number;
    seconds?: number;
    quality?: string;
    resolution?: string;
    /** 图片最终比例或自定义像素；只供图片协议解析，不用于视频。 */
    size?: string;
    /** 图片请求实际使用的协议；OpenAI / Grok 需要按协议归一化档位。 */
    apiFormat?: string;
    /** Grok：本次是否携带参考图走 /images/edits（编辑默认 quality=medium）。 */
    forEdit?: boolean;
};

export function estimateUserModelCost(model?: UserModelItem, options?: UserModelCostOptions) {
    if (!model) return 0;
    const pricing = normalizeImagePricingParams(options?.apiFormat, {
        resolution: options?.resolution,
        size: options?.size,
        quality: options?.quality,
        forEdit: options?.forEdit,
    });
    const unitPrice = options?.capability === "image" ? userModelImageUnitPrice(model, pricing.resolution, pricing.quality)
        : options?.capability === "video" ? userModelUnitPrice(model, pricing.quality) : model.creditCost;
    if (unitPrice <= 0) return 0;
    // count 表示独立请求数；图片每个任务未传时长，按秒配置也须逐个累加一单位。
    const units = Math.max(1, Math.round(options?.count || 1)) * (model.billingMode === "per_second" ? Math.max(1, Math.round(options?.seconds || 1)) : 1);
    return Math.round(unitPrice * units * 100) / 100;
}

export function findUserModel(groups: UserModelGroup[], value?: string | null) {
    if (!isUserModelValue(value)) return undefined;
    const id = userModelIdOf(value!);
    for (const group of groups) {
        const model = group.models.find((item) => item.id === id);
        if (model) return model;
    }
    return undefined;
}

/** 拉取某个用户模型可用的渠道模型（已按重试顺序排好）。 */
export async function resolveUserModelCandidates(userModelId: string, options?: { throwOnError?: boolean; signal?: AbortSignal; capability?: string }): Promise<ResolvedCandidate[]> {
    try {
        const query = options?.capability ? `?capability=${encodeURIComponent(options.capability)}` : "";
        const response = await fetch(`/go-api/user-models/${encodeURIComponent(userModelId)}/candidates${query}`, { cache: "no-store", signal: options?.signal });
        const payload = (await response.json()) as {
            code: number;
            data?: { candidates?: ResolvedCandidate[] };
        };
        if (!response.ok || payload.code !== 0) throw new Error("候选渠道查询失败");
        options?.signal?.throwIfAborted();
        const candidates = payload.data?.candidates || [];
        const pricing = candidates[0]?.pricing;
        if (pricing) useUserModelStore.setState((state) => ({
            groups: state.groups.map((group) => ({ ...group, models: group.models.map((item) => item.id === userModelId ? { ...item, ...pricing } : item) })),
        }));
        return options?.capability ? candidates.filter((candidate) => !candidate.capabilities || candidate.capabilities.includes(options.capability!)) : candidates;
    } catch (error) {
        if (options?.signal?.aborted || options?.throwOnError) throw error;
        return [];
    }
}

"use client";

import { create } from "zustand";

export type UserModelItem = {
    id: string;
    name: string;
    capabilities: string[];
    creditCost: number;
    billingMode: "per_call" | "per_second";
    groupId: string;
    groupName: string;
};

export type UserModelGroup = {
    id: string;
    name: string;
    models: UserModelItem[];
};

export type ResolvedCandidate = { channelId: string; modelId: string; modelName: string; apiFormat?: string };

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

export function formatUserModelCost(model?: Pick<UserModelItem, "creditCost" | "billingMode">) {
    if (!model || model.creditCost <= 0) return "免费";
    return model.billingMode === "per_second" ? `${formatCreditValue(model.creditCost)} 点/秒` : `${formatCreditValue(model.creditCost)} 点/次`;
}

/**
 * 预估一次生成消耗的点数：
 * - 按次计费 × 数量（图片张数）
 * - 按秒计费 × 时长（视频秒数）
 * 没有用户模型（渠道调试模式）或免费时返回 0。
 */
export function estimateUserModelCost(model?: UserModelItem, options?: { count?: number; seconds?: number }) {
    if (!model || model.creditCost <= 0) return 0;
    const units = model.billingMode === "per_second" ? Math.max(1, Math.round(options?.seconds || 1)) : Math.max(1, Math.round(options?.count || 1));
    return Math.round(model.creditCost * units * 100) / 100;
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
export async function resolveUserModelCandidates(userModelId: string): Promise<ResolvedCandidate[]> {
    try {
        const payload = (await fetch(`/go-api/user-models/${encodeURIComponent(userModelId)}/candidates`, { cache: "no-store" }).then((res) => res.json())) as {
            code: number;
            data?: { candidates?: ResolvedCandidate[] };
        };
        return payload.code === 0 ? payload.data?.candidates || [] : [];
    } catch {
        return [];
    }
}

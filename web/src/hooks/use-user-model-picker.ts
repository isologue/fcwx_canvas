"use client";

import { useCallback, useEffect, useMemo } from "react";

import { findUserModel, formatUserModelCost, isUserModelValue, resolveUserModelCandidates, useUserModelStore, userModelIdOf, userModelsByCapability } from "@/stores/use-user-model-store";
import type { ModelCapability } from "@/stores/use-config-store";

/** 模型选择器用的用户模型分组（带点数标签），进入页面时自动拉一次。 */
export function useUserModelPicker(capability: ModelCapability) {
    const groups = useUserModelStore((state) => state.groups);
    const loaded = useUserModelStore((state) => state.loaded);
    useEffect(() => {
        void useUserModelStore.getState().load();
    }, []);

    const options = useMemo(() => userModelsByCapability(groups, capability), [groups, capability]);
    // 扁平的用户模型列表，用来按 id 反查定价信息。
    const items = useMemo(() => groups.flatMap((group) => group.models.filter((model) => model.capabilities.includes(capability))), [groups, capability]);
    const labelOf = useCallback(
        (value: string) => {
            const userModel = findUserModel(groups, value);
            if (!userModel) return value;
            return userModel.creditCost > 0 ? `${userModel.name} · ${formatUserModelCost(userModel)}` : userModel.name;
        },
        [groups],
    );

    return { groups: options, labelOf, items, loaded };
}

/** 只要一个能用的渠道模型：用户模型取第一个候选，其余原样返回。 */
export async function resolveFirstConcreteModel(model: string): Promise<string> {
    if (!isUserModelValue(model)) return model;
    const candidates = await resolveUserModelCandidates(userModelIdOf(model));
    return candidates[0]?.modelId || model;
}

/**
 * 把配置里的模型值展开成「按顺序尝试的渠道模型」：
 * 用户模型 → 候选列表；普通渠道模型 → 它自己。
 */
export async function resolveGenerationModels(model: string, capability?: ModelCapability): Promise<string[]> {
    if (!isUserModelValue(model)) return [model];
    const candidates = await resolveUserModelCandidates(userModelIdOf(model), { capability });
    return candidates.length ? candidates.map((item) => item.modelId) : [];
}

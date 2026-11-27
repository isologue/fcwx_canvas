"use client";

import { useEffect, useState } from "react";

import { useConfigStore, type ModelChannel } from "@/stores/use-config-store";
import { isUserModelValue, resolveUserModelCandidates, userModelIdOf } from "@/stores/use-user-model-store";

/*
 * 用户模型（um:）本身没有协议信息，协议在它绑定的候选渠道模型上。
 * 生成面板要按协议显示不同参数（MiniMax 的 768p/2K/4K、工作流，SD/OpenAI 的 480p/720p/1080p），
 * 所以选中用户模型时先解析一次候选，缓存「协议 + 是否支持工作流」。
 */
export type ModelProtocol = {
    apiFormat?: string;
    supportsWorkflowId: boolean;
    /** 候选里混了不同协议（后台已禁止新配置，这里兼容历史数据）。 */
    mixed: boolean;
};

const EMPTY: ModelProtocol = { supportsWorkflowId: false, mixed: false };
const cache = new Map<string, ModelProtocol>();
const inflight = new Map<string, Promise<ModelProtocol>>();

function protocolFromChannel(channel?: ModelChannel): ModelProtocol {
    if (!channel) return EMPTY;
    return { apiFormat: channel.apiFormat, supportsWorkflowId: Boolean(channel.supportsWorkflowId) || channel.apiFormat === "minimax", mixed: false };
}

/** 直接从当前配置里的渠道信息推断协议（渠道模型可以立刻得到结果）。 */
export function readModelProtocol(model: string | undefined, channels: ModelChannel[]): ModelProtocol {
    if (!model) return EMPTY;
    if (isUserModelValue(model)) return cache.get(userModelIdOf(model)) || EMPTY;
    const channel = channels.find((item) => model.startsWith(`${item.id}::`));
    return protocolFromChannel(channel);
}

/** 解析用户模型候选协议；结果会缓存，重复选中不会重复请求。 */
export function loadUserModelProtocol(userModelId: string): Promise<ModelProtocol> {
    const cached = cache.get(userModelId);
    if (cached) return Promise.resolve(cached);
    const running = inflight.get(userModelId);
    if (running) return running;
    const task = resolveUserModelCandidates(userModelId)
        .then((candidates) => {
            const formats = Array.from(new Set(candidates.map((item) => item.apiFormat || "openai").filter(Boolean)));
            const protocol: ModelProtocol = formats.length
                ? { apiFormat: formats[0], supportsWorkflowId: formats[0] === "minimax", mixed: formats.length > 1 }
                : EMPTY;
            cache.set(userModelId, protocol);
            return protocol;
        })
        .catch(() => EMPTY)
        .finally(() => inflight.delete(userModelId));
    inflight.set(userModelId, task);
    return task;
}

/** 组件里用：模型变化时自动解析用户模型协议，渠道模型直接给出。 */
export function useModelProtocol(model: string | undefined): ModelProtocol {
    const channels = useConfigStore((state) => state.config.channels);
    const [protocol, setProtocol] = useState<ModelProtocol>(() => readModelProtocol(model, channels));

    useEffect(() => {
        let cancelled = false;
        const direct = readModelProtocol(model, channels);
        setProtocol(direct);
        if (model && isUserModelValue(model) && !cache.has(userModelIdOf(model))) {
            void loadUserModelProtocol(userModelIdOf(model)).then((next) => {
                if (!cancelled) setProtocol(next);
            });
        }
        return () => {
            cancelled = true;
        };
    }, [model, channels]);

    return protocol;
}

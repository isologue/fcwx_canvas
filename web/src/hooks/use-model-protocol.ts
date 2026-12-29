"use client";

import { useEffect, useState } from "react";

import { decodeChannelModel, modelOptionName, useConfigStore, type ModelChannel } from "@/stores/use-config-store";
import { fetchChannelCatalog } from "@/services/api/channel-catalog";
import { findUserModel, isUserModelValue, resolveUserModelCandidates, userModelIdOf, useUserModelStore, type ResolvedCandidate } from "@/stores/use-user-model-store";

/*
 * 用户模型（um:）本身没有协议信息，协议在它绑定的候选渠道模型上。
 * 生成面板要按协议显示不同参数（MiniMax 的 768p/2K/4K、工作流，SD/OpenAI 的 480p/720p/1080p），
 * 所以选中用户模型时先解析一次候选，缓存「协议 + 是否支持工作流」。
 */
export type ModelProtocol = {
    pricingVersion?: string;
    status?: "loading" | "error" | "empty" | "ready";
    apiFormat?: string;
    modelName?: string;
    supportsWorkflowId: boolean;
    /** 候选里混了不同协议（后台已禁止新配置，这里兼容历史数据）。 */
    mixed: boolean;
};

const EMPTY: ModelProtocol = { status: "loading", supportsWorkflowId: false, mixed: false };
const cache = new Map<string, ModelProtocol>();
const inflight = new Map<string, Promise<ModelProtocol>>();
const listeners = new Set<() => void>();

export function updateUserModelProtocol(userModelId: string, candidates: ResolvedCandidate[], capability?: string): ModelProtocol {
    const from = (items: ResolvedCandidate[]): ModelProtocol => {
        const formats = Array.from(new Set(items.map((item) => item.apiFormat || "openai")));
        return formats.length ? { status: "ready", apiFormat: formats[0], modelName: items[0]?.modelName, supportsWorkflowId: formats[0] === "minimax", mixed: formats.length > 1 } : { ...EMPTY, status: "empty" };
    };
    const protocol = from(candidates);
    cache.set(userModelId, protocol);
    if (capability) cache.set(`${userModelId}:${capability}`, protocol);
    else for (const kind of ["image", "video", "audio", "text", "file"]) cache.set(`${userModelId}:${kind}`, from(candidates.filter((candidate) => !candidate.capabilities || candidate.capabilities.includes(kind))));
    listeners.forEach((listener) => listener());
    return protocol;
}

/** 所有图片提交入口共用：先更新预估，只有点击时已确认的协议仍有效才可提交。 */
export function assertImagePricingProtocol(userModelId: string, snapshot: ModelProtocol, candidates: ResolvedCandidate[]): string | undefined {
    const resolved = updateUserModelProtocol(userModelId, candidates, "image");
    if (!resolved.apiFormat) throw new Error("这个模型暂时没有可用渠道，请联系管理员");
    if (resolved.mixed) throw new Error(modelProtocolPendingText(resolved));
    if (!snapshot.apiFormat || snapshot.mixed || snapshot.apiFormat !== resolved.apiFormat) {
        throw new Error("图片计价协议已更新，请确认更新后的预估后再次生成或重试，本次未提交任务");
    }
    return assertModelPricingVersion(snapshot, candidates);
}

export function assertModelPricingVersion(snapshot: Pick<ModelProtocol, "pricingVersion">, candidates: ResolvedCandidate[]): string | undefined {
    if (!candidates.length) throw new Error("这个模型暂时没有可用渠道，请联系管理员");
    const version = candidates[0]?.pricing?.pricingVersion;
    if (version && snapshot.pricingVersion !== version) {
        throw new Error("模型价格已变化，请确认更新后的预估后再次生成或重试，本次未提交任务");
    }
    return version;
}

/** 冻结点击报价，候选回读只更新下一次预估，不能替本次点击接受新价。 */
export async function resolvePricedGenerationModels(config: import("@/stores/use-config-store").AiConfig, capability: string, snapshot: Pick<ModelProtocol, "pricingVersion">, signal?: AbortSignal): Promise<string[]> {
    if (!isUserModelValue(config.model)) return [config.model];
    const candidates = await resolveUserModelCandidates(userModelIdOf(config.model), { capability, signal, throwOnError: true });
    config.pricingVersion = assertModelPricingVersion(snapshot, candidates);
    config.channels = await synchronizeImageCandidateChannels(config.channels, candidates, signal);
    return candidates.map((candidate) => candidate.modelId);
}

/** 候选决定预估，渠道决定请求构造；两者必须匹配，不能只更新协议缓存。 */
export async function synchronizeImageCandidateChannels(channels: ModelChannel[], candidates: ResolvedCandidate[], signal?: AbortSignal): Promise<ModelChannel[]> {
    signal?.throwIfAborted();
    const matches = (catalog: ModelChannel[]) => candidates.every((candidate) => {
        const decoded = decodeChannelModel(candidate.modelId);
        return catalog.some((channel) => channel.id === decoded?.channelId
            && channel.apiFormat === (candidate.apiFormat || "openai")
            && channel.models.some((model) => model.name === decoded.model));
    });
    if (matches(channels)) return channels;
    const updated = await fetchChannelCatalog(signal);
    signal?.throwIfAborted();
    if (!matches(updated)) throw new Error("渠道协议与候选信息不一致，请重新确认，本次未提交任务");
    useConfigStore.getState().replaceChannels(updated);
    return updated;
}

function protocolFromChannel(channel?: ModelChannel): ModelProtocol {
    if (!channel) return EMPTY;
    return { apiFormat: channel.apiFormat, supportsWorkflowId: Boolean(channel.supportsWorkflowId) || channel.apiFormat === "minimax", mixed: false };
}

/** 直接从当前配置里的渠道信息推断协议（渠道模型可以立刻得到结果）。 */
export function readModelProtocol(model: string | undefined, channels: ModelChannel[], capability?: string): ModelProtocol {
    if (!model) return EMPTY;
    if (isUserModelValue(model)) return { ...(cache.get(capability ? `${userModelIdOf(model)}:${capability}` : userModelIdOf(model)) || cache.get(userModelIdOf(model)) || EMPTY), pricingVersion: findUserModel(useUserModelStore.getState().groups, model)?.pricingVersion };
    const channel = channels.find((item) => model.startsWith(`${item.id}::`))
        || channels.find((item) => item.models.some((entry) => entry.name === model));
    return { ...protocolFromChannel(channel), modelName: modelOptionName(model) };
}

/** 只复用成功结果和在途查询；失败或无候选时，重新选择会再次查询。 */
export function loadUserModelProtocol(userModelId: string, capability?: string): Promise<ModelProtocol> {
    const key = capability ? `${userModelId}:${capability}` : userModelId;
    const cached = cache.get(key);
    if (cached?.status === "ready") return Promise.resolve(cached);
    const running = inflight.get(key);
    if (running) return running;
    const task = resolveUserModelCandidates(userModelId, { throwOnError: true, capability })
        .then((candidates) => updateUserModelProtocol(userModelId, candidates, capability))
        .catch((): ModelProtocol => {
            const failed: ModelProtocol = { ...EMPTY, status: "error" };
            cache.set(key, failed);
            listeners.forEach((listener) => listener());
            return failed;
        })
        .finally(() => inflight.delete(key));
    inflight.set(key, task);
    cache.set(key, EMPTY);
    listeners.forEach((listener) => listener());
    return task;
}

/** 组件里用：模型变化时自动解析用户模型协议，渠道模型直接给出。 */
export function useModelProtocol(model: string | undefined, capability?: string): ModelProtocol {
    const channels = useConfigStore((state) => state.config.channels);
    useUserModelStore((state) => state.groups);
    const [, refresh] = useState(0);

    useEffect(() => {
        const onChange = () => refresh((value) => value + 1);
        listeners.add(onChange);
        if (model && isUserModelValue(model)) {
            void loadUserModelProtocol(userModelIdOf(model), capability);
        }
        return () => { listeners.delete(onChange); };
    }, [model, channels, capability]);

    // 模型切换的首帧也只能使用当前模型的协议，不能等 effect 再清除上一模型。
    return readModelProtocol(model, channels, capability);
}

/** 未就绪时区分等待与失败；切换模型后重新选择即可重试，不自动建任务。 */
export function modelProtocolPendingText(protocol: ModelProtocol): string {
    if (protocol.mixed) return "候选协议不一致，请联系管理员";
    if (protocol.status === "error") return "协议加载失败，点击重试";
    if (protocol.status === "empty") return "暂无可用渠道，点击重试";
    return "计算中";
}

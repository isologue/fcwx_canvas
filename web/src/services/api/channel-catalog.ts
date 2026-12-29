import type { ModelChannel } from "@/stores/use-config-store";

/** 只读取渠道，不覆盖用户正在编辑的生成参数和模型选择。 */
export async function fetchChannelCatalog(signal?: AbortSignal): Promise<ModelChannel[]> {
    const response = await fetch("/api/shared-config", { cache: "no-store", signal });
    const payload = await response.json() as { code: number; data?: { config?: { channels?: ModelChannel[] } } };
    signal?.throwIfAborted();
    const channels = payload.data?.config?.channels;
    if (!response.ok || payload.code !== 0 || !Array.isArray(channels)) throw new Error("渠道配置同步失败，请重试，本次未提交任务");
    return channels;
}

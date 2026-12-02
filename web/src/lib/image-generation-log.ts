import { nanoid } from "nanoid";

import { prepareAiLogValue } from "@/lib/ai-log-value";
import type { AiConfig } from "@/stores/use-config-store";
import type { ReferenceImage } from "@/types/image";
import type { GeneratedImage, GenerationLog, GenerationLogConfig, ImageGenerationLogItem } from "@/types/image-generation";

// 仅压缩诊断字段，图片本身和恢复轮询所需的任务参数保持原样。
export function compactImageLogTraces(log: GenerationLog): GenerationLog {
    return {
        ...log,
        items: (log.items || []).map((item) => {
            // base64 图片体积太大，不能落本地记录；转存成功后会用站内地址覆盖。
            const image = item.image && item.image.dataUrl.startsWith("data:") && !item.image.storageKey ? { ...item.image, dataUrl: "" } : item.image;
            return {
                ...item,
                image,
                requestParams: prepareAiLogValue(item.requestParams),
                responseResult: prepareAiLogValue(item.responseResult),
                task: item.task ? { ...item.task, requestParams: prepareAiLogValue(item.task.requestParams), createResponse: prepareAiLogValue(item.task.createResponse) } : undefined,
            };
        }),
    };
}

export const PAGE_SWITCH_PAUSE_NOTICE = "页面已切换，返回后自动继续";

export function canPollImageItem(item: ImageGenerationLogItem) {
    return Boolean(item.task && ["waiting", "creating"].includes(item.status) && !item.image && (!item.error || item.error === PAGE_SWITCH_PAUSE_NOTICE));
}

export function normalizeImageLogItem(item: ImageGenerationLogItem): ImageGenerationLogItem {
    if (item.image) return { ...item, status: "success", task: undefined, progress: 100, error: undefined };
    if (item.status === "failed") return { ...item, task: undefined };
    if (item.status === "success") return { ...item, status: "failed", task: undefined, error: "图片任务已完成，但图片结果未保存，请重新生成" };
    if (item.error) {
        // 兼容旧记录：切页暂停曾经写进 error，保留任务用于续轮询。
        if (item.error === PAGE_SWITCH_PAUSE_NOTICE && item.task) return { ...item, status: "waiting", error: undefined, notice: PAGE_SWITCH_PAUSE_NOTICE };
        return { ...item, status: "failed", task: undefined };
    }
    if (!canPollImageItem(item)) return { ...item, status: "failed", task: undefined, error: "生成已中断，未保存可恢复的任务或图片，请重新生成" };
    return item;
}

export function finalizeImageLog(log: GenerationLog): GenerationLog {
    const items = log.items || [];
    const images = items.map((item) => item.image).filter((image): image is GeneratedImage => Boolean(image));
    // 视频 / 文件 / 音频结果也存在同一条记录里，状态统计要一起算。
    const media = [...(log.videos || []), ...(log.files || []), ...(log.audios || [])];
    const successCount = items.filter((item) => item.status === "success").length + media.filter((item) => item.status === "success").length;
    const failCount = items.filter((item) => item.status === "failed").length + media.filter((item) => item.status === "failed").length;
    const pending = items.some((item) => !["success", "failed"].includes(item.status)) || media.some((item) => item.status === "pending");
    return {
        ...log,
        items,
        images,
        thumbnails: images.map((image) => image.dataUrl).filter(Boolean),
        successCount,
        failCount,
        imageCount: items.length || log.imageCount,
        status: pending ? "生成中" : successCount ? "成功" : "失败",
        durationMs: Math.max(log.durationMs || 0, ...items.map((item) => (item.waitingDurationMs || 0) + (item.renderDurationMs || 0)), 0),
    };
}

export type ImageLogResource = {
    storageKey: string;
    deleted: boolean;
    hasFile: boolean;
    bytes: number;
    mimeType: string;
    metadata: { logId?: string; itemId?: string; imageId?: string; taskCreatedAt?: number; width?: number; height?: number };
};

export function restoreImageLogResources(logs: GenerationLog[], resources: ImageLogResource[]) {
    const byKey = new Map(resources.map((resource) => [resource.storageKey, resource]));
    const byItem = new Map<string, ImageLogResource>();
    // 资源按新到旧排列，关联时包含本次任务起始时间，避免重试误用上次结果。
    for (const resource of resources) {
        const { logId, itemId, taskCreatedAt } = resource.metadata;
        const key = JSON.stringify([logId, itemId, taskCreatedAt]);
        if (logId && itemId && !byItem.has(key)) byItem.set(key, resource);
    }
    return logs.map((log) => {
        const items: ImageGenerationLogItem[] = log.items?.length ? log.items : (log.images || []).map((image) => ({ id: image.id, status: "success" as const, image }));
        return finalizeImageLog({ ...log, items: items.map((item) => {
            let image = item.image;
            const resource = image?.storageKey ? byKey.get(image.storageKey) : byItem.get(JSON.stringify([log.id, item.id, item.taskCreatedAt]));
            if (!image && resource && item.status !== "failed") image = {
                id: resource.metadata.imageId || item.id, dataUrl: "", storageKey: resource.storageKey,
                width: Number(resource.metadata.width || 0), height: Number(resource.metadata.height || 0),
                bytes: resource.bytes, mimeType: resource.mimeType, durationMs: 0,
            };
            if (image?.storageKey) image = { ...image, resourceDeleted: !resource || resource.deleted || !resource.hasFile, dataUrl: "" };
            return normalizeImageLogItem({ ...item, image });
        }) });
    });
}

// 图片创作页与快速创作页共用同一份日志结构，保证历史记录互通。
export function buildImageGenerationLog({
    prompt,
    model,
    config,
    references,
    durationMs,
    successCount,
    failCount,
    status,
    images,
    items = [],
    agentTaskId,
}: {
    prompt: string;
    model: string;
    config: AiConfig;
    references: ReferenceImage[];
    durationMs: number;
    successCount: number;
    failCount: number;
    status: GenerationLog["status"];
    images: GeneratedImage[];
    items?: ImageGenerationLogItem[];
    agentTaskId?: string;
}): GenerationLog {
    const logConfig: GenerationLogConfig = {
        model: config.model,
        imageModel: config.imageModel,
        quality: config.quality,
        resolution: config.resolution,
        size: config.size,
        count: config.count,
    };
    return {
        id: nanoid(),
        createdAt: Date.now(),
        title: prompt.slice(0, 12) || "未命名",
        prompt,
        time: new Date().toLocaleString("zh-CN", { hour12: false }),
        model,
        config: logConfig,
        references,
        durationMs,
        successCount,
        failCount,
        imageCount: Number(logConfig.count) || successCount,
        size: logConfig.size,
        quality: logConfig.quality,
        resolution: logConfig.resolution,
        status,
        items,
        images,
        thumbnails: images.map((image) => image.dataUrl).filter(Boolean),
        agentTaskId,
    };
}

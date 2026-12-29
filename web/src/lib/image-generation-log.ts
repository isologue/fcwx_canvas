import { nanoid } from "nanoid";

import { prepareAiLogValue } from "@/lib/ai-log-value";
import { generationJobItemUrl, type GenerationJobItem } from "@/services/api/generation-jobs";
import type { AiConfig } from "@/stores/use-config-store";
import type { ReferenceImage } from "@/types/image";
import type { GeneratedImage, GenerationLog, GenerationLogConfig, ImageGenerationLogItem, ItemRequestMeta } from "@/types/image-generation";

/** 历史只保存恢复所需参数，不能携带运行配置中的凭据或其它草稿报价。 */
export function imageLogConfig(config: GenerationLogConfig): GenerationLogConfig {
    return { model: config.model, imageModel: config.imageModel, quality: config.quality, resolution: config.resolution, size: config.size, count: config.count };
}

// 压缩诊断字段并限制历史配置，图片本身和恢复轮询所需的任务参数保持原样。
export function compactImageLogTraces(log: GenerationLog): GenerationLog {
    return {
        ...log,
        config: imageLogConfig(log.config),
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

/** Midjourney II / 原生一次提交固定 1 个任务（单次出图是一组候选图）；其它协议（含 Grok）按用户设置的数量逐任务生成。 */
export function effectiveImageCount(apiFormat: string | undefined, count: number) {
    return apiFormat === "midjourney_ii" || apiFormat === "midjourney_native" ? 1 : count;
}

/** 后端任务产物已经转存到本站存储，直接转成展示用的 GeneratedImage。 */
export function generatedImageFromJobItem(item: GenerationJobItem, durationMs: number): GeneratedImage {
    return {
        id: item.storageKey,
        dataUrl: generationJobItemUrl(item),
        storageKey: item.storageKey,
        durationMs,
        width: item.width || 0,
        height: item.height || 0,
        bytes: item.bytes,
        mimeType: item.mimeType,
    };
}

/**
 * 图片任务成功时除主图外，其余候选图要追加为独立结果条目。
 * 追加前按 storageKey 去重：刷新恢复 / 重试可能对同一任务重复落地，不能出现重复结果。
 */
export function imageJobExtraItems(existingItems: ImageGenerationLogItem[], itemId: string, jobItems: GenerationJobItem[], durationMs: number, requestMeta?: ItemRequestMeta): ImageGenerationLogItem[] {
    const seen = new Set(existingItems.filter((item) => item.id !== itemId).map((item) => item.image?.storageKey).filter((key): key is string => Boolean(key)));
    const extras: ImageGenerationLogItem[] = [];
    for (const item of jobItems.slice(1)) {
        if (seen.has(item.storageKey)) continue;
        seen.add(item.storageKey);
        extras.push({ id: nanoid(), status: "success", image: generatedImageFromJobItem(item, durationMs), requestMeta });
    }
    return extras;
}

export function canPollImageItem(item: ImageGenerationLogItem) {
    return Boolean((item.jobId || item.task) && ["waiting", "creating"].includes(item.status) && !item.image && (!item.error || item.error === PAGE_SWITCH_PAUSE_NOTICE));
}

/**
 * 本地等待被中断（AbortController）时怎么处理后端任务：
 * - 用户主动停止（点停止 / 取消单条）：已提交的话取消服务端任务，条目落失败；
 * - 切页面 / 组件卸载导致的中断：任务仍在服务端跑，保留 jobId 标成等待，回来续查。
 */
export function planInterruptedImageItem(input: { explicitStop: boolean; itemCanceled: boolean; hasJobId: boolean; postStarted?: boolean }) {
    const stopping = input.explicitStop || input.itemCanceled;
    if (input.hasJobId) {
        if (stopping) {
            return { cancelBackend: true, status: "failed" as const, error: "已取消生成", notice: undefined };
        }
        return { cancelBackend: false, status: "waiting" as const, error: undefined, notice: PAGE_SWITCH_PAUSE_NOTICE };
    }
    if (input.postStarted) {
        // POST 已经发出但还没拿到 jobId：中断不等于未创建，保留 creating + submitId 交给恢复核对；
        // 主动停止额外记录 cancelPending，查到原任务后立即补取消。
        if (stopping) {
            return { cancelBackend: false, status: "creating" as const, error: undefined, notice: "取消待确认：正在按提交标识核对原任务…", cancelPending: true };
        }
        return { cancelBackend: false, status: "creating" as const, error: undefined, notice: "提交结果待确认，回来继续核对…", cancelPending: false };
    }
    if (stopping) {
        return { cancelBackend: false, status: "failed" as const, error: "已取消生成", notice: undefined };
    }
    if (input.hasJobId) {
        return { cancelBackend: false, status: "waiting" as const, error: undefined, notice: PAGE_SWITCH_PAUSE_NOTICE };
    }
    return { cancelBackend: false, status: "failed" as const, error: "生成已中断，请重试", notice: undefined };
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
    const logConfig = imageLogConfig(config);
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

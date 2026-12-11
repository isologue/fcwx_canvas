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
    return Boolean((item.jobId || item.task) && ["waiting", "creating"].includes(item.status) && !item.image && (!item.error || item.error === PAGE_SWITCH_PAUSE_NOTICE));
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

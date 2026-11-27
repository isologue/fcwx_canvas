import type { AiConfig } from "@/stores/use-config-store";
import type { ImageGenerationTask } from "@/services/api/image";
import type { ReferenceImage } from "@/types/image";

export type GeneratedImage = {
    id: string;
    dataUrl: string;
    storageKey?: string;
    durationMs: number;
    width: number;
    height: number;
    bytes: number;
    mimeType?: string;
    resourceDeleted?: boolean;
};

export type GenerationResult = {
    id: string;
    logId?: string;
    itemId?: string;
    status: "pending" | "success" | "failed";
    phase?: "creating" | "waiting" | "rendering";
    progress?: number;
    taskCreatedAt?: number;
    resultReceivedAt?: number;
    waitingDurationMs?: number;
    renderDurationMs?: number;
    image?: GeneratedImage;
    error?: string;
};

/** 单条结果生成时实际使用的参数；同一会话多次生成参数可能不同，所以按条记录。 */
export type ItemRequestMeta = {
    model?: string;
    quality?: string;
    resolution?: string;
    size?: string;
    seconds?: string;
    kind?: string;
};

export type ImageGenerationLogItem = {
    id: string;
    status: "creating" | "waiting" | "rendering" | "success" | "failed";
    requestMeta?: ItemRequestMeta;
    task?: ImageGenerationTask;
    progress?: number;
    taskCreatedAt?: number;
    resultReceivedAt?: number;
    waitingDurationMs?: number;
    renderDurationMs?: number;
    image?: GeneratedImage;
    error?: string;
    /** 转存失败原因：只进调用日志，不打扰用户。 */
    importError?: string;
    requestParams?: unknown;
    responseResult?: unknown;
};

/** 视频 / 文件 / 音频这类非图片结果，和图片 item 一起存进同一条会话记录。 */
export type LogMediaResult = {
    id: string;
    status: "pending" | "success" | "failed";
    url?: string;
    name?: string;
    error?: string;
    meta?: ItemRequestMeta;
};

export type GenerationLog = {
    id: string;
    createdAt: number;
    title: string;
    prompt: string;
    time: string;
    model: string;
    config: GenerationLogConfig;
    references: ReferenceImage[];
    durationMs: number;
    successCount: number;
    failCount: number;
    imageCount: number;
    size: string;
    quality: string;
    resolution: string;
    status: "生成中" | "成功" | "失败";
    items: ImageGenerationLogItem[];
    images: GeneratedImage[];
    thumbnails: string[];
    /** 视频 / 文件 / 音频结果，和图片 items 一起存进同一条记录。 */
    videos?: LogMediaResult[];
    files?: LogMediaResult[];
    audios?: LogMediaResult[];
    agentTaskId?: string;
};

export type GenerationLogConfig = Pick<AiConfig, "model" | "imageModel" | "quality" | "resolution" | "size" | "count">;


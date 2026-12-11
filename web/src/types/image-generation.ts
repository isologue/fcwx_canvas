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
    /** 本次生成固定的用户模型 ID，避免并发发送时互相覆盖。 */
    userModelId?: string;
    quality?: string;
    resolution?: string;
    size?: string;
    seconds?: string;
    kind?: string;
    /** 这次生成是否走了用户自己的 MOAI 余额（BYOK）。 */
    byok?: boolean;
};

export type ImageGenerationLogItem = {
    id: string;
    status: "creating" | "waiting" | "rendering" | "success" | "failed";
    requestMeta?: ItemRequestMeta;
    /** 后端生成任务 ID：服务端持有任务，刷新/切页后按它继续读取结果。 */
    jobId?: string;
    /** 旧链路的图片异步任务，历史记录里仍可能保留。 */
    task?: ImageGenerationTask;
    progress?: number;
    /** 旧链路同步请求没有 task，切页后台完成期间保留生成中状态。 */
    syncPending?: boolean;
    taskCreatedAt?: number;
    resultReceivedAt?: number;
    waitingDurationMs?: number;
    renderDurationMs?: number;
    image?: GeneratedImage;
    error?: string;
    /** 非错误的暂停提示，例如切页后等待恢复。 */
    notice?: string;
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
    /** 站内存储 key（文件转存成功后填）。 */
    storageKey?: string;
    /** 文件任务的素材包地址与站内 key。 */
    zipUrl?: string;
    zipStorageKey?: string;
    /** 实际调用到的渠道模型（`channelId::modelName`），旧链路续轮询时用。 */
    resolvedModel?: string;
    /** 后端生成任务 ID：刷新/切页后按它继续等待结果。 */
    jobId?: string;
    /** 旧链路未完成的上游任务，历史记录里仍可能保留。 */
    task?: unknown;
    progress?: number;
    phase?: string;
    /** 开始等待上游的时间，用于展示已等待耗时。 */
    taskCreatedAt?: number;
    /** 上游结果已拿到、正在本地转存的时间。 */
    resultReceivedAt?: number;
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


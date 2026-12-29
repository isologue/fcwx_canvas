import type { AiConfig } from "@/stores/use-config-store";
import type { ImageGenerationTask } from "@/services/api/image";
import type { GenerationJobMidjourneyActions } from "@/services/api/generation-jobs";
import type { MidjourneyQuoteConfirmation } from "@/services/api/midjourney-estimate";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import type { EditableFileKind } from "@/types/file-generation";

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
    platformCharged?: boolean;
    /** Midjourney 结果：真正生效的是最终提示词里的 --ar / --hd / --v / --q，而不是通用清晰度/尺寸偏好。 */
    midjourney?: boolean;
		/** Midjourney 本次实际提交的最终提示词（含系统提示词），用于结果下方展示真实参数；旧记录没有该字段时回退日志 prompt。 */
		prompt?: string;
		/** Midjourney 原生协议本次速度：relax / fast；旧记录没有时按 relax。 */
		midjourneyMode?: "relax" | "fast";
		/** 本次提交的幂等键：失败/不确定时重试复用，旧记录没有。 */
		submitId?: string;
		/** 文件任务的上游 clientTaskId：同一 submitId 重试必须沿用，否则会被指纹判成不同请求。 */
		clientTaskId?: string;
};

/** Midjourney II 动作来源：失败重试按原动作重新提交，不依赖当前会话提示词。 */
export type MidjourneyActionSource = {
    taskId: string;
    customId: string;
    label: string;
};

export type ImageGenerationLogItem = {
    midjourneyQuote?: MidjourneyQuoteConfirmation;
    id: string;
    status: "creating" | "waiting" | "rendering" | "success" | "failed";
    /** 持久化的提交阶段：preparing=尚未真正发出 POST；submitting=可能已发出，刷新后必须按 submitId 核对。 */
    submissionPhase?: "preparing" | "submitting";
    requestMeta?: ItemRequestMeta;
    /** 同一会话可追加多次生成。重试沿用本条输入，模型与档位另按本次选择计算。 */
    retryContext?: { prompt: string; references: ReferenceImage[] } & (
        | { kind: "image"; mask?: never }
        | { kind: "mask"; mask: ReferenceImage }
    );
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
      /** 提交结果待确认期间用户点了取消：保留取消待确认状态，查到 jobId 后立即补取消。 */
      cancelPending?: boolean;
    /** 转存失败原因：只进调用日志，不打扰用户。 */
    importError?: string;
    requestParams?: unknown;
    responseResult?: unknown;
    /** Midjourney II：上游任务号与 U/V 动作按钮，用于继续放大、变体。 */
    mj?: GenerationJobMidjourneyActions;
    /** Midjourney 一次任务出多张图时，当前图在分组内的序号（1 起）与分组总数；用于把 U/V 等按钮分到对应图下方。 */
    mjSlot?: number;
    mjTotal?: number;
    /** Midjourney 四宫格原图（上游 gridImageUrl 转存成功时才有）；用于在「分图 / 四宫格」之间切换展示。 */
    mjGrid?: GeneratedImage;
    /** Midjourney II 动作来源：失败重试按原动作重新提交（而不是重新生成图片）。 */
    mjAction?: MidjourneyActionSource;
};

// 只记录生成输入，不保存整份配置（含渠道凭据）或临时 blob / data URL。
export type MediaRetryContext = {
    prompt: string;
    references: ReferenceImage[];
    videoRefs: ReferenceVideo[];
    audioRefs: ReferenceAudio[];
    fileKind?: EditableFileKind;
    videoProtocol?: { apiFormat?: string; modelName?: string; supportsWorkflowId: boolean; mixed: boolean };
    params: Partial<Pick<AiConfig, "size" | "videoSeconds" | "vquality" | "videoWorkflowId" | "videoGenerateAudio" | "videoWatermark" | "videoMode" | "audioVoice" | "audioFormat" | "audioSpeed" | "audioInstructions">>;
};

/** 视频 / 文件 / 音频这类非图片结果，和图片 item 一起存进同一条会话记录。 */
export type LogMediaResult = {
    id: string;
    retryContext?: MediaRetryContext;
    submissionPhase?: "preparing" | "submitting";
    status: "pending" | "success" | "failed";
    url?: string;
    name?: string;
    error?: string;
    /** 提交结果待确认期间用户点了取消：查到 jobId 后立即补取消，刷新后继续。 */
    cancelPending?: boolean;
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

import type { GenerationJobMidjourneyActions } from "@/services/api/generation-jobs";
import type { MidjourneyQuoteConfirmation } from "@/services/api/midjourney-estimate";
import type { MidjourneyActionSource } from "@/types/image-generation";
import type { AiConfig } from "@/stores/use-config-store";
import type { ModelProtocol } from "@/hooks/use-model-protocol";

export type Position = {
    x: number;
    y: number;
};

export type ViewportTransform = {
    x: number;
    y: number;
    k: number;
};

export enum CanvasNodeType {
    Image = "image",
    Text = "text",
    Config = "config",
    Video = "video",
    Audio = "audio",
    Group = "group",
}

// Node types are open strings: built-ins use CanvasNodeType and plugins use "<pluginId>:<name>".
export type CanvasNodeTypeId = CanvasNodeType | (string & {});

export type CanvasNodeStatus = "idle" | "success" | "loading" | "error";
export type CanvasGenerationMode = "text" | "image" | "video" | "audio";
export type CanvasImageGenerationType = "generation" | "edit" | "mask";

/**
 * 画布节点上的生成任务记录。
 *
 * 现在保存的是后端生成任务（generation_jobs）的 jobId：提交、轮询上游、扣点退点、
 * 结果下载转存、写调用日志都由服务端完成，这里只保留节点 UI 展示要用的字段。
 */
export type CanvasGenerationTaskMetadata = {
    id: string;
    kind: "image" | "video" | "audio";
    provider: string;
    model: string;
    createdAt: number;
    lastPolledAt?: number;
    progress?: number;
    phase: "waiting" | "rendering" | "paused" | "cancelling";
    resultReceivedAt?: number;
    referenceImageCount?: number;
    hasMask?: boolean;
    platformCharged?: boolean;
};

export type CanvasNodeImage = {
    id: string;
    status: CanvasNodeStatus;
    errorDetails?: string;
    content: string;
    storageKey?: string;
    naturalWidth: number;
    naturalHeight: number;
    bytes: number;
    mimeType: string;
};

export type CanvasNodeText = {
    id: string;
    status: CanvasNodeStatus;
    errorDetails?: string;
    content: string;
};

export type CanvasNodeMetadata = {
    midjourneyQuote?: MidjourneyQuoteConfirmation;
    content?: string;
    composerContent?: string;
    resolvedPrompt?: string;
    /** 文本结果的原始输入，重试时只组装一次上游上下文。 */
    generationPrompt?: string;
    generationSourceNodeId?: string;
    generationBatchId?: string;
    generationQuotePendingBatchId?: string;
    /** 配置批次仍在准备输入，尚未交给结果节点；刷新后回空闲，须从面板重新确认。 */
    generationPreparationPending?: boolean;
    /** 文本 POST 已发出，同标签页离页后按原操作交接流式结果。 */
    generationTextPending?: boolean;
    /** 本次流最后交付的正文，用于区分用户编辑；终态清除。 */
    generationTextContent?: string;
    generationReferences?: { images: string[]; videos: string[]; audios: string[] };
    /** 结果重试只复用本次输入参数，不持久化渠道凭据。 */
    generationConfig?: Pick<AiConfig, "model" | "systemPrompt" | "reasoningEffort" | "size" | "videoSeconds" | "vquality" | "videoWorkflowId" | "videoGenerateAudio" | "videoWatermark" | "videoMode" | "audioVoice" | "audioFormat" | "audioSpeed" | "audioInstructions">;
    generationVideoProtocol?: ModelProtocol;
    prompt?: string;
    status?: CanvasNodeStatus;
    errorDetails?: string;
    fontSize?: number;
    generationMode?: CanvasGenerationMode;
    generationType?: CanvasImageGenerationType;
    maskStorageKey?: string;
    model?: string;
    reasoningEffort?: "auto" | "low" | "medium" | "high" | "xhigh";
    size?: string;
    quality?: string;
    resolution?: string;
    background?: string;
    count?: number;
    textCount?: number;
    texts?: CanvasNodeText[];
    primaryTextId?: string;
    seconds?: string;
    videoWorkflowId?: string;
    vquality?: string;
    generateAudio?: string;
    watermark?: string;
        videoMode?: string;
        /** Midjourney 原生协议速度：relax / fast；节点级保存，重试沿用。 */
        mjSpeed?: "relax" | "fast";
        audioVoice?: string;
    audioFormat?: string;
    audioSpeed?: string;
    audioInstructions?: string;
    references?: string[];
    naturalWidth?: number;
    naturalHeight?: number;
    freeResize?: boolean;
    images?: CanvasNodeImage[];
    // 兼容当前 Next 画布批量节点结构；上游新结构使用 images。
    isBatchRoot?: boolean;
    batchRootId?: string;
    batchChildIds?: string[];
    batchUsesReferenceImages?: boolean;
    imageBatchExpanded?: boolean;
    primaryImageId?: string;
    storageKey?: string;
    mimeType?: string;
    bytes?: number;
    durationMs?: number;
    /** 视频原文件：HEVC 等被自动转成 H.264 预览后，原文件另存在此键，供「下载原视频」。 */
    originalStorageKey?: string;
    originalBytes?: number;
    originalMimeType?: string;
    /** 服务端实际保存的视频编码（h264 / hevc / ...）；旧节点可能没有。 */
    videoCodec?: string;
    transcoded?: boolean;
    videoUnsupported?: boolean;
    generationTask?: CanvasGenerationTaskMetadata;
    generationSubmissionPending?: boolean;
    /** preparing 尚未发出请求；submitting 已写入提交前日志，刷新后须按提交号只读核对。 */
    generationSubmitPhase?: "preparing" | "submitting";
    generationCancellationPending?: boolean;
    /** 本次提交的幂等键：提交结果不确定时用它核对/恢复，拿到 jobId 后仅作诊断。 */
    generationSubmitId?: string;
    /** Midjourney II：上游任务号与 U/V 动作按钮，用于继续放大、变体。 */
    mj?: GenerationJobMidjourneyActions;
    /** Midjourney II：本节点结果由哪个动作产生（失败后「重试」按原动作重新提交）。 */
    mjAction?: MidjourneyActionSource;
    /** 画布生成操作版本：每次生成/重试/动作写入新值，用于丢弃旧取消结果的迟到回调。 */
    generationOperationId?: string;
    waitingDurationMs?: number;
    renderDurationMs?: number;
    videoTaskId?: string;
    videoTaskProvider?: "openai" | "gemini";
    groupId?: string;
    interactive?: boolean; // Plugin node interaction/move state; see CanvasNodeDefinition.interactionToggle.
};

export type CanvasNodeData = {
    id: string;
    type: CanvasNodeTypeId;
    title: string;
    position: Position;
    width: number;
    height: number;
    metadata?: CanvasNodeMetadata;
};

export type CanvasConnection = {
    id: string;
    fromNodeId: string;
    toNodeId: string;
};

export type CanvasAssistantReference = {
    id: string;
    type: CanvasNodeTypeId;
    title: string;
    dataUrl?: string;
    storageKey?: string;
    text?: string;
};

export type CanvasAssistantImage = {
    id: string;
    dataUrl: string;
    storageKey?: string;
    prompt: string;
};

export type CanvasAssistantMessage = {
    id: string;
    role: "user" | "assistant" | "system" | "tool" | "error";
    title?: string;
    text: string;
    meta?: string;
    detail?: unknown;
    references?: CanvasAssistantReference[];
};

export type CanvasAssistantSession = {
    id: string;
    title: string;
    messages: CanvasAssistantMessage[];
    createdAt: string;
    updatedAt: string;
};

export type ConnectionHandle = {
    nodeId: string;
    handleType: "source" | "target";
};

export type SelectionBox = {
    startWorldX: number;
    startWorldY: number;
    currentWorldX: number;
    currentWorldY: number;
    additive: boolean;
    initialSelectedNodeIds: string[];
    initialSelectedConnectionIds: string[];
    includeConnections: boolean;
};

export type ContextMenuState =
    | {
          type: "node";
          x: number;
          y: number;
          nodeId: string;
      }
    | {
          type: "connection";
          x: number;
          y: number;
          connectionId: string;
      };

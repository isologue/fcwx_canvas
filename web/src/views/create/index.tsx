"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App, Drawer, Image, Progress, Tooltip } from "antd";
import { ArrowUp, BookOpen, Check, ChevronLeft, ChevronRight, FolderPlus, History, ListChecks, LoaderCircle, Maximize2, Music2, Plus, Square, Trash2, X } from "lucide-react";
import { saveAs } from "file-saver";
import { motion } from "motion/react";
import { nanoid } from "nanoid";

import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { PromptSelectDialog } from "@/components/prompts/prompt-select-dialog";
import { CanvasNodeMaskEditDialog, type CanvasImageMaskEditPayload } from "@/components/canvas/canvas-node-mask-edit-dialog";
import { CanvasNodeSplitDialog, type CanvasImageSplitParams } from "@/components/canvas/canvas-node-split-dialog";
import { splitDataUrl } from "@/lib/canvas/canvas-image-data";
import { readImageMeta } from "@/lib/image-utils";
import { imageAspectOptions } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { useSharedConfigGate } from "@/hooks/use-shared-config-gate";
import { useModelProtocol } from "@/hooks/use-model-protocol";
import { buildImageGenerationLog, canPollImageItem, compactImageLogTraces, effectiveImageCount, finalizeImageLog, generatedImageFromJobItem, imageJobExtraItems, planInterruptedImageItem } from "@/lib/image-generation-log";
import { withSystemPrompt } from "@/lib/generation-prompt";
import type { ItemRequestMeta } from "@/types/image-generation";
import { buildEditableFileImages } from "@/lib/editable-file-references";
import { referenceImageBytes, referenceImageFileError, referenceImagesError } from "@/lib/reference-image-limits";
import { isNonRetryableGenerationError, shortGenerationError } from "@/lib/generation-retry";
import { childSubmitId, createSubmitId, hasUnresolvedSubmissions, submissionFeedback, type GenerationSubmissionState } from "@/lib/generation-submit";
import { listPendingGenerations, removePendingGeneration } from "@/lib/generation-pending-store";
import { requestImageJob, requestMidjourneyActionJob } from "@/services/api/image";
import { requestAudioJob } from "@/services/api/audio";
import { audioFormatLabel, audioFormatOptions, audioSpeedLabel, audioVoiceLabel, audioVoiceOptions } from "@/lib/audio-generation";
import { requestVideoJob } from "@/services/api/video";
import { downloadEditableFile, importEditableFileUrls, requestFileJob } from "@/services/api/editable-files";
import type { EditableFileKind, EditableFileResult } from "@/types/file-generation";
import { cancelGenerationJob, GenerationSubmissionError, generationJobFailure, generationJobItemUrl, generationJobItems, generationJobMidjourney, getGenerationJobBySubmitId, isGenerationUnfinishedError, isSubmissionUncertain, pollGenerationBySubmitId, waitGenerationJob, type GenerationJobView } from "@/services/api/generation-jobs";
import { deleteStoredImages, resolveImageUrl, uploadImage } from "@/services/image-storage";
import { storageFileUrl } from "@/services/storage-url";
import { uploadMediaFile } from "@/services/file-storage";
import { buildVideoConfig } from "@/lib/video-config";
import { useMidjourneyEstimate } from "@/hooks/use-midjourney-estimate";
import { createUserLogStore } from "@/services/user-log-store";
import { useAssetStore } from "@/stores/use-asset-store";
import { modelOptionName, selectableModelsByCapability, useConfigStore, useEffectiveConfig, type AiConfig, type MidjourneySpeed } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { useWorkbenchAgentStore } from "@/stores/use-workbench-agent-store";
import { estimateUserModelCost, findUserModel, formatUserModelCost, isUserModelValue, resolveUserModelCandidates, useUserModelStore, userModelIdOf, userModelImageUnitPrice, userModelMjFastMultiplier, userModelUnitPrice, userModelsByCapability } from "@/stores/use-user-model-store";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import type { GeneratedImage, GenerationLog, ImageGenerationLogItem, LogMediaResult, MidjourneyActionSource } from "@/types/image-generation";

import { AspectPill, CompactParamsPill, CountPill, ModePill, SliderPill, type CompactParamGroup, type ParamOption } from "./components/param-controls";
import { FileCarousel, PendingElapsedText, ResultCarousel, VideoCarousel, type QuickFileResult, type QuickVideoResult } from "./components/result-carousels";
import { PromptExpandOverlay } from "./components/prompt-expand";
import { ModelSourcePicker } from "./components/model-source-picker";
import { MidjourneyParamsButton } from "@/components/midjourney-params";

/*
 * 注意：项目里有一条未分层的 `input, button, select { color: inherit }` 规则，
 * 它优先于 Tailwind 的 @layer utilities，所以 <button> 上的 text-* 类不会生效。
 * 本页所有按钮的文字色都放在内层 <span>/<svg> 上，不要写在 <button> 自身。
 */
const TEXT_MUTED = "text-fg-muted";
// 取消 API 返回 running 或临时失败时的自动重试退避（共 1+2+4+8 秒，随后保留取消待确认等待用户再次取消/刷新）
const MEDIA_CANCEL_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000];
const IMAGE_CANCEL_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000];

const logStore = createUserLogStore<GenerationLog>("image");

// 切页面时旧实例的轮询还在跑，新实例挂载后不要重复续跑同一个任务。
const activeMediaPolls = new Set<string>();
const ACTIVE_SESSION_KEY = "quick-create-active-session";

function readStoredSession(): { userId: string; logId: string } | null {
    if (typeof window === "undefined") return null;
    try {
        const raw = sessionStorage.getItem(ACTIVE_SESSION_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as { userId?: string; logId?: string };
        return parsed.userId && parsed.logId ? { userId: parsed.userId, logId: parsed.logId } : null;
    } catch {
        return null;
    }
}

const DRAFT_KEY = "quick-create-draft";
/** 参考资源上传中的占位卡：上传期间在缩略图行显示环形进度。 */
type PendingUpload = { id: string; name: string; kind: "image" | "video" | "audio"; progress: number };

type QuickCreateDraft = {
    userId: string;
    mode: "image" | "video" | "file" | "audio";
    prompts: Record<"image" | "video" | "file" | "audio", string>;
    /** 旧版单模式草稿兼容字段。 */
    prompt?: string;
    references: ReferenceImage[];
    videoRefs: ReferenceVideo[];
    audioRefs: ReferenceAudio[];
    fileKind: EditableFileKind;
};

function readStoredDraft(): QuickCreateDraft | null {
    if (typeof window === "undefined") return null;
    try {
        const raw = sessionStorage.getItem(DRAFT_KEY);
        if (!raw) return null;
        const parsed = JSON.parse(raw) as Partial<QuickCreateDraft>;
        if (!parsed.userId || !parsed.mode) return null;
        const legacyPrompt = typeof parsed.prompt === "string" ? parsed.prompt : "";
        const prompts = {
            image: typeof parsed.prompts?.image === "string" ? parsed.prompts.image : "",
            video: typeof parsed.prompts?.video === "string" ? parsed.prompts.video : "",
            file: typeof parsed.prompts?.file === "string" ? parsed.prompts.file : "",
            audio: typeof parsed.prompts?.audio === "string" ? parsed.prompts.audio : "",
        };
        if (!parsed.prompts && legacyPrompt) prompts[parsed.mode] = legacyPrompt;
        return {
            userId: parsed.userId,
            mode: parsed.mode,
            prompts,
            references: Array.isArray(parsed.references) ? parsed.references : [],
            videoRefs: Array.isArray(parsed.videoRefs) ? parsed.videoRefs : [],
            audioRefs: Array.isArray(parsed.audioRefs) ? parsed.audioRefs : [],
            fileKind: parsed.fileKind || "ppt",
        };
    } catch {
        return null;
    }
}

function clearStoredDraft() {
    if (typeof window === "undefined") return;
    sessionStorage.removeItem(DRAFT_KEY);
}
function clearStoredSession() {
    if (typeof window === "undefined") return;
    sessionStorage.removeItem(ACTIVE_SESSION_KEY);
}
const PANEL_MOTION_SECONDS = 0.5;
const PANEL_EASE = [0.22, 1, 0.36, 1] as const;
const EXAMPLES = ["赛博朋克风格的机械蝴蝶，霓虹蓝紫光", "雪山日出与云海，长曝光，电影感", "极简产品图，磨砂玻璃咖啡杯，纯白背景"];

// 快速创作使用自己的默认参数：画质 auto / 质量 高 / 比例 auto / 张数 1。
const RESOLUTION_OPTIONS: ParamOption[] = [
    { value: "auto", label: "Auto" },
    { value: "1K", label: "1K" },
    { value: "2K", label: "2K" },
    { value: "4K", label: "4K" },
];
const QUALITY_OPTIONS: ParamOption[] = [
    { value: "auto", label: "自动匹配" },
    { value: "low", label: "低" },
    { value: "medium", label: "中" },
    { value: "high", label: "高" },
    { value: "xhigh", label: "极高" },
    { value: "max", label: "最高" },
];
/** OpenAI / SD 兼容视频渠道只有 480p / 720p / 1080p；MiniMax 才有 768p / 2K / 4K。 */
const VIDEO_QUALITY_OPTIONS_STANDARD: ParamOption[] = [
    { value: "480", label: "480p" },
    { value: "720", label: "720p" },
    { value: "1080", label: "1080p" },
];
const VIDEO_QUALITY_OPTIONS_MINIMAX: ParamOption[] = [
    { value: "480", label: "480p" },
    { value: "768", label: "768p" },
    { value: "1080", label: "1080p" },
    { value: "2K", label: "2K" },
    { value: "4K", label: "4K" },
];
// 参数胶囊的悬停说明：说清「现在是什么 / 调高有什么代价 / 部分模型不认」。
const QUALITY_HINT = (value: string, label: string) =>
    value === "auto"
        ? "当前：自动匹配 —— 由模型自己决定质量档位，想固定风格可以手动选低/中/高。部分模型不支持这个参数，选了也不会生效。"
        : `当前：${label}。质量越高，细节越丰富、质感越好，生成更慢也更耗点数。部分模型不支持这个参数，选了也不会生效。`;

const RESOLUTION_HINT = (value: string, label: string) =>
    value === "auto"
        ? "当前：自动 —— 分辨率由模型按所选比例决定，想固定清晰度就选 1K/2K/4K。部分模型不支持这个参数，选了也不会生效。"
        : `当前：${label}。分辨率越高，画面越清晰、细节越多，出图更慢也更耗点数。部分模型不支持这个参数，选了也不会生效。`;

const VQUALITY_HINT = (_value: string, label: string) =>
    `当前：${label}。清晰度越高，画面越清晰，生成更慢也更耗点数。部分模型不支持这个参数，选了也不会生效。`;

const VSECONDS_OPTIONS: ParamOption[] = [
    { value: "6", label: "6s" },
    { value: "10", label: "10s" },
    { value: "12", label: "12s" },
    { value: "15", label: "15s" },
    { value: "30", label: "30s" },
];
// MiniMax 的工作流决定视频怎么生成（文生 / 首尾帧 / 多参考…），其余渠道没有这个概念。
const VWORKFLOW_OPTIONS: ParamOption[] = [
    { value: "none", label: "不指定" },
    { value: "auto", label: "自动匹配" },
    { value: "text-to-video", label: "文生" },
    { value: "fl2v", label: "首尾帧" },
    { value: "multi-reference", label: "多参考" },
    { value: "cf-fl2v", label: "CF 首尾帧" },
    { value: "cf-multi-reference", label: "CF 多参考" },
    { value: "cf-mj", label: "CF-MJ" },
];
const AUDIO_SPEED_OPTIONS: ParamOption[] = [
    { value: "0.5", label: "0.5x" },
    { value: "1", label: "1x" },
    { value: "1.5", label: "1.5x" },
    { value: "2", label: "2x" },
];
const FILE_KIND_OPTIONS: ParamOption[] = [
    { value: "ppt", label: "PPTX" },
    { value: "psd", label: "PSD" },
    { value: "svg", label: "SVG" },
];

type CreateMode = "image" | "video" | "file" | "audio";

const MODES: Array<{ key: CreateMode; label: string }> = [
    { key: "image", label: "图片" },
    { key: "video", label: "视频" },
    { key: "file", label: "PPT&PSD" },
    { key: "audio", label: "音频" },
];

/** 文件任务的 job.result 是上游最终响应，主文件/素材包地址可能在根上或包在 result 里。 */
function editableFileJobResult(result: unknown) {
    const payload = (result ?? {}) as { id?: string; result?: EditableFileResult; primary_url?: string; zip_url?: string };
    return {
        taskId: payload.id || "",
        primaryURL: payload.result?.primary_url || payload.primary_url || "",
        zipURL: payload.result?.zip_url || payload.zip_url || "",
    };
}

export default function QuickCreatePage() {
    const { message } = App.useApp();
    const effectiveConfig = useEffectiveConfig();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const configLoaded = useConfigStore((state) => state.configLoaded);
    const openConfigDialog = useSharedConfigGate();
    const addAsset = useAssetStore((state) => state.addAsset);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const scrollRef = useRef<HTMLDivElement>(null);
    const abortRef = useRef<AbortController | null>(null);
    const unmountingRef = useRef(false);
    // 一次明确提交的同步单飞锁：在第一次 await 之前占住，拿到 jobId 或确认未创建后才释放。
    const submitLockRef = useRef(false);
    const requestedSubmitIdRef = useRef<string | null>(null);
    const activeImageRunsRef = useRef(0);
    const mediaCancelInFlightRef = useRef(new Set<string>());
    const [submissionState, setSubmissionState] = useState<GenerationSubmissionState | null>(null);
    const [imageRecoveryTick, setImageRecoveryTick] = useState(0);
    const [submitTick, setSubmitTick] = useState(Date.now());
    const [isOnline, setIsOnline] = useState(true);
    const submitVerifyRef = useRef(false);
    const [mode, setMode] = useState<CreateMode>("image");
    const [promptsByMode, setPromptsByMode] = useState<Record<CreateMode, string>>({ image: "", video: "", file: "", audio: "" });
    const prompt = promptsByMode[mode];
    const setPrompt = (value: string) => setPromptsByMode((current) => ({ ...current, [mode]: value }));
    const setPromptForMode = (value: string, targetMode: CreateMode) => setPromptsByMode((current) => ({ ...current, [targetMode]: value }));
    const [references, setReferences] = useState<ReferenceImage[]>([]);
    const [pendingUploads, setPendingUploads] = useState<PendingUpload[]>([]);
    const [logs, setLogs] = useState<GenerationLog[]>([]);
    const logsRef = useRef<GenerationLog[]>([]);
    const userId = useUserStore((state) => state.user?.id ?? "");
    const isAdmin = useUserStore((state) => state.user?.role === "admin");
    const userModelGroups = useUserModelStore((state) => state.groups);
    const userModelsLoaded = useUserModelStore((state) => state.loaded);
    const imageUserGroups = useMemo(() => userModelsByCapability(userModelGroups, "image"), [userModelGroups]);
    // 管理员切到「渠道」时用这份列表。
    const imageChannelModels = useMemo(() => selectableModelsByCapability(effectiveConfig, "image"), [effectiveConfig]);
    const videoUserGroups = useMemo(() => userModelsByCapability(userModelGroups, "video"), [userModelGroups]);
    const fileUserGroups = useMemo(() => userModelsByCapability(userModelGroups, "file"), [userModelGroups]);
    const videoChannelModels = useMemo(() => selectableModelsByCapability(effectiveConfig, "video"), [effectiveConfig]);
    const fileChannelModels = useMemo(() => selectableModelsByCapability(effectiveConfig, "file"), [effectiveConfig]);
    const audioUserGroups = useMemo(() => userModelsByCapability(userModelGroups, "audio"), [userModelGroups]);
    const audioChannelModels = useMemo(() => selectableModelsByCapability(effectiveConfig, "audio"), [effectiveConfig]);
    const [activeLogId, setActiveLogId] = useState<string | null>(null);
    const [restoreReady, setRestoreReady] = useState(false);
    const [logsLoaded, setLogsLoaded] = useState(false);
    // 草稿恢复（模式 / 提示词 / 参考图）：切菜单或刷新后回到同一个会话状态。
    const [draftReady, setDraftReady] = useState(false);
    const draftRestoredRef = useRef(false);
    // 提示词放大浮层：记录触发按钮的横坐标，让气泡尾巴对准它。
    const [promptExpanded, setPromptExpanded] = useState(false);
    // 管理员可以临时切到渠道模型（调试具体渠道用），普通用户只能看到用户模型。
    const [channelMode, setChannelMode] = useState({ image: false, video: false, file: false, audio: false });
    const imageCommand = useWorkbenchAgentStore((state) => state.imageCommand);
    const videoCommand = useWorkbenchAgentStore((state) => state.videoCommand);
    /** 只是查不到任务状态时的提示：服务端可能仍在执行，保留 jobId 稍后继续查。 */
const QUERY_PAUSE_NOTICE = "暂时拿不到进度，任务可能仍在服务端执行，稍后会自动继续查询";
    const [promptAnchorX, setPromptAnchorX] = useState(0);
    const promptExpandRef = useRef<HTMLButtonElement>(null);
    const [running, setRunning] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [promptLibraryOpen, setPromptLibraryOpen] = useState(false);
    // 画布图片节点同款能力：按行列切分、蒙版局部修改。
    const [splitItem, setSplitItem] = useState<ImageGenerationLogItem | null>(null);
    const [maskItem, setMaskItem] = useState<ImageGenerationLogItem | null>(null);
    const [dragging, setDragging] = useState(false);
    const [sessionsOpen, setSessionsOpen] = useState(false);
    // 弹确认框时鼠标会离开侧栏，这里锁住避免面板自动收起。
    const sessionsHoldRef = useRef(false);
    const [mobileSessionsOpen, setMobileSessionsOpen] = useState(false);
    // 视频模式：参考视频/音频与单条生成结果（视频目前一次出一条）。
    const [videoRefs, setVideoRefs] = useState<ReferenceVideo[]>([]);
    const [audioRefs, setAudioRefs] = useState<ReferenceAudio[]>([]);
    const [videos, setVideos] = useState<LogMediaResult[]>([]);
    // PPT/PSD 模式：一次生成一个文件，结果可直接下载。
    const [fileKind, setFileKind] = useState<EditableFileKind>("ppt");
    const [files, setFiles] = useState<LogMediaResult[]>([]);
    const [audios, setAudios] = useState<LogMediaResult[]>([]);
    /*
     * 参数直接读写全局配置：默认值来自管理员在「默认配置」里设的全站默认，
     * 用户改任何一项都会通过 updateConfig 无感写进自己的偏好。
     */
    const resolution = effectiveConfig.resolution || "auto";
    const quality = effectiveConfig.quality || "auto";
    const size = effectiveConfig.size || "auto";
    const count = Math.max(1, Math.min(500, Number(effectiveConfig.count) || 1));

    const model = effectiveConfig.imageModel || effectiveConfig.model;
    // MiniMax 渠道才有工作流参数；模型 ID 形如 `channelId::modelName`，据此找所属渠道。
    const videoModel = effectiveConfig.videoModel || effectiveConfig.model;
    /*
     * 协议来自用户模型的候选渠道（用户模型本身没有协议信息）。
     * MiniMax 才有 768p/2K/4K 和工作流参数；OpenAI / SD 只有 480p/720p/1080p。
     */
    // 图片链路同样按模型解析协议：Midjourney 走自己的参数与同步请求。
    const imageProtocol = useModelProtocol(effectiveConfig.imageModel || model);
    const isMidjourneyImage = imageProtocol.apiFormat === "midjourney" || imageProtocol.apiFormat === "midjourney_ii" || imageProtocol.apiFormat === "midjourney_native";
    // MJ II 一次提交固定 1 个任务（单次出图是一组候选图），隐藏的数量选择器不能再生效；
    // 但不清空用户的数量偏好，切回普通模型后原来的数量还在。
    const isMidjourneyIIImage = mode === "image" && (imageProtocol.apiFormat === "midjourney_ii" || imageProtocol.apiFormat === "midjourney_native");
    const isNativeMidjourneyImage = mode === "image" && imageProtocol.apiFormat === "midjourney_native";
    const mjSpeed: MidjourneySpeed = isNativeMidjourneyImage && effectiveConfig.mjSpeed === "fast" ? "fast" : "relax";
    const effectiveCount = mode === "image" ? effectiveImageCount(imageProtocol.apiFormat, count) : count;
    const isGeminiImage = imageProtocol.apiFormat === "gemini";
    const videoProtocol = useModelProtocol(videoModel);
    const isMiniMaxVideo = videoProtocol.apiFormat === "minimax";
    const videoSupportsWorkflow = videoProtocol.supportsWorkflowId;
    const videoQualityOptions = isMiniMaxVideo ? VIDEO_QUALITY_OPTIONS_MINIMAX : VIDEO_QUALITY_OPTIONS_STANDARD;
    const videoQualityDefault = isMiniMaxVideo ? "768" : "720";
    const videoQualityValue = videoQualityOptions.some((option) => option.value === effectiveConfig.vquality) ? effectiveConfig.vquality || videoQualityDefault : videoQualityDefault;

    // 当前模式选中的用户模型 + 预估消耗点数（按次×数量 / 按秒×时长）。
    const activeUserModel = useMemo(() => {
        if (mode === "video") return findUserModel(userModelGroups, effectiveConfig.videoModel || effectiveConfig.model);
        if (mode === "file") return findUserModel(userModelGroups, effectiveConfig.fileModel || effectiveConfig.model);
        if (mode === "audio") return findUserModel(userModelGroups, effectiveConfig.audioModel || effectiveConfig.model);
        return findUserModel(userModelGroups, model);
    }, [mode, userModelGroups, effectiveConfig.videoModel, effectiveConfig.fileModel, effectiveConfig.model, model]);
    const mjFastMultiplier = userModelMjFastMultiplier(activeUserModel);
    const mjFastSuffix = isNativeMidjourneyImage && mjSpeed === "fast" ? `（Fast ×${Number.isInteger(mjFastMultiplier) ? mjFastMultiplier : mjFastMultiplier.toFixed(2)}）` : "";
    const videoSecondsValue = Math.max(1, Math.round(Number(effectiveConfig.videoSeconds) || 1));
    const estimatedCost = useMemo(
        () =>
            isMidjourneyIIImage
                ? 0
                : estimateUserModelCost(activeUserModel, {
                      count: mode === "image" ? effectiveCount : 1,
                      seconds: mode === "video" ? videoSecondsValue : undefined,
                      quality: mode === "image" ? (isGeminiImage ? undefined : effectiveConfig.quality) : mode === "video" ? videoQualityValue : undefined,
                      resolution: mode === "image" ? effectiveConfig.resolution : undefined,
                  }),
        [activeUserModel, mode, effectiveCount, videoSecondsValue, videoQualityValue, effectiveConfig.quality, effectiveConfig.resolution, isGeminiImage, isMidjourneyIIImage],
    );
    // 模型是否可用于生成：用户模型查用户模型列表（有候选会在生成时解析），渠道模型走原检查。
    const modelReady = useCallback(
        (value: string) => (isUserModelValue(value) ? Boolean(findUserModel(userModelGroups, value)) : isAiConfigReady(effectiveConfig, value)),
        [effectiveConfig, userModelGroups],
    );
    /*
     * 普通用户只能用用户模型：没配置对应能力的用户模型时提示「暂无可用模型」，
     * 不要静默回落到渠道模型（渠道是管理员的调试入口）。
     */
    const userModelGate = (capability: "image" | "video" | "file" | "audio", value: string) => {
        if (isAdmin) return null;
        if (isUserModelValue(value) && findUserModel(userModelGroups, value)) return null;
        const groups = capability === "image" ? imageUserGroups : capability === "video" ? videoUserGroups : capability === "file" ? fileUserGroups : audioUserGroups;
        return groups.length ? "请先选择模型" : "暂无可用模型，请联系管理员";
    };
    const estimatedCostDetail = useMemo(() => {
        if (!activeUserModel || estimatedCost <= 0) return "";
        const unitPrice = mode === "image" ? userModelImageUnitPrice(activeUserModel, effectiveConfig.resolution, isGeminiImage ? undefined : effectiveConfig.quality) : userModelUnitPrice(activeUserModel, mode === "video" ? videoQualityValue : undefined);
        if (activeUserModel.billingMode === "per_second") return `${unitPrice} 点/秒 × ${videoSecondsValue}s`;
        const units = mode === "image" ? effectiveCount : 1;
        return `${unitPrice} 点/次 × ${units}`;
    }, [activeUserModel, estimatedCost, mode, effectiveCount, videoSecondsValue, videoQualityValue, effectiveConfig.resolution, effectiveConfig.quality, isGeminiImage]);
    // Midjourney II 预估价由后端按提示词参数统一计算（与真实扣费同一套档位）；加载中/失败仍显示「按实际参数计费」。
    // 传入与提交一致的提示词（trim 后；系统提示词由 hook 按真实请求同一逻辑拼接）。
    const mjEstimate = useMidjourneyEstimate({ enabled: isMidjourneyIIImage && Boolean(activeUserModel), model, prompt: prompt.trim(), speed: isNativeMidjourneyImage ? mjSpeed : undefined });

    const setLogState = useCallback((next: GenerationLog[]) => {
        logsRef.current = next;
        setLogs(next);
    }, []);

    const patchLog = useCallback(
        (logId: string, updater: (log: GenerationLog) => GenerationLog) => {
            setLogState(logsRef.current.map((log) => (log.id === logId ? finalizeImageLog(updater(log)) : log)));
        },
        [setLogState],
    );

    const persistLog = useCallback((logId: string) => {
        const latest = logsRef.current.find((entry) => entry.id === logId);
        if (latest) {
            const compact = compactImageLogTraces(latest);
            void logStore.setItem(latest.id, compact);
            if (unmountingRef.current) window.dispatchEvent(new CustomEvent("fcwx:image-log-updated", { detail: compact }));
        }
    }, []);

    const patchItem = useCallback(
        (logId: string, itemId: string, patch: Partial<ImageGenerationLogItem>) => {
            patchLog(logId, (log) => ({ ...log, items: log.items.map((item) => (item.id === itemId ? { ...item, ...patch } : item)) }));
        },
        [patchLog],
    );

    /**
     * 图片任务成功后的统一落地：主条目写成功结果，其余候选图追加为独立结果。
     * 正常等待、刷新恢复、Midjourney 动作三个入口共用；追加前按 storageKey 去重，
     * 避免刷新恢复时重复插入。计费来源（byok）以本次任务返回的为准。
     */
    const applyImageJobSuccess = (logId: string, itemId: string, job: GenerationJobView, durationMs: number) => {
        const allJobItems = generationJobItems(job);
        // Midjourney 原生协议会额外转存一张四宫格（role=grid），不参与分图数量与 U1–U4 的图序对应。
        const jobItems = allJobItems.filter((item) => item.role !== "grid");
        const gridJobItem = allJobItems.find((item) => item.role === "grid");
        const raw = jobItems[0];
        if (!raw) throw new Error("任务已完成，但没有返回图片");
        const current = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
        const requestMeta: ItemRequestMeta = {
            ...(current?.requestMeta || {}),
            byok: Boolean(job.byok),
            ...(job.midjourneyMode ? { midjourneyMode: job.midjourneyMode } : {}),
        };
        const mj = generationJobMidjourney(job) || undefined;
        const mjGrid = gridJobItem ? generatedImageFromJobItem(gridJobItem, durationMs) : undefined;
        patchLog(logId, (entry) => {
            // Midjourney 一个任务的多张结果共享同一个 taskId/按钮组；每张图记下自己在组内的序号，
            // 前端据此把 U1/V1、U2/V2 分到对应图下方。已存在的候选图（刷新恢复/重复落地）也补齐分组信息。
            let items = entry.items.map((item) => {
                if (item.id === itemId) {
                    return {
                        ...item,
                        status: "success" as const,
                        image: generatedImageFromJobItem(raw, durationMs),
                        waitingDurationMs: durationMs,
                        renderDurationMs: 0,
                        error: undefined,
                        notice: undefined,
                        mj,
                        mjSlot: mj ? 1 : undefined,
                        mjTotal: mj ? jobItems.length : undefined,
                        mjGrid: mj ? mjGrid : undefined,
                        requestMeta,
                    };
                }
                if (!mj || !item.image?.storageKey) return item;
                const jobIndex = jobItems.findIndex((jobItem) => jobItem.storageKey === item.image?.storageKey);
                return jobIndex >= 0 ? { ...item, mj, mjSlot: jobIndex + 1, mjTotal: jobItems.length } : item;
            });
            if (jobItems.length > 1) {
                const extras = imageJobExtraItems(items, itemId, jobItems, durationMs, requestMeta).map((extra) => {
                    const jobIndex = jobItems.findIndex((jobItem) => jobItem.storageKey === extra.image?.storageKey);
                    return mj && jobIndex >= 0 ? { ...extra, mj, mjSlot: jobIndex + 1, mjTotal: jobItems.length } : extra;
                });
                if (extras.length) items = [...items, ...extras];
            }
            return { ...entry, items };
        });
        persistLog(logId);
    };

    /*
     * 补转存：记录里的图如果只有上游临时地址、没有 storageKey（比如转存还没跑完就刷新了），
     * 打开这条记录时静默补一次，成功后把地址换成站内存储。同一条记录在一次会话里只补一次。
     */
    /*
     * 视频 / 文件 / 音频结果也存进会话记录：生成时建一条记录，结果变化就写回。
     * mediaLogIdRef 记录当前媒体记录 id；加载历史记录时把结果还原到本地状态。
     */
    const mediaLogIdRef = useRef<string | null>(null);
    const mediaLogLoadedRef = useRef<string | null>(null);

    /*
     * 视频 / 文件 / 音频的结果用 ref 同步维护，并直接写回会话记录。
     * 这样切到别的菜单（组件已卸载）后后台跑完的结果也能落库，回来就能看到。
     */
    const videosRef = useRef<LogMediaResult[]>([]);
    const filesRef = useRef<LogMediaResult[]>([]);
    const audiosRef = useRef<LogMediaResult[]>([]);
    const setMediaItems = (kind: "videos" | "files" | "audios", items: LogMediaResult[]) => {
        if (kind === "videos") {
            videosRef.current = items;
            setVideos(items);
        } else if (kind === "files") {
            filesRef.current = items;
            setFiles(items);
        } else {
            audiosRef.current = items;
            setAudios(items);
        }
        const logId = mediaLogIdRef.current;
        if (!logId) return;
        const log = logsRef.current.find((entry) => entry.id === logId);
        if (!log) return;
        const next = { ...log, videos: videosRef.current, files: filesRef.current, audios: audiosRef.current };
        logsRef.current = logsRef.current.map((entry) => (entry.id === logId ? next : entry));
        const compact = compactImageLogTraces(next);
        void logStore.setItem(logId, compact);
        // 旧实例卸载后继续跑的视频/文件/音频任务，把完成结果推给新页面。
        if (unmountingRef.current) window.dispatchEvent(new CustomEvent("fcwx:media-log-updated", { detail: compact }));
    };
    const patchVideoById = (id: string, patch: Partial<QuickVideoResult>) => setMediaItems("videos", videosRef.current.map((item) => (item.id === id ? { ...item, ...patch } : item)));
    const patchFileById = (id: string, patch: Partial<QuickFileResult>) => setMediaItems("files", filesRef.current.map((item) => (item.id === id ? { ...item, ...patch } : item)));
    const patchAudioById = (id: string, patch: Partial<LogMediaResult>) => setMediaItems("audios", audiosRef.current.map((item) => (item.id === id ? { ...item, ...patch } : item)));

    /**
     * 取消待确认流程找到 jobId 后补取消；按服务端返回终态更新：
     * - succeeded：保留 jobId 为 pending，由媒体恢复轮询按成功结果落地（取消晚了一步，结果不丢）；
     * - cancelled / failed：落失败并展示真实原因；
     * - 仍在执行 / 取消请求异常：保持 pending + cancelPending，按退避自动重试取消；
     *   重试耗尽后仍保留 cancelPending，只有服务端明确终态才落终态。
     */
    const cancelRecoveredMediaJob = async (kind: "video" | "file" | "audio", itemId: string, jobId: string) => {
        if (mediaCancelInFlightRef.current.has(jobId)) return;
        mediaCancelInFlightRef.current.add(jobId);
        const patch = (value: Partial<LogMediaResult>) => {
            if (kind === "video") patchVideoById(itemId, value);
            else if (kind === "file") patchFileById(itemId, value);
            else patchAudioById(itemId, value);
        };
        try {
            for (let attempt = 0; ; attempt += 1) {
                let job: GenerationJobView | null = null;
                let requestFailed = false;
                try {
                    job = await cancelGenerationJob(jobId);
                } catch {
                    requestFailed = true;
                }
                if (job?.status === "succeeded") {
                    // 取消晚了一步：任务已成功。清掉恢复去重标记并重新进入对应媒体恢复流程，不能卡在 pending。
                    resumedMediaRef.current.delete(`${kind}:${itemId}`);
                    patch({ status: "pending", jobId, progress: job.progress, error: undefined, cancelPending: false });
                    window.setTimeout(() => {
                        if (kind === "video") {
                            const current = videosRef.current.find((entry) => entry.id === itemId);
                            if (current?.status === "pending" && current.jobId === jobId) void resumeVideoTask(current);
                        } else if (kind === "file") {
                            const current = filesRef.current.find((entry) => entry.id === itemId);
                            if (current?.status === "pending" && current.jobId === jobId) void resumeFileTask(current);
                        } else {
                            const current = audiosRef.current.find((entry) => entry.id === itemId);
                            if (current?.status === "pending" && current.jobId === jobId) void resumeAudioTask(current);
                        }
                    }, 0);
                    return;
                }
                if (job && (job.status === "cancelled" || job.status === "failed")) {
                    patch({ status: "failed", jobId, error: job.status === "cancelled" ? "已取消生成" : generationJobFailure(job), cancelPending: false });
                    return;
                }
                const delay = MEDIA_CANCEL_RETRY_DELAYS_MS[attempt];
                if (delay === undefined) {
                    patch({ status: "pending", jobId, progress: job?.progress, error: "取消确认失败，请稍后再次点击取消或刷新页面", cancelPending: true });
                    return;
                }
                patch({
                    status: "pending",
                    jobId,
                    progress: job?.progress,
                    error: requestFailed ? "取消请求失败，正在重试…" : "取消确认中…",
                    cancelPending: true,
                });
                await new Promise<void>((resolve) => setTimeout(resolve, delay));
            }
        } finally {
            mediaCancelInFlightRef.current.delete(jobId);
        }
    };

    const ensureMediaLog = useCallback(
        (text: string, modelValue: string) => {
            const existing = activeLogId ? logsRef.current.find((entry) => entry.id === activeLogId) : undefined;
            const log: GenerationLog = existing
                ? { ...existing, prompt: text, model: modelValue, status: "生成中" }
                : buildImageGenerationLog({
                      prompt: text,
                      model: modelValue,
                      config: { ...effectiveConfig, count: "1" },
                      references: [],
                      durationMs: 0,
                      successCount: 0,
                      failCount: 0,
                      status: "生成中",
                      images: [],
                      items: [],
                  });
            setLogState(existing ? logsRef.current.map((entry) => (entry.id === log.id ? log : entry)) : [log, ...logsRef.current]);
            mediaLogIdRef.current = log.id;
            if (log.id !== activeLogId) setActiveLogId(log.id);
            return log.id;
        },
        [activeLogId, effectiveConfig, setLogState],
    );

    // 结果变化时写回记录（进度、成功地址、错误都同步）。
    useEffect(() => {
        const logId = mediaLogIdRef.current;
        if (!logId) return;
        patchLog(logId, (log) => ({ ...log, videos, files, audios }));
        const latest = logsRef.current.find((entry) => entry.id === logId);
        if (latest) void logStore.setItem(latest.id, compactImageLogTraces(latest));
    }, [videos, files, audios, patchLog]);

    // 切到历史记录时还原该记录里的媒体结果（记录列表可能晚于 activeLogId 加载，所以依赖 logs）。
    useEffect(() => {
        if (!activeLogId || mediaLogLoadedRef.current === activeLogId) return;
        if (mediaLogIdRef.current === activeLogId) {
            mediaLogLoadedRef.current = activeLogId;
            return;
        }
        const log = logsRef.current.find((entry) => entry.id === activeLogId);
        if (!log) return;
        mediaLogLoadedRef.current = activeLogId;
        /*
         * 刷新/关页面时还没结束、又没有 jobId 可续的结果无法再查回状态，
         * 直接标记成中断失败，避免一直显示生成中。
         */
        const normalizeMedia = (items: LogMediaResult[]) =>
            items.map((item) => {
                const next = { ...item };
                // 本次会话的 blob: 地址刷新/重进页面后就失效了，有 storageKey 时换回稳定地址。
                if (next.storageKey && (!next.url || next.url.startsWith("blob:"))) next.url = storageFileUrl(next.storageKey);
                if (next.zipStorageKey && (!next.zipUrl || next.zipUrl.startsWith("blob:"))) next.zipUrl = storageFileUrl(next.zipStorageKey);
                  if (next.status === "pending" && !next.jobId && !next.meta?.submitId) {
                      next.status = "failed";
                      next.error = "生成已中断，请重试";
                  }
                return next;
            });
        const nextVideos = normalizeMedia(log.videos || []);
        const nextFiles = normalizeMedia(log.files || []);
        const nextAudios = normalizeMedia(log.audios || []);
        videosRef.current = nextVideos;
        filesRef.current = nextFiles;
        audiosRef.current = nextAudios;
        setVideos(videosRef.current);
        setFiles(filesRef.current);
        setAudios(audiosRef.current);
        const changed = (log.videos || []).some((item, index) => item !== nextVideos[index]) || (log.files || []).some((item, index) => item !== nextFiles[index]) || (log.audios || []).some((item, index) => item !== nextAudios[index]);
        if (changed) {
            const next = { ...log, videos: nextVideos, files: nextFiles, audios: nextAudios };
            logsRef.current = logsRef.current.map((entry) => (entry.id === log.id ? next : entry));
            void logStore.setItem(log.id, compactImageLogTraces(next));
        }
        mediaLogIdRef.current = log.videos?.length || log.files?.length || log.audios?.length ? activeLogId : null;
    }, [activeLogId, logs]);
    // 同步图片请求没有 task，切页后会在旧实例后台完成；监听落库事件，把最终结果同步回新页面。
    useEffect(() => {
        const onImageLogUpdated = (event: Event) => {
            const incoming = (event as CustomEvent<GenerationLog>).detail;
            if (!incoming?.id) return;
            const current = logsRef.current;
            const existing = current.find((entry) => entry.id === incoming.id);
            if (!existing) {
                setLogState([incoming, ...current]);
                return;
            }
            const incomingItems = new Map(incoming.items.map((item) => [item.id, item]));
            const items = existing.items.map((item) => incomingItems.get(item.id) ?? item);
            const existingIds = new Set(existing.items.map((item) => item.id));
            for (const item of incoming.items) if (!existingIds.has(item.id)) items.push(item);
            const merged = finalizeImageLog({ ...existing, items });
            setLogState(current.map((entry) => (entry.id === merged.id ? merged : entry)));
        };
        window.addEventListener("fcwx:image-log-updated", onImageLogUpdated);
        return () => window.removeEventListener("fcwx:image-log-updated", onImageLogUpdated);
    }, [setLogState]);
    // 旧页面卸载后，视频/文件/音频请求会继续在后台跑；监听它们写回的最新记录，避免新页面一直停在生成中。
    useEffect(() => {
        const onMediaLogUpdated = (event: Event) => {
            const log = (event as CustomEvent<GenerationLog>).detail;
            if (!log?.id || log.id !== activeLogId) return;
            // 只合并媒体数组，避免旧实例的整份日志覆盖当前页面刚追加的图片结果。
            setLogState(logsRef.current.map((entry) => (entry.id === log.id ? finalizeImageLog({ ...entry, videos: log.videos, files: log.files, audios: log.audios }) : entry)));
        };
        window.addEventListener("fcwx:media-log-updated", onMediaLogUpdated);
        return () => window.removeEventListener("fcwx:media-log-updated", onMediaLogUpdated);
    }, [activeLogId, setLogState]);
    const repairingRef = useRef(new Set<string>());
    const repairedRef = useRef(new Set<string>());
    const repairLogImages = useCallback(
        (log: GenerationLog) => {
            for (const item of log.items) {
                const image = item.image;
                if (!image || image.storageKey) continue;
                if (!/^https?:\/\//i.test(image.dataUrl || "")) continue;
                const key = `${log.id}:${item.id}`;
                if (repairingRef.current.has(key) || repairedRef.current.has(key)) continue;
                repairingRef.current.add(key);
                void uploadImage(image.dataUrl, {
                    title: (log.prompt || "").slice(0, 80),
                    source: "generated",
                    // 自己定 key，重复补转存不会产生多份文件。
                    storageKey: `image:${nanoid()}`,
                    metadata: { logId: log.id, itemId: item.id, repaired: true },
                })
                    .then((stored) => {
                        repairedRef.current.add(key);
                        patchItem(log.id, item.id, {
                            image: { ...image, dataUrl: stored.url, storageKey: stored.storageKey, width: stored.width, height: stored.height, bytes: stored.bytes, mimeType: stored.mimeType },
                            importError: undefined,
                        });
                    })
                    .catch((error) => {
                        repairedRef.current.add(key);
                        patchItem(log.id, item.id, { importError: error instanceof Error ? error.message : "补转存失败" });
                    })
                    .finally(() => {
                        repairingRef.current.delete(key);
                        const latest = logsRef.current.find((entry) => entry.id === log.id);
                        if (latest) void logStore.setItem(latest.id, compactImageLogTraces(latest));
                    });
            }
        },
        [patchItem],
    );

    // 打开（或切回）某条记录时补一次。
    useEffect(() => {
        if (!activeLogId) return;
        const log = logsRef.current.find((entry) => entry.id === activeLogId);
        if (log) repairLogImages(log);
    }, [activeLogId, repairLogImages]);

    // 用户模型分组：进入页面拉一次，图片模型选择器按分组展示。
    useEffect(() => {
        void useUserModelStore.getState().load();
    }, []);

    // 用户模型存在、但当前值还是渠道模型时，默认选第一个用户模型。
    useEffect(() => {
        if (!configLoaded || !userModelsLoaded || channelMode.image) return;
        const current = effectiveConfig.imageModel || effectiveConfig.model;
        // 指向已删除的用户模型：清掉旧值，避免选择器显示一个不存在的模型。
        if (isUserModelValue(current) && !findUserModel(userModelGroups, current)) {
            updateConfig("imageModel", "");
            return;
        }
        // 这个能力没配用户模型：清掉旧值（可能是渠道模型），选择器显示占位。
        if (!imageUserGroups.length) {
            if (current) updateConfig("imageModel", "");
            return;
        }
        if (isUserModelValue(current)) return;
        // 已有有效选择时保留管理员默认值或用户上次选择。
        if (current) return;
        updateConfig("imageModel", imageUserGroups[0].options[0].value);
    }, [configLoaded, imageUserGroups, effectiveConfig.imageModel, effectiveConfig.model, channelMode.image, userModelGroups, userModelsLoaded]);

    useEffect(() => {
        if (!configLoaded || !userModelsLoaded || channelMode.video) return;
        const current = effectiveConfig.videoModel || effectiveConfig.model;
        // 指向已删除的用户模型：清掉旧值，避免选择器显示一个不存在的模型。
        if (isUserModelValue(current) && !findUserModel(userModelGroups, current)) {
            updateConfig("videoModel", "");
            return;
        }
        // 这个能力没配用户模型：清掉旧值（可能是渠道模型），选择器显示占位。
        if (!videoUserGroups.length) {
            if (current) updateConfig("videoModel", "");
            return;
        }
        if (isUserModelValue(current)) return;
        // 已有有效选择时保留管理员默认值或用户上次选择。
        if (current) return;
        updateConfig("videoModel", videoUserGroups[0].options[0].value);
    }, [configLoaded, videoUserGroups, effectiveConfig.videoModel, effectiveConfig.model, channelMode.video, userModelGroups, userModelsLoaded]);

    useEffect(() => {
        if (!configLoaded || !userModelsLoaded || channelMode.file) return;
        const current = effectiveConfig.fileModel || effectiveConfig.model;
        // 指向已删除的用户模型：清掉旧值，避免选择器显示一个不存在的模型。
        if (isUserModelValue(current) && !findUserModel(userModelGroups, current)) {
            updateConfig("fileModel", "");
            return;
        }
        // 这个能力没配用户模型：清掉旧值（可能是渠道模型），选择器显示占位。
        if (!fileUserGroups.length) {
            if (current) updateConfig("fileModel", "");
            return;
        }
        if (isUserModelValue(current)) return;
        // 已有有效选择时保留管理员默认值或用户上次选择。
        if (current) return;
        updateConfig("fileModel", fileUserGroups[0].options[0].value);
    }, [configLoaded, fileUserGroups, effectiveConfig.fileModel, effectiveConfig.model, channelMode.file, userModelGroups, userModelsLoaded]);

    useEffect(() => {
        if (!configLoaded || !userModelsLoaded || channelMode.audio) return;
        const current = effectiveConfig.audioModel || effectiveConfig.model;
        // 指向已删除的用户模型：清掉旧值，避免选择器显示一个不存在的模型。
        if (isUserModelValue(current) && !findUserModel(userModelGroups, current)) {
            updateConfig("audioModel", "");
            return;
        }
        // 这个能力没配用户模型：清掉旧值（可能是渠道模型），选择器显示占位。
        if (!audioUserGroups.length) {
            if (current) updateConfig("audioModel", "");
            return;
        }
        if (isUserModelValue(current)) return;
        // 已有有效选择时保留管理员默认值或用户上次选择。
        if (current) return;
        updateConfig("audioModel", audioUserGroups[0].options[0].value);
    }, [configLoaded, audioUserGroups, effectiveConfig.audioModel, effectiveConfig.model, channelMode.audio, userModelGroups, userModelsLoaded]);

    // 历史会话与图片创作页共用同一份日志，两边看到的是同一条记录。
    useEffect(() => {
        const loaded: GenerationLog[] = [];
        void logStore
            .iterate((log) => {
                loaded.push(log);
            })
            .then(() => {
                setLogState(loaded.sort((a, b) => b.createdAt - a.createdAt));
                setLogsLoaded(true);
            })
            .catch(() => undefined);
        return () => {
            unmountingRef.current = true;
            // 图片任务由服务端持有：卸载时只停本地的等待，jobId 已经落库，回来按 jobId 续上。
            // 视频/文件/音频保持旧实例后台等待，完成后通过 fcwx:media-log-updated 推给新页面。
            itemAbortsRef.current.forEach((controller, key) => {
                if (key.startsWith("media:")) return;
                controller.abort();
            });
        };
    }, [setLogState]);

    /*
     * 保持会话：只要这个标签页里存过，就恢复上次选中的那条。
     * 刷新、切到别的菜单再回来都算同一个会话；换账号不恢复，点「新建」才清空。
     * 注意不要用 performance 的 navigation type 判断——那是「文档加载」的类型，
     * 一次刷新之后它就一直是 reload，区分不了后续的客户端路由跳转。
     */
    useEffect(() => {
        if (restoreReady || !userId || !logsLoaded) return;
        const stored = readStoredSession();
        setRestoreReady(true);
        if (!stored || stored.userId !== userId) {
            clearStoredSession();
            return;
        }
        if (logs.some((log) => log.id === stored.logId)) selectLog(stored.logId);
        else clearStoredSession();
        // selectLog 定义在下方，放进依赖数组会在渲染期触发 TDZ，这里按需调用即可。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [restoreReady, userId, logs, logsLoaded]);

    // 草稿恢复必须在历史记录还原之后执行，否则会被 selectLog 里的空参考图覆盖。
    useEffect(() => {
        if (!restoreReady || draftRestoredRef.current || !userId) return;
        draftRestoredRef.current = true;
        const draft = readStoredDraft();
        if (draft && draft.userId === userId) {
            setMode(draft.mode);
            setFileKind(draft.fileKind);
            // 草稿里有内容才覆盖；空草稿不要清掉历史记录刚还原出来的参考图。
            const hasContent = Boolean(Object.values(draft.prompts).some((value) => value.trim()) || draft.references.length || draft.videoRefs.length || draft.audioRefs.length);
            if (hasContent) {
                setPromptsByMode(draft.prompts);
                setReferences(draft.references);
                setVideoRefs(draft.videoRefs);
                setAudioRefs(draft.audioRefs);
            }
        }
        setDraftReady(true);
    }, [restoreReady, userId]);

    // 状态变化就存草稿：只存已经落到服务端的图片（storageKey/URL），
    // 避免把 base64 塞进 sessionStorage 撑爆配额。
    useEffect(() => {
        if (!draftReady || !userId) return;
        const timer = window.setTimeout(() => {
            const persistableReferences = references.filter((reference) => !String(reference.dataUrl || "").startsWith("data:"));
            sessionStorage.setItem(
                DRAFT_KEY,
                JSON.stringify({
                    userId,
                    mode,
                    prompts: promptsByMode,
                    references: persistableReferences,
                    videoRefs,
                    audioRefs,
                    fileKind,
                }),
            );
        }, 300);
        return () => window.clearTimeout(timer);
    }, [draftReady, userId, mode, promptsByMode, references, videoRefs, audioRefs, fileKind]);
    // 选中变化就记下来；「新建」后清空。
    useEffect(() => {
        if (!restoreReady || !userId) return;
        if (activeLogId) sessionStorage.setItem(ACTIVE_SESSION_KEY, JSON.stringify({ userId, logId: activeLogId }));
        else clearStoredSession();
    }, [restoreReady, userId, activeLogId]);

    const activeLog = logs.find((log) => log.id === activeLogId) ?? null;
    const items = activeLog?.items ?? [];
    // 上一项提交结果还没确认（有 submitId、没有 jobId）时禁止主按钮再开新 submitId，避免旧任务晚到+新任务双扣。
    // 未确认提交按全局所有记录、所有媒体类型检查：切到“新建”或别的模式也不能绕过幂等保护再开新 submitId。
    const hasUnresolvedSubmission = hasUnresolvedSubmissions(logsRef.current, [videos, files, audios]);
    const submitFeedback = submissionState ? submissionFeedback(submissionState.phase, Math.max(0, submitTick - submissionState.startedAt)) : null;
    useEffect(() => {
        if (typeof navigator === "undefined") return;
        const update = () => setIsOnline(navigator.onLine);
        update();
        window.addEventListener("online", update);
        window.addEventListener("offline", update);
        return () => {
            window.removeEventListener("online", update);
            window.removeEventListener("offline", update);
        };
    }, []);

    // 只在提交/核对期间每 250ms 刷新一次提示文案；定时只改文案，不触发任何网络重发。
    useEffect(() => {
        if (!submissionState || !["preparing", "submitting", "verifying"].includes(submissionState.phase)) return;
        setSubmitTick(Date.now());
        const timer = window.setInterval(() => setSubmitTick(Date.now()), 250);
        return () => window.clearInterval(timer);
    }, [submissionState?.phase, submissionState?.startedAt]);

    // 落库的日志只保留 storageKey，历史会话的图片要在打开时才解析出可访问地址。
    useEffect(() => {
        if (!activeLogId) return;
        const log = logsRef.current.find((entry) => entry.id === activeLogId);
        const missing = log?.items.filter((item) => item.image && !item.image.dataUrl && item.image.storageKey) ?? [];
        if (!missing.length) return;
        let cancelled = false;
        void Promise.all(missing.map(async (item) => ({ itemId: item.id, url: await resolveImageUrl(item.image!.storageKey, "") }))).then((resolved) => {
            if (cancelled) return;
            patchLog(activeLogId, (entry) => ({
                ...entry,
                items: entry.items.map((item) => {
                    const hit = resolved.find((row) => row.itemId === item.id);
                    return hit?.url && item.image ? { ...item, image: { ...item.image, dataUrl: hit.url } } : item;
                }),
            }));
        });
        return () => {
            cancelled = true;
        };
    }, [activeLogId, patchLog]);

    useEffect(() => {
        const el = scrollRef.current;
        if (el) el.scrollTop = el.scrollHeight;
    }, [items.length, activeLogId]);

    // 每条结果一个 AbortController：可以单独取消，也能被全局停止一起中断。
    const itemAbortsRef = useRef(new Map<string, AbortController>());
    // 用户主动取消过的条目：和「切页面卸载」区分开，前者标记失败，后者保留任务等待恢复。
    const itemCanceledRef = useRef(new Set<string>());
    // 同一个源任务的 MJ 动作正在提交/等待时，不允许再点其它动作（避免连点重复建任务、重复扣点）。
    const mjActionBusyRef = useRef(new Set<string>());
    // 区分「用户点停止」和「切页面导致的卸载中断」：后者保留任务，回来能续上。
    const explicitStopRef = useRef(false);
    const itemController = (key: string) => {
        const controller = new AbortController();
        itemAbortsRef.current.set(key, controller);
        return controller;
    };
    const releaseItemController = (key: string) => itemAbortsRef.current.delete(key);
    const cancelItems = (keys: string[]) => keys.forEach((key) => itemAbortsRef.current.get(key)?.abort());

    // 取消请求去重：同一个 job 同时只允许一个取消请求；结果统一按服务端终态落地。
    const cancelInFlightRef = useRef(new Set<string>());

    /**
     * 取消一个已提交的图片任务：只发一次取消请求，按服务端返回的终态落地。
     * - succeeded：任务在取消前已完成，正常展示结果（多图 / mj / byok 一并处理）
     * - cancelled：显示已取消
     * - failed：显示真实失败原因
     * - 请求异常或服务端尚未到终态：保留 jobId 等待恢复查询，不能直接判失败
     */
    const cancelSubmittedImageJob = async (logId: string, itemId: string, jobId: string) => {
        if (cancelInFlightRef.current.has(jobId)) return;
        cancelInFlightRef.current.add(jobId);
        const current = () => logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
        try {
            for (let attempt = 0; ; attempt += 1) {
                let job: GenerationJobView | null = null;
                let requestFailed = false;
                try {
                    job = await cancelGenerationJob(jobId);
                } catch {
                    requestFailed = true;
                }
                const item = current();
                if (!item) return;
                if (job?.status === "succeeded") {
                    const receivedAt = Date.now();
                    const durationMs = Math.max(0, receivedAt - (item.taskCreatedAt || receivedAt));
                    patchItem(logId, itemId, { status: "rendering", progress: 100, cancelPending: false, resultReceivedAt: receivedAt, waitingDurationMs: durationMs });
                    applyImageJobSuccess(logId, itemId, job, durationMs);
                    persistLog(logId);
                    return;
                }
                if (job?.status === "failed") {
                    patchItem(logId, itemId, { status: "failed", error: generationJobFailure(job), notice: undefined, cancelPending: false });
                    persistLog(logId);
                    return;
                }
                if (job?.status === "cancelled") {
                    patchItem(logId, itemId, { status: "failed", error: "已取消生成", notice: undefined, cancelPending: false });
                    persistLog(logId);
                    return;
                }
                // 取消接口异常或仍 running/queued：保留 jobId + cancelPending，按退避自动重试取消；
                // 只有服务端明确 cancelled/failed 才落终态，succeeded 则正常展示结果。
                const delay = IMAGE_CANCEL_RETRY_DELAYS_MS[attempt];
                if (delay === undefined) {
                    patchItem(logId, itemId, {
                        status: "waiting",
                        cancelPending: true,
                        error: "取消确认失败，请稍后再次点击取消或刷新页面",
                        notice: undefined,
                    });
                    persistLog(logId);
                    return;
                }
                patchItem(logId, itemId, {
                    status: "waiting",
                    cancelPending: true,
                    error: undefined,
                    // 保持原有等待文案，后台退避重试取消；只有确认终态或重试耗尽才改变结果。
                    notice: QUERY_PAUSE_NOTICE,
                });
                persistLog(logId);
                await new Promise<void>((resolve) => setTimeout(resolve, delay));
            }
        } finally {
            cancelInFlightRef.current.delete(jobId);
        }
    };

    /** 图片结果统一走「提交后端任务并等待」入口，本地不再轮询上游或转存。 */
    const runSlot = async (logId: string, itemId: string, text: string, config: AiConfig, refs: ReferenceImage[], globalSignal: AbortSignal, mask?: ReferenceImage, submitId?: string, onAccepted?: () => void, slotState?: { submitted: boolean; uncertain: boolean; error: string; nonRetryable: boolean }) => {
        // 同一次 generate 的候选判断使用自己的局部状态；旧任务完成时不能覆盖新任务的全局引用。
        const slot = slotState || { submitted: false, uncertain: false, error: "", nonRetryable: false };
        const markSubmitted = () => {
            slot.submitted = true;
        };
        const markUncertain = (message: string) => {
            slot.uncertain = true;
            slot.error = message;
        };
        const markError = (message: string, nonRetryable: boolean) => {
            slot.error = message;
            if (nonRetryable) slot.nonRetryable = true;
        };
        const key = `${logId}:${itemId}`;
        const controller = itemController(key);
        const signal = controller.signal;
        const onGlobalAbort = () => controller.abort();
        globalSignal.addEventListener("abort", onGlobalAbort, { once: true });
        if (globalSignal.aborted) controller.abort();
        const startedAt = Date.now();
        let postStarted = false;
        patchItem(logId, itemId, { status: "creating", syncPending: false, jobId: undefined, task: undefined, taskCreatedAt: startedAt, waitingDurationMs: 0, renderDurationMs: 0, error: undefined, notice: "正在提交…", mj: undefined });
        try {
            // 服务端持有任务：提交后由后端重放上游请求、轮询、转存结果并结算点数，前端只等终态。
            const outcome = await requestImageJob(config, text, refs, mask, {
                signal,
                submitId,
                onPostStarted: () => {
                    postStarted = true;
                },
                onProgress: (job) => {
                    const current = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
                    if (current?.jobId === job.id && current.progress === job.progress) return;
                    patchItem(logId, itemId, { progress: job.progress, jobId: job.id });
                },
                onSubmitted: (job) => {
                    // 拿到 jobId 说明任务已建立（服务端已扣点）：主循环据此判断不再换候选渠道。
                    markSubmitted();
                    // 先把 jobId 落进记录：切页/刷新回来后靠它继续读取同一个任务。
                    // byok 标记让结果卡片知道这次扣的是用户自己的 MOAI 余额；每次都以本次任务为准（重试可能换了计费来源）。
                    const currentMeta = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId)?.requestMeta || {};
                    patchItem(logId, itemId, {
                        status: "waiting",
                        jobId: job.id,
                        task: undefined,
                        progress: job.progress,
                        taskCreatedAt: startedAt,
                        waitingDurationMs: 0,
                        renderDurationMs: 0,
                        error: undefined,
                        requestMeta: { ...currentMeta, byok: Boolean(job.byok), ...(job.midjourneyMode ? { midjourneyMode: job.midjourneyMode } : {}) },
                    });
                    persistLog(logId);
                    onAccepted?.();
                },
            });
            const receivedAt = Date.now();
            const durationMs = Math.max(0, receivedAt - startedAt);
            patchItem(logId, itemId, { status: "rendering", progress: 100, resultReceivedAt: receivedAt, waitingDurationMs: durationMs });
            applyImageJobSuccess(logId, itemId, outcome.job, durationMs);
            return true;
        } catch (error) {
              if (isSubmissionUncertain(error)) {
                  // 已经发出 POST 但没拿到回执：不能当失败，也不能换候选/换请求重发。
                  markUncertain(error instanceof Error ? error.message : "提交结果待确认");
                  patchItem(logId, itemId, { status: "creating", jobId: undefined, error: undefined, notice: "提交结果核对中…" });
                  persistLog(logId);
                  return false;
              }
              if (error instanceof GenerationSubmissionError && error.kind === "expired") {
                  markError(error.message, true);
                  patchItem(logId, itemId, { status: "failed", error: error.message, notice: undefined });
                  persistLog(logId);
                  return false;
              }
              if (error instanceof GenerationSubmissionError && error.kind === "conflict" && submitId) {
                  // 同键 409 说明服务端已有该键的记录；不能直接换新 submitId 再建一个。
                  // 先按原键查询原任务，能查到就接回；查不到/查询异常都保持待确认，交给主循环的只读核对。
                  let recovered: GenerationJobView | null = null;
                  try {
                      recovered = await getGenerationJobBySubmitId(submitId);
                  } catch (lookupError) {
                      if (lookupError instanceof GenerationSubmissionError && lookupError.kind === "expired") {
                          markError(lookupError.message, true);
                          patchItem(logId, itemId, { status: "failed", error: lookupError.message, notice: undefined });
                          persistLog(logId);
                          return false;
                      }
                      markUncertain(error.message);
                      patchItem(logId, itemId, { status: "creating", jobId: undefined, error: undefined, notice: "提交结果核对中…" });
                      persistLog(logId);
                      return false;
                  }
                    if (recovered) {
                        markSubmitted();
                        patchItem(logId, itemId, { status: "waiting", jobId: recovered.id, progress: recovered.progress, notice: undefined, error: undefined, taskCreatedAt: Date.now() });
                        persistLog(logId);
                        if (itemCanceledRef.current.has(`${logId}:${itemId}`)) {
                            void cancelSubmittedImageJob(logId, itemId, recovered.id);
                            return true;
                        }
                        onAccepted?.();
                      void refreshImageItem(logId, itemId);
                      return true;
                  }
                  markUncertain("提交标识已被使用，正在核对原任务");
                  patchItem(logId, itemId, { status: "creating", jobId: undefined, error: undefined, notice: "提交结果核对中…" });
                  persistLog(logId);
                  return false;
              }
              if (signal.aborted) {
                const current = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
                const plan = planInterruptedImageItem({ explicitStop: explicitStopRef.current, itemCanceled: itemCanceledRef.current.has(key), hasJobId: Boolean(current?.jobId), postStarted });
                // 主动停止/取消单条：取消请求与终态处理统一交给 cancelSubmittedImageJob（只发一次，按服务端终态落地）；
                // 切页面只停本地等待，保留 jobId 回来续上。
                if (plan.cancelBackend && current?.jobId) {
                    void cancelSubmittedImageJob(logId, itemId, current.jobId);
                    return false;
                }
                patchItem(logId, itemId, { status: plan.status, error: plan.error, notice: plan.notice, cancelPending: "cancelPending" in plan ? plan.cancelPending : false });
                persistLog(logId);
                return false;
            }
            const message2 = error instanceof Error ? error.message : "生成失败";
            // 点数不足 / 内容拒绝这类错误换渠道也没用，标记后主循环会直接停。
            markError(message2, isNonRetryableGenerationError(error));
            // 只是查不到任务状态时，服务端任务可能还在跑：保留 jobId 标成 waiting，
            // 让「回来自动续上」的恢复逻辑接着查，不要判成生成失败。
            const current = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
            if (isGenerationUnfinishedError(error) && current?.jobId) {
                patchItem(logId, itemId, { status: "waiting", error: undefined, notice: QUERY_PAUSE_NOTICE });
            } else {
                patchItem(logId, itemId, { status: "failed", error: message2, notice: undefined });
            }
            persistLog(logId);
            return false;
        } finally {
            globalSignal.removeEventListener("abort", onGlobalAbort);
            itemCanceledRef.current.delete(key);
            releaseItemController(key);
        }
    };

    /** 刷新单个图片结果：按记录里的 jobId 重新读取后端任务状态。 */
    const refreshImageItem = async (logId: string, itemId: string) => {
        const log = logsRef.current.find((entry) => entry.id === logId);
        const item = log?.items.find((entry) => entry.id === itemId);
        if (!log || !item?.jobId || !canPollImageItem(item)) return;
        const key = `${logId}:${itemId}`;
        if (itemAbortsRef.current.has(key)) return;
        const controller = itemController(key);
        patchItem(logId, itemId, { status: "waiting", notice: undefined });
        try {
            // 直接复用带重试的轮询：恢复入口先自己读一次的话，这一次 GET
            // 恰好网络抖动就会进 catch 把记录持久化成 failed，而此时后台任务
            // 可能仍在正常生成并扣费，canPollImageItem 之后又拒绝恢复。
            const job = await waitGenerationJob(item.jobId, {
                signal: controller.signal,
                onProgress: (next) => {
                    if (next.progress === item.progress) return;
                    patchItem(logId, itemId, { progress: next.progress });
                },
            });
            if (job.status === "succeeded") {
                const receivedAt = Date.now();
                const durationMs = Math.max(0, receivedAt - (item.taskCreatedAt || log.createdAt));
                patchItem(logId, itemId, { status: "rendering", progress: 100, resultReceivedAt: receivedAt, waitingDurationMs: durationMs });
                // 恢复路径同样补齐多图结果（按 storageKey 去重），并校正 byok 计费来源。
                applyImageJobSuccess(logId, itemId, job, durationMs);
            } else {
                patchItem(logId, itemId, { status: "failed", error: generationJobFailure(job), notice: undefined });
                persistLog(logId);
            }
        } catch (error) {
            if (controller.signal.aborted) {
                if (explicitStopRef.current || itemCanceledRef.current.has(key)) {
                    // 取消请求与终态处理统一走 cancelSubmittedImageJob：若服务端其实已完成，要恢复结果而不是标已取消。
                    void cancelSubmittedImageJob(logId, itemId, item.jobId);
                }
                return;
            }
            // 查询不通不等于任务失败：保留 jobId 标成 waiting，
            // 让下次进入页面时还能重新接管（后台可能已经成功）。
            if (isGenerationUnfinishedError(error) && item.jobId) {
                patchItem(logId, itemId, { status: "waiting", error: undefined, notice: QUERY_PAUSE_NOTICE });
            } else {
                patchItem(logId, itemId, { status: "failed", error: error instanceof Error ? error.message : "刷新失败", notice: undefined });
            }
            persistLog(logId);
        } finally {
            itemCanceledRef.current.delete(key);
            releaseItemController(key);
        }
    };

    /** 取消单条图片生成：取消请求与终态处理统一走 cancelSubmittedImageJob（只发一次）。 */
    const cancelImageItem = (logId: string, itemId: string) => {
        const key = `${logId}:${itemId}`;
        const item = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
        itemCanceledRef.current.add(key);
        if (itemAbortsRef.current.has(key)) {
            // 有本地等待：只中断等待，由等待分支统一取消一次并按服务端终态落地。
            cancelItems([key]);
            return;
        }
        if (item?.jobId) {
            void cancelSubmittedImageJob(logId, itemId, item.jobId).finally(() => itemCanceledRef.current.delete(key));
            return;
        }
        if (item?.status === "creating" && item.requestMeta?.submitId) {
            // 刷新后没有本地 controller 的未确认提交：保留 creating + cancelPending，由恢复 effect 按 submitId 查到后补取消。
            deleteItemCancelKey(logId, itemId);
            patchItem(logId, itemId, { status: "creating", cancelPending: true, error: undefined, notice: "取消待确认：正在按提交标识核对原任务…" });
            persistLog(logId);
            return;
        }
        // 没有在途等待（例如刚打开记录还没开始刷新）时直接落失败，避免继续显示生成中。
        patchItem(logId, itemId, { status: "failed", error: "已取消生成", notice: undefined });
        persistLog(logId);
    };

    // 刷新/重进页面时，把记录里没跑完的图片任务续上（否则记录会一直停在「生成中」）。
    const resumedImageItemsRef = useRef(new Set<string>());
    useEffect(() => {
        const log = logsRef.current.find((entry) => entry.id === activeLogId);
        if (!log || !configLoaded) return;
        for (const item of log.items) {
            if (!item.jobId || !canPollImageItem(item)) continue;
            const key = `${log.id}:${item.id}`;
            if (resumedImageItemsRef.current.has(key) || itemAbortsRef.current.has(key)) continue;
            resumedImageItemsRef.current.add(key);
            void refreshImageItem(log.id, item.id);
        }
    }, [activeLogId, configLoaded, logs, imageRecoveryTick]);

    // 刷新/重进页面时，没有 jobId 但有 submitId 的条目：用同一个 submitId 持续只读核对，
    // 找回服务端已建但前端没收到回执的任务；404 只是“此刻还没查到”，不能立即判失败。
    const recoveredSubmitItemsRef = useRef(new Set<string>());
    const deleteItemCancelKey = (logId: string, itemId: string) => {
        const item = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
        const submitId = item?.requestMeta?.submitId;
        if (submitId) recoveredSubmitItemsRef.current.delete(`${logId}:${itemId}:${submitId}`);
    };
    const submitRecheckTimersRef = useRef(new Set<number>());
    useEffect(() => () => {
        submitRecheckTimersRef.current.forEach((timer) => window.clearTimeout(timer));
        submitRecheckTimersRef.current.clear();
    }, []);
    useEffect(() => {
        if (!configLoaded || submitLockRef.current) return;
        // 全局扫描所有记录的未确认图片提交：即使用户切到别的记录/模式也要继续按 submitId 核对。
        for (const log of logsRef.current) {
        for (const item of log.items) {
            const submitId = item.requestMeta?.submitId;
            if (!submitId || item.jobId) continue;
            const uncertain = item.status === "creating" || (item.status === "failed" && /提交结果待确认|无法确认提交结果/.test(item.error || ""));
            if (!uncertain) continue;
            const key = `${log.id}:${item.id}:${submitId}`;
            if (recoveredSubmitItemsRef.current.has(key) || itemAbortsRef.current.has(`${log.id}:${item.id}`)) continue;
            recoveredSubmitItemsRef.current.add(key);
            void (async () => {
                const wait = (ms: number) => new Promise<void>((resolve) => {
                    const timer = window.setTimeout(() => {
                        submitRecheckTimersRef.current.delete(timer);
                        resolve();
                    }, ms);
                    submitRecheckTimersRef.current.add(timer);
                });
                // 同一页面有限次数退避核对：30s 核对窗口 × 3 轮，轮间等待 15s / 30s；每次重查前确认条目仍是未确认态。
                const backoff = [15_000, 30_000];
                for (let round = 0; round < 3; round += 1) {
                    if (unmountingRef.current) return;
                    const current = logsRef.current.find((entry) => entry.id === log.id)?.items.find((entry) => entry.id === item.id);
                    if (!current || current.jobId || current.status !== "creating") return;
                    const canceling = Boolean(current.cancelPending);
                    patchItem(log.id, item.id, {
                        status: "creating",
                        error: undefined,
                        notice: round === 0
                            ? canceling ? "取消待确认：正在核对原提交…" : "提交结果核对中…"
                            : canceling ? `取消待确认，正在继续核对（${round + 1}/3）…` : `提交结果待确认，正在继续核对（${round + 1}/3）…`,
                    });
                    persistLog(log.id);
                    const result = await pollGenerationBySubmitId(submitId, { timeoutMs: 30_000, intervalMs: 1_500 });
                    if (result.status === "found") {
                        void removePendingGeneration(submitId);
                        const latest = logsRef.current.find((entry) => entry.id === log.id)?.items.find((entry) => entry.id === item.id);
                        const shouldCancel = Boolean(latest?.cancelPending);
                        patchItem(log.id, item.id, { status: "waiting", jobId: result.job.id, progress: result.job.progress, notice: undefined, error: undefined, cancelPending: false, taskCreatedAt: Date.now() });
                        persistLog(log.id);
                        // 主动停止后迟到的原任务：先补取消，由 cancelSubmittedImageJob 按服务端终态落地。
                        if (shouldCancel) void cancelSubmittedImageJob(log.id, item.id, result.job.id);
                        else void refreshImageItem(log.id, item.id);
                        return;
                    }
                    if (result.status === "expired") {
                        patchItem(log.id, item.id, { status: "failed", error: "原提交已过期，请重新发起", notice: undefined, cancelPending: false });
                        persistLog(log.id);
                        return;
                    }
                    if (round < backoff.length) {
                        patchItem(log.id, item.id, { status: "creating", error: undefined, notice: canceling ? "取消待确认：暂未查到任务，稍后自动继续核对…" : "提交结果待确认，稍后自动继续核对…" });
                        persistLog(log.id);
                        await wait(backoff[round]);
                    }
                }
                if (!unmountingRef.current) {
                    // 仍未确认：保持可恢复状态和 submitId，不判失败、不释放为新提交；刷新后重新开始核对。
                    const latest = logsRef.current.find((entry) => entry.id === log.id)?.items.find((entry) => entry.id === item.id);
                    patchItem(log.id, item.id, { status: "creating", error: undefined, notice: latest?.cancelPending ? "取消待确认：暂未查到任务，请刷新页面继续核对" : "提交结果待确认，请刷新页面继续核对" });
                    persistLog(log.id);
                }
            })();
        }
        }
    }, [activeLogId, configLoaded, logs, imageRecoveryTick]);

    // 刷新/切页后内存锁会丢失：执行动作前还要检查记录里是否已有同一源任务的未完成动作（等待中/执行中）。
    const hasPendingMjAction = (logId: string, taskId: string, excludeItemId?: string) => {
        const log = logsRef.current.find((entry) => entry.id === logId);
        return Boolean(
            log?.items.some(
                (item) =>
                    item.id !== excludeItemId &&
                    item.mjAction?.taskId === taskId &&
                    (["waiting", "rendering"].includes(item.status) || (item.status === "creating" && Boolean(item.jobId))),
            ),
        );
    };

    /** 失败重试：用当前模型和参数重跑这一条。 */
    const retryImageItem = async (logId: string, itemId: string) => {
        const log = logsRef.current.find((entry) => entry.id === logId);
        const item = log?.items.find((entry) => entry.id === itemId);
        if (!log || !item) return;
        if (item.error && (/REQUIRES_REVIEW/.test(item.error) || (/待确认/.test(item.error) && item.jobId))) {
            message.warning("任务结果待确认，请保留任务号并联系管理员核对，不要重复提交");
            return;
        }
        const retryKey = `${logId}:${itemId}`;
        if (itemAbortsRef.current.has(retryKey)) return;
        // Midjourney 动作失败后重试：按保存的动作参数（taskId/customId）重新提交动作，
        // 不能退化成用当前会话提示词重新生成一张普通图片。
        if (item.mjAction) {
            const busyKey = `${logId}:${item.mjAction.taskId}`;
            if (mjActionBusyRef.current.has(busyKey) || hasPendingMjAction(logId, item.mjAction.taskId, itemId)) {
                message.warning("上一个动作还在执行中，请稍候");
                return;
            }
            mjActionBusyRef.current.add(busyKey);
            try {
                const target = await resolveMjActionTarget();
                if (!target) return;
                const retryStartedAt = Date.now();
                patchItem(logId, itemId, {
                    status: "creating",
                    jobId: undefined,
                    progress: 0,
                    error: undefined,
                    notice: undefined,
                    image: undefined,
                    mj: undefined,
                    taskCreatedAt: retryStartedAt,
                    waitingDurationMs: 0,
                    renderDurationMs: 0,
                    requestMeta: { ...(item.requestMeta || {}), userModelId: target.userModelId, byok: undefined, submitId: item.jobId ? createSubmitId() : item.requestMeta?.submitId || createSubmitId() },
                });
                persistLog(logId);
                await executeMjAction(logId, itemId, item.mjAction, target, retryStartedAt);
            } finally {
                mjActionBusyRef.current.delete(busyKey);
            }
            return;
        }
        const target = effectiveConfig.imageModel || effectiveConfig.model;
        const gate = userModelGate("image", target);
        if (gate) {
            message.warning(gate);
            return;
        }
        // 用户模型要先把候选渠道解析出来，直接拿 um: 去请求会报「渠道不可用」。
        const retryUserModelId = isUserModelValue(target) ? userModelIdOf(target) : "";
        const retryCandidates = isUserModelValue(target) ? await resolveUserModelCandidates(retryUserModelId) : [];
        const attempts = isUserModelValue(target) ? retryCandidates.map((candidate) => candidate.modelId) : [target];
        if (!attempts.length) {
            message.error("这个模型暂时没有可用渠道，请联系管理员");
            return;
        }
        const retrySlotState = { submitted: false, uncertain: false, error: "", nonRetryable: false };
        const retryMode: MidjourneySpeed = item.requestMeta?.midjourneyMode === "fast" ? "fast" : "relax";
        // 没拿到 jobId 的失败（含“提交结果待确认”）复用原 submitId：同键同请求会返回原任务或安全地新建；
        // 已有 jobId 的失败是服务端明确终态，重试属于新的生成意图，必须用新的 submitId。
        const retrySubmitId = item.jobId ? createSubmitId() : item.requestMeta?.submitId || createSubmitId();
        for (const [attemptIndex, attemptModel] of attempts.entries()) {
            const candidateFormat = isUserModelValue(target) ? retryCandidates[attemptIndex]?.apiFormat : imageProtocol.apiFormat;
            const attemptSpeed: MidjourneySpeed = candidateFormat === "midjourney_native" && retryMode === "fast" ? "fast" : "relax";
            retrySlotState.submitted = false;
            retrySlotState.uncertain = false;
            retrySlotState.error = "";
            retrySlotState.nonRetryable = false;
            const attemptSubmitId = attemptIndex === 0 ? retrySubmitId : createSubmitId();
            const ok = await runSlot(logId, itemId, log.prompt, { ...effectiveConfig, model: attemptModel, count: "1", userModelId: retryUserModelId, mjSpeed: attemptSpeed }, log.references || [], new AbortController().signal, undefined, attemptSubmitId, undefined, retrySlotState);
            if (ok) return;
            if (retrySlotState.uncertain) {
                if (!unmountingRef.current) message.warning("提交结果核对中，请稍后重试（不会重复扣点）");
                return;
            }
            // 任务已提交（失败会退回点数）或错误与渠道无关时，换候选只会让用户白等一轮，直接停。
            if (retrySlotState.submitted || retrySlotState.nonRetryable) break;
        }
        const lastReason = shortGenerationError(retrySlotState.error, "");
        if (!unmountingRef.current) message.error(lastReason ? `失败：${lastReason}` : "生成失败，请稍后重试");
    };

    /** 解析一次图片动作要用的请求配置（服务端会按源任务固定渠道与模型，这里只取首个候选用于请求包装与候选校验）。 */
    const resolveMjActionTarget = async () => {
        const target = effectiveConfig.imageModel || effectiveConfig.model;
        const gate = userModelGate("image", target);
        if (gate) {
            message.warning(gate);
            return null;
        }
        const usingUserModel = isUserModelValue(target);
        const userModelId = usingUserModel ? userModelIdOf(target) : "";
        const attempts = usingUserModel ? (await resolveUserModelCandidates(userModelId)).map((candidate) => candidate.modelId) : [target];
        if (!attempts.length) {
            message.error("这个模型暂时没有可用渠道，请联系管理员");
            return null;
        }
        return { attemptModel: attempts[0], userModelId };
    };

    /**
     * 提交并等待一个 Midjourney 动作任务：新建动作结果与失败重试共用。
     * 成功落地、多图追加、byok 校正、切页等待、等待超时恢复都复用普通图片任务的同一套规则。
     */
    const executeMjAction = async (logId: string, itemId: string, action: MidjourneyActionSource, target: { attemptModel: string; userModelId: string }, startedAt: number) => {
        const key = `${logId}:${itemId}`;
        const controller = itemController(key);
        const currentItem = () => logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
        let postStarted = false;
        try {
            const outcome = await requestMidjourneyActionJob({ ...effectiveConfig, model: target.attemptModel, count: "1", userModelId: target.userModelId }, action.taskId, action.customId, {
                signal: controller.signal,
                submitId: currentItem()?.requestMeta?.submitId,
                onPostStarted: () => {
                    postStarted = true;
                },
                onSubmitted: (job) => {
                    // byok 属于本次动作任务（可能和源图片不同），必须按服务端返回校正；先落 jobId 供切页续查。
                    const current = currentItem();
                    patchItem(logId, itemId, {
                        status: "waiting",
                        jobId: job.id,
                        progress: job.progress,
                        waitingDurationMs: 0,
                        renderDurationMs: 0,
                        error: undefined,
                        notice: undefined,
                        requestMeta: { ...(current?.requestMeta || {}), byok: Boolean(job.byok), ...(job.midjourneyMode ? { midjourneyMode: job.midjourneyMode } : {}) },
                    });
                    persistLog(logId);
                },
                onProgress: (job) => {
                    const current = currentItem();
                    if (current?.jobId === job.id && current.progress === job.progress) return;
                    patchItem(logId, itemId, { progress: job.progress, jobId: job.id });
                },
            });
            const durationMs = Math.max(0, Date.now() - startedAt);
            applyImageJobSuccess(logId, itemId, outcome.job, durationMs);
        } catch (error) {
            if (isSubmissionUncertain(error)) {
                patchItem(logId, itemId, { status: "creating", jobId: undefined, error: undefined, notice: "提交结果核对中…" });
                persistLog(logId);
                return;
            }
            if (controller.signal.aborted) {
                const current = currentItem();
                const plan = planInterruptedImageItem({ explicitStop: explicitStopRef.current, itemCanceled: itemCanceledRef.current.has(key), hasJobId: Boolean(current?.jobId), postStarted });
                // 主动停止/取消单条：取消请求与终态处理统一交给 cancelSubmittedImageJob（只发一次，按服务端终态落地）；
                // 切页面只停本地等待，保留 jobId 回来续查。
                if (plan.cancelBackend && current?.jobId) {
                    void cancelSubmittedImageJob(logId, itemId, current.jobId);
                    return;
                }
                patchItem(logId, itemId, { status: plan.status, error: plan.error, notice: plan.notice, cancelPending: "cancelPending" in plan ? plan.cancelPending : false });
                persistLog(logId);
                return;
            }
            // 等待超时 / 查询未完成：任务可能仍在服务端执行，保留 jobId 标成等待让恢复逻辑续查，不能判失败。
            const current = currentItem();
            if (isGenerationUnfinishedError(error) && current?.jobId) {
                patchItem(logId, itemId, { status: "waiting", error: undefined, notice: QUERY_PAUSE_NOTICE });
                persistLog(logId);
                return;
            }
            patchItem(logId, itemId, { status: "failed", error: error instanceof Error ? error.message : "生成失败", notice: undefined });
            persistLog(logId);
        } finally {
            itemCanceledRef.current.delete(key);
            releaseItemController(key);
        }
    };

    /**
     * Midjourney II 动作（U1–U4 放大、V1–V4 变体等）：提交 /mj/submit/action，
     * 结果作为同一条记录里的新条目追加，不覆盖原图；动作参数随条目保存，失败重试仍走同一个动作。
     */
    const runMjAction = async (logId: string, source: ImageGenerationLogItem, button: { customId: string; label: string }) => {
        const log = logsRef.current.find((entry) => entry.id === logId);
        const taskId = source.mj?.taskId;
        if (!log || !taskId) return;
        // 同一源任务的动作串行：锁在第一个 await 之前占住，连点不会创建多条动作任务。
        const busyKey = `${logId}:${taskId}`;
        if (mjActionBusyRef.current.has(busyKey) || hasPendingMjAction(logId, taskId)) {
            message.warning("上一个动作还在执行中，请稍候");
            return;
        }
        mjActionBusyRef.current.add(busyKey);
        try {
            const target = await resolveMjActionTarget();
            if (!target) return;
            const itemId = nanoid();
            const startedAt = Date.now();
            const action: MidjourneyActionSource = { taskId, customId: button.customId, label: button.label };
            // 沿用源结果的展示元信息（模型名等），但 byok 属于本次动作任务，等任务返回后按 job.byok 校正。
            const requestMeta: ItemRequestMeta = { ...(source.requestMeta || {}), userModelId: target.userModelId, byok: undefined, submitId: createSubmitId() };
            const newItem: ImageGenerationLogItem = { id: itemId, status: "creating", syncPending: true, taskCreatedAt: startedAt, requestMeta, mjAction: action };
            patchLog(logId, (entry) => ({ ...entry, items: [...entry.items, newItem] }));
            persistLog(logId);
            await executeMjAction(logId, itemId, action, target, startedAt);
        } finally {
            mjActionBusyRef.current.delete(busyKey);
        }
    };

    const generate = async (overrideText?: string) => {
        const text = (overrideText ?? prompt).trim();
        if (!text) {
            message.error(mode === "file" ? "请先描述你要做的东西" : "请先描述你想要的画面");
            return;
        }
        // 同步单飞锁：在第一次 await 之前占住。React state 尚未刷新时，连点/Enter 也不会进入第二次。
        if (submitLockRef.current && !requestedSubmitIdRef.current) return;
        if (!requestedSubmitIdRef.current && hasUnresolvedSubmission) {
            message.warning("上一项提交结果仍待确认，正在继续核对，请稍候");
            return;
        }
        const baseSubmitId = requestedSubmitIdRef.current || createSubmitId();
        requestedSubmitIdRef.current = null;
        submitLockRef.current = true;
        setSubmissionState({ phase: "preparing", submitId: baseSubmitId, startedAt: Date.now() });
        const markMediaAccepted = () => {
            submitLockRef.current = false;
            setSubmissionState({ phase: "accepted", submitId: baseSubmitId, startedAt: Date.now() });
        };
        // 视频/文件各自校验对应能力的模型，不要先卡生图模型。
        if (mode === "video") {
            try {
                await generateVideo(text, undefined, baseSubmitId, markMediaAccepted);
            } finally {
                if (submitLockRef.current) {
                    submitLockRef.current = false;
                    setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: "提交未完成，请重试" });
                }
            }
            return;
        }
        if (mode === "file") {
            try {
                await generateFile(text, undefined, baseSubmitId, markMediaAccepted);
            } finally {
                if (submitLockRef.current) {
                    submitLockRef.current = false;
                    setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: "提交未完成，请重试" });
                }
            }
            return;
        }
        if (mode === "audio") {
            try {
                await generateAudio(text, undefined, baseSubmitId, markMediaAccepted);
            } finally {
                if (submitLockRef.current) {
                    submitLockRef.current = false;
                    setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: "提交未完成，请重试" });
                }
            }
            return;
        }
        const imageGate = userModelGate("image", model);
        if (imageGate) {
            message.warning(imageGate);
            submitLockRef.current = false;
            setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: imageGate });
            return;
        }
        // 用户模型：先解析出可用的渠道模型列表（按重试顺序），再逐个尝试。
        const usingUserModel = isUserModelValue(model);
        const userModel = usingUserModel ? findUserModel(userModelGroups, model) : undefined;
        const userModelId = usingUserModel ? userModelIdOf(model) : "";
        let candidates: Array<{ channelId: string; modelId: string; modelName: string; apiFormat?: string }> = [];
        if (usingUserModel) {
            try {
                candidates = await resolveUserModelCandidates(userModelId);
            } catch (error) {
                const reason = error instanceof Error ? error.message : "解析可用渠道失败";
                message.error(reason);
                submitLockRef.current = false;
                setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: reason });
                return;
            }
            if (!candidates.length) {
                message.error("这个模型暂时没有可用渠道，请联系管理员");
                submitLockRef.current = false;
                setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: "这个模型暂时没有可用渠道" });
                return;
            }
        } else if (!modelReady(model)) {
            message.warning("请先完成配置");
            openConfigDialog(true);
            submitLockRef.current = false;
            setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: "请先完成配置" });
            return;
        }
        const referenceError = await referenceImagesError(references);
        if (referenceError) {
            message.error(referenceError);
            submitLockRef.current = false;
            setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: referenceError });
            return;
        }
        // 数量以本次解析出的真实协议为准：用户模型的协议缓存未命中 / 候选返回较慢时，
        // 渲染期算出的 effectiveCount 可能还是旧协议的数量（如 4），提交前必须重算（MJ II 固定 1）。
        const submitProtocol = usingUserModel ? candidates[0]?.apiFormat : imageProtocol.apiFormat;
        const submitCount = effectiveImageCount(submitProtocol, count);
        explicitStopRef.current = false;
        const controller = new AbortController();
        abortRef.current = controller;
        const snapshotConfig: AiConfig = { ...effectiveConfig, model, count: "1", userModelId };
        const isMidjourneySubmit = submitProtocol === "midjourney" || submitProtocol === "midjourney_ii" || submitProtocol === "midjourney_native";
        const requestMeta: ItemRequestMeta = {
            model: userModel?.name || model,
            userModelId,
            quality: effectiveConfig.quality,
            resolution: effectiveConfig.resolution,
            size: effectiveConfig.size,
            // MJ 的分辨率/比例/HD 由最终提示词里的参数决定，记录真实提示词供结果下方展示。
            ...(isMidjourneySubmit ? { midjourney: true, prompt: withSystemPrompt(effectiveConfig.systemPrompt, text) } : {}),
            ...(submitProtocol === "midjourney_native" ? { midjourneyMode: effectiveConfig.mjSpeed === "fast" ? "fast" : "relax" } : {}),
        };
        // MJ II 固定 1 个任务；其它协议按用户设置的数量建 N 个任务。
        // 每个任务有独立的 submitId（同一次点击共享时间戳前缀），幂等和核对都按条目独立进行。
        const newItems: ImageGenerationLogItem[] = Array.from({ length: submitCount }, (_, index) => ({
            id: nanoid(),
            status: "creating" as const,
            syncPending: true,
            taskCreatedAt: Date.now(),
            requestMeta: { ...requestMeta, submitId: submitCount > 1 ? childSubmitId(baseSubmitId, index) : baseSubmitId },
        }));
        /*
         * 同一次会话里多次生成要累加，不能把上一次的结果冲掉。
         * 只有点了「新建」（activeLogId 为空）才另起一条记录。
         */
        const existing = activeLogId ? logsRef.current.find((entry) => entry.id === activeLogId) : undefined;
        const log: GenerationLog = existing
            ? finalizeImageLog({
                  ...existing,
                  prompt: text,
                  model,
                  references: [...references],
                  config: { ...effectiveConfig, count: String(submitCount) },
                  status: "生成中",
                  items: [...existing.items, ...newItems],
              })
            : buildImageGenerationLog({
                  prompt: text,
                  model,
                  config: { ...effectiveConfig, count: String(submitCount) },
                  references: [...references],
                  durationMs: 0,
                  successCount: 0,
                  failCount: 0,
                  status: "生成中",
                  images: [],
                  items: newItems,
              });
        setLogState(existing ? logsRef.current.map((entry) => (entry.id === log.id ? log : entry)) : [log, ...logsRef.current]);
        setActiveLogId(log.id);
        // 先落库再生成：中途刷新页面也能从记录里接着恢复。
        void logStore.setItem(log.id, compactImageLogTraces(log));
        activeImageRunsRef.current += 1;
        setRunning(true);
        setSubmissionState({ phase: "submitting", submitId: baseSubmitId, startedAt: Date.now() });
        let accepted = false;
        const markAccepted = () => {
            if (accepted) return;
            accepted = true;
            submitLockRef.current = false;
            setSubmissionState({ phase: "accepted", submitId: baseSubmitId, startedAt: Date.now() });
        };
        try {
            // 依次尝试候选渠道：任一成功就结束；全失败才提示。
            const attemptModels = usingUserModel ? candidates.map((item) => item.modelId) : [model];
            let succeeded = false;
            const imageSlotState = { submitted: false, uncertain: false, error: "", nonRetryable: false };
            for (const [attemptIndex, attemptModel] of attemptModels.entries()) {
                if (controller.signal.aborted) break;
                if (attemptIndex > 0) {
                    // 换下一个渠道前，把上一轮失败状态清掉重来。
                    for (const item of newItems) patchItem(log.id, item.id, { status: "creating", error: undefined, task: undefined, jobId: undefined, progress: 0 });
                }
                imageSlotState.error = "";
                imageSlotState.submitted = false;
                imageSlotState.uncertain = false;
                imageSlotState.nonRetryable = false;
                const results = await Promise.all(newItems.map((item) => {
                    // 换候选就是换了一个请求内容：必须用新的 submitId，不能拿旧键撞指纹。
                    const attemptSubmitId = attemptIndex === 0 ? item.requestMeta?.submitId || createSubmitId() : createSubmitId();
                    if (attemptSubmitId !== item.requestMeta?.submitId) patchItem(log.id, item.id, { requestMeta: { ...(item.requestMeta || {}), submitId: attemptSubmitId } });
                    return runSlot(log.id, item.id, text, { ...snapshotConfig, model: attemptModel }, references, controller.signal, undefined, attemptSubmitId, markAccepted, imageSlotState);
                }));
                if (results.some(Boolean)) {
                    succeeded = true;
                    break;
                }
                // 已发出 POST 但没拿到回执：不能换候选，也不能重新拼一份请求；先用同一个 submitId 核对。
                if (imageSlotState.uncertain) break;
                // 任务已提交（点数已在服务端扣掉，失败会退回）：失败就是真失败，换候选只会让用户白等一轮。
                // 本地转存失败、点数不足、内容拒绝等换渠道也没用，同样直接停，避免静默重试。
                if (imageSlotState.submitted || imageSlotState.error.includes("转存") || imageSlotState.nonRetryable) break;
            }
            if (imageSlotState.uncertain) {
                setSubmissionState({ phase: "verifying", submitId: baseSubmitId, startedAt: Date.now() });
                const deadline = Date.now() + 30_000;
                let unresolved = newItems.length;
                while (Date.now() < deadline) {
                    unresolved = 0;
                    for (const item of newItems) {
                        const current = logsRef.current.find((entry) => entry.id === log.id)?.items.find((entry) => entry.id === item.id);
                        if (!current || current.jobId) continue;
                        const submitId = current.requestMeta?.submitId;
                        if (!submitId) {
                            unresolved += 1;
                            continue;
                        }
                        try {
                            const job = await getGenerationJobBySubmitId(submitId);
                            if (job) {
                                imageSlotState.submitted = true;
                                patchItem(log.id, item.id, { status: "waiting", jobId: job.id, progress: job.progress, notice: undefined, error: undefined, taskCreatedAt: Date.now() });
                                persistLog(log.id);
                                if (itemCanceledRef.current.has(`${log.id}:${item.id}`)) {
                                    // 提交期间已点过停止：新一轮可能重置了全局 explicitStop，但条目级取消标记仍在。
                                    // 拿到迟到 jobId 后立即补取消，不能当成普通结果等待。
                                    void cancelSubmittedImageJob(log.id, item.id, job.id);
                                } else {
                                    markAccepted();
                                    void refreshImageItem(log.id, item.id);
                                }
                            } else {
                                unresolved += 1;
                            }
                        } catch (error) {
                            if (error instanceof Error && /过期/.test(error.message)) {
                                patchItem(log.id, item.id, { status: "failed", error: "原提交已过期，请重新发起", notice: undefined });
                                persistLog(log.id);
                            } else {
                                unresolved += 1;
                            }
                        }
                    }
                    if (!unresolved) break;
                    await new Promise((resolve) => setTimeout(resolve, 1500));
                }
                if (unresolved > 0) {
                    for (const item of newItems) {
                        const current = logsRef.current.find((entry) => entry.id === log.id)?.items.find((entry) => entry.id === item.id);
                        if (!current || current.jobId) continue;
                        patchItem(log.id, item.id, { status: "creating", error: undefined, notice: "提交结果待确认，请刷新页面继续核对" });
                    }
                    persistLog(log.id);
                    submitLockRef.current = false;
                    setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: "提交结果待确认，请刷新页面继续核对" });
                }
                return;
            }
            if (!succeeded && !controller.signal.aborted && !unmountingRef.current) {
                const lastReason = shortGenerationError(imageSlotState.error, "");
                message.error(lastReason ? `失败：${lastReason}` : "生成失败，请稍后重试");
                if (!accepted) {
                    submitLockRef.current = false;
                    setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: lastReason || "生成失败" });
                }
            }
        } finally {
            activeImageRunsRef.current = Math.max(0, activeImageRunsRef.current - 1);
            if (activeImageRunsRef.current === 0) setRunning(false);
            if (abortRef.current === controller) abortRef.current = null;
            const settled = logsRef.current.find((entry) => entry.id === log.id);
            if (settled) void logStore.setItem(settled.id, compactImageLogTraces(settled));
        }
    };

    const submit = () => {
        // 提交锁保护一次“未确认的意图”：拿到 jobId 或明确拒绝后才释放；
        // 不再用“同参数 1.5 秒内静默忽略”，避免用户连点却没有任何反馈。
        if (submitLockRef.current) return;
        if (hasUnresolvedSubmission) {
            message.warning("上一项提交结果仍待确认，正在继续核对，请稍候");
            return;
        }
        requestedSubmitIdRef.current = createSubmitId();
        void generate();
    };

    /*
     * 按行列切分：纯客户端裁剪，不重新生成。
     * 切出来的图直接追加到当前会话记录，和正常出图一样可以下载 / 存为资产。
     */
    const confirmSplitImage = async (params: CanvasImageSplitParams) => {
        const item = splitItem;
        const logId = activeLogId;
        setSplitItem(null);
        const source = item?.image?.dataUrl;
        if (!item || !logId || !source) return;
        let pieces: Array<{ dataUrl: string }> = [];
        try {
            pieces = await splitDataUrl(source, params);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "切分失败");
            return;
        }
        const metas = await Promise.all(pieces.map((piece) => readImageMeta(piece.dataUrl).catch(() => null)));
        const newItems: ImageGenerationLogItem[] = pieces.map((piece, index) => ({
            id: nanoid(),
            status: "success",
            requestMeta: { ...(item.requestMeta || {}), size: `${params.columns} 列 × ${params.rows} 行` },
            image: {
                id: nanoid(),
                dataUrl: piece.dataUrl,
                durationMs: 0,
                width: metas[index]?.width || 0,
                height: metas[index]?.height || 0,
                bytes: 0,
            },
        }));
        patchLog(logId, (log) => ({ ...log, items: [...log.items, ...newItems] }));
        persistLog(logId);
        message.success(`已切分为 ${newItems.length} 张`);
        // 后台转存到站内存储，和正常出图一致；失败就保留原图地址。
        for (const entry of newItems) {
            const dataUrl = entry.image?.dataUrl;
            if (!dataUrl) continue;
            void uploadImage(dataUrl, { title: "切分图片", source: "generated", metadata: { logId, itemId: entry.id } })
                .then((stored) => {
                    patchItem(logId, entry.id, { image: { ...entry.image!, dataUrl: stored.url, storageKey: stored.storageKey, width: stored.width, height: stored.height, bytes: stored.bytes } });
                    persistLog(logId);
                })
                .catch(() => undefined);
        }
    };

    /*
     * 蒙版局部修改：把原图当参考图、框选区域当 mask 走图片编辑接口，
     * 结果和正常生成一样追加进当前会话。
     */
    const confirmMaskEdit = async (payload: CanvasImageMaskEditPayload) => {
        const item = maskItem;
        const logId = activeLogId;
        setMaskItem(null);
        const source = item?.image;
        if (!item || !logId || !source) return;
        const instruction = payload.prompt.trim();
        if (!instruction) {
            message.warning("请先写一下要修改什么");
            return;
        }
        const imageModel = effectiveConfig.imageModel || effectiveConfig.model;
        const gate = userModelGate("image", imageModel);
        if (gate) {
            message.warning(gate);
            return;
        }
        const usingUserModel = isUserModelValue(imageModel);
        const userModel = usingUserModel ? findUserModel(userModelGroups, imageModel) : undefined;
        const imageUserModelId = usingUserModel ? userModelIdOf(imageModel) : "";
        const candidates = usingUserModel ? await resolveUserModelCandidates(imageUserModelId) : [];
        if (usingUserModel && !candidates.length) {
            message.error("这个模型暂时没有可用渠道，请联系管理员");
            return;
        }
        if (!usingUserModel && !modelReady(imageModel)) {
            message.warning("请先完成配置");
            openConfigDialog(true);
            return;
        }
        const text = `只修改蒙版透明区域，其他区域保持不变。${instruction}`;
        const refs: ReferenceImage[] = [
            { id: source.id || nanoid(), name: "source.png", type: "image/png", dataUrl: source.dataUrl, storageKey: source.storageKey },
        ];
        const mask: ReferenceImage = { id: nanoid(), name: "mask.png", type: "image/png", dataUrl: payload.maskDataUrl };
        // 蒙版局部修改同样是一次生成提交：必须先把幂等键写进条目，断网/502 后才能按原 submitId 找回原任务。
        const maskSubmitId = createSubmitId();
        const requestMeta: ItemRequestMeta = { model: userModel?.name || imageModel, userModelId: imageUserModelId, quality: effectiveConfig.quality, resolution: effectiveConfig.resolution, size: effectiveConfig.size, submitId: maskSubmitId };
        const itemId = nanoid();
        patchLog(logId, (log) => ({
            ...log,
            model: imageModel,
            status: "生成中",
            items: [...log.items, { id: itemId, status: "creating", syncPending: true, taskCreatedAt: Date.now(), requestMeta }],
        }));
        const controller = new AbortController();
        abortRef.current = controller;
        explicitStopRef.current = false;
        // 局部修改的候选判断完全使用本次操作的独立状态，不读写其它生成共用的全局标记。
        const maskSlotState = { submitted: false, uncertain: false, error: "", nonRetryable: false };
        setRunning(true);
        try {
            const attemptModels = usingUserModel ? candidates.map((candidate) => candidate.modelId) : [imageModel];
            let succeeded = false;
            for (const [attemptIndex, attemptModel] of attemptModels.entries()) {
                if (controller.signal.aborted) break;
                if (attemptModel !== attemptModels[0]) patchItem(logId, itemId, { status: "creating", error: undefined, task: undefined, jobId: undefined, progress: 0 });
                // 首个候选沿用条目上的 submitId；换候选即换请求内容，必须换新键避免 409。
                const attemptSubmitId = attemptIndex === 0 ? maskSubmitId : createSubmitId();
                patchItem(logId, itemId, { requestMeta: { ...requestMeta, submitId: attemptSubmitId } });
                maskSlotState.submitted = false;
                maskSlotState.uncertain = false;
                maskSlotState.error = "";
                maskSlotState.nonRetryable = false;
                const ok = await runSlot(logId, itemId, text, { ...effectiveConfig, model: attemptModel, imageModel: attemptModel, count: "1", userModelId: imageUserModelId }, refs, controller.signal, mask, attemptSubmitId, undefined, maskSlotState);
                if (ok) {
                    succeeded = true;
                    break;
                }
                // 任务已提交（失败会退回点数）或错误与渠道无关时，换候选只会让用户白等一轮，直接停。
                if (maskSlotState.uncertain || maskSlotState.submitted || maskSlotState.nonRetryable) break;
            }
            if (maskSlotState.uncertain && !controller.signal.aborted) {
                // 已发 POST 但没拿到回执：与原图片生成一致，只按条目里保存的原 submitId 只读找回，绝不重新提交。
                const current = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
                const lookupSubmitId = current?.requestMeta?.submitId;
                try {
                    const job = lookupSubmitId ? await getGenerationJobBySubmitId(lookupSubmitId) : null;
                    if (job) {
                        patchItem(logId, itemId, { status: "waiting", jobId: job.id, progress: job.progress, notice: undefined, error: undefined, taskCreatedAt: Date.now() });
                        persistLog(logId);
                        void refreshImageItem(logId, itemId);
                    } else {
                        patchItem(logId, itemId, { status: "creating", error: undefined, notice: "提交结果待确认，请刷新页面继续核对" });
                        persistLog(logId);
                    }
                } catch (lookupError) {
                    if (lookupError instanceof Error && /过期/.test(lookupError.message)) {
                        patchItem(logId, itemId, { status: "failed", error: "原提交已过期，请重新发起", notice: undefined });
                    } else {
                        patchItem(logId, itemId, { status: "creating", error: undefined, notice: "提交结果核对中，请刷新页面继续核对" });
                    }
                    persistLog(logId);
                }
                return;
            }
            if (!succeeded && !controller.signal.aborted) message.error("局部修改失败，可以到记录里重试");
        } catch (error) {
            console.error("[mask-edit]", error);
            message.error(error instanceof Error ? error.message : "局部修改失败");
        } finally {
            setRunning(false);
            abortRef.current = null;
            persistLog(logId);
        }
    };

    /** 视频模式：提交后端任务 → 等待结果；扣点、轮询、转存与结算都由服务端完成。 */
    const generateVideo = async (text: string, retryId?: string, submitId?: string, onAccepted?: () => void) => {
        const videoModel = effectiveConfig.videoModel || effectiveConfig.model;
        const videoGate = userModelGate("video", videoModel);
        if (videoGate) {
            message.warning(videoGate);
            return;
        }
        if (!modelReady(videoModel)) {
            message.warning("当前没有可用的视频模型");
            openConfigDialog(true);
            return;
        }
        const controller = new AbortController();
        abortRef.current = controller;
        const videoUserModelId = isUserModelValue(videoModel) ? userModelIdOf(videoModel) : "";
        const videoSnapshot = { ...effectiveConfig, vquality: videoQualityValue, userModelId: videoUserModelId, supportsWorkflowId: effectiveConfig.supportsWorkflowId || videoProtocol.supportsWorkflowId };
        ensureMediaLog(text, effectiveConfig.videoModel || effectiveConfig.model);
        const videoId = retryId || nanoid();
        const previousVideo = retryId ? videosRef.current.find((item) => item.id === videoId) : undefined;
        const baseSubmitId = submitId || (previousVideo && !previousVideo.jobId ? previousVideo.meta?.submitId : undefined) || createSubmitId();
        const key = `media:${videoId}`;
        itemAbortsRef.current.set(key, controller);
        activeMediaPolls.add(`video:${videoId}`);
        const patchVideo = (patch: Partial<QuickVideoResult>) => patchVideoById(videoId, patch);
        if (retryId) patchVideo({ status: "pending", error: undefined, url: undefined, task: undefined, jobId: undefined, storageKey: undefined, progress: 0, meta: { ...(previousVideo?.meta || {}), submitId: baseSubmitId } });
        else setMediaItems("videos", [...videosRef.current, { id: videoId, status: "pending", taskCreatedAt: Date.now(), meta: { model: videoModel, userModelId: videoUserModelId, resolution: videoQualityValue, seconds: effectiveConfig.videoSeconds, size: effectiveConfig.size, submitId: baseSubmitId } }]);
        setRunning(true);
        const startedAt = Date.now();
        // 已经提交的任务失败时不再换渠道重试，避免重复建任务、重复扣点。
        let submittedJobId: string | undefined;
        let lastVideoError = "";
        try {
            const videoCandidates = isUserModelValue(videoModel) ? await resolveUserModelCandidates(videoUserModelId) : [];
            const videoModels = videoCandidates.length ? videoCandidates.map((item) => item.modelId) : [videoModel];
            for (const [attemptIndex, attemptModel] of videoModels.entries()) {
                if (controller.signal.aborted) break;
                submittedJobId = undefined;
                const attemptSubmitId = attemptIndex === 0 ? baseSubmitId : createSubmitId();
                try {
                    const attemptConfig = buildVideoConfig({ ...videoSnapshot, model: attemptModel }, attemptModel);
                    const outcome = await requestVideoJob(attemptConfig, text, references, videoRefs, audioRefs, {
                        signal: controller.signal,
                        submitId: attemptSubmitId,
                        onProgress: (job) => {
                            const current = videosRef.current.find((item) => item.id === videoId);
                            if (current?.jobId === job.id && current.progress === job.progress) return;
                            patchVideo({ progress: job.progress, jobId: job.id });
                        },
                        onSubmitted: (job) => {
                            // 提交后立即落 jobId：刷新/切页回来按它继续等待同一个任务。
                            submittedJobId = job.id;
                            patchVideo({ status: "pending", jobId: job.id, taskCreatedAt: startedAt, progress: job.progress, error: undefined });
                            onAccepted?.();
                        },
                    });
                    const item = outcome.items[0];
                    if (!item) throw new Error("视频任务已完成，但没有返回视频");
                    const receivedAt = Date.now();
                    patchVideo({ phase: "rendering", progress: 100, resultReceivedAt: receivedAt });
                    patchVideo({ status: "success", url: generationJobItemUrl(item), storageKey: item.storageKey, progress: 100, error: undefined });
                    lastVideoError = "";
                    break;
                } catch (attemptError) {
                    if (controller.signal.aborted && submittedJobId) {
                        void cancelRecoveredMediaJob("video", videoId, submittedJobId);
                        return;
                    }
                    lastVideoError = attemptError instanceof Error ? attemptError.message : "视频生成失败";
                    if (isSubmissionUncertain(attemptError)) {
                        const check = await pollGenerationBySubmitId(attemptSubmitId, { timeoutMs: 30_000, intervalMs: 1_500, signal: controller.signal });
                        if (check.status === "found") {
                            if (controller.signal.aborted) {
                                void cancelRecoveredMediaJob("video", videoId, check.job.id);
                                return;
                            }
                            submittedJobId = check.job.id;
                            patchVideo({ status: "pending", jobId: check.job.id, progress: check.job.progress, taskCreatedAt: startedAt, error: undefined });
                            onAccepted?.();
                            return;
                        }
                        if (check.status === "expired") {
                            patchVideo({ status: "failed", error: "原提交已过期，请重新发起" });
                            return;
                        }
                        if (controller.signal.aborted) {
                            patchVideo({ status: "pending", taskCreatedAt: startedAt, error: "取消待确认：暂未查到任务，请刷新页面继续核对", cancelPending: true });
                        } else {
                            patchVideo({ status: "pending", taskCreatedAt: startedAt, error: "提交结果待确认，请刷新页面继续核对" });
                        }
                        return;
                    }
                    if (attemptError instanceof GenerationSubmissionError && attemptError.kind === "conflict") {
                        const check = await pollGenerationBySubmitId(attemptSubmitId, { timeoutMs: 5_000, intervalMs: 500, signal: controller.signal });
                        if (check.status === "found") {
                            if (controller.signal.aborted) {
                                void cancelRecoveredMediaJob("video", videoId, check.job.id);
                                return;
                            }
                            submittedJobId = check.job.id;
                            patchVideo({ status: "pending", jobId: check.job.id, progress: check.job.progress, taskCreatedAt: startedAt, error: undefined });
                            onAccepted?.();
                            return;
                        }
                        if (check.status === "expired") {
                            patchVideo({ status: "failed", error: "原提交已过期，请重新发起" });
                            return;
                        }
                        if (controller.signal.aborted) {
                            patchVideo({ status: "pending", taskCreatedAt: startedAt, error: "取消待确认：暂未查到任务，请刷新页面继续核对", cancelPending: true });
                        } else {
                            patchVideo({ status: "pending", taskCreatedAt: startedAt, error: "提交结果待确认，请刷新页面继续核对" });
                        }
                        return;
                    }
                    if (attemptError instanceof GenerationSubmissionError && attemptError.kind === "expired") {
                        patchVideo({ status: "failed", error: attemptError.message });
                        return;
                    }
                    if (submittedJobId && isGenerationUnfinishedError(attemptError)) {
                        // 已拿到 jobId 后查询超时/网络失败：任务仍在服务端，不能判生成失败；保持 pending + jobId 等恢复。
                        lastVideoError = "";
                        patchVideo({ status: "pending", jobId: submittedJobId, error: undefined });
                        break;
                    }
                    // 点数不足/内容拒绝这类错误换渠道也没用，别静默继续试。
                    if (submittedJobId || attemptIndex === videoModels.length - 1 || isNonRetryableGenerationError(attemptError)) throw new Error(lastVideoError);
                }
            }
            if (lastVideoError || controller.signal.aborted) throw new Error(lastVideoError || "生成已取消");
        } catch (error) {
            if (controller.signal.aborted && submittedJobId) {
                void cancelRecoveredMediaJob("video", videoId, submittedJobId);
                return;
            }
            patchVideo({ status: "failed", error: controller.signal.aborted ? "已取消生成" : error instanceof Error ? error.message : "视频生成失败" });
        } finally {
            activeMediaPolls.delete(`video:${videoId}`);
            itemAbortsRef.current.delete(key);
            setRunning(false);
            abortRef.current = null;
        }
    };

    /** PPT/PSD 模式：提交后端文件任务 → 等待终态；主文件与素材包仍由页面转存到本站。 */
    const generateFile = async (text: string, retryId?: string, submitId?: string, onAccepted?: () => void) => {
        const fileModel = effectiveConfig.fileModel || effectiveConfig.model;
        const fileGate = userModelGate("file", fileModel);
        if (fileGate) {
            message.warning(fileGate);
            return;
        }
        if (!modelReady(fileModel)) {
            message.warning("当前没有可用的文件模型");
            openConfigDialog(true);
            return;
        }
        if (fileKind === "psd" && !references.length) {
            message.warning("PSD 生成至少需要一张参考图");
            return;
        }
        ensureMediaLog(text, effectiveConfig.fileModel || effectiveConfig.model);
        const controller = new AbortController();
        abortRef.current = controller;
        const fileImages = await buildEditableFileImages(references, effectiveConfig.referenceImageRequestFormat);
        const fileUserModelId = isUserModelValue(fileModel) ? userModelIdOf(fileModel) : "";
        const fileId = retryId || nanoid();
        const previousFile = retryId ? filesRef.current.find((item) => item.id === fileId) : undefined;
        const baseSubmitId = submitId || (previousFile && !previousFile.jobId ? previousFile.meta?.submitId : undefined) || createSubmitId();
        const baseClientTaskId = previousFile?.meta?.clientTaskId || nanoid();
        const key = `media:${fileId}`;
        itemAbortsRef.current.set(key, controller);
        activeMediaPolls.add(`file:${fileId}`);
        const patchFile = (patch: Partial<QuickFileResult>) => patchFileById(fileId, patch);
        if (retryId) patchFile({ status: "pending", error: undefined, url: undefined, task: undefined, jobId: undefined, zipUrl: undefined, storageKey: undefined, zipStorageKey: undefined, meta: { ...(previousFile?.meta || {}), submitId: baseSubmitId, clientTaskId: baseClientTaskId } });
        else setMediaItems("files", [...filesRef.current, { id: fileId, status: "pending", taskCreatedAt: Date.now(), meta: { model: fileModel, userModelId: fileUserModelId, kind: fileKind, submitId: baseSubmitId, clientTaskId: baseClientTaskId } }]);
        setRunning(true);
        const startedAt = Date.now();
        // 已经提交的任务失败时不再换渠道重试，避免重复建任务、重复扣点。
        let submittedJobId: string | undefined;
        let lastFileError = "";
        try {
            const fileCandidates = isUserModelValue(fileModel) ? await resolveUserModelCandidates(fileUserModelId) : [];
            const fileModels = fileCandidates.length ? fileCandidates.map((item) => item.modelId) : [fileModel];
            for (const [attemptIndex, attemptModel] of fileModels.entries()) {
                if (controller.signal.aborted) break;
                submittedJobId = undefined;
                const attemptSubmitId = attemptIndex === 0 ? baseSubmitId : createSubmitId();
                try {
                    const outcome = await requestFileJob({ ...effectiveConfig, model: attemptModel, userModelId: fileUserModelId }, attemptModel, { kind: fileKind, prompt: text, clientTaskId: baseClientTaskId, images: fileImages }, {
                        signal: controller.signal,
                        submitId: attemptSubmitId,
                        onProgress: (job) => {
                            const current = filesRef.current.find((item) => item.id === fileId);
                            if (current?.jobId === job.id && current.progress === job.progress) return;
                            patchFile({ progress: job.progress, jobId: job.id });
                        },
                        onSubmitted: (job) => {
                            // 提交后立即落 jobId：刷新/切页回来按它继续等待同一个任务。
                            submittedJobId = job.id;
                            patchFile({ status: "pending", jobId: job.id, taskCreatedAt: startedAt, progress: job.progress, error: undefined });
                            onAccepted?.();
                        },
                    });
                    const { taskId, primaryURL, zipURL } = editableFileJobResult(outcome.result);
                    const extension = fileKind === "psd" ? "psd" : fileKind === "svg" ? "svg" : "pptx";
                    const fileName = `${(text.slice(0, 20) || "未命名").replace(/\s+/g, "-")}.${extension}`;
                    patchFile({ phase: "rendering", progress: 100, resultReceivedAt: Date.now() });
                    // 服务端已经把主文件与压缩包转存到本站存储，直接用它的地址，
                    // 不再让前端按上游一次性链接二次转存（那会存成两份）。
                    const storedItems = generationJobItems(outcome.job);
                    const primaryItem = storedItems.find((item) => item.role !== "zip") || storedItems[0];
                    const zipItem = storedItems.find((item) => item.role === "zip");
                    const primaryUrl = primaryItem ? generationJobItemUrl(primaryItem) : primaryURL;
                    const zipUrl = zipItem ? generationJobItemUrl(zipItem) : zipURL;
                    patchFile({ status: "success", url: primaryUrl, zipUrl, name: fileName, storageKey: primaryItem?.storageKey, zipStorageKey: zipItem?.storageKey, error: undefined });
                    lastFileError = "";
                    if (!primaryItem) {
                        // 服务端没给出站内地址时兜底：仍按上游链接转存一次。
                        void (async () => {
                            try {
                                const stored = await importEditableFileUrls(taskId || outcome.job.id, fileKind, primaryURL, zipURL);
                                if (stored.primary?.storageKey) patchFile({ url: storageFileUrl(stored.primary.storageKey), storageKey: stored.primary.storageKey });
                                if (stored.zip?.storageKey) patchFile({ zipUrl: storageFileUrl(stored.zip.storageKey), zipStorageKey: stored.zip.storageKey });
                            } catch (error) {
                                // 转存失败不影响出文件，站内地址缺失时下载仍走上游链接。
                                console.warn("[file-import]", error);
                            }
                        })();
                    }
                    break;
                } catch (attemptError) {
                    if (controller.signal.aborted && submittedJobId) {
                        void cancelRecoveredMediaJob("file", fileId, submittedJobId);
                        return;
                    }
                    lastFileError = attemptError instanceof Error ? attemptError.message : "文件生成失败";
                    if (isSubmissionUncertain(attemptError)) {
                        // 已经发出 POST 但没拿到回执：用同一个 submitId + clientTaskId 保持请求内容不变，继续只读核对。
                        const check = await pollGenerationBySubmitId(attemptSubmitId, { timeoutMs: 30_000, intervalMs: 1_500, signal: controller.signal });
                        if (check.status === "found") {
                            if (controller.signal.aborted) {
                                void cancelRecoveredMediaJob("file", fileId, check.job.id);
                                return;
                            }
                            submittedJobId = check.job.id;
                            patchFile({ status: "pending", jobId: check.job.id, progress: check.job.progress, taskCreatedAt: startedAt, error: undefined });
                            onAccepted?.();
                            return;
                        }
                        if (check.status === "expired") {
                            patchFile({ status: "failed", error: "原提交已过期，请重新发起" });
                            return;
                        }
                        // 30 秒仍未确认：保持 pending 和 submitId，刷新页面后由媒体恢复 effect 继续核对，不把它当成确定未创建。
                        if (controller.signal.aborted) {
                            patchFile({ status: "pending", taskCreatedAt: startedAt, error: "取消待确认：暂未查到任务，请刷新页面继续核对", cancelPending: true });
                        } else {
                            patchFile({ status: "pending", taskCreatedAt: startedAt, error: "提交结果待确认，请刷新页面继续核对" });
                        }
                        return;
                    }
                    if (attemptError instanceof GenerationSubmissionError && attemptError.kind === "conflict") {
                        // 同键 409 先按原键查回原任务；查到就接管，查不到也保持待确认，不能换新键再建。
                        const check = await pollGenerationBySubmitId(attemptSubmitId, { timeoutMs: 5_000, intervalMs: 500, signal: controller.signal });
                        if (check.status === "found") {
                            if (controller.signal.aborted) {
                                void cancelRecoveredMediaJob("file", fileId, check.job.id);
                                return;
                            }
                            submittedJobId = check.job.id;
                            patchFile({ status: "pending", jobId: check.job.id, progress: check.job.progress, taskCreatedAt: startedAt, error: undefined });
                            onAccepted?.();
                            return;
                        }
                        if (check.status === "expired") {
                            patchFile({ status: "failed", error: "原提交已过期，请重新发起" });
                            return;
                        }
                        if (controller.signal.aborted) {
                            patchFile({ status: "pending", taskCreatedAt: startedAt, error: "取消待确认：暂未查到任务，请刷新页面继续核对", cancelPending: true });
                        } else {
                            patchFile({ status: "pending", taskCreatedAt: startedAt, error: "提交结果待确认，请刷新页面继续核对" });
                        }
                        return;
                    }
                    if (attemptError instanceof GenerationSubmissionError && attemptError.kind === "expired") {
                        patchFile({ status: "failed", error: attemptError.message });
                        return;
                    }
                    if (submittedJobId && isGenerationUnfinishedError(attemptError)) {
                        // 已拿到 jobId 后查询失败不能当成服务端失败；保持 pending + jobId，刷新/手动恢复继续轮询原任务。
                        lastFileError = "";
                        patchFile({ status: "pending", jobId: submittedJobId, error: undefined });
                        break;
                    }
                    if (submittedJobId || attemptIndex === fileModels.length - 1 || isNonRetryableGenerationError(attemptError)) throw new Error(lastFileError);
                }
            }
            if (lastFileError || controller.signal.aborted) throw new Error(lastFileError || "生成已取消");
        } catch (error) {
            if (controller.signal.aborted && submittedJobId) {
                void cancelRecoveredMediaJob("file", fileId, submittedJobId);
                return;
            }
            patchFile({ status: "failed", error: controller.signal.aborted ? "已取消生成" : error instanceof Error ? error.message : "文件生成失败" });
        } finally {
            activeMediaPolls.delete(`file:${fileId}`);
            itemAbortsRef.current.delete(key);
            setRunning(false);
            abortRef.current = null;
        }
    };

    /** 音频模式：提交后端音频任务 → 等待结果；扣点、转存与结算都由服务端完成。 */
    const generateAudio = async (text: string, retryId?: string, submitId?: string, onAccepted?: () => void) => {
        const audioModel = effectiveConfig.audioModel;
        const audioGate = userModelGate("audio", audioModel || "");
        if (audioGate) {
            message.warning(audioGate);
            return;
        }
        if (!modelReady(audioModel)) {
            message.warning("当前没有可用的音频模型");
            openConfigDialog(true);
            return;
        }
        const controller = new AbortController();
        abortRef.current = controller;
        ensureMediaLog(text, audioModel);
        const audioId = retryId || nanoid();
        const previousAudio = retryId ? audiosRef.current.find((item) => item.id === audioId) : undefined;
        const baseSubmitId = submitId || (previousAudio && !previousAudio.jobId ? previousAudio.meta?.submitId : undefined) || createSubmitId();
        const key = `media:${audioId}`;
        const audioUserModelId = isUserModelValue(audioModel) ? userModelIdOf(audioModel) : "";
        itemAbortsRef.current.set(key, controller);
        activeMediaPolls.add(`audio:${audioId}`);
        const patchAudio = (patch: Partial<LogMediaResult>) => patchAudioById(audioId, patch);
        if (retryId) patchAudio({ status: "pending", error: undefined, url: undefined, jobId: undefined, storageKey: undefined, meta: { ...(previousAudio?.meta || {}), submitId: baseSubmitId } });
        const format = effectiveConfig.audioFormat || "mp3";
        if (!retryId) {
            // 追加到已加载的媒体列表，并直接写回会话记录（后台跑完也能落库）。
            setMediaItems("audios", [
                ...audiosRef.current,
                {
                    id: audioId,
                    status: "pending",
                    taskCreatedAt: Date.now(),
                    meta: { model: findUserModel(userModelGroups, audioModel)?.name || audioModel, userModelId: audioUserModelId, quality: audioVoiceLabel(effectiveConfig.audioVoice), kind: format, submitId: baseSubmitId },
                },
            ]);
        }
        setRunning(true);
        const startedAt = Date.now();
        // 已经提交的任务失败时不再换渠道重试，避免重复建任务、重复扣点。
        let submittedJobId: string | undefined;
        let lastError = "";
        try {
            const resolved = isUserModelValue(audioModel) ? (await resolveUserModelCandidates(audioUserModelId)).map((item) => item.modelId) : [];
            const attempts = resolved.length ? resolved : [audioModel];
            for (const [attemptIndex, attemptModel] of attempts.entries()) {
                if (controller.signal.aborted) break;
                submittedJobId = undefined;
                const attemptSubmitId = attemptIndex === 0 ? baseSubmitId : createSubmitId();
                try {
                    const outcome = await requestAudioJob({ ...effectiveConfig, model: attemptModel, audioModel: attemptModel, userModelId: audioUserModelId }, text, {
                        signal: controller.signal,
                        submitId: attemptSubmitId,
                        onProgress: (job) => {
                            const current = audiosRef.current.find((item) => item.id === audioId);
                            if (current?.jobId === job.id && current.progress === job.progress) return;
                            patchAudio({ progress: job.progress, jobId: job.id });
                        },
                        onSubmitted: (job) => {
                            // 提交后立即落 jobId：刷新/切页回来按它继续等待同一个任务。
                            submittedJobId = job.id;
                            patchAudio({ status: "pending", jobId: job.id, taskCreatedAt: startedAt, progress: job.progress, error: undefined });
                            onAccepted?.();
                        },
                    });
                    const item = outcome.items[0];
                    if (!item) throw new Error("音频任务已完成，但没有返回音频");
                    patchAudio({ status: "success", url: generationJobItemUrl(item), storageKey: item.storageKey, name: `${(text.slice(0, 20) || "音频").replace(/\s+/g, "-")}.${format}`, progress: 100, resultReceivedAt: Date.now(), error: undefined });
                    lastError = "";
                    break;
                } catch (attemptError) {
                    if (controller.signal.aborted && submittedJobId) {
                        void cancelRecoveredMediaJob("audio", audioId, submittedJobId);
                        return;
                    }
                    lastError = attemptError instanceof Error ? attemptError.message : "音频生成失败";
                    if (isSubmissionUncertain(attemptError)) {
                        const check = await pollGenerationBySubmitId(attemptSubmitId, { timeoutMs: 30_000, intervalMs: 1_500, signal: controller.signal });
                        if (check.status === "found") {
                            if (controller.signal.aborted) {
                                void cancelRecoveredMediaJob("audio", audioId, check.job.id);
                                return;
                            }
                            submittedJobId = check.job.id;
                            patchAudio({ status: "pending", jobId: check.job.id, progress: check.job.progress, taskCreatedAt: startedAt, error: undefined });
                            onAccepted?.();
                            return;
                        }
                        if (check.status === "expired") {
                            patchAudio({ status: "failed", error: "原提交已过期，请重新发起" });
                            return;
                        }
                        if (controller.signal.aborted) {
                            patchAudio({ status: "pending", taskCreatedAt: startedAt, error: "取消待确认：暂未查到任务，请刷新页面继续核对", cancelPending: true });
                        } else {
                            patchAudio({ status: "pending", taskCreatedAt: startedAt, error: "提交结果待确认，请刷新页面继续核对" });
                        }
                        return;
                    }
                    if (attemptError instanceof GenerationSubmissionError && attemptError.kind === "conflict") {
                        const check = await pollGenerationBySubmitId(attemptSubmitId, { timeoutMs: 5_000, intervalMs: 500, signal: controller.signal });
                        if (check.status === "found") {
                            if (controller.signal.aborted) {
                                void cancelRecoveredMediaJob("audio", audioId, check.job.id);
                                return;
                            }
                            submittedJobId = check.job.id;
                            patchAudio({ status: "pending", jobId: check.job.id, progress: check.job.progress, taskCreatedAt: startedAt, error: undefined });
                            onAccepted?.();
                            return;
                        }
                        if (check.status === "expired") {
                            patchAudio({ status: "failed", error: "原提交已过期，请重新发起" });
                            return;
                        }
                        if (controller.signal.aborted) {
                            patchAudio({ status: "pending", taskCreatedAt: startedAt, error: "取消待确认：暂未查到任务，请刷新页面继续核对", cancelPending: true });
                        } else {
                            patchAudio({ status: "pending", taskCreatedAt: startedAt, error: "提交结果待确认，请刷新页面继续核对" });
                        }
                        return;
                    }
                    if (attemptError instanceof GenerationSubmissionError && attemptError.kind === "expired") {
                        patchAudio({ status: "failed", error: attemptError.message });
                        return;
                    }
                    if (submittedJobId && isGenerationUnfinishedError(attemptError)) {
                        // 已拿到 jobId 后查询失败不能判生成失败；保持 pending + jobId，刷新/恢复后继续轮询。
                        lastError = "";
                        patchAudio({ status: "pending", jobId: submittedJobId, error: undefined });
                        break;
                    }
                    if (submittedJobId || attemptIndex === attempts.length - 1 || isNonRetryableGenerationError(attemptError)) break;
                }
            }
            if (controller.signal.aborted && submittedJobId) {
                void cancelRecoveredMediaJob("audio", audioId, submittedJobId);
            } else if (controller.signal.aborted) {
                patchAudio({ status: "failed", error: "已取消生成" });
            } else if (lastError) {
                patchAudio({ status: "failed", error: lastError });
                message.error(lastError);
            }
        } catch (error) {
            if (controller.signal.aborted && submittedJobId) {
                void cancelRecoveredMediaJob("audio", audioId, submittedJobId);
                return;
            }
            patchAudio({ status: "failed", error: error instanceof Error ? error.message : "音频生成失败" });
        } finally {
            activeMediaPolls.delete(`audio:${audioId}`);
            itemAbortsRef.current.delete(key);
            setRunning(false);
            abortRef.current = null;
        }
    };

    // 记录里没跑完的视频 / 文件 / 音频任务：进页面时按 jobId 续上等待，否则刷新后记录会永久停在「生成中」。
    const resumedMediaRef = useRef(new Set<string>());

    const resumeVideoTask = async (video: QuickVideoResult) => {
        const key = `video:${video.id}`;
        if (!video.jobId || resumedMediaRef.current.has(key) || activeMediaPolls.has(key)) return;
        resumedMediaRef.current.add(key);
        activeMediaPolls.add(key);
        try {
            const job = await waitGenerationJob(video.jobId, {
                onProgress: (next) => {
                    const current = videosRef.current.find((item) => item.id === video.id);
                    if (current?.progress === next.progress) return;
                    patchVideoById(video.id, { progress: next.progress, jobId: next.id });
                },
            });
            if (job.status !== "succeeded") throw new Error(generationJobFailure(job));
            const item = generationJobItems(job)[0];
            if (!item) throw new Error("视频任务已完成，但没有返回视频");
            patchVideoById(video.id, { status: "success", url: generationJobItemUrl(item), storageKey: item.storageKey, progress: 100, resultReceivedAt: Date.now(), error: undefined });
        } catch (error) {
            // 等待到期/查询不通不等于任务失败：服务端可能仍在执行，
            // 保留 jobId 与 pending 状态，下次进入页面还能重新接管。
            if (isGenerationUnfinishedError(error) && video.jobId) {
                patchVideoById(video.id, { status: "pending", error: undefined });
            } else {
                patchVideoById(video.id, { status: "failed", error: itemCanceledRef.current.has(`media:${video.id}`) ? "已取消生成" : error instanceof Error ? error.message : "视频任务恢复失败" });
            }
        } finally {
            activeMediaPolls.delete(key);
        }
    };

    const resumeFileTask = async (file: QuickFileResult) => {
        const key = `file:${file.id}`;
        if (!file.jobId || resumedMediaRef.current.has(key) || activeMediaPolls.has(key)) return;
        resumedMediaRef.current.add(key);
        activeMediaPolls.add(key);
        try {
            const job = await waitGenerationJob(file.jobId, {
                onProgress: (next) => {
                    const current = filesRef.current.find((item) => item.id === file.id);
                    if (current?.progress === next.progress) return;
                    patchFileById(file.id, { progress: next.progress, jobId: next.id });
                },
            });
            if (job.status !== "succeeded") throw new Error(generationJobFailure(job));
            const { taskId, primaryURL, zipURL } = editableFileJobResult(job.result);
            const kind = (file.meta?.kind as EditableFileKind) || "ppt";
            const extension = kind === "psd" ? "psd" : kind === "svg" ? "svg" : "pptx";
            patchFileById(file.id, { phase: "rendering", progress: 100, resultReceivedAt: Date.now() });
            // 与首次生成一致：优先用服务端已转存好的站内地址，没有才回退到上游链接转存。
            const storedItems = generationJobItems(job);
            const primaryItem = storedItems.find((item) => item.role !== "zip") || storedItems[0];
            const zipItem = storedItems.find((item) => item.role === "zip");
            patchFileById(file.id, {
                status: "success",
                url: primaryItem ? generationJobItemUrl(primaryItem) : primaryURL,
                zipUrl: zipItem ? generationJobItemUrl(zipItem) : zipURL,
                name: file.name || `文件.${extension}`,
                storageKey: primaryItem?.storageKey,
                zipStorageKey: zipItem?.storageKey,
                error: undefined,
            });
            if (!primaryItem) {
                const stored = await importEditableFileUrls(taskId || job.id, kind, primaryURL, zipURL).catch(() => null);
                if (stored?.primary?.storageKey) patchFileById(file.id, { storageKey: stored.primary.storageKey, url: storageFileUrl(stored.primary.storageKey) });
                if (stored?.zip?.storageKey) patchFileById(file.id, { zipStorageKey: stored.zip.storageKey, zipUrl: storageFileUrl(stored.zip.storageKey) });
            }
        } catch (error) {
            if (isGenerationUnfinishedError(error) && file.jobId) {
                patchFileById(file.id, { status: "pending", error: undefined });
            } else {
                patchFileById(file.id, { status: "failed", error: itemCanceledRef.current.has(`media:${file.id}`) ? "已取消生成" : error instanceof Error ? error.message : "文件任务恢复失败" });
            }
        } finally {
            activeMediaPolls.delete(key);
        }
    };

    const resumeAudioTask = async (audio: LogMediaResult) => {
        const key = `audio:${audio.id}`;
        if (!audio.jobId || resumedMediaRef.current.has(key) || activeMediaPolls.has(key)) return;
        resumedMediaRef.current.add(key);
        activeMediaPolls.add(key);
        try {
            const job = await waitGenerationJob(audio.jobId, {
                onProgress: (next) => {
                    const current = audiosRef.current.find((item) => item.id === audio.id);
                    if (current?.progress === next.progress) return;
                    patchAudioById(audio.id, { progress: next.progress, jobId: next.id });
                },
            });
            if (job.status !== "succeeded") throw new Error(generationJobFailure(job));
            const item = generationJobItems(job)[0];
            if (!item) throw new Error("音频任务已完成，但没有返回音频");
            patchAudioById(audio.id, { status: "success", url: generationJobItemUrl(item), storageKey: item.storageKey, name: audio.name || `音频.${audio.meta?.kind || "mp3"}`, progress: 100, resultReceivedAt: Date.now(), error: undefined });
        } catch (error) {
            if (isGenerationUnfinishedError(error) && audio.jobId) {
                patchAudioById(audio.id, { status: "pending", error: undefined });
            } else {
                patchAudioById(audio.id, { status: "failed", error: itemCanceledRef.current.has(`media:${audio.id}`) ? "已取消生成" : error instanceof Error ? error.message : "音频任务恢复失败" });
            }
        } finally {
            activeMediaPolls.delete(key);
        }
    };

    const resumedCancelJobsRef = useRef(new Set<string>());
    useEffect(() => {
        if (!activeLogId || !configLoaded) return;
        const resumeMedia = (kind: "video" | "file" | "audio", item: LogMediaResult) => {
            if (!item.jobId) return;
            if (item.cancelPending) {
                // 刷新后恢复取消待确认：每个任务在本页只启动一次自动重试；用户再次点击取消可重新启动。
                if (resumedCancelJobsRef.current.has(item.jobId)) return;
                resumedCancelJobsRef.current.add(item.jobId);
                void cancelRecoveredMediaJob(kind, item.id, item.jobId);
                return;
            }
            if (kind === "video") void resumeVideoTask(item);
            else if (kind === "file") void resumeFileTask(item);
            else void resumeAudioTask(item);
        };
        videos.filter((video) => video.status === "pending" && video.jobId).forEach((video) => resumeMedia("video", video));
        files.filter((file) => file.status === "pending" && file.jobId).forEach((file) => resumeMedia("file", file));
        audios.filter((audio) => audio.status === "pending" && audio.jobId).forEach((audio) => resumeMedia("audio", audio));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeLogId, configLoaded, videos, files, audios]);

    // 刷新后 pending 媒体记录带了 submitId 但没 jobId：先按 submitId 只读核对，查到再接回原有轮询。
    const recoveredMediaSubmitRef = useRef(new Set<string>());
    useEffect(() => {
        if (!activeLogId || !configLoaded) return;
        const recover = async (kind: "video" | "file" | "audio", item: LogMediaResult) => {
            const submitId = item.meta?.submitId;
            if (!submitId || item.jobId || item.status !== "pending") return;
            const key = `${kind}:${item.id}:${submitId}:${item.cancelPending ? "cancel" : "normal"}`;
            if (recoveredMediaSubmitRef.current.has(key) || activeMediaPolls.has(`${kind}:${item.id}`)) return;
            recoveredMediaSubmitRef.current.add(key);
            const result = await pollGenerationBySubmitId(submitId, {
                timeoutMs: 30_000,
                intervalMs: 1_500,
                // 刷新后恢复取消待确认：signal 已取消会让 helper 使用取消专用核对窗口（默认 120 秒），
                // 而不是普通 30 秒窗口，避免只查半分钟就再次停住。
                ...(item.cancelPending ? { signal: AbortSignal.abort(), cancelTimeoutMs: 120_000 } : {}),
            });
            if (result.status === "found") {
                void removePendingGeneration(submitId);
                if (item.cancelPending) {
                    void cancelRecoveredMediaJob(kind, item.id, result.job.id);
                    return;
                }
                const patch = { status: "pending" as const, jobId: result.job.id, progress: result.job.progress, error: undefined };
                if (kind === "video") {
                    patchVideoById(item.id, patch);
                    void resumeVideoTask({ ...item, ...patch });
                } else if (kind === "file") {
                    patchFileById(item.id, patch);
                    void resumeFileTask({ ...item, ...patch });
                } else {
                    patchAudioById(item.id, patch);
                    void resumeAudioTask({ ...item, ...patch });
                }
            } else if (result.status === "expired") {
                void removePendingGeneration(submitId);
                const patch = { status: "failed" as const, error: "原提交已过期，请重新发起", jobId: undefined };
                if (kind === "video") patchVideoById(item.id, patch);
                else if (kind === "file") patchFileById(item.id, patch);
                else patchAudioById(item.id, patch);
            } else if (result.status === "timeout") {
                const patch = item.cancelPending
                    ? { status: "pending" as const, error: "取消待确认：暂未查到任务，请刷新页面继续核对", jobId: undefined, cancelPending: true }
                    : { status: "pending" as const, error: "提交结果待确认，请刷新页面继续核对", jobId: undefined };
                if (kind === "video") patchVideoById(item.id, patch);
                else if (kind === "file") patchFileById(item.id, patch);
                else patchAudioById(item.id, patch);
            }
        };
        videos.filter((video) => video.status === "pending" && !video.jobId && video.meta?.submitId).forEach((video) => void recover("video", video));
        files.filter((file) => file.status === "pending" && !file.jobId && file.meta?.submitId).forEach((file) => void recover("file", file));
        audios.filter((audio) => audio.status === "pending" && !audio.jobId && audio.meta?.submitId).forEach((audio) => void recover("audio", audio));
    }, [activeLogId, configLoaded, videos, files, audios]);

    // pending 快照的全局消费入口：没有对应日志条目时仍按 submitId 只读核对；只有明确过期才清掉快照。
    const pendingScanRef = useRef(false);
    useEffect(() => {
        if (!restoreReady || !userId || pendingScanRef.current) return;
        pendingScanRef.current = true;
        void (async () => {
            const records = await listPendingGenerations(userId);
            for (const record of records) {
                const known = logsRef.current.some((log) => log.items.some((item) => item.requestMeta?.submitId === record.submitId))
                    || videosRef.current.some((video) => video.meta?.submitId === record.submitId)
                    || filesRef.current.some((file) => file.meta?.submitId === record.submitId)
                    || audiosRef.current.some((audio) => audio.meta?.submitId === record.submitId);
                if (known) continue; // 条目级恢复入口会接管并删除快照
                const result = await pollGenerationBySubmitId(record.submitId, { timeoutMs: 15_000, intervalMs: 1_500 });
                if (result.status === "expired") {
                    await removePendingGeneration(record.submitId);
                } else if (result.status === "found") {
                    // 没有日志/媒体条目的孤儿快照：不能静默忽略已存在的后台任务，明确提示并保留快照供排查。
                    message.warning(`已找回后台任务 ${result.job.id}，但当前记录中没有对应条目；请刷新记录或到生成记录中核对（提交标识 ${record.submitId}）。`);
                }
            }
        })();
    }, [restoreReady, userId]);

    /** 取消单条视频/文件/音频任务：同时取消服务端任务（用户主动取消不退点，失败/超时才退点）。 */
    const cancelMediaItem = (id: string) => {
        const key = `media:${id}`;
        const video = videosRef.current.find((item) => item.id === id);
        const file = filesRef.current.find((item) => item.id === id);
        const audio = audiosRef.current.find((item) => item.id === id);
        const jobId = video?.jobId || file?.jobId || audio?.jobId;
        const kind = video ? ("video" as const) : file ? ("file" as const) : audio ? ("audio" as const) : null;
        itemCanceledRef.current.add(key);
        if (jobId) {
            // 已有 jobId：统一走可重试的取消流程，只有服务端明确返回 cancelled/failed 才落终态。
            // 不再先发一次取消就立即把前端写成 failed；本地等待会在服务端终态后自然结束。
            if (kind) void cancelRecoveredMediaJob(kind, id, jobId);
            return;
        }
        const pendingSubmitId = video?.meta?.submitId || file?.meta?.submitId || audio?.meta?.submitId;
        if (!jobId && pendingSubmitId) {
            // 提交结果还没确认时取消：保留 pending + cancelPending，由媒体恢复 effect 继续按 submitId 查找，
            // 查到 jobId 后立即补取消；不能直接落失败后就不管可能存在的服务端任务。
            const pendingPatch = { status: "pending" as const, error: "取消待确认：正在查找任务并补取消…", cancelPending: true };
            if (video) patchVideoById(id, pendingPatch);
            else if (file) patchFileById(id, pendingPatch);
            else if (audio) patchAudioById(id, pendingPatch);
            return;
        }
        // 恢复出来的等待没有本地 controller，直接落失败，避免继续显示生成中。
        const patch = { status: "failed" as const, error: "已取消生成" };
        if (video) patchVideoById(id, patch);
        else if (file) patchFileById(id, patch);
        else if (audio) patchAudioById(id, patch);
    };

    /** 刷新单条视频/文件/音频任务状态（按 jobId 再读一次）。 */
    const refreshMediaItem = (id: string) => {
        const video = videos.find((item) => item.id === id);
        if (video?.jobId) {
            resumedMediaRef.current.delete(`video:${id}`);
            void resumeVideoTask(video);
            return;
        }
        const file = files.find((item) => item.id === id);
        if (file?.jobId) {
            resumedMediaRef.current.delete(`file:${id}`);
            void resumeFileTask(file);
            return;
        }
        const audio = audios.find((item) => item.id === id);
        if (audio?.jobId) {
            resumedMediaRef.current.delete(`audio:${id}`);
            void resumeAudioTask(audio);
        }
    };

    const stop = () => {
        explicitStopRef.current = true;
        // 图片任务：有本地等待的由中断分支统一取消一次；没有本地等待的（恢复出来的 waiting）直接走统一取消入口。
        for (const log of logsRef.current) {
            for (const item of log.items) {
                const key = `${log.id}:${item.id}`;
                const inFlightCreating = item.status === "creating" && !item.jobId;
                if (!inFlightCreating && (!item.jobId || !canPollImageItem(item))) continue;
                itemCanceledRef.current.add(key);
                if (!item.jobId) {
                    if (inFlightCreating) {
                        const inFlightSubmitId = item.requestMeta?.submitId;
                        if (submitLockRef.current) {
                            // 停止要立即释放前端提交锁并结束 submitting 文案，否则核对 effect 会被锁住、按钮卡在提交中。
                            submitLockRef.current = false;
                            setSubmissionState({
                                phase: "rejected",
                                submitId: inFlightSubmitId || requestedSubmitIdRef.current || "",
                                startedAt: Date.now(),
                                error: inFlightSubmitId ? "取消待确认，正在核对原提交…" : "已取消生成",
                            });
                        }
                        if (inFlightSubmitId) {
                            deleteItemCancelKey(log.id, item.id);
                            patchItem(log.id, item.id, { status: "creating", cancelPending: true, error: undefined, notice: "取消待确认：正在按提交标识核对原任务…" });
                            persistLog(log.id);
                            // 显式触发核对（提交锁已在上面释放），不依赖可能被锁拦截的首次 effect。
                            setImageRecoveryTick((value) => value + 1);
                        }
                    }
                    continue;
                }
                if (itemAbortsRef.current.has(key)) continue;
                void cancelSubmittedImageJob(log.id, item.id, item.jobId).finally(() => itemCanceledRef.current.delete(key));
            }
        }
        for (const video of videosRef.current) {
            if (video.status !== "pending") continue;
            if (!video.jobId) {
                itemCanceledRef.current.add(`media:${video.id}`);
                if (video.meta?.submitId) patchVideoById(video.id, { status: "pending", error: "取消待确认：正在查找任务并补取消…", cancelPending: true });
                continue;
            }
            itemCanceledRef.current.add(`media:${video.id}`);
            void cancelRecoveredMediaJob("video", video.id, video.jobId);
        }
        for (const file of filesRef.current) {
            if (file.status !== "pending") continue;
            if (!file.jobId) {
                itemCanceledRef.current.add(`media:${file.id}`);
                if (file.meta?.submitId) patchFileById(file.id, { status: "pending", error: "取消待确认：正在查找任务并补取消…", cancelPending: true });
                continue;
            }
            itemCanceledRef.current.add(`media:${file.id}`);
            void cancelRecoveredMediaJob("file", file.id, file.jobId);
        }
        for (const audio of audiosRef.current) {
            if (audio.status !== "pending") continue;
            if (!audio.jobId) {
                itemCanceledRef.current.add(`media:${audio.id}`);
                if (audio.meta?.submitId) patchAudioById(audio.id, { status: "pending", error: "取消待确认：正在查找任务并补取消…", cancelPending: true });
                continue;
            }
            itemCanceledRef.current.add(`media:${audio.id}`);
            void cancelRecoveredMediaJob("audio", audio.id, audio.jobId);
        }
        abortRef.current?.abort();
        abortRef.current = null;
        itemAbortsRef.current.forEach((controller) => controller.abort());
    };

    /*
     * Agent 入口：工具会把模式、提示词和是否自动生成通过 store 发过来，这里消费一次。
     * 生成结束后把成功/失败数回写到 Agent 任务，供 generation_get_status 查询。
     */
    const agentConsumedRef = useRef<{ image: number; video: number }>({ image: 0, video: 0 });
    useEffect(() => {
        const store = useWorkbenchAgentStore.getState();
        const runAgent = async (kind: "image" | "video", command: { nonce: number; taskId?: string; prompt?: string; run: boolean }) => {
            const text = command.prompt?.trim() || "";
            if (command.taskId) store.updateTask(command.taskId, { status: "running" });
            try {
                if (kind === "image") await generate(text);
                else await generateVideo(text);
                const log = logsRef.current.find((entry) => entry.prompt === text);
                const successCount = log?.successCount || 0;
                const failCount = log?.failCount || 0;
                if (command.taskId) store.updateTask(command.taskId, { status: successCount > 0 ? "succeeded" : "failed", successCount, failCount });
            } catch (error) {
                if (command.taskId) store.updateTask(command.taskId, { status: "failed", error: error instanceof Error ? error.message : "生成失败" });
            }
        };
        if (imageCommand && agentConsumedRef.current.image !== imageCommand.nonce) {
            agentConsumedRef.current.image = imageCommand.nonce;
            setMode("image");
            if (imageCommand.prompt) setPromptForMode(imageCommand.prompt, "image");
            store.clearImageCommand();
            if (imageCommand.run && imageCommand.prompt) void runAgent("image", imageCommand);
        }
        if (videoCommand && agentConsumedRef.current.video !== videoCommand.nonce) {
            agentConsumedRef.current.video = videoCommand.nonce;
            setMode("video");
            if (videoCommand.prompt) setPromptForMode(videoCommand.prompt, "video");
            store.clearVideoCommand();
            if (videoCommand.run && videoCommand.prompt) void runAgent("video", videoCommand);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [imageCommand, videoCommand]);

    const reset = () => {
        clearStoredDraft();
        setActiveLogId(null);
        mediaLogIdRef.current = null;
        mediaLogLoadedRef.current = null;
        videosRef.current = [];
        filesRef.current = [];
        audiosRef.current = [];
        setVideos([]);
        setFiles([]);
        setAudios([]);
        setPromptsByMode({ image: "", video: "", file: "", audio: "" });
        setReferences([]);
        setVideoRefs([]);
        setAudioRefs([]);
    };

    /** 点历史记录：结果、提示词、参考图和参数一起还原，方便直接改一版重生成。 */
    const selectLog = (logId: string) => {
        setActiveLogId(logId);
        setMobileSessionsOpen(false);
        const log = logsRef.current.find((entry) => entry.id === logId);
        if (!log) return;
        setPrompt(log.prompt || "");
        // 旧记录里可能存的是本次会话有效的 blob: 地址，回显时按 storageKey 换成稳定地址，避免裂图。
        setReferences(
            (log.references || []).map((reference) => ({
                ...reference,
                dataUrl: reference.storageKey && (!reference.dataUrl || reference.dataUrl.startsWith("blob:")) ? storageFileUrl(reference.storageKey) : reference.dataUrl,
            })),
        );
        const nextResolution = log.config?.resolution;
        if (nextResolution && RESOLUTION_OPTIONS.some((option) => option.value === nextResolution)) updateConfig("resolution", nextResolution);
        const nextQuality = log.config?.quality;
        if (nextQuality && QUALITY_OPTIONS.some((option) => option.value === nextQuality)) updateConfig("quality", nextQuality);
        if (log.config?.size) updateConfig("size", log.config.size);
        const nextCount = Math.round(Number(log.config?.count));
        if (Number.isFinite(nextCount) && nextCount >= 1) updateConfig("count", String(Math.min(500, nextCount)));
    };

    const removeLog = (logId: string) => removeLogs([logId]);

    /** 批量删除：连同这些记录产出的图片一起清掉，避免存储里留孤儿文件。 */
    const removeLogs = (logIds: string[]) => {
        if (!logIds.length) return;
        const targets = logsRef.current.filter((log) => logIds.includes(log.id));
        const storageKeys = targets.flatMap((log) => log.items.map((item) => item.image?.storageKey).filter((key): key is string => Boolean(key)));
        setLogState(logsRef.current.filter((log) => !logIds.includes(log.id)));
        void logStore.removeItems(logIds);
        if (storageKeys.length) void deleteStoredImages(storageKeys);
        if (activeLogId && logIds.includes(activeLogId)) setActiveLogId(null);
    };

    /** 上传占位：参考资源上传期间在缩略图行显示环形进度，避免用户以为没反应。 */
    const trackPendingUpload = async <T,>(name: string, kind: PendingUpload["kind"], run: (onProgress: (percent: number) => void) => Promise<T>) => {
        const id = nanoid();
        setPendingUploads((value) => [...value, { id, name, kind, progress: 0 }]);
        try {
            return await run((progress) => setPendingUploads((value) => value.map((item) => item.id === id ? { ...item, progress } : item)));
        } finally {
            setPendingUploads((value) => value.filter((item) => item.id !== id));
        }
    };

    const addReferenceFiles = async (files: File[]) => {
        // 视频模式接受视频/音频参考；图片参考三种模式都收。
        for (const file of files) {
            if (mode === "video" && file.type.startsWith("video/")) {
                try {
                    const stored = await trackPendingUpload(file.name, "video", (onProgress) => uploadMediaFile(file, "video", { title: file.name, onProgress }));
                    setVideoRefs((value) => [...value, { id: nanoid(), name: file.name, type: stored.mimeType || file.type, url: stored.url, storageKey: stored.storageKey, bytes: stored.bytes }]);
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "参考视频上传失败");
                }
            } else if (mode === "video" && file.type.startsWith("audio/")) {
                try {
                    const stored = await trackPendingUpload(file.name, "audio", (onProgress) => uploadMediaFile(file, "audio", { title: file.name, onProgress }));
                    setAudioRefs((value) => [...value, { id: nanoid(), name: file.name, type: file.type, url: stored.url, storageKey: stored.storageKey }]);
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "参考音频上传失败");
                }
            }
        }
        const images = files.filter((file) => file.type.startsWith("image/"));
        if (!images.length) return;
        const totalBytes = (await Promise.all(references.map(referenceImageBytes))).reduce((sum, bytes) => sum + bytes, 0);
        let accumulated = totalBytes;
        for (const file of images) {
            const error = referenceImageFileError({ size: file.size, name: file.name }, accumulated);
            if (error) {
                message.warning(error);
                continue;
            }
            try {
                const stored = await trackPendingUpload(file.name, "image", async (onProgress) => {
                    const dataUrl = await new Promise<string>((resolve, reject) => {
                        const reader = new FileReader();
                        reader.onload = () => resolve(String(reader.result));
                        reader.onerror = () => reject(new Error("读取文件失败"));
                        reader.readAsDataURL(file);
                    });
                    return uploadImage(dataUrl, { title: file.name, onProgress });
                });
                accumulated += stored.bytes;
                setReferences((value) => [...value, { id: nanoid(), name: file.name, type: stored.mimeType, dataUrl: stored.storageKey ? storageFileUrl(stored.storageKey) : stored.url, storageKey: stored.storageKey, bytes: stored.bytes }]);
            } catch (error) {
                message.error(error instanceof Error ? error.message : "参考图上传失败");
            }
        }
    };

    /** 调整参考图顺序：提示词里的「图1/图2」按数组顺序走，所以顺序即编号。 */
    const moveReference = (index: number, delta: number) =>
        setReferences((value) => {
            const next = [...value];
            const target = index + delta;
            if (target < 0 || target >= next.length) return value;
            [next[index], next[target]] = [next[target], next[index]];
            return next;
        });

    const insertPickedAsset = async (payload: InsertAssetPayload) => {
        setAssetPickerOpen(false);
        if (payload.kind === "text") {
            setPrompt(payload.content);
            return;
        }
        if (payload.kind !== "image") {
            message.warning("这里只能使用文本或图片素材");
            return;
        }
        const totalBytes = (await Promise.all(references.map(referenceImageBytes))).reduce((sum, bytes) => sum + bytes, 0);
        const error = referenceImageFileError({ size: payload.bytes || 0, name: payload.title }, totalBytes);
        if (error) {
            message.warning(error);
            return;
        }
        const stored = payload.storageKey ? { ...payload, url: payload.dataUrl, mimeType: payload.mimeType || "" } : await uploadImage(payload.dataUrl, { title: payload.title });
        setReferences((value) => [...value, { id: nanoid(), name: payload.title, type: stored.mimeType, dataUrl: stored.storageKey ? storageFileUrl(stored.storageKey) : stored.url, storageKey: stored.storageKey, bytes: stored.bytes }]);
    };

    const saveToAssets = (image: GeneratedImage) => {
        addAsset({
            kind: "image",
            title: activeLog?.title || "快速创作",
            coverUrl: image.dataUrl,
            tags: [],
            source: "快速创作",
            data: { dataUrl: image.dataUrl, storageKey: image.storageKey, width: image.width, height: image.height, bytes: image.bytes, mimeType: image.mimeType || "image/png" },
            metadata: { source: "quick-create", prompt: activeLog?.prompt || "" },
        });
        message.success("已加入我的资产");
    };

    const reuseAsReference = (image: GeneratedImage) => {
        setReferences((value) => [...value, { id: nanoid(), name: `结果-${value.length + 1}`, type: image.mimeType || "image/png", dataUrl: image.storageKey ? storageFileUrl(image.storageKey) : image.dataUrl, storageKey: image.storageKey, bytes: image.bytes }]);
        message.success("已加入参考图");
    };

    const isImageMode = mode === "image";
    const transparentBackground = effectiveConfig.background === "transparent";
    // 窄窗口下收进「参数」气泡里的次要参数（直接按钮选择，避免嵌套 Popover）。
    const compactParamGroups: CompactParamGroup[] = isImageMode
        ? isMidjourneyImage
            ? []
            : [
                  { label: "画质", value: resolution, options: RESOLUTION_OPTIONS, onChange: (value) => updateConfig("resolution", value) },
                  { label: "比例", value: size, options: imageAspectOptions, onChange: (value) => updateConfig("size", value) },
                  { label: "质量", value: quality, options: QUALITY_OPTIONS, onChange: (value) => updateConfig("quality", value) },
                  {
                      label: "背景",
                      value: transparentBackground ? "transparent" : "",
                      options: [
                          { value: "", label: "不透明" },
                          { value: "transparent", label: "透明" },
                      ],
                      onChange: (value) => {
                          updateConfig("background", value);
                          if (value) message.info("已开启透明背景，仅部分模型支持，生成结果请确认是 PNG");
                      },
                  },
              ]
        : mode === "video"
          ? [
                { label: "清晰度", value: videoQualityValue, options: videoQualityOptions, onChange: (value) => updateConfig("vquality", value) },
                { label: "时长", value: effectiveConfig.videoSeconds || "6", options: VSECONDS_OPTIONS, onChange: (value) => updateConfig("videoSeconds", value), custom: { label: "自定义", unit: "s", min: 1, max: 30 } },
                ...(videoSupportsWorkflow
                    ? [
                          {
                              label: "工作流",
                              value: effectiveConfig.videoWorkflowId || "none",
                              options: VWORKFLOW_OPTIONS,
                              onChange: (value: string) => updateConfig("videoWorkflowId", value),
                          },
                      ]
                    : []),
                { label: "比例", value: size, options: imageAspectOptions, onChange: (value) => updateConfig("size", value) },
            ]
          : mode === "file"
            ? [{ label: "类型", value: fileKind, options: FILE_KIND_OPTIONS, onChange: (value) => setFileKind(value as EditableFileKind) }]
            : [
                  { label: "声音", value: effectiveConfig.audioVoice || "alloy", options: audioVoiceOptions, onChange: (value) => updateConfig("audioVoice", value) },
                  { label: "格式", value: effectiveConfig.audioFormat || "mp3", options: audioFormatOptions, onChange: (value) => updateConfig("audioFormat", value) },
                  { label: "语速", value: effectiveConfig.audioSpeed || "1", options: AUDIO_SPEED_OPTIONS, onChange: (value) => updateConfig("audioSpeed", value) },
              ];
    const compactParamsExtra =
        isImageMode && !isMidjourneyImage ? (
            <div className="flex justify-end">
                <CountPill value={count} onChange={(value) => updateConfig("count", String(value))} />
            </div>
        ) : null;

    return (
        <div className="relative flex h-full min-h-0 bg-background text-foreground">
            {/* 会话栏和画布侧栏一样：默认收起，左边缘留把手，鼠标移上去展开、移出自动收回。 */}
            {!sessionsOpen ? (
                <button
                    type="button"
                    aria-label="展开记录"
                    onMouseEnter={() => setSessionsOpen(true)}
                    onClick={() => setSessionsOpen(true)}
                    className="absolute left-0 top-1/2 z-[90] hidden -translate-y-1/2 rounded-r-lg border border-l-0 border-line bg-surface px-1.5 py-3 shadow-sm transition hover:bg-surface-hover md:block"
                >
                    <span className="block text-xs tracking-[0.2em] text-fg-muted [writing-mode:vertical-rl]">展开记录</span>
                </button>
            ) : null}
            <motion.aside
                aria-label="会话面板"
                initial={{ width: 0, opacity: 0 }}
                animate={{ width: sessionsOpen ? 225 : 0, opacity: sessionsOpen ? 1 : 0 }}
                transition={{ duration: PANEL_MOTION_SECONDS, ease: PANEL_EASE }}
                onMouseLeave={() => { if (!sessionsHoldRef.current) setSessionsOpen(false); }}
                style={{ overflow: "clip" }}
                className="relative z-[60] hidden h-full shrink-0 md:block"
            >
                <div className="flex h-full w-56 flex-col border-r border-line">
                    <SessionPanel logs={logs} activeLogId={activeLogId} onNew={reset} onSelect={selectLog} onRemove={removeLog} onRemoveMany={removeLogs} onHoldOpen={(hold) => { sessionsHoldRef.current = hold; }} onClose={() => setSessionsOpen(false)} />
                </div>
            </motion.aside>

            {/* 手机端没有 hover，会话改成抽屉：点左上角按钮滑出，点遮罩关闭。 */}
            <button
                type="button"
                aria-label="打开会话"
                onClick={() => setMobileSessionsOpen(true)}
                className="absolute left-2 top-2 z-[70] flex size-8 items-center justify-center rounded-full border border-line bg-surface shadow-sm md:hidden"
            >
                <History className={`size-4 ${TEXT_MUTED}`} />
            </button>
            <Drawer
                placement="left"
                width={280}
                open={mobileSessionsOpen}
                onClose={() => setMobileSessionsOpen(false)}
                closable={false}
                styles={{ body: { padding: 0 } }}
                className="md:hidden"
            >
                <SessionPanel
                    logs={logs}
                    activeLogId={activeLogId}
                    onNew={() => {
                        reset();
                        setMobileSessionsOpen(false);
                    }}
                    onSelect={selectLog}
                    onRemove={removeLog}
                    onRemoveMany={removeLogs}
                    onHoldOpen={(hold) => { sessionsHoldRef.current = hold; }}
                    onClose={() => setMobileSessionsOpen(false)}
                />
            </Drawer>

            <PromptExpandOverlay
                open={promptExpanded}
                value={prompt}
                onChange={setPrompt}
                onClose={() => setPromptExpanded(false)}
                placeholder={isImageMode ? "描述你想要的画面…" : mode === "video" ? "描述你想要的视频画面…" : mode === "audio" ? "描述你想生成的音频内容…" : "描述你想要的 PPT / PSD 内容…"}
                anchorX={promptAnchorX}
            />
            <div className="relative flex min-w-0 flex-1 flex-col">
                {/* 新建会话入口：原来只在「记录」侧栏里，改成主区域一直可见的浮动胶囊。 */}
                <button
                    type="button"
                    onClick={() => {
                        reset();
                        scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
                    }}
                    aria-label="新建会话"
                    className="group absolute left-3 top-3 z-40 hidden items-center gap-2 rounded-full border border-line bg-surface/95 py-1 pl-1 pr-3 shadow-sm backdrop-blur transition hover:-translate-y-0.5 hover:border-line-strong hover:bg-surface-hover hover:shadow md:inline-flex"
                >
                    <span className="flex size-6 items-center justify-center rounded-full bg-accent-solid">
                        <Plus className="size-3.5 text-accent-solid-fg" />
                    </span>
                    <span className="text-xs font-medium text-fg">新建会话</span>
                </button>
                <button
                    type="button"
                    onClick={() => {
                        reset();
                        scrollRef.current?.scrollTo({ top: 0, behavior: "smooth" });
                    }}
                    aria-label="新建会话"
                    className="absolute right-2 top-2 z-[70] flex size-8 items-center justify-center rounded-full border border-line bg-surface shadow-sm md:hidden"
                >
                    <Plus className={`size-4 ${TEXT_MUTED}`} />
                </button>
                <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 pb-4 pt-14">
                    <div className="mx-auto flex min-h-full max-w-6xl flex-col justify-end">
                        {mode === "image" && submissionState && ["preparing", "submitting", "verifying"].includes(submissionState.phase) ? (
                            <div role="status" aria-live="polite" data-testid="submission-status" className="mx-auto mb-3 flex items-center gap-2 rounded-xl border border-line bg-surface px-4 py-2 text-xs text-fg-muted shadow-sm">
                                <LoaderCircle className="size-3.5 motion-safe:animate-spin" />
                                <span>{submitFeedback?.label}</span>
                                {submitFeedback?.slow ? <span className="text-fg-faint">请勿重复点击</span> : null}
                            </div>
                        ) : null}
                        {mode === "video" ? (
                            videos.length ? (
                                <VideoCarousel
                                    videos={videos}
                                    onDownload={(url) => saveAs(url, `quick-video-${Date.now()}.mp4`)}
                                    onRetry={(video) => void generateVideo(activeLog?.prompt || prompt, video.id)}
                                    onCancel={(video) => cancelMediaItem(video.id)}
                                    onRefresh={(video) => refreshMediaItem(video.id)}
                                />
                            ) : (
                                <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
                                    <div className="text-sm text-fg-muted">描述你想要的画面，按 Enter 生成视频</div>
                                    <div className="text-xs text-fg-faint">支持参考图、参考视频和参考音频</div>
                                </div>
                            )
                        ) : mode === "file" ? (
                            files.length ? (
                                <FileCarousel
                                    files={files}
                                    onDownload={(file) =>
                                        void downloadEditableFile(
                                            effectiveConfig,
                                            effectiveConfig.fileModel || effectiveConfig.model,
                                            file.url || "",
                                            file.name || "file",
                                            file.storageKey ? { storageKey: file.storageKey, mimeType: "", bytes: 0 } : undefined,
                                        ).catch((error) => message.error(error instanceof Error ? error.message : "文件下载失败"))
                                    }
                                    onRetry={(file) => void generateFile(activeLog?.prompt || prompt, file.id)}
                                    onCancel={(file) => cancelMediaItem(file.id)}
                                    onRefresh={(file) => refreshMediaItem(file.id)}
                                    onDownloadZip={(file) =>
                                        void downloadEditableFile(
                                            effectiveConfig,
                                            effectiveConfig.fileModel || effectiveConfig.model,
                                            file.zipUrl || "",
                                            `${(file.name || "file").replace(/\.[^.]+$/, "")}-素材.zip`,
                                            file.zipStorageKey ? { storageKey: file.zipStorageKey, mimeType: "application/zip", bytes: 0 } : undefined,
                                        ).catch((error) => message.error(error instanceof Error ? error.message : "素材包下载失败"))
                                    }
                                />
                            ) : (
                                <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
                                    <div className="text-sm text-fg-muted">描述你要做的东西，按 Enter 生成 PPT / PSD</div>
                                    <div className="text-xs text-fg-faint">PSD 需要至少一张参考图；SVG 可直接生成矢量稿</div>
                                </div>
                            )
                        ) : mode === "audio" ? (
                            audios.length ? (
                                <div className="mx-auto flex w-full max-w-2xl flex-col gap-2">
                                    {audios.map((audio) => (
                                        <div key={audio.id} className="rounded-xl border border-line bg-surface p-3">
                                            <div className="mb-2 flex items-center justify-between gap-2">
                                                <span className="truncate text-xs text-fg-faint">
                                                    {audio.meta ? [audio.meta.model ? modelOptionName(audio.meta.model) : "", audio.meta.quality, audio.meta.kind ? audioFormatLabel(audio.meta.kind) : ""].filter(Boolean).join(" · ") : ""}
                                                </span>
                                                <div className="flex shrink-0 items-center gap-1">
                                                    {audio.status === "failed" ? (
                                                        <button type="button" onClick={() => void generateAudio(activeLog?.prompt || prompt, audio.id)} className="rounded px-1.5 py-1 transition hover:bg-surface-hover">
                                                            <span className={TEXT_MUTED}>重试</span>
                                                        </button>
                                                    ) : audio.status === "pending" ? (
                                                        <button type="button" onClick={() => cancelMediaItem(audio.id)} className="rounded px-1.5 py-1 transition hover:bg-surface-hover">
                                                            <span className={TEXT_MUTED}>取消</span>
                                                        </button>
                                                    ) : (
                                                        <button type="button" onClick={() => saveAs(audio.url!, audio.name || "audio.mp3")} className="rounded px-1.5 py-1 transition hover:bg-surface-hover">
                                                            <span className={TEXT_MUTED}>下载</span>
                                                        </button>
                                                    )}
                                                </div>
                                            </div>
                                            {audio.status === "success" && audio.url ? (
                                                <audio src={audio.url} controls className="w-full" />
                                            ) : audio.status === "failed" ? (
                                                <div className="text-xs text-red-600">{audio.error || "音频生成失败"}</div>
                                            ) : (
                                                <div className="flex items-center gap-2 text-xs text-fg-faint">
                                                    <LoaderCircle className="size-4 animate-spin" />
                                                <span>{audio.cancelPending ? "取消待确认，正在核对任务…" : "正在生成音频…"}</span>
                                                    <PendingElapsedText startedAt={audio.taskCreatedAt} resultReceivedAt={audio.resultReceivedAt} phase={audio.phase} />
                                                </div>
                                            )}
                                        </div>
                                    ))}
                                </div>
                            ) : (
                                <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
                                    <div className="text-sm text-fg-muted">描述你想听的音频，按 Enter 生成</div>
                                    <div className="text-xs text-fg-faint">支持选择声音、格式与语速</div>
                                </div>
                            )
                        ) : !isImageMode ? (
                            <div className="flex flex-1 items-center justify-center text-sm text-fg-muted">
                                {MODES.find((entry) => entry.key === mode)?.label} 模式正在接入
                            </div>
                        ) : items.length ? (
                            <ResultCarousel
                                items={items}
                                prompt={activeLog?.prompt}
                                fallbackMeta={{ model: activeLog?.model, quality: activeLog?.config.quality, resolution: activeLog?.config.resolution, size: activeLog?.config.size }}
                                onSave={saveToAssets}
                                onReference={reuseAsReference}
                                onDownload={(image, index) => saveAs(image.dataUrl, `quick-${index + 1}.png`)}
                                onRetry={(item) => activeLogId && void retryImageItem(activeLogId, item.id)}
                                onCancel={(item) => activeLogId && cancelImageItem(activeLogId, item.id)}
                                onRefresh={(item) => activeLogId && void refreshImageItem(activeLogId, item.id)}
                                onSplit={(item) => setSplitItem(item)}
                                onMaskEdit={(item) => setMaskItem(item)}
                                onMjAction={(item, button) => activeLogId && void runMjAction(activeLogId, item, button)}
                            />
                        ) : (
                            <div className="flex flex-1 flex-col items-center justify-center gap-4 text-center">
                                <div className="text-sm text-fg-muted">描述你想要的画面，按 Enter 生成</div>
                                <div className="flex max-w-xl flex-wrap justify-center gap-2">
                                    {EXAMPLES.map((example) => (
                                        <button key={example} type="button" onClick={() => setPrompt(example)} className="rounded-full border border-line px-3 py-1.5 text-xs transition hover:bg-surface-hover">
                                            <span className={TEXT_MUTED}>{example}</span>
                                        </button>
                                    ))}
                                </div>
                            </div>
                        )}
                    </div>
                </div>

                <div
                    className={`shrink-0 border-t border-line px-4 py-3 ${dragging ? "bg-surface-hover" : ""}`}
                    onDragOver={(event) => {
                        event.preventDefault();
                        setDragging(true);
                    }}
                    onDragLeave={() => setDragging(false)}
                    onDrop={(event) => {
                        event.preventDefault();
                        setDragging(false);
                        void addReferenceFiles(Array.from(event.dataTransfer.files));
                    }}
                    onPaste={(event) => {
                        const files = Array.from(event.clipboardData.files);
                        if (files.length) void addReferenceFiles(files);
                    }}
                >
                    <div className="mx-auto max-w-6xl">
                        {references.length || videoRefs.length || audioRefs.length || pendingUploads.length ? (
                            <div className="mb-2 flex flex-wrap gap-2">
                                {references.map((reference, index) => (
                                    <div key={reference.id} className="group relative size-16 overflow-hidden rounded-lg border border-line bg-subtle">
                                        <Image
                                            src={reference.dataUrl}
                                            alt={reference.name}
                                            className="size-full object-cover"
                                            rootClassName="!size-full"
                                            preview={{ mask: null }}
                                        />
                                        {/* 编号与提示词里的「图1 / 图2」对应，顺序可调。 */}
                                        <span className="pointer-events-none absolute left-0.5 top-0.5 rounded bg-black/55 px-1 text-[10px] text-white">图{index + 1}</span>
                                        <div className="absolute inset-x-0 bottom-0 flex items-center justify-center gap-1 bg-black/45 py-0.5 opacity-0 transition group-hover:opacity-100">
                                            <button
                                                type="button"
                                                disabled={index === 0}
                                                onClick={() => moveReference(index, -1)}
                                                className="rounded p-0.5 text-white disabled:opacity-30"
                                                aria-label={`前移参考图${index + 1}`}
                                            >
                                                <ChevronLeft className="size-3" />
                                            </button>
                                            <button
                                                type="button"
                                                disabled={index === references.length - 1}
                                                onClick={() => moveReference(index, 1)}
                                                className="rounded p-0.5 text-white disabled:opacity-30"
                                                aria-label={`后移参考图${index + 1}`}
                                            >
                                                <ChevronRight className="size-3" />
                                            </button>
                                        </div>
                                        <button
                                            type="button"
                                            onClick={() => setReferences((value) => value.filter((entry) => entry.id !== reference.id))}
                                            className="absolute right-0.5 top-0.5 rounded-full bg-black/55 p-0.5 text-white opacity-0 transition group-hover:opacity-100"
                                            aria-label="移除参考图"
                                        >
                                            <X className="size-3" />
                                        </button>
                                    </div>
                                ))}
                                {videoRefs.map((reference) => (
                                    <div key={reference.id} className="group relative h-16 w-24 overflow-hidden rounded-lg border border-line bg-black">
                                        <video src={reference.url} className="size-full object-cover" muted preload="metadata" />
                                        <span className="absolute bottom-0.5 left-0.5 rounded bg-black/60 px-1 text-[10px] text-white">视频</span>
                                        <button
                                            type="button"
                                            onClick={() => setVideoRefs((value) => value.filter((entry) => entry.id !== reference.id))}
                                            className="absolute right-0.5 top-0.5 rounded-full bg-black/55 p-0.5 text-white opacity-0 transition group-hover:opacity-100"
                                            aria-label="移除参考视频"
                                        >
                                            <X className="size-3" />
                                        </button>
                                    </div>
                                ))}
                                {audioRefs.map((reference) => (
                                    <div key={reference.id} className="group relative flex h-16 w-32 items-center gap-2 rounded-lg border border-line bg-surface px-2">
                                        <Music2 className={`size-4 shrink-0 ${TEXT_MUTED}`} />
                                        <span className="truncate text-xs text-fg-muted">{reference.name}</span>
                                        <button
                                            type="button"
                                            onClick={() => setAudioRefs((value) => value.filter((entry) => entry.id !== reference.id))}
                                            className="absolute right-0.5 top-0.5 rounded-full bg-black/55 p-0.5 text-white opacity-0 transition group-hover:opacity-100"
                                            aria-label="移除参考音频"
                                        >
                                            <X className="size-3" />
                                        </button>
                                    </div>
                                ))}
                                {pendingUploads.map((upload) => (
                                    <div
                                        key={upload.id}
                                        className={`flex items-center justify-center rounded-lg border border-dashed border-line-strong bg-subtle ${upload.kind === "image" ? "size-16" : upload.kind === "video" ? "h-16 w-24" : "h-16 w-32"}`}
                                        title={`正在上传 ${upload.name}`}
                                        aria-label={`正在上传 ${upload.name}`}
                                    >
                                        <div className="relative flex items-center justify-center">
                                            <Progress type="circle" percent={upload.progress} showInfo={false} size={40} strokeWidth={6} />
                                            <span className="pointer-events-none absolute text-[10px] tabular-nums text-fg-muted">{upload.progress}%</span>
                                        </div>
                                    </div>
                                ))}
                            </div>
                        ) : null}

                        <div className="rounded-2xl border border-line bg-surface p-2">
                            {/* 放大按钮和输入框并排，避免压住输入框右侧的滚动条 */}
                            <div className="flex items-start gap-1">
                                <textarea
                                    value={prompt}
                                    onChange={(event) => setPrompt(event.target.value)}
                                    onKeyDown={(event) => {
                                        if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                                            event.preventDefault();
                                            submit();
                                        }
                                    }}
                                    rows={2}
                                    placeholder={isImageMode ? "描述你想要的画面…" : mode === "video" ? "描述你想要的视频画面…" : mode === "audio" ? "描述你想生成的音频内容…" : "描述你想要的 PPT / PSD 内容…"}
                                    className="min-w-0 flex-1 resize-none bg-transparent py-1.5 pl-2 text-sm text-fg outline-none placeholder:text-fg-faint"
                                />
                                <button
                                    ref={promptExpandRef}
                                    type="button"
                                    aria-label="放大输入"
                                    onClick={() => {
                                        const rect = promptExpandRef.current?.getBoundingClientRect();
                                        setPromptAnchorX(rect ? rect.left + rect.width / 2 : window.innerWidth / 2);
                                        setPromptExpanded(true);
                                    }}
                                    className="mt-1 shrink-0 rounded-md p-1 transition hover:bg-surface-hover"
                                >
                                    <Maximize2 className={`size-3.5 ${TEXT_MUTED}`} />
                                </button>
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                <ModePill modes={MODES} value={mode} onChange={(value) => setMode(value as CreateMode)} />
                                <span className="mx-0.5 h-4 w-px bg-line" />
                                {isImageMode ? (
                                    <>
                                        <ModelSourcePicker
                                            config={effectiveConfig}
                                            value={effectiveConfig.imageModel || ""}
                                            onChange={(value) => updateConfig("imageModel", value)}
                                            capability="image"
                                            groups={userModelGroups}
                                            pickerGroups={imageUserGroups}
                                            channelModels={imageChannelModels}
                                            isAdmin={isAdmin}
                                            channelMode={channelMode.image}
                                            onChannelModeChange={(next) => setChannelMode((prev) => ({ ...prev, image: next }))}
                                        />
                                        <span className="contents max-[1365px]:hidden">
                                            {isMidjourneyImage ? null : (
                                                <SliderPill ariaLabel="画质" options={RESOLUTION_OPTIONS} value={resolution} onChange={(value) => updateConfig("resolution", value)} hint={RESOLUTION_HINT} />
                                            )}
                                            {isMidjourneyImage ? null : <AspectPill options={imageAspectOptions} value={size} onChange={(value) => updateConfig("size", value)} />}
                                        </span>
                                        <span className="contents max-[1365px]:hidden">
                                            {isMidjourneyImage ? null : (
                                                <SliderPill ariaLabel="质量" options={QUALITY_OPTIONS} value={quality} onChange={(value) => updateConfig("quality", value)} hint={QUALITY_HINT} />
                                            )}
                                            {isMidjourneyImage ? null : (
                                            <Tooltip title={transparentBackground ? "当前：透明背景 —— 返回 PNG 带 alpha 通道；仅部分模型支持（如 gpt-image 系列），不支持的模型会按白底处理。" : "默认不透明背景。开启后请求上游生成透明背景图片，仅部分模型支持。"}>
                                            <button
                                                type="button"
                                                aria-label="透明背景"
                                                aria-pressed={transparentBackground}
                                                onClick={() => {
                                                    const next = transparentBackground ? "" : "transparent";
                                                    updateConfig("background", next);
                                                    if (next) message.info("已开启透明背景，仅部分模型支持，生成结果请确认是 PNG");
                                                }}
                                                className={`flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs transition ${transparentBackground ? "border-fg bg-surface-hover" : "border-line hover:bg-surface-hover"}`}
                                            >
                                                <span className="text-fg-faint">背景</span>
                                                <span className="text-fg-muted">{transparentBackground ? "透明" : "不透明"}</span>
                                            </button>
                                            </Tooltip>
                                            )}
                                            {isMidjourneyImage ? null : <CountPill value={count} onChange={(value) => updateConfig("count", String(value))} />}
                                        </span>
                                            {isMidjourneyImage ? (
                                                <MidjourneyParamsButton
                                                    prompt={prompt}
                                                    onChange={setPrompt}
                                                    apiFormat={imageProtocol.apiFormat}
                                                    speed={mjSpeed}
                                                    onSpeedChange={(next) => updateConfig("mjSpeed", next)}
                                                    fastMultiplier={mjFastMultiplier}
                                                />
                                            ) : null}
                                    </>
                                ) : mode === "video" ? (
                                    <>
                                        <ModelSourcePicker
                                            config={effectiveConfig}
                                            value={effectiveConfig.videoModel || ""}
                                            onChange={(value) => updateConfig("videoModel", value)}
                                            capability="video"
                                            groups={userModelGroups}
                                            pickerGroups={videoUserGroups}
                                            channelModels={videoChannelModels}
                                            isAdmin={isAdmin}
                                            channelMode={channelMode.video}
                                            onChannelModeChange={(next) => setChannelMode((prev) => ({ ...prev, video: next }))}
                                        />
                                        <span className="contents max-[1365px]:hidden">
                                            <SliderPill ariaLabel="清晰度" options={videoQualityOptions} value={videoQualityValue} onChange={(value) => updateConfig("vquality", value)} hint={VQUALITY_HINT} />
                                            <SliderPill ariaLabel="时长" options={VSECONDS_OPTIONS} value={effectiveConfig.videoSeconds || "6"} onChange={(value) => updateConfig("videoSeconds", value)} custom={{ label: "自定义", unit: "s", min: 1, max: 30 }} />
                                            {videoSupportsWorkflow ? <SliderPill ariaLabel="工作流" options={VWORKFLOW_OPTIONS} value={effectiveConfig.videoWorkflowId || "none"} onChange={(value) => updateConfig("videoWorkflowId", value)} /> : null}
                                            <AspectPill options={imageAspectOptions} value={size} onChange={(value) => updateConfig("size", value)} />
                                        </span>
                                    </>
                                ) : mode === "file" ? (
                                    <>
                                        <ModelSourcePicker
                                            config={effectiveConfig}
                                            value={effectiveConfig.fileModel || ""}
                                            onChange={(value) => updateConfig("fileModel", value)}
                                            capability="file"
                                            groups={userModelGroups}
                                            pickerGroups={fileUserGroups}
                                            channelModels={fileChannelModels}
                                            isAdmin={isAdmin}
                                            channelMode={channelMode.file}
                                            onChannelModeChange={(next) => setChannelMode((prev) => ({ ...prev, file: next }))}
                                        />
                                        <span className="contents max-[1365px]:hidden">
                                            <SliderPill ariaLabel="类型" options={FILE_KIND_OPTIONS} value={fileKind} onChange={(value) => setFileKind(value as EditableFileKind)} />
                                        </span>
                                    </>
                                ) : (
                                    <>
                                        <ModelSourcePicker
                                            config={effectiveConfig}
                                            value={effectiveConfig.audioModel || ""}
                                            onChange={(value) => updateConfig("audioModel", value)}
                                            capability="audio"
                                            groups={userModelGroups}
                                            pickerGroups={audioUserGroups}
                                            channelModels={audioChannelModels}
                                            isAdmin={isAdmin}
                                            channelMode={channelMode.audio}
                                            onChannelModeChange={(next) => setChannelMode((prev) => ({ ...prev, audio: next }))}
                                        />
                                        <span className="contents max-[1365px]:hidden">
                                            <SliderPill ariaLabel="声音" options={audioVoiceOptions} value={effectiveConfig.audioVoice || "alloy"} onChange={(value) => updateConfig("audioVoice", value)} />
                                            <SliderPill ariaLabel="格式" options={audioFormatOptions} value={effectiveConfig.audioFormat || "mp3"} onChange={(value) => updateConfig("audioFormat", value)} />
                                            <SliderPill
                                                ariaLabel="语速"
                                                options={AUDIO_SPEED_OPTIONS}
                                                value={effectiveConfig.audioSpeed || "1"}
                                                onChange={(value) => updateConfig("audioSpeed", value)}
                                            />
                                        </span>
                                    </>
                                )}
                                <span className="hidden max-[1365px]:inline-flex">
                                    <CompactParamsPill groups={compactParamGroups} extra={compactParamsExtra} />
                                </span>
                                <div className="ml-auto flex items-center gap-1">
                                    <Tooltip title="添加参考图">
                                        <button type="button" onClick={() => fileInputRef.current?.click()} className="rounded-full p-1.5 transition hover:bg-surface-hover" aria-label="添加参考图">
                                            <Plus className={`size-4 ${TEXT_MUTED}`} />
                                        </button>
                                    </Tooltip>
                                    <Tooltip title="从提示词库选择">
                                        <button type="button" onClick={() => setPromptLibraryOpen(true)} className="rounded-full p-1.5 transition hover:bg-surface-hover" aria-label="查看提示词库">
                                            <BookOpen className={`size-4 ${TEXT_MUTED}`} />
                                        </button>
                                    </Tooltip>
                                    <Tooltip title="从我的资产选择">
                                        <button type="button" onClick={() => setAssetPickerOpen(true)} className="rounded-full p-1.5 transition hover:bg-surface-hover" aria-label="从我的资产选择">
                                            <FolderPlus className={`size-4 ${TEXT_MUTED}`} />
                                        </button>
                                    </Tooltip>
                                    {isMidjourneyIIImage && activeUserModel ? (
                                        mjEstimate.estimate ? (
                                            mjEstimate.estimate.byok ? (
                                                <Tooltip title="已绑定 MOAI 账号：本次使用你自己的 MOAI 余额，不扣平台点数">
                                                    <span data-testid="estimated-cost" className="hidden shrink-0 rounded-full bg-subtle px-2 py-1 text-xs text-fg-muted min-[1024px]:inline">
                                                        使用 MOAI 余额
                                                    </span>
                                                </Tooltip>
                                            ) : mjEstimate.estimate.points > 0 ? (
                                                <Tooltip title={`预计消耗 ${mjEstimate.estimate.points} 点${mjFastSuffix}（按提示词里的 --ar / --hd / --q 等参数分档，与真实扣费同一套规则；以生成时实际扣点为准）`}>
                                                    <span data-testid="estimated-cost" className="hidden shrink-0 rounded-full bg-subtle px-2 py-1 text-xs text-fg-muted min-[1024px]:inline">
                                                        ≈ {mjEstimate.estimate.points} 点{mjFastSuffix}
                                                    </span>
                                                </Tooltip>
                                            ) : null
                                        ) : (
                                                <Tooltip title="Midjourney 的档位由提示词里的 --ar / --hd / --q 等实际参数决定；预估加载中或暂不可用，生成后按实际消耗扣点">
                                                <span data-testid="estimated-cost" className="hidden shrink-0 rounded-full bg-subtle px-2 py-1 text-xs text-fg-muted min-[1024px]:inline">
                                                    按实际参数计费
                                                </span>
                                            </Tooltip>
                                        )
                                    ) : estimatedCost > 0 ? (
                                        <Tooltip title={`预计消耗 ${estimatedCost} 点（${estimatedCostDetail}）`}>
                                            <span data-testid="estimated-cost" className="hidden shrink-0 rounded-full bg-subtle px-2 py-1 text-xs text-fg-muted min-[1024px]:inline">
                                                ≈ {estimatedCost} 点
                                            </span>
                                        </Tooltip>
                                    ) : null}
                                    <button
                                        type="button"
                                        onClick={submit}
                                        disabled={Boolean(submitFeedback?.locked) || !isOnline || hasUnresolvedSubmission}
                                        aria-busy={Boolean(submitFeedback?.locked)}
                                        data-submission-phase={submissionState?.phase || "idle"}
                                        aria-label={submissionState?.phase === "accepted" ? "再生成一组" : submitFeedback?.label || "生成"}
                                        title={hasUnresolvedSubmission ? "上一项提交结果待确认，正在继续核对，不会重复创建任务" : submitFeedback?.slow ? "正在确认提交结果，请勿重复点击" : undefined}
                                        className="flex h-9 min-w-[84px] items-center justify-center gap-1.5 rounded-full bg-accent-solid px-3 transition hover:opacity-90 active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-70"
                                    >
                                        {submitFeedback?.locked ? <LoaderCircle className="size-4 motion-safe:animate-spin text-accent-solid-fg" /> : <ArrowUp className="size-4 text-accent-solid-fg" />}
                                        <span className="whitespace-nowrap text-sm text-accent-solid-fg">{!isOnline && !submitFeedback?.locked ? "离线" : hasUnresolvedSubmission ? "核对中" : submissionState?.phase === "accepted" ? "再生成一组" : submitFeedback?.label || "生成"}</span>
                                    </button>
                                    <span role="status" aria-live="polite" className="sr-only">
                                        {submitFeedback?.locked ? submitFeedback.label : ""}
                                    </span>
                                </div>
                            </div>
                        </div>
                        <div className="mt-1.5 px-1 text-xs text-fg-faint">{!isOnline ? "当前网络离线：恢复网络后可继续提交；已发起的提交不会自动重发。" : "Enter 生成 · Shift + Enter 换行 · 可直接拖入或粘贴图片作参考"}</div>
                    </div>
                </div>
            </div>

            <input
                ref={fileInputRef}
                type="file"
                accept={mode === "video" ? "image/*,video/*,audio/*" : "image/*"}
                multiple
                className="hidden"
                onChange={(event) => {
                    void addReferenceFiles(Array.from(event.target.files || []));
                    event.target.value = "";
                }}
            />
            <AssetPickerModal open={assetPickerOpen} onClose={() => setAssetPickerOpen(false)} onInsert={(payload) => void insertPickedAsset(payload)} />
            <PromptSelectDialog open={promptLibraryOpen} onOpenChange={setPromptLibraryOpen} onSelect={(value) => setPrompt(value)} />
            {/* 和画布图片节点同款的两个编辑能力 */}
            <CanvasNodeSplitDialog dataUrl={splitItem?.image?.dataUrl || ""} open={Boolean(splitItem)} onClose={() => setSplitItem(null)} onConfirm={(params) => void confirmSplitImage(params)} description={(count) => `生成 ${count} 张切片，确认后直接加入当前创作记录`} />
            <CanvasNodeMaskEditDialog dataUrl={maskItem?.image?.dataUrl || ""} open={Boolean(maskItem)} onClose={() => setMaskItem(null)} onConfirm={(payload) => void confirmMaskEdit(payload)} />
        </div>
    );
}

/** 会话列表：桌面侧栏和手机抽屉共用同一份，避免两处各写一遍。 */
function SessionPanel({
    logs,
    activeLogId,
    onNew,
    onSelect,
    onRemove,
    onRemoveMany,
    onHoldOpen,
    onClose,
}: {
    logs: GenerationLog[];
    activeLogId: string | null;
    onNew: () => void;
    onSelect: (logId: string) => void;
    onRemove: (logId: string) => void;
    onRemoveMany: (logIds: string[]) => void;
    onHoldOpen: (hold: boolean) => void;
    onClose: () => void;
}) {
    const [selecting, setSelecting] = useState(false);
    const [selected, setSelected] = useState<string[]>([]);
    // 记录变化（比如别处删了）时，把不存在的选中项清掉。
    useEffect(() => {
        setSelected((value) => {
            const next = value.filter((id) => logs.some((log) => log.id === id));
            return next.length === value.length ? value : next;
        });
    }, [logs]);

    const allSelected = logs.length > 0 && selected.length === logs.length;
    const toggle = (logId: string) => setSelected((value) => (value.includes(logId) ? value.filter((id) => id !== logId) : [...value, logId]));
    const exitSelecting = () => {
        setSelecting(false);
        setSelected([]);
    };
    const { modal } = App.useApp();
    const confirmRemove = () => {
        if (!selected.length) return;
        // 弹窗期间鼠标会离开侧栏，锁一下不让面板自动收起。
        onHoldOpen(true);
        modal.confirm({
            title: `删除 ${selected.length} 条记录？`,
            content: "记录会和这些记录生成的图片一起删除，无法恢复。",
            okText: "删除",
            okButtonProps: { danger: true },
            cancelText: "取消",
            onOk: () => {
                onRemoveMany(selected);
                exitSelecting();
                onHoldOpen(false);
                // 确认删除后把面板收起来，回到干净状态。
                onClose();
            },
            onCancel: () => onHoldOpen(false),
        });
    };

    return (
        <>
            <div className="flex h-12 shrink-0 items-center justify-between px-3">
                {selecting ? (
                    <>
                        <span className="text-sm font-semibold">已选 {selected.length}</span>
                        <div className="flex items-center gap-0.5">
                            <button type="button" onClick={() => setSelected(allSelected ? [] : logs.map((log) => log.id))} className="rounded px-1.5 py-1 transition hover:bg-surface-hover">
                                <span className={`text-xs ${TEXT_MUTED}`}>{allSelected ? "取消全选" : "全选"}</span>
                            </button>
                            <button
                                type="button"
                                disabled={!selected.length}
                                onClick={confirmRemove}
                                className="rounded px-1.5 py-1 transition hover:bg-surface-hover disabled:opacity-40"
                            >
                                <span className="text-xs text-red-600">删除</span>
                            </button>
                            <button type="button" onClick={exitSelecting} className="rounded p-1.5 transition hover:bg-surface-hover" aria-label="取消选择">
                                <X className={`size-4 ${TEXT_MUTED}`} />
                            </button>
                        </div>
                    </>
                ) : (
                    <>
                        <span className="text-sm font-semibold">记录</span>
                        <div className="flex items-center gap-0.5">
                            {logs.length ? (
                                <Tooltip title="批量删除">
                                    <button type="button" onClick={() => setSelecting(true)} className="rounded-md p-1.5 transition hover:bg-surface-hover" aria-label="批量删除">
                                        <ListChecks className={`size-4 ${TEXT_MUTED}`} />
                                    </button>
                                </Tooltip>
                            ) : null}
                            <Tooltip title="新建会话">
                                <button type="button" onClick={onNew} className="rounded-md p-1.5 transition hover:bg-surface-hover" aria-label="新建">
                                    <Plus className={`size-4 ${TEXT_MUTED}`} />
                                </button>
                            </Tooltip>
                        </div>
                    </>
                )}
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
                {logs.length ? (
                    logs.map((log) => {
                        const checked = selected.includes(log.id);
                        return (
                            <div
                                key={log.id}
                                className={`group mb-0.5 flex items-center gap-2 rounded-lg px-2 py-2 transition ${checked ? "bg-surface-hover" : log.id === activeLogId && !selecting ? "bg-surface-hover" : "hover:bg-surface-hover"}`}
                            >
                                {selecting ? (
                                    <button
                                        type="button"
                                        onClick={() => toggle(log.id)}
                                        aria-label={checked ? "取消选择" : "选择"}
                                        className={`flex size-4 shrink-0 items-center justify-center rounded border transition ${checked ? "border-fg bg-fg" : "border-line-strong"}`}
                                    >
                                        {checked ? <Check className="size-3 text-background" /> : null}
                                    </button>
                                ) : null}
                                <button
                                    type="button"
                                    onClick={() => (selecting ? toggle(log.id) : onSelect(log.id))}
                                    className="min-w-0 flex-1 text-left"
                                >
                                    <div className="truncate text-sm text-fg">{log.prompt || "未命名"}</div>
                                    <div className="mt-0.5 truncate text-xs text-fg-faint">
                                        {log.status} · {log.time}
                                    </div>
                                </button>
                                {selecting ? null : (
                                    <button
                                        type="button"
                                        onClick={() => onRemove(log.id)}
                                        className="shrink-0 rounded p-1 opacity-0 transition hover:bg-surface group-hover:opacity-100"
                                        aria-label="删除记录"
                                    >
                                        <Trash2 className={`size-3.5 ${TEXT_MUTED}`} />
                                    </button>
                                )}
                            </div>
                        );
                    })
                ) : (
                    <div className="px-2 py-8 text-center text-xs text-fg-faint">还没有创作记录</div>
                )}
            </div>
        </>
    );
}

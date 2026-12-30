"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App, Drawer, Image, Progress, Tooltip } from "antd";
import { useConfirmGenerationCancel } from "@/hooks/use-confirm-generation-cancel";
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
import { useAutoImageSize } from "@/hooks/use-auto-image-size";
import { imageAspectOptions } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { useSharedConfigGate } from "@/hooks/use-shared-config-gate";
import { assertImagePricingProtocol, loadUserModelProtocol, modelProtocolPendingText, readModelProtocol, resolvePricedGenerationModels, synchronizeImageCandidateChannels, useModelProtocol } from "@/hooks/use-model-protocol";
import { buildImageGenerationLog, canPollImageItem, compactImageLogTraces, effectiveImageCount, finalizeImageLog, generatedImageFromJobItem, imageJobExtraItems, imageLogConfig, planInterruptedImageItem } from "@/lib/image-generation-log";
import { buildImageRequestMeta } from "@/lib/image-request-meta";
import type { ItemRequestMeta } from "@/types/image-generation";
import { buildEditableFileImages } from "@/lib/editable-file-references";
import { referenceImageBytes, referenceImageFileError, referenceImagesError } from "@/lib/reference-image-limits";
import { isNonRetryableGenerationError, shortGenerationError } from "@/lib/generation-retry";
import { childSubmitId, clearSubmitIdMetadata, createSubmitId, hasUnresolvedSubmissions, isPendingSubmitCurrent, isPersistedPreparingSubmission, isStalePendingSnapshotForItem, preparingInterruptedItemPatch, submissionFeedback, type GenerationSubmissionState } from "@/lib/generation-submit";
import { acknowledgeRejectedGeneration, applyRejectedGenerations, listPendingGenerations, listRejectedGenerations, matchesRejectedGeneration, pendingGenerationOwner, removePendingGeneration } from "@/lib/generation-pending-store";
import { requestImageJob, requestMidjourneyActionJob } from "@/services/api/image";
import { requestAudioJob } from "@/services/api/audio";
import { audioFormatLabel, audioFormatOptions, audioSpeedLabel, audioVoiceLabel, audioVoiceOptions } from "@/lib/audio-generation";
import { requestVideoJob, createVideoReferencePreparation } from "@/services/api/video";
import { downloadEditableFile, requestFileJob } from "@/services/api/editable-files";
import type { EditableFileKind } from "@/types/file-generation";
import { createMediaGeneration, mediaFields, type MediaKind, type MediaTarget } from "./media-generation";
import { cancelGenerationJob, classifyGenerationSubmissionFailure, GenerationSubmissionError, generationJobFailure, generationJobItems, generationJobMidjourney, getGenerationJobBySubmitId, isExpiredSubmissionError, isGenerationUnfinishedError, pollGenerationBySubmitId, waitGenerationJob, type GenerationJobView } from "@/services/api/generation-jobs";
import { deleteStoredImages, resolveImageUrl, uploadImage } from "@/services/image-storage";
import { storageFileUrl } from "@/services/storage-url";
import { uploadMediaFile } from "@/services/file-storage";
import { captureMidjourneyPricing, matchesMidjourneyQuote, MidjourneyPricingConfirmationError, preferMidjourneyQuote } from "@/services/api/midjourney-estimate";
import { buildVideoConfig, planVideoCandidates } from "@/lib/video-config";
import { clampVideoSeconds, miniMaxModelResolution, supportsVideoRatio, videoTier } from "@/lib/media-size";
import { useMidjourneyEstimate } from "@/hooks/use-midjourney-estimate";
import { createUserLogStore } from "@/services/user-log-store";
import { useAssetStore } from "@/stores/use-asset-store";
import { modelOptionName, resolveModelRequestConfig, selectableModelsByCapability, useConfigStore, useEffectiveConfig, type AiConfig, type MidjourneySpeed } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { syncWorkbenchTasks, useWorkbenchAgentStore, type WorkbenchCommand, type WorkbenchSettings } from "@/stores/use-workbench-agent-store";
import { estimateUserModelCost, findUserModel, formatUserModelCost, isUserModelValue, normalizeImagePricingParams, resolveUserModelCandidates, useUserModelStore, userModelIdOf, userModelImageUnitPrice, userModelMjFastMultiplier, userModelUnitPrice, userModelsByCapability } from "@/stores/use-user-model-store";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import type { GeneratedImage, GenerationLog, ImageGenerationLogItem, LogMediaResult, MediaRetryContext, MidjourneyActionSource } from "@/types/image-generation";

import { AspectPill, CompactParamsPill, CountPill, ModePill, SliderPill, type CompactParamGroup, type ParamOption } from "./components/param-controls";
import { FileCarousel, PendingElapsedText, ResultCarousel, VideoCarousel } from "./components/result-carousels";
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
const mediaKinds: MediaKind[] = ["video", "file", "audio"];
const IMAGE_CANCEL_RETRY_DELAYS_MS = [1_000, 2_000, 4_000, 8_000];

const logStore = createUserLogStore<GenerationLog>("image");
// 切页期间只交接迟到的提交回执，不传旧会话快照。新页面加载完成后按提交号消费。
const submissionReceipts = new Map<string, {
    userId: string; logId: string; itemId: string; kind?: MediaKind; jobId?: string; error?: string; expired: boolean; taskCreatedAt?: number;
}>();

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
type PendingUpload = { id: string; name: string; kind: "image" | "video" | "audio"; progress: number; mode: CreateMode };
type ModeInputs = { references: ReferenceImage[]; videoRefs: ReferenceVideo[]; audioRefs: ReferenceAudio[]; fileKind: EditableFileKind };

type QuickCreateDraft = {
    userId: string;
    logId: string | null;
    mode: "image" | "video" | "file" | "audio";
    prompts: Record<"image" | "video" | "file" | "audio", string>;
    /** 旧版单模式草稿兼容字段。 */
    prompt?: string;
    references: ReferenceImage[];
    videoRefs: ReferenceVideo[];
    audioRefs: ReferenceAudio[];
    fileKind: EditableFileKind;
    inputsByMode?: Partial<Record<CreateMode, ModeInputs>>;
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
            logId: parsed.logId || null,
            mode: parsed.mode,
            prompts,
            references: Array.isArray(parsed.references) ? parsed.references : [],
            videoRefs: Array.isArray(parsed.videoRefs) ? parsed.videoRefs : [],
            audioRefs: Array.isArray(parsed.audioRefs) ? parsed.audioRefs : [],
            fileKind: parsed.fileKind || "ppt",
            inputsByMode: parsed.inputsByMode || {},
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
type OnCreated = (logId: string, itemIds: string[]) => void;

const MODES: Array<{ key: CreateMode; label: string }> = [
    { key: "image", label: "图片" },
    { key: "video", label: "视频" },
    { key: "file", label: "PPT&PSD" },
    { key: "audio", label: "音频" },
];

export default function QuickCreatePage() {
    const { message } = App.useApp();
    const confirmGenerationCancel = useConfirmGenerationCancel();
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
    const restorationTouchedRef = useRef(false);
    const markRestorationInteraction = () => { restorationTouchedRef.current = true; };
    const restorationPendingRef = useRef(0);
    const referenceSessionVersionRef = useRef(0);
    const referencePreparationsRef = useRef(new Map<symbol, { kinds: PendingUpload["kind"][]; userId?: string; mode: CreateMode }>());
    const referenceAppendQueueRef = useRef(new Map<CreateMode, Promise<void>>());
    const referenceMediaQueuesRef = useRef(new Map<CreateMode, { video: Promise<void>; audio: Promise<void> }>());
    const referenceImageSizesRef = useRef(new WeakMap<ReferenceImage, Promise<number>>());
    const [restorationTick, setRestorationTick] = useState(0);
    const advanceReferenceSession = () => {
        referenceSessionVersionRef.current++;
        restorationPendingRef.current = 0;
        referencePreparationsRef.current.clear();
        referenceAppendQueueRef.current.clear();
        referenceMediaQueuesRef.current.clear();
        referenceImageSizesRef.current = new WeakMap();
        setPendingUploads(() => []);
        setRestorationTick((value) => value + 1);
    };
    // 只等待当前编辑会话的准备；旧响应无权写回，也不能扣减新会话的准备计数。
    const hasPendingReferences = (targetMode: string) => [...referencePreparationsRef.current.values()].some(({ kinds, userId, mode }) =>
        mode === targetMode && userId === useUserStore.getState().user?.id && (targetMode === "video" ? kinds.length > 0 : targetMode === "image" || targetMode === "file" ? kinds.includes("image") : false));
    const withReferencePreparation = async (run: (isCurrent: () => boolean) => Promise<void>, kinds: PendingUpload["kind"][] = ["image"]) => {
        const owner = useUserStore.getState().user?.id, key = Symbol();
        if ([...referencePreparationsRef.current.values()].some((entry) => entry.userId !== owner)) advanceReferenceSession();
        const version = referenceSessionVersionRef.current;
        const isCurrent = () => referenceSessionVersionRef.current === version && !unmountingRef.current && useUserStore.getState().user?.id === owner;
        referencePreparationsRef.current.set(key, { kinds, userId: owner, mode });
        restorationPendingRef.current++;
        setRestorationTick((value) => value + 1);
        try { await run(isCurrent); }
        catch (error) {
            if (isCurrent()) message.error(`${error instanceof Error ? error.message : "参考图读取失败"}，请移除或重新选择失效的参考图后重试`);
        }
        finally {
            if (referenceSessionVersionRef.current === version) {
                referencePreparationsRef.current.delete(key);
                restorationPendingRef.current--;
                if (!unmountingRef.current) setRestorationTick((value) => value + 1);
            }
        }
    };
    const getReferenceInputs = (targetMode: CreateMode): ModeInputs => {
        if (targetMode === referenceModeRef.current) return { references: referencesRef.current, videoRefs: videoRefsRef.current, audioRefs: audioRefsRef.current, fileKind };
        let input = modeInputsRef.current.get(targetMode);
        if (!input) { input = { references: [], videoRefs: [], audioRefs: [], fileKind: "ppt" }; modeInputsRef.current.set(targetMode, input); }
        return input;
    };
    const updateReferenceInputs = (targetMode: CreateMode, patch: Partial<ModeInputs>) => {
        if (targetMode === referenceModeRef.current) {
            if (patch.references) setReferences(() => patch.references!);
            if (patch.videoRefs) setVideoRefs(() => patch.videoRefs!);
            if (patch.audioRefs) setAudioRefs(() => patch.audioRefs!);
        } else modeInputsRef.current.set(targetMode, { ...getReferenceInputs(targetMode), ...patch });
        setRestorationTick((value) => value + 1);
    };
    const readReferenceImageBytes = (image: ReferenceImage) => {
        const cache = referenceImageSizesRef.current;
        let pending = cache.get(image);
        if (!pending) {
            pending = referenceImageBytes(image).catch((error) => { cache.delete(image); throw error; });
            cache.set(image, pending);
        }
        return pending;
    };
    const sizedReferenceImages = (images: ReferenceImage[]) => Promise.all(images.map(async (image) => ({ ...image, bytes: await readReferenceImageBytes(image) })));
    // 内容可并行准备，容量校验与追加按本会话的选择顺序执行；旧会话不阻塞新队列。
    const appendReferenceImage = async (prepare: () => Promise<ReferenceImage | undefined>, isCurrent: () => boolean, file?: Pick<Blob, "size"> & { name?: string }, targetMode = mode) => {
        const previous = referenceAppendQueueRef.current.get(targetMode) || Promise.resolve();
        let release!: () => void;
        referenceAppendQueueRef.current.set(targetMode, new Promise<void>((resolve) => { release = resolve; }));
        try {
            const knownError = file && referenceImageFileError(file, getReferenceInputs(targetMode).references.reduce((total, image) => total + (Number.isFinite(image.bytes) && Number(image.bytes) > 0 ? Number(image.bytes) : 0), 0));
            if (knownError) { message.warning(knownError); return false; }
            while (isCurrent()) {
                const snapshot = getReferenceInputs(targetMode).references;
                let error: unknown;
                try {
                    const existing = await sizedReferenceImages(snapshot);
                    error = await referenceImagesError(existing) || (file && referenceImageFileError(file, existing.reduce((total, image) => total + image.bytes, 0)));
                } catch (reason) { error = reason; }
                if (!isCurrent()) return false;
                if (snapshot !== getReferenceInputs(targetMode).references) continue;
                if (error) throw error instanceof Error ? error : new Error(String(error));
                break;
            }
            if (!isCurrent()) return false;
            const image = await prepare();
            if (!image || !isCurrent()) return false;
            const reference = { ...image, bytes: await readReferenceImageBytes(image) };
            await previous;
            while (isCurrent()) {
                const snapshot = getReferenceInputs(targetMode).references;
                let error: unknown;
                try { error = await referenceImagesError([...(await sizedReferenceImages(snapshot)), reference]); }
                catch (reason) { error = reason; }
                if (!isCurrent()) return false;
                if (snapshot !== getReferenceInputs(targetMode).references) continue;
                if (error) { message.warning(error instanceof Error ? error.message : String(error)); return false; }
                markRestorationInteraction();
                updateReferenceInputs(targetMode, { references: [...snapshot, reference.name ? reference : { ...reference, name: `结果-${snapshot.length + 1}` }] });
                return true;
            }
            return false;
        } finally { await previous; release(); }
    };
    // 一次明确提交的同步单飞锁：在第一次 await 之前占住，拿到 jobId 或确认未创建后才释放。
    const submitLockRef = useRef(false);
    const requestedSubmitIdRef = useRef<string | null>(null);
    const activeImageRunsRef = useRef(0);
    const [submissionState, setSubmissionState] = useState<GenerationSubmissionState | null>(null);
    const [imageRecoveryTick, setImageRecoveryTick] = useState(0);
    const [submitTick, setSubmitTick] = useState(Date.now());
    const [isOnline, setIsOnline] = useState(true);
    const submitVerifyRef = useRef(false);
    const [mode, setMode] = useState<CreateMode>("image");
    const referenceModeRef = useRef(mode);
    referenceModeRef.current = mode;
    const [promptsByMode, setPromptsByMode] = useState<Record<CreateMode, string>>({ image: "", video: "", file: "", audio: "" });
    const prompt = promptsByMode[mode];
    const setPrompt = (value: string) => {
        if (value !== prompt) markRestorationInteraction();
        setPromptsByMode((current) => ({ ...current, [mode]: value }));
    };
    const setPromptForMode = (value: string, targetMode: CreateMode) => setPromptsByMode((current) => ({ ...current, [targetMode]: value }));
    const [references, setReferenceState] = useState<ReferenceImage[]>([]);
    const referencesRef = useRef(references);
    const setReferences = (value: ReferenceImage[] | ((current: ReferenceImage[]) => ReferenceImage[])) => {
        referencesRef.current = typeof value === "function" ? value(referencesRef.current) : value;
        setReferenceState(referencesRef.current);
    };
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
    const [activeLogId, setActiveLogState] = useState<string | null>(null);
    const activeLogIdRef = useRef(activeLogId);
    const setActiveLogId = (id: string | null) => { activeLogIdRef.current = id; setActiveLogState(id); };
    const [restoreReady, setRestoreReady] = useState(false);
    const [logsLoaded, setLogsLoaded] = useState(false);
    const [historyError, setHistoryError] = useState("");
    const [pendingSubmitIds, setPendingSubmitIds] = useState<string[] | null>(null);
    const historyReloadRef = useRef<() => void>(() => {});
    const imagePreparationRef = useRef<{ logId: string | null; submitId: string } | null>(null);
    const imagePreparationsRef = useRef(new Map<string, symbol>());
    const deletingLogIdsRef = useRef(new Set<string>());
    const [logSaveError, setLogSaveError] = useState("");
    const failedLogSavesRef = useRef(new Set<string>());
    const modeInputsRef = useRef(new Map<CreateMode, ModeInputs>());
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
    const maskEditPreparationRef = useRef<{ key: string; controller: AbortController; release: () => void } | null>(null);
    const [dragging, setDragging] = useState(false);
    const [sessionsOpen, setSessionsOpen] = useState(false);
    // 弹确认框时鼠标会离开侧栏，这里锁住避免面板自动收起。
    const sessionsHoldRef = useRef(false);
    const [mobileSessionsOpen, setMobileSessionsOpen] = useState(false);
    // 视频模式：参考视频/音频与单条生成结果（视频目前一次出一条）。
    const [videoRefs, setVideoReferenceState] = useState<ReferenceVideo[]>([]);
    const videoRefsRef = useRef(videoRefs);
    const setVideoRefs = (value: ReferenceVideo[] | ((current: ReferenceVideo[]) => ReferenceVideo[])) => {
        videoRefsRef.current = typeof value === "function" ? value(videoRefsRef.current) : value;
        setVideoReferenceState(videoRefsRef.current);
    };
    const [audioRefs, setAudioReferenceState] = useState<ReferenceAudio[]>([]);
    const audioRefsRef = useRef(audioRefs);
    const setAudioRefs = (value: ReferenceAudio[] | ((current: ReferenceAudio[]) => ReferenceAudio[])) => {
        audioRefsRef.current = typeof value === "function" ? value(audioRefsRef.current) : value;
        setAudioReferenceState(audioRefsRef.current);
    };
    const [fileKind, setFileKind] = useState<EditableFileKind>("ppt");
    const referenceUserIdRef = useRef(userId);
    useEffect(() => {
        if (referenceUserIdRef.current === userId) return;
        referenceUserIdRef.current = userId;
        advanceReferenceSession();
        modeInputsRef.current.clear();
        setActiveLogId(null);
        setPromptsByMode({ image: "", video: "", file: "", audio: "" });
        setReferences([]);
        setVideoRefs([]);
        setAudioRefs([]);
        setFileKind("ppt");
    }, [userId]);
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
    const imageProtocol = useModelProtocol(effectiveConfig.imageModel || model, "image");
    const isMidjourneyImage = imageProtocol.apiFormat === "midjourney" || imageProtocol.apiFormat === "midjourney_ii" || imageProtocol.apiFormat === "midjourney_native";
    // MJ II 一次提交固定 1 个任务（单次出图是一组候选图），隐藏的数量选择器不能再生效；
    // 但不清空用户的数量偏好，切回普通模型后原来的数量还在。
    const isMidjourneyIIImage = mode === "image" && (imageProtocol.apiFormat === "midjourney_ii" || imageProtocol.apiFormat === "midjourney_native");
    const isNativeMidjourneyImage = mode === "image" && imageProtocol.apiFormat === "midjourney_native";
    const mjSpeed: MidjourneySpeed = isNativeMidjourneyImage && effectiveConfig.mjSpeed === "fast" ? "fast" : "relax";
    const effectiveCount = mode === "image" ? effectiveImageCount(imageProtocol.apiFormat, count) : count;
    const isGeminiImage = imageProtocol.apiFormat === "gemini";
    const imageForEdit = mode === "image" && references.length > 0;
    const autoSize = useAutoImageSize(mode === "image" ? imageProtocol.apiFormat : undefined, size, resolution, references[0]);
    // Grok auto/缺省的档位与请求构造共用同一套文档默认值；含是否有参考图（生成 low / 图生图 medium）。
    const imagePricingParams = useMemo(
        () => normalizeImagePricingParams(imageProtocol.apiFormat, { resolution: effectiveConfig.resolution, size: autoSize?.size ?? effectiveConfig.size, quality: effectiveConfig.quality, forEdit: imageForEdit }),
        [imageProtocol.apiFormat, effectiveConfig.resolution, effectiveConfig.size, effectiveConfig.quality, imageForEdit, autoSize?.size],
    );
    const videoProtocol = useModelProtocol(videoModel, "video");
    const videoPricingPending = mode === "video" && (!videoProtocol.apiFormat || videoProtocol.mixed);
    const imagePricingPending = mode === "image" && isUserModelValue(model) && (!imageProtocol.apiFormat || imageProtocol.mixed);
    const pricingPending = imagePricingPending || videoPricingPending;
    const pendingProtocol = mode === "image" ? imageProtocol : videoProtocol;
    const isMiniMaxVideo = videoProtocol.apiFormat === "minimax";
    const videoAspectOptions = imageAspectOptions.filter(({ value }) => supportsVideoRatio(videoProtocol.apiFormat, value));
    const videoSupportsWorkflow = videoProtocol.supportsWorkflowId;
    const fixedQuality = isMiniMaxVideo ? miniMaxModelResolution(videoProtocol.modelName) : undefined;
    const videoQualityOptions = isMiniMaxVideo
        ? VIDEO_QUALITY_OPTIONS_MINIMAX.filter((entry) => !fixedQuality || entry.value === fixedQuality)
        : VIDEO_QUALITY_OPTIONS_STANDARD;
    const videoQualityDefault = fixedQuality || (isMiniMaxVideo ? "768" : "720");
    const videoQualityValue = videoQualityOptions.some((option) => option.value === effectiveConfig.vquality) ? effectiveConfig.vquality || videoQualityDefault : videoQualityDefault;

    // 当前模式选中的用户模型 + 预估消耗点数（按次×数量 / 按秒×时长）。
    const activeUserModel = findUserModel(userModelGroups, effectiveConfig[`${mode}Model`] || effectiveConfig.model);
    const mjFastMultiplier = userModelMjFastMultiplier(activeUserModel);
    const mjFastSuffix = isNativeMidjourneyImage && mjSpeed === "fast" ? `（Fast ×${Number.isInteger(mjFastMultiplier) ? mjFastMultiplier : mjFastMultiplier.toFixed(2)}）` : "";
    const videoSecondsValue = Number(clampVideoSeconds(effectiveConfig.videoSeconds));
    const videoPriceTier = videoTier(videoProtocol.apiFormat, size, videoQualityValue, videoProtocol.modelName);
    const estimatedCost = useMemo(
        () =>
            isMidjourneyIIImage
                ? 0
                : estimateUserModelCost(activeUserModel, {
                      capability: mode,
                      count: mode === "image" ? effectiveCount : 1,
                      seconds: mode === "video" ? videoSecondsValue : undefined,
                      quality: mode === "image" ? (isGeminiImage ? undefined : imagePricingParams.quality) : mode === "video" ? videoPriceTier : undefined,
                      resolution: mode === "image" ? imagePricingParams.resolution : undefined,
                  }),
        [activeUserModel, mode, effectiveCount, videoSecondsValue, videoPriceTier, imagePricingParams, isGeminiImage, isMidjourneyIIImage],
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
        const groups = capability === "image" ? imageUserGroups : capability === "video" ? videoUserGroups : capability === "file" ? fileUserGroups : audioUserGroups;
        if (groups.some((group) => group.options.some((option) => option.value === value))) return null;
        return groups.length ? "请先选择模型" : "暂无可用模型，请联系管理员";
    };
    const estimatedCostDetail = useMemo(() => {
        if (!activeUserModel || estimatedCost <= 0) return "";
        const unitPrice = mode === "image" ? userModelImageUnitPrice(activeUserModel, imagePricingParams.resolution, isGeminiImage ? undefined : imagePricingParams.quality) : mode === "video" ? userModelUnitPrice(activeUserModel, videoPriceTier) : activeUserModel.creditCost;
        if (mode === "video" && activeUserModel.billingMode === "per_second") return `${unitPrice} 点/秒 × ${videoSecondsValue}s`;
        const units = mode === "image" ? effectiveCount : 1;
        return `${unitPrice} 点/次 × ${units}`;
    }, [activeUserModel, estimatedCost, mode, effectiveCount, videoSecondsValue, videoPriceTier, imagePricingParams, isGeminiImage]);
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

    const persistLogNow = useCallback(async (logId: string) => {
        if (unmountingRef.current) throw new Error("页面已离开，本次未提交");
        const latest = logsRef.current.find((entry) => entry.id === logId);
        if (!latest || deletingLogIdsRef.current.has(logId)) throw new Error("原会话已删除或正在删除，本次未提交");
        try {
            await logStore.setItem(latest.id, compactImageLogTraces(latest));
            failedLogSavesRef.current.delete(logId);
            if (!failedLogSavesRef.current.size) setLogSaveError("");
            for (const receipt of await listRejectedGenerations(userId)) {
                if (receipt.logId !== logId) continue;
                const field = receipt.kind === "image" ? "items" : mediaFields[receipt.kind as MediaKind];
                const item = latest[field]?.find((entry) => entry.id === receipt.itemId);
                if (item && matchesRejectedGeneration(item, receipt) && item.status === "failed" && !item.submissionPhase) await acknowledgeRejectedGeneration(userId, receipt.submitId, receipt.taskCreatedAt);
            }
        } catch (error) {
            if (!unmountingRef.current) {
                failedLogSavesRef.current.add(logId);
                setLogSaveError(error instanceof Error ? error.message : "生成记录保存失败");
            }
            throw error;
        }
    }, [userId]);
    // 普通进度更新仍可后台写；关键提交路径（runSlot 发 POST 前）必须 await persistLogNow。
    const persistLog = useCallback((logId: string) => {
        void persistLogNow(logId).catch(() => undefined);
    }, [persistLogNow]);

    const settlePendingSubmission = useCallback((submitId?: string) => {
        if (!submitId || useUserStore.getState().user?.id !== userId) return;
        setPendingSubmitIds((ids) => ids?.includes(submitId) ? ids.filter((id) => id !== submitId) : ids);
        void removePendingGeneration(submitId, userId);
    }, [userId]);

    const applyLogRejections = useCallback((logs: GenerationLog[], receipts: Awaited<ReturnType<typeof listRejectedGenerations>>) => {
        setLogState(applyRejectedGenerations(logs, receipts).map((log, index) => log === logs[index] ? log : finalizeImageLog(log)));
        const logIds = new Set<string>();
        for (const receipt of receipts) {
            const log = logsRef.current.find((log) => log.id === receipt.logId);
            const field = receipt.kind === "image" ? "items" : mediaFields[receipt.kind as MediaKind];
            const item = log?.[field]?.find((item) => item.id === receipt.itemId);
            if (item && matchesRejectedGeneration(item, receipt) && item.status === "failed") {
                settlePendingSubmission(receipt.submitId);
                logIds.add(receipt.logId);
            }
        }
        for (const logId of logIds) persistLog(logId);
    }, [setLogState, settlePendingSubmission, persistLog]);

    const beginImagePreparation = (logId: string, itemId?: string) => {
        const key = `${logId}:${itemId || "new-mask"}`;
        if (deletingLogIdsRef.current.has(logId) || imagePreparationsRef.current.has(key)) return;
        const token = Symbol();
        imagePreparationsRef.current.set(key, token);
        const owner = useUserStore.getState().user?.id;
        const source = logsRef.current.find((log) => log.id === logId)?.items.find((item) => item.id === itemId);
        return {
            current: () => Boolean(logsRef.current.some((log) => log.id === logId) && !unmountingRef.current && useUserStore.getState().user?.id === owner
                && !deletingLogIdsRef.current.has(logId) && imagePreparationsRef.current.get(key) === token
                && (!itemId || source && logsRef.current.find((log) => log.id === logId)?.items.find((item) => item.id === itemId) === source)),
            release: () => { if (imagePreparationsRef.current.get(key) === token) imagePreparationsRef.current.delete(key); },
        };
    };

    const patchItem = useCallback(
        (logId: string, itemId: string, patch: Partial<ImageGenerationLogItem>) => {
            if (patch.jobId || patch.status === "failed") {
                const previous = logsRef.current.find((log) => log.id === logId)?.items.find((item) => item.id === itemId);
                settlePendingSubmission(previous?.requestMeta?.submitId);
            }
            if (unmountingRef.current && (patch.jobId || patch.status === "failed")) {
                const previous = logsRef.current.find((log) => log.id === logId)?.items.find((item) => item.id === itemId);
                const submitId = previous?.requestMeta?.submitId;
                if (previous && submitId && isPendingSubmitCurrent(previous, submitId)) {
                    submissionReceipts.set(submitId, {
                        userId, logId, itemId, jobId: patch.jobId, error: patch.error,
                        taskCreatedAt: previous.taskCreatedAt,
                        expired: Boolean(patch.requestMeta && !patch.requestMeta.submitId),
                    });
                    window.dispatchEvent(new Event("fcwx:image-log-updated"));
                }
            }
            patchLog(logId, (log) => ({ ...log, items: log.items.map((item) => (item.id === itemId ? { ...item, ...patch } : item)) }));
        },
        [patchLog, userId, settlePendingSubmission],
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
            platformCharged: job.platformCharged,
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

    // 媒体条目只存在会话日志中。切换会话后，仍按最初的 logId 定位，不把旧数组覆盖到新会话。
    const putMedia = useCallback(({ logId, kind, id }: MediaTarget, item: LogMediaResult) => {
        const field = mediaFields[kind];
        patchLog(logId, (log) => {
            const list = log[field] || [];
            const index = list.findIndex((entry) => entry.id === id);
            return { ...log, [field]: index === -1 ? [...list, item] : list.map((entry, i) => i === index ? item : entry) };
        });
    }, [patchLog]);
    const media = useMemo(() => createMediaGeneration({
        userId,
        read: (id) => logsRef.current.find((entry) => entry.id === id),
        put: putMedia,
        save: persistLogNow,
        settled: settlePendingSubmission,
        mounted: () => !unmountingRef.current && useUserStore.getState().user?.id === userId,
        sameUser: () => useUserStore.getState().user?.id === userId,
        handoff: ({ logId, kind, id }, submitId, patch) => {
            submissionReceipts.set(submitId, {
                userId, logId, itemId: id, kind, jobId: patch.jobId, error: patch.error,
                taskCreatedAt: patch.taskCreatedAt,
                expired: Boolean(patch.meta && !patch.meta.submitId),
            });
            window.dispatchEvent(new Event("fcwx:image-log-updated"));
        },
    }), [userId, putMedia, persistLogNow, settlePendingSubmission]);
    useEffect(() => () => media.dispose(), [media]);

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
            if (log.id !== activeLogId) setActiveLogId(log.id);
            return log.id;
        },
        [activeLogId, effectiveConfig, setLogState],
    );

    // 只更新仍在等待同一回执的条目。新任务、已找回的结果和已删除的记录都不能被旧实例覆盖。
    useEffect(() => {
        const onImageLogUpdated = () => {
            if (!logsLoaded || !userId || unmountingRef.current) return;
            for (const [submitId, receipt] of submissionReceipts) {
                submissionReceipts.delete(submitId);
                if (receipt.userId !== userId) continue;
                const { logId, itemId, jobId, kind } = receipt;
                if (kind) {
                    const entry = logsRef.current.find((log) => log.id === logId)?.[mediaFields[kind]]?.find((item) => item.id === itemId);
                    if (!entry || entry.status !== "pending" || entry.jobId || entry.meta?.submitId !== submitId || entry.submissionPhase !== "submitting"
                        || receipt.taskCreatedAt !== undefined && entry.taskCreatedAt !== receipt.taskCreatedAt) continue;
                    putMedia({ kind, logId, id: itemId }, {
                        ...entry, jobId, status: jobId ? "pending" : "failed", submissionPhase: undefined,
                        error: receipt.error, cancelPending: Boolean(jobId && entry.cancelPending),
                        meta: receipt.expired ? clearSubmitIdMetadata(entry.meta) : entry.meta,
                    });
                    persistLog(logId);
                    continue;
                }
                const current = logsRef.current.find((log) => log.id === logId)?.items.find((item) => item.id === itemId);
                if (!current || !isPendingSubmitCurrent(current, submitId) || receipt.taskCreatedAt !== undefined && current.taskCreatedAt !== receipt.taskCreatedAt) continue;
                patchItem(logId, itemId, jobId ? {
                    status: "waiting", jobId, submissionPhase: undefined, error: undefined, notice: undefined,
                } : {
                    status: "failed", error: receipt.error || "生成已中断，请重试", notice: undefined,
                    cancelPending: false, submissionPhase: undefined,
                    requestMeta: receipt.expired ? clearSubmitIdMetadata(current.requestMeta) : current.requestMeta,
                });
                persistLog(logId);
            }
            void listRejectedGenerations(userId).then((receipts) => {
                const interruptions = receipts.filter((receipt) => receipt.interrupted);
                if (!disposed && !unmountingRef.current && useUserStore.getState().user?.id === userId && interruptions.length) applyLogRejections(logsRef.current, interruptions);
            }).catch(() => undefined);
        };
        let disposed = false;
        onImageLogUpdated();
        window.addEventListener("fcwx:image-log-updated", onImageLogUpdated);
        window.addEventListener("fcwx:generation-rejected", onImageLogUpdated);
        window.addEventListener("online", onImageLogUpdated);
        return () => {
            disposed = true;
            window.removeEventListener("fcwx:image-log-updated", onImageLogUpdated);
            window.removeEventListener("fcwx:generation-rejected", onImageLogUpdated);
            window.removeEventListener("online", onImageLogUpdated);
        };
    }, [logsLoaded, userId, patchItem, persistLog, putMedia, applyLogRejections]);

    // 打开记录时只补转存一次缺少 storageKey 的图片。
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
                        persistLog(log.id);
                    });
            }
        },
        [patchItem, persistLog],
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
        if (!configLoaded || !userModelsLoaded || (isAdmin && channelMode.image)) return;
        const current = effectiveConfig.imageModel || effectiveConfig.model;
        const next = imageUserGroups.some((group) => group.options.some((option) => option.value === current))
            ? current : imageUserGroups[0]?.options[0]?.value || "";
        if (effectiveConfig.imageModel !== next) updateConfig("imageModel", next);
    }, [configLoaded, imageUserGroups, effectiveConfig.imageModel, effectiveConfig.model, channelMode.image, isAdmin, userModelsLoaded]);

    useEffect(() => {
        if (!configLoaded || !userModelsLoaded || (isAdmin && channelMode.video)) return;
        const current = effectiveConfig.videoModel || effectiveConfig.model;
        const next = videoUserGroups.some((group) => group.options.some((option) => option.value === current))
            ? current : videoUserGroups[0]?.options[0]?.value || "";
        if (effectiveConfig.videoModel !== next) updateConfig("videoModel", next);
    }, [configLoaded, videoUserGroups, effectiveConfig.videoModel, effectiveConfig.model, channelMode.video, isAdmin, userModelsLoaded]);

    useEffect(() => {
        if (!configLoaded || !userModelsLoaded || (isAdmin && channelMode.file)) return;
        const current = effectiveConfig.fileModel || effectiveConfig.model;
        const next = fileUserGroups.some((group) => group.options.some((option) => option.value === current))
            ? current : fileUserGroups[0]?.options[0]?.value || "";
        if (effectiveConfig.fileModel !== next) updateConfig("fileModel", next);
    }, [configLoaded, fileUserGroups, effectiveConfig.fileModel, effectiveConfig.model, channelMode.file, isAdmin, userModelsLoaded]);

    useEffect(() => {
        if (!configLoaded || !userModelsLoaded || (isAdmin && channelMode.audio)) return;
        const current = effectiveConfig.audioModel || effectiveConfig.model;
        const next = audioUserGroups.some((group) => group.options.some((option) => option.value === current))
            ? current : audioUserGroups[0]?.options[0]?.value || "";
        if (effectiveConfig.audioModel !== next) updateConfig("audioModel", next);
    }, [configLoaded, audioUserGroups, effectiveConfig.audioModel, effectiveConfig.model, channelMode.audio, isAdmin, userModelsLoaded]);

    // 历史会话与图片创作页共用同一份日志，两边看到的是同一条记录。
    useEffect(() => {
        // React Strict Mode 开发环境会“初始化→清理→再次初始化”：清理只代表这一轮 effect 卸载，
        // 再次执行 setup 必须恢复为未卸载，否则之后的所有生成都会被误判成页面已卸载。
        unmountingRef.current = false;
        let disposed = false;
        let loading = false, complete = false;
        const load = () => {
            if (disposed || loading || complete) return;
            loading = true;
            setHistoryError("");
            const loaded: GenerationLog[] = [];
            let rejections: Awaited<ReturnType<typeof listRejectedGenerations>> = [];
            const snapshots = listPendingGenerations(userId).then((records) => {
                if (!disposed) setPendingSubmitIds(records.filter((record) => record.logId).map((record) => record.submitId));
            });
            void Promise.all([snapshots, listRejectedGenerations(userId).then((records) => { rejections = records; }), logStore
                .iterate((log) => {
                    for (const kind of mediaKinds) {
                        for (const item of log[mediaFields[kind]] || []) {
                            if (item.storageKey) item.url = storageFileUrl(item.storageKey);
                            if (item.zipStorageKey) item.zipUrl = storageFileUrl(item.zipStorageKey);
                        }
                    }
                    loaded.push(log);
                })])
                .then(() => {
                    if (disposed) return;
                    // GET 发出后可能已有新任务或进度写回；同 ID 以当前页面为准，不覆盖新结果。
                    const merged = new Map([...loaded, ...logsRef.current].map((log) => [log.id, log]));
                    // 同会话也按条目合并，GET 中其它标签页新增的结果不能被本页旧副本漏掉。
                    for (const remote of loaded) {
                        const local = logsRef.current.find((log) => log.id === remote.id);
                        if (!local) continue;
                        const fields = ["items", "videos", "audios", "files"] as const;
                        if (!fields.some((field) => remote[field]?.some((item) => !local[field]?.some((entry) => entry.id === item.id)))) continue;
                        const combined = { ...remote, ...local };
                        for (const field of fields) {
                            const entries = new Map([...(remote[field] || []), ...(local[field] || [])].map((item) => [item.id, item]));
                            Object.assign(combined, { [field]: [...entries.values()] });
                        }
                        merged.set(remote.id, finalizeImageLog(combined));
                    }
                    applyLogRejections([...merged.values()].sort((a, b) => b.createdAt - a.createdAt), rejections);
                    setLogsLoaded(true);
                    complete = true;
                })
                .catch((error) => { if (!disposed) setHistoryError(error instanceof Error ? error.message : "生成记录读取失败"); })
                .finally(() => { loading = false; });
        };
        historyReloadRef.current = load;
        load();
        window.addEventListener("online", load);
        return () => {
            disposed = true;
            window.removeEventListener("online", load);
            unmountingRef.current = true;
            // 卸载只中断本地等待；服务端任务由新页面按提交号或任务号接管。
            itemAbortsRef.current.forEach((controller) => controller.abort());
        };
    }, [setLogState]);

    /*
     * 保持会话：只要这个标签页里存过，就恢复上次选中的那条。
     * 刷新、切到别的菜单再回来都算同一个会话；换账号不恢复，点「新建」才清空。
     * 注意不要用 performance 的 navigation type 判断——那是「文档加载」的类型，
     * 一次刷新之后它就一直是 reload，区分不了后续的客户端路由跳转。
     */
    useEffect(() => {
        if (restoreReady || !userId || !logsLoaded || restorationPendingRef.current) return;
        const stored = readStoredSession();
        setRestoreReady(true);
        if (restorationTouchedRef.current) return;
        if (!stored || stored.userId !== userId) {
            clearStoredSession();
            return;
        }
        if (draftRestoredRef.current && activeLogId === stored.logId) return;
        if (logs.some((log) => log.id === stored.logId)) selectLog(stored.logId, true);
        else clearStoredSession();
        // selectLog 定义在下方，放进依赖数组会在渲染期触发 TDZ，这里按需调用即可。
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [restoreReady, userId, logs, logsLoaded, restorationTick]);

    // 草稿恢复必须在历史记录还原之后执行，否则会被 selectLog 里的空参考图覆盖。
    useEffect(() => {
        if ((!restoreReady && !historyError && !restorationTouchedRef.current) || draftRestoredRef.current || !userId || restorationPendingRef.current) return;
        draftRestoredRef.current = true;
        const draft = restorationTouchedRef.current ? null : readStoredDraft();
        const selected = readStoredSession();
        if (draft && draft.userId === userId && draft.logId === (selected?.userId === userId ? selected.logId : null)) {
            setMode(draft.mode);
            referenceModeRef.current = draft.mode;
            setFileKind(draft.fileKind);
            modeInputsRef.current = new Map(Object.entries(draft.inputsByMode || {}) as [CreateMode, ModeInputs][]);
            // 模式快照即明确编辑，空数组也需要恢复，不能复活历史参考。
            const hasContent = Boolean(Object.keys(draft.inputsByMode || {}).length || Object.values(draft.prompts).some((value) => value.trim()) || draft.references.length || draft.videoRefs.length || draft.audioRefs.length);
            if (hasContent) {
                if (!restoreReady) setActiveLogId(draft.logId);
                setPromptsByMode(draft.prompts);
                setReferences(draft.references);
                setVideoRefs(draft.videoRefs);
                setAudioRefs(draft.audioRefs);
            }
        }
        setDraftReady(true);
    }, [restoreReady, userId, restorationTick, historyError, promptsByMode, activeLogId]);

    // 状态变化就存草稿：只存已经落到服务端的图片（storageKey/URL），
    // 避免把 base64 塞进 sessionStorage 撑爆配额。
    useEffect(() => {
        if (!draftReady || !userId) return;
        const version = referenceSessionVersionRef.current;
        const timer = window.setTimeout(() => {
            if (version !== referenceSessionVersionRef.current || useUserStore.getState().user?.id !== userId) return;
            if (activeLogId) sessionStorage.setItem(ACTIVE_SESSION_KEY, JSON.stringify({ userId, logId: activeLogId }));
            else clearStoredSession();
            const stableInputs = (input: ModeInputs): ModeInputs => ({
                references: input.references.filter((ref) => ref.storageKey || /^(https?:\/\/|\/go-api\/)/i.test(ref.dataUrl || ""))
                    .map(({ id, name, type, bytes, width, height, storageKey, dataUrl }) => ({ id, name, type, bytes, width, height, storageKey, dataUrl: storageKey ? storageFileUrl(storageKey) : dataUrl })),
                videoRefs: input.videoRefs.filter((ref) => ref.storageKey || /^https?:\/\//i.test(ref.url))
                    .map(({ id, name, type, bytes, width, height, durationMs, storageKey, url }) => ({ id, name, type, bytes, width, height, durationMs, storageKey, url: storageKey ? storageFileUrl(storageKey) : url })),
                audioRefs: input.audioRefs.filter((ref) => ref.storageKey || /^https?:\/\//i.test(ref.url))
                    .map(({ id, name, type, bytes, durationMs, storageKey, url }) => ({ id, name, type, bytes, durationMs, storageKey, url: storageKey ? storageFileUrl(storageKey) : url })),
                fileKind: input.fileKind,
            });
            const current = stableInputs({ references, videoRefs, audioRefs, fileKind });
            sessionStorage.setItem(
                DRAFT_KEY,
                JSON.stringify({
                    userId,
                    logId: activeLogId,
                    mode,
                    prompts: promptsByMode,
                    ...current,
                    inputsByMode: { ...Object.fromEntries([...modeInputsRef.current].map(([key, input]) => [key, stableInputs(input)])), [mode]: current },
                }),
            );
        }, 300);
        return () => window.clearTimeout(timer);
    }, [draftReady, userId, activeLogId, mode, promptsByMode, references, videoRefs, audioRefs, fileKind, restorationTick]);
    // 选中变化就记下来；「新建」后清空。
    useEffect(() => {
        if (!restoreReady || !userId || restorationPendingRef.current) return;
        if (activeLogId) sessionStorage.setItem(ACTIVE_SESSION_KEY, JSON.stringify({ userId, logId: activeLogId }));
        else clearStoredSession();
    }, [restoreReady, userId, activeLogId, restorationTick]);

    const activeLog = logs.find((log) => log.id === activeLogId) ?? null;
    const items = activeLog?.items ?? [];
    const videos = activeLog?.videos ?? [];
    const files = activeLog?.files ?? [];
    const audios = activeLog?.audios ?? [];
    // 上一项提交结果还没确认（有 submitId、没有 jobId）时禁止主按钮再开新 submitId，避免旧任务晚到+新任务双扣。
    // 未确认提交按全局所有记录、所有媒体类型检查：切到“新建”或别的模式也不能绕过幂等保护再开新 submitId。
    const hasUnresolvedSubmission = hasUnresolvedSubmissions(logsRef.current) || Boolean(pendingSubmitIds?.some((submitId) =>
        !logsRef.current.some((log) => log.items.some((item) => item.requestMeta?.submitId === submitId)
            || mediaKinds.some((kind) => log[mediaFields[kind]]?.some((item) => item.meta?.submitId === submitId)))));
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
    // 普通图片失败重试的条目级提交锁：候选解析是异步的，必须在第一个 await 前同步占用，防止连点重复建任务。
    const imageRetryLocksRef = useRef(new Set<string>());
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
        const current = () => logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
        const isTerminalItem = (item: ImageGenerationLogItem) => item.status === "success" || item.status === "failed";
        // 同一任务也可能被手动刷新/其它路径先确认终态：迟到的取消超时不能把终态倒退成 waiting。
        const clearTerminalCancelIntent = (item: ImageGenerationLogItem) => {
            itemCanceledRef.current.delete(`${logId}:${itemId}`);
            if (item.cancelPending) {
                patchItem(logId, itemId, { cancelPending: false });
                persistLog(logId);
            }
        };
        // 取消状态必须绑定具体任务：旧任务 A 的迟到取消响应不得修改已重试的新任务 B。
        const initial = current();
        if (!initial || initial.jobId !== jobId) return;
        if (isTerminalItem(initial)) {
            clearTerminalCancelIntent(initial);
            return;
        }
        if (cancelInFlightRef.current.has(jobId)) return;
        cancelInFlightRef.current.add(jobId);
        try {
            // 取消请求一发起就先持久化取消意图：若取消响应/重试期间刷新，恢复 effect 能继续补取消。
            if (current()?.jobId !== jobId) return;
            patchItem(logId, itemId, { cancelPending: true });
            persistLog(logId);
            for (let attempt = 0; ; attempt += 1) {
                const before = current();
                if (!before || before.jobId !== jobId) return;
                if (isTerminalItem(before)) {
                    clearTerminalCancelIntent(before);
                    return;
                }
                let job: GenerationJobView | null = null;
                let requestFailed = false;
                try {
                    job = await cancelGenerationJob(jobId);
                } catch {
                    requestFailed = true;
                }
                const item = current();
                if (!item || item.jobId !== jobId) return;
                if (isTerminalItem(item)) {
                    clearTerminalCancelIntent(item);
                    return;
                }
                if (job?.status === "succeeded") {
                    const receivedAt = Date.now();
                    const durationMs = Math.max(0, receivedAt - (item.taskCreatedAt || receivedAt));
                    itemCanceledRef.current.delete(`${logId}:${itemId}`);
                    patchItem(logId, itemId, { status: "rendering", progress: 100, cancelPending: false, submissionPhase: undefined, resultReceivedAt: receivedAt, waitingDurationMs: durationMs });
                    applyImageJobSuccess(logId, itemId, job, durationMs);
                    persistLog(logId);
                    return;
                }
                if (job?.status === "failed") {
                    itemCanceledRef.current.delete(`${logId}:${itemId}`);
                    patchItem(logId, itemId, { status: "failed", error: generationJobFailure(job), notice: undefined, cancelPending: false, submissionPhase: undefined });
                    persistLog(logId);
                    return;
                }
                if (job?.status === "cancelled") {
                    itemCanceledRef.current.delete(`${logId}:${itemId}`);
                    patchItem(logId, itemId, { status: "failed", error: "已取消生成", notice: undefined, cancelPending: false, submissionPhase: undefined });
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
                        error: undefined,
                        notice: "取消确认失败，请稍后再次点击取消或刷新页面",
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
                const afterDelay = current();
                if (!afterDelay || afterDelay.jobId !== jobId) return;
                if (isTerminalItem(afterDelay)) {
                    clearTerminalCancelIntent(afterDelay);
                    return;
                }
            }
        } finally {
            cancelInFlightRef.current.delete(jobId);
        }
    };

    /** 图片结果统一走「提交后端任务并等待」入口，本地不再轮询上游或转存。 */
    const runSlot = async (logId: string, itemId: string, text: string, config: AiConfig, refs: ReferenceImage[], globalSignal: AbortSignal, mask?: ReferenceImage, submitId?: string, onAccepted?: () => void, slotState?: { submitted: boolean; uncertain: boolean; error: string; nonRetryable: boolean; cancelled?: boolean }) => {
        // 同一次 generate 的候选判断使用自己的局部状态；旧任务完成时不能覆盖新任务的全局引用。
        const slot = slotState || { submitted: false, uncertain: false, error: "", nonRetryable: false, cancelled: false };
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
        // 候选解析期间页面可能已卸载：此时控制器尚未注册到卸载清理列表，必须在运行前立即中止。
        if (unmountingRef.current) controller.abort();
        const signal = controller.signal;
        const latestItem = () => logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
        const assertOwner = () => {
            if (signal.aborted || unmountingRef.current || !submitId || latestItem()?.requestMeta?.submitId !== submitId || deletingLogIdsRef.current.has(logId)) throw new Error("原生成操作已失效，本次未提交");
        };
        // 取消意图以条目持久化的 cancelPending 为最终依据，内存标记在 finally/刷新后可能已消失。
        const hasCancelRequest = () => itemCanceledRef.current.has(key) || explicitStopRef.current || Boolean(latestItem()?.cancelPending);
        const markUncertainCreating = (message: string) => {
            const canceling = hasCancelRequest();
            if (canceling) slot.cancelled = true;
            markUncertain(message);
            patchItem(logId, itemId, {
                status: "creating",
                submissionPhase: "submitting",
                jobId: undefined,
                error: undefined,
                cancelPending: canceling,
                notice: canceling ? "取消待确认：正在按提交标识核对原任务…" : "提交结果核对中…",
            });
            persistLog(logId);
        };
        const onGlobalAbort = () => controller.abort();
        globalSignal.addEventListener("abort", onGlobalAbort, { once: true });
        if (globalSignal.aborted) controller.abort();
        const startedAt = Date.now();
        let postStarted = false;
        if (!latestItem() || latestItem()?.requestMeta?.submitId !== submitId) {
            markError("原生成操作已失效，本次未提交", true);
            releaseItemController(key);
            globalSignal.removeEventListener("abort", onGlobalAbort);
            return false;
        }
        deleteItemCancelKey(logId, itemId);
        patchItem(logId, itemId, { status: "creating", submissionPhase: "preparing", syncPending: false, jobId: undefined, task: undefined, taskCreatedAt: startedAt, waitingDurationMs: 0, renderDurationMs: 0, error: undefined, cancelPending: false, notice: "正在提交…", mj: undefined });
        try {
            assertOwner();
            // 每次真实 POST 前必须等 creating + 本次 submitId/requestMeta 真正落库：
            // 单纯 fire-and-forget 在网络慢时会出现“POST 已发出、记录仍是旧提交号”，刷新只能恢复旧任务。
            try {
                await persistLogNow(logId);
            } catch (error) {
                const reason = error instanceof Error ? error.message : "保存失败";
                throw new Error(`生成记录保存失败：${reason}`);
            }
            assertOwner();
            // 服务端持有任务：提交后由后端重放上游请求、轮询、转存结果并结算点数，前端只等终态。
            const outcome = await requestImageJob(config, text, refs, mask, {
                signal,
                submitId,
                logId,
                itemId,
                taskCreatedAt: startedAt,
                onPostStarted: () => {
                    postStarted = true;
                },
                onBeforePost: async () => {
                    // 真正准备发包：先切 submitting 并等待落库，刷新后才会按 submitId 只读核对；
                    // preparing 阶段刷新则明确未发包，可直接判中断并允许重试。
                    assertOwner();
                    patchItem(logId, itemId, { submissionPhase: "submitting" });
                    try {
                        await persistLogNow(logId);
                    } catch (error) {
                        const reason = error instanceof Error ? error.message : "保存失败";
                        throw new Error(`生成记录保存失败：${reason}`);
                    }
                    assertOwner();
                },
                onProgress: (job) => {
                    const current = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
                    if (current?.jobId === job.id && current.progress === job.progress) return;
                    patchItem(logId, itemId, { progress: job.progress, jobId: job.id });
                },
                onSubmitted: (job) => {
                    settlePendingSubmission(submitId);
                    // 拿到 jobId 说明任务已建立（服务端已扣点）：主循环据此判断不再换候选渠道。
                    markSubmitted();
                    // 先把 jobId 落进记录：切页/刷新回来后靠它继续读取同一个任务。
                    // byok 标记让结果卡片知道这次扣的是用户自己的 MOAI 余额；每次都以本次任务为准（重试可能换了计费来源）。
                    const currentMeta = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId)?.requestMeta || {};
                    patchItem(logId, itemId, {
                        status: "waiting",
                        jobId: job.id,
                        midjourneyQuote: undefined,
                        task: undefined,
                        progress: job.progress,
                        taskCreatedAt: startedAt,
                        waitingDurationMs: 0,
                        renderDurationMs: 0,
                        error: undefined,
                        submissionPhase: undefined,
                        requestMeta: { ...currentMeta, byok: Boolean(job.byok), platformCharged: job.platformCharged, ...(job.midjourneyMode ? { midjourneyMode: job.midjourneyMode } : {}) },
                    });
                    persistLog(logId);
                    onAccepted?.();
                },
            });
            const receivedAt = Date.now();
            const durationMs = Math.max(0, receivedAt - startedAt);
            patchItem(logId, itemId, { status: "rendering", progress: 100, resultReceivedAt: receivedAt, waitingDurationMs: durationMs });
            applyImageJobSuccess(logId, itemId, outcome.job, durationMs);
            patchItem(logId, itemId, { submissionPhase: undefined });
            persistLog(logId);
            return true;
        } catch (error) {
              const failureKind = classifyGenerationSubmissionFailure(error, { signalAborted: signal.aborted });
              if (failureKind === "uncertain") {
                  // 已经发出 POST 但没拿到回执：不能当失败，也不能换候选/换请求重发。
                  // 若同时有取消意图，必须把 cancelPending 持久化；回执丢失后找回任务时要据此补发取消。
                  markUncertainCreating(error instanceof Error ? error.message : "提交结果待确认");
                  return false;
              }
              if (failureKind === "expired") {
                  if (hasCancelRequest()) slot.cancelled = true;
                  const expiredMessage = error instanceof Error ? error.message : "提交已过期";
                  markError(expiredMessage, true);
                  patchItem(logId, itemId, { status: "failed", error: expiredMessage, notice: undefined, cancelPending: false, submissionPhase: undefined, requestMeta: clearSubmitIdMetadata(latestItem()?.requestMeta) });
                  persistLog(logId);
                  return false;
              }
              if (failureKind === "conflict" && submitId) {
                  // 同键 409 说明服务端已有该键的记录；不能直接换新 submitId 再建一个。
                  // 先按原键查询原任务，能查到就接回；查不到/查询异常都保持待确认，交给主循环的只读核对。
                  let recovered: GenerationJobView | null = null;
                  try {
                      recovered = await getGenerationJobBySubmitId(submitId);
                  } catch (lookupError) {
                      if (lookupError instanceof GenerationSubmissionError && lookupError.kind === "expired") {
                          if (hasCancelRequest()) slot.cancelled = true;
                          markError(lookupError.message, true);
                          patchItem(logId, itemId, { status: "failed", error: lookupError.message, notice: undefined, cancelPending: false, submissionPhase: undefined, requestMeta: clearSubmitIdMetadata(latestItem()?.requestMeta) });
                          persistLog(logId);
                          return false;
                      }
                      markUncertainCreating(error instanceof Error ? error.message : "提交结果核对中");
                      return false;
                  }
                    if (recovered) {
                        const canceling = hasCancelRequest();
                        markSubmitted();
                        if (canceling) slot.cancelled = true;
                        // 成功找回即消费掉首提交留下的待提交快照，避免旧 A 快照之后覆盖重试成功的新 B。
                        settlePendingSubmission(submitId);
                        patchItem(logId, itemId, { status: "waiting", jobId: recovered.id, progress: recovered.progress, notice: undefined, error: undefined, cancelPending: canceling, taskCreatedAt: Date.now(), submissionPhase: undefined });
                        persistLog(logId);
                        if (canceling) {
                            void cancelSubmittedImageJob(logId, itemId, recovered.id);
                            return false;
                        }
                        onAccepted?.();
                      void refreshImageItem(logId, itemId);
                      return true;
                  }
                  markUncertainCreating("提交标识已被使用，正在核对原任务");
                  return false;
              }
              if (failureKind === "rejected") {
                  // 服务端明确拒绝（如 402/本地校验失败）表示没有创建任务：即使同时点了取消也必须直接结束，
                  // 不能把取消待确认持久化成 creating 让恢复逻辑永远找任务。
                  const canceling = hasCancelRequest();
                  if (canceling) slot.cancelled = true;
                  const rejectedMessage = error instanceof Error ? error.message : "生成失败";
                  markError(rejectedMessage, isNonRetryableGenerationError(error) || canceling);
                  patchItem(logId, itemId, { status: "failed", error: rejectedMessage, notice: undefined, cancelPending: false, submissionPhase: undefined,
                      ...(error instanceof MidjourneyPricingConfirmationError && !signal.aborted ? { midjourneyQuote: error.confirmation } : {}) });
                  persistLog(logId);
                  return false;
              }
              if (failureKind === "aborted") {
                slot.cancelled = true;
                const current = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
                const plan = planInterruptedImageItem({ explicitStop: explicitStopRef.current, itemCanceled: itemCanceledRef.current.has(key), hasJobId: Boolean(current?.jobId), postStarted });
                // 主动停止/取消单条：取消请求与终态处理统一交给 cancelSubmittedImageJob（只发一次，按服务端终态落地）；
                // 切页面只停本地等待，保留 jobId 回来续上。
                if (plan.cancelBackend && current?.jobId) {
                    void cancelSubmittedImageJob(logId, itemId, current.jobId);
                    return false;
                }
                patchItem(logId, itemId, { status: plan.status, error: plan.error, notice: plan.notice, cancelPending: "cancelPending" in plan ? plan.cancelPending : false, submissionPhase: plan.status === "creating" ? "submitting" : undefined });
                persistLog(logId);
                return false;
            }
            const message2 = error instanceof Error ? error.message : "生成失败";
            // 点数不足 / 内容拒绝这类错误换渠道也没用，标记后主循环会直接停。
            markError(message2, isNonRetryableGenerationError(error) || /生成记录保存失败/.test(message2));
            // 只是查不到任务状态时，服务端任务可能还在跑：保留 jobId 标成 waiting，
            // 让「回来自动续上」的恢复逻辑接着查，不要判成生成失败。
            const current = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
            if (failureKind === "unfinished" && current?.jobId) {
                patchItem(logId, itemId, { status: "waiting", error: undefined, notice: QUERY_PAUSE_NOTICE, submissionPhase: undefined });
            } else {
                patchItem(logId, itemId, { status: "failed", error: message2, notice: undefined, submissionPhase: undefined });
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
        const jobId = item.jobId;
        const currentItem = () => logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
        const key = `${logId}:${itemId}`;
        if (itemAbortsRef.current.has(key)) return;
        const controller = itemController(key);
        patchItem(logId, itemId, { status: "waiting", notice: undefined });
        try {
            // 直接复用带重试的轮询：恢复入口先自己读一次的话，这一次 GET
            // 恰好网络抖动就会进 catch 把记录持久化成 failed，而此时后台任务
            // 可能仍在正常生成并扣费，canPollImageItem 之后又拒绝恢复。
            const job = await waitGenerationJob(jobId, {
                signal: controller.signal,
                onProgress: (next) => {
                    const latest = currentItem();
                    if (!latest || latest.jobId !== jobId || next.progress === latest.progress) return;
                    patchItem(logId, itemId, { progress: next.progress });
                },
            });
            // 异步查回后先核对任务归属：期间重试产生的 B 不能被旧 A 的刷新结果覆盖。
            const latest = currentItem();
            if (!latest || latest.jobId !== jobId) return;
            if (job.status === "succeeded") {
                const receivedAt = Date.now();
                const durationMs = Math.max(0, receivedAt - (item.taskCreatedAt || log.createdAt));
                patchItem(logId, itemId, { status: "rendering", progress: 100, resultReceivedAt: receivedAt, waitingDurationMs: durationMs });
                // 恢复路径同样补齐多图结果（按 storageKey 去重），并校正 byok 计费来源。
                applyImageJobSuccess(logId, itemId, job, durationMs);
                itemCanceledRef.current.delete(key);
                patchItem(logId, itemId, { cancelPending: false, submissionPhase: undefined });
            } else {
                // 手动刷新查到取消/失败终态也必须清掉取消意图与内存标记，否则新重试会继承旧状态。
                itemCanceledRef.current.delete(key);
                patchItem(logId, itemId, { status: "failed", error: generationJobFailure(job), notice: undefined, cancelPending: false, submissionPhase: undefined });
            }
            persistLog(logId);
        } catch (error) {
            if (controller.signal.aborted) {
                const latest = currentItem();
                if ((explicitStopRef.current || itemCanceledRef.current.has(key)) && latest?.jobId) {
                    // 取消请求与终态处理统一走 cancelSubmittedImageJob：若服务端其实已完成，要恢复结果而不是标已取消。
                    void cancelSubmittedImageJob(logId, itemId, latest.jobId);
                }
                return;
            }
            const latest = currentItem();
            if (!latest || latest.jobId !== jobId) return;
            // 查询不通不等于任务失败：保留 jobId 标成 waiting，
            // 让下次进入页面时还能重新接管（后台可能已经成功）。
            if (isGenerationUnfinishedError(error)) {
                patchItem(logId, itemId, { status: "waiting", error: undefined, notice: QUERY_PAUSE_NOTICE });
            } else {
                itemCanceledRef.current.delete(key);
                patchItem(logId, itemId, { status: "failed", error: error instanceof Error ? error.message : "刷新失败", notice: undefined, cancelPending: false, submissionPhase: undefined });
            }
            persistLog(logId);
        } finally {
            const latest = currentItem();
            if (!latest || latest.jobId === jobId) itemCanceledRef.current.delete(key);
            releaseItemController(key);
        }
    };

    /** 取消单条图片生成：取消请求与终态处理统一走 cancelSubmittedImageJob（只发一次）。 */
    const cancelImageItemNow = (logId: string, itemId: string) => {
        const key = `${logId}:${itemId}`;
        const item = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
        itemCanceledRef.current.add(key);
        // 点击即持久化取消意图：即使取消响应/回执尚未返回就刷新，恢复也能继续取消而不是展示成功。
        if (item && (item.status === "creating" || item.status === "waiting")) {
            patchItem(logId, itemId, { cancelPending: true });
            persistLog(logId);
        }
        if (itemAbortsRef.current.has(key)) {
            // 有本地等待：只中断等待，由等待分支统一取消一次并按服务端终态落地。
            cancelItems([key]);
            return;
        }
        if (item?.jobId) {
            // 终态清理由 cancelSubmittedImageJob 在确认仍属于该 jobId 后执行，避免旧 A 的 finally 清掉 B 的取消意图。
            void cancelSubmittedImageJob(logId, itemId, item.jobId);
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
        itemCanceledRef.current.delete(key);
        patchItem(logId, itemId, { status: "failed", error: "已取消生成", notice: undefined, cancelPending: false, submissionPhase: undefined });
        persistLog(logId);
    };
    const cancelImageItem = (logId: string, itemId: string) => {
        const item = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
        if (!item) return;
        void confirmGenerationCancel(`image:${logId}:${itemId}`, [{
            jobId: item.jobId,
            submitId: item.submissionPhase === "preparing" ? undefined : item.requestMeta?.submitId,
            platformCharged: item.submissionPhase === "preparing" ? false : item.jobId ? item.requestMeta?.platformCharged : undefined,
            isCurrent: () => {
                const current = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
                return Boolean(current && (current.status === "creating" || current.status === "waiting") && current.requestMeta?.submitId === item.requestMeta?.submitId && (!item.jobId || current.jobId === item.jobId));
            },
        }], () => cancelImageItemNow(logId, itemId));
    };

    // 刷新/重进页面时，把记录里没跑完的图片任务续上（否则记录会一直停在「生成中」）。
    const resumedImageItemsRef = useRef(new Set<string>());
    useEffect(() => {
        const log = logsRef.current.find((entry) => entry.id === activeLogId);
        if (!log || !configLoaded) return;
        for (const item of log.items) {
            if (!item.jobId || item.cancelPending || !canPollImageItem(item)) continue;
            const key = `${log.id}:${item.id}:${item.jobId}`;
            if (resumedImageItemsRef.current.has(key) || itemAbortsRef.current.has(`${log.id}:${item.id}`)) continue;
            resumedImageItemsRef.current.add(key);
            void refreshImageItem(log.id, item.id);
        }
    }, [activeLogId, configLoaded, logs, imageRecoveryTick]);

    // 刷新后已有 jobId 但取消意图仍在（cancelPending）：先补取消，不能进入普通结果轮询/展示。
    // 取消意图只在 cancelSubmittedImageJob 收到服务端明确终态后清除；退避耗尽保留标记等刷新或再次点击。
    const resumedImageCancelRef = useRef(new Set<string>());
    useEffect(() => {
        if (!configLoaded) return;
        for (const log of logsRef.current) {
            for (const item of log.items) {
                if (!item.jobId || !item.cancelPending) continue;
                const key = `${log.id}:${item.id}:${item.jobId}`;
                if (resumedImageCancelRef.current.has(key)) continue;
                resumedImageCancelRef.current.add(key);
                void cancelSubmittedImageJob(log.id, item.id, item.jobId);
            }
        }
    }, [configLoaded, logs, imageRecoveryTick]);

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
            // 只保存了 preparing：POST 肯定还没发出。刷新后直接判准备中断并允许重试，不能进入 30 秒核对把入口锁死。
            if (isPersistedPreparingSubmission(item)) {
                const itemKey = `${log.id}:${item.id}`;
                if (recoveredSubmitItemsRef.current.has(`${itemKey}:${submitId}`) || itemAbortsRef.current.has(itemKey)) continue;
                // preparing 已证明从未发出 POST：清除旧提交号，用户重试会拿到新 submitId，
                // 不会复用这个已死的恢复去重键导致真正回执丢失后不自动核对。
                recoveredSubmitItemsRef.current.delete(`${itemKey}:${submitId}`);
                patchItem(log.id, item.id, preparingInterruptedItemPatch(item));
                settlePendingSubmission(submitId);
                persistLog(log.id);
                continue;
            }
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
                    if (!current || !isPendingSubmitCurrent(current, submitId) || current.taskCreatedAt !== item.taskCreatedAt) return;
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
                    if (unmountingRef.current) return;
                    const latest = logsRef.current.find((entry) => entry.id === log.id)?.items.find((entry) => entry.id === item.id);
                    if (latest && latest.taskCreatedAt !== item.taskCreatedAt) return;
                    if (!latest || !isPendingSubmitCurrent(latest, submitId)) {
                        // 核对期间用户又重试/取消/成功：旧提交的回执与提示都不得写回新版本条目。
                        if (!latest || latest.jobId || latest.status !== "creating" || latest.requestMeta?.submitId !== submitId) {
                            settlePendingSubmission(submitId);
                        }
                        return;
                    }
                    if (result.status === "found") {
                        settlePendingSubmission(submitId);
                        const shouldCancel = Boolean(latest?.cancelPending);
                        patchItem(log.id, item.id, { status: "waiting", jobId: result.job.id, progress: result.job.progress, notice: undefined, error: undefined, cancelPending: shouldCancel, taskCreatedAt: Date.now(), submissionPhase: undefined });
                        persistLog(log.id);
                        // 主动停止后迟到的原任务：先补取消，由 cancelSubmittedImageJob 按服务端终态落地。
                        if (shouldCancel) void cancelSubmittedImageJob(log.id, item.id, result.job.id);
                        else void refreshImageItem(log.id, item.id);
                        return;
                    }
                    if (result.status === "expired") {
                        settlePendingSubmission(submitId);
                        itemCanceledRef.current.delete(`${log.id}:${item.id}`);
                        patchItem(log.id, item.id, { status: "failed", error: "原提交已过期，请重新发起", notice: undefined, cancelPending: false, submissionPhase: undefined, requestMeta: clearSubmitIdMetadata(latest?.requestMeta ?? item.requestMeta) });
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
                    if (!latest || !isPendingSubmitCurrent(latest, submitId) || latest.taskCreatedAt !== item.taskCreatedAt) return;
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
                    // 回执丢失时正是 creating + submitId 且无 jobId：同样属于未完成动作，不能再建第二个。
                    (["waiting", "rendering"].includes(item.status) || (item.status === "creating" && Boolean(item.jobId || item.requestMeta?.submitId))),
            ),
        );
    };

    const pendingImage = (logId: string, itemId: string, submitId: string) => {
        if (unmountingRef.current) return;
        const item = logsRef.current.find((log) => log.id === logId)?.items.find((entry) => entry.id === itemId);
        return item && isPendingSubmitCurrent(item, submitId) ? item : undefined;
    };

    // 批量与蒙版共用主动核对。全局恢复可能先一步写回，查到、查空和异常都须复核原提交。
    const verifyImageSubmission = async (logId: string, itemId: string, submitId: string, onAccepted?: () => void) => {
        if (!pendingImage(logId, itemId, submitId)) return false;
        let job: GenerationJobView | null = null;
        let expired = false;
        try {
            job = await getGenerationJobBySubmitId(submitId);
        } catch (error) {
            expired = isExpiredSubmissionError(error);
        }
        const latest = pendingImage(logId, itemId, submitId);
        if (!latest) return false;
        if (!job && !expired) return true; // 仍待确认，保持原取消意图。
        settlePendingSubmission(submitId);
        const key = `${logId}:${itemId}`;
        if (!job) {
            itemCanceledRef.current.delete(key);
            patchItem(logId, itemId, { status: "failed", error: "原提交已过期，请重新发起", notice: undefined, cancelPending: false, submissionPhase: undefined, requestMeta: clearSubmitIdMetadata(latest.requestMeta) });
            persistLog(logId);
            return false;
        }
        const shouldCancel = explicitStopRef.current || itemCanceledRef.current.has(key) || Boolean(latest.cancelPending);
        patchItem(logId, itemId, { status: "waiting", jobId: job.id, progress: job.progress, notice: undefined, error: undefined, cancelPending: shouldCancel, taskCreatedAt: Date.now(), submissionPhase: undefined });
        persistLog(logId);
        if (shouldCancel) void cancelSubmittedImageJob(logId, itemId, job.id);
        else {
            onAccepted?.();
            void refreshImageItem(logId, itemId);
        }
        return false;
    };

    // 只保留稳定地址；已入库的参考图不重复上传，临时图片（含透明 PNG 蒙版）按原图保存。
    const storeImageInput = async ({ id, name, type, bytes, width, height, storageKey, dataUrl, url }: ReferenceImage): Promise<ReferenceImage> => {
        if (!storageKey) {
            const source = dataUrl || url;
            if (!source) throw new Error("图片内容缺失，请重新选择");
            const stored = await uploadImage(source, { title: name, source: "reference-upload", compress: false });
            storageKey = stored.storageKey;
            bytes = stored.bytes;
            width = stored.width;
            height = stored.height;
            if (!storageKey) throw new Error("图片保存失败，请重新选择");
        }
        return { id, name, type, bytes, width, height, storageKey, dataUrl: storageFileUrl(storageKey) };
    };

    const canSendImagePrompt = (text: string, refs: ReferenceImage[], format?: string) =>
        Boolean(text.trim()) || (format === "grok" && refs.length > 0);

    // 同批其他条目仍在等待时，失败条目可能已由手动重试接管。重试可复用原提交号，不能只靠它判断归属。
    const batchImageKeysRef = useRef(new Set<string>());

    /** 失败重试：用当前模型和参数重跑这一条。 */
    const retryImageItem = async (logId: string, itemId: string) => {
        const log = logsRef.current.find((entry) => entry.id === logId);
        const item = log?.items.find((entry) => entry.id === itemId);
        if (!log || item?.status !== "failed" || item.cancelPending) return;
        if (item.error && (/REQUIRES_REVIEW/.test(item.error) || (/待确认/.test(item.error) && item.jobId))) {
            message.warning("任务结果待确认，请保留任务号并联系管理员核对，不要重复提交");
            return;
        }
        const retryKey = `${logId}:${itemId}`;
        if (itemAbortsRef.current.has(retryKey)) return;
        const preparation = beginImagePreparation(logId, itemId);
        if (!preparation) return;
        try {
        // 新重试是独立操作版本：不继承上一次已结束/中止的取消标记与 cancelPending。
        if (item.status === "failed") itemCanceledRef.current.delete(retryKey);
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
                explicitStopRef.current = false;
                const target = await resolveMjActionTarget();
                if (!target || !preparation.current() || explicitStopRef.current || itemCanceledRef.current.has(retryKey)) return;
                const retryStartedAt = Date.now();
                patchItem(logId, itemId, {
                    status: "creating",
                    submissionPhase: "preparing",
                    jobId: undefined,
                    progress: 0,
                    error: undefined,
                    notice: undefined,
                    image: undefined,
                    mj: undefined,
                    taskCreatedAt: retryStartedAt,
                    waitingDurationMs: 0,
                    renderDurationMs: 0,
                    cancelPending: false,
                    requestMeta: { ...(item.requestMeta || {}), userModelId: target.userModelId, byok: undefined, submitId: item.jobId ? createSubmitId() : item.requestMeta?.submitId || createSubmitId() },
                });
                persistLog(logId);
                await executeMjAction(logId, itemId, item.mjAction, target, retryStartedAt);
            } finally {
                mjActionBusyRef.current.delete(busyKey);
            }
            return;
        }
        const input = item.retryContext;
        if (!input || !Array.isArray(input.references) || input.references.some((ref) => !ref.storageKey)
            || (input.kind === "mask" && (input.references.length !== 1 || !input.mask?.storageKey))) {
            message.warning("原始输入不完整，请重新选择参考图或重新编辑蒙版");
            return;
        }
        if (imageRetryLocksRef.current.has(retryKey)) return;
        imageRetryLocksRef.current.add(retryKey);
        batchImageKeysRef.current.delete(retryKey);
        explicitStopRef.current = false;
        try {
        const target = effectiveConfig.imageModel || effectiveConfig.model;
        const gate = userModelGate("image", target);
        if (gate) {
            message.warning(gate);
            return;
        }
        // 用户模型要先把候选渠道解析出来，直接拿 um: 去请求会报「渠道不可用」。
        const retryUserModelId = isUserModelValue(target) ? userModelIdOf(target) : "";
        const pricingProtocol = { ...imageProtocol };
        const retryConfig = { ...effectiveConfig, midjourneyPricing: captureMidjourneyPricing(item.midjourneyQuote), userModelId: retryUserModelId, mjSpeed: item.requestMeta?.midjourneyMode === "fast" ? "fast" as const : "relax" as const };
        if (item.midjourneyQuote && item.midjourneyQuote.input.userModelId !== retryUserModelId) {
            message.warning("原 Midjourney 付款报价与当前模型不一致；请按新模型重新确认后生成");
            return;
        }
        const retryCandidates = isUserModelValue(target) ? await resolveUserModelCandidates(retryUserModelId, { capability: "image" }) : [];
        if (retryUserModelId) {
            retryConfig.pricingVersion = assertImagePricingProtocol(retryUserModelId, pricingProtocol, retryCandidates);
            retryConfig.channels = await synchronizeImageCandidateChannels(retryConfig.channels, retryCandidates);
        }
        if (item.midjourneyQuote && ![retryUserModelId ? retryCandidates.map((candidate) => candidate.modelId) : [target]]
            .flat().some((candidate) => matchesMidjourneyQuote(retryConfig, input.prompt, candidate, item.midjourneyQuote!))) {
            message.warning("原 Midjourney 付款报价与当前模型或候选不一致；请按新模型重新确认后生成");
            return;
        }
        // 候选解析是异步的：期间页面卸载/整个重试被停止/条目已取消时，绝不能继续提交。
        if (!preparation.current() || explicitStopRef.current || itemCanceledRef.current.has(retryKey)) return;
        const attempts = preferMidjourneyQuote(retryConfig, input.prompt, isUserModelValue(target) ? retryCandidates.map((candidate) => candidate.modelId) : [target]);
        if (!attempts.length) {
            message.error("这个模型暂时没有可用渠道，请联系管理员");
            return;
        }
        const retrySlotState = { submitted: false, uncertain: false, error: "", nonRetryable: false, cancelled: false };
        const retryMode: MidjourneySpeed = item.requestMeta?.midjourneyMode === "fast" ? "fast" : "relax";
        const retryActiveModel = isUserModelValue(target) ? findUserModel(userModelGroups, target) : undefined;
        const retryModelLabel = retryActiveModel?.name || target;
        // 没拿到 jobId 的失败（含“提交结果待确认”）复用原 submitId：同键同请求会返回原任务或安全地新建；
        // 已有 jobId 的失败是服务端明确终态，重试属于新的生成意图，必须用新的 submitId。
        const retrySubmitId = item.jobId ? createSubmitId() : item.requestMeta?.submitId || createSubmitId();
        for (const [attemptIndex, attemptModel] of attempts.entries()) {
            const candidateFormat = isUserModelValue(target) ? retryCandidates.find((candidate) => candidate.modelId === attemptModel)?.apiFormat : imageProtocol.apiFormat;
            if (!canSendImagePrompt(input.prompt, input.references, candidateFormat)) {
                if (attemptIndex > 0) continue;
                message.warning("请先描述你想要的画面");
                return;
            }
            const attemptSpeed: MidjourneySpeed = candidateFormat === "midjourney_native" && retryMode === "fast" ? "fast" : "relax";
            retrySlotState.submitted = false;
            retrySlotState.uncertain = false;
            retrySlotState.error = "";
            retrySlotState.nonRetryable = false;
            retrySlotState.cancelled = false;
            if (unmountingRef.current || explicitStopRef.current || itemCanceledRef.current.has(retryKey)) return;
            const attemptSubmitId = attemptIndex === 0 ? retrySubmitId : createSubmitId();
            const attemptConfig: AiConfig = { ...retryConfig, model: attemptModel, count: "1", userModelId: retryUserModelId, mjSpeed: attemptSpeed };
            // 重试/换候选属于新的提交意图：先把新 submitId 与实际请求档位写入并持久化条目，再发请求；
            // 否则回执丢失后恢复仍按旧 submitId 查询，正常回执也会一直显示旧档位。
            const attemptMeta = buildImageRequestMeta({
                submitId: attemptSubmitId,
                modelLabel: retryModelLabel,
                userModelId: retryUserModelId,
                apiFormat: candidateFormat,
                config: attemptConfig,
                prompt: input.prompt,
                references: input.references,
            });
            patchItem(logId, itemId, { requestMeta: attemptMeta });
            const ok = await runSlot(logId, itemId, input.prompt, attemptConfig, input.references, new AbortController().signal, input.mask, attemptSubmitId, undefined, retrySlotState);
            if (ok) return;
            // 本次重试已被用户取消/停止（或切页卸载）：条目状态永不参与下一候选。
            if (retrySlotState.cancelled) return;
            // 兼容旧路径的终态标记，作为额外保险。
            const afterAttempt = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
            if (itemCanceledRef.current.has(retryKey) || explicitStopRef.current || unmountingRef.current || (afterAttempt?.status === "failed" && /已取消生成|生成已中断/.test(afterAttempt.error || ""))) return;
            if (retrySlotState.uncertain) {
                if (!unmountingRef.current) message.warning("提交结果核对中，请稍后重试（不会重复扣点）");
                return;
            }
            // 任务已提交（失败会退回点数）或错误与渠道无关时，换候选只会让用户白等一轮，直接停。
            if (retrySlotState.submitted || retrySlotState.nonRetryable) break;
        }
        const lastReason = shortGenerationError(retrySlotState.error, "");
        if (!unmountingRef.current) message.error(lastReason ? `失败：${lastReason}` : "生成失败，请稍后重试");
        } catch (error) {
            if (!unmountingRef.current) message.warning(error instanceof Error ? error.message : "图片计价检查失败，请重试");
        } finally {
            imageRetryLocksRef.current.delete(retryKey);
        }
        } catch (error) {
            if (!unmountingRef.current) message.warning(error instanceof Error ? error.message : "图片准备失败，请重试");
        } finally { preparation.release(); }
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
        const attempts = usingUserModel ? (await resolveUserModelCandidates(userModelId, { capability: "image" })).map((candidate) => candidate.modelId) : [target];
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
        if (unmountingRef.current) controller.abort();
        const signal = controller.signal;
        const currentItem = () => logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
        const submitId = currentItem()?.requestMeta?.submitId;
        if (!submitId) { releaseItemController(key); return; }
        const assertOwner = () => {
            if (signal.aborted || unmountingRef.current || currentItem()?.requestMeta?.submitId !== submitId || deletingLogIdsRef.current.has(logId)) throw new Error("原生成操作已失效，本次未提交");
        };
        const hasCancelRequest = () => itemCanceledRef.current.has(key) || explicitStopRef.current || Boolean(currentItem()?.cancelPending);
        let postStarted = false;
        deleteItemCancelKey(logId, itemId);
        patchItem(logId, itemId, { status: "creating", submissionPhase: "preparing", jobId: undefined, task: undefined, error: undefined, cancelPending: false, notice: "正在提交…", progress: 0, waitingDurationMs: 0, renderDurationMs: 0 });
        try {
            assertOwner();
            try {
                await persistLogNow(logId);
            } catch (error) {
                const reason = error instanceof Error ? error.message : "保存失败";
                throw new Error(`生成记录保存失败：${reason}`);
            }
            assertOwner();
            const outcome = await requestMidjourneyActionJob({ ...effectiveConfig, model: target.attemptModel, count: "1", userModelId: target.userModelId }, action.taskId, action.customId, {
                signal,
                submitId,
                logId,
                itemId,
                taskCreatedAt: startedAt,
                onBeforePost: async () => {
                    assertOwner();
                    patchItem(logId, itemId, { submissionPhase: "submitting" });
                    try {
                        await persistLogNow(logId);
                    } catch (error) {
                        const reason = error instanceof Error ? error.message : "保存失败";
                        throw new Error(`生成记录保存失败：${reason}`);
                    }
                    assertOwner();
                },
                onPostStarted: () => {
                    postStarted = true;
                },
                onSubmitted: (job) => {
                    settlePendingSubmission(submitId);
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
                        submissionPhase: undefined,
                        requestMeta: { ...(current?.requestMeta || {}), byok: Boolean(job.byok), platformCharged: job.platformCharged, ...(job.midjourneyMode ? { midjourneyMode: job.midjourneyMode } : {}) },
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
            patchItem(logId, itemId, { submissionPhase: undefined, cancelPending: false });
            persistLog(logId);
        } catch (error) {
            const failureKind = classifyGenerationSubmissionFailure(error, { signalAborted: signal.aborted });
            if (failureKind === "uncertain") {
                const canceling = hasCancelRequest();
                patchItem(logId, itemId, {
                    status: "creating",
                    submissionPhase: "submitting",
                    jobId: undefined,
                    error: undefined,
                    cancelPending: canceling,
                    notice: canceling ? "取消待确认：正在按提交标识核对原任务…" : "提交结果核对中…",
                });
                persistLog(logId);
                return;
            }
            if (failureKind === "expired" || failureKind === "rejected") {
                patchItem(logId, itemId, {
                    status: "failed",
                    error: error instanceof Error ? error.message : "生成失败",
                    notice: undefined,
                    jobId: undefined,
                    cancelPending: false,
                    submissionPhase: undefined,
                    ...(failureKind === "expired" ? { requestMeta: clearSubmitIdMetadata(currentItem()?.requestMeta) } : {}),
                });
                persistLog(logId);
                return;
            }
            if (failureKind === "conflict" && currentItem()?.requestMeta?.submitId) {
                const submitId = currentItem()!.requestMeta!.submitId!;
                let recovered: GenerationJobView | null = null;
                try {
                    recovered = await getGenerationJobBySubmitId(submitId);
                } catch (lookupError) {
                    if (lookupError instanceof GenerationSubmissionError && lookupError.kind === "expired") {
                        patchItem(logId, itemId, { status: "failed", error: lookupError.message, notice: undefined, jobId: undefined, cancelPending: false, submissionPhase: undefined, requestMeta: clearSubmitIdMetadata(currentItem()?.requestMeta) });
                        persistLog(logId);
                        return;
                    }
                    const canceling = hasCancelRequest();
                    patchItem(logId, itemId, {
                        status: "creating",
                        submissionPhase: "submitting",
                        jobId: undefined,
                        error: undefined,
                        cancelPending: canceling,
                        notice: canceling ? "取消待确认：正在按提交标识核对原任务…" : "提交结果核对中…",
                    });
                    persistLog(logId);
                    return;
                }
                if (recovered) {
                    settlePendingSubmission(submitId);
                    const canceling = hasCancelRequest();
                    patchItem(logId, itemId, {
                        status: "waiting",
                        jobId: recovered.id,
                        progress: recovered.progress,
                        notice: undefined,
                        error: undefined,
                        cancelPending: canceling,
                        taskCreatedAt: Date.now(),
                        submissionPhase: undefined,
                    });
                    persistLog(logId);
                    if (canceling) void cancelSubmittedImageJob(logId, itemId, recovered.id);
                    else void refreshImageItem(logId, itemId);
                    return;
                }
                const canceling = hasCancelRequest();
                patchItem(logId, itemId, {
                    status: "creating",
                    submissionPhase: "submitting",
                    jobId: undefined,
                    error: undefined,
                    cancelPending: canceling,
                    notice: canceling ? "取消待确认：正在按提交标识核对原任务…" : "提交结果核对中…",
                });
                persistLog(logId);
                return;
            }
            if (failureKind === "aborted") {
                const current = currentItem();
                const plan = planInterruptedImageItem({ explicitStop: explicitStopRef.current, itemCanceled: itemCanceledRef.current.has(key), hasJobId: Boolean(current?.jobId), postStarted });
                // 主动停止/取消单条：取消请求与终态处理统一交给 cancelSubmittedImageJob（只发一次，按服务端终态落地）；
                // 切页面只停本地等待，保留 jobId 回来续查。
                if (plan.cancelBackend && current?.jobId) {
                    void cancelSubmittedImageJob(logId, itemId, current.jobId);
                    return;
                }
                patchItem(logId, itemId, {
                    status: plan.status,
                    error: plan.error,
                    notice: plan.notice,
                    cancelPending: "cancelPending" in plan ? plan.cancelPending : false,
                    submissionPhase: plan.status === "creating" ? "submitting" : undefined,
                });
                persistLog(logId);
                return;
            }
            // 等待超时 / 查询未完成：任务可能仍在服务端执行，保留 jobId 标成等待让恢复逻辑续查，不能判失败。
            const current = currentItem();
            if (failureKind === "unfinished" && current?.jobId) {
                patchItem(logId, itemId, { status: "waiting", error: undefined, notice: QUERY_PAUSE_NOTICE, submissionPhase: undefined });
                persistLog(logId);
                return;
            }
            patchItem(logId, itemId, { status: "failed", error: error instanceof Error ? error.message : "生成失败", notice: undefined, cancelPending: false, submissionPhase: undefined });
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
        const preparation = beginImagePreparation(logId, source.id);
        if (!preparation) return;
        mjActionBusyRef.current.add(busyKey);
        explicitStopRef.current = false;
        try {
            const target = await resolveMjActionTarget();
            if (!target || !preparation.current() || explicitStopRef.current) return;
            const itemId = nanoid();
            const startedAt = Date.now();
            const action: MidjourneyActionSource = { taskId, customId: button.customId, label: button.label };
            // 沿用源结果的展示元信息（模型名等），但 byok 属于本次动作任务，等任务返回后按 job.byok 校正。
            const requestMeta: ItemRequestMeta = { ...(source.requestMeta || {}), userModelId: target.userModelId, byok: undefined, submitId: createSubmitId() };
            const newItem: ImageGenerationLogItem = { id: itemId, status: "creating", submissionPhase: "preparing", syncPending: true, taskCreatedAt: startedAt, requestMeta, mjAction: action };
            patchLog(logId, (entry) => ({ ...entry, items: [...entry.items, newItem] }));
            persistLog(logId);
            await executeMjAction(logId, itemId, action, target, startedAt);
        } catch (error) {
            if (!unmountingRef.current) message.warning(error instanceof Error ? error.message : "图片动作准备失败，请重试");
        } finally {
            mjActionBusyRef.current.delete(busyKey);
            preparation.release();
        }
    };

    const generate = async (overrideText?: string, requestedMode = mode, onCreated?: OnCreated, settings?: WorkbenchSettings) => {
        if (activeLogId && deletingLogIdsRef.current.has(activeLogId)) { message.warning("当前会话正在删除，请稍候"); return; }
        if (!logsLoaded || pendingSubmitIds === null) { message.warning("生成记录尚未加载，请先重试读取以核对已有任务"); return; }
        if (hasPendingReferences(requestedMode)) { message.warning("参考素材准备中，请等待完成后再次生成"); return; }
        const references = referencesRef.current;
        const text = (overrideText ?? prompt).trim();
        // Grok 图片模式允许只凭参考图生成（共享构造器会补默认提示词）；最终协议在候选解析后再校验。
        if (!text && !(requestedMode === "image" && references.length > 0)) {
            message.error(requestedMode === "file" ? "请先描述你要做的东西" : "请先描述你想要的画面");
            return;
        }
        // 同步单飞锁：在第一次 await 之前占住。React state 尚未刷新时，连点/Enter 也不会进入第二次。
        if (submitLockRef.current && !requestedSubmitIdRef.current) return;
        if (hasUnresolvedSubmission || hasUnresolvedSubmissions(logsRef.current)) {
            message.warning("上一项提交结果仍待确认，正在继续核对，请稍候");
            return;
        }
        markRestorationInteraction();
        const baseSubmitId = requestedSubmitIdRef.current || createSubmitId();
        requestedSubmitIdRef.current = null;
        submitLockRef.current = true;
        setSubmissionState({ phase: "preparing", submitId: baseSubmitId, startedAt: Date.now() });
        if (requestedMode !== "image") {
            let accepted = false;
            try {
                await generateMedia(requestedMode, text, undefined, baseSubmitId, () => {
                    accepted = true;
                    submitLockRef.current = false;
                    setSubmissionState({ phase: "accepted", submitId: baseSubmitId, startedAt: Date.now() });
                }, onCreated, settings);
            } finally {
                if (!accepted && submitLockRef.current) {
                    submitLockRef.current = false;
                    setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: "提交未完成，请查看记录" });
                }
            }
            return;
        }
        explicitStopRef.current = false;
        const preparation = { logId: activeLogId, submitId: baseSubmitId };
        const selectionVersion = referenceSessionVersionRef.current;
        const owner = useUserStore.getState().user?.id;
        imagePreparationRef.current = preparation;
        try {
        const imageConfig = { ...effectiveConfig, ...settings, midjourneyPricing: captureMidjourneyPricing() };
        const model = imageConfig.imageModel || imageConfig.model;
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
        const pricingProtocol = model === (effectiveConfig.imageModel || effectiveConfig.model) ? imageProtocol : readModelProtocol(model, imageConfig.channels, "image");
        let candidates: Array<{ channelId: string; modelId: string; modelName: string; apiFormat?: string }> = [];
        if (usingUserModel) {
            if (!pricingProtocol.apiFormat || pricingProtocol.mixed) {
                const loaded = await loadUserModelProtocol(userModelId, "image");
                const reason = loaded.apiFormat && !loaded.mixed ? "图片计价信息已加载，请确认预估后再次点击生成，本次未提交任务" : modelProtocolPendingText(loaded);
                message.warning(reason);
                submitLockRef.current = false;
                setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: reason });
                return;
            }
            try {
                candidates = await resolveUserModelCandidates(userModelId, { capability: "image" });
                imageConfig.pricingVersion = assertImagePricingProtocol(userModelId, pricingProtocol, candidates);
                imageConfig.channels = await synchronizeImageCandidateChannels(imageConfig.channels, candidates);
            } catch (error) {
                const reason = error instanceof Error ? error.message : "解析可用渠道失败";
                message.error(reason);
                submitLockRef.current = false;
                setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: reason });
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
        if (unmountingRef.current) {
            submitLockRef.current = false;
            return;
        }
        // 数量以本次解析出的真实协议为准：用户模型的协议缓存未命中 / 候选返回较慢时，
        // 渲染期算出的 effectiveCount 可能还是旧协议的数量（如 4），提交前必须重算（MJ II 固定 1）。
        const submitProtocol = usingUserModel ? candidates[0]?.apiFormat : imageProtocol.apiFormat;
        if (!canSendImagePrompt(text, references, submitProtocol)) {
            const promptError = "请先描述你想要的画面";
            message.error(promptError);
            submitLockRef.current = false;
            setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: promptError });
            return;
        }
        const submitCount = effectiveImageCount(submitProtocol, settings?.count ? Math.max(1, Math.min(500, Number(settings.count) || 1)) : count);
        let refs: ReferenceImage[];
        try {
            refs = await Promise.all(references.map(storeImageInput));
        } catch (error) {
            const reason = error instanceof Error ? error.message : "参考图保存失败";
            message.error(reason);
            submitLockRef.current = false;
            setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: reason });
            return;
        }
        if (unmountingRef.current || explicitStopRef.current || owner !== useUserStore.getState().user?.id) {
            submitLockRef.current = false;
            setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: "已取消生成" });
            return;
        }
        const controller = new AbortController();
        abortRef.current = controller;
        const snapshotConfig: AiConfig = { ...imageConfig, model, count: "1", userModelId };
        const requestMeta: ItemRequestMeta = buildImageRequestMeta({
            submitId: baseSubmitId,
            modelLabel: userModel?.name || model,
            userModelId,
            apiFormat: submitProtocol,
            config: snapshotConfig,
            prompt: text,
            references: refs,
        });
        // MJ II 固定 1 个任务；其它协议按用户设置的数量建 N 个任务。
        // 每个任务有独立的 submitId（同一次点击共享时间戳前缀），幂等和核对都按条目独立进行。
        const newItems: ImageGenerationLogItem[] = Array.from({ length: submitCount }, (_, index) => ({
            id: nanoid(),
            status: "creating" as const,
            // 首次落库就要带准备阶段：若在 runSlot 第二次保存前刷新，不能把尚未发包的 creating 误当 submitting。
            submissionPhase: "preparing" as const,
            syncPending: true,
            taskCreatedAt: Date.now(),
            retryContext: { kind: "image", prompt: text, references: refs },
            requestMeta: { ...requestMeta, submitId: submitCount > 1 ? childSubmitId(baseSubmitId, index) : baseSubmitId },
        }));
        /*
         * 同一次会话里多次生成要累加，不能把上一次的结果冲掉。
         * 只有点了「新建」（activeLogId 为空）才另起一条记录。
         */
        const existing = preparation.logId ? logsRef.current.find((entry) => entry.id === preparation.logId) : undefined;
        if (preparation.logId && !existing) {
            submitLockRef.current = false;
            setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: "原会话已删除，本次未提交" });
            return;
        }
        const log: GenerationLog = existing
            ? finalizeImageLog({
                  ...existing,
                  prompt: text,
                  model,
                   references: refs,
                  config: imageLogConfig({ ...imageConfig, count: String(submitCount) }),
                  status: "生成中",
                  items: [...existing.items, ...newItems],
              })
            : buildImageGenerationLog({
                  prompt: text,
                  model,
                  config: { ...imageConfig, count: String(submitCount) },
                   references: refs,
                  durationMs: 0,
                  successCount: 0,
                  failCount: 0,
                  status: "生成中",
                  images: [],
                  items: newItems,
              });
        setLogState(existing ? logsRef.current.map((entry) => (entry.id === log.id ? log : entry)) : [log, ...logsRef.current]);
        if (selectionVersion === referenceSessionVersionRef.current) setActiveLogId(log.id);
        // 先落库再生成：中途刷新页面也能从记录里接着恢复。
        persistLog(log.id);
        const batchKeys = newItems.map((item) => `${log.id}:${item.id}`);
        onCreated?.(log.id, newItems.map((item) => item.id));
        for (const key of batchKeys) batchImageKeysRef.current.add(key);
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
            const attemptModels = preferMidjourneyQuote(snapshotConfig, text, usingUserModel ? candidates.map((item) => item.modelId) : [model]);
            let succeeded = false;
            // 每个条目独立维护提交状态：批量里可能一部分被明确拒绝（如 402），另一部分回执丢失；
            // 明确失败的条目必须保留 failed/原始错误，只能核对真正 uncertain 的条目，避免整批被锁住。
            const imageSlotStates = newItems.map(() => ({ submitId: "", submitted: false, uncertain: false, error: "", nonRetryable: false, cancelled: false }));
            for (const [attemptIndex, attemptModel] of attemptModels.entries()) {
                if (controller.signal.aborted || unmountingRef.current) break;
                const attemptFormat = usingUserModel ? candidates.find((candidate) => candidate.modelId === attemptModel)?.apiFormat : imageProtocol.apiFormat;
                if (!canSendImagePrompt(text, refs, attemptFormat)) continue;
                for (const state of imageSlotStates) {
                    state.submitted = false;
                    state.uncertain = false;
                    state.error = "";
                    state.nonRetryable = false;
                }
                // 换渠道只接续本批上次明确失败、还没建任务的条目，不能重置手动重试的结果。
                const latestItems = logsRef.current.find((entry) => entry.id === log.id)?.items;
                const activeEntries = newItems
                    .map((item, index) => ({ item, index }))
                    .filter(({ item, index }) => {
                        if (imageSlotStates[index].cancelled || !batchImageKeysRef.current.has(batchKeys[index])) return false;
                        if (attemptIndex === 0) return true;
                        const latest = latestItems?.find((entry) => entry.id === item.id);
                        return latest?.status === "failed" && !latest.jobId && !latest.cancelPending
                            && latest.requestMeta?.submitId === imageSlotStates[index].submitId;
                    });
                if (!activeEntries.length) break;
                if (attemptIndex > 0) {
                    // 换下一个渠道前，把上一轮失败状态清掉重来。
                    for (const { item } of activeEntries) patchItem(log.id, item.id, { status: "creating", error: undefined, task: undefined, jobId: undefined, progress: 0 });
                }
                const results = await Promise.all(activeEntries.map(({ item, index: itemIndex }) => {
                    // 换候选就是换了一个请求内容：必须用新的 submitId，并把模型/档位元信息同步到新尝试。
                    // 发请求前先持久化，回执丢失或切页恢复时才会按当前尝试的 submitId 查询。
                    const attemptSubmitId = attemptIndex === 0 ? item.requestMeta?.submitId || createSubmitId() : createSubmitId();
                    imageSlotStates[itemIndex].submitId = attemptSubmitId;
                    const attemptMeta = buildImageRequestMeta({
                        submitId: attemptSubmitId,
                        modelLabel: userModel?.name || model,
                        userModelId,
                        apiFormat: attemptFormat,
                        config: snapshotConfig,
                        prompt: text,
                        references: refs,
                    });
                    patchItem(log.id, item.id, { requestMeta: attemptMeta });
                    return runSlot(log.id, item.id, text, { ...snapshotConfig, model: attemptModel }, refs, controller.signal, undefined, attemptSubmitId, markAccepted, imageSlotStates[itemIndex]);
                }));
                if (results.some(Boolean)) succeeded = true;
                // 已发出 POST 但没拿到回执：不能换候选，也不能重新拼一份请求；先用同一个 submitId 核对。
                if (imageSlotStates.some((state) => state.uncertain)) break;
                if (succeeded) break;
                // 任务已提交（点数已在服务端扣掉，失败会退回）：失败就是真失败，换候选只会让用户白等一轮。
                // 本地转存失败、点数不足、内容拒绝等换渠道也没用，同样直接停，避免静默重试。
                if (imageSlotStates.some((state) => !state.cancelled && (state.submitted || state.nonRetryable || state.error.includes("转存")))) break;
            }
            const uncertainEntries = newItems.flatMap((item, index) =>
                imageSlotStates[index].uncertain ? [{ item, submitId: imageSlotStates[index].submitId }] : [],
            );
            if (uncertainEntries.length) {
                if (!(accepted && submitLockRef.current)) setSubmissionState({ phase: "verifying", submitId: baseSubmitId, startedAt: Date.now() });
                const deadline = Date.now() + 30_000;
                // 每轮只遍历上一轮仍未确认的条目：已明确 expired/终态/被新版本取代的条目永久退出，不能下一轮重新加入。
                let pendingEntries = uncertainEntries;
                while (Date.now() < deadline && pendingEntries.length) {
                    const nextPending: typeof uncertainEntries = [];
                    for (const entry of pendingEntries) {
                        if (await verifyImageSubmission(log.id, entry.item.id, entry.submitId, markAccepted)) nextPending.push(entry);
                    }
                    pendingEntries = nextPending;
                    if (!pendingEntries.length) break;
                    await new Promise((resolve) => setTimeout(resolve, 1500));
                }
                // 最后一轮等待期间仍可能收到全局恢复结果，超时提示也只能写回原提交。
                const unresolved = pendingEntries.flatMap(({ item, submitId }) => pendingImage(log.id, item.id, submitId) ?? []);
                if (unresolved.length) {
                    const hasPendingCancel = unresolved.some((item) => item.cancelPending);
                    for (const current of unresolved) {
                        patchItem(log.id, current.id, {
                            status: "creating",
                            error: undefined,
                            notice: current.cancelPending ? "取消待确认：暂未查到任务，请刷新页面继续核对" : "提交结果待确认，请刷新页面继续核对",
                            submissionPhase: "submitting",
                        });
                    }
                    persistLog(log.id);
                    // 新操作已经接管提交锁/按钮状态时，旧核对超时不得覆盖它。
                    if (!(accepted && submitLockRef.current)) {
                        submitLockRef.current = false;
                        setSubmissionState({
                            phase: "rejected",
                            submitId: baseSubmitId,
                            startedAt: Date.now(),
                            error: hasPendingCancel ? "取消待确认：暂未查到任务，请刷新页面继续核对" : "提交结果待确认，请刷新页面继续核对",
                        });
                    }
                } else if (!(accepted && submitLockRef.current)) {
                    // 不再有未确认条目就必须结束 verifying：markAccepted 只执行一次，不能依赖它再次改回按钮状态。
                    submitLockRef.current = false;
                    const hasPendingCancel = uncertainEntries.some(({ item }) => {
                        const current = logsRef.current.find((entry) => entry.id === log.id)?.items.find((entry) => entry.id === item.id);
                        return Boolean(current?.cancelPending);
                    });
                    const hasCanceledResult = uncertainEntries.some(({ item }) => {
                        const current = logsRef.current.find((entry) => entry.id === log.id)?.items.find((entry) => entry.id === item.id);
                        return current?.status === "failed" && /已取消生成/.test(current.error || "");
                    });
                    const hasRecoveredJob = accepted || uncertainEntries.some(({ item }) => {
                        const current = logsRef.current.find((entry) => entry.id === log.id)?.items.find((entry) => entry.id === item.id);
                        return Boolean(current?.jobId) || current?.status === "success";
                    });
                    if (!accepted && hasPendingCancel) setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: "取消待确认，正在按原任务结束…" });
                    else if (hasCanceledResult) setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: "已取消生成" });
                    else if (hasRecoveredJob) setSubmissionState({ phase: "accepted", submitId: baseSubmitId, startedAt: Date.now() });
                    else setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: "提交结果未能确认，请重试" });
                }
                return;
            }
            if (!succeeded && !controller.signal.aborted && !unmountingRef.current) {
                const runnableStates = imageSlotStates.filter((state, index) => !state.cancelled && batchImageKeysRef.current.has(batchKeys[index]));
                const lastReason = shortGenerationError(runnableStates.find((state) => state.error)?.error || "", "");
                // 全部条目都被用户取消时不额外报“生成失败”；仍有未取消条目失败则照常提示其真实原因。
                if (runnableStates.length) message.error(lastReason ? `失败：${lastReason}` : "生成失败，请稍后重试");
                if (!accepted) {
                    submitLockRef.current = false;
                    setSubmissionState({ phase: "rejected", submitId: baseSubmitId, startedAt: Date.now(), error: lastReason || (runnableStates.length ? "生成失败" : "已取消生成") });
                }
            }
        } finally {
            activeImageRunsRef.current = Math.max(0, activeImageRunsRef.current - 1);
            if (activeImageRunsRef.current === 0) setRunning(false);
            if (abortRef.current === controller) abortRef.current = null;
            for (const key of batchKeys) batchImageKeysRef.current.delete(key);
        }
        } finally {
            if (imagePreparationRef.current === preparation) imagePreparationRef.current = null;
        }
    };

    const submit = () => {
        if (!logsLoaded || pendingSubmitIds === null) { message.warning("生成记录尚未加载，请先重试读取以核对已有任务"); return; }
        if (hasPendingReferences(mode)) { message.warning("参考素材准备中，请等待完成后再次生成"); return; }
        // 提交锁保护一次“未确认的意图”：拿到 jobId 或明确拒绝后才释放；
        // 不再用“同参数 1.5 秒内静默忽略”，避免用户连点却没有任何反馈。
        if (submitLockRef.current) return;
        if (hasUnresolvedSubmission || hasUnresolvedSubmissions(logsRef.current)) {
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
        const pricingProtocol = { ...imageProtocol };
        const imageConfig = { ...effectiveConfig, midjourneyPricing: captureMidjourneyPricing() };
        const maskKey = `mask:${logId}:${item.id}`;
        if (imageRetryLocksRef.current.has(maskKey)) return;
        const preparation = beginImagePreparation(logId);
        if (!preparation) return;
        imageRetryLocksRef.current.add(maskKey);
        const controller = new AbortController();
        maskEditPreparationRef.current = { key: maskKey, controller, release: preparation.release };
        abortRef.current = controller;
        explicitStopRef.current = false;
        activeImageRunsRef.current += 1;
        setRunning(true);
        try {
            const candidates = usingUserModel ? await resolveUserModelCandidates(imageUserModelId, { signal: controller.signal, capability: "image" }) : [];
            controller.signal.throwIfAborted();
            if (usingUserModel) {
                imageConfig.pricingVersion = assertImagePricingProtocol(imageUserModelId, pricingProtocol, candidates);
                imageConfig.channels = await synchronizeImageCandidateChannels(imageConfig.channels, candidates, controller.signal);
            }
            if (!preparation.current() || controller.signal.aborted) return;
            if (!usingUserModel && !modelReady(imageModel)) {
                message.warning("请先完成配置");
                openConfigDialog(true);
                return;
            }
            const text = `只修改蒙版透明区域，其他区域保持不变。${instruction}`;
            const [original, mask] = await Promise.all([
                storeImageInput({ id: source.id || nanoid(), name: "source.png", type: "image/png", dataUrl: source.dataUrl, storageKey: source.storageKey, width: source.width, height: source.height }),
                storeImageInput({ id: nanoid(), name: "mask.png", type: "image/png", dataUrl: payload.maskDataUrl }),
            ]);
            if (!preparation.current() || controller.signal.aborted || explicitStopRef.current) return;
            if (maskEditPreparationRef.current?.controller === controller) {
                imageRetryLocksRef.current.delete(maskKey);
                maskEditPreparationRef.current = null;
            }
            setMaskItem((current) => current === item ? null : current);
            const refs = [original];
            const maskSubmitId = createSubmitId();
            const requestMeta = buildImageRequestMeta({ modelLabel: userModel?.name || imageModel, userModelId: imageUserModelId, apiFormat: pricingProtocol.apiFormat, config: imageConfig, references: refs, forEdit: true, submitId: maskSubmitId });
            const itemId = nanoid();
            const retryContext = { kind: "mask" as const, prompt: text, references: refs, mask };
            patchLog(logId, (log) => ({
                ...log,
                model: imageModel,
                status: "生成中",
                items: [...log.items, { id: itemId, status: "creating", submissionPhase: "preparing", syncPending: true, taskCreatedAt: Date.now(), requestMeta, retryContext }],
            }));
            const maskSlotState = { submitId: maskSubmitId, submitted: false, uncertain: false, error: "", nonRetryable: false, cancelled: false };
            const attemptModels = usingUserModel ? candidates.map((candidate) => candidate.modelId) : [imageModel];
            let succeeded = false;
            for (const [attemptIndex, attemptModel] of attemptModels.entries()) {
                if (controller.signal.aborted) break;
                if (attemptModel !== attemptModels[0]) patchItem(logId, itemId, { status: "creating", error: undefined, task: undefined, jobId: undefined, progress: 0 });
                // 首个候选沿用条目上的 submitId；换候选即换请求内容，必须换新键避免 409。
                const attemptSubmitId = attemptIndex === 0 ? maskSubmitId : createSubmitId();
                maskSlotState.submitId = attemptSubmitId;
                patchItem(logId, itemId, { requestMeta: { ...requestMeta, submitId: attemptSubmitId } });
                maskSlotState.submitted = false;
                maskSlotState.uncertain = false;
                maskSlotState.error = "";
                maskSlotState.nonRetryable = false;
                maskSlotState.cancelled = false;
                const ok = await runSlot(logId, itemId, text, { ...imageConfig, model: attemptModel, imageModel: attemptModel, count: "1", userModelId: imageUserModelId }, refs, controller.signal, mask, attemptSubmitId, undefined, maskSlotState);
                if (ok) {
                    succeeded = true;
                    break;
                }
                if (maskSlotState.cancelled) break;
                // 任务已提交（失败会退回点数）或错误与渠道无关时，换候选只会让用户白等一轮，直接停。
                if (maskSlotState.uncertain || maskSlotState.submitted || maskSlotState.nonRetryable) break;
            }
            if (maskSlotState.uncertain && !controller.signal.aborted) {
                await verifyImageSubmission(logId, itemId, maskSlotState.submitId);
                return;
            }
            if (!succeeded && !controller.signal.aborted && !maskSlotState.cancelled) message.error("局部修改失败，可以到记录里重试");
        } catch (error) {
            if (!controller.signal.aborted && !unmountingRef.current) message.error(error instanceof Error ? error.message : "局部修改失败");
        } finally {
            // 条目变更已由 runSlot / 核对分支保存；准备阶段退出时不能拿旧会话覆盖新页面。
            preparation.release();
            if (maskEditPreparationRef.current?.controller === controller) {
                imageRetryLocksRef.current.delete(maskKey);
                maskEditPreparationRef.current = null;
            }
            activeImageRunsRef.current = Math.max(0, activeImageRunsRef.current - 1);
            if (activeImageRunsRef.current === 0) setRunning(false);
            if (abortRef.current === controller) abortRef.current = null;
        }
    };

    const generateMedia = async (kind: MediaKind, text: string, retry?: LogMediaResult, submitId?: string, onAccepted?: () => void, onCreated?: OnCreated, settings?: WorkbenchSettings) => {
        if (activeLogId && deletingLogIdsRef.current.has(activeLogId)) { message.warning("当前会话正在删除，请稍候"); return; }
        if (!logsLoaded || pendingSubmitIds === null || (!retry && (hasUnresolvedSubmission || hasUnresolvedSubmissions(logsRef.current)))) { message.warning("生成记录尚未就绪或原提交待确认，请先核对已有任务"); return; }
        if (!retry && hasPendingReferences(kind)) { message.warning("参考素材准备中，请等待完成后再次生成"); return; }
        const references = referencesRef.current, videoRefs = videoRefsRef.current, audioRefs = audioRefsRef.current;
        const previous = retry && logsRef.current.find((log) => log.id === activeLogId)?.[mediaFields[kind]]?.find((entry) => entry.id === retry.id);
        if (retry && (!previous || previous.status !== "failed" || previous.cancelPending)) return;
        if (previous?.jobId && /REQUIRES_REVIEW|待确认/.test(previous.error || "")) {
            message.warning("任务结果待确认，请保留任务号并联系管理员核对，不要重复提交");
            return;
        }
        const original = previous?.retryContext;
        if (retry && !original) {
            message.warning("原始输入缺失，请重新选择参考内容并发起生成");
            return;
        }
        const selectedConfig = { ...effectiveConfig, ...settings };
        const selected = selectedConfig[`${kind}Model`] || selectedConfig.model;
        // 冻结点击时已展示的协议；异步候选查询不能借新缓存偷偷改变本次消费档位。
        const pricingProtocol = { ...(kind === "video" && selected === (effectiveConfig.videoModel || effectiveConfig.model)
            ? videoProtocol : readModelProtocol(selected, selectedConfig.channels, kind)),
            ...(kind === "video" ? original?.videoProtocol : {}) };
        if (kind === "video" && (!pricingProtocol?.apiFormat || pricingProtocol.mixed)) {
            message.warning("视频计价信息尚未就绪，请等待模型协议加载后再生成");
            return;
        }
        const gate = userModelGate(kind, selected);
        if (gate) return void message.warning(gate);
        if (!modelReady(selected)) {
            message.warning("当前没有可用的模型");
            openConfigDialog(true);
            return;
        }
        const type = original?.fileKind || fileKind;
        if (kind === "file" && type === "psd" && !(original?.references || references).length) {
            message.warning("PSD 生成至少需要一张参考图");
            return;
        }
        const { size, videoSeconds, videoWorkflowId, videoGenerateAudio, videoWatermark, videoMode,
            audioVoice, audioFormat, audioSpeed, audioInstructions } = selectedConfig;
        const params: MediaRetryContext["params"] = original?.params || (kind === "video"
            ? { size, vquality: settings?.vquality || videoQualityValue, videoSeconds, videoWorkflowId, videoGenerateAudio, videoWatermark, videoMode }
            : kind === "audio" ? { audioVoice, audioFormat, audioSpeed, audioInstructions } : {});
        const userModelId = isUserModelValue(selected) ? userModelIdOf(selected) : "";
        const config = { ...selectedConfig, ...params, userModelId, model: selected };
        let videoConfig: AiConfig = config;
        const label = findUserModel(userModelGroups, selected)?.name || selected;
        const meta: ItemRequestMeta = { submitId, model: label, userModelId };
        if (kind === "video") Object.assign(meta, { resolution: videoTier(pricingProtocol.apiFormat, config.size, config.vquality, pricingProtocol.modelName), seconds: clampVideoSeconds(config.videoSeconds), size: config.size });
        if (kind === "audio") Object.assign(meta, { quality: audioVoiceLabel(config.audioVoice), kind: config.audioFormat || "mp3" });
        if (kind === "file") Object.assign(meta, { kind: type, clientTaskId: previous?.meta?.clientTaskId || nanoid() });
        const logId = previous ? activeLogId! : ensureMediaLog(text, selected);
        const id = previous?.id || nanoid();
        onCreated?.(logId, [id]);
        const videoPreparation = kind === "video" ? createVideoReferencePreparation() : undefined;
        await media.start({ logId, kind, id }, {
            meta, onAccepted,
            prepare: async () => {
                const stableMedia = <T extends ReferenceVideo | ReferenceAudio>(ref: T) => {
                    if (!ref.storageKey && !/^https?:\/\//i.test(ref.url)) throw new Error("参考媒体未保存，请重新上传");
                    return { ...ref, url: ref.storageKey ? storageFileUrl(ref.storageKey) : ref.url };
                };
                return {
                    prompt: text, params, fileKind: kind === "file" ? type : undefined,
                    ...(kind === "video" ? { videoProtocol: { apiFormat: pricingProtocol.apiFormat, modelName: pricingProtocol.modelName, supportsWorkflowId: pricingProtocol.supportsWorkflowId, mixed: pricingProtocol.mixed } } : {}),
                    references: kind === "audio" ? [] : await Promise.all(references.map(storeImageInput)),
                    videoRefs: kind === "video" ? videoRefs.map(stableMedia) : [],
                    audioRefs: kind === "video" ? audioRefs.map(stableMedia) : [],
                };
            },
            candidates: async () => {
                const models = await resolvePricedGenerationModels(config, kind, pricingProtocol);
                if (kind !== "video") return models;
                const plan = planVideoCandidates(config, models, pricingProtocol);
                videoConfig = plan.config;
                return plan.models;
            },
            request: async (model, input, options) => {
                if (kind === "video") {
                    const video = buildVideoConfig({ ...videoConfig, model, supportsWorkflowId: config.supportsWorkflowId || pricingProtocol.supportsWorkflowId }, model);
                    const actual = resolveModelRequestConfig(video, model);
                    meta.resolution = videoTier(actual.apiFormat, video.size, video.vquality, actual.model);
                    return requestVideoJob(video, input.prompt, input.references, input.videoRefs, input.audioRefs, { ...options, preparation: videoPreparation });
                }
                if (kind === "audio") return requestAudioJob({ ...config, model, audioModel: model }, input.prompt, options);
                const images = await buildEditableFileImages(input.references, config.referenceImageRequestFormat);
                if (options.signal?.aborted) throw new Error("生成已取消");
                return requestFileJob({ ...config, model }, model, { kind: type, prompt: input.prompt, clientTaskId: meta.clientTaskId!, images }, options);
            },
        });
    };

    // 只接管已有记录，不再发送创建请求。切页时本地轮询中断，服务端任务照常执行。
    useEffect(() => {
        if (!configLoaded || !logsLoaded || !userId) return;
        for (const log of logsRef.current) {
            for (const kind of mediaKinds) {
                for (const entry of log[mediaFields[kind]] || []) {
                    if (entry.status !== "pending") continue;
                    if (entry.jobId && !entry.cancelPending && log.id !== activeLogId) continue;
                    void media.resume({ kind, logId: log.id, id: entry.id });
                }
            }
        }
    }, [configLoaded, logsLoaded, userId, logs, activeLogId, media]);

    // pending 快照的全局消费入口：没有对应日志条目时仍按 submitId 只读核对；只有明确过期才清掉快照。
    const pendingScanRef = useRef(false);
    useEffect(() => {
        if (!restoreReady || !userId || pendingScanRef.current) return;
        pendingScanRef.current = true;
        void (async () => {
            const records = await listPendingGenerations(userId);
            for (const record of records) {
                const mediaItem = logsRef.current.flatMap((log) => mediaKinds.flatMap((kind) => log[mediaFields[kind]] || []))
                    .find((item) => item.meta?.submitId === record.submitId);
                if (mediaItem) {
                    if (mediaItem.jobId || mediaItem.status !== "pending" || mediaItem.submissionPhase === "preparing") settlePendingSubmission(record.submitId);
                    continue;
                }
                const known = logsRef.current.some((log) => log.items.some((item) => item.requestMeta?.submitId === record.submitId));
                if (known) {
                    // 条目级恢复入口会接管；已明确有 jobId/已成功的同名快照顺手清理，不留下永久孤儿。
                    const hasKnownJob = logsRef.current.some((log) => log.items.some((item) => item.requestMeta?.submitId === record.submitId && (Boolean(item.jobId) || item.status !== "creating")));
                    if (hasKnownJob) settlePendingSubmission(record.submitId);
                    continue;
                }
                // 快照记录 logId+itemId+submitId：即使日志仍是旧提交号/尚未落到当前恢复视图，
                // 查到后台任务后也能接回原图片条目，而不是只提示一条无归属任务。
                const owner = pendingGenerationOwner(record, logsRef.current);
                const mappedLog = owner ? logsRef.current.find((entry) => entry.id === owner.logId) : undefined;
                const mappedItem = owner && mappedLog ? mappedLog.items.find((entry) => entry.id === owner.itemId) : undefined;
                let mapped = mappedLog && mappedItem ? { log: mappedLog, item: mappedItem } : null;
                // 已有更新提交号/其他 jobId/已成功/准备阶段未发出的条目：旧快照不能覆盖，直接清理。
                if (mapped && isStalePendingSnapshotForItem(record.submitId, mapped.item)) {
                    settlePendingSubmission(record.submitId);
                    continue;
                }
                const result = await pollGenerationBySubmitId(record.submitId, { timeoutMs: 15_000, intervalMs: 1_500 });
                if (unmountingRef.current) return;
                if (mapped) {
                    // 异步核对完成后再检查版本：查询期间用户可能已重试、取消或已由别的入口接回新任务。
                    const latestOwner = pendingGenerationOwner(record, logsRef.current);
                    const latestLog = latestOwner ? logsRef.current.find((entry) => entry.id === latestOwner.logId) : undefined;
                    const latestItem = latestOwner && latestLog ? latestLog.items.find((entry) => entry.id === latestOwner.itemId) : undefined;
                    if (!latestLog || !latestItem || isStalePendingSnapshotForItem(record.submitId, latestItem)) {
                        settlePendingSubmission(record.submitId);
                        continue;
                    }
                    mapped = { log: latestLog, item: latestItem };
                }
                if (result.status === "expired") {
                    settlePendingSubmission(record.submitId);
                    if (mapped) {
                        patchItem(mapped.log.id, mapped.item.id, {
                            requestMeta: clearSubmitIdMetadata(mapped.item.requestMeta),
                            status: "failed",
                            jobId: undefined,
                            error: "原提交已过期，请重新发起",
                            notice: undefined,
                            cancelPending: false,
                            submissionPhase: undefined,
                        });
                        persistLog(mapped.log.id);
                    }
                } else if (result.status === "found") {
                    if (mapped) {
                        settlePendingSubmission(record.submitId);
                        patchItem(mapped.log.id, mapped.item.id, {
                            requestMeta: { ...(mapped.item.requestMeta || {}), submitId: record.submitId },
                            status: "waiting",
                            jobId: result.job.id,
                            progress: result.job.progress,
                            error: undefined,
                            notice: undefined,
                            taskCreatedAt: Date.now(),
                            submissionPhase: undefined,
                        });
                        persistLog(mapped.log.id);
                        if (mapped.item.cancelPending) void cancelSubmittedImageJob(mapped.log.id, mapped.item.id, result.job.id);
                        else void refreshImageItem(mapped.log.id, mapped.item.id);
                    } else {
                        // 没有日志/媒体条目的孤儿快照：不能静默忽略已存在的后台任务，明确提示并保留快照供排查。
                        message.warning(`已找回后台任务 ${result.job.id}，但当前记录中没有对应条目；请刷新记录或到生成记录中核对（提交标识 ${record.submitId}）。`);
                    }
                } else if (mapped) {
                    // 15 秒核对窗口内暂未找到：把快照对应的提交号写回原条目，刷新后条目级恢复继续核对。
                    patchItem(mapped.log.id, mapped.item.id, {
                        requestMeta: { ...(mapped.item.requestMeta || {}), submitId: record.submitId },
                        status: "creating",
                        jobId: undefined,
                        error: undefined,
                        notice: mapped.item.cancelPending ? "取消待确认：暂未查到任务，请刷新页面继续核对" : "提交结果待确认，请刷新页面继续核对",
                        submissionPhase: "submitting",
                    });
                    persistLog(mapped.log.id);
                }
            }
        })();
    }, [restoreReady, userId]);

    const cancelMediaItem = (kind: MediaKind, id: string) => {
        if (!activeLogId) return;
        const logId = activeLogId;
        const item = logsRef.current.find((entry) => entry.id === logId)?.[mediaFields[kind]]?.find((entry) => entry.id === id);
        if (!item) return;
        void confirmGenerationCancel(`media:${logId}:${kind}:${id}`, [{
            jobId: item.jobId,
            submitId: item.submissionPhase === "preparing" ? undefined : item.meta?.submitId,
            platformCharged: item.submissionPhase === "preparing" ? false : item.jobId ? item.meta?.platformCharged : undefined,
            isCurrent: () => logsRef.current.find((entry) => entry.id === logId)?.[mediaFields[kind]]?.some((entry) => entry.id === id && entry.status === "pending" && entry.meta?.submitId === item.meta?.submitId && (!item.jobId || entry.jobId === item.jobId)) || false,
        }], () => media.cancel({ logId, kind, id }));
    };
    const refreshMediaItem = (kind: MediaKind, id: string) => {
        if (activeLogId) void media.resume({ logId: activeLogId, kind, id }, true);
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
                // 全局停止同样先落取消意图（含已被前一个成功条目释放 submitLock 的并行在途提交）。
                patchItem(log.id, item.id, { cancelPending: true });
                persistLog(log.id);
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
        for (const log of logsRef.current) {
            for (const kind of mediaKinds) {
                for (const entry of log[mediaFields[kind]] || []) {
                    if (entry.status === "pending") media.cancel({ logId: log.id, kind, id: entry.id });
                }
            }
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
    useEffect(() => syncWorkbenchTasks(logs), [logs]);
    useEffect(() => {
        // 从其它页面跳转时，防止历史/草稿加载完成后覆盖刚创建的任务。
        if (!draftReady || !configLoaded || !userModelsLoaded) return;
        const store = useWorkbenchAgentStore.getState();
        const runAgent = async (kind: "image" | "video", command: WorkbenchCommand) => {
            const text = command.prompt?.trim() || "";
            if (command.taskId) store.updateTask(command.taskId, { status: "running" });
            try {
                let created = false;
                await generate(text, kind, (logId, itemIds) => {
                    created = true;
                    if (command.taskId) store.updateTask(command.taskId, { owner: { logId, itemIds } });
                }, command.settings);
                if (command.taskId && !created) store.updateTask(command.taskId, { status: "failed", error: "未创建生成任务，请检查当前配置或提交状态" });
            } catch (error) {
                if (command.taskId) store.updateTask(command.taskId, { status: "failed", error: error instanceof Error ? error.message : "生成失败" });
            }
        };
        const applySettings = (command: WorkbenchCommand) => {
            for (const [key, value] of Object.entries(command.settings || {})) {
                if (typeof value === "string") updateConfig(key as keyof WorkbenchSettings, value);
            }
        };
        if (imageCommand && agentConsumedRef.current.image !== imageCommand.nonce) {
            agentConsumedRef.current.image = imageCommand.nonce;
            applySettings(imageCommand);
            setMode("image");
            if (imageCommand.prompt) setPromptForMode(imageCommand.prompt, "image");
            store.clearImageCommand();
            if (imageCommand.run && imageCommand.prompt) void runAgent("image", imageCommand);
        }
        if (videoCommand && agentConsumedRef.current.video !== videoCommand.nonce) {
            agentConsumedRef.current.video = videoCommand.nonce;
            applySettings(videoCommand);
            setMode("video");
            if (videoCommand.prompt) setPromptForMode(videoCommand.prompt, "video");
            store.clearVideoCommand();
            if (videoCommand.run && videoCommand.prompt) void runAgent("video", videoCommand);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [imageCommand, videoCommand, draftReady, configLoaded, userModelsLoaded, updateConfig]);

    const reset = () => {
        advanceReferenceSession();
        markRestorationInteraction();
        clearStoredDraft();
        clearStoredSession();
        setActiveLogId(null);
        setPromptsByMode({ image: "", video: "", file: "", audio: "" });
        setReferences([]);
        setVideoRefs([]);
        setAudioRefs([]);
        modeInputsRef.current.clear();
    };

    const restoreLogInputs = (log: GenerationLog | undefined, targetMode: CreateMode) => {
        const input = targetMode === "image" ? undefined : log?.[mediaFields[targetMode]]?.at(-1)?.retryContext;
        const images = targetMode === "image" ? log?.items?.at(-1)?.retryContext?.references || log?.references : input?.references;
        setReferences((images || []).map((ref) => ({ ...ref, dataUrl: ref.storageKey ? storageFileUrl(ref.storageKey) : ref.dataUrl })));
        setVideoRefs((input?.videoRefs || []).map((ref) => ({ ...ref, url: ref.storageKey ? storageFileUrl(ref.storageKey) : ref.url })));
        setAudioRefs((input?.audioRefs || []).map((ref) => ({ ...ref, url: ref.storageKey ? storageFileUrl(ref.storageKey) : ref.url })));
        if (targetMode === "file") setFileKind(input?.fileKind || "ppt");
    };

    const changeMode = (targetMode: CreateMode) => {
        if (targetMode === mode) return;
        markRestorationInteraction();
        modeInputsRef.current.set(mode, { references: referencesRef.current, videoRefs: videoRefsRef.current, audioRefs: audioRefsRef.current, fileKind });
        const saved = modeInputsRef.current.get(targetMode);
        if (saved) { setReferences(saved.references); setVideoRefs(saved.videoRefs); setAudioRefs(saved.audioRefs); setFileKind(saved.fileKind); }
        else restoreLogInputs(logsRef.current.find((log) => log.id === activeLogId), targetMode);
        referenceModeRef.current = targetMode;
        setMode(targetMode);
    };

    /** 点历史记录：结果、提示词、参考图和参数一起还原，方便直接改一版重生成。 */
    const selectLog = (logId: string, restoring = false) => {
        if (!restoring) { advanceReferenceSession(); markRestorationInteraction(); }
        if (!restoring) clearStoredDraft();
        if (!restoring && userId) sessionStorage.setItem(ACTIVE_SESSION_KEY, JSON.stringify({ userId, logId }));
        setActiveLogId(logId);
        setMobileSessionsOpen(false);
        const log = logsRef.current.find((entry) => entry.id === logId);
        if (!log) return;
        modeInputsRef.current.clear();
        setPromptsByMode({
            image: log.items?.at(-1)?.retryContext?.prompt ?? (log.items?.length || !mediaKinds.some((kind) => log[mediaFields[kind]]?.length) ? log.prompt || "" : ""),
            video: log.videos?.at(-1)?.retryContext?.prompt ?? (log.videos?.length ? log.prompt || "" : ""),
            file: log.files?.at(-1)?.retryContext?.prompt ?? (log.files?.length ? log.prompt || "" : ""),
            audio: log.audios?.at(-1)?.retryContext?.prompt ?? (log.audios?.length ? log.prompt || "" : ""),
        });
        restoreLogInputs(log, mode);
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
    const removeLogs = async (logIds: string[]) => {
        if (!logIds.length) return false;
        const targets = logsRef.current.filter((log) => logIds.includes(log.id));
        if (logIds.some((id) => deletingLogIdsRef.current.has(id))) { message.warning("删除正在进行或结果待确认，请稍候或刷新记录核对"); return false; }
        if (targets.some((log) => imagePreparationRef.current?.logId === log.id || [...imagePreparationsRef.current.keys()].some((key) => key.startsWith(`${log.id}:`)) || log.items.some((item) => item.status !== "success" && item.status !== "failed")
            || mediaKinds.some((kind) => log[mediaFields[kind]]?.some((item) => item.status === "pending")))) {
            message.warning("所选会话中还有任务正在进行，请等待完成或取消确认后再删除");
            return false;
        }
        const storageKeys = targets.flatMap((log) => log.items.map((item) => item.image?.storageKey).filter((key): key is string => Boolean(key)));
        const owner = useUserStore.getState().user?.id;
        logIds.forEach((id) => deletingLogIdsRef.current.add(id));
        let verified = true;
        try {
            try { await logStore.removeItems(logIds); }
            catch (error) {
                const stored: string[] = [];
                try { await logStore.iterate((log) => { stored.push(log.id); }, { readOnly: true }); }
                catch { verified = false; throw new Error("删除结果待确认，请保持记录并刷新核对"); }
                if (logIds.some((id) => stored.includes(id))) throw error;
            }
            if (useUserStore.getState().user?.id !== owner || unmountingRef.current) return false;
            setLogState(logsRef.current.filter((log) => !logIds.includes(log.id)));
            if (storageKeys.length) void deleteStoredImages(storageKeys).catch(() => message.warning("记录已删除，但部分图片清理失败"));
            if (activeLogIdRef.current && logIds.includes(activeLogIdRef.current)) {
                reset();
                setMaskItem(null);
                setSplitItem(null);
            }
            return true;
        } catch (error) {
            if (!unmountingRef.current && useUserStore.getState().user?.id === owner) message.error(error instanceof Error ? error.message : "删除失败，请重试");
            return false;
        } finally {
            if (verified) logIds.forEach((id) => deletingLogIdsRef.current.delete(id));
        }
    };

    /** 上传占位：参考资源上传期间在缩略图行显示环形进度，避免用户以为没反应。 */
    const trackPendingUpload = async <T,>(name: string, kind: PendingUpload["kind"], run: (onProgress: (percent: number) => void) => Promise<T>, targetMode = mode) => {
        const id = nanoid();
        const version = referenceSessionVersionRef.current, owner = useUserStore.getState().user?.id;
        const isCurrent = () => version === referenceSessionVersionRef.current && owner === useUserStore.getState().user?.id && !unmountingRef.current;
        setPendingUploads((value) => [...value, { id, name, kind, progress: 0, mode: targetMode }]);
        try {
            return await run((progress) => { if (isCurrent()) setPendingUploads((value) => value.map((item) => item.id === id ? { ...item, progress } : item)); });
        } finally {
            if (isCurrent()) setPendingUploads((value) => value.filter((item) => item.id !== id));
        }
    };

    const addReferenceFiles = async (files: File[]) => {
        const targetMode = mode;
        await Promise.all(files.map((file) => {
            const kind = file.type.startsWith("image/") ? "image" : mode === "video" && file.type.startsWith("video/") ? "video" : mode === "video" && file.type.startsWith("audio/") ? "audio" : undefined;
            if (!kind) return;
            return withReferencePreparation(async (isCurrent) => {
                if (!isCurrent()) return;
                if (kind === "image") {
                    await appendReferenceImage(async () => {
                        const stored = await trackPendingUpload(file.name, "image", async (onProgress) => {
                            const dataUrl = await new Promise<string>((resolve, reject) => {
                                const reader = new FileReader();
                                reader.onload = () => resolve(String(reader.result));
                                reader.onerror = () => reject(new Error("读取文件失败"));
                                reader.readAsDataURL(file);
                            });
                            if (!isCurrent()) return;
                            return uploadImage(dataUrl, { title: file.name, onProgress });
                        }, targetMode);
                        if (stored) return { id: nanoid(), name: file.name, type: stored.mimeType, dataUrl: stored.storageKey ? storageFileUrl(stored.storageKey) : stored.url, storageKey: stored.storageKey, bytes: stored.bytes, width: stored.width, height: stored.height };
                    }, isCurrent, file, targetMode);
                } else {
                    const queues = referenceMediaQueuesRef.current.get(targetMode) || { video: Promise.resolve(), audio: Promise.resolve() };
                    referenceMediaQueuesRef.current.set(targetMode, queues);
                    const previous = queues[kind];
                    let release!: () => void;
                    queues[kind] = new Promise<void>((resolve) => { release = resolve; });
                    try {
                        const stored = await trackPendingUpload(file.name, kind, (onProgress) => uploadMediaFile(file, kind, { title: file.name, onProgress }), targetMode);
                        await previous;
                        if (!isCurrent()) return;
                        markRestorationInteraction();
                        const reference = { id: nanoid(), name: file.name, type: stored.mimeType || file.type, url: stored.url, storageKey: stored.storageKey, bytes: stored.bytes };
                        const input = getReferenceInputs(targetMode);
                        if (kind === "video") updateReferenceInputs(targetMode, { videoRefs: [...input.videoRefs, reference] });
                        else updateReferenceInputs(targetMode, { audioRefs: [...input.audioRefs, reference] });
                    } finally { await previous; release(); }
                }
            }, [kind]);
        }));
    };

    /** 调整参考图顺序：提示词里的「图1/图2」按数组顺序走，所以顺序即编号。 */
    const moveReference = (index: number, delta: number) => {
        if (index < 0 || index >= references.length || index + delta < 0 || index + delta >= references.length) return;
        markRestorationInteraction();
        setReferences((value) => {
            const next = [...value];
            const target = index + delta;
            if (target < 0 || target >= next.length) return value;
            [next[index], next[target]] = [next[target], next[index]];
            return next;
        });
    };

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
        await withReferencePreparation(async (isCurrent) => {
            await appendReferenceImage(async () => {
                const stored = payload.storageKey ? { ...payload, url: payload.dataUrl, mimeType: payload.mimeType || "" } : await uploadImage(payload.dataUrl, { title: payload.title });
                return { id: nanoid(), name: payload.title, type: stored.mimeType, dataUrl: stored.storageKey ? storageFileUrl(stored.storageKey) : stored.url, storageKey: stored.storageKey, bytes: stored.bytes, width: stored.width, height: stored.height };
            }, isCurrent, { size: payload.bytes || 0, name: payload.title });
        });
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

    const reuseAsReference = (image: GeneratedImage) => withReferencePreparation(async (isCurrent) => {
        const reference: ReferenceImage = { id: nanoid(), name: "", type: image.mimeType || "image/png", dataUrl: image.storageKey ? storageFileUrl(image.storageKey) : image.dataUrl, storageKey: image.storageKey, bytes: image.bytes, width: image.width, height: image.height };
        if (await appendReferenceImage(async () => reference, isCurrent, { size: image.bytes || 0 })) message.success("已加入参考图");
    });

    // 仅由参数控件调用；默认模型选择和历史恢复仍直接使用 updateConfig。
    const changeConfig: typeof updateConfig = (key, value) => {
        if (useConfigStore.getState().config[key] !== value) markRestorationInteraction();
        updateConfig(key, value);
    };
    const changeFileKind = (value: EditableFileKind) => {
        if (value !== fileKind) markRestorationInteraction();
        setFileKind(value);
    };

    const isImageMode = mode === "image";
    const transparentBackground = effectiveConfig.background === "transparent";
    // 窄窗口下收进「参数」气泡里的次要参数（直接按钮选择，避免嵌套 Popover）。
    const compactParamGroups: CompactParamGroup[] = isImageMode
        ? isMidjourneyImage
            ? []
            : [
                  { label: "画质", value: resolution, options: RESOLUTION_OPTIONS, onChange: (value) => changeConfig("resolution", value) },
                  { label: autoSize ? `比例 · Auto（${autoSize.ratio}）` : "比例", value: size, options: imageAspectOptions, onChange: (value) => changeConfig("size", value) },
                  { label: "质量", value: quality, options: QUALITY_OPTIONS, onChange: (value) => changeConfig("quality", value) },
                  {
                      label: "背景",
                      value: transparentBackground ? "transparent" : "",
                      options: [
                          { value: "", label: "不透明" },
                          { value: "transparent", label: "透明" },
                      ],
                      onChange: (value) => {
                          changeConfig("background", value);
                          if (value) message.info("已开启透明背景，仅部分模型支持，生成结果请确认是 PNG");
                      },
                  },
              ]
        : mode === "video"
          ? [
                { label: "清晰度", value: videoQualityValue, options: videoQualityOptions, onChange: (value) => changeConfig("vquality", value) },
                { label: "时长", value: effectiveConfig.videoSeconds || "6", options: VSECONDS_OPTIONS, onChange: (value) => changeConfig("videoSeconds", value), custom: { label: "自定义", unit: "s", min: 1, max: 30 } },
                ...(videoSupportsWorkflow
                    ? [
                          {
                              label: "工作流",
                              value: effectiveConfig.videoWorkflowId || "none",
                              options: VWORKFLOW_OPTIONS,
                              onChange: (value: string) => changeConfig("videoWorkflowId", value),
                          },
                      ]
                    : []),
                { label: "比例", value: size, options: videoAspectOptions, onChange: (value) => changeConfig("size", value) },
            ]
          : mode === "file"
            ? [{ label: "类型", value: fileKind, options: FILE_KIND_OPTIONS, onChange: (value) => changeFileKind(value as EditableFileKind) }]
            : [
                  { label: "声音", value: effectiveConfig.audioVoice || "alloy", options: audioVoiceOptions, onChange: (value) => changeConfig("audioVoice", value) },
                  { label: "格式", value: effectiveConfig.audioFormat || "mp3", options: audioFormatOptions, onChange: (value) => changeConfig("audioFormat", value) },
                  { label: "语速", value: effectiveConfig.audioSpeed || "1", options: AUDIO_SPEED_OPTIONS, onChange: (value) => changeConfig("audioSpeed", value) },
              ];
    const compactParamsExtra =
        isImageMode && !isMidjourneyImage ? (
            <div className="flex justify-end">
                <CountPill value={count} onChange={(value) => changeConfig("count", String(value))} />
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
                                    onRetry={(video) => void generateMedia("video", "", video)}
                                    onCancel={(video) => cancelMediaItem("video", video.id)}
                                    onRefresh={(video) => refreshMediaItem("video", video.id)}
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
                                    onRetry={(file) => void generateMedia("file", "", file)}
                                    onCancel={(file) => cancelMediaItem("file", file.id)}
                                    onRefresh={(file) => refreshMediaItem("file", file.id)}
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
                                                        <button type="button" onClick={() => void generateMedia("audio", "", audio)} className="rounded px-1.5 py-1 transition hover:bg-surface-hover">
                                                            <span className={TEXT_MUTED}>重试</span>
                                                        </button>
                                                    ) : audio.status === "pending" ? (
                                                        <>
                                                            <button type="button" onClick={() => refreshMediaItem("audio", audio.id)} className="rounded px-1.5 py-1 transition hover:bg-surface-hover">
                                                                <span className={TEXT_MUTED}>刷新</span>
                                                            </button>
                                                            <button type="button" onClick={() => cancelMediaItem("audio", audio.id)} className="rounded px-1.5 py-1 transition hover:bg-surface-hover">
                                                                <span className={TEXT_MUTED}>取消</span>
                                                            </button>
                                                        </>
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
                                                    <span>{audio.error || (audio.cancelPending ? "取消待确认，正在核对任务…" : "正在生成音频…")}</span>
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
                        {references.length || videoRefs.length || audioRefs.length || pendingUploads.some((upload) => upload.mode === mode) ? (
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
                                            onClick={() => { markRestorationInteraction(); setReferences((value) => value.filter((entry) => entry.id !== reference.id)); }}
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
                                            onClick={() => { markRestorationInteraction(); setVideoRefs((value) => value.filter((entry) => entry.id !== reference.id)); }}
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
                                            onClick={() => { markRestorationInteraction(); setAudioRefs((value) => value.filter((entry) => entry.id !== reference.id)); }}
                                            className="absolute right-0.5 top-0.5 rounded-full bg-black/55 p-0.5 text-white opacity-0 transition group-hover:opacity-100"
                                            aria-label="移除参考音频"
                                        >
                                            <X className="size-3" />
                                        </button>
                                    </div>
                                ))}
                                {pendingUploads.filter((upload) => upload.mode === mode).map((upload) => (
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
                            {autoSize && <div className="px-2 pb-1 text-xs text-fg-muted" data-testid="auto-image-size">
                                {imageForEdit ? "跟随首张参考图" : "无参考图，默认 1:1"} · 预计输出 {autoSize.size.replace("x", " × ")}
                            </div>}
                            <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                <ModePill modes={MODES} value={mode} onChange={(value) => changeMode(value as CreateMode)} />
                                <span className="mx-0.5 h-4 w-px bg-line" />
                                {isImageMode ? (
                                    <>
                                        <ModelSourcePicker
                                            config={effectiveConfig}
                                            value={effectiveConfig.imageModel || ""}
                                            onChange={(value) => changeConfig("imageModel", value)}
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
                                                <SliderPill ariaLabel="画质" options={RESOLUTION_OPTIONS} value={resolution} onChange={(value) => changeConfig("resolution", value)} hint={RESOLUTION_HINT} />
                                            )}
                                            {isMidjourneyImage ? null : <AspectPill options={imageAspectOptions} value={size} autoRatio={autoSize?.ratio} onChange={(value) => changeConfig("size", value)} />}
                                        </span>
                                        <span className="contents max-[1365px]:hidden">
                                            {isMidjourneyImage ? null : (
                                                <SliderPill ariaLabel="质量" options={QUALITY_OPTIONS} value={quality} onChange={(value) => changeConfig("quality", value)} hint={QUALITY_HINT} />
                                            )}
                                            {isMidjourneyImage ? null : (
                                            <Tooltip title={transparentBackground ? "当前：透明背景 —— 返回 PNG 带 alpha 通道；仅部分模型支持（如 gpt-image 系列），不支持的模型会按白底处理。" : "默认不透明背景。开启后请求上游生成透明背景图片，仅部分模型支持。"}>
                                            <button
                                                type="button"
                                                aria-label="透明背景"
                                                aria-pressed={transparentBackground}
                                                onClick={() => {
                                                    const next = transparentBackground ? "" : "transparent";
                                                    changeConfig("background", next);
                                                    if (next) message.info("已开启透明背景，仅部分模型支持，生成结果请确认是 PNG");
                                                }}
                                                className={`flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs transition ${transparentBackground ? "border-fg bg-surface-hover" : "border-line hover:bg-surface-hover"}`}
                                            >
                                                <span className="text-fg-faint">背景</span>
                                                <span className="text-fg-muted">{transparentBackground ? "透明" : "不透明"}</span>
                                            </button>
                                            </Tooltip>
                                            )}
                                            {isMidjourneyIIImage ? null : <CountPill value={count} onChange={(value) => changeConfig("count", String(value))} />}
                                        </span>
                                            {isMidjourneyImage ? (
                                                <MidjourneyParamsButton
                                                    prompt={prompt}
                                                    onChange={setPrompt}
                                                    apiFormat={imageProtocol.apiFormat}
                                                    speed={mjSpeed}
                                                    onSpeedChange={(next) => changeConfig("mjSpeed", next)}
                                                    fastMultiplier={mjFastMultiplier}
                                                />
                                            ) : null}
                                    </>
                                ) : mode === "video" ? (
                                    <>
                                        <ModelSourcePicker
                                            config={effectiveConfig}
                                            value={effectiveConfig.videoModel || ""}
                                            onChange={(value) => changeConfig("videoModel", value)}
                                            capability="video"
                                            groups={userModelGroups}
                                            pickerGroups={videoUserGroups}
                                            channelModels={videoChannelModels}
                                            isAdmin={isAdmin}
                                            channelMode={channelMode.video}
                                            onChannelModeChange={(next) => setChannelMode((prev) => ({ ...prev, video: next }))}
                                        />
                                        <span className="contents max-[1365px]:hidden">
                                            <SliderPill ariaLabel="清晰度" options={videoQualityOptions} value={videoQualityValue} onChange={(value) => changeConfig("vquality", value)} hint={VQUALITY_HINT} />
                                            <SliderPill ariaLabel="时长" options={VSECONDS_OPTIONS} value={effectiveConfig.videoSeconds || "6"} onChange={(value) => changeConfig("videoSeconds", value)} custom={{ label: "自定义", unit: "s", min: 1, max: 30 }} />
                                            {videoSupportsWorkflow ? <SliderPill ariaLabel="工作流" options={VWORKFLOW_OPTIONS} value={effectiveConfig.videoWorkflowId || "none"} onChange={(value) => changeConfig("videoWorkflowId", value)} /> : null}
                                            <AspectPill options={videoAspectOptions} value={size} onChange={(value) => changeConfig("size", value)} />
                                        </span>
                                    </>
                                ) : mode === "file" ? (
                                    <>
                                        <ModelSourcePicker
                                            config={effectiveConfig}
                                            value={effectiveConfig.fileModel || ""}
                                            onChange={(value) => changeConfig("fileModel", value)}
                                            capability="file"
                                            groups={userModelGroups}
                                            pickerGroups={fileUserGroups}
                                            channelModels={fileChannelModels}
                                            isAdmin={isAdmin}
                                            channelMode={channelMode.file}
                                            onChannelModeChange={(next) => setChannelMode((prev) => ({ ...prev, file: next }))}
                                        />
                                        <span className="contents max-[1365px]:hidden">
                                            <SliderPill ariaLabel="类型" options={FILE_KIND_OPTIONS} value={fileKind} onChange={(value) => changeFileKind(value as EditableFileKind)} />
                                        </span>
                                    </>
                                ) : (
                                    <>
                                        <ModelSourcePicker
                                            config={effectiveConfig}
                                            value={effectiveConfig.audioModel || ""}
                                            onChange={(value) => changeConfig("audioModel", value)}
                                            capability="audio"
                                            groups={userModelGroups}
                                            pickerGroups={audioUserGroups}
                                            channelModels={audioChannelModels}
                                            isAdmin={isAdmin}
                                            channelMode={channelMode.audio}
                                            onChannelModeChange={(next) => setChannelMode((prev) => ({ ...prev, audio: next }))}
                                        />
                                        <span className="contents max-[1365px]:hidden">
                                            <SliderPill ariaLabel="声音" options={audioVoiceOptions} value={effectiveConfig.audioVoice || "alloy"} onChange={(value) => changeConfig("audioVoice", value)} />
                                            <SliderPill ariaLabel="格式" options={audioFormatOptions} value={effectiveConfig.audioFormat || "mp3"} onChange={(value) => changeConfig("audioFormat", value)} />
                                            <SliderPill
                                                ariaLabel="语速"
                                                options={AUDIO_SPEED_OPTIONS}
                                                value={effectiveConfig.audioSpeed || "1"}
                                                onChange={(value) => changeConfig("audioSpeed", value)}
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
                                    {pricingPending ? (
                                        <button type="button" disabled={pendingProtocol.status !== "error" && pendingProtocol.status !== "empty"} onClick={() => void loadUserModelProtocol(userModelIdOf(mode === "image" ? model : videoModel), mode)}>
                                            <span data-testid="estimated-cost" className="text-xs text-fg-muted">{modelProtocolPendingText(pendingProtocol)}</span>
                                        </button>
                                    ) : isMidjourneyIIImage && activeUserModel ? (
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
                                        onClick={isMidjourneyIIImage && activeUserModel && !mjEstimate.estimate ? mjEstimate.retry : submit}
                                        disabled={!logsLoaded || pendingSubmitIds === null || Boolean(submitFeedback?.locked) || !isOnline || hasUnresolvedSubmission || pricingPending || (isMidjourneyIIImage && Boolean(activeUserModel) && mjEstimate.loading)}
                                        aria-busy={Boolean(submitFeedback?.locked)}
                                        data-submission-phase={submissionState?.phase || "idle"}
                                        aria-label={submissionState?.phase === "accepted" ? "再生成一组" : submitFeedback?.label || "生成"}
                                        title={hasPendingReferences(mode) ? "参考素材准备中，请等待完成后再次生成" : hasUnresolvedSubmission ? "上一项提交结果待确认，正在继续核对，不会重复创建任务" : submitFeedback?.slow ? "正在确认提交结果，请勿重复点击" : undefined}
                                        className="flex h-9 min-w-[84px] items-center justify-center gap-1.5 rounded-full bg-accent-solid px-3 transition hover:opacity-90 active:scale-[0.97] disabled:cursor-not-allowed disabled:opacity-70"
                                    >
                                        {submitFeedback?.locked ? <LoaderCircle className="size-4 motion-safe:animate-spin text-accent-solid-fg" /> : <ArrowUp className="size-4 text-accent-solid-fg" />}
                                        <span className="whitespace-nowrap text-sm text-accent-solid-fg">{!logsLoaded || pendingSubmitIds === null ? historyError ? "记录读取失败" : "核对记录中" : hasPendingReferences(mode) ? "参考素材准备中" : pricingPending ? modelProtocolPendingText(pendingProtocol) : !isOnline && !submitFeedback?.locked ? "离线" : hasUnresolvedSubmission ? "核对中" : submissionState?.phase === "accepted" ? "再生成一组" : submitFeedback?.label || "生成"}</span>
                                    </button>
                                    <span role="status" aria-live="polite" className="sr-only">
                                        {submitFeedback?.locked ? submitFeedback.label : ""}
                                    </span>
                                </div>
                            </div>
                        </div>
                        <div className="mt-1.5 px-1 text-xs text-fg-faint">{!isOnline ? "当前网络离线：恢复网络后可继续提交；已发起的提交不会自动重发。" : "Enter 生成 · Shift + Enter 换行 · 可直接拖入或粘贴图片作参考"}</div>
                        {!logsLoaded && <div className="mt-1.5 px-1 text-xs text-fg-muted">{historyError ? `${historyError}；未核对历史任务前不会创建新任务。` : "正在读取生成记录并核对已有任务…"}{historyError && <button type="button" onClick={() => historyReloadRef.current()} className="ml-2 underline"><span className="text-fg">重试读取</span></button>}</div>}
                        {logSaveError && <div className="mt-1.5 px-1 text-xs text-red-600">记录保存失败：{logSaveError}<button type="button" onClick={() => failedLogSavesRef.current.forEach((id) => persistLog(id))} className="ml-2 underline"><span>重试保存</span></button></div>}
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
            <CanvasNodeMaskEditDialog dataUrl={maskItem?.image?.dataUrl || ""} open={Boolean(maskItem)} onClose={() => {
                const preparation = maskEditPreparationRef.current;
                maskEditPreparationRef.current = null;
                if (preparation) {
                    preparation.controller.abort();
                    preparation.release();
                    imageRetryLocksRef.current.delete(preparation.key);
                }
                setMaskItem(null);
            }} onConfirm={(payload) => void confirmMaskEdit(payload)} />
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
    onRemove: (logId: string) => Promise<boolean>;
    onRemoveMany: (logIds: string[]) => Promise<boolean>;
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
            onOk: async () => {
                if (!await onRemoveMany(selected)) throw new Error("删除尚未完成");
                onHoldOpen(false);
                exitSelecting();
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

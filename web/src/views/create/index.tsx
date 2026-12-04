"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App, Drawer, Image, Tooltip } from "antd";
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
import { buildImageGenerationLog, canPollImageItem, compactImageLogTraces, finalizeImageLog, normalizeImageLogItem, PAGE_SWITCH_PAUSE_NOTICE } from "@/lib/image-generation-log";
import type { ItemRequestMeta } from "@/types/image-generation";
import { buildEditableFileImages } from "@/lib/editable-file-references";
import { referenceImageBytes, referenceImageFileError, referenceImagesError } from "@/lib/reference-image-limits";
import { isNonRetryableGenerationError, shortGenerationError } from "@/lib/generation-retry";
import { isMediaSourceUsable } from "@/lib/media-source";
import { createImageGenerationTask, pollImageGenerationTask, type ImageGenerationTask } from "@/services/api/image";
import { buildAiErrorRequestParams, buildAiErrorResponseResult, buildReferenceAssetLogParams, reportAiCall } from "@/services/ai-call-log";
import { requestAudioGenerationWithCharge, storeGeneratedAudio } from "@/services/api/audio";
import { audioFormatLabel, audioFormatOptions, audioSpeedLabel, audioVoiceLabel, audioVoiceOptions } from "@/lib/audio-generation";
import { createVideoGenerationTask, pollVideoGenerationTask, settleVideoTaskCredits, storeGeneratedVideo, videoTaskPollInterval, type VideoGenerationResult } from "@/services/api/video";
import { FILE_TASK_POLL_INTERVAL_MS, createEditableFileTask, downloadEditableFile, importEditableFileUrls, pollEditableFileTask } from "@/services/api/editable-files";
import type { EditableFileKind } from "@/types/file-generation";
import { deleteStoredImages, resolveImageUrl, uploadImage } from "@/services/image-storage";
import { storageFileUrl } from "@/services/storage-url";
import { uploadMediaFile } from "@/services/file-storage";
import { buildVideoConfig } from "@/lib/video-config";
import { createUserLogStore } from "@/services/user-log-store";
import { useAssetStore } from "@/stores/use-asset-store";
import { modelOptionName, selectableModelsByCapability, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { consumePendingGenerationCharges, settleGenerationCharge } from "@/services/ai-request-guard";
import { useWorkbenchAgentStore } from "@/stores/use-workbench-agent-store";
import { estimateUserModelCost, findUserModel, formatUserModelCost, isUserModelValue, resolveUserModelCandidates, useUserModelStore, userModelIdOf, userModelImageUnitPrice, userModelUnitPrice, userModelsByCapability } from "@/stores/use-user-model-store";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import type { GeneratedImage, GenerationLog, ImageGenerationLogItem, LogMediaResult } from "@/types/image-generation";

import { AspectPill, CompactParamsPill, CountPill, ModePill, SliderPill, type CompactParamGroup, type ParamOption } from "./components/param-controls";
import { FileCarousel, PendingElapsedText, ResultCarousel, VideoCarousel, type QuickFileResult, type QuickVideoResult } from "./components/result-carousels";
import { PromptExpandOverlay } from "./components/prompt-expand";
import { ModelSourcePicker } from "./components/model-source-picker";
import { MidjourneyParamsButton } from "./components/midjourney-params";

/*
 * 注意：项目里有一条未分层的 `input, button, select { color: inherit }` 规则，
 * 它优先于 Tailwind 的 @layer utilities，所以 <button> 上的 text-* 类不会生效。
 * 本页所有按钮的文字色都放在内层 <span>/<svg> 上，不要写在 <button> 自身。
 */
const TEXT_MUTED = "text-fg-muted";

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
const POLL_INTERVAL_MS = 4000;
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
    // 防止页面卡顿时连续点击发送，短时间内只接受一次提交。
    const lastSubmitAtRef = useRef(0);
    const lastSubmitKeyRef = useRef("");
    const [mode, setMode] = useState<CreateMode>("image");
    const [promptsByMode, setPromptsByMode] = useState<Record<CreateMode, string>>({ image: "", video: "", file: "", audio: "" });
    const prompt = promptsByMode[mode];
    const setPrompt = (value: string) => setPromptsByMode((current) => ({ ...current, [mode]: value }));
    const setPromptForMode = (value: string, targetMode: CreateMode) => setPromptsByMode((current) => ({ ...current, [targetMode]: value }));
    const [references, setReferences] = useState<ReferenceImage[]>([]);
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
    // 最近一次槽位失败原因：转存失败属于本地问题，不该触发换渠道重试。
    const lastSlotErrorRef = useRef("");
    // 最近一次失败是否「换渠道也没用」（点数不足/内容拒绝等），是就不要继续静默切候选。
    const lastSlotNonRetryableRef = useRef(false);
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
    const isMidjourneyImage = imageProtocol.apiFormat === "midjourney";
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
    const videoSecondsValue = Math.max(1, Math.round(Number(effectiveConfig.videoSeconds) || 1));
    const estimatedCost = useMemo(
        () =>
            estimateUserModelCost(activeUserModel, {
                count: mode === "image" ? count : 1,
                seconds: mode === "video" ? videoSecondsValue : undefined,
                quality: mode === "image" ? (isGeminiImage ? undefined : effectiveConfig.quality) : mode === "video" ? videoQualityValue : undefined,
                resolution: mode === "image" ? effectiveConfig.resolution : undefined,
            }),
        [activeUserModel, mode, count, videoSecondsValue, videoQualityValue, effectiveConfig.quality, effectiveConfig.resolution, isGeminiImage],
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
        const units = mode === "image" ? count : 1;
        return `${unitPrice} 点/次 × ${units}`;
    }, [activeUserModel, estimatedCost, mode, count, videoSecondsValue, videoQualityValue, effectiveConfig.resolution, effectiveConfig.quality, isGeminiImage]);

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
        void logStore.setItem(logId, compactImageLogTraces(next));
    };
    const patchVideoById = (id: string, patch: Partial<QuickVideoResult>) => setMediaItems("videos", videosRef.current.map((item) => (item.id === id ? { ...item, ...patch } : item)));
    const patchFileById = (id: string, patch: Partial<QuickFileResult>) => setMediaItems("files", filesRef.current.map((item) => (item.id === id ? { ...item, ...patch } : item)));
    const patchAudioById = (id: string, patch: Partial<LogMediaResult>) => setMediaItems("audios", audiosRef.current.map((item) => (item.id === id ? { ...item, ...patch } : item)));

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
         * 刷新/关页面时还没结束、又没有上游任务可续的结果（同步接口，例如音频），
         * 响应已经丢了，没法再续，直接标记成中断失败，避免一直显示生成中。
         */
        const normalizeMedia = (items: LogMediaResult[]) =>
            items.map((item) => {
                const next = { ...item };
                // 本次会话的 blob: 地址刷新/重进页面后就失效了，有 storageKey 时换回稳定地址。
                if (next.storageKey && (!next.url || next.url.startsWith("blob:"))) next.url = storageFileUrl(next.storageKey);
                if (next.zipStorageKey && (!next.zipUrl || next.zipUrl.startsWith("blob:"))) next.zipUrl = storageFileUrl(next.zipStorageKey);
                if (next.status === "pending" && !next.task) {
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
            // 有上游 task 的图片可以暂停后续跑；同步请求（没有 task）继续在后台完成并落库，切页不取消。
            itemAbortsRef.current.forEach((controller, key) => {
                if (key.startsWith("media:")) return;
                const [logId, itemId] = key.split(":");
                const item = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
                if (item?.task) controller.abort();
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
    // 区分「用户点停止」和「切页面导致的卸载中断」：后者保留任务，回来能续上。
    const explicitStopRef = useRef(false);
    const itemController = (key: string) => {
        const controller = new AbortController();
        itemAbortsRef.current.set(key, controller);
        return controller;
    };
    const releaseItemController = (key: string) => itemAbortsRef.current.delete(key);
    const cancelItems = (keys: string[]) => keys.forEach((key) => itemAbortsRef.current.get(key)?.abort());

    const pollUntilSettled = async (config: AiConfig, task: ImageGenerationTask, signal: AbortSignal, onProgress?: (progress: number) => void, deferChargeSettlement = false) => {
        let state = await pollImageGenerationTask(config, task, { signal, deferChargeSettlement });
        while (state.status === "pending") {
            if (typeof state.progress === "number") onProgress?.(state.progress);
            await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
            if (signal.aborted) throw new DOMException("已取消", "AbortError");
            state = await pollImageGenerationTask(config, task, { signal, deferChargeSettlement });
        }
        return state;
    };

    /**
     * 先尝试转存，成功返回 true 并展示站内地址；
     * 转存失败时先探测源数据，可用则兜底展示并返回 true，不可用则标记失败返回 false。
     */
    const importInBackground = async (input: {
        logId: string;
        itemId: string;
        raw: { id: string; dataUrl: string };
        text: string;
        startedAt: number;
        config: AiConfig;
        referenceCount?: number;
        trace?: { requestParams?: unknown; responseResult?: unknown };
    }): Promise<boolean> => {
        const importStartedAt = Date.now();
        const upstreamSeconds = (importStartedAt - input.startedAt) / 1000;
        try {
            const stored = await uploadImage(input.raw.dataUrl, {
                title: input.text.slice(0, 80),
                source: "generated",
                metadata: { logId: input.logId, itemId: input.itemId, imageId: input.raw.id, taskCreatedAt: input.startedAt },
            });
            patchItem(input.logId, input.itemId, {
                status: "success",
                image: {
                    id: input.raw.id,
                    dataUrl: stored.url,
                    storageKey: stored.storageKey,
                    durationMs: Date.now() - input.startedAt,
                    width: stored.width,
                    height: stored.height,
                    bytes: stored.bytes,
                    mimeType: stored.mimeType,
                },
                error: undefined,
            });
            reportImageCall({ ...input, upstreamSeconds, storage: "ok", stored: { storageKey: stored.storageKey, width: stored.width, height: stored.height, bytes: stored.bytes, mimeType: stored.mimeType }, localSeconds: (Date.now() - importStartedAt) / 1000 });
            return true;
        } catch (error) {
            const reason = error instanceof Error ? error.message : "转存失败";
            if (!(await isMediaSourceUsable(input.raw.dataUrl, "image"))) {
                patchItem(input.logId, input.itemId, { status: "failed", error: `图片转存失败且源数据不可用：${reason}` });
                return false;
            }
            // 加速失败但源数据可用：兜底展示并照常扣费。
            patchItem(input.logId, input.itemId, {
                status: "success",
                image: { id: input.raw.id, dataUrl: input.raw.dataUrl, durationMs: Date.now() - input.startedAt, width: 0, height: 0, bytes: 0 },
                importError: reason,
                error: undefined,
            });
            message.warning("图片转存失败，已使用源地址，访问可能较慢");
            reportImageCall({ ...input, upstreamSeconds, storage: "failed", storageError: reason, localSeconds: (Date.now() - importStartedAt) / 1000 });
            return true;
        } finally {
            // 转存结果要落回本地记录，否则刷新后还是上游临时地址。
            const latest = logsRef.current.find((entry) => entry.id === input.logId);
            if (latest) {
                const compact = compactImageLogTraces(latest);
                void logStore.setItem(latest.id, compact);
                if (unmountingRef.current) window.dispatchEvent(new CustomEvent("fcwx:image-log-updated", { detail: compact }));
            }
        }
    };

    // 上游 trace 缺失时的兜底日志参数：MJ 实际请求不带 size/quality/resolution，日志也不能伪造这些字段。
    const fallbackImageLogParams = (text: string, config: AiConfig, referenceCount: number) => {
        const base = {
            model: modelOptionName(config.model),
            prompt: text,
            ...buildReferenceAssetLogParams({ images: referenceCount }),
        };
        if (config.apiFormat === "midjourney") return { ...base, n: 1 };
        return { ...base, size: config.size, quality: config.quality, resolution: config.resolution };
    };
    const reportImageCall = (input: {
        text: string;
        config: AiConfig;
        upstreamSeconds: number;
        localSeconds: number;
        storage: "ok" | "failed";
        storageError?: string;
        referenceCount?: number;
        trace?: { requestParams?: unknown; responseResult?: unknown };
        stored?: { storageKey?: string; width?: number; height?: number; bytes?: number; mimeType?: string };
    }) => {
        // 调用日志要能看到上游原始请求/响应：优先用真实 HTTP trace，没有才退回基础参数。
        const requestParams = input.trace?.requestParams ?? fallbackImageLogParams(input.text, input.config, input.referenceCount ?? 0);
        void reportAiCall({
            kind: "image",
            model: modelOptionName(input.config.model),
            status: "success",
            reason: "quick-create",
            durationSeconds: input.upstreamSeconds + input.localSeconds,
            upstreamDurationSeconds: input.upstreamSeconds,
            localProcessingDurationSeconds: input.localSeconds,
            requestParams,
            responseResult:
                input.storage === "ok"
                    ? {
                          upstreamResponse: input.trace?.responseResult ?? null,
                          localResult: {
                              storageKey: input.stored?.storageKey,
                              width: input.stored?.width,
                              height: input.stored?.height,
                              bytes: input.stored?.bytes,
                              mimeType: input.stored?.mimeType,
                          },
                      }
                    : { upstreamResponse: input.trace?.responseResult ?? null, localError: `图片转存失败：${input.storageError || ""}` },
            errorMessage: input.storage === "ok" ? undefined : `图片转存失败：${input.storageError || ""}`,
        });
    };

    const runSlot = async (logId: string, itemId: string, text: string, config: AiConfig, refs: ReferenceImage[], globalSignal: AbortSignal, mask?: ReferenceImage) => {
        const key = `${logId}:${itemId}`;
        const controller = itemController(key);
        const signal = controller.signal;
        const onGlobalAbort = () => controller.abort();
        globalSignal.addEventListener("abort", onGlobalAbort, { once: true });
        if (globalSignal.aborted) controller.abort();
        const startedAt = Date.now();
        // trace 保留上游原始请求/响应，最终写进调用日志；失败时也要带上。
        let trace: { requestParams?: unknown; responseResult?: unknown } = {};
        patchItem(logId, itemId, { status: "creating", syncPending: true, taskCreatedAt: startedAt, waitingDurationMs: 0, renderDurationMs: 0, error: undefined });
        try {
            const start = await createImageGenerationTask(config, text, refs, mask, { signal, deferChargeSettlement: true });
            const chargeRequestId = start.mode === "immediate" ? start.chargeRequestId : start.task?.chargeRequestId;
            // 后端按 BYOK 转发时会标记这次请求，写进记录里让用户知道扣的是 MOAI 余额。
            if ((start.mode === "immediate" && start.byok) || (start.mode === "task" && start.task?.byok)) {
                const current = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
                patchItem(logId, itemId, { requestMeta: { ...(current?.requestMeta || {}), byok: true } });
            }
            let images: Array<{ id: string; dataUrl: string }>;
            if (start.mode === "immediate") {
                images = start.images;
                trace = { requestParams: start.requestParams, responseResult: start.responseResult };
            } else {
                patchItem(logId, itemId, { status: "waiting", task: start.task, progress: 0, taskCreatedAt: startedAt });
                const waitingLog = logsRef.current.find((entry) => entry.id === logId);
                if (waitingLog) void logStore.setItem(waitingLog.id, compactImageLogTraces(waitingLog));
                const state = await pollUntilSettled(config, start.task, signal, (progress) => patchItem(logId, itemId, { progress }), true);
                if (state.status === "failed") throw new Error(state.error);
                if (state.status !== "completed") throw new Error("生成任务未完成");
                images = state.images;
                trace = {
                    requestParams: start.task?.requestParams,
                    responseResult:
                        start.task?.createResponse === undefined
                            ? state.responseResult
                            : { createResponse: start.task.createResponse, finalResponse: state.responseResult },
                };
            }
            const raw = images[0];
            if (!raw) throw new Error("接口没有返回图片");
            patchItem(logId, itemId, { status: "rendering", progress: 100, resultReceivedAt: Date.now() });
            // 先转存提供加速；失败则探测源数据，源可用才兜底展示和扣费。
            if (!(await importInBackground({ logId, itemId, raw, text, startedAt, config, referenceCount: refs.length, trace }))) {
                void settleGenerationCharge(chargeRequestId || "", "failed", "图片源数据不可用");
                throw new Error("图片生成结果无法获取");
            }
            void settleGenerationCharge(chargeRequestId || "", "success");
            /*
             * 一次请求可能返回多张候选图（Midjourney 标准接口一次作业会返回多张）。
             * 除了第一张，其余也补成记录里的独立结果，避免只展示 data[0]。
             */
            const extraImages = images.slice(1);
            if (extraImages.length) {
                const receivedAt = Date.now();
                const extraItems: ImageGenerationLogItem[] = extraImages.map(() => ({
                    id: nanoid(),
                    status: "rendering" as const,
                    resultReceivedAt: receivedAt,
                }));
                patchLog(logId, (entry) => ({ ...entry, items: [...entry.items, ...extraItems] }));
                persistLog(logId);
                await Promise.all(extraImages.map((image, index) => importInBackground({ logId, itemId: extraItems[index].id, raw: image, text, startedAt, config, referenceCount: refs.length, trace })));
            }
            return true;
        } catch (error) {
            if (signal.aborted) {
                if (explicitStopRef.current) {
                    patchItem(logId, itemId, { status: "failed", error: "已取消生成" });
                    persistLog(logId);
                    return false;
                }
                // 切到别的页面导致中断：上游任务还在，保留 task，回来自动续轮询。
                const current = logsRef.current.find((entry) => entry.id === logId)?.items.find((entry) => entry.id === itemId);
                if (current?.task) patchItem(logId, itemId, { status: "waiting", error: undefined, notice: PAGE_SWITCH_PAUSE_NOTICE });
                else patchItem(logId, itemId, { status: "failed", error: "生成已中断，请重试" });
                persistLog(logId);
                return false;
            }
            const message2 = error instanceof Error ? error.message : "生成失败";
            lastSlotErrorRef.current = message2;
            // 点数不足 / 内容拒绝这类错误换渠道也没用，标记后主循环会直接停。
            lastSlotNonRetryableRef.current = isNonRetryableGenerationError(error);
            patchItem(logId, itemId, { status: "failed", error: message2 });
            void reportAiCall({
                kind: "image",
                model: modelOptionName(config.model),
                status: "failed",
                reason: "quick-create",
                durationSeconds: (Date.now() - startedAt) / 1000,
                upstreamDurationSeconds: (Date.now() - startedAt) / 1000,
                requestParams:
                    trace.requestParams ??
                    buildAiErrorRequestParams(error) ??
                    fallbackImageLogParams(text, config, refs.length),
                responseResult: buildAiErrorResponseResult(error) ?? trace.responseResult,
                errorMessage: message2,
            });
            return false;
        } finally {
            globalSignal.removeEventListener("abort", onGlobalAbort);
            releaseItemController(key);
        }
    };

    /** 刷新单个图片结果：用记录里的上游任务再查一次。 */
    const refreshImageItem = async (logId: string, itemId: string) => {
        const log = logsRef.current.find((entry) => entry.id === logId);
        const item = log?.items.find((entry) => entry.id === itemId);
        if (!log || !item?.task || !canPollImageItem(item)) return;
        const key = `${logId}:${itemId}`;
        if (itemAbortsRef.current.has(key)) return;
        const controller = itemController(key);
        patchItem(logId, itemId, { status: "waiting" });
        try {
            const config: AiConfig = { ...effectiveConfig, ...log.config, model: item.task.model, imageModel: item.task.model, count: "1" };
            const chargeRequestId = item.task.chargeRequestId || "";
            const state = await pollUntilSettled(config, item.task, controller.signal, (progress) => patchItem(logId, itemId, { progress }), true);
            if (state.status === "completed") {
                const raw = state.images[0];
                if (!raw) throw new Error("任务已完成，但没有返回图片");
                patchItem(logId, itemId, { status: "rendering", progress: 100 });
                persistLog(logId);
                const usable = await importInBackground({
                    logId,
                    itemId,
                    raw,
                    text: log.prompt,
                    startedAt: item.taskCreatedAt || log.createdAt,
                    config,
                    referenceCount: (log.references || []).length,
                    trace: {
                        requestParams: item.task?.requestParams,
                        responseResult:
                            item.task?.createResponse === undefined ? state.responseResult : { createResponse: item.task.createResponse, finalResponse: state.responseResult },
                    },
                });
                void settleGenerationCharge(chargeRequestId, usable ? "success" : "failed", usable ? undefined : "图片源数据不可用");
                if (!usable) throw new Error("图片生成结果无法获取");
            } else if (state.status === "failed") {
                patchItem(logId, itemId, { status: "failed", error: state.error });
                persistLog(logId);
            }
        } catch (error) {
            if (!controller.signal.aborted) patchItem(logId, itemId, { status: "failed", error: error instanceof Error ? error.message : "刷新失败" });
        } finally {
            releaseItemController(key);
        }
    };

    /** 取消单条图片生成（主动取消不退款）。 */
    const cancelImageItem = (logId: string, itemId: string) => {
        const key = `${logId}:${itemId}`;
        const signal = itemAbortsRef.current.get(key)?.signal;
        if (signal) consumePendingGenerationCharges("用户取消生成", signal);
        cancelItems([key]);
    };

    // 刷新/重进页面时，把记录里没跑完的图片任务续上轮询（否则记录会一直停在「生成中」）。
    const resumedImageItemsRef = useRef(new Set<string>());
    useEffect(() => {
        const log = logsRef.current.find((entry) => entry.id === activeLogId);
        if (!log || !configLoaded) return;
        for (const item of log.items) {
            if (!item.task || !canPollImageItem(item)) continue;
            const key = `${log.id}:${item.id}`;
            if (resumedImageItemsRef.current.has(key) || itemAbortsRef.current.has(key)) continue;
            resumedImageItemsRef.current.add(key);
            void refreshImageItem(log.id, item.id);
        }
    }, [activeLogId, configLoaded, logs]);

    /** 失败重试：用当前模型和参数重跑这一条。 */
    const retryImageItem = async (logId: string, itemId: string) => {
        const log = logsRef.current.find((entry) => entry.id === logId);
        const item = log?.items.find((entry) => entry.id === itemId);
        if (!log || !item) return;
        const retryKey = `${logId}:${itemId}`;
        if (itemAbortsRef.current.has(retryKey)) return;
        const target = effectiveConfig.imageModel || effectiveConfig.model;
        const gate = userModelGate("image", target);
        if (gate) {
            message.warning(gate);
            return;
        }
        // 用户模型要先把候选渠道解析出来，直接拿 um: 去请求会报「渠道不可用」。
        const retryUserModelId = isUserModelValue(target) ? userModelIdOf(target) : "";
        const attempts = isUserModelValue(target)
            ? (await resolveUserModelCandidates(retryUserModelId)).map((candidate) => candidate.modelId)
            : [target];
        if (!attempts.length) {
            message.error("这个模型暂时没有可用渠道，请联系管理员");
            return;
        }
        lastSlotNonRetryableRef.current = false;
        for (const attemptModel of attempts) {
            const ok = await runSlot(logId, itemId, log.prompt, { ...effectiveConfig, model: attemptModel, count: "1", userModelId: retryUserModelId }, log.references || [], new AbortController().signal);
            if (ok) return;
            if (lastSlotNonRetryableRef.current) break;
        }
        const lastReason = shortGenerationError(lastSlotErrorRef.current, "");
        if (!unmountingRef.current) message.error(lastReason ? `失败：${lastReason}` : "生成失败，请稍后重试");
    };

    const generate = async (overrideText?: string) => {
        const text = (overrideText ?? prompt).trim();
        if (!text) {
            message.error(mode === "file" ? "请先描述你要做的东西" : "请先描述你想要的画面");
            return;
        }
        // 视频/文件各自校验对应能力的模型，不要先卡生图模型。
        if (mode === "video") {
            await generateVideo(text);
            return;
        }
        if (mode === "file") {
            await generateFile(text);
            return;
        }
        if (mode === "audio") {
            await generateAudio(text);
            return;
        }
        const imageGate = userModelGate("image", model);
        if (imageGate) {
            message.warning(imageGate);
            return;
        }
        // 用户模型：先解析出可用的渠道模型列表（按重试顺序），再逐个尝试。
        const usingUserModel = isUserModelValue(model);
        const userModel = usingUserModel ? findUserModel(userModelGroups, model) : undefined;
        const userModelId = usingUserModel ? userModelIdOf(model) : "";
        let candidates: Array<{ channelId: string; modelId: string; modelName: string }> = [];
        if (usingUserModel) {
            candidates = await resolveUserModelCandidates(userModelId);
            if (!candidates.length) {
                message.error("这个模型暂时没有可用渠道，请联系管理员");
                return;
            }
        } else if (!modelReady(model)) {
            message.warning("请先完成配置");
            openConfigDialog(true);
            return;
        }
        const referenceError = await referenceImagesError(references);
        if (referenceError) {
            message.error(referenceError);
            return;
        }
        explicitStopRef.current = false;
        const controller = new AbortController();
        abortRef.current = controller;
        const snapshotConfig: AiConfig = { ...effectiveConfig, model, count: "1", userModelId };
        const requestMeta: ItemRequestMeta = { model: userModel?.name || model, userModelId, quality: effectiveConfig.quality, resolution: effectiveConfig.resolution, size: effectiveConfig.size };
        const newItems: ImageGenerationLogItem[] = Array.from({ length: count }, () => ({ id: nanoid(), status: "creating" as const, syncPending: true, taskCreatedAt: Date.now(), requestMeta }));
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
                  config: { ...effectiveConfig, count: String(count) },
                  status: "生成中",
                  items: [...existing.items, ...newItems],
              })
            : buildImageGenerationLog({
                  prompt: text,
                  model,
                  config: { ...effectiveConfig, count: String(count) },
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
        setRunning(true);
        try {
            // 依次尝试候选渠道：任一成功就结束；全失败才提示。
            const attemptModels = usingUserModel ? candidates.map((item) => item.modelId) : [model];
            let succeeded = false;
            lastSlotNonRetryableRef.current = false;
            for (const [attemptIndex, attemptModel] of attemptModels.entries()) {
                if (controller.signal.aborted) break;
                if (attemptIndex > 0) {
                    // 换下一个渠道前，把上一轮失败状态清掉重来。
                    for (const item of newItems) patchItem(log.id, item.id, { status: "creating", error: undefined, task: undefined, progress: 0 });
                }
                lastSlotErrorRef.current = "";
                const results = await Promise.all(newItems.map((item) => runSlot(log.id, item.id, text, { ...snapshotConfig, model: attemptModel }, references, controller.signal)));
                if (results.some(Boolean)) {
                    succeeded = true;
                    break;
                }
                // 本地转存失败、点数不足、内容拒绝等换渠道也没用，直接停，避免静默重试。
                if (lastSlotErrorRef.current.includes("转存") || lastSlotNonRetryableRef.current) break;
            }
            if (!succeeded && !controller.signal.aborted && !unmountingRef.current) {
                const lastReason = shortGenerationError(lastSlotErrorRef.current, "");
                message.error(lastReason ? `失败：${lastReason}` : "生成失败，请稍后重试");
            }
        } finally {
            setRunning(false);
            abortRef.current = null;
            const settled = logsRef.current.find((entry) => entry.id === log.id);
            if (settled) void logStore.setItem(settled.id, compactImageLogTraces(settled));
        }
    };

    const submit = () => {
        const modelValue = mode === "image" ? effectiveConfig.imageModel : mode === "video" ? effectiveConfig.videoModel : mode === "file" ? effectiveConfig.fileModel : effectiveConfig.audioModel;
        const key = `${mode}:${modelValue || ""}:${prompt.trim()}`;
        const now = Date.now();
        // 页面卡顿时同一组参数只接受一次点击；换了模型或提示词可以立即再发。
        if (key === lastSubmitKeyRef.current && now - lastSubmitAtRef.current < 1500) return;
        lastSubmitKeyRef.current = key;
        lastSubmitAtRef.current = now;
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
        const requestMeta: ItemRequestMeta = { model: userModel?.name || imageModel, userModelId: imageUserModelId, quality: effectiveConfig.quality, resolution: effectiveConfig.resolution, size: effectiveConfig.size };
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
        setRunning(true);
        try {
            const attemptModels = usingUserModel ? candidates.map((candidate) => candidate.modelId) : [imageModel];
            let succeeded = false;
            for (const attemptModel of attemptModels) {
                if (controller.signal.aborted) break;
                if (attemptModel !== attemptModels[0]) patchItem(logId, itemId, { status: "creating", error: undefined, task: undefined, progress: 0 });
                // 预留 prompt 方便记录展示。
                patchItem(logId, itemId, { requestMeta });
                const ok = await runSlot(logId, itemId, text, { ...effectiveConfig, model: attemptModel, imageModel: attemptModel, count: "1", userModelId: imageUserModelId }, refs, controller.signal, mask);
                if (ok) {
                    succeeded = true;
                    break;
                }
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

    /** 视频模式：单条任务，create → poll → 转存 → 结算点数。 */
    const generateVideo = async (text: string, retryId?: string) => {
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
        itemAbortsRef.current.set(`media:${videoId}`, controller);
        activeMediaPolls.add(`video:${videoId}`);
        const patchVideo = (patch: Partial<QuickVideoResult>) => patchVideoById(videoId, patch);
        if (retryId) patchVideo({ status: "pending", error: undefined, url: undefined, task: undefined, progress: 0 });
        else setMediaItems("videos", [...videosRef.current, { id: videoId, status: "pending", taskCreatedAt: Date.now(), meta: { model: videoModel, userModelId: videoUserModelId, resolution: videoQualityValue, seconds: effectiveConfig.videoSeconds, size: effectiveConfig.size } }]);
        setRunning(true);
        const startedAt = Date.now();
        let task: Awaited<ReturnType<typeof createVideoGenerationTask>> | null = null;
        try {
            // 用户模型：创建任务阶段按候选顺序重试；一旦建成功就沿用该渠道跑完。
            const videoCandidates = isUserModelValue(videoModel) ? await resolveUserModelCandidates(videoUserModelId) : [];
            const videoModels = videoCandidates.length ? videoCandidates.map((item) => item.modelId) : [videoModel];
            let taskConfig = buildVideoConfig({ ...videoSnapshot, model: videoModels[0] }, videoModels[0]);
            let lastVideoError = "";
            for (const [attemptIndex, attemptModel] of videoModels.entries()) {
                try {
                    taskConfig = buildVideoConfig({ ...videoSnapshot, model: attemptModel }, attemptModel);
                    task = await createVideoGenerationTask(taskConfig, text, references, videoRefs, audioRefs);
                    break;
                } catch (attemptError) {
                    lastVideoError = attemptError instanceof Error ? attemptError.message : "视频任务创建失败";
                    // 点数不足/内容拒绝这类错误换渠道也没用，别静默继续试。
                    if (attemptIndex === videoModels.length - 1 || isNonRetryableGenerationError(attemptError)) throw new Error(lastVideoError);
                }
            }
            if (!task) throw new Error(lastVideoError || "视频任务创建失败");
            patchVideo({ task, resolvedModel: task.model || taskConfig.model });
            let state = await pollVideoGenerationTask(taskConfig, task, { signal: controller.signal, deferChargeSettlement: true });
            while (state.status === "pending") {
                if (typeof state.progress === "number") patchVideo({ progress: state.progress });
                await new Promise((resolve) => setTimeout(resolve, videoTaskPollInterval(task!)));
                if (controller.signal.aborted) break;
                state = await pollVideoGenerationTask(taskConfig, task, { signal: controller.signal, deferChargeSettlement: true });
            }
            if (controller.signal.aborted) {
                await settleVideoTaskCredits(task, "failed", { errorMessage: "已取消生成", upstreamDurationSeconds: (Date.now() - startedAt) / 1000 });
                patchVideo({ status: "failed", error: "已取消生成" });
                return;
            }
            if (state.status === "failed") throw new Error(state.error);
            if (state.status !== "completed") throw new Error("视频任务未完成");
            const result: VideoGenerationResult = state.result;
            const upstreamSeconds = (Date.now() - startedAt) / 1000;
            // 上游已完成，从这里开始算本地转存/校验时间；先切到渲染态让 UI 看到本地处理计时。
            const localStartedAt = Date.now();
            patchVideo({ phase: "rendering", progress: 100, resultReceivedAt: localStartedAt });
            let stored: Awaited<ReturnType<typeof storeGeneratedVideo>> | null = null;
            let storageFailure = "";
            try {
                stored = await storeGeneratedVideo(result, text.slice(0, 80));
            } catch (storageError) {
                storageFailure = storageError instanceof Error ? storageError.message : "视频转存失败";
            }
            const localDurationMs = Math.max(0, Date.now() - localStartedAt);
            const playbackUrl = stored ? storageFileUrl(stored.storageKey) : result.blob ? URL.createObjectURL(result.blob) : result.url || "";
            if (!playbackUrl) {
                const messageText = storageFailure || "视频接口没有返回可播放的视频";
                void settleGenerationCharge(task.chargeRequestId || "", "failed", messageText);
                throw new Error(messageText);
            }
            if (!stored && !(await isMediaSourceUsable(result.blob ?? result.url, "video"))) {
                void settleGenerationCharge(task.chargeRequestId || "", "failed", "视频源数据不可用");
                throw new Error("视频源数据不可用");
            }
            if (storageFailure) message.warning("视频转存失败，已使用源地址，访问可能较慢");
            void settleGenerationCharge(task.chargeRequestId || "", "success");
            await settleVideoTaskCredits(task, "success", {
                result: stored
                    ? { upstreamResponse: result.responseResult ?? null, localResult: { storageKey: stored.storageKey, mimeType: stored.mimeType, width: stored.width, height: stored.height, bytes: stored.bytes, durationMs: localDurationMs } }
                    : { upstreamResponse: result.responseResult ?? null, localError: `视频转存失败：${storageFailure}` },
                upstreamDurationSeconds: upstreamSeconds,
                localProcessingDurationSeconds: localDurationMs / 1000,
            });
            patchVideo({ status: "success", url: playbackUrl, storageKey: stored?.storageKey });
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : "视频生成失败";
            if (task && !controller.signal.aborted) void settleGenerationCharge(task.chargeRequestId || "", "failed", errorMessage);
            if (task) await settleVideoTaskCredits(task, "failed", { errorMessage, upstreamDurationSeconds: (Date.now() - startedAt) / 1000 });
            patchVideo({ status: "failed", error: errorMessage });
        } finally {
            activeMediaPolls.delete(`video:${videoId}`);
            itemAbortsRef.current.delete(`media:${videoId}`);
            setRunning(false);
            abortRef.current = null;
        }
    };

    /** PPT/PSD 模式：提交任务 → 轮询 → 拿到文件地址，下载交给服务端代理。 */
    const generateFile = async (text: string, retryId?: string) => {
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
        let usedFileModel = effectiveConfig.fileModel || effectiveConfig.model;
        const fileUserModelId = isUserModelValue(fileModel) ? userModelIdOf(fileModel) : "";
        const fileId = retryId || nanoid();
        itemAbortsRef.current.set(`media:${fileId}`, controller);
        activeMediaPolls.add(`file:${fileId}`);
        const patchFile = (patch: Partial<QuickFileResult>) => patchFileById(fileId, patch);
        if (retryId) patchFile({ status: "pending", error: undefined, url: undefined, task: undefined, zipUrl: undefined });
        else setMediaItems("files", [...filesRef.current, { id: fileId, status: "pending", taskCreatedAt: Date.now(), meta: { model: fileModel, userModelId: fileUserModelId, kind: fileKind } }]);
        setRunning(true);
        try {
            const fileCandidates = isUserModelValue(fileModel) ? await resolveUserModelCandidates(fileUserModelId) : [];
            const fileModels = fileCandidates.length ? fileCandidates.map((item) => item.modelId) : [fileModel];
            let task: Awaited<ReturnType<typeof createEditableFileTask>> | null = null;
            let lastFileError = "";
            for (const [attemptIndex, attemptModel] of fileModels.entries()) {
                try {
                    usedFileModel = attemptModel;
                    task = await createEditableFileTask({ ...effectiveConfig, model: attemptModel, userModelId: fileUserModelId }, attemptModel, { kind: fileKind, prompt: text, clientTaskId: nanoid(), images: fileImages });
                    break;
                } catch (attemptError) {
                    lastFileError = attemptError instanceof Error ? attemptError.message : "文件任务创建失败";
                    if (attemptIndex === fileModels.length - 1 || isNonRetryableGenerationError(attemptError)) throw new Error(lastFileError);
                }
            }
            if (!task) throw new Error(lastFileError || "文件任务创建失败");
            patchFile({ task, resolvedModel: usedFileModel });
            let current = task;
            while (current.status === "queued" || current.status === "running") {
                await new Promise((resolve) => setTimeout(resolve, FILE_TASK_POLL_INTERVAL_MS));
                patchFile({ task: current, progress: current.elapsed_seconds });
                current = await pollEditableFileTask({ ...effectiveConfig, userModelId: fileUserModelId }, fileModel, current);
            }
            if (current.status === "error") throw new Error(current.error?.message || "文件生成失败");
            const url = current.result?.primary_url;
            if (!url) throw new Error("接口没有返回文件地址");
            const extension = fileKind === "psd" ? "psd" : fileKind === "svg" ? "svg" : "pptx";
            const fileName = `${(text.slice(0, 20) || "未命名").replace(/\s+/g, "-")}.${extension}`;
            const zipUrl = current.result?.zip_url;
            patchFile({ phase: "rendering", progress: 100, resultReceivedAt: Date.now() });
            patchFile({ status: "success", url, zipUrl, name: fileName });
            // 上游链接是一次性的：后台转存到站内存储，失败只记 storageError，不影响出文件。
            void (async () => {
                try {
                    const stored = await importEditableFileUrls(current.id, fileKind, url, zipUrl);
                    if (stored.primary?.storageKey) patchFile({ url: storageFileUrl(stored.primary.storageKey), storageKey: stored.primary.storageKey });
                    if (stored.zip?.storageKey) patchFile({ zipUrl: storageFileUrl(stored.zip.storageKey), zipStorageKey: stored.zip.storageKey });
                } catch (error) {
                    // 转存失败不影响出文件，站内地址缺失时下载仍走上游链接。
                    console.warn("[file-import]", error);
                }
            })();
        } catch (error) {
            patchFile({ status: "failed", error: error instanceof Error ? error.message : "文件生成失败" });
        } finally {
            activeMediaPolls.delete(`file:${fileId}`);
            itemAbortsRef.current.delete(`media:${fileId}`);
            setRunning(false);
        }
    };

    /** 音频模式：一次请求直接返回音频文件，按候选渠道重试，失败才报错。 */
    const generateAudio = async (text: string, retryId?: string) => {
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
        const audioUserModelId = isUserModelValue(audioModel) ? userModelIdOf(audioModel) : "";
        itemAbortsRef.current.set(`media:${audioId}`, controller);
        const patchAudio = (patch: Partial<LogMediaResult>) => patchAudioById(audioId, patch);
        if (retryId) patchAudio({ status: "pending", error: undefined, url: undefined });
        const format = effectiveConfig.audioFormat || "mp3";
        if (!retryId) {
            // 追加到已加载的媒体列表，并直接写回会话记录（后台跑完也能落库）。
            setMediaItems("audios", [
                ...audiosRef.current,
                {
                    id: audioId,
                    status: "pending",
                    taskCreatedAt: Date.now(),
                    meta: { model: findUserModel(userModelGroups, audioModel)?.name || audioModel, userModelId: audioUserModelId, quality: audioVoiceLabel(effectiveConfig.audioVoice), kind: format },
                },
            ]);
        }
        setRunning(true);
        try {
            const resolved = isUserModelValue(audioModel) ? (await resolveUserModelCandidates(audioUserModelId)).map((item) => item.modelId) : [];
            const attempts = resolved.length ? resolved : [audioModel];
            let lastError = "";
            for (const attemptModel of attempts) {
                if (controller.signal.aborted) break;
                try {
                    const outcome = await requestAudioGenerationWithCharge({ ...effectiveConfig, model: attemptModel, audioModel: attemptModel, userModelId: audioUserModelId }, text, { signal: controller.signal });
                    let stored;
                    try {
                        stored = await storeGeneratedAudio(outcome.result, format, text.slice(0, 80));
                    } catch (storageError) {
                            // 加速失败兜底源数据，生成结果仍可用，照常扣费。
                            const localUrl = typeof outcome.result === "string" ? outcome.result : URL.createObjectURL(outcome.result);
                            void settleGenerationCharge(outcome.chargeRequestId, "success");
                            patchAudio({ status: "success", url: localUrl, name: `${(text.slice(0, 20) || "音频").replace(/\s+/g, "-")}.${format}` });
                            message.warning("音频转存失败，已使用源地址，访问可能较慢");
                            lastError = "";
                            break;
                        }
                    void settleGenerationCharge(outcome.chargeRequestId, "success");
                    patchAudio({ status: "success", url: storageFileUrl(stored.storageKey), storageKey: stored.storageKey, name: `${(text.slice(0, 20) || "音频").replace(/\s+/g, "-")}.${format}` });
                    lastError = "";
                    break;
                } catch (error) {
                    if (controller.signal.aborted) break;
                    lastError = error instanceof Error ? error.message : "音频生成失败";
                }
            }
            if (controller.signal.aborted) {
                patchAudio({ status: "failed", error: "已取消生成" });
            } else if (lastError) {
                patchAudio({ status: "failed", error: lastError });
                message.error(lastError);
            }
        } catch (error) {
            patchAudio({ status: "failed", error: error instanceof Error ? error.message : "音频生成失败" });
        } finally {
            itemAbortsRef.current.delete(`media:${audioId}`);
            setRunning(false);
            abortRef.current = null;
        }
    };

    // 记录里没跑完的视频 / 文件任务：进页面时续上轮询，否则刷新后记录会永久停在「生成中」。
    const resumedMediaRef = useRef(new Set<string>());

    const resumeVideoTask = async (video: QuickVideoResult) => {
        const key = `video:${video.id}`;
        const task = video.task as Awaited<ReturnType<typeof createVideoGenerationTask>> | undefined;
        const resolvedModel = video.resolvedModel;
        if (!task || !resolvedModel || resumedMediaRef.current.has(key) || activeMediaPolls.has(key)) return;
        resumedMediaRef.current.add(key);
        activeMediaPolls.add(key);
        const resumeUserModelId = video.meta?.userModelId || (isUserModelValue(video.meta?.model) ? userModelIdOf(video.meta!.model!) : "");
        const config = buildVideoConfig({ ...effectiveConfig, model: resolvedModel, userModelId: resumeUserModelId, vquality: video.meta?.resolution || videoQualityValue }, resolvedModel);
        try {
            let state = await pollVideoGenerationTask(config, task, { deferChargeSettlement: true });
            while (state.status === "pending") {
                if (typeof state.progress === "number") patchVideoById(video.id, { progress: state.progress });
                await new Promise((resolve) => setTimeout(resolve, videoTaskPollInterval(task)));
                state = await pollVideoGenerationTask(config, task, { deferChargeSettlement: true });
            }
            if (state.status !== "completed") throw new Error(state.error || "视频任务未完成");
            const localStartedAt = Date.now();
            patchVideoById(video.id, { phase: "rendering", progress: 100, resultReceivedAt: localStartedAt });
            let stored: Awaited<ReturnType<typeof storeGeneratedVideo>> | null = null;
            let storageFailure = "";
            try {
                stored = await storeGeneratedVideo(state.result, video.meta?.model || "");
            } catch (storageError) {
                storageFailure = storageError instanceof Error ? storageError.message : "视频转存失败";
            }
            const localDurationMs = Math.max(0, Date.now() - localStartedAt);
            const playbackUrl = stored ? storageFileUrl(stored.storageKey) : state.result.blob ? URL.createObjectURL(state.result.blob) : state.result.url || "";
            if (!playbackUrl) {
                const messageText = storageFailure || "视频接口没有返回可播放的视频";
                void settleGenerationCharge(task.chargeRequestId || "", "failed", messageText);
                throw new Error(messageText);
            }
            if (!stored && !(await isMediaSourceUsable(state.result.blob ?? state.result.url, "video"))) {
                void settleGenerationCharge(task.chargeRequestId || "", "failed", "视频源数据不可用");
                throw new Error("视频源数据不可用");
            }
            if (storageFailure) message.warning("视频转存失败，已使用源地址，访问可能较慢");
            void settleGenerationCharge(task.chargeRequestId || "", "success");
            await settleVideoTaskCredits(task, "success", {
                result: stored
                    ? { upstreamResponse: state.result.responseResult ?? null, localResult: { storageKey: stored.storageKey, mimeType: stored.mimeType, width: stored.width, height: stored.height, bytes: stored.bytes, durationMs: localDurationMs } }
                    : { upstreamResponse: state.result.responseResult ?? null, localError: `视频转存失败：${storageFailure}` },
                upstreamDurationSeconds: Math.max(0, localStartedAt - task.createdAt) / 1000,
                localProcessingDurationSeconds: localDurationMs / 1000,
            });
            patchVideoById(video.id, { status: "success", url: playbackUrl, storageKey: stored?.storageKey, error: undefined });
        } catch (error) {
            const messageText = error instanceof Error ? error.message : "视频任务恢复失败";
            void settleGenerationCharge(task.chargeRequestId || "", "failed", messageText);
            await settleVideoTaskCredits(task, "failed", { errorMessage: messageText, upstreamDurationSeconds: Math.max(0, Date.now() - task.createdAt) / 1000 });
            patchVideoById(video.id, { status: "failed", error: messageText });
        } finally {
            activeMediaPolls.delete(key);
        }
    };

    const resumeFileTask = async (file: QuickFileResult) => {
        const key = `file:${file.id}`;
        const task = file.task as Awaited<ReturnType<typeof createEditableFileTask>> | undefined;
        const resolvedModel = file.resolvedModel;
        if (!task || !resolvedModel || resumedMediaRef.current.has(key) || activeMediaPolls.has(key)) return;
        resumedMediaRef.current.add(key);
        activeMediaPolls.add(key);
        try {
            const resumeUserModelId = file.meta?.userModelId || (isUserModelValue(file.meta?.model) ? userModelIdOf(file.meta!.model!) : "");
            let current = await pollEditableFileTask({ ...effectiveConfig, userModelId: resumeUserModelId }, resolvedModel, task);
            while (current.status === "queued" || current.status === "running") {
                await new Promise((resolve) => setTimeout(resolve, FILE_TASK_POLL_INTERVAL_MS));
                patchFileById(file.id, { task: current, progress: current.elapsed_seconds });
                current = await pollEditableFileTask({ ...effectiveConfig, userModelId: resumeUserModelId }, resolvedModel, current);
            }
            if (current.status === "error") throw new Error(current.error?.message || "文件生成失败");
            const url = current.result?.primary_url;
            if (!url) throw new Error("接口没有返回文件地址");
            const extension = task.kind === "psd" ? "psd" : task.kind === "svg" ? "svg" : "pptx";
            const zipUrl = current.result?.zip_url;
            patchFileById(file.id, { phase: "rendering", progress: 100, resultReceivedAt: Date.now() });
            patchFileById(file.id, { status: "success", url, zipUrl, name: file.name || `文件.${extension}`, error: undefined });
            const stored = await importEditableFileUrls(current.id, task.kind, url, zipUrl).catch(() => null);
            if (stored?.primary?.storageKey) patchFileById(file.id, { storageKey: stored.primary.storageKey, url: storageFileUrl(stored.primary.storageKey) });
            if (stored?.zip?.storageKey) patchFileById(file.id, { zipStorageKey: stored.zip.storageKey, zipUrl: storageFileUrl(stored.zip.storageKey) });
        } catch (error) {
            patchFileById(file.id, { status: "failed", error: error instanceof Error ? error.message : "文件任务恢复失败" });
        } finally {
            activeMediaPolls.delete(key);
        }
    };

    useEffect(() => {
        if (!activeLogId || !configLoaded) return;
        videos.filter((video) => video.status === "pending" && video.task).forEach((video) => void resumeVideoTask(video));
        files.filter((file) => file.status === "pending" && file.task).forEach((file) => void resumeFileTask(file));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [activeLogId, configLoaded, videos, files]);

    /** 取消单条视频/文件/音频任务（主动取消不退款）。 */
    const cancelMediaItem = (id: string) => {
        const key = `media:${id}`;
        const signal = itemAbortsRef.current.get(key)?.signal;
        if (signal) consumePendingGenerationCharges("用户取消生成", signal);
        cancelItems([key]);
    };

    /** 刷新单条视频/文件任务状态（续一次轮询）。 */
    const refreshMediaItem = (id: string) => {
        const video = videos.find((item) => item.id === id);
        if (video?.task) {
            resumedMediaRef.current.delete(`video:${id}`);
            void resumeVideoTask(video);
            return;
        }
        const file = files.find((item) => item.id === id);
        if (file?.task) {
            resumedMediaRef.current.delete(`file:${id}`);
            void resumeFileTask(file);
        }
    };
    const stop = () => {
        explicitStopRef.current = true;
        // 主动停止不退款；只把当前会话在途的扣点标记为已消费。
        const signals = [abortRef.current?.signal, ...Array.from(itemAbortsRef.current.values(), (controller) => controller.signal)].filter((signal): signal is AbortSignal => Boolean(signal));
        consumePendingGenerationCharges("用户取消生成", signals);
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

    const addReferenceFiles = async (files: File[]) => {
        // 视频模式接受视频/音频参考；图片参考三种模式都收。
        for (const file of files) {
            if (mode === "video" && file.type.startsWith("video/")) {
                try {
                    const stored = await uploadMediaFile(file, "video", { title: file.name });
                    setVideoRefs((value) => [...value, { id: nanoid(), name: file.name, type: file.type, url: stored.url, storageKey: stored.storageKey, bytes: stored.bytes }]);
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "参考视频上传失败");
                }
            } else if (mode === "video" && file.type.startsWith("audio/")) {
                try {
                    const stored = await uploadMediaFile(file, "audio", { title: file.name });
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
                const dataUrl = await new Promise<string>((resolve, reject) => {
                    const reader = new FileReader();
                    reader.onload = () => resolve(String(reader.result));
                    reader.onerror = () => reject(new Error("读取文件失败"));
                    reader.readAsDataURL(file);
                });
                const stored = await uploadImage(dataUrl, { title: file.name });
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
                                                    <span>正在生成音频…</span>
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
                                fallbackMeta={{ model: activeLog?.model, quality: activeLog?.config.quality, resolution: activeLog?.config.resolution, size: activeLog?.config.size }}
                                onSave={saveToAssets}
                                onReference={reuseAsReference}
                                onDownload={(image, index) => saveAs(image.dataUrl, `quick-${index + 1}.png`)}
                                onRetry={(item) => activeLogId && void retryImageItem(activeLogId, item.id)}
                                onCancel={(item) => activeLogId && cancelImageItem(activeLogId, item.id)}
                                onRefresh={(item) => activeLogId && void refreshImageItem(activeLogId, item.id)}
                                onSplit={(item) => setSplitItem(item)}
                                onMaskEdit={(item) => setMaskItem(item)}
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
                        {references.length || videoRefs.length || audioRefs.length ? (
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
                                        {isMidjourneyImage ? <MidjourneyParamsButton prompt={prompt} onChange={setPrompt} /> : null}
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
                                    {estimatedCost > 0 ? (
                                        <Tooltip title={`预计消耗 ${estimatedCost} 点（${estimatedCostDetail}）`}>
                                            <span data-testid="estimated-cost" className="hidden shrink-0 rounded-full bg-subtle px-2 py-1 text-xs text-fg-muted min-[1024px]:inline">
                                                ≈ {estimatedCost} 点
                                            </span>
                                        </Tooltip>
                                    ) : null}
                                    <button
                                        type="button"
                                        onClick={submit}
                                        className="flex size-8 items-center justify-center rounded-full bg-accent-solid transition hover:opacity-90 disabled:opacity-40"
                                        aria-label="生成"
                                    >
                                        <ArrowUp className="size-4 text-accent-solid-fg" />
                                    </button>
                                </div>
                            </div>
                        </div>
                        <div className="mt-1.5 px-1 text-xs text-fg-faint">Enter 生成 · Shift + Enter 换行 · 可直接拖入或粘贴图片作参考</div>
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

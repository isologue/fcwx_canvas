import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent as ReactChangeEvent, DragEvent as ReactDragEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { Check, ChevronRight, Group, Video, X } from "lucide-react";
import { saveAs } from "file-saver";

import { resolveGenerationModels } from "@/hooks/use-user-model-picker";
import { requestImageJob, requestImageQuestion, requestMidjourneyActionJob } from "@/services/api/image";
import { fetchCanvasProject, flushCanvasProjectSaves, queueCanvasProjectSave } from "@/services/api/canvas-projects";
import { requestAudioJob } from "@/services/api/audio";
import { requestVideoJob } from "@/services/api/video";
import { cancelGenerationJob, generationJobFailure, generationJobItemUrl, generationJobItems, generationJobMidjourney, getGenerationJobBySubmitId, isGenerationUnfinishedError, isJobFinished, isSubmissionUncertain, pollGenerationBySubmitId, readGenerationJob, type GenerationJobItem, type GenerationJobView } from "@/services/api/generation-jobs";
import { defaultConfig, type AiConfig, useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { useSharedConfigGate } from "@/hooks/use-shared-config-gate";
import { createVideoThumbnail, resolveImageUrl, uploadImage, type UploadedImage } from "@/services/image-storage";
import { uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { storageFileUrl } from "@/services/storage-url";
import { registerGeneratedTextResource } from "@/services/api/resources";
import { nanoid } from "nanoid";
import { getDataUrlByteSize, readImageMeta } from "@/lib/image-utils";
import { referenceImageFileError, referenceImagesError } from "@/lib/reference-image-limits";
import { isNonRetryableGenerationError } from "@/lib/generation-retry";
import { createSubmitId } from "@/lib/generation-submit";
import { midjourneyActionRetry } from "@/lib/midjourney-actions";
import { resolveCanvasImagePlan } from "@/lib/canvas/canvas-generation-plan";
import { canvasThemes, type CanvasBackgroundMode } from "@/lib/canvas-theme";
import { useAssetStore } from "@/stores/use-asset-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { isUserModelValue, resolveUserModelCandidates, userModelIdOf } from "@/stores/use-user-model-store";
import { useUserStore } from "@/stores/use-user-store";
import { cropDataUrl, splitDataUrl, upscaleDataUrl } from "@/lib/canvas/canvas-image-data";
import { fitNodeSize, nodeSizeFromRatio } from "@/lib/canvas/canvas-node-size";
import { focusViewportForNode } from "@/lib/canvas/canvas-node-geometry";
import { getGroupResourceNodes, isCanvasReferenceNode } from "@/lib/canvas/canvas-resource-references";
import { captureVideoFrame, type VideoFramePosition } from "@/lib/canvas/canvas-video-frame";
import { useTranslation } from "react-i18next";
import { createCanvasGroupAssetData, getCanvasGroupAssetCover, instantiateCanvasGroupAsset } from "@/lib/canvas/canvas-group-asset";
import { App, Button, Input, Modal } from "antd";
import { NODE_DEFAULT_SIZE, getNodeSpec } from "@/constant/canvas";
import { ActiveConnectionPath, ConnectionPath } from "@/components/canvas/canvas-connections";
import { connectionCurve, connectionIntersectsRect } from "@/lib/canvas/canvas-connection-selection";
import { CanvasConfigComposer } from "@/components/canvas/canvas-config-composer";
import { CanvasConfigNodePanel } from "@/components/canvas/canvas-config-node-panel";
import { CanvasNodeContextMenu } from "@/components/canvas/canvas-context-menu";
import { CanvasNodeAngleDialog, type CanvasImageAngleParams } from "@/components/canvas/canvas-node-angle-dialog";
import { CanvasNodeCropDialog, type CanvasImageCropRect } from "@/components/canvas/canvas-node-crop-dialog";
import { CanvasNodeMaskEditDialog, type CanvasImageMaskEditPayload } from "@/components/canvas/canvas-node-mask-edit-dialog";
import { CanvasNodeSplitDialog, type CanvasImageSplitParams } from "@/components/canvas/canvas-node-split-dialog";
import { CanvasNodeUpscaleDialog, type CanvasImageUpscaleParams } from "@/components/canvas/canvas-node-upscale-dialog";
import { buildNodeGenerationContext, buildNodeGenerationInputs, buildNodeResponseMessages, hydrateNodeGenerationContext, type NodeGenerationInput } from "@/components/canvas/canvas-node-generation";
import { CanvasNodeHoverToolbar, CanvasNodeInfoModal } from "@/components/canvas/canvas-node-hover-toolbar";
import { InfiniteCanvas } from "@/components/canvas/infinite-canvas";
import { Minimap } from "@/components/canvas/canvas-mini-map";
import { CanvasNode } from "@/components/canvas/canvas-node";
import { CanvasNodePromptPanel, type CanvasNodeGenerationMode } from "@/components/canvas/canvas-node-prompt-panel";
import { CanvasToolbar } from "@/components/canvas/canvas-toolbar";
import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { CanvasSidePanel } from "@/components/canvas/canvas-side-panel";
import { useCanvasSidePanelStore } from "@/stores/use-canvas-side-panel-store";
import { CanvasZoomControls } from "@/components/canvas/canvas-zoom-controls";
import { useAgentStore } from "@/stores/use-agent-store";
import { useCanvasStore } from "@/stores/canvas/use-canvas-store";
import { useAgentBridge } from "@/views/canvas/hooks/use-agent-bridge";
import { usePluginHost } from "@/views/canvas/hooks/use-plugin-host";
import { buildNodeMentionReferences, type CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { exportCanvasNodes, exportCanvasProjects } from "@/lib/canvas/canvas-export";
import { takeBufferedPasteFiles } from "@/lib/canvas/canvas-paste-buffer";
import { applyNodeConfigPatch, audioMetadata, buildAudioGenerationMetadata, buildImageGenerationMetadata, createCanvasNode, imageMetadata, videoMetadata } from "@/lib/canvas/canvas-node-factory";
import { findContainingGroupId, findGroupDropTarget, getConnectionTargetAnchor, isHiddenBatchChild, isHiddenBatchConnectionEndpoint, nodeBounds, normalizeConnection, snapNodesIntoGroup } from "@/lib/canvas/canvas-node-geometry";
import {
    audioExtension,
    buildAngleLabel,
    buildAnglePrompt,
    buildGenerationConfig,
    findRetrySourceNode,
    generationReferenceUrls,
    getGenerationCount,
    getInputSummary,
    hydrateAssistantImages,
    hydrateCanvasImages,
    imageExtension,
    isAudioFile,
    isGenerationCanceled,
    resetInterruptedGeneration,
    resolveMetadataReferences,
    sourceNodeReferenceImages,
} from "@/lib/canvas/canvas-generation-helpers";
import { getNodeDefinition, isBuiltinNodeType as isBuiltinType, useNodeRegistryVersion } from "@/lib/canvas/node-registry";
import { registerBuiltinNodes } from "@/components/canvas/nodes/builtin-nodes";
import { CanvasPluginManagerModal } from "@/components/canvas/canvas-plugin-manager-modal";
import { CanvasRefreshShell } from "@/components/canvas/canvas-refresh-shell";
import { CanvasTopBar } from "@/components/canvas/canvas-top-bar";
import { ConnectionCreateMenu, NodeCreateMenu, type PendingConnectionCreate } from "@/components/canvas/canvas-create-menus";
import {
    CanvasNodeType,
    type CanvasAssistantImage,
    type CanvasGenerationTaskMetadata,
    type CanvasAssistantSession,
    type CanvasConnection,
    type CanvasNodeData,
    type CanvasNodeMetadata,
    type CanvasNodeTypeId,
    type ConnectionHandle,
    type ContextMenuState,
    type Position,
    type SelectionBox,
    type ViewportTransform,
} from "@/types/canvas";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";

// 内置节点注册到统一注册表(模块加载时执行一次)
registerBuiltinNodes();

type BackgroundCanvasTaskOutcome =
    | { kind: "video"; video: UploadedFile }
    | { kind: "image"; image: UploadedImage }
    | { kind: "audio"; audio: UploadedFile }
    | { kind: "error"; error: string }
    | { kind: "cancelled" }
    | { kind: "paused" };

type CanvasTaskOwner = { nodeId: string; task: CanvasGenerationTaskMetadata; operationId?: string };
type CanvasOperationHandoff = { owner?: CanvasTaskOwner; outcome?: BackgroundCanvasTaskOutcome; cancellationPending: boolean; requestStarted?: boolean; rejected?: string; submission?: AbortController };
const backgroundCanvasTaskKeys = new Set<string>();
const backgroundCanvasTaskKey = (projectId: string, { nodeId, task, operationId }: CanvasTaskOwner) => `${projectId}:${nodeId}:${task.id}:${operationId || ""}`;
const canvasOperationHandoffs = new Map<string, CanvasOperationHandoff>();
const canvasOperationKey = (projectId: string, nodeId: string, operationId: string) => `${projectId}:${nodeId}:${operationId}`;

function notifyCanvasHandoff(projectId: string, nodeId: string, operationId?: string) {
    window.dispatchEvent(new CustomEvent("fcwx:canvas-task-handoff", { detail: { projectId, nodeId, operationId } }));
}

function ownsCanvasTask(node: CanvasNodeData | undefined, owner: CanvasTaskOwner) {
    return node?.id === owner.nodeId && node.metadata?.generationOperationId === owner.operationId && node.metadata?.generationTask?.id === owner.task.id;
}

// 只有登记回执能将提交中节点绑定到 jobId；进度和终态都不能凭操作版本直接写入。
function bindCanvasTask(node: CanvasNodeData, owner: CanvasTaskOwner, cancelling: boolean) {
    const md = node.metadata;
    if (node.id !== owner.nodeId || !md || md.generationOperationId !== owner.operationId) return node;
    if (md.generationTask ? md.generationTask.id !== owner.task.id : !md.generationSubmissionPending) return node;
    const task: CanvasGenerationTaskMetadata = { ...owner.task, phase: cancelling ? "cancelling" : "waiting" };
    return { ...node, metadata: { ...md, status: cancelling ? NODE_STATUS_IDLE : NODE_STATUS_LOADING, generationTask: task, generationSubmissionPending: false, generationCancellationPending: cancelling, errorDetails: undefined } };
}

type CanvasClipboard = {
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
};

type ConnectionDropTarget = {
    nodeId: string | null;
    isNearNode: boolean;
};

type CanvasHistoryEntry = Pick<CanvasClipboard, "nodes" | "connections"> & {
    chatSessions: CanvasAssistantSession[];
    activeChatId: string | null;
    backgroundMode: CanvasBackgroundMode;
    showImageInfo: boolean;
};

type CanvasSelectionMode = "group" | "batch-download" | "batch-replace" | null;

type CanvasGenerationRequest = {
    targetNodeId: string;
    originNodeId: string;
    runningNodeId: string;
    controller: AbortController;
    operationId?: string;
    owner?: CanvasTaskOwner;
};

const VIDEO_NODE_MAX_WIDTH = 420;
const VIDEO_NODE_MAX_HEIGHT = 420;
// 稳定的空引用数组:避免每次渲染 `... || []` 产生新数组引用而击穿 CanvasNode 的 React.memo
const EMPTY_REFERENCES: CanvasResourceReference[] = [];
const CONNECTION_HANDLE_HIT_RADIUS = 40;
const CONNECTION_NODE_HIT_PADDING = 32;
const NODE_STATUS_IDLE = "idle" as const;
const NODE_STATUS_LOADING = "loading" as const;
const NODE_STATUS_SUCCESS = "success" as const;
const NODE_STATUS_ERROR = "error" as const;
function normalizeGroupName(value: string) {
    return value.trim().toLocaleLowerCase();
}

const IMAGE_PROMPT_REVERSE_PRESET = `请根据参考图片反推一段适合用于 AI 生图的提示词。

要求：
1. 只输出提示词正文，不要解释。
2. 覆盖主体、构图、风格、光线、色彩、材质、镜头和氛围。
3. 尽量写成可直接用于生图模型的完整提示词。`;

// 后端生成任务的结果已经是本站资源：按任务产物直接组装节点需要的媒体信息。
function mediaFromJobItem(kind: "image" | "video" | "audio", item: GenerationJobItem, fallback: { width: number; height: number }): UploadedImage | UploadedFile {
    const url = generationJobItemUrl(item);
    if (kind === "image") return { url, storageKey: item.storageKey, width: item.width || fallback.width, height: item.height || fallback.height, bytes: item.bytes, mimeType: item.mimeType || "image/png" };
    if (kind === "audio") return { url, storageKey: item.storageKey, bytes: item.bytes, mimeType: item.mimeType || "audio/mpeg" };
    return { url, storageKey: item.storageKey, bytes: item.bytes, mimeType: item.mimeType || "video/mp4", width: item.width, height: item.height };
}

export default function CanvasPage() {
    const [mounted, setMounted] = useState(false);

    useEffect(() => {
        setMounted(true);
    }, []);

    if (!mounted) return <CanvasRefreshShell />;

    return <InfiniteCanvasPage />;
}

function measureFocusFrame(container: HTMLDivElement | null, nodeId: string) {
    if (!container) return {};
    const nodeRect = container.querySelector<HTMLElement>(`[data-node-id="${nodeId}"]`)?.getBoundingClientRect();
    const panelRect = container.querySelector<HTMLElement>(`[data-node-id="${nodeId}"] [data-canvas-node-panel]`)?.getBoundingClientRect();
    const toolbarRect = document.querySelector<HTMLElement>(`[data-node-toolbar="${nodeId}"]`)?.getBoundingClientRect();
    const dockRect = document.querySelector<HTMLElement>("[data-canvas-bottom-toolbar]")?.getBoundingClientRect();
    const below = nodeRect && panelRect ? panelRect.bottom - nodeRect.bottom : 0;
    const above = nodeRect && toolbarRect ? nodeRect.top - toolbarRect.top : 0;
    return { above, below, bottomInset: dockRect && below > 0 ? Math.max(0, container.getBoundingClientRect().bottom - dockRect.top) : 0 };
}

function InfiniteCanvasPage() {
    const { message, modal } = App.useApp();
    // 画布内节点侧栏的展开状态，收起时在左边缘显示一个 hover 把手。
    const sidePanelOpen = useCanvasSidePanelStore((state) => state.panelOpen);
    const openSidePanel = useCanvasSidePanelStore((state) => state.openPanel);
    // 订阅节点注册表版本,插件动态注册/卸载后驱动画布重渲染
    const nodeRegistryVersion = useNodeRegistryVersion((state) => state.version);
    const params = useParams<{ id: string }>();
    const router = useRouter();
    const searchParams = useSearchParams();
    const projectId = params.id || "";
    const localAgentConnected = useAgentStore((state) => state.connected);
    const localAgentActivity = useAgentStore((state) => state.activity);
    const localAgentEnabled = useAgentStore((state) => state.enabled);
    const agentPanelOpen = useAgentStore((state) => state.panelOpen);
    const toggleAgentPanel = useAgentStore((state) => state.togglePanel);
    const openAgentPanel = useAgentStore((state) => state.openPanel);
    const containerRef = useRef<HTMLDivElement>(null);
    const imageInputRef = useRef<HTMLInputElement>(null);
    const uploadTargetRef = useRef<{ nodeId?: string; position?: Position } | null>(null);
    const clipboardRef = useRef<CanvasClipboard | null>(null);
    const historyRef = useRef<{ past: CanvasHistoryEntry[]; future: CanvasHistoryEntry[] }>({ past: [], future: [] });
    const lastHistoryRef = useRef<CanvasHistoryEntry | null>(null);
    const historyCommitTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
    const projectCreatedAtRef = useRef("");
    const skipNextSaveRef = useRef(true);
    const applyingHistoryRef = useRef(false);
    const historyPausedRef = useRef(false);
    const didInitialCenterRef = useRef(false);
    const rafRef = useRef<number | null>(null);
    const nodeDraggingRef = useRef(false);
    const dragRef = useRef<{
        isDraggingNode: boolean;
        hasMoved: boolean;
        startX: number;
        startY: number;
        initialSelectedNodes: { id: string; x: number; y: number }[];
    }>({
        isDraggingNode: false,
        hasMoved: false,
        startX: 0,
        startY: 0,
        initialSelectedNodes: [],
    });

    const config = useConfigStore((state) => state.config);
    const effectiveConfig = useEffectiveConfig();
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useSharedConfigGate();
    const addAsset = useAssetStore((state) => state.addAsset);
    const cleanupAssetImages = useAssetStore((state) => state.cleanupImages);
    const createProject = useCanvasStore((state) => state.createProject);
    const renameProject = useCanvasStore((state) => state.renameProject);
    const deleteProjects = useCanvasStore((state) => state.deleteProjects);
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const [nodes, setNodes] = useState<CanvasNodeData[]>([]);
    const [connections, setConnections] = useState<CanvasConnection[]>([]);
    const [chatSessions, setChatSessions] = useState<CanvasAssistantSession[]>([]);
    const [activeChatId, setActiveChatId] = useState<string | null>(null);
    const [viewport, setViewport] = useState<ViewportTransform>({ x: 0, y: 0, k: 1 });
    const [size, setSize] = useState({ width: 1200, height: 720 });
    const [selectedNodeIds, setSelectedNodeIds] = useState<Set<string>>(new Set());
    const [selectedConnectionIds, setSelectedConnectionIds] = useState<Set<string>>(new Set());
    const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);
    const [connectingParams, setConnectingParams] = useState<ConnectionHandle | null>(null);
    const [connectionTargetNodeId, setConnectionTargetNodeId] = useState<string | null>(null);
    const [pendingConnectionCreate, setPendingConnectionCreate] = useState<PendingConnectionCreate | null>(null);
    const [mouseWorld, setMouseWorld] = useState<Position>({ x: 0, y: 0 });
    const [selectionBox, setSelectionBox] = useState<SelectionBox | null>(null);
    const [contextMenu, setContextMenu] = useState<ContextMenuState | null>(null);
    const [nodeCreatePosition, setNodeCreatePosition] = useState<Position | null>(null);
    const [runningNodeId, setRunningNodeId] = useState<string | null>(null);
    const [isMiniMapOpen, setIsMiniMapOpen] = useState(false);
    const [backgroundMode, setBackgroundMode] = useState<CanvasBackgroundMode>("lines");
    const [showImageInfo, setShowImageInfo] = useState(false);
    const [canvasTool, setCanvasTool] = useState<"select" | "pan">("select");
    const [clearConfirmOpen, setClearConfirmOpen] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const { t } = useTranslation();
    const [referencePickerNodeId, setReferencePickerNodeId] = useState<string | null>(null);
    const [hoverPreviewNodeId, setHoverPreviewNodeId] = useState<string | null>(null);
    const [projectLoaded, setProjectLoaded] = useState(false);
    const [projectTitle, setProjectTitle] = useState("未命名画布");
    const [toolbarNodeId, setToolbarNodeId] = useState<string | null>(null);
    const [nodeImageSettingsOpen, setNodeImageSettingsOpen] = useState(false);
    const [dialogNodeId, setDialogNodeId] = useState<string | null>(null);
    const [editingNodeId, setEditingNodeId] = useState<string | null>(null);
    const [editRequestNonce, setEditRequestNonce] = useState(0);
    const [infoNodeId, setInfoNodeId] = useState<string | null>(null);
    const [pluginManagerOpen, setPluginManagerOpen] = useState(false);
    const [cropNodeId, setCropNodeId] = useState<string | null>(null);
    const [maskEditNodeId, setMaskEditNodeId] = useState<string | null>(null);
    const [splitNodeId, setSplitNodeId] = useState<string | null>(null);
    const [upscaleNodeId, setUpscaleNodeId] = useState<string | null>(null);
    const [superResolveNodeId, setSuperResolveNodeId] = useState<string | null>(null);
    const [angleNodeId, setAngleNodeId] = useState<string | null>(null);
    const [previewNodeId, setPreviewNodeId] = useState<string | null>(null);
    const [titleEditing, setTitleEditing] = useState(false);
    const [titleDraft, setTitleDraft] = useState("");
    const [historyState, setHistoryState] = useState({ canUndo: false, canRedo: false });
    const [collapsingBatchIds, setCollapsingBatchIds] = useState<Set<string>>(new Set());
    const [openingBatchIds, setOpeningBatchIds] = useState<Set<string>>(new Set());
    const [isNodeDragging, setIsNodeDragging] = useState(false);
    const [isNodeResizing, setIsNodeResizing] = useState(false);
    const [dropTargetGroupId, setDropTargetGroupId] = useState<string | null>(null);
    const [isGrouping, setIsGrouping] = useState(false);
    const [batchDownloadMode, setBatchDownloadMode] = useState(false);
    const [batchReplaceMode, setBatchReplaceMode] = useState(false);
    const [batchDownloadOpen, setBatchDownloadOpen] = useState(false);
    const [batchDownloadName, setBatchDownloadName] = useState("");
    const [batchDownloading, setBatchDownloading] = useState(false);
    const selectionMode: CanvasSelectionMode = isGrouping ? "group" : batchDownloadMode ? "batch-download" : batchReplaceMode ? "batch-replace" : null;
    const replaceableSelectedCount = useMemo(() => Array.from(selectedNodeIds).filter((id) => nodes.find((node) => node.id === id)?.type === CanvasNodeType.Image).length, [nodes, selectedNodeIds]);

    const nodesRef = useRef(nodes);
    const connectionsRef = useRef(connections);
    const selectedNodeIdsRef = useRef(selectedNodeIds);
    const selectedConnectionIdsRef = useRef(selectedConnectionIds);
    const viewportRef = useRef(viewport);
    const focusAnimRef = useRef<number | null>(null);
    const generateNodeRef = useRef<((nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => Promise<void>) | null>(null);
    const connectingParamsRef = useRef(connectingParams);
    const connectionTargetNodeIdRef = useRef(connectionTargetNodeId);
    const selectionBoxRef = useRef(selectionBox);
    const isGroupingRef = useRef(false);
    const pendingConnectionCreateRef = useRef(pendingConnectionCreate);
    const generationRequestsRef = useRef(new Map<string, CanvasGenerationRequest>());
    const canvasUnmountedRef = useRef(false);
    const canvasTaskTimersRef = useRef(new Map<string, number>());
    const activeCanvasTaskIdsRef = useRef(new Set<string>());
    // 当前实例正在 await 的 jobId：这些任务的完成由等待方处理，轮询只做兜底展示。
    const awaitedCanvasJobIdsRef = useRef(new Set<string>());
    // 音频没有节点任务态，单独记录 jobId 供停止生成时使用。
    const runningCanvasJobIdsRef = useRef(new Map<string, string>());
    // MJ 动作提交锁：候选解析与建任务都是异步的，必须在第一个 await 前按节点占锁，避免连点创建两条任务。
    const mjActionLocksRef = useRef(new Set<string>());
    // 查询失败按任务与操作版本累计，达到上限只暂停续查。
    const canvasPollErrorsRef = useRef(new Map<string, number>());
    const resumedCanvasTaskIdsRef = useRef(new Set<string>());
    const pollCanvasTaskRef = useRef<(nodeId: string, manual?: boolean) => Promise<void>>(async () => undefined);
    // 失败节点「重试」走原 MJ 动作：handleRetryNode 在 handleMjAction 之前定义，用 ref 转发。
    const mjActionRetryRef = useRef<((node: CanvasNodeData, button: { customId: string; label: string }) => Promise<void>) | null>(null);

    const createHistoryEntry = useCallback(
        (): CanvasHistoryEntry => ({
            nodes: nodesRef.current,
            connections: connectionsRef.current,
            chatSessions,
            activeChatId,
            backgroundMode,
            showImageInfo,
        }),
        [activeChatId, backgroundMode, chatSessions, showImageInfo],
    );

    const cleanupCanvasFiles = useCallback(
        (extra?: unknown) => {
            window.setTimeout(async () => {
                await flushCanvasProjectSaves(projectId);
                cleanupAssetImages({ extra, history: historyRef.current, lastHistory: lastHistoryRef.current });
            }, 450);
        },
        [cleanupAssetImages, projectId],
    );

    // 新节点和连线可能仍在 React 队列中，等项目保存 effect 取得同一次提交的完整快照。
    const pendingIntentSaves = useRef(new Map<string, (saved: boolean) => void>());
    const persistCanvasTaskIntent = useCallback(async (nodeId: string, operationId: string) => {
        const key = canvasOperationKey(projectId, nodeId, operationId);
        let resolveSaved!: (saved: boolean) => void;
        const queued = new Promise<boolean>((resolve) => { resolveSaved = resolve; pendingIntentSaves.current.set(key, resolve); });
        setNodes((prev) => prev.map((node) => node.id === nodeId && node.metadata?.generationOperationId === operationId
            ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_LOADING, generationTask: undefined, generationSubmissionPending: true, generationCancellationPending: false } }
            : node));
        try {
            if (!await queued) throw new Error("生成已取消");
            await flushCanvasProjectSaves(projectId);
        } catch (error) {
            if (pendingIntentSaves.current.get(key) === resolveSaved) pendingIntentSaves.current.delete(key);
            throw error;
        }
    }, [projectId]);

    const startGenerationRequest = useCallback((targetNodeId: string, originNodeId: string, runningId = originNodeId, controller = new AbortController()) => {
        const previous = generationRequestsRef.current.get(targetNodeId);
        if (previous?.controller !== controller) previous?.controller.abort();
        generationRequestsRef.current.set(targetNodeId, { targetNodeId, originNodeId, runningNodeId: runningId, controller });
        return controller;
    }, []);

    const finishGenerationRequest = useCallback((targetNodeId: string, controller: AbortController) => {
        const request = generationRequestsRef.current.get(targetNodeId);
        if (request?.controller === controller) generationRequestsRef.current.delete(targetNodeId);
    }, []);

    const clearCanvasTaskTimer = useCallback((nodeId: string) => {
        const timer = canvasTaskTimersRef.current.get(nodeId);
        if (timer !== undefined) window.clearTimeout(timer);
        canvasTaskTimersRef.current.delete(nodeId);
    }, []);

    const scheduleCanvasTaskPoll = useCallback(
        (nodeId: string, owner: CanvasTaskOwner, delay?: number) => {
            clearCanvasTaskTimer(nodeId);
            // 后端任务自带进度，4 秒查一次足够；手动刷新会立即再查。
            const pollDelay = delay ?? 4000;
            canvasTaskTimersRef.current.set(
                nodeId,
                window.setTimeout(() => {
                    canvasTaskTimersRef.current.delete(nodeId);
                    if (!ownsCanvasTask(nodesRef.current.find((item) => item.id === nodeId), owner)) {
                        const key = backgroundCanvasTaskKey(projectId, owner);
                        backgroundCanvasTaskKeys.delete(key);
                        canvasPollErrorsRef.current.delete(key);
                        return;
                    }
                    void pollCanvasTaskRef.current(nodeId);
                }, pollDelay),
            );
        },
        [clearCanvasTaskTimer, projectId],
    );

    // 旧实例卸载后由新实例接管结果。所有写回都在 React 实际应用更新时再核对一次归属。
    const applyCanvasOutcome = useCallback((owner: CanvasTaskOwner, outcome: BackgroundCanvasTaskOutcome) => {
        const { nodeId, task, operationId } = owner;
        const waitingDurationMs = Math.max(0, (task.resultReceivedAt ?? Date.now()) - task.createdAt);
        setNodes((prev) => {
            const target = prev.find((node) => node.id === nodeId);
            if (!target || !ownsCanvasTask(target, owner)) return prev;
            const batchRootId = target.metadata?.batchRootId;
            return prev.map((node) => {
                const batchCover = node.id === batchRootId && node.metadata?.generationOperationId === operationId && !node.metadata?.primaryImageId && !node.metadata?.generationTask;
                if (node.id !== nodeId && !(batchCover && outcome.kind === "image")) return node;
                // 取消确认中的节点原本是 idle；暂停后也要显示「刷新结果」，保留取消上下文直到确认终态。
                if (outcome.kind === "paused") return { ...node, metadata: { ...node.metadata, status: NODE_STATUS_LOADING, generationTask: { ...task, phase: "paused" as const } } };
                if (outcome.kind === "cancelled") return { ...node, metadata: { ...node.metadata, status: NODE_STATUS_IDLE, generationTask: undefined, generationSubmissionPending: false, generationCancellationPending: false, errorDetails: undefined } };
                if (outcome.kind === "error") return { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, generationTask: undefined, generationSubmissionPending: false, generationCancellationPending: false, waitingDurationMs, errorDetails: outcome.error } };
                const metadata = { ...node.metadata, waitingDurationMs, renderDurationMs: 0, errorDetails: undefined };
                if (outcome.kind === "video") {
                    const video = outcome.video;
                    const size = fitNodeSize(video.width || node.width, video.height || node.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                    const position = { x: node.position.x + (node.width - size.width) / 2, y: node.position.y + (node.height - size.height) / 2 };
                    return { ...node, ...size, position, metadata: { ...metadata, ...videoMetadata(video) } };
                }
                if (outcome.kind === "audio") {
                    return { ...node, metadata: { ...metadata, ...audioMetadata(outcome.audio) } };
                }
                const image = outcome.image;
                const center = batchCover || Boolean(batchRootId) || node.metadata?.primaryImageId === nodeId;
                const bounds = center ? NODE_DEFAULT_SIZE[CanvasNodeType.Image] : node;
                const size = fitNodeSize(image.width, image.height, bounds.width, bounds.height);
                const position = center ? { x: node.position.x + (node.width - size.width) / 2, y: node.position.y + (node.height - size.height) / 2 } : node.position;
                return { ...node, ...size, position, metadata: { ...metadata, ...imageMetadata(image), ...(batchCover ? { primaryImageId: nodeId } : {}) } };
            });
        });
    }, []);

    const finishCanvasTask = useCallback((owner: CanvasTaskOwner, outcome: BackgroundCanvasTaskOutcome) => {
        const key = backgroundCanvasTaskKey(projectId, owner);
        backgroundCanvasTaskKeys.delete(key);
        canvasPollErrorsRef.current.delete(key);
        const operationKey = canvasOperationKey(projectId, owner.nodeId, owner.operationId || "");
        if (!canvasUnmountedRef.current) {
            applyCanvasOutcome(owner, outcome);
            canvasOperationHandoffs.delete(operationKey);
            if (outcome.kind === "paused") message.warning("暂时无法查询任务状态，稍后刷新");
            return;
        }
        canvasOperationHandoffs.set(operationKey, { owner, outcome, cancellationPending: false });
        notifyCanvasHandoff(projectId, owner.nodeId, owner.operationId);
    }, [applyCanvasOutcome, message, projectId]);

    const reconcileCanvasTaskHandoff = useCallback((nodeId: string, operationId: string, entering = false) => {
        const operationKey = canvasOperationKey(projectId, nodeId, operationId);
        const handoff = canvasOperationHandoffs.get(operationKey);
        const md = nodesRef.current.find((item) => item.id === nodeId)?.metadata;
        if (!handoff) return;
        const { owner, outcome, cancellationPending, rejected } = handoff;
        if (md?.generationOperationId !== operationId || (md.generationTask ? md.generationTask.id !== owner?.task.id : !md.generationSubmissionPending)) {
            if (outcome || rejected) canvasOperationHandoffs.delete(operationKey);
            return;
        }
        if (rejected) {
            canvasOperationHandoffs.delete(operationKey);
            setNodes((prev) => prev.map((item) => item.id === nodeId && item.metadata?.generationOperationId === operationId && item.metadata.generationSubmissionPending && !item.metadata.generationTask
                ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, generationSubmissionPending: false, generationCancellationPending: false, errorDetails: rejected } } : item));
            return;
        }
        if (!owner) return;
        setNodes((prev) => prev.map((item) => bindCanvasTask(item, owner, cancellationPending)));
        if (outcome) {
            canvasOperationHandoffs.delete(operationKey);
            return applyCanvasOutcome(owner, outcome);
        }
        if (!backgroundCanvasTaskKeys.has(backgroundCanvasTaskKey(projectId, owner))) scheduleCanvasTaskPoll(nodeId, owner);
    }, [applyCanvasOutcome, projectId, scheduleCanvasTaskPoll]);

    const updateCanvasJobProgress = useCallback((owner: CanvasTaskOwner, job: GenerationJobView) => {
        if (job.id !== owner.task.id) return;
        const now = Date.now();
        setNodes((prev) => prev.map((node) => ownsCanvasTask(node, owner) ? {
            ...node,
            metadata: {
                ...node.metadata,
                waitingDurationMs: Math.max(0, now - owner.task.createdAt),
                generationTask: { ...owner.task, phase: "waiting", progress: job.progress, lastPolledAt: now },
            },
        } : node));
    }, []);

    const applyCanvasJobMedia = useCallback((owner: CanvasTaskOwner, job: GenerationJobView) => {
        const item = generationJobItems(job)[0];
        if (job.id !== owner.task.id || job.status !== "succeeded" || !item) throw new Error(generationJobFailure(job));
        const node = nodesRef.current.find((entry) => entry.id === owner.nodeId);
        const fallback = node || NODE_DEFAULT_SIZE[owner.task.kind === "image" ? CanvasNodeType.Image : owner.task.kind === "video" ? CanvasNodeType.Video : CanvasNodeType.Audio];
        const media = mediaFromJobItem(owner.task.kind, item, fallback);
        if (owner.task.kind === "audio") return finishCanvasTask(owner, { kind: "audio", audio: media as UploadedFile });
        finishCanvasTask(owner, owner.task.kind === "image"
            ? { kind: "image", image: { ...media as UploadedImage, mj: generationJobMidjourney(job) ?? undefined } }
            : { kind: "video", video: media as UploadedFile });
    }, [finishCanvasTask]);

    // 已停止的节点只接受同一操作的取消响应；取消未确认时恢复原任务，而不是重建任务。
    const settleCanceledCanvasTask = useCallback((owner: CanvasTaskOwner) => {
        const { nodeId, task } = owner;
        const operationKey = canvasOperationKey(projectId, nodeId, owner.operationId || "");
        const handoff = { owner, cancellationPending: true };
        canvasOperationHandoffs.set(operationKey, handoff);
        const key = backgroundCanvasTaskKey(projectId, owner);
        backgroundCanvasTaskKeys.add(key);
        const stillCurrent = () => canvasOperationHandoffs.get(operationKey) === handoff;
        const stillCancelling = () => {
            const node = nodesRef.current.find((item) => item.id === nodeId);
            return Boolean(node?.metadata?.generationCancellationPending && node.metadata.generationOperationId === owner.operationId);
        };
        const keepCancellingAndPoll = () => {
            if (!stillCurrent()) return;
            // 取消接口还没确认终态（running/异常）：保留取消意图，后续轮询到 cancelled 仍统一回 idle；
            // 若任务最终 succeeded，则仍按成功结果落地，不能把取消意图当普通失败。
            handoff.cancellationPending = true;
            if (canvasUnmountedRef.current) {
                backgroundCanvasTaskKeys.delete(key);
                return notifyCanvasHandoff(projectId, nodeId, owner.operationId);
            }
            const node = nodesRef.current.find((item) => item.id === nodeId);
            if (node?.metadata?.generationOperationId !== owner.operationId) {
                backgroundCanvasTaskKeys.delete(key);
                canvasOperationHandoffs.delete(operationKey);
                return;
            }
            setNodes((prev) => prev.map((item) => {
                const bound = bindCanvasTask(item, owner, false);
                return { ...bound, metadata: { ...bound.metadata, generationCancellationPending: true } };
            }));
            scheduleCanvasTaskPoll(nodeId, owner);
        };
        const retryDelays = [1_000, 2_000, 4_000, 8_000];
        const applyCancelResult = (job: GenerationJobView) => {
            if (job.id !== task.id) return false;
            if (job.status === "succeeded") {
                applyCanvasJobMedia(owner, job);
                return true;
            }
            if (job.status === "cancelled") {
                finishCanvasTask(owner, { kind: "cancelled" });
                return true;
            }
            if (job.status === "failed") {
                const error = generationJobFailure(job);
                finishCanvasTask(owner, { kind: "error", error });
                message.error(error);
                return true;
            }
            return false;
        };
        const scheduleRetry = (delayIndex: number) => {
            const delay = retryDelays[delayIndex];
            if (delay === undefined) {
                message.warning("取消请求多次失败，已继续查询任务状态；若任务仍在运行请刷新后重试停止");
                return;
            }
            window.setTimeout(() => {
                if (!stillCurrent() || !stillCancelling()) return;
                void cancelGenerationJob(task.id).then((job) => {
                    if (!stillCurrent()) return;
                    if (applyCancelResult(job)) return;
                    // queued/running：保留取消待确认，继续轮询并退避重试取消。
                    keepCancellingAndPoll();
                    scheduleRetry(delayIndex + 1);
                }).catch(() => {
                    if (!stillCurrent()) return;
                    keepCancellingAndPoll();
                    scheduleRetry(delayIndex + 1);
                });
            }, delay);
        };
        void cancelGenerationJob(task.id).then((job) => {
            if (!stillCurrent()) return;
            if (applyCancelResult(job)) return;
            // queued/running：保留取消意图并继续轮询，同时按 1/2/4/8 秒退避重试取消。
            keepCancellingAndPoll();
            scheduleRetry(0);
        }).catch(() => {
            if (!stillCurrent()) return;
            keepCancellingAndPoll();
            message.warning("取消请求失败，任务可能仍在执行，正在重试取消");
            scheduleRetry(0);
        });
    }, [applyCanvasJobMedia, finishCanvasTask, message, projectId, scheduleCanvasTaskPoll]);

    // 续查后端任务：用于「刷新结果」按钮，以及刷新/重进画布后接管仍在执行的任务。
    const pollCanvasGenerationTask = useCallback(async (nodeId: string, manual = false) => {
        const metadata = nodesRef.current.find((item) => item.id === nodeId)?.metadata;
        const task = metadata?.generationTask;
        if (!task) return;
        const owner = { nodeId, task, operationId: metadata.generationOperationId };
        const key = backgroundCanvasTaskKey(projectId, owner);
        if (activeCanvasTaskIdsRef.current.has(key)) return;
        const stillCurrent = () => {
            const node = nodesRef.current.find((item) => item.id === nodeId);
            return ownsCanvasTask(node, owner) && node?.metadata?.generationTask?.phase === task.phase;
        };
        activeCanvasTaskIdsRef.current.add(key);
        clearCanvasTaskTimer(nodeId);
        backgroundCanvasTaskKeys.add(key);
        try {
            const job = await readGenerationJob(task.id);
            if (!stillCurrent()) return;
            if (job.id !== task.id) throw new Error("返回的任务 ID 不匹配");
            canvasPollErrorsRef.current.delete(key);
            if (!isJobFinished(job)) {
                if (metadata.generationCancellationPending) setNodes((prev) => prev.map((item) => {
                    const bound = bindCanvasTask(item, owner, false);
                    return { ...bound, metadata: { ...bound.metadata, generationCancellationPending: true } };
                }));
                updateCanvasJobProgress(owner, job);
            }
            // 当前实例仍在等待时，手动刷新只同步进度，不接管终态或另开轮询。
            if (awaitedCanvasJobIdsRef.current.has(task.id)) return;
            if (!isJobFinished(job)) {
                scheduleCanvasTaskPoll(nodeId, owner);
                if (manual) message.info(job.progress ? `当前进度 ${job.progress}%` : "任务仍在处理中");
            } else if (job.status === "succeeded") applyCanvasJobMedia(owner, job);
            else if (job.status === "cancelled" && metadata.generationCancellationPending) finishCanvasTask(owner, { kind: "cancelled" });
            else finishCanvasTask(owner, { kind: "error", error: job.status === "cancelled" ? "生成请求已取消，请重新生成" : generationJobFailure(job) });
        } catch (error) {
            if (!stillCurrent()) return;
            if (!awaitedCanvasJobIdsRef.current.has(task.id)) {
                const count = (canvasPollErrorsRef.current.get(key) || 0) + 1;
                if (count >= 20) return finishCanvasTask(owner, { kind: "paused" });
                canvasPollErrorsRef.current.set(key, count);
                scheduleCanvasTaskPoll(nodeId, owner);
            }
            if (manual) message.warning(error instanceof Error ? `查询失败，将自动重试：${error.message}` : "查询失败，将自动重试");
        } finally {
            activeCanvasTaskIdsRef.current.delete(key);
            if (!ownsCanvasTask(nodesRef.current.find((item) => item.id === nodeId), owner)) {
                canvasPollErrorsRef.current.delete(key);
                backgroundCanvasTaskKeys.delete(key);
            }
        }
    }, [applyCanvasJobMedia, clearCanvasTaskTimer, finishCanvasTask, message, projectId, scheduleCanvasTaskPoll, updateCanvasJobProgress]);

    useLayoutEffect(() => {
        pollCanvasTaskRef.current = pollCanvasGenerationTask;
    }, [pollCanvasGenerationTask]);

    // 图片、视频和 MJ 动作共用提交、等待与收尾。只有未取得 jobId 的提交失败才允许换候选。
    const runCanvasMediaJob = useCallback(async (
        nodeId: string, operationId: string, parentSignal: AbortSignal, models: string[],
        details: Pick<CanvasGenerationTaskMetadata, "kind" | "referenceImageCount" | "hasMask">,
        request: (model: string, options: { signal: AbortSignal; submitId?: string; onSubmitted: (job: GenerationJobView) => void; onProgress: (job: GenerationJobView) => void; onPostStarted?: () => void }) => Promise<{ job: GenerationJobView }>,
    ) => {
        if (parentSignal.aborted || canvasUnmountedRef.current) throw new Error("生成已取消");
        if (!models.length) throw new Error("这个模型暂时没有可用渠道，请联系管理员");
        // 每次提交意图在第一次 POST 前分配 submitId，并随节点意图一起保存：
        // 整页重载后没有回调，仍能按这个键只读核对服务端是否已建任务。
        const currentNode = nodesRef.current.find((node) => node.id === nodeId);
        const existingSubmitId = currentNode?.metadata?.generationOperationId === operationId ? currentNode.metadata.generationSubmitId : undefined;
        const baseSubmitId = existingSubmitId || createSubmitId();
        if (!existingSubmitId) {
            setNodes((prev) => prev.map((node) => node.id === nodeId ? { ...node, metadata: { ...node.metadata, generationSubmitId: baseSubmitId } } : node));
        }
        const operationKey = canvasOperationKey(projectId, nodeId, operationId);
        // 批量生成共用父信号；删除单个目标只中断它自己的提交（包括异步准备参考图）。
        const submission = new AbortController();
        const signal = AbortSignal.any([parentSignal, submission.signal]);
        const handoff: CanvasOperationHandoff = { cancellationPending: false, submission };
        canvasOperationHandoffs.set(operationKey, handoff);
        const requestEntry = generationRequestsRef.current.get(nodeId);
        if (requestEntry?.controller.signal === parentSignal) requestEntry.operationId = operationId;
        try {
            await persistCanvasTaskIntent(nodeId, operationId);
            const current = nodesRef.current.find((node) => node.id === nodeId)?.metadata;
            if (signal.aborted || current?.generationOperationId !== operationId || !current.generationSubmissionPending) throw new Error("生成已取消");
        } catch (error) {
            canvasOperationHandoffs.delete(operationKey);
            throw error;
        }
        const createdAt = Date.now();
        const bindSubmittedJob = (created: GenerationJobView, submitted: { owner?: CanvasTaskOwner }, model: string) => {
            const task: CanvasGenerationTaskMetadata = { ...details, id: created.id, provider: "job", model: created.model || model, createdAt, phase: "waiting" };
            const owner = { nodeId, task, operationId };
            submitted.owner = owner;
            handoff.owner = owner;
            handoff.submission = undefined;
            awaitedCanvasJobIdsRef.current.add(task.id);
            // React 提交节点更新之前也能停止，不能用上一次渲染的 jobId 取消本次请求。
            const active = generationRequestsRef.current.get(nodeId);
            if (active?.controller.signal === parentSignal) active.owner = owner;
            backgroundCanvasTaskKeys.add(backgroundCanvasTaskKey(projectId, owner));
            const cancelling = signal.aborted || handoff.cancellationPending;
            if (cancelling) settleCanceledCanvasTask(owner);
            if (canvasUnmountedRef.current) notifyCanvasHandoff(projectId, nodeId, operationId);
            else setNodes((prev) => prev.map((node) => bindCanvasTask(node, owner, cancelling)));
        };
        for (const [index, model] of models.entries()) {
            const submitted: { owner?: CanvasTaskOwner } = {};
            const attemptSubmitId = index === 0 ? baseSubmitId : createSubmitId();
            try {
                if (signal.aborted) throw new Error("生成已取消");
                if (index > 0) {
                    setNodes((prev) => prev.map((node) => node.id === nodeId ? { ...node, metadata: { ...node.metadata, generationSubmitId: attemptSubmitId } } : node));
                    await flushCanvasProjectSaves(projectId);
                    if (signal.aborted) throw new Error("生成已取消");
                }
                const { job } = await request(model, {
                    signal,
                    submitId: attemptSubmitId,
                    // 只有真正执行 fetch POST 前才标记 requestStarted；异步准备参考图/请求体期间停止仍视为未发出。
                    onPostStarted: () => {
                        handoff.requestStarted = true;
                    },
                    onSubmitted: (created) => {
                        bindSubmittedJob(created, submitted, model);
                    },
                    onProgress: (progress) => {
                        if (!signal.aborted && submitted.owner) updateCanvasJobProgress(submitted.owner, progress);
                    },
                });
                if (signal.aborted) throw new Error("生成已取消");
                if (!submitted.owner) throw new Error("生成任务没有返回任务 ID");
                applyCanvasJobMedia(submitted.owner, job);
                return;
            } catch (error) {
                const owner = submitted.owner;
                if (!owner) {
                    let finalError: unknown = error;
                    const cancelMode = signal.aborted || handoff.cancellationPending;
                    if (isSubmissionUncertain(error) || (cancelMode && handoff.requestStarted)) {
                        // 已发出 POST 但没拿到回执，或 POST 后立即停止：禁止换候选/自动重发。
                        // 停止时不能跟随原 signal 终止核对；取消待确认应保留 submitId 持续查找，查到 jobId 立即补取消。
                        setNodes((prev) => prev.map((node) => node.id === nodeId && node.metadata?.generationOperationId === operationId && !node.metadata.generationTask
                            ? { ...node, metadata: { ...node.metadata, status: cancelMode ? NODE_STATUS_IDLE : NODE_STATUS_LOADING, generationSubmissionPending: true, generationCancellationPending: cancelMode, errorDetails: undefined } } : node));
                        handoff.rejected = undefined;
                        const deadline = Date.now() + 30_000;
                        let recovered: GenerationJobView | null = null;
                        let expired = false;
                        while (true) {
                            if (cancelMode) {
                                if (canvasUnmountedRef.current) {
                                    handoff.rejected = undefined;
                                    notifyCanvasHandoff(projectId, nodeId, operationId);
                                    return;
                                }
                                const currentMeta = nodesRef.current.find((node) => node.id === nodeId)?.metadata;
                                if (currentMeta?.generationOperationId !== operationId) return;
                            } else if (Date.now() >= deadline) {
                                break;
                            }
                            try {
                                recovered = await getGenerationJobBySubmitId(attemptSubmitId);
                                if (recovered) break;
                            } catch (verifyError) {
                                if (verifyError instanceof Error && /过期/.test(verifyError.message)) {
                                    expired = true;
                                    break;
                                }
                            }
                            await new Promise((resolve) => setTimeout(resolve, 1500));
                        }
                        if (recovered) {
                            // 取消态时 bindSubmittedJob 会识别 signal.aborted/cancellationPending 并调用 settleCanceledCanvasTask 补取消。
                            bindSubmittedJob(recovered, submitted, model);
                            if (submitted.owner && !cancelMode) {
                                if (recovered.status === "succeeded") applyCanvasJobMedia(submitted.owner, recovered);
                                else if (recovered.status === "cancelled") finishCanvasTask(submitted.owner, { kind: "cancelled" });
                                else if (recovered.status === "failed") finishCanvasTask(submitted.owner, { kind: "error", error: generationJobFailure(recovered) });
                                else if (!canvasUnmountedRef.current) scheduleCanvasTaskPoll(nodeId, submitted.owner, 100);
                            }
                            return;
                        }
                        if (cancelMode) {
                            // 取消待确认只能由明确过期或服务端确认失败结束；否则保留 pending + cancellationPending，刷新后继续补取消。
                            if (expired) {
                                canvasOperationHandoffs.delete(operationKey);
                                setNodes((prev) => prev.map((node) => node.id === nodeId && node.metadata?.generationOperationId === operationId && !node.metadata.generationTask
                                    ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_IDLE, generationSubmissionPending: false, generationCancellationPending: false, errorDetails: undefined } } : node));
                            } else if (!canvasUnmountedRef.current) {
                                setNodes((prev) => prev.map((node) => node.id === nodeId && node.metadata?.generationOperationId === operationId && !node.metadata.generationTask
                                    ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_IDLE, generationSubmissionPending: true, generationCancellationPending: true, errorDetails: "提交结果待确认，稍后刷新继续核对" } } : node));
                            }
                            return;
                        }
                        if (!expired) {
                            // 30 秒只是前端暂停等待，不能清除恢复信息：旧任务可能稍后才创建。
                            // 保留 generationSubmissionPending / generationSubmitId，刷新后继续按 submitId 核对；只有 410 才进入可重试失败态。
                            if (canvasUnmountedRef.current) {
                                handoff.rejected = undefined;
                                notifyCanvasHandoff(projectId, nodeId, operationId);
                            } else {
                                setNodes((prev) => prev.map((node) => node.id === nodeId && node.metadata?.generationOperationId === operationId && !node.metadata.generationTask
                                    ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_LOADING, generationSubmissionPending: true, generationCancellationPending: false, errorDetails: "提交结果待确认，稍后刷新继续核对" } } : node));
                            }
                            return;
                        }
                        finalError = new Error("原提交已过期，请重新发起");
                    } else if (!signal.aborted && index + 1 < models.length && !isNonRetryableGenerationError(error)) {
                        continue;
                    }
                    if (canvasUnmountedRef.current) {
                        handoff.rejected = finalError instanceof Error ? finalError.message : "任务提交失败";
                        notifyCanvasHandoff(projectId, nodeId, operationId);
                    } else {
                        canvasOperationHandoffs.delete(operationKey);
                        setNodes((prev) => prev.map((node) => node.id === nodeId && node.metadata?.generationOperationId === operationId && !node.metadata.generationTask
                            ? { ...node, metadata: { ...node.metadata, generationSubmissionPending: false, generationCancellationPending: false, errorDetails: finalError instanceof Error ? finalError.message : "任务提交失败" } } : node));
                    }
                    throw finalError;
                }
                if (signal.aborted) throw new Error("生成已取消");
                if (isGenerationUnfinishedError(error)) {
                    if (canvasUnmountedRef.current) {
                        backgroundCanvasTaskKeys.delete(backgroundCanvasTaskKey(projectId, owner));
                        notifyCanvasHandoff(projectId, nodeId, operationId);
                    } else scheduleCanvasTaskPoll(nodeId, owner);
                } else {
                    finishCanvasTask(owner, { kind: "error", error: error instanceof Error ? error.message : "生成失败" });
                }
                throw error;
            } finally {
                if (submitted.owner) awaitedCanvasJobIdsRef.current.delete(submitted.owner.task.id);
            }
        }
    }, [applyCanvasJobMedia, finishCanvasTask, persistCanvasTaskIntent, projectId, scheduleCanvasTaskPoll, settleCanceledCanvasTask, updateCanvasJobProgress]);

    const runCanvasImageGeneration = useCallback(
        async (params: { targetNodeId: string; originNodeId: string; config: AiConfig; prompt: string; references?: ReferenceImage[]; mask?: ReferenceImage; signal: AbortSignal; resolvedModels?: string[]; operationId: string }) => {
            const models = params.resolvedModels ?? await resolveGenerationModels(params.config.model);
            const userModelId = isUserModelValue(params.config.model) ? userModelIdOf(params.config.model) : "";
            return runCanvasMediaJob(params.targetNodeId, params.operationId, params.signal, models,
                { kind: "image", referenceImageCount: params.references?.length || 0, hasMask: Boolean(params.mask) },
                (model, options) => requestImageJob({ ...params.config, userModelId, model }, params.prompt, params.references || [], params.mask, options));
        }, [runCanvasMediaJob],
    );

    const runCanvasVideoGeneration = useCallback(
        async (params: { targetNodeId: string; config: AiConfig; prompt: string; references: ReferenceImage[]; videoReferences: ReferenceVideo[]; audioReferences: ReferenceAudio[]; signal: AbortSignal; operationId: string }) => {
            const models = await resolveGenerationModels(params.config.model);
            const userModelId = isUserModelValue(params.config.model) ? userModelIdOf(params.config.model) : "";
            return runCanvasMediaJob(params.targetNodeId, params.operationId, params.signal, models, { kind: "video" },
                (model, options) => requestVideoJob({ ...params.config, userModelId, model }, params.prompt, params.references, params.videoReferences, params.audioReferences, options));
        }, [runCanvasMediaJob],
    );

    const stopGenerationByRunningId = useCallback((runningId: string) => {
        const affectedNodeIds = new Set<string>();
        const cancelling = new Map<string, CanvasGenerationRequest>();
        const affectedRequests = [...generationRequestsRef.current.values()].filter((request) => request.runningNodeId === runningId);
        affectedRequests.forEach((request) => {
            // 主动停止要同时取消服务端任务，否则任务会照常跑完并按成功扣点。
            if (request.operationId) {
                cancelling.set(request.targetNodeId, request);
                if (request.owner) {
                    awaitedCanvasJobIdsRef.current.delete(request.owner.task.id);
                    canvasPollErrorsRef.current.delete(backgroundCanvasTaskKey(projectId, request.owner));
                    settleCanceledCanvasTask(request.owner);
                } else {
                    const key = canvasOperationKey(projectId, request.targetNodeId, request.operationId);
                    const handoff = canvasOperationHandoffs.get(key);
                    if (handoff?.requestStarted) handoff.cancellationPending = true;
                    else {
                        canvasOperationHandoffs.delete(key);
                        pendingIntentSaves.current.get(key)?.(false);
                        pendingIntentSaves.current.delete(key);
                    }
                }
            } else {
                const audioJobId = runningCanvasJobIdsRef.current.get(request.targetNodeId);
                if (audioJobId) void cancelGenerationJob(audioJobId).catch(() => undefined);
                runningCanvasJobIdsRef.current.delete(request.targetNodeId);
            }
            request.controller.abort();
            generationRequestsRef.current.delete(request.targetNodeId);
            clearCanvasTaskTimer(request.targetNodeId);
            affectedNodeIds.add(request.targetNodeId);
            affectedNodeIds.add(request.originNodeId);
        });
        setRunningNodeId((current) => (current === runningId ? null : current));
        if (!affectedNodeIds.size) return;
        setNodes((prev) => prev.map((node) => {
            if (!affectedNodeIds.has(node.id) || node.metadata?.status !== NODE_STATUS_LOADING) return node;
            const pending = cancelling.get(node.id);
            if (pending) {
                if (pending.operationId !== node.metadata.generationOperationId) return node;
                if (pending.owner) return bindCanvasTask(node, pending.owner, true);
                const handoff = canvasOperationHandoffs.get(canvasOperationKey(projectId, node.id, pending.operationId || ""));
                if (!handoff?.requestStarted) return { ...node, metadata: { ...node.metadata, status: NODE_STATUS_IDLE, generationSubmissionPending: false, generationCancellationPending: false } };
                return { ...node, metadata: { ...node.metadata, status: NODE_STATUS_IDLE, generationSubmissionPending: true, generationCancellationPending: true } };
            }
            return { ...node, metadata: { ...node.metadata, status: NODE_STATUS_IDLE, generationTask: undefined, generationSubmissionPending: false, generationCancellationPending: false, errorDetails: undefined } };
        }));
    }, [clearCanvasTaskTimer, projectId, settleCanceledCanvasTask]);

    const confirmStopGeneration = useCallback(
        (nodeId: string) => {
            modal.confirm({
                title: "停止生成？",
                content: "当前生成请求会被中断，已经生成完成的内容会保留。",
                okText: "停止",
                cancelText: "继续生成",
                okButtonProps: { danger: true },
                onOk: () => stopGenerationByRunningId(nodeId),
            });
        },
        [modal, stopGenerationByRunningId],
    );

    useEffect(() => {
        setProjectLoaded(false);
        resumedCanvasTaskIdsRef.current.clear();
        /*
         * 进入画布到项目数据回来之间，页面显示的是骨架屏，但粘贴/拖入仍会创建节点。
         * 这里记录加载前的节点 id，恢复时只保留「加载期间新加」的那部分，
         * 否则 setNodes(restoredNodes) 会把它们整份覆盖掉（首次进入粘贴丢图就是这个原因）。
         */
        const baselineNodeIds = new Set(nodesRef.current.map((node) => node.id));
        const restore = async () => {
            await flushCanvasProjectSaves(projectId);
            const project = await fetchCanvasProject(projectId);
            const configSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Config];
            const restoredNodes = await hydrateCanvasImages(
                resetInterruptedGeneration(project.nodes).map((node) =>
                    // 旧版配置节点默认 340×240，内容会被截断，加载时自动放宽；用户手动改过的大小保持不动。
                    node.type === CanvasNodeType.Config && node.width <= 340 && node.height <= 240
                        ? { ...node, width: configSpec.width, height: configSpec.height }
                        : node,
                ),
            );
            const restoredSessions = await hydrateAssistantImages(project.chatSessions || []);
            const pendingNodes = nodesRef.current.filter((node) => !baselineNodeIds.has(node.id));
            const mergedNodes = pendingNodes.length ? [...restoredNodes, ...pendingNodes] : restoredNodes;
            projectCreatedAtRef.current = project.createdAt;
            setProjectTitle(project.title);
            setTitleDraft(project.title);
            setNodes(mergedNodes);
            setConnections(project.connections);
            setChatSessions(restoredSessions);
            setActiveChatId(project.activeChatId || null);
            setBackgroundMode(project.backgroundMode);
            setShowImageInfo(project.showImageInfo || false);
            setViewport(project.viewport);
            /*
             * 只有全新建的空画布才在容器尺寸就绪后自动居中。
             * 已有节点或保存过视口的项目必须沿用上次的视口，否则下面的
             * updateSize 会用居中默认值把它覆盖掉，重新打开画布就跳回原位。
             */
            if (mergedNodes.length > 0 || project.viewport.x !== 0 || project.viewport.y !== 0 || project.viewport.k !== 1) {
                didInitialCenterRef.current = true;
            }
            historyRef.current = { past: [], future: [] };
            if (historyCommitTimerRef.current) {
                clearTimeout(historyCommitTimerRef.current);
                historyCommitTimerRef.current = null;
            }
            lastHistoryRef.current = {
                nodes: mergedNodes,
                connections: project.connections,
                chatSessions: restoredSessions,
                activeChatId: project.activeChatId || null,
                backgroundMode: project.backgroundMode,
                showImageInfo: project.showImageInfo || false,
            };
            setHistoryState({ canUndo: false, canRedo: false });
            // 加载期间新加了节点就得让它落库，不能跳过这次保存。
            skipNextSaveRef.current = pendingNodes.length === 0;
            setProjectLoaded(true);
        };
        void restore().catch(() => router.replace("/canvas"));
    }, [projectId, router]);

    useEffect(() => {
        if (!projectLoaded) return;
        nodesRef.current.forEach((node) => {
            if (node.metadata?.status !== NODE_STATUS_LOADING && !node.metadata?.generationCancellationPending) return;
            if (resumedCanvasTaskIdsRef.current.has(node.id)) return;
            resumedCanvasTaskIdsRef.current.add(node.id);
            const { generationTask: task, generationOperationId: operationId } = node.metadata;
            const handoff = operationId && canvasOperationHandoffs.get(canvasOperationKey(projectId, node.id, operationId));
            if (handoff && (!task || handoff.owner?.task.id === task.id)) {
                reconcileCanvasTaskHandoff(node.id, operationId, true);
                return;
            }
            if (!task) {
                const wasCancelling = Boolean(node.metadata?.generationCancellationPending);
                // 整页重载后不存在原 POST 的回调：有 submitId 就先只读核对，查到原任务则接上轮询，
                // 查不到才允许重试；不能自动重发，也不能把“仍不确定”直接当失败。
                if (node.metadata.generationSubmissionPending && node.metadata.generationSubmitId) {
                    const submitId = node.metadata.generationSubmitId;
                    void (async () => {
                        const result = await pollGenerationBySubmitId(submitId, { timeoutMs: 30_000, intervalMs: 1_500 });
                        if (result.status === "found") {
                            const job = result.job;
                            const kind = node.type === CanvasNodeType.Video ? ("video" as const) : node.type === CanvasNodeType.Audio ? ("audio" as const) : ("image" as const);
                            const recoveredTask: CanvasGenerationTaskMetadata = { id: job.id, provider: "job", kind, model: job.model || "", createdAt: Date.now(), phase: "waiting" };
                            const owner = { nodeId: node.id, task: recoveredTask, operationId };
                            if (wasCancelling) {
                                // 提交后立即停止再刷新：查到原任务时取消意图必须保留，立即补发取消并持续确认；
                                // 不能只绑定任务后普通轮询，否则后台仍会跑完扣点。
                                setNodes((prev) => prev.map((item) => item.id === node.id && item.metadata?.generationOperationId === operationId && !item.metadata?.generationTask
                                    ? bindCanvasTask(item, owner, true) : item));
                                settleCanceledCanvasTask(owner);
                                return;
                            }
                            setNodes((prev) => prev.map((item) => bindCanvasTask(item, owner, false)));
                            scheduleCanvasTaskPoll(node.id, owner, 100);
                        } else if (result.status === "expired") {
                            setNodes((prev) => prev.map((item) => item.id === node.id && item.metadata?.generationOperationId === operationId && !item.metadata?.generationTask
                                ? { ...item, metadata: { ...item.metadata, status: wasCancelling ? NODE_STATUS_IDLE : NODE_STATUS_ERROR, generationSubmissionPending: false, generationCancellationPending: false, errorDetails: wasCancelling ? undefined : "原提交已过期，请重新发起" } } : item));
                          } else if (result.status === "timeout") {
                              // 30 秒核对窗口结束只表示前端暂停等待：保留 generationSubmissionPending + generationSubmitId，
                              // 以及取消意图 generationCancellationPending；避免旧任务稍后创建后无人取消或用户重试造成双重扣费。
                              setNodes((prev) => prev.map((item) => item.id === node.id && item.metadata?.generationOperationId === operationId && !item.metadata?.generationTask
                                  ? { ...item, metadata: { ...item.metadata, status: wasCancelling ? NODE_STATUS_IDLE : NODE_STATUS_LOADING, generationSubmissionPending: true, generationCancellationPending: wasCancelling, errorDetails: "提交结果待确认，稍后刷新继续核对" } } : item));
                          }
                    })();
                } else if (node.metadata.generationSubmissionPending) {
                    setNodes((prev) => prev.map((item) => item.id === node.id && item.metadata?.generationOperationId === operationId && !item.metadata?.generationTask
                        ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, generationSubmissionPending: false, generationCancellationPending: false, errorDetails: "无法确认提交结果，请先核对任务记录" } } : item));
                }
                return;
            }
            const owner = { nodeId: node.id, task, operationId };
            if (node.metadata.generationCancellationPending) {
                // 取消重试耗尽或取消结算未确认后刷新：节点仍有任务与取消意图，必须重新进入统一取消流程
                // （补发取消并按 1/2/4/8 秒退避、保留取消态轮询），不能只做普通任务轮询。
                settleCanceledCanvasTask(owner);
                return;
            }
            const key = backgroundCanvasTaskKey(projectId, owner);
            // 旧画布实例还在后台处理同一个任务时，新实例只等结果，不再开第二条轮询。
            if (backgroundCanvasTaskKeys.has(key)) return;
            scheduleCanvasTaskPoll(node.id, owner, 100);
        });
      }, [projectId, projectLoaded, reconcileCanvasTaskHandoff, scheduleCanvasTaskPoll, settleCanceledCanvasTask]);

    useEffect(() => {
        if (!projectLoaded) return;
        const onTaskHandoff = (event: Event) => {
            const detail = (event as CustomEvent<{ projectId: string; nodeId: string; operationId: string }>).detail;
            if (!detail || detail.projectId !== projectId) return;
            reconcileCanvasTaskHandoff(detail.nodeId, detail.operationId);
        };
        window.addEventListener("fcwx:canvas-task-handoff", onTaskHandoff);
        return () => window.removeEventListener("fcwx:canvas-task-handoff", onTaskHandoff);
    }, [projectId, projectLoaded, reconcileCanvasTaskHandoff]);

    useLayoutEffect(() => {
        canvasUnmountedRef.current = false;
        return () => {
            canvasUnmountedRef.current = true;
            pendingIntentSaves.current.forEach((resolve) => resolve(false));
            pendingIntentSaves.current.clear();
        };
    }, []);

    useEffect(() => {
        if (!projectLoaded || !["new", "recent", "choose"].includes(searchParams.get("mode") || "")) return;
        if (!searchParams.has("agentUrl")) openAgentPanel();
    }, [openAgentPanel, projectLoaded, searchParams]);

    useEffect(() => {
        if (!projectLoaded || applyingHistoryRef.current || historyPausedRef.current) return;
        const next = createHistoryEntry();
        const previous = lastHistoryRef.current;
        if (
            previous?.nodes === next.nodes &&
            previous.connections === next.connections &&
            previous.chatSessions === next.chatSessions &&
            previous.activeChatId === next.activeChatId &&
            previous.backgroundMode === next.backgroundMode &&
            previous.showImageInfo === next.showImageInfo
        )
            return;

        if (historyCommitTimerRef.current) clearTimeout(historyCommitTimerRef.current);
        historyCommitTimerRef.current = setTimeout(() => {
            const current = createHistoryEntry();
            const last = lastHistoryRef.current;
            if (!last) return;
            historyRef.current.past = [...historyRef.current.past.slice(-49), last];
            historyRef.current.future = [];
            setHistoryState({ canUndo: true, canRedo: false });
            lastHistoryRef.current = current;
            historyCommitTimerRef.current = null;
        }, 180);

        return () => {
            if (historyCommitTimerRef.current) {
                clearTimeout(historyCommitTimerRef.current);
                historyCommitTimerRef.current = null;
            }
        };
    }, [activeChatId, backgroundMode, chatSessions, connections, createHistoryEntry, nodes, projectLoaded, showImageInfo]);

    useEffect(() => {
        if (!projectLoaded || historyPausedRef.current) return;
        if (skipNextSaveRef.current) {
            skipNextSaveRef.current = false;
            return;
        }
        const now = new Date().toISOString();
        queueCanvasProjectSave({ id: projectId, title: projectTitle, createdAt: projectCreatedAtRef.current || now, updatedAt: now, nodes, connections, chatSessions, activeChatId, backgroundMode, showImageInfo, viewport });
        if (pendingIntentSaves.current.size) {
            for (const node of nodes) {
                const op = node.metadata?.generationOperationId;
                if (!op || !node.metadata?.generationSubmissionPending) continue;
                const key = canvasOperationKey(projectId, node.id, op);
                pendingIntentSaves.current.get(key)?.(true);
                pendingIntentSaves.current.delete(key);
            }
        }
    }, [activeChatId, backgroundMode, chatSessions, connections, nodes, projectId, projectLoaded, projectTitle, showImageInfo, viewport]);

    useEffect(() => () => {
        void flushCanvasProjectSaves(projectId);
    }, [projectId]);

    useEffect(() => {
        if (!dialogNodeId) setNodeImageSettingsOpen(false);
    }, [dialogNodeId]);

    useEffect(() => {
        const handleOutsidePointerDown = (event: PointerEvent) => {
            if (!toolbarNodeId && !dialogNodeId) return;
            const target = event.target instanceof Element ? event.target : null;
            if (target?.closest("[data-canvas-node-panel],[data-canvas-node-toolbar]")) return;
            if (target?.closest(".ant-modal,.ant-popover,.ant-dropdown,.ant-select-dropdown,.ant-picker-dropdown")) return;
            setToolbarNodeId(null);
            setDialogNodeId(null);
        };

        window.addEventListener("pointerdown", handleOutsidePointerDown, true);
        return () => window.removeEventListener("pointerdown", handleOutsidePointerDown, true);
    }, [dialogNodeId, toolbarNodeId]);

    useLayoutEffect(() => {
        nodesRef.current = nodes;
        connectionsRef.current = connections;
        selectedNodeIdsRef.current = selectedNodeIds;
        selectedConnectionIdsRef.current = selectedConnectionIds;
        viewportRef.current = viewport;
        connectingParamsRef.current = connectingParams;
        connectionTargetNodeIdRef.current = connectionTargetNodeId;
        pendingConnectionCreateRef.current = pendingConnectionCreate;
    }, [nodes, connections, selectedNodeIds, selectedConnectionIds, viewport, connectingParams, connectionTargetNodeId, pendingConnectionCreate]);

    useLayoutEffect(() => {
        selectionBoxRef.current = selectionBox;
        isGroupingRef.current = isGrouping;
    }, [isGrouping, selectionBox]);

    useEffect(() => {
        const el = containerRef.current;
        if (!el) return;

        const updateSize = () => {
            const rect = el.getBoundingClientRect();
            setSize({ width: rect.width, height: rect.height });
            if (!didInitialCenterRef.current) {
                didInitialCenterRef.current = true;
                setViewport({ x: rect.width / 2, y: rect.height / 2, k: 1 });
            }
        };

        updateSize();
        const resizeObserver = new ResizeObserver(updateSize);
        resizeObserver.observe(el);
        return () => resizeObserver.disconnect();
    }, [projectLoaded]);

    const screenToCanvas = useCallback((clientX: number, clientY: number) => {
        const rect = containerRef.current?.getBoundingClientRect();
        const currentViewport = viewportRef.current;
        const localX = clientX - (rect?.left || 0);
        const localY = clientY - (rect?.top || 0);

        return {
            x: (localX - currentViewport.x) / currentViewport.k,
            y: (localY - currentViewport.y) / currentViewport.k,
        };
    }, []);

    const getCanvasCenter = useCallback(() => {
        const rect = containerRef.current?.getBoundingClientRect();
        return screenToCanvas((rect?.left || 0) + (rect?.width || size.width) / 2, (rect?.top || 0) + (rect?.height || size.height) / 2);
    }, [screenToCanvas, size.height, size.width]);

    const fitUploadedImageNodeSize = useCallback(
        (width: number, height: number) => {
            const zoom = Math.max(viewportRef.current.k, 0.05);
            return fitNodeSize(width, height, Math.min(640, (size.width * 0.45) / zoom), Math.min(640, (size.height * 0.55) / zoom));
        },
        [size.height, size.width],
    );

    const setConnecting = useCallback((next: ConnectionHandle | null) => {
        connectingParamsRef.current = next;
        setConnectingParams(next);
        if (!next) {
            connectionTargetNodeIdRef.current = null;
            setConnectionTargetNodeId(null);
        }
    }, []);

    const keepNodeToolbar = useCallback(
        (nodeId: string) => {
            if (nodeDraggingRef.current || nodeImageSettingsOpen || !selectedNodeIdsRef.current.has(nodeId)) return;
            setToolbarNodeId(nodeId);
        },
        [nodeImageSettingsOpen],
    );

    const hideNodeToolbar = useCallback(() => {}, []);

    const connectNodes = useCallback(
        (current: ConnectionHandle, targetNodeId: string) => {
            if (current.nodeId === targetNodeId) return;

            const connection = normalizeConnection(current.nodeId, targetNodeId, nodesRef.current, current.handleType);
            if (!connection) {
                message.warning("配置节点之间不能连接");
                return;
            }
            const { fromNodeId, toNodeId } = connection;
            const exists = connectionsRef.current.some((conn) => conn.fromNodeId === fromNodeId && conn.toNodeId === toNodeId);
            if (!exists) {
                setConnections((prev) => [...prev, { id: `conn-${Date.now()}`, fromNodeId, toNodeId }]);
            }
            setContextMenu(null);
        },
        [message],
    );

    const createConnectedNode = useCallback(
        (type: CanvasNodeType.Image | CanvasNodeType.Text | CanvasNodeType.Config | CanvasNodeType.Video | CanvasNodeType.Audio, pending: PendingConnectionCreate) => {
            const metadata = type === CanvasNodeType.Config ? { model: effectiveConfig.imageModel || effectiveConfig.model, resolution: effectiveConfig.resolution, size: effectiveConfig.size, count: getGenerationCount(effectiveConfig.canvasImageCount || effectiveConfig.count) } : undefined;
            const newNode = type === CanvasNodeType.Video ? applyNodeConfigPatch(createCanvasNode(type, pending.position, metadata), { size: effectiveConfig.size }) : createCanvasNode(type, pending.position, metadata);
            const connection = normalizeConnection(pending.connection.nodeId, newNode.id, [...nodesRef.current, newNode], pending.connection.handleType);
            if (!connection) {
                message.warning("配置节点之间不能连接");
                return;
            }
            setNodes((prev) => [...prev, newNode]);
            setConnections((prev) => [...prev, { id: nanoid(), ...connection }]);
            setSelectedNodeIds(new Set([newNode.id]));
            setSelectedConnectionIds(new Set());
            if (type !== CanvasNodeType.Text && type !== CanvasNodeType.Audio) setDialogNodeId(newNode.id);
            setPendingConnectionCreate(null);
            setConnecting(null);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.resolution, effectiveConfig.size, message, setConnecting],
    );

    const cancelPendingConnectionCreate = useCallback(() => {
        setPendingConnectionCreate(null);
        setConnecting(null);
    }, [setConnecting]);

    const getConnectionDropTarget = useCallback(
        (clientX: number, clientY: number, current: ConnectionHandle): ConnectionDropTarget => {
            const world = screenToCanvas(clientX, clientY);
            const scale = Math.max(viewportRef.current.k, 0.05);
            const padding = CONNECTION_NODE_HIT_PADDING / scale;
            const handleRadius = CONNECTION_HANDLE_HIT_RADIUS / scale;
            let isNearNode = false;
            let bestNodeId: string | null = null;
            let bestPriority = Number.POSITIVE_INFINITY;

            [...nodesRef.current]
                .filter((node) => !isHiddenBatchChild(node, nodesRef.current))
                .reverse()
                .forEach((node) => {
                    const anchor = getConnectionTargetAnchor(node, current);
                    const dx = world.x - anchor.x;
                    const dy = world.y - anchor.y;
                    const hitsHandle = dx * dx + dy * dy <= handleRadius * handleRadius;
                    const hitsInside = world.x >= node.position.x && world.x <= node.position.x + node.width && world.y >= node.position.y && world.y <= node.position.y + node.height;
                    const hitsExpanded = world.x >= node.position.x - padding && world.x <= node.position.x + node.width + padding && world.y >= node.position.y - padding && world.y <= node.position.y + node.height + padding;

                    if (!hitsHandle && !hitsInside && !hitsExpanded) return;
                    isNearNode = true;
                    if (node.id === current.nodeId || !normalizeConnection(current.nodeId, node.id, nodesRef.current, current.handleType)) return;

                    const priority = hitsInside ? 0 : hitsHandle ? 1 : 2;
                    if (priority < bestPriority) {
                        bestNodeId = node.id;
                        bestPriority = priority;
                    }
                });

            return { nodeId: bestNodeId, isNearNode };
        },
        [screenToCanvas],
    );

    const visibleNodes = useMemo(() => {
        const padding = 280;
        const rect = containerRef.current?.getBoundingClientRect();
        const width = rect?.width || size.width;
        const height = rect?.height || size.height;
        const viewLeft = -viewport.x / viewport.k - padding;
        const viewTop = -viewport.y / viewport.k - padding;
        const viewRight = viewLeft + width / viewport.k + padding * 2;
        const viewBottom = viewTop + height / viewport.k + padding * 2;

        return nodes.filter((node) => !isHiddenBatchChild(node, nodes, collapsingBatchIds) && node.position.x + node.width > viewLeft && node.position.x < viewRight && node.position.y + node.height > viewTop && node.position.y < viewBottom);
    }, [collapsingBatchIds, nodes, size.height, size.width, viewport.k, viewport.x, viewport.y]);

    const nodeById = useMemo(() => new Map(nodes.map((node) => [node.id, node])), [nodes]);
    const selectableConnections = useMemo(() => {
        const visibleIds = new Set(nodes.filter((node) => !isHiddenBatchConnectionEndpoint(node, nodes)).map((node) => node.id));
        return connections.flatMap((connection) => {
            const from = nodeById.get(connection.fromNodeId);
            const to = nodeById.get(connection.toNodeId);
            if (!from || !to || !visibleIds.has(from.id) || !visibleIds.has(to.id)) return [];
            const curve = connectionCurve(from, to);
            return [{ id: connection.id, curve, bounds: curve.bbox() }];
        });
    }, [connections, nodeById, nodes]);
    const connectedNodesByNodeId = useMemo(() => {
        const result = new Map<string, CanvasNodeData[]>();
        connections.forEach((connection) => {
            const source = nodeById.get(connection.fromNodeId);
            if (source) result.set(connection.toNodeId, [...(result.get(connection.toNodeId) || []), source]);
        });
        return result;
    }, [connections, nodeById]);
    const referenceConnectedNodeIds = useMemo(() => new Set([referencePickerNodeId, ...(referencePickerNodeId ? connectedNodesByNodeId.get(referencePickerNodeId)?.flatMap((node) => node.type === CanvasNodeType.Group ? [node.id, ...getGroupResourceNodes(node.id, nodes).map((child) => child.id)] : [node.id]) || [] : [])].filter((id): id is string => Boolean(id))), [connectedNodesByNodeId, nodes, referencePickerNodeId]);
    // 工具条跟随「单选节点」:点击/新建/框选/键盘选中任一节点都会显示,不再仅靠精确点中触发。
    // 多选时不显示;拖拽中由下方 isNodeDragging 守卫隐藏。
    const singleSelectedNodeId = selectedNodeIds.size === 1 ? Array.from(selectedNodeIds)[0] : null;
    const toolbarNode = (toolbarNodeId ? nodeById.get(toolbarNodeId) || null : null) || (singleSelectedNodeId ? nodeById.get(singleSelectedNodeId) || null : null);
    const infoNode = infoNodeId ? nodeById.get(infoNodeId) || null : null;
    const cropNode = cropNodeId ? nodeById.get(cropNodeId) || null : null;
    const maskEditNode = maskEditNodeId ? nodeById.get(maskEditNodeId) || null : null;
    const splitNode = splitNodeId ? nodeById.get(splitNodeId) || null : null;
    const upscaleNode = upscaleNodeId ? nodeById.get(upscaleNodeId) || null : null;
    const superResolveNode = superResolveNodeId ? nodeById.get(superResolveNodeId) || null : null;
    const angleNode = angleNodeId ? nodeById.get(angleNodeId) || null : null;
    const previewNode = previewNodeId ? nodeById.get(previewNodeId) || null : null;
    const hasMultipleSelectedNodes = selectedNodeIds.size > 1;
    const activeNodeId = hasMultipleSelectedNodes ? null : hoveredNodeId || (selectedNodeIds.size === 1 ? Array.from(selectedNodeIds)[0] : null);
    const batchChildCountById = useMemo(() => {
        const map = new Map<string, number>();
        nodes.forEach((node) => {
            if (node.metadata?.isBatchRoot) map.set(node.id, node.metadata.batchChildIds?.length || 0);
        });
        return map;
    }, [nodes]);
    const groupChildCountById = useMemo(() => {
        const map = new Map<string, number>();
        nodes.forEach((node) => {
            const groupId = node.metadata?.groupId;
            if (groupId) map.set(groupId, (map.get(groupId) || 0) + 1);
        });
        return map;
    }, [nodes]);
    const batchMotionById = useMemo(() => {
        const map = new Map<string, { x: number; y: number; index: number }>();
        nodes.forEach((node) => {
            const rootId = node.metadata?.batchRootId;
            if (!rootId) return;
            const root = nodeById.get(rootId);
            const index = root?.metadata?.batchChildIds?.indexOf(node.id) ?? 0;
            const stackX = root ? root.position.x + 34 + index * 14 : node.position.x;
            const stackY = root ? root.position.y + 14 + index * 8 : node.position.y;
            map.set(node.id, { x: stackX - node.position.x, y: stackY - node.position.y, index: Math.max(index, 0) });
        });
        return map;
    }, [nodeById, nodes]);
    const relatedHighlight = useMemo(() => {
        const nodeIds = new Set<string>();
        const connectionIds = new Set<string>();

        if (!activeNodeId) return { nodeIds, connectionIds };

        nodeIds.add(activeNodeId);
        connections.forEach((connection) => {
            if (connection.fromNodeId !== activeNodeId && connection.toNodeId !== activeNodeId) return;
            connectionIds.add(connection.id);
            nodeIds.add(connection.fromNodeId);
            nodeIds.add(connection.toNodeId);
        });

        return { nodeIds, connectionIds };
    }, [activeNodeId, connections]);

    const configInputsById = useMemo(() => {
        const map = new Map<string, NodeGenerationInput[]>();
        nodes.forEach((node) => {
            if (node.type !== CanvasNodeType.Config) return;
            map.set(node.id, buildNodeGenerationInputs(node.id, nodes, connections));
        });
        return map;
    }, [connections, nodes]);
    const mentionReferencesByNodeId = useMemo(() => {
        const map = new Map<string, ReturnType<typeof buildNodeMentionReferences>>();
        nodes.forEach((node) => map.set(node.id, buildNodeMentionReferences(node, nodes, connections)));
        return map;
    }, [connections, nodes]);
    const { applyAgentOps } = useAgentBridge({
        projectId,
        title: projectTitle,
        nodes,
        connections,
        selectedNodeIds,
        viewport,
        nodesRef,
        connectionsRef,
        selectedNodeIdsRef,
        viewportRef,
        generateNodeRef,
        setNodes,
        setConnections,
        setSelectedNodeIds,
        setSelectedConnectionIds,
        setViewport,
        setContextMenu,
    });

    const { pluginHost, renderPluginPanel, buildNodeToolbarItems } = usePluginHost({
        effectiveConfig,
        isAiConfigReady,
        openConfigDialog,
        theme,
        nodesRef,
        connectionsRef,
        viewportRef,
        setNodes,
        setDialogNodeId,
        applyAgentOps,
    });
    const createNode = useCallback(
        (type: CanvasNodeTypeId, position?: Position) => {
            const targetPosition = position || getCanvasCenter();
            const configMetadata =
                type === CanvasNodeType.Config
                    ? {
                          model: effectiveConfig.imageModel || effectiveConfig.model,
                          resolution: effectiveConfig.resolution,
                          size: effectiveConfig.size,
                          count: getGenerationCount(effectiveConfig.canvasImageCount || effectiveConfig.count),
                      }
                    : undefined;
            const newNode = type === CanvasNodeType.Video ? applyNodeConfigPatch(createCanvasNode(type, targetPosition, configMetadata), { size: effectiveConfig.size }) : createCanvasNode(type, targetPosition, configMetadata);

            setNodes((prev) => [...prev, newNode]);
            setSelectedNodeIds(new Set([newNode.id]));
            setSelectedConnectionIds(new Set());
            const definition = getNodeDefinition(type);
            // 纯展示型插件节点(hidePanel)不弹面板;插件自定义 Panel 需显式 autoOpenPanel 才在新建时打开;
            // 声明了 useBuiltinPanel 的插件节点复用内置生成面板,新建即打开(与图片节点一致);
            // 内置的图片/视频/配置类节点保持原有「新建即打开生图面板」行为。
            const wantsPanel = definition?.hidePanel
                ? false
                : definition?.Panel
                  ? Boolean(definition.autoOpenPanel)
                  : definition?.useBuiltinPanel
                    ? true
                    : isBuiltinType(type) && type !== CanvasNodeType.Text && type !== CanvasNodeType.Audio && type !== CanvasNodeType.Group;
            if (wantsPanel) setDialogNodeId(newNode.id);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.resolution, effectiveConfig.size, getCanvasCenter],
    );

    const createGroupFromNodeIds = useCallback(
        (nodeIds: Iterable<string>, groupName: string) => {
            const normalizedGroupName = normalizeGroupName(groupName);
            if (!normalizedGroupName) {
                message.error("请输入组名");
                return;
            }
            if (nodesRef.current.some((node) => node.type === CanvasNodeType.Group && normalizeGroupName(node.title || "") === normalizedGroupName)) {
                message.error("当前画布已有同名组");
                return;
            }

            const ids = new Set(nodeIds);
            const members = nodesRef.current.filter((node) => ids.has(node.id) && node.type !== CanvasNodeType.Group && !isHiddenBatchChild(node, nodesRef.current));
            if (members.length < 2) {
                message.warning("请至少框选两个节点");
                return;
            }

            const bounds = nodeBounds(members);
            const padding = 24;
            const group = createCanvasNode(CanvasNodeType.Group, { x: bounds.left, y: bounds.top });
            group.title = groupName.trim();
            group.position = { x: bounds.left - padding, y: bounds.top - padding };
            group.width = bounds.right - bounds.left + padding * 2;
            group.height = bounds.bottom - bounds.top + padding * 2;
            const memberIds = new Set(members.map((node) => node.id));
            setNodes((prev) => [...prev.map((node) => (memberIds.has(node.id) ? { ...node, metadata: { ...node.metadata, groupId: group.id } } : node)), group]);
            setSelectedNodeIds(new Set([group.id]));
            setSelectedConnectionIds(new Set());
            setToolbarNodeId(group.id);
            message.success(`已将 ${members.length} 个节点成组`);
        },
        [message],
    );

    const exitSelectionMode = useCallback(() => {
        isGroupingRef.current = false;
        setIsGrouping(false);
        setBatchDownloadMode(false);
        setBatchReplaceMode(false);
        setSelectedNodeIds(new Set());
        setSelectionBox(null);
        setToolbarNodeId(null);
        setDialogNodeId(null);
    }, []);

    const confirmCreateGroupFromNodeIds = useCallback(
        (nodeIds: Iterable<string>) => {
            const ids = Array.from(nodeIds);
            const memberCount = nodesRef.current.filter((node) => ids.includes(node.id) && node.type !== CanvasNodeType.Group && !isHiddenBatchChild(node, nodesRef.current)).length;
            if (memberCount < 2) {
                message.warning("请至少框选两个节点");
                return;
            }

            let groupName = "";
            modal.confirm({
                title: "确认成组？",
                content: (
                    <div>
                        <div style={{ marginBottom: 8 }}>将 {memberCount} 个节点成组，节点及现有连线会保留。</div>
                        <Input
                            autoFocus
                            placeholder="请输入组名"
                            onChange={(event) => {
                                groupName = event.target.value;
                            }}
                        />
                    </div>
                ),
                okText: "确认成组",
                cancelText: "取消",
                onOk: () => {
                    const trimmedGroupName = groupName.trim();
                    if (!trimmedGroupName) {
                        message.error("请输入组名");
                        return Promise.reject(new Error("group name is required"));
                    }
                    if (nodesRef.current.some((node) => node.type === CanvasNodeType.Group && normalizeGroupName(node.title || "") === normalizeGroupName(trimmedGroupName))) {
                        message.error("当前画布已有同名组");
                        return Promise.reject(new Error("duplicate group name"));
                    }
                    createGroupFromNodeIds(ids, trimmedGroupName);
                    exitSelectionMode();
                },
            });
        },
        [createGroupFromNodeIds, exitSelectionMode, message, modal],
    );

    const toggleGrouping = useCallback(() => {
        if (isGrouping) {
            exitSelectionMode();
            return;
        }
        setBatchDownloadMode(false);
        isGroupingRef.current = true;
        setIsGrouping(true);
        setCanvasTool("select");
        setSelectedNodeIds(new Set());
        setSelectedConnectionIds(new Set());
        setToolbarNodeId(null);
        setDialogNodeId(null);
        message.info("请单击或框选需要成组的节点，然后点击确定");
    }, [exitSelectionMode, isGrouping, message]);

    const dissolveGroup = useCallback(
        (groupId: string) => {
            setNodes((prev) => prev.filter((node) => node.id !== groupId).map((node) => (node.metadata?.groupId === groupId ? { ...node, metadata: { ...node.metadata, groupId: undefined } } : node)));
            setSelectedNodeIds(new Set());
            setToolbarNodeId(null);
            message.success("已解散组");
        },
        [message],
    );

    const deleteNodes = useCallback(
        (ids: Set<string>) => {
            if (!ids.size) return;
            const allIds = new Set(ids);
            nodesRef.current.forEach((node) => {
                if (ids.has(node.id)) node.metadata?.batchChildIds?.forEach((childId) => allIds.add(childId));
            });
            const retained = new Set([...generationRequestsRef.current.values()].filter((req) => !allIds.has(req.targetNodeId)).map((req) => req.controller));
            for (const node of nodesRef.current) {
                if (!allIds.has(node.id)) continue;
                const request = generationRequestsRef.current.get(node.id);
                // 候选解析阶段尚无提交记录。不能中断其它目标仍在使用的批量控制器。
                if (request && !request.operationId && !retained.has(request.controller) &&
                    (node.type === CanvasNodeType.Image || node.type === CanvasNodeType.Video || node.metadata?.mjAction)) {
                    request.controller.abort();
                }
                const operationId = request?.operationId ?? node.metadata?.generationOperationId;
                if (!operationId) continue;
                const key = canvasOperationKey(projectId, node.id, operationId);
                const submission = canvasOperationHandoffs.get(key)?.submission;
                if (!submission) continue; // 已收到 jobId 的任务不因删除节点而取消。
                submission.abort();
                pendingIntentSaves.current.get(key)?.(false);
                pendingIntentSaves.current.delete(key);
                canvasOperationHandoffs.delete(key);
            }
            setNodes((prev) => {
                const next = prev.filter((node) => !allIds.has(node.id));
                return next.map((node) => {
                    const groupId = node.metadata?.groupId;
                    if (groupId && allIds.has(groupId)) return { ...node, metadata: { ...node.metadata, groupId: undefined } };
                    const childIds = node.metadata?.batchChildIds?.filter((childId) => !allIds.has(childId));
                    if (!node.metadata?.isBatchRoot || childIds?.length === node.metadata.batchChildIds?.length) return node;
                    const primaryImageId = childIds?.includes(node.metadata.primaryImageId || "") ? node.metadata.primaryImageId : childIds?.[0];
                    const primaryNode = next.find((item) => item.id === primaryImageId);
                    return {
                        ...node,
                        metadata: {
                            ...node.metadata,
                            batchChildIds: childIds,
                            primaryImageId,
                            content: primaryNode?.metadata?.content || node.metadata.content,
                            naturalWidth: primaryNode?.metadata?.naturalWidth || node.metadata.naturalWidth,
                            naturalHeight: primaryNode?.metadata?.naturalHeight || node.metadata.naturalHeight,
                        },
                    };
                });
            });
            setConnections((prev) => prev.filter((conn) => !allIds.has(conn.fromNodeId) && !allIds.has(conn.toNodeId)));
            setSelectedNodeIds(new Set());
            setSelectedConnectionIds(new Set());
            setHoveredNodeId((current) => (current && allIds.has(current) ? null : current));
            setToolbarNodeId((current) => (current && allIds.has(current) ? null : current));
            setDialogNodeId((current) => (current && allIds.has(current) ? null : current));
            setEditingNodeId((current) => (current && allIds.has(current) ? null : current));
            setInfoNodeId((current) => (current && allIds.has(current) ? null : current));
            setCropNodeId((current) => (current && allIds.has(current) ? null : current));
            setMaskEditNodeId((current) => (current && allIds.has(current) ? null : current));
            setAngleNodeId((current) => (current && allIds.has(current) ? null : current));
            setPreviewNodeId((current) => (current && allIds.has(current) ? null : current));
            setRunningNodeId((current) => (current && allIds.has(current) ? null : current));
            setContextMenu((current) => (current?.type === "node" && allIds.has(current.nodeId) ? null : current));
            cleanupCanvasFiles({ projectId, nodes: nodesRef.current.filter((node) => !allIds.has(node.id)), chatSessions });
        },
        [chatSessions, cleanupCanvasFiles, projectId],
    );

    const deleteSelection = useCallback(() => {
        const connectionIds = selectedConnectionIdsRef.current;
        if (selectedNodeIdsRef.current.size) deleteNodes(new Set(selectedNodeIdsRef.current));
        if (connectionIds.size) setConnections((prev) => prev.filter((connection) => !connectionIds.has(connection.id)));
        setSelectedConnectionIds(new Set());
        setContextMenu(null);
    }, [deleteNodes]);

    const disconnectNodeReference = useCallback((fromNodeId: string, toNodeId: string) => {
        setConnections((prev) => prev.filter((connection) => connection.fromNodeId !== fromNodeId || connection.toNodeId !== toNodeId));
    }, []);

    const startNodeReferenceSelection = useCallback((nodeId: string) => {
        setReferencePickerNodeId(nodeId);
        setSelectedNodeIds(new Set([nodeId]));
        setSelectedConnectionIds(new Set());
        setDialogNodeId(null);
    }, []);

    const exitNodeReferenceSelection = useCallback(() => {
        if (!referencePickerNodeId) return;
        setSelectedNodeIds(new Set([referencePickerNodeId]));
        setDialogNodeId(referencePickerNodeId);
        setReferencePickerNodeId(null);
    }, [referencePickerNodeId]);

    const selectNodeReference = useCallback((fromNodeId: string) => {
        if (!referencePickerNodeId || referenceConnectedNodeIds.has(fromNodeId)) return;
        const source = nodesRef.current.find((node) => node.id === fromNodeId);
        if (!source || !isCanvasReferenceNode(source, nodesRef.current)) return;
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId, toNodeId: referencePickerNodeId }]);
    }, [referenceConnectedNodeIds, referencePickerNodeId]);

    useEffect(() => {
        if (!referencePickerNodeId) return;
        const exit = (event: KeyboardEvent) => {
            if (event.key !== "Escape") return;
            event.preventDefault();
            event.stopImmediatePropagation();
            exitNodeReferenceSelection();
        };
        window.addEventListener("keydown", exit, true);
        return () => window.removeEventListener("keydown", exit, true);
    }, [exitNodeReferenceSelection, referencePickerNodeId]);

    const deselectCanvas = useCallback(() => {
        cancelPendingConnectionCreate();
        setSelectedNodeIds(new Set());
        setSelectedConnectionIds(new Set());
        setContextMenu(null);
        setSelectionBox(null);
        setHoveredNodeId(null);
        setToolbarNodeId(null);
        setDialogNodeId(null);
        setEditingNodeId(null);
    }, [cancelPendingConnectionCreate]);

    const clearCanvas = useCallback(() => {
        setNodes([]);
        setConnections([]);
        setInfoNodeId(null);
        setCropNodeId(null);
        setMaskEditNodeId(null);
        setAngleNodeId(null);
        setPreviewNodeId(null);
        setRunningNodeId(null);
        deselectCanvas();
        setClearConfirmOpen(false);
        cleanupCanvasFiles({ projectId, nodes: [], chatSessions: [] });
    }, [cleanupCanvasFiles, deselectCanvas, projectId]);

    const duplicateNode = useCallback((nodeId: string) => {
        const source = nodesRef.current.find((node) => node.id === nodeId);
        if (!source) return;

        const id = `${source.type}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        const next: CanvasNodeData = {
            ...source,
            id,
            title: `${source.title} Copy`,
            position: { x: source.position.x + 36, y: source.position.y + 36 },
        };

        setNodes((prev) => [...prev, next]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionIds(new Set());
        if (next.type !== CanvasNodeType.Group) setDialogNodeId(id);
    }, []);

    const copySelectedNodes = useCallback(() => {
        const selectedIds = selectedNodeIdsRef.current;
        if (!selectedIds.size) return;

        const copiedNodes = nodesRef.current
            .filter((node) => selectedIds.has(node.id))
            .map((node) => ({
                ...node,
                position: { ...node.position },
                metadata: node.metadata ? { ...node.metadata } : undefined,
            }));

        if (!copiedNodes.length) return;

        clipboardRef.current = {
            nodes: copiedNodes,
            // 保留选中节点与未选中节点之间的连线；粘贴时只替换被复制节点的端点。
            connections: connectionsRef.current.filter((connection) => selectedIds.has(connection.fromNodeId) || selectedIds.has(connection.toNodeId)).map((connection) => ({ ...connection })),
        };
    }, []);

    const pasteCopiedNodes = useCallback(() => {
        const clipboard = clipboardRef.current;
        if (!clipboard?.nodes.length) return false;

        const center = getCanvasCenter();
        const bounds = clipboard.nodes.reduce(
            (acc, node) => ({
                left: Math.min(acc.left, node.position.x),
                top: Math.min(acc.top, node.position.y),
                right: Math.max(acc.right, node.position.x + node.width),
                bottom: Math.max(acc.bottom, node.position.y + node.height),
            }),
            { left: Infinity, top: Infinity, right: -Infinity, bottom: -Infinity },
        );
        const dx = center.x - (bounds.left + bounds.right) / 2;
        const dy = center.y - (bounds.top + bounds.bottom) / 2;
        const idMap = new Map<string, string>();
        const nextNodes = clipboard.nodes.map((node, index) => {
            const id = `${node.type}-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`;
            idMap.set(node.id, id);
            return {
                ...node,
                id,
                title: node.title.endsWith(" Copy") ? node.title : `${node.title} Copy`,
                position: {
                    x: node.position.x + dx,
                    y: node.position.y + dy,
                },
                metadata: node.metadata ? { ...node.metadata } : undefined,
            };
        });

        const pastedNodes = nextNodes.map((node) => {
            const groupId = node.metadata?.groupId;
            if (!groupId) return node;
            return { ...node, metadata: { ...node.metadata, groupId: idMap.get(groupId) } };
        });

        const nextConnections = clipboard.connections.map((connection, index) => ({
            ...connection,
            id: `conn-${Date.now()}-${index}-${Math.random().toString(36).slice(2, 7)}`,
            fromNodeId: idMap.get(connection.fromNodeId) || connection.fromNodeId,
            toNodeId: idMap.get(connection.toNodeId) || connection.toNodeId,
        }));

        setNodes((prev) => [...prev, ...pastedNodes]);
        setConnections((prev) => [...prev, ...nextConnections]);
        setSelectedNodeIds(new Set(pastedNodes.map((node) => node.id)));
        setSelectedConnectionIds(new Set());
        setContextMenu(null);
        setDialogNodeId(pastedNodes[0]?.type === CanvasNodeType.Group ? null : pastedNodes[0]?.id || null);
        return true;
    }, [getCanvasCenter]);

    const resetViewport = useCallback(() => {
        setViewport({ x: size.width / 2, y: size.height / 2, k: 1 });
        setContextMenu(null);
    }, [size.height, size.width]);

    const focusNode = useCallback(
        (nodeId: string) => {
            const node = nodesRef.current.find((item) => item.id === nodeId);
            if (!node) return;
            const target = focusViewportForNode(node, size, measureFocusFrame(containerRef.current, nodeId));
            setHoverPreviewNodeId(null);
            setSelectedNodeIds(new Set([nodeId]));
            setSelectedConnectionIds(new Set());
            setContextMenu(null);

            if (focusAnimRef.current) cancelAnimationFrame(focusAnimRef.current);
            const start = { ...viewportRef.current };
            const duration = 450;
            const easeOutCubic = (t: number) => 1 - Math.pow(1 - t, 3);
            let startTime: number | null = null;
            const step = (now: number) => {
                if (startTime === null) startTime = now;
                const progress = Math.min((now - startTime) / duration, 1);
                const t = easeOutCubic(progress);
                setViewport({ x: start.x + (target.x - start.x) * t, y: start.y + (target.y - start.y) * t, k: start.k + (target.k - start.k) * t });
                focusAnimRef.current = progress < 1 ? requestAnimationFrame(step) : null;
            };
            focusAnimRef.current = requestAnimationFrame(step);
        },
        [size.height, size.width],
    );

    useEffect(() => () => void (focusAnimRef.current && cancelAnimationFrame(focusAnimRef.current)), []);

    const setZoomScale = useCallback(
        (scale: number) => {
            const nextScale = Math.min(Math.max(scale, 0.05), 5);
            setViewport((prev) => ({
                x: size.width / 2 - ((size.width / 2 - prev.x) / prev.k) * nextScale,
                y: size.height / 2 - ((size.height / 2 - prev.y) / prev.k) * nextScale,
                k: nextScale,
            }));
            setContextMenu(null);
        },
        [size.height, size.width],
    );

    const applyHistory = useCallback((entry: CanvasHistoryEntry) => {
        if (historyCommitTimerRef.current) {
            clearTimeout(historyCommitTimerRef.current);
            historyCommitTimerRef.current = null;
        }
        applyingHistoryRef.current = true;
        setNodes(entry.nodes);
        setConnections(entry.connections);
        setChatSessions(entry.chatSessions);
        setActiveChatId(entry.activeChatId);
        setBackgroundMode(entry.backgroundMode);
        setShowImageInfo(entry.showImageInfo);
        setSelectedNodeIds(new Set());
        setSelectedConnectionIds(new Set());
        setContextMenu(null);
        setTimeout(() => {
            lastHistoryRef.current = entry;
            applyingHistoryRef.current = false;
            setHistoryState({ canUndo: historyRef.current.past.length > 0, canRedo: historyRef.current.future.length > 0 });
        });
    }, []);

    const undoCanvas = useCallback(() => {
        const previous = historyRef.current.past.pop();
        const current = lastHistoryRef.current;
        if (!previous || !current) return;
        historyRef.current.future.push(current);
        applyHistory(previous);
    }, [applyHistory]);

    const redoCanvas = useCallback(() => {
        const next = historyRef.current.future.pop();
        const current = lastHistoryRef.current;
        if (!next || !current) return;
        historyRef.current.past.push(current);
        applyHistory(next);
    }, [applyHistory]);

    const handleBatchDownload = useCallback(() => {
        if (batchDownloadMode) {
            exitSelectionMode();
            return;
        }
        setIsGrouping(false);
        isGroupingRef.current = false;
        setCanvasTool("select");
        setSelectedNodeIds(new Set());
        setSelectedConnectionIds(new Set());
        setToolbarNodeId(null);
        setDialogNodeId(null);
        setBatchDownloadMode(true);
        message.info("请单击或框选要下载的节点，然后点击确定");
    }, [batchDownloadMode, exitSelectionMode, message]);

    const handleBatchReplace = useCallback(() => {
        if (batchReplaceMode) {
            exitSelectionMode();
            return;
        }
        setIsGrouping(false);
        isGroupingRef.current = false;
        setBatchDownloadMode(false);
        setBatchReplaceMode(true);
        setCanvasTool("select");
        setSelectedNodeIds(new Set());
        setSelectedConnectionIds(new Set());
        setToolbarNodeId(null);
        setDialogNodeId(null);
        message.info("请选择需要替换参考图的图片节点");
    }, [batchReplaceMode, exitSelectionMode, message]);

    const confirmSelectionMode = useCallback(() => {
        const ids = Array.from(selectedNodeIdsRef.current);
        if (selectionMode === "group") {
            confirmCreateGroupFromNodeIds(ids);
            return;
        }
        if (selectionMode === "batch-replace") {
            const count = nodesRef.current.filter((node) => selectedNodeIdsRef.current.has(node.id) && node.type === CanvasNodeType.Image).length;
            if (!count) {
                message.warning("请至少选择一个图片节点");
                return;
            }
            setAssetPickerOpen(true);
            return;
        }
        if (selectionMode !== "batch-download") return;
        if (!ids.length) {
            message.warning("请至少选择一个节点");
            return;
        }
        const stamp = new Date().toISOString().slice(0, 19).replace(/[T:]/g, "-");
        setBatchDownloadName(`${projectTitle || "未命名画布"}-${stamp}`);
        setBatchDownloadOpen(true);
    }, [confirmCreateGroupFromNodeIds, message, projectTitle, selectionMode]);

    const confirmBatchDownload = useCallback(async () => {
        const name = batchDownloadName.trim();
        if (!name) {
            message.warning("请输入压缩包名称");
            return;
        }
        const targets = nodesRef.current.filter((node) => selectedNodeIdsRef.current.has(node.id));
        if (!targets.length) {
            setBatchDownloadOpen(false);
            exitSelectionMode();
            return;
        }
        setBatchDownloading(true);
        const hide = message.loading("正在打包选中节点…", 0);
        try {
            await exportCanvasNodes(targets, name);
            message.success(`已打包下载 ${targets.length} 个节点`);
            setBatchDownloadOpen(false);
            exitSelectionMode();
        } catch (error) {
            console.error(error);
            message.error(error instanceof Error ? error.message : "批量下载失败，请重试");
        } finally {
            hide();
            setBatchDownloading(false);
        }
    }, [batchDownloadName, exitSelectionMode, message]);

    const handleCanvasMouseDown = useCallback(
        (event: ReactPointerEvent<HTMLDivElement>) => {
            setContextMenu(null);
            setNodeCreatePosition(null);
            setToolbarNodeId(null);
            setDialogNodeId(null);
            if (pendingConnectionCreateRef.current) cancelPendingConnectionCreate();
            if (event.button !== 0) return;

            // 选择模式下框选采用追加逻辑，避免框选时清掉已经单击选中的节点。
            const world = screenToCanvas(event.clientX, event.clientY);
            const additive = selectionMode !== null || event.shiftKey;
            const nextSelectionBox = {
                startWorldX: world.x,
                startWorldY: world.y,
                currentWorldX: world.x,
                currentWorldY: world.y,
                additive,
                initialSelectedNodeIds: additive ? Array.from(selectedNodeIdsRef.current) : [],
                initialSelectedConnectionIds: additive && !selectionMode ? Array.from(selectedConnectionIdsRef.current) : [],
                includeConnections: selectionMode === null,
            };
            selectionBoxRef.current = nextSelectionBox;
            setSelectionBox(nextSelectionBox);
            if (!additive) {
                setSelectedNodeIds(new Set());
            }

            if (!additive || selectionMode) setSelectedConnectionIds(new Set());
        },
        [cancelPendingConnectionCreate, screenToCanvas, selectionMode],
    );

    // 仅处理「选中」的纯逻辑,供 body 冒泡拖拽入口与外层 capture 入口共用。
    // 返回本次点击后的单选目标 id(多选/取消时为 null),用于同步工具条。
    const selectNodeByEvent = useCallback((event: Pick<ReactMouseEvent, "shiftKey" | "metaKey" | "ctrlKey">, nodeId: string) => {
        const nextSelected = new Set(selectedNodeIdsRef.current);
        if (selectionMode) {
            if (nextSelected.has(nodeId)) nextSelected.delete(nodeId);
            else nextSelected.add(nodeId);
            setSelectedNodeIds(nextSelected);
            setToolbarNodeId(null);
            setDialogNodeId(null);
            return { nextSelected, soloId: null };
        }
        if (event.shiftKey || event.metaKey || event.ctrlKey) {
            if (nextSelected.has(nodeId)) nextSelected.delete(nodeId);
            else nextSelected.add(nodeId);
        } else if (!nextSelected.has(nodeId)) {
            nextSelected.clear();
            nextSelected.add(nodeId);
        }
        setSelectedNodeIds(nextSelected);
        const soloId = nextSelected.size === 1 && nextSelected.has(nodeId) ? nodeId : null;
        setToolbarNodeId(soloId);
        return { nextSelected, soloId };
    }, [selectionMode]);

    // capture 阶段选中:点击节点内部任意元素(含吞掉 mousedown 的 textarea/iframe)都能选中并弹出工具条。
    // 只做选中,不启动拖拽 —— 拖拽仍由 body 的 onMouseDown(冒泡)负责,故编辑器内选词不会拖动节点。
    // capture 必先于同一次事件的 body 冒泡触发,故把算好的选中集暂存,供紧随其后的拖拽入口复用,避免二次选中(shift 反选被抵消)。
    const pendingSelectionRef = useRef<Set<string> | null>(null);
    const handleNodeSelectCapture = useCallback(
        (event: ReactMouseEvent, nodeId: string) => {
            if (event.button !== 0) return;
            if (referencePickerNodeId) { event.stopPropagation(); selectNodeReference(nodeId); return; }
            setContextMenu(null);
            setHoveredNodeId(null);
            if (!event.shiftKey && !event.metaKey && !event.ctrlKey) setSelectedConnectionIds(new Set());
            const { nextSelected } = selectNodeByEvent(event, nodeId);
            pendingSelectionRef.current = nextSelected;
            if (effectiveConfig.autoFocusOnSelect && nextSelected.size === 1 && !selectionMode) focusNode(nodeId);
        },
        [effectiveConfig.autoFocusOnSelect, focusNode, referencePickerNodeId, selectNodeByEvent, selectNodeReference, selectionMode],
    );

    const handleNodeMouseDown = useCallback((event: ReactMouseEvent, nodeId: string) => {
        event.stopPropagation();
        if (selectionMode || referencePickerNodeId) {
            pendingSelectionRef.current = null;
            return;
        }
        // 选中已由 capture 阶段完成;这里只负责建立拖拽。若因故没走 capture,则兜底再选一次。
        const currentNodes = nodesRef.current;
        const nextSelected = pendingSelectionRef.current ?? selectNodeByEvent(event, nodeId).nextSelected;
        pendingSelectionRef.current = null;
        const dragIds = new Set(nextSelected);
        currentNodes.forEach((node) => {
            if (!nextSelected.has(node.id)) return;
            node.metadata?.batchChildIds?.forEach((childId) => dragIds.add(childId));
            if (node.type === CanvasNodeType.Group) {
                currentNodes.forEach((child) => {
                    if (child.metadata?.groupId === node.id) dragIds.add(child.id);
                });
            }
        });
        dragRef.current = {
            isDraggingNode: true,
            hasMoved: false,
            startX: event.clientX,
            startY: event.clientY,
            initialSelectedNodes: currentNodes.filter((node) => dragIds.has(node.id)).map((node) => ({ id: node.id, x: node.position.x, y: node.position.y })),
        };
        historyPausedRef.current = true;
        nodeDraggingRef.current = true;
        setIsNodeDragging(true);
    }, [referencePickerNodeId, selectNodeByEvent, selectionMode]);

    const finishNodeDrag = useCallback((clientX?: number, clientY?: number) => {
        if (rafRef.current) {
            cancelAnimationFrame(rafRef.current);
            rafRef.current = null;
        }
        if (!dragRef.current.isDraggingNode) return;

        const wasClick = !dragRef.current.hasMoved && dragRef.current.initialSelectedNodes.length === 1;
        const clickedNodeId = dragRef.current.initialSelectedNodes[0]?.id;
        const currentViewport = viewportRef.current;
        const dx = clientX == null ? 0 : (clientX - dragRef.current.startX) / currentViewport.k;
        const dy = clientY == null ? 0 : (clientY - dragRef.current.startY) / currentViewport.k;
        const initialPositions = dragRef.current.initialSelectedNodes;

        historyPausedRef.current = false;
        nodeDraggingRef.current = false;
        setIsNodeDragging(false);
        setDropTargetGroupId(null);
        if (dragRef.current.hasMoved && clientX != null && clientY != null) {
            const movedIds = new Set(initialPositions.map((item) => item.id));
            setNodes((prev) => {
                const moved = prev.map((node) => {
                    const initial = initialPositions.find((item) => item.id === node.id);
                    return initial ? { ...node, position: { x: initial.x + dx, y: initial.y + dy } } : node;
                });
                const targetGroup = findGroupDropTarget(movedIds, moved);
                if (targetGroup) return snapNodesIntoGroup(movedIds, moved, targetGroup);
                return moved.map((node) => {
                    if (!movedIds.has(node.id) || node.type === CanvasNodeType.Group) return node;
                    const groupId = findContainingGroupId(node, moved);
                    if (node.metadata?.groupId === groupId) return node;
                    return { ...node, metadata: { ...node.metadata, groupId } };
                });
            });
        }

        dragRef.current.isDraggingNode = false;
        dragRef.current.hasMoved = false;
        dragRef.current.initialSelectedNodes = [];
        if (wasClick && clickedNodeId && !selectionMode) {
            const clickedNode = nodesRef.current.find((node) => node.id === clickedNodeId);
            const clickedDefinition = clickedNode ? getNodeDefinition(clickedNode.type) : undefined;
            if (clickedNode?.type === CanvasNodeType.Text) {
                setDialogNodeId((current) => (current === clickedNodeId ? current : null));
            } else if (clickedDefinition?.hidePanel) {
                // 纯展示型插件节点:单击只选中,不弹下方面板
                setDialogNodeId((current) => (current === clickedNodeId ? current : null));
            } else if (clickedNode?.type !== CanvasNodeType.Group) {
                setDialogNodeId(clickedNodeId);
            }
        }
    }, [selectionMode]);

    const handleGlobalMouseMove = useCallback(
        (event: MouseEvent) => {
            const currentViewport = viewportRef.current;

            if (dragRef.current.isDraggingNode) {
                const dx = (event.clientX - dragRef.current.startX) / currentViewport.k;
                const dy = (event.clientY - dragRef.current.startY) / currentViewport.k;
                const initialPositions = dragRef.current.initialSelectedNodes;
                if (Math.abs(event.clientX - dragRef.current.startX) > 3 || Math.abs(event.clientY - dragRef.current.startY) > 3) {
                    dragRef.current.hasMoved = true;
                }

                if (rafRef.current) cancelAnimationFrame(rafRef.current);
                rafRef.current = requestAnimationFrame(() => {
                    const positions = new Map(initialPositions.map((item) => [item.id, item]));
                    const movedIds = new Set(positions.keys());
                    const next = nodesRef.current.map((node) => {
                        const initial = positions.get(node.id);
                        return initial ? { ...node, position: { x: initial.x + dx, y: initial.y + dy } } : node;
                    });
                    setDropTargetGroupId(findGroupDropTarget(movedIds, next)?.id || null);
                    setNodes(next);
                    rafRef.current = null;
                });
                return;
            }

            if (connectingParamsRef.current && !pendingConnectionCreateRef.current) {
                const dropTarget = getConnectionDropTarget(event.clientX, event.clientY, connectingParamsRef.current);
                connectionTargetNodeIdRef.current = dropTarget.nodeId;
                setConnectionTargetNodeId(dropTarget.nodeId);
                setMouseWorld(screenToCanvas(event.clientX, event.clientY));
            }
        },
        [finishNodeDrag, getConnectionDropTarget, screenToCanvas],
    );

    const handleGlobalPointerMove = useCallback(
        (event: PointerEvent) => {
            const currentSelection = selectionBoxRef.current;
            if (!currentSelection) return;

            if (event.buttons === 0) return;

            const world = screenToCanvas(event.clientX, event.clientY);
            const rectX = Math.min(currentSelection.startWorldX, world.x);
            const rectY = Math.min(currentSelection.startWorldY, world.y);
            const rectW = Math.abs(world.x - currentSelection.startWorldX);
            const rectH = Math.abs(world.y - currentSelection.startWorldY);
            const nextSelected = new Set<string>(currentSelection.additive ? currentSelection.initialSelectedNodeIds : []);
            const nextConnections = new Set(currentSelection.initialSelectedConnectionIds);

            nodesRef.current
                .filter((node) => !isHiddenBatchChild(node, nodesRef.current))
                .forEach((node) => {
                    const intersects = rectX < node.position.x + node.width && rectX + rectW > node.position.x && rectY < node.position.y + node.height && rectY + rectH > node.position.y;

                    if (intersects) nextSelected.add(node.id);
                });

            if (currentSelection.includeConnections && rectW > 0 && rectH > 0) {
                const rect = { left: rectX, top: rectY, right: rectX + rectW, bottom: rectY + rectH };
                selectableConnections.forEach(({ id, curve, bounds }) => {
                    if (connectionIntersectsRect(curve, bounds, rect)) nextConnections.add(id);
                });
            }

            const nextSelectionBox = { ...currentSelection, currentWorldX: world.x, currentWorldY: world.y };
            selectionBoxRef.current = nextSelectionBox;
            setSelectionBox(nextSelectionBox);
            setSelectedNodeIds((current) => current.size === nextSelected.size && [...current].every((id) => nextSelected.has(id)) ? current : nextSelected);
            setSelectedConnectionIds((current) => current.size === nextConnections.size && [...current].every((id) => nextConnections.has(id)) ? current : nextConnections);
        },
        [screenToCanvas, selectableConnections],
    );

    const handleGlobalMouseUp = useCallback(
        (event: MouseEvent) => {
            finishNodeDrag(event.clientX, event.clientY);

            const completedSelection = selectionBoxRef.current;
            selectionBoxRef.current = null;
            setSelectionBox(null);

            if (pendingConnectionCreateRef.current) return;

            const currentConnection = connectingParamsRef.current;
            if (currentConnection) {
                const dropTarget = getConnectionDropTarget(event.clientX, event.clientY, currentConnection);
                if (dropTarget.nodeId) {
                    connectNodes(currentConnection, dropTarget.nodeId);
                    setConnecting(null);
                } else if (dropTarget.isNearNode) {
                    setConnecting(null);
                } else {
                    setMouseWorld(screenToCanvas(event.clientX, event.clientY));
                    setPendingConnectionCreate({ connection: currentConnection, position: screenToCanvas(event.clientX, event.clientY) });
                }
            }
        },
        [connectNodes, finishNodeDrag, getConnectionDropTarget, screenToCanvas, setConnecting],
    );

    useEffect(() => {
        const cancelNodeDrag = () => finishNodeDrag();
        window.addEventListener("mousemove", handleGlobalMouseMove);
        window.addEventListener("pointerup", handleGlobalMouseUp);
        window.addEventListener("pointercancel", cancelNodeDrag);
        window.addEventListener("blur", cancelNodeDrag);
        window.addEventListener("pointermove", handleGlobalPointerMove);
        return () => {
            window.removeEventListener("mousemove", handleGlobalMouseMove);
            window.removeEventListener("pointerup", handleGlobalMouseUp);
            window.removeEventListener("pointercancel", cancelNodeDrag);
            window.removeEventListener("blur", cancelNodeDrag);
            window.removeEventListener("pointermove", handleGlobalPointerMove);
        };
    }, [finishNodeDrag, handleGlobalMouseMove, handleGlobalMouseUp, handleGlobalPointerMove]);

    const createImageFileNode = useCallback(async (file: File, position: Position) => {
        const validationError = referenceImageFileError(file);
        if (validationError) {
            message.warning(validationError);
            return;
        }
        try {
            const image = await uploadImage(file, { compress: true, title: file.name, source: "canvas-upload" });
            const size = fitUploadedImageNodeSize(image.width, image.height);
            const id = `image-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            const newNode: CanvasNodeData = {
                id,
                type: CanvasNodeType.Image,
                title: file.name,
                position: { x: position.x - size.width / 2, y: position.y - size.height / 2 },
                width: size.width,
                height: size.height,
                metadata: imageMetadata(image),
            };

            setNodes((prev) => [...prev, newNode]);
            setSelectedNodeIds(new Set([id]));
            setSelectedConnectionIds(new Set());
            setDialogNodeId(id);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "图片上传失败，请重试");
        }
    }, [fitUploadedImageNodeSize, message]);

    const createVideoFileNode = useCallback(async (file: File, position: Position) => {
        const video = await uploadMediaFile(file, "video", { title: file.name, source: "canvas-upload" });
        const size = fitNodeSize(video.width || 1280, video.height || 720, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
        const id = `video-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        setNodes((prev) => [
            ...prev,
            {
                id,
                type: CanvasNodeType.Video,
                title: file.name,
                position: { x: position.x - size.width / 2, y: position.y - size.height / 2 },
                width: size.width,
                height: size.height,
                metadata: videoMetadata(video),
            },
        ]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionIds(new Set());
        setDialogNodeId(id);
    }, []);

    const createAudioFileNode = useCallback(async (file: File, position: Position) => {
        const audio = await uploadMediaFile(file, "audio", { title: file.name, source: "canvas-upload" });
        const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
        const id = `audio-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
        setNodes((prev) => [
            ...prev,
            {
                id,
                type: CanvasNodeType.Audio,
                title: file.name,
                position: { x: position.x - spec.width / 2, y: position.y - spec.height / 2 },
                width: spec.width,
                height: spec.height,
                metadata: audioMetadata(audio),
            },
        ]);
        setSelectedNodeIds(new Set([id]));
        setSelectedConnectionIds(new Set());
    }, []);

    const createTextNodeFromClipboard = useCallback(
        (text: string) => {
            const trimmed = text.trim();
            if (!trimmed) return false;

            const node = {
                ...createCanvasNode(CanvasNodeType.Text, getCanvasCenter(), { content: trimmed, status: NODE_STATUS_SUCCESS }),
                title: trimmed.slice(0, 32) || "剪切板文本",
            };

            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([node.id]));
            setSelectedConnectionIds(new Set());
            setContextMenu(null);
            setDialogNodeId(node.id);
            return true;
        },
        [getCanvasCenter],
    );

    const pasteSystemClipboard = useCallback(async (clipboardData?: DataTransfer | null) => {
        const isImageFile = (file: File) => file.type.startsWith("image/") || /\.(png|jpe?g|gif|webp|bmp|svg)$/i.test(file.name);
        const transferredFiles = Array.from(clipboardData?.files || []);
        const itemFiles = transferredFiles.length
            ? []
            : Array.from(clipboardData?.items || [])
                  .filter((item) => item.kind === "file")
                  .map((item) => item.getAsFile())
                  .filter((file): file is File => Boolean(file));
        const imageFiles = [...transferredFiles, ...itemFiles].filter(isImageFile);

        if (imageFiles.length) {
            const center = getCanvasCenter();
            imageFiles.forEach((file, index) => void createImageFileNode(file, { x: center.x + index * 40, y: center.y + index * 40 }));
            message.success(`已从剪切板添加 ${imageFiles.length} 张图片`);
            return;
        }

        const transferredText = clipboardData?.getData("text/plain") || "";
        if (createTextNodeFromClipboard(transferredText)) {
            message.success("已从剪切板添加文本");
            return;
        }

        if (!navigator.clipboard) return;
        try {
            const items = await navigator.clipboard.read();
            const imageItem = items.find((item) => item.types.some((type) => type.startsWith("image/")));
            if (imageItem) {
                const imageType = imageItem.types.find((type) => type.startsWith("image/"));
                if (!imageType) return;
                const blob = await imageItem.getType(imageType);
                const extension = imageType.split("/")[1]?.replace("jpeg", "jpg") || "png";
                void createImageFileNode(new File([blob], `clipboard-image.${extension}`, { type: imageType }), getCanvasCenter());
                message.success("已从剪切板添加图片");
                return;
            }

            const text = await navigator.clipboard.readText();
            if (createTextNodeFromClipboard(text)) message.success("已从剪切板添加文本");
        } catch {
            // 浏览器拒绝剪切板权限或未公开文件引用时保持静默，用户仍可使用拖拽或上传按钮。
        }
    }, [createImageFileNode, createTextNodeFromClipboard, getCanvasCenter, message]);

    useEffect(() => {
        const handleKeyDown = (event: KeyboardEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement || target?.closest("[contenteditable='true'],[data-canvas-no-zoom],[data-canvas-shortcuts-ignore]")) return;

            const key = event.key.toLowerCase();
            const isModifierShortcut = event.metaKey || event.ctrlKey;

            if (isModifierShortcut && key === "c" && window.getSelection()?.toString()) return;

            if (isModifierShortcut && !event.altKey && key === "z") {
                event.preventDefault();
                if (event.shiftKey) redoCanvas();
                else undoCanvas();
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "y") {
                event.preventDefault();
                redoCanvas();
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "a") {
                event.preventDefault();
                setSelectedNodeIds(new Set(nodesRef.current.map((node) => node.id)));
                setSelectedConnectionIds(new Set(selectionMode ? [] : selectableConnections.map((connection) => connection.id)));
                setContextMenu(null);
                setSelectionBox(null);
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "c") {
                event.preventDefault();
                copySelectedNodes();
                return;
            }

            if (isModifierShortcut && !event.altKey && key === "v") {
                if (pasteCopiedNodes()) event.preventDefault();
                return;
            }

            if (event.key === "Delete" || event.key === "Backspace") {
                if (selectedNodeIdsRef.current.size || selectedConnectionIdsRef.current.size) {
                    event.preventDefault();
                    deleteSelection();
                }
            }

            if (event.key === "Escape") {
                exitSelectionMode();
                setSelectedConnectionIds(new Set());
                setContextMenu(null);
                setNodeCreatePosition(null);
                setSelectionBox(null);
                setConnecting(null);
                setHoveredNodeId(null);
                setEditingNodeId(null);
                setInfoNodeId(null);
                setCropNodeId(null);
                setMaskEditNodeId(null);
                setPendingConnectionCreate(null);
            }
        };

        const handlePaste = (event: ClipboardEvent) => {
            const target = event.target instanceof Element ? event.target : null;
            /*
             * 只跳过真正在输入内容的地方。面板、浮层上的 data-canvas-no-zoom / data-canvas-shortcuts-ignore
             * 只用于让画布不接管滚轮和快捷键；鼠标停在这些区域时按 Ctrl+V 仍然是往画布贴图，
             * 早先在这里直接 return 会导致「刚进画布粘贴无反应，点一下画布再粘贴才生效」。
             */
            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement || target?.closest("[contenteditable='true']")) return;
            event.preventDefault();
            void pasteSystemClipboard(event.clipboardData);
        };

        window.addEventListener("keydown", handleKeyDown);
        document.addEventListener("paste", handlePaste);
        return () => {
            window.removeEventListener("keydown", handleKeyDown);
            document.removeEventListener("paste", handlePaste);
        };
    }, [copySelectedNodes, deleteSelection, exitSelectionMode, pasteCopiedNodes, pasteSystemClipboard, redoCanvas, selectableConnections, selectionMode, setConnecting, undoCanvas]);

    // 画布 chunk 加载期间粘贴的图片存在根组件缓冲区里，项目数据就绪后补建成节点。
    useEffect(() => {
        if (!projectLoaded) return;
        const files = takeBufferedPasteFiles();
        if (!files.length) return;
        const center = getCanvasCenter();
        files.forEach((file, index) => void createImageFileNode(file, { x: center.x + index * 40, y: center.y + index * 40 }));
        message.success(`已从剪切板添加 ${files.length} 张图片`);
    }, [projectLoaded, createImageFileNode, getCanvasCenter, message]);

    const handleConnectStart = useCallback(
        (event: ReactMouseEvent, nodeId: string, handleType: "source" | "target") => {
            event.stopPropagation();
            setMouseWorld(screenToCanvas(event.clientX, event.clientY));
            setConnecting({ nodeId, handleType });
            connectionTargetNodeIdRef.current = null;
            setConnectionTargetNodeId(null);
            setSelectedConnectionIds(new Set());
        },
        [screenToCanvas, setConnecting],
    );

    const handleNodeResize = useCallback((nodeId: string, width: number, height: number, position?: Position) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, width, height, position: position || node.position } : node)));
    }, []);

    const handleNodeResizeStart = useCallback(() => setIsNodeResizing(true), []);
    const handleNodeResizeEnd = useCallback(() => setIsNodeResizing(false), []);

    const toggleNodeFreeResize = useCallback((nodeId: string) => {
        setNodes((prev) =>
            prev.map((node) => {
                if (node.id !== nodeId) return node;
                const freeResize = !node.metadata?.freeResize;
                if (freeResize || node.type !== CanvasNodeType.Image) return { ...node, metadata: { ...node.metadata, freeResize } };
                const ratio = (node.metadata?.naturalWidth || node.width) / (node.metadata?.naturalHeight || node.height || 1);
                const height = node.width / ratio;
                return { ...node, height, position: { x: node.position.x, y: node.position.y + node.height / 2 - height / 2 }, metadata: { ...node.metadata, freeResize } };
            }),
        );
    }, []);

    const handleNodeContentChange = useCallback((nodeId: string, content: string) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, content } } : node)));
    }, []);

    const handleNodeTitleChange = useCallback((nodeId: string, title: string) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, title } : node)));
    }, []);

    const toggleBatchExpanded = useCallback((nodeId: string) => {
        const isExpanded = Boolean(nodesRef.current.find((node) => node.id === nodeId)?.metadata?.imageBatchExpanded);
        if (isExpanded) {
            setCollapsingBatchIds((prev) => new Set(prev).add(nodeId));
            window.setTimeout(() => {
                setCollapsingBatchIds((prev) => {
                    const next = new Set(prev);
                    next.delete(nodeId);
                    return next;
                });
            }, 320);
        } else {
            setOpeningBatchIds((prev) => new Set(prev).add(nodeId));
            window.setTimeout(() => {
                setOpeningBatchIds((prev) => {
                    const next = new Set(prev);
                    next.delete(nodeId);
                    return next;
                });
            }, 260);
        }
        setNodes((prev) =>
            prev.map((node) => {
                if (node.id !== nodeId) return node;
                return { ...node, metadata: { ...node.metadata, imageBatchExpanded: !node.metadata?.imageBatchExpanded } };
            }),
        );
    }, []);

    const setBatchPrimary = useCallback((child: CanvasNodeData) => {
        const rootId = child.metadata?.batchRootId;
        if (!rootId || !child.metadata?.content) return;
        setNodes((prev) =>
            prev.map((node) =>
                node.id === rootId
                    ? {
                          ...node,
                          width: child.width,
                          height: child.height,
                          metadata: {
                              ...node.metadata,
                              content: child.metadata?.content,
                              primaryImageId: child.id,
                              naturalWidth: child.metadata?.naturalWidth,
                              naturalHeight: child.metadata?.naturalHeight,
                              freeResize: child.metadata?.freeResize,
                          },
                      }
                    : node,
            ),
        );
    }, []);

    const openTextEditor = useCallback((node: CanvasNodeData) => {
        if (node.type !== CanvasNodeType.Text) return;
        setSelectedNodeIds(new Set([node.id]));
        setSelectedConnectionIds(new Set());
        setDialogNodeId(node.id);
        setEditingNodeId(node.id);
        setEditRequestNonce((value) => value + 1);
    }, []);

    const handleNodePromptChange = useCallback((nodeId: string, prompt: string) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, prompt } } : node)));
    }, []);

    const handleConfigNodeChange = useCallback((nodeId: string, patch?: Partial<CanvasNodeData["metadata"]>) => {
        if (!patch) return;
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? applyNodeConfigPatch(node, patch) : node)));
        /*
         * 画布里改的参数同样记到个人偏好：新建节点、新建画布会沿用上次的选择，
         * 和图片创作 / 视频创作里的改动走同一套「无感记录」。
         */
        const node = nodesRef.current.find((item) => item.id === nodeId);
        const updateConfig = useConfigStore.getState().updateConfig;
        const modelKey = node?.type === CanvasNodeType.Video ? "videoModel" : node?.type === CanvasNodeType.Audio ? "audioModel" : node?.type === CanvasNodeType.Text ? "textModel" : "imageModel";
        if (typeof patch.model === "string" && patch.model) updateConfig(modelKey, patch.model);
        if (typeof patch.quality === "string") updateConfig("quality", patch.quality);
        if (typeof patch.resolution === "string") updateConfig("resolution", patch.resolution);
        if (typeof patch.size === "string") updateConfig("size", patch.size);
        if (typeof patch.background === "string") updateConfig("background", patch.background);
        if (typeof patch.count === "number" && patch.count > 0) updateConfig("canvasImageCount", String(patch.count));
        // 节点里的视频参数用的是 seconds / generateAudio / watermark 这些短键名。
        if (typeof patch.seconds === "string") updateConfig("videoSeconds", patch.seconds);
        if (typeof patch.videoMode === "string") updateConfig("videoMode", patch.videoMode);
        if (typeof patch.videoWorkflowId === "string") updateConfig("videoWorkflowId", patch.videoWorkflowId);
        if (typeof patch.generateAudio === "string") updateConfig("videoGenerateAudio", patch.generateAudio);
        if (typeof patch.watermark === "string") updateConfig("videoWatermark", patch.watermark);
        if (typeof patch.vquality === "string") updateConfig("vquality", patch.vquality);
        if (typeof patch.reasoningEffort === "string") updateConfig("reasoningEffort", patch.reasoningEffort as AiConfig["reasoningEffort"]);
    }, []);

    const downloadNodeImage = useCallback((node: CanvasNodeData) => {
        if ((node.type !== CanvasNodeType.Image && node.type !== CanvasNodeType.Video && node.type !== CanvasNodeType.Audio) || !node.metadata?.content) return;
        // 视频统一转成 H.264 预览后，原文件仍保留在 originalStorageKey；下载优先给原视频（画质最高）。
        const downloadUrl = node.type === CanvasNodeType.Video && node.metadata.originalStorageKey ? storageFileUrl(node.metadata.originalStorageKey) : node.metadata.content;
        const videoExtension = node.metadata.originalMimeType === "video/quicktime" ? "mov" : "mp4";
        saveAs(downloadUrl, `canvas-${node.type}-${node.id}.${node.type === CanvasNodeType.Video ? videoExtension : node.type === CanvasNodeType.Audio ? audioExtension(node.metadata.mimeType) : imageExtension(node.metadata.content)}`);
    }, []);

    const captureVideoNodeFrame = useCallback(
        async (nodeId: string, position: VideoFramePosition) => {
            setContextMenu(null);
            const node = nodesRef.current.find((item) => item.id === nodeId);
            const video = Array.from(containerRef.current!.querySelectorAll<HTMLVideoElement>("video[data-canvas-video]")).find((item) => item.dataset.canvasVideo === nodeId);
            if (node?.type !== CanvasNodeType.Video || !node.metadata?.content || !video) return message.error(t("canvas.videoFrames.failed"));
            try {
                const image = await uploadImage(await captureVideoFrame(node.metadata.content, position, video.currentTime));
                const size = fitNodeSize(image.width, image.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                const id = nanoid();
                const x = node.position.x + node.width + 96;
                let y = node.position.y + node.height / 2 - size.height / 2;
                while (nodesRef.current.some((item) => item.id !== node.id && item.position.x < x + size.width && item.position.x + item.width > x && item.position.y < y + size.height && item.position.y + item.height > y)) y += size.height + 24;
                const child: CanvasNodeData = {
                    id,
                    type: CanvasNodeType.Image,
                    title: t(`canvas.videoFrames.${position}Title`, { name: node.title || t("assets.kinds.video") }),
                    position: { x, y },
                    ...size,
                    metadata: imageMetadata(image),
                };
                setNodes((prev) => [...prev, child]);
                setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: id }]);
                setSelectedNodeIds(new Set([id]));
                setSelectedConnectionIds(new Set());
                setDialogNodeId(id);
                message.success(t("canvas.videoFrames.captured"));
            } catch {
                message.error(t("canvas.videoFrames.failed"));
            }
        },
        [message, t],
    );

    const saveNodeAsset = useCallback(
        async (node: CanvasNodeData) => {
            if (node.type === CanvasNodeType.Group) {
                const groupTitle = (node.title || "").trim();
                if (!groupTitle) return message.error("组名不能为空，请先编辑组名");
                if (useAssetStore.getState().assets.some((asset) => asset.kind === "group" && normalizeGroupName(asset.title) === normalizeGroupName(groupTitle))) {
                    return message.error("我的资产中已有同名组");
                }
                const data = createCanvasGroupAssetData(node, nodesRef.current, connectionsRef.current);
                if (!data) return message.error("组内没有可保存的节点");
                addAsset({ kind: "group", title: groupTitle, coverUrl: getCanvasGroupAssetCover(data), tags: [], source: "Canvas", data, metadata: { source: "canvas", groupId: node.id } });
                message.success("组已加入我的资产");
                return;
            }
            if (node.type === CanvasNodeType.Text) {
                const content = node.metadata?.content?.trim();
                if (!content) return message.error("没有可保存的文本");
                addAsset({ kind: "text", title: node.metadata?.prompt?.slice(0, 24) || "画布文本", coverUrl: "", tags: [], source: "Canvas", data: { content }, metadata: { source: "canvas", nodeId: node.id } });
                message.success("已加入我的资产");
                return;
            }
            if (node.type === CanvasNodeType.Video) {
                if (!node.metadata?.content) return message.error("没有可保存的视频");
                addAsset({
                    kind: "video",
                    title: node.metadata?.prompt?.slice(0, 24) || "画布视频",
                    coverUrl: "",
                    tags: [],
                    source: "Canvas",
                    data: { url: node.metadata.content, storageKey: node.metadata.storageKey, width: node.width, height: node.height, bytes: node.metadata.bytes || 0, mimeType: node.metadata.mimeType || "video/mp4" },
                    metadata: { source: "canvas", nodeId: node.id, prompt: node.metadata?.prompt },
                });
                message.success("已加入我的资产");
                return;
            }
            if (node.type === CanvasNodeType.Audio) {
                if (!node.metadata?.content) return message.error("没有可保存的音频");
                addAsset({ kind: "audio", title: node.metadata?.prompt?.slice(0, 24) || "画布音频", coverUrl: "", tags: [], source: "Canvas", data: { url: node.metadata.content, storageKey: node.metadata.storageKey, bytes: node.metadata.bytes || 0, mimeType: node.metadata.mimeType || "audio/mpeg", durationMs: node.metadata.durationMs }, metadata: { source: "canvas", nodeId: node.id, prompt: node.metadata?.prompt } });
                message.success("已加入我的素材");
                return;
            }
            if (!node.metadata?.content) return message.error("没有可保存的图片");
            const dataUrl = node.metadata.storageKey ? "" : node.metadata.content;
            addAsset({
                kind: "image",
                title: node.metadata?.prompt?.slice(0, 24) || "画布图片",
                coverUrl: node.metadata.content,
                tags: [],
                source: "Canvas",
                data: {
                    dataUrl,
                    storageKey: node.metadata.storageKey,
                    width: node.metadata.naturalWidth || node.width,
                    height: node.metadata.naturalHeight || node.height,
                    bytes: node.metadata.bytes || getDataUrlByteSize(dataUrl),
                    mimeType: node.metadata.mimeType || "image/png",
                },
                metadata: { source: "canvas", nodeId: node.id, prompt: node.metadata?.prompt },
            });
            message.success("已加入我的资产");
        },
        [addAsset, message],
    );

    const createImageReversePromptNodes = useCallback(
        (node: CanvasNodeData) => {
            if (node.type !== CanvasNodeType.Image || !node.metadata?.content) {
                message.warning("图片节点为空，无法反推提示词");
                return;
            }

            const gap = 96;
            const textSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Text];
            const configSpec = NODE_DEFAULT_SIZE[CanvasNodeType.Config];
            const centerY = node.position.y + node.height / 2;
            const textNode = {
                ...createCanvasNode(CanvasNodeType.Text, { x: node.position.x + node.width + gap + textSpec.width / 2, y: centerY }, { content: IMAGE_PROMPT_REVERSE_PRESET, prompt: IMAGE_PROMPT_REVERSE_PRESET, status: NODE_STATUS_SUCCESS, fontSize: 14 }),
                title: "反推提示词",
            };
            const configNode = {
                ...createCanvasNode(
                    CanvasNodeType.Config,
                    { x: textNode.position.x + textNode.width + gap + configSpec.width / 2, y: centerY },
                    {
                        generationMode: "text",
                        model: effectiveConfig.textModel || effectiveConfig.model || defaultConfig.textModel,
                        count: 1,
                        composerContent: `参考图片：@[node:${node.id}]\n任务说明：@[node:${textNode.id}]`,
                    },
                ),
                title: "反推提示词配置",
            };

            setNodes((prev) => [...prev, textNode, configNode]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: configNode.id }, { id: nanoid(), fromNodeId: textNode.id, toNodeId: configNode.id }]);
            setSelectedNodeIds(new Set([configNode.id]));
            setSelectedConnectionIds(new Set());
            setDialogNodeId(configNode.id);
            setContextMenu(null);
        },
        [effectiveConfig.model, effectiveConfig.textModel, message],
    );

    const cropImageNode = useCallback(async (node: CanvasNodeData, crop: CanvasImageCropRect) => {
        if (!node.metadata?.content) return;
        const cropped = await cropDataUrl(node.metadata.content, crop);
        const image = await uploadImage(cropped);
        const width = Math.min(node.width, Math.max(220, image.width));
        const childId = nanoid();
        const child: CanvasNodeData = {
            id: childId,
            type: CanvasNodeType.Image,
            title: "Cropped Image",
            position: { x: node.position.x + node.width + 96, y: node.position.y },
            width,
            height: width * (image.height / image.width),
            metadata: {
                ...imageMetadata(image),
                prompt: node.metadata?.prompt,
            },
        };
        setNodes((prev) => [...prev, child]);
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
        setSelectedNodeIds(new Set([childId]));
        setDialogNodeId(childId);
        setCropNodeId(null);
    }, []);

    const splitImageNode = useCallback(
        async (node: CanvasNodeData, params: CanvasImageSplitParams) => {
            if (!node.metadata?.content) return;
            setSplitNodeId(null);
            const pieces = await splitDataUrl(node.metadata.content, params);
            const gap = 16;
            const cellWidth = node.width / params.columns;
            const cellHeight = node.height / params.rows;
            const startX = node.position.x + node.width + 96;
            const startY = node.position.y;
            const childNodes = await Promise.all(
                pieces.map(async (piece) => {
                    const image = await uploadImage(piece.dataUrl);
                    const id = nanoid();
                    return {
                        id,
                        type: CanvasNodeType.Image,
                        title: `${node.title || "图片"} ${piece.row + 1}-${piece.column + 1}`,
                        position: { x: startX + piece.column * (cellWidth + gap), y: startY + piece.row * (cellHeight + gap) },
                        width: cellWidth,
                        height: cellHeight,
                        metadata: {
                            ...imageMetadata(image),
                            prompt: node.metadata?.prompt,
                        },
                    } satisfies CanvasNodeData;
                }),
            );
            setNodes((prev) => [...prev, ...childNodes]);
            setConnections((prev) => [...prev, ...childNodes.map((child) => ({ id: nanoid(), fromNodeId: node.id, toNodeId: child.id }))]);
            setSelectedNodeIds(new Set(childNodes.map((child) => child.id)));
            setSelectedConnectionIds(new Set());
            setDialogNodeId(null);
            message.success(`已切分为 ${childNodes.length} 个子节点`);
        },
        [message],
    );

    const maskEditImageNode = useCallback(
        async (node: CanvasNodeData, payload: CanvasImageMaskEditPayload) => {
            if (!node.metadata?.content) return;
            const generationConfig = { ...buildGenerationConfig(effectiveConfig, node, "image"), count: "1", size: node.metadata?.size || "auto" };
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            const userPrompt = payload.prompt.trim();
            const prompt = `只修改蒙版透明区域，其他区域保持不变。${userPrompt}`;
            const childId = nanoid();
            const operationId = nanoid();
            const source = { id: node.id, name: `${node.title || node.id}.png`, type: node.metadata.mimeType || "image/png", dataUrl: node.metadata.content, storageKey: node.metadata.storageKey };
            const generationMetadata = buildImageGenerationMetadata("edit", generationConfig, 1, [source]);
            setMaskEditNodeId(null);
            setRunningNodeId(childId);
            setNodes((prev) => [
                ...prev,
                {
                    id: childId,
                    type: CanvasNodeType.Image,
                    title: userPrompt.slice(0, 32) || "局部编辑结果",
                    position: { x: node.position.x + node.width + 96, y: node.position.y },
                    width: node.width,
                    height: node.height,
                    metadata: { prompt, status: NODE_STATUS_LOADING, ...generationMetadata, generationOperationId: operationId },
                },
            ]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
            setSelectedNodeIds(new Set([childId]));
            setSelectedConnectionIds(new Set());
            setDialogNodeId(childId);
            const controller = startGenerationRequest(childId, node.id, childId);
            try {
                await runCanvasImageGeneration({
                    targetNodeId: childId,
                    originNodeId: node.id,
                    config: generationConfig,
                    prompt,
                    references: [source],
                    mask: { id: `${node.id}-mask`, name: "mask.png", type: "image/png", dataUrl: payload.maskDataUrl },
                    signal: controller.signal,
                    operationId,
                });
            } catch (error) {
                if (controller.signal.aborted || isGenerationCanceled(error) || isGenerationUnfinishedError(error)) return;
                const errorDetails = error instanceof Error ? error.message : "局部修改失败";
                message.error(errorDetails);
                setNodes((prev) => prev.map((item) => (item.id === childId && item.metadata?.generationOperationId === operationId && !item.metadata.generationTask ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(childId, controller);
                setRunningNodeId(null);
            }
        },
        [effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, projectId, runCanvasImageGeneration, runCanvasVideoGeneration, startGenerationRequest],
    );

    const upscaleImageNode = useCallback(async (node: CanvasNodeData, params: CanvasImageUpscaleParams) => {
        if (!node.metadata?.content) return;
        setUpscaleNodeId(null);
        const upscaled = await upscaleDataUrl(node.metadata.content, params);
        const image = await uploadImage(upscaled);
        const size = fitNodeSize(image.width, image.height);
        const childId = nanoid();
        const child: CanvasNodeData = {
            id: childId,
            type: CanvasNodeType.Image,
            title: "Upscaled Image",
            position: { x: node.position.x + node.width + 96, y: node.position.y },
            width: size.width,
            height: size.height,
            metadata: {
                ...imageMetadata(image),
                prompt: node.metadata?.prompt,
            },
        };
        setNodes((prev) => [...prev, child]);
        setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
        setSelectedNodeIds(new Set([childId]));
        setDialogNodeId(childId);
    }, []);

    const generateAngleNode = useCallback(
        async (node: CanvasNodeData, params: CanvasImageAngleParams) => {
            if (!node.metadata?.content) return;
            const generationConfig = { ...buildGenerationConfig(effectiveConfig, node, "image"), count: "1" };
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            const childId = nanoid();
            const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
            const title = buildAngleLabel(params);
            const prompt = buildAnglePrompt(params);
            const generationMetadata = buildImageGenerationMetadata("edit", generationConfig, 1, [
                { id: node.id, name: `${node.title || node.id}.png`, type: node.metadata.mimeType || "image/png", dataUrl: node.metadata.content, storageKey: node.metadata.storageKey },
            ]);
            setAngleNodeId(null);
            const operationId = nanoid();
            setRunningNodeId(childId);
            setNodes((prev) => [
                ...prev,
                {
                    id: childId,
                    type: CanvasNodeType.Image,
                    title,
                    position: { x: node.position.x + node.width + 96, y: node.position.y },
                    width: imageConfig.width,
                    height: imageConfig.height,
                    metadata: { prompt, status: NODE_STATUS_LOADING, ...generationMetadata, generationOperationId: operationId },
                },
            ]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
            setSelectedNodeIds(new Set([childId]));
            setDialogNodeId(childId);
            const controller = startGenerationRequest(childId, node.id, childId);
            try {
                await runCanvasImageGeneration({
                    targetNodeId: childId,
                    originNodeId: node.id,
                    config: generationConfig,
                    prompt,
                    references: [{ id: node.id, name: `${node.title || node.id}.png`, type: node.metadata.mimeType || "image/png", dataUrl: node.metadata.content, storageKey: node.metadata.storageKey }],
                    signal: controller.signal,
                    operationId,
                });
            } catch (error) {
                if (controller.signal.aborted || isGenerationCanceled(error) || isGenerationUnfinishedError(error)) return;
                const errorDetails = error instanceof Error ? error.message : "生成失败";
                setNodes((prev) => prev.map((item) => (item.id === childId && item.metadata?.generationOperationId === operationId && !item.metadata.generationTask ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(childId, controller);
                setRunningNodeId(null);
            }
        },
        [effectiveConfig, finishGenerationRequest, openConfigDialog, projectId, runCanvasImageGeneration, startGenerationRequest],
    );

    const handleFontSizeChange = useCallback((nodeId: string, fontSize: number) => {
        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, fontSize } } : node)));
    }, []);

    const handleUploadRequest = useCallback((nodeId?: string, position?: Position) => {
        uploadTargetRef.current = { nodeId, position };
        imageInputRef.current?.click();
    }, []);

    const handleImageInputChange = useCallback(
        async (event: ReactChangeEvent<HTMLInputElement>) => {
            const files = Array.from(event.target.files || []).filter(
                (f) => f.type.startsWith("image/") || f.type.startsWith("video/") || isAudioFile(f),
            );
            if (!files.length) {
                uploadTargetRef.current = null;
                event.target.value = "";
                return;
            }

            const target = uploadTargetRef.current;
            const basePosition =
                target?.position ||
                screenToCanvas(
                    (containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2,
                    (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2,
                );
            const STAGGER = 40; // 多文件时的偏移间距

            // 如果有替换目标节点，第一个文件替换它，其余在附近新建
            if (target?.nodeId) {
                const [first, ...rest] = files;

                // 第一个文件：替换目标节点
                if (isAudioFile(first)) {
                    const audio = await uploadMediaFile(first, "audio");
                    const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === target.nodeId
                                ? {
                                      ...node,
                                      type: CanvasNodeType.Audio,
                                      title: first.name,
                                      position: { x: node.position.x + node.width / 2 - spec.width / 2, y: node.position.y + node.height / 2 - spec.height / 2 },
                                      width: spec.width,
                                      height: spec.height,
                                      metadata: { ...node.metadata, ...audioMetadata(audio), errorDetails: undefined },
                                  }
                                : node,
                        ),
                    );
                    setSelectedNodeIds(new Set([target.nodeId]));
                    setSelectedConnectionIds(new Set());
                } else if (first.type.startsWith("video/")) {
                    const video = await uploadMediaFile(first, "video");
                    const nextSize = fitNodeSize(video.width || 1280, video.height || 720, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === target.nodeId
                                ? {
                                      ...node,
                                      type: CanvasNodeType.Video,
                                      title: first.name,
                                      position: { x: node.position.x + node.width / 2 - nextSize.width / 2, y: node.position.y + node.height / 2 - nextSize.height / 2 },
                                      width: nextSize.width,
                                      height: nextSize.height,
                                      metadata: { ...node.metadata, ...videoMetadata(video), errorDetails: undefined },
                                  }
                                : node,
                        ),
                    );
                    setSelectedNodeIds(new Set([target.nodeId]));
                    setSelectedConnectionIds(new Set());
                } else {
                    const validationError = referenceImageFileError(first);
                    if (validationError) {
                        message.warning(validationError);
                        uploadTargetRef.current = null;
                        event.target.value = "";
                        return;
                    }
                    let image: UploadedImage;
                    try {
                        image = await uploadImage(first, { compress: true, source: "canvas-upload", title: first.name });
                    } catch (error) {
                        message.error(error instanceof Error ? error.message : "图片上传失败，请重试");
                        uploadTargetRef.current = null;
                        event.target.value = "";
                        return;
                    }
                    setNodes((prev) =>
                        prev.map((node) => {
                            if (node.id !== target.nodeId) return node;
                            const edge = Math.max(node.width, node.height);
                            const s = fitNodeSize(image.width, image.height, edge, edge);
                            return {
                                      ...node,
                                      type: CanvasNodeType.Image,
                                      title: first.name,
                                      position: { x: node.position.x + node.width / 2 - s.width / 2, y: node.position.y + node.height / 2 - s.height / 2 },
                                      width: s.width,
                                      height: s.height,
                                      metadata: {
                                          ...node.metadata,
                                          ...imageMetadata(image),
                                          errorDetails: undefined,
                                          freeResize: false,
                                          isBatchRoot: undefined,
                                          batchRootId: undefined,
                                          batchChildIds: undefined,
                                          batchUsesReferenceImages: undefined,
                                          generationType: undefined,
                                          model: undefined,
                                          size: undefined,
                                          quality: undefined,
                                          count: undefined,
                                          references: undefined,
                                          primaryImageId: undefined,
                                          imageBatchExpanded: undefined,
                                      },
                                  };
                        }),
                    );
                    setSelectedNodeIds(new Set([target.nodeId]));
                    setSelectedConnectionIds(new Set());
                }

                // 剩余文件：在目标节点附近新建
                for (let i = 0; i < rest.length; i++) {
                    const offsetPos = { x: basePosition.x + (i + 1) * STAGGER, y: basePosition.y + (i + 1) * STAGGER };
                    const f = rest[i];
                    if (isAudioFile(f)) {
                        void createAudioFileNode(f, offsetPos);
                    } else if (f.type.startsWith("video/")) {
                        void createVideoFileNode(f, offsetPos);
                    } else {
                        void createImageFileNode(f, offsetPos);
                    }
                }
                setDialogNodeId(target.nodeId);
            } else {
                // 无替换目标：所有文件在画布中心附近新建
                for (let i = 0; i < files.length; i++) {
                    const offsetPos = { x: basePosition.x + i * STAGGER, y: basePosition.y + i * STAGGER };
                    const f = files[i];
                    if (isAudioFile(f)) {
                        void createAudioFileNode(f, offsetPos);
                    } else if (f.type.startsWith("video/")) {
                        void createVideoFileNode(f, offsetPos);
                    } else {
                        void createImageFileNode(f, offsetPos);
                    }
                }
            }

            uploadTargetRef.current = null;
            event.target.value = "";
        },
        [createAudioFileNode, createImageFileNode, createVideoFileNode, fitUploadedImageNodeSize, message, screenToCanvas, size.height, size.width],
    );

    const handleDrop = useCallback(
        (event: ReactDragEvent<HTMLDivElement>) => {
            event.preventDefault();
            const files = Array.from(event.dataTransfer.files).filter(
                (item) => item.type.startsWith("image/") || item.type.startsWith("video/") || isAudioFile(item),
            );
            if (!files.length) return;

            const basePos = screenToCanvas(event.clientX, event.clientY);
            const STAGGER = 40;
            for (let i = 0; i < files.length; i++) {
                const pos = { x: basePos.x + i * STAGGER, y: basePos.y + i * STAGGER };
                const f = files[i];
                if (isAudioFile(f)) {
                    void createAudioFileNode(f, pos);
                } else if (f.type.startsWith("video/")) {
                    void createVideoFileNode(f, pos);
                } else {
                    void createImageFileNode(f, pos);
                }
            }
        },
        [createAudioFileNode, createImageFileNode, createVideoFileNode, screenToCanvas],
    );

    const startTitleEditing = useCallback(() => {
        setTitleDraft(projectTitle);
        setTitleEditing(true);
    }, [projectTitle]);

    const finishTitleEditing = useCallback(async () => {
        const nextTitle = titleDraft.trim();
        if (nextTitle) {
            await renameProject(projectId, nextTitle);
            setProjectTitle(nextTitle);
        }
        setTitleEditing(false);
    }, [projectId, renameProject, titleDraft]);

    const preventCanvasContextMenu = useCallback((event: ReactMouseEvent) => {
        if ((event.target as HTMLElement).closest("[data-node-id]")) return;
        event.preventDefault();
        setContextMenu(null);
    }, []);

    const handleGenerateNode = useCallback(
        async (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => {
            const sourceNode = nodesRef.current.find((node) => node.id === nodeId);
            const baseConfig = buildGenerationConfig(effectiveConfig, sourceNode, mode);
            const generationConfig = { ...baseConfig, userModelId: isUserModelValue(baseConfig.model) ? userModelIdOf(baseConfig.model) : "" };
            // 普通用户只能用用户模型：画布节点里残留的渠道模型不能直接生成。
            if (useUserStore.getState().user?.role !== "admin" && !isUserModelValue(generationConfig.model)) {
                message.warning("暂无可用模型，请联系管理员");
                return;
            }
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            // 同一节点的普通生成、重试、MJ 动作共用一把同步节点锁：在第一个 await 之前占住，
            // 避免候选解析/参考图准备期间连点创建多个任务；不同节点互不影响，可以并行。
            if (mjActionLocksRef.current.has(nodeId)) {
                message.warning("节点上还有任务在进行中，请稍候");
                return;
            }
            mjActionLocksRef.current.add(nodeId);

            // 插件节点声明了 useBuiltinPanel.writeBackToSelf:复用内置面板生成,但结果写回节点自身。
            // 目前支持 image 模式(全景等展示型节点),前缀由 useBuiltinPanel.promptPrefix 指定。
            const builtinPanel = sourceNode ? getNodeDefinition(sourceNode.type)?.useBuiltinPanel : undefined;
            if (sourceNode && builtinPanel?.writeBackToSelf && builtinPanel.mode === "image") {
                const scene = prompt.trim();
                if (!scene) return;
                const operationId = nanoid();
                setRunningNodeId(nodeId);
                const controller = startGenerationRequest(nodeId, nodeId, nodeId);
                setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, prompt: scene, model: generationConfig.model, status: NODE_STATUS_LOADING, errorDetails: undefined, generationOperationId: operationId } } : node)));
                try {
                    const fullPrompt = (builtinPanel.promptPrefix || "") + scene;
                    // 上游图片节点作为参考图(图生图);无上游则纯文生图
                    const upstreamNodes = connectionsRef.current
                        .filter((conn) => conn.toNodeId === nodeId)
                        .map((conn) => nodesRef.current.find((node) => node.id === conn.fromNodeId))
                        .filter((node): node is CanvasNodeData => Boolean(node));
                    const refs = upstreamNodes.flatMap((up) =>
                        typeof up.metadata?.content === "string" && up.metadata.content && up.type !== sourceNode.type
                            ? [{ id: up.id, name: `${up.title || up.id}.png`, type: up.metadata.mimeType || "image/png", dataUrl: up.metadata.content, bytes: up.metadata.bytes, storageKey: up.metadata.storageKey }]
                            : [],
                    );
                    const referenceError = await referenceImagesError(refs);
                    if (controller.signal.aborted) return;
                    if (referenceError) throw new Error(referenceError);
                    await runCanvasImageGeneration({ targetNodeId: nodeId, originNodeId: nodeId, config: { ...generationConfig, count: "1" }, prompt: fullPrompt, references: refs, signal: controller.signal, operationId });
                    if (!controller.signal.aborted) setDialogNodeId(null);
                } catch (error) {
                    if (!controller.signal.aborted && !isGenerationCanceled(error) && !isGenerationUnfinishedError(error)) {
                        const errorDetails = error instanceof Error ? error.message : "生成失败";
                        message.error(errorDetails);
                        setNodes((prev) => prev.map((node) => (node.id === nodeId && node.metadata?.generationOperationId === operationId && !node.metadata.generationTask ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } } : node)));
                    }
                } finally {
                    finishGenerationRequest(nodeId, controller);
                    mjActionLocksRef.current.delete(nodeId);
                    if (!controller.signal.aborted) setRunningNodeId((current) => current === nodeId ? null : current);
                }
                return;
            }

            setRunningNodeId(nodeId);
            const runController = startGenerationRequest(nodeId, nodeId, nodeId);
            let pendingChildIds: string[] = [];
            let markSourceStatus = false;
            try {
                const sourceTextContent = sourceNode?.type === CanvasNodeType.Text ? sourceNode.metadata?.content?.trim() || "" : "";
                const editingTextNode = mode === "text" && Boolean(sourceTextContent);
                const generationContext = await hydrateNodeGenerationContext(
                    buildNodeGenerationContext(nodeId, nodesRef.current, connectionsRef.current, editingTextNode ? `请根据要求修改以下文本。\n\n原文：\n${sourceTextContent}\n\n修改要求：\n${prompt}` : prompt),
                );
                const effectivePrompt = generationContext.prompt.trim();
                if (runController.signal.aborted) return;
                markSourceStatus = sourceNode?.type !== CanvasNodeType.Image && !editingTextNode;
                if (!effectivePrompt && (mode === "text" || mode === "audio")) return;
                if (markSourceStatus && mode !== "image")
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === nodeId
                                ? {
                                      ...node,
                                      metadata:
                                          sourceNode?.type === CanvasNodeType.Config
                                              ? { ...node.metadata, prompt: undefined, resolvedPrompt: effectivePrompt, status: NODE_STATUS_LOADING, errorDetails: undefined, mjAction: undefined }
                                              : { ...node.metadata, prompt, status: NODE_STATUS_LOADING, errorDetails: undefined, mjAction: undefined },
                                  }
                                : node,
                        ),
                    );

                if (mode === "image") {
                    // 候选只在这里解析一次：数量判断与实际提交复用同一份候选；候选解析失败直接抛错停止生成，
                    // 不能退回旧协议的批量数量（MJ II 一次固定 1 个任务）；子节点也不再各自重复查候选。
                    const operationId = nanoid();
                    const imagePlan = await resolveCanvasImagePlan({
                        model: generationConfig.model,
                        requestedCount: getGenerationCount(generationConfig.count),
                        channels: effectiveConfig.channels,
                        resolveCandidates: resolveUserModelCandidates,
                    });
                    if (runController.signal.aborted) return;
                    const count = imagePlan.count;
                    const isConfigNode = sourceNode?.type === CanvasNodeType.Config;
                    const isImageNode = sourceNode?.type === CanvasNodeType.Image;
                    const hasConnectedReferenceImages = generationContext.referenceImages.length > 0;
                    // 已有上游参考图的图片节点是生成结果目标，重复生成应继续覆盖该节点，不能把上一次结果当作新的唯一参考图。
                    const writeBackToImageNode = isImageNode && (!sourceNode?.metadata?.content || generationConfig.nodeRegenerateBehavior === "overwrite");
                    const sourceReference =
                        isImageNode && sourceNode?.metadata?.content && !hasConnectedReferenceImages && (!writeBackToImageNode || !sourceNode.metadata.generationType)
                            ? [{ id: sourceNode.id, name: `${sourceNode.title || sourceNode.id}.png`, type: sourceNode.metadata.mimeType || "image/png", dataUrl: sourceNode.metadata.content, bytes: sourceNode.metadata.bytes, storageKey: sourceNode.metadata.storageKey }]
                            : [];
                    const referenceImages = sourceReference.length ? sourceReference : generationContext.referenceImages;
                    const referenceError = await referenceImagesError(referenceImages);
                    if (runController.signal.aborted) return;
                    if (referenceError) {
                        message.error(referenceError);
                        return;
                    }
                    const generationType = referenceImages.length ? ("edit" as const) : ("generation" as const);
                    const generationMetadata = { ...buildImageGenerationMetadata(generationType, generationConfig, count, referenceImages), generationOperationId: operationId };
                    const parentConfig = NODE_DEFAULT_SIZE[isConfigNode ? CanvasNodeType.Config : isImageNode ? CanvasNodeType.Image : CanvasNodeType.Text];
                    const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                    const parentPosition = sourceNode?.position || { x: 0, y: 0 };
                    const gap = 96;
                    const rowGap = 36;
                    const rootId = writeBackToImageNode ? nodeId : nanoid();
                    const childIds = count > 1 ? Array.from({ length: count }, () => nanoid()) : [];
                    const targetIds = count > 1 ? childIds : [rootId];
                    pendingChildIds = writeBackToImageNode ? childIds : [rootId, ...childIds];
                    const rootNode: CanvasNodeData = {
                        id: rootId,
                        type: CanvasNodeType.Image,
                        title: effectivePrompt.slice(0, 32) || "Generated Image",
                        position: {
                            x: writeBackToImageNode ? parentPosition.x : parentPosition.x + parentConfig.width + gap,
                            y: writeBackToImageNode ? parentPosition.y : parentPosition.y + parentConfig.height / 2 - imageConfig.height / 2,
                        },
                        width: writeBackToImageNode ? sourceNode?.width || imageConfig.width : imageConfig.width,
                        height: writeBackToImageNode ? sourceNode?.height || imageConfig.height : imageConfig.height,
                        metadata: {
                            prompt: effectivePrompt,
                            status: NODE_STATUS_LOADING,
                            isBatchRoot: count > 1,
                            primaryImageId: count > 1 ? undefined : rootId,
                            batchChildIds: count > 1 ? childIds : undefined,
                            batchUsesReferenceImages: referenceImages.length > 0,
                            ...generationMetadata,
                            imageBatchExpanded: count > 1 ? true : undefined,
                        },
                    };
                    const childNodes: CanvasNodeData[] = childIds.map((id, index) => ({
                        id,
                        type: CanvasNodeType.Image,
                        title: effectivePrompt.slice(0, 32) || "Generated Image",
                        position: {
                            x: rootNode.position.x + rootNode.width + 120 + (index % 2) * (imageConfig.width + 36),
                            y: rootNode.position.y + Math.floor(index / 2) * (imageConfig.height + rowGap),
                        },
                        width: imageConfig.width,
                        height: imageConfig.height,
                        metadata: { prompt: effectivePrompt, status: NODE_STATUS_LOADING, batchRootId: count > 1 ? rootId : undefined, ...generationMetadata },
                    }));
                    const batchConnections = [...(writeBackToImageNode ? [] : [{ id: nanoid(), fromNodeId: nodeId, toNodeId: rootId }]), ...childIds.map((childId) => ({ id: nanoid(), fromNodeId: rootId, toNodeId: childId }))];

                    setNodes((prev) => [
                        ...prev.map((node) =>
                            node.id === nodeId
                                ? isConfigNode
                                    ? {
                                          ...node,
                                          metadata: { ...node.metadata, prompt: undefined, resolvedPrompt: effectivePrompt, status: NODE_STATUS_LOADING, errorDetails: undefined, mjAction: undefined, generationOperationId: operationId },
                                      }
                                    : writeBackToImageNode
                                      ? {
                                            ...node,
                                            position: rootNode.position,
                                            width: rootNode.width,
                                            height: rootNode.height,
                                            title: rootNode.title,
                                            metadata: { ...node.metadata, ...rootNode.metadata, errorDetails: undefined },
                                        }
                                      : isImageNode
                                        ? {
                                              ...node,
                                              metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS, errorDetails: undefined, mjAction: undefined, generationOperationId: operationId },
                                          }
                                        : {
                                              ...node,
                                              type: CanvasNodeType.Text,
                                              title: prompt.slice(0, 32) || "Prompt",
                                              width: parentConfig.width,
                                              height: parentConfig.height,
                                              metadata: { ...node.metadata, content: prompt, prompt, status: NODE_STATUS_SUCCESS, fontSize: 14, errorDetails: undefined, mjAction: undefined, generationOperationId: operationId },
                                          }
                                : node,
                        ),
                        ...(writeBackToImageNode ? [] : [rootNode]),
                        ...childNodes,
                    ]);
                    setConnections((prev) => [...prev, ...batchConnections]);
                    setSelectedNodeIds(new Set([nodeId]));
                    setSelectedConnectionIds(new Set());
                    setDialogNodeId(nodeId);

                    const controller = runController;
                    targetIds.forEach((targetId) => startGenerationRequest(targetId, nodeId, nodeId, controller));
                    if (count > 1) startGenerationRequest(rootId, nodeId, nodeId, controller);
                    let hasSuccess = false;
                    let pending = false;
                    let firstError = "";
                    await Promise.all(targetIds.map(async (targetId) => {
                        try {
                            await runCanvasImageGeneration({ targetNodeId: targetId, originNodeId: nodeId, config: { ...generationConfig, count: "1" }, prompt: effectivePrompt, references: referenceImages, signal: controller.signal, resolvedModels: imagePlan.models, operationId });
                            hasSuccess = true;
                        } catch (error) {
                            if (controller.signal.aborted || isGenerationCanceled(error)) return;
                            if (isGenerationUnfinishedError(error)) {
                                pending = true;
                                return;
                            }
                            const errorDetails = error instanceof Error ? error.message : "生成失败";
                            firstError ||= errorDetails;
                            setNodes((prev) => prev.map((node) => node.id === targetId && node.metadata?.generationOperationId === operationId && !node.metadata.generationTask
                                ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } } : node));
                        } finally {
                            finishGenerationRequest(targetId, controller);
                        }
                    }));
                    if (count > 1) finishGenerationRequest(rootId, controller);
                    if (controller.signal.aborted) return;
                    if (firstError) message.error(hasSuccess ? "部分图片生成失败" : firstError);
                    // 目标节点的终态只由任务写回入口决定；配置节点和批量封面自身没有 jobId。
                    if (isConfigNode || count > 1) setNodes((prev) => prev.map((node) => {
                        if (node.metadata?.generationOperationId !== operationId) return node;
                        if (isConfigNode && node.id === nodeId) return { ...node, metadata: { ...node.metadata, status: hasSuccess || pending ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: hasSuccess || pending ? undefined : firstError } };
                        if (count > 1 && node.id === rootId && !hasSuccess) return { ...node, metadata: { ...node.metadata, status: pending ? NODE_STATUS_IDLE : NODE_STATUS_ERROR, errorDetails: pending ? undefined : "全部图片生成失败" } };
                        return node;
                    }));
                    return;
                }

                if (mode === "video") {
                    const operationId = nanoid();
                    const spec = nodeSizeFromRatio(generationConfig.size, NODE_DEFAULT_SIZE[CanvasNodeType.Video].width, NODE_DEFAULT_SIZE[CanvasNodeType.Video].height) || NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                    const isEmptyVideoNode = sourceNode?.type === CanvasNodeType.Video && !sourceNode.metadata?.content;
                    const videoId = isEmptyVideoNode ? nodeId : nanoid();
                    const parent = sourceNode?.position || { x: 0, y: 0 };
                    const videoNode: CanvasNodeData = {
                        id: videoId,
                        type: CanvasNodeType.Video,
                        title: effectivePrompt.slice(0, 32) || "Generated Video",
                        position: isEmptyVideoNode ? sourceNode.position : { x: parent.x + (sourceNode?.width || spec.width) + 96, y: parent.y },
                        width: isEmptyVideoNode ? sourceNode.width : spec.width,
                        height: isEmptyVideoNode ? sourceNode.height : spec.height,
                        metadata: {
                            prompt: effectivePrompt,
                            status: NODE_STATUS_LOADING,
                            model: generationConfig.model,
                            size: generationConfig.size,
                            seconds: generationConfig.videoSeconds,
                            videoWorkflowId: generationConfig.videoWorkflowId,
                            vquality: generationConfig.vquality,
                            generateAudio: generationConfig.videoGenerateAudio,
                            watermark: generationConfig.videoWatermark,
                            references: generationReferenceUrls(generationContext),
                            generationOperationId: operationId,
                        },
                    };
                    pendingChildIds = [videoId];
                    setNodes((prev) =>
                        isEmptyVideoNode
                            ? prev.map((node) => (node.id === nodeId ? { ...node, ...videoNode } : node))
                            : [...prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS } } : node)), videoNode],
                    );
                    if (!isEmptyVideoNode) setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: nodeId, toNodeId: videoId }]);
                    const controller = startGenerationRequest(videoId, nodeId, nodeId, runController);
                    try {
                        await runCanvasVideoGeneration({
                            targetNodeId: videoId,
                            config: generationConfig,
                            prompt: effectivePrompt,
                            references: generationContext.referenceImages,
                            videoReferences: generationContext.referenceVideos,
                            audioReferences: generationContext.referenceAudios,
                            signal: controller.signal,
                            operationId,
                        });
                    } catch (error) {
                        if (controller.signal.aborted || isGenerationCanceled(error) || isGenerationUnfinishedError(error)) return;
                        const errorDetails = error instanceof Error ? error.message : "视频生成失败";
                        message.error(errorDetails);
                        setNodes((prev) => prev.map((node) => node.id === videoId && node.metadata?.generationOperationId === operationId && !node.metadata.generationTask
                            ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } } : node));
                    } finally {
                        finishGenerationRequest(videoId, controller);
                    }
                    return;
                }

                    if (mode === "audio") {
                        const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                        const isEmptyAudioNode = sourceNode?.type === CanvasNodeType.Audio && !sourceNode.metadata?.content;
                        const audioId = isEmptyAudioNode ? nodeId : nanoid();
                        const audioOperationId = nanoid();
                        const parent = sourceNode?.position || { x: 0, y: 0 };
                        const audioNode: CanvasNodeData = {
                        id: audioId,
                        type: CanvasNodeType.Audio,
                        title: effectivePrompt.slice(0, 32) || "Generated Audio",
                        position: isEmptyAudioNode ? sourceNode.position : { x: parent.x + (sourceNode?.width || spec.width) + 96, y: parent.y + ((sourceNode?.height || spec.height) - spec.height) / 2 },
                        width: isEmptyAudioNode ? sourceNode.width : spec.width,
                        height: isEmptyAudioNode ? sourceNode.height : spec.height,
                            metadata: { prompt: effectivePrompt, status: NODE_STATUS_LOADING, generationOperationId: audioOperationId, ...buildAudioGenerationMetadata(generationConfig) },
                    };
                    pendingChildIds = [audioId];
                    setNodes((prev) =>
                        isEmptyAudioNode
                            ? prev.map((node) => (node.id === nodeId ? { ...node, ...audioNode } : node))
                            : [...prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS } } : node)), audioNode],
                    );
                        if (!isEmptyAudioNode) setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: nodeId, toNodeId: audioId }]);
                        const controller = startGenerationRequest(audioId, nodeId, nodeId, runController);
                        try {
                            // 音频也走统一任务生命周期：持久化 submitId、保存 generationTask、支持按 submitId 恢复和用 jobId 取消。
                            // 和图片/视频一样先解析用户模型候选，不能把 um:<id> 虚拟值直接送进音频请求。
                            const audioModels = await resolveGenerationModels(generationConfig.model);
                            await runCanvasMediaJob(audioId, audioOperationId, controller.signal, audioModels, { kind: "audio" },
                                (model, options) => requestAudioJob({ ...generationConfig, model, userModelId: isUserModelValue(generationConfig.model) ? userModelIdOf(generationConfig.model) : "" }, effectivePrompt, options));
                        } finally {
                            finishGenerationRequest(audioId, controller);
                        }
                    return;
                }

                let streamed = "";
                const isConfigNode = sourceNode?.type === CanvasNodeType.Config;
                const textCount = isConfigNode ? getGenerationCount(generationConfig.count) : 1;
                const parentConfig = NODE_DEFAULT_SIZE[isConfigNode ? CanvasNodeType.Config : CanvasNodeType.Text];
                const textConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Text];
                const parentPosition = sourceNode?.position || { x: 0, y: 0 };
                const childIds = isConfigNode || editingTextNode ? Array.from({ length: textCount }, () => nanoid()) : [];
                pendingChildIds = childIds;
                if (isConfigNode || editingTextNode) {
                    const childNodes: CanvasNodeData[] = childIds.map((id, index) => ({
                        id,
                        type: CanvasNodeType.Text,
                        title: effectivePrompt.slice(0, 32) || "Generated Text",
                        position: {
                            x: parentPosition.x + parentConfig.width + 96,
                            y: parentPosition.y + parentConfig.height / 2 - textConfig.height / 2 + (index - (textCount - 1) / 2) * (textConfig.height + 36),
                        },
                        width: textConfig.width,
                        height: textConfig.height,
                        metadata: { prompt: effectivePrompt, status: NODE_STATUS_LOADING, fontSize: 14, model: generationConfig.model, reasoningEffort: generationConfig.reasoningEffort },
                    }));
                    setNodes((prev) => [...prev.map((node) => (node.id === nodeId && isConfigNode ? { ...node, metadata: { ...node.metadata, prompt: undefined, resolvedPrompt: effectivePrompt, status: NODE_STATUS_LOADING, errorDetails: undefined } } : node)), ...childNodes]);
                    setConnections((prev) => [...prev, ...childIds.map((childId) => ({ id: nanoid(), fromNodeId: nodeId, toNodeId: childId }))]);
                }

                const controller = runController;
                const textTargetIds = childIds.length ? childIds : [nodeId];
                textTargetIds.forEach((targetNodeId) => startGenerationRequest(targetNodeId, nodeId, nodeId, controller));
                const answers = await Promise.all(
                    textTargetIds.map((targetNodeId) => {
                        let localStreamed = "";
                        return requestImageQuestion(
                            generationConfig,
                            buildNodeResponseMessages({ ...generationContext, prompt: effectivePrompt }),
                            (text) => {
                                localStreamed = text;
                                streamed = text;
                                if (isConfigNode) return;
                                setNodes((prev) => prev.map((node) => (node.id === targetNodeId ? { ...node, type: CanvasNodeType.Text, metadata: { ...node.metadata, content: text, status: NODE_STATUS_LOADING } } : node)));
                            },
                            { signal: controller.signal },
                        )
                            .then((answer) => ({ nodeId: targetNodeId, content: answer || localStreamed }))
                            .finally(() => finishGenerationRequest(targetNodeId, controller));
                    }),
                );
                if (controller.signal.aborted) return;
                const answerByNodeId = new Map(answers.map((item) => [item.nodeId, item.content]));
                await Promise.all(answers.map((item) => registerGeneratedTextResource({ title: effectivePrompt.slice(0, 32) || "Generated Text", content: item.content, source: "canvas", metadata: { projectId, nodeId: item.nodeId, prompt: effectivePrompt } })));
                setNodes((prev) =>
                    prev.map((node) =>
                        childIds.includes(node.id)
                            ? { ...node, metadata: { ...node.metadata, content: answerByNodeId.get(node.id) || streamed, status: NODE_STATUS_SUCCESS } }
                            : node.id === nodeId && isConfigNode
                              ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS } }
                              : node.id === nodeId && !editingTextNode
                                ? {
                                      ...node,
                                      type: CanvasNodeType.Text,
                                      title: prompt.slice(0, 32) || "Generated Text",
                                      metadata: { ...node.metadata, content: answerByNodeId.get(node.id) || streamed, model: generationConfig.model, reasoningEffort: generationConfig.reasoningEffort, status: NODE_STATUS_SUCCESS },
                                  }
                                : node,
                    ),
                );
            } catch (error) {
                if (runController.signal.aborted || isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : "生成失败";
                message.error(errorDetails);
                setNodes((prev) =>
                    prev.map((node) => (node.id === nodeId || pendingChildIds.includes(node.id) ? (node.id === nodeId && !markSourceStatus ? node : { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } }) : node)),
                );
            } finally {
                finishGenerationRequest(nodeId, runController);
                mjActionLocksRef.current.delete(nodeId);
                if (!runController.signal.aborted) setRunningNodeId((current) => (current === nodeId ? null : current));
            }
        },
        [effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, projectId, runCanvasImageGeneration, runCanvasVideoGeneration, startGenerationRequest],
    );
    const runGroup = useCallback(
        async (group: CanvasNodeData) => {
            const children = nodesRef.current.filter((node) => node.metadata?.groupId === group.id && node.type !== CanvasNodeType.Group && !isHiddenBatchChild(node, nodesRef.current));
            const tasks = children.flatMap((node) => {
                if (node.metadata?.status === NODE_STATUS_LOADING || getNodeDefinition(node.type)?.Panel) return [];
                const mode =
                    getNodeDefinition(node.type)?.useBuiltinPanel?.mode ??
                    (node.type === CanvasNodeType.Text ? "text" : node.type === CanvasNodeType.Video ? "video" : node.type === CanvasNodeType.Audio ? "audio" : "image");
                const prompt = (node.metadata?.composerContent || node.metadata?.prompt || node.metadata?.resolvedPrompt || buildNodeGenerationContext(node.id, nodesRef.current, connectionsRef.current, "").prompt).trim();
                return prompt ? [handleGenerateNode(node.id, mode, prompt)] : [];
            });
            const count = tasks.length;
            if (!count) {
                message.warning("组内没有可运行的节点");
                return;
            }
            await Promise.all(tasks);
            message.success(`已批量运行 ${count} 个节点`);
        },
        [handleGenerateNode, message],
    );

    useEffect(() => {
        generateNodeRef.current = handleGenerateNode;
    }, [handleGenerateNode]);

    const handleRetryNode = useCallback(
        async (node: CanvasNodeData) => {
            if (node.metadata?.errorDetails && /REQUIRES_REVIEW|待确认/.test(node.metadata.errorDetails)) {
                message.warning("任务结果待确认，请保留任务号并联系管理员核对，不要重复提交");
                return;
            }
            // Midjourney 动作失败后的「重试」：按节点记录的原动作重新提交，
            // 不能退化成按当前配置重新生成一张普通图片。
            const action = midjourneyActionRetry(node.metadata);
            if (action && mjActionRetryRef.current) {
                await mjActionRetryRef.current(node, { customId: action.customId, label: action.label });
                return;
            }
            const sourceNode = findRetrySourceNode(node.id, nodesRef.current, connectionsRef.current) || node;
            const batchRoot = node.metadata?.batchRootId ? nodesRef.current.find((item) => item.id === node.metadata?.batchRootId) : null;
	            const savedImageMetadata = node.type === CanvasNodeType.Image ? { ...batchRoot?.metadata, ...node.metadata } : undefined;
	            const hasSavedImageMetadata = Boolean(savedImageMetadata?.generationType);
	            const savedMjSpeed: "relax" | "fast" = savedImageMetadata?.mjSpeed === "fast" ? "fast" : "relax";
            const generationConfig =
                hasSavedImageMetadata && savedImageMetadata
                    ? {
                          ...effectiveConfig,
                          model: savedImageMetadata.model || effectiveConfig.imageModel || effectiveConfig.model,
                          quality: savedImageMetadata.quality || effectiveConfig.quality,
                          resolution: savedImageMetadata.resolution || effectiveConfig.resolution,
                          size: savedImageMetadata.size || effectiveConfig.size,
	                          background: savedImageMetadata.background ?? effectiveConfig.background,
	                          count: "1",
	                          userModelId: isUserModelValue(savedImageMetadata.model || "") ? userModelIdOf(savedImageMetadata.model || "") : "",
	                          mjSpeed: savedMjSpeed,
                      }
		    : (() => {
		                          const retryConfig = { ...buildGenerationConfig(effectiveConfig, sourceNode, node.type === CanvasNodeType.Text ? "text" : node.type === CanvasNodeType.Video ? "video" : node.type === CanvasNodeType.Audio ? "audio" : "image"), count: "1" };
		                          return { ...retryConfig, userModelId: isUserModelValue(retryConfig.model) ? userModelIdOf(retryConfig.model) : "" };
		                      })();
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            // 动作重试已在上方交给 handleMjAction（它自己占锁）；普通重试在这里占同一把节点锁。
            if (mjActionLocksRef.current.has(node.id)) {
                message.warning("节点上还有任务在进行中，请稍候");
                return;
            }
            mjActionLocksRef.current.add(node.id);

            const operationId = nanoid();
            setRunningNodeId(node.id);
            const controller = startGenerationRequest(node.id, sourceNode.id, node.id);
            try {
                const context = hasSavedImageMetadata ? null : await hydrateNodeGenerationContext(buildNodeGenerationContext(sourceNode.id, nodesRef.current, connectionsRef.current, sourceNode.metadata?.prompt || node.metadata?.prompt || ""));
                if (controller.signal.aborted) return;
                const prompt = (savedImageMetadata?.prompt || context?.prompt || "").trim();
                if (!prompt) {
                    message.warning("找不到提示词，无法重试");
                    return;
                }
                const generationType = savedImageMetadata?.generationType;
                const useReferenceImages = generationType ? generationType === "edit" : Boolean(context?.referenceImages.length);
                const retryReferenceImages = hasSavedImageMetadata && savedImageMetadata ? await resolveMetadataReferences(savedImageMetadata)
                    : useReferenceImages ? (context?.referenceImages.length ? context.referenceImages : sourceNodeReferenceImages(batchRoot || sourceNode)) : [];
                if (controller.signal.aborted) return;
                setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_LOADING, errorDetails: undefined, mjAction: undefined, generationOperationId: operationId } } : item)));
                if (useReferenceImages && !retryReferenceImages) throw new Error("参考图片已丢失，无法继续重试");
                const retryImages = retryReferenceImages || [];
                if (node.type === CanvasNodeType.Text) {
                    if (!context) return;
                    let streamed = "";
                    const answer = await requestImageQuestion(generationConfig, buildNodeResponseMessages({ ...context, prompt }), (text) => {
                        streamed = text;
                        setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, type: CanvasNodeType.Text, metadata: { ...item.metadata, content: text, status: NODE_STATUS_LOADING } } : item)));
                    }, { signal: controller.signal });
                    const content = answer || streamed;
                    setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, type: CanvasNodeType.Text, metadata: { ...item.metadata, content, prompt, status: NODE_STATUS_SUCCESS } } : item)));
                    await registerGeneratedTextResource({ title: node.title || prompt.slice(0, 32) || "Generated Text", content, source: "canvas", metadata: { projectId, nodeId: node.id, prompt, retry: true } });
                    return;
                }
                if (node.type === CanvasNodeType.Video) {
                    setNodes((prev) => prev.map((item) => item.id === node.id ? { ...item, metadata: {
                        ...item.metadata, prompt, model: generationConfig.model, size: generationConfig.size, seconds: generationConfig.videoSeconds,
                        videoWorkflowId: generationConfig.videoWorkflowId, vquality: generationConfig.vquality, generateAudio: generationConfig.videoGenerateAudio, watermark: generationConfig.videoWatermark,
                    } } : item));
                    await runCanvasVideoGeneration({
                        targetNodeId: node.id,
                        config: generationConfig,
                        prompt,
                        references: retryImages,
                        videoReferences: context?.referenceVideos || [],
                        audioReferences: context?.referenceAudios || [],
                        signal: controller.signal,
                        operationId,
                    });
                    return;
                }
                if (node.type === CanvasNodeType.Audio) {
                    setNodes((prev) => prev.map((entry) => (entry.id === node.id ? { ...entry, metadata: { ...entry.metadata, prompt, model: generationConfig.model, ...buildAudioGenerationMetadata(generationConfig) } } : entry)));
                    const audioModels = await resolveGenerationModels(generationConfig.model);
                    await runCanvasMediaJob(node.id, operationId, controller.signal, audioModels, { kind: "audio" },
                        (model, options) => requestAudioJob({ ...generationConfig, model, userModelId: isUserModelValue(generationConfig.model) ? userModelIdOf(generationConfig.model) : "" }, prompt, options));
                    return;
                }

                const generationMetadata = savedImageMetadata?.generationType
                    ? {
                          generationType: savedImageMetadata.generationType,
                          model: generationConfig.model,
                          size: generationConfig.size,
                          quality: generationConfig.quality,
                          resolution: generationConfig.resolution,
                          ...(generationConfig.background ? { background: generationConfig.background } : {}),
	                          count: savedImageMetadata.count || 1,
	                          references: savedImageMetadata.references,
	                          mjSpeed: savedMjSpeed,
                      }
                    : buildImageGenerationMetadata(useReferenceImages ? "edit" : "generation", generationConfig, 1, retryImages);
                setNodes((prev) => prev.map((item) => item.id === node.id ? { ...item, type: CanvasNodeType.Image, metadata: { ...item.metadata, prompt, ...generationMetadata } } : item));
                await runCanvasImageGeneration({ targetNodeId: node.id, originNodeId: sourceNode.id, config: generationConfig, prompt, references: useReferenceImages ? retryImages : [], signal: controller.signal, operationId });
            } catch (error) {
                if (controller.signal.aborted || isGenerationCanceled(error) || isGenerationUnfinishedError(error)) return;
                const errorDetails = error instanceof Error ? error.message : "生成失败";
                message.error(errorDetails);
                setNodes((prev) => prev.map((item) => (item.id === node.id && item.metadata?.generationOperationId === operationId && !item.metadata.generationTask ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(node.id, controller);
                mjActionLocksRef.current.delete(node.id);
                if (!controller.signal.aborted) setRunningNodeId((current) => current === node.id ? null : current);
            }
        },
        [effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, projectId, runCanvasImageGeneration, runCanvasVideoGeneration, startGenerationRequest],
    );

    // Midjourney II：点击节点上的 U1–U4 / V1–V4 按钮，把动作结果写回同一个节点。
    const handleMjAction = useCallback(
        async (node: CanvasNodeData, button: { customId: string; label: string }) => {
            const taskId = node.metadata?.mj?.taskId;
            if (!taskId) return;
            const baseConfig = buildGenerationConfig(effectiveConfig, node, "image");
            const generationConfig = { ...baseConfig, count: "1", userModelId: isUserModelValue(baseConfig.model) ? userModelIdOf(baseConfig.model) : "" };
            if (useUserStore.getState().user?.role !== "admin" && !isUserModelValue(generationConfig.model)) {
                message.warning("暂无可用模型，请联系管理员");
                return;
            }
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }
            // 同一个节点的动作提交必须串行：候选解析与建任务都是异步的，只靠 generationTask 检查会留下窗口，
            // 连点两次就可能各建一个任务。这里在第一个 await 之前占锁并把节点置为 loading，按钮同时禁用。
            if (mjActionLocksRef.current.has(node.id) || nodesRef.current.some((item) => item.id === node.id && ((item.metadata?.generationTask && !item.metadata?.generationCancellationPending) || item.metadata?.status === NODE_STATUS_LOADING))) {
                message.warning("节点上还有任务在进行中，请稍候");
                return;
            }
            mjActionLocksRef.current.add(node.id);
            const operationId = nanoid();
            const originalMetadata = nodesRef.current.find((item) => item.id === node.id)?.metadata;
            // 记录本次动作来源：失败后节点的「重试」按原动作重新提交，而不是按当前配置重新生图。
            setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_LOADING, generationTask: undefined, generationCancellationPending: false, generationSubmissionPending: false, errorDetails: undefined, mjAction: { taskId, customId: button.customId, label: button.label }, generationOperationId: operationId } } : item)));
            const controller = startGenerationRequest(node.id, node.id, node.id);
            setRunningNodeId(node.id);
            try {
                const models = await resolveGenerationModels(generationConfig.model);
                if (controller.signal.aborted) return;
                // 动作由服务端回源，只尝试一个候选。
                await runCanvasMediaJob(node.id, operationId, controller.signal, models.slice(0, 1), { kind: "image" },
                    (model, options) => requestMidjourneyActionJob({ ...generationConfig, model }, taskId, button.customId, options));
            } catch (error) {
                if (!controller.signal.aborted && !isGenerationCanceled(error) && !isGenerationUnfinishedError(error)) message.error(error instanceof Error ? error.message : "生成失败");
            } finally {
                finishGenerationRequest(node.id, controller);
                mjActionLocksRef.current.delete(node.id);
                if (!controller.signal.aborted) setRunningNodeId((current) => (current === node.id ? null : current));
                // 候选阶段停止或提交被拒：只还原本次尚未绑定任务的节点，不覆盖已接管的任务。
                setNodes((prev) => prev.map((item) => {
                    const md = item.metadata;
                    if (item.id !== node.id || md?.generationOperationId !== operationId || md.generationTask || md.generationCancellationPending || md.status !== NODE_STATUS_LOADING) return item;
                    return { ...item, metadata: { ...md, generationSubmissionPending: false, status: originalMetadata?.status || NODE_STATUS_SUCCESS, errorDetails: originalMetadata?.errorDetails, mjAction: originalMetadata?.mjAction, generationOperationId: originalMetadata?.generationCancellationPending ? undefined : originalMetadata?.generationOperationId } };
                }));
            }
        },
        [effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, runCanvasMediaJob, startGenerationRequest],
    );

    useEffect(() => {
        mjActionRetryRef.current = handleMjAction;
        return () => {
            mjActionRetryRef.current = null;
        };
    }, [handleMjAction]);

    const refreshCanvasGenerationTask = useCallback(
        (node: CanvasNodeData) => {
            if (!node.metadata?.generationTask) return;
            void pollCanvasGenerationTask(node.id, true);
        },
        [pollCanvasGenerationTask],
    );

    const generateImageFromTextNode = useCallback(
        (node: CanvasNodeData) => {
            const prompt = (node.metadata?.content || node.metadata?.prompt || "").trim();
            if (!prompt) {
                message.warning("文本节点为空，无法生图");
                return;
            }
            const sourceNode = nodesRef.current.find((item) => item.id === node.id);
            if (!sourceNode) return;
            const nodeSize = getNodeSpec(CanvasNodeType.Config);
            const configNode = createCanvasNode(
                CanvasNodeType.Config,
                {
                    x: sourceNode.position.x + sourceNode.width + 96 + nodeSize.width / 2,
                    y: sourceNode.position.y + sourceNode.height / 2,
                },
                {
                    prompt: "",
                    model: effectiveConfig.imageModel || effectiveConfig.model,
                    resolution: effectiveConfig.resolution,
                    size: effectiveConfig.size,
                    count: getGenerationCount(effectiveConfig.canvasImageCount || effectiveConfig.count),
                },
            );
            const connection = { id: nanoid(), fromNodeId: sourceNode.id, toNodeId: configNode.id };
            const nextNodes = nodesRef.current.map((item) => (item.id === sourceNode.id ? { ...item, metadata: { ...item.metadata, content: prompt, prompt, status: NODE_STATUS_SUCCESS } } : item)).concat(configNode);
            const nextConnections = [...connectionsRef.current, connection];
            nodesRef.current = nextNodes;
            connectionsRef.current = nextConnections;
            setNodes(nextNodes);
            setConnections(nextConnections);
            setSelectedNodeIds(new Set([configNode.id]));
            setSelectedConnectionIds(new Set());
            setDialogNodeId(configNode.id);
        },
        [effectiveConfig.canvasImageCount, effectiveConfig.count, effectiveConfig.imageModel, effectiveConfig.model, effectiveConfig.resolution, effectiveConfig.size, message],
    );

    const insertAssistantImage = useCallback(
        async (image: CanvasAssistantImage) => {
            const storedImage = image.storageKey ? { url: image.dataUrl, storageKey: image.storageKey, width: 1, height: 1, bytes: 0, mimeType: "image/png" } : await uploadImage(image.dataUrl);
            const meta = storedImage.width === 1 && storedImage.height === 1 ? await readImageMeta(storedImage.url) : storedImage;
            const config = fitNodeSize(meta.width, meta.height);
            const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
            const id = `image-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
            const node: CanvasNodeData = {
                id,
                type: CanvasNodeType.Image,
                title: image.prompt.slice(0, 32) || "Generated Image",
                position: { x: center.x - config.width / 2, y: center.y - config.height / 2 },
                width: config.width,
                height: config.height,
                metadata: { ...imageMetadata({ ...storedImage, width: meta.width, height: meta.height }), prompt: image.prompt },
            };

            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([id]));
            setSelectedConnectionIds(new Set());
            setDialogNodeId(id);
        },
        [screenToCanvas, size.height, size.width],
    );

    const insertAssistantText = useCallback(
        (text: string, title?: string) => {
            const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
            const node = {
                ...createCanvasNode(CanvasNodeType.Text, center, { content: text, status: NODE_STATUS_SUCCESS }),
                title: title || text.slice(0, 32) || "Assistant Text",
            };

            setNodes((prev) => [...prev, node]);
            setSelectedNodeIds(new Set([node.id]));
            setSelectedConnectionIds(new Set());
        },
        [screenToCanvas, size.height, size.width],
    );

    const handleBatchReplaceAssets = useCallback(
        async (payloads: InsertAssetPayload[]) => {
            const targets = Array.from(selectedNodeIdsRef.current).map((id) => nodesRef.current.find((node) => node.id === id)).filter((node): node is CanvasNodeData => node?.type === CanvasNodeType.Image);
            const images = payloads.filter((payload): payload is Extract<InsertAssetPayload, { kind: "image" }> => payload.kind === "image").slice(0, targets.length);
            if (images.length !== targets.length) {
                message.warning(`请选择 ${targets.length} 张图片`);
                return;
            }
            const replacements = await Promise.all(
                targets.map(async (node, index) => {
                    const image = images[index];
                    const url = await resolveImageUrl(image.storageKey, image.dataUrl);
                    const width = image.width || node.width;
                    const height = image.height || node.height;
                    const size = fitNodeSize(width, height, Math.max(node.width, node.height), Math.max(node.width, node.height));
                    return { node, image, url, size };
                }),
            );
            setNodes((prev) =>
                prev.map((node) => {
                    const replacement = replacements.find((item) => item.node.id === node.id);
                    if (!replacement) return node;
                    const { image, url, size } = replacement;
                    return {
                        ...node,
                        title: image.title,
                        position: { x: node.position.x + node.width / 2 - size.width / 2, y: node.position.y + node.height / 2 - size.height / 2 },
                        width: size.width,
                        height: size.height,
                        metadata: { ...node.metadata, content: url, storageKey: image.storageKey, status: NODE_STATUS_SUCCESS, naturalWidth: image.width, naturalHeight: image.height, bytes: image.bytes, mimeType: image.mimeType, errorDetails: undefined },
                    };
                }),
            );
            setAssetPickerOpen(false);
            exitSelectionMode();
            message.success(`已替换 ${replacements.length} 张参考图`);
        },
        [exitSelectionMode, fitNodeSize, message],
    );

    const handleAssetInsert = useCallback(
        (payload: InsertAssetPayload) => {
            if (payload.kind === "group") {
                const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
                const groupAsset = instantiateCanvasGroupAsset(payload.data, center);
                if (!groupAsset) {
                    message.error("组资产数据无效");
                    return;
                }
                setNodes((prev) => [...prev, ...groupAsset.nodes, groupAsset.group]);
                setConnections((prev) => [...prev, ...groupAsset.connections]);
                setSelectedNodeIds(new Set([groupAsset.group.id]));
                setSelectedConnectionIds(new Set());
                setToolbarNodeId(groupAsset.group.id);
            } else if (payload.kind === "text") {
                insertAssistantText(payload.content, payload.title);
            } else if (payload.kind === "video") {
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Video];
                const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
                const id = `video-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                const nextSize = fitNodeSize(payload.width || spec.width, payload.height || spec.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                setNodes((prev) => [
                    ...prev,
                    {
                        id,
                        type: CanvasNodeType.Video,
                        title: payload.title,
                        position: { x: center.x - nextSize.width / 2, y: center.y - nextSize.height / 2 },
                        width: nextSize.width,
                        height: nextSize.height,
                        metadata: { content: payload.url, storageKey: payload.storageKey, status: NODE_STATUS_SUCCESS, naturalWidth: payload.width, naturalHeight: payload.height },
                    },
                ]);
                setSelectedNodeIds(new Set([id]));
            } else if (payload.kind === "audio") {
                const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                const center = screenToCanvas((containerRef.current?.getBoundingClientRect().left || 0) + size.width / 2, (containerRef.current?.getBoundingClientRect().top || 0) + size.height / 2);
                const id = `audio-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
                setNodes((prev) => [...prev, { id, type: CanvasNodeType.Audio, title: payload.title, position: { x: center.x - spec.width / 2, y: center.y - spec.height / 2 }, width: spec.width, height: spec.height, metadata: { content: payload.url, storageKey: payload.storageKey, status: NODE_STATUS_SUCCESS, durationMs: payload.durationMs } }]);
                setSelectedNodeIds(new Set([id]));
            } else {
                insertAssistantImage({ id: `asset-${Date.now()}`, prompt: payload.title, dataUrl: payload.dataUrl, storageKey: payload.storageKey });
            }
            setAssetPickerOpen(false);
        },
        [insertAssistantImage, insertAssistantText, message, screenToCanvas, size.height, size.width],
    );

    // --- 传给 CanvasNode 的回调/渲染函数统一 memo 化 ---
    // CanvasNode 是 React.memo,但只要这些 prop 每次渲染都是新引用,memo 就失效,
    // 导致点击/悬停/移动视角时全部节点跟着重渲染(markdown 尤其明显)。全部 useCallback 后,
    // 未变化的节点不再重渲染。依赖里的 map/handler 均已 memo 化,纯交互时保持稳定。
    const handleNodeHoverStart = useCallback((nodeId: string) => {
        if (nodeDraggingRef.current) return;
        setHoveredNodeId(nodeId);
    }, []);
    const handleNodeHoverEnd = useCallback((nodeId: string) => {
        setHoveredNodeId((current) => (current === nodeId ? null : current));
    }, []);
    const handleNodeRetry = useCallback((node: CanvasNodeData) => void handleRetryNode(node), [handleRetryNode]);
    const handleNodeContextMenu = useCallback((event: ReactMouseEvent, nodeId: string) => {
        event.preventDefault();
        event.stopPropagation();
        setContextMenu({ type: "node", x: event.clientX, y: event.clientY, nodeId });
    }, []);

    const renderNodePanel = useCallback(
        (panelNode: CanvasNodeData) =>
            getNodeDefinition(panelNode.type)?.Panel ? (
                renderPluginPanel(panelNode)
            ) : panelNode.type === CanvasNodeType.Config ? (
                <CanvasConfigComposer
                    nodeId={panelNode.id}
                    nodes={nodes}
                    connectedNodes={connectedNodesByNodeId.get(panelNode.id) || []}
                    onDisconnectReference={disconnectNodeReference}
                    onStartReferenceSelection={startNodeReferenceSelection}
                    value={panelNode.metadata?.composerContent ?? panelNode.metadata?.prompt ?? ""}
                    inputs={configInputsById.get(panelNode.id) || []}
                    onChange={(composerContent) => handleConfigNodeChange(panelNode.id, { composerContent })}
                    onClose={() => setDialogNodeId(null)}
                />
            ) : (
                <CanvasNodePromptPanel
                    node={panelNode}
                    nodes={nodes}
                    connections={connections}
                    connectedNodes={connectedNodesByNodeId.get(panelNode.id) || []}
                    onDisconnectReference={disconnectNodeReference}
                    onStartReferenceSelection={startNodeReferenceSelection}
                    isRunning={runningNodeId === panelNode.id}
                    mentionReferences={mentionReferencesByNodeId.get(panelNode.id) || EMPTY_REFERENCES}
                    onPromptChange={handleNodePromptChange}
                    onConfigChange={handleConfigNodeChange}
                    onGenerate={handleGenerateNode}
                    onStop={confirmStopGeneration}
                    modeOverride={getNodeDefinition(panelNode.type)?.useBuiltinPanel?.mode}
                    onImageSettingsOpenChange={(open) => {
                        setNodeImageSettingsOpen(open);
                        if (open) setToolbarNodeId(null);
                    }}
                />
            ),
        [connectedNodesByNodeId, connections, disconnectNodeReference, startNodeReferenceSelection, nodes, configInputsById, confirmStopGeneration, handleConfigNodeChange, handleGenerateNode, handleNodePromptChange, mentionReferencesByNodeId, renderPluginPanel, runningNodeId],
    );

    const renderNodeContentPanel = useCallback(
        (contentNode: CanvasNodeData) => (
            <CanvasConfigNodePanel
                node={contentNode}
                nodes={nodes}
                connections={connections}
                isRunning={runningNodeId === contentNode.id}
                inputSummary={getInputSummary(configInputsById.get(contentNode.id) || [])}
                onConfigChange={handleConfigNodeChange}
                onComposerToggle={() => setDialogNodeId((current) => (current === contentNode.id ? null : contentNode.id))}
                onStop={confirmStopGeneration}
                onGenerate={(nodeId) => {
                    const target = nodesRef.current.find((item) => item.id === nodeId);
                    void handleGenerateNode(nodeId, target?.metadata?.generationMode || "image", target?.metadata?.composerContent ?? target?.metadata?.prompt ?? "");
                }}
            />
        ),
        [configInputsById, confirmStopGeneration, connections, handleConfigNodeChange, handleGenerateNode, nodes, runningNodeId],
    );

    if (!projectLoaded) return <CanvasRefreshShell />;

    return (
        <main className="relative flex h-full min-h-0 overflow-hidden" style={{ background: theme.canvas.background, color: theme.node.text }}>
            {referencePickerNodeId ? <button type="button" className="absolute left-1/2 top-5 z-[80] -translate-x-1/2 rounded-xl px-4 py-2 text-sm" style={{ background: theme.toolbar.panel, color: theme.node.text }} onClick={exitNodeReferenceSelection}>点击节点添加参考 · 点击完成 / Esc 退出</button> : null}
            {hoverPreviewNodeId && nodeById.get(hoverPreviewNodeId)?.type === CanvasNodeType.Image ? <div className="pointer-events-none absolute bottom-24 left-80 z-[80] max-h-[60vh] max-w-[50vw] overflow-hidden rounded-xl"><img src={nodeById.get(hoverPreviewNodeId)?.metadata?.content} alt="" className="max-h-[60vh] max-w-[50vw] object-contain" /></div> : null}
            {/* 侧栏收起时在画布左边缘留一个把手，鼠标移上去自动展开。 */}
            {!sidePanelOpen ? (
                <button
                    type="button"
                    aria-label="展开侧栏"
                    onMouseEnter={openSidePanel}
                    onClick={openSidePanel}
                    className="absolute left-0 top-1/2 z-[90] -translate-y-1/2 rounded-r-lg border border-l-0 border-line px-1.5 py-3 shadow-sm transition hover:opacity-90"
                    style={{ background: theme.toolbar.panel, color: theme.node.text }}
                >
                    <span className="block text-xs tracking-[0.2em] [writing-mode:vertical-rl]">展开侧栏</span>
                </button>
            ) : null}
            <CanvasSidePanel nodes={nodes} selectedNodeIds={selectedNodeIds} onFocusNode={focusNode} onPreviewNode={setPreviewNodeId} onHoverNode={setHoverPreviewNodeId} onInsertAsset={handleAssetInsert} />
            <section className="relative min-w-0 flex-1 overflow-hidden">
                <CanvasTopBar
                    title={projectTitle}
                    titleDraft={titleDraft}
                    isTitleEditing={titleEditing}
                    onTitleDraftChange={setTitleDraft}
                    onStartTitleEditing={startTitleEditing}
                    onFinishTitleEditing={finishTitleEditing}
                    onCancelTitleEditing={() => setTitleEditing(false)}
                    onOpenPlugins={() => setPluginManagerOpen(true)}
                    agentOpen={agentPanelOpen}
                    compactAgentStatus={{ connected: localAgentConnected, enabled: localAgentEnabled, activity: localAgentActivity }}
                    onToggleAgent={toggleAgentPanel}
                />

                <InfiniteCanvas
                    tool={canvasTool}
                    containerRef={containerRef}
                    viewport={viewport}
                    backgroundMode={backgroundMode}
                    onViewportChange={(next) => {
                        setViewport(next);
                        setContextMenu(null);
                    }}
                    onCanvasMouseDown={handleCanvasMouseDown}
                    onCanvasDeselect={deselectCanvas}
                    onCanvasDoubleClick={(event) => {
                        setContextMenu(null);
                        setNodeCreatePosition(screenToCanvas(event.clientX, event.clientY));
                    }}
                    onContextMenu={preventCanvasContextMenu}
                    onDrop={handleDrop}
                >
                    <svg className="absolute left-0 top-0 h-[10000px] w-[10000px] overflow-visible" style={{ pointerEvents: "none", transform: "translateZ(0)", zIndex: 0 }}>
                        {connections
                            .filter((connection) => {
                                const from = nodeById.get(connection.fromNodeId);
                                const to = nodeById.get(connection.toNodeId);
                                if (!from || !to || isHiddenBatchConnectionEndpoint(from, nodes) || isHiddenBatchConnectionEndpoint(to, nodes)) return false;
                                const padding = Math.max(Math.abs(to.position.x - from.position.x) * 0.5, 100);
                                const left = -viewport.x / viewport.k;
                                const top = -viewport.y / viewport.k;
                                return Math.max(from.position.x + from.width, to.position.x + to.width) + padding >= left && Math.min(from.position.x, to.position.x) - padding <= left + size.width / viewport.k && Math.max(from.position.y + from.height, to.position.y + to.height) >= top && Math.min(from.position.y, to.position.y) <= top + size.height / viewport.k;
                            })
                            .map((connection) => {
                                const from = nodeById.get(connection.fromNodeId);
                                const to = nodeById.get(connection.toNodeId);
                                if (!from || !to) return null;

                                return (
                                    <ConnectionPath
                                        key={connection.id}
                                        connection={connection}
                                        from={from}
                                        to={to}
                                        active={selectedConnectionIds.has(connection.id) || relatedHighlight.connectionIds.has(connection.id)}
                                        onSelect={(event) => {
                                            if (selectionMode) return;
                                            const additive = event.shiftKey || event.metaKey || event.ctrlKey;
                                            setSelectedConnectionIds((current) => {
                                                if (!additive) return new Set([connection.id]);
                                                const next = new Set(current);
                                                if (next.has(connection.id)) next.delete(connection.id);
                                                else next.add(connection.id);
                                                return next;
                                            });
                                            if (!additive) setSelectedNodeIds(new Set());
                                            setToolbarNodeId(null);
                                            setDialogNodeId(null);
                                            setContextMenu(null);
                                        }}
                                        onContextMenu={(event) => {
                                            if (!selectedConnectionIds.has(connection.id)) {
                                                setSelectedConnectionIds(new Set([connection.id]));
                                                setSelectedNodeIds(new Set());
                                            }
                                            setContextMenu({ type: "connection", x: event.clientX, y: event.clientY, connectionId: connection.id });
                                        }}
                                    />
                                );
                            })}
                        {connectingParams ? <ActiveConnectionPath node={nodeById.get(connectingParams.nodeId)} handle={connectingParams} mouseWorld={mouseWorld} target={connectionTargetNodeId ? nodeById.get(connectionTargetNodeId) : undefined} /> : null}
                    </svg>

                    {visibleNodes.map((node) => (
                        <CanvasNode
                            key={node.id}
                            data={node}
                            scale={viewport.k}
                            isSelected={selectedNodeIds.has(node.id)}
                            isRelated={relatedHighlight.nodeIds.has(node.id)}
                            isFocusRelated={activeNodeId === node.id}
                            isConnectionTarget={connectionTargetNodeId === node.id}
                            isConnecting={Boolean(connectingParams)}
                            editRequestNonce={editingNodeId === node.id ? editRequestNonce : 0}
                            showPanel={dialogNodeId === node.id && !referencePickerNodeId && !isNodeResizing && !selectionMode && !selectionBox && !getNodeDefinition(node.type)?.hidePanel}
                            selectionMode={selectionMode !== null}
                            batchCount={batchChildCountById.get(node.id) || 0}
                            groupChildCount={groupChildCountById.get(node.id) || 0}
                            isGroupDropTarget={dropTargetGroupId === node.id}
                            batchExpanded={Boolean(node.metadata?.imageBatchExpanded)}
                            batchClosing={Boolean(node.metadata?.batchRootId && collapsingBatchIds.has(node.metadata.batchRootId))}
                            batchOpening={openingBatchIds.has(node.id)}
                            batchRecovering={collapsingBatchIds.has(node.id)}
                            batchMotion={batchMotionById.get(node.id)}
                            showImageInfo={showImageInfo}
                            mentionReferences={mentionReferencesByNodeId.get(node.id) || EMPTY_REFERENCES}
                            pluginHost={pluginHost}
                            registryVersion={nodeRegistryVersion}
                            renderPanel={renderNodePanel}
                            renderNodeContent={renderNodeContentPanel}
                            onMouseDown={handleNodeMouseDown}
                            onDoubleClickNode={selectionMode ? undefined : focusNode}
                            onSelectCapture={handleNodeSelectCapture}
                            onHoverStart={handleNodeHoverStart}
                            onHoverEnd={handleNodeHoverEnd}
                            onConnectStart={handleConnectStart}
                            onResizeStart={handleNodeResizeStart}
                            onResize={handleNodeResize}
                            onResizeEnd={handleNodeResizeEnd}
                            onContentChange={handleNodeContentChange}
                            onTitleChange={handleNodeTitleChange}
                            onToggleBatch={toggleBatchExpanded}
                            onSetBatchPrimary={setBatchPrimary}
                            onRetry={handleNodeRetry}
                            onRefreshTask={refreshCanvasGenerationTask}
                            onGenerateImage={generateImageFromTextNode}
                            onContextMenu={handleNodeContextMenu}
                        />
                    ))}

                    {selectionBox ? (
                        <div
                            className="pointer-events-none absolute z-[100] border"
                            style={{
                                left: Math.min(selectionBox.startWorldX, selectionBox.currentWorldX),
                                top: Math.min(selectionBox.startWorldY, selectionBox.currentWorldY),
                                width: Math.abs(selectionBox.currentWorldX - selectionBox.startWorldX),
                                height: Math.abs(selectionBox.currentWorldY - selectionBox.startWorldY),
                                borderColor: theme.canvas.selectionStroke,
                                background: theme.canvas.selectionFill,
                            }}
                        />
                    ) : null}
                    {pendingConnectionCreate ? <ConnectionCreateMenu pending={pendingConnectionCreate} onCreate={(type) => createConnectedNode(type, pendingConnectionCreate)} onClose={cancelPendingConnectionCreate} /> : null}
                    {nodeCreatePosition ? (
                        <NodeCreateMenu
                            position={nodeCreatePosition}
                            onCreate={(type) => {
                                createNode(type, nodeCreatePosition);
                                setNodeCreatePosition(null);
                            }}
                            onClose={() => setNodeCreatePosition(null)}
                        />
                    ) : null}
                </InfiniteCanvas>

                <CanvasNodeHoverToolbar
                    node={referencePickerNodeId || selectionMode || isNodeDragging || isNodeResizing || nodeImageSettingsOpen ? null : toolbarNode}
                    viewport={viewport}
                    extraTools={toolbarNode ? buildNodeToolbarItems(toolbarNode) : undefined}
                    onKeep={keepNodeToolbar}
                    onLeave={hideNodeToolbar}
                    onInfo={(node) => setInfoNodeId(node.id)}
                    onEditText={openTextEditor}
                    onDecreaseFont={(node) => handleFontSizeChange(node.id, Math.max(10, (node.metadata?.fontSize || 14) - 2))}
                    onIncreaseFont={(node) => handleFontSizeChange(node.id, Math.min(32, (node.metadata?.fontSize || 14) + 2))}
                    onToggleDialog={(node) => setDialogNodeId((current) => (current === node.id ? null : node.id))}
                    onGenerateImage={generateImageFromTextNode}
                    onUpload={(node) => handleUploadRequest(node.id)}
                    onDownload={downloadNodeImage}
                    onSaveAsset={(node) => void saveNodeAsset(node)}
                    onMaskEdit={(node) => setMaskEditNodeId(node.id)}
                    onCrop={(node) => setCropNodeId(node.id)}
                    onSplit={(node) => setSplitNodeId(node.id)}
                    onUpscale={(node) => setUpscaleNodeId(node.id)}
                    onSuperResolve={(node) => setSuperResolveNodeId(node.id)}
                    onAngle={(node) => setAngleNodeId(node.id)}
                    onViewImage={(node) => setPreviewNodeId(node.id)}
                    onReversePrompt={createImageReversePromptNodes}
                    onRetry={(node) => void handleRetryNode(node)}
                    onMjAction={(node, button) => void handleMjAction(node, button)}
                    onToggleFreeResize={(node) => toggleNodeFreeResize(node.id)}
                    onRunGroup={(node) => void runGroup(node)}
                    onDissolveGroup={(node) => dissolveGroup(node.id)}
                    onDelete={(node) => deleteNodes(new Set([node.id]))}
                />

                {selectionMode ? (
                    <CanvasSelectionToolbar mode={selectionMode} selectedCount={selectionMode === "batch-replace" ? replaceableSelectedCount : selectedNodeIds.size} onExit={exitSelectionMode} onConfirm={confirmSelectionMode} />
                ) : null}

                {!selectionMode ? <CanvasToolbar
                    selectedCount={selectedNodeIds.size}
                    selectedConnectionCount={selectedConnectionIds.size}
                    onFocusSelected={() => { const node = nodesRef.current.find((item) => selectedNodeIds.has(item.id)); if (node) focusNode(node.id); }}
                    canvasTool={canvasTool}
                    groupingActive={isGrouping}
                    batchDownloadMode={batchDownloadMode}
                    batchReplaceMode={batchReplaceMode}
                    canUndo={historyState.canUndo}
                    canRedo={historyState.canRedo}
                    backgroundMode={backgroundMode}
                    showImageInfo={showImageInfo}
                    onAddImage={() => createNode(CanvasNodeType.Image)}
                    onAddVideo={() => createNode(CanvasNodeType.Video)}
                    onAddAudio={() => createNode(CanvasNodeType.Audio)}
                    onAddText={() => createNode(CanvasNodeType.Text)}
                    onAddConfig={() => createNode(CanvasNodeType.Config)}
                    onAddGroup={toggleGrouping}
                    onBatchDownload={handleBatchDownload}
                    onBatchReplace={handleBatchReplace}
                    onAddExtensionNode={(type) => createNode(type)}
                    onUndo={undoCanvas}
                    onRedo={redoCanvas}
                    onUpload={() => handleUploadRequest()}
                    onDelete={deleteSelection}
                    onClear={() => setClearConfirmOpen(true)}
                    onCanvasToolChange={setCanvasTool}
                    onBackgroundModeChange={setBackgroundMode}
                    onShowImageInfoChange={setShowImageInfo}
                /> : null}

                {isMiniMapOpen ? <Minimap nodes={nodes} viewport={viewport} viewportSize={size} onViewportChange={setViewport} /> : null}

                <CanvasZoomControls scale={viewport.k} onScaleChange={setZoomScale} onReset={resetViewport} isMiniMapOpen={isMiniMapOpen} onToggleMiniMap={() => setIsMiniMapOpen((value) => !value)} />

                {contextMenu ? (
                    <CanvasNodeContextMenu canCaptureVideoFrame={contextMenu?.type === "node" && nodesRef.current.find((node) => node.id === contextMenu.nodeId)?.type === CanvasNodeType.Video} onCaptureVideoFrame={(position) => { if (contextMenu?.type === "node") void captureVideoNodeFrame(contextMenu.nodeId, position); }}
                        menu={contextMenu}
                        onClose={() => setContextMenu(null)}
                        onDuplicate={() => {
                            if (contextMenu.type !== "node") return;
                            duplicateNode(contextMenu.nodeId);
                            setContextMenu(null);
                        }}
                        onDelete={() => {
                            if (contextMenu.type === "node") {
                                deleteNodes(new Set([contextMenu.nodeId]));
                            } else {
                                deleteSelection();
                            }
                            setContextMenu(null);
                        }}
                    />
                ) : null}

                <input ref={imageInputRef} type="file" multiple accept="image/*,video/*,audio/mpeg,audio/wav,audio/x-wav,.mp3,.wav" className="hidden" onChange={handleImageInputChange} />

                <CanvasNodeInfoModal node={infoNode} open={Boolean(infoNode)} onClose={() => setInfoNodeId(null)} />
                <CanvasPluginManagerModal open={pluginManagerOpen} onClose={() => setPluginManagerOpen(false)} />

                {cropNode?.metadata?.content ? <CanvasNodeCropDialog dataUrl={cropNode.metadata.content} open={Boolean(cropNode)} onClose={() => setCropNodeId(null)} onConfirm={(crop) => void cropImageNode(cropNode!, crop)} /> : null}

                {maskEditNode?.metadata?.content ? (
                    <CanvasNodeMaskEditDialog dataUrl={maskEditNode.metadata.content} open={Boolean(maskEditNode)} onClose={() => setMaskEditNodeId(null)} onConfirm={(payload) => void maskEditImageNode(maskEditNode!, payload)} />
                ) : null}

                {splitNode?.metadata?.content ? <CanvasNodeSplitDialog dataUrl={splitNode.metadata.content} open={Boolean(splitNode)} onClose={() => setSplitNodeId(null)} onConfirm={(params) => void splitImageNode(splitNode!, params)} /> : null}

                {upscaleNode?.metadata?.content ? (
                    <CanvasNodeUpscaleDialog dataUrl={upscaleNode.metadata.content} open={Boolean(upscaleNode)} onClose={() => setUpscaleNodeId(null)} onConfirm={(params) => void upscaleImageNode(upscaleNode!, params)} />
                ) : null}

                <Modal title="AI 超分" open={Boolean(superResolveNode?.metadata?.content)} centered footer={null} onCancel={() => setSuperResolveNodeId(null)}>
                    <div className="py-8 text-center text-base font-medium">暂未实现</div>
                </Modal>

                {angleNode?.metadata?.content ? <CanvasNodeAngleDialog dataUrl={angleNode.metadata.content} open={Boolean(angleNode)} onClose={() => setAngleNodeId(null)} onConfirm={(params) => void generateAngleNode(angleNode!, params)} /> : null}

                <Modal
                    title="图片详情"
                    open={Boolean(previewNode?.metadata?.content)}
                    centered
                    onCancel={() => setPreviewNodeId(null)}
                    footer={null}
                    width="auto"
                    styles={{ body: { padding: 0, display: "flex", justifyContent: "center", alignItems: "center", maxHeight: "80vh" } }}
                >
                    {previewNode?.metadata?.content ? <img src={previewNode.metadata.content} alt={previewNode.title || "图片"} style={{ maxWidth: "100%", maxHeight: "80vh", objectFit: "contain" }} /> : null}
                </Modal>

                <Modal
                    title="批量下载"
                    open={batchDownloadOpen}
                    centered
                    confirmLoading={batchDownloading}
                    onCancel={() => setBatchDownloadOpen(false)}
                    onOk={() => void confirmBatchDownload()}
                    okText="打包下载"
                    cancelText="取消"
                >
                    <div className="space-y-2">
                        <p className="text-sm opacity-60">将下载当前已选择的 {selectedNodeIds.size} 个节点及其媒体文件。</p>
                        <Input autoFocus value={batchDownloadName} maxLength={120} placeholder="请输入压缩包名称" onChange={(event) => setBatchDownloadName(event.target.value)} onPressEnter={() => void confirmBatchDownload()} />
                    </div>
                </Modal>

                <Modal
                    title="清空画布？"
                    open={clearConfirmOpen}
                    centered
                    onCancel={() => setClearConfirmOpen(false)}
                    footer={
                        <>
                            <Button onClick={() => setClearConfirmOpen(false)}>取消</Button>
                            <Button danger type="primary" onClick={clearCanvas}>
                                清空
                            </Button>
                        </>
                    }
                >
                    <p className="text-sm opacity-60">这会删除当前画布上的所有节点和连线。</p>
                </Modal>

                <AssetPickerModal open={assetPickerOpen} onInsert={handleAssetInsert} onInsertMany={handleBatchReplaceAssets} multiSelectMax={selectionMode === "batch-replace" ? replaceableSelectedCount : undefined} onClose={() => setAssetPickerOpen(false)} />
            </section>
        </main>
    );
}

function CanvasSelectionToolbar({ mode, selectedCount, onExit, onConfirm }: { mode: Exclude<CanvasSelectionMode, null>; selectedCount: number; onExit: () => void; onConfirm: () => void }) {
    const colorTheme = useThemeStore((state) => state.theme);
    const theme = canvasThemes[colorTheme];
    if (mode === "batch-replace") {
        return (
            <div className="pointer-events-none absolute bottom-5 left-[300px] right-4 z-50 flex justify-center">
                <div className="pointer-events-auto flex h-14 max-w-full items-center gap-3 overflow-x-auto rounded-xl border px-3 shadow-lg backdrop-blur" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.item }}>
                    <span className="whitespace-nowrap px-1 text-sm font-medium">已选择 {selectedCount} 张可替换图片</span>
                    <div className="h-6 w-px" style={{ background: theme.toolbar.border }} />
                    <Button type="text" icon={<X className="size-4" />} onClick={onExit} style={{ color: theme.toolbar.item }}>退出选择</Button>
                    <Button type="primary" icon={<Check className="size-4" />} disabled={!selectedCount} onClick={onConfirm}>上传替换 {selectedCount} 张参考图</Button>
                </div>
            </div>
        );
    }
    const label = mode === "group" ? "成组" : "批量下载";

    return (
        <div className="pointer-events-none absolute bottom-5 left-[300px] right-4 z-50 flex justify-center">
            <div className="pointer-events-auto flex h-14 max-w-full items-center gap-3 overflow-x-auto rounded-xl border px-3 shadow-lg backdrop-blur" style={{ background: theme.toolbar.panel, borderColor: theme.toolbar.border, color: theme.toolbar.item }}>
                <span className="whitespace-nowrap px-1 text-sm font-medium">已选择 {selectedCount} 个节点</span>
                <div className="h-6 w-px" style={{ background: theme.toolbar.border }} />
                <Button type="text" icon={<X className="size-4" />} onClick={onExit} style={{ color: theme.toolbar.item }}>退出选择</Button>
                <Button type="primary" icon={<Check className="size-4" />} disabled={!selectedCount} onClick={onConfirm}>{`确定${label}`}</Button>
            </div>
        </div>
    );
}

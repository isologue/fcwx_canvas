import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { ChangeEvent as ReactChangeEvent, DragEvent as ReactDragEvent, MouseEvent as ReactMouseEvent, PointerEvent as ReactPointerEvent } from "react";
import { useParams, useRouter, useSearchParams } from "next/navigation";
import { Check, ChevronRight, Group, Video, X } from "lucide-react";
import { saveAs } from "file-saver";

import { resolveGenerationModels } from "@/hooks/use-user-model-picker";
import { createImageGenerationTask, pollImageGenerationTask, requestImageQuestion, type ImageGenerationTask } from "@/services/api/image";
import { fetchCanvasProject, flushCanvasProjectSaves, queueCanvasProjectSave } from "@/services/api/canvas-projects";
import { buildAiErrorRequestParams, buildAiErrorResponseResult, buildReferenceAssetLogParams, generationDurationSeconds, reportAiCall } from "@/services/ai-call-log";
import { requestAudioGenerationWithCharge, storeGeneratedAudio } from "@/services/api/audio";
import { createVideoGenerationTask, pollVideoGenerationTask, settleVideoTaskCredits, storeGeneratedVideo, videoTaskPollInterval, type VideoGenerationTask } from "@/services/api/video";
import { defaultConfig, modelOptionName, type AiConfig, useConfigStore, useEffectiveConfig } from "@/stores/use-config-store";
import { useSharedConfigGate } from "@/hooks/use-shared-config-gate";
import { createVideoThumbnail, resolveImageUrl, uploadImage, type UploadedImage } from "@/services/image-storage";
import { uploadMediaFile, type UploadedFile } from "@/services/file-storage";
import { storageFileUrl } from "@/services/storage-url";
import { registerGeneratedTextResource } from "@/services/api/resources";
import { nanoid } from "nanoid";
import { getDataUrlByteSize, readImageMeta } from "@/lib/image-utils";
import { isMediaSourceUsable } from "@/lib/media-source";
import { referenceImageFileError, referenceImagesError } from "@/lib/reference-image-limits";
import { canvasThemes, type CanvasBackgroundMode } from "@/lib/canvas-theme";
import { useAssetStore } from "@/stores/use-asset-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { consumePendingGenerationCharges, settleGenerationCharge } from "@/services/ai-request-guard";
import { isUserModelValue, userModelIdOf } from "@/stores/use-user-model-store";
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
import type { ReferenceAudio } from "@/types/media";

// 内置节点注册到统一注册表(模块加载时执行一次)
registerBuiltinNodes();

type BackgroundCanvasTaskOutcome =
    | { kind: "video"; video: UploadedFile; waitingDurationMs: number; renderDurationMs: number; width: number; height: number; x: number; y: number }
    | { kind: "image"; image: UploadedImage; waitingDurationMs: number; renderDurationMs: number; width: number; height: number; x: number; y: number }
    | { kind: "error"; error: string };

// 画布组件卸载后，旧实例继续把已经提交的异步任务处理完；新实例只接管结果，避免重复轮询和本地转存。
const backgroundCanvasTaskKeys = new Set<string>();
const backgroundCanvasTaskOutcomes = new Map<string, BackgroundCanvasTaskOutcome>();
const backgroundCanvasTaskKey = (projectId: string, nodeId: string, taskId: string) => `${projectId}:${nodeId}:${taskId}`;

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

type CanvasTaskWaiter = { resolve: (value: UploadedImage | UploadedFile) => void; reject: (error: unknown) => void };

type CanvasGenerationRequest = {
    targetNodeId: string;
    originNodeId: string;
    runningNodeId: string;
    controller: AbortController;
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

// 画布页图片生成上报 AI 调用日志（在拿到 storageKey 之后调用）。失败静默。
function reportCanvasImageLog(
    config: AiConfig,
    prompt: string,
    uploaded: { storageKey?: string; width?: number; height?: number; mimeType?: string; bytes?: number },
    referenceImageCount = 0,
    hasMask = false,
    startedAt: number,
    trace?: { requestParams?: unknown; responseResult?: unknown },
    resultReceivedAt = Date.now(),
    completedAt = Date.now(),
) {
    const model = modelOptionName(config.model);
    void reportAiCall({
        kind: "image",
        model,
        status: "success",
        reason: `image generation: ${model}`,
        durationSeconds: generationDurationSeconds(startedAt),
        upstreamDurationSeconds: generationDurationSeconds(startedAt, resultReceivedAt),
        localProcessingDurationSeconds: generationDurationSeconds(resultReceivedAt, completedAt),
        requestParams:
            trace?.requestParams ??
            {
                prompt,
                model,
                size: config.size,
                aspectRatio: config.size,
                quality: config.quality,
                resolution: config.resolution,
                count: config.count,
                ...buildReferenceAssetLogParams({ images: referenceImageCount, hasMask }),
            },
        responseResult: {
            upstreamResponse: trace?.responseResult ?? null,
            localResult: { count: 1, items: [{ storageKey: uploaded.storageKey, width: uploaded.width, height: uploaded.height, mimeType: uploaded.mimeType, bytes: uploaded.bytes }] },
        },
    });
}

function reportCanvasImageError(config: AiConfig, prompt: string, error: unknown, referenceImageCount: number, hasMask: boolean, startedAt: number, resultReceivedAt?: number) {
    const model = modelOptionName(config.model);
    void reportAiCall({
        kind: "image",
        model,
        status: "failed",
        reason: `image generation: ${model}`,
        durationSeconds: generationDurationSeconds(startedAt),
        upstreamDurationSeconds: generationDurationSeconds(startedAt, resultReceivedAt),
        ...(resultReceivedAt ? { localProcessingDurationSeconds: generationDurationSeconds(resultReceivedAt) } : {}),
        requestParams:
            buildAiErrorRequestParams(error) ??
            {
                prompt,
                model,
                size: config.size,
                aspectRatio: config.size,
                quality: config.quality,
                resolution: config.resolution,
                count: config.count,
                ...buildReferenceAssetLogParams({ images: referenceImageCount, hasMask }),
            },
        responseResult: buildAiErrorResponseResult(error),
        errorMessage: error instanceof Error ? error.message : String(error),
    });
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
    const canvasTaskWaitersRef = useRef(new Map<string, CanvasTaskWaiter>());
    // 连续查询任务失败的上限：超过后按任务失败处理并退点，避免无限重试一直占着扣点。
    const canvasPollErrorsRef = useRef(new Map<string, number>());
    const resumedCanvasTaskIdsRef = useRef(new Set<string>());
    const pollCanvasTaskRef = useRef<(nodeId: string, manual?: boolean) => Promise<void>>(async () => undefined);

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
        (nodeId: string, delay?: number) => {
            clearCanvasTaskTimer(nodeId);
            const task = nodesRef.current.find((node) => node.id === nodeId)?.metadata?.generationTask;
            const pollDelay = delay ?? (task?.kind === "video" ? videoTaskPollInterval({ provider: task.provider as VideoGenerationTask["provider"] }) : 5000);
            canvasTaskTimersRef.current.set(
                nodeId,
                window.setTimeout(() => {
                    canvasTaskTimersRef.current.delete(nodeId);
                    void pollCanvasTaskRef.current(nodeId);
                }, pollDelay),
            );
        },
        [clearCanvasTaskTimer],
    );

    const finishCanvasTask = useCallback(
        (nodeId: string, value?: UploadedImage | UploadedFile, error?: unknown) => {
            clearCanvasTaskTimer(nodeId);
            const waiter = canvasTaskWaitersRef.current.get(nodeId);
            canvasTaskWaitersRef.current.delete(nodeId);
            if (!waiter) return;
            if (error) waiter.reject(error);
            else if (value) waiter.resolve(value);
        },
        [clearCanvasTaskTimer],
    );

    // 旧实例卸载后把异步结果留给新实例；新实例不再重复轮询，只应用结果并触发项目保存。
    const publishBackgroundOutcome = useCallback(
        (nodeId: string, taskId: string, outcome?: BackgroundCanvasTaskOutcome) => {
            const key = backgroundCanvasTaskKey(projectId, nodeId, taskId);
            backgroundCanvasTaskKeys.delete(key);
            if (!canvasUnmountedRef.current) return;
            if (outcome) backgroundCanvasTaskOutcomes.set(key, outcome);
            window.dispatchEvent(new CustomEvent("fcwx:canvas-task-finished", { detail: { projectId, nodeId, taskId } }));
        },
        [projectId],
    );

    const applyBackgroundOutcome = useCallback((nodeId: string, outcome: BackgroundCanvasTaskOutcome) => {
        setNodes((prev) =>
            prev.map((item) => {
                if (item.id !== nodeId) return item;
                if (outcome.kind === "error") {
                    return { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, generationTask: undefined, errorDetails: outcome.error } };
                }
                return {
                    ...item,
                    width: outcome.width,
                    height: outcome.height,
                    position: { x: outcome.x, y: outcome.y },
                    metadata: {
                        ...item.metadata,
                        ...(outcome.kind === "image" ? imageMetadata(outcome.image) : videoMetadata(outcome.video)),
                        generationTask: undefined,
                        waitingDurationMs: outcome.waitingDurationMs,
                        renderDurationMs: outcome.renderDurationMs,
                        errorDetails: undefined,
                    },
                };
            }),
        );
    }, []);

    const markCanvasTaskCanceled = useCallback(
        (nodeId: string, taskId: string) => {
            const current = nodesRef.current.find((item) => item.id === nodeId);
            if (current?.metadata?.generationTask?.id !== taskId) return;
            const error = new Error("生成请求已取消，请重新生成");
            setNodes((prev) =>
                prev.map((item) =>
                    item.id === nodeId && item.metadata?.generationTask?.id === taskId
                        ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, generationTask: undefined, errorDetails: error.message } }
                        : item,
                ),
            );
            finishCanvasTask(nodeId, undefined, error);
        },
        [finishCanvasTask],
    );

    const pollCanvasGenerationTask = useCallback(
        async (nodeId: string, manual = false) => {
            const node = nodesRef.current.find((item) => item.id === nodeId);
            const task = node?.metadata?.generationTask;
            if (!node || !task || activeCanvasTaskIdsRef.current.has(nodeId)) return;
            backgroundCanvasTaskKeys.add(backgroundCanvasTaskKey(projectId, nodeId, task.id));
            activeCanvasTaskIdsRef.current.add(nodeId);
            clearCanvasTaskTimer(nodeId);
            const controller = generationRequestsRef.current.get(nodeId)?.controller;
            // 用建任务时解析出的具体渠道模型：node.metadata.model 可能是用户模型（um:xxx），拿它查渠道会报「渠道不可用」。
            const taskModel = task.model || node.metadata?.model || "";
            const generationConfig = { ...buildGenerationConfig(effectiveConfig, node, task.kind), model: taskModel };
            let resultReceivedAt: number | undefined;
            let chargeSettled = false;
            try {
                let state;
                try {
                    state =
                        task.kind === "image"
                            ? await pollImageGenerationTask(
                                  generationConfig,
                                  { id: task.id, provider: task.provider as ImageGenerationTask["provider"], model: taskModel, requestParams: task.requestParams, createResponse: task.createResponse, pollPath: task.pollPath, pollUrl: task.pollUrl, chargeRequestId: task.chargeRequestId },
                                  { signal: controller?.signal, deferChargeSettlement: true },
                              )
                            : await pollVideoGenerationTask(
                                  generationConfig,
                                  {
                                      id: task.id,
                                      provider: task.provider as VideoGenerationTask["provider"],
                                      model: taskModel,
                                      createdAt: task.createdAt,
                                      logModel: task.logModel,
                                      logParams: task.logParams,
                                      logReported: task.logReported,
                                      chargeRequestId: task.chargeRequestId,
                                  },
                                  { signal: controller?.signal, deferChargeSettlement: true },
                              );
                    canvasPollErrorsRef.current.delete(nodeId);
                } catch (pollError) {
                    if (isGenerationCanceled(pollError)) {
                        canvasPollErrorsRef.current.delete(nodeId);
                        markCanvasTaskCanceled(nodeId, task.id);
                        publishBackgroundOutcome(nodeId, task.id, { kind: "error", error: "生成请求已取消，请重新生成" });
                        return;
                    }
                    const pollErrors = (canvasPollErrorsRef.current.get(nodeId) || 0) + 1;
                    canvasPollErrorsRef.current.set(nodeId, pollErrors);
                    if (pollErrors >= 20) {
                        canvasPollErrorsRef.current.delete(nodeId);
                        throw new Error(`任务状态连续查询失败 ${pollErrors} 次，已停止并退回点数：${pollError instanceof Error ? pollError.message : "网络错误"}`);
                    }
                    const now = Date.now();
                    setNodes((prev) =>
                        prev.map((item) =>
                            item.id === nodeId
                                ? { ...item, metadata: { ...item.metadata, waitingDurationMs: Math.max(0, now - task.createdAt), generationTask: { ...task, lastPolledAt: now } } }
                                : item,
                        ),
                    );
                    scheduleCanvasTaskPoll(nodeId);
                    if (manual) message.warning(pollError instanceof Error ? `查询失败，将自动重试：${pollError.message}` : "查询失败，将自动重试");
                    return;
                }
                if (state.status === "pending") {
                    const now = Date.now();
                    setNodes((prev) =>
                        prev.map((item) =>
                            item.id === nodeId
                                ? {
                                      ...item,
                                      metadata: {
                                          ...item.metadata,
                                          waitingDurationMs: Math.max(0, now - task.createdAt),
                                          generationTask: { ...task, phase: "waiting", progress: state.progress ?? task.progress, lastPolledAt: now },
                                      },
                                  }
                                : item,
                        ),
                    );
                    scheduleCanvasTaskPoll(nodeId);
                    if (manual) message.info(state.progress === undefined ? "任务仍在处理中" : `当前进度 ${state.progress}%`);
                    return;
                }
                if (state.status === "failed") {
                    if (task.kind === "video")
                        await settleVideoTaskCredits(
                            { id: task.id, provider: task.provider as VideoGenerationTask["provider"], model: task.model, createdAt: task.createdAt, logModel: task.logModel, logParams: task.logParams, logReported: task.logReported, chargeRequestId: task.chargeRequestId },
                            "failed",
                            { errorMessage: state.error, result: state.responseResult, upstreamDurationSeconds: generationDurationSeconds(task.createdAt) },
                        );
                    const taskError = Object.assign(new Error(state.error), {
                        requestParams: task.requestParams,
                        responseResult:
                            task.kind === "image" && task.createResponse !== undefined
                                ? { createResponse: task.createResponse, finalResponse: state.responseResult }
                                : state.responseResult,
                        aiCallReported: task.kind === "image",
                    });
                    if (task.kind === "image") {
                        reportCanvasImageError(generationConfig, node.metadata?.prompt || "", taskError, task.referenceImageCount ?? node.metadata?.references?.length ?? 0, Boolean(task.hasMask), task.createdAt);
                    }
                    throw taskError;
                }

                resultReceivedAt = Date.now();
                const waitingDurationMs = Math.max(0, resultReceivedAt - task.createdAt);
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === nodeId
                            ? {
                                  ...item,
                                  metadata: {
                                      ...item.metadata,
                                      waitingDurationMs,
                                      renderDurationMs: 0,
                                      generationTask: { ...task, phase: "rendering", progress: 100, resultReceivedAt, lastPolledAt: resultReceivedAt },
                                  },
                              }
                            : item,
                    ),
                );

                if (task.kind === "image") {
                    if (!("images" in state) || !state.images[0]) throw new Error("图片任务完成，但没有返回图片");
                    const rawImage = state.images[0];
                    let uploaded: UploadedImage | null = null;
                    let storageFailure = "";
                    try {
                        uploaded = await uploadImage(rawImage.dataUrl, { title: (node.metadata?.prompt || node.title).slice(0, 80), source: "generated", metadata: { projectId, nodeId } });
                    } catch (error) {
                        storageFailure = error instanceof Error ? error.message : "图片本地处理失败";
                    }
                    if (!uploaded) {
                        if (!(await isMediaSourceUsable(rawImage.dataUrl, "image"))) {
                            if (!chargeSettled) {
                                void settleGenerationCharge(task.chargeRequestId || "", "failed", "图片源数据不可用");
                                chargeSettled = true;
                            }
                            throw new Error("图片源数据不可用");
                        }
                        uploaded = { url: rawImage.dataUrl, storageKey: "", width: node.width, height: node.height, bytes: 0, mimeType: "image/png" };
                        message.warning("图片转存失败，已使用源地址，访问可能较慢");
                    }
                    void settleGenerationCharge(task.chargeRequestId || "", "success");
                    chargeSettled = true;
                    const renderDurationMs = Math.max(0, Date.now() - resultReceivedAt);
                    const size = fitNodeSize(uploaded.width, uploaded.height, node.width, node.height);
                    publishBackgroundOutcome(nodeId, task.id, { kind: "image", image: uploaded, waitingDurationMs, renderDurationMs, width: size.width, height: size.height, x: node.position.x, y: node.position.y });
                    setNodes((prev) =>
                        prev.map((item) =>
                            item.id === nodeId
                                ? {
                                      ...item,
                                      width: size.width,
                                      height: size.height,
                                      metadata: { ...item.metadata, ...imageMetadata(uploaded!), generationTask: undefined, waitingDurationMs, renderDurationMs, errorDetails: undefined },
                                  }
                                : item,
                        ),
                    );
                    reportCanvasImageLog(generationConfig, node.metadata?.prompt || "", uploaded, task.referenceImageCount ?? node.metadata?.references?.length ?? 0, Boolean(task.hasMask), task.createdAt, {
                        requestParams: task.requestParams,
                        responseResult: storageFailure ? { upstreamResponse: task.createResponse === undefined ? state.responseResult : { createResponse: task.createResponse, finalResponse: state.responseResult }, localError: `图片转存失败：${storageFailure}` } : task.createResponse === undefined ? state.responseResult : { createResponse: task.createResponse, finalResponse: state.responseResult },
                    }, resultReceivedAt, Date.now());
                    finishCanvasTask(nodeId, uploaded);
                    return;
                }

                if (!("result" in state)) throw new Error("视频任务完成，但没有返回视频");
                let video: UploadedFile | null = null;
                let storageFailure = "";
                try {
                    video = await storeGeneratedVideo(state.result, (node.metadata?.prompt || node.title).slice(0, 80));
                } catch (error) {
                    storageFailure = error instanceof Error ? error.message : "视频本地处理失败";
                }
                const logTask = { id: task.id, provider: task.provider as VideoGenerationTask["provider"], model: task.model, createdAt: task.createdAt, logModel: task.logModel, logParams: task.logParams, logReported: task.logReported, chargeRequestId: task.chargeRequestId };
                if (!video) {
                    const localUrl = state.result.blob ? URL.createObjectURL(state.result.blob) : state.result.url || "";
                    if (!localUrl) {
                        const errorMessage = storageFailure || "视频接口没有返回可播放的视频";
                        if (!chargeSettled) {
                            void settleGenerationCharge(task.chargeRequestId || "", "failed", errorMessage);
                            chargeSettled = true;
                        }
                        await settleVideoTaskCredits(logTask, "failed", { errorMessage, result: { upstreamResponse: state.result.responseResult ?? null, localError: `视频转存失败：${storageFailure}` }, upstreamDurationSeconds: waitingDurationMs / 1000, localProcessingDurationSeconds: (Date.now() - resultReceivedAt) / 1000 });
                        throw new Error(errorMessage);
                    }
                    if (!(await isMediaSourceUsable(state.result.blob ?? state.result.url, "video"))) {
                        const errorMessage = "视频源数据不可用";
                        if (!chargeSettled) {
                            void settleGenerationCharge(task.chargeRequestId || "", "failed", errorMessage);
                            chargeSettled = true;
                        }
                        await settleVideoTaskCredits(logTask, "failed", { errorMessage, result: { upstreamResponse: state.result.responseResult ?? null, localError: `视频转存失败：${storageFailure}` }, upstreamDurationSeconds: waitingDurationMs / 1000, localProcessingDurationSeconds: (Date.now() - resultReceivedAt) / 1000 });
                        throw new Error(errorMessage);
                    }
                    video = { url: localUrl, storageKey: "", bytes: state.result.blob?.size || 0, mimeType: state.result.blob?.type || "video/mp4" };
                    message.warning("视频转存失败，已使用源地址，访问可能较慢");
                }
                const renderDurationMs = Math.max(0, Date.now() - resultReceivedAt);
                const size = fitNodeSize(video.width || node.width, video.height || node.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                publishBackgroundOutcome(nodeId, task.id, {
                    kind: "video",
                    video,
                    waitingDurationMs,
                    renderDurationMs,
                    width: size.width,
                    height: size.height,
                    x: node.position.x + node.width / 2 - size.width / 2,
                    y: node.position.y + node.height / 2 - size.height / 2,
                });
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === nodeId
                            ? {
                                  ...item,
                                  width: size.width,
                                  height: size.height,
                                  position: { x: item.position.x + item.width / 2 - size.width / 2, y: item.position.y + item.height / 2 - size.height / 2 },
                                  metadata: { ...item.metadata, ...videoMetadata(video!), generationTask: undefined, waitingDurationMs, renderDurationMs, errorDetails: undefined },
                              }
                            : item,
                    ),
                );
                await settleVideoTaskCredits(
                    logTask,
                    "success",
                    { result: { upstreamResponse: state.result.responseResult ?? null, ...(video.storageKey ? { localResult: { storageKey: video.storageKey, width: video.width, height: video.height, bytes: video.bytes, mimeType: video.mimeType, durationMs: video.durationMs } } : { localError: `视频转存失败：${storageFailure}` }) }, upstreamDurationSeconds: waitingDurationMs / 1000, localProcessingDurationSeconds: renderDurationMs / 1000 },
                );
                void settleGenerationCharge(task.chargeRequestId || "", "success");
                chargeSettled = true;
                finishCanvasTask(nodeId, video);
            } catch (error) {
                if (isGenerationCanceled(error)) {
                    markCanvasTaskCanceled(nodeId, task.id);
                    return;
                }
                const errorDetails = error instanceof Error ? error.message : "生成失败";
                publishBackgroundOutcome(nodeId, task.id, { kind: "error", error: errorDetails });
                if (!chargeSettled) {
                    void settleGenerationCharge(task.chargeRequestId || "", "failed", errorDetails);
                    chargeSettled = true;
                }
                const failedAt = Date.now();
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === nodeId
                            ? {
                                  ...item,
                                  metadata: {
                                      ...item.metadata,
                                      status: NODE_STATUS_ERROR,
                                      generationTask: undefined,
                                      waitingDurationMs: resultReceivedAt ? Math.max(0, resultReceivedAt - task.createdAt) : Math.max(0, failedAt - task.createdAt),
                                      renderDurationMs: resultReceivedAt ? Math.max(0, failedAt - resultReceivedAt) : item.metadata?.renderDurationMs,
                                      errorDetails,
                                  },
                              }
                            : item,
                    ),
                );
                finishCanvasTask(nodeId, undefined, error);
                if (manual) message.error(errorDetails);
            } finally {
                activeCanvasTaskIdsRef.current.delete(nodeId);
            }
        },
        [clearCanvasTaskTimer, effectiveConfig, finishCanvasTask, markCanvasTaskCanceled, message, projectId, publishBackgroundOutcome, scheduleCanvasTaskPoll],
    );

    useLayoutEffect(() => {
        pollCanvasTaskRef.current = pollCanvasGenerationTask;
    }, [pollCanvasGenerationTask]);

    const waitForCanvasTask = useCallback(
        (nodeId: string) =>
            new Promise<UploadedImage | UploadedFile>((resolve, reject) => {
                canvasTaskWaitersRef.current.set(nodeId, { resolve, reject });
                scheduleCanvasTaskPoll(nodeId, 100);
            }),
        [scheduleCanvasTaskPoll],
    );

    const runCanvasImageGeneration = useCallback(
        async (params: { targetNodeId: string; originNodeId: string; config: AiConfig; prompt: string; references?: ReferenceImage[]; mask?: ReferenceImage; signal?: AbortSignal }) => {
            const createdAt = Date.now();
            try {
                // 用户模型按候选顺序尝试；普通渠道模型直接用。
                const imageModels = await resolveGenerationModels(params.config.model);
                const imageConfig = { ...params.config, userModelId: isUserModelValue(params.config.model) ? userModelIdOf(params.config.model) : "" };
                let start: Awaited<ReturnType<typeof createImageGenerationTask>> | null = null;
                let lastImageError: unknown = null;
                for (const attemptModel of imageModels) {
                    try {
                        start = await createImageGenerationTask({ ...imageConfig, model: attemptModel }, params.prompt, params.references || [], params.mask, { signal: params.signal, deferChargeSettlement: true });
                        break;
                    } catch (error) {
                        if (params.signal?.aborted) throw error;
                        lastImageError = error;
                    }
                }
                if (!start) throw lastImageError ?? new Error("图片生成失败");
                if (start.mode === "immediate") {
                    const resultReceivedAt = Date.now();
                    const image = start.images[0];
                    if (!image) throw new Error("图片接口没有返回图片");
                    let uploaded: UploadedImage | null = null;
                    let storageFailure = "";
                    try {
                        uploaded = await uploadImage(image.dataUrl, { title: params.prompt.slice(0, 80), source: "generated", metadata: { projectId, nodeId: params.targetNodeId, originNodeId: params.originNodeId } });
                    } catch (error) {
                        storageFailure = error instanceof Error ? error.message : "图片本地处理失败";
                    }
                    if (!uploaded) {
                        if (!(await isMediaSourceUsable(image.dataUrl, "image"))) {
                            void settleGenerationCharge(start.chargeRequestId || "", "failed", "图片源数据不可用");
                            throw new Error("图片源数据不可用");
                        }
                        const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                        uploaded = { url: image.dataUrl, storageKey: "", width: spec.width, height: spec.height, bytes: 0, mimeType: "image/png" };
                        message.warning("图片转存失败，已使用源地址，访问可能较慢");
                    }
                    void settleGenerationCharge(start.chargeRequestId || "", "success");
                    const renderDurationMs = Math.max(0, Date.now() - resultReceivedAt);
                    setNodes((prev) =>
                        prev.map((item) =>
                            item.id === params.targetNodeId
                                ? { ...item, metadata: { ...item.metadata, waitingDurationMs: resultReceivedAt - createdAt, renderDurationMs, generationTask: undefined } }
                                : item,
                        ),
                    );
                    reportCanvasImageLog(params.config, params.prompt, uploaded, params.references?.length || 0, Boolean(params.mask), createdAt, {
                        requestParams: start.requestParams,
                        responseResult: storageFailure ? { upstreamResponse: start.responseResult, localError: `图片转存失败：${storageFailure}` } : start.responseResult,
                    }, resultReceivedAt, Date.now());
                    return uploaded;
                }
                const task: CanvasGenerationTaskMetadata = { ...start.task, kind: "image", createdAt, phase: "waiting", referenceImageCount: params.references?.length || 0, hasMask: Boolean(params.mask) };
                resumedCanvasTaskIdsRef.current.add(params.targetNodeId);
                setNodes((prev) => prev.map((item) => (item.id === params.targetNodeId ? { ...item, metadata: { ...item.metadata, generationTask: task, waitingDurationMs: 0, renderDurationMs: 0 } } : item)));
                return (await waitForCanvasTask(params.targetNodeId)) as UploadedImage;
            } catch (error) {
                if (!isGenerationCanceled(error) && !(error && typeof error === "object" && (error as { aiCallReported?: boolean }).aiCallReported)) {
                    reportCanvasImageError(
                        params.config,
                        params.prompt,
                        error,
                        params.references?.length || 0,
                        Boolean(params.mask),
                        createdAt,
                        error && typeof error === "object" ? (error as { resultReceivedAt?: number }).resultReceivedAt : undefined,
                    );
                }
                throw error;
            }
        },
        [projectId, waitForCanvasTask],
    );

    const runCanvasVideoGeneration = useCallback(
        async (params: { targetNodeId: string; config: AiConfig; prompt: string; references: ReferenceImage[]; videoReferences: Parameters<typeof createVideoGenerationTask>[3]; audioReferences: Parameters<typeof createVideoGenerationTask>[4]; signal?: AbortSignal }) => {
            const createdAt = Date.now();
            // 用户模型按候选顺序尝试建任务。
            const videoModels = await resolveGenerationModels(params.config.model);
            const videoConfig = { ...params.config, userModelId: isUserModelValue(params.config.model) ? userModelIdOf(params.config.model) : "" };
            let task: Awaited<ReturnType<typeof createVideoGenerationTask>> | null = null;
            let lastVideoError: unknown = null;
            for (const attemptModel of videoModels) {
                try {
                    task = await createVideoGenerationTask({ ...videoConfig, model: attemptModel }, params.prompt, params.references, params.videoReferences, params.audioReferences, { signal: params.signal });
                    break;
                } catch (error) {
                    if (params.signal?.aborted) throw error;
                    lastVideoError = error;
                }
            }
            if (!task) throw lastVideoError ?? new Error("视频生成失败");
            const metadata: CanvasGenerationTaskMetadata = { ...task, kind: "video", createdAt, phase: "waiting" };
            resumedCanvasTaskIdsRef.current.add(params.targetNodeId);
            setNodes((prev) => prev.map((item) => (item.id === params.targetNodeId ? { ...item, metadata: { ...item.metadata, generationTask: metadata, waitingDurationMs: 0, renderDurationMs: 0 } } : item)));
            return (await waitForCanvasTask(params.targetNodeId)) as UploadedFile;
        },
        [waitForCanvasTask],
    );

    const stopGenerationByRunningId = useCallback((runningId: string) => {
        const affectedNodeIds = new Set<string>();
        const affectedRequests = [...generationRequestsRef.current.values()].filter((request) => request.runningNodeId === runningId);
        // 只消费本次停止涉及的请求，别把别的画布/节点的在途扣点也一起结算掉。
        consumePendingGenerationCharges("用户停止画布生成", affectedRequests.map((request) => request.controller.signal));
        affectedRequests.forEach((request) => {
            request.controller.abort();
            generationRequestsRef.current.delete(request.targetNodeId);
            clearCanvasTaskTimer(request.targetNodeId);
            finishCanvasTask(request.targetNodeId, undefined, new DOMException("Aborted", "AbortError"));
            affectedNodeIds.add(request.targetNodeId);
            affectedNodeIds.add(request.originNodeId);
        });
        setRunningNodeId((current) => (current === runningId ? null : current));
        if (!affectedNodeIds.size) return;
        setNodes((prev) => prev.map((node) => (affectedNodeIds.has(node.id) && node.metadata?.status === NODE_STATUS_LOADING ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_IDLE, generationTask: undefined, errorDetails: undefined } } : node)));
    }, [clearCanvasTaskTimer, finishCanvasTask]);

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
        const restore = async () => {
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
            projectCreatedAtRef.current = project.createdAt;
            setProjectTitle(project.title);
            setTitleDraft(project.title);
            setNodes(restoredNodes);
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
            if (project.nodes.length > 0 || project.viewport.x !== 0 || project.viewport.y !== 0 || project.viewport.k !== 1) {
                didInitialCenterRef.current = true;
            }
            historyRef.current = { past: [], future: [] };
            if (historyCommitTimerRef.current) {
                clearTimeout(historyCommitTimerRef.current);
                historyCommitTimerRef.current = null;
            }
            lastHistoryRef.current = {
                nodes: restoredNodes,
                connections: project.connections,
                chatSessions: restoredSessions,
                activeChatId: project.activeChatId || null,
                backgroundMode: project.backgroundMode,
                showImageInfo: project.showImageInfo || false,
            };
            setHistoryState({ canUndo: false, canRedo: false });
            skipNextSaveRef.current = true;
            setProjectLoaded(true);
        };
        void restore().catch(() => router.replace("/canvas"));
    }, [projectId, router]);

    useEffect(() => {
        if (!projectLoaded) return;
        nodesRef.current.forEach((node) => {
            if (node.metadata?.status !== NODE_STATUS_LOADING || !node.metadata.generationTask || resumedCanvasTaskIdsRef.current.has(node.id)) return;
            resumedCanvasTaskIdsRef.current.add(node.id);
            const key = backgroundCanvasTaskKey(projectId, node.id, node.metadata.generationTask.id);
            const outcome = backgroundCanvasTaskOutcomes.get(key);
            if (outcome) {
                backgroundCanvasTaskOutcomes.delete(key);
                backgroundCanvasTaskKeys.delete(key);
                applyBackgroundOutcome(node.id, outcome);
                return;
            }
            // 旧画布实例还在后台处理同一个任务时，新实例只等结果，不再开第二条轮询。
            if (backgroundCanvasTaskKeys.has(key)) return;
            scheduleCanvasTaskPoll(node.id, 100);
        });
    }, [applyBackgroundOutcome, projectId, projectLoaded, scheduleCanvasTaskPoll]);

    useEffect(() => {
        if (!projectLoaded) return;
        const onTaskFinished = (event: Event) => {
            const detail = (event as CustomEvent<{ projectId: string; nodeId: string; taskId: string }>).detail;
            if (!detail || detail.projectId !== projectId) return;
            const key = backgroundCanvasTaskKey(detail.projectId, detail.nodeId, detail.taskId);
            const outcome = backgroundCanvasTaskOutcomes.get(key);
            if (!outcome) return;
            backgroundCanvasTaskOutcomes.delete(key);
            applyBackgroundOutcome(detail.nodeId, outcome);
        };
        window.addEventListener("fcwx:canvas-task-finished", onTaskFinished);
        return () => window.removeEventListener("fcwx:canvas-task-finished", onTaskFinished);
    }, [applyBackgroundOutcome, projectId, projectLoaded]);

    useEffect(
        () => () => {
            canvasUnmountedRef.current = true;
        },
        [],
    );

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
            if (event.target instanceof HTMLInputElement || event.target instanceof HTMLTextAreaElement || event.target instanceof HTMLSelectElement || target?.closest("[contenteditable='true'],[data-canvas-no-zoom],[data-canvas-shortcuts-ignore]")) return;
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
        saveAs(node.metadata.content, `canvas-${node.type}-${node.id}.${node.type === CanvasNodeType.Video ? "mp4" : node.type === CanvasNodeType.Audio ? audioExtension(node.metadata.mimeType) : imageExtension(node.metadata.content)}`);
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
                    metadata: { prompt, status: NODE_STATUS_LOADING, ...generationMetadata },
                },
            ]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
            setSelectedNodeIds(new Set([childId]));
            setSelectedConnectionIds(new Set());
            setDialogNodeId(childId);
            const controller = startGenerationRequest(childId, node.id, childId);
            try {
                const uploaded = await runCanvasImageGeneration({
                    targetNodeId: childId,
                    originNodeId: node.id,
                    config: generationConfig,
                    prompt,
                    references: [source],
                    mask: { id: `${node.id}-mask`, name: "mask.png", type: "image/png", dataUrl: payload.maskDataUrl },
                    signal: controller.signal,
                });
                const size = fitNodeSize(uploaded.width, uploaded.height, node.width, node.height);
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, width: size.width, height: size.height, metadata: { ...item.metadata, ...imageMetadata(uploaded), prompt, ...generationMetadata } } : item)));
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : "局部修改失败";
                message.error(errorDetails);
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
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
                    metadata: { prompt, status: NODE_STATUS_LOADING, ...generationMetadata },
                },
            ]);
            setConnections((prev) => [...prev, { id: nanoid(), fromNodeId: node.id, toNodeId: childId }]);
            setSelectedNodeIds(new Set([childId]));
            setDialogNodeId(childId);
            const controller = startGenerationRequest(childId, node.id, childId);
            try {
                const uploaded = await runCanvasImageGeneration({
                    targetNodeId: childId,
                    originNodeId: node.id,
                    config: generationConfig,
                    prompt,
                    references: [{ id: node.id, name: `${node.title || node.id}.png`, type: node.metadata.mimeType || "image/png", dataUrl: node.metadata.content, storageKey: node.metadata.storageKey }],
                    signal: controller.signal,
                });
                const size = fitNodeSize(uploaded.width, uploaded.height, imageConfig.width, imageConfig.height);
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, width: size.width, height: size.height, metadata: { ...item.metadata, ...imageMetadata(uploaded), prompt, ...generationMetadata } } : item)));
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : "生成失败";
                setNodes((prev) => prev.map((item) => (item.id === childId ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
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

            // 插件节点声明了 useBuiltinPanel.writeBackToSelf:复用内置面板生成,但结果写回节点自身。
            // 目前支持 image 模式(全景等展示型节点),前缀由 useBuiltinPanel.promptPrefix 指定。
            const builtinPanel = sourceNode ? getNodeDefinition(sourceNode.type)?.useBuiltinPanel : undefined;
            if (sourceNode && builtinPanel?.writeBackToSelf && builtinPanel.mode === "image") {
                const scene = prompt.trim();
                if (!scene) return;
                setRunningNodeId(nodeId);
                const controller = startGenerationRequest(nodeId, nodeId, nodeId);
                setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, prompt: scene, status: NODE_STATUS_LOADING, errorDetails: undefined } } : node)));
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
                    if (referenceError) throw new Error(referenceError);
                    const uploaded = await runCanvasImageGeneration({ targetNodeId: nodeId, originNodeId: nodeId, config: { ...generationConfig, count: "1" }, prompt: fullPrompt, references: refs, signal: controller.signal });
                    setNodes((prev) =>
                        prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, ...imageMetadata(uploaded), prompt: scene, model: generationConfig.model, status: NODE_STATUS_SUCCESS, errorDetails: undefined } } : node)),
                    );
                    setDialogNodeId(null);
                } catch (error) {
                    if (!isGenerationCanceled(error)) {
                        const errorDetails = error instanceof Error ? error.message : "生成失败";
                        message.error(errorDetails);
                        setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } } : node)));
                    }
                } finally {
                    finishGenerationRequest(nodeId, controller);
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
                if (markSourceStatus)
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === nodeId
                                ? {
                                      ...node,
                                      metadata:
                                          sourceNode?.type === CanvasNodeType.Config
                                              ? { ...node.metadata, prompt: undefined, resolvedPrompt: effectivePrompt, status: NODE_STATUS_LOADING, errorDetails: undefined }
                                              : { ...node.metadata, prompt, status: NODE_STATUS_LOADING, errorDetails: undefined },
                                  }
                                : node,
                        ),
                    );

                if (mode === "image") {
                    const count = getGenerationCount(generationConfig.count);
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
                    if (referenceError) {
                        message.error(referenceError);
                        return;
                    }
                    const generationType = referenceImages.length ? ("edit" as const) : ("generation" as const);
                    const generationMetadata = buildImageGenerationMetadata(generationType, generationConfig, count, referenceImages);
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
                                          metadata: { ...node.metadata, prompt: undefined, resolvedPrompt: effectivePrompt, status: NODE_STATUS_LOADING, errorDetails: undefined },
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
                                              metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS, errorDetails: undefined },
                                          }
                                        : {
                                              ...node,
                                              type: CanvasNodeType.Text,
                                              title: prompt.slice(0, 32) || "Prompt",
                                              width: parentConfig.width,
                                              height: parentConfig.height,
                                              metadata: { ...node.metadata, content: prompt, prompt, status: NODE_STATUS_SUCCESS, fontSize: 14, errorDetails: undefined },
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
                    let hasFailure = false;
                    let firstError = "";
                    await Promise.all(
                        targetIds.map(async (targetId) => {
                            try {
                                const uploaded = await runCanvasImageGeneration({ targetNodeId: targetId, originNodeId: nodeId, config: { ...generationConfig, count: "1" }, prompt: effectivePrompt, references: referenceImages, signal: controller.signal });
                                const imageSize = fitNodeSize(uploaded.width, uploaded.height, imageConfig.width, imageConfig.height);
                                setNodes((prev) => {
                                    const root = prev.find((node) => node.id === rootId);
                                    return prev.map((node) => {
                                        if (node.id !== targetId && node.id !== rootId) return node;
                                        const center = { x: node.position.x + node.width / 2, y: node.position.y + node.height / 2 };
                                        if (node.id === rootId && (targetId === rootId || !root?.metadata?.primaryImageId))
                                            return {
                                                ...node,
                                                position: { x: center.x - imageSize.width / 2, y: center.y - imageSize.height / 2 },
                                                width: imageSize.width,
                                                height: imageSize.height,
                                                metadata: { ...node.metadata, ...imageMetadata(uploaded), status: NODE_STATUS_SUCCESS, primaryImageId: targetId },
                                            };
                                        if (node.id === targetId)
                                            return {
                                                ...node,
                                                position: { x: center.x - imageSize.width / 2, y: center.y - imageSize.height / 2 },
                                                width: imageSize.width,
                                                height: imageSize.height,
                                                metadata: { ...node.metadata, ...imageMetadata(uploaded), status: NODE_STATUS_SUCCESS },
                                            };
                                        return node;
                                    });
                                });
                                hasSuccess = true;
                                if (isConfigNode) setNodes((prev) => prev.map((node) => (node.id === nodeId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_SUCCESS, errorDetails: undefined } } : node)));
                                return true;
                            } catch (error) {
                                if (isGenerationCanceled(error)) return false;
                                const errorDetails = error instanceof Error ? error.message : "生成失败";
                                if (!firstError) firstError = errorDetails;
                                hasFailure = true;
                                setNodes((prev) => prev.map((node) => (node.id === targetId ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } } : node)));
                            } finally {
                                finishGenerationRequest(targetId, controller);
                            }
                            return false;
                        }),
                    );
                    if (count > 1) finishGenerationRequest(rootId, controller);
                    if (controller.signal.aborted) {
                        setNodes((prev) => prev.map((node) => (node.id === nodeId && isConfigNode && node.metadata?.status === NODE_STATUS_LOADING ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_IDLE, errorDetails: undefined } } : node)));
                        return;
                    }
                    if (hasFailure) {
                        message.error(hasSuccess ? "部分图片生成失败" : firstError || "生成失败");
                    }
                    setNodes((prev) =>
                        prev.map((node) =>
                            node.id === nodeId && isConfigNode
                                ? { ...node, metadata: { ...node.metadata, status: hasSuccess ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: hasSuccess ? undefined : "生成失败" } }
                                : node.id === nodeId && writeBackToImageNode
                                  ? { ...node, metadata: { ...node.metadata, status: hasSuccess ? NODE_STATUS_SUCCESS : NODE_STATUS_ERROR, errorDetails: hasSuccess ? undefined : "生成失败" } }
                                  : node.id === rootId && !hasSuccess && !targetIds.includes(node.id)
                                    ? { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails: "全部图片生成失败" } }
                                    : node,
                        ),
                    );
                    return;
                }

                if (mode === "video") {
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
                        const video = await runCanvasVideoGeneration({
                            targetNodeId: videoId,
                            config: generationConfig,
                            prompt: effectivePrompt,
                            references: generationContext.referenceImages,
                            videoReferences: generationContext.referenceVideos,
                            audioReferences: generationContext.referenceAudios,
                            signal: controller.signal,
                        });
                        const videoSize = fitNodeSize(video.width || spec.width, video.height || spec.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                        setNodes((prev) =>
                            prev.map((node) =>
                                node.id === videoId
                                    ? {
                                          ...node,
                                          width: videoSize.width,
                                          height: videoSize.height,
                                          position: { x: node.position.x + node.width / 2 - videoSize.width / 2, y: node.position.y + node.height / 2 - videoSize.height / 2 },
                                          metadata: {
                                              ...node.metadata,
                                              ...videoMetadata(video),
                                              prompt: effectivePrompt,
                                              model: generationConfig.model,
                                              size: generationConfig.size,
                                              seconds: generationConfig.videoSeconds,
                                              videoWorkflowId: generationConfig.videoWorkflowId,
                                              vquality: generationConfig.vquality,
                                              generateAudio: generationConfig.videoGenerateAudio,
                                              watermark: generationConfig.videoWatermark,
                                              references: generationReferenceUrls(generationContext),
                                          },
                                      }
                                    : node,
                            ),
                        );
                    } finally {
                        finishGenerationRequest(videoId, controller);
                    }
                    return;
                }

                if (mode === "audio") {
                    const spec = NODE_DEFAULT_SIZE[CanvasNodeType.Audio];
                    const isEmptyAudioNode = sourceNode?.type === CanvasNodeType.Audio && !sourceNode.metadata?.content;
                    const audioId = isEmptyAudioNode ? nodeId : nanoid();
                    const parent = sourceNode?.position || { x: 0, y: 0 };
                    const audioNode: CanvasNodeData = {
                        id: audioId,
                        type: CanvasNodeType.Audio,
                        title: effectivePrompt.slice(0, 32) || "Generated Audio",
                        position: isEmptyAudioNode ? sourceNode.position : { x: parent.x + (sourceNode?.width || spec.width) + 96, y: parent.y + ((sourceNode?.height || spec.height) - spec.height) / 2 },
                        width: isEmptyAudioNode ? sourceNode.width : spec.width,
                        height: isEmptyAudioNode ? sourceNode.height : spec.height,
                        metadata: { prompt: effectivePrompt, status: NODE_STATUS_LOADING, ...buildAudioGenerationMetadata(generationConfig) },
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
                        const audioOutcome = await requestAudioGenerationWithCharge({ ...generationConfig, userModelId: isUserModelValue(generationConfig.model) ? userModelIdOf(generationConfig.model) : "" }, effectivePrompt, { signal: controller.signal });
                        let audio: UploadedFile | null = null;
                        let storageFailure = "";
                        try {
                            audio = await storeGeneratedAudio(audioOutcome.result, generationConfig.audioFormat, effectivePrompt.slice(0, 80));
                        } catch (error) {
                            storageFailure = error instanceof Error ? error.message : "音频本地转存失败";
                        }
                        if (!audio) {
                            if (!(await isMediaSourceUsable(audioOutcome.result, "audio"))) {
                                void settleGenerationCharge(audioOutcome.chargeRequestId, "failed", "音频源数据不可用");
                                throw new Error("音频源数据不可用");
                            }
                            const localUrl = typeof audioOutcome.result === "string" ? audioOutcome.result : URL.createObjectURL(audioOutcome.result);
                            audio = { url: localUrl, storageKey: "", bytes: typeof audioOutcome.result === "string" ? 0 : audioOutcome.result.size, mimeType: typeof audioOutcome.result === "string" ? "audio/mpeg" : audioOutcome.result.type || "audio/mpeg" };
                            message.warning("音频转存失败，已使用源地址，访问可能较慢");
                        }
                        void settleGenerationCharge(audioOutcome.chargeRequestId, "success");
                        setNodes((prev) => prev.map((node) => (node.id === audioId ? { ...node, metadata: { ...node.metadata, ...audioMetadata(audio!), prompt: effectivePrompt, ...buildAudioGenerationMetadata(generationConfig) } } : node)));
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
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : "生成失败";
                message.error(errorDetails);
                setNodes((prev) =>
                    prev.map((node) => (node.id === nodeId || pendingChildIds.includes(node.id) ? (node.id === nodeId && !markSourceStatus ? node : { ...node, metadata: { ...node.metadata, status: NODE_STATUS_ERROR, errorDetails } }) : node)),
                );
            } finally {
                finishGenerationRequest(nodeId, runController);
                setRunningNodeId((current) => (current === nodeId ? null : current));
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
            const sourceNode = findRetrySourceNode(node.id, nodesRef.current, connectionsRef.current) || node;
            const batchRoot = node.metadata?.batchRootId ? nodesRef.current.find((item) => item.id === node.metadata?.batchRootId) : null;
            const savedImageMetadata = node.type === CanvasNodeType.Image ? { ...batchRoot?.metadata, ...node.metadata } : undefined;
            const hasSavedImageMetadata = Boolean(savedImageMetadata?.generationType);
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
                      }
                    : (() => {
                          const retryConfig = { ...buildGenerationConfig(effectiveConfig, sourceNode, node.type === CanvasNodeType.Text ? "text" : node.type === CanvasNodeType.Video ? "video" : node.type === CanvasNodeType.Audio ? "audio" : "image"), count: "1" };
                          return { ...retryConfig, userModelId: isUserModelValue(retryConfig.model) ? userModelIdOf(retryConfig.model) : "" };
                      })();
            if (!isAiConfigReady(generationConfig, generationConfig.model)) {
                openConfigDialog(true);
                return;
            }

            const context = hasSavedImageMetadata ? null : await hydrateNodeGenerationContext(buildNodeGenerationContext(sourceNode.id, nodesRef.current, connectionsRef.current, sourceNode.metadata?.prompt || node.metadata?.prompt || ""));
            const prompt = (savedImageMetadata?.prompt || context?.prompt || "").trim();
            if (!prompt) {
                message.warning("找不到提示词，无法重试");
                return;
            }
            const generationType = savedImageMetadata?.generationType;
            const useReferenceImages = generationType ? generationType === "edit" : Boolean(context?.referenceImages.length);
            const retryReferenceImages =
                hasSavedImageMetadata && savedImageMetadata ? await resolveMetadataReferences(savedImageMetadata) : useReferenceImages ? (context?.referenceImages.length ? context.referenceImages : sourceNodeReferenceImages(batchRoot || sourceNode)) : [];
            if (useReferenceImages && !retryReferenceImages) {
                message.error("参考图片已丢失，无法继续重试");
                setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails: "参考图片已丢失，无法继续重试" } } : item)));
                return;
            }
            const retryImages = retryReferenceImages || [];

            setRunningNodeId(node.id);
            setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_LOADING, errorDetails: undefined } } : item)));
            const controller = startGenerationRequest(node.id, sourceNode.id, node.id);

            try {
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
                    const video = await runCanvasVideoGeneration({
                        targetNodeId: node.id,
                        config: generationConfig,
                        prompt,
                        references: retryImages,
                        videoReferences: context?.referenceVideos || [],
                        audioReferences: context?.referenceAudios || [],
                        signal: controller.signal,
                    });
                    const videoSize = fitNodeSize(video.width || node.width, video.height || node.height, VIDEO_NODE_MAX_WIDTH, VIDEO_NODE_MAX_HEIGHT);
                    setNodes((prev) =>
                        prev.map((item) =>
                            item.id === node.id
                                ? {
                                      ...item,
                                      width: videoSize.width,
                                      height: videoSize.height,
                                      position: { x: item.position.x + item.width / 2 - videoSize.width / 2, y: item.position.y + item.height / 2 - videoSize.height / 2 },
                                      metadata: {
                                          ...item.metadata,
                                          ...videoMetadata(video),
                                          prompt,
                                          model: generationConfig.model,
                                          size: generationConfig.size,
                                          seconds: generationConfig.videoSeconds,
                                          videoWorkflowId: generationConfig.videoWorkflowId,
                                          vquality: generationConfig.vquality,
                                          generateAudio: generationConfig.videoGenerateAudio,
                                          watermark: generationConfig.videoWatermark,
                                      },
                                  }
                                : item,
                        ),
                    );
                    return;
                }
                if (node.type === CanvasNodeType.Audio) {
                    const audioOutcome = await requestAudioGenerationWithCharge({ ...generationConfig, userModelId: isUserModelValue(generationConfig.model) ? userModelIdOf(generationConfig.model) : "" }, prompt, { signal: controller.signal });
                    let audio: UploadedFile | null = null;
                    let storageFailure = "";
                    try {
                        audio = await storeGeneratedAudio(audioOutcome.result, generationConfig.audioFormat, prompt.slice(0, 80));
                    } catch (error) {
                        storageFailure = error instanceof Error ? error.message : "音频本地转存失败";
                    }
                    if (!audio) {
                        if (!(await isMediaSourceUsable(audioOutcome.result, "audio"))) {
                            void settleGenerationCharge(audioOutcome.chargeRequestId, "failed", "音频源数据不可用");
                            throw new Error("音频源数据不可用");
                        }
                        const localUrl = typeof audioOutcome.result === "string" ? audioOutcome.result : URL.createObjectURL(audioOutcome.result);
                        audio = { url: localUrl, storageKey: "", bytes: typeof audioOutcome.result === "string" ? 0 : audioOutcome.result.size, mimeType: typeof audioOutcome.result === "string" ? "audio/mpeg" : audioOutcome.result.type || "audio/mpeg" };
                        message.warning("音频转存失败，已使用源地址，访问可能较慢");
                    }
                    void settleGenerationCharge(audioOutcome.chargeRequestId, "success");
                    setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, ...audioMetadata(audio!), prompt, ...buildAudioGenerationMetadata(generationConfig) } } : item)));
                    return;
                }

                const uploadedImage = await runCanvasImageGeneration({ targetNodeId: node.id, originNodeId: sourceNode.id, config: generationConfig, prompt, references: useReferenceImages ? retryImages : [], signal: controller.signal });
                const imageConfig = NODE_DEFAULT_SIZE[CanvasNodeType.Image];
                const imageSize = fitNodeSize(uploadedImage.width, uploadedImage.height, imageConfig.width, imageConfig.height);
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
                      }
                    : buildImageGenerationMetadata(useReferenceImages ? "edit" : "generation", generationConfig, 1, retryImages);
                setNodes((prev) =>
                    prev.map((item) =>
                        item.id === node.id
                            ? {
                                  ...item,
                                  type: CanvasNodeType.Image,
                                  width: imageSize.width,
                                  height: imageSize.height,
                                  metadata: { ...item.metadata, ...imageMetadata(uploadedImage), prompt, ...generationMetadata },
                              }
                            : item,
                    ),
                );
            } catch (error) {
                if (isGenerationCanceled(error)) return;
                const errorDetails = error instanceof Error ? error.message : "生成失败";
                message.error(errorDetails);
                setNodes((prev) => prev.map((item) => (item.id === node.id ? { ...item, metadata: { ...item.metadata, status: NODE_STATUS_ERROR, errorDetails } } : item)));
            } finally {
                finishGenerationRequest(node.id, controller);
                setRunningNodeId(null);
            }
        },
        [effectiveConfig, finishGenerationRequest, isAiConfigReady, message, openConfigDialog, projectId, runCanvasImageGeneration, runCanvasVideoGeneration, startGenerationRequest],
    );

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
        [connectedNodesByNodeId, disconnectNodeReference, startNodeReferenceSelection, nodes, configInputsById, confirmStopGeneration, handleConfigNodeChange, handleGenerateNode, handleNodePromptChange, mentionReferencesByNodeId, renderPluginPanel, runningNodeId],
    );

    const renderNodeContentPanel = useCallback(
        (contentNode: CanvasNodeData) => (
            <CanvasConfigNodePanel
                node={contentNode}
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
        [configInputsById, confirmStopGeneration, handleConfigNodeChange, handleGenerateNode, runningNodeId],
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

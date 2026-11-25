import { useSyncExternalStore } from "react";
import { getImagePreviewRevision, previewUrlFor, subscribeImagePreviews } from "@/services/image-storage";
import { ArrowLeft, ArrowRight, BookOpen, CheckSquare, ClipboardPaste, Download, FolderPlus, History, ImagePlus, LoaderCircle, Plus, RefreshCw, SlidersHorizontal, Sparkles, Trash2, Upload, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { App, Button, Checkbox, Drawer, Empty, Image, Input, Modal, Progress, Tag, Tooltip, Typography } from "antd";
import { saveAs } from "file-saver";

import { ImageSettingsPanel } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { PromptSelectDialog } from "@/components/prompts/prompt-select-dialog";
import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { canvasThemes } from "@/lib/canvas-theme";
import { imageReferenceLabel } from "@/lib/image-reference-prompt";
import { modelOptionLabel, modelOptionName, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { useSharedConfigGate } from "@/hooks/use-shared-config-gate";
import { useThemeStore } from "@/stores/use-theme-store";
import { useUserStore } from "@/stores/use-user-store";
import { buildAiErrorRequestParams, buildAiErrorResponseResult, buildReferenceAssetLogParams, generationDurationSeconds, reportAiCall } from "@/services/ai-call-log";
import { nanoid } from "nanoid";
import { formatBytes, formatDuration, getDataUrlByteSize, readImageMeta } from "@/lib/image-utils";
import { referenceImageBytes, referenceImageFileError, referenceImagesError } from "@/lib/reference-image-limits";
import { createImageGenerationTask, pollImageGenerationTask, type ImageGenerationTask } from "@/services/api/image";
import { deleteStoredImages, resolveImageUrl, uploadImage } from "@/services/image-storage";
import { createUserLogStore } from "@/services/user-log-store";
import { useAssetStore } from "@/stores/use-asset-store";
import { useWorkbenchAgentStore } from "@/stores/use-workbench-agent-store";
import type { ReferenceImage } from "@/types/image";
import { WorkbenchLogList, type WorkbenchLogRow } from "@/components/workbench-log-list";

import type { GeneratedImage, GenerationResult, ImageGenerationLogItem, GenerationLog, GenerationLogConfig } from "@/types/image-generation";
import { compactImageLogTraces, canPollImageItem, finalizeImageLog, normalizeImageLogItem } from "@/lib/image-generation-log";

type UpdateAiConfig = <K extends keyof AiConfig>(key: K, value: AiConfig[K]) => void;

const RESULT_ACTION_BUTTON_CLASS = "min-w-0 whitespace-nowrap px-1.5 [&_.ant-btn-icon]:shrink-0";
const logStore = createUserLogStore<GenerationLog>("image");

export default function ImagePage() {
    useSyncExternalStore(subscribeImagePreviews, getImagePreviewRevision, getImagePreviewRevision);
    const { message } = App.useApp();
    const fileInputRef = useRef<HTMLInputElement>(null);
    const dragDepthRef = useRef(0);
    const logsRef = useRef<GenerationLog[]>([]);
    const displayedLogIdRef = useRef<string | null>(null);
    const activeItemKeysRef = useRef<Set<string>>(new Set());
    const pollTimersRef = useRef<Map<string, number>>(new Map());
    const generationControllersRef = useRef<Map<string, AbortController>>(new Map());
    const canceledItemKeysRef = useRef<Set<string>>(new Set());
    const config = useConfigStore((state) => state.config);
    const effectiveConfig = useEffectiveConfig();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useSharedConfigGate();
    const addAsset = useAssetStore((state) => state.addAsset);
    const [prompt, setPrompt] = useState("");
    const [references, setReferences] = useState<ReferenceImage[]>([]);
    const [results, setResults] = useState<GenerationResult[]>([]);
    const [logs, setLogs] = useState<GenerationLog[]>([]);
    const [running, setRunning] = useState(false);
    const [logsOpen, setLogsOpen] = useState(false);
    const [settingsOpen, setSettingsOpen] = useState(false);
    const [promptDialogOpen, setPromptDialogOpen] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [startedAt, setStartedAt] = useState(0);
    const [elapsedMs, setElapsedMs] = useState(0);
    const [selectedLogIds, setSelectedLogIds] = useState<string[]>([]);
    const [refreshingItemKeys, setRefreshingItemKeys] = useState<string[]>([]);
    const [previewLog, setPreviewLog] = useState<GenerationLog | null>(null);
    const [deleteConfirmOpen, setDeleteConfirmOpen] = useState(false);
    const [isReferenceDragActive, setIsReferenceDragActive] = useState(false);
    const [autoRunToken, setAutoRunToken] = useState(0);
    const imageCommand = useWorkbenchAgentStore((state) => state.imageCommand);
    const clearImageCommand = useWorkbenchAgentStore((state) => state.clearImageCommand);
    const updateAgentTask = useWorkbenchAgentStore((state) => state.updateTask);
    const processedCommandRef = useRef(0);
    const agentTaskIdRef = useRef<string | undefined>(undefined);

    const model = effectiveConfig.imageModel || effectiveConfig.model;
    const canGenerate = Boolean(prompt.trim());
    const generationCount = Math.max(1, Math.min(500, Number(config.count) || 1));

    useEffect(() => {
        if (!running || !startedAt) return;
        const timer = window.setInterval(() => setElapsedMs(performance.now() - startedAt), 1000);
        return () => window.clearInterval(timer);
    }, [running, startedAt]);


    const addReferences = async (files?: FileList | null) => {
        const imageFiles = Array.from(files || []).filter((file) => file.type.startsWith("image/"));
        if (!imageFiles.length) return;
        let totalBytes = (await Promise.all(references.map(referenceImageBytes))).reduce((sum, bytes) => sum + bytes, 0);
        const accepted: File[] = [];
        const rejected: string[] = [];
        for (const file of imageFiles) {
            const error = referenceImageFileError(file, totalBytes);
            if (error) rejected.push(error);
            else {
                accepted.push(file);
                totalBytes += file.size;
            }
        }
        if (rejected.length) message.warning(rejected.join("；"));
        if (!accepted.length) return;
        try {
            const nextReferences = await Promise.all(
                accepted.map(async (file) => {
                    const image = await uploadImage(file, { compress: true, title: file.name, source: "reference-upload" });
                    return { id: nanoid(), name: file.name, type: image.mimeType, dataUrl: image.url, storageKey: image.storageKey, bytes: image.bytes };
                }),
            );
            setReferences((value) => [...value, ...nextReferences]);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "参考图上传失败，请重试");
        }
    };

    const addReferencesFromClipboard = async () => {
        try {
            const items = await navigator.clipboard.read();
            const blobs = await Promise.all(items.flatMap((item) => item.types.filter((type) => type.startsWith("image/")).map((type) => item.getType(type))));
            if (!blobs.length) {
                message.error("剪切板里没有可读取的图片");
                return;
            }
            let totalBytes = (await Promise.all(references.map(referenceImageBytes))).reduce((sum, bytes) => sum + bytes, 0);
            const accepted: Blob[] = [];
            const rejected: string[] = [];
            blobs.forEach((blob, index) => {
                const error = referenceImageFileError({ size: blob.size, name: `clipboard-${index + 1}.png` }, totalBytes);
                if (error) rejected.push(error);
                else {
                    accepted.push(blob);
                    totalBytes += blob.size;
                }
            });
            if (rejected.length) message.warning(rejected.join("；"));
            if (!accepted.length) return;
            const nextReferences = await Promise.all(
                accepted.map(async (blob, index) => {
                    const image = await uploadImage(blob, { compress: true, title: `clipboard-${index + 1}.png`, source: "reference-upload", showProgress: true });
                    return { id: nanoid(), name: `clipboard-${index + 1}.png`, type: image.mimeType, dataUrl: image.url, storageKey: image.storageKey, bytes: image.bytes };
                }),
            );
            setReferences((value) => [...value, ...nextReferences]);
            message.success(`已读取 ${nextReferences.length} 张参考图`);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "参考图上传失败，请重试");
        }
    };

    const setLogState = useCallback((nextLogs: GenerationLog[]) => {
        const sorted = [...nextLogs].sort((a, b) => b.createdAt - a.createdAt);
        logsRef.current = sorted;
        setLogs(sorted);
        const displayed = displayedLogIdRef.current ? sorted.find((item) => item.id === displayedLogIdRef.current) : undefined;
        if (displayed) setResults(displayed.items.map((item) => logItemToResult(item, displayed.id)));
        setPreviewLog((current) => (current ? sorted.find((item) => item.id === current.id) || current : current));
    }, []);

    const saveLog = useCallback((log: GenerationLog) => {
        const normalized = finalizeImageLog(log);
        setLogState([normalized, ...logsRef.current.filter((item) => item.id !== normalized.id)]);
        void logStore.setItem(normalized.id, serializeLog(normalized)).catch((error) => {
            message.error(error instanceof Error ? error.message : "生成记录保存失败，请重试");
        });
        return normalized;
    }, [message, setLogState]);

    const updateLog = useCallback((logId: string, updater: (log: GenerationLog) => GenerationLog) => {
        const current = logsRef.current.find((item) => item.id === logId);
        if (!current) return undefined;
        return saveLog(updater(current));
    }, [saveLog]);

    const updateLogItem = useCallback((logId: string, itemId: string, patch: Partial<ImageGenerationLogItem>) => {
        const next = updateLog(logId, (log) => ({ ...log, items: log.items.map((item) => (item.id === itemId ? (["success", "failed"].includes(patch.status || "") ? normalizeImageLogItem({ ...item, ...patch }) : { ...item, ...patch }) : item)) }));
        if (next && next.status !== "生成中" && next.agentTaskId) {
            updateAgentTask(next.agentTaskId, {
                status: next.successCount ? "succeeded" : "failed",
                successCount: next.successCount,
                failCount: next.failCount,
                error: next.successCount ? undefined : next.items.find((item) => item.error)?.error || "生成失败",
            });
        }
        return next;
    }, [updateAgentTask, updateLog]);

    const clearItemPollTimer = useCallback((logId: string, itemId: string) => {
        const key = `${logId}:${itemId}`;
        const current = pollTimersRef.current.get(key);
        if (current) window.clearTimeout(current);
        pollTimersRef.current.delete(key);
    }, []);

    const scheduleItemPoll = useCallback((logId: string, itemId: string, delay = 5000) => {
        const key = `${logId}:${itemId}`;
        clearItemPollTimer(logId, itemId);
        const timer = window.setTimeout(() => {
            pollTimersRef.current.delete(key);
            void pollGenerationItemRef.current?.(logId, itemId);
        }, delay);
        pollTimersRef.current.set(key, timer);
    }, [clearItemPollTimer]);

    const completeImageItem = useCallback(async (logId: string, itemId: string, rawImage: { id: string; dataUrl: string }, trace?: { requestParams?: unknown; responseResult?: unknown }) => {
        const log = logsRef.current.find((item) => item.id === logId);
        const item = log?.items.find((entry) => entry.id === itemId);
        if (!log || !item) return;
        const resultReceivedAt = item.resultReceivedAt || Date.now();
        const taskCreatedAt = item.taskCreatedAt || log.createdAt;
        updateLogItem(logId, itemId, { status: "rendering", progress: 100, resultReceivedAt, waitingDurationMs: Math.max(0, resultReceivedAt - taskCreatedAt), error: undefined });
        try {
            const stored = await uploadImage(rawImage.dataUrl, { title: log.prompt.slice(0, 80), source: "generated", metadata: { logId, itemId, imageId: rawImage.id, taskCreatedAt: item.taskCreatedAt } });
            const renderCompletedAt = Date.now();
            const image: GeneratedImage = {
                id: rawImage.id,
                dataUrl: stored.url,
                storageKey: stored.storageKey,
                durationMs: renderCompletedAt - taskCreatedAt,
                width: stored.width,
                height: stored.height,
                bytes: stored.bytes,
                mimeType: stored.mimeType,
            };
            updateLogItem(logId, itemId, { status: "success", image, progress: 100, resultReceivedAt, waitingDurationMs: Math.max(0, resultReceivedAt - taskCreatedAt), renderDurationMs: Math.max(0, renderCompletedAt - resultReceivedAt), error: undefined, requestParams: trace?.requestParams ?? item.requestParams ?? item.task?.requestParams, responseResult: trace?.responseResult ?? item.responseResult });
            void reportAiCall({
                kind: "image",
                model: modelOptionName(log.model),
                status: "success",
                reason: `image generation: ${modelOptionName(log.model)}`,
                durationSeconds: generationDurationSeconds(taskCreatedAt, renderCompletedAt),
                upstreamDurationSeconds: generationDurationSeconds(taskCreatedAt, resultReceivedAt),
                localProcessingDurationSeconds: generationDurationSeconds(resultReceivedAt, renderCompletedAt),
                requestParams: trace?.requestParams ?? item.requestParams ?? item.task?.requestParams ?? { prompt: log.prompt, model: modelOptionName(log.model), size: log.config.size, aspectRatio: log.config.size, quality: log.config.quality, resolution: log.config.resolution, count: 1, ...buildReferenceAssetLogParams({ images: log.references.length }) },
                responseResult: {
                    upstreamResponse: trace?.responseResult ?? item.responseResult ?? null,
                    localResult: { storageKey: image.storageKey, width: image.width, height: image.height, mimeType: image.mimeType, bytes: image.bytes },
                },
            });
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : "图片保存失败";
            updateLogItem(logId, itemId, { status: "failed", error: `图片已生成，但本地处理失败：${errorMessage}`, resultReceivedAt, waitingDurationMs: Math.max(0, resultReceivedAt - taskCreatedAt), renderDurationMs: Math.max(0, Date.now() - resultReceivedAt) });
            void reportAiCall({ kind: "image", model: modelOptionName(log.model), status: "failed", reason: `image generation: ${modelOptionName(log.model)}`, durationSeconds: generationDurationSeconds(taskCreatedAt), upstreamDurationSeconds: generationDurationSeconds(taskCreatedAt, resultReceivedAt), localProcessingDurationSeconds: generationDurationSeconds(resultReceivedAt), requestParams: trace?.requestParams ?? item.requestParams ?? item.task?.requestParams ?? { prompt: log.prompt, model: modelOptionName(log.model), ...buildReferenceAssetLogParams({ images: log.references.length }) }, responseResult: { upstreamResponse: trace?.responseResult ?? item.responseResult ?? null, localError: buildAiErrorResponseResult(error) }, errorMessage });
        }
    }, [updateLogItem]);

    const pollGenerationItemRef = useRef<((logId: string, itemId: string, manual?: boolean) => Promise<void>) | null>(null);
    const pollGenerationItem = useCallback(async (logId: string, itemId: string, manual = false) => {
        const key = `${logId}:${itemId}`;
        if (canceledItemKeysRef.current.has(key) || activeItemKeysRef.current.has(key)) return;
        const log = logsRef.current.find((entry) => entry.id === logId);
        const item = log?.items.find((entry) => entry.id === itemId);
        if (!log || !item?.task || !canPollImageItem(item)) return;
        activeItemKeysRef.current.add(key);
        if (manual) setRefreshingItemKeys((value) => (value.includes(key) ? value : [...value, key]));
        try {
            const controller = generationControllersRef.current.get(key);
            const state = await pollImageGenerationTask({ ...effectiveConfig, ...log.config, model: item.task.model, imageModel: item.task.model, count: "1" }, item.task, { signal: controller?.signal });
            if (canceledItemKeysRef.current.has(key)) return;
            if (state.status === "completed") {
                const image = state.images[0];
                if (!image) throw new Error("图片任务已完成，但没有返回图片");
                const responseResult = item.task.createResponse === undefined ? state.responseResult : { createResponse: item.task.createResponse, finalResponse: state.responseResult };
                await completeImageItem(logId, itemId, image, { requestParams: item.task.requestParams, responseResult });
                generationControllersRef.current.delete(key);
                message.success("图片已生成");
            } else if (state.status === "failed") {
                updateLogItem(logId, itemId, { status: "failed", error: state.error, progress: 100, waitingDurationMs: Date.now() - (item.taskCreatedAt || log.createdAt) });
                void reportAiCall({ kind: "image", model: modelOptionName(log.model), status: "failed", reason: `image generation: ${modelOptionName(log.model)}`, durationSeconds: generationDurationSeconds(item.taskCreatedAt || log.createdAt), upstreamDurationSeconds: generationDurationSeconds(item.taskCreatedAt || log.createdAt), requestParams: item.task.requestParams, responseResult: item.task.createResponse === undefined ? state.responseResult : { createResponse: item.task.createResponse, finalResponse: state.responseResult }, errorMessage: state.error });
                generationControllersRef.current.delete(key);
                message.error(state.error);
            } else {
                updateLogItem(logId, itemId, { status: "waiting", progress: state.progress, waitingDurationMs: Date.now() - (item.taskCreatedAt || log.createdAt) });
                scheduleItemPoll(logId, itemId);
            }
        } catch (error) {
            if (canceledItemKeysRef.current.has(key) || (error instanceof DOMException && error.name === "AbortError")) return;
            if (manual) message.warning(error instanceof Error ? error.message : "刷新结果失败");
            scheduleItemPoll(logId, itemId);
        } finally {
            activeItemKeysRef.current.delete(key);
            if (manual) setRefreshingItemKeys((value) => value.filter((itemKey) => itemKey !== key));
        }
    }, [completeImageItem, effectiveConfig, message, scheduleItemPoll, updateLogItem]);
    pollGenerationItemRef.current = pollGenerationItem;

    const runGenerationSlot = useCallback(async (logId: string, itemId: string, snapshot: { text: string; config: AiConfig; references: ReferenceImage[] }) => {
        const key = `${logId}:${itemId}`;
        canceledItemKeysRef.current.delete(key);
        generationControllersRef.current.get(key)?.abort();
        const controller = new AbortController();
        generationControllersRef.current.set(key, controller);
        const taskCreatedAt = Date.now();
        updateLogItem(logId, itemId, { status: "creating", taskCreatedAt, waitingDurationMs: 0, renderDurationMs: 0, error: undefined });
        try {
            const start = await createImageGenerationTask(snapshot.config, snapshot.text, snapshot.references, undefined, { signal: controller.signal });
            if (start.mode === "immediate") {
                const image = start.images[0];
                if (!image) throw new Error("接口没有返回图片");
                await completeImageItem(logId, itemId, image, { requestParams: start.requestParams, responseResult: start.responseResult });
                generationControllersRef.current.delete(key);
                return;
            }
            updateLogItem(logId, itemId, { status: "waiting", task: start.task, taskCreatedAt, progress: 0 });
            await pollGenerationItem(logId, itemId);
        } catch (error) {
            if (canceledItemKeysRef.current.has(key) || (error instanceof DOMException && error.name === "AbortError")) return;
            const errorMessage = error instanceof Error ? error.message : "生成失败";
            updateLogItem(logId, itemId, { status: "failed", error: errorMessage, waitingDurationMs: Date.now() - taskCreatedAt });
            generationControllersRef.current.delete(key);
            void reportAiCall({ kind: "image", model: modelOptionName(snapshot.config.model), status: "failed", reason: `image generation: ${modelOptionName(snapshot.config.model)}`, durationSeconds: generationDurationSeconds(taskCreatedAt), upstreamDurationSeconds: generationDurationSeconds(taskCreatedAt), requestParams: buildAiErrorRequestParams(error) ?? { prompt: snapshot.text, model: modelOptionName(snapshot.config.model), ...buildReferenceAssetLogParams({ images: snapshot.references.length }) }, responseResult: buildAiErrorResponseResult(error), errorMessage });
        }
    }, [completeImageItem, pollGenerationItem, updateLogItem]);

    const cancelGenerationItem = useCallback((logId: string, itemId: string) => {
        const key = `${logId}:${itemId}`;
        const log = logsRef.current.find((entry) => entry.id === logId);
        const item = log?.items.find((entry) => entry.id === itemId);
        if (!log || !item || item.status === "rendering") return;
        canceledItemKeysRef.current.add(key);
        clearItemPollTimer(logId, itemId);
        generationControllersRef.current.get(key)?.abort();
        generationControllersRef.current.delete(key);
        updateLogItem(logId, itemId, { status: "failed", error: "已取消生成", waitingDurationMs: Date.now() - (item.taskCreatedAt || log.createdAt) });
        message.info("已取消生成");
    }, [clearItemPollTimer, message, updateLogItem]);

    const generate = async () => {
        const agentTaskId = agentTaskIdRef.current;
        agentTaskIdRef.current = undefined;
        const text = prompt.trim();
        if (!text) {
            message.error("请输入生图提示词");
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: "请输入生图提示词" });
            return;
        }
        if (!isAiConfigReady(effectiveConfig, model)) {
            message.warning("请先完成配置");
            openConfigDialog(true);
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: "生图配置不完整" });
            return;
        }
        const snapshot = buildRequestSnapshot();
        if (!snapshot) return;
        const referenceError = await referenceImagesError(snapshot.references);
        if (referenceError) {
            message.error(referenceError);
            if (agentTaskId) updateAgentTask(agentTaskId, { status: "failed", error: referenceError });
            return;
        }
        setElapsedMs(0);
        setRunning(true);
        setPreviewLog(null);
        const log = buildLog({ prompt: text, model, config: { ...snapshot.config, count: String(generationCount) }, references: snapshot.references, durationMs: 0, successCount: 0, failCount: 0, status: "生成中", images: [], items: Array.from({ length: generationCount }, () => ({ id: nanoid(), status: "creating" as const })), agentTaskId });
        displayedLogIdRef.current = log.id;
        saveLog(log);
        setResults(log.items.map((item) => logItemToResult(item, log.id)));
        setStartedAt(performance.now());
        if (agentTaskId) updateAgentTask(agentTaskId, { status: "running", error: undefined });
        await Promise.all(log.items.map((item) => runGenerationSlot(log.id, item.id, snapshot)));
        setRunning(false);
        void useUserStore.getState().refreshSession();
    };

    // 响应 Agent 面板下发的生图命令：填入提示词，并按需自动触发生成。
    useEffect(() => {
        if (!imageCommand || imageCommand.nonce === processedCommandRef.current) return;
        processedCommandRef.current = imageCommand.nonce;
        clearImageCommand();
        if (typeof imageCommand.prompt === "string") setPrompt(imageCommand.prompt);
        if (imageCommand.run && running) {
            if (imageCommand.taskId) updateAgentTask(imageCommand.taskId, { status: "failed", error: "生图工作台已有任务正在运行" });
            return;
        }
        if (imageCommand.run) {
            agentTaskIdRef.current = imageCommand.taskId;
            setAutoRunToken((value) => value + 1);
        }
    }, [imageCommand, clearImageCommand, running, updateAgentTask]);

    useEffect(() => {
        if (!autoRunToken) return;
        void generate();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [autoRunToken]);

    const downloadImage = (image: GeneratedImage, index: number) => {
        saveAs(image.dataUrl, `image-${index + 1}.png`);
    };

    const addResultToReferences = async (image: GeneratedImage, index: number) => {
        try {
            const stored = image.storageKey ? { ...image, url: image.dataUrl, mimeType: image.mimeType || "" } : await uploadImage(image.dataUrl, { source: "generated", title: `result-${index + 1}.png` });
            const totalBytes = (await Promise.all(references.map(referenceImageBytes))).reduce((sum, bytes) => sum + bytes, 0);
            const validationError = referenceImageFileError({ size: stored.bytes, name: `result-${index + 1}.png` }, totalBytes);
            if (validationError) {
                message.warning(validationError);
                return;
            }
            setReferences((value) => [...value, { id: nanoid(), name: `result-${index + 1}.png`, type: stored.mimeType, dataUrl: stored.url, storageKey: stored.storageKey, bytes: stored.bytes }]);
            message.success("已加入参考图");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "参考图上传失败，请重试");
        }
    };

    const saveResultToAssets = async (image: GeneratedImage, index: number) => {
        const stored = image.storageKey ? { ...image, url: image.dataUrl, mimeType: image.mimeType || "" } : await uploadImage(image.dataUrl);
        addAsset({
            kind: "image",
            title: `生成结果 ${index + 1}`,
            coverUrl: stored.url,
            tags: [],
            source: "生图工作台",
            data: { dataUrl: stored.url, storageKey: stored.storageKey, width: stored.width, height: stored.height, bytes: stored.bytes, mimeType: stored.mimeType },
            metadata: { source: "image-page", prompt },
        });
        message.success("已加入我的资产");
    };

    const insertPickedAsset = async (payload: InsertAssetPayload) => {
        if (payload.kind === "text") {
            setPrompt(payload.content);
        } else if (payload.kind === "image") {
            const totalBytes = (await Promise.all(references.map(referenceImageBytes))).reduce((sum, bytes) => sum + bytes, 0);
            const validationError = referenceImageFileError({ size: payload.bytes || 0, name: payload.title }, totalBytes);
            if (validationError) message.warning(validationError);
            else {
                try {
                    const stored = payload.storageKey ? { ...payload, url: payload.dataUrl, mimeType: payload.mimeType || "" } : await uploadImage(payload.dataUrl, { title: payload.title });
                    setReferences((value) => [...value, { id: nanoid(), name: payload.title, type: stored.mimeType, dataUrl: stored.url, storageKey: stored.storageKey, bytes: stored.bytes }]);
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "参考图上传失败，请重试");
                }
            }
        } else {
            message.warning("生图工作台只能使用文本或图片资产");
        }
        setAssetPickerOpen(false);
    };

    const createSession = () => {
        setPrompt("");
        setReferences([]);
        setResults([]);
        setElapsedMs(0);
        setStartedAt(0);
        setSelectedLogIds([]);
        setPreviewLog(null);
        displayedLogIdRef.current = null;
    };

    const deleteSelectedLogs = () => {
        const imageKeys = logs.filter((log) => selectedLogIds.includes(log.id)).flatMap((log) => log.images.map((image) => image.storageKey).filter((key): key is string => Boolean(key)));
        void Promise.all([deleteStoredImages(imageKeys), logStore.removeItems(selectedLogIds)]).then(() => setLogState(logsRef.current.filter((log) => !selectedLogIds.includes(log.id))));
        if (previewLog && selectedLogIds.includes(previewLog.id)) {
            setPreviewLog(null);
            setResults([]);
        }
        setSelectedLogIds([]);
        setDeleteConfirmOpen(false);
    };

    const previewGenerationLog = async (log: GenerationLog) => {
        setPreviewLog(log);
        displayedLogIdRef.current = log.id;
        setLogsOpen(false);
        setPrompt(log.prompt);
        setReferences(log.references || []);
        if (log.config.imageModel || log.model) updateConfig("imageModel", log.config.imageModel || log.model);
        if (log.config.quality) updateConfig("quality", log.config.quality);
        if (log.config.resolution) updateConfig("resolution", log.config.resolution);
        if (log.config.size) updateConfig("size", log.config.size);
        if (log.config.count) updateConfig("count", log.config.count);
        setResults(log.items.map((item) => logItemToResult(item, log.id)));
    };

    const buildRequestSnapshot = () => {
        const text = prompt.trim();
        if (!text) {
            message.error("请输入生图提示词");
            return null;
        }
        if (!isAiConfigReady(effectiveConfig, model)) {
            message.warning("请先完成配置");
            openConfigDialog(true);
            return null;
        }
        return { text, config: { ...effectiveConfig, model, count: "1" }, references: [...references] };
    };

    const retryResult = async (index: number) => {
        const snapshot = buildRequestSnapshot();
        if (!snapshot) return;
        const item = results[index];
        if (item?.logId && item.itemId) {
            updateLogItem(item.logId, item.itemId, { status: "creating", task: undefined, progress: 0, image: undefined, error: undefined, taskCreatedAt: Date.now(), resultReceivedAt: undefined, waitingDurationMs: 0, renderDurationMs: 0 });
            await runGenerationSlot(item.logId, item.itemId, snapshot);
            return;
        }
        const log = buildLog({ prompt: snapshot.text, model, config: { ...snapshot.config, count: "1" }, references: snapshot.references, durationMs: 0, successCount: 0, failCount: 0, status: "生成中", images: [], items: [{ id: nanoid(), status: "creating" }] });
        displayedLogIdRef.current = log.id;
        saveLog(log);
        setResults(log.items.map((item) => logItemToResult(item, log.id)));
        await runGenerationSlot(log.id, log.items[0].id, snapshot);
    };

    useEffect(() => {
        let disposed = false;
        void readStoredLogs().then((stored) => {
            if (disposed) return;
            setLogState(stored);
            stored.forEach((log) => log.items.filter((item) => canPollImageItem(item)).forEach((item) => scheduleItemPoll(log.id, item.id, 200)));
        }).catch((error) => {
            if (!disposed) message.error(error instanceof Error ? error.message : "生成记录读取失败");
        });
        return () => {
            disposed = true;
            pollTimersRef.current.forEach((timer) => window.clearTimeout(timer));
            pollTimersRef.current.clear();
            generationControllersRef.current.forEach((controller) => controller.abort());
            generationControllersRef.current.clear();
        };
    }, [message, scheduleItemPoll, setLogState]);

    return (
        <div className="flex h-full flex-col overflow-hidden bg-surface text-fg">
            <main className="grid min-h-0 flex-1 grid-cols-1 gap-3 overflow-y-auto p-3 lg:grid-cols-[300px_minmax(0,1fr)] lg:overflow-hidden xl:grid-cols-[320px_minmax(0,1fr)]">
                <aside className="thin-scrollbar hidden min-h-0 flex-col overflow-hidden rounded-lg border border-line bg-card p-3 shadow-sm lg:flex">
                    <LogPanel
                        logs={logs}
                        selectedLogIds={selectedLogIds}
                        activeLogId={previewLog?.id}
                        onSelectedLogIdsChange={setSelectedLogIds}
                        onCreateSession={createSession}
                        onDeleteSelected={() => setDeleteConfirmOpen(true)}
                        onPreviewLog={(log) => void previewGenerationLog(log)}
                    />
                </aside>

                <section className="grid gap-3 lg:min-h-0 lg:overflow-hidden xl:grid-cols-[420px_minmax(0,1fr)]">
                    <div className="thin-scrollbar flex flex-col rounded-lg border border-line bg-card p-4 shadow-sm lg:min-h-0 lg:overflow-y-auto">
                        <div>
                            <div className="flex items-start justify-between gap-3">
                                <div className="flex min-w-0 items-center gap-3">
                                    <span className="flex size-10 shrink-0 items-center justify-center rounded-md bg-blue-100 text-blue-800 dark:bg-blue-950 dark:text-blue-300">
                                        <ImagePlus className="size-5" />
                                    </span>
                                    <div className="min-w-0">
                                        <h1 className="text-lg font-semibold text-fg">生图工作台</h1>
                                        <p className="mt-1 text-xs text-fg-muted">生成、编辑与拼合图片</p>
                                    </div>
                                </div>
                                <div className="flex shrink-0 gap-2 lg:hidden">
                                    <Button icon={<History className="size-4" />} onClick={() => setLogsOpen(true)}>
                                        记录
                                    </Button>
                                    <Button icon={<SlidersHorizontal className="size-4" />} onClick={() => setSettingsOpen(true)}>
                                        参数
                                    </Button>
                                </div>
                            </div>
                        </div>

                        <div className="mt-6 space-y-5">
                            <div>
                                <div className="mb-2 flex items-center justify-between gap-3">
                                    <span className="text-base font-semibold">提示词</span>
                                    <div className="flex gap-2">
                                        <Button size="small" icon={<BookOpen className="size-3.5" />} onClick={() => setPromptDialogOpen(true)}>
                                            查看提示词库
                                        </Button>
                                        <Button size="small" icon={<FolderPlus className="size-3.5" />} onClick={() => setAssetPickerOpen(true)}>
                                            查看我的资产
                                        </Button>
                                    </div>
                                </div>
                                <Input.TextArea value={prompt} onChange={(event) => setPrompt(event.target.value)} rows={7} placeholder="描述画面主体、风格、构图、光线和用途" />
                            </div>

                            <div className="min-w-0">
                                <div className="mb-2 flex items-center justify-between gap-3">
                                    <span className="text-base font-semibold">参考图</span>
                                    <div className="flex gap-2">
                                        <Button size="small" icon={<ClipboardPaste className="size-3.5" />} onClick={() => void addReferencesFromClipboard()}>
                                            剪切板
                                        </Button>
                                        <Button size="small" icon={<Upload className="size-3.5" />} onClick={() => fileInputRef.current?.click()}>
                                            上传
                                        </Button>
                                    </div>
                                </div>
                                <div
                                    className={`hover-scrollbar hover-scrollbar-hint relative flex min-h-24 w-full min-w-0 max-w-full gap-2 overflow-x-scroll overflow-y-hidden rounded-lg border border-dashed p-2 pb-3 overscroll-x-contain transition-colors ${isReferenceDragActive ? "border-line bg-subtle/80" : "border-line"}`}
                                    onDragEnter={(event) => {
                                        event.preventDefault();
                                        dragDepthRef.current += 1;
                                        if (event.dataTransfer.types.includes("Files")) setIsReferenceDragActive(true);
                                    }}
                                    onDragOver={(event) => {
                                        event.preventDefault();
                                        event.dataTransfer.dropEffect = "copy";
                                    }}
                                    onDragLeave={(event) => {
                                        event.preventDefault();
                                        dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
                                        if (!dragDepthRef.current) setIsReferenceDragActive(false);
                                    }}
                                    onDrop={(event) => {
                                        event.preventDefault();
                                        dragDepthRef.current = 0;
                                        setIsReferenceDragActive(false);
                                        void addReferences(event.dataTransfer.files);
                                    }}
                                    onWheel={(event) => {
                                        if (event.currentTarget.scrollWidth <= event.currentTarget.clientWidth) return;
                                        event.preventDefault();
                                        event.currentTarget.scrollLeft += event.deltaY;
                                    }}
                                >
                                    {references.map((item, index) => (
                                        <div key={item.id} className="group relative size-20 shrink-0 overflow-hidden rounded-md border border-line">
                                            <img src={previewUrlFor(item.storageKey) || item.dataUrl} alt={item.name} className="size-full object-cover" />
                                            <span className="absolute left-1 top-1 rounded bg-black/60 px-1.5 py-0.5 text-[10px] font-medium text-white">{imageReferenceLabel(index)}</span>
                                            <ReferenceOrderButtons index={index} total={references.length} onMove={(offset) => setReferences((value) => moveListItem(value, index, offset))} />
                                            <button
                                                type="button"
                                                className="absolute right-1 top-1 hidden size-6 items-center justify-center rounded bg-black/60 text-white group-hover:flex"
                                                onClick={() => setReferences((value) => value.filter((ref) => ref.id !== item.id))}
                                                aria-label="移除参考图"
                                            >
                                                <Trash2 className="size-3.5" />
                                            </button>
                                        </div>
                                    ))}
                                    {!references.length ? <div className="flex min-w-full items-center justify-center text-sm text-fg-muted">{isReferenceDragActive ? "松开即可添加参考图" : "暂无参考图，可将图片拖到这里"}</div> : null}
                                </div>
                            </div>

                            <div className="flex items-center justify-between rounded-lg border border-line bg-surface px-3 py-2 text-sm sm:hidden">
                                <span className="truncate text-fg-muted">
                                    {modelOptionLabel(effectiveConfig, model)} · {effectiveConfig.resolution} · {effectiveConfig.size} · {effectiveConfig.quality}
                                </span>
                                <Button size="small" type="text" icon={<SlidersHorizontal className="size-4" />} onClick={() => setSettingsOpen(true)}>
                                    调整
                                </Button>
                            </div>

                            <div className="hidden gap-4 sm:grid sm:grid-cols-2">
                                <GenerationSettings config={effectiveConfig} model={model} updateConfig={updateConfig} openConfigDialog={openConfigDialog} />
                            </div>
                        </div>

                        <div className="mt-auto pt-6">
                            <Button type="primary" size="large" block icon={<Sparkles className="size-4" />} loading={running} disabled={!canGenerate || running} onClick={() => void generate()}>
                                开始生成
                            </Button>
                        </div>
                    </div>

                    <div className="thin-scrollbar rounded-lg border border-line bg-card p-4 shadow-sm lg:min-h-0 lg:overflow-y-auto lg:p-5">
                        <div className="mb-4 flex items-center justify-between gap-3">
                            <div>
                                <h2 className="text-xl font-semibold">生成结果</h2>
                            </div>
                            {running ? <Tag className="m-0 px-2 py-1">等待 {formatDuration(elapsedMs)}</Tag> : null}
                        </div>
                        {results.length ? (
                            <div className="grid gap-4 sm:grid-cols-2 2xl:grid-cols-3">
                                {results.map((result, index) =>
                                    result.status === "success" && result.image?.resourceDeleted ? (
                                        <div key={result.id} className="flex aspect-square items-center justify-center rounded-lg border border-line text-sm text-fg-muted">资源已被清理</div>
                                    ) : result.status === "success" && result.image ? (
                                        <ResultImageCard key={result.id} result={result} image={result.image} index={index} onEdit={addResultToReferences} onDownload={downloadImage} onSaveAsset={saveResultToAssets} />
                                    ) : result.status === "failed" ? (
                                        <FailedImageCard key={result.id} error={result.error || "生成失败"} onRetry={() => retryResult(index)} />
                                    ) : (
                                        <PendingImageCard key={result.id} result={result} refreshing={Boolean(result.logId && result.itemId && refreshingItemKeys.includes(`${result.logId}:${result.itemId}`))} onRefresh={result.phase === "waiting" && result.logId && result.itemId ? () => void pollGenerationItem(result.logId!, result.itemId!, true) : undefined} onCancel={result.phase !== "rendering" && result.logId && result.itemId ? () => cancelGenerationItem(result.logId!, result.itemId!) : undefined} />
                                    ),
                                )}
                            </div>
                        ) : (
                            <div className="flex min-h-[320px] flex-col items-center justify-center rounded-lg border border-dashed border-line-strong text-center lg:min-h-[560px]">
                                <ImagePlus className="mb-4 size-11 text-fg-faint" />
                                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有生成图片" />
                            </div>
                        )}
                    </div>
                </section>
            </main>
            <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                multiple
                className="hidden"
                onChange={(event) => {
                    void addReferences(event.target.files);
                    event.target.value = "";
                }}
            />
            <Drawer title="生成记录" placement="bottom" size="large" open={logsOpen} onClose={() => setLogsOpen(false)}>
                <LogPanel
                    logs={logs}
                    selectedLogIds={selectedLogIds}
                    activeLogId={previewLog?.id}
                    onSelectedLogIdsChange={setSelectedLogIds}
                    onCreateSession={createSession}
                    onDeleteSelected={() => setDeleteConfirmOpen(true)}
                    onPreviewLog={(log) => void previewGenerationLog(log)}
                />
            </Drawer>
            <Drawer title="参数" placement="bottom" size="82vh" open={settingsOpen} onClose={() => setSettingsOpen(false)}>
                <div className="grid grid-cols-2 gap-3 pb-4">
                    <GenerationSettings config={effectiveConfig} model={model} updateConfig={updateConfig} openConfigDialog={openConfigDialog} />
                </div>
            </Drawer>
            <PromptSelectDialog open={promptDialogOpen} onOpenChange={setPromptDialogOpen} onSelect={setPrompt} />
            <AssetPickerModal open={assetPickerOpen} onInsert={(payload) => void insertPickedAsset(payload)} onClose={() => setAssetPickerOpen(false)} />
            <Modal title="删除生成记录" open={deleteConfirmOpen} onCancel={() => setDeleteConfirmOpen(false)} onOk={deleteSelectedLogs} okText="删除" okButtonProps={{ danger: true }} cancelText="取消">
                确定删除选中的 {selectedLogIds.length} 条生成记录吗？
            </Modal>
        </div>
    );
}

function GenerationSettings({ config, model, updateConfig, openConfigDialog }: { config: AiConfig; model: string; updateConfig: UpdateAiConfig; openConfigDialog: (shouldPromptContinue?: boolean) => void }) {
    const theme = canvasThemes[useThemeStore((state) => state.theme)];

    return (
        <>
            <label className="col-span-2 block min-w-0 sm:col-span-1">
                <span className="mb-1.5 block text-sm font-semibold sm:mb-2 sm:text-base">模型</span>
                <ModelPicker config={config} value={model} onChange={(value) => updateConfig("imageModel", value)} capability="image" fullWidth onMissingConfig={() => openConfigDialog(false)} />
            </label>
            <div className="col-span-2">
                <ImageSettingsPanel config={config} onConfigChange={(key, value) => updateConfig(key, value)} theme={theme} showTitle={false} className="space-y-4" maxCount={500} />
            </div>
        </>
    );
}

function ResultImageCard({
    result,
    image,
    index,
    onEdit,
    onDownload,
    onSaveAsset,
}: {
    result: GenerationResult;
    image: GeneratedImage;
    index: number;
    onEdit: (image: GeneratedImage, index: number) => void;
    onDownload: (image: GeneratedImage, index: number) => void;
    onSaveAsset: (image: GeneratedImage, index: number) => void;
}) {
    return (
        <div className="overflow-hidden rounded-lg border border-line bg-background">
            <Image src={image.dataUrl} alt={`生成结果 ${index + 1}`} className="aspect-square object-cover" />
            <div className="space-y-2 border-t border-line px-3 py-2.5">
                <div className="flex min-w-0 flex-wrap items-center gap-x-2 gap-y-1 text-xs text-fg-muted">
                    <span>
                        {image.width}x{image.height}
                    </span>
                    <span>{formatBytes(image.bytes)}</span>
                    <span>等待 {formatDuration(result.waitingDurationMs || 0)}</span>
                    <span>本地处理 {formatDuration(result.renderDurationMs || 0)}</span>
                </div>
                <div className="grid min-w-0 grid-cols-3 gap-2">
                    <Tooltip title="添加到资产">
                        <Button className={RESULT_ACTION_BUTTON_CLASS} size="small" onClick={() => void onSaveAsset(image, index)}>
                            资产
                        </Button>
                    </Tooltip>
                    <Tooltip title="加入参考图">
                        <Button className={RESULT_ACTION_BUTTON_CLASS} size="small" onClick={() => void onEdit(image, index)}>
                            参考
                        </Button>
                    </Tooltip>
                    <Tooltip title="下载">
                        <Button className={RESULT_ACTION_BUTTON_CLASS} size="small" onClick={() => onDownload(image, index)}>
                            下载
                        </Button>
                    </Tooltip>
                </div>
            </div>
        </div>
    );
}

function PendingImageCard({ result, refreshing, onRefresh, onCancel }: { result: GenerationResult; refreshing: boolean; onRefresh?: () => void; onCancel?: () => void }) {
    const now = useElapsedClock(result.status === "pending");
    const waitingMs = result.phase === "rendering"
        ? result.waitingDurationMs || 0
        : Math.max(result.waitingDurationMs || 0, result.taskCreatedAt ? now - result.taskCreatedAt : 0);
    const renderMs = result.phase === "rendering" ? Math.max(result.renderDurationMs || 0, result.resultReceivedAt ? now - result.resultReceivedAt : 0) : 0;
    return (
        <div className="relative aspect-square overflow-hidden rounded-lg border border-dashed border-line-strong bg-surface">
            <div className="absolute inset-0 opacity-60" style={{ backgroundImage: "radial-gradient(circle, rgba(120,113,108,0.35) 1.4px, transparent 1.6px)", backgroundSize: "16px 16px" }} />
            <div className="absolute inset-0 flex flex-col items-center justify-center gap-3 px-5 text-sm text-fg-muted">
                {result.progress === undefined ? <LoaderCircle className="size-7 animate-spin" /> : <Progress type="circle" percent={result.progress} size={72} />}
                <span>{result.phase === "rendering" ? "正在保存并渲染图片" : result.progress === undefined ? "正在创建任务" : `当前进度 ${result.progress}%`}</span>
                <span className="text-xs">等待结果 {formatDuration(waitingMs)}{result.phase === "rendering" ? ` · 本地处理 ${formatDuration(renderMs)}` : ""}</span>
                {result.phase !== "rendering" && (onRefresh || onCancel) ? <div className="flex gap-2">{onRefresh ? <Button size="small" icon={<RefreshCw className={`size-3.5 ${refreshing ? "animate-spin" : ""}`} />} loading={refreshing} onClick={onRefresh}>刷新结果</Button> : null}{onCancel ? <Button size="small" danger icon={<X className="size-3.5" />} onClick={onCancel}>取消</Button> : null}</div> : null}
            </div>
        </div>
    );
}

function useElapsedClock(active: boolean) {
    const [now, setNow] = useState(Date.now());
    useEffect(() => {
        if (!active) return;
        setNow(Date.now());
        const timer = window.setInterval(() => setNow(Date.now()), 1000);
        return () => window.clearInterval(timer);
    }, [active]);
    return now;
}

function FailedImageCard({ error, onRetry }: { error: string; onRetry: () => void }) {
    return (
        <div className="overflow-hidden rounded-lg border border-red-200 bg-red-50 dark:border-red-950 dark:bg-red-950/20">
            <div className="flex aspect-square flex-col items-center justify-center gap-3 p-5 text-center">
                <div className="text-sm font-medium text-red-600 dark:text-red-300">生成失败</div>
                <Typography.Paragraph ellipsis={{ rows: 4 }} className="!mb-0 !text-xs !text-red-500 dark:!text-red-300">
                    {error}
                </Typography.Paragraph>
            </div>
            <div className="flex justify-end border-t border-red-200 p-3 dark:border-red-950">
                <Button size="small" danger onClick={onRetry}>
                    重试
                </Button>
            </div>
        </div>
    );
}

function updateResultAt(results: GenerationResult[], index: number, next: Partial<GenerationResult>) {
    return results.map((item, itemIndex) => (itemIndex === index ? { ...item, ...next } : item));
}

function LogPanel({
    logs,
    selectedLogIds,
    activeLogId,
    onSelectedLogIdsChange,
    onCreateSession,
    onDeleteSelected,
    onPreviewLog,
}: {
    logs: GenerationLog[];
    selectedLogIds: string[];
    activeLogId?: string;
    onSelectedLogIdsChange: (ids: string[]) => void;
    onCreateSession: () => void;
    onDeleteSelected: () => void;
    onPreviewLog: (log: GenerationLog) => void;
}) {
    const rows = useMemo<WorkbenchLogRow[]>(() => logs.map((log) => ({
        id: log.id,
        title: log.title,
        status: log.failCount ? `成功 ${log.successCount ?? log.imageCount} · 失败 ${log.failCount}` : `成功 ${log.successCount ?? log.imageCount}`,
        statusTone: log.failCount ? "error" : "success",
        detail: `${log.imageCount} 张 · ${formatDuration(log.durationMs)}`,
        time: log.time,
    })), [logs]);
    const handleSelect = useCallback((id: string) => {
        const log = logs.find((item) => item.id === id);
        if (log) onPreviewLog(log);
    }, [logs, onPreviewLog]);
    return <WorkbenchLogList logs={rows} selectedIds={selectedLogIds} activeId={activeLogId} onSelectedIdsChange={onSelectedLogIdsChange} onCreate={onCreateSession} onDelete={onDeleteSelected} onSelect={handleSelect} />;
}

async function readStoredLogs() {
    if (typeof window === "undefined") return [];
    const values: GenerationLog[] = [];
    await logStore.iterate((value) => { values.push(value); });
    const logs = await Promise.all(values.map(normalizeLog));
    return logs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
}

async function normalizeLog(log: Partial<GenerationLog>): Promise<GenerationLog> {
    const references = await Promise.all(
        (log.references || []).map(async (item) => ({
            ...item,
            dataUrl: await resolveImageUrl(item.storageKey, item.dataUrl),
        })),
    );
    const images = await Promise.all(
        [...new Map([...(log.images || []), ...(log.items || []).flatMap((item) => item.image ? [item.image] : [])].map((image) => [image.id, image])).values()].map(async (item) => ({
            ...item,
            dataUrl: item.resourceDeleted ? "" : await resolveImageUrl(item.storageKey, item.dataUrl),
        })),
    );
    const config = normalizeLogConfig(log);
    return finalizeImageLog({
        id: log.id || nanoid(),
        createdAt: log.createdAt || Date.now(),
        title: log.title || log.model || "未命名",
        prompt: log.prompt || log.title || "",
        time: log.time || new Date().toLocaleString("zh-CN", { hour12: false }),
        model: log.model || config.imageModel || "",
        config,
        references,
        durationMs: log.durationMs || 0,
        successCount: log.successCount ?? log.imageCount ?? 0,
        failCount: log.failCount || 0,
        imageCount: log.imageCount || log.successCount || 0,
        size: log.size || config.size || "",
        quality: log.quality || config.quality || "",
        resolution: log.resolution || config.resolution || "",
        status: log.status || "成功",
        items: (log.items?.length ? log.items : images.map((image) => ({ id: image.id, status: "success" as const, image }))).map((item) => normalizeImageLogItem({ ...item, image: item.image ? images.find((image) => image.id === item.image?.id) || item.image : undefined })),
        images,
        thumbnails: images.map((image) => image.dataUrl).filter(Boolean),
        agentTaskId: log.agentTaskId,
    });
}

function serializeLog(log: GenerationLog): GenerationLog {
    return compactImageLogTraces({
        ...log,
        references: log.references.map((item) => ({ ...item, dataUrl: item.storageKey ? "" : item.dataUrl })),
        items: log.items.map((item) => ({ ...item, image: item.image ? { ...item.image, dataUrl: item.image.storageKey ? "" : item.image.dataUrl } : undefined })),
        images: log.images.map((image) => ({ ...image, dataUrl: image.storageKey ? "" : image.dataUrl })),
        thumbnails: [],
    });
}

function normalizeLogConfig(log: Partial<GenerationLog>): GenerationLogConfig {
    return {
        model: log.config?.model || log.model || "",
        imageModel: log.config?.imageModel || log.model || "",
        quality: log.config?.quality || log.quality || "",
        resolution: log.config?.resolution || log.resolution || "",
        size: log.config?.size || log.size || "",
        count: log.config?.count || String(log.imageCount || log.successCount || 1),
    };
}

function logItemToResult(item: ImageGenerationLogItem, logId?: string): GenerationResult {
    return {
        id: item.id,
        logId,
        itemId: item.id,
        status: item.status === "success" ? "success" : item.status === "failed" ? "failed" : "pending",
        phase: item.status === "rendering" ? "rendering" : item.status === "waiting" ? "waiting" : "creating",
        progress: item.progress,
        taskCreatedAt: item.taskCreatedAt,
        resultReceivedAt: item.resultReceivedAt,
        waitingDurationMs: item.waitingDurationMs,
        renderDurationMs: item.renderDurationMs,
        image: item.image,
        error: item.error,
    };
}

function moveListItem<T>(items: T[], index: number, offset: number) {
    const targetIndex = index + offset;
    if (targetIndex < 0 || targetIndex >= items.length) return items;
    const next = [...items];
    [next[index], next[targetIndex]] = [next[targetIndex], next[index]];
    return next;
}

function ReferenceOrderButtons({ index, total, onMove }: { index: number; total: number; onMove: (offset: number) => void }) {
    if (total <= 1) return null;
    return (
        <div className="absolute inset-x-1 bottom-1 flex justify-between">
            <Button size="small" className="!h-6 !w-6 !min-w-6 !rounded-full !bg-white/85 !p-0 !shadow-sm" icon={<ArrowLeft className="size-3" />} disabled={index <= 0} onClick={() => onMove(-1)} />
            <Button size="small" className="!h-6 !w-6 !min-w-6 !rounded-full !bg-white/85 !p-0 !shadow-sm" icon={<ArrowRight className="size-3" />} disabled={index >= total - 1} onClick={() => onMove(1)} />
        </div>
    );
}

function buildLog({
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
    config: GenerationLogConfig;
    references: ReferenceImage[];
    durationMs: number;
    successCount: number;
    failCount: number;
    status: GenerationLog["status"];
    images: GeneratedImage[];
    items?: ImageGenerationLogItem[];
    agentTaskId?: string;
}): GenerationLog {
    const logConfig = {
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

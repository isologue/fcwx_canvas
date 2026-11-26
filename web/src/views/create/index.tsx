"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { App, Drawer, Image, Tooltip } from "antd";
import { ArrowUp, ChevronLeft, ChevronRight, Download, FileStack, FolderPlus, History, LoaderCircle, Music2, Plus, Square, Trash2, X } from "lucide-react";
import { saveAs } from "file-saver";
import { motion } from "motion/react";
import { nanoid } from "nanoid";

import { AssetPickerModal, type InsertAssetPayload } from "@/components/canvas/asset-picker-modal";
import { imageAspectOptions } from "@/components/image-settings-panel";
import { ModelPicker } from "@/components/model-picker";
import { useSharedConfigGate } from "@/hooks/use-shared-config-gate";
import { buildImageGenerationLog, compactImageLogTraces, finalizeImageLog } from "@/lib/image-generation-log";
import { referenceImageBytes, referenceImageFileError, referenceImagesError } from "@/lib/reference-image-limits";
import { createImageGenerationTask, pollImageGenerationTask, type ImageGenerationTask } from "@/services/api/image";
import { createVideoGenerationTask, pollVideoGenerationTask, settleVideoTaskCredits, storeGeneratedVideo, videoTaskPollInterval, type VideoGenerationResult } from "@/services/api/video";
import { FILE_TASK_POLL_INTERVAL_MS, createEditableFileTask, downloadEditableFile, pollEditableFileTask } from "@/services/api/editable-files";
import type { EditableFileKind } from "@/types/file-generation";
import { resolveImageUrl, uploadImage } from "@/services/image-storage";
import { storageFileUrl } from "@/services/storage-url";
import { uploadMediaFile } from "@/services/file-storage";
import { buildVideoConfig } from "@/lib/video-config";
import { createUserLogStore } from "@/services/user-log-store";
import { useAssetStore } from "@/stores/use-asset-store";
import { useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import type { ReferenceImage } from "@/types/image";
import type { ReferenceAudio, ReferenceVideo } from "@/types/media";
import type { GeneratedImage, GenerationLog, ImageGenerationLogItem } from "@/types/image-generation";

import { AspectPill, CountPill, ModePill, SliderPill, type ParamOption } from "./components/param-controls";

/*
 * 注意：项目里有一条未分层的 `input, button, select { color: inherit }` 规则，
 * 它优先于 Tailwind 的 @layer utilities，所以 <button> 上的 text-* 类不会生效。
 * 本页所有按钮的文字色都放在内层 <span>/<svg> 上，不要写在 <button> 自身。
 */
const TEXT_MUTED = "text-fg-muted";

const logStore = createUserLogStore<GenerationLog>("image");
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
    { value: "auto", label: "自动" },
    { value: "low", label: "低" },
    { value: "medium", label: "中" },
    { value: "high", label: "高" },
    { value: "xhigh", label: "极高" },
    { value: "max", label: "最高" },
];
const VQUALITY_OPTIONS: ParamOption[] = [
    { value: "480", label: "480p" },
    { value: "768", label: "768p" },
    { value: "1080", label: "1080p" },
    { value: "2K", label: "2K" },
    { value: "4K", label: "4K" },
];
const VSECONDS_OPTIONS: ParamOption[] = [
    { value: "6", label: "6s" },
    { value: "10", label: "10s" },
    { value: "12", label: "12s" },
    { value: "15", label: "15s" },
];
// MiniMax 的工作流决定视频怎么生成（文生 / 首尾帧 / 多参考…），其余渠道没有这个概念。
const VWORKFLOW_OPTIONS: ParamOption[] = [
    { value: "none", label: "默认" },
    { value: "auto", label: "自动" },
    { value: "text-to-video", label: "文生" },
    { value: "fl2v", label: "首尾帧" },
    { value: "multi-reference", label: "多参考" },
    { value: "cf-fl2v", label: "CF 首尾帧" },
    { value: "cf-multi-reference", label: "CF 多参考" },
    { value: "cf-mj", label: "CF-MJ" },
];
const FILE_KIND_OPTIONS: ParamOption[] = [
    { value: "ppt", label: "PPTX" },
    { value: "psd", label: "PSD" },
    { value: "svg", label: "SVG" },
];

type CreateMode = "image" | "video" | "file";

const MODES: Array<{ key: CreateMode; label: string }> = [
    { key: "image", label: "图片" },
    { key: "video", label: "视频" },
    { key: "file", label: "PPT&PSD" },
];

export default function QuickCreatePage() {
    const { message } = App.useApp();
    const effectiveConfig = useEffectiveConfig();
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const isAiConfigReady = useConfigStore((state) => state.isAiConfigReady);
    const openConfigDialog = useSharedConfigGate();
    const addAsset = useAssetStore((state) => state.addAsset);
    const fileInputRef = useRef<HTMLInputElement>(null);
    const scrollRef = useRef<HTMLDivElement>(null);
    const abortRef = useRef<AbortController | null>(null);
    const [mode, setMode] = useState<CreateMode>("image");
    const [prompt, setPrompt] = useState("");
    const [references, setReferences] = useState<ReferenceImage[]>([]);
    const [logs, setLogs] = useState<GenerationLog[]>([]);
    const logsRef = useRef<GenerationLog[]>([]);
    const [activeLogId, setActiveLogId] = useState<string | null>(null);
    const [running, setRunning] = useState(false);
    const [assetPickerOpen, setAssetPickerOpen] = useState(false);
    const [dragging, setDragging] = useState(false);
    const [sessionsOpen, setSessionsOpen] = useState(false);
    const [mobileSessionsOpen, setMobileSessionsOpen] = useState(false);
    // 视频模式：参考视频/音频与单条生成结果（视频目前一次出一条）。
    const [videoRefs, setVideoRefs] = useState<ReferenceVideo[]>([]);
    const [audioRefs, setAudioRefs] = useState<ReferenceAudio[]>([]);
    const [media, setMedia] = useState<{ status: "pending" | "success" | "failed"; url?: string; error?: string } | null>(null);
    // PPT/PSD 模式：一次生成一个文件，结果可直接下载。
    const [fileKind, setFileKind] = useState<EditableFileKind>("ppt");
    const [fileResult, setFileResult] = useState<{ status: "pending" | "success" | "failed"; url?: string; name?: string; error?: string } | null>(null);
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
    const videoChannel = effectiveConfig.channels.find((channel) => videoModel.startsWith(`${channel.id}::`));
    const videoSupportsWorkflow = Boolean(videoChannel?.supportsWorkflowId) || videoChannel?.apiFormat === "minimax";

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

    const patchItem = useCallback(
        (logId: string, itemId: string, patch: Partial<ImageGenerationLogItem>) => {
            patchLog(logId, (log) => ({ ...log, items: log.items.map((item) => (item.id === itemId ? { ...item, ...patch } : item)) }));
        },
        [patchLog],
    );

    // 历史会话与图片创作页共用同一份日志，两边看到的是同一条记录。
    useEffect(() => {
        const loaded: GenerationLog[] = [];
        void logStore
            .iterate((log) => {
                loaded.push(log);
            })
            .then(() => setLogState(loaded.sort((a, b) => b.createdAt - a.createdAt)))
            .catch(() => undefined);
        return () => {
            abortRef.current?.abort();
        };
    }, [setLogState]);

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

    const pollUntilSettled = async (config: AiConfig, task: ImageGenerationTask, signal: AbortSignal) => {
        let state = await pollImageGenerationTask(config, task, { signal });
        while (state.status === "pending") {
            await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
            if (signal.aborted) throw new DOMException("已取消", "AbortError");
            state = await pollImageGenerationTask(config, task, { signal });
        }
        return state;
    };

    const runSlot = async (logId: string, itemId: string, text: string, config: AiConfig, refs: ReferenceImage[], signal: AbortSignal) => {
        const startedAt = Date.now();
        patchItem(logId, itemId, { status: "creating", taskCreatedAt: startedAt, waitingDurationMs: 0, renderDurationMs: 0, error: undefined });
        try {
            const start = await createImageGenerationTask(config, text, refs, undefined, { signal });
            let images: Array<{ id: string; dataUrl: string }>;
            if (start.mode === "immediate") {
                images = start.images;
            } else {
                patchItem(logId, itemId, { status: "waiting", task: start.task, progress: 0 });
                const state = await pollUntilSettled(config, start.task, signal);
                if (state.status === "failed") throw new Error(state.error);
                if (state.status !== "completed") throw new Error("生成任务未完成");
                images = state.images;
            }
            const raw = images[0];
            if (!raw) throw new Error("接口没有返回图片");
            patchItem(logId, itemId, { status: "rendering", progress: 100 });
            const stored = await uploadImage(raw.dataUrl, { title: text.slice(0, 80), source: "generated", metadata: { logId, itemId, imageId: raw.id, taskCreatedAt: startedAt } });
            const image: GeneratedImage = {
                id: raw.id,
                dataUrl: stored.url,
                storageKey: stored.storageKey,
                durationMs: Date.now() - startedAt,
                width: stored.width,
                height: stored.height,
                bytes: stored.bytes,
                mimeType: stored.mimeType,
            };
            patchItem(logId, itemId, { status: "success", image, error: undefined });
        } catch (error) {
            if (signal.aborted) {
                patchItem(logId, itemId, { status: "failed", error: "已取消生成" });
                return;
            }
            patchItem(logId, itemId, { status: "failed", error: error instanceof Error ? error.message : "生成失败" });
        }
    };

    const generate = async () => {
        const text = prompt.trim();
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
        if (!isAiConfigReady(effectiveConfig, model)) {
            message.warning("请先完成配置");
            openConfigDialog(true);
            return;
        }
        const referenceError = await referenceImagesError(references);
        if (referenceError) {
            message.error(referenceError);
            return;
        }
        const controller = new AbortController();
        abortRef.current = controller;
        const snapshotConfig: AiConfig = { ...effectiveConfig, model, count: "1" };
        const newItems: ImageGenerationLogItem[] = Array.from({ length: count }, () => ({ id: nanoid(), status: "creating" as const }));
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
        setRunning(true);
        try {
            await Promise.all(newItems.map((item) => runSlot(log.id, item.id, text, snapshotConfig, references, controller.signal)));
        } finally {
            setRunning(false);
            abortRef.current = null;
            const settled = logsRef.current.find((entry) => entry.id === log.id);
            if (settled) void logStore.setItem(settled.id, compactImageLogTraces(settled));
        }
    };

    /** 视频模式：单条任务，create → poll → 转存 → 结算点数。 */
    const generateVideo = async (text: string) => {
        const videoModel = effectiveConfig.videoModel || effectiveConfig.model;
        if (!isAiConfigReady(effectiveConfig, videoModel)) {
            message.warning("当前没有可用的视频模型");
            openConfigDialog(true);
            return;
        }
        const controller = new AbortController();
        abortRef.current = controller;
        setRunning(true);
        setMedia({ status: "pending" });
        const startedAt = Date.now();
        let task: Awaited<ReturnType<typeof createVideoGenerationTask>> | null = null;
        try {
            const taskConfig = buildVideoConfig({ ...effectiveConfig, model: videoModel }, videoModel);
            task = await createVideoGenerationTask(taskConfig, text, references, videoRefs, audioRefs);
            let state = await pollVideoGenerationTask(taskConfig, task, { signal: controller.signal });
            while (state.status === "pending") {
                await new Promise((resolve) => setTimeout(resolve, videoTaskPollInterval(task!)));
                if (controller.signal.aborted) break;
                state = await pollVideoGenerationTask(taskConfig, task, { signal: controller.signal });
            }
            if (controller.signal.aborted) {
                await settleVideoTaskCredits(task, "failed", { errorMessage: "已取消生成", upstreamDurationSeconds: (Date.now() - startedAt) / 1000 });
                setMedia({ status: "failed", error: "已取消生成" });
                return;
            }
            if (state.status === "failed") throw new Error(state.error);
            if (state.status !== "completed") throw new Error("视频任务未完成");
            const result: VideoGenerationResult = state.result;
            const upstreamSeconds = (Date.now() - startedAt) / 1000;
            const stored = await storeGeneratedVideo(result, text.slice(0, 80));
            const localStartedAt = Date.now();
            await settleVideoTaskCredits(task, "success", {
                result: { upstreamResponse: result.responseResult ?? null, localResult: { storageKey: stored.storageKey, mimeType: stored.mimeType, width: stored.width, height: stored.height, bytes: stored.bytes } },
                upstreamDurationSeconds: upstreamSeconds,
                localProcessingDurationSeconds: (Date.now() - localStartedAt) / 1000,
            });
            setMedia({ status: "success", url: stored.url });
        } catch (error) {
            const errorMessage = error instanceof Error ? error.message : "视频生成失败";
            if (task) await settleVideoTaskCredits(task, "failed", { errorMessage, upstreamDurationSeconds: (Date.now() - startedAt) / 1000 });
            setMedia({ status: "failed", error: errorMessage });
        } finally {
            setRunning(false);
            abortRef.current = null;
        }
    };

    /** PPT/PSD 模式：提交任务 → 轮询 → 拿到文件地址，下载交给服务端代理。 */
    const generateFile = async (text: string) => {
        const fileModel = effectiveConfig.fileModel || effectiveConfig.model;
        if (!isAiConfigReady(effectiveConfig, fileModel)) {
            message.warning("当前没有可用的文件模型");
            openConfigDialog(true);
            return;
        }
        if (fileKind === "psd" && !references.length) {
            message.warning("PSD 生成至少需要一张参考图");
            return;
        }
        setRunning(true);
        setFileResult({ status: "pending" });
        try {
            const task = await createEditableFileTask(effectiveConfig, fileModel, { kind: fileKind, prompt: text, clientTaskId: nanoid(), images: references.map((item) => item.dataUrl) });
            let current = task;
            while (current.status === "queued" || current.status === "running") {
                await new Promise((resolve) => setTimeout(resolve, FILE_TASK_POLL_INTERVAL_MS));
                current = await pollEditableFileTask(effectiveConfig, fileModel, current);
            }
            if (current.status === "error") throw new Error(current.error?.message || "文件生成失败");
            const url = current.result?.primary_url;
            if (!url) throw new Error("接口没有返回文件地址");
            const extension = fileKind === "psd" ? "psd" : fileKind === "svg" ? "svg" : "pptx";
            setFileResult({ status: "success", url, name: `${(text.slice(0, 20) || "未命名").replace(/\s+/g, "-")}.${extension}` });
        } catch (error) {
            setFileResult({ status: "failed", error: error instanceof Error ? error.message : "文件生成失败" });
        } finally {
            setRunning(false);
        }
    };

    const stop = () => {
        abortRef.current?.abort();
        abortRef.current = null;
    };

    const reset = () => {
        setActiveLogId(null);
        setPrompt("");
        setReferences([]);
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

    const removeLog = (logId: string) => {
        setLogState(logsRef.current.filter((log) => log.id !== logId));
        void logStore.removeItem(logId);
        if (activeLogId === logId) setActiveLogId(null);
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
                onMouseLeave={() => setSessionsOpen(false)}
                style={{ overflow: "clip" }}
                className="relative z-[60] hidden h-full shrink-0 md:block"
            >
                <div className="flex h-full w-56 flex-col border-r border-line">
                    <SessionPanel logs={logs} activeLogId={activeLogId} onNew={reset} onSelect={selectLog} onRemove={removeLog} />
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
                />
            </Drawer>

            <div className="flex min-w-0 flex-1 flex-col">
                <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
                    <div className="mx-auto flex min-h-full max-w-5xl flex-col justify-end">
                        {mode === "video" ? (
                            media ? (
                                <div className="mx-auto w-full max-w-3xl overflow-hidden rounded-xl border border-line bg-surface">
                                    <div className="flex aspect-video items-center justify-center bg-black">
                                        {media.status === "success" && media.url ? (
                                            <video src={media.url} controls autoPlay className="size-full object-contain" />
                                        ) : media.status === "failed" ? (
                                            <div className="px-4 text-center text-xs text-red-400">{media.error || "视频生成失败"}</div>
                                        ) : (
                                            <div className="flex flex-col items-center gap-2 text-white/70">
                                                <LoaderCircle className="size-5 animate-spin" />
                                                <span className="text-xs">视频生成中，通常需要 1–5 分钟</span>
                                            </div>
                                        )}
                                    </div>
                                    {media.status === "success" && media.url ? (
                                        <div className="flex items-center gap-1 border-t border-line px-1.5 py-1">
                                            <button type="button" onClick={() => saveAs(media.url!, `quick-video-${Date.now()}.mp4`)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                                                <span className={TEXT_MUTED}>下载</span>
                                            </button>
                                        </div>
                                    ) : null}
                                </div>
                            ) : (
                                <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
                                    <div className="text-sm text-fg-muted">描述你想要的画面，按 Enter 生成视频</div>
                                    <div className="text-xs text-fg-faint">支持参考图、参考视频和参考音频</div>
                                </div>
                            )
                        ) : mode === "file" ? (
                            fileResult ? (
                                <div className="mx-auto w-full max-w-2xl overflow-hidden rounded-xl border border-line bg-surface">
                                    <div className="flex aspect-[4/3] flex-col items-center justify-center gap-3 bg-subtle">
                                        {fileResult.status === "success" ? (
                                            <>
                                                <FileStack className="size-10 text-fg-faint" />
                                                <div className="px-6 text-center text-sm text-fg">{fileResult.name}</div>
                                                <div className="text-xs text-fg-faint">浏览器无法直接预览 PPT/PSD，下载后用本地软件打开</div>
                                            </>
                                        ) : fileResult.status === "failed" ? (
                                            <div className="px-6 text-center text-xs text-red-600">{fileResult.error || "文件生成失败"}</div>
                                        ) : (
                                            <>
                                                <LoaderCircle className="size-5 animate-spin text-fg-faint" />
                                                <div className="text-xs text-fg-faint">正在生成文件，通常需要 3–7 分钟</div>
                                            </>
                                        )}
                                    </div>
                                    {fileResult.status === "success" && fileResult.url ? (
                                        <div className="flex items-center gap-1 border-t border-line px-1.5 py-1">
                                            <button
                                                type="button"
                                                onClick={() =>
                                                    void downloadEditableFile(effectiveConfig, effectiveConfig.fileModel || effectiveConfig.model, fileResult.url!, fileResult.name || "file").catch((error) =>
                                                        message.error(error instanceof Error ? error.message : "文件下载失败"),
                                                    )
                                                }
                                                className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover"
                                            >
                                                <span className={TEXT_MUTED}>下载</span>
                                            </button>
                                        </div>
                                    ) : null}
                                </div>
                            ) : (
                                <div className="flex flex-1 flex-col items-center justify-center gap-2 text-center">
                                    <div className="text-sm text-fg-muted">描述你要做的东西，按 Enter 生成 PPT / PSD</div>
                                    <div className="text-xs text-fg-faint">PSD 需要至少一张参考图；SVG 可直接生成矢量稿</div>
                                </div>
                            )
                        ) : !isImageMode ? (
                            <div className="flex flex-1 items-center justify-center text-sm text-fg-muted">
                                {MODES.find((entry) => entry.key === mode)?.label} 模式正在接入
                            </div>
                        ) : items.length ? (
                            <ResultCarousel
                                items={items}
                                onSave={saveToAssets}
                                onReference={reuseAsReference}
                                onDownload={(image, index) => saveAs(image.dataUrl, `quick-${index + 1}.png`)}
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
                    <div className="mx-auto max-w-4xl">
                        {references.length || videoRefs.length || audioRefs.length ? (
                            <div className="mb-2 flex flex-wrap gap-2">
                                {references.map((reference) => (
                                    <div key={reference.id} className="group relative size-16 overflow-hidden rounded-lg border border-line bg-subtle">
                                        <Image
                                            src={reference.dataUrl}
                                            alt={reference.name}
                                            className="size-full object-cover"
                                            rootClassName="!size-full"
                                            preview={{ mask: null }}
                                        />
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
                            <textarea
                                value={prompt}
                                onChange={(event) => setPrompt(event.target.value)}
                                onKeyDown={(event) => {
                                    if (event.key === "Enter" && !event.shiftKey && !event.nativeEvent.isComposing) {
                                        event.preventDefault();
                                        if (!running) void generate();
                                    }
                                }}
                                rows={2}
                                placeholder={isImageMode ? "描述你想要的画面…" : mode === "video" ? "描述你想要的视频画面…" : "描述你想要的 PPT / PSD 内容…"}
                                className="w-full resize-none bg-transparent px-2 py-1.5 text-sm text-fg outline-none placeholder:text-fg-faint"
                            />
                            <div className="mt-1 flex flex-wrap items-center gap-1.5">
                                <ModePill modes={MODES} value={mode} onChange={(value) => setMode(value as CreateMode)} />
                                <span className="mx-0.5 h-4 w-px bg-line" />
                                {isImageMode ? (
                                    <>
                                        <SliderPill ariaLabel="画质" options={RESOLUTION_OPTIONS} value={resolution} onChange={(value) => updateConfig("resolution", value)} />
                                        <AspectPill options={imageAspectOptions} value={size} onChange={(value) => updateConfig("size", value)} />
                                        <ModelPicker config={effectiveConfig} value={model} onChange={(value) => updateConfig("imageModel", value)} capability="image" arrow />
                                        <SliderPill ariaLabel="质量" options={QUALITY_OPTIONS} value={quality} onChange={(value) => updateConfig("quality", value)} />
                                        <CountPill value={count} onChange={(value) => updateConfig("count", String(value))} />
                                    </>
                                ) : mode === "video" ? (
                                    <>
                                        <ModelPicker config={effectiveConfig} value={effectiveConfig.videoModel || effectiveConfig.model} onChange={(value) => updateConfig("videoModel", value)} capability="video" arrow />
                                        <SliderPill ariaLabel="清晰度" options={VQUALITY_OPTIONS} value={effectiveConfig.vquality || "720"} onChange={(value) => updateConfig("vquality", value)} />
                                        <SliderPill ariaLabel="时长" options={VSECONDS_OPTIONS} value={effectiveConfig.videoSeconds || "6"} onChange={(value) => updateConfig("videoSeconds", value)} />
                                        {videoSupportsWorkflow ? <SliderPill ariaLabel="工作流" options={VWORKFLOW_OPTIONS} value={effectiveConfig.videoWorkflowId || "none"} onChange={(value) => updateConfig("videoWorkflowId", value)} /> : null}
                                        <AspectPill options={imageAspectOptions} value={size} onChange={(value) => updateConfig("size", value)} />
                                    </>
                                ) : (
                                    <>
                                        <ModelPicker config={effectiveConfig} value={effectiveConfig.fileModel || effectiveConfig.model} onChange={(value) => updateConfig("fileModel", value)} capability="file" arrow />
                                        <SliderPill ariaLabel="类型" options={FILE_KIND_OPTIONS} value={fileKind} onChange={(value) => setFileKind(value as EditableFileKind)} />
                                    </>
                                )}
                                <div className="ml-auto flex items-center gap-1">
                                    <Tooltip title="添加参考图">
                                        <button type="button" onClick={() => fileInputRef.current?.click()} className="rounded-full p-1.5 transition hover:bg-surface-hover" aria-label="添加参考图">
                                            <Plus className={`size-4 ${TEXT_MUTED}`} />
                                        </button>
                                    </Tooltip>
                                    <Tooltip title="从我的资产选择">
                                        <button type="button" onClick={() => setAssetPickerOpen(true)} className="rounded-full p-1.5 transition hover:bg-surface-hover" aria-label="从我的资产选择">
                                            <FolderPlus className={`size-4 ${TEXT_MUTED}`} />
                                        </button>
                                    </Tooltip>
                                    {running ? (
                                        <button type="button" onClick={stop} className="flex size-8 items-center justify-center rounded-full bg-accent-solid transition hover:opacity-90" aria-label="停止">
                                            <Square className="size-3.5 text-accent-solid-fg" />
                                        </button>
                                    ) : (
                                        <button
                                            type="button"
                                            onClick={() => void generate()}
                                            className="flex size-8 items-center justify-center rounded-full bg-accent-solid transition hover:opacity-90 disabled:opacity-40"
                                            aria-label="生成"
                                        >
                                            <ArrowUp className="size-4 text-accent-solid-fg" />
                                        </button>
                                    )}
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
        </div>
    );
}

/** 图片结果：3D 封面流轮播——中间完整展示，两侧旋转并淡出，像退回背景。 */
function ResultCarousel({
    items,
    onSave,
    onReference,
    onDownload,
}: {
    items: ImageGenerationLogItem[];
    onSave: (image: GeneratedImage) => void;
    onReference: (image: GeneratedImage) => void;
    onDownload: (image: GeneratedImage, index: number) => void;
}) {
    const [index, setIndex] = useState(0);
    const prevCount = useRef(items.length);
    // 会话内新追加的图排在后面，生成完自动跳到第一张新图。
    useEffect(() => {
        if (items.length > prevCount.current) setIndex(prevCount.current);
        prevCount.current = items.length;
    }, [items.length]);
    useEffect(() => {
        if (index > items.length - 1) setIndex(Math.max(0, items.length - 1));
    }, [items.length, index]);
    const active = items[index];
    const move = (delta: number) => setIndex((value) => Math.min(items.length - 1, Math.max(0, value + delta)));

    return (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-2">
            <div className="relative flex w-full flex-1 items-center justify-center overflow-hidden" style={{ perspective: "1700px" }}>
                {items.map((item, i) => {
                    const offset = i - index;
                    const abs = Math.abs(offset);
                    const sign = Math.sign(offset);
                    // 卡片跟着图片比例走，避免横图上下留大白边。
                    const ratio = item.image?.width && item.image?.height ? item.image.width / item.image.height : 0.75;
                    const boxWidth = Math.min(620, 430 * ratio);
                    const boxHeight = boxWidth / ratio;
                    return (
                        <motion.div
                            key={item.id}
                            className="absolute overflow-hidden rounded-xl border border-line bg-surface shadow-xl"
                            style={{ width: `min(${Math.round(boxWidth)}px, 44vw)`, height: `min(${Math.round(boxHeight)}px, 54vh)`, zIndex: 20 - abs }}
                            animate={{
                                x: sign * (abs === 1 ? 300 : abs === 2 ? 520 : 700),
                                rotateY: -sign * (abs === 1 ? 34 : 46),
                                scale: abs === 0 ? 1 : abs === 1 ? 0.82 : 0.68,
                                opacity: abs === 0 ? 1 : abs === 1 ? 0.85 : abs === 2 ? 0.35 : 0,
                            }}
                            transition={{ type: "spring", stiffness: 240, damping: 28 }}
                            onClick={() => {
                                if (abs === 1 || abs === 2) setIndex(i);
                            }}
                        >
                            <div className="flex size-full items-center justify-center bg-subtle">
                                {item.image?.dataUrl ? (
                                    abs === 0 ? (
                                        // 中间的图可直接点开大图预览（带缩放/旋转/下载），两侧只用于切换。
                                        <Image src={item.image.dataUrl} alt="" className="size-full object-contain" rootClassName="!size-full" preview={{ mask: null }} />
                                    ) : (
                                        <img src={item.image.dataUrl} alt="" className="size-full object-contain" draggable={false} />
                                    )
                                ) : item.image?.resourceDeleted ? (
                                    <div className="px-4 text-center text-xs text-fg-faint">原图已清理</div>
                                ) : item.status === "failed" ? (
                                    <div className="px-4 text-center text-xs text-red-600">{item.error || "生成失败"}</div>
                                ) : (
                                    <div className="flex flex-col items-center gap-2 text-fg-faint">
                                        <LoaderCircle className="size-5 animate-spin" />
                                        <span className="text-xs">{item.status === "waiting" ? "生成中" : item.status === "rendering" ? "保存中" : "提交中"}</span>
                                    </div>
                                )}
                            </div>
                        </motion.div>
                    );
                })}

                {items.length > 1 ? (
                    <>
                        <button
                            type="button"
                            aria-label="上一张"
                            disabled={index === 0}
                            onClick={() => move(-1)}
                            className="absolute left-1 top-1/2 z-30 flex size-10 -translate-y-1/2 items-center justify-center rounded-full border border-line bg-surface shadow-md transition hover:bg-surface-hover disabled:opacity-30 sm:left-4"
                        >
                            <ChevronLeft className="size-5 text-fg-muted" />
                        </button>
                        <button
                            type="button"
                            aria-label="下一张"
                            disabled={index === items.length - 1}
                            onClick={() => move(1)}
                            className="absolute right-1 top-1/2 z-30 flex size-10 -translate-y-1/2 items-center justify-center rounded-full border border-line bg-surface shadow-md transition hover:bg-surface-hover disabled:opacity-30 sm:right-4"
                        >
                            <ChevronRight className="size-5 text-fg-muted" />
                        </button>
                    </>
                ) : null}
            </div>

            {items.length > 1 ? (
                <div className="flex items-center gap-1.5">
                    {items.map((item, i) => (
                        <button
                            key={item.id}
                            type="button"
                            aria-label={`第 ${i + 1} 张`}
                            onClick={() => setIndex(i)}
                            className={`size-1.5 rounded-full transition ${i === index ? "bg-fg" : "bg-line-strong opacity-40"}`}
                        />
                    ))}
                </div>
            ) : null}

            {active?.image ? (
                <div className="flex items-center gap-1">
                    <button type="button" onClick={() => onSave(active.image!)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                        <span className={TEXT_MUTED}>存为资产</span>
                    </button>
                    <button type="button" onClick={() => onReference(active.image!)} className="rounded px-1.5 py-1 text-xs transition hover:bg-surface-hover">
                        <span className={TEXT_MUTED}>作参考</span>
                    </button>
                    <button type="button" onClick={() => onDownload(active.image!, index)} className="rounded p-1 transition hover:bg-surface-hover" aria-label="下载">
                        <Download className={`size-3.5 ${TEXT_MUTED}`} />
                    </button>
                </div>
            ) : null}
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
}: {
    logs: GenerationLog[];
    activeLogId: string | null;
    onNew: () => void;
    onSelect: (logId: string) => void;
    onRemove: (logId: string) => void;
}) {
    return (
        <>
            <div className="flex h-12 shrink-0 items-center justify-between px-3">
                <span className="text-sm font-semibold">记录</span>
                <Tooltip title="新建">
                    <button type="button" onClick={onNew} className="rounded-md p-1.5 transition hover:bg-surface-hover" aria-label="新建">
                        <Plus className={`size-4 ${TEXT_MUTED}`} />
                    </button>
                </Tooltip>
            </div>
            <div className="min-h-0 flex-1 overflow-y-auto px-2 pb-3">
                {logs.length ? (
                    logs.map((log) => (
                        <div key={log.id} className={`group mb-0.5 flex items-center gap-2 rounded-lg px-2 py-2 transition ${log.id === activeLogId ? "bg-surface-hover" : "hover:bg-surface-hover"}`}>
                            <button type="button" onClick={() => onSelect(log.id)} className="min-w-0 flex-1 text-left">
                                <div className="truncate text-sm text-fg">{log.prompt || "未命名"}</div>
                                <div className="mt-0.5 truncate text-xs text-fg-faint">
                                    {log.status} · {log.time}
                                </div>
                            </button>
                            <button
                                type="button"
                                onClick={() => onRemove(log.id)}
                                className="shrink-0 rounded p-1 opacity-0 transition hover:bg-surface group-hover:opacity-100"
                                aria-label="删除记录"
                            >
                                <Trash2 className={`size-3.5 ${TEXT_MUTED}`} />
                            </button>
                        </div>
                    ))
                ) : (
                    <div className="px-2 py-8 text-center text-xs text-fg-faint">还没有创作记录</div>
                )}
            </div>
        </>
    );
}

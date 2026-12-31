import type { CSSProperties } from "react";
import { Image as ImageIcon, LoaderCircle, MessageSquare, Music2, Play, Settings2, Square, Video } from "lucide-react";
import { Button, Segmented } from "antd";
import { useTranslation } from "react-i18next";

import { useEffect, useMemo, useState } from "react";

import { Tooltip } from "antd";
import { Repeat2 } from "lucide-react";
import { ModelPicker } from "@/components/model-picker";
import { MidjourneyParamsButton } from "@/components/midjourney-params";
import { useMidjourneyEstimate } from "@/hooks/use-midjourney-estimate";
import { loadUserModelProtocol, modelProtocolPendingText, useModelProtocol } from "@/hooks/use-model-protocol";
import { clampVideoSeconds, videoTier } from "@/lib/media-size";
import { useUserModelPicker } from "@/hooks/use-user-model-picker";
import { effectiveImageCount } from "@/lib/image-generation-log";
import { getTextGenerationCount } from "@/lib/canvas/canvas-generation-helpers";
import { estimateUserModelCost, isUserModelValue, userModelIdOf, userModelMjFastMultiplier } from "@/stores/use-user-model-store";
import { selectableModelsByCapability } from "@/stores/use-config-store";
import { useUserStore } from "@/stores/use-user-store";
import { defaultConfig, resolveModelForCapability, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { canvasThemes } from "@/lib/canvas-theme";
import { useThemeStore } from "@/stores/use-theme-store";
import { useSharedConfigGate } from "@/hooks/use-shared-config-gate";
import { CanvasImageSettingsPopover } from "./canvas-image-settings-popover";
import { useAutoImageSize } from "@/hooks/use-auto-image-size";
import { CanvasAudioSettingsPopover, type CanvasAudioSettingKey } from "./canvas-audio-settings-popover";
import { CanvasVideoSettingsPopover } from "./canvas-video-settings-popover";
import { CanvasTextSettingsPopover } from "./canvas-text-settings-popover";
import { buildNodeGenerationContext, resolveCanvasImageReferences } from "./canvas-node-generation";
import type { CanvasConnection, CanvasGenerationMode, CanvasNodeData, CanvasNodeMetadata } from "@/types/canvas";

type CanvasConfigNodePanelProps = {
    node: CanvasNodeData;
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    isRunning: boolean;
    inputSummary: { textCount: number; imageCount: number; videoCount: number; audioCount: number };
    onConfigChange: (nodeId: string, patch: Partial<CanvasNodeMetadata>) => void;
    onGenerate: (nodeId: string) => void;
    onStop: (nodeId: string) => void;
    onComposerToggle: () => void;
};

export function CanvasConfigNodePanel({ node, nodes, connections, isRunning, inputSummary, onConfigChange, onGenerate, onStop, onComposerToggle }: CanvasConfigNodePanelProps) {
    const { t } = useTranslation();
    const globalConfig = useEffectiveConfig();
    const openConfigDialog = useSharedConfigGate();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const mode = node.metadata?.generationMode || "image";
    // 用户模型分组：按当前生成模式取对应能力的选项。
    const imagePicker = useUserModelPicker("image");
    const videoPicker = useUserModelPicker("video");
    const audioPicker = useUserModelPicker("audio");
    const textPicker = useUserModelPicker("text");
    const isAdmin = useUserStore((state) => state.user?.role === "admin");
    const activePicker = mode === "video" ? videoPicker : mode === "audio" ? audioPicker : mode === "text" ? textPicker : imagePicker;
    const [channelModelMode, setChannelModelMode] = useState(false);
    const toggleChannelModelMode = () => {
        const next = !channelModelMode;
        setChannelModelMode(next);
        if (next) {
            if (channelModels[0]) onConfigChange(node.id, { model: channelModels[0] });
        } else if (activePicker.groups[0]) {
            onConfigChange(node.id, { model: activePicker.groups[0].options[0].value });
        }
    };
    const config = buildNodeConfig(globalConfig, node, mode);
    const channelModels = useMemo(() => selectableModelsByCapability(config, mode), [config, mode]);
    // 当前模式选中的用户模型；图片预估按实际协议、有效数量与档位单价计算。
    const activeUserModel = activePicker.items.find((item) => `um:${item.id}` === config.model);
    const imageProtocol = useModelProtocol(mode === "image" ? config.model : undefined, "image");
    const videoProtocol = useModelProtocol(mode === "video" ? config.model : undefined, "video");
    const videoPricingPending = mode === "video" && (!videoProtocol.apiFormat || videoProtocol.mixed);
    const imagePricingPending = mode === "image" && isUserModelValue(config.model) && (!imageProtocol.apiFormat || imageProtocol.mixed);
    const pricingPending = imagePricingPending || videoPricingPending;
    const pendingProtocol = mode === "image" ? imageProtocol : videoProtocol;
    const isMidjourneyIIImage = mode === "image" && (imageProtocol.apiFormat === "midjourney_ii" || imageProtocol.apiFormat === "midjourney_native");
    const isNativeMidjourneyImage = mode === "image" && imageProtocol.apiFormat === "midjourney_native";
    const mjSpeed: "relax" | "fast" = isNativeMidjourneyImage && config.mjSpeed === "fast" ? "fast" : "relax";
    const mjFastMultiplier = userModelMjFastMultiplier(activeUserModel);
    // 预估与正式生成共用同一份最终提示词（组装提示词 / 上游文本 + 系统提示词）。
    const estimatePrompt = useMemo(
        () => (isMidjourneyIIImage ? buildNodeGenerationContext(node.id, nodes, connections, node.metadata?.composerContent ?? node.metadata?.prompt ?? "").prompt.trim() : ""),
        [isMidjourneyIIImage, node.id, node.metadata?.composerContent, node.metadata?.prompt, nodes, connections],
    );
    const mjEstimate = useMidjourneyEstimate({ enabled: isMidjourneyIIImage && Boolean(activeUserModel), model: config.model, prompt: estimatePrompt, speed: isNativeMidjourneyImage ? mjSpeed : undefined });
    const isGeminiImage = imageProtocol.apiFormat === "gemini";
    const isGrokImage = imageProtocol.apiFormat === "grok";
    // 与实际生成（配置节点 composer/prompt 经 buildNodeGenerationContext + resolveCanvasImageReferences）共用参考图选择：
    // 只有 @ 引用文字节点时不算图生图；即使连了图片节点但没被引用，也与真实请求一致按文生图估价。
    const firstImage = useMemo(() => {
        if (mode !== "image" || (!isGrokImage && imageProtocol.apiFormat !== "openai")) return;
        const estimateText = node.metadata?.composerContent ?? node.metadata?.prompt ?? "";
        const connectedReferenceImages = buildNodeGenerationContext(node.id, nodes, connections, estimateText).referenceImages;
        return resolveCanvasImageReferences({ sourceNode: node, connectedReferenceImages, nodeRegenerateBehavior: config.nodeRegenerateBehavior }).referenceImages[0];
    }, [isGrokImage, imageProtocol.apiFormat, mode, node, nodes, connections, config.nodeRegenerateBehavior]);
    const grokEstimateForEdit = isGrokImage && Boolean(firstImage);
    const autoSize = useAutoImageSize(mode === "image" ? imageProtocol.apiFormat : undefined, config.size, config.resolution, firstImage);
    const requestedImageCount = Math.max(1, Math.round(Number(config.count) || 1));
    const effectiveImageCountValue = effectiveImageCount(imageProtocol.apiFormat, requestedImageCount);
    const estimatedCost = useMemo(() => {
        if (!activeUserModel) return 0;
        if (mode === "image") return estimateUserModelCost(activeUserModel, { capability: "image", count: effectiveImageCountValue, resolution: config.resolution, size: autoSize?.size ?? config.size, quality: isGeminiImage ? undefined : config.quality, apiFormat: imageProtocol.apiFormat, forEdit: grokEstimateForEdit });
        if (mode === "video") return estimateUserModelCost(activeUserModel, {
            capability: "video",
            seconds: Number(clampVideoSeconds(config.videoSeconds)),
            quality: videoTier(videoProtocol.apiFormat, config.size, config.vquality, videoProtocol.modelName),
        });
        if (mode === "text") return Math.round(estimateUserModelCost(activeUserModel) * Number(config.count) * 100) / 100;
        return estimateUserModelCost(activeUserModel, { capability: mode });
    }, [activeUserModel, mode, effectiveImageCountValue, isGeminiImage, grokEstimateForEdit, imageProtocol.apiFormat, config.resolution, config.quality, videoProtocol, config.size, autoSize?.size, config.vquality, config.videoSeconds, config.count]);
    const fastSuffix = isNativeMidjourneyImage && mjSpeed === "fast" ? `（Fast ×${Number.isInteger(mjFastMultiplier) ? mjFastMultiplier : mjFastMultiplier.toFixed(2)}）` : "";
    const estimateLabel =
        pricingPending ? modelProtocolPendingText(pendingProtocol) : isMidjourneyIIImage && activeUserModel
            ? mjEstimate.estimate
                ? mjEstimate.estimate.byok
                    ? "使用 MOAI 余额"
                    : mjEstimate.estimate.points > 0
                      ? `≈ ${mjEstimate.estimate.points} 点${fastSuffix}`
                      : ""
                : "按实际参数计费"
            : estimatedCost > 0
              ? `≈ ${estimatedCost} 点`
              : "";
    // 普通用户拿着渠道模型（或没选模型）时，自动切到第一个用户模型。
    useEffect(() => {
        if (!activePicker.loaded || channelModelMode || !activePicker.groups[0]) return;
        const resolved = activePicker.items.some((item) => `um:${item.id}` === config.model);
        const needsUserModel = !config.model || (!isAdmin && !isUserModelValue(config.model));
        if (resolved && node.metadata?.model !== config.model) {
            onConfigChange(node.id, { model: config.model });
        } else if (needsUserModel) {
            const preferred = globalConfig[`${mode}Model`];
            onConfigChange(node.id, { model: activePicker.items.some((item) => `um:${item.id}` === preferred) ? preferred : activePicker.groups[0].options[0].value });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [channelModelMode, config.model, node.id, node.metadata?.model, activePicker.groups, activePicker.items, activePicker.loaded, globalConfig, mode, isAdmin]);
    const chipStyle = { background: theme.node.fill, borderColor: theme.node.stroke, color: theme.node.text };
    const hasComposerContent = Boolean(node.metadata?.composerContent?.trim());
    const canGenerate = hasComposerContent || inputSummary.textCount > 0 || (mode === "image" ? inputSummary.imageCount > 0 : mode === "video" ? Boolean(inputSummary.imageCount || inputSummary.videoCount || inputSummary.audioCount) : false);

    return (
        <div className="flex h-full w-full cursor-move flex-col px-3 pb-3 pt-7 text-sm" style={{ color: theme.node.text }} onWheel={(event) => event.stopPropagation()}>
            <div className="mb-2 flex items-center justify-between gap-3">
                <div className="shrink-0 text-sm font-semibold">{t("canvas.configNode.title")}</div>
                <div className="cursor-default" onMouseDown={(event) => event.stopPropagation()}>
                    <Segmented
                        size="small"
                        className="canvas-config-mode !rounded-md !p-0.5"
                        value={mode}
                        onChange={(value) => onConfigChange(node.id, { generationMode: value as CanvasGenerationMode })}
                        options={[
                            {
                                value: "image",
                                label: (
                                    <span className="inline-flex items-center gap-1">
                                        <ImageIcon className="size-3.5" />
                                        {t("canvas.configNode.image")}
                                    </span>
                                ),
                            },
                            {
                                value: "text",
                                label: (
                                    <span className="inline-flex items-center gap-1">
                                        <MessageSquare className="size-3.5" />
                                        {t("canvas.configNode.text")}
                                    </span>
                                ),
                            },
                            {
                                value: "video",
                                label: (
                                    <span className="inline-flex items-center gap-1">
                                        <Video className="size-3.5" />
                                        {t("canvas.configNode.video")}
                                    </span>
                                ),
                            },
                            {
                                value: "audio",
                                label: (
                                    <span className="inline-flex items-center gap-1">
                                        <Music2 className="size-3.5" />
                                        {t("canvas.configNode.audio")}
                                    </span>
                                ),
                            },
                        ]}
                    />
                </div>
            </div>

            <div className="mb-2 flex flex-wrap gap-1.5">
                <InputChip label={t("canvas.configNode.prompt")} value={t("canvas.configNode.items", { count: inputSummary.textCount })} style={chipStyle} />
                <InputChip label={t("canvas.configNode.references")} value={t("canvas.configNode.images", { count: inputSummary.imageCount })} style={chipStyle} />
                <InputChip label={t("canvas.configNode.videoReferences")} value={t("canvas.configNode.items", { count: inputSummary.videoCount })} style={chipStyle} />
                <InputChip label={t("canvas.configNode.audioReferences")} value={t("canvas.configNode.items", { count: inputSummary.audioCount })} style={chipStyle} />
                <button type="button" className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-md border px-2 text-[11px]" style={chipStyle} onMouseDown={(event) => event.stopPropagation()} onClick={onComposerToggle}>
                    <Settings2 className="size-3.5" />
                    {t("canvas.configNode.compose")}
                </button>
            </div>

            <div
                className="mb-2 grid min-w-0 cursor-default items-center gap-2"
                style={{ gridTemplateColumns: isMidjourneyIIImage
                    ? (isAdmin ? "minmax(0,1fr) auto max-content" : "minmax(0,1fr) max-content")
                    : (isAdmin ? "minmax(0,1fr) auto 148px" : "minmax(0,1fr) 148px") }}
                onMouseDown={(event) => event.stopPropagation()}
            >
                <ModelPicker className="canvas-compact-control h-10" config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability={mode} groups={channelModelMode ? undefined : activePicker.groups} labelOf={activePicker.labelOf} onMissingConfig={() => openConfigDialog(true)} fullWidth />
                {isAdmin ? (
                    <Tooltip title={channelModelMode ? "当前：渠道模型（按具体渠道调用）" : "当前：用户模型（按分组调用，失败自动换渠道）"}>
                        <button
                            type="button"
                            aria-label={`切换模型来源-${mode}`}
                            onClick={toggleChannelModelMode}
                            className="flex h-10 w-9 shrink-0 items-center justify-center rounded-lg border"
                            style={{ borderColor: theme.node.stroke, color: theme.node.text, background: channelModelMode ? theme.node.fill : "transparent" }}
                        >
                            <Repeat2 className="size-3.5" />
                        </button>
                    </Tooltip>
                ) : null}
                {mode === "video" ? (
                    <CanvasVideoSettingsPopover config={config} placement="topRight" buttonClassName="canvas-compact-control !h-10 !w-full !justify-start !rounded-lg !px-2" onConfigChange={(key, value) => onConfigChange(node.id, videoConfigPatch(key, value))} />
                ) : mode === "image" ? (
                    isMidjourneyIIImage ? (
                        <MidjourneyParamsButton
                            prompt={node.metadata?.composerContent ?? node.metadata?.prompt ?? ""}
                            onChange={(value) => onConfigChange(node.id, { composerContent: value })}
                            apiFormat={imageProtocol.apiFormat}
                            speed={mjSpeed}
                            onSpeedChange={(next) => onConfigChange(node.id, { mjSpeed: next })}
                            fastMultiplier={mjFastMultiplier}
                        />
                    ) : (
                        <CanvasImageSettingsPopover config={config} autoSize={autoSize} placement="topRight" autoAdjustOverflow={false} buttonClassName="canvas-compact-control !h-10 !w-full !justify-start !rounded-lg !px-2" onConfigChange={(key, value) => onConfigChange(node.id, key === "count" ? { count: Number(value) || 1 } : { [key]: value })} />
                    )
                ) : mode === "audio" ? (
                    <CanvasAudioSettingsPopover config={config} placement="topRight" buttonClassName="canvas-compact-control !h-10 !w-full !justify-start !rounded-lg !px-2" onConfigChange={(key, value) => onConfigChange(node.id, audioConfigPatch(key, value))} />
                ) : (
                    <CanvasTextSettingsPopover config={config} count={getTextGenerationCount(node.metadata?.textCount)} placement="topRight" buttonClassName="canvas-compact-control !h-10 !w-full !justify-start !rounded-lg !px-2" onConfigChange={(_, value) => onConfigChange(node.id, { reasoningEffort: value })} onCountChange={(textCount) => onConfigChange(node.id, { textCount })} />
                )}
            </div>

            <Button
                type="primary"
                className="mt-auto !h-9 !w-full !cursor-pointer !rounded-lg"
                danger={isRunning}
                disabled={!isRunning && (!canGenerate || pricingPending || (isMidjourneyIIImage && Boolean(activeUserModel) && mjEstimate.loading) || (!activePicker.loaded && isUserModelValue(config.model)))}
                onMouseDown={(event) => event.stopPropagation()}
                onClick={() => (isRunning ? onStop(node.id) : isMidjourneyIIImage && activeUserModel && !mjEstimate.estimate ? mjEstimate.retry() : onGenerate(node.id))}
                aria-busy={isRunning}
            >
                <span className="inline-flex items-center gap-1.5">
                    {isRunning ? (
                        <>
                            <LoaderCircle className="size-4 animate-spin" />
                            {node.metadata?.generationTask ? <Square className="size-3.5 fill-current" /> : null}
                            <span>{node.metadata?.generationTask ? t("canvas.configNode.stop") : "准备中…"}</span>
                        </>
                    ) : (
                        <>
                            <Play className="size-4" />
                            <span>
                                {t("canvas.configNode.generate")}
                                {estimateLabel ? ` · ${estimateLabel}` : ""}
                            </span>
                        </>
                    )}
                </span>
            </Button>
            {pricingPending && (pendingProtocol.status === "error" || pendingProtocol.status === "empty") ? (
                <button type="button" onClick={() => void loadUserModelProtocol(userModelIdOf(config.model), mode)}>
                    <span className="text-xs text-fg-muted">重试加载协议</span>
                </button>
            ) : null}
        </div>
    );
}

function InputChip({ label, value, style }: { label: string; value: string; style: CSSProperties }) {
    return (
        <div className="inline-flex h-7 items-center gap-1 rounded-md border px-2 text-[11px]" style={style}>
            <span>{label}</span>
            <span className="font-medium">{value}</span>
        </div>
    );
}

function buildNodeConfig(globalConfig: AiConfig, node: CanvasNodeData, mode: CanvasGenerationMode): AiConfig {
    return {
        ...globalConfig,
        model: resolveModelForCapability(globalConfig, node.metadata?.model, mode),
        reasoningEffort: node.metadata?.reasoningEffort || globalConfig.reasoningEffort || defaultConfig.reasoningEffort,
        quality: node.metadata?.quality || globalConfig.quality || defaultConfig.quality,
        resolution: node.metadata?.resolution || globalConfig.resolution || defaultConfig.resolution,
        size: node.metadata?.size || globalConfig.size || defaultConfig.size,
        background: node.metadata?.background ?? globalConfig.background ?? defaultConfig.background,
        videoSeconds: node.metadata?.seconds || globalConfig.videoSeconds || defaultConfig.videoSeconds,
        videoWorkflowId: node.metadata?.videoWorkflowId || globalConfig.videoWorkflowId || defaultConfig.videoWorkflowId,
        vquality: node.metadata?.vquality || globalConfig.vquality || defaultConfig.vquality,
        videoGenerateAudio: node.metadata?.generateAudio || globalConfig.videoGenerateAudio || defaultConfig.videoGenerateAudio,
        videoWatermark: node.metadata?.watermark || globalConfig.videoWatermark || defaultConfig.videoWatermark,
		videoMode: node.metadata?.videoMode || globalConfig.videoMode || defaultConfig.videoMode,
		mjSpeed: node.metadata?.mjSpeed || globalConfig.mjSpeed || defaultConfig.mjSpeed,
		audioVoice: node.metadata?.audioVoice || globalConfig.audioVoice || defaultConfig.audioVoice,
        audioFormat: node.metadata?.audioFormat || globalConfig.audioFormat || defaultConfig.audioFormat,
        audioSpeed: node.metadata?.audioSpeed || globalConfig.audioSpeed || defaultConfig.audioSpeed,
        audioInstructions: node.metadata?.audioInstructions || globalConfig.audioInstructions || defaultConfig.audioInstructions,
        count: mode === "text" ? String(getTextGenerationCount(node.metadata?.textCount)) : String(node.metadata?.count || (mode === "image" ? globalConfig.canvasImageCount || globalConfig.count : globalConfig.count) || defaultConfig.count),
    };
}

function videoConfigPatch(key: keyof AiConfig, value: string) {
    if (key === "videoSeconds") return { seconds: value };
    if (key === "videoWorkflowId") return { videoWorkflowId: value };
    if (key === "videoGenerateAudio") return { generateAudio: value };
    if (key === "videoWatermark") return { watermark: value };
    if (key === "videoMode") return { videoMode: value };
    return { [key]: value };
}

function audioConfigPatch(key: CanvasAudioSettingKey, value: string) {
    if (key === "audioVoice") return { audioVoice: value };
    if (key === "audioFormat") return { audioFormat: value };
    if (key === "audioSpeed") return { audioSpeed: value };
    return { audioInstructions: value };
}

import { useEffect, useMemo, useState } from "react";
import { ArrowUp, LoaderCircle, Maximize2, Square } from "lucide-react";
import { Button, Modal, Tooltip } from "antd";
import { useTranslation } from "react-i18next";

import { ModelPicker } from "@/components/model-picker";
import { MidjourneyParamsButton } from "@/components/midjourney-params";
import { useMidjourneyEstimate } from "@/hooks/use-midjourney-estimate";
import { loadUserModelProtocol, modelProtocolPendingText, useModelProtocol } from "@/hooks/use-model-protocol";
import { clampVideoSeconds, videoTier } from "@/lib/media-size";
import { useUserModelPicker } from "@/hooks/use-user-model-picker";
import { effectiveImageCount } from "@/lib/image-generation-log";
import { estimateUserModelCost, isUserModelValue, userModelIdOf, userModelMjFastMultiplier } from "@/stores/use-user-model-store";
import { defaultConfig, resolveModelForCapability, selectableModelsByCapability, useConfigStore, useEffectiveConfig, type AiConfig } from "@/stores/use-config-store";
import { canvasThemes } from "@/lib/canvas-theme";
import { getNodeDefinition } from "@/lib/canvas/node-registry";
import { useSharedConfigGate } from "@/hooks/use-shared-config-gate";
import { useUserStore } from "@/stores/use-user-store";
import { useThemeStore } from "@/stores/use-theme-store";
import { CanvasImageSettingsPopover } from "./canvas-image-settings-popover";
import { useAutoImageSize } from "@/hooks/use-auto-image-size";
import { CanvasPromptLibrary } from "./canvas-prompt-library";
import { CanvasAudioSettingsPopover, type CanvasAudioSettingKey } from "./canvas-audio-settings-popover";
import { CanvasPromptChipInput } from "./canvas-prompt-chip-input";
import { CanvasVideoSettingsPopover } from "./canvas-video-settings-popover";
import { CanvasTextSettingsPopover } from "./canvas-text-settings-popover";
import { buildNodeGenerationContext, hasNodeGenerationInput, resolveCanvasImageReferences } from "./canvas-node-generation";
import { CanvasNodeType, type CanvasConnection, type CanvasGenerationMode, type CanvasNodeData } from "@/types/canvas";
import type { CanvasResourceReference } from "@/lib/canvas/canvas-resource-references";
import { CanvasNodeReferenceBar } from "./canvas-node-reference-bar";
import styles from "./canvas-node-composer.module.css";

export type CanvasNodeGenerationMode = CanvasGenerationMode;

type CanvasNodePromptPanelProps = {
    node: CanvasNodeData;
    isRunning: boolean;
    runningSourceNodeId?: string;
    onPromptChange: (nodeId: string, prompt: string) => void;
    onConfigChange: (nodeId: string, patch: Partial<CanvasNodeData["metadata"]>) => void;
    onGenerate: (nodeId: string, mode: CanvasNodeGenerationMode, prompt: string) => void;
    onStop: (nodeId: string) => void;
    mentionReferences?: CanvasResourceReference[];
    nodes: CanvasNodeData[];
    connections: CanvasConnection[];
    connectedNodes?: CanvasNodeData[];
    onDisconnectReference?: (fromNodeId: string, toNodeId: string) => void;
    onStartReferenceSelection?: (nodeId: string) => void;
    onImageSettingsOpenChange?: (open: boolean) => void;
    modeOverride?: CanvasNodeGenerationMode; // Plugin nodes set their generation type through useBuiltinPanel.mode.
};

export function CanvasNodePromptPanel({ node, nodes, connections, isRunning, runningSourceNodeId, onPromptChange, onConfigChange, onGenerate, onStop, mentionReferences = [], connectedNodes = [], onDisconnectReference, onStartReferenceSelection, onImageSettingsOpenChange, modeOverride }: CanvasNodePromptPanelProps) {
    const { t } = useTranslation();
    const globalConfig = useEffectiveConfig();
    const openConfigDialog = useSharedConfigGate();
    const theme = canvasThemes[useThemeStore((state) => state.theme)];
    const mode = modeOverride ?? defaultMode(node.type);
    const isBatchOutputRunning = isRunning && Boolean(runningSourceNodeId && runningSourceNodeId !== node.id);
    const config = buildNodeConfig(globalConfig, node, mode);
    // 用户模型分组：按当前节点模式取对应能力的选项；管理员可切到具体渠道模型。
    const isAdmin = useUserStore((state) => state.user?.role === "admin");
    const modelPicker = useUserModelPicker(mode);
    const channelModels = useMemo(() => selectableModelsByCapability(config, mode), [config, mode]);
    const [channelModelMode, setChannelModelMode] = useState(false);
    // 当前模式选中的用户模型；预估统一在拿到真实协议后按有效数量与档位单价计算。
    const activeUserModel = modelPicker.items.find((item) => `um:${item.id}` === config.model);
    // 节点还没选模型（例如音频节点）而用户模型里有可选项时，默认选第一个，避免显示「选择模型」。
    useEffect(() => {
        if (!modelPicker.loaded || channelModelMode || !modelPicker.groups[0]) return;
        const resolved = modelPicker.items.some((item) => `um:${item.id}` === config.model);
        const needsUserModel = !config.model || (!isAdmin && !isUserModelValue(config.model));
        if (resolved && node.metadata?.model !== config.model) {
            onConfigChange(node.id, { model: config.model });
        } else if (needsUserModel) {
            const preferred = globalConfig[`${mode}Model`];
            onConfigChange(node.id, { model: modelPicker.items.some((item) => `um:${item.id}` === preferred) ? preferred : modelPicker.groups[0].options[0].value });
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [channelModelMode, config.model, node.id, node.metadata?.model, modelPicker.groups, modelPicker.items, modelPicker.loaded, globalConfig, mode, isAdmin]);

    const toggleChannelModelMode = () => {
        const next = !channelModelMode;
        setChannelModelMode(next);
        if (next) {
            const first = channelModels[0];
            if (first) onConfigChange(node.id, { model: first });
        } else if (modelPicker.groups[0]) {
            onConfigChange(node.id, { model: modelPicker.groups[0].options[0].value });
        }
    };
    const hasTextContent = node.type === CanvasNodeType.Text && Boolean(node.metadata?.content?.trim());
    const hasImageContent = node.type === CanvasNodeType.Image && Boolean(node.metadata?.content);
    const isEditingExistingContent = hasTextContent || hasImageContent;
    const [prompt, setPrompt] = useState(node.metadata?.composerContent ?? node.metadata?.prompt ?? "");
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
    const fastSuffix = isNativeMidjourneyImage && mjSpeed === "fast" ? `（Fast ×${Number.isInteger(mjFastMultiplier) ? mjFastMultiplier : mjFastMultiplier.toFixed(2)}）` : "";
    // 预估必须用与正式生成相同的最终提示词：上游文本节点/组装提示词等上下文由同一个 buildNodeGenerationContext 生成；
    // 系统提示词由 useMidjourneyEstimate 按真实请求同一逻辑拼接。
    const estimatePrompt = useMemo(() => (isMidjourneyIIImage ? buildNodeGenerationContext(node.id, nodes, connections, prompt).prompt.trim() : ""), [isMidjourneyIIImage, node.id, nodes, connections, prompt]);
    const mjEstimate = useMidjourneyEstimate({ enabled: isMidjourneyIIImage && Boolean(activeUserModel), model: config.model, prompt: estimatePrompt, speed: isNativeMidjourneyImage ? mjSpeed : undefined });
    const isGeminiImage = imageProtocol.apiFormat === "gemini";
    const isGrokImage = imageProtocol.apiFormat === "grok";
    // Grok 是否走 edits（auto quality→medium）与实际生成共用同一份参考图选择：
    const generationContext = useMemo(() => {
        const context = buildNodeGenerationContext(node.id, nodes, connections, prompt);
        return mode === "image" ? { ...context, referenceImages: resolveCanvasImageReferences({ sourceNode: node, connectedReferenceImages: context.referenceImages, nodeRegenerateBehavior: config.nodeRegenerateBehavior }).referenceImages } : context;
    }, [node, nodes, connections, prompt, mode, config.nodeRegenerateBehavior]);
    // 有连入参考图时只看被引用的图片；默认覆盖已有结果时不把旧结果图再当参考。
    const autoSize = useAutoImageSize(mode === "image" ? imageProtocol.apiFormat : undefined, config.size, config.resolution, generationContext.referenceImages[0]);
    const grokEstimateForEdit = useMemo(() => {
        if (!isGrokImage || mode !== "image") return false;
        return generationContext.referenceImages.length > 0;
    }, [isGrokImage, mode, generationContext]);
    const requestedImageCount = Math.max(1, Math.round(Number(config.count) || 1));
    const effectiveImageCountValue = effectiveImageCount(imageProtocol.apiFormat, requestedImageCount);
    const estimatedCost = useMemo(() => {
        if (!activeUserModel) return 0;
        if (mode === "image") return estimateUserModelCost(activeUserModel, { capability: "image", count: effectiveImageCountValue, resolution: config.resolution, size: autoSize?.size ?? config.size, quality: isGeminiImage ? undefined : config.quality, apiFormat: imageProtocol.apiFormat, forEdit: isGrokImage && grokEstimateForEdit });
        if (mode === "video") return estimateUserModelCost(activeUserModel, {
            capability: "video",
            seconds: Number(clampVideoSeconds(config.videoSeconds)),
            quality: videoTier(videoProtocol.apiFormat, config.size, config.vquality, videoProtocol.modelName),
        });
        return estimateUserModelCost(activeUserModel, { capability: mode });
    }, [activeUserModel, mode, effectiveImageCountValue, isGeminiImage, isGrokImage, grokEstimateForEdit, imageProtocol.apiFormat, config.resolution, config.quality, videoProtocol, config.size, autoSize?.size, config.vquality, config.videoSeconds, config.count]);
    const [expanded, setExpanded] = useState(false);
    // 有连线参考内容时允许直接用参考内容生成，不必强制在输入框里再写一遍；
    // 图片/视频可以只靠参考图生成，文本/音频则需要参考内容里有文字。
    const canGenerateWithConnectedInput = (mode === "text" && hasTextContent) || hasNodeGenerationInput(mode, generationContext);

    // Restore prompts only when switching nodes; preserve the current input after generation on the same node.
    useEffect(() => {
        setPrompt(node.metadata?.composerContent ?? node.metadata?.prompt ?? "");
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [node.id]);

    const updatePrompt = (value: string) => {
        setPrompt(value);
        if (isEditingExistingContent) onConfigChange(node.id, { composerContent: value });
        else onPromptChange(node.id, value);
    };

    const submit = () => {
        const text = prompt.trim();
        if ((!text && !canGenerateWithConnectedInput) || isRunning || pricingPending || (!modelPicker.loaded && isUserModelValue(config.model))) return;
        if (isMidjourneyIIImage && activeUserModel && !mjEstimate.estimate) { mjEstimate.retry(); return; }
        onGenerate(node.id, mode, text);
    };

    const openExpandedEditor = () => {
        setExpanded(true);
    };

    return (
        <div
            data-canvas-node-panel
            data-canvas-no-zoom
            data-canvas-composer="generation"
            className={styles.panel}
            style={{ backgroundColor: theme.toolbar.panel, color: theme.node.text }}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
            onWheel={(event) => event.stopPropagation()}
        >
            <CanvasNodeReferenceBar nodeId={node.id} nodes={nodes} connectedNodes={connectedNodes} onDisconnect={onDisconnectReference} onStartSelection={onStartReferenceSelection} />
            {mode === "text" && node.metadata?.status === "error" && node.metadata.generationPrompt !== undefined ? (
                <div className="mb-2 text-xs text-fg-muted">
                    <div className="line-clamp-2 whitespace-pre-wrap break-words" title={node.metadata.prompt}>原输入（重试使用）：{node.metadata.prompt}</div>
                    <div>修改草稿后请点「生成」，不会用于原任务重试。</div>
                </div>
            ) : null}
            <div className={styles.editor}>
                <CanvasPromptChipInput
                    value={prompt}
                    references={mentionReferences}
                    onChange={updatePrompt}
                    onSubmit={submit}
                    className="thin-scrollbar h-40 w-full cursor-text resize-none rounded-xl px-3 py-2 text-sm leading-5 outline-none"
                    style={{ background: "transparent", color: theme.node.text }}
                    placeholder={t(`canvas.promptPanel.${mode === "image" && hasImageContent ? "editImage" : mode === "text" && hasTextContent ? "editText" : mode}`)}
                />
            </div>

            <div className={`${styles.toolbar} flex min-w-0 flex-wrap items-center justify-between gap-2`}>
                <div className="flex min-w-0 flex-wrap items-center gap-2">
                    <Tooltip title={t("canvas.promptPanel.expandEditor")}>
                        <Button type="text" className="!h-8 !w-8 !min-w-8 shrink-0 !rounded-full !bg-transparent !p-0" style={{ color: theme.node.text }} icon={<Maximize2 className="size-3.5" />} onClick={openExpandedEditor} aria-label={t("canvas.promptPanel.expandEditor")} />
                    </Tooltip>
                    <CanvasPromptLibrary onSelect={updatePrompt} />
                    {mode === "image" ? (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="image" groups={channelModelMode ? undefined : modelPicker.groups} labelOf={modelPicker.labelOf} onMissingConfig={() => openConfigDialog(true)} className="max-w-[190px]" />
                            {isMidjourneyIIImage ? (
                                // MJ II 的清晰度/质量/尺寸/数量都不参与请求：相应用提示词参数与后端预估代替。
                                <MidjourneyParamsButton
                                    prompt={prompt}
                                    onChange={updatePrompt}
                                    apiFormat={imageProtocol.apiFormat}
                                    speed={mjSpeed}
                                    onSpeedChange={(next) => onConfigChange(node.id, { mjSpeed: next })}
                                    fastMultiplier={mjFastMultiplier}
                                />
                            ) : (
                                <CanvasImageSettingsPopover
                                    config={config}
                                    autoSize={autoSize}
                                    placement="topLeft"
                                    buttonClassName="!h-10 !max-w-[170px] !justify-start !rounded-full !px-3"
                                    onConfigChange={(key, value) => onConfigChange(node.id, key === "count" ? { count: Number(value) || 1 } : { [key]: value })}
                                    onMissingConfig={() => openConfigDialog(true)}
                                    onOpenChange={onImageSettingsOpenChange}
                                />
                            )}
                        </>
                    ) : mode === "video" ? (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="video" groups={channelModelMode ? undefined : modelPicker.groups} labelOf={modelPicker.labelOf} onMissingConfig={() => openConfigDialog(true)} className="max-w-[190px]" />
                            <CanvasVideoSettingsPopover config={config} buttonClassName="!h-10 !max-w-[220px] !justify-start !rounded-full !px-3" onConfigChange={(key, value) => onConfigChange(node.id, videoConfigPatch(key, value))} />
                        </>
                    ) : mode === "audio" ? (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="audio" groups={channelModelMode ? undefined : modelPicker.groups} labelOf={modelPicker.labelOf} onMissingConfig={() => openConfigDialog(true)} className="max-w-[190px]" />
                            <CanvasAudioSettingsPopover config={config} buttonClassName="!h-10 !max-w-[170px] !justify-start !rounded-full !px-3" onConfigChange={(key, value) => onConfigChange(node.id, audioConfigPatch(key, value))} />
                        </>
                    ) : (
                        <>
                            <ModelPicker config={config} value={config.model} onChange={(model) => onConfigChange(node.id, { model })} capability="text" groups={channelModelMode ? undefined : modelPicker.groups} labelOf={modelPicker.labelOf} onMissingConfig={() => openConfigDialog(true)} className="max-w-[190px]" />
                            <CanvasTextSettingsPopover config={config} onConfigChange={(_, value) => onConfigChange(node.id, { reasoningEffort: value })} />
                        </>
                    )}
                    {isAdmin ? (
                        <Tooltip title={channelModelMode ? "当前：渠道模型（按具体渠道调用）" : "当前：用户模型（按分组调用，失败自动换渠道）"}>
                            <button
                                type="button"
                                aria-label={`切换模型来源-${mode}`}
                                onClick={toggleChannelModelMode}
                                className="h-10 shrink-0 whitespace-nowrap rounded-full border px-3 text-[11px]"
                                style={{ borderColor: theme.node.stroke, color: theme.node.text, background: channelModelMode ? theme.node.fill : "transparent" }}
                            >
                                {channelModelMode ? "渠道" : "分组"}
                            </button>
                        </Tooltip>
                    ) : null}
                    {pricingPending ? (
                        <button type="button" disabled={pendingProtocol.status !== "error" && pendingProtocol.status !== "empty"} onClick={() => void loadUserModelProtocol(userModelIdOf(config.model), mode)}>
                            <span data-testid="estimated-cost" className="text-xs text-fg-muted">{modelProtocolPendingText(pendingProtocol)}</span>
                        </button>
                    ) : isMidjourneyIIImage && activeUserModel ? (
                        mjEstimate.estimate ? (
                            mjEstimate.estimate.byok ? (
                                <span data-testid="estimated-cost" className="shrink-0 whitespace-nowrap text-[11px]" style={{ color: theme.node.text }} title="已绑定 MOAI 账号：本次使用你自己的 MOAI 余额，不扣平台点数">
                                    使用 MOAI 余额
                                </span>
                            ) : mjEstimate.estimate.points > 0 ? (
                                <span data-testid="estimated-cost" className="shrink-0 whitespace-nowrap text-[11px]" style={{ color: theme.node.text }} title={`预计消耗 ${mjEstimate.estimate.points} 点（按提示词里的 --ar / --hd / --q 等参数分档，与真实扣费同一套规则；以生成时实际扣点为准）`}>
                                        ≈ {mjEstimate.estimate.points} 点{fastSuffix}
                                </span>
                            ) : null
                        ) : (
                            <span data-testid="estimated-cost" className="shrink-0 whitespace-nowrap text-[11px]" style={{ color: theme.node.text }} title="Midjourney 的档位由提示词里的 --ar / --hd / --q 等实际参数决定；预估加载中或暂不可用，生成后按实际消耗扣点">
                                按实际参数计费
                            </span>
                        )
                    ) : estimatedCost > 0 ? (
                        <span data-testid="estimated-cost" className="shrink-0 whitespace-nowrap text-[11px]" style={{ color: theme.node.text }} title={`预计消耗 ${estimatedCost} 点`}>
                            ≈ {estimatedCost} 点
                        </span>
                    ) : null}
                </div>
                <Button
                    type="primary"
                    data-canvas-composer-action
                    className="!h-10 !min-w-16 shrink-0 !rounded-full !px-3"
                    danger={isRunning}
                    disabled={isBatchOutputRunning || (!isRunning && (pricingPending || (isMidjourneyIIImage && Boolean(activeUserModel) && mjEstimate.loading) || (!modelPicker.loaded && isUserModelValue(config.model)) || (!prompt.trim() && !canGenerateWithConnectedInput)))}
                    title={isBatchOutputRunning ? "此结果正在批量生成，请从配置节点停止" : undefined}
                    onClick={() => (isRunning ? onStop(node.id) : submit())}
                    aria-busy={isRunning}
                    aria-label={t(isRunning ? "canvas.promptPanel.stopGeneration" : "canvas.promptPanel.generate")}
                >
                    <span className="flex items-center gap-1.5">
                        {isRunning ? (
                            <>
                                <LoaderCircle className="size-4 animate-spin" />
                                {node.metadata?.generationTask ? <Square className="size-3.5 fill-current" /> : null}
                                <span className="text-xs font-medium">{isBatchOutputRunning ? "生成中…" : node.metadata?.generationTask ? t("canvas.promptPanel.stop") : "准备中…"}</span>
                            </>
                        ) : (
                            <ArrowUp className="size-4" />
                        )}
                    </span>
                </Button>
            </div>
            <Modal title={t("canvas.promptPanel.editorTitle")} open={expanded} centered width={760} footer={null} onCancel={() => setExpanded(false)} destroyOnHidden>
                <div data-canvas-no-zoom className="pt-2" onWheelCapture={(event) => event.stopPropagation()}>
                    <CanvasNodeReferenceBar nodeId={node.id} nodes={nodes} connectedNodes={connectedNodes} onDisconnect={onDisconnectReference} onStartSelection={(nodeId) => { setExpanded(false); onStartReferenceSelection?.(nodeId); }} />
                    <CanvasPromptChipInput
                        value={prompt}
                        references={mentionReferences}
                        onChange={updatePrompt}
                        className="thin-scrollbar h-[52dvh] min-h-80 w-full cursor-text overflow-y-auto rounded-xl border p-4 text-[15px] leading-6 outline-none"
                        style={{ background: "transparent", borderColor: theme.toolbar.border, color: theme.node.text }}
                        placeholder={t(`canvas.promptPanel.${mode === "image" && hasImageContent ? "editImage" : mode === "text" && hasTextContent ? "editText" : mode}`)}
                    />
                </div>
            </Modal>
        </div>
    );
}

function defaultMode(type: CanvasNodeData["type"]): CanvasNodeGenerationMode {
    return type === CanvasNodeType.Text ? "text" : type === CanvasNodeType.Video ? "video" : type === CanvasNodeType.Audio ? "audio" : "image";
}

function buildNodeConfig(globalConfig: AiConfig, node: CanvasNodeData, mode: CanvasNodeGenerationMode): AiConfig {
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
        count: getNodeDefinition(node.type)?.useBuiltinPanel?.writeBackToSelf ? "1" : String(node.metadata?.count || (mode === "image" ? globalConfig.canvasImageCount || globalConfig.count : globalConfig.count) || defaultConfig.count),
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

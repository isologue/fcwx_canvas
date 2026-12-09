"use client";

import { useEffect, type ReactNode } from "react";
import { useTranslation } from "react-i18next";

import i18n from "@/i18n";
import { ImageSettingsTheme } from "@/components/image-settings-panel";
import { type CanvasTheme } from "@/lib/canvas-theme";
import { resolveModelRequestConfig, type AiConfig } from "@/stores/use-config-store";
import { useModelProtocol } from "@/hooks/use-model-protocol";

const resolutionOptions = [
    { value: "720", label: "720p" },
    { value: "480", label: "480p" },
];
const sdResolutionOptions = [
    { value: "480", label: "480p" },
    { value: "720", label: "720p" },
    { value: "1080", label: "1080p" },
];

const sizeOptions = [
    { value: "1280x720", labelKey: "landscape", width: 1280, height: 720 },
    { value: "720x1280", labelKey: "portrait", width: 720, height: 1280 },
    { value: "1024x1024", labelKey: "square", width: 1024, height: 1024 },
    { value: "1792x1024", labelKey: "widescreen", width: 1792, height: 1024 },
    { value: "1024x1792", labelKey: "tall", width: 1024, height: 1792 },
    { value: "auto", labelKey: "auto", width: 0, height: 0 },
];

const secondOptions = [6, 10, 12, 16, 20];
const miniMaxResolutionOptions = ["480", "768", "1080", "2K", "4K"];
const miniMaxRatioOptions = ["16:9", "9:16", "1:1", "2:3", "3:2", "3:4", "4:3", "21:9"];
const miniMaxHighResolutionWorkflows = new Set(["none", "cf-multi-reference", "cf-fl2v", "cf-mj"]);
const miniMaxSizes: Record<string, Record<string, string>> = {
    "16:9": { "480": "864x480", "768": "1376x768", "1080": "1920x1088" },
    "9:16": { "480": "480x864", "768": "768x1376", "1080": "1088x1920" },
    "1:1": { "480": "640x640", "768": "1024x1024", "1080": "1440x1440" },
    "2:3": { "480": "544x800", "768": "832x1248", "1080": "1184x1760" },
    "3:2": { "480": "800x544", "768": "1248x832", "1080": "1760x1184" },
    "3:4": { "480": "576x736", "768": "896x1184", "1080": "1248x1664" },
    "4:3": { "480": "736x576", "768": "1184x896", "1080": "1664x1248" },
    "21:9": { "480": "992x416", "768": "1568x672", "1080": "2208x960" },
};
const miniMaxWorkflowOptions = [
    { value: "none", label: "无" },
    { value: "auto", label: "自动" },
    { value: "text-to-video", label: "文生视频" },
    { value: "fl2v", label: "首尾帧" },
    { value: "multi-reference", label: "多参考" },
    { value: "cf-fl2v", label: "CF 首尾帧" },
    { value: "cf-multi-reference", label: "CF 多参考" },
    { value: "cf-mj", label: "CF-MJ" },
];

export const videoResolutionOptions = resolutionOptions.map((item) => ({ value: item.value, label: item.label }));
export const videoSizeOptions = sizeOptions.map((item) => ({ value: item.value, get label() { return i18n.t(`settingsPanels.video.sizes.${item.labelKey}`); } }));
export const videoSecondOptions = secondOptions.map((value) => String(value));

type VideoSettingsPanelProps = {
    model?: string;
    config: AiConfig;
    onConfigChange: (key: "vquality" | "size" | "videoSeconds" | "videoWorkflowId" | "videoGenerateAudio" | "videoWatermark" | "videoMode", value: string) => void;
    theme: CanvasTheme;
    showTitle?: boolean;
    className?: string;
};

export function VideoSettingsPanel({ model, config, onConfigChange, theme, showTitle = true, className = "w-[320px] space-y-4 rounded-2xl px-1 py-0.5" }: VideoSettingsPanelProps) {
    const { t } = useTranslation();
    const selectedModel = model || config.videoModel || config.model;
    // 用户模型（um:）的协议在候选渠道上，解析后按协议渲染参数面板。
    const protocol = useModelProtocol(selectedModel);
    const baseRequestConfig = resolveModelRequestConfig(config, selectedModel);
    const requestConfig = protocol.apiFormat
        ? { ...baseRequestConfig, apiFormat: protocol.apiFormat as AiConfig["apiFormat"], supportsWorkflowId: protocol.supportsWorkflowId || baseRequestConfig.supportsWorkflowId }
        : baseRequestConfig;
    if (requestConfig.apiFormat === "minimax") {
        return <MiniMaxVideoSettingsPanel model={selectedModel} config={requestConfig} onConfigChange={onConfigChange} theme={theme} showTitle={showTitle} className={className} />;
    }
    const availableResolutions = requestConfig.apiFormat === "sd" ? sdResolutionOptions : resolutionOptions;
    const seconds = config.videoSeconds || "6";
    const size = normalizeVideoSizeValue(config.size);
    const dimensions = readSizeDimensions(size);
    const resolution = normalizeVideoResolutionValue(config.vquality);
    const updateDimension = (key: "width" | "height", value: number | null) => {
        const next = Math.max(1, Math.floor(value || dimensions[key] || 720));
        onConfigChange("size", `${key === "width" ? next : dimensions.width}x${key === "height" ? next : dimensions.height}`);
    };

    return (
        <ImageSettingsTheme theme={theme}>
            <div className={className} style={{ color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()}>
                {showTitle ? <div className="text-lg font-semibold">{t("settingsPanels.video.title")}</div> : null}
                <div className="space-y-2.5"><div className="text-sm font-medium" style={{ color: theme.node.muted }}>参考模式</div><div className="grid grid-cols-2 gap-2.5">{[{ value: "reference", label: "全能参考" }, { value: "frames", label: "首尾帧" }].map((item) => <OptionPill key={item.value} selected={(config.videoMode || "reference") === item.value} theme={theme} onClick={() => onConfigChange("videoMode", item.value)}>{item.label}</OptionPill>)}</div></div>
                <SettingGroup title={t("settingsPanels.video.quality")} color={theme.node.muted}>
                    <div className="grid grid-cols-3 gap-2.5">
                        {availableResolutions.map((item) => (
                            <OptionPill key={item.value} selected={resolution === item.value} theme={theme} onClick={() => onConfigChange("vquality", item.value)}>
                                {item.label}
                            </OptionPill>
                        ))}
                        <ResolutionInput value={resolution} theme={theme} onChange={(value) => onConfigChange("vquality", value)} />
                    </div>
                </SettingGroup>
                <SettingGroup title={t("settingsPanels.video.size")} color={theme.node.muted}>
                    <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2.5">
                        <DimensionInput prefix="W" value={dimensions.width} disabled={size === "auto"} theme={theme} onChange={(value) => updateDimension("width", value)} />
                        <span className="text-lg opacity-45">↔</span>
                        <DimensionInput prefix="H" value={dimensions.height} disabled={size === "auto"} theme={theme} onChange={(value) => updateDimension("height", value)} />
                    </div>
                    <div className="grid grid-cols-3 gap-2.5">
                        {sizeOptions.map((item) => (
                            <button
                                key={item.value}
                                type="button"
                                className="flex h-[78px] cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border bg-transparent text-sm transition hover:opacity-80"
                                style={{ borderColor: size === item.value ? theme.node.text : theme.node.stroke, color: theme.node.text }}
                                onMouseDown={(event) => event.stopPropagation()}
                                onClick={() => onConfigChange("size", item.value)}
                            >
                                <SizePreview width={item.width} height={item.height} color={theme.node.text} />
                                <span>{t(`settingsPanels.video.sizes.${item.labelKey}`)}</span>
                                {item.value === "auto" ? null : (
                                    <span className="text-[11px] leading-none opacity-55">
                                        {item.value}
                                    </span>
                                )}
                            </button>
                        ))}
                    </div>
                </SettingGroup>
                <SettingGroup title={t("settingsPanels.video.seconds")} color={theme.node.muted}>
                    <div className="grid grid-cols-3 gap-2.5">
                        {secondOptions.map((value) => (
                            <OptionPill key={value} selected={seconds === String(value)} theme={theme} onClick={() => onConfigChange("videoSeconds", String(value))}>
                                {value}s
                            </OptionPill>
                        ))}
                        <NumberInput value={seconds} min={1} max={20} theme={theme} onChange={(value) => onConfigChange("videoSeconds", value)} />
                    </div>
                </SettingGroup>
            </div>
        </ImageSettingsTheme>
    );
}

function MiniMaxVideoSettingsPanel({ model, config, onConfigChange, theme, showTitle, className }: VideoSettingsPanelProps) {
    const { t } = useTranslation();
    const modelResolution = miniMaxModelResolution(model);
    const resolution = modelResolution || (miniMaxResolutionOptions.includes(normalizeVideoResolutionValue(config.vquality)) ? normalizeVideoResolutionValue(config.vquality) : "768");
    const ratio = normalizeMiniMaxRatio(config.size);
    const highResolution = isMiniMaxHighResolution(resolution);
    const customSize = !highResolution && /^\d+x\d+$/i.test(config.size || "");
    const dimensions = readSizeDimensions(customSize ? config.size : miniMaxSizeFor(ratio, resolution));
    const seconds = String(Math.max(1, Math.min(15, Math.floor(Number(config.videoSeconds) || 6))));
    const workflowId = config.videoWorkflowId || "none";
    useEffect(() => {
        if (modelResolution && config.vquality !== modelResolution) onConfigChange("vquality", modelResolution);
        if (config.supportsWorkflowId && isMiniMaxHighResolution(resolution) && !miniMaxHighResolutionWorkflows.has(workflowId)) onConfigChange("videoWorkflowId", "cf-multi-reference");
    }, [config.vquality, modelResolution, onConfigChange, resolution, workflowId]);
    const selectWorkflow = (value: string) => {
        if (highResolution && !miniMaxHighResolutionWorkflows.has(value) && modelResolution) return;
        onConfigChange("videoWorkflowId", value);
        if (highResolution && !miniMaxHighResolutionWorkflows.has(value)) onConfigChange("vquality", "1080");
    };
    const selectResolution = (value: string) => {
        if (config.supportsWorkflowId && isMiniMaxHighResolution(value) && !miniMaxHighResolutionWorkflows.has(workflowId)) onConfigChange("videoWorkflowId", "cf-multi-reference");
        onConfigChange("vquality", value);
    };
    const updateDimension = (key: "width" | "height", value: number | null) => {
        const next = Math.max(1, Math.floor(value || dimensions[key] || 1));
        onConfigChange("size", `${key === "width" ? next : dimensions.width}x${key === "height" ? next : dimensions.height}`);
    };

    return (
        <ImageSettingsTheme theme={theme}>
            <div className={className} style={{ color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()}>
                {showTitle ? <div className="text-lg font-semibold">{t("settingsPanels.video.title")}</div> : null}
                {config.supportsWorkflowId ? <SettingGroup title="MiniMax 工作流" color={theme.node.muted}>
                    <div className="grid grid-cols-2 gap-2.5">
                        {miniMaxWorkflowOptions.map((item) => (
                            <OptionPill key={item.value} selected={workflowId === item.value} disabled={highResolution && !miniMaxHighResolutionWorkflows.has(item.value)} theme={theme} onClick={() => selectWorkflow(item.value)}>
                                {item.label}
                            </OptionPill>
                        ))}
                    </div>
                </SettingGroup> : null}
                <SettingGroup title={t("settingsPanels.video.quality")} color={theme.node.muted}>
                    <div className="grid grid-cols-3 gap-2.5">
                        {miniMaxResolutionOptions.map((value) => (
                            <OptionPill key={value} selected={resolution === value} disabled={Boolean(modelResolution && value !== modelResolution)} theme={theme} onClick={() => selectResolution(value)}>
                                {isMiniMaxHighResolution(value) ? value : `${value}P`}
                            </OptionPill>
                        ))}
                    </div>
                </SettingGroup>
                {!highResolution ? <SettingGroup title={t("settingsPanels.video.size")} color={theme.node.muted}>
                    <div className="grid grid-cols-2 gap-2.5">
                        <OptionPill selected={!customSize} theme={theme} onClick={() => onConfigChange("size", ratio)}>
                            自动
                        </OptionPill>
                        <OptionPill selected={customSize} theme={theme} onClick={() => onConfigChange("size", miniMaxSizeFor(ratio, resolution))}>
                            自定义
                        </OptionPill>
                    </div>
                    {customSize ? (
                        <div className="grid grid-cols-[1fr_auto_1fr] items-center gap-2">
                            <DimensionInput prefix="W" value={dimensions.width} disabled={false} theme={theme} onChange={(value) => updateDimension("width", value)} />
                            <span style={{ color: theme.node.muted }}>×</span>
                            <DimensionInput prefix="H" value={dimensions.height} disabled={false} theme={theme} onChange={(value) => updateDimension("height", value)} />
                        </div>
                    ) : null}
                </SettingGroup> : null}
                <SettingGroup title={t("settingsPanels.video.ratio")} color={theme.node.muted}>
                    <div className="grid grid-cols-3 gap-2.5">
                        {miniMaxRatioOptions.map((value) => (
                            <button key={value} type="button" className="flex h-[78px] cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border bg-transparent px-1 text-sm transition hover:opacity-80" style={{ borderColor: !customSize && ratio === value ? theme.node.text : theme.node.stroke, color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()} onClick={() => onConfigChange("size", value)}>
                                <SizePreview width={ratioPreview(value).width} height={ratioPreview(value).height} color={theme.node.text} />
                                <span>{value}</span>
                                <span className="text-[10px] leading-none opacity-55">{miniMaxSizeFor(value, resolution)}</span>
                            </button>
                        ))}
                    </div>
                </SettingGroup>
                <SettingGroup title={t("settingsPanels.video.duration")} color={theme.node.muted}>
                    <div className="grid grid-cols-4 gap-2.5">
                        {[6, 10, 12, 15].map((value) => (
                            <OptionPill key={value} selected={seconds === String(value)} theme={theme} onClick={() => onConfigChange("videoSeconds", String(value))}>
                                {value}s
                            </OptionPill>
                        ))}
                    </div>
                    <NumberInput value={seconds} min={1} max={15} theme={theme} onChange={(value) => onConfigChange("videoSeconds", value)} />
                </SettingGroup>
            </div>
        </ImageSettingsTheme>
    );
}

export function videoResolutionLabel(value: string) {
    const resolution = normalizeVideoResolutionValue(value);
    return isMiniMaxHighResolution(resolution) ? resolution : `${resolution}p`;
}

export function videoSizeLabel(value: string) {
    if (value === "adaptive" || value === "auto") return i18n.t("settingsPanels.video.adaptive");
    const ratioLabels: Record<string, string> = { "16:9": "landscape", "9:16": "portrait", "1:1": "square", "4:3": "standardLandscape", "3:4": "standardPortrait", "21:9": "cinematic" };
    if (ratioLabels[value]) return i18n.t(`settingsPanels.video.ratios.${ratioLabels[value]}`);
    const size = normalizeVideoSizeValue(value);
    const option = sizeOptions.find((item) => item.value === size);
    return option ? i18n.t(`settingsPanels.video.sizes.${option.labelKey}`) : size;
}

export function videoSecondsLabel(value: string) {
    if (String(value).trim() === "-1") return i18n.t("settingsPanels.video.smart");
    return `${value || "6"}s`;
}

export function normalizeVideoSizeValue(value: string) {
    if (value === "auto") return "auto";
    if (/^\d+x\d+$/.test(value || "")) return value;
    return ["9:16", "2:3", "3:4"].includes(value) ? "720x1280" : "1280x720";
}

export function normalizeVideoResolutionValue(value: string) {
    if (value === "480p" || value === "low") return "480";
    if (value === "720p" || value === "auto" || value === "high" || value === "medium") return "720";
    return value.replace(/p$/i, "") || "720";
}

function normalizeMiniMaxRatio(value: string) {
    if (miniMaxRatioOptions.includes(value)) return value;
    const match = value.match(/^(\d+)x(\d+)$/);
    if (!match) return "16:9";
    const width = Number(match[1]);
    const height = Number(match[2]);
    if (!width || !height) return "16:9";
    const currentRatio = width / height;
    return miniMaxRatioOptions.reduce((best, item) => {
        const [ratioWidth, ratioHeight] = item.split(":").map(Number);
        const [bestWidth, bestHeight] = best.split(":").map(Number);
        return Math.abs(ratioWidth / ratioHeight - currentRatio) < Math.abs(bestWidth / bestHeight - currentRatio) ? item : best;
    }, miniMaxRatioOptions[0]);
}

function miniMaxSizeFor(ratio: string, resolution: string) {
    if (isMiniMaxHighResolution(resolution)) return resolution;
    return miniMaxSizes[ratio]?.[resolution] || miniMaxSizes[ratio]?.["768"] || miniMaxSizes["16:9"]["768"];
}

function isMiniMaxHighResolution(value: string) {
    return value === "2K" || value === "4K";
}

function miniMaxModelResolution(model: string | undefined) {
    const matched = String(model || "").match(/(?:^|[^a-z0-9])(480|768|1080)p?(?:$|[^a-z0-9])|(?:^|[^a-z0-9])(2k|4k)(?:$|[^a-z0-9])/i);
    if (!matched) return undefined;
    return (matched[1] || matched[2]).toUpperCase();
}

function OptionPill({ selected, disabled = false, theme, onClick, children }: { selected: boolean; disabled?: boolean; theme: CanvasTheme; onClick: () => void; children: ReactNode }) {
    return (
        <button type="button" disabled={disabled} className="h-9 cursor-pointer rounded-full border px-2 text-sm transition hover:opacity-80 disabled:cursor-not-allowed disabled:opacity-35" style={{ background: "transparent", borderColor: selected ? theme.node.text : theme.node.stroke, color: theme.node.text }} onMouseDown={(event) => event.stopPropagation()} onClick={onClick}>
            {children}
        </button>
    );
}

function SettingGroup({ title, color, children }: { title: string; color: string; children: ReactNode }) {
    return (
        <div className="space-y-2.5">
            <div className="text-xs font-medium" style={{ color }}>
                {title}
            </div>
            {children}
        </div>
    );
}

function ResolutionInput({ value, theme, onChange }: { value: string; theme: CanvasTheme; onChange: (value: string) => void }) {
    return (
        <label className="flex h-9 overflow-hidden rounded-full border text-sm" style={{ borderColor: theme.node.stroke, color: theme.node.text }}>
            <input type="number" min={1} className="min-w-0 flex-1 bg-transparent px-3 text-center outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" value={value} onChange={(event) => onChange(event.target.value)} onMouseDown={(event) => event.stopPropagation()} />
            <span className="grid w-7 place-items-center pr-1" style={{ color: theme.node.muted }}>
                p
            </span>
        </label>
    );
}

function DimensionInput({ prefix, value, disabled, theme, onChange }: { prefix: string; value: number; disabled: boolean; theme: CanvasTheme; onChange: (value: number | null) => void }) {
    return (
        <label className="flex h-9 overflow-hidden rounded-xl text-sm" style={{ background: theme.node.fill, color: theme.node.text, opacity: disabled ? 0.55 : 1 }}>
            <span className="grid w-9 place-items-center" style={{ color: theme.node.muted }}>
                {prefix}
            </span>
            <input type="number" min={1} disabled={disabled} className="min-w-0 flex-1 bg-transparent px-2 outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" value={value || ""} onChange={(event) => onChange(Number(event.target.value) || null)} onMouseDown={(event) => event.stopPropagation()} />
        </label>
    );
}

function NumberInput({ value, min, max, theme, onChange }: { value: string; min: number; max: number; theme: CanvasTheme; onChange: (value: string) => void }) {
    return <input type="number" min={min} max={max} className="h-9 rounded-full border bg-transparent px-3 text-center text-sm outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none" style={{ borderColor: theme.node.stroke, color: theme.node.text, WebkitTextFillColor: theme.node.text }} value={value} onChange={(event) => onChange(event.target.value)} onMouseDown={(event) => event.stopPropagation()} />;
}

function SizePreview({ width, height, color }: { width: number; height: number; color: string }) {
    if (!width || !height) return null;
    const longSide = Math.max(width, height);
    const previewWidth = Math.max(10, Math.round((width / longSide) * 26));
    const previewHeight = Math.max(10, Math.round((height / longSide) * 26));
    return <span className="rounded-[3px] border-2" style={{ width: previewWidth, height: previewHeight, borderColor: color }} />;
}

function ratioPreview(ratio: string) {
    if (ratio === "9:16") return { width: 9, height: 16 };
    if (ratio === "1:1") return { width: 1, height: 1 };
    if (ratio === "2:3") return { width: 2, height: 3 };
    if (ratio === "3:2") return { width: 3, height: 2 };
    if (ratio === "4:3") return { width: 4, height: 3 };
    if (ratio === "3:4") return { width: 3, height: 4 };
    if (ratio === "21:9") return { width: 21, height: 9 };
    if (ratio === "adaptive") return { width: 0, height: 0 };
    return { width: 16, height: 9 };
}

function readSizeDimensions(size: string) {
    if (size === "auto") return { width: 0, height: 0 };
    const match = size.match(/^(\d+)x(\d+)$/);
    return { width: Number(match?.[1]) || 1280, height: Number(match?.[2]) || 720 };
}

export function videoModeLabel(value: string) { return value === "reference" ? "全能参考" : "首尾帧"; }

export function videoWorkflowLabel(value: string) {
    return miniMaxWorkflowOptions.find((item) => item.value === (value || "none"))?.label || value || "无";
}

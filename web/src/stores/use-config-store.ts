import type { MidjourneyPricingSnapshot } from "@/services/api/midjourney-estimate";
import { useMemo } from "react";
import { create } from "zustand";
import { persist } from "zustand/middleware";
import { nanoid } from "nanoid";

import i18n from "@/i18n";
import { useUserStore } from "@/stores/use-user-store";
import { findUserModel, isUserModelValue, userModelIdOf, useUserModelStore } from "@/stores/use-user-model-store";

export type ApiCallFormat = "openai" | "gemini" | "minimax" | "sd" | "midjourney" | "midjourney_ii" | "midjourney_native" | "grok";
export type ApiFormatMode = "auto" | "manual";
/** 空字符串表示「不指定」：请求里不传 response_format。 */
export type ImageResponseFormat = "" | "url" | "b64_json";
/** 参考素材请求格式：form-data 直接上传文件；url 传公网地址（需要 WebDAV 公网前缀）。 */
export type ReferenceImageRequestFormat = "form-data" | "url";
export type ModelCapability = "image" | "video" | "text" | "audio" | "file";
export type ReasoningEffort = "auto" | "low" | "medium" | "high" | "xhigh";
export type MidjourneySpeed = "relax" | "fast";

export type ChannelModel = {
    name: string;
    // 一个模型可以同时支持多种生成能力。
    capabilities: ModelCapability[];
};

export type ModelChannel = {
    id: string;
    name: string;
    baseUrl: string;
    apiKey: string;
    apiFormat: ApiCallFormat;
    apiFormatMode: ApiFormatMode;
    imageResponseFormat: ImageResponseFormat;
    referenceImageRequestFormat: ReferenceImageRequestFormat;
    supportsWorkflowId: boolean;
    /**
     * 密钥由服务端托管：浏览器里的 apiKey 只是占位符，
     * 真正调用上游时由 Go 后端按 channelId 取库里的加密密钥注入鉴权头。
     */
    managedKey?: boolean;
    models: ChannelModel[];
};

export type AiConfig = {
    channelMode: "remote" | "local";
    baseUrl: string;
    apiKey: string;
    apiFormat: ApiCallFormat;
    imageResponseFormat: ImageResponseFormat;
    referenceImageRequestFormat: ReferenceImageRequestFormat;
    channels: ModelChannel[];
    model: string;
    /** 画布等场景显式带上用户模型 ID，供代理按用户模型定价；为空表示用渠道模型价。 */
    userModelId?: string;
    /** 本次点击确认的计价版本；不能在提交时从全局价表补写。 */
    pricingVersion?: string;
    /** 仅本次点击的报价快照及组预检结果，不保存进全局配置。 */
    midjourneyPricing?: MidjourneyPricingSnapshot;
    imageModel: string;
    videoModel: string;
    textModel: string;
    audioModel: string;
    fileModel: string;
    audioVoice: string;
    audioFormat: string;
    audioSpeed: string;
    audioInstructions: string;
    videoSeconds: string;
    videoWorkflowId: string;
    supportsWorkflowId: boolean;
    vquality: string;
    videoGenerateAudio: string;
    videoWatermark: string;
    videoMode: string;
    /** Midjourney 原生协议速度：relax（标准）/ fast（按用户模型倍率计费）。 */
    mjSpeed?: MidjourneySpeed;
    systemPrompt: string;
    reasoningEffort: ReasoningEffort;
    models: string[];
    quality: string;
    resolution: string;
    size: string;
    background: string;
    count: string;
    canvasImageCount: string;
    nodeRegenerateBehavior: "new-node" | "overwrite";
    autoFocusOnSelect: boolean;
    /**
     * 当前请求解析出的渠道标识与密钥托管标记。
     * 只在 resolveModelRequestConfig 的返回值里出现，不参与持久化。
     */
    channelId?: string;
    managedKey?: boolean;
};

export type WebdavSyncConfig = {
    enabled: boolean;
    uploadGeneratedResources: boolean;
    storageMode: "local" | "webdav" | "local+webdav";
    url: string;
    username: string;
    password: string;
    directory: string;
    publicUrlPrefix: string;
    passwordConfigured?: boolean;
    lastSyncedAt: string;
};
export type ConfigTabKey = "webdav" | "relay";

export type ChannelCredentialsImportResult = {
    status: "created" | "updated" | "missing-base-url" | "invalid-base-url";
    channelName?: string;
};

export const CONFIG_STORE_KEY = "fcwx:ai_config_store";
const CHANNEL_MODEL_SEPARATOR = "::";
const OPENAI_BASE_URL = "https://api.openai.com";
const GEMINI_BASE_URL = "https://generativelanguage.googleapis.com";
const MINIMAX_BASE_URL = "https://api.minimaxi.com";
const SD_BASE_URL = "https://api.meaicc.com";
// Midjourney 标准图片接口（OpenAI Images 兼容 + mj 扩展字段）。
const MIDJOURNEY_BASE_URL = "https://direct-iav.moai.wiki";
// Midjourney II：MJ Proxy 协议（/mj/submit/imagine + /mj/task/<id>/fetch）。
const MIDJOURNEY_II_BASE_URL = "https://api2.duolapi.cn";
// Midjourney 原生异步协议（AnyModelX）：/v1/midjourney/tasks + /v1/midjourney/tasks/<id>。
const MIDJOURNEY_NATIVE_BASE_URL = "https://anymodelx.com";
// Grok 图像协议（xAI）：/v1/images/generations + /v1/images/edits，aspect_ratio/resolution/quality。
const GROK_BASE_URL = "https://api.grok.com";

/*
 * 前端初始值。渠道与默认模型一律留空：真实渠道来自 channels 表，
 * 默认模型来自管理员在渠道管理页设的默认值，读取配置后由服务端回填。
 * 这里只保留「个人偏好」的出厂默认，避免在配置加载完成前显示并不存在的模型。
 */
export const defaultConfig: AiConfig = {
    channelMode: "local",
    baseUrl: "",
    apiKey: "",
    apiFormat: "openai",
    imageResponseFormat: "",
    referenceImageRequestFormat: "url",
    channels: [],
    model: "",
    imageModel: "",
    videoModel: "",
    textModel: "",
    audioModel: "",
    fileModel: "",
    audioVoice: "alloy",
    audioFormat: "mp3",
    audioSpeed: "1",
    audioInstructions: "",
    videoSeconds: "6",
    videoWorkflowId: "none",
    supportsWorkflowId: false,
    vquality: "720",
    videoGenerateAudio: "true",
    videoWatermark: "false",
    videoMode: "reference",
    mjSpeed: "relax",
    systemPrompt: "",
    reasoningEffort: "auto",
    models: [],
    quality: "auto",
    resolution: "1K",
    size: "auto",
    background: "",
    count: "1",
    canvasImageCount: "3",
    nodeRegenerateBehavior: "overwrite",
    autoFocusOnSelect: false,
};

export const defaultWebdavSyncConfig: WebdavSyncConfig = {
    enabled: false,
    uploadGeneratedResources: false,
    storageMode: "local+webdav",
    url: "",
    username: "",
    password: "",
    directory: "images",
    publicUrlPrefix: "",
    lastSyncedAt: "",
};

type ConfigStore = {
    config: AiConfig;
    webdav: WebdavSyncConfig;
    isConfigOpen: boolean;
    configTab: ConfigTabKey;
    shouldPromptContinue: boolean;
    configLoaded: boolean;
    canManageConfig: boolean;
    canManageUrl: boolean;
    updateConfig: <K extends keyof AiConfig>(key: K, value: AiConfig[K]) => void;
    importChannelCredentials: (input: { baseUrl?: string | null; apiKey?: string | null }) => ChannelCredentialsImportResult;
    updateWebdavConfig: <K extends keyof WebdavSyncConfig>(key: K, value: WebdavSyncConfig[K]) => void;
    replaceSharedConfig: (payload: { config: AiConfig; webdav: WebdavSyncConfig; canManage: boolean; canManageUrl?: boolean }) => void;
    /** 只同步渠道/模型列表，保留用户本地已选的模型，避免刷新把选择覆盖回去。 */
    replaceChannels: (channels: ModelChannel[]) => void;
    isAiConfigReady: (config: AiConfig, model: string) => boolean;
    openConfigDialog: (shouldPromptContinue?: boolean, tab?: ConfigTabKey) => void;
    setConfigDialogOpen: (isOpen: boolean) => void;
    clearPromptContinue: () => void;
};

const VIDEO_KEYWORDS = ["video", "sora", "veo", "kling", "wan", "hailuo", "minimax_h3", "minimax-h3"];
const AUDIO_KEYWORDS = ["audio", "tts", "speech", "voice", "music", "sound"];
const IMAGE_KEYWORDS = ["seedream", "gpt-image", "image", "dall-e", "dalle", "imagen", "flux", "sdxl", "stable-diffusion", "midjourney"];

/** Best-effort default capability for a freshly fetched model name; user can override in the channel editor. */
export function guessCapability(name: string): ModelCapability {
    const value = name.toLowerCase();
    if (VIDEO_KEYWORDS.some((keyword) => value.includes(keyword))) return "video";
    if (AUDIO_KEYWORDS.some((keyword) => value.includes(keyword))) return "audio";
    if (IMAGE_KEYWORDS.some((keyword) => value.includes(keyword))) return "image";
    return "text";
}

function findChannelModel(config: AiConfig, value: string): { channel: ModelChannel; model: ChannelModel } | null {
    const decoded = decodeChannelModel(value);
    const name = decoded?.model || value;
    const channel = decoded ? config.channels.find((item) => item.id === decoded.channelId) : config.channels.find((item) => item.models.some((model) => model.name === name));
    const model = channel?.models.find((item) => item.name === name);
    return channel && model ? { channel, model } : null;
}

export function modelCapabilitiesOf(config: AiConfig, value: string): ModelCapability[] {
    if (isUserModelValue(value)) return (findUserModel(useUserModelStore.getState().groups, value)?.capabilities || []) as ModelCapability[];
    return findChannelModel(config, value)?.model.capabilities || [];
}

export function modelMatchesCapability(config: AiConfig, value: string, capability?: ModelCapability) {
    if (!capability) return true;
    return modelCapabilitiesOf(config, value).includes(capability);
}

export function resolveModelForCapability(config: AiConfig, currentModel: string | undefined, capability: ModelCapability) {
    const defaultModel = capability === "image" ? config.imageModel : capability === "video" ? config.videoModel : capability === "audio" ? config.audioModel : capability === "file" ? config.fileModel : config.textModel;
    const fallbackModel = capability === "image" ? defaultConfig.imageModel : capability === "video" ? defaultConfig.videoModel : capability === "audio" ? defaultConfig.audioModel : capability === "file" ? defaultConfig.fileModel : defaultConfig.textModel;
    for (const model of [currentModel, defaultModel]) {
        if (!model) continue;
        const configured = modelCapabilitiesOf(config, model);
        // Keep unavailable selections visible so the readiness check blocks the
        // request. Only a known capability switch may choose another model.
        if (!configured.length || configured.includes(capability)) return model;
    }
    return fallbackModel;
}

export function selectableModelsByCapability(config: AiConfig, capability?: ModelCapability) {
    if (!capability) return config.models;
    return config.channels.flatMap((channel) => channel.models.filter((model) => model.capabilities.includes(capability)).map((model) => encodeChannelModel(channel.id, model.name)));
}


function isAiConfigReady(config: AiConfig, model: string) {
    // 用户模型的取值是 "um:<id>"，能不能用取决于用户模型是否存在（候选在生成时解析）。
    if (isUserModelValue(model)) return Boolean(findUserModel(useUserModelStore.getState().groups, model));
    const match = findChannelModel(config, model);
    return Boolean(match && match.channel.baseUrl.trim() && match.channel.apiKey.trim());
}

/*
 * 用户改了任何参数都无感保存到自己的偏好里（防抖 800ms，合并连续改动）。
 * 只对已登录用户生效；管理员在这一层也走自己的偏好，全站默认由默认配置页维护。
 */
const PREFERENCE_SAVE_DELAY_MS = 800;
let preferenceSaveTimer: ReturnType<typeof setTimeout> | null = null;

function schedulePreferenceSave(getState: () => ConfigStore) {
    if (typeof window === "undefined") return;
    if (preferenceSaveTimer) clearTimeout(preferenceSaveTimer);
    preferenceSaveTimer = setTimeout(() => {
        preferenceSaveTimer = null;
        const state = getState();
        if (!state.configLoaded || !state.canManageConfig) return;
        void fetch("/api/shared-config", {
            method: "PUT",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ config: state.config }),
        }).catch(() => undefined);
    }, PREFERENCE_SAVE_DELAY_MS);
}

export const useConfigStore = create<ConfigStore>()(
    persist(
        (set, get) => ({
            config: defaultConfig,
            webdav: defaultWebdavSyncConfig,
            isConfigOpen: false,
            configTab: "webdav",
            shouldPromptContinue: false,
            configLoaded: false,
            canManageConfig: false,
            canManageUrl: false,
            updateConfig: (key, value) => {
                // 值没变就别写库：否则每次进页面都会给用户建一份「自己的偏好」，
                // 之后管理员再改全站默认值就推不到这些人身上了。
                if (get().config[key] === value) return;
                set((state) => ({
                    config: {
                        ...state.config,
                        [key]: value,
                    },
                }));
                schedulePreferenceSave(get);
            },
            importChannelCredentials: (input) => {
                const currentConfig = get().config;
                const result = upsertChannelCredentials(currentConfig, input);
                if (result.config !== currentConfig) set({ config: result.config });
                return { status: result.status, channelName: result.channelName };
            },
            updateWebdavConfig: (key, value) =>
                set((state) => ({
                    webdav: {
                        ...state.webdav,
                        [key]: value,
                    },
                })),
            replaceChannels: (channels) =>
                set((state) => ({
                    config: { ...state.config, channels },
                })),
            replaceSharedConfig: ({ config, webdav, canManage, canManageUrl }) =>
                set({
                    config: normalizeConfig({ ...defaultConfig, ...config }),
                    webdav: { ...defaultWebdavSyncConfig, ...webdav },
                    configLoaded: true,
                    canManageConfig: canManage,
                    canManageUrl: Boolean(canManageUrl),
                }),
            isAiConfigReady: (config, model) => isAiConfigReady(config, model),
            openConfigDialog: (shouldPromptContinue = false, configTab = "webdav") => {
                if (!get().canManageConfig) return;
                set({ isConfigOpen: true, shouldPromptContinue, configTab });
            },
            setConfigDialogOpen: (isConfigOpen) => set({ isConfigOpen }),
            clearPromptContinue: () => set({ shouldPromptContinue: false }),
        }),
        {
            name: CONFIG_STORE_KEY,
            partialize: () => ({}),
            merge: (_, current) => ({
                ...current,
                config: defaultConfig,
                webdav: defaultWebdavSyncConfig,
                configLoaded: false,
                canManageConfig: false,
                canManageUrl: false,
            }),
        },
    ),
);

export function useEffectiveConfig() {
    const config = useConfigStore((state) => state.config);
    return useMemo(() => ({ ...config, channelMode: "local" as const }), [config]);
}

/**
 * 当前是否处于「平台托管密钥」模式：渠道由管理员在后台维护，
 * 普通用户只能选模型，看不到渠道地址、密钥与自定义脚本。
 */
export function useManagedMode() {
    return useConfigStore((state) => state.config.channels.some((channel) => channel.managedKey));
}

/** Normalize a mixed list of raw model names or model objects into deduped ChannelModel entries. */
export function normalizeChannelModels(models: Array<string | ChannelModel> | undefined): ChannelModel[] {
    const seen = new Set<string>();
    const result: ChannelModel[] = [];
    for (const item of models || []) {
        const name = (typeof item === "string" ? item : item?.name || "").trim();
        if (!name || seen.has(name)) continue;
        seen.add(name);
        const capabilities = typeof item === "string" ? [guessCapability(name)] : item.capabilities?.length ? item.capabilities : [guessCapability(name)];
        result.push({ name, capabilities });
    }
    return result;
}

const GEMINI_MODEL_NAME_PATTERN = /(^|[/:._-])gemini(?:$|[/:._-])/i;
const OPENAI_MODEL_NAME_PATTERN = /(^|[/:._-])(?:openai|gpt|dall[-_]?e|dalle|grok|o[1-9])(?:$|[/:._-])/i;
const MINIMAX_MODEL_NAME_PATTERN = /(^|[/:._-])minimax(?:$|[/:._-])/i;
const SD_MODEL_NAME_PATTERN = /(^|[/:._-])(?:sd-2|seedance)(?:$|[/:._-])/i;
const MIDJOURNEY_MODEL_NAME_PATTERN = /midjourney|(^|[/:._-])mj(?:$|[/:._-])/i;
const GROK_IMAGE_MODEL_NAME_PATTERN = /(^|[/:._-])grok[-_]?imagine[-_]?image(?:$|[/:._-])/i;

export function inferModelApiFormat(modelName: string): ApiCallFormat | undefined {
    const value = modelName.trim();
    if (!value) return undefined;
    if (GEMINI_MODEL_NAME_PATTERN.test(value)) return "gemini";
    if (MINIMAX_MODEL_NAME_PATTERN.test(value)) return "minimax";
    if (SD_MODEL_NAME_PATTERN.test(value)) return "sd";
    if (MIDJOURNEY_MODEL_NAME_PATTERN.test(value)) return "midjourney";
    if (GROK_IMAGE_MODEL_NAME_PATTERN.test(value)) return "grok";
    if (OPENAI_MODEL_NAME_PATTERN.test(value)) return "openai";
    return undefined;
}

export function inferChannelApiFormat(models: Array<string | ChannelModel> | undefined): ApiCallFormat | undefined {
    const formats = new Set<ApiCallFormat>();
    for (const item of models || []) {
        const format = inferModelApiFormat(typeof item === "string" ? item : item?.name || "");
        if (format) formats.add(format);
    }
    return formats.size === 1 ? formats.values().next().value : undefined;
}

export function incompatibleModelNames(models: ChannelModel[], apiFormat: ApiCallFormat) {
    return models.filter((model) => {
        const inferred = inferModelApiFormat(model.name);
        if (!inferred || inferred === apiFormat) return false;
        // Midjourney 各协议的模型名相同（midjourney / mj_*），不能按名字判不兼容。
        if ((apiFormat === "midjourney_ii" || apiFormat === "midjourney_native") && inferred === "midjourney") return false;
        return true;
    }).map((model) => model.name);
}

function normalizeImageResponseFormat(value: unknown): ImageResponseFormat {
    return value === "b64_json" || value === "url" ? value : "";
}

function normalizeReferenceImageRequestFormat(value: unknown): ReferenceImageRequestFormat {
    // 历史值 "json" 等同于现在的 url 模式。
    return value === "form-data" ? "form-data" : "url";
}

export function createModelChannel(channel?: Partial<ModelChannel>): ModelChannel {
    const models = normalizeChannelModels(channel?.models);
    const hasMode = Boolean(channel && Object.prototype.hasOwnProperty.call(channel, "apiFormatMode"));
    const apiFormatMode: ApiFormatMode = channel?.apiFormatMode === "manual" || (!hasMode && Boolean(channel?.id)) ? "manual" : "auto";
    const configuredFormat = normalizeApiFormat(channel?.apiFormat);
    const hasExplicitFormat = typeof channel?.apiFormat === "string" && channel.apiFormat.trim() !== "";
    // 渠道已显式配置协议（后台托管渠道始终显式，服务端路由也按同一值执行）时，即使选择「自动」也不能
    // 再按模型名覆盖协议：否则 OpenAI 兼容的 grok-imagine-* 会被前端切成 grok 而服务端仍按 openai 转发。
    // 只有完全缺少协议字段的历史配置才回落到模型名推断；Midjourney II / 原生 / Grok 始终手动指定。
    const keepConfiguredFormat =
        hasExplicitFormat || channel?.managedKey === true || apiFormatMode === "manual" || configuredFormat === "midjourney_ii" || configuredFormat === "midjourney_native" || configuredFormat === "grok";
    const apiFormat = keepConfiguredFormat ? configuredFormat : inferChannelApiFormat(models) || configuredFormat;
    return {
        id: channel?.id?.trim() || nanoid(),
        name: channel?.name?.trim() || i18n.t("config.channels.newName"),
        baseUrl: channel?.baseUrl?.trim() || defaultBaseUrlForApiFormat(apiFormat),
        apiKey: channel?.apiKey || "",
        apiFormat,
        apiFormatMode,
        imageResponseFormat: normalizeImageResponseFormat(channel?.imageResponseFormat),
        referenceImageRequestFormat: apiFormat === "sd" ? "url" : normalizeReferenceImageRequestFormat(channel?.referenceImageRequestFormat),
        supportsWorkflowId: channel?.supportsWorkflowId === true,
        // 保留服务端下发的托管标记，否则 normalize 会把密钥托管模式丢掉，
        // 导致代理请求不带 channelId、拿不到真实密钥。
        managedKey: channel?.managedKey === true,
        models,
    };
}

export function upsertChannelCredentials(
    config: AiConfig,
    input: { baseUrl?: string | null; apiKey?: string | null },
): ChannelCredentialsImportResult & { config: AiConfig } {
    const rawBaseUrl = input.baseUrl?.trim() || "";
    if (!rawBaseUrl) return { status: "missing-base-url", config };
    if (!isHttpBaseUrl(rawBaseUrl)) return { status: "invalid-base-url", config };

    const baseUrl = normalizeImportedBaseUrl(rawBaseUrl);
    const apiKey = input.apiKey?.trim() || "";
    const matchingIndex = config.channels.findIndex((channel) => normalizedBaseUrlKey(channel.baseUrl) === normalizedBaseUrlKey(baseUrl));

    if (matchingIndex >= 0) {
        const existing = config.channels[matchingIndex];
        if (existing.baseUrl === baseUrl && (!apiKey || existing.apiKey === apiKey)) {
            return { status: "updated", channelName: existing.name, config };
        }
        const updated = { ...existing, baseUrl, ...(apiKey ? { apiKey } : {}) };
        const channels = config.channels.map((channel, index) => (index === matchingIndex ? updated : channel));
        return { status: "updated", channelName: existing.name, config: { ...config, channels } };
    }

    const channel = createModelChannel({
        name: importedChannelName(baseUrl),
        baseUrl,
        apiKey,
        apiFormat: "openai",
        models: [],
    });
    return { status: "created", channelName: channel.name, config: { ...config, channels: [...config.channels, channel] } };
}

function isHttpBaseUrl(baseUrl: string) {
    try {
        const url = new URL(baseUrl);
        return (url.protocol === "http:" || url.protocol === "https:") && Boolean(url.hostname);
    } catch {
        return false;
    }
}

function normalizedBaseUrlKey(baseUrl: string) {
    try {
        return stripTrailingApiVersion(normalizeImportedBaseUrl(baseUrl));
    } catch {
        return stripTrailingApiVersion(baseUrl.trim().replace(/\/+$/, ""));
    }
}

function normalizeImportedBaseUrl(baseUrl: string) {
    const url = new URL(baseUrl.trim());
    url.hash = "";
    return url.toString().replace(/\/+$/, "");
}

function stripTrailingApiVersion(baseUrl: string) {
    return baseUrl.replace(/\/v1$/i, "");
}

function importedChannelName(baseUrl: string) {
    const hostname = new URL(baseUrl).hostname;
    return hostname.replace(/^(?:www|api)\./i, "") || i18n.t("config.channels.newName");
}

export function encodeChannelModel(channelId: string, model: string) {
    return `${channelId}${CHANNEL_MODEL_SEPARATOR}${model.trim()}`;
}

export function isChannelModelValue(value: string) {
    return value.includes(CHANNEL_MODEL_SEPARATOR);
}

export function decodeChannelModel(value: string) {
    const index = value.indexOf(CHANNEL_MODEL_SEPARATOR);
    if (index < 0) return null;
    return { channelId: value.slice(0, index), model: value.slice(index + CHANNEL_MODEL_SEPARATOR.length) };
}

export function modelOptionName(value: string) {
    return decodeChannelModel(value)?.model || value;
}

export function modelOptionLabel(config: AiConfig, value: string) {
    const decoded = decodeChannelModel(value);
    if (!decoded) return value;
    // 渠道名属于运营侧信息：普通用户只该看到模型本身，管理员才需要用它区分同名模型。
    if (useUserStore.getState().user?.role !== "admin") return decoded.model;
    const channel = config.channels.find((item) => item.id === decoded.channelId);
    return channel ? `${decoded.model}（${channel.name}）` : decoded.model;
}

export function modelOptionsFromChannels(channels: ModelChannel[]) {
    return uniqueModelOptions(channels.flatMap((channel) => channel.models.map((model) => encodeChannelModel(channel.id, model.name))));
}

export function normalizeModelOptionValue(value: string | undefined, channels: ModelChannel[]) {
    const model = (value || "").trim();
    if (!model) return "";
    const decoded = decodeChannelModel(model);
    if (decoded) {
        const channel = channels.find((item) => item.id === decoded.channelId);
        return channel && channel.models.some((item) => item.name === decoded.model) ? model : "";
    }
    const channel = channels.find((item) => item.models.some((entry) => entry.name === model)) || channels[0];
    return channel && channel.models.some((item) => item.name === model) ? encodeChannelModel(channel.id, model) : model;
}

export function resolveModelChannel(config: AiConfig, value: string) {
    const decoded = decodeChannelModel(value);
    const model = decoded?.model || value;
    const matched = decoded ? config.channels.find((channel) => channel.id === decoded.channelId) : config.channels.find((channel) => channel.models.some((item) => item.name === model));
    return matched || config.channels[0] || createModelChannel({ id: "default", name: i18n.t("config.channels.defaultName"), baseUrl: config.baseUrl, apiKey: config.apiKey, apiFormat: config.apiFormat, models: config.models.map(modelOptionName).map((name) => ({ name, capabilities: [guessCapability(name)] })) });
}

export function assertModelAvailable(config: AiConfig, value: string) {
    const decoded = decodeChannelModel(value);
    const model = modelOptionName(value);
    const channel = decoded ? config.channels.find((item) => item.id === decoded.channelId) : config.channels.find((item) => item.models.some((entry) => entry.name === model));
    if (!channel?.models.some((entry) => entry.name === model)) throw new Error("所选模型或渠道已不可用，请重新选择模型");
}

export function resolveModelRequestConfig(config: AiConfig, value: string) {
    const channel = resolveModelChannel(config, value);
    return {
        ...config,
        model: modelOptionName(value || config.model),
        baseUrl: channel.baseUrl,
        apiKey: channel.apiKey,
        apiFormat: channel.apiFormat,
        imageResponseFormat: channel.imageResponseFormat,
        referenceImageRequestFormat: channel.referenceImageRequestFormat,
        supportsWorkflowId: channel.supportsWorkflowId,
        // 供代理层定位渠道：托管密钥时浏览器只有占位符，真实密钥由服务端按此 ID 取。
        channelId: channel.id,
        managedKey: Boolean(channel.managedKey),
    };
}

/** 从已解析的请求配置里取代理要用的密钥标识；用户自填密钥时不带托管密钥。 */
export function proxyChannelId(config: { managedKey?: boolean; channelId?: string }) {
    return config.managedKey ? config.channelId : undefined;
}

function normalizeConfig(config: AiConfig) {
    const channels = normalizeChannels(config);
    const normalized: AiConfig = {
        ...config,
        channels,
        videoWorkflowId: config.videoWorkflowId || defaultConfig.videoWorkflowId,
        mjSpeed: config.mjSpeed === "fast" ? "fast" : "relax",
        models: modelOptionsFromChannels(channels),
        baseUrl: channels[0]?.baseUrl || config.baseUrl,
        apiKey: channels[0]?.apiKey || config.apiKey,
        apiFormat: channels[0]?.apiFormat || config.apiFormat,
        imageResponseFormat: normalizeImageResponseFormat(channels[0]?.imageResponseFormat),
        referenceImageRequestFormat: normalizeReferenceImageRequestFormat(channels[0]?.referenceImageRequestFormat),
    };
    return {
        ...normalized,
        imageModel: normalizeDefaultModel(config.imageModel, selectableModelsByCapability(normalized, "image")),
        videoModel: normalizeDefaultModel(config.videoModel, selectableModelsByCapability(normalized, "video")),
        textModel: normalizeDefaultModel(config.textModel, selectableModelsByCapability(normalized, "text")),
        audioModel: normalizeDefaultModel(config.audioModel, selectableModelsByCapability(normalized, "audio")),
        fileModel: normalizeDefaultModel(config.fileModel, selectableModelsByCapability(normalized, "file")),
    };
}

function normalizeChannels(config: AiConfig) {
    const persistedChannels = Array.isArray(config.channels) ? config.channels : [];
    const channels = persistedChannels.map((channel, index) =>
        createModelChannel({
            ...channel,
            id: channel.id || (index === 0 ? "default" : `channel-${index + 1}`),
            name: channel.name || (index === 0 ? i18n.t("config.channels.defaultName") : i18n.t("config.channels.indexedName", { index: index + 1 })),
            models: normalizeChannelModels(channel.models),
        }),
    );
    if (!channels.length) {
        channels.push(
            createModelChannel({
                id: "default",
                name: i18n.t("config.channels.defaultName"),
                baseUrl: config.baseUrl || defaultConfig.baseUrl,
                apiKey: config.apiKey || "",
                apiFormat: config.apiFormat || defaultConfig.apiFormat,
                models: normalizeChannelModels([config.model, config.imageModel, config.videoModel, config.textModel, config.audioModel, config.fileModel].map(modelOptionName)),
            }),
        );
    }
    return channels;
}

export function defaultBaseUrlForApiFormat(apiFormat: ApiCallFormat) {
    if (apiFormat === "gemini") return GEMINI_BASE_URL;
    if (apiFormat === "minimax") return MINIMAX_BASE_URL;
    if (apiFormat === "sd") return SD_BASE_URL;
    if (apiFormat === "midjourney") return MIDJOURNEY_BASE_URL;
    if (apiFormat === "midjourney_ii") return MIDJOURNEY_II_BASE_URL;
    if (apiFormat === "midjourney_native") return MIDJOURNEY_NATIVE_BASE_URL;
    if (apiFormat === "grok") return GROK_BASE_URL;
    return OPENAI_BASE_URL;
}

function normalizeApiFormat(apiFormat: unknown): ApiCallFormat {
    return apiFormat === "gemini" || apiFormat === "minimax" || apiFormat === "sd" || apiFormat === "midjourney" || apiFormat === "midjourney_ii" || apiFormat === "midjourney_native" || apiFormat === "grok" ? apiFormat : "openai";
}

function uniqueModelOptions(models: string[]) {
    return Array.from(new Set((models || []).map((model) => model.trim()).filter(Boolean)));
}

function normalizeDefaultModel(value: string, options: string[]) {
    return value || options[0] || "";
}

/**
 * 托管密钥占位符，必须与 Go 侧 service.ManagedKeyPlaceholder 保持一致。
 * 脚本里照常写 Authorization: Bearer ${apiKey}，浏览器只会把占位符发出去，
 * Go 代理在转发前替换成数据库里的真实密钥。
 */
export const MANAGED_KEY_PLACEHOLDER = "__CANVAS_MANAGED_KEY__";

// 当前请求用的是哪个用户模型：用于代理层按用户模型定价（按次/按秒）。
let activeUserModelId = "";

export function setActiveUserModelId(userModelId: string) {
    activeUserModelId = userModelId;
}

// 代理计费用的用户模型 ID：显式字段优先，否则从 `um:` 模型值推导；两者都没有时留给全局 activeUserModelId。
export function proxyUserModelId(config: Pick<AiConfig, "model" | "userModelId">): string | undefined {
    if (config.userModelId !== undefined) return config.userModelId;
    return isUserModelValue(config.model) ? userModelIdOf(config.model) : undefined;
}

export function buildAiProxyUrl(targetUrl: string, channelId?: string, userModelId?: string) {
    const umValue = userModelId ?? activeUserModelId;
    const um = umValue ? `um=${encodeURIComponent(umValue)}` : "";
    /*
     * 托管密钥必须走本站 /api/ai-proxy 由 Go 注入真实密钥。
     * 此时忽略本地转发代理：那条路径会把请求直连上游，
     * 而浏览器手里只有占位符，密钥注入就不会发生。
     */
    if (channelId) {
        return `/api/ai-proxy?url=${encodeURIComponent(targetUrl)}&credential=${encodeURIComponent(channelId)}${um ? `&${um}` : ""}`;
    }
    return `/api/ai-proxy?url=${encodeURIComponent(targetUrl)}${um ? `?${um}` : ""}`;
}

export function buildApiUrl(baseUrl: string, path: string) {
    const normalizedBaseUrl = baseUrl.trim().replace(/\/+$/, "");
    const lowerBaseUrl = normalizedBaseUrl.toLowerCase();
    const apiBaseUrl = lowerBaseUrl.endsWith("/v1") ? normalizedBaseUrl : `${normalizedBaseUrl}/v1`;
    return `${apiBaseUrl}${path}`;
}

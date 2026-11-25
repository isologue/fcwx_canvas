import { Pool } from "pg";

type SharedConfigRecord = {
    config: Record<string, unknown>;
    webdav: Record<string, unknown>;
};

/*
 * 新用户的偏好默认值。
 *
 * 这里只放「生成偏好」，渠道相关的字段（baseUrl / apiKey / channels / models 等）
 * 一律留空——它们的权威来源是 Go 的 channels 表，读取时会由 withManagedChannels 回填。
 * 默认用哪个模型也由管理员在全局配置里指定，新用户继承那份设置。
 */
const defaultConfig = {
    channelMode: "shared",
    baseUrl: "",
    apiKey: "",
    apiFormat: "openai",
    imageResponseFormat: "url",
    referenceImageRequestFormat: "json",
    channels: [] as unknown[],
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
    vquality: "720",
    videoGenerateAudio: "true",
    videoWatermark: "false",
    videoMode: "reference",
    nodeRegenerateBehavior: "overwrite",
    autoFocusOnSelect: false,
    systemPrompt: "",
    models: [] as string[],
    imageModels: [] as string[],
    videoModels: [] as string[],
    textModels: [] as string[],
    audioModels: [] as string[],
    quality: "auto",
    resolution: "1K",
    size: "auto",
    count: "1",
    canvasImageCount: "3",
};

/**
 * 落库白名单：只保存生成偏好与模型选择。
 *
 * 渠道、密钥、模型清单的权威都在 Go 的 channels 表，再往配置里存一份只会
 * 造成两份数据打架。新用户继承管理员默认值时也用同一份白名单。
 */
export const PREFERENCE_KEYS = new Set([
    "audioFormat",
    "audioInstructions",
    "audioModel",
    "audioSpeed",
    "audioVoice",
    "autoFocusOnSelect",
    "background",
    "canvasImageCount",
    "count",
    "fileModel",
    "imageModel",
    "model",
    "nodeRegenerateBehavior",
    "quality",
    "reasoningEffort",
    "resolution",
    "size",
    "systemPrompt",
    "textModel",
    "videoGenerateAudio",
    "videoMode",
    "videoModel",
    "videoSeconds",
    "videoWatermark",
    "videoWorkflowId",
    "vquality",
]);

export function pickPreferences(config: Record<string, unknown>) {
    const picked: Record<string, unknown> = {};
    for (const key of Object.keys(config)) {
        if (PREFERENCE_KEYS.has(key)) picked[key] = config[key];
    }
    return picked;
}

const defaultWebdavConfig = {
    enabled: false,
    uploadGeneratedResources: false,
    storageMode: "local+webdav",
    proxyMode: "direct",
    url: "",
    username: "",
    password: "",
    directory: "images",
    publicUrlPrefix: "",
    lastSyncedAt: "",
};

function mergeStoredConfig(configJson?: Record<string, unknown>) {
    const stored = configJson || {};
    const config = { ...defaultConfig, ...stored };
    // Configurations created before the separate resolution field used 1:1 as the default.
    // Keep an explicitly selected 1:1 after the new field has been persisted.
    if (!Object.prototype.hasOwnProperty.call(stored, "resolution") && stored.size === "1:1") config.size = defaultConfig.size;
    return config;
}

declare global {
    // eslint-disable-next-line no-var
    var __infiniteCanvasPgPool: Pool | undefined;
}

function databaseUrl() {
    return process.env.DATABASE_URL || process.env.DATABASE_DSN || "";
}

function pool() {
    const connectionString = databaseUrl().trim();
    if (!connectionString) throw new Error("未配置 DATABASE_URL");
    if (!global.__infiniteCanvasPgPool) {
        global.__infiniteCanvasPgPool = new Pool({
            connectionString,
            ssl: connectionString.includes("sslmode=require") ? { rejectUnauthorized: false } : undefined,
        });
    }
    return global.__infiniteCanvasPgPool;
}

let initialized = false;

async function ensureSchema() {
    if (initialized) return;
    const db = pool();
    await db.query(`
        CREATE TABLE IF NOT EXISTS shared_configs (
            config_key TEXT PRIMARY KEY,
            config_json JSONB NOT NULL,
            webdav_json JSONB NOT NULL,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);
    await db.query(
        `
        INSERT INTO shared_configs (config_key, config_json, webdav_json)
        VALUES ('global', $1::jsonb, $2::jsonb)
        ON CONFLICT (config_key) DO NOTHING
        `,
        [JSON.stringify(defaultConfig), JSON.stringify(defaultWebdavConfig)],
    );
    initialized = true;
}

export async function readSharedConfig(): Promise<SharedConfigRecord> {
    await ensureSchema();
    const db = pool();
    const result = await db.query<{ config_json: Record<string, unknown>; webdav_json: Record<string, unknown> }>("SELECT config_json, webdav_json FROM shared_configs WHERE config_key = 'global' LIMIT 1");
    const row = result.rows[0];
    return {
        config: mergeStoredConfig(row?.config_json),
        webdav: { ...defaultWebdavConfig, ...(row?.webdav_json || {}) },
    };
}

export async function writeSharedConfig(record: SharedConfigRecord) {
    await ensureSchema();
    const db = pool();
    const current = await readSharedConfig();
    const webdav = mergeWebdavPassword(current.webdav, record.webdav);
    await db.query(
        `
        UPDATE shared_configs
        SET config_json = $1::jsonb,
            webdav_json = $2::jsonb,
            updated_at = NOW()
        WHERE config_key = 'global'
        `,
        [JSON.stringify(record.config), JSON.stringify(webdav)],
    );
    return readSharedConfig();
}

// ---- 每用户配置（方案 B）----
// 全局配置是渠道 URL/key 的唯一权威来源；普通用户各存一份自己的配置，
// 但渠道的 baseUrl/apiKey 始终被服务端用全局值回填，普通用户改不了（只能走超管配的中转）。


async function ensureUserConfigSchema() {
    const db = pool();
    await db.query(`
        CREATE TABLE IF NOT EXISTS user_configs (
            user_id TEXT PRIMARY KEY,
            config_json JSONB NOT NULL,
            webdav_json JSONB NOT NULL DEFAULT '{}'::jsonb,
            updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        )
    `);
    await db.query(`ALTER TABLE user_configs ADD COLUMN IF NOT EXISTS webdav_json JSONB NOT NULL DEFAULT '{}'::jsonb`);
}

/**
 * 未登录访客的配置：只给出厂默认偏好。
 *
 * 不读全局配置——那里面还有管理员个人的 systemPrompt、分辨率等设置，
 * 不该在未登录状态下暴露出去。
 */
export function guestConfig(): Record<string, unknown> {
    return {
        ...defaultConfig,
        channels: [],
        baseUrl: "",
        apiKey: "",
        models: [],
        imageModels: [],
        videoModels: [],
        textModels: [],
        audioModels: [],
    };
}

// 普通用户首次进来的空白配置：渠道与密钥一律为空，由服务端的托管渠道回填。
// 只继承「默认模型」——那是全站层面的选择，在渠道管理页维护；
// 其余偏好（分辨率、音色等）属于个人设置，一律用代码默认值，不继承管理员的个人偏好。
const DEFAULT_MODEL_KEYS = ["model", "imageModel", "videoModel", "textModel", "audioModel", "fileModel"];

async function emptyUserConfig(): Promise<Record<string, unknown>> {
    const defaults = await readGlobalDefaultModels();
    return {
        ...defaultConfig,
        ...defaults,
        channels: [],
        baseUrl: "",
        apiKey: "",
        models: [],
        imageModels: [],
        videoModels: [],
        textModels: [],
        audioModels: [],
    };
}

/**
 * 读取管理员配置的默认模型。
 *
 * 只取 *Model 这几个键：其余偏好是管理员个人设置，不该外溢；
 * 全局配置里可能还残留早期的渠道数据，同样不能流到普通用户身上。
 */
async function readGlobalDefaultModels(): Promise<Record<string, unknown>> {
    const result = await pool().query<{ config_json: Record<string, unknown> | null }>(
        "SELECT config_json FROM shared_configs WHERE config_key = $1 LIMIT 1",
        ["global"],
    );
    const config = result.rows[0]?.config_json;
    if (!config || typeof config !== "object") return {};
    const models: Record<string, unknown> = {};
    for (const key of DEFAULT_MODEL_KEYS) {
        const value = config[key];
        if (typeof value === "string" && value.trim()) models[key] = value;
    }
    return models;
}

export async function readUserConfig(userId: string): Promise<SharedConfigRecord> {
    await ensureSchema();
    await ensureUserConfigSchema();
    const db = pool();
    // 普通用户完全读自己那份（config + webdav），不碰全局，看不到 admin 的任何配置。
    const userRow = await db.query<{ config_json: Record<string, unknown>; webdav_json: Record<string, unknown> }>(
        "SELECT config_json, webdav_json FROM user_configs WHERE user_id = $1 LIMIT 1",
        [userId],
    );
    const row = userRow.rows[0];
    // 存过就用自己的；没存过则继承管理员的默认偏好（只含偏好，不含渠道与密钥）。
    const base = row?.config_json ? mergeStoredConfig(row.config_json) : await emptyUserConfig();
    return {
        config: base,
        webdav: { ...defaultWebdavConfig, ...(row?.webdav_json || {}) },
    };
}

export async function writeUserConfig(userId: string, config: Record<string, unknown>) {
    await ensureSchema();
    await ensureUserConfigSchema();
    const db = pool();
    // 渠道由服务端托管，用户配置里只保留偏好与模型选择。WebDAV 仅由超级管理员维护。
    const safeConfig = config;
    const safeWebdav = defaultWebdavConfig;
    await db.query(
        `
        INSERT INTO user_configs (user_id, config_json, webdav_json, updated_at)
        VALUES ($1, $2::jsonb, $3::jsonb, NOW())
        ON CONFLICT (user_id) DO UPDATE SET config_json = EXCLUDED.config_json, webdav_json = EXCLUDED.webdav_json, updated_at = NOW()
        `,
        [userId, JSON.stringify(safeConfig), JSON.stringify(safeWebdav)],
    );
    return { config: safeConfig, webdav: safeWebdav };
}

function mergeWebdavPassword(current: Record<string, unknown>, next: Record<string, unknown>) {
    const password = typeof next.password === "string" ? next.password : "";
    return { ...defaultWebdavConfig, ...current, ...next, password: password || (typeof current.password === "string" ? current.password : "") };
}

export function redactWebdavConfig(config: Record<string, unknown>) {
    const password = typeof config.password === "string" ? config.password : "";
    return { ...config, password: "", passwordConfigured: Boolean(password) };
}

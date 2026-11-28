import { createDecipheriv, createHash } from "crypto";

import { getPgPool } from "@/lib/server/postgres";

/**
 * 把数据库里的渠道密钥换成本地占位符。
 *
 * AI 请求改由 Go 后端代理后，浏览器不再需要真实密钥：前端脚本里照常写
 * `Authorization: Bearer ${apiKey}`，发出去的是占位符，Go 在转发到上游前
 * 用 channel_credentials 表里解密出来的真实密钥替换。
 */
export const MANAGED_KEY_PLACEHOLDER = "__CANVAS_MANAGED_KEY__";

/**
 * 渠道 → 密钥（接入点）→ 模型。
 *
 * 前端仍然只认「渠道 + 模型」这一层：一个渠道共享 Base URL，下面每把密钥
 * 有各自的协议和模型，这里把每把密钥展开成一条前端渠道配置（id 用密钥 ID，
 * 代理请求带 `credential=` 定位密钥）。
 */
type ChannelRow = {
    id: string;
    channel_name: string;
    credential_name: string;
    base_url: string;
    api_format: string;
    api_format_mode: string;
    image_response_format: string;
    reference_image_request_format: string;
    models_json: Array<{ name: string; capabilities: string[] }> | null;
};

/**
 * 读取管理员在 Go 后端维护的渠道密钥清单，密钥一律替换为占位符。
 * Go 后端尚未初始化（表不存在或为空）时返回 null，调用方回落到旧配置。
 */
export async function readManagedChannels() {
    try {
        const result = await getPgPool().query<ChannelRow>(`
            SELECT cr.id, c.name AS channel_name, cr.name AS credential_name, c.base_url,
                   cr.api_format, cr.api_format_mode,
                   cr.image_response_format, cr.reference_image_request_format,
                   COALESCE(
                       (SELECT json_agg(json_build_object('name', m.model_name, 'capabilities', m.capabilities)
                                        ORDER BY m.sort_order, m.model_name)
                        FROM channel_models m
                        WHERE m.credential_id = cr.id AND m.enabled = TRUE),
                       '[]'::json
                   ) AS models_json
            FROM channel_credentials cr
            JOIN channels c ON c.id = cr.channel_id
            WHERE c.enabled = TRUE AND cr.enabled = TRUE
            ORDER BY c.sort_order ASC, cr.sort_order ASC, cr.created_at ASC
        `);
        if (!result.rows.length) return null;

        return result.rows.map((row) => {
            // 一个渠道多把密钥时，把密钥名带上，方便用户区分;只有一把时不啰嗦。
            const name = row.credential_name && row.credential_name !== "默认密钥" ? `${row.channel_name} · ${row.credential_name}` : row.channel_name;
            return {
                id: row.id,
                name,
                baseUrl: row.base_url,
                // 密钥由 Go 代理注入，浏览器只拿到占位符。
                apiKey: MANAGED_KEY_PLACEHOLDER,
                managedKey: true,
                apiFormat: row.api_format,
                apiFormatMode: row.api_format_mode,
                // MiniMax 走工作流（文生视频/首尾帧/多参考…），其余格式没有这个概念。
                supportsWorkflowId: row.api_format === "minimax",
                imageResponseFormat: row.image_response_format,
                referenceImageRequestFormat: row.reference_image_request_format,
                models: (row.models_json || []).map((item) => ({ name: item.name, capabilities: Array.isArray(item.capabilities) ? item.capabilities : [] })),
            };
        });
    } catch {
        // 表还没建好（首次启动 Go 之前）属于正常情况，交给调用方回落。
        return null;
    }
}

/** 读取允许的模型能力，用于前端把模型归类到语言/生图/视频等入口。 */
export async function readManagedModels() {
    try {
        const result = await getPgPool().query<{
            id: string;
            credential_id: string;
            model_name: string;
            display_name: string;
            capabilities: string[];
            credit_cost: string;
            enabled: boolean;
            sort_order: number;
        }>(`
            SELECT m.id, m.credential_id, m.model_name, m.display_name, m.capabilities,
                   m.credit_cost, m.enabled, m.sort_order
            FROM channel_models m
            JOIN channel_credentials cr ON cr.id = m.credential_id
            JOIN channels c ON c.id = cr.channel_id
            WHERE m.enabled = TRUE AND cr.enabled = TRUE AND c.enabled = TRUE
            ORDER BY c.sort_order ASC, cr.sort_order ASC, m.sort_order ASC, m.model_name ASC
        `);
        return result.rows.map((row) => ({
            id: row.id,
            credentialId: row.credential_id,
            modelName: row.model_name,
            displayName: row.display_name || row.model_name,
            capabilities: Array.isArray(row.capabilities) ? row.capabilities : [],
            creditCost: Number(row.credit_cost) || 0,
            enabled: row.enabled,
            sortOrder: row.sort_order,
        }));
    } catch {
        return [];
    }
}

/**
 * 按密钥 ID 取出并解密真实密钥。
 *
 * 加密格式与 Go 侧 internal/crypto 完全一致：
 * SHA-256(ENCRYPTION_KEY) 作为 32 字节 AES 密钥，AES-256-GCM，
 * 密文为 base64(nonce || ciphertext+tag)。
 */
export async function resolveManagedChannelKey(credentialId: string): Promise<string | null> {
    if (!credentialId.trim()) return null;
    try {
        const result = await getPgPool().query<{ api_key_cipher: string }>(
            `SELECT cr.api_key_cipher
             FROM channel_credentials cr
             JOIN channels c ON c.id = cr.channel_id
             WHERE cr.id = $1 AND cr.enabled = TRUE AND c.enabled = TRUE
             LIMIT 1`,
            [credentialId],
        );
        const cipherText = result.rows[0]?.api_key_cipher || "";
        if (!cipherText) return null;
        return decryptManagedKey(cipherText);
    } catch {
        return null;
    }
}

function encryptionSecret() {
    return process.env.ENCRYPTION_KEY?.trim() || "infinite-canvas-local-encryption-key";
}

function decryptManagedKey(encoded: string): string | null {
    try {
        const key = createHash("sha256").update(encryptionSecret()).digest();
        const raw = Buffer.from(encoded, "base64");
        // GCM 标准 nonce 长度为 12 字节。
        const nonce = raw.subarray(0, 12);
        const payload = raw.subarray(12);
        const tag = payload.subarray(payload.length - 16);
        const ciphertext = payload.subarray(0, payload.length - 16);
        const decipher = createDecipheriv("aes-256-gcm", key, nonce);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(ciphertext), decipher.final()]).toString("utf8");
    } catch {
        return null;
    }
}

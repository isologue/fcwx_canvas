import { NextRequest } from "next/server";

import { readSessionUser } from "@/lib/server/auth";
import { readManagedChannels } from "@/lib/server/managed-channels";
import { pickPreferences, readSharedConfig, redactWebdavConfig, writeSharedConfig } from "@/lib/server/shared-config-db";

/*
 * 全站默认配置（仅管理员）。
 *
 * 这里写的是「新用户和访客拿到的默认值」，与管理员自己的个人偏好分开：
 * 管理员在工作台里改模型/比例只影响自己，不会波及全站。
 */
async function requireAdmin() {
    const user = await readSessionUser();
    if (!user || user.role !== "admin") return null;
    return user;
}

export async function GET() {
    if (!(await requireAdmin())) return Response.json({ code: 403, msg: "需要管理员权限" }, { status: 403 });
    try {
        const shared = await readSharedConfig();
        const config = await normalizeModelDefaults(pickPreferences(shared.config));
        return Response.json({
            code: 0,
            data: { config, webdav: redactWebdavConfig(shared.webdav) },
        });
    } catch (error) {
        return Response.json({ code: 500, msg: error instanceof Error ? error.message : "读取默认配置失败" }, { status: 500 });
    }
}

export async function PUT(request: NextRequest) {
    if (!(await requireAdmin())) return Response.json({ code: 403, msg: "需要管理员权限" }, { status: 403 });
    try {
        const body = (await request.json()) as { config?: Record<string, unknown>; webdav?: Record<string, unknown> };
        if (!body?.config) return Response.json({ code: 400, msg: "配置数据不完整" }, { status: 400 });
        const normalized = await normalizeModelDefaults(pickPreferences(body.config));
        const saved = await writeSharedConfig({ config: normalized, webdav: body.webdav || {} });
        return Response.json({
            code: 0,
            msg: "默认配置已保存",
            data: { config: await normalizeModelDefaults(pickPreferences(saved.config)), webdav: redactWebdavConfig(saved.webdav) },
        });
    } catch (error) {
        return Response.json({ code: 500, msg: error instanceof Error ? error.message : "保存默认配置失败" }, { status: 500 });
    }
}

// 每个能力对应配置里的默认模型字段。
const MODEL_FIELDS = {
    imageModel: "image",
    videoModel: "video",
    textModel: "text",
    audioModel: "audio",
    fileModel: "file",
} as const;

/**
 * 把默认模型校正成当前托管渠道里真实存在的模型。
 *
 * 渠道结构改过（多密钥、模型迁移）之后，shared_config 里可能还留着旧渠道 ID，
 * 这种值在模型选择器里不存在，看起来就像「默认不对了」。这里统一按能力
 * 重新挑一个可用的默认值，读和写都走一遍，避免脏值继续落库。
 */
async function normalizeModelDefaults(config: Record<string, unknown>) {
    const managed = await readManagedChannels();
    if (!managed?.length) return config;
    const valid = new Set(managed.flatMap((channel) => channel.models.map((model) => `${channel.id}::${model.name}`)));
    const next = { ...config };
    for (const [field, capability] of Object.entries(MODEL_FIELDS)) {
        const value = typeof next[field] === "string" ? (next[field] as string) : "";
        // 留空表示「不设置默认」，不要自动补；只有失效的值才重新挑。
        if (!value) continue;
        if (valid.has(value)) continue;
        const hit = managed
            .flatMap((channel) => channel.models.map((model) => ({ channel, model })))
            .find(({ model }) => model.capabilities.includes(capability));
        next[field] = hit ? `${hit.channel.id}::${hit.model.name}` : "";
    }
    return next;
}
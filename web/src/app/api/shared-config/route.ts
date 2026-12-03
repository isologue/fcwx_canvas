import { NextRequest } from "next/server";

import { readSessionUser } from "@/lib/server/auth";
import { readManagedChannels } from "@/lib/server/managed-channels";
import { guestConfig, pickPreferences, readSharedConfig, readUserConfig, redactWebdavConfig, writeSharedConfig, writeUserConfig } from "@/lib/server/shared-config-db";

/*
 * 偏好配置。
 *
 * 语义：所有登录用户（含管理员）读写「自己那份」偏好，没存过时继承管理员在
 * 「默认配置」里设的全站默认值；访客用出厂默认 + 全站默认。
 * 全站默认本身只由 /api/admin/defaults 维护，避免管理员随手改参数就影响所有人。
 */
export async function GET() {
    try {
        const user = await readSessionUser();
        const isAdmin = user?.role === "admin";
        const mine = user ? await readUserConfig(user.id) : { config: await guestConfig(), webdav: {} };

        /*
         * 渠道统一由 Go 后端的 channels 表托管：真实 apiKey 换成占位符，
         * 调用上游时由服务端按 channelId 注入密钥。
         */
        const managedChannels = user ? await readManagedChannels() : null;
        const config = managedChannels ? withManagedChannels(mine.config, managedChannels) : mine.config;

        // WebDAV 是管理员的全站设置，只有管理员能看到（普通用户上传仍由服务端代传）。
        const globalWebdav = isAdmin ? (await readSharedConfig()).webdav : {};

        return Response.json({
            code: 0,
            data: {
                config,
                webdav: redactWebdavConfig(globalWebdav),
                canManage: Boolean(user),
                canManageUrl: isAdmin,
            },
        });
    } catch (error) {
        return Response.json({ code: 500, msg: error instanceof Error ? error.message : "读取配置失败" }, { status: 500 });
    }
}

/**
 * 用 channels 表里的托管渠道替换配置中的渠道清单。
 * 保留下发模型的名称与能力，密钥统一为占位符且标记 managedKey。
 */
function withManagedChannels(config: Record<string, unknown>, managed: Awaited<ReturnType<typeof readManagedChannels>>) {
    if (!managed?.length) return config;
    const first = managed[0];
    const allModels = managed.flatMap((channel) => channel.models.map((model) => `${channel.id}::${model.name}`));
    // 旧配置里的 model 指向已不存在的 "default" 渠道，选中值会回落到第一个渠道，
    // 这里按能力重新挑一个真实存在的默认模型，避免请求打到错误渠道。
    const pick = (capability: string) => {
        for (const channel of managed) {
            const hit = channel.models.find((model) => model.capabilities.includes(capability));
            if (hit) return `${channel.id}::${hit.name}`;
        }
        return "";
    };
    const keep = (value: unknown) => {
        if (typeof value !== "string" || !value) return "";
        // 用户模型是独立于托管渠道的选择，不能拿渠道模型列表来判断。
        if (value.startsWith("um:")) return value;
        return allModels.includes(value) ? value : "";
    };
    return {
        ...config,
        baseUrl: first.baseUrl,
        apiKey: first.apiKey,
        apiFormat: first.apiFormat,
        imageResponseFormat: first.imageResponseFormat,
        referenceImageRequestFormat: first.referenceImageRequestFormat,
        channels: managed,
        models: allModels,
        model: keep(config.model) || pick("image"),
        imageModel: keep(config.imageModel) || pick("image"),
        videoModel: keep(config.videoModel) || pick("video"),
        textModel: keep(config.textModel) || pick("text"),
        audioModel: keep(config.audioModel) || pick("audio"),
        fileModel: keep(config.fileModel) || pick("file"),
    };
}

export async function PUT(request: NextRequest) {
    const user = await readSessionUser();
    if (!user) return Response.json({ code: 401, msg: "请先登录" }, { status: 401 });
    try {
        const body = (await request.json()) as { config?: Record<string, unknown>; webdav?: Record<string, unknown> };
        if (!body?.config) return Response.json({ code: 400, msg: "配置数据不完整" }, { status: 400 });
        // 每个登录用户（含管理员）都只写自己的偏好；全站默认走 /api/admin/defaults。
        const saved = await writeUserConfig(user.id, pickPreferences(body.config));
        /*
         * WebDAV 是管理员的全站设置（上传代理由服务端使用），不跟个人偏好走。
         * 高级设置里改完会带 webdav 上来，这里单独写回全局配置。
         */
        if (user.role === "admin" && body.webdav) {
            const global = await readSharedConfig();
            await writeSharedConfig({ config: pickPreferences(global.config), webdav: body.webdav });
        }
        /*
         * 保存后的渠道仍要由服务端托管提供，否则前端会拿到 channels: [] 并把
         * 界面清空（用户刚选好的模型也会跟着消失）。
         */
        const managedAfterSave = await readManagedChannels();
        const savedConfig = managedAfterSave ? withManagedChannels(saved.config, managedAfterSave) : saved.config;
        const globalWebdav = user.role === "admin" ? (await readSharedConfig()).webdav : {};
        return Response.json({ code: 0, msg: "偏好已保存", data: { config: savedConfig, webdav: redactWebdavConfig(globalWebdav) } });
    } catch (error) {
        return Response.json({ code: 500, msg: error instanceof Error ? error.message : "保存配置失败" }, { status: 500 });
    }
}

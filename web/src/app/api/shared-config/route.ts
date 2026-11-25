import { NextRequest } from "next/server";

import { readSessionUser } from "@/lib/server/auth";
import { readManagedChannels } from "@/lib/server/managed-channels";
import { readSharedConfig, readUserConfig, redactWebdavConfig, writeSharedConfig, writeUserConfig } from "@/lib/server/shared-config-db";

export async function GET() {
    try {
        const user = await readSessionUser();
        const isAdmin = user?.role === "admin";
        // 超管读写全局配置（渠道 URL/key 的权威来源）；普通用户读自己那份（渠道 URL/key 由服务端用全局回填）。
        const shared = user && !isAdmin ? await readUserConfig(user.id) : await readSharedConfig();

        /*
         * 渠道统一由 Go 后端的 channels 表托管：真实 apiKey 换成占位符，
         * 调用上游时由服务端按 channelId 注入密钥。
         *
         * 所有登录用户都走这条路：普通用户只关心选哪个模型，
         * 管理员额外能通过 /admin/channels 维护渠道本身。
         * 只有在 channels 表为空（Go 尚未初始化）时才回落到旧配置。
         */
        const managedChannels = user ? await readManagedChannels() : null;
        const config = managedChannels ? withManagedChannels(shared.config, managedChannels) : redactAdminKeys(shared.config, isAdmin);

        return Response.json({
            code: 0,
            data: {
                config,
                // WebDAV is a global administrator-only setting. Never expose its endpoint or
                // credentials to regular users; their uploads still use it server-side.
                webdav: redactWebdavConfig(isAdmin ? shared.webdav : {}),
                // 所有登录用户都能保存自己的配置；只有超管能改渠道 URL。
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
            const hit = channel.models.find((model) => model.capability === capability);
            if (hit) return `${channel.id}::${hit.name}`;
        }
        return "";
    };
    const keep = (value: unknown) => {
        if (typeof value !== "string" || !value) return "";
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

/**
 * 没有托管渠道时（Go 尚未初始化）也不能把管理员的真实密钥下发浏览器，
 * 一律替换成占位符并标记托管，避免退回明文分发。
 */
function redactAdminKeys(config: Record<string, unknown>, isAdmin: boolean) {
    if (!isAdmin) return config;
    const channels = Array.isArray(config.channels) ? (config.channels as Record<string, unknown>[]) : [];
    return {
        ...config,
        apiKey: "",
        channels: channels.map((channel) => ({ ...channel, apiKey: "", managedKey: false })),
    };
}

export async function PUT(request: NextRequest) {
    const user = await readSessionUser();
    if (!user) return Response.json({ code: 401, msg: "请先登录" }, { status: 401 });
    try {
        const body = (await request.json()) as { config?: Record<string, unknown>; webdav?: Record<string, unknown> };
        if (!body?.config) return Response.json({ code: 400, msg: "配置数据不完整" }, { status: 400 });
        if (user.role === "admin") {
            if (!body?.webdav) return Response.json({ code: 400, msg: "配置数据不完整" }, { status: 400 });
            const saved = await writeSharedConfig({ config: pickPreferences(body.config), webdav: body.webdav });
            return Response.json({ code: 0, msg: "配置已保存", data: { ...saved, webdav: redactWebdavConfig(saved.webdav) } });
        }
        // 普通用户只保存自己的模型选择与偏好，渠道由服务端托管。
        const saved = await writeUserConfig(user.id, pickPreferences(body.config));
        /*
         * 保存后的渠道仍要由服务端托管提供，否则前端会拿到 channels: [] 并把
         * 界面清空（用户刚选好的模型也会跟着消失）。这里回填成与 GET 一致的结构，
         * 保证保存后重新打开配置仍然能看到完整模型列表。
         */
        const managedAfterSave = await readManagedChannels();
        const savedConfig = managedAfterSave ? withManagedChannels(saved.config, managedAfterSave) : saved.config;
        return Response.json({ code: 0, msg: "配置已保存", data: { ...saved, config: savedConfig, webdav: redactWebdavConfig(saved.webdav) } });
    } catch (error) {
        return Response.json({ code: 500, msg: error instanceof Error ? error.message : "保存配置失败" }, { status: 500 });
    }
}

/**
 * 落库白名单：只保存生成偏好与模型选择。
 *
 * 渠道、密钥、模型清单的权威都在 Go 的 channels 表，再往配置里存一份只会
 * 造成两份数据打架；旧配置里的渠道字段因此会在下次保存时被自然清掉。
 */
const PREFERENCE_KEYS = new Set([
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

function pickPreferences(config: Record<string, unknown>) {
    const picked: Record<string, unknown> = {};
    for (const key of Object.keys(config)) {
        if (PREFERENCE_KEYS.has(key)) picked[key] = config[key];
    }
    return picked;
}
import { NextRequest } from "next/server";

import { readSessionUser } from "@/lib/server/auth";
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
        return Response.json({
            code: 0,
            data: { config: pickPreferences(shared.config), webdav: redactWebdavConfig(shared.webdav) },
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
        const saved = await writeSharedConfig({ config: pickPreferences(body.config), webdav: body.webdav || {} });
        return Response.json({
            code: 0,
            msg: "默认配置已保存",
            data: { config: pickPreferences(saved.config), webdav: redactWebdavConfig(saved.webdav) },
        });
    } catch (error) {
        return Response.json({ code: 500, msg: error instanceof Error ? error.message : "保存默认配置失败" }, { status: 500 });
    }
}

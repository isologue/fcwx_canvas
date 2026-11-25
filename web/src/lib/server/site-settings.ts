import { getPgPool } from "@/lib/server/postgres";

/**
 * 读取站点 Logo。
 *
 * 在服务端 layout 里调用，用于生成 favicon 并注入首屏，
 * 避免客户端加载前先闪一下内置图标。
 */
export async function readSiteLogo(): Promise<string> {
    try {
        const result = await getPgPool().query<{ config_json: { logoUrl?: string } | null }>(
            "SELECT config_json FROM shared_configs WHERE config_key = $1 LIMIT 1",
            ["site"],
        );
        const logo = result.rows[0]?.config_json?.logoUrl;
        return typeof logo === "string" ? logo : "";
    } catch {
        // 配置表还没建或读失败时按未配置处理，不影响页面渲染。
        return "";
    }
}
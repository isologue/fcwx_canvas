import { getPgPool } from "@/lib/server/postgres";
import { normalizeSiteTheme, normalizeThemeBackgrounds, type SiteThemeId, type SiteThemeBackgrounds } from "@/lib/site-theme";

/**
 * 读取站点 Logo。
 *
 * 在服务端 layout 里调用，用于生成 favicon 并注入首屏，
 * 避免客户端加载前先闪一下内置图标。
 */
export async function readSiteSettings(): Promise<{ logoUrl: string; themeId: SiteThemeId; backgrounds: SiteThemeBackgrounds }> {
    try {
        // The small digest index is stored with site settings; SSR never reads the image payload.
        const result = await getPgPool().query<{ config_json: { logoUrl?: string; themeId?: unknown; backgroundDigests?: Record<string, string> } | null }>(
            "SELECT config_json FROM shared_configs WHERE config_key = $1 LIMIT 1", ["site"],
        );
        const config = result.rows[0]?.config_json;
        const backgrounds = Object.fromEntries(Object.entries(config?.backgroundDigests || {}).map(([id, digest]) => [id, `/go-api/site/background/${id}/${digest}`]));
        return { logoUrl: typeof config?.logoUrl === "string" ? config.logoUrl : "", themeId: normalizeSiteTheme(config?.themeId), backgrounds: normalizeThemeBackgrounds(backgrounds) };
    } catch {
        // 配置表还没建或读失败时按未配置处理，不影响页面渲染。
        return { logoUrl: "", themeId: "default", backgrounds: {} };
    }
}

export async function readSiteLogo(): Promise<string> {
    return (await readSiteSettings()).logoUrl;
}
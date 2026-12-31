import { normalizeSiteTheme, normalizeThemeBackgrounds, type SiteThemeId, type SiteThemeBackgrounds } from "@/lib/site-theme";

export type SiteSettings = {
    logoUrl: string;
    themeId: SiteThemeId;
    backgrounds: SiteThemeBackgrounds;
};

type ApiResponse<T> = { code: number; data?: T; msg?: string };

async function request<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, { cache: "no-store", ...init });
    const payload = (await response.json()) as ApiResponse<T>;
    if (!response.ok || payload.code !== 0) throw new Error(payload.msg || "请求失败");
    return payload.data as T;
}

/** 站点外观配置，访客也能读（侧边栏 Logo 依赖它）。 */
export async function fetchSiteSettings(): Promise<SiteSettings> {
    const data = await request<SiteSettings>("/go-api/site");
    return { logoUrl: data?.logoUrl || "", themeId: normalizeSiteTheme(data?.themeId), backgrounds: normalizeThemeBackgrounds(data?.backgrounds) };
}

export async function saveSiteSettings(settings: Pick<SiteSettings, "logoUrl">): Promise<SiteSettings> {
    const data = await request<SiteSettings>("/go-api/admin/site", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(settings),
    });
    return { logoUrl: data?.logoUrl || "", themeId: normalizeSiteTheme(data?.themeId), backgrounds: normalizeThemeBackgrounds(data?.backgrounds) };
}

export async function saveSiteTheme(themeId: SiteThemeId): Promise<SiteSettings> {
    const data = await request<SiteSettings>("/go-api/admin/site/theme", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ themeId }),
    });
    return { logoUrl: data?.logoUrl || "", themeId: normalizeSiteTheme(data?.themeId), backgrounds: normalizeThemeBackgrounds(data?.backgrounds) };
}
export async function uploadSiteBackground(themeId: SiteThemeId, file: File): Promise<SiteSettings> {
    const data = await request<SiteSettings>(`/go-api/admin/site/background/${themeId}`, { method: "PUT", headers: { "content-type": file.type || "application/octet-stream" }, body: file });
    return { logoUrl: data?.logoUrl || "", themeId: normalizeSiteTheme(data?.themeId), backgrounds: normalizeThemeBackgrounds(data?.backgrounds) };
}

export async function deleteSiteBackground(themeId: SiteThemeId): Promise<SiteSettings> {
    const data = await request<SiteSettings>(`/go-api/admin/site/background/${themeId}`, { method: "DELETE" });
    return { logoUrl: data?.logoUrl || "", themeId: normalizeSiteTheme(data?.themeId), backgrounds: normalizeThemeBackgrounds(data?.backgrounds) };
}

export type SiteSettings = {
    logoUrl: string;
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
    return { logoUrl: data?.logoUrl || "" };
}

export async function saveSiteSettings(settings: SiteSettings): Promise<SiteSettings> {
    const data = await request<SiteSettings>("/go-api/admin/site", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(settings),
    });
    return { logoUrl: data?.logoUrl || "" };
}
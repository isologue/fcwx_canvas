export type ShowcaseItem = {
    id: string;
    title: string;
    description: string;
    imageUrl: string;
    /** image / video，缺省按图片处理。 */
    mediaType?: "image" | "video";
    tags: string[];
    sortOrder: number;
    enabled: boolean;
    createdAt?: string;
    updatedAt?: string;
};

export type ShowcaseSettings = {
    promptBatchHours: number;
};

export type HomepagePrompt = {
    id: string;
    title: string;
    thumbUrl: string;
};

type ApiResponse<T> = { code: number; data?: T; msg?: string };

async function request<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, { cache: "no-store", ...init });
    const payload = (await response.json()) as ApiResponse<T>;
    if (!response.ok || payload.code !== 0) throw new Error(payload.msg || "请求失败");
    return payload.data as T;
}

/** 首页展示用：无需登录，只返回启用的作品。 */
export async function fetchShowcase(): Promise<ShowcaseItem[]> {
    const data = await request<{ items?: ShowcaseItem[] }>("/go-api/showcase");
    return data.items || [];
}

/** 首页轮换配置：访客可见。 */
export function fetchShowcaseSettings(): Promise<ShowcaseSettings> {
    return request<ShowcaseSettings>("/go-api/showcase/settings");
}

export function fetchAdminShowcaseSettings(): Promise<ShowcaseSettings> {
    return request<ShowcaseSettings>("/go-api/admin/showcase/settings");
}

/** 首页公开提示词：无需登录，只返回封面和标题。 */
export async function fetchHomepagePrompts(limit = 120): Promise<HomepagePrompt[]> {
    const data = await request<{ items?: HomepagePrompt[] }>(`/go-api/showcase/prompts?limit=${limit}`);
    return data.items || [];
}

export function saveShowcaseSettings(settings: ShowcaseSettings): Promise<ShowcaseSettings> {
    return request<ShowcaseSettings>("/go-api/admin/showcase/settings", {
        method: "PUT",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(settings),
    });
}

export async function fetchAdminShowcase(): Promise<ShowcaseItem[]> {
    const data = await request<{ items?: ShowcaseItem[] }>("/go-api/admin/showcase");
    return data.items || [];
}

export async function saveShowcase(input: {
    id?: string;
    title: string;
    description: string;
    imageUrl: string;
    mediaType?: "image" | "video";
    tags: string[];
    sortOrder: number;
    enabled: boolean;
}): Promise<ShowcaseItem> {
    const data = await request<{ item: ShowcaseItem }>("/go-api/admin/showcase", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
    });
    return data.item;
}

export async function deleteShowcase(id: string): Promise<void> {
    await request<{ ok: boolean }>(`/go-api/admin/showcase/${id}`, { method: "DELETE" });
}

export async function reorderShowcase(ids: string[]): Promise<void> {
    await request<{ ok: boolean }>("/go-api/admin/showcase/reorder", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ ids }),
    });
}

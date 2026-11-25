export type ShowcaseItem = {
    id: string;
    title: string;
    description: string;
    imageUrl: string;
    tags: string[];
    sortOrder: number;
    enabled: boolean;
    createdAt?: string;
    updatedAt?: string;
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

export async function fetchAdminShowcase(): Promise<ShowcaseItem[]> {
    const data = await request<{ items?: ShowcaseItem[] }>("/go-api/admin/showcase");
    return data.items || [];
}

export async function saveShowcase(input: {
    id?: string;
    title: string;
    description: string;
    imageUrl: string;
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
/** 素材库里的图片，供作品展示挑选。 */
export type ShowcaseAsset = {
    resourceId: string;
    storageKey: string;
    title: string;
    userId: string;
    username?: string;
};

export async function fetchShowcaseAssets(): Promise<ShowcaseAsset[]> {
    const data = await request<{ items?: Array<{ resourceId?: string; storageKey?: string; title?: string; kind?: string; userId?: string; username?: string }> }>("/go-api/admin/resources?page=1&pageSize=200");
    return (data.items || [])
        .filter((item) => item.kind === "image" && item.storageKey && item.userId)
        .map((item) => ({
            resourceId: item.resourceId || "",
            storageKey: item.storageKey || "",
            title: item.title || "未命名",
            userId: item.userId || "",
            username: item.username,
        }));
}

/** 素材缩略图走需要登录的资源接口，管理员用它来挑选；该接口要求带上资源所属用户。 */
export function showcaseAssetPreview(asset: { resourceId: string; userId: string }) {
    return `/go-api/admin/resources/${encodeURIComponent(asset.resourceId)}/content?userId=${encodeURIComponent(asset.userId)}`;
}
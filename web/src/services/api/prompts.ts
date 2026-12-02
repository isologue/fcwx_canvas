import type { RawPrompt } from "./prompt-source-runtime";
import type { PromptSource } from "./prompt-source-presets";
import type { PromptSourceSchedule, PromptSourceStatus } from "./prompt-source-presets";

export type Prompt = RawPrompt & {
    thumbUrl?: string;
    sourceId: string;
    category: string;
    githubUrl: string;
    status?: "active" | "upstream_missing";
};

export const ALL_PROMPTS_OPTION = "all";
export const PROMPT_SOURCE_INTERVALS = [0, 30, 60, 360, 1440];

export type PromptListResponse = { items: Prompt[]; tags: string[]; categories: string[]; total: number };
export type PromptSourceRefreshResult = PromptSourceStatus & { sourceName: string; success: boolean };
export type PromptSourceRefreshSummary = { results: PromptSourceRefreshResult[]; total: number; successCount: number; failureCount: number };
export type PromptSourceSettings = { publicHomepage?: boolean; sources: PromptSource[]; schedule: PromptSourceSchedule; statuses: Record<string, PromptSourceStatus> };

type ApiResponse<T> = { code: number; data?: T; msg?: string };

export function promptCoverSrc(url: string) {
    return (url || "").trim();
}

export async function fetchPrompts({ keyword = "", tag = [], category = ALL_PROMPTS_OPTION, hasImage, compact, page = 1, pageSize = 20 }: { keyword?: string; tag?: string[]; category?: string; hasImage?: boolean; compact?: boolean; page?: number; pageSize?: number } = {}): Promise<PromptListResponse> {
    const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
    if (keyword.trim()) params.set("keyword", keyword.trim());
    if (hasImage !== undefined) params.set("hasImage", hasImage ? "1" : "0");
    if (compact) params.set("compact", "1");
    if (category && category !== ALL_PROMPTS_OPTION && category !== "all") params.set("category", category);
    tag.filter((value) => value && value !== ALL_PROMPTS_OPTION && value !== "all").forEach((value) => params.append("tag", value));
    return api<PromptListResponse>(`/go-api/prompts?${params}`);
}

export async function fetchSourcePrompts(sourceId: string): Promise<Prompt[]> {
    const params = new URLSearchParams({ sourceId, page: "1", pageSize: "1000" });
    return (await api<PromptListResponse>(`/go-api/prompts?${params}`)).items;
}

export function fetchPublicPromptSources() {
    return api<{ sources: Array<{ id: string; name: string }> }>("/go-api/prompts/sources");
}
export function fetchPromptSourceSettings() {
    return api<PromptSourceSettings>("/go-api/admin/prompt-sources");
}

export async function savePromptSource(source: PromptSource) {
    return api<{ source: PromptSource }>("/go-api/admin/prompt-sources", { method: "PUT", body: JSON.stringify({ source }) });
}

export function replacePromptSourceSettings(settings: Pick<PromptSourceSettings, "sources" | "schedule">) {
    return api<PromptSourceSettings>("/go-api/admin/prompt-sources", { method: "POST", body: JSON.stringify({ settings }) });
}
export function updatePromptHomepageVisibility(publicHomepage: boolean) {
    return api<PromptSourceSettings>("/go-api/admin/prompt-sources", { method: "PATCH", body: JSON.stringify({ publicHomepage }) });
}

export function togglePromptSource(id: string, enabled: boolean) {
    return api<PromptSourceSettings>("/go-api/admin/prompt-sources", { method: "PATCH", body: JSON.stringify({ id, enabled }) });
}

export function updatePromptSourceSchedule(intervalMinutes: number) {
    return api<PromptSourceSettings>("/go-api/admin/prompt-sources", { method: "PATCH", body: JSON.stringify({ intervalMinutes }) });
}

export function deletePromptSource(id: string) {
    return api<void>(`/go-api/admin/prompt-sources/${encodeURIComponent(id)}`, { method: "DELETE" });
}

export function refreshSource(sourceId: string) {
    return api<PromptSourceRefreshResult>(`/go-api/admin/prompt-sources/${encodeURIComponent(sourceId)}/sync`, { method: "POST" });
}

export function refreshAllSources() {
    return api<PromptSourceRefreshSummary>("/go-api/admin/prompt-sources/sync-all", { method: "POST" });
}

export function refreshDueSources() {
    return api<PromptSourceRefreshSummary>("/go-api/admin/prompt-sources/sync-due", { method: "POST" });
}

export async function uploadPromptCover(sourceId: string, promptId: string, file: File): Promise<string> {
    const body = new FormData();
    body.set("sourceId", sourceId);
    body.set("promptId", promptId);
    body.set("file", file);
    const response = await fetch("/go-api/admin/prompt-resources/cover", { method: "POST", body });
    const payload = (await response.json().catch(() => null)) as ApiResponse<{ coverUrl: string }> | null;
    if (!response.ok || payload?.code !== 0) throw new Error(payload?.msg || "上传封面失败");
    return payload?.data?.coverUrl || "";
}

export function formatPromptDate(value: string, locale?: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? "" : new Intl.DateTimeFormat(locale, { year: "numeric", month: "2-digit", day: "2-digit" }).format(date);
}

async function api<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, { cache: "no-store", ...init, headers: { "content-type": "application/json", ...init?.headers } });
    const payload = (await response.json().catch(() => null)) as ApiResponse<T> | null;
    if (!response.ok || payload?.code !== 0) throw new Error(payload?.msg || "请求失败");
    return payload?.data as T;
}

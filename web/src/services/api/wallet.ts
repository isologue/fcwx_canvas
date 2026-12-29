import { invalidateMidjourneyQuotes } from "@/services/api/midjourney-estimate";

export type WalletGroup = {
    name: string;
    ratio: number;
    desc: string;
};

export type WalletBinding = {
    bound: boolean;
    status: string;
    username: string;
    displayName: string;
    group: string;
    quota: number;
    usedQuota: number;
    quotaPerUnit: number;
    quotaDisplayType: string;
    syncedAt: string;
    groups: WalletGroup[];
    keyGroups: string[];
    consoleUrl: string;
};

export type WalletSummary = {
    balance: number;
    binding: WalletBinding;
};

export type RelayUsageLog = {
    id: number;
    createdAt: number;
    type: number;
    content: string;
    tokenName: string;
    modelName: string;
    quota: number;
    useTime: number;
};

export type RelayUsagePage = {
    logs: RelayUsageLog[];
    total: number;
    page: number;
    size: number;
};

type Envelope<T> = { code: number; msg?: string; data?: T };

async function request<T>(url: string, init?: RequestInit): Promise<T> {
    const response = await fetch(url, { ...init, cache: "no-store" });
    const payload = (await response.json().catch(() => null)) as Envelope<T> | null;
    if (!response.ok || !payload || payload.code !== 0) {
        throw new Error(payload?.msg || "请求失败");
    }
    return payload.data as T;
}

export async function fetchWalletSummary(): Promise<WalletSummary> {
    return request<WalletSummary>("/go-api/wallet/summary");
}

export async function bindMoaiAccount(accessToken: string): Promise<WalletSummary> {
    const summary = await request<WalletSummary>("/go-api/wallet/moai/bind", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ accessToken }),
    });
    invalidateMidjourneyQuotes();
    return summary;
}

export async function refreshMoaiWallet(): Promise<WalletSummary> {
    return request<WalletSummary>("/go-api/wallet/moai/refresh", { method: "POST" });
}

export type RelaySettings = {
    baseUrl: string;
    consoleUrl: string;
    hostPatterns: string;
};

export async function fetchRelaySettings(): Promise<RelaySettings> {
    return request<RelaySettings>("/go-api/admin/moai-settings");
}

export async function saveRelaySettings(settings: RelaySettings): Promise<RelaySettings> {
    return request<RelaySettings>("/go-api/admin/moai-settings", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(settings),
    });
}

export async function fetchRedeemConfig(): Promise<{ purchaseUrl: string }> {
    return request<{ purchaseUrl: string }>("/go-api/redeem-config");
}

export async function fetchRelayUsage(page = 0, size = 10, start = 0, end = 0): Promise<RelayUsagePage> {
    const params = new URLSearchParams({ page: String(page), size: String(size) });
    if (start > 0) params.set("start", String(start));
    if (end > 0) params.set("end", String(end));
    return request<RelayUsagePage>(`/go-api/wallet/moai/usage?${params}`);
}

export async function unbindMoaiAccount(): Promise<void> {
    await request<{ unbound: boolean }>("/go-api/wallet/moai/binding", { method: "DELETE" });
    invalidateMidjourneyQuotes();
}

/** 后台渠道模型「中转分组」下拉选项。 */
export async function fetchRelayGroups(): Promise<string[]> {
    const data = await request<{ groups: string[] }>("/go-api/admin/relay-groups");
    return data.groups || [];
}

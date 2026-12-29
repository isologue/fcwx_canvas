export async function fetchCreditBalance(): Promise<number> {
    const response = await fetch("/go-api/credits/balance", { cache: "no-store" });
    const payload = await response.json();
    if (!response.ok || payload?.code !== 0 || typeof payload.data?.balance !== "number" || !Number.isFinite(payload.data.balance)) {
        throw new Error(payload?.msg || "余额读取失败");
    }
    return payload.data.balance;
}

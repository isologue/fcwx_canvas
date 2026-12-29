export async function registerGeneratedTextResource(input: { title?: string; content: string; source?: string; metadata?: unknown }) {
    if (!input.content.trim()) return;
    const response = await fetch("/go-api/user/resources/text", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(input),
    });
    const payload = await response.json().catch(() => null) as { code?: number; msg?: string } | null;
    if (!response.ok || payload?.code !== 0) throw new Error(payload?.msg || "文本资源登记失败");
}

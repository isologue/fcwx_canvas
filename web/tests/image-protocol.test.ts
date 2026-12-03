import { afterEach, beforeEach, expect, mock, test } from "bun:test";

const calls: Array<{ method: string; url: string; body?: any }> = [];
let respond: (method: string, url: string, body?: any) => unknown = () => ({});
const axios = {
    post: async (url: string, body: unknown) => { calls.push({ method: "POST", url, body }); return { data: respond("POST", url, body) }; },
    get: async (url: string) => { calls.push({ method: "GET", url }); return { data: respond("GET", url) }; },
    isAxiosError: (error: any) => Boolean(error?.isAxiosError),
    isCancel: () => false,
};
mock.module("axios", () => ({ default: axios }));
const { defaultConfig, useConfigStore } = await import("../src/stores/use-config-store");
const { createImageGenerationTask, requestGeneration, requestEdit } = await import("../src/services/api/image");
const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSk0AAAAASUVORK5CYII=";
const originalFetch = globalThis.fetch;
function config(capability: "image", protocol: string, name: string) {
    const channel = { ...defaultConfig.channels[0], id: "test", apiFormat: protocol, apiKey: "test-key", baseUrl: "https://example.com", models: [{ name, capabilities: [capability] }] };
    return { ...defaultConfig, model: `test::${name}`, imageModel: `test::${name}`, channels: [channel], apiFormat: protocol, apiKey: "test-key", baseUrl: "https://example.com", size: "16:9", resolution: "2K", count: "1", quality: "high" } as typeof defaultConfig;
}
beforeEach(() => {
    calls.length = 0;
    useConfigStore.setState({ config: { ...defaultConfig, proxyEnabled: false } });
    globalThis.fetch = mock(async () => Response.json({ code: 0, data: { url: "https://media.example.com/ref.png" } })) as typeof fetch;
});
afterEach(() => { globalThis.fetch = originalFetch; });

// Protocol errors must not switch the administrator-configured endpoint, even for unknown model names.
for (const protocol of ["openai", "gemini"]) {
    for (const status of [400, 404, 405, 415, 422, 500]) {
        test(`${protocol} image errors ${status} never retry another protocol`, async () => {
            respond = () => { throw { isAxiosError: true, response: { status, data: { message: "invalid request contents parameter" } } }; };
            const cfg = config("image", protocol, `custom-image-${status}`);
            const ref = { id: "ref", name: "ref.png", type: "image/png", dataUrl: png };
            for (const invoke of [
                () => createImageGenerationTask(cfg, "test"),
                () => createImageGenerationTask(cfg, "test", [ref]),
                () => requestGeneration(cfg, "test"),
                () => requestEdit(cfg, "test", [ref]),
            ]) {
                calls.length = 0;
                await expect(invoke()).rejects.toThrow("invalid request contents parameter");
                expect(calls.length).toBeGreaterThan(0);
                const targets = calls.filter((call) => call.method === "POST").map((call) => new URL(call.url, "https://canvas.test").searchParams.get("url") || call.url);
                expect(targets.length).toBe(calls.length);
                for (const target of targets) {
                    expect(target.includes(":generateContent")).toBe(protocol === "gemini");
                    expect(target.includes("/images/")).toBe(protocol === "openai");
                }
            }
        });
    }
}

test("Gemini mask editing fails without sending an OpenAI request", async () => {
    const cfg = config("image", "gemini", "custom-image-mask");
    const ref = { id: "mask", name: "mask.png", type: "image/png", dataUrl: png };
    await expect(createImageGenerationTask(cfg, "test", [ref], ref)).rejects.toThrow("Gemini 调用格式暂不支持蒙版编辑");
    await expect(requestEdit(cfg, "test", [ref], ref)).rejects.toThrow("Gemini 调用格式暂不支持蒙版编辑");
    expect(calls).toHaveLength(0);
});

test("unsupported async still retries synchronously on the same protocol", async () => {
    for (const protocol of ["openai", "gemini"]) {
        calls.length = 0;
        respond = (_method, _url, body) => {
            if (body?.async) throw { isAxiosError: true, response: { status: 400, data: { message: "unsupported async" } } };
            return { data: [{ url: "https://media.example.com/result.png" }] };
        };
        const result = await createImageGenerationTask(config("image", protocol, "custom-async-support"), "test");
        expect(result.mode).toBe("immediate");
        expect(calls).toHaveLength(2);
        expect(calls[0].url).toBe(calls[1].url);
        expect(calls[0].body.async).toBe(true);
        expect(calls[1].body).not.toHaveProperty("async");
    }
});

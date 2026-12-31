import { afterEach, expect, test } from "bun:test";
import { canvasImageRetrySource, confirmCanvasImageMissing, IMAGE_LOAD_RETRY_DELAYS } from "../src/lib/canvas-image-retry";
import { withRequestDeadline } from "../src/lib/request-deadline";
import { flushCanvasProjectSaves, queueCanvasProjectSave, type CanvasProject } from "../src/services/api/canvas-projects";

const baseFetch = globalThis.fetch;
const baseTimer = globalThis.setTimeout;
afterEach(() => { globalThis.fetch = baseFetch; globalThis.setTimeout = baseTimer; });

test("failed canvas preview retries canonical original instead of a stale blob", () => {
    const preferred = "blob:preview";
    const original = "blob:original";
    expect(canvasImageRetrySource(preferred, original, "image:abc", 0, 0)).toBe(preferred);
    expect(canvasImageRetrySource(preferred, original, "image:abc", 1, 0)).toBe("/go-api/storage/files/image%3Aabc?retry=0-1");
    expect(canvasImageRetrySource(preferred, original, "image:abc", 2, 0)).toBe("/go-api/storage/files/image%3Aabc?retry=0-2");
    expect(canvasImageRetrySource(preferred, original, "image:abc", 0, 1)).toBe("/go-api/storage/files/image%3Aabc?retry=1-0");
    expect(canvasImageRetrySource(preferred, "https://example.com/signed?a=b", undefined, 1, 0)).toBe("https://example.com/signed?a=b");
    expect(IMAGE_LOAD_RETRY_DELAYS).toHaveLength(2);
});

for (const [status, body, missing] of [
    [404, "Not Found", true],
    [404, "<html>proxy error</html>", false],
    [401, "Unauthorized", false],
    [403, "Forbidden", false],
    [500, "Server error", false],
    [206, "x", false],
    [200, "truncated original", false],
] as const) test(`HTTP ${status} / ${body}: only explicit authenticated storage 404 means missing`, async () => {
    globalThis.fetch = (async (url: string, init?: RequestInit) => {
        expect(url).toBe("/go-api/storage/files/image%3Aabc");
        expect(init?.cache).toBe("no-store");
        expect(new Headers(init?.headers).get("range")).toBe("bytes=0-0");
        return new Response(body, { status });
    }) as typeof fetch;
    expect(await confirmCanvasImageMissing("image:abc")).toBe(missing);
});

test("network disconnect cannot mean an image was deleted", async () => {
    globalThis.fetch = (async () => { throw new TypeError("Failed to fetch"); }) as typeof fetch;
    expect(await confirmCanvasImageMissing("image:abc")).toBe(false);
});

test("request deadline aborts an outstanding fetch even before response headers", async () => {
    let aborted = false;
    await expect(withRequestDeadline((signal) => new Promise<string>(() => {
        signal.addEventListener("abort", () => { aborted = true; });
    }), 10, "save timed out")).rejects.toThrow("save timed out");
    expect(aborted).toBe(true);
});

test("request deadline covers a stalled response body and does not report success", async () => {
    let signal: AbortSignal | undefined;
    await expect(withRequestDeadline(async (s) => {
        signal = s;
        return new Promise<string>(() => {});
    }, 10, "body timed out")).rejects.toThrow("body timed out");
    expect(signal?.aborted).toBe(true);
});

test("a timed out flush keeps late PUT serialized before newest snapshot, not generation POST", async () => {
    globalThis.setTimeout = ((fn: TimerHandler, ms?: number, ...args: unknown[]) => baseTimer(fn as (...args: any[]) => void, ms === 30_000 ? 15 : ms, ...args)) as typeof setTimeout;
    const project = { id: "network-recovery-test", title: "before", nodes: [], connections: [], chatSessions: [], createdAt: "2026-12-30", updatedAt: "2026-12-30" } as unknown as CanvasProject;
    let firstSignal: AbortSignal | null | undefined;
    let release!: (response: Response) => void;
    const delayedResponse = new Promise<Response>((resolve) => { release = resolve; });
    const requests: Array<{ method?: string; title: string }> = [];
    let saved = 0;
    globalThis.fetch = (async (_url: string, init?: RequestInit) => {
        requests.push({ method: init?.method, title: JSON.parse(String(init?.body)).project.title });
        if (requests.length === 1) {
            firstSignal = init?.signal;
            return delayedResponse;
        }
        return new Response(JSON.stringify({ code: 0 }), { status: 200 });
    }) as typeof fetch;
    queueCanvasProjectSave(project);
    await expect(flushCanvasProjectSaves(project.id)).rejects.toThrow("保存画布超时");
    expect(firstSignal?.aborted ?? false).toBe(false);
    queueCanvasProjectSave({ ...project, title: "newest" }, () => { saved++; });
    await expect(flushCanvasProjectSaves(project.id)).rejects.toThrow("保存画布超时");
    expect(requests).toEqual([{ method: "PUT", title: "before" }]);
    expect(saved).toBe(0);
    release(new Response(JSON.stringify({ code: 0 }), { status: 200 }));
    await flushCanvasProjectSaves(project.id);
    expect(requests).toEqual([{ method: "PUT", title: "before" }, { method: "PUT", title: "newest" }]);
    expect(saved).toBe(1);
});

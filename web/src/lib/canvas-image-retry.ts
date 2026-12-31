import { storageFileUrl } from "@/services/storage-url";
import { withRequestDeadline } from "@/lib/request-deadline";

export const IMAGE_LOAD_RETRY_DELAYS = [600, 1800] as const;

/** On retry, never depend on a stale local thumbnail/blob if the original is stored on the server. */
export function canvasImageRetrySource(preferred: string, original: string, storageKey: string | undefined, attempt: number, retryToken: number) {
    if (attempt === 0 && retryToken === 0) return preferred;
    const source = storageKey ? storageFileUrl(storageKey) : original || preferred;
    // Do not rewrite foreign/signed URLs or local data/blob URLs. The img key remounts them.
    if (!storageKey) return source;
    return source + "?retry=" + retryToken + "-" + attempt;
}

/** A failed img load cannot distinguish a truncated body, offline browser, decode failure, or deletion. */
export async function confirmCanvasImageMissing(storageKey: string, signal?: AbortSignal): Promise<boolean> {
    try {
        return await withRequestDeadline(async (deadline) => {
            const response = await fetch(storageFileUrl(storageKey), { cache: "no-store", headers: { Range: "bytes=0-0" }, signal: deadline });
            // The authenticated storage endpoint returns precisely 404 / Not Found for a missing file.
            if (response.status === 404) return (await response.text()).trim() === "Not Found";
            // Avoid downloading the original if an intermediary ignores Range.
            void response.body?.cancel().catch(() => undefined);
            return false;
        }, 6000, "检查图片资源超时", signal);
    } catch {
        return false;
    }
}

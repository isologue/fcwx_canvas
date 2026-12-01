/**
 * 判断源数据是否真的可播放/可显示。
 * 转存失败后兜底源地址前先探测，避免把 404/过期/损坏的源地址当成成功结果。
 *
 * 超时按“未知”处理（返回 true，继续用源地址兜底），只有明确的解码/加载错误才返回 false。
 * 不能用超时直接判定源失效，否则慢但可用的远程资源会被误退款/误失败。
 */
const MEDIA_PROBE_TIMEOUT_MS = 15_000;

export async function isMediaSourceUsable(source: Blob | string | null | undefined, kind: "image" | "video" | "audio"): Promise<boolean> {
    if (!source) return false;
    if (typeof source !== "string") return source.size > 0;
    if (!/^(data:|blob:|https?:\/\/)/i.test(source)) return false;
    if (source.startsWith("data:")) {
        const comma = source.indexOf(",");
        if (comma < 0) return false;
        const meta = source.slice(5, comma);
        const payload = source.slice(comma + 1);
        if (!payload) return false;
        if (meta.toLowerCase().includes("base64")) {
            try {
                const decoded = atob(payload);
                if (!decoded) return false;
            } catch {
                return false;
            }
        } else if (!payload.trim()) {
            return false;
        }
    }
    return new Promise((resolve) => {
        let settled = false;
        const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            resolve(ok);
        };
        // 探测超时只代表“没等到加载事件”，不能据此判定源失效。
        const timer = window.setTimeout(() => finish(true), MEDIA_PROBE_TIMEOUT_MS);
        if (kind === "image") {
            const image = new Image();
            image.onload = () => finish(true);
            image.onerror = () => finish(false);
            image.src = source;
            return;
        }
        const media = document.createElement(kind);
        media.onloadedmetadata = () => finish(true);
        media.oncanplay = () => finish(true);
        media.onerror = () => finish(false);
        media.preload = "metadata";
        media.src = source;
        media.load();
    });
}

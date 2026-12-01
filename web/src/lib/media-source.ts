/**
 * 判断源数据是否真的可播放/可显示。
 * 转存失败后兜底源地址前先探测，避免把 404/过期的源地址当成成功结果。
 */
export async function isMediaSourceUsable(source: Blob | string | null | undefined, kind: "image" | "video" | "audio"): Promise<boolean> {
    if (!source) return false;
    if (typeof source !== "string") return source.size > 0;
    if (/^(blob:|data:)/i.test(source)) return true;
    if (!/^https?:\/\//i.test(source)) return false;
    return new Promise((resolve) => {
        let settled = false;
        const finish = (ok: boolean) => {
            if (settled) return;
            settled = true;
            window.clearTimeout(timer);
            resolve(ok);
        };
        const timer = window.setTimeout(() => finish(false), 8_000);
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

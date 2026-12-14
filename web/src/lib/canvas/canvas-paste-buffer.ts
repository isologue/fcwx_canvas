/*
 * 进入画布的路由 chunk 加载期间，画布组件还没挂载，粘贴的图片没有任何监听者，会被静默丢弃。
 * 冷缓存（首次访问、Ctrl+F5 硬刷新）时这个窗口会有几百毫秒，用户「刚进画布就粘贴」就会丢图。
 *
 * 这里在应用根组件提前监听，只兜住画布自己没处理的粘贴：
 * 画布的监听挂在 document 冒泡阶段，本监听挂在 window 冒泡阶段，会比它后执行，
 * 因此 event.defaultPrevented 为真时说明画布已经接管，不再缓冲。
 */

const MAX_BUFFER_AGE = 60_000;

let bufferedFiles: File[] = [];
let bufferedAt = 0;
let installed = false;

/** 只让真正在输入的地方保留自己的粘贴行为。 */
function isEditableTarget(target: EventTarget | null) {
    return (
        target instanceof HTMLInputElement ||
        target instanceof HTMLTextAreaElement ||
        target instanceof HTMLSelectElement ||
        (target instanceof Element && Boolean(target.closest("[contenteditable='true']")))
    );
}

/** 取走画布加载期间缓冲的图片文件；超过有效期说明用户早已放弃，直接丢弃。 */
export function takeBufferedPasteFiles() {
    const files = bufferedFiles;
    const at = bufferedAt;
    bufferedFiles = [];
    bufferedAt = 0;
    if (!files.length) return [];
    if (Date.now() - at > MAX_BUFFER_AGE) return [];
    return files;
}

/** 只处理「已经进入 /canvas/<id> 但画布组件还没接管」的那段窗口，其它页面粘贴行为保持不变。 */
export function installCanvasPasteBuffer() {
    if (installed) return;
    installed = true;
    window.addEventListener("paste", (event) => {
        if (event.defaultPrevented || isEditableTarget(event.target)) return;
        if (!window.location.pathname.startsWith("/canvas/")) return;
        const files = Array.from(event.clipboardData?.files || []).filter((file) => file.type.startsWith("image/"));
        if (!files.length) return;
        event.preventDefault();
        bufferedFiles = [...bufferedFiles, ...files];
        bufferedAt = Date.now();
    });
}

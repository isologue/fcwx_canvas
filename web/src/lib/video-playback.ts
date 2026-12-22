/**
 * 浏览器对不支持的视频编码（如 Chrome 里的 HEVC/H.265）通常不会触发 error：
 * 音频/时长照常推进，但 videoWidth=0、画面一直是黑的。用这个条件判断并给出明确提示。
 */
export function videoDecodeFailed(video: Pick<HTMLVideoElement, "videoWidth" | "readyState">) {
    // HAVE_METADATA 起浏览器就应给出视频尺寸；HEVC 不支持时 Chrome 在 loadedmetadata 已是 0。
    return video.readyState >= 1 && video.videoWidth === 0;
}

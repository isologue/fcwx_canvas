import { expect, test } from "bun:test";

import { videoMetadata } from "../src/lib/canvas/canvas-node-factory";
import { videoDecodeFailed } from "../src/lib/video-playback";

test("视频上传归一化后的节点元数据保留 H.264 预览与原文件信息", () => {
    const meta = videoMetadata({
        url: "/go-api/storage/files/video%3Aabc",
        storageKey: "video:abc",
        bytes: 2188989,
        mimeType: "video/mp4",
        width: 590,
        height: 902,
        durationMs: 18853,
        originalStorageKey: "original:video:abc",
        originalBytes: 16903891,
        originalMimeType: "video/mp4",
        videoCodec: "h264",
        transcoded: true,
        videoUnsupported: false,
    });
    expect(meta).toMatchObject({
        content: "/go-api/storage/files/video%3Aabc",
        storageKey: "video:abc",
        bytes: 2188989,
        naturalWidth: 590,
        naturalHeight: 902,
        durationMs: 18853,
        originalStorageKey: "original:video:abc",
        originalBytes: 16903891,
        originalMimeType: "video/mp4",
        videoCodec: "h264",
        transcoded: true,
    });
});

test("Chrome 不支持 HEVC 时 loadedmetadata 已就绪但 videoWidth=0，应判定为解码失败", () => {
    expect(videoDecodeFailed({ videoWidth: 0, readyState: 4 })).toBe(true);
    expect(videoDecodeFailed({ videoWidth: 0, readyState: 2 })).toBe(true);
    expect(videoDecodeFailed({ videoWidth: 0, readyState: 1 })).toBe(true);
    // 还没拿到元数据时不能误报黑屏提示
    expect(videoDecodeFailed({ videoWidth: 0, readyState: 0 })).toBe(false);
    // 正常 H.264：已有尺寸，不应显示不支持提示
    expect(videoDecodeFailed({ videoWidth: 590, readyState: 4 })).toBe(false);
});

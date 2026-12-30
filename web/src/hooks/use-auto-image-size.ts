import { useEffect, useState } from "react";
import { autoImageSize, followsReferenceSize, hasImageDimensions, readReferenceDimensions } from "@/lib/image-request-size";
import type { ReferenceImage } from "@/types/image";

/** 只读预览，不把计算出的像素写回 Auto 偏好。旧素材缺宽高时按原图地址隔离迟到回执。 */
export function useAutoImageSize(format: string | undefined, size: string, resolution: string, first?: ReferenceImage) {
    const enabled = followsReferenceSize(format, size, resolution);
    const src = enabled && first && !hasImageDimensions(first) ? first.dataUrl || first.url : undefined;
    const [loaded, setLoaded] = useState<{ src: string; width: number; height: number }>();
    useEffect(() => {
        if (!src) return;
        let active = true;
        void readReferenceDimensions(src).then((dims) => {
            if (active) setLoaded({ src, ...dims });
        }).catch(() => { /* 无法解码时不显示猜测值，提交时明确报错。 */ });
        return () => { active = false; };
    }, [src]);
    if (!enabled) return;
    if (!first || hasImageDimensions(first)) return autoImageSize(resolution, first);
    if (loaded && loaded.src === src) return autoImageSize(resolution, loaded);
}

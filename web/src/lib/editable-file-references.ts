import type { ReferenceImageRequestFormat } from "@/stores/use-config-store";
import { createPublicImageUrlResolver, imageToDataUrl } from "@/services/image-storage";
import type { ReferenceImage } from "@/types/image";

/**
 * 文件生成接口的参考图字段是 `base64_images`：
 * - 开了 WebDAV（url 模式）优先传公网地址，上游能直接下载；
 * - 没开（form-data 模式）或公网地址拿不到时，回落到 base64 data URL。
 */
export async function buildEditableFileImages(references: ReferenceImage[], format: ReferenceImageRequestFormat): Promise<string[]> {
    if (!references.length) return [];
    if (format === "url") {
        const resolvePublic = createPublicImageUrlResolver();
        try {
            return await Promise.all(references.map((item) => resolvePublic(item)));
        } catch {
            // WebDAV 没配置或上传失败：退回 base64，不阻断生成。
        }
    }
    return Promise.all(references.map((item) => imageToDataUrl(item)));
}

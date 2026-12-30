export type ReferenceImage = {
    id: string;
    name: string;
    type: string;
    dataUrl: string;
    /** 本次生成已读取并验证的内容快照，不再从 storageKey 重新下载。 */
    dataUrlPrepared?: true;
    /** 原图像素，不是节点或缩略图的显示尺寸。 */
    width?: number;
    height?: number;
    bytes?: number;
    url?: string;
    storageKey?: string;
};

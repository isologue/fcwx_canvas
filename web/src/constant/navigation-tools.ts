import { FileText, FileStack, ImagePlus, Images, Sparkles, Video } from "lucide-react";

export const navigationTools = [
    {
        slug: "canvas",
        label: "我的画布",
        icon: Sparkles,
    },
    {
        slug: "image",
        label: "图片创作",
        icon: ImagePlus,
    },
    {
        slug: "video",
        label: "视频创作",
        icon: Video,
    },
    {
        slug: "prompts",
        label: "提示词库",
        icon: FileText,
    },
    {
        slug: "assets",
        label: "我的资产",
        icon: Images,
    },
] as const;

export type NavigationToolSlug = (typeof navigationTools)[number]["slug"];

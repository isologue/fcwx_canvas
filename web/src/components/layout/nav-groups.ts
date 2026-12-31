import type { LucideIcon } from "lucide-react";
import { Coins, Cpu, Database, FileText, GalleryHorizontal, Images, Layers, Plug, ScrollText, Settings2, Sparkles, Ticket, Users, Wallet, Wand2 } from "lucide-react";

type NavEntry = { href: string; label: string; icon: LucideIcon };
type NavGroup = { title: string; items: NavEntry[] };

const userGroups: NavGroup[] = [
    {
        title: "项目",
        items: [
            { href: "/create", label: "快速创作", icon: Wand2 },
            { href: "/canvas", label: "画布", icon: Sparkles },
        ],
    },
    {
        title: "资产",
        items: [
            { href: "/prompts", label: "提示词库", icon: FileText },
            { href: "/assets", label: "我的资产", icon: Images },
            { href: "/wallet", label: "钱包", icon: Wallet },
            { href: "/credits", label: "点数记录", icon: Coins },
        ],
    },
];

const adminGroup: NavGroup = {
    title: "管理",
    items: [
        { href: "/admin/showcase", label: "作品展示", icon: GalleryHorizontal },
        { href: "/admin/site-theme", label: "站点主题", icon: Sparkles },
        { href: "/admin/channels", label: "渠道管理", icon: Plug },
        { href: "/admin/user-models", label: "用户模型", icon: Layers },
        { href: "/admin/defaults", label: "默认配置", icon: Settings2 },
        { href: "/admin/redeem-codes", label: "兑换码", icon: Ticket },
        { href: "/admin/resources", label: "资源管理", icon: Database },
        { href: "/admin/users", label: "用户管理", icon: Users },
        { href: "/admin/ai-logs", label: "调用日志", icon: ScrollText },
        { href: "/admin/generation-jobs", label: "生成任务", icon: Cpu },
    ],
};

export function getNavGroups(isAdmin: boolean): NavGroup[] {
    return isAdmin ? [...userGroups, adminGroup] : userGroups;
}

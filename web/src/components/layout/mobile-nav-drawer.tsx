import { Drawer } from "antd";
import { Coins, Cpu, Database, FileStack, FileText, ImagePlus, Images, ScrollText, Sparkles, Users, Video, Wallet } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { cn } from "@/lib/utils";
import { useUserStore } from "@/stores/use-user-store";

const groups = [
    { title: "项目", items: [{ href: "/canvas", label: "画布", icon: Sparkles }, { href: "/files", label: "PPT/PSD", icon: FileStack }] },
    {
        title: "资产",
        items: [
            { href: "/image", label: "图片创作", icon: ImagePlus },
            { href: "/video", label: "视频创作", icon: Video },
            { href: "/prompts", label: "提示词库", icon: FileText },
            { href: "/assets", label: "我的资产", icon: Images },
            { href: "/wallet", label: "钱包", icon: Wallet },
            { href: "/credits", label: "点数记录", icon: Coins },
        ],
    },
];

const adminGroup = {
    title: "管理",
    items: [
        { href: "/admin/resources", label: "资源管理", icon: Database },
        { href: "/admin/users", label: "用户管理", icon: Users },
        { href: "/admin/ai-logs", label: "调用日志", icon: ScrollText },
        { href: "/admin/generation-jobs", label: "生成任务", icon: Cpu },
    ],
};

export function MobileNavDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
    const pathname = usePathname();
    const user = useUserStore((state) => state.user);
    const allGroups = user?.role === "admin" ? [...groups, adminGroup] : groups;
    const activeHref = allGroups.flatMap((group) => group.items).map((item) => item.href).find((href) => pathname === href || pathname.startsWith(`${href}/`));

    return (
        <Drawer title="导航" placement="left" size={280} open={open} onClose={onClose} className="md:hidden">
            <div className="space-y-6">
                {allGroups.map((group) => (
                    <div key={group.title}>
                        <div className="mb-2 text-[11px] font-medium tracking-wide text-fg-faint">{group.title}</div>
                        <div className="space-y-0.5">
                            {group.items.map((item) => {
                                const Icon = item.icon;
                                return (
                                    <Link
                                        key={item.href}
                                        href={item.href}
                                        onClick={onClose}
                                        className={cn(
                                            "flex items-center gap-3 rounded-md px-2 py-2.5 text-sm transition",
                                            item.href === activeHref ? "bg-subtle font-medium text-fg" : "text-fg-muted hover:bg-surface-hover hover:text-fg",
                                        )}
                                    >
                                        <Icon className="size-4 shrink-0" />
                                        <span>{item.label}</span>
                                    </Link>
                                );
                            })}
                        </div>
                    </div>
                ))}
            </div>
        </Drawer>
    );
}
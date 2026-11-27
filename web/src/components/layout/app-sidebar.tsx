"use client";

import type { LucideIcon } from "lucide-react";
import { Bot, Coins, Database, FileStack, FileText, GalleryHorizontal, ImagePlus, Images, Layers, Plug, ScrollText, Settings2, Sparkles, Ticket, Users, Video, Wand2 } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { cn } from "@/lib/utils";
import { useAgentStore } from "@/stores/use-agent-store";
import { useSiteLogo } from "@/components/layout/site-logo-provider";
import { useUserStore } from "@/stores/use-user-store";

type NavEntry = { href: string; label: string; icon: LucideIcon };
type NavGroup = { title: string; items: NavEntry[] };

export function AppSidebar({ collapsed = false }: { collapsed?: boolean } = {}) {
    const pathname = usePathname();
    const user = useUserStore((state) => state.user);
    const panelOpen = useAgentStore((state) => state.panelOpen);
    const togglePanel = useAgentStore((state) => state.togglePanel);
    const isAdmin = user?.role === "admin";
    const { logoUrl: siteLogo } = useSiteLogo();

    const groups: NavGroup[] = [
        {
            title: "项目",
            items: [
                { href: "/create", label: "快速创作", icon: Wand2 },
                { href: "/canvas", label: "画布", icon: Sparkles },
                { href: "/image", label: "图片创作", icon: ImagePlus },
                { href: "/video", label: "视频创作", icon: Video },
                { href: "/files", label: "PPT/PSD", icon: FileStack },
            ],
        },
        {
            title: "资产",
            items: [
                { href: "/prompts", label: "提示词库", icon: FileText },
                { href: "/assets", label: "我的资产", icon: Images },
                { href: "/credits", label: "点数记录", icon: Coins },
            ],
        },
        ...(isAdmin
            ? [
                  {
                      title: "管理",
                      items: [
                          { href: "/admin/showcase", label: "作品展示", icon: GalleryHorizontal },
                          { href: "/admin/channels", label: "渠道管理", icon: Plug },
                            { href: "/admin/user-models", label: "用户模型", icon: Layers },
                { href: "/admin/defaults", label: "默认配置", icon: Settings2 },
                          { href: "/admin/redeem-codes", label: "兑换码", icon: Ticket },
                          { href: "/admin/resources", label: "资源管理", icon: Database },
                          { href: "/admin/users", label: "用户管理", icon: Users },
                          { href: "/admin/ai-logs", label: "调用日志", icon: ScrollText },
                      ],
                  },
              ]
            : []),
    ];

    const allHrefs = groups.flatMap((group) => group.items.map((item) => item.href));
    const activeHref = allHrefs.find((href) => pathname === href || pathname.startsWith(`${href}/`));

    return (
        <aside className={cn("hidden shrink-0 flex-col border-r border-line bg-surface md:flex", collapsed ? "w-14" : "w-60")}>
            <Link href="/" title={collapsed ? "方寸万象" : undefined} className={cn("flex h-14 shrink-0 items-center transition hover:opacity-70", collapsed ? "justify-center" : "gap-2 px-5")}>
                {siteLogo ? (
                    // 管理员上传的 Logo 保留原色，不再走遮罩染色。
                    <img src={siteLogo} alt="方寸万象" className="size-[22px] shrink-0 rounded object-contain" />
                ) : (
                    <span
                        className="size-[18px] shrink-0 bg-current text-fg"
                        style={{
                            mask: "url(/logo.svg) center / contain no-repeat",
                            WebkitMask: "url(/logo.svg) center / contain no-repeat",
                        }}
                    />
                )}
                {collapsed ? null : <span className="text-[15px] font-semibold tracking-tight text-fg">方寸万象</span>}
            </Link>

            <nav className={cn("hide-scrollbar min-h-0 flex-1 overflow-y-auto pb-4", collapsed ? "px-2" : "px-3")}>
                {groups.map((group, index) => (
                    <div key={group.title} className={index === 0 ? "" : collapsed ? "mt-3" : "mt-5"}>
                        {collapsed ? null : <div className="px-2 pb-2 text-[11px] font-medium tracking-wide text-fg-faint">{group.title}</div>}
                        <div className="space-y-0.5">
                            {group.items.map((item) => {
                                const Icon = item.icon;
                                const active = item.href === activeHref;
                                return (
                                    <Link
                                        key={item.href}
                                        href={item.href}
                                        title={collapsed ? item.label : undefined}
                                        className={cn(
                                            "flex h-9 items-center rounded-md text-[13px] transition",
                                            collapsed ? "justify-center" : "gap-2.5 px-2",
                                            active ? "bg-subtle font-medium text-fg" : "text-fg-muted hover:bg-surface-hover hover:text-fg",
                                        )}
                                    >
                                        <Icon className="size-4 shrink-0" />
                                        {collapsed ? null : <span className="truncate">{item.label}</span>}
                                    </Link>
                                );
                            })}
                        </div>
                    </div>
                ))}
            </nav>

            <button
                type="button"
                onClick={togglePanel}
                title={collapsed ? "Agent 面板" : undefined}
                className={cn(
                    "mb-3 flex h-9 shrink-0 items-center rounded-md text-[13px] transition",
                    collapsed ? "mx-2 justify-center" : "mx-3 gap-2.5 px-2",
                    panelOpen ? "bg-subtle font-medium text-fg" : "text-fg-muted hover:bg-surface-hover hover:text-fg",
                )}
            >
                <Bot className="size-4 shrink-0" />
                {collapsed ? null : <span className="truncate">Agent 面板</span>}
            </button>
        </aside>
    );
}

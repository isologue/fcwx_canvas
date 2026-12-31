import { Drawer } from "antd";
import Link from "next/link";
import { usePathname } from "next/navigation";

import { cn } from "@/lib/utils";
import { useUserStore } from "@/stores/use-user-store";

import { getNavGroups } from "@/components/layout/nav-groups";
import { SiteThemeBadge } from "@/components/layout/site-theme-decoration";

export function MobileNavDrawer({ open, onClose }: { open: boolean; onClose: () => void }) {
    const pathname = usePathname();
    const user = useUserStore((state) => state.user);
    const allGroups = getNavGroups(user?.role === "admin");
    const activeHref = allGroups.flatMap((group) => group.items).map((item) => item.href).find((href) => pathname === href || pathname.startsWith(`${href}/`));

    return (
        <Drawer title={<div className="flex items-center gap-2"><span>导航</span><SiteThemeBadge /></div>} placement="left" size={280} open={open} onClose={onClose} className="md:hidden">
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
                                        aria-current={item.href === activeHref ? "page" : undefined}
                                        className={cn(
                                            "group relative flex items-center gap-3 rounded-lg px-3 py-2.5 text-sm transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-ring motion-safe:active:scale-[0.98]",
                                            item.href === activeHref ? "nav-active-surface font-medium text-fg" : "text-fg-muted hover:bg-surface-hover hover:text-fg",
                                        )}
                                    >
                                        {item.href === activeHref ? <span aria-hidden className="absolute bottom-2 left-0 top-2 w-0.5 rounded-full bg-site-theme-accent" /> : null}
                                        <Icon className={cn("size-4 shrink-0 motion-safe:transition-[color,transform] motion-safe:group-hover:scale-105", item.href === activeHref && "text-site-theme-accent")} />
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
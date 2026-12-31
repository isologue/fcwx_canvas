"use client";

import { Bot } from "lucide-react";
import Link from "next/link";
import { usePathname } from "next/navigation";
import { LayoutGroup, motion, useReducedMotion } from "motion/react";
import { useId } from "react";

import { cn } from "@/lib/utils";
import { useAgentStore } from "@/stores/use-agent-store";
import { useSiteLogo } from "@/components/layout/site-logo-provider";
import { useUserStore } from "@/stores/use-user-store";

import { getNavGroups } from "@/components/layout/nav-groups";
import styles from "./workspace-shell.module.css";

export function AppSidebar({ collapsed = false, floating = false }: { collapsed?: boolean; floating?: boolean } = {}) {
    const pathname = usePathname();
    const layoutId = useId();
    const reducedMotion = useReducedMotion();
    const user = useUserStore((state) => state.user);
    const panelOpen = useAgentStore((state) => state.panelOpen);
    const togglePanel = useAgentStore((state) => state.togglePanel);
    const isAdmin = user?.role === "admin";
    const { logoUrl: siteLogo } = useSiteLogo();

    const groups = getNavGroups(isAdmin);

    const allHrefs = groups.flatMap((group) => group.items.map((item) => item.href));
    const activeHref = allHrefs.find((href) => pathname === href || pathname.startsWith(`${href}/`));

    return (
        <aside data-floating-sidebar={floating ? "true" : undefined} className={cn("hidden min-h-0 shrink-0 flex-col md:flex", floating ? collapsed ? cn(styles.floatingPanel, styles.floatingRail) : styles.floatingSidebar : cn("border-r border-line bg-surface", collapsed ? "w-14" : "w-60"))}>
            <Link href="/" title={collapsed ? "方寸万象" : undefined} className={cn("flex h-14 shrink-0 items-center transition hover:opacity-70", collapsed ? "justify-center" : floating ? "gap-2 px-6" : "gap-2 px-5")}>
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

            <LayoutGroup id={layoutId}>
                <motion.nav layoutScroll aria-label="主导航" className={cn("hide-scrollbar min-h-0 flex-1 overflow-y-auto pb-4", collapsed ? "px-2" : floating ? "px-4" : "px-3")}>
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
                                            aria-current={active ? "page" : undefined}
                                            className={cn(
                                                "group relative isolate flex h-9 items-center rounded-lg text-[13px] transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-offset-[-2px] focus-visible:outline-ring motion-safe:active:scale-[0.98]",
                                                collapsed ? "justify-center" : "gap-2.5 px-2",
                                                active ? "font-medium text-fg" : "text-fg-muted hover:bg-surface-hover hover:text-fg",
                                            )}
                                        >
                                            {active ? (
                                                <motion.span
                                                    aria-hidden
                                                    data-nav-indicator
                                                    layoutId={reducedMotion ? undefined : "active-navigation"}
                                                    initial={false}
                                                    transition={reducedMotion ? { duration: 0 } : { type: "spring", stiffness: 480, damping: 38, mass: 0.65 }}
                                                    className="nav-active-surface pointer-events-none absolute inset-0 -z-10 rounded-lg"
                                                >
                                                    <span className="absolute bottom-2 left-0 top-2 w-0.5 rounded-full bg-site-theme-accent" />
                                                </motion.span>
                                            ) : null}
                                            <Icon className={cn("size-4 shrink-0 motion-safe:transition-[color,transform] motion-safe:duration-150 motion-safe:group-hover:scale-105", active && "text-site-theme-accent")} />
                                            {collapsed ? null : <span className="truncate">{item.label}</span>}
                                        </Link>
                                    );
                                })}
                            </div>
                        </div>
                    ))}
                </motion.nav>
            </LayoutGroup>

            <button
                type="button"
                onClick={togglePanel}
                title={collapsed ? "Agent 面板" : undefined}
                aria-pressed={panelOpen}
                className={cn(
                    "mb-3 flex h-9 shrink-0 items-center rounded-md text-[13px] transition-colors duration-150 focus-visible:outline-2 focus-visible:outline-ring motion-safe:active:scale-[0.98]",
                    collapsed ? "mx-2 justify-center" : floating ? "mx-4 mb-4 gap-2.5 px-2" : "mx-3 gap-2.5 px-2",
                    panelOpen ? "bg-subtle font-medium text-fg" : "text-fg-muted hover:bg-surface-hover hover:text-fg",
                )}
            >
                <Bot className="size-4 shrink-0" />
                {collapsed ? null : <span className="truncate">Agent 面板</span>}
            </button>
        </aside>
    );
}
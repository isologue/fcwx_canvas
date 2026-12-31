"use client";

import { Gift, Grid3X3, Snowflake, Sparkles, Waves } from "lucide-react";
import { getSiteTheme, type SiteThemeId } from "@/lib/site-theme";
import { cn } from "@/lib/utils";
import { useSiteTheme } from "@/components/layout/site-theme-provider";
import styles from "./site-theme-decoration.module.css";

const motifIcons = { none: Grid3X3, fireworks: Sparkles, lanterns: Gift, snow: Snowflake, "dragon-boat": Waves };

export function SiteThemeBadge({ className }: { className?: string }) {
    const { themeId } = useSiteTheme();
    const theme = getSiteTheme(themeId);
    if (!theme.greeting) return null;
    const Icon = motifIcons[theme.motif];
    return (
        <span data-site-theme-badge className={cn("inline-flex shrink-0 items-center gap-1 rounded-full border px-2 py-1 text-[11px] font-medium normal-case tracking-normal", styles.badge, className)}>
            <Icon aria-hidden className="size-3" />
            {theme.greeting}
        </span>
    );
}

type Motif = ReturnType<typeof getSiteTheme>["motif"];

/** 单份矢量主题图形供首页、工作台空状态、库页标题及后台预览复用，不进入画布节点或结果卡片。 */
export function SiteThemeDecoration({ themeId: previewId, placement = "scene" }: { themeId?: SiteThemeId; placement?: "scene" | "corner" | "preview" } = {}) {
    const { themeId } = useSiteTheme();
    const { motif } = getSiteTheme(previewId ?? themeId);
    if (motif === "none") return null;
    const scene = placement === "scene";
    return (
        <svg aria-hidden data-theme-motif={motif} data-theme-placement={placement} className={cn(styles.decoration, placement === "corner" && styles.corner, placement === "preview" && styles.preview)} viewBox={scene ? "0 0 1200 760" : "0 0 320 190"} preserveAspectRatio={scene ? "xMidYMid slice" : "xMidYMid meet"} fill="none">
            {scene ? (
                <>
                    {[
                        { x: 1035, y: 120, scale: 1.15 },
                        { x: 170, y: 140, scale: .68 },
                        { x: 1095, y: 590, scale: .72 },
                    ].map(({ x, y, scale }, index) => <g key={x} transform={`translate(${x} ${y}) scale(${scale})`}><MotifShape motif={motif} delay={`${index * -2}s`} /></g>)}
                    {motif === "snow" ? <g stroke="currentColor" strokeWidth="1.4" opacity=".55">{[[82,420],[287,70],[940,340],[1160,280],[690,60],[1040,710]].map(([x,y],i)=><g key={x} transform={`translate(${x} ${y})`}><g className={styles.flake} style={{animationDelay:`${-i*1.1}s`}}><path d="M-9 0H9M0 -9V9M-6 -6L6 6M-6 6L6 -6" /></g></g>)}</g> : null}
                </>
            ) : (
                <>
                    <g transform="translate(239 74) scale(.83)"><MotifShape motif={motif} delay="-1s" /></g>
                    <g transform="translate(51 124) scale(.45)" opacity=".5"><MotifShape motif={motif} delay="-3s" /></g>
                </>
            )}
        </svg>
    );
}

function MotifShape({ motif, delay }: { motif: Motif; delay: string }) {
    if (motif === "fireworks") return <g className={styles.spark} style={{animationDelay:delay}} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M0 -54V-28M0 28V54M-54 0H-28M28 0H54M-38 -38L-20 -20M20 20L38 38M-38 38L-20 20M20 -20L38 -38"/><path d="M0 -15L5 -5L15 0L5 5L0 15L-5 5L-15 0L-5 -5Z" fill="currentColor" stroke="none"/><circle r="68" strokeDasharray="1 13" opacity=".65"/></g>;
    if (motif === "lanterns") return <g className={styles.lantern} style={{animationDelay:delay}} stroke="currentColor" strokeWidth="1.8" strokeLinecap="round"><path d="M0 -95V-50M-16 -50H16M-16 40H16M0 40V70"/><path d="M-16 -46C-70 -29 -70 21 -16 36H16C70 21 70 -29 16 -46Z" fill="currentColor" fillOpacity=".09"/><path d="M-12 -45C-36 -21 -36 12 -12 37M12 -45C36 -21 36 12 12 37" opacity=".7"/><path d="M-8 64V76M8 64V76"/></g>;
    if (motif === "snow") return <g stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><g className={styles.flake} style={{animationDelay:delay}}><path d="M0 -60V60M-52 -30L52 30M-52 30L52 -30M-14 -48L0 -34L14 -48M-14 48L0 34L14 48M-49 -14L-29 -17L-33 -37M49 14L29 17L33 37M-49 14L-29 17L-33 37M49 -14L29 -17L33 -37"/><circle r="11"/><circle r="70" strokeDasharray="1 16" opacity=".6"/></g><g stroke="var(--site-theme-secondary)" strokeWidth="1.5" opacity=".8"><path d="M-78 58Q-63 36 -38 28M-57 39l-23-2M-53 36l-2-17M-43 30l-1-13"/><circle cx="-68" cy="44" r="3" fill="currentColor"/></g></g>;
    if (motif === "dragon-boat") return <g stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round"><g className={styles.boat} style={{animationDelay:delay}}><path d="M-78 7Q-48 48 38 32Q61 28 71 6L-63 6Z" fill="currentColor" fillOpacity=".1"/><path d="M55 6Q44 -9 52 -29L62 -38L76 -35L85 -22L75 -18L64 -23L70 -10L62 6M61 -38l-8-12M69 -37l10-11M70 -28h2M-72 7l-7-16l-7 8"/><path d="M-58 17Q-5 27 55 16M-25 1l-8-23m32 23l-8-23m32 23l-8-23"/><path d="M-48 -40l18 -29l19 28Z" fill="currentColor" fillOpacity=".13"/><path d="M-48 -40l18 10l19-11M-30 -69v39M-42 -51l24 9"/></g><g className={styles.wave} style={{animationDelay:delay}} stroke="var(--site-theme-secondary)" opacity=".85"><path d="M-87 45q14-12 29 0t29 0t29 0t29 0t29 0t29 0M-70 58q14-9 29 0t29 0t29 0t29 0t29 0"/></g></g>;
    return null;
}

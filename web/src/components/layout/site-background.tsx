"use client";
import { useSiteTheme } from "@/components/layout/site-theme-provider";
import { SiteThemeDecoration } from "@/components/layout/site-theme-decoration";
import styles from "./workspace-shell.module.css";

/** Only the landing and fast creation shell use this layer; the canvas editor keeps its own grid. */
export function SiteBackground({ showMotif = false }: { showMotif?: boolean }) {
    const { themeId, backgrounds } = useSiteTheme();
    const background = backgrounds[themeId];
    return <div aria-hidden data-site-background className={styles.backdrop}>
        {background ? <><img data-site-wallpaper src={background} alt="" className={styles.wallpaper} fetchPriority="high" /><div className={styles.scrim} /></> : <><div className={styles.backdropWash} />{showMotif ? <SiteThemeDecoration /> : null}</>}
    </div>;
}

"use client";
import { useSiteTheme } from "@/components/layout/site-theme-provider";
import styles from "./composer-frame.module.css";

export function ComposerOrnament() {
    const { themeId } = useSiteTheme();
    if (themeId !== "new-year" && themeId !== "new-years-eve") return null;
    return <div aria-hidden className={styles.ornament}>
        <svg className={styles.cloud} viewBox="0 0 116 36" fill="none"><path d="M2 26c15 0 14-8 28-8 4-11 14-14 22-9 7-13 25-10 32 3 11-3 17 4 17 9 6 3 11 4 13 5H2Z" fill="var(--surface)" stroke="currentColor" strokeWidth="1.5"/><path d="M10 27h96M36 18c4 6 20 10 26 1 6-9-7-14-10-6-1 4 4 7 8 5M69 25c9-7 18-7 25-2" stroke="currentColor" strokeWidth="1.2" strokeLinecap="round"/></svg>
        <svg className={styles.knot} viewBox="0 0 54 50" fill="none"><path d="M2 8Q30 11 40 19M40 19C22 11 27 1 36 10C39 13 40 19 40 19ZM40 19C37 6 52 3 50 12Q48 17 40 19ZM40 19Q35 31 49 42M40 19Q44 31 36 43" stroke="currentColor" strokeWidth="1.7" strokeLinecap="round"/></svg>
    </div>;
}

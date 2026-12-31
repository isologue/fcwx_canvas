"use client";

import { useEffect, useRef } from "react";
import { reportedProgress } from "@/lib/workbench-progress";

/** 点阵流光；离屏、后台标签和减少动态效果时停止循环，只保留静态视觉。 */
export function DotMatrixLoader({ label, detail, progress, onDark = false, monochrome = false }: { label?: string; detail?: string; progress?: number; onDark?: boolean; monochrome?: boolean }) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const wrapRef = useRef<HTMLDivElement>(null);
    const actualProgress = reportedProgress(progress);

    useEffect(() => {
        const canvas = canvasRef.current;
        const wrap = wrapRef.current;
        if (!canvas || !wrap) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const gap = 16;
        const startedAt = performance.now();
        const preference = window.matchMedia("(prefers-reduced-motion: reduce)");
        let frame = 0;
        let lastFrame = 0;
        let visible = true;

        const paint = (now: number) => {
            const t = (now - startedAt) / 1000;
            const width = canvas.width / dpr;
            const height = canvas.height / dpr;
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, width, height);
            const cols = Math.floor(width / gap) + 1;
            const rows = Math.floor(height / gap) + 1;
            const startX = (width - (cols - 1) * gap) / 2;
            const startY = (height - (rows - 1) * gap) / 2;
            const maxDistance = Math.min(width, height) / 2 || 1;
            for (let i = 0; i < cols; i++) {
                for (let j = 0; j < rows; j++) {
                    const x = startX + i * gap;
                    const y = startY + j * gap;
                    const distance = Math.hypot(x - width / 2, y - height / 2) / maxDistance;
                    const wave = Math.sin(distance * 9 - t * 2.6);
                    const lift = Math.max(0, wave) * Math.max(0, 1 - distance * 0.65);
                    const radius = 0.8 + lift * 3;
                    const alpha = Math.min(1, 0.12 + lift * 0.85);
                    ctx.beginPath();
                    if (monochrome) {
                        const shade = onDark ? 220 : 160;
                        ctx.fillStyle = `rgba(${shade}, ${shade}, ${shade}, ${alpha})`;
                    } else {
                        const hue = (t * 36 + i * 7 + j * 5) % 360;
                        ctx.fillStyle = `hsla(${hue}, 68%, ${onDark ? 66 : 58}%, ${alpha})`;
                    }
                    ctx.arc(x, y, Math.max(0.4, radius), 0, Math.PI * 2);
                    ctx.fill();
                }
            }
        };
        const running = () => visible && !document.hidden && !preference.matches;
        const tick = (now: number) => {
            frame = 0;
            if (!running()) return;
            // 24fps 足够表达涟漪；多个结果并行时减少绘制成本。
            if (now - lastFrame >= 1000 / 24) {
                paint(now);
                lastFrame = now;
            }
            frame = requestAnimationFrame(tick);
        };
        const sync = () => {
            cancelAnimationFrame(frame);
            frame = 0;
            if (visible && !document.hidden) paint(preference.matches ? startedAt : performance.now());
            if (running()) frame = requestAnimationFrame(tick);
        };
        const resize = () => {
            // 布局尺寸不随父级 coverflow 的位移或缩放变化；变换后的 boundingRect 会导致点阵偏移。
            const width = Math.max(1, wrap.clientWidth);
            const height = Math.max(1, wrap.clientHeight);
            canvas.width = Math.floor(width * dpr);
            canvas.height = Math.floor(height * dpr);
            if (visible && !document.hidden) paint(preference.matches ? startedAt : performance.now());
        };
        resize();
        const observer = new ResizeObserver(resize);
        observer.observe(wrap);
        const intersection = typeof IntersectionObserver === "undefined" ? undefined : new IntersectionObserver(([entry]) => {
            visible = Boolean(entry?.isIntersecting);
            sync();
        });
        intersection?.observe(wrap);
        preference.addEventListener("change", sync);
        document.addEventListener("visibilitychange", sync);
        sync();

        return () => {
            cancelAnimationFrame(frame);
            observer.disconnect();
            intersection?.disconnect();
            preference.removeEventListener("change", sync);
            document.removeEventListener("visibilitychange", sync);
        };
    }, [monochrome, onDark]);

    return (
        <div ref={wrapRef} className="relative flex size-full items-center justify-center overflow-hidden">
            <canvas ref={canvasRef} aria-hidden data-dot-matrix className="pointer-events-none absolute inset-0 size-full" />
            {label || detail ? (
                <div className="pointer-events-none absolute inset-x-3 top-3 flex flex-col items-center gap-1">
                    {label ? (
                        <span className={`rounded-full border px-2.5 py-0.5 text-center text-xs ${onDark ? "border-white/20 bg-black/50 text-white/80" : "border-line bg-surface/90 text-fg-muted"}`}>{label}</span>
                    ) : null}
                    {detail ? (
                        <span className={`rounded-full px-2 py-0.5 text-[11px] tabular-nums ${onDark ? "bg-black/40 text-white/55" : "bg-surface/80 text-fg-faint"}`}>{detail}</span>
                    ) : null}
                </div>
            ) : null}
            {actualProgress !== undefined ? (
                <div className={`pointer-events-none absolute inset-x-5 bottom-4 mx-auto max-w-[220px] rounded-full border p-1.5 ${onDark ? "border-white/20 bg-black/50" : "border-line bg-surface/90"}`}>
                    <div role="progressbar" aria-label="生成进度" aria-valuemin={0} aria-valuemax={100} aria-valuenow={actualProgress} className={`h-1 overflow-hidden rounded-full ${onDark ? "bg-white/15" : "bg-subtle"}`}>
                        <div className={`h-full rounded-full motion-safe:transition-[width] motion-safe:duration-300 ${onDark ? "bg-white/90" : "bg-site-theme-accent"}`} style={{ width: `${actualProgress}%` }} />
                    </div>
                </div>
            ) : null}
        </div>
    );
}

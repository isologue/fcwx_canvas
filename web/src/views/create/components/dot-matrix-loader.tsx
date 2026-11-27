"use client";

import { useEffect, useRef } from "react";

/**
 * 点阵流光加载动画：一圈彩色光波从中心向外扩散，点的大小和透明度跟着波动。
 * 用 canvas 画，几百上千个点也只有一次绘制，不会拖慢页面。
 */
export function DotMatrixLoader({ label, detail, progress, onDark = false }: { label?: string; detail?: string; progress?: number; onDark?: boolean }) {
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const wrapRef = useRef<HTMLDivElement>(null);

    useEffect(() => {
        const canvas = canvasRef.current;
        const wrap = wrapRef.current;
        if (!canvas || !wrap) return;
        const ctx = canvas.getContext("2d");
        if (!ctx) return;

        const dpr = Math.min(window.devicePixelRatio || 1, 2);
        const GAP = 16;
        const startedAt = performance.now();
        let frame = 0;

        const resize = () => {
            const rect = wrap.getBoundingClientRect();
            const width = Math.max(1, rect.width);
            const height = Math.max(1, rect.height);
            canvas.width = Math.floor(width * dpr);
            canvas.height = Math.floor(height * dpr);
            canvas.style.width = `${width}px`;
            canvas.style.height = `${height}px`;
        };
        resize();
        const observer = new ResizeObserver(resize);
        observer.observe(wrap);

        const draw = (now: number) => {
            const t = (now - startedAt) / 1000;
            const width = canvas.width / dpr;
            const height = canvas.height / dpr;
            ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
            ctx.clearRect(0, 0, width, height);

            const cols = Math.ceil(width / GAP) + 1;
            const rows = Math.ceil(height / GAP) + 1;
            const centerX = width / 2;
            const centerY = height / 2;
            const maxDistance = Math.hypot(centerX, centerY) || 1;

            for (let i = 0; i < cols; i++) {
                for (let j = 0; j < rows; j++) {
                    const x = i * GAP;
                    const y = j * GAP;
                    const distance = Math.hypot(x - centerX, y - centerY) / maxDistance;
                    // 中心向外扩散的涟漪
                    const wave = Math.sin(distance * 9 - t * 2.6);
                    const lift = Math.max(0, wave) * (1 - distance * 0.65);
                    const radius = 0.8 + lift * 3;
                    const alpha = 0.12 + lift * 0.85;
                    // 色相随时间与位置流动，形成彩虹渐变
                    const hue = (t * 55 + i * 7 + j * 5) % 360;
                    ctx.beginPath();
                    ctx.fillStyle = `hsla(${hue}, 88%, ${onDark ? 66 : 58}%, ${Math.min(1, alpha)})`;
                    ctx.arc(x, y, Math.max(0.4, radius), 0, Math.PI * 2);
                    ctx.fill();
                }
            }
            frame = requestAnimationFrame(draw);
        };
        frame = requestAnimationFrame(draw);

        return () => {
            cancelAnimationFrame(frame);
            observer.disconnect();
        };
    }, [onDark]);

    return (
        <div ref={wrapRef} className="relative flex size-full items-center justify-center overflow-hidden">
            <canvas ref={canvasRef} className="pointer-events-none absolute inset-0" />
            {label || detail ? (
                <div className="absolute inset-x-3 top-3 flex flex-col items-center gap-1">
                    {label ? (
                        <span className={`rounded-full border px-2.5 py-0.5 text-center text-xs ${onDark ? "border-white/20 bg-black/50 text-white/80" : "border-line bg-surface/90 text-fg-muted"}`}>{label}</span>
                    ) : null}
                    {detail ? (
                        <span className={`rounded-full px-2 py-0.5 text-[11px] tabular-nums ${onDark ? "bg-black/40 text-white/55" : "bg-surface/80 text-fg-faint"}`}>{detail}</span>
                    ) : null}
                </div>
            ) : null}
            {typeof progress === "number" && progress > 0 ? (
                <div className={`absolute bottom-3 right-3 rounded-full border px-2.5 py-0.5 text-xs shadow-sm ${onDark ? "border-white/20 bg-black/50 text-white/80" : "border-line bg-surface/85 text-fg-muted"}`}>
                    {Math.round(progress)}%
                </div>
            ) : null}
        </div>
    );
}

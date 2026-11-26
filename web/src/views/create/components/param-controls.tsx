"use client";

import { useEffect, useRef, useState } from "react";
import { Dropdown, Popover } from "antd";
import { ChevronDown } from "lucide-react";
import { motion } from "motion/react";

export type ParamOption = { value: string; label: string };

const SEGMENT_WIDTH = 24;
const THUMB_SIZE = 18;
const COLLAPSE_DELAY_MS = 450;

/**
 * 分段滑块胶囊：平时只显示当前值，点一下才展开滑块。
 * 展开后可在轨道上点击或拖动切换，选完自动收回。
 */
export function SliderPill({ options, value, onChange, ariaLabel }: { options: ParamOption[]; value: string; onChange: (value: string) => void; ariaLabel: string }) {
    const rootRef = useRef<HTMLDivElement>(null);
    const trackRef = useRef<HTMLDivElement>(null);
    const collapseTimer = useRef<number | null>(null);
    const [expanded, setExpanded] = useState(false);
    const index = Math.max(0, options.findIndex((option) => option.value === value));
    const current = options[index];
    const trackWidth = options.length * SEGMENT_WIDTH;

    const collapseSoon = () => {
        if (collapseTimer.current) window.clearTimeout(collapseTimer.current);
        collapseTimer.current = window.setTimeout(() => setExpanded(false), COLLAPSE_DELAY_MS);
    };

    useEffect(() => {
        if (!expanded) return;
        const onPointerDown = (event: PointerEvent) => {
            if (rootRef.current && !rootRef.current.contains(event.target as Node)) setExpanded(false);
        };
        document.addEventListener("pointerdown", onPointerDown);
        return () => document.removeEventListener("pointerdown", onPointerDown);
    }, [expanded]);

    useEffect(() => () => {
        if (collapseTimer.current) window.clearTimeout(collapseTimer.current);
    }, []);

    const commitFromClientX = (clientX: number) => {
        const rect = trackRef.current?.getBoundingClientRect();
        if (!rect || !rect.width) return;
        const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
        const next = options[Math.round(ratio * (options.length - 1))];
        if (next && next.value !== value) onChange(next.value);
    };

    return (
        <div ref={rootRef} className="flex h-7 select-none items-center rounded-full border border-line" title={ariaLabel}>
            <button
                type="button"
                onClick={() => setExpanded((open) => !open)}
                aria-expanded={expanded}
                aria-label={ariaLabel}
                className="flex h-7 shrink-0 items-center gap-1 rounded-full px-2.5"
            >
                <span className="min-w-[1.5rem] text-left text-xs text-fg-muted">{current?.label}</span>
                <ChevronDown className={`size-3 shrink-0 text-fg-muted opacity-60 transition-transform ${expanded ? "rotate-180" : ""}`} />
            </button>
            <motion.div
                initial={false}
                animate={{ width: expanded ? trackWidth : 0, opacity: expanded ? 1 : 0 }}
                transition={{ type: "spring", stiffness: 420, damping: 40 }}
                className="flex h-5 items-center overflow-clip"
                style={{ pointerEvents: expanded ? "auto" : "none" }}
            >
                <div
                    ref={trackRef}
                    role="slider"
                    aria-label={ariaLabel}
                    aria-valuemin={0}
                    aria-valuemax={options.length - 1}
                    aria-valuenow={index}
                    aria-valuetext={current?.label}
                    draggable={false}
                    tabIndex={0}
                    className="relative mr-1.5 flex h-5 shrink-0 cursor-pointer touch-none select-none items-center rounded-full bg-subtle"
                    style={{ width: trackWidth }}
                    onDragStart={(event) => event.preventDefault()}
                    onPointerDown={(event) => {
                        // 防止拖滑块时触发文本选中或页面级拖拽（会误触发参考图的拖入状态）。
                        event.preventDefault();
                        event.currentTarget.setPointerCapture(event.pointerId);
                        commitFromClientX(event.clientX);
                    }}
                    onPointerMove={(event) => {
                        if (event.buttons === 1) commitFromClientX(event.clientX);
                    }}
                    onPointerUp={collapseSoon}
                    onKeyDown={(event) => {
                        if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                        event.preventDefault();
                        const next = index + (event.key === "ArrowRight" ? 1 : -1);
                        if (options[next]) onChange(options[next].value);
                    }}
                >
                    <span className="absolute inset-y-0 left-0 rounded-full bg-accent-solid transition-[width] duration-300" style={{ width: index * SEGMENT_WIDTH + SEGMENT_WIDTH / 2 }} />
                    {options.map((option, i) => (
                        <span key={option.value} className={`absolute size-1 rounded-full ${i <= index ? "bg-accent-solid-fg/50" : "bg-line-strong"}`} style={{ left: i * SEGMENT_WIDTH + SEGMENT_WIDTH / 2 - 2 }} />
                    ))}
                    <motion.span
                        className="pointer-events-none absolute rounded-full border border-line bg-white shadow-sm"
                        style={{ width: THUMB_SIZE, height: THUMB_SIZE }}
                        animate={{ left: index * SEGMENT_WIDTH + SEGMENT_WIDTH / 2 - THUMB_SIZE / 2 }}
                        transition={{ type: "spring", stiffness: 520, damping: 38 }}
                    />
                </div>
            </motion.div>
        </div>
    );
}

/** 比例选择：弹出网格，每个选项用线框示意实际宽高。 */
export function AspectPill({ options, value, onChange }: { options: ParamOption[]; value: string; onChange: (value: string) => void }) {
    const current = options.find((option) => option.value === value)?.label ?? value;
    return (
        <Popover
            trigger="click"
            placement="top"
            arrow={{ pointAtCenter: true }}
            content={
                <div className="grid grid-cols-4 gap-1.5">
                    {options.map((option) => (
                        <button
                            key={option.value}
                            type="button"
                            onClick={() => onChange(option.value)}
                            className={`flex w-16 flex-col items-center gap-1.5 rounded-lg border py-2 transition ${option.value === value ? "border-fg bg-surface-hover" : "border-line hover:border-line-strong"}`}
                        >
                            <span className="flex size-6 items-center justify-center">
                                <AspectGlyph ratio={option.value} />
                            </span>
                            <span className="text-xs text-fg">{option.label}</span>
                        </button>
                    ))}
                </div>
            }
        >
            <button type="button" className="flex h-7 items-center gap-1 rounded-full border border-line px-2.5 text-xs transition hover:bg-surface-hover">
                <span className="flex size-3 shrink-0 items-center justify-center">
                    <AspectGlyph ratio={value} />
                </span>
                <span className="text-fg-muted">{current}</span>
                <ChevronDown className="size-3 shrink-0 text-fg-muted opacity-60" />
            </button>
        </Popover>
    );
}

function AspectGlyph({ ratio }: { ratio: string }) {
    if (!ratio.includes(":")) return <span className="size-1.5 rounded-full bg-fg-faint" />;
    const [w, h] = ratio.split(":").map(Number);
    if (!w || !h) return <span className="size-1.5 rounded-full bg-fg-faint" />;
    const MAX = 20;
    const width = w >= h ? MAX : (MAX * w) / h;
    const height = w >= h ? (MAX * h) / w : MAX;
    return <span className="border border-fg" style={{ width, height }} />;
}

/** 张数：直接输入，范围 1–500。 */
export function CountPill({ value, onChange }: { value: number; onChange: (value: number) => void }) {
    return (
        <div className="flex h-7 items-center gap-1 rounded-full border border-line px-2.5">
            <input
                type="number"
                min={1}
                max={500}
                value={value}
                aria-label="生成张数"
                onChange={(event) => {
                    const next = Math.round(Number(event.target.value));
                    onChange(Number.isFinite(next) ? Math.min(500, Math.max(1, next)) : 1);
                }}
                className="w-7 bg-transparent text-center text-xs text-fg outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
            />
            <span className="text-xs text-fg-muted">张</span>
        </div>
    );
}

/** 创作类型：一个胶囊，点击切换。 */
export function ModePill({ modes, value, onChange }: { modes: Array<{ key: string; label: string }>; value: string; onChange: (value: string) => void }) {
    const current = modes.find((mode) => mode.key === value);
    return (
        <Dropdown
            trigger={["click"]}
            arrow={{ pointAtCenter: true }}
            menu={{
                items: modes.map((mode) => ({ key: mode.key, label: mode.label })),
                selectable: true,
                selectedKeys: [value],
                onClick: ({ key }) => onChange(key),
            }}
        >
            <button type="button" className="flex h-7 items-center gap-1 rounded-full bg-accent-solid px-2.5 text-xs">
                <span className="text-accent-solid-fg">{current?.label}</span>
                <ChevronDown className="size-3 shrink-0 text-accent-solid-fg opacity-80" />
            </button>
        </Dropdown>
    );
}

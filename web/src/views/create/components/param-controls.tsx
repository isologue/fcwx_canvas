"use client";

import { useEffect, useRef, useState } from "react";
import { Dropdown, Popover, Tooltip } from "antd";
import type { ReactNode } from "react";
import { ChevronDown, SlidersHorizontal } from "lucide-react";
import { motion } from "motion/react";

export type ParamOption = { value: string; label: string };

const SEGMENT_WIDTH = 24;
const THUMB_SIZE = 18;
const COLLAPSE_DELAY_MS = 450;

export type CompactParamGroup = {
    label: string;
    value: string;
    options: ParamOption[];
    onChange: (value: string) => void;
};

/**
 * 窄窗口下的「参数」胶囊：把放不下的参数收进一个气泡里。
 * 用直接的按钮选择，不再嵌套 Popover，避免点一下参数就把外层气泡关掉。
 */
export function CompactParamsPill({ groups, extra }: { groups: CompactParamGroup[]; extra?: ReactNode }) {
    if (!groups.length && !extra) return null;
    return (
        <Popover
            trigger="click"
            placement="topLeft"
            arrow={{ pointAtCenter: true }}
            content={
                <div className="flex w-[340px] flex-col gap-3">
                    {groups.map((group) => (
                        <div key={group.label}>
                            <div className="mb-1.5 text-xs text-fg-muted">{group.label}</div>
                            <div className="flex flex-wrap gap-1">
                                {group.options.map((option) => (
                                    <button
                                        key={option.value}
                                        type="button"
                                        onClick={() => group.onChange(option.value)}
                                        className={`rounded-full border px-2.5 py-1 text-xs transition ${option.value === group.value ? "border-fg bg-surface-hover text-fg" : "border-line text-fg-muted hover:bg-surface-hover hover:text-fg"}`}
                                    >
                                        {option.label}
                                    </button>
                                ))}
                            </div>
                        </div>
                    ))}
                    {extra}
                </div>
            }
        >
            <button type="button" aria-label="更多参数" className="flex h-7 items-center gap-1 rounded-full border border-line px-2.5 text-xs transition hover:bg-surface-hover">
                <SlidersHorizontal className="size-3.5 text-fg-muted" />
                <span className="text-fg-muted">参数</span>
                <ChevronDown className="size-3 shrink-0 text-fg-muted opacity-60" />
            </button>
        </Popover>
    );
}
/**
 * 分段滑块胶囊：平时只显示当前值，点击后在气泡里展开滑块。
 * 展开后可在轨道上点击或拖动切换，选完自动关闭。
 */
export function SliderPill({
    options,
    value,
    onChange,
    ariaLabel,
    hint,
}: {
    options: ParamOption[];
    value: string;
    onChange: (value: string) => void;
    ariaLabel: string;
    /** 悬停提示：拿到当前值和它的显示名，返回一句说明。 */
    hint?: (value: string, label: string) => string;
}) {
    const trackRef = useRef<HTMLDivElement>(null);
    const closeTimer = useRef<number | null>(null);
    const [open, setOpen] = useState(false);
    // 拖动时关闭过渡动画，并固定左侧数值宽度，避免轨道随文字宽度移动而抖动。
    const [dragging, setDragging] = useState(false);
    const foundIndex = options.findIndex((option) => option.value === value);
    const index = Math.max(0, foundIndex);
    // 配置里可能存着不在选项里的值（例如历史默认 720），这时按原值显示，别假装成第一项。
    const current = foundIndex >= 0 ? options[index] : { value, label: /^\d+$/.test(value) ? `${value}p` : value };
    const trackWidth = options.length * SEGMENT_WIDTH;
    // 用最长的选项做隐藏占位，保证胶囊按钮本身宽度不随当前值变化（否则气泡锚点会跟着左右跳）。
    const widestLabel = options.reduce((longest, option) => (option.label.length > longest.length ? option.label : longest), "");

    const closeSoon = () => {
        if (closeTimer.current) window.clearTimeout(closeTimer.current);
        closeTimer.current = window.setTimeout(() => setOpen(false), COLLAPSE_DELAY_MS);
    };

    useEffect(() => () => {
        if (closeTimer.current) window.clearTimeout(closeTimer.current);
    }, []);

    const commitFromClientX = (clientX: number) => {
        const rect = trackRef.current?.getBoundingClientRect();
        if (!rect || !rect.width) return;
        const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width));
        const next = options[Math.round(ratio * (options.length - 1))];
        if (next && next.value !== value) onChange(next.value);
    };

    const popover = (
        <Popover
            trigger="click"
            placement="top"
            arrow={{ pointAtCenter: true }}
            open={open}
            onOpenChange={setOpen}
            content={
                <div className="flex select-none items-center gap-2 px-0.5 py-0.5">
                    <span className="w-16 shrink-0 truncate text-right text-xs text-fg-muted" title={current?.label}>
                        {current?.label}
                    </span>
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
                        className="relative flex h-5 shrink-0 cursor-pointer touch-none select-none items-center rounded-full bg-subtle outline-none"
                        style={{ width: trackWidth }}
                        onDragStart={(event) => event.preventDefault()}
                        onPointerDown={(event) => {
                            // 防止拖滑块时触发文本选中或页面级拖拽（会误触发参考图的拖入状态）。
                            event.preventDefault();
                            setDragging(true);
                            event.currentTarget.setPointerCapture(event.pointerId);
                            commitFromClientX(event.clientX);
                        }}
                        onPointerMove={(event) => {
                            if (event.buttons === 1) commitFromClientX(event.clientX);
                        }}
                        onPointerUp={() => {
                            setDragging(false);
                            closeSoon();
                        }}
                        onPointerCancel={() => setDragging(false)}
                        onKeyDown={(event) => {
                            if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
                            event.preventDefault();
                            const next = index + (event.key === "ArrowRight" ? 1 : -1);
                            if (options[next]) onChange(options[next].value);
                        }}
                    >
                        <span className={`absolute inset-y-0 left-0 rounded-full bg-accent-solid ${dragging ? "transition-none" : "transition-[width] duration-300"}`} style={{ width: index * SEGMENT_WIDTH + SEGMENT_WIDTH / 2 }} />
                        {options.map((option, i) => (
                            <span key={option.value} className={`absolute size-1 rounded-full ${i <= index ? "bg-accent-solid-fg/50" : "bg-line-strong"}`} style={{ left: i * SEGMENT_WIDTH + SEGMENT_WIDTH / 2 - 2 }} />
                        ))}
                        <motion.span
                            className="pointer-events-none absolute rounded-full border border-line bg-white shadow-sm"
                            style={{ width: THUMB_SIZE, height: THUMB_SIZE }}
                            animate={{ left: index * SEGMENT_WIDTH + SEGMENT_WIDTH / 2 - THUMB_SIZE / 2 }}
                            transition={dragging ? { duration: 0 } : { type: "spring", stiffness: 520, damping: 38 }}
                        />
                    </div>
                </div>
            }
        >
            <button type="button" aria-label={ariaLabel} title={current?.label} className="flex h-7 items-center gap-1 rounded-full border border-line px-2.5 text-xs transition hover:bg-surface-hover">
                <span className="grid min-w-0">
                    <span className="invisible col-start-1 row-start-1 truncate text-xs" aria-hidden>
                        {widestLabel}
                    </span>
                    <span className="col-start-1 row-start-1 truncate text-xs text-fg-muted">{current?.label}</span>
                </span>
                <ChevronDown className="size-3 shrink-0 text-fg-muted opacity-60" />
            </button>
        </Popover>
    );

    // 悬停说明用 Tooltip 包在 Popover 外面：套在里面的话 Popover 会拦掉 hover 事件。
    if (!hint) return popover;
    return (
        <Tooltip
            title={<span className="block max-w-[260px] leading-5">{hint(value, current?.label || "")}</span>}
            placement="top"
            mouseEnterDelay={0.35}
            open={open ? false : undefined}
        >
            <span className="inline-flex">{popover}</span>
        </Tooltip>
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
                                <AspectGlyph ratio={option.value} max={20} />
                            </span>
                            <span className="text-xs text-fg">{option.label}</span>
                        </button>
                    ))}
                </div>
            }
        >
            <button type="button" className="flex h-7 items-center gap-1 rounded-full border border-line px-2.5 text-xs transition hover:bg-surface-hover">
                <span className="flex size-3.5 shrink-0 items-center justify-center">
                    <AspectGlyph ratio={value} max={13} />
                </span>
                <span className="text-fg-muted">{current}</span>
                <ChevronDown className="size-3 shrink-0 text-fg-muted opacity-60" />
            </button>
        </Popover>
    );
}

/** 用线框示意宽高比。max 必须不超过外层容器，否则会被 flex 压成别的形状。 */
function AspectGlyph({ ratio, max = 20 }: { ratio: string; max?: number }) {
    if (!ratio.includes(":")) return <span className="size-1.5 rounded-full bg-fg-faint" />;
    const [w, h] = ratio.split(":").map(Number);
    if (!w || !h) return <span className="size-1.5 rounded-full bg-fg-faint" />;
    const width = w >= h ? max : (max * w) / h;
    const height = w >= h ? (max * h) / w : max;
    return <span className="shrink-0 border border-fg" style={{ width, height }} />;
}

/** 张数：可清空重填，失焦或回车时收敛到 1–500，空值回填 1。 */
export function CountPill({ value, onChange }: { value: number; onChange: (value: number) => void }) {
    const [draft, setDraft] = useState(String(value));
    const [editing, setEditing] = useState(false);

    // 外部改动（比如切历史会话）在非编辑状态下同步回输入框。
    useEffect(() => {
        if (!editing) setDraft(String(value));
    }, [value, editing]);

    const commit = () => {
        const parsed = Math.round(Number(draft));
        const next = Number.isFinite(parsed) && parsed > 0 ? Math.min(500, parsed) : 1;
        setDraft(String(next));
        if (next !== value) onChange(next);
    };

    return (
        <div className="flex h-7 items-center gap-1 rounded-full border border-line px-2.5">
            <input
                type="text"
                inputMode="numeric"
                value={draft}
                aria-label="生成张数"
                onFocus={() => setEditing(true)}
                onChange={(event) => setDraft(event.target.value.replace(/\D/g, "").slice(0, 3))}
                onBlur={() => {
                    setEditing(false);
                    commit();
                }}
                onKeyDown={(event) => {
                    if (event.key === "Enter") event.currentTarget.blur();
                }}
                className="w-7 bg-transparent text-center text-xs text-fg outline-none"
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

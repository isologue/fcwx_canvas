"use client";

import { useEffect, useState } from "react";
import { Dropdown, Popover, Tooltip } from "antd";
import type { ReactNode } from "react";
import { Check, ChevronDown, SlidersHorizontal } from "lucide-react";

export type ParamOption = { value: string; label: string };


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
    const foundIndex = options.findIndex((option) => option.value === value);
    // 配置里可能存着不在选项里的值（例如历史默认 720），这时按原值显示，别假装成第一项。
    const current = foundIndex >= 0 ? options[foundIndex] : { value, label: /^\d+$/.test(value) ? `${value}p` : value };

    const popover = (
        <Popover
            trigger="click"
            placement="top"
            arrow={{ pointAtCenter: true }}
            content={
                <div className="flex w-56 flex-col gap-0.5">
                    {options.map((option) => {
                        const selected = option.value === value;
                        return (
                            <button
                                key={option.value}
                                type="button"
                                onClick={() => onChange(option.value)}
                                className={`flex items-center justify-between rounded-md px-2 py-1.5 text-left text-xs transition ${selected ? "bg-surface-hover font-medium text-fg" : "text-fg-muted hover:bg-surface-hover hover:text-fg"}`}
                            >
                                <span>{option.label}</span>
                                {selected ? <Check className="size-3.5 shrink-0 text-fg" /> : null}
                            </button>
                        );
                    })}
                </div>
            }
        >
            <button type="button" aria-label={ariaLabel} title={current?.label} className="flex h-7 items-center gap-1 rounded-full border border-line px-2.5 text-xs transition hover:bg-surface-hover">
                <span className="text-fg-faint">{ariaLabel}</span>
                <span className="max-w-[7rem] truncate text-fg-muted">{current?.label}</span>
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
            <button type="button" aria-label="比例" className="flex h-7 items-center gap-1 rounded-full border border-line px-2.5 text-xs transition hover:bg-surface-hover">
                <span className="text-fg-faint">比例</span>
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
            <span className="text-xs text-fg-faint">张数</span>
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

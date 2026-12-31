"use client";

import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { Button, Input, InputNumber, Popover, Select, Switch } from "antd";
import { SlidersHorizontal } from "lucide-react";
import type { MidjourneySpeed } from "@/stores/use-config-store";
import { midjourneySpeedLabel } from "@/lib/midjourney-actions";

/** Midjourney 可配置的参数。空值表示不追加。 */
export type MjParams = {
    ar?: string;
    s?: number | null;
    q?: number | null;
    chaos?: number | null;
    seed?: number | null;
    weird?: number | null;
    iw?: number | null;
    no?: string;
    /** 版本：`v 8.2` / `v 9` / `v 7` / `v 8.1` / `niji 8` / `niji 7`；空表示不指定（网关默认 V8.2）。 */
    version?: string;
    raw?: boolean;
    tile?: boolean;
    hd?: boolean;
    sd?: boolean;
    thinking?: boolean;
    thinkingOff?: boolean;
    draft?: boolean;
    personalization?: string;
};

const AR_OPTIONS = [
    { value: "", label: "不指定" },
    { value: "1:1", label: "1:1" },
    { value: "4:3", label: "4:3" },
    { value: "3:4", label: "3:4" },
    { value: "16:9", label: "16:9" },
    { value: "9:16", label: "9:16" },
    { value: "2:3", label: "2:3" },
    { value: "3:2", label: "3:2" },
    { value: "21:9", label: "21:9" },
];

// 只管理这些参数；提示词里的其它内容（包括手写的 --sref / --cref 等）保持原样。
const QUALITY_OPTIONS = [
    { value: "", label: "不指定" },
    { value: "0.25", label: "0.25" },
    { value: "0.5", label: "0.5" },
    { value: "1", label: "1" },
    { value: "2", label: "2" },
    { value: "4", label: "4" },
];

const VERSION_OPTIONS = [
    { value: "", label: "默认 V8.2（支持 U/V 动作）" },
    { value: "v 8.2", label: "V8.2（显式 --v 8.2）" },
    { value: "v 8.1", label: "V8.1" },
    { value: "v 9", label: "V9（HD / 思考 / 草稿 / 续作）" },
    { value: "v 7", label: "V7" },
    { value: "niji 8", label: "Niji 8" },
    { value: "niji 7", label: "Niji 7" },
];
// AnyModelX 新版协议：V9 也支持原生 HD。
const NATIVE_HD_VERSIONS = new Set(["v 8.1", "v 8.2", "v 9", "niji 8"]);

const VALUE_FLAGS = ["ar", "s", "q", "chaos", "seed", "weird", "iw"] as const;
const VALUE_FLAG_ALIASES: Record<(typeof VALUE_FLAGS)[number], string> = {
    ar: "ar|aspect", s: "s|stylize", q: "q|quality", chaos: "chaos|c", seed: "seed", weird: "weird|w", iw: "iw",
};
const BOOL_FLAGS = ["raw", "tile", "hd", "sd", "draft"] as const;

function numberOrNull(value: number | null | undefined): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 从提示词末尾解析出我们管理的 MJ 参数，供气泡回显。 */
export function parseMjParams(prompt: string): MjParams {
    const params: MjParams = {};
    for (const flag of VALUE_FLAGS) {
        const match = prompt.match(new RegExp(`(?:^|\\s)--(?:${VALUE_FLAG_ALIASES[flag]})(?:\\s+|=)(\\S+)`, "i"));
        if (!match) continue;
        const value = match[1].trim();
        if (flag === "ar") params.ar = value;
        else if (flag === "s") params.s = Number(value);
        else if (flag === "q") params.q = Number(value);
        else if (flag === "chaos") params.chaos = Number(value);
        else if (flag === "seed") params.seed = Number(value);
        else if (flag === "weird") params.weird = Number(value);
        else if (flag === "iw") params.iw = Number(value);
    }
    params.raw = /(^|\s)--raw(\s|$)/.test(prompt);
    params.tile = /(^|\s)--tile(\s|$)/.test(prompt);
    params.hd = /(^|\s)--hd(\s|$)/i.test(prompt);
    if (/(^|\s)--sd(\s|$)/i.test(prompt)) params.sd = true;
    if (/(^|\s)--draft(\s|$)/i.test(prompt)) params.draft = true;
    const thinking = prompt.match(/(?:^|\s)--thinking(?:\s+0(?=\s|$)|=0(?=\s|$)|(?=\s|$))/i);
    if (thinking) {
        if (/0$/.test(thinking[0])) params.thinkingOff = true;
        else params.thinking = true;
    }
    const personalization = prompt.match(/(?:^|\s)--(?:p|profile)(?:\s+|=)([^\s-][^\s]*)/i);
    if (personalization) params.personalization = personalization[1];
    const noMatch = prompt.match(/(^|\s)--no\s+([^-]+)/);
    if (noMatch) params.no = noMatch[2].trim();
    // --version 等价于 --v；--niji 单独记成 niji 版本。两者只应有一个。
    const versionMatch = prompt.match(/(^|\s)--(?:version|v)(?:\s+|=)(\S+)/i);
    if (versionMatch) params.version = `v ${versionMatch[2]}`;
    const nijiMatch = prompt.match(/(^|\s)--niji(?:\s+|=)(\S+)/i);
    if (nijiMatch) params.version = `niji ${nijiMatch[2]}`;
    return params;
}

/** 去掉提示词里由气泡管理的 MJ 参数，避免重复追加。 */
export function stripMjParams(prompt: string): string {
    let text = prompt;
    for (const flag of VALUE_FLAGS) {
        text = text.replace(new RegExp(`\\s*--(?:${VALUE_FLAG_ALIASES[flag]})(?:\\s+|=)\\S+`, "gi"), "");
    }
    // 版本由气泡管理：--v / --version / --niji 统一去掉后按当前选择重新追加，避免切换版本时残留旧参数。
    text = text.replace(/\s*--(?:version|v)(?:\s+\S+|=\S+)/gi, "");
    text = text.replace(/\s*--niji(?:\s+\S+|=\S+)/gi, "");
    text = text.replace(new RegExp(`\\s*--(?:${BOOL_FLAGS.join("|")})\\b`, "gi"), "");
    text = text.replace(/\s*--thinking(?:=0|\s+0(?=\s|$))?(?=\s|$)/gi, "");
    text = text.replace(/\s*--(?:profile|p)(?:\s+|=)[^\s-][^\s]*/gi, "");
    // --no 的值一直延伸到下一个 -- 参数或结尾，中间允许中文和空格。
    text = text.replace(/\s*--no\s+[^-]*/g, (match) => {
        const tail = match.match(/-{2,}\s*$/)?.[0] || "";
        return tail;
    });
    return text.replace(/\s{2,}/g, " ").trim();
}

/** 把参数拼成追加到提示词末尾的字符串。 */
export function buildMjParamsSuffix(params: MjParams): string {
    const parts: string[] = [];
    if (params.ar) parts.push(`--ar ${params.ar}`);
    if (params.version) parts.push(`--${params.version}`);
    if (numberOrNull(params.s) !== null) parts.push(`--s ${params.s}`);
    if (numberOrNull(params.q) !== null) parts.push(`--q ${params.q}`);
    if (numberOrNull(params.chaos) !== null) parts.push(`--chaos ${params.chaos}`);
    if (numberOrNull(params.seed) !== null) parts.push(`--seed ${params.seed}`);
    if (numberOrNull(params.weird) !== null) parts.push(`--weird ${params.weird}`);
    if (numberOrNull(params.iw) !== null) parts.push(`--iw ${params.iw}`);
    const no = (params.no || "").trim();
    if (no) parts.push(`--no ${no}`);
    if (params.raw) parts.push("--raw");
    if (params.tile) parts.push("--tile");
    if (params.hd) parts.push("--hd");
    else if (params.sd) parts.push("--sd");
    if (params.thinking) parts.push("--thinking");
    else if (params.thinkingOff) parts.push("--thinking 0");
    if (params.draft) parts.push("--draft");
    if (params.personalization?.trim()) parts.push(`--p ${params.personalization.trim()}`);
    return parts.join(" ");
}

export function countMjParams(params: MjParams): number {
    return buildMjParamsSuffix(params) ? buildMjParamsSuffix(params).split(/\s+--/).length : 0;
}

function updatePrompt(prompt: string, params: MjParams): string {
    const base = stripMjParams(prompt);
    const suffix = buildMjParamsSuffix(params);
    return suffix ? `${base}${base ? " " : ""}${suffix}` : base;
}

function MjField({ label, flag, hint, children }: { label: string; flag: string; hint: string; children: ReactNode }) {
    return (
        <label className="flex min-w-0 flex-col gap-1">
            <span className="flex items-center justify-between gap-2 text-xs text-fg-muted">
                <span>{label}</span>
                <span className="shrink-0 text-fg-faint">{flag}</span>
            </span>
            {children}
            <span className="text-[10px] leading-4 text-fg-faint">{hint}</span>
        </label>
    );
}

function MjToggle({
    label,
    flag,
    hint,
    checked,
    onChange,
    className = "",
}: {
    label: string;
    flag: string;
    hint?: string;
    checked: boolean;
    onChange: (checked: boolean) => void;
    className?: string;
}) {
    return (
        <div className={`flex items-center justify-between rounded-md border border-line px-2.5 py-1.5 ${className}`}>
            <div className="min-w-0">
                <div className="flex items-center gap-1.5 text-xs text-fg-muted">
                    <span>{label}</span>
                    <span className="text-fg-faint">{flag}</span>
                </div>
                {hint ? <div className="mt-0.5 text-[10px] leading-4 text-fg-faint">{hint}</div> : null}
            </div>
            <Switch size="small" checked={checked} onChange={onChange} />
        </div>
    );
}
/**
 * Midjourney 参数气泡：配置后把参数追加到提示词末尾。
 *
 * 参数只写在 prompt 里，不发结构化 mj 字段，避免和手写参数冲突。
 */
type MjPopoverLayout = { placement: "top" | "topLeft" | "topRight" | "bottom" | "bottomLeft" | "bottomRight"; maxHeight: number };

export function getMjPopoverLayout(
    anchor: Pick<DOMRect, "top" | "bottom" | "left" | "right">,
    viewport: { width: number; height: number; left?: number; top?: number },
): MjPopoverLayout {
    const top = viewport.top ?? 0;
    const left = viewport.left ?? 0;
    const above = Math.max(0, anchor.top - top);
    const below = Math.max(0, top + viewport.height - anchor.bottom);
    const side = above >= below ? "top" : "bottom";
    // Ant Design adds the title, padding and arrow around the scrollable content.
    const maxHeight = Math.max(0, Math.floor(Math.max(above, below) - 76));
    const popupWidth = Math.min(384, viewport.width - 24);
    // Center placements allow Ant Design to shift horizontally when neither
    // edge-aligned placement fits a narrow viewport.
    const align = anchor.left + popupWidth <= left + viewport.width - 12
        ? "Left"
        : anchor.right - popupWidth >= left + 12 ? "Right" : "";
    const placement: MjPopoverLayout["placement"] = side === "top"
        ? align === "Left" ? "topLeft" : align === "Right" ? "topRight" : "top"
        : align === "Left" ? "bottomLeft" : align === "Right" ? "bottomRight" : "bottom";
    return { placement, maxHeight };
}

export function MidjourneyParamsButton({
    prompt,
    onChange,
    apiFormat,
    speed = "relax",
    onSpeedChange,
    fastMultiplier = 2,
}: {
    prompt: string;
    onChange: (prompt: string) => void;
    apiFormat?: string;
    speed?: MidjourneySpeed;
    onSpeedChange?: (speed: MidjourneySpeed) => void;
    fastMultiplier?: number;
}) {
    const [open, setOpen] = useState(false);
    const triggerRef = useRef<HTMLButtonElement>(null);
    const [popoverLayout, setPopoverLayout] = useState<MjPopoverLayout>({ placement: "topLeft", maxHeight: 400 });
    const updatePopoverLayout = useCallback(() => {
        if (!triggerRef.current) return;
        const viewport = window.visualViewport;
        const next = getMjPopoverLayout(triggerRef.current.getBoundingClientRect(), {
            width: viewport?.width ?? window.innerWidth,
            height: viewport?.height ?? window.innerHeight,
            left: viewport?.offsetLeft,
            top: viewport?.offsetTop,
        });
        setPopoverLayout((current) => current.placement === next.placement && current.maxHeight === next.maxHeight ? current : next);
    }, []);
    const handleOpenChange = (next: boolean) => {
        if (next) updatePopoverLayout();
        setOpen(next);
    };
    useEffect(() => {
        if (!open) return;
        const viewport = window.visualViewport;
        window.addEventListener("resize", updatePopoverLayout);
        window.addEventListener("scroll", updatePopoverLayout, true);
        viewport?.addEventListener("resize", updatePopoverLayout);
        viewport?.addEventListener("scroll", updatePopoverLayout);
        return () => {
            window.removeEventListener("resize", updatePopoverLayout);
            window.removeEventListener("scroll", updatePopoverLayout, true);
            viewport?.removeEventListener("resize", updatePopoverLayout);
            viewport?.removeEventListener("scroll", updatePopoverLayout);
        };
    }, [open, updatePopoverLayout]);
    const [params, setParams] = useState<MjParams>({});
    const isNative = apiFormat === "midjourney_native";
    // V9 支持 HD、思考及草稿；动作取上游实际返回的按钮。
    const promptVersion = useMemo(() => (isNative ? parseMjParams(prompt).version || "" : ""), [isNative, prompt]);
    const isV9 = isNative && promptVersion === "v 9";
    const supportsNativeHd = !promptVersion || NATIVE_HD_VERSIONS.has(promptVersion);
    const hideQuality = isNative && promptVersion !== "v 7";
    const hideHd = isNative && !supportsNativeHd;
    // 打开时以提示词里的现有参数为准；关闭后不主动改写提示词。
    useEffect(() => {
        if (open) setParams(parseMjParams(prompt));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open]);

    const activeCount = useMemo(() => countMjParams(parseMjParams(prompt)), [prompt]);

    const update = (next: MjParams) => {
        const normalized: MjParams = { ...next };
        if (isNative) {
            if (next.version && !NATIVE_HD_VERSIONS.has(next.version)) {
                normalized.hd = undefined;
                normalized.sd = undefined;
            }
            if (next.version !== "v 9") {
                normalized.thinking = undefined;
                normalized.thinkingOff = undefined;
                normalized.draft = undefined;
            }
            if (next.version !== "v 7") normalized.q = undefined;
            if (normalized.draft) { normalized.hd = undefined; normalized.thinking = undefined; }
            if (normalized.hd) normalized.sd = undefined;
        }
        setParams(normalized);
        onChange(updatePrompt(prompt, normalized));
    };

    const content = (
        <div
            data-canvas-no-zoom
            data-canvas-node-panel
            data-testid="mj-params-popover"
            className="flex w-[360px] max-w-[calc(100vw-48px)] flex-col"
            style={{ maxHeight: popoverLayout.maxHeight }}
            onWheel={(event) => event.stopPropagation()}
            onMouseDown={(event) => event.stopPropagation()}
            onPointerDown={(event) => event.stopPropagation()}
        >
            <div data-testid="mj-params-scroll" className="thin-scrollbar min-h-0 flex-1 overflow-y-auto overscroll-contain pr-1">
                <p className="mb-3 text-xs text-fg-muted">
                    {isNative
                        ? "配置后会追加到提示词末尾；关闭气泡不会移除已追加的参数。版本默认 V8.2；V9 支持 HD、思考、草稿与续作，动作以实际返回为准；V8.2/V9 不支持 --q。速度用旁边 Relax / Fast 切换，Fast 按用户模型配置的倍率计费，不写进提示词。"
                        : "配置后会追加到提示词末尾；关闭气泡不会移除已追加的参数。质量参数仅部分 MJ 版本支持，上游拒绝时请改为不指定。"}
                </p>
                {isV9 ? <p className="mb-3 rounded-md border border-line px-2 py-1.5 text-xs text-fg-muted">V9：HD、思考可组合；草稿返回 24 张预览，与 HD / 思考互斥。4K 放大仅显示实际返回的动作。</p> : null}
                <div className="grid grid-cols-2 gap-x-4 gap-y-3">
                    {isNative ? (
                        <MjField label="版本" flag="--v" hint="V8.2 和 V9 支持实际返回的 U/V 及续作">
                            <Select className="w-full" size="small" value={params.version || ""} options={VERSION_OPTIONS} onChange={(value) => update({ ...params, version: value || undefined })} />
                        </MjField>
                    ) : null}
                    <MjField label="比例" flag="--ar" hint="按画面方向选择，可不指定">
                        <Select className="w-full" size="small" value={params.ar || ""} options={AR_OPTIONS} onChange={(value) => update({ ...params, ar: value || undefined })} />
                    </MjField>
                    {hideQuality ? null : (
                        <MjField label="质量" flag="--q" hint="0.25 / 0.5 / 1 / 2 / 4；部分 MJ 版本不支持">
                            <Select
                                className="w-full"
                                size="small"
                                value={params.q === null || params.q === undefined ? "" : String(params.q)}
                                options={isNative ? QUALITY_OPTIONS.filter(({ value }) => value === "" || Number(value) <= 1) : QUALITY_OPTIONS}
                                onChange={(value) => update({ ...params, q: value ? Number(value) : null })}
                            />
                        </MjField>
                    )}
                    <MjField label="风格化" flag="--s" hint="0 – 1000，数值越高越艺术化">
                        <InputNumber className="w-full" size="small" min={0} max={1000} placeholder="0 – 1000" value={params.s ?? null} onChange={(value) => update({ ...params, s: value })} />
                    </MjField>
                    <MjField label="差异" flag="--chaos" hint="0 – 100，数值越高越发散">
                        <InputNumber className="w-full" size="small" min={0} max={100} placeholder="0 – 100" value={params.chaos ?? null} onChange={(value) => update({ ...params, chaos: value })} />
                    </MjField>
                    <MjField label="种子" flag="--seed" hint="0 – 4294967295，用于复现同一结果">
                        <InputNumber className="w-full" size="small" min={0} max={4294967295} placeholder="0 – 4294967295" value={params.seed ?? null} onChange={(value) => update({ ...params, seed: value })} />
                    </MjField>
                    <MjField label="怪诞" flag="--weird" hint="0 – 3000，数值越高越怪诞">
                        <InputNumber className="w-full" size="small" min={0} max={3000} placeholder="0 – 3000" value={params.weird ?? null} onChange={(value) => update({ ...params, weird: value })} />
                    </MjField>
                    <MjField label="参考图权重" flag="--iw" hint="0 – 3，数值越高越贴近参考图">
                        <InputNumber className="w-full" size="small" min={0} max={3} step={0.1} placeholder="0 – 3" value={params.iw ?? null} onChange={(value) => update({ ...params, iw: value })} />
                    </MjField>
                    <div className="col-span-2 flex flex-col gap-1">
                        <div className="flex items-center justify-between text-xs text-fg-muted">
                            <span>排除内容</span>
                            <span className="text-fg-faint">--no</span>
                        </div>
                        <Input size="small" placeholder="例如：文字，水印" value={params.no || ""} onChange={(event) => update({ ...params, no: event.target.value })} />
                        <span className="text-[10px] text-fg-faint">多个排除词用空格分隔</span>
                    </div>
                </div>
                <div className="mt-3 grid grid-cols-2 gap-2">
                    <MjToggle label="原始风格" flag="--raw" checked={Boolean(params.raw)} onChange={(checked) => update({ ...params, raw: checked })} />
                    <MjToggle label="平铺" flag="--tile" checked={Boolean(params.tile)} onChange={(checked) => update({ ...params, tile: checked })} />
                </div>
                {hideHd ? null : (
                    <MjToggle
                        className="mt-2 w-full"
                        label="HD 模式"
                        flag="--hd"
                        hint={isNative ? "V9 / V8.1 / V8.2 / Niji 8 支持；HD 按配置计费" : "可能提高成本/耗时，效果依版本而定"}
                        checked={Boolean(params.hd)}
                        onChange={(checked) => update({ ...params, hd: checked, ...(checked && isV9 ? { draft: false } : {}) })}
                    />
                )}
                {isV9 ? (
                    <div className="mt-2 flex flex-col gap-2">
                        <MjToggle label="思考模式" flag="--thinking" hint="标准 2.5 倍，HD + 思考 3.5 倍（以模型配置为准）" checked={Boolean(params.thinking)} onChange={(checked) => update({ ...params, thinking: checked, thinkingOff: !checked, ...(checked ? { draft: false } : {}) })} />
                        <MjToggle label="草稿模式" flag="--draft" hint="0.5 倍标准价，返回 24 张预览；不能与高清或思考同时使用" checked={Boolean(params.draft)} onChange={(checked) => update({ ...params, draft: checked, ...(checked ? { hd: false, thinking: false, thinkingOff: false } : {}) })} />
                        <MjField label="个性化代码" flag="--p" hint="填写已有的个性化代码，不创建新配置">
                            <Input size="small" value={params.personalization || ""} onChange={(event) => update({ ...params, personalization: event.target.value })} />
                        </MjField>
                    </div>
                ) : null}
            </div>
            <div className="mt-3 flex shrink-0 justify-end border-t border-line pt-2">
                <Button size="small" type="text" onClick={() => update({})}>
                    清空参数
                </Button>
            </div>
        </div>
    );
    const speedControl =
        apiFormat === "midjourney_native" && onSpeedChange ? (
            <div className="flex h-7 shrink-0 items-center whitespace-nowrap rounded-full border border-line p-0.5 text-xs" title="Fast 按当前用户模型的 MJ Fast 倍率计费">
                {(["relax", "fast"] as const).map((option) => {
                    const active = option === speed;
                    const label = midjourneySpeedLabel(option, fastMultiplier);
                    return (
                        <button
                            key={option}
                            type="button"
                            aria-pressed={active}
                            data-testid={`mj-speed-${option}`}
                            className={`h-6 shrink-0 whitespace-nowrap rounded-full px-2 transition ${active ? "bg-accent-solid" : "hover:bg-surface-hover"}`}
                            onClick={() => onSpeedChange(option)}
                        >
                            <span className={active ? "text-accent-solid-fg" : "text-fg-muted"}>{label}</span>
                        </button>
                    );
                })}
            </div>
        ) : null;
    const popover = (
        <Popover open={open} onOpenChange={handleOpenChange} trigger="click" placement={popoverLayout.placement} content={content} title="Midjourney 参数">
            <button ref={triggerRef} type="button" data-testid="mj-params-trigger" className={`flex h-7 shrink-0 items-center gap-1 whitespace-nowrap rounded-full border px-2.5 text-xs transition ${activeCount ? "border-fg bg-surface-hover" : "border-line hover:bg-surface-hover"}`}>
                <SlidersHorizontal className="size-3.5 shrink-0 text-fg-muted" />
                <span className="text-fg-muted">MJ 参数</span>
                {activeCount ? <span className="rounded-full bg-accent-solid px-1.5 text-[10px] text-accent-solid-fg">{activeCount}</span> : null}
            </button>
        </Popover>
    );
    return speedControl ? (
        <div data-testid="mj-controls" className="flex w-max shrink-0 items-center gap-1.5 whitespace-nowrap">
            {speedControl}
            {popover}
        </div>
    ) : (
        popover
    );
}

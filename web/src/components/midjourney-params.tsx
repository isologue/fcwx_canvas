"use client";

import { useEffect, useMemo, useState, type ReactNode } from "react";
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
    { value: "v 9", label: "V9（仅生图/垫图，无动作）" },
    { value: "v 7", label: "V7" },
    { value: "niji 8", label: "Niji 8" },
    { value: "niji 7", label: "Niji 7" },
];
// V8.1 / V8.2 / Niji 8 才支持原生 --hd（与 AnyModelX 文档一致）。
const NATIVE_HD_VERSIONS = new Set(["v 8.1", "v 8.2", "niji 8"]);

const VALUE_FLAGS = ["ar", "s", "q", "chaos", "seed", "weird", "iw"] as const;
const BOOL_FLAGS = ["raw", "tile", "hd"] as const;

function numberOrNull(value: number | null | undefined): number | null {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
}

/** 从提示词末尾解析出我们管理的 MJ 参数，供气泡回显。 */
export function parseMjParams(prompt: string): MjParams {
    const params: MjParams = {};
    for (const flag of VALUE_FLAGS) {
        const match = prompt.match(new RegExp(`--${flag}\\s+(\\S+)`));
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
    params.hd = /(^|\s)--hd(\s|$)/.test(prompt);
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
        text = text.replace(new RegExp(`\\s*--${flag}\\s+\\S+`, "g"), "");
    }
    // 版本由气泡管理：--v / --version / --niji 统一去掉后按当前选择重新追加，避免切换版本时残留旧参数。
    text = text.replace(/\s*--(?:version|v)(?:\s+\S+|=\S+)/g, "");
    text = text.replace(/\s*--niji(?:\s+\S+|=\S+)/g, "");
    text = text.replace(new RegExp(`\\s*--(?:${BOOL_FLAGS.join("|")})\\b`, "g"), "");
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
    const [params, setParams] = useState<MjParams>({});
    const isNative = apiFormat === "midjourney_native";
    // 版本从提示词解析：V9 不支持 --hd/--q 与续作；V8.2 也不接受 --q；V8.1/V8.2/Niji 8 才支持 --hd。
    const promptVersion = useMemo(() => (isNative ? parseMjParams(prompt).version || "" : ""), [isNative, prompt]);
    const isV9 = isNative && promptVersion === "v 9";
    const supportsNativeHd = !promptVersion || NATIVE_HD_VERSIONS.has(promptVersion);
    const hideQuality = isNative;
    const hideHd = isNative && !supportsNativeHd;
    // 打开时以提示词里的现有参数为准；关闭后不主动改写提示词。
    useEffect(() => {
        if (open) setParams(parseMjParams(prompt));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [open]);

    const activeCount = useMemo(() => countMjParams(parseMjParams(prompt)), [prompt]);

    const update = (next: MjParams) => {
        // 切到不支持 --hd 的版本（V9/V7/Niji 7）时同时清掉 --hd，避免上游 400。
        const normalized: MjParams = isNative && next.version && !NATIVE_HD_VERSIONS.has(next.version) ? { ...next, hd: undefined } : next;
        setParams(normalized);
        onChange(updatePrompt(prompt, normalized));
    };

    const content = (
        <div className="w-[360px]">
            <p className="mb-3 text-xs text-fg-muted">
                {isNative
                    ? "配置后会追加到提示词末尾；关闭气泡不会移除已追加的参数。版本默认 V8.2（支持 U/V 动作）；V9 仅支持标准生图/垫图，不返回 U/V 动作；V8.2 不支持 --q。速度用旁边 Relax / Fast 切换，Fast 按用户模型配置的倍率计费，不写进提示词。"
                    : "配置后会追加到提示词末尾；关闭气泡不会移除已追加的参数。质量参数仅部分 MJ 版本支持，上游拒绝时请改为不指定。"}
            </p>
            {isV9 ? <p className="mb-3 rounded-md border border-amber-300/60 bg-amber-50 px-2 py-1.5 text-xs text-amber-700">当前为 V9：只支持生图/垫图，不会出现 U/V、放大等动作按钮，也不能用 --hd/--q。需要放大/变体请把版本改为“默认 V8.2”或 V8.2。</p> : null}
            <div className="grid grid-cols-2 gap-x-4 gap-y-3">
                {isNative ? (
                    <MjField label="版本" flag="--v" hint="V8.2 支持 U/V 续作；V9 仅生图/垫图，无动作">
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
                            options={QUALITY_OPTIONS}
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
                    hint={isNative ? "V8.1 / V8.2 / Niji 8 支持；按 2 倍标准价计费" : "可能提高成本/耗时，效果依版本而定"}
                    checked={Boolean(params.hd)}
                    onChange={(checked) => update({ ...params, hd: checked })}
                />
            )}
            <div className="mt-3 flex justify-end border-t border-line pt-2">
                <Button size="small" type="text" onClick={() => update({})}>
                    清空参数
                </Button>
            </div>
        </div>
    );
    const speedControl =
        apiFormat === "midjourney_native" && onSpeedChange ? (
            <div className="flex h-7 items-center rounded-full border border-line p-0.5 text-xs" title="Fast 按当前用户模型的 MJ Fast 倍率计费">
                {(["relax", "fast"] as const).map((option) => {
                    const active = option === speed;
                    const label = midjourneySpeedLabel(option, fastMultiplier);
                    return (
                        <button
                            key={option}
                            type="button"
                            aria-pressed={active}
                            data-testid={`mj-speed-${option}`}
                            className={`h-6 rounded-full px-2 transition ${active ? "bg-accent-solid" : "hover:bg-surface-hover"}`}
                            onClick={() => onSpeedChange(option)}
                        >
                            <span className={active ? "text-accent-solid-fg" : "text-fg-muted"}>{label}</span>
                        </button>
                    );
                })}
            </div>
        ) : null;
    const popover = (
        <Popover open={open} onOpenChange={setOpen} trigger="click" placement="topLeft" content={content} title="Midjourney 参数">
            <button type="button" className={`flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs transition ${activeCount ? "border-fg bg-surface-hover" : "border-line hover:bg-surface-hover"}`}>
                <SlidersHorizontal className="size-3.5 text-fg-muted" />
                <span className="text-fg-muted">MJ 参数</span>
                {activeCount ? <span className="rounded-full bg-accent-solid px-1.5 text-[10px] text-accent-solid-fg">{activeCount}</span> : null}
            </button>
        </Popover>
    );
    return speedControl ? (
        <div className="flex items-center gap-1.5">
            {speedControl}
            {popover}
        </div>
    ) : (
        popover
    );
}

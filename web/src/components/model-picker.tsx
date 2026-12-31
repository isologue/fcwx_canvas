import { useEffect, useId, useMemo, useState } from "react";
import { Cpu } from "lucide-react";
import { useTranslation } from "react-i18next";

import i18n from "@/i18n";
import { Select, SelectContent, SelectGroup, SelectItem, SelectLabel, SelectTrigger } from "@/components/ui/select";
import { cn } from "@/lib/utils";
import { modelOptionLabel, modelOptionName, selectableModelsByCapability, type AiConfig, type ModelCapability } from "@/stores/use-config-store";

type ModelPickerProps = {
    config: AiConfig;
    value?: string;
    onChange: (model: string) => void;
    capability?: ModelCapability;
    className?: string;
    fullWidth?: boolean;
    placeholder?: string;
    onMissingConfig?: () => void;
  /** 弹层是否显示气泡尾巴（快速创作页用，默认关闭）。 */
  arrow?: boolean;
  /** 分组选项（用户模型按分组展示时用）；给了就优先用分组渲染。 */
  groups?: Array<{ label: string; options: Array<{ value: string; label: string }> }>;
  /** 自定义取值对应的显示名，用于用户模型这类非渠道值。 */
  labelOf?: (value: string) => string;
};

export function ModelPicker({ config, value, onChange, capability, className, fullWidth = false, placeholder, onMissingConfig, arrow = false, groups, labelOf }: ModelPickerProps) {
    const { t } = useTranslation();
    const pickerId = useId();
    const [open, setOpen] = useState(false);
    const options = useMemo(() => Array.from(new Set([...(config.channelMode === "local" && !capability ? [value] : []), ...selectableModelsByCapability(config, capability)].filter((model): model is string => Boolean(model)))), [capability, config, value]);
    const flatGroups = useMemo(() => (groups || []).flatMap((group) => group.options), [groups]);
    const labelOfValue = (model: string) => labelOf?.(model) || modelOptionLabel(config, model);
    const current = value || "";
    const pickerPlaceholder = placeholder || t("settingsPanels.model.select");

    useEffect(() => {
        const closeOtherPicker = (event: Event) => {
            if ((event as CustomEvent<string>).detail !== pickerId) setOpen(false);
        };
        window.addEventListener("model-picker-open", closeOtherPicker);
        return () => window.removeEventListener("model-picker-open", closeOtherPicker);
    }, [pickerId]);

    return (
        <Select
            open={open}
            value={current}
            onOpenChange={(nextOpen) => {
                if (nextOpen && !options.length && config.channelMode === "local") onMissingConfig?.();
                if (nextOpen) window.dispatchEvent(new CustomEvent("model-picker-open", { detail: pickerId }));
                setOpen(nextOpen);
            }}
            onValueChange={onChange}
        >
            <SelectTrigger
                className={cn(
                    "canvas-composer-model-picker h-8 w-fit max-w-full gap-2 rounded-full border border-input bg-transparent px-3 text-sm font-normal shadow-sm transition-colors",
                    fullWidth ? "w-full min-w-0 justify-start" : "min-w-[9rem] justify-start",
                    "data-[state=open]:border-site-theme-accent data-[state=open]:ring-2 data-[state=open]:ring-site-theme-accent/15 [&_.canvas-select-chevron]:motion-safe:transition-transform data-[state=open]:[&_.canvas-select-chevron]:rotate-180",
                    className,
                )}
                onMouseDown={(event) => event.stopPropagation()}
                onPointerDown={(event) => event.stopPropagation()}
                title={current ? labelOfValue(current) : pickerPlaceholder}
            >
                <ModelIcon model={current} />
                <span className="canvas-model-picker-text min-w-0 flex-1 truncate text-left">{current ? labelOfValue(current) : pickerPlaceholder}</span>
            </SelectTrigger>
            <SelectContent arrow={arrow}
                data-canvas-node-panel
                data-canvas-no-zoom
                className="z-[1200] w-80 max-w-[calc(100vw-24px)] rounded-xl border border-border/70 bg-popover p-1.5 shadow-xl motion-reduce:animate-none"
                position="popper"
                align="start"
                side="bottom"
                sideOffset={6}
                onPointerDown={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
            >
                <div className="pointer-events-none flex items-center justify-between border-b border-line px-2.5 pb-2 pt-1 text-[11px] font-medium text-fg-muted"><span>选择模型</span><span className="tabular-nums text-site-theme-accent">{groups !== undefined ? flatGroups.length : options.length} 个可用</span></div>
                {groups !== undefined ? (
                    flatGroups.length ? (
                        groups.map((group) => (
                            <SelectGroup key={group.label}>
                                <SelectLabel className="px-2 py-1.5 text-[11px] font-medium text-fg-muted">{group.label}</SelectLabel>
                                {group.options.map((option) => (
                                    <SelectItem key={option.value} value={option.value} textValue={option.label} className="min-h-9 rounded-lg px-2 pr-8 motion-safe:transition-colors data-[state=checked]:bg-subtle data-[state=checked]:font-semibold data-[state=checked]:[&_svg]:text-site-theme-accent">
                                        <span className="flex min-w-0 items-center gap-2">
                                            <ModelIcon model={option.label} />
                                            <span className="truncate">{option.label}</span>
                                        </span>
                                    </SelectItem>
                                ))}
                            </SelectGroup>
                        ))
                    ) : (
                        // 给了分组但没有可用项（没配置用户模型）：不回落渠道模型，明确提示。
                        <SelectItem value="__empty__" disabled>
                            暂无可用模型
                        </SelectItem>
                    )
                ) : options.length ? (
                    options.map((model) => (
                        <SelectItem key={model} value={model} textValue={modelOptionLabel(config, model)} className="min-h-9 rounded-lg px-2 pr-8 motion-safe:transition-colors data-[state=checked]:bg-subtle data-[state=checked]:font-semibold data-[state=checked]:[&_svg]:text-site-theme-accent">
                            <ModelLabel config={config} model={model} />
                        </SelectItem>
                    ))
                ) : (
                    <SelectItem value="__empty__" disabled>
                        {emptyModelLabel(config, capability)}
                    </SelectItem>
                )}
            </SelectContent>
        </Select>
    );
}

function emptyModelLabel(config: AiConfig, capability?: ModelCapability) {
    const label = capability ? i18n.t(`settingsPanels.model.capabilities.${capability}`) : "";
    if (capability && config.models.length) return i18n.t("settingsPanels.model.assign", { capability: label });
    return config.models.length ? i18n.t("settingsPanels.model.noMatch", { capability: label }) : i18n.t("settingsPanels.model.addFirst");
}

function ModelLabel({ config, model }: { config: AiConfig; model: string }) {
    return (
        <span className="flex min-w-0 items-center gap-2">
            <ModelIcon model={model} />
            <span className="truncate">{modelOptionLabel(config, model)}</span>
        </span>
    );
}

function ModelIcon({ model }: { model: string }) {
    const icon = resolveModelIcon(modelOptionName(model));
    return icon ? <img src={icon} alt="" className="size-4 shrink-0 dark:invert" /> : <Cpu className="size-4 shrink-0 opacity-70" />;
}

function resolveModelIcon(model: string) {
    const name = model.toLowerCase();
    if (name.includes("claude") || name.includes("anthropic")) return "/icons/claude.svg";
    if (name.includes("gemini") || name.includes("google")) return "/icons/gemini.svg";
    if (name.includes("gpt") || name.includes("openai")) return "/icons/openai.svg";
    if (name.includes("grok") || name.includes("grok")) return "/icons/grok.svg";
    if (name.includes("deepseek") || name.includes("deepseek")) return "/icons/deepseek.svg";
    if (name.includes("glm") || name.includes("glm")) return "/icons/glm.svg";
    return "";
}

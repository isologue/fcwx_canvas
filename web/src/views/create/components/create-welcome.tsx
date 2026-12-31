"use client";

import { useId } from "react";
import { FileStack, Image, Music2, Sparkles, Video, type LucideIcon } from "lucide-react";
import { LayoutGroup, motion, useReducedMotion } from "motion/react";
import { cn } from "@/lib/utils";
import styles from "./create-welcome.module.css";

type Mode = "image" | "video" | "file" | "audio";

const creativeModes: Record<Mode, { icon: LucideIcon; label: string; title: string; description: string; examples: string[] }> = {
    image: { icon: Image, label: "图片", title: "从一句话，画出你的想象", description: "描述画面，也可以添加参考图，让灵感成为作品。", examples: ["赛博朋克风格的机械蝴蝶，霓虹蓝紫光", "雪山日出与云海，长曝光，电影感", "极简产品图，磨砂玻璃咖啡杯，纯白背景"] },
    video: { icon: Video, label: "视频", title: "让静止的灵感动起来", description: "描述镜头与动作，支持参考图、参考视频和参考音频。", examples: ["镜头缓缓推近，雨后街道倒映霓虹灯", "清晨海岸，潮水轻拍礁石，电影镜头", "产品悬浮旋转，柔光商业广告"] },
    file: { icon: FileStack, label: "文件", title: "把想法变成可编辑的作品", description: "生成 PPT、PSD 或 SVG；PSD 需要参考图，SVG 可直接生成。", examples: ["制作一份简洁的项目介绍PPT", "设计一款极简品牌海报", "绘制一套干净的线性图标"] },
    audio: { icon: Music2, label: "音频", title: "让文字拥有声音", description: "输入想要的音频内容，选择声音、格式与语速。", examples: ["用温暖自然的语气介绍一部电影", "活泼有趣的新品介绍旁白", "用舒缓的语气朗读一段睡前故事"] },
};

export function CreateWelcome({ mode, onModeChange, onExample }: { mode: Mode; onModeChange: (mode: Mode) => void; onExample: (prompt: string) => void }) {
    const id = useId();
    const reducedMotion = useReducedMotion();
    const current = creativeModes[mode];
    const Icon = current.icon;

    return (
        <section data-create-welcome className={cn("relative isolate flex min-h-[290px] flex-1 flex-col items-center justify-center gap-5 px-2 py-8 text-center", styles.welcome)}>
            <div aria-hidden className={styles.ambient} />
            <motion.div
                key={mode}
                initial={reducedMotion ? false : { opacity: 0.35, y: 7 }}
                animate={{ opacity: 1, y: 0 }}
                transition={{ duration: reducedMotion ? 0 : 0.24, ease: [0.22, 1, 0.36, 1] }}
                className="flex flex-col items-center"
            >
                <div className="relative mb-6 grid size-[76px] place-items-center">
                    <span aria-hidden className={styles.frameBack} />
                    <span aria-hidden className={styles.frameMiddle} />
                    <div className={cn("relative grid size-16 place-items-center rounded-2xl border bg-surface shadow-sm", styles.frameFront)}>
                        <Icon aria-hidden className="size-7 text-fg" strokeWidth={1.55} />
                        <Sparkles aria-hidden className="absolute -right-2 -top-2 size-5 text-site-theme-accent" strokeWidth={1.7} />
                    </div>
                </div>
                <span className="mb-2 text-[10px] font-medium uppercase tracking-[0.24em] text-fg-faint">FANGCUN STUDIO</span>
                <h1 className="text-xl font-semibold tracking-tight text-fg sm:text-3xl">{current.title}</h1>
                <p className="mt-2 max-w-md text-xs leading-5 text-fg-muted sm:text-sm">{current.description}</p>
            </motion.div>

            <LayoutGroup id={id}>
                <div role="group" aria-label="创作快捷类型" className="flex flex-wrap justify-center gap-1 rounded-xl border border-line bg-surface/90 p-1 shadow-sm">
                    {(Object.keys(creativeModes) as Mode[]).map((key) => {
                        const entry = creativeModes[key];
                        const ModeIcon = entry.icon;
                        const active = key === mode;
                        return (
                            <button
                                key={key}
                                type="button"
                                aria-pressed={active}
                                aria-label={`${entry.label}创作`}
                                onClick={() => onModeChange(key)}
                                className="group relative isolate flex items-center justify-center gap-1.5 rounded-lg px-2.5 py-2 text-xs focus-visible:outline-2 focus-visible:outline-ring motion-safe:active:scale-[0.97] sm:px-3.5"
                            >
                                {active ? <motion.span aria-hidden data-creative-mode-indicator layoutId={reducedMotion ? undefined : "creative-mode"} initial={false} transition={reducedMotion ? { duration: 0 } : { type: "spring", stiffness: 500, damping: 40 }} className="pointer-events-none absolute inset-0 -z-10 rounded-lg bg-subtle" /> : null}
                                <ModeIcon className={cn("size-4", active ? "text-site-theme-accent" : "text-fg-muted group-hover:text-fg")} />
                                <span className={cn(active ? "font-medium text-fg" : "text-fg-muted group-hover:text-fg")}>{entry.label}</span>
                            </button>
                        );
                    })}
                </div>
            </LayoutGroup>

            <div className="flex max-w-2xl flex-wrap justify-center gap-2" data-example-mode={mode}>
                {current.examples.map((example) => (
                    <button key={example} type="button" onClick={() => onExample(example)} className="group rounded-full border border-line bg-surface/75 px-3 py-1.5 text-xs transition-colors hover:border-line-strong hover:bg-surface motion-safe:active:scale-[0.98]">
                        <span className="text-fg-muted group-hover:text-fg">{example}</span>
                    </button>
                ))}
            </div>
        </section>
    );
}

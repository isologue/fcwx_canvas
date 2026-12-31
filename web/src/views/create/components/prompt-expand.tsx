"use client";

import { useEffect, useRef, useState } from "react";
import { Maximize2 } from "lucide-react";
import { motion, useReducedMotion } from "motion/react";

const MIN_WIDTH = 420;
const MIN_HEIGHT = 220;

/**
 * 提示词放大输入：从输入框位置弹出一个带气泡尾巴的浮层，背景虚化、自动聚焦。
 * 拖动右下角可以改大小，Esc 或点背景关闭。
 */
export function PromptExpandOverlay({
    open,
    value,
    onChange,
    onClose,
    placeholder,
    anchorX,
}: {
    open: boolean;
    value: string;
    onChange: (value: string) => void;
    onClose: () => void;
    placeholder?: string;
    anchorX: number;
}) {
    const reducedMotion = useReducedMotion();
    const [size, setSize] = useState({ width: 720, height: 320 });
    const textareaRef = useRef<HTMLTextAreaElement>(null);
    const dragRef = useRef<{ x: number; y: number; width: number; height: number } | null>(null);

    useEffect(() => {
        if (!open) return;
        const timer = window.setTimeout(() => {
            const el = textareaRef.current;
            if (!el) return;
            el.focus();
            el.setSelectionRange(el.value.length, el.value.length);
        }, reducedMotion ? 0 : 80);
        return () => window.clearTimeout(timer);
    }, [open, reducedMotion]);

    useEffect(() => {
        if (!open) return;
        const onKeyDown = (event: KeyboardEvent) => {
            if (event.key === "Escape") {
                event.preventDefault();
                onClose();
            }
        };
        window.addEventListener("keydown", onKeyDown);
        return () => window.removeEventListener("keydown", onKeyDown);
    }, [open, onClose]);

    if (!open) return null;

    const maxWidth = typeof window === "undefined" ? 720 : Math.min(880, window.innerWidth - 48);
    const width = Math.min(size.width, maxWidth);
    const height = Math.min(size.height, typeof window === "undefined" ? 320 : window.innerHeight - 220);
    // 气泡尾巴对准触发按钮
    const viewportWidth = typeof window === "undefined" ? 1440 : window.innerWidth;
    const bubbleLeft = (viewportWidth - width) / 2;
    const tailLeft = Math.min(width - 28, Math.max(28, anchorX - bubbleLeft));

    return (
        <div data-testid="prompt-expand" className="fixed inset-0 z-[90] flex items-end justify-center px-4 pb-[7.5rem]">
            <motion.div
                data-testid="prompt-expand-backdrop"
                className="absolute inset-0 bg-background/55 backdrop-blur-md"
                initial={reducedMotion ? false : { opacity: 0 }}
                animate={{ opacity: 1 }}
                transition={{ duration: reducedMotion ? 0 : 0.18 }}
                onClick={onClose}
            />
            <motion.div
                initial={reducedMotion ? false : { opacity: 0, y: 12, scale: 0.985 }}
                animate={{ opacity: 1, y: 0, scale: 1 }}
                transition={reducedMotion ? { duration: 0 } : { type: "spring", stiffness: 420, damping: 36 }}
                className="relative z-10 flex flex-col rounded-2xl border border-line bg-surface shadow-2xl"
                style={{ width, height }}
            >
                <textarea
                    ref={textareaRef}
                    value={value}
                    onChange={(event) => onChange(event.target.value)}
                    onKeyDown={(event) => {
                        if (event.key === "Enter" && (event.metaKey || event.ctrlKey)) {
                            event.preventDefault();
                            onClose();
                        }
                    }}
                    placeholder={placeholder}
                    className="min-h-0 flex-1 resize-none rounded-2xl bg-transparent px-4 py-3 text-sm leading-6 text-fg outline-none placeholder:text-fg-faint"
                />

                <div className="flex shrink-0 items-center justify-between gap-2 border-t border-line px-3 py-2">
                    <span className="text-xs text-fg-faint">
                        {value.length} 字 · Esc 关闭 · ⌘/Ctrl + Enter 完成
                    </span>
                    <button type="button" onClick={onClose} className="rounded-md bg-accent-solid px-3 py-1 transition hover:opacity-90">
                        <span className="text-xs text-accent-solid-fg">完成</span>
                    </button>
                </div>

                {/* 右上角拖拽改大小（放右下角会和「完成」按钮打架） */}
                <div
                    role="separator"
                    aria-label="调整大小"
                    className="absolute right-0 top-0 flex size-5 cursor-nesw-resize touch-none items-start justify-end p-1"
                    onPointerDown={(event) => {
                        event.preventDefault();
                        dragRef.current = { x: event.clientX, y: event.clientY, width, height };
                        event.currentTarget.setPointerCapture(event.pointerId);
                    }}
                    onPointerMove={(event) => {
                        const drag = dragRef.current;
                        if (!drag) return;
                        // 往右上拖变大：右移加宽，上移加高。
                        setSize({
                            width: Math.min(maxWidth, Math.max(MIN_WIDTH, drag.width + (event.clientX - drag.x))),
                            height: Math.max(MIN_HEIGHT, drag.height - (event.clientY - drag.y)),
                        });
                    }}
                    onPointerUp={() => {
                        dragRef.current = null;
                    }}
                >
                    <Maximize2 className="size-3 text-fg-faint" />
                </div>

                {/* 气泡尾巴，指向输入框上的放大按钮 */}
                <div className="pointer-events-none absolute -bottom-2 size-4 rotate-45 border-b border-r border-line bg-surface" style={{ left: tailLeft }} />
            </motion.div>
        </div>
    );
}

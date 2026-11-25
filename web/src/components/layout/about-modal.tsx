"use client";

import { useState, type CSSProperties } from "react";
import { Info } from "lucide-react";
import { Modal } from "antd";

type AboutModalProps = {
    className?: string;
    style?: CSSProperties;
};

export function AboutModal({ className, style }: AboutModalProps) {
    const [open, setOpen] = useState(false);

    return (
        <>
            <button
                type="button"
                className={className || "inline-flex size-7 shrink-0 items-center justify-center rounded-md text-fg-muted transition hover:bg-surface-hover hover:text-fg [&_svg]:size-4"}
                style={style}
                onClick={() => setOpen(true)}
                aria-label="关于"
                title="关于"
            >
                <Info className="size-4" />
            </button>
            <Modal title="关于" open={open} centered footer={null} onCancel={() => setOpen(false)}>
                <div className="text-sm leading-6 text-fg-muted">
                    画布问题反馈+v：
                    <span className="ml-1 text-fg">Milo_wr</span>
                </div>
            </Modal>
        </>
    );
}
"use client";

import { useEffect, useState } from "react";
import { Input, InputNumber } from "antd";

/**
 * 表格里直接编辑用的小控件：平时看起来像普通文字，点进去才能改，失焦或回车提交。
 * 用本地草稿是为了避免一边输入一边被外部数据覆盖。
 */
export function InlineText({
    value,
    onCommit,
    onInvalid,
    placeholder,
    required = false,
    className = "",
}: {
    value: string;
    onCommit: (value: string) => void;
    /** 必填但留空时回调，同时把输入框还原成原值。 */
    onInvalid?: () => void;
    placeholder?: string;
    required?: boolean;
    className?: string;
}) {
    const [draft, setDraft] = useState(value);
    useEffect(() => setDraft(value), [value]);

    return (
        <Input
            variant="borderless"
            size="small"
            value={draft}
            placeholder={placeholder}
            status={required && !draft ? "warning" : undefined}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => {
                const next = draft.trim();
                // 必填但空着：还原并提示，草稿行也提示（否则用户不知道没创建）。
                if (required && !next) {
                    setDraft(value);
                    onInvalid?.();
                    return;
                }
                if (next !== value) onCommit(next);
            }}
            onPressEnter={(event) => event.currentTarget.blur()}
            className={`px-1 ${className}`}
        />
    );
}

export function InlineNumber({
    value,
    onCommit,
    min = 0,
    max,
    step,
    precision,
    suffix,
}: {
    value: number;
    onCommit: (value: number) => void;
    min?: number;
    max?: number;
    step?: number;
    precision?: number;
    suffix?: string;
}) {
    const [draft, setDraft] = useState<number | null>(value);
    useEffect(() => setDraft(value), [value]);

    const commit = () => {
        const next = draft === null || Number.isNaN(draft) ? min : draft;
        if (next !== value) onCommit(next);
    };

    return (
        <InputNumber
            variant="borderless"
            size="small"
            value={draft}
            min={min}
            max={max}
            step={step}
            precision={precision}
            suffix={suffix}
            onChange={setDraft}
            onBlur={commit}
            onPressEnter={commit}
            className="w-full px-1"
        />
    );
}

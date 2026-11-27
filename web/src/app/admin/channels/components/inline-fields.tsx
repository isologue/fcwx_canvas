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
    placeholder,
    className = "",
}: {
    value: string;
    onCommit: (value: string) => void;
    placeholder?: string;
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
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => {
                const next = draft.trim();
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
    suffix,
}: {
    value: number;
    onCommit: (value: number) => void;
    min?: number;
    max?: number;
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
            suffix={suffix}
            onChange={setDraft}
            onBlur={commit}
            onPressEnter={commit}
            className="w-full px-1"
        />
    );
}

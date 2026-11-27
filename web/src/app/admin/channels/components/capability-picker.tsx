"use client";

import { Tag } from "antd";

export const CAPABILITY_OPTIONS = [
    { value: "text", label: "语言" },
    { value: "image", label: "生图" },
    { value: "video", label: "视频" },
    { value: "audio", label: "音频" },
    { value: "file", label: "文件" },
];

/** 能力多选：直接点标签开关，高亮即启用。可直接放进 Form.Item 当受控控件。 */
export function CapabilityPicker({ value = [], onChange, disabled }: { value?: string[]; onChange?: (value: string[]) => void; disabled?: boolean }) {
    return (
        <div className="flex flex-wrap items-center gap-1">
            {CAPABILITY_OPTIONS.map((option) => {
                const checked = value.includes(option.value);
                return (
                    <Tag.CheckableTag
                        key={option.value}
                        checked={checked}
                        onChange={(next) => {
                            if (disabled) return;
                            onChange?.(next ? [...value, option.value] : value.filter((item) => item !== option.value));
                        }}
                    >
                        {option.label}
                    </Tag.CheckableTag>
                );
            })}
        </div>
    );
}

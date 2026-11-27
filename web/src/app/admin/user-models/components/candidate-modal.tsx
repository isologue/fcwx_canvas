"use client";

import { useEffect, useMemo, useState } from "react";
import { Button, Checkbox, Input, Modal } from "antd";
import { ArrowDown, ArrowUp, Trash2 } from "lucide-react";

import { CAPABILITY_OPTIONS } from "@/app/admin/components/capability-picker";

export type ChannelModelOption = {
    id: string;
    channelId: string;
    channelName: string;
    modelName: string;
    capabilities: string[];
    enabled: boolean;
};

/**
 * 候选渠道模型选择：左边勾选加入，右边按顺序排列，顺序就是失败重试顺序。
 */
export function CandidateModal({
    open,
    userModelName,
    options,
    initialIds,
    saving,
    onClose,
    onConfirm,
}: {
    open: boolean;
    userModelName: string;
    options: ChannelModelOption[];
    initialIds: string[];
    saving: boolean;
    onClose: () => void;
    onConfirm: (channelModelIds: string[]) => void;
}) {
    const [keyword, setKeyword] = useState("");
    const [chosen, setChosen] = useState<string[]>([]);

    useEffect(() => {
        if (!open) return;
        setKeyword("");
        setChosen(initialIds);
    }, [open, initialIds]);

    const byId = useMemo(() => new Map(options.map((item) => [item.id, item])), [options]);
    const visible = useMemo(() => {
        const value = keyword.trim().toLowerCase();
        if (!value) return options;
        return options.filter((item) => `${item.channelName} ${item.modelName}`.toLowerCase().includes(value));
    }, [options, keyword]);

    const toggle = (id: string) =>
        setChosen((value) => (value.includes(id) ? value.filter((item) => item !== id) : [...value, id]));
    const move = (index: number, delta: number) =>
        setChosen((value) => {
            const next = [...value];
            const target = index + delta;
            if (target < 0 || target >= next.length) return value;
            [next[index], next[target]] = [next[target], next[index]];
            return next;
        });

    return (
        <Modal
            title={`候选渠道模型 · ${userModelName || "新模型"}`}
            open={open}
            onCancel={onClose}
            onOk={() => onConfirm(chosen)}
            okText={`保存 ${chosen.length} 个候选`}
            okButtonProps={{ disabled: !chosen.length }}
            confirmLoading={saving}
            cancelText="取消"
            width={880}
            destroyOnHidden
        >
            <div className="mt-3 grid grid-cols-2 gap-4">
                <div>
                    <Input allowClear placeholder="按渠道或模型名筛选" value={keyword} onChange={(event) => setKeyword(event.target.value)} />
                    <div className="mt-2 max-h-[380px] overflow-y-auto rounded-lg border border-line">
                        {visible.length ? (
                            visible.map((item) => {
                                const checked = chosen.includes(item.id);
                                return (
                                    <div key={item.id} className={`flex items-center gap-2 border-b border-line px-2.5 py-1.5 last:border-b-0 ${item.enabled ? "" : "opacity-50"}`}>
                                        <Checkbox checked={checked} onChange={() => toggle(item.id)} />
                                        <div className="min-w-0 flex-1">
                                            <div className="truncate text-sm text-fg">{item.modelName}</div>
                                            <div className="truncate text-xs text-fg-faint">{item.channelName}{item.enabled ? "" : " · 已停用"}</div>
                                        </div>
                                        <div className="flex shrink-0 gap-0.5">
                                            {item.capabilities.map((capability) => (
                                                <span key={capability} className="rounded bg-subtle px-1 py-0.5 text-[10px] text-fg-muted">
                                                    {CAPABILITY_OPTIONS.find((option) => option.value === capability)?.label || capability}
                                                </span>
                                            ))}
                                        </div>
                                    </div>
                                );
                            })
                        ) : (
                            <div className="px-3 py-6 text-center text-xs text-fg-faint">没有匹配的渠道模型</div>
                        )}
                    </div>
                </div>

                <div>
                    <div className="text-xs text-fg-muted">重试顺序（从上到下依次尝试）</div>
                    <div className="mt-2 max-h-[380px] overflow-y-auto rounded-lg border border-line">
                        {chosen.length ? (
                            chosen.map((id, index) => {
                                const item = byId.get(id);
                                return (
                                    <div key={id} className="flex items-center gap-2 border-b border-line px-2.5 py-1.5 last:border-b-0">
                                        <span className="w-5 shrink-0 text-xs text-fg-faint">{index + 1}</span>
                                        <div className="min-w-0 flex-1">
                                            <div className="truncate text-sm text-fg">{item?.modelName || id}</div>
                                            <div className="truncate text-xs text-fg-faint">{item?.channelName || ""}</div>
                                        </div>
                                        <Button type="text" size="small" icon={<ArrowUp className="size-3.5" />} disabled={index === 0} onClick={() => move(index, -1)} />
                                        <Button type="text" size="small" icon={<ArrowDown className="size-3.5" />} disabled={index === chosen.length - 1} onClick={() => move(index, 1)} />
                                        <Button type="text" size="small" danger icon={<Trash2 className="size-3.5" />} onClick={() => toggle(id)} />
                                    </div>
                                );
                            })
                        ) : (
                            <div className="px-3 py-6 text-center text-xs text-fg-faint">从左侧勾选渠道模型</div>
                        )}
                    </div>
                </div>
            </div>
        </Modal>
    );
}

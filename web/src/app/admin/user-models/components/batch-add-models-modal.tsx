"use client";

import { useEffect, useMemo, useState } from "react";
import { Button, Checkbox, Input, InputNumber, Modal } from "antd";

import { CAPABILITY_OPTIONS } from "@/app/admin/components/capability-picker";
import type { ChannelModelOption } from "./candidate-modal";

export type BatchModelItem = {
    name: string;
    channelModelIds: string[];
};

/**
 * 批量添加用户模型：选择若干渠道模型，同名渠道模型自动合并成一个用户模型，
 * 选中的渠道模型按列表顺序作为失败切换候选。
 */
export function BatchAddModelsModal({
    open,
    groupName,
    options,
    existingNames,
    saving,
    onClose,
    onConfirm,
}: {
    open: boolean;
    groupName: string;
    options: ChannelModelOption[];
    existingNames: string[];
    saving: boolean;
    onClose: () => void;
    onConfirm: (items: BatchModelItem[], creditCost: number) => void;
}) {
    const [keyword, setKeyword] = useState("");
    const [selected, setSelected] = useState<string[]>([]);
    const [creditCost, setCreditCost] = useState(0);

    useEffect(() => {
        if (!open) return;
        setKeyword("");
        setSelected([]);
        setCreditCost(0);
    }, [open]);

    const enabledOptions = useMemo(() => options.filter((item) => item.enabled), [options]);
    const byId = useMemo(() => new Map(enabledOptions.map((item) => [item.id, item])), [enabledOptions]);

    // 按模型名分组：用户在模态里勾的是渠道模型，保存时自动合成用户模型。
    const grouped = useMemo(() => {
        const value = keyword.trim().toLowerCase();
        const map = new Map<string, ChannelModelOption[]>();
        for (const item of enabledOptions) {
            if (value && !`${item.modelName} ${item.channelName}`.toLowerCase().includes(value)) continue;
            const list = map.get(item.modelName) || [];
            list.push(item);
            map.set(item.modelName, list);
        }
        return Array.from(map.entries()).sort(([left], [right]) => left.localeCompare(right, "zh-CN"));
    }, [enabledOptions, keyword]);

    const existing = useMemo(() => new Set(existingNames), [existingNames]);
    const selectedSet = useMemo(() => new Set(selected), [selected]);

    const items = useMemo(() => {
        const map = new Map<string, string[]>();
        for (const id of selected) {
            const item = byId.get(id);
            if (!item) continue;
            const list = map.get(item.modelName) || [];
            list.push(id);
            map.set(item.modelName, list);
        }
        return Array.from(map.entries()).map(([name, channelModelIds]) => ({ name, channelModelIds }));
    }, [byId, selected]);
    const newItems = items.filter((item) => !existing.has(item.name));

    const toggle = (id: string) =>
        setSelected((current) => (current.includes(id) ? current.filter((item) => item !== id) : [...current, id]));
    const toggleGroup = (group: ChannelModelOption[], checked: boolean) =>
        setSelected((current) => {
            const ids = group.map((item) => item.id);
            if (checked) return Array.from(new Set([...current, ...ids]));
            return current.filter((id) => !ids.includes(id));
        });
    const selectAllVisible = () => setSelected(Array.from(new Set([...selected, ...grouped.flatMap(([, list]) => list.map((item) => item.id))])));
    const clearAll = () => setSelected([]);

    return (
        <Modal
            title={`批量添加模型 · ${groupName || ""}`}
            open={open}
            onCancel={onClose}
            onOk={() => onConfirm(newItems, creditCost)}
            okText={`创建 ${newItems.length} 个模型`}
            okButtonProps={{ disabled: !newItems.length }}
            confirmLoading={saving}
            cancelText="取消"
            width={820}
            destroyOnHidden
        >
            <div className="mt-3 flex flex-col gap-3">
                <p className="text-xs text-fg-muted">
                    勾选渠道模型即可：同名渠道模型会自动合并成一个用户模型，并按下面的顺序作为失败切换候选。
                </p>
                <div className="flex flex-wrap items-center gap-2">
                    <Input className="w-64" allowClear placeholder="按渠道或模型名筛选" value={keyword} onChange={(event) => setKeyword(event.target.value)} />
                    <Button size="small" onClick={selectAllVisible}>
                        全选当前结果
                    </Button>
                    <Button size="small" onClick={clearAll}>
                        清空
                    </Button>
                    <div className="ml-auto flex items-center gap-2 text-xs text-fg-muted">
                        默认点数
                        <InputNumber size="small" min={0} step={0.01} precision={2} value={creditCost} onChange={(value) => setCreditCost(value || 0)} className="w-24" />
                    </div>
                </div>

                <div className="max-h-[420px] overflow-y-auto rounded-lg border border-line">
                    {grouped.length ? (
                        grouped.map(([modelName, list]) => {
                            const checkedCount = list.filter((item) => selectedSet.has(item.id)).length;
                            const allChecked = checkedCount === list.length;
                            const skipped = existing.has(modelName);
                            return (
                                <div key={modelName} className="border-b border-line last:border-b-0">
                                    <div className={`flex items-center gap-2 bg-subtle/60 px-3 py-1.5 ${skipped ? "opacity-60" : ""}`}>
                                        <Checkbox
                                            checked={allChecked}
                                            indeterminate={checkedCount > 0 && !allChecked}
                                            onChange={(event) => toggleGroup(list, event.target.checked)}
                                        />
                                        <span className="min-w-0 flex-1 truncate text-sm font-medium">{modelName}</span>
                                        {skipped ? <span className="shrink-0 text-[11px] text-fg-faint">分组里已有，跳过</span> : null}
                                        <span className="shrink-0 text-[11px] text-fg-faint">{checkedCount}/{list.length} 个渠道</span>
                                    </div>
                                    <div className="grid gap-x-4 gap-y-1 px-3 py-1.5 sm:grid-cols-2">
                                        {list.map((item) => (
                                            <div key={item.id} className="flex min-w-0 items-center gap-2">
                                                <Checkbox checked={selectedSet.has(item.id)} onChange={() => toggle(item.id)} />
                                                <div className="min-w-0 flex-1">
                                                    <div className="truncate text-xs text-fg">{item.channelName}</div>
                                                    <div className="flex flex-wrap gap-0.5">
                                                        {item.capabilities.map((capability) => (
                                                            <span key={capability} className="rounded bg-subtle px-1 text-[10px] text-fg-muted">
                                                                {CAPABILITY_OPTIONS.find((option) => option.value === capability)?.label || capability}
                                                            </span>
                                                        ))}
                                                    </div>
                                                </div>
                                            </div>
                                        ))}
                                    </div>
                                </div>
                            );
                        })
                    ) : (
                        <div className="px-3 py-10 text-center text-xs text-fg-faint">没有匹配的渠道模型</div>
                    )}
                </div>

                <div className="rounded-lg border border-line bg-background px-3 py-2 text-xs text-fg-muted">
                    将创建 <span className="font-medium text-fg">{newItems.length}</span> 个用户模型
                    {selected.length ? `（候选共 ${newItems.reduce((total, item) => total + item.channelModelIds.length, 0)} 条）` : ""}
                    {selected.length > newItems.reduce((total, item) => total + item.channelModelIds.length, 0) ? "，同名的已有模型会跳过" : ""}
                </div>
            </div>
        </Modal>
    );
}

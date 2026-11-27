"use client";

import { useEffect, useMemo, useState } from "react";
import { Checkbox, Input, Modal, Tag } from "antd";

export const CAPABILITY_OPTIONS = [
    { value: "text", label: "语言" },
    { value: "image", label: "生图" },
    { value: "video", label: "视频" },
    { value: "audio", label: "音频" },
    { value: "file", label: "文件" },
];

export type FetchedModelItem = { name: string; capabilities: string[] };

/** 按模型名猜一个初始能力，省得几十个模型一个个点。 */
function guessCapabilities(name: string): string[] {
    const value = name.toLowerCase();
    if (/(veo|sora|seedance|kling|minimax|hailuo|runway|pika|vidu|luma)/.test(value)) return ["video"];
    if (/(whisper|tts|speech|audio|music|suno|eleven)/.test(value)) return ["audio"];
    if (/(ppt|psd|svg|deck|slide)/.test(value)) return ["file"];
    if (/(image|dall|flux|stable|midjourney|imagen|mj-|grok-imagine)/.test(value)) return ["image"];
    if (/(gpt-4|gpt-5|gpt-6|claude|gemini-1|gemini-2|glm|qwen|deepseek|chat|o[1-9])/.test(value)) return ["text"];
    return ["image"];
}

/**
 * 「拉取模型」结果弹窗：可筛选、可多选、可全选，每个模型直接点能力标签开关。
 */
export function FetchModelsModal({
    open,
    channelName,
    models,
    existingNames,
    adding,
    onClose,
    onConfirm,
}: {
    open: boolean;
    channelName: string;
    models: string[];
    existingNames: string[];
    adding: boolean;
    onClose: () => void;
    onConfirm: (items: FetchedModelItem[]) => void;
}) {
    const [keyword, setKeyword] = useState("");
    const [selected, setSelected] = useState<string[]>([]);
    const [caps, setCaps] = useState<Record<string, string[]>>({});

    // 每次打开都重置成「未选 + 按名字猜能力」。
    useEffect(() => {
        if (!open) return;
        setKeyword("");
        setSelected([]);
        setCaps(Object.fromEntries(models.map((name) => [name, guessCapabilities(name)])) as Record<string, string[]>);
    }, [open, models]);

    const existing = useMemo(() => new Set(existingNames), [existingNames]);
    const visible = useMemo(() => {
        const value = keyword.trim().toLowerCase();
        return value ? models.filter((name) => name.toLowerCase().includes(value)) : models;
    }, [models, keyword]);
    const selectable = visible.filter((name) => !existing.has(name));
    const allSelected = selectable.length > 0 && selectable.every((name) => selected.includes(name));

    const toggleModel = (name: string) =>
        setSelected((value) => (value.includes(name) ? value.filter((item) => item !== name) : [...value, name]));
    const toggleCapability = (name: string, capability: string) =>
        setCaps((value) => {
            const current = value[name] || [];
            return { ...value, [name]: current.includes(capability) ? current.filter((item) => item !== capability) : [...current, capability] };
        });

    const missing = selected.filter((name) => !(caps[name] || []).length);

    const confirm = () => {
        if (!selected.length || missing.length) return;
        onConfirm(selected.map((name) => ({ name, capabilities: caps[name] || [] })));
    };

    return (
        <Modal
            title={`拉取到的模型 · ${channelName}`}
            open={open}
            onCancel={onClose}
            onOk={confirm}
            okText={selected.length ? `添加 ${selected.length} 个模型` : "请先勾选模型"}
            okButtonProps={{ disabled: !selected.length || missing.length > 0 }}
            confirmLoading={adding}
            cancelText="取消"
            width={720}
            destroyOnHidden
        >
            <div className="mt-3 flex items-center gap-3">
                <div className="min-w-0 flex-1">
                    <Input allowClear placeholder="按模型名筛选" value={keyword} onChange={(event) => setKeyword(event.target.value)} />
                </div>
                <Checkbox
                    className="shrink-0 whitespace-nowrap"
                    checked={allSelected}
                    indeterminate={!allSelected && selectable.some((name) => selected.includes(name))}
                    onChange={(event) => {
                        if (event.target.checked) setSelected((value) => Array.from(new Set([...value, ...selectable])));
                        else setSelected((value) => value.filter((name) => !selectable.includes(name)));
                    }}
                >
                    全选（{selectable.length}）
                </Checkbox>
            </div>

            <div className="mt-3 max-h-[420px] overflow-y-auto rounded-lg border border-line">
                {visible.length ? (
                    visible.map((name) => {
                        const added = existing.has(name);
                        const checked = selected.includes(name);
                        return (
                            <div key={name} className={`flex items-center gap-3 border-b border-line px-3 py-2 last:border-b-0 ${added ? "opacity-50" : ""}`}>
                                <Checkbox disabled={added} checked={checked} onChange={() => toggleModel(name)} />
                                <div className="min-w-0 flex-1 truncate text-sm text-fg" title={name}>
                                    {name}
                                </div>
                                {added ? (
                                    <span className="text-xs text-fg-faint">已添加</span>
                                ) : (
                                    <div className="flex shrink-0 items-center gap-1">
                                        {CAPABILITY_OPTIONS.map((option) => (
                                            <Tag.CheckableTag
                                                key={option.value}
                                                checked={(caps[name] || []).includes(option.value)}
                                                onChange={() => toggleCapability(name, option.value)}
                                            >
                                                {option.label}
                                            </Tag.CheckableTag>
                                        ))}
                                    </div>
                                )}
                            </div>
                        );
                    })
                ) : (
                    <div className="px-3 py-8 text-center text-sm text-fg-faint">{models.length ? "没有匹配的模型" : "上游没有返回模型"}</div>
                )}
            </div>

            <div className="mt-2 text-xs text-fg-faint">
                共 {models.length} 个，已选 {selected.length} 个；能力标签点一下启用（高亮），再点一下关闭。
                {missing.length ? <span className="ml-1 text-red-600">已选模型里有 {missing.length} 个没选能力。</span> : null}
            </div>
        </Modal>
    );
}

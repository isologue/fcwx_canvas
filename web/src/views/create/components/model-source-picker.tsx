"use client";

import { Tooltip } from "antd";

import { ModelPicker } from "@/components/model-picker";
import { modelOptionLabel, type AiConfig } from "@/stores/use-config-store";
import { findUserModel, formatUserModelCost, type UserModelGroup } from "@/stores/use-user-model-store";

/**
 * 模型选择器：默认按用户模型分组展示；管理员可以切到「渠道」直接挑某个渠道模型（调试用）。
 * 视频 / 文件 / 图片三种能力共用，避免每处都写一遍切换逻辑。
 */
export function ModelSourcePicker({
    config,
    value,
    onChange,
    capability,
    groups,
    pickerGroups,
    channelModels,
    isAdmin,
    channelMode,
    onChannelModeChange,
}: {
    config: AiConfig;
    value: string;
    onChange: (value: string) => void;
    capability: "image" | "video" | "file" | "audio";
    groups: UserModelGroup[];
    pickerGroups: Array<{ label: string; options: Array<{ value: string; label: string }> }>;
    channelModels: string[];
    isAdmin: boolean;
    channelMode: boolean;
    onChannelModeChange: (next: boolean) => void;
}) {
    const labelOf = (model: string) => {
        const userModel = findUserModel(groups, model);
        // 渠道模式回落到渠道模型的显示名（管理员能看到渠道名）。
        if (!userModel) return modelOptionLabel(config, model);
        return userModel.creditCost > 0 ? `${userModel.name} · ${formatUserModelCost(userModel)}` : userModel.name;
    };

    return (
        <>
            <ModelPicker
                config={config}
                value={value}
                onChange={onChange}
                capability={capability}
                groups={channelMode ? undefined : pickerGroups}
                placeholder={channelMode || pickerGroups.length ? undefined : "暂无可用模型"}
                labelOf={labelOf}
                arrow
            />
            {isAdmin ? (
                <Tooltip title={channelMode ? "当前：渠道模型（按具体渠道调用）" : "当前：用户模型（按分组调用，失败自动换渠道）"}>
                    <button
                        type="button"
                        aria-label={`切换模型来源-${capability}`}
                        onClick={() => {
                            const next = !channelMode;
                            onChannelModeChange(next);
                            if (next) {
                                if (channelModels[0]) onChange(channelModels[0]);
                            } else if (pickerGroups[0]) {
                                onChange(pickerGroups[0].options[0].value);
                            }
                        }}
                        className={`flex h-7 items-center gap-1 rounded-full border px-2.5 text-xs transition ${channelMode ? "border-fg bg-surface-hover" : "border-line hover:bg-surface-hover"}`}
                    >
                        <span className="text-fg-muted">{channelMode ? "渠道" : "分组"}</span>
                    </button>
                </Tooltip>
            ) : null}
        </>
    );
}

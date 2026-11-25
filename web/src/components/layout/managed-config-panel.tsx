"use client";

import { App, Button, Form, Select } from "antd";
import { Coins } from "lucide-react";
import { useEffect, useMemo, useState } from "react";

import { modelOptionLabel, selectableModelsByCapability, useConfigStore, type ModelCapability } from "@/stores/use-config-store";

type CapabilityRow = {
    capability: ModelCapability;
    modelKey: "imageModel" | "videoModel" | "textModel" | "audioModel" | "fileModel";
    label: string;
};

const rows: CapabilityRow[] = [
    { capability: "image", modelKey: "imageModel", label: "生图" },
    { capability: "video", modelKey: "videoModel", label: "视频" },
    { capability: "text", modelKey: "textModel", label: "语言" },
    { capability: "audio", modelKey: "audioModel", label: "音频" },
    { capability: "file", modelKey: "fileModel", label: "文件" },
];

/**
 * 普通用户在托管模式下的配置面板：
 * 只负责「选模型 / 看余额」，渠道地址、密钥与脚本由管理员在后台统一维护。
 */
export function ManagedConfigPanel() {
    const { message } = App.useApp();
    const config = useConfigStore((state) => state.config);
    const updateConfig = useConfigStore((state) => state.updateConfig);
    const [balance, setBalance] = useState<number | null>(null);

    useEffect(() => {
        let cancelled = false;
        void fetch("/go-api/credits/balance", { cache: "no-store" })
            .then((res) => res.json() as Promise<{ code: number; data?: { balance?: number } }>)
            .then((payload) => {
                if (!cancelled && payload.code === 0) setBalance(payload.data?.balance ?? 0);
            })
            .catch(() => null);
        return () => {
            cancelled = true;
        };
    }, []);

    // 每个能力单独列出候选模型；渠道与密钥不可见，只显示模型名与来源渠道名。
    const optionsByCapability = useMemo(() => {
        const map = {} as Record<string, Array<{ value: string; label: string }>>;
        for (const row of rows) {
            map[row.capability] = selectableModelsByCapability(config, row.capability).map((value) => ({
                value,
                label: modelOptionLabel(config, value),
            }));
        }
        return map;
    }, [config]);

    return (
        <div className="flex flex-col gap-5">
            <div className="flex items-center gap-2 rounded-lg border border-line bg-subtle px-4 py-3">
                <Coins className="size-4 text-fg-muted" />
                <span className="text-sm text-fg-muted">剩余点数</span>
                <span className="text-sm font-semibold tabular-nums text-fg">{balance === null ? "—" : balance}</span>
                <Button
                    size="small"
                    type="link"
                    className="ml-auto"
                    onClick={() => void message.info("充值请联系管理员，或在「我的资产」查看使用记录")}
                >
                    如何充值
                </Button>
            </div>

            <div className="text-xs text-fg-muted">模型由平台统一提供，你只需要挑选要用的模型。切换模型不影响已有画布内容。</div>

            <Form layout="vertical" requiredMark={false}>
                <div className="grid gap-4 md:grid-cols-2">
                    {rows.map((row) => {
                        const options = optionsByCapability[row.capability] || [];
                        if (!options.length) return null;
                        return (
                            <Form.Item key={row.modelKey} label={`默认${row.label}模型`} className="mb-0">
                                <Select
                                    value={config[row.modelKey]}
                                    options={options}
                                    placeholder="请选择模型"
                                    onChange={(value) => updateConfig(row.modelKey, value)}
                                />
                            </Form.Item>
                        );
                    })}
                </div>
            </Form>

            <div className="rounded-lg border border-line px-4 py-3 text-xs text-fg-muted">
                管理员尚未开放自定义渠道。如需使用自己的密钥，请联系管理员开通。
            </div>
        </div>
    );
}
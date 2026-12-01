"use client";

import { App } from "antd";
import { useRef, useState, type ChangeEvent } from "react";

type ConfigTransferOptions = {
    /** 下载文件名前缀，例如「渠道配置」。 */
    title: string;
    /** 相对 /go-api 的导出路径。 */
    exportPath: string;
    /** 相对 /go-api 的导入路径。 */
    importPath: string;
    /** 导入前确认弹窗里的风险提示。 */
    warning: string;
    /** 导入成功后刷新页面数据。 */
    onImported: () => void | Promise<void>;
};

const RESULT_LABELS: Record<string, string> = {
    channels: "渠道",
    credentials: "密钥",
    models: "模型",
    groups: "分组",
    candidates: "候选",
};

/**
 * 管理后台配置导入导出：下载 JSON、选文件、二次确认、导入后刷新。
 * 导入接口只做 upsert，不会删除线上已有但文件里没有的数据。
 */
export function useConfigTransfer({ title, exportPath, importPath, warning, onImported }: ConfigTransferOptions) {
    const { message, modal } = App.useApp();
    const inputRef = useRef<HTMLInputElement>(null);
    const [exporting, setExporting] = useState(false);
    const [importing, setImporting] = useState(false);

    const exportConfig = async () => {
        setExporting(true);
        try {
            const payload = (await fetch(`/go-api${exportPath}`, { cache: "no-store" }).then((res) => res.json())) as {
                code: number;
                msg?: string;
                data?: unknown;
            };
            if (payload.code !== 0 || !payload.data) throw new Error(payload.msg || "导出失败");
            const blob = new Blob([JSON.stringify(payload.data, null, 2)], { type: "application/json" });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement("a");
            anchor.href = url;
            anchor.download = `${title}-${new Date().toISOString().slice(0, 10)}.json`;
            anchor.click();
            URL.revokeObjectURL(url);
            message.success(`已导出${title}`);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "导出失败");
        } finally {
            setExporting(false);
        }
    };

    const onFileChange = async (event: ChangeEvent<HTMLInputElement>) => {
        const file = event.target.files?.[0];
        event.target.value = "";
        if (!file) return;
        let parsed: unknown;
        try {
            parsed = JSON.parse(await file.text());
        } catch {
            message.error("文件不是合法的 JSON");
            return;
        }
        modal.confirm({
            title: `导入${title}？`,
            content: <div className="text-sm leading-6 text-fg-muted">{warning}</div>,
            okText: "确认导入",
            cancelText: "取消",
            onOk: async () => {
                setImporting(true);
                try {
                    const payload = (await fetch(`/go-api${importPath}`, {
                        method: "POST",
                        headers: { "Content-Type": "application/json" },
                        body: JSON.stringify(parsed),
                    }).then((res) => res.json())) as { code: number; msg?: string; data?: Record<string, number> };
                    if (payload.code !== 0) throw new Error(payload.msg || "导入失败");
                    const summary = Object.entries(payload.data || {})
                        .map(([key, value]) => `${RESULT_LABELS[key] || key} ${value} 个`)
                        .join(" · ");
                    message.success(summary ? `导入完成：${summary}` : "导入完成");
                    await onImported();
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "导入失败");
                } finally {
                    setImporting(false);
                }
            },
        });
    };

    return { inputRef, exporting, importing, exportConfig, onFileChange };
}

"use client";

import { App, Button, Input, Table, Tag } from "antd";
import type { ColumnsType } from "antd/es/table";
import { Coins } from "lucide-react";
import { useCallback, useEffect, useState } from "react";


type Transaction = {
    id: string;
    amount: number;
    type: string;
    reason: string;
    balanceAfter: number;
    modelId?: string;
    createdAt: string;
};

const typeLabels: Record<string, { label: string; color: string }> = {
    consume: { label: "消耗", color: "blue" },
    refund: { label: "退回", color: "green" },
    admin_adjust: { label: "管理员调整", color: "gold" },
    redeem: { label: "兑换码", color: "purple" },
};

/** 把接口返回时间格式化成易读的本地时间。 */
function formatTime(value: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

export default function CreditsPage() {
    const { message } = App.useApp();
    const [balance, setBalance] = useState(0);
    const [transactions, setTransactions] = useState<Transaction[]>([]);
    const [loading, setLoading] = useState(true);
    const [code, setCode] = useState("");
    const [redeeming, setRedeeming] = useState(false);

    const load = useCallback(async () => {
        try {
            const [balanceRes, historyRes] = await Promise.all([
                fetch("/go-api/credits/balance", { cache: "no-store" }).then((res) => res.json()),
                fetch("/go-api/credits/transactions?limit=200", { cache: "no-store" }).then((res) => res.json()),
            ]);
            if (balanceRes.code === 0) setBalance(balanceRes.data?.balance ?? 0);
            if (historyRes.code === 0) setTransactions((historyRes.data?.transactions ?? []) as Transaction[]);
        } catch {
            message.error("点数记录加载失败");
        } finally {
            setLoading(false);
        }
    }, [message]);

    useEffect(() => {
        void load();
    }, [load]);

    const redeem = async () => {
        const value = code.trim();
        if (!value) {
            message.warning("请输入兑换码");
            return;
        }
        setRedeeming(true);
        try {
            const response = await fetch("/go-api/credits/redeem", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ code: value }),
            });
            const payload = (await response.json().catch(() => null)) as { code?: number; msg?: string; data?: { credits?: number; balanceAfter?: number } } | null;
            if (!response.ok || payload?.code !== 0) throw new Error(payload?.msg || "兑换失败");
            message.success(`兑换成功，到账 ${payload.data?.credits ?? 0} 点`);
            setCode("");
            await load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "兑换失败");
        } finally {
            setRedeeming(false);
        }
    };

    const columns: ColumnsType<Transaction> = [
        {
            title: "时间",
            dataIndex: "createdAt",
            key: "createdAt",
            width: 180,
            render: (value: string) => <span className="tabular-nums text-fg-muted">{formatTime(value)}</span>,
        },
        {
            title: "类型",
            dataIndex: "type",
            key: "type",
            width: 120,
            render: (value: string) => {
                const meta = typeLabels[value] ?? { label: value, color: "default" };
                return <Tag color={meta.color}>{meta.label}</Tag>;
            },
        },
        {
            title: "说明",
            dataIndex: "reason",
            key: "reason",
            render: (value: string) => <span>{value || "—"}</span>,
        },
        {
            title: "变动",
            dataIndex: "amount",
            key: "amount",
            width: 110,
            align: "right",
            render: (value: number) => (
                <span className={`tabular-nums font-medium ${value >= 0 ? "text-emerald-600" : "text-fg"}`}>
                    {value > 0 ? `+${value}` : value}
                </span>
            ),
        },
        {
            title: "变动后余额",
            dataIndex: "balanceAfter",
            key: "balanceAfter",
            width: 130,
            align: "right",
            render: (value: number) => <span className="tabular-nums text-fg-muted">{value}</span>,
        },
    ];

    return (
        <main className="h-full overflow-auto bg-background text-fg">
            <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-6 py-10">
                <div className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-6">
                    <div>
                        <div className="text-xs text-fg-muted">账户</div>
                        <h1 className="mt-3 text-3xl font-semibold">点数记录</h1>
                        <p className="mt-2 text-sm text-fg-muted">查看剩余点数与每一次消耗、退回明细。</p>
                    </div>
                    <div className="flex items-center gap-2 rounded-lg border border-line bg-subtle px-4 py-3">
                        <Coins className="size-4 text-fg-muted" />
                        <span className="text-sm text-fg-muted">剩余点数</span>
                        <span className="text-xl font-semibold tabular-nums text-fg">{balance}</span>
                    </div>
                </div>

                {/* 兑换码入口放在流水上方：用户来这一页通常就是为了充值或对账。 */}
                <div className="flex flex-wrap items-end gap-3 rounded-lg border border-line bg-surface px-4 py-4">
                    <div className="flex min-w-56 flex-1 flex-col gap-1">
                        <span className="text-sm text-fg">兑换码充值</span>
                        <Input
                            value={code}
                            onChange={(event) => setCode(event.target.value.toUpperCase())}
                            onPressEnter={() => void redeem()}
                            placeholder="输入兑换码，例如 ABCD-EFGH-JKMN"
                            className="font-mono"
                            allowClear
                        />
                    </div>
                    <Button type="primary" loading={redeeming} onClick={() => void redeem()}>
                        立即兑换
                    </Button>
                </div>

                <Table
                    rowKey="id"
                    loading={loading}
                    columns={columns}
                    dataSource={transactions}
                    pagination={{ pageSize: 20, showSizeChanger: false }}
                    locale={{ emptyText: "还没有点数记录，生成内容后这里会显示扣费明细。" }}
                />

                <div className="text-xs text-fg-muted">点数不足时可用兑换码充值，或联系管理员。扣费失败的生成会自动退回点数。</div>
            </div>
        </main>
    );
}
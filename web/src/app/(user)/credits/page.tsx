"use client";

import { App, Table, Tag } from "antd";
import type { ColumnsType } from "antd/es/table";
import { Coins, Wallet } from "lucide-react";
import Link from "next/link";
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
                        <p className="mt-2 text-sm text-fg-muted">查看每一次消耗、退回明细；充值请到钱包。</p>
                    </div>
                    <div className="flex items-center gap-3">
                    <Link href="/wallet" className="inline-flex h-9 items-center gap-2 rounded-md border border-line px-3 text-sm text-fg-muted transition hover:bg-surface-hover hover:text-fg">
                        <Wallet className="size-4" />
                        <span>去钱包充值</span>
                    </Link>
                    <div className="flex items-center gap-2 rounded-lg border border-line bg-subtle px-4 py-3">
                        <Coins className="size-4 text-fg-muted" />
                        <span className="text-sm text-fg-muted">剩余点数</span>
                        <span className="text-xl font-semibold tabular-nums text-fg">{balance}</span>
                    </div>
                    </div>
                </div>

                <Table
                    rowKey="id"
                    loading={loading}
                    columns={columns}
                    dataSource={transactions}
                    pagination={{ pageSize: 20, showSizeChanger: false }}
                    locale={{ emptyText: "还没有点数记录，生成内容后这里会显示扣费明细。" }}
                />

                <div className="text-xs text-fg-muted">点数不足请去钱包充值。扣费失败的生成会自动退回点数。</div>
            </div>
        </main>
    );
}
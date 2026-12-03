"use client";

import { App, DatePicker, Input, Segmented, Select, Table, Tag } from "antd";
import type { ColumnsType } from "antd/es/table";
import { Coins, Wallet } from "lucide-react";
import Link from "next/link";
import { useCallback, useEffect, useRef, useState } from "react";
import dayjs, { type Dayjs } from "dayjs";

import { useUserStore } from "@/stores/use-user-store";

type Transaction = {
    id: string;
    userId?: string;
    username?: string;
    displayName?: string;
    amount: number;
    type: string;
    refunded?: boolean;
    reason: string;
    balanceAfter: number;
    modelId?: string;
    createdAt: string;
};

type QuickRangeKey = "today" | "yesterday" | "7d" | "week" | "30d" | "month";

const typeLabels: Record<string, { label: string; color: string }> = {
    consume: { label: "消耗", color: "blue" },
    refund: { label: "退回", color: "green" },
    admin_adjust: { label: "管理员调整", color: "gold" },
    redeem: { label: "兑换码", color: "purple" },
};

const quickRangeOptions = [
    { value: "today", label: "今天" },
    { value: "yesterday", label: "昨天" },
    { value: "7d", label: "7 天" },
    { value: "week", label: "本周" },
    { value: "30d", label: "30 天" },
    { value: "month", label: "本月获得" },
];

const typeOptions = [
    { value: "", label: "全部类型" },
    { value: "consume", label: "消耗" },
    { value: "refund", label: "退回" },
    { value: "admin_adjust", label: "管理员调整" },
    { value: "redeem", label: "兑换码" },
];

/** 把接口返回时间格式化成易读的本地时间。 */
function formatTime(value: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

function quickRangeBounds(key: QuickRangeKey): [Dayjs, Dayjs] {
    const now = dayjs();
    if (key === "yesterday") return [now.subtract(1, "day").startOf("day"), now.subtract(1, "day").endOf("day")];
    if (key === "7d") return [now.subtract(6, "day").startOf("day"), now];
    if (key === "30d") return [now.subtract(29, "day").startOf("day"), now];
    if (key === "month") return [now.startOf("month"), now];
    if (key === "week") {
        const weekday = now.day();
        return [now.subtract(weekday === 0 ? 6 : weekday - 1, "day").startOf("day"), now];
    }
    return [now.startOf("day"), now];
}
export default function CreditsPage() {
    const { message } = App.useApp();
    const isAdmin = useUserStore((state) => state.user?.role === "admin");
    const [balance, setBalance] = useState(0);
    const [transactions, setTransactions] = useState<Transaction[]>([]);
    const [total, setTotal] = useState(0);
    const [loading, setLoading] = useState(true);
    const [scope, setScope] = useState<"mine" | "all">("mine");
    const [quickRange, setQuickRange] = useState<QuickRangeKey | "">("today");
    const [dateRange, setDateRange] = useState<[Dayjs, Dayjs]>(() => quickRangeBounds("today"));
    const [type, setType] = useState("");
    const [keyword, setKeyword] = useState("");
    const [username, setUsername] = useState("");
    const [page, setPage] = useState(1);
    const pageSize = 20;
    // 只接受最后一次筛选请求的结果，避免慢请求覆盖新条件。
    const requestSeqRef = useRef(0);

    const load = useCallback(async () => {
        const seq = ++requestSeqRef.current;
        setLoading(true);
        try {
            const bounds = quickRange ? quickRangeBounds(quickRange) : dateRange;
            const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize), start: bounds[0].toISOString(), end: bounds[1].toISOString() });
            if (type) params.set("type", type);
            if (keyword) params.set("keyword", keyword);
            const historyURL = scope === "all" && isAdmin ? "/go-api/admin/credits/transactions" : "/go-api/credits/transactions";
            if (scope === "all" && isAdmin && username) params.set("username", username);
            const [balanceRes, historyRes] = await Promise.all([
                fetch("/go-api/credits/balance", { cache: "no-store" }).then((res) => res.json()),
                fetch(`${historyURL}?${params.toString()}`, { cache: "no-store" }).then((res) => res.json()),
            ]);
            if (seq !== requestSeqRef.current) return;
            if (balanceRes.code === 0) setBalance(balanceRes.data?.balance ?? 0);
            if (historyRes.code === 0) {
                setTransactions((historyRes.data?.transactions ?? []) as Transaction[]);
                setTotal(Number(historyRes.data?.total ?? 0));
            } else {
                message.error(historyRes.msg || "点数记录加载失败");
            }
        } catch {
            if (seq !== requestSeqRef.current) return;
            message.error("点数记录加载失败");
        } finally {
            if (seq === requestSeqRef.current) setLoading(false);
        }
    }, [dateRange, isAdmin, keyword, message, page, quickRange, scope, type, username]);

    useEffect(() => {
        void load();
    }, [load]);

    const resetPage = () => setPage(1);
    const switchScope = (value: "mine" | "all") => {
        setScope(value);
        resetPage();
    };
    const switchQuickRange = (value: QuickRangeKey) => {
        setQuickRange(value);
        resetPage();
    };
    const switchType = (value: string) => {
        setType(value);
        resetPage();
    };

    const pickerValue = quickRange ? quickRangeBounds(quickRange) : dateRange;

    const columns: ColumnsType<Transaction> = [
        {
            title: "时间",
            dataIndex: "createdAt",
            key: "createdAt",
            width: 180,
            render: (value: string) => <span className="tabular-nums text-fg-muted">{formatTime(value)}</span>,
        },
        ...(scope === "all" && isAdmin
            ? [
                  {
                      title: "用户",
                      key: "user",
                      width: 150,
                      render: (_: unknown, row: Transaction) => (
                          <span className="text-sm">
                              {row.displayName || row.username || row.userId || "—"}
                              {row.username && row.displayName ? <span className="ml-1 text-xs text-fg-muted">@{row.username}</span> : null}
                          </span>
                      ),
                  } satisfies ColumnsType<Transaction>[number],
              ]
            : []),
        {
            title: "类型",
            dataIndex: "type",
            key: "type",
            width: 120,
            render: (value: string, row: Transaction) => {
                const meta = typeLabels[value] ?? { label: value, color: "default" };
                return (
                    <span className="inline-flex items-center gap-1">
                        <Tag color={meta.color}>{meta.label}</Tag>
                        {value === "consume" && row.refunded ? <Tag color="green">已退回</Tag> : null}
                    </span>
                );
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
            <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-6 py-10">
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

                <div className="flex flex-wrap items-center gap-2">
                    {isAdmin ? <Segmented size="small" value={scope} options={[{ value: "mine", label: "我的记录" }, { value: "all", label: "全部用户" }]} onChange={(value) => switchScope(value as "mine" | "all")} /> : null}
                    <DatePicker.RangePicker
                        size="small"
                        className="w-[380px] max-w-full"
                        showTime={{ format: "HH:mm" }}
                        format="YYYY-MM-DD HH:mm"
                        allowClear={false}
                        value={pickerValue}
                        onChange={(values) => {
                            if (!values?.[0] || !values[1]) return;
                            setDateRange([values[0], values[1]]);
                            setQuickRange("");
                            resetPage();
                        }}
                    />
                    <Segmented size="small" value={quickRange || undefined} options={quickRangeOptions} onChange={(value) => switchQuickRange(value as QuickRangeKey)} />
                    <Select size="small" className="w-32" value={type} options={typeOptions} onChange={switchType} />
                    <Input.Search
                        size="small"
                        allowClear
                        className="w-52"
                        placeholder="搜索说明或模型"
                        onChange={(event) => {
                            if (!event.target.value) {
                                setKeyword("");
                                resetPage();
                            }
                        }}
                        onSearch={(value) => {
                            setKeyword(value.trim());
                            resetPage();
                        }}
                    />
                    {isAdmin && scope === "all" ? (
                        <Input.Search
                            size="small"
                            allowClear
                            className="w-44"
                            placeholder="用户名或昵称"
                            onChange={(event) => {
                                if (!event.target.value) {
                                    setUsername("");
                                    resetPage();
                                }
                            }}
                            onSearch={(value) => {
                                setUsername(value.trim());
                                resetPage();
                            }}
                        />
                    ) : null}
                </div>

                <Table
                    rowKey="id"
                    loading={loading}
                    columns={columns}
                    dataSource={transactions}
                    pagination={{ current: page, pageSize, total, showSizeChanger: false, onChange: (next) => setPage(next) }}
                    locale={{ emptyText: "当前筛选条件下还没有点数记录。" }}
                />

                <div className="text-xs text-fg-muted">点数不足请去钱包充值。扣费失败的生成会自动退回点数。</div>
            </div>
        </main>
    );
}

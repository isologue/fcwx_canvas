"use client";

import { useCallback, useEffect, useState } from "react";
import Link from "next/link";
import { App, Button, Input, Tag, Tooltip } from "antd";
import { Coins, ExternalLink, KeyRound, RefreshCw, Ticket, Unplug, Wallet } from "lucide-react";

import { bindMoaiAccount, fetchWalletSummary, refreshMoaiWallet, unbindMoaiAccount, type WalletSummary } from "@/services/api/wallet";

type Transaction = {
    id: string;
    amount: number;
    type: string;
    reason: string;
    createdAt: string;
};

const transactionLabels: Record<string, string> = {
    consume: "消耗",
    refund: "退回",
    admin_adjust: "管理员调整",
    redeem: "兑换码",
};

function formatTime(value: string) {
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

function formatQuota(value: number, unit: number) {
    const amount = unit > 0 ? value / unit : value;
    return amount.toLocaleString("zh-CN", { maximumFractionDigits: 2 });
}

export default function WalletPage() {
    const { message, modal } = App.useApp();
    const [summary, setSummary] = useState<WalletSummary | null>(null);
    const [transactions, setTransactions] = useState<Transaction[]>([]);
    const [loading, setLoading] = useState(true);
    const [binding, setBinding] = useState(false);
    const [refreshing, setRefreshing] = useState(false);
    const [accessToken, setAccessToken] = useState("");
    const [code, setCode] = useState("");
    const [redeeming, setRedeeming] = useState(false);

    const load = useCallback(async () => {
        try {
            const [wallet, history] = await Promise.all([
                fetchWalletSummary(),
                fetch("/go-api/credits/transactions?limit=10", { cache: "no-store" })
                    .then((res) => res.json())
                    .catch(() => null),
            ]);
            setSummary(wallet);
            if (history?.code === 0) setTransactions((history.data?.transactions || []) as Transaction[]);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "钱包加载失败");
        } finally {
            setLoading(false);
        }
    }, [message]);

    useEffect(() => {
        void load();
    }, [load]);

    const bindMoai = async () => {
        const value = accessToken.trim();
        if (!value) {
            message.warning("请填写 MOAI 访问令牌");
            return;
        }
        setBinding(true);
        try {
            const next = await bindMoaiAccount(value);
            setSummary(next);
            setAccessToken("");
            message.success("已绑定 MOAI 账号，生成将直接使用你的余额");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "绑定失败");
        } finally {
            setBinding(false);
        }
    };

    const refreshMoai = async () => {
        setRefreshing(true);
        try {
            setSummary(await refreshMoaiWallet());
            message.success("余额已刷新");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "刷新失败");
        } finally {
            setRefreshing(false);
        }
    };

    const unbindMoai = () => {
        modal.confirm({
            title: "解绑 MOAI 账号",
            content: "解绑后会删除系统为你创建的 API Key，之后生成将重新按平台点数计费。",
            okText: "解绑",
            okButtonProps: { danger: true },
            cancelText: "取消",
            onOk: async () => {
                try {
                    await unbindMoaiAccount();
                    setSummary((prev) => (prev ? { ...prev, binding: { ...prev.binding, bound: false } } : prev));
                    await load();
                    message.success("已解绑");
                } catch (error) {
                    message.error(error instanceof Error ? error.message : "解绑失败");
                }
            },
        });
    };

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
            const payload = (await response.json().catch(() => null)) as { code?: number; msg?: string; data?: { credits?: number } } | null;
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

    const bindingInfo = summary?.binding;
    const bound = Boolean(bindingInfo?.bound);
    const invalid = bindingInfo?.status === "invalid";

    return (
        <main className="h-full overflow-auto bg-background text-fg">
            <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-6 py-10">
                <div className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-6">
                    <div>
                        <div className="text-xs text-fg-muted">账户</div>
                        <h1 className="mt-3 text-3xl font-semibold">钱包</h1>
                        <p className="mt-2 text-sm text-fg-muted">充值点数，或绑定自己的 MOAI 账号直接使用中转站余额。</p>
                    </div>
                    <div className="flex items-center gap-2 rounded-lg border border-line bg-subtle px-4 py-3">
                        <Coins className="size-4 text-fg-muted" />
                        <span className="text-sm text-fg-muted">平台点数</span>
                        <span className="text-xl font-semibold tabular-nums text-fg">{summary?.balance ?? "—"}</span>
                    </div>
                </div>

                <div className="grid gap-4 lg:grid-cols-2">
                    <section className="flex flex-col gap-4 rounded-xl border border-line bg-surface p-5">
                        <div className="flex items-start justify-between gap-3">
                            <div>
                                <div className="flex items-center gap-2 text-sm font-medium">
                                    <KeyRound className="size-4 text-fg-muted" />
                                    我有 MOAI 账号
                                </div>
                                <p className="mt-1 text-xs text-fg-muted">用访问令牌绑定后，生成直接扣中转站余额，不再扣平台点数。</p>
                            </div>
                            {bound ? <Tag color={invalid ? "red" : "green"}>{invalid ? "绑定失效" : "已绑定"}</Tag> : null}
                        </div>

                        {bound && bindingInfo ? (
                            <div className="flex flex-col gap-3">
                                <div className="flex flex-wrap items-center gap-2 text-sm">
                                    <span className="font-medium">{bindingInfo.displayName || bindingInfo.username}</span>
                                    <span className="text-fg-faint">@{bindingInfo.username}</span>
                                    {bindingInfo.group ? <Tag>{bindingInfo.group}</Tag> : null}
                                </div>
                                <div className="grid grid-cols-2 gap-2 text-xs">
                                    <div className="rounded-lg border border-line bg-background px-3 py-2">
                                        <div className="text-fg-faint">中转站余额</div>
                                        <div className="mt-1 text-base font-semibold tabular-nums">{formatQuota(bindingInfo.quota, bindingInfo.quotaPerUnit)}</div>
                                    </div>
                                    <div className="rounded-lg border border-line bg-background px-3 py-2">
                                        <div className="text-fg-faint">已用额度</div>
                                        <div className="mt-1 text-base font-semibold tabular-nums">{formatQuota(bindingInfo.usedQuota, bindingInfo.quotaPerUnit)}</div>
                                    </div>
                                </div>
                                <div className="text-[11px] text-fg-faint">
                                    {bindingInfo.syncedAt ? `最后同步：${formatTime(bindingInfo.syncedAt)}` : "还没有同步过余额"}
                                </div>
                                {bindingInfo.groups.length ? (
                                    <div className="flex flex-wrap gap-1">
                                        {bindingInfo.groups.slice(0, 8).map((group) => (
                                            <Tag key={group.name} className="m-0 text-[11px]">
                                                {group.name}
                                            </Tag>
                                        ))}
                                        {bindingInfo.groups.length > 8 ? <Tag className="m-0 text-[11px]">+{bindingInfo.groups.length - 8}</Tag> : null}
                                    </div>
                                ) : null}
                                <div className="flex flex-wrap gap-2">
                                    <Button size="small" icon={<RefreshCw className="size-3.5" />} loading={refreshing} onClick={() => void refreshMoai()}>
                                        刷新余额
                                    </Button>
                                    <Button size="small" danger icon={<Unplug className="size-3.5" />} onClick={unbindMoai}>
                                        解绑
                                    </Button>
                                </div>
                                <p className="text-xs text-fg-faint">解绑会删除系统为你创建的 MOAI API Key。</p>
                            </div>
                        ) : (
                            <div className="flex flex-col gap-3">
                                <Input.Password
                                    value={accessToken}
                                    onChange={(event) => setAccessToken(event.target.value)}
                                    onPressEnter={() => void bindMoai()}
                                    placeholder="粘贴 MOAI 访问令牌"
                                    autoComplete="off"
                                />
                                <div className="flex flex-wrap items-center gap-2">
                                    <Button type="primary" loading={binding} onClick={() => void bindMoai()}>
                                        绑定并同步余额
                                    </Button>
                                    <Link href="https://image.moai.wiki" target="_blank" className="inline-flex items-center gap-1 text-xs text-fg-muted hover:text-fg">
                                        去 MOAI 获取令牌
                                        <ExternalLink className="size-3" />
                                    </Link>
                                </div>
                                <p className="text-xs text-fg-faint">
                                    获取方式：MOAI 站点 → 个人设置 → 安全 → 访问令牌；复制后粘贴到这里即可。图示后续补充。
                                </p>
                            </div>
                        )}
                    </section>

                    <section className="flex flex-col gap-4 rounded-xl border border-line bg-surface p-5">
                        <div>
                            <div className="flex items-center gap-2 text-sm font-medium">
                                <Ticket className="size-4 text-fg-muted" />
                                我没有 MOAI 账号
                            </div>
                            <p className="mt-1 text-xs text-fg-muted">用兑换码给平台点数充值，生成按平台配置的模型点数扣费。</p>
                        </div>
                        <div className="flex flex-wrap items-end gap-3">
                            <div className="flex min-w-56 flex-1 flex-col gap-1">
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
                        <p className="text-xs text-fg-faint">点数不足时可用兑换码充值，或联系管理员。扣费失败的生成会自动退回点数。</p>
                        <div className="rounded-lg border border-line bg-background px-3 py-2 text-xs text-fg-muted">
                            两份余额互不影响：绑定 MOAI 后，经 MOAI 中转的模型用中转站余额；其它模型仍扣平台点数。
                        </div>
                    </section>
                </div>

                <section className="rounded-xl border border-line bg-surface">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
                        <div className="flex items-center gap-2 text-sm font-medium">
                            <Wallet className="size-4 text-fg-muted" />
                            最近流水
                        </div>
                        <Link href="/credits" className="text-xs text-fg-muted hover:text-fg">
                            查看全部点数记录
                        </Link>
                    </div>
                    {loading ? (
                        <div className="px-4 py-8 text-center text-sm text-fg-faint">加载中…</div>
                    ) : transactions.length ? (
                        <div className="divide-y divide-line">
                            {transactions.map((item) => (
                                <div key={item.id} className="flex flex-wrap items-center justify-between gap-2 px-4 py-2.5 text-sm">
                                    <div className="flex min-w-0 items-center gap-2">
                                        <Tag className="m-0 text-[11px]">{transactionLabels[item.type] || item.type}</Tag>
                                        <span className="truncate text-fg-muted">{item.reason || "—"}</span>
                                    </div>
                                    <div className="flex items-center gap-3">
                                        <span className="text-xs tabular-nums text-fg-faint">{formatTime(item.createdAt)}</span>
                                        <Tooltip title="变动点数">
                                            <span className={`w-16 text-right tabular-nums font-medium ${item.amount >= 0 ? "text-emerald-600" : "text-fg"}`}>
                                                {item.amount > 0 ? `+${item.amount}` : item.amount}
                                            </span>
                                        </Tooltip>
                                    </div>
                                </div>
                            ))}
                        </div>
                    ) : (
                        <div className="px-4 py-8 text-center text-sm text-fg-faint">还没有流水，生成或充值后会显示在这里。</div>
                    )}
                </section>
            </div>
        </main>
    );
}

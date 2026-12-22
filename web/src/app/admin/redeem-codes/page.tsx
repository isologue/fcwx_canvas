"use client";

import { useCallback, useEffect, useState } from "react";
import { App, Button, DatePicker, Form, Input, InputNumber, Modal, Select, Space, Table, Tag, Tooltip } from "antd";
import type { ColumnsType } from "antd/es/table";
import { Ban, Copy, Plus, RefreshCw } from "lucide-react";
import type { Dayjs } from "dayjs";

import { AdminRequired } from "@/components/layout/admin-required";

type RedeemCode = {
    id: string;
    code: string;
    credits: number;
    status: string;
    batchId: string;
    note: string;
    usedBy?: string | null;
    usedAt?: string | null;
    expiresAt?: string | null;
    createdAt: string;
};

type ListResult = {
    items: RedeemCode[];
    total: number;
    unusedCount: number;
    unusedTotal: number;
};

type GenerateForm = {
    count: number;
    credits: number;
    note?: string;
    expiresAt?: Dayjs | null;
};

const STATUS_META: Record<string, { label: string; color: string }> = {
    unused: { label: "未使用", color: "blue" },
    used: { label: "已使用", color: "green" },
    revoked: { label: "已作废", color: "default" },
};

function formatTime(value?: string | null) {
    if (!value) return "";
    const date = new Date(value);
    return Number.isNaN(date.getTime()) ? value : date.toLocaleString("zh-CN", { hour12: false });
}

async function readJSON<T>(response: Response): Promise<{ code: number; msg?: string; data?: T }> {
    const payload = (await response.json().catch(() => null)) as { code: number; msg?: string; data?: T } | null;
    return payload ?? { code: response.status, msg: "响应解析失败" };
}

export default function RedeemCodesPage() {
    const { message } = App.useApp();
    const [form] = Form.useForm<GenerateForm>();
    const [loading, setLoading] = useState(true);
    const [result, setResult] = useState<ListResult>({ items: [], total: 0, unusedCount: 0, unusedTotal: 0 });
    const [status, setStatus] = useState("");
    const [keyword, setKeyword] = useState("");
    const [page, setPage] = useState(1);
    const [pageSize, setPageSize] = useState(20);
    const [selected, setSelected] = useState<string[]>([]);
    const [genOpen, setGenOpen] = useState(false);
    const [generating, setGenerating] = useState(false);
    const [created, setCreated] = useState<RedeemCode[]>([]);
    // 兑换码获取网站：钱包里「获取兑换码」按钮会跳到这里。
    const [purchaseUrl, setPurchaseUrl] = useState("");
    const [savingPurchase, setSavingPurchase] = useState(false);

    const load = useCallback(async () => {
        setLoading(true);
        try {
            const params = new URLSearchParams({ page: String(page), pageSize: String(pageSize) });
            if (status) params.set("status", status);
            if (keyword.trim()) params.set("keyword", keyword.trim());
            const payload = await readJSON<ListResult>(await fetch(`/go-api/admin/redeem-codes?${params}`, { cache: "no-store" }));
            if (payload.code !== 0) throw new Error(payload.msg || "加载失败");
            setResult(payload.data ?? { items: [], total: 0, unusedCount: 0, unusedTotal: 0 });
            setSelected([]);
        } catch (error) {
            message.error(error instanceof Error ? error.message : "加载失败");
        } finally {
            setLoading(false);
        }
    }, [keyword, message, page, pageSize, status]);

    useEffect(() => {
        void load();
        void (async () => {
            try {
                const payload = await readJSON<{ purchaseUrl: string }>(await fetch("/go-api/admin/redeem-config", { cache: "no-store" }));
                if (payload.code === 0) setPurchaseUrl(payload.data?.purchaseUrl || "");
            } catch {
                // 配置读不到不影响兑换码列表。
            }
        })();
    }, [load]);

    const savePurchaseUrl = async () => {
        setSavingPurchase(true);
        try {
            const payload = await readJSON<{ purchaseUrl: string }>(
                await fetch("/go-api/admin/redeem-config", {
                    method: "PUT",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ purchaseUrl: purchaseUrl.trim() }),
                }),
            );
            if (payload.code !== 0) throw new Error(payload.msg || "保存失败");
            setPurchaseUrl(payload.data?.purchaseUrl || "");
            message.success("兑换码获取网站已保存");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存失败");
        } finally {
            setSavingPurchase(false);
        }
    };

    const openGenerate = () => {
        form.setFieldsValue({ count: 10, credits: 100, note: "", expiresAt: null });
        setCreated([]);
        setGenOpen(true);
    };

    const submitGenerate = async () => {
        const values = await form.validateFields();
        setGenerating(true);
        try {
            const payload = await readJSON<{ codes: RedeemCode[]; count: number }>(
                await fetch("/go-api/admin/redeem-codes", {
                    method: "POST",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({
                        count: values.count,
                        credits: values.credits,
                        note: values.note || "",
                        expiresAt: values.expiresAt ? values.expiresAt.toISOString() : "",
                    }),
                }),
            );
            if (payload.code !== 0) throw new Error(payload.msg || "生成失败");
            message.success(`已生成 ${payload.data?.count ?? 0} 张兑换码`);
            // 生成后停在弹窗里直接展示码，方便管理员一次性复制给用户。
            setCreated(payload.data?.codes ?? []);
            await load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "生成失败");
        } finally {
            setGenerating(false);
        }
    };

    const revoke = async (ids: string[]) => {
        if (!ids.length) {
            message.warning("请先选择兑换码");
            return;
        }
        try {
            const payload = await readJSON<{ count: number }>(
                await fetch("/go-api/admin/redeem-codes", {
                    method: "DELETE",
                    headers: { "Content-Type": "application/json" },
                    body: JSON.stringify({ ids }),
                }),
            );
            if (payload.code !== 0) throw new Error(payload.msg || "作废失败");
            message.success(`已作废 ${payload.data?.count ?? 0} 张`);
            await load();
        } catch (error) {
            message.error(error instanceof Error ? error.message : "作废失败");
        }
    };

    const copyCodes = async (codes: string[]) => {
        try {
            await navigator.clipboard.writeText(codes.join("\n"));
            message.success(`已复制 ${codes.length} 张兑换码`);
        } catch {
            message.error("复制失败，请手动选中");
        }
    };

    // 表格勾选的是行 id，复制时按当前列表顺序换成兑换码，每行一个。
    const selectedCodes = result.items.filter((item) => selected.includes(item.id)).map((item) => item.code);

    const columns: ColumnsType<RedeemCode> = [
        {
            title: "兑换码",
            dataIndex: "code",
            key: "code",
            render: (value: string) => (
                <Space size={4}>
                    <span className="font-mono text-sm tabular-nums">{value}</span>
                    <Tooltip title="复制">
                        <Button type="text" size="small" icon={<Copy className="size-3.5" />} onClick={() => void copyCodes([value])} />
                    </Tooltip>
                </Space>
            ),
        },
        {
            title: "面额",
            dataIndex: "credits",
            key: "credits",
            width: 100,
            align: "right",
            render: (value: number) => <span className="tabular-nums">{value}</span>,
        },
        {
            title: "状态",
            dataIndex: "status",
            key: "status",
            width: 100,
            render: (value: string) => {
                const meta = STATUS_META[value] ?? { label: value, color: "default" };
                return <Tag color={meta.color}>{meta.label}</Tag>;
            },
        },
        { title: "备注", dataIndex: "note", key: "note", render: (value: string) => <span className="text-fg-muted">{value || "—"}</span> },
        {
            title: "创建时间",
            dataIndex: "createdAt",
            key: "createdAt",
            width: 180,
            render: (value: string) => <span className="tabular-nums text-fg-muted">{formatTime(value)}</span>,
        },
        {
            title: "使用时间",
            dataIndex: "usedAt",
            key: "usedAt",
            width: 180,
            render: (value?: string | null) => <span className="tabular-nums text-fg-muted">{formatTime(value) || "—"}</span>,
        },
        {
            title: "有效期",
            dataIndex: "expiresAt",
            key: "expiresAt",
            width: 180,
            render: (value?: string | null) => <span className="tabular-nums text-fg-muted">{formatTime(value) || "长期"}</span>,
        },
    ];

    return (
        <AdminRequired>
            <main className="h-full overflow-auto bg-background text-fg">
                <div className="mx-auto flex w-full max-w-6xl flex-col gap-6 px-6 py-10">
                    <div className="flex flex-wrap items-end justify-between gap-4 border-b border-line pb-6">
                        <div>
                            <div className="text-xs text-fg-muted">超级管理员</div>
                            <h1 className="mt-3 text-3xl font-semibold">兑换码</h1>
                            <p className="mt-2 text-sm text-fg-muted">批量生成点数兑换码，发给用户自行充值。</p>
                        </div>
                        <Button type="primary" icon={<Plus className="size-4" />} onClick={openGenerate}>
                            生成兑换码
                        </Button>
                    </div>

                    <div className="flex flex-wrap items-end gap-3 rounded-lg border border-line bg-surface px-4 py-3">
                        <div className="flex min-w-64 flex-1 flex-col gap-1">
                            <span className="text-sm text-fg">兑换码获取网站</span>
                            <Input
                                value={purchaseUrl}
                                onChange={(event) => setPurchaseUrl(event.target.value)}
                                placeholder="https://example.com/buy  （留空则钱包不展示「获取兑换码」按钮）"
                            />
                            <span className="text-xs text-fg-faint">用户在钱包「我没有 MOAI 账号」里点「获取兑换码」会跳到这个地址。</span>
                        </div>
                        <Button type="primary" loading={savingPurchase} onClick={() => void savePurchaseUrl()}>
                            保存
                        </Button>
                    </div>
                    <div className="grid gap-4 sm:grid-cols-3">
                        <div className="rounded-lg border border-line bg-surface px-4 py-3">
                            <div className="text-xs text-fg-muted">兑换码总数</div>
                            <div className="mt-1 text-2xl font-semibold tabular-nums">{result.total}</div>
                        </div>
                        <div className="rounded-lg border border-line bg-surface px-4 py-3">
                            <div className="text-xs text-fg-muted">未使用</div>
                            <div className="mt-1 text-2xl font-semibold tabular-nums">{result.unusedCount}</div>
                        </div>
                        <div className="rounded-lg border border-line bg-surface px-4 py-3">
                            <div className="text-xs text-fg-muted">未使用额度</div>
                            <div className="mt-1 text-2xl font-semibold tabular-nums">{result.unusedTotal}</div>
                        </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-2">
                        <Input placeholder="搜索兑换码或备注" value={keyword} onChange={(event) => { setKeyword(event.target.value); setPage(1); }} className="w-64" allowClear />
                        <Select
                            value={status}
                            onChange={(value) => { setStatus(value); setPage(1); }}
                            className="w-32"
                            options={[
                                { value: "", label: "全部状态" },
                                { value: "unused", label: "未使用" },
                                { value: "used", label: "已使用" },
                                { value: "revoked", label: "已作废" },
                            ]}
                        />
                        <Button icon={<RefreshCw className="size-4" />} onClick={() => void load()}>
                            刷新
                        </Button>
                        <Tooltip title="把勾选的兑换码按每行一个复制到剪贴板">
                            <Button icon={<Copy className="size-4" />} disabled={!selected.length} onClick={() => void copyCodes(selectedCodes)}>
                                复制所选
                            </Button>
                        </Tooltip>
                        <Button danger icon={<Ban className="size-4" />} disabled={!selected.length} onClick={() => void revoke(selected)}>
                            作废所选
                        </Button>
                        {selected.length ? <span className="text-xs text-fg-muted">已选 {selected.length} 张</span> : null}
                    </div>

                    <Table
                        rowKey="id"
                        loading={loading}
                        columns={columns}
                        dataSource={result.items}
                        rowSelection={{ selectedRowKeys: selected, onChange: (keys) => setSelected(keys as string[]) }}
                        pagination={{
                            current: page,
                            pageSize,
                            total: result.total,
                            showSizeChanger: true,
                            pageSizeOptions: [20, 50, 100, 200],
                            onChange: (nextPage, nextSize) => {
                                setPage(nextPage);
                                setPageSize(nextSize);
                            },
                        }}
                        locale={{ emptyText: "还没有兑换码，点右上角生成。" }}
                    />
                </div>

                <Modal
                    title="生成兑换码"
                    open={genOpen}
                    onCancel={() => setGenOpen(false)}
                    onOk={() => void submitGenerate()}
                    confirmLoading={generating}
                    okText="生成"
                    cancelText="关闭"
                    width={created.length ? 720 : 480}
                    destroyOnHidden
                >
                    <Form form={form} layout="vertical" requiredMark={false} className="mt-4">
                        <Form.Item name="count" label="生成数量" rules={[{ required: true, message: "请输入数量" }]} extra="单次最多 500 张">
                            <InputNumber min={1} max={500} className="w-full" />
                        </Form.Item>
                        <Form.Item name="credits" label="每张面额（点数）" rules={[{ required: true, message: "请输入面额" }]}>
                            <InputNumber min={0.01} max={1000000} step={0.01} precision={2} className="w-full" />
                        </Form.Item>
                        <Form.Item name="note" label="备注">
                            <Input placeholder="例如：双十一活动，用户可见" />
                        </Form.Item>
                        <Form.Item name="expiresAt" label="有效期" extra="留空表示长期有效">
                            <DatePicker showTime className="w-full" placeholder="选择过期时间" />
                        </Form.Item>
                    </Form>

                    {created.length ? (
                        <div className="mt-2 flex flex-col gap-2">
                            <div className="flex items-center justify-between">
                                <span className="text-sm text-fg-muted">本次生成 {created.length} 张</span>
                                <Button size="small" icon={<Copy className="size-3.5" />} onClick={() => void copyCodes(created.map((item) => item.code))}>
                                    复制全部
                                </Button>
                            </div>
                            <div className="max-h-56 overflow-auto rounded-lg border border-line bg-subtle p-3 font-mono text-sm leading-6">
                                {created.map((item) => (
                                    <div key={item.id}>{item.code}</div>
                                ))}
                            </div>
                        </div>
                    ) : null}
                </Modal>
            </main>
        </AdminRequired>
    );
}

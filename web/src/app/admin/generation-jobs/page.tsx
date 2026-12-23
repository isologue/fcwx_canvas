"use client";

import { useEffect, useState } from "react";
import { App, Button, Form, InputNumber } from "antd";
import { LoaderCircle, Save } from "lucide-react";

import { AdminRequired } from "@/components/layout/admin-required";
import { readGenerationJobSettings, saveGenerationJobSettings, type GenerationJobSettings } from "@/services/api/generation-jobs";

/** 后端默认值：读取失败或字段为 0 时用它兜底，与 server 端 generation_job_settings.go 保持一致。 */
const DEFAULT_SETTINGS: GenerationJobSettings = {
    maxConcurrent: 1314,
    maxConcurrentPerUser: 520,
    maxPendingPerUser: 100,
    queueTimeoutSeconds: 600,
    runTimeoutSeconds: 10800,
    pollIntervalSeconds: 3,
    retentionDays: 7,
};

type FieldMeta = {
    name: keyof GenerationJobSettings;
    label: string;
    unit: string;
    min: number;
    max: number;
    hint: string;
};

const CONCURRENCY_FIELDS: FieldMeta[] = [
    {
        name: "maxConcurrent",
        label: "全站并发",
        unit: "个",
        min: 1,
        max: 10000,
        hint: "全站同时执行的任务数上限（1-10000）。调小后新任务进入排队、等待时间变长；调大更吃上游配额与服务器资源。",
    },
    {
        name: "maxConcurrentPerUser",
        label: "单用户并发",
        unit: "个",
        min: 1,
        max: 10000,
        hint: "单个用户同时执行的任务数上限（1-10000），超出后该用户的新任务进入排队；大于全站并发时按全站并发生效。",
    },
    {
        name: "maxPendingPerUser",
        label: "单用户未结束任务",
        unit: "个",
        min: 1,
        max: 10000,
        hint: "单个用户「排队 + 执行中」的任务总数上限（1-10000），默认 100。超过后新提交直接返回 429，用来防止单个账号把队列和数据库灌满。",
    },
];

const TIMEOUT_FIELDS: FieldMeta[] = [
    {
        name: "queueTimeoutSeconds",
        label: "排队等待上限",
        unit: "秒",
        min: 1,
        max: 86400,
        hint: "任务在队列里等待超过这个时间仍未开始执行，会判定失败并退回该任务预扣的点数（1-86400 秒）。",
    },
    {
        name: "runTimeoutSeconds",
        label: "单任务执行上限",
        unit: "秒",
        min: 30,
        max: 43200,
        hint: "任务开始执行后超过这个时间会中断并退回预扣点数；同步请求与异步轮询都受这个上限约束。长视频等耗时任务请留足时间（30-43200 秒，默认 10800 秒即 3 小时）。",
    },
    {
        name: "pollIntervalSeconds",
        label: "上游轮询间隔",
        unit: "秒",
        min: 1,
        max: 60,
        hint: "异步任务间隔多久查一次上游结果（1-60 秒）。调短结果回来更快、上游查询压力更大；不影响点数结算。",
    },
];

const RETENTION_FIELDS: FieldMeta[] = [
    {
        name: "retentionDays",
        label: "已结束任务记录保留",
        unit: "天",
        min: 1,
        max: 365,
        hint: "只清理成功、失败、取消这些已结束任务的记录，不会删除「我的素材」里的文件（1-365 天）。",
    },
];

const ALL_FIELDS = [...CONCURRENCY_FIELDS, ...TIMEOUT_FIELDS, ...RETENTION_FIELDS];

/** 后端把 0 视为「沿用默认值」，回填时折成具体默认值，避免出现 0 导致表单校验不通过。 */
function normalizeSettings(value?: Partial<GenerationJobSettings> | null): GenerationJobSettings {
    const next = { ...DEFAULT_SETTINGS };
    for (const field of ALL_FIELDS) {
        const raw = Math.round(Number(value?.[field.name]));
        if (Number.isFinite(raw) && raw > 0) next[field.name] = Math.min(field.max, Math.max(field.min, raw));
    }
    return next;
}

function SettingsFields({ fields }: { fields: FieldMeta[] }) {
    return (
        <div className="grid gap-x-6 md:grid-cols-2">
            {fields.map((field) => (
                <Form.Item key={field.name} name={field.name} label={field.label} rules={[{ required: true, message: `请填写${field.label}` }]} extra={field.hint}>
                    <InputNumber min={field.min} max={field.max} step={1} precision={0} addonAfter={field.unit} className="w-full" />
                </Form.Item>
            ))}
        </div>
    );
}

export default function AdminGenerationJobsPage() {
    const { message } = App.useApp();
    const [form] = Form.useForm<GenerationJobSettings>();
    const [loading, setLoading] = useState(true);
    const [saving, setSaving] = useState(false);

    useEffect(() => {
        void readGenerationJobSettings()
            .then((settings) => form.setFieldsValue(normalizeSettings(settings)))
            .catch((error) => {
                form.setFieldsValue(DEFAULT_SETTINGS);
                message.error(error instanceof Error ? error.message : "读取生成任务设置失败");
            })
            .finally(() => setLoading(false));
    }, [form, message]);

    const save = async () => {
        let values: GenerationJobSettings;
        try {
            values = await form.validateFields();
        } catch {
            return;
        }
        setSaving(true);
        try {
            const saved = await saveGenerationJobSettings(values);
            form.setFieldsValue(normalizeSettings(saved));
            message.success("生成任务设置已保存，立即生效");
        } catch (error) {
            message.error(error instanceof Error ? error.message : "保存生成任务设置失败");
        } finally {
            setSaving(false);
        }
    };

    return (
        <AdminRequired>
            <main className="h-full overflow-auto bg-background text-fg">
                <div className="mx-auto flex w-full max-w-3xl flex-col gap-6 px-6 py-10">
                    <div className="flex items-start justify-between gap-4">
                        <div>
                            <h1 className="text-lg font-semibold text-fg">生成任务</h1>
                            <p className="mt-1 text-sm text-fg-muted">图片、视频、音频、PPT/PSD 等非流式生成由服务端排队执行，切页或刷新不会中断。这里调整队列的并发与超时，保存后立即生效，无需重启。</p>
                        </div>
                        <Button type="primary" icon={<Save className="size-4" />} loading={saving} onClick={() => void save()}>
                            保存
                        </Button>
                    </div>

                    {loading ? (
                        <div className="flex items-center justify-center py-20 text-fg-muted">
                            <LoaderCircle className="size-5 animate-spin" />
                        </div>
                    ) : (
                        <Form form={form} layout="vertical" requiredMark={false} initialValues={DEFAULT_SETTINGS}>
                            <section className="rounded-xl border border-line bg-surface p-5">
                                <h2 className="text-sm font-semibold text-fg">并发</h2>
                                <p className="mb-4 mt-1 text-xs text-fg-muted">同时执行的任务数。调小后新任务排队等待，已经在执行的任务不受影响。</p>
                                <SettingsFields fields={CONCURRENCY_FIELDS} />
                            </section>
                            <section className="mt-4 rounded-xl border border-line bg-surface p-5">
                                <h2 className="text-sm font-semibold text-fg">排队、执行与轮询</h2>
                                <p className="mb-4 mt-1 text-xs text-fg-muted">排队超时、执行超时或上游失败会让任务失败并退回已扣点数；用户主动取消不退点（消费保留）；成功完成也不退点。</p>
                                <SettingsFields fields={TIMEOUT_FIELDS} />
                            </section>
                            <section className="mt-4 rounded-xl border border-line bg-surface p-5">
                                <h2 className="text-sm font-semibold text-fg">记录保留</h2>
                                <p className="mb-4 mt-1 text-xs text-fg-muted">只影响服务端的任务记录，不影响用户素材与已经生成的结果。</p>
                                <SettingsFields fields={RETENTION_FIELDS} />
                            </section>
                        </Form>
                    )}
                </div>
            </main>
        </AdminRequired>
    );
}

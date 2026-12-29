import { App } from "antd";
import { useEffect, useRef } from "react";
import { getGenerationJobBySubmitId, readGenerationJob, type GenerationJobView } from "@/services/api/generation-jobs";
import { useUserStore } from "@/stores/use-user-store";

export type GenerationCancelTarget = {
    jobId?: string;
    submitId?: string;
    platformCharged?: boolean;
    billingPending?: boolean;
    onJobRead?: (job: GenerationJobView) => void;
    isCurrent: () => boolean;
};

/** 只读核对本次任务的实际扣点；确认前不写取消意图、不打断请求。 */
export function useConfirmGenerationCancel() {
    const { modal, message } = App.useApp();
    const pending = useRef(new Set<string>());
    const mounted = useRef(true);
    const dialogs = useRef(new Set<ReturnType<typeof modal.confirm>>());
    useEffect(() => {
        mounted.current = true;
        return () => {
            mounted.current = false;
            dialogs.current.forEach((dialog) => dialog.destroy());
            dialogs.current.clear();
        };
    }, []);

    return async (key: string, targets: GenerationCancelTarget[], cancel: () => void) => {
        if (!mounted.current || pending.current.has(key)) return;
        if (!targets.some((target) => target.isCurrent())) return;
        const billingPending = () => targets.some((target) => target.isCurrent() && target.billingPending);
        const warnPending = () => message.warning("暂时无法确认任务扣点状态，请稍后重试取消；任务仍在继续生成");
        if (billingPending()) { warnPending(); return; }
        if (targets.every((target) => !target.isCurrent() || target.platformCharged === false || (!target.jobId && !target.submitId && !target.platformCharged))) {
            cancel();
            return;
        }
        pending.current.add(key);
        const userId = useUserStore.getState().user?.id;
        const current = () => mounted.current && useUserStore.getState().user?.id === userId && targets.some((target) => target.isCurrent());
        try {
            const charges = await Promise.all(targets.map(async (target) => {
                if (!target.isCurrent()) return false;
                if (target.platformCharged !== undefined) return target.platformCharged;
                if (!target.jobId && !target.submitId) return target.platformCharged === true;
                const job = target.jobId ? await readGenerationJob(target.jobId) : await getGenerationJobBySubmitId(target.submitId!);
                if (!job || (target.jobId && job.id !== target.jobId)) throw new Error("提交结果仍待确认");
                target.onJobRead?.(job);
                return target.isCurrent() && Boolean(job?.platformCharged && (job.status === "queued" || job.status === "running"));
            }));
            if (!current()) return;
            if (billingPending()) { warnPending(); return; }
            if (charges.some((charged, index) => charged && targets[index].isCurrent())) {
                const dialog = modal.confirm({
                    title: "确定取消生成？",
                    content: "手动取消进行中的任务无法退款，确定取消吗？",
                    okText: "确定取消",
                    cancelText: "继续生成",
                    okButtonProps: { danger: true },
                    closable: true,
                    autoFocusButton: "cancel",
                });
                dialogs.current.add(dialog);
                const confirmed = await dialog;
                dialogs.current.delete(dialog);
                if (!confirmed || !current()) return;
            }
            if (billingPending()) { warnPending(); return; }
            cancel();
        } catch {
            if (current()) warnPending();
        } finally {
            pending.current.delete(key);
        }
    };
}

import { expect, test } from "bun:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import * as React from "react";

const read = (path: string) => fs.readFileSync(new URL("../src/" + path, import.meta.url), "utf8").replace(/\r\n/g, "\n");
function run(code: string, env: object, expression: string): any {
    const output = ts.transpileModule(code.replace(/^import .*;\n/gm, "").replace(/export /g, ""), { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.None, jsx: ts.JsxEmit.React } }).outputText;
    return vm.runInNewContext(output + "\n;(" + expression + ");", { React, ...env });
}
function between(source: string, start: string, end: string) {
    const a = source.indexOf(start), b = source.indexOf(end, a + start.length);
    if (a < 0 || b < 0) throw new Error("missing code marker: " + start);
    return source.slice(a, b);
}
function harness() {
    let userId = "user", cleanup = () => {}, query: (id: string) => any = (id) => ({ id, status: "running", platformCharged: true });
    const dialogs: Array<{ options: any; resolve: (confirmed: boolean) => void; destroyed: boolean }> = [], reads: string[] = [], warnings: string[] = [];
    const env = {
        useRef: (current: any) => ({ current }),
        useEffect: (effect: Function) => { cleanup = effect(); },
        useUserStore: { getState: () => ({ user: { id: userId } }) },
        App: { useApp: () => ({ message: { warning: (text: string) => warnings.push(text) }, modal: { confirm: (options: object) => {
            const gate = Promise.withResolvers<boolean>();
            const dialog = { options, resolve: gate.resolve, destroyed: false };
            dialogs.push(dialog);
            return Object.assign(gate.promise, { destroy: () => { dialog.destroyed = true; gate.resolve(false); } });
        } } }) },
        readGenerationJob: (id: string) => { reads.push("job:" + id); return query(id); },
        getGenerationJobBySubmitId: (id: string) => { reads.push("submit:" + id); return query(id); },
    };
    const confirm = run(read("hooks/use-confirm-generation-cancel.ts"), env, "useConfirmGenerationCancel()");
    return { confirm, dialogs, reads, warnings, cleanup: () => cleanup(), setQuery: (fn: typeof query) => { query = fn; }, setUser: (id: string) => { userId = id; } };
}
const canvasScope = () => run(between(read("views/canvas/project.tsx"), "function canvasGenerationStopNodes", "export default function CanvasPage"), { NODE_STATUS_LOADING: "loading" }, "canvasGenerationStopNodes");
const tick = () => new Promise((resolve) => setTimeout(resolve, 0));

test("66-P1-2 文本 POST 扣点未知时保留请求，收到头后才能确认/免费停止", async () => {
    for (const charged of [true, false]) {
        const h = harness(); let cancelled = 0, pending = true, billed: boolean | undefined;
        const targets = [{ get billingPending() { return pending; }, get platformCharged() { return billed; }, isCurrent: () => true }];
        await h.confirm("text", targets, () => cancelled++);
        expect(cancelled).toBe(0); expect(h.dialogs).toHaveLength(0); expect(h.warnings).toHaveLength(1);
        pending = false; billed = charged;
        const waiting = h.confirm("text", targets, () => cancelled++); await tick();
        if (charged) { expect(cancelled).toBe(0); h.dialogs[0]!.resolve(true); }
        await waiting; expect(cancelled).toBe(1);
    }
});

test("66-P1-2 并行流免费响应不能掩盖另一条未知扣点，弹窗期间新 POST 也不能被顺带中断", async () => {
    const h = harness(); let cancelled = 0, pending = true;
    const targets = [{ platformCharged: false, isCurrent: () => true }, { get billingPending() { return pending; }, isCurrent: () => true }];
    await h.confirm("parallel", targets, () => cancelled++);
    expect(cancelled).toBe(0); expect(h.warnings).toHaveLength(1);
    pending = false;
    const waiting = h.confirm("parallel", [{ platformCharged: true, isCurrent: () => true }, targets[1]!], () => cancelled++);
    await tick(); pending = true; h.dialogs[0]!.resolve(true); await waiting;
    expect(cancelled).toBe(0); expect(h.warnings).toHaveLength(2);
});

for (const answer of [true, false]) test(`P3-1 已扣点任务确认=${answer}：只有确认后才执行取消`, async () => {
    const h = harness(); let cancelled = 0;
    const waiting = h.confirm("task", [{ jobId: "paid", platformCharged: true, isCurrent: () => true }], () => cancelled++);
    await tick();
    expect(cancelled).toBe(0); expect(h.dialogs).toHaveLength(1);
    expect(h.dialogs[0]!.options).toMatchObject({ content: "手动取消进行中的任务无法退款，确定取消吗？", okText: "确定取消", cancelText: "继续生成", closable: true });
    h.dialogs[0]!.resolve(answer); await waiting;
    expect(cancelled).toBe(answer ? 1 : 0);
});

for (const scenario of ["preparing", "byok", "free-model", "admin-channel"]) test(`P3-1 ${scenario}不弹不退款警告，直接停止`, async () => {
    const h = harness(); let cancelled = 0;
    await h.confirm("task", [{ ...(scenario === "preparing" ? {} : { jobId: "free", platformCharged: false }), isCurrent: () => true }], () => cancelled++);
    expect(cancelled).toBe(1); expect(h.dialogs).toHaveLength(0); expect(h.reads).toHaveLength(0);
});

for (const source of ["jobId", "submitId"]) test(`P3-1 刷新或丢回执：按${source}只读核对实际扣点再确认`, async () => {
    const h = harness(); let cancelled = 0;
    const waiting = h.confirm("task", [{ [source]: "saved", isCurrent: () => true }], () => cancelled++);
    await tick(); expect(h.reads).toEqual([source === "jobId" ? "job:saved" : "submit:saved"]);
    expect(cancelled).toBe(0); h.dialogs[0]!.resolve(true); await waiting; expect(cancelled).toBe(1);
});

test("P3-1 连点仅弹一次；继续生成/关闭后可再次点击", async () => {
    const h = harness(); let cancelled = 0;
    const target = [{ jobId: "job", platformCharged: true, isCurrent: () => true }];
    const waiting = h.confirm("task", target, () => cancelled++);
    await h.confirm("task", target, () => cancelled++); await tick();
    expect(h.dialogs).toHaveLength(1); h.dialogs[0]!.resolve(false); await waiting;
    const again = h.confirm("task", target, () => cancelled++); await tick();
    h.dialogs[1]!.resolve(true); await again; expect(cancelled).toBe(1);
});

for (const action of ["completed", "new-operation", "logout", "unmount"]) test(`P3-1 弹窗期间${action}，旧确认不得取消新任务`, async () => {
    const h = harness(); let current = true, cancelled = 0;
    const waiting = h.confirm("task", [{ platformCharged: true, isCurrent: () => current }], () => cancelled++);
    await tick();
    if (action === "logout") h.setUser("other");
    else if (action === "unmount") h.cleanup();
    else current = false;
    h.dialogs[0]!.resolve(true); await waiting; expect(cancelled).toBe(0);
    if (action === "unmount") expect(h.dialogs[0]!.destroyed).toBe(true);
});

test("P3-1 查询失败不取消、不写取消意图，提示重试；成功终态不弹不退款警告", async () => {
    const h = harness(); let cancelled = 0;
    h.setQuery(() => { throw new Error("offline"); });
    const targets = [{ jobId: "saved", isCurrent: () => true }];
    await h.confirm("task", targets, () => cancelled++);
    expect(cancelled).toBe(0); expect(h.dialogs).toHaveLength(0); expect(h.warnings).toHaveLength(1);
    h.setQuery((id) => ({ id, status: "succeeded", platformCharged: true }));
    await h.confirm("task", targets, () => cancelled++);
    expect(cancelled).toBe(1); expect(h.dialogs).toHaveLength(0);
});

for (const kind of ["image", "video", "audio", "file"]) test(`P3-1 快速创作${kind}入口：继续生成不改状态，确定才调用原取消流程`, async () => {
    const h = harness();
    let cancelled = 0;
    const item = { id: "item", status: kind === "image" ? "waiting" : "pending", jobId: "paid", requestMeta: { submitId: "original", platformCharged: true }, meta: { submitId: "original", platformCharged: true } };
    const fields = { video: "videos", audio: "audios", file: "files" };
    const log: any = { id: "log", items: kind === "image" ? [item] : [], ...(kind === "image" ? {} : { [fields[kind as keyof typeof fields]]: [item] }) };
    const logsRef = { current: [log] };
    const page = read("views/create/index.tsx");
    const code = kind === "image" ? between(page, "    const cancelImageItem =", "    // 刷新/重进页面") : between(page, "    const cancelMediaItem =", "    const refreshMediaItem =");
    const cancel = run(code, { logsRef, activeLogId: "log", mediaFields: fields, confirmGenerationCancel: h.confirm, cancelImageItemNow: () => cancelled++, media: { cancel: () => cancelled++ } }, kind === "image" ? "cancelImageItem" : "cancelMediaItem");
    if (kind === "image") cancel("log", "item"); else cancel(kind, "item");
    await tick(); expect(cancelled).toBe(0); expect(item).not.toHaveProperty("cancelPending");
    h.dialogs[0]!.resolve(false); await tick(); expect(cancelled).toBe(0);
    if (kind === "image") cancel("log", "item"); else cancel(kind, "item");
    await tick(); h.dialogs[1]!.resolve(true); await tick(); expect(cancelled).toBe(1);
});

test("P3-1 画布入口：按当前在途请求确认，恢复任务也可查号，确认前不中断", async () => {
    const h = harness(); let cancelled = 0;
    const request = { targetNodeId: "node", runningNodeId: "config", controller: new AbortController(), owner: { task: { id: "job", platformCharged: true } } };
    const page = read("views/canvas/project.tsx");
    const confirm = run(between(page, "    const confirmStopGeneration =", "    useEffect(() => {\n        setProjectLoaded(false);"), {
        message: { warning: (text: string) => h.warnings.push(text) }, canvasGenerationStopNodes: canvasScope(), useCallback: (fn: Function) => fn, generationRequestsRef: { current: new Map([["node", request]]) }, nodesRef: { current: [] }, proxyPlatformChargedRef: { current: new WeakMap() }, projectId: "project", confirmGenerationCancel: h.confirm,
        stopGenerationByRunningId: () => { cancelled++; request.controller.abort(); },
        settleCanceledCanvasTask: () => {}, NODE_STATUS_LOADING: "loading", ownsCanvasTask: () => false,
        setNodes: () => {}, bindCanvasTask: () => {},
    }, "confirmStopGeneration");
    confirm("config"); await tick(); expect(request.controller.signal.aborted).toBe(false);
    h.dialogs[0]!.resolve(true); await tick(); expect(cancelled).toBe(1); expect(request.controller.signal.aborted).toBe(true);
});

test("P3-1 丢回执查空不是免费任务，不得静默发送取消", async () => {
    const h = harness(); let cancelled = 0;
    h.setQuery(() => null);
    await h.confirm("task", [{ submitId: "uncertain", isCurrent: () => true }], () => cancelled++);
    expect(cancelled).toBe(0); expect(h.dialogs).toHaveLength(0); expect(h.warnings).toHaveLength(1);
});

test("P3-1 混合批次只弹一次，已完成的旧付费项不使剩余免费项误弹窗", async () => {
    const h = harness(); let paidCurrent = true, cancelled = 0;
    const gate = Promise.withResolvers<any>(); h.setQuery(() => gate.promise);
    const waiting = h.confirm("batch", [{ jobId: "paid", isCurrent: () => paidCurrent }, { platformCharged: false, isCurrent: () => true }], () => cancelled++);
    paidCurrent = false; gate.resolve({ id: "paid", status: "running", platformCharged: true }); await waiting;
    expect(h.dialogs).toHaveLength(0); expect(cancelled).toBe(1);
});

for (const change of ["new-submit", "completed"]) test(`P3-1 图片弹窗期间${change}不取消条目新操作`, async () => {
    const h = harness(); let cancelled = 0;
    const item = { id: "item", status: "waiting", jobId: "old", requestMeta: { submitId: "old-submit", platformCharged: true } };
    const logsRef = { current: [{ id: "log", items: [item] }] };
    const cancel = run(between(read("views/create/index.tsx"), "    const cancelImageItem =", "    // 刷新/重进页面"), { logsRef, confirmGenerationCancel: h.confirm, cancelImageItemNow: () => cancelled++ }, "cancelImageItem");
    cancel("log", "item"); await tick();
    logsRef.current[0]!.items = [{ ...item, ...(change === "completed" ? { status: "success" } : { jobId: "new", requestMeta: { ...item.requestMeta, submitId: "new-submit" } }) }];
    h.dialogs[0]!.resolve(true); await tick(); expect(cancelled).toBe(0);
});

test("P3-1 画布刷新恢复任务无本地请求时也需要确认并取消原任务", async () => {
    const h = harness(); let cancelled = 0;
    const owner = { nodeId: "node", task: { id: "job", platformCharged: true }, operationId: "operation" };
    const nodesRef = { current: [{ id: "node", metadata: { status: "loading", generationTask: owner.task, generationOperationId: owner.operationId } }] };
    const confirm = run(between(read("views/canvas/project.tsx"), "    const confirmStopGeneration =", "    useEffect(() => {\n        setProjectLoaded(false);"), {
        message: { warning: (text: string) => h.warnings.push(text) }, canvasGenerationStopNodes: canvasScope(), useCallback: (fn: Function) => fn, generationRequestsRef: { current: new Map() }, nodesRef, proxyPlatformChargedRef: { current: new WeakMap() }, projectId: "project", confirmGenerationCancel: h.confirm,
        stopGenerationByRunningId: () => {}, settleCanceledCanvasTask: (value: unknown) => { expect(value).toEqual(owner); expect((nodesRef.current[0]!.metadata as any).generationCancellationPending).toBe(true); cancelled++; },
        setNodes: (update: Function) => { nodesRef.current = update(nodesRef.current); }, bindCanvasTask: (node: any) => ({ ...node, metadata: { ...node.metadata, generationCancellationPending: true } }),
        NODE_STATUS_LOADING: "loading", ownsCanvasTask: (node: any, value: any) => node?.metadata.generationTask.id === value.task.id && node.metadata.generationOperationId === value.operationId,
    }, "confirmStopGeneration");
    confirm("node"); await tick(); expect(cancelled).toBe(0);
    h.dialogs[0]!.resolve(true); await tick(); expect(cancelled).toBe(1);
});

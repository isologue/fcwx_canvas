import { afterEach, beforeEach, expect, test } from "bun:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import axios from "axios";
import { useCreditStore } from "../src/stores/use-credit-store";
import { useUserStore, type LocalUser } from "../src/stores/use-user-store";
import { fetchCreditBalance } from "../src/services/api/credits";
import { cancelGenerationJob, createGenerationJob, getGenerationJobBySubmitId, pollGenerationBySubmitId, readGenerationJob } from "../src/services/api/generation-jobs";
import { requestImageQuestion } from "../src/services/api/image";
import { createModelChannel, defaultConfig } from "../src/stores/use-config-store";

const originalFetch = globalThis.fetch, originalAdapter = axios.defaults.adapter;
const originalUser = useUserStore.getState().user;
const creditURL = "/go-api/credits/balance";
const user = (id: string): LocalUser => ({ id, username: id, displayName: id, avatarUrl: "", role: "user" });
const balanceResponse = (balance: number) => Response.json({ code: 0, data: { balance } });
const flush = async () => { for (let i = 0; i < 32; i++) await Promise.resolve(); };
function deferred<T>() {
    let resolve!: (value: T) => void, reject!: (error: Error) => void;
    const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
    return { promise, resolve, reject };
}

let reads: Array<ReturnType<typeof deferred<Response>>>;
let calls: Array<{ url: string; init?: RequestInit }>;
let otherFetch: (url: string, init?: RequestInit) => Promise<Response>;
let cleanups: Array<() => void>;

beforeEach(() => {
    reads = []; calls = []; cleanups = [];
    useUserStore.setState({ user: null });
    useUserStore.setState({ user: user("credit-A") });
    otherFetch = async (url) => { throw new Error(`unexpected fetch: ${url}`); };
    // 执行真实 API、Zustand store 与账号订阅，仅在 HTTP 边界控制余额回执。
    globalThis.fetch = (async (input, init) => {
        const url = String(input); calls.push({ url, init });
        if (url !== creditURL) return otherFetch(url, init);
        const read = deferred<Response>(); reads.push(read); return read.promise;
    }) as typeof fetch;
});

afterEach(async () => {
    cleanups.reverse().forEach((cleanup) => cleanup());
    useUserStore.setState({ user: null }); // 先失效所有旧请求，避免尾读污染后续测试。
    for (const read of reads) read.resolve(balanceResponse(0));
    await flush();
    axios.defaults.adapter = originalAdapter;
    globalThis.fetch = originalFetch;
    useUserStore.setState({ user: originalUser });
});

async function seed(balance = 100) {
    const promise = useCreditStore.getState().refresh();
    await flush(); reads.at(-1)!.resolve(balanceResponse(balance)); await promise;
    expect(useCreditStore.getState()).toMatchObject({ userId: "credit-A", balance });
}

test("109-P2-2 同批refresh按微任务合并，所有调用等待同次真实GET，余额只认服务端", async () => {
    const runs = Array.from({ length: 20 }, () => useCreditStore.getState().refresh("credit-A"));
    expect(reads).toHaveLength(0);
    await flush(); expect(reads).toHaveLength(1);
    expect(calls).toEqual([{ url: creditURL, init: { cache: "no-store" } }]);
    expect(useCreditStore.getState().balance).toBeNull();
    reads[0].resolve(balanceResponse(87.25)); await Promise.all(runs);
    expect(useCreditStore.getState().balance).toBe(87.25);
    await flush(); expect(reads).toHaveLength(1);
    const next = useCreditStore.getState().refresh(); await flush();
    expect(useCreditStore.getState().balance).toBe(87.25);
    reads[1].resolve(balanceResponse(142.5)); await next;
    expect(useCreditStore.getState().balance).toBe(142.5); // 服务端可能有退款/充值，禁止本地猜扣点。
});

test("109-P2-2 inflight通知合并尾读，dirty旧回执不应用，多轮结算不丢最后更新", async () => {
    await seed();
    const seen: Array<number | null> = [];
    cleanups.push(useCreditStore.subscribe((state) => { seen.push(state.balance); }));
    const first = useCreditStore.getState().refresh(); await flush();
    const subscribers = Array.from({ length: 12 }, () => useCreditStore.getState().refresh());
    expect(reads).toHaveLength(2);
    reads[1].resolve(balanceResponse(80)); await flush();
    expect(reads).toHaveLength(3);
    expect(useCreditStore.getState().balance).toBe(100);
    expect(seen).toEqual([]);
    const last = useCreditStore.getState().refresh();
    reads[2].resolve(balanceResponse(70)); await flush();
    expect(reads).toHaveLength(4);
    expect(seen).toEqual([]);
    reads[3].resolve(balanceResponse(63.75));
    await Promise.all([first, ...subscribers, last]);
    expect(seen).toEqual([63.75]);
    expect(useCreditStore.getState().balance).toBe(63.75);
});

test("109-P2-2 应用回执后下一微任务的新结算通知仍须发尾读，不能被旧finally吞掉", async () => {
    await seed();
    let tail: Promise<void> | undefined;
    cleanups.push(useCreditStore.subscribe((state) => {
        if (state.balance === 90) queueMicrotask(() => { tail = useCreditStore.getState().refresh(); });
    }));
    const first = useCreditStore.getState().refresh(); await flush();
    reads[1].resolve(balanceResponse(90)); await flush();
    expect(reads).toHaveLength(3);
    reads[2].resolve(balanceResponse(75));
    await Promise.all([first, tail]);
    expect(useCreditStore.getState().balance).toBe(75);
});

test("109-P2-2 未登录、旧owner及空owner零GET，退出同步清空余额", async () => {
    await seed(77);
    await useCreditStore.getState().refresh("other-account");
    await useCreditStore.getState().refresh("");
    expect(reads).toHaveLength(1);
    useUserStore.setState({ user: null });
    expect(useCreditStore.getState()).toMatchObject({ userId: null, balance: null });
    await Promise.all([useCreditStore.getState().refresh(), useCreditStore.getState().refresh("credit-A")]);
    expect(reads).toHaveLength(1);
});

for (const oldFirst of [true, false]) test(`109-P2-2 A切B/旧回执先到=${oldFirst}隔离账号，旧finally不清B的dirty尾读`, async () => {
    const a = useCreditStore.getState().refresh(); await flush();
    useUserStore.setState({ user: user("credit-B") });
    expect(useCreditStore.getState()).toMatchObject({ userId: "credit-B", balance: null });
    await useCreditStore.getState().refresh("credit-A");
    const b = useCreditStore.getState().refresh(); await flush();
    expect(reads).toHaveLength(2);
    if (oldFirst) { reads[0].resolve(balanceResponse(999)); await a; expect(useCreditStore.getState().balance).toBeNull(); }
    const dirty = useCreditStore.getState().refresh("credit-B");
    reads[1].resolve(balanceResponse(250)); await flush();
    expect(reads).toHaveLength(3);
    expect(useCreditStore.getState().balance).toBeNull();
    reads[2].resolve(balanceResponse(240)); await Promise.all([b, dirty]);
    if (!oldFirst) { reads[0].resolve(balanceResponse(999)); await a; }
    expect(useCreditStore.getState()).toMatchObject({ userId: "credit-B", balance: 240 });
    expect(reads).toHaveLength(3);
});

for (const switchThrough of ["credit-B", null]) test(`109-P2-2 A→${switchThrough || "logout"}→A同ID仍隔离旧实例回执`, async () => {
    const old = useCreditStore.getState().refresh(); await flush();
    useCreditStore.getState().refresh(); // 旧A已dirty，也不能继续给新A排尾读。
    useUserStore.setState({ user: switchThrough ? user(switchThrough) : null });
    useUserStore.setState({ user: user("credit-A") });
    const fresh = useCreditStore.getState().refresh(); await flush();
    expect(reads).toHaveLength(2);
    reads[1].resolve(balanceResponse(61)); await fresh;
    reads[0].resolve(balanceResponse(999)); await old; await flush();
    expect(useCreditStore.getState()).toMatchObject({ userId: "credit-A", balance: 61 });
    expect(reads).toHaveLength(2);
});

test("109-P2-2 同账号用户资料更新不清已知余额、不打断在途读", async () => {
    await seed(88);
    const run = useCreditStore.getState().refresh(); await flush();
    useUserStore.setState({ user: { ...user("credit-A"), displayName: "更新昵称" } });
    expect(useCreditStore.getState().balance).toBe(88);
    reads[1].resolve(balanceResponse(81)); await run;
    expect(useCreditStore.getState().balance).toBe(81);
});

test("109-P2-2 微任务执行前切账号使旧排队刷新失效，不借新账号cookie发旧请求", async () => {
    const old = useCreditStore.getState().refresh("credit-A");
    useUserStore.setState({ user: user("credit-B") });
    const next = useCreditStore.getState().refresh("credit-B"); await flush();
    expect(reads).toHaveLength(1);
    reads[0].resolve(balanceResponse(62)); await Promise.all([old, next]);
    expect(useCreditStore.getState()).toMatchObject({ userId: "credit-B", balance: 62 });
});

test("109-P2-2 首次余额读取失败保持未知，不能把错误当成零余额", async () => {
    const run = useCreditStore.getState().refresh(); await flush();
    reads[0].reject(new TypeError("offline")); await run;
    expect(useCreditStore.getState()).toMatchObject({ userId: "credit-A", balance: null });
});

const invalidResponses: Array<[string, () => Response]> = [
    ["HTTP503", () => Response.json({ code: 0, data: { balance: 999 } }, { status: 503 })],
    ["HTTP401", () => Response.json({ code: 401, msg: "not logged in" }, { status: 401 })],
    ["业务失败", () => Response.json({ code: 1, data: { balance: 999 } })],
    ["损坏JSON", () => new Response("{truncated")],
    ["无data", () => Response.json({ code: 0 })],
    ["null", () => Response.json({ code: 0, data: { balance: null } })],
    ["字符串", () => Response.json({ code: 0, data: { balance: "999" } })],
    ["NaN", () => ({ ok: true, json: async () => ({ code: 0, data: { balance: NaN } }) }) as Response],
    ["Infinity", () => ({ ok: true, json: async () => ({ code: 0, data: { balance: Infinity } }) }) as Response],
];
for (const [name, response] of invalidResponses) test(`109-P2-2 ${name}真实API拒绝非法余额，store保留旧值且下次可恢复`, async () => {
    await seed(73);
    const api = fetchCreditBalance(); await flush();
    reads[1].resolve(response()); await expect(api).rejects.toThrow();
    const bad = useCreditStore.getState().refresh(); await flush();
    reads[2].resolve(response()); await bad;
    expect(useCreditStore.getState().balance).toBe(73);
    const retry = useCreditStore.getState().refresh(); await flush();
    reads[3].resolve(balanceResponse(0)); await retry;
    expect(useCreditStore.getState().balance).toBe(0);
});

test("109-P2-2 断网保留已知余额，dirty失败仍完成尾读，不抛错阻断生成", async () => {
    await seed(53);
    const first = useCreditStore.getState().refresh(); await flush();
    const dirty = useCreditStore.getState().refresh();
    reads[1].reject(new TypeError("offline")); await flush();
    expect(reads).toHaveLength(3);
    expect(useCreditStore.getState().balance).toBe(53);
    reads[2].reject(new TypeError("still offline")); await Promise.all([first, dirty]);
    expect(useCreditStore.getState().balance).toBe(53);
    const online = useCreditStore.getState().refresh(); await flush();
    reads[3].resolve(balanceResponse(49)); await online;
    expect(useCreditStore.getState().balance).toBe(49);
});

// 从实际组件 AST 取 effect/selector 执行，不重写监听逻辑，也不引入 DOM 或替换真实 store。
function navParts() {
    const source = fs.readFileSync(new URL("../src/components/layout/user-status-actions.tsx", import.meta.url), "utf8");
    const file = ts.createSourceFile("nav.tsx", source, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
    const component = file.statements.find((node): node is ts.FunctionDeclaration => ts.isFunctionDeclaration(node) && node.name?.text === "UserStatusActions")!;
    const effect = component.body!.statements.find((node) => ts.isExpressionStatement(node) && ts.isCallExpression(node.expression) && node.expression.expression.getText(file) === "useEffect") as ts.ExpressionStatement;
    const callback = (effect.expression as ts.CallExpression).arguments[0].getText(file);
    const balance = component.body!.statements.flatMap((node) => ts.isVariableStatement(node) ? [...node.declarationList.declarations] : []).find((node) => node.name.getText(file) === "balance")!;
    return { callback, selector: balance.initializer!.getText(file) };
}

test("109-P2-2 实际顶栏挂载/focus/online/visible刷新，hidden不刷，cleanup移除全部监听", async () => {
    const browser = new EventTarget(), document = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const mount = vm.runInNewContext(`(${navParts().callback})`, { user: user("credit-A"), window: browser, document, useCreditStore });
    const cleanup = mount(); cleanups.push(cleanup);
    await flush(); expect(reads).toHaveLength(1);
    reads[0].resolve(balanceResponse(50)); await flush();
    for (const event of ["focus", "online"]) {
        const before = reads.length; browser.dispatchEvent(new Event(event)); await flush();
        expect(reads).toHaveLength(before + 1);
        reads.at(-1)!.resolve(balanceResponse(40 + before)); await flush();
    }
    document.visibilityState = "hidden"; document.dispatchEvent(new Event("visibilitychange")); await flush();
    expect(reads).toHaveLength(3);
    document.visibilityState = "visible"; document.dispatchEvent(new Event("visibilitychange")); await flush();
    expect(reads).toHaveLength(4);
    reads[3].resolve(balanceResponse(39)); await flush();
    cleanup(); cleanups.pop();
    browser.dispatchEvent(new Event("focus")); browser.dispatchEvent(new Event("online")); document.dispatchEvent(new Event("visibilitychange")); await flush();
    expect(reads).toHaveLength(4);
    const selector = (currentUser: LocalUser) => vm.runInNewContext(navParts().selector, { user: currentUser, useCreditStore: (select: (state: ReturnType<typeof useCreditStore.getState>) => unknown) => select(useCreditStore.getState()) });
    expect(selector(user("credit-A"))).toBe(39);
    expect(selector(user("credit-B"))).toBeNull();
    useUserStore.setState({ user: user("credit-B") });
    const staleMount = mount(); cleanups.push(staleMount);
    browser.dispatchEvent(new Event("focus")); await flush();
    expect(reads).toHaveLength(4); // 旧组件闭包的A通知不能为B读余额。
});

test("109-P2-2 实际顶栏未登录不安装监听、不请求余额", async () => {
    useUserStore.setState({ user: null });
    const browser = new EventTarget(), document = Object.assign(new EventTarget(), { visibilityState: "visible" });
    const mount = vm.runInNewContext(`(${navParts().callback})`, { user: null, window: browser, document, useCreditStore });
    expect(mount()).toBeUndefined();
    browser.dispatchEvent(new Event("focus")); browser.dispatchEvent(new Event("online")); document.dispatchEvent(new Event("visibilitychange")); await flush();
    expect(reads).toHaveLength(0);
});

const job = (status = "running") => ({ id: "credit-job", kind: "image", status, platformCharged: true });
for (const outcome of ["accepted", "network", "503", "invalid-json"]) test(`109-P2-2 实际创建POST/${outcome}触发余额读但不等待余额、不自行扣点`, async () => {
    otherFetch = async (url, init) => {
        expect(url.startsWith("/go-api/generation/jobs?")).toBe(true); expect(init?.method).toBe("POST");
        if (outcome === "network") throw new TypeError("response lost");
        if (outcome === "503") return Response.json({ code: 503 }, { status: 503 });
        if (outcome === "invalid-json") return new Response("{truncated");
        return Response.json({ code: 0, data: job() });
    };
    const promise = createGenerationJob({ kind: "image", model: "fixture", url: "https://example.invalid/generate", submitId: "credit-submit" });
    if (outcome === "accepted") expect((await promise).id).toBe("credit-job");
    else await expect(promise).rejects.toMatchObject({ kind: "uncertain" });
    await flush(); expect(reads).toHaveLength(1);
    expect(useCreditStore.getState().balance).toBeNull();
    reads[0].resolve(balanceResponse(17.5)); await flush();
    expect(useCreditStore.getState().balance).toBe(17.5);
});

test("109-P2-2 创建前中断零POST也零余额刷新", async () => {
    await expect(createGenerationJob({ kind: "image", model: "fixture", url: "https://example.invalid" }, { onBeforePost: async () => { throw new Error("save interrupted"); } })).rejects.toThrow("save interrupted");
    await flush(); expect(calls).toEqual([]);
});

for (const status of ["queued", "running", "succeeded", "failed", "cancelled"]) test(`109-P2-2 实际任务GET/${status}仅终态刷新，余额请求不阻塞结果`, async () => {
    axios.defaults.adapter = async (config) => ({ status: 200, statusText: "OK", headers: {}, config, data: { code: 0, data: job(status) } });
    expect((await readGenerationJob("credit-job")).status).toBe(status);
    await flush(); expect(reads).toHaveLength(["queued", "running"].includes(status) ? 0 : 1);
});

for (const outcome of ["cancelled", "failed", "network"]) test(`109-P2-2 实际取消POST/${outcome}收尾读权威余额，不自行退款`, async () => {
    await seed(20);
    axios.defaults.adapter = async (config) => {
        if (outcome === "network") throw new TypeError("cancel response lost");
        return { status: 200, statusText: "OK", headers: {}, config, data: { code: 0, data: job(outcome) } };
    };
    const run = cancelGenerationJob("credit-job");
    if (outcome === "network") await expect(run).rejects.toThrow("cancel response lost"); else expect((await run).status).toBe(outcome);
    await flush(); expect(reads).toHaveLength(2);
    expect(useCreditStore.getState().balance).toBe(20);
    reads[1].resolve(balanceResponse(outcome === "failed" ? 25 : 20)); await flush();
    expect(useCreditStore.getState().balance).toBe(outcome === "failed" ? 25 : 20);
});

for (const viaPoll of [false, true]) test(`109-P2-2 实际按号${viaPoll ? "poll" : "lookup"}找回任务刷新余额，不因等待余额阻塞恢复`, async () => {
    otherFetch = async () => Response.json({ code: 0, data: job("succeeded") });
    if (viaPoll) expect((await pollGenerationBySubmitId("credit-submit", { timeoutMs: 1 })).status).toBe("found");
    else expect((await getGenerationJobBySubmitId("credit-submit"))?.id).toBe("credit-job");
    await flush(); expect(reads).toHaveLength(1);
});

test("109-P2-2 API在A发起、B收回执时只通知原owner，不发B余额请求", async () => {
    const response = deferred<Response>(); otherFetch = () => response.promise;
    const run = createGenerationJob({ kind: "image", model: "fixture", url: "https://example.invalid" });
    await flush(); useUserStore.setState({ user: user("credit-B") });
    response.resolve(Response.json({ code: 0, data: job() })); await run; await flush();
    expect(reads).toHaveLength(0);
    expect(useCreditStore.getState()).toMatchObject({ userId: "credit-B", balance: null });
});

for (const protocol of ["openai", "gemini"] as const) for (const outcome of ["success", "upstream-error", "abort"] as const) test(`109-P2-2 真实requestImageQuestion/${protocol}/${outcome}响应头及finally通知，余额失败不改变文本结果`, async () => {
    await seed(100);
    const channel = createModelChannel({ id: "credit-text", name: "测试文本", apiFormat: protocol, baseUrl: "https://example.invalid/v1", apiKey: "fixture", managedKey: true, models: [{ name: "chat", capabilities: ["text"] }] });
    const config = { ...defaultConfig, channels: [channel], model: "credit-text::chat", textModel: "credit-text::chat" };
    const controller = new AbortController(), encoder = new TextEncoder();
    let stream!: ReadableStreamDefaultController<Uint8Array>;
    const deltas: string[] = [], billing: boolean[] = [], logs: any[] = [];
    otherFetch = async (url, init) => {
        if (url === "/go-api/user/ai-logs") { logs.push(JSON.parse(String(init?.body))); return Response.json({ code: 0 }); }
        expect(url.startsWith("/api/ai-proxy?")).toBe(true);
        const upstream = new URLSearchParams(url.split("?")[1]).get("url")!;
        expect(upstream.includes(protocol === "gemini" ? ":streamGenerateContent" : "/responses")).toBe(true);
        expect(init?.method).toBe("POST");
        expect(init?.signal).toBe(controller.signal);
        if (outcome === "upstream-error") return Response.json({ error: { message: "original upstream rejection" } }, { status: 502 });
        const body = new ReadableStream<Uint8Array>({ start(value) { stream = value; } });
        const abort = () => stream.error(new DOMException("request aborted", "AbortError"));
        controller.signal.addEventListener("abort", abort, { once: true });
        cleanups.push(() => { controller.signal.removeEventListener("abort", abort); stream.error(new Error("test cleanup")); });
        return new Response(body, { headers: { "content-type": "text/event-stream", "x-canvas-platform-charged": "1" } });
    };
    // 真实公开入口经过候选解析、协议请求构造、SSE解析及调用日志，不替换通知函数或余额store。
    const run = requestImageQuestion(config, [{ role: "user", content: "hello" }], (text) => { deltas.push(text); }, { signal: controller.signal, onBilling: (charged) => { billing.push(charged); } });
    const result = run.then((value) => ({ value, error: undefined }), (error: Error) => ({ value: undefined, error }));
    await flush();
    expect(reads).toHaveLength(2);
    expect(useCreditStore.getState().balance).toBe(100);
    if (outcome !== "upstream-error") {
        expect(billing).toEqual([true]);
        expect(deltas).toEqual([]); // 未收到正文、流未结束，header已触发真实余额GET。
        reads[1].reject(new TypeError("header balance offline")); await flush();
        const payload = protocol === "gemini" ? { candidates: [{ content: { parts: [{ text: "original answer" }] } }] } : { type: "response.output_text.delta", delta: "original answer" };
        stream.enqueue(encoder.encode(`data: ${JSON.stringify(payload)}\n\n`)); await flush();
        expect(deltas).toEqual(["original answer"]);
        if (outcome === "abort") controller.abort(); else stream.close();
    }
    const terminal = await result; await flush(); // 余额HTTP仍挂起，不能阻塞文本完成/原始错误。
    expect(reads).toHaveLength(outcome === "upstream-error" ? 2 : 3);
    if (outcome === "success") { expect(terminal.value).toBe("original answer"); expect(terminal.error).toBeUndefined(); }
    else {
        expect(terminal.value).toBeUndefined();
        expect(terminal.error?.message).toContain(outcome === "abort" ? "请求已取消" : "original upstream rejection");
    }
    expect(logs).toHaveLength(1);
    expect(logs[0].status).toBe(outcome === "success" ? "success" : "failed");
    expect(calls.filter(({ url }) => url.startsWith("/api/ai-proxy?"))).toHaveLength(1);
    reads.at(-1)!.reject(new TypeError("finally balance offline")); await flush();
    expect(reads).toHaveLength(outcome === "upstream-error" ? 2 : 3);
    expect(useCreditStore.getState().balance).toBe(100);
    expect(billing).toEqual(outcome === "upstream-error" ? [] : [true]);
});

import { expect, test } from "bun:test";
import fs from "node:fs";
import vm from "node:vm";
import ts from "typescript";
import { defaultConfig } from "../src/stores/use-config-store";
import { findUserModel, isUserModelValue, resolveUserModelCandidates, useUserModelStore, userModelIdOf } from "../src/stores/use-user-model-store";
import { withSystemPrompt } from "../src/lib/generation-prompt";
import { assertMidjourneyPricing, loadMidjourneyQuote, readMidjourneyQuoteOffer, showMidjourneyQuote, invalidateMidjourneyQuotes, useMidjourneyQuoteRevision } from "../src/services/api/midjourney-estimate";
import { bindMoaiAccount, unbindMoaiAccount } from "../src/services/api/wallet";
import { useUserStore } from "../src/stores/use-user-store";

function mountQuote(input: { enabled: boolean; model: string; prompt: string; speed?: "fast" | "relax" }) {
    const source = fs.readFileSync(new URL("../src/hooks/use-midjourney-estimate.ts", import.meta.url), "utf8").replace(/^import .*$/gm, "").replace(/^export /gm, "");
    const events = new EventTarget();
    const state: any[] = []; let index = 0, deps: any[] = [], cleanup: Function | undefined;
    const hook = vm.runInNewContext(ts.transpileModule(source + "\n;useMidjourneyEstimate", { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText, {
        useEffectiveConfig: () => ({ systemPrompt: "" }), withSystemPrompt, findUserModel, isUserModelValue, userModelIdOf, resolveUserModelCandidates, loadMidjourneyQuote, readMidjourneyQuoteOffer, showMidjourneyQuote, invalidateMidjourneyQuotes,
        AbortController, useMidjourneyQuoteRevision: (select: Function) => select(useMidjourneyQuoteRevision.getState()),
        useUserModelStore: (select: Function) => select(useUserModelStore.getState()),
        useUserStore: (select: Function) => select(useUserStore.getState()),
        useState: (initial: unknown) => { const i = index++; if (!(i in state)) state[i] = initial; return [state[i], (v: unknown) => { state[i] = typeof v === "function" ? (v as Function)(state[i]) : v; }]; },
        useEffect: (fn: Function, next: any[]) => { if (next.length !== deps.length || next.some((v, i) => !Object.is(v, deps[i]))) { cleanup?.(); deps = next; cleanup = fn(); } },
        window: { setTimeout: (fn: Function) => setTimeout(fn, 0), clearTimeout, addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events) },
    });
    return { focus: () => events.dispatchEvent(new Event("focus")), render: (next = input) => { index = 0; return hook(next); }, cleanup: () => cleanup?.() };
}
async function until(fn: () => boolean) { for (let n=0;n<300;n++) { if(fn())return; await new Promise(r=>setTimeout(r,1)); } throw new Error("quote timeout"); }

test("85-P1-1 切账号不能复用上一用户的 BYOK 免费报价", async () => {
    const saved=useUserStore.getState(),base=globalThis.fetch;let calls=0;
    const input={userModelId:"owner-scope",credentialId:"candidate",modelName:"mj",prompt:"same",pricingVersion:"same"};
    globalThis.fetch=(async()=>{calls++;return Response.json({code:0,data:{points:calls===1?0:4,byok:calls===1,model:"mj"}});}) as typeof fetch;
    try{
        useUserStore.setState({user:{id:"byok-user"} as any});expect((await loadMidjourneyQuote(input)).byok).toBe(true);
        useUserStore.setState({user:{id:"platform-user"} as any});expect(await loadMidjourneyQuote(input)).toMatchObject({points:4,byok:false});expect(calls).toBe(2);
        await loadMidjourneyQuote(input);expect(calls).toBe(2);
    }finally{globalThis.fetch=base;useUserStore.setState(saved);}
});

for (const protocol of ["midjourney_ii", "midjourney_native"] as const) for (const order of ["old-ready", "old-last"] as const) {
    test(`85-P1-1 ${protocol}/${order}调价同步隐藏旧报价，挂起新报价不能提交，迟到旧报价不覆盖`, async () => {
        const saved = useUserModelStore.getState(), base = globalThis.fetch, id = "quote85-"+protocol+order;
        let version = "one", amount = protocol === "midjourney_native" ? 2 : 1;
        const gates = { one: Promise.withResolvers<void>(), four: Promise.withResolvers<void>() };
        const estimates: string[] = [];
        const update = () => useUserModelStore.setState({ groups: [{ id:"g",name:"g",models:[{id,name:id,capabilities:["image"],creditCost:1,billingMode:"per_call",pricingVersion:version,groupId:"g",groupName:"g"}]}] }); update();
        const config = { ...defaultConfig, model:"um:"+id,imageModel:"um:"+id,userModelId:id,pricingVersion:"four", mjSpeed:"fast" as const, systemPrompt:"", channels:[{ ...defaultConfig.channels[0],id:"candidate",apiFormat:protocol,models:[{name:"mj",capabilities:["image"]}]}] };
        globalThis.fetch = (async (url, options) => {
            if(String(url).includes("/candidates")) return Response.json({code:0,data:{candidates:[{channelId:"candidate",modelId:"candidate::mj",modelName:"mj",apiFormat:protocol,pricing:{creditCost:1,billingMode:"per_call",pricingVersion:version}}]}});
            if(String(url)==="/go-api/generation/estimate") { const v=new Headers(options?.headers).get("X-Canvas-Pricing-Version") as "one"|"four", price=amount; estimates.push(v); await gates[v].promise; return Response.json({code:0,data:{points:price,byok:false,model:"mj"}}); }
            throw new Error("不应提交: "+url);
        }) as typeof fetch;
        const hook=mountQuote({enabled:true,model:"um:"+id,prompt:"a cat",...(protocol==="midjourney_native"?{speed:"fast" as const}:{})});
        try {
            expect(hook.render().estimate).toBeNull(); await until(()=>estimates.length===1);
            if(order==="old-ready"){gates.one.resolve();await until(()=>hook.render().estimate?.points===amount);}
            version="four";amount=4;update();
            const pending=hook.render();expect(pending.estimate).toBeNull();expect(pending.loading).toBe(true);
            await until(()=>estimates.length===2);
            let settled=false;const attempt=assertMidjourneyPricing(config as any,"a cat","candidate::mj").finally(()=>{settled=true;});
            // 预估在途时不认可旧金额，直接入口也只能加载报价后要求重新点击。
            await Promise.resolve();expect(settled).toBe(false);expect(hook.render().estimate).toBeNull();
            gates.four.resolve();await expect(attempt).rejects.toThrow("再次生成");await until(()=>hook.render().estimate?.points===4);
            gates.one.resolve();await new Promise(r=>setTimeout(r,5));expect(hook.render().estimate.points).toBe(4);
            await expect(assertMidjourneyPricing(config as any,"a cat","candidate::mj")).resolves.toMatchObject({ points: 4, byok: false });expect(estimates).toEqual(["one","four","four"]);
        } finally {gates.one.resolve();gates.four.resolve();hook.cleanup();globalThis.fetch=base;useUserModelStore.setState(saved);}
    });
}


for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const operation of ["bind", "unbind", "other-tab"] as const) test(`87-P1-2 ${protocol}/${operation}同账号绑定变更立即失效旧报价，回页重新查价`, async () => {
    const saved = useUserModelStore.getState(), base = globalThis.fetch, id = "r87-binding-" + protocol + operation;
    invalidateMidjourneyQuotes(); let bound = operation !== "bind", estimates = 0;
    useUserModelStore.setState({ groups: [{ id: "g", name: "g", models: [{ id, name: id, capabilities: ["image"], creditCost: 5, billingMode: "per_call", pricingVersion: "same" }] }] as any });
    globalThis.fetch = (async (url, options) => {
        if (String(url).includes("/candidates")) return Response.json({ code: 0, data: { candidates: [{ channelId: "one", modelId: "one::mj", modelName: "mj", apiFormat: protocol }] } });
        if (String(url) === "/go-api/generation/estimate") { estimates++; return Response.json({ code: 0, data: { byok: bound, points: bound ? 0 : 5, model: "mj" } }); }
        if (String(url).includes("/wallet/moai/")) { bound = options?.method !== "DELETE"; return Response.json({ code: 0, data: { binding: { bound } } }); }
        throw new Error("unexpected " + url);
    }) as typeof fetch;
    const hook = mountQuote({ enabled: true, model: "um:" + id, prompt: "same prompt", ...(protocol === "midjourney_native" ? { speed: "relax" as const } : {}) });
    try {
        hook.render(); await until(() => hook.render().estimate !== null); expect(estimates).toBe(1);
        if (operation === "other-tab") { bound = false; hook.focus(); } else if (operation === "bind") await bindMoaiAccount("test-token"); else await unbindMoaiAccount();
        expect(hook.render().estimate).toBeNull();
        await until(() => hook.render().estimate?.byok === bound); expect(estimates).toBe(2); expect(hook.render().estimate.points).toBe(bound ? 0 : 5);
    } finally { hook.cleanup(); globalThis.fetch = base; useUserModelStore.setState(saved); invalidateMidjourneyQuotes(); }
});


for (const protocol of ["midjourney_ii", "midjourney_native"]) for (const byok of [false, true]) test(`87-P1-1 ${protocol}/byok=${byok}备用确认报价同步按钮金额，不保留首选旧金额`, async () => {
    const saved = useUserModelStore.getState(), base = globalThis.fetch, id = "r87-display-" + protocol + byok;
    invalidateMidjourneyQuotes(); let estimates = 0;
    useUserModelStore.setState({ groups: [{ id: "g", name: "g", models: [{ id, name: id, capabilities: ["image"], creditCost: 5, billingMode: "per_call", pricingVersion: "same" }] }] as any });
    globalThis.fetch = (async (url) => {
        if (String(url).includes("/candidates")) return Response.json({ code: 0, data: { candidates: [{ channelId: "first", modelId: "first::mj", modelName: "mj", apiFormat: protocol }] } });
        estimates++; return Response.json({ code: 0, data: { byok, points: byok ? 0 : 5, model: "mj" } });
    }) as typeof fetch;
    const hook = mountQuote({ enabled: true, model: "um:" + id, prompt: "original", ...(protocol === "midjourney_native" ? { speed: "relax" as const } : {}) });
    try {
        hook.render(); await until(() => hook.render().estimate !== null);
        expect(hook.render().estimate.byok).toBe(byok);
        showMidjourneyQuote({ userModelId: id, credentialId: "backup", modelName: "mj", prompt: "original", pricingVersion: "same", ...(protocol === "midjourney_native" ? { speed: "relax" as const } : {}) }, { byok: !byok, points: byok ? 5 : 0, model: "mj" });
        expect(hook.render().estimate).toMatchObject({ byok: !byok, points: byok ? 5 : 0 }); expect(estimates).toBe(1);
    } finally { hook.cleanup(); globalThis.fetch = base; useUserModelStore.setState(saved); invalidateMidjourneyQuotes(); }
});

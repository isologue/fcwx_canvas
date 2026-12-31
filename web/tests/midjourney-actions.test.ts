import { expect, test } from "bun:test";

import { collapseMidjourneyGridItems, describeMidjourneyAction, hydrateMidjourneyResultGroups, midjourneyActionRetry, midjourneyActionTooltip, midjourneyButtonSlot, midjourneyGridAvailable, midjourneyResultMetaParts, parseMidjourneyPromptMeta, splitMidjourneyActionButtons } from "../src/lib/midjourney-actions";
import type { GeneratedImage, ImageGenerationLogItem } from "../src/types/image-generation";

// 上游返回的 buttons 不只 U1–U4 / V1–V4（MOAI/New API 会带 Vary、Zoom、Pan、Animate 等），
// 这里确保每个按钮都能得到中文说明，且暂不支持的动作被标成 disabled。
const UPSAMPLE_ID = "MJ::JOB::upsample::1::3e1cd6be-025f-49e8-bbb6-276ccf22a2f0";

test("upsample / variation parse the image index", () => {
    expect(describeMidjourneyAction(UPSAMPLE_ID, "U1")).toEqual({ title: "U1 放大", description: "把第 1 张图放大成单张高清图", supported: true });
    expect(describeMidjourneyAction("MJ::JOB::variation::2::abc", "V2")).toEqual({ title: "V2 变体", description: "以第 2 张图为基础，重新生成一组 4 张变体", supported: true });
});

test("reroll and vary actions are described and supported", () => {
    expect(describeMidjourneyAction("MJ::JOB::reroll::0::abc::SOLO", "🔄")).toMatchObject({ title: "重抽（Reroll）", supported: true });
    expect(describeMidjourneyAction("MJ::JOB::low_variation::1::abc::SOLO", "Vary (Subtle)")).toMatchObject({ title: "轻微变体（Vary Subtle）", supported: true });
    expect(describeMidjourneyAction("MJ::JOB::high_variation::1::abc::SOLO", "Vary (Strong)")).toMatchObject({ title: "强变体（Vary Strong）", supported: true });
});

test("zoom out and pan actions keep the upstream label and are supported", () => {
    const zoom = describeMidjourneyAction("MJ::Outpaint::50::1::abc::SOLO", "Zoom Out 2x");
    expect(zoom.title).toBe("Zoom Out 2x");
    expect(zoom.supported).toBe(true);
    expect(describeMidjourneyAction("MJ::JOB::pan_left::1::abc::SOLO", "⬅️")).toMatchObject({ title: "向左平移", supported: true });
    expect(describeMidjourneyAction("MJ::JOB::pan_down::1::abc::SOLO", "⬇️")).toMatchObject({ title: "向下平移", supported: true });
});

test("actions that need a modal or produce video are marked unsupported", () => {
    expect(describeMidjourneyAction("MJ::Inpaint::1::abc::SOLO", "Vary (Region)")).toMatchObject({ title: "局部重绘（Vary Region）", supported: false });
    expect(describeMidjourneyAction("MJ::CustomZoom::abc", "Custom Zoom")).toMatchObject({ title: "自定义扩图（Custom Zoom）", supported: false });
    expect(describeMidjourneyAction("MJ::JOB::animate_high::1::abc::SOLO", "Animate (High motion)")).toMatchObject({ supported: false });
    expect(describeMidjourneyAction("MJ::JOB::animate_low::1::abc::SOLO", "Animate (Low motion)")).toMatchObject({ supported: false });
});

test("tooltip combines title and description", () => {
    expect(midjourneyActionTooltip("MJ::JOB::pan_up::1::abc::SOLO", "⬆️")).toBe("向上平移：把画面向上延伸，补出上侧画面外的内容，输出一张更大的图");
});

test("failed canvas node retries the original action only when both mjAction and source task remain", () => {
    const action = { taskId: "A", customId: "MJ::JOB::upsample::1::abc", label: "U1" };
    expect(midjourneyActionRetry({ mjAction: action, mj: { taskId: "A" } })).toEqual(action);
    // 换图/裁剪后 mj 已丢失，或普通生成节点没有 mjAction：都回到普通重试。
    expect(midjourneyActionRetry({ mjAction: action })).toBeNull();
    expect(midjourneyActionRetry({ mj: { taskId: "A" } })).toBeNull();
    expect(midjourneyActionRetry(undefined)).toBeNull();
});

const imageOf = (key: string): GeneratedImage => ({ id: key, dataUrl: `https://cdn.example.com/${key}.png`, storageKey: key, durationMs: 0, width: 1, height: 1, bytes: 1 });

const gridButtons = [
    { customId: "MJ::JOB::upsample::1::a", label: "U1" },
    { customId: "MJ::JOB::upsample::2::a", label: "U2" },
    { customId: "MJ::JOB::upsample::3::a", label: "U3" },
    { customId: "MJ::JOB::upsample::4::a", label: "U4" },
    { customId: "MJ::JOB::reroll::0::a", label: "重新生成" },
    { customId: "MJ::JOB::high_variation::1::a", label: "Vary (Strong)" },
    { customId: "MJ::JOB::variation::1::a", label: "V1" },
    { customId: "MJ::JOB::variation::2::a", label: "V2" },
    { customId: "MJ::JOB::variation::3::a", label: "V3" },
    { customId: "MJ::JOB::variation::4::a", label: "V4" },
];

test("button slot comes from U/V label or customId index", () => {
    expect(midjourneyButtonSlot({ customId: "MJ::JOB::upsample::3::a", label: "U3" })).toBe(3);
    expect(midjourneyButtonSlot({ customId: "MJ::JOB::variation::2::a", label: "V2" })).toBe(2);
    expect(midjourneyButtonSlot({ customId: "x::y", label: "U4" })).toBe(4);
    expect(midjourneyButtonSlot({ customId: "MJ::JOB::upscale_hd::1::a", label: "Upscale (Creative)", operation: "upscale_hd" })).toBe(1);
    expect(midjourneyButtonSlot({ customId: "MJ::JOB::pan_left::1::a", label: "⬅️" })).toBe(1);
    expect(midjourneyButtonSlot({ customId: "MJ::JOB::reroll::0::a", label: "重新生成" })).toBeNull();
    expect(midjourneyButtonSlot({ customId: "MJ::JOB::high_variation::1::a", label: "Vary (Strong)" })).toBe(1);
});

test("4-grid buttons are split per image: U2/V2 under image 2, reroll stays group-level", () => {
    const slot2 = splitMidjourneyActionButtons(gridButtons, 2, 4);
    expect(slot2.imageButtons.map((b) => b.label)).toEqual(["U2", "V2"]);
    // Vary (Strong) 的 customId 带第 1 张图序号，属于第 1 张图，不显示在第 2 张图下方。
    expect(slot2.globalButtons.map((b) => b.label)).toEqual(["重新生成"]);
    // 其它图（U1/V1、U3/V3、U4/V4）的按钮不显示在当前图下方。
    expect([...slot2.imageButtons, ...slot2.globalButtons].some((b) => b.label === "U1" || b.label === "V3" || b.label === "Vary (Strong)")).toBe(false);
    const slot1 = splitMidjourneyActionButtons(gridButtons, 1, 4);
    expect(slot1.imageButtons.map((b) => b.label)).toEqual(["U1", "Vary (Strong)", "V1"]);
    // 无法定位到具体图的整组动作（例如没有序号的重抽/Vary）留在整组行。
    const indexless = splitMidjourneyActionButtons([...gridButtons, { customId: "MJ::JOB::high_variation::a", label: "Vary (Strong)" }], 2, 4);
    expect(indexless.globalButtons.map((b) => b.label)).toEqual(["重新生成", "Vary (Strong)"]);
    const slot4 = splitMidjourneyActionButtons(gridButtons, 4, 4);
    expect(slot4.imageButtons.map((b) => b.label)).toEqual(["U4", "V4"]);
});

test("single-image result puts all its actions under the image and only reroll in the group row", () => {
    const buttons = [
        { customId: "MJ::JOB::upsample::1::a", label: "U1" },
        { customId: "MJ::JOB::upscale_hd::1::b", label: "Upscale (Creative)", operation: "upscale_hd" },
        { customId: "MJ::JOB::pan_left::1::c", label: "⬅️" },
        { customId: "MJ::JOB::reroll::0::d", label: "重新生成", operation: "reroll" },
    ];
    const split = splitMidjourneyActionButtons(buttons, 1, 1);
    expect(split.imageButtons.map((b) => b.customId)).toEqual(["MJ::JOB::upsample::1::a", "MJ::JOB::upscale_hd::1::b", "MJ::JOB::pan_left::1::c"]);
    expect(split.globalButtons.map((b) => b.label)).toEqual(["重新生成"]);
});

test("legacy records without slot metadata keep all buttons in one row", () => {
    const split = splitMidjourneyActionButtons(gridButtons, undefined, undefined);
    expect(split.imageButtons).toEqual([]);
    expect(split.globalButtons).toEqual(gridButtons);
});

test("legacy 4-image result hydrates slots so U1/V1, U2/V2 land under matching images", () => {
    const legacy: ImageGenerationLogItem[] = [
        { id: "main", status: "success", image: imageOf("a"), mj: { taskId: "task-A", buttons: gridButtons } },
        { id: "extra-1", status: "success", image: imageOf("b") },
        { id: "extra-2", status: "success", image: imageOf("c") },
        { id: "extra-3", status: "success", image: imageOf("d") },
    ];
    const hydrated = hydrateMidjourneyResultGroups(legacy);
    expect(hydrated.map((item) => item.mjSlot)).toEqual([1, 2, 3, 4]);
    expect(hydrated.map((item) => item.mjTotal)).toEqual([4, 4, 4, 4]);
    expect(hydrated.every((item) => item.mj?.taskId === "task-A")).toBe(true);
    // 只补展示信息，不污染原数组。
    expect(legacy[1].mj).toBeUndefined();
    expect(hydrated[1].mj?.taskId).toBe("task-A");
    expect(midjourneyGridAvailable(hydrated)).toBe(false);
    expect(collapseMidjourneyGridItems(hydrated)).toHaveLength(4);
});

test("hydration only consumes as many followers as the buttons prove and leaves unrelated tails alone", () => {
    const onlyUpsample: ImageGenerationLogItem[] = [
        { id: "main", status: "success", image: imageOf("a"), mj: { taskId: "task-B", buttons: [{ customId: "MJ::JOB::upsample::1::a", label: "U1" }, { customId: "MJ::JOB::upsample::2::a", label: "U2" }] } },
        { id: "extra-1", status: "success", image: imageOf("b") },
        { id: "next", status: "success", image: imageOf("c"), mj: { taskId: "task-C", buttons: [{ customId: "MJ::JOB::upsample::1::a", label: "U1" }] } },
    ];
    const hydrated = hydrateMidjourneyResultGroups(onlyUpsample);
    expect(hydrated[0]).toMatchObject({ mjSlot: 1, mjTotal: 2 });
    expect(hydrated[1]).toMatchObject({ mjSlot: 2, mjTotal: 2 });
    expect(hydrated[2].mjSlot).toBeUndefined();
    expect(hydrated[2].mj?.taskId).toBe("task-C");
    // 只有一张图、没有可归属的后续图片时不硬造分组。
    const single = hydrateMidjourneyResultGroups([onlyUpsample[0]]);
    expect(single[0].mjSlot).toBeUndefined();
});

test("grid view collapses a 4-image group into the stored grid image and shows all buttons", () => {
    const grid = imageOf("grid");
    const group: ImageGenerationLogItem[] = [
        { id: "main", status: "success", image: imageOf("a"), mj: { taskId: "task-G", buttons: gridButtons }, mjSlot: 1, mjTotal: 4, mjGrid: grid },
        { id: "e1", status: "success", image: imageOf("b"), mj: { taskId: "task-G", buttons: gridButtons }, mjSlot: 2, mjTotal: 4 },
        { id: "e2", status: "success", image: imageOf("c"), mj: { taskId: "task-G", buttons: gridButtons }, mjSlot: 3, mjTotal: 4 },
        { id: "e3", status: "success", image: imageOf("d"), mj: { taskId: "task-G", buttons: gridButtons }, mjSlot: 4, mjTotal: 4 },
        { id: "other", status: "success", image: imageOf("x") },
    ];
    expect(midjourneyGridAvailable(group)).toBe(true);
    const collapsed = collapseMidjourneyGridItems(group);
    expect(collapsed).toHaveLength(2);
    expect(collapsed[0].image).toEqual(grid);
    expect(collapsed[0].mj?.taskId).toBe("task-G");
    expect(collapsed[0].mjSlot).toBeUndefined();
    expect(collapsed[0].mjTotal).toBeUndefined();
    // 四宫格是整组展示：所有按钮回到同一行（全部 globalButtons），U1–U4/V1–V4 都可点。
    const split = splitMidjourneyActionButtons(collapsed[0].mj?.buttons, collapsed[0].mjSlot, collapsed[0].mjTotal);
    expect(split.imageButtons).toEqual([]);
    expect(split.globalButtons.map((b) => b.label)).toEqual(gridButtons.map((b) => b.label));
    expect(collapsed[1].id).toBe("other");
});

test("group without a stored grid stays split; single-image result never shows the view toggle", () => {
    const noGrid: ImageGenerationLogItem[] = [
        { id: "main", status: "success", image: imageOf("a"), mj: { taskId: "task-N", buttons: gridButtons }, mjSlot: 1, mjTotal: 4 },
        { id: "e1", status: "success", image: imageOf("b"), mj: { taskId: "task-N", buttons: gridButtons }, mjSlot: 2, mjTotal: 4 },
        { id: "e2", status: "success", image: imageOf("c"), mj: { taskId: "task-N", buttons: gridButtons }, mjSlot: 3, mjTotal: 4 },
        { id: "e3", status: "success", image: imageOf("d"), mj: { taskId: "task-N", buttons: gridButtons }, mjSlot: 4, mjTotal: 4 },
    ];
    expect(midjourneyGridAvailable(noGrid)).toBe(false);
    expect(collapseMidjourneyGridItems(noGrid)).toEqual(noGrid);
    const single: ImageGenerationLogItem[] = [
        { id: "only", status: "success", image: imageOf("a"), mj: { taskId: "task-S", buttons: [{ customId: "MJ::JOB::upsample::1::a", label: "U1" }, { customId: "MJ::JOB::reroll::0::a", label: "重新生成" }] }, mjSlot: 1, mjTotal: 1, mjGrid: imageOf("grid") },
    ];
    expect(midjourneyGridAvailable(single)).toBe(false);
    expect(collapseMidjourneyGridItems(single)).toEqual(single);
});

test("Midjourney result meta comes from the prompt, not the inactive generic config", () => {
    // 旧记录/新记录都按最终提示词展示：9:16 不能显示成通用配置里的 1:1，2K 也不应出现。
    expect(midjourneyResultMetaParts({ model: "Midjourney", prompt: "a cat --ar 9:16 --v 8.2 --hd" })).toEqual(["Midjourney", "V8.2", "9:16", "HD"]);
    expect(midjourneyResultMetaParts({ model: "uid::Midjourney", prompt: "a cat --ar 9:16 --v 8.2" })).toEqual(["Midjourney", "V8.2", "9:16"]);
    expect(midjourneyResultMetaParts({ model: "Midjourney", prompt: "a cat --ar 21:9 --q 2 --version 8.1" })).toEqual(["Midjourney", "V8.1", "21:9", "质量 2"]);
    expect(midjourneyResultMetaParts({ model: "Midjourney", prompt: "a cat --v 9 --ar 3:2" })).toEqual(["Midjourney", "V9", "3:2"]);
    expect(midjourneyResultMetaParts({ model: "Midjourney", prompt: "a cat --niji 8 --ar=2:3" })).toEqual(["Midjourney", "Niji 8", "2:3"]);
    // 没有写 --ar/--v 时不要凭空显示 1:1/2K/高。
    expect(midjourneyResultMetaParts({ model: "Midjourney", prompt: "a cat --hd" })).toEqual(["Midjourney", "HD"]);
    expect(midjourneyResultMetaParts({ model: "Midjourney", prompt: "a cat", byok: true })).toEqual(["Midjourney", "MOAI 余额"]);
});

test("parseMidjourneyPromptMeta handles flag positions and = forms", () => {
    expect(parseMidjourneyPromptMeta("--hd a cat --ar 16:9 --v=8.2")).toEqual({ version: "V8.2", ratio: "16:9", hd: true, quality: undefined });
    expect(parseMidjourneyPromptMeta("a cat --version 7 --q=4")).toEqual({ version: "V7", ratio: undefined, hd: false, quality: "4" });
    expect(parseMidjourneyPromptMeta("a cat --sd --niji=7")).toEqual({ version: "Niji 7", ratio: undefined, hd: false, quality: undefined });
});

test("V9 action and metadata descriptions match the updated protocol", () => {
    expect(describeMidjourneyAction("MJ::JOB::upscale_4k::1::a", "4K Upscale", "upscale_4k")).toMatchObject({ title: "4K 放大", supported: true });
    expect(describeMidjourneyAction("MJ::JOB::enhance::2::a", "Enhance", "enhance")).toMatchObject({ supported: true });
    expect(midjourneyResultMetaParts({ model: "MJ",prompt:"a cat --v 9 --hd --thinking" })).toEqual(["MJ","V9","HD","思考"]);
    expect(midjourneyResultMetaParts({ model: "MJ",prompt:"a cat --v 9 --draft" })).toEqual(["MJ","V9","草稿"]);
});

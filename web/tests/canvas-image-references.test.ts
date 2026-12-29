import { expect, test } from "bun:test";

import { buildNodeGenerationContext, canRetryCanvasImageWithEmptyPrompt, resolveCanvasImageReferences } from "../src/components/canvas/canvas-node-generation";
import { CanvasNodeType, type CanvasNodeData, type CanvasConnection } from "../src/types/canvas";
import { buildNodeMentionReferences } from "../src/lib/canvas/canvas-resource-references";

const node = (value: { id: string; type: CanvasNodeType; title: string; metadata: Record<string, unknown> }) => ({ ...value, position: { x: 0, y: 0 }, width: 200, height: 200 }) as unknown as CanvasNodeData;

test("Grok 画布估价按实际引用选择参考图：只 @ 文字节点不算图生图，同时 @ 图片才算", () => {
    const textNode = node({ id: "text", type: CanvasNodeType.Text, title: "文案", metadata: { content: "一只猫", prompt: "一只猫" } });
    const imageNode = node({ id: "image", type: CanvasNodeType.Image, title: "参考图", metadata: { content: "data:image/png;base64,AAAA", mimeType: "image/png", storageKey: "image-key" } });
    const configNode = node({
        id: "config",
        type: CanvasNodeType.Config,
        title: "配置",
        metadata: { composerContent: "@[node:text] 画成油画", prompt: "@[node:text] 画成油画" },
    });
    const nodes = [textNode, imageNode, configNode];
    const connections = [
        { id: "c1", fromNodeId: "text", toNodeId: "config" },
        { id: "c2", fromNodeId: "image", toNodeId: "config" },
    ] as CanvasConnection[];

    const textOnlyContext = buildNodeGenerationContext("config", nodes, connections, String(configNode.metadata?.composerContent || ""));
    const textOnlyPlan = resolveCanvasImageReferences({ sourceNode: configNode, connectedReferenceImages: textOnlyContext.referenceImages, nodeRegenerateBehavior: "overwrite" });
    expect(textOnlyPlan.referenceImages).toHaveLength(0);

    const bothContext = buildNodeGenerationContext("config", nodes, connections, "@[node:text] @[node:image] 画成油画");
    const bothPlan = resolveCanvasImageReferences({ sourceNode: configNode, connectedReferenceImages: bothContext.referenceImages, nodeRegenerateBehavior: "overwrite" });
    expect(bothPlan.referenceImages).toHaveLength(1);
});

test("Grok 画布估价与提交共用参考图选择：默认覆盖已有生成结果不算图生图，上传图/保留旧图才算", () => {
    const generatedResult = node({
        id: "result",
        type: CanvasNodeType.Image,
        title: "上次生成",
        metadata: { content: "data:image/png;base64,RESULT", mimeType: "image/png", generationType: "generation" },
    });
    const uploadedImage = node({ id: "upload", type: CanvasNodeType.Image, title: "上传图", metadata: { content: "data:image/png;base64,UPLOAD", mimeType: "image/png" } });
    const upstreamRef = { id: "upstream", name: "upstream.png", type: "image/png", dataUrl: "data:image/png;base64,UPSTREAM" };

    // 默认覆盖：排除上一次结果，实际走文生图。
    const overwritePlan = resolveCanvasImageReferences({ sourceNode: generatedResult, connectedReferenceImages: [], nodeRegenerateBehavior: "overwrite" });
    expect(overwritePlan.referenceImages).toHaveLength(0);
    expect(overwritePlan.writeBackToImageNode).toBe(true);

    // 非覆盖模式保留旧结果作参考。
    const keepOldPlan = resolveCanvasImageReferences({ sourceNode: generatedResult, connectedReferenceImages: [], nodeRegenerateBehavior: "new-node" });
    expect(keepOldPlan.referenceImages).toHaveLength(1);
    expect(keepOldPlan.writeBackToImageNode).toBe(false);

    // 用户上传的图片节点没有 generationType，默认也作为参考图走图生图。
    expect(resolveCanvasImageReferences({ sourceNode: uploadedImage, connectedReferenceImages: [], nodeRegenerateBehavior: "overwrite" }).referenceImages).toHaveLength(1);

    // 有上游参考图时始终以连入参考图为准，不把旧结果当参考。
    const upstreamPlan = resolveCanvasImageReferences({ sourceNode: generatedResult, connectedReferenceImages: [upstreamRef], nodeRegenerateBehavior: "overwrite" });
    expect(upstreamPlan.referenceImages).toEqual([upstreamRef]);
});

test("画布仅参考图空提示词重试：图片编辑且已恢复参考图才允许，其它仍要求提示词", () => {
    const ref = { id: "ref", name: "ref.png", type: "image/png", dataUrl: "data:image/png;base64,AAAA" };
    expect(canRetryCanvasImageWithEmptyPrompt({ isImageNode: true, useReferenceImages: true, referenceImages: [ref] })).toBe(true);
    expect(canRetryCanvasImageWithEmptyPrompt({ isImageNode: true, useReferenceImages: false, referenceImages: [] })).toBe(false);
    expect(canRetryCanvasImageWithEmptyPrompt({ isImageNode: false, useReferenceImages: true, referenceImages: [ref] })).toBe(false);
});

for (const kind of ["text", "image"] as const) {
    test(`65-P1-1 自身${kind}上游优先：面板引用、上下文与编辑估价不采信同级图`, () => {
        const a = node({ id: "a", type: CanvasNodeType.Image, title: "A", metadata: { content: "A", generationType: "generation" } });
        const b = node({ id: "b", type: CanvasNodeType.Image, title: "B", metadata: { content: "B" } });
        const c = node({ id: "c", type: kind === "text" ? CanvasNodeType.Text : CanvasNodeType.Image, title: "C", metadata: { content: kind === "text" ? "make green" : "C" } });
        const v = node({ id: "v", type: CanvasNodeType.Config, title: "V", metadata: {} });
        const nodes = [a, b, c, v], connections = [
            { id: "av", fromNodeId: a.id, toNodeId: v.id }, { id: "bv", fromNodeId: b.id, toNodeId: v.id }, { id: "ca", fromNodeId: c.id, toNodeId: a.id },
        ];
        expect(buildNodeMentionReferences(a, nodes, connections).map((ref) => ref.nodeId)).toEqual([c.id]);
        const context = buildNodeGenerationContext(a.id, nodes, connections, "");
        expect(context.prompt.includes("make green")).toBe(kind === "text");
        const refs = resolveCanvasImageReferences({ sourceNode: a, connectedReferenceImages: context.referenceImages, nodeRegenerateBehavior: "overwrite" }).referenceImages;
        expect(refs.map((ref) => ref.id)).toEqual(kind === "image" ? [c.id] : []);
        expect(refs.length > 0).toBe(kind === "image");
    });
}

test("65-P1-1 同级图片只有明确@才参与，并按选择顺序传图而非按配置连线顺序", () => {
    const a = node({ id: "a", type: CanvasNodeType.Image, title: "A", metadata: { content: "A" } });
    const b = node({ id: "b", type: CanvasNodeType.Image, title: "B", metadata: { content: "B" } });
    const c = node({ id: "c", type: CanvasNodeType.Image, title: "C", metadata: { content: "C" } });
    const v = node({ id: "v", type: CanvasNodeType.Config, title: "V", metadata: {} });
    const nodes = [a, b, c, v], connections = [a, b, c].map((item) => ({ id: item.id, fromNodeId: item.id, toNodeId: v.id }));
    expect(buildNodeMentionReferences(a, nodes, connections).map((ref) => ref.nodeId)).toEqual([b.id, c.id]);
    expect(buildNodeGenerationContext(a.id, nodes, connections, "draw").referenceImages).toEqual([]);
    const context = buildNodeGenerationContext(a.id, nodes, connections, "draw @[node:c] then @[node:b]");
    expect(context.referenceImages.map((ref) => ref.id)).toEqual([c.id, b.id]);
    expect(context.prompt).not.toContain("@[node:");
});

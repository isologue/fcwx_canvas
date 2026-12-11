import { expect, test } from "bun:test";

import { buildNodeGenerationContext } from "../src/components/canvas/canvas-node-generation";

// 这条原在 merge-regression.test.ts，那个文件其余用例测的是已被移除的旧直连 API。
// 分组节点没有显式连线提到子节点时，仍要把组内图片与文字整体作为参考带出去。

const png = "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jSk0AAAAASUVORK5CYII=";

test("group inputs retain all connected images and text when there is no explicit mention", () => {
    const base = { position: { x: 0, y: 0 }, width: 100, height: 100 };
    const nodes = [
        { ...base, id: "target", type: "config", title: "target", metadata: { composerContent: "test" } },
        { ...base, id: "group", type: "group", title: "group" },
        { ...base, id: "image", type: "image", title: "a", metadata: { content: png, groupId: "group", mimeType: "image/png" } },
        { ...base, id: "text", type: "text", title: "text", metadata: { content: "group text", groupId: "group" } },
    ];
    const context = buildNodeGenerationContext("target", nodes as never, [{ id: "edge", fromNodeId: "group", toNodeId: "target" }], "test");
    expect(context.referenceImages).toHaveLength(1);
    expect(context.prompt).toContain("group text");
});

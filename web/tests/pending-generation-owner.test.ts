import { expect, test } from "bun:test";

import { buildPendingGenerationRecord, pendingGenerationOwner } from "../src/lib/generation-pending-store";

test("待提交快照保留 submitId + logId + itemId 归属，异常恢复可映射回原日志条目", () => {
    const record = buildPendingGenerationRecord(
        {
            kind: "image",
            model: "grok-imagine-image-2.0",
            url: "https://api.grok.com/v1/images/generations",
            method: "POST",
            body: { prompt: "a cat" },
            submitId: "submit-B",
            logId: "log-1",
            itemId: "item-2",
        },
        "user-1",
        1234,
    );
    expect(record).toMatchObject({ submitId: "submit-B", userId: "user-1", logId: "log-1", itemId: "item-2", createdAt: 1234 });
    expect(pendingGenerationOwner(record!, [{ id: "log-1", items: [{ id: "item-2" }] }])).toEqual({ logId: "log-1", itemId: "item-2" });
    expect(pendingGenerationOwner(record!, [{ id: "log-1", items: [{ id: "other" }] }])).toBeNull();
    expect(pendingGenerationOwner(record!, [])).toBeNull();
    expect(buildPendingGenerationRecord({ ...record!.input, submitId: "" })).toBeNull();
});

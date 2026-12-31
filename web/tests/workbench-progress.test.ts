import { expect, test } from "bun:test";
import { reportedProgress } from "../src/lib/workbench-progress";

test("生成反馈仅显示真实有效上游进度", () => {
    for (const value of [undefined, null, 0, -5, 101, NaN, Infinity, "50"]) expect(reportedProgress(value)).toBeUndefined();
    for (const value of [1, 37.5, 99, 100]) expect(reportedProgress(value)).toBe(value);
});

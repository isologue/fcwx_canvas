import { expect, test } from "bun:test";

import { moveListItem } from "../src/lib/pointer-reorder";

test("拖拽排序：把一个元素从原位置移动到目标位置，其余元素保持相对顺序", () => {
    expect(moveListItem(["a", "b", "c", "d"], 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveListItem(["a", "b", "c", "d"], 3, 1)).toEqual(["a", "d", "b", "c"]);
    expect(moveListItem(["a", "b", "c"], 1, 1)).toEqual(["a", "b", "c"]);
});

test("拖拽排序：越界或空列表不修改原数组", () => {
    const source = ["a", "b"];
    expect(moveListItem(source, -1, 1)).toBe(source);
    expect(moveListItem(source, 0, 2)).toBe(source);
    expect(moveListItem([], 0, 0)).toEqual([]);
});

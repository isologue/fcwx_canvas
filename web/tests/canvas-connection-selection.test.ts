import { expect, test } from "bun:test";

import { connectionCurve, connectionIntersectsRect } from "../src/lib/canvas/canvas-connection-selection";
import { CanvasNodeType, type CanvasNodeData } from "../src/types/canvas";

const node = (x: number, y: number): CanvasNodeData => ({ id: `${x}:${y}`, type: CanvasNodeType.Text, title: "test", position: { x, y }, width: 100, height: 100 });

test("selects the middle of a horizontal connection without either endpoint", () => {
    const curve = connectionCurve(node(0, 0), node(500, 0));
    expect(connectionIntersectsRect(curve, curve.bbox(), { left: 290, top: 40, right: 310, bottom: 60 })).toBe(true);
    expect(connectionIntersectsRect(curve, curve.bbox(), { left: 290, top: 60, right: 310, bottom: 80 })).toBe(false);
});

test("does not select the empty part of a diagonal curve bounding box", () => {
    const curve = connectionCurve(node(0, 0), node(500, 300));
    expect(connectionIntersectsRect(curve, curve.bbox(), { left: 290, top: 190, right: 310, bottom: 210 })).toBe(true);
    expect(connectionIntersectsRect(curve, curve.bbox(), { left: 290, top: 50, right: 310, bottom: 70 })).toBe(false);
});

test("selects reverse curves outside the endpoints and vertical curves", () => {
    for (const [from, to] of [[node(400, 0), node(0, 300)], [node(0, 0), node(100, 300)]]) {
        const curve = connectionCurve(from, to);
        const point = curve.get(0.1);
        expect(connectionIntersectsRect(curve, curve.bbox(), { left: point.x - 1, top: point.y - 1, right: point.x + 1, bottom: point.y + 1 })).toBe(true);
    }
});

test("selects curves inside the box or touching its edge", () => {
    const curve = connectionCurve(node(-200, -100), node(200, -100));
    expect(connectionIntersectsRect(curve, curve.bbox(), { left: -100, top: -60, right: 200, bottom: -50 })).toBe(true);
    expect(connectionIntersectsRect(curve, curve.bbox(), { left: -200, top: -100, right: 300, bottom: 0 })).toBe(true);
});

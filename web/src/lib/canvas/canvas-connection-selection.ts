import { Bezier } from "bezier-js";

import type { CanvasNodeData } from "@/types/canvas";

type Rect = { left: number; top: number; right: number; bottom: number };

// 渲染和框选共用同一条三次曲线，反向连线的外凸部分也参与命中。
export function connectionCurve(from: CanvasNodeData, to: CanvasNodeData) {
    const startX = from.position.x + from.width;
    const startY = from.position.y + from.height / 2;
    const endX = to.position.x;
    const endY = to.position.y + to.height / 2;
    const curvature = Math.max(Math.abs(endX - startX) * 0.5, 50);
    return new Bezier(startX, startY, startX + curvature, startY, endX - curvature, endY, endX, endY);
}

export function connectionIntersectsRect(curve: Bezier, bounds: ReturnType<Bezier["bbox"]>, rect: Rect) {
    if (bounds.x.max < rect.left || bounds.x.min > rect.right || bounds.y.max < rect.top || bounds.y.min > rect.bottom) return false;
    const inside = (point: { x: number; y: number }) => point.x >= rect.left && point.x <= rect.right && point.y >= rect.top && point.y <= rect.bottom;
    if (inside(curve.points[0]) || inside(curve.points[3])) return true;
    const corners = [
        { x: rect.left, y: rect.top },
        { x: rect.right, y: rect.top },
        { x: rect.right, y: rect.bottom },
        { x: rect.left, y: rect.bottom },
    ];
    return corners.some((point, index) => curve.lineIntersects({ p1: point, p2: corners[(index + 1) % 4] }).length > 0);
}

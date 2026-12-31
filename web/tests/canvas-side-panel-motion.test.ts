import { expect, test } from "bun:test";
import { CANVAS_SIDE_PANEL_MOTION_MS, useCanvasSidePanelStore } from "../src/stores/use-canvas-side-panel-store";

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

test("快速收起再展开不会被上一次收起的定时器中断", async () => {
    const store = useCanvasSidePanelStore;
    store.getState().openPanel();
    store.getState().closePanel();
    await sleep(120);
    store.getState().openPanel();
    store.getState().closePanel();
    await sleep(CANVAS_SIDE_PANEL_MOTION_MS - 80);
    expect(store.getState().panelMounted).toBe(true);
    await sleep(115);
    expect(store.getState().panelMounted).toBe(false);
    expect(store.getState().panelClosing).toBe(false);
});

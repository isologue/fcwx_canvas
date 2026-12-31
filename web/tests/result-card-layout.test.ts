import { expect, test } from "bun:test";
import { fitResultCard, resultImageRatio } from "../src/lib/result-card-layout";

test("pending portrait and landscape reflect requested ratio; real dimensions take precedence", () => {
    expect(resultImageRatio(undefined, "9:16")).toBe(9 / 16);
    expect(resultImageRatio(undefined, "1920x1080")).toBe(16 / 9);
    expect(resultImageRatio({ width: 500, height: 500 }, "9:16")).toBe(1);
    expect(resultImageRatio(undefined, "0:16")).toBe(0.75);
});
for (const stage of [{width: 320, height: 240}, {width: 1100, height: 320}, {width: 1400, height: 850}]) {
    for (const ratio of [9/16, 1, 16/9, 3]) {
        test(`card fits ${stage.width}x${stage.height} at aspect ${ratio}`, () => {
            const fit = fitResultCard({width: 430 * ratio, height: 430}, stage, 3);
            expect(fit.width / fit.height).toBeCloseTo(ratio, 6);
            expect(fit.width).toBeLessThanOrEqual(stage.width - 24 + 1e-6);
            expect(fit.height).toBeLessThanOrEqual(stage.height - 24 + 1e-6);
        });
    }
}

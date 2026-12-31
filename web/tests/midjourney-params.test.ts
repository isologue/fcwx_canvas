import { expect, test } from "bun:test";

import { buildMjParamsSuffix, getMjPopoverLayout, parseMjParams, stripMjParams } from "../src/components/midjourney-params";

test("parses and normalizes Midjourney version flags", () => {
    expect(parseMjParams("a cat --v 9 --ar 3:2").version).toBe("v 9");
    expect(parseMjParams("a cat --version 8.2").version).toBe("v 8.2");
    expect(parseMjParams("a cat --v=8.1").version).toBe("v 8.1");
    expect(parseMjParams("a cat --niji 8").version).toBe("niji 8");
    expect(parseMjParams("a cat --niji=7").version).toBe("niji 7");
    expect(parseMjParams("a cat").version).toBeUndefined();
});

test("version flag is managed: switching V9 to default V8.2 removes old --v 9", () => {
    const parsed = parseMjParams("a cat --v 9 --ar 9:16");
    expect(parsed).toMatchObject({ version: "v 9", ar: "9:16" });
    const stripped = stripMjParams("a cat --v 9 --ar 9:16");
    expect(stripped).toBe("a cat");
    const suffix = buildMjParamsSuffix({ ...parsed, version: undefined });
    expect(suffix).toBe("--ar 9:16");
    expect(stripMjParams("a cat --v 9 --ar 9:16") + " " + suffix).toBe("a cat --ar 9:16");
});

test("--version and --niji are replaced cleanly and --v is only appended once", () => {
    expect(stripMjParams("a cat --version=8.2 --niji 8 --hd")).toBe("a cat");
    expect(buildMjParamsSuffix({ version: "v 8.2", ar: "3:2" })).toBe("--ar 3:2 --v 8.2");
    expect(buildMjParamsSuffix({ version: "niji 8", hd: true })).toBe("--niji 8 --hd");
    expect(buildMjParamsSuffix({ version: "v 9" })).toBe("--v 9");
});

test("V9 thinking, draft and profile settings round-trip", () => {
    expect(buildMjParamsSuffix(parseMjParams("a cat --v 9 --hd --thinking --p abc"))).toBe("--v 9 --hd --thinking --p abc");
    expect(buildMjParamsSuffix(parseMjParams("a cat --v 9 --draft --thinking 0"))).toBe("--v 9 --thinking 0 --draft");
    expect(stripMjParams("a cat --v 9 --thinking 0 --draft --p abc")).toBe("a cat");
});


test("V9 panel manages documented parameter aliases without duplicate flags", () => {
    const prompt = "a cat --VERSION=9 --ASPECT 3:2 --QUALITY=1 --STYLE raw";
    const parsed = parseMjParams(prompt);
    expect(parsed).toMatchObject({version:"v 9", ar:"3:2",q:1});
    expect(stripMjParams(prompt)).toBe("a cat --STYLE raw");
});


test("MJ popover uses the available viewport space above a bottom composer", () => {
    expect(getMjPopoverLayout({ top: 600, bottom: 628, left: 685, right: 790 }, { width: 1280, height: 680 }))
        .toEqual({ placement: "topLeft", maxHeight: 524 });
});

test("MJ popover flips below a high canvas node and right-aligns near the edge", () => {
    expect(getMjPopoverLayout({ top: 50, bottom: 78, left: 1110, right: 1210 }, { width: 1280, height: 680 }))
        .toEqual({ placement: "bottomRight", maxHeight: 526 });
});

test("MJ popover recalculates for a short or offset visual viewport", () => {
    expect(getMjPopoverLayout({ top: 280, bottom: 308, left: 350, right: 450 }, { width: 480, height: 380, left: 100, top: 80 }))
        .toEqual({ placement: "top", maxHeight: 124 });
});

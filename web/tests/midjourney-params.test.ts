import { expect, test } from "bun:test";

import { buildMjParamsSuffix, parseMjParams, stripMjParams } from "../src/components/midjourney-params";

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

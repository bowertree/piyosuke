import { describe, expect, test } from "bun:test";
import { formatChickenSmoothieBBCode, readAco, writeAcoV1 } from "../src/core/aco.ts";
import { compareWipAgainstReference } from "../src/core/compare.ts";
import { DEMO_EXPECTED_HEX, generateDemoCharacter } from "../src/core/demo.ts";
import { extractPaletteAndGradients, sampleGradientSwatches } from "../src/core/extract.ts";
import {
  contrastInk,
  oklabDist,
  oklabToRgb,
  parseHex,
  rgbToHex,
  rgbToOklab,
  type RGB,
} from "../src/core/oklab.ts";

/**
 * Exact port of ChickenPaint's `js/util/AdobeColorTable.js` read() method,
 * used here to verify byte-for-byte compatibility with Chicken Smoothie Oekaki.
 */
function chickenPaintReadAco(bytes: Uint8Array): number[] | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let pos = 0;
  const readU16BE = () => {
    const v = view.getUint16(pos, false);
    pos += 2;
    return v;
  };
  const version = readU16BE();
  if (version !== 1) return null;
  const count = readU16BE();
  const result: number[] = [];
  for (let i = 0; i < count; i++) {
    const colorSpace = readU16BE();
    if (colorSpace !== 0) continue;
    const r = (readU16BE() * 255) / 65535;
    const g = (readU16BE() * 255) / 65535;
    const b = (readU16BE() * 255) / 65535;
    readU16BE();
    result.push((r << 16) | (g << 8) | b);
  }
  return result;
}

describe("OKLab & hex utilities", () => {
  test("sRGB -> OKLab -> sRGB round-trips all primary and sample colors within 1 LSB", () => {
    const samples: RGB[] = [
      { r: 0, g: 0, b: 0 },
      { r: 255, g: 255, b: 255 },
      { r: 255, g: 0, b: 0 },
      { r: 0, g: 255, b: 0 },
      { r: 0, g: 0, b: 255 },
      { r: 185, g: 93, b: 58 },
      { r: 42, g: 140, b: 130 },
      { r: 244, g: 223, b: 200 },
    ];
    for (const c of samples) {
      const back = oklabToRgb(rgbToOklab(c.r, c.g, c.b));
      expect(Math.abs(back.r - c.r)).toBeLessThanOrEqual(1);
      expect(Math.abs(back.g - c.g)).toBeLessThanOrEqual(1);
      expect(Math.abs(back.b - c.b)).toBeLessThanOrEqual(1);
    }
  });

  test("parseHex handles #RRGGBB, RRGGBB, #RGB, and invalid strings", () => {
    expect(parseHex("#ff6699")).toEqual({ r: 255, g: 102, b: 153 });
    expect(parseHex("2A8C82")).toEqual({ r: 42, g: 140, b: 130 });
    expect(parseHex("#f0a")).toEqual({ r: 255, g: 0, b: 170 });
    expect(parseHex("not-a-color")).toBeNull();
  });

  test("contrastInk picks dark ink for light colors and white ink for dark colors", () => {
    expect(contrastInk({ r: 250, g: 246, b: 240 })).toBe("#111114");
    expect(contrastInk({ r: 43, g: 28, b: 25 })).toBe("#FFFFFF");
  });
});

describe("ChickenPaint .aco v1 binary compatibility", () => {
  test("writeAcoV1 round-trips all 256 byte values identically through ChickenPaint's exact reader", () => {
    const palette: RGB[] = [];
    for (let i = 0; i < 256; i++) {
      palette.push({ r: i, g: 255 - i, b: (i * 37) & 0xff });
    }
    const bytes = writeAcoV1(palette);
    expect(bytes.byteLength).toBe(4 + 256 * 10);

    const cpDecoded = chickenPaintReadAco(bytes);
    expect(cpDecoded).not.toBeNull();
    expect(cpDecoded!.length).toBe(256);

    for (let i = 0; i < 256; i++) {
      const expectedInt = (palette[i]!.r << 16) | (palette[i]!.g << 8) | palette[i]!.b;
      expect(cpDecoded![i]).toBe(expectedInt);
    }

    // Also verify our own reader matches
    const ourDecoded = readAco(bytes);
    expect(ourDecoded).toEqual(palette);
  });

  test("readAco parses version 2 .aco files with swatch names", () => {
    // Build a minimal v2 .aco with 1 named RGB swatch (#123456, name "Test\0")
    const buf = new ArrayBuffer(4 + 10 + 4 + 5 * 2);
    const v = new DataView(buf);
    v.setUint16(0, 2, false);
    v.setUint16(2, 1, false);
    v.setUint16(4, 0, false); // RGB
    v.setUint16(6, 0x12 * 257, false);
    v.setUint16(8, 0x34 * 257, false);
    v.setUint16(10, 0x56 * 257, false);
    v.setUint16(12, 0, false);
    v.setUint32(14, 5, false); // 5 UTF-16 code units
    expect(readAco(buf)).toEqual([{ r: 0x12, g: 0x34, b: 0x56 }]);
  });

  test("BBCode formatter emits Chicken Smoothie color tags", () => {
    const bb = formatChickenSmoothieBBCode([{ rgb: { r: 255, g: 102, b: 153 }, label: "Fur" }]);
    expect(bb).toContain("[color=#FF6699]██[/color] #FF6699 (Fur)");
  });
});

describe("Palette & gradient extraction engine", () => {
  test("extracts exact flat hexes and detects 2-stop + 3-stop gradients on demo character", () => {
    const demo = generateDemoCharacter(false);
    const res = extractPaletteAndGradients(demo.rgba, demo.width, demo.height);

    const swatchHexes = res.swatches.map((s) => s.hex);

    // Core character flat colors must be captured literally (exact hex!)
    expect(swatchHexes).toContain(DEMO_EXPECTED_HEX.body);
    expect(swatchHexes).toContain(DEMO_EXPECTED_HEX.chestnut);
    expect(swatchHexes).toContain(DEMO_EXPECTED_HEX.teal);
    expect(swatchHexes).toContain(DEMO_EXPECTED_HEX.gold);
    expect(swatchHexes).toContain(DEMO_EXPECTED_HEX.line);

    // Demo character uses a transparent canvas so backdrops show behind it
    expect(demo.rgba[3]).toBe(0);
    expect(res.swatches.every((s) => s.role !== "background")).toBe(true);

    // Must detect both the 2-stop tail gradient AND the 3-stop wing gradient
    expect(res.gradients.length).toBeGreaterThanOrEqual(2);

    const targetTailA = rgbToOklab(255, 138, 101);
    const targetTailB = rgbToOklab(106, 44, 112);
    const hasTailGrad = res.gradients.some((g) => {
      const first = g.stops[0]!.lab;
      const last = g.stops[g.stops.length - 1]!.lab;
      const fwd = oklabDist(first, targetTailA) < 0.08 && oklabDist(last, targetTailB) < 0.08;
      const rev = oklabDist(first, targetTailB) < 0.08 && oklabDist(last, targetTailA) < 0.08;
      return fwd || rev;
    });
    expect(hasTailGrad).toBe(true);

    // Multi-stop wing gradient should have >= 3 stops (cyan -> purple -> yellow)
    const wingGrad = res.gradients.find((g) => g.stops.length >= 3);
    expect(wingGrad).toBeDefined();

    // Sampling ramp swatches returns requested step count
    const ramp5 = sampleGradientSwatches({ ...res.gradients[0]!, rampSteps: 5 });
    expect(ramp5.length).toBe(5);
  });

  test("detects pure horizontal 2-stop gradient without fragmenting into flat swatches", () => {
    const w = 240;
    const h = 120;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const start = parseHex("#FF3366")!;
    const end = parseHex("#2244CC")!;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const t = x / (w - 1);
        const i = (y * w + x) * 4;
        rgba[i] = Math.round(start.r + (end.r - start.r) * t);
        rgba[i + 1] = Math.round(start.g + (end.g - start.g) * t);
        rgba[i + 2] = Math.round(start.b + (end.b - start.b) * t);
        rgba[i + 3] = 255;
      }
    }

    const res = extractPaletteAndGradients(rgba, w, h);
    expect(res.gradients.length).toBe(1);
    expect(res.gradients[0]!.kind).toBe("linear");
    expect(res.gradients[0]!.stops.length).toBe(2);
    expect(oklabDist(res.gradients[0]!.stops[0]!.lab, rgbToOklab(start.r, start.g, start.b))).toBeLessThan(0.05);
    expect(oklabDist(res.gradients[0]!.stops[1]!.lab, rgbToOklab(end.r, end.g, end.b))).toBeLessThan(0.05);
    // Should not litter flat swatches with mid-gradient slices
    expect(res.swatches.length).toBe(0);
  });

  test("tags solid opaque border canvas as background and excludes it from default export", () => {
    const w = 120;
    const h = 120;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const bg = parseHex("#FAF6F0")!;
    const fg = parseHex("#2A8C82")!;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = (y * w + x) * 4;
        const c = x >= 35 && x < 85 && y >= 35 && y < 85 ? fg : bg;
        rgba[i] = c.r;
        rgba[i + 1] = c.g;
        rgba[i + 2] = c.b;
        rgba[i + 3] = 255;
      }
    }
    const res = extractPaletteAndGradients(rgba, w, h);
    const bgSwatch = res.swatches.find((s) => s.hex === "#FAF6F0");
    expect(bgSwatch).toBeDefined();
    expect(bgSwatch!.role).toBe("background");
    expect(bgSwatch!.included).toBe(false);
    expect(res.swatches.find((s) => s.hex === "#2A8C82")?.included).toBe(true);
  });

  test("detects radial gradient accurately", () => {
    const w = 180;
    const h = 180;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const inner = parseHex("#FFEE66")!;
    const outer = parseHex("#331166")!;
    const cx = w / 2;
    const cy = h / 2;
    const maxR = Math.hypot(cx, cy);

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const t = Math.min(1, Math.hypot(x - cx, y - cy) / maxR);
        const i = (y * w + x) * 4;
        rgba[i] = Math.round(inner.r + (outer.r - inner.r) * t);
        rgba[i + 1] = Math.round(inner.g + (outer.g - inner.g) * t);
        rgba[i + 2] = Math.round(inner.b + (outer.b - inner.b) * t);
        rgba[i + 3] = 255;
      }
    }

    const res = extractPaletteAndGradients(rgba, w, h);
    expect(res.gradients.length).toBe(1);
    expect(res.gradients[0]!.kind).toBe("radial");
    expect(res.gradients[0]!.stops.length).toBeGreaterThanOrEqual(2);
  });
});

describe("WIP comparison engine", () => {
  test("reports ~100% match on identical artwork and flags drifted & missing colors on drifted WIP", () => {
    const ref = generateDemoCharacter(false);
    const extracted = extractPaletteAndGradients(ref.rgba, ref.width, ref.height);

    const identicalCmp = compareWipAgainstReference(
      ref.rgba,
      ref.width,
      ref.height,
      extracted.swatches,
      extracted.gradients,
    );
    expect(identicalCmp.matchRate).toBeGreaterThan(0.95);
    expect(identicalCmp.driftedColors.length).toBe(0);

    const driftedWip = generateDemoCharacter(true);
    const driftedCmp = compareWipAgainstReference(
      driftedWip.rgba,
      driftedWip.width,
      driftedWip.height,
      extracted.swatches,
      extracted.gradients,
    );

    // Must detect the drifted chestnut (#9E632A) and point back to reference chestnut (#B95D3A)
    const caughtChestnut = driftedCmp.driftedColors.find(
      (d) => d.foundHex === "#9E632A" && d.closestRefHex === DEMO_EXPECTED_HEX.chestnut,
    );
    expect(caughtChestnut).toBeDefined();

    // Must flag the omitted gold bell swatch as unused
    const goldSwatch = extracted.swatches.find((s) => s.hex === DEMO_EXPECTED_HEX.gold)!;
    expect(driftedCmp.usedSwatchIds.has(goldSwatch.id)).toBe(false);
    expect(rgbToHex(goldSwatch.rgb)).toBe(DEMO_EXPECTED_HEX.gold);
  });
});

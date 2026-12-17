import { describe, expect, test } from "bun:test";
import { formatChickenSmoothieBBCode, formatHexList, readAco, writeAcoV1 } from "../src/core/aco.ts";
import { compareWipAgainstReference, findClosestReferenceColor } from "../src/core/compare.ts";
import { DEMO_EXPECTED_HEX, generateDemoCharacter } from "../src/core/demo.ts";
import { extractPaletteAndGradients, sampleGradientSwatches } from "../src/core/extract.ts";
import {
  contrastInk,
  lerpRgbInOklab,
  lerpRgbInSrgb,
  oklabDist,
  oklabToRgb,
  parseHex,
  rgbToHex,
  rgbToOklab,
  type RGB,
} from "../src/core/oklab.ts";
import { computeLoupePosition } from "../src/ui/canvasView.ts";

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

function fillSolidRect(
  rgba: Uint8ClampedArray,
  w: number,
  x0: number,
  y0: number,
  rw: number,
  rh: number,
  c: RGB,
): void {
  for (let y = y0; y < y0 + rh; y++) {
    for (let x = x0; x < x0 + rw; x++) {
      const i = (y * w + x) * 4;
      rgba[i] = c.r;
      rgba[i + 1] = c.g;
      rgba[i + 2] = c.b;
      rgba[i + 3] = 255;
    }
  }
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

describe("ChickenPaint .aco v1 binary compatibility & text exports", () => {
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

    const ourDecoded = readAco(bytes);
    expect(ourDecoded).toEqual(palette);
  });

  test("readAco parses version 2 .aco files with swatch names", () => {
    const buf = new ArrayBuffer(4 + 10 + 4 + 5 * 2);
    const v = new DataView(buf);
    v.setUint16(0, 2, false);
    v.setUint16(2, 1, false);
    v.setUint16(4, 0, false); // RGB
    v.setUint16(6, 0x12 * 257, false);
    v.setUint16(8, 0x34 * 257, false);
    v.setUint16(10, 0x56 * 257, false);
    v.setUint16(12, 0, false);
    v.setUint32(14, 5, false);
    expect(readAco(buf)).toEqual([{ r: 0x12, g: 0x34, b: 0x56 }]);
  });

  test("formatHexList supports both #RRGGBB and bare RRGGBB", () => {
    const colors: RGB[] = [
      { r: 255, g: 102, b: 153 },
      { r: 42, g: 140, b: 130 },
    ];
    expect(formatHexList(colors, true)).toBe("#FF6699\n#2A8C82");
    expect(formatHexList(colors, false)).toBe("FF6699\n2A8C82");
  });

  test("BBCode formatter emits Chicken Smoothie color tags with labels", () => {
    const bb = formatChickenSmoothieBBCode([{ rgb: { r: 255, g: 102, b: 153 }, label: "Fur" }]);
    expect(bb).toContain("[color=#FF6699]██[/color] #FF6699 (Fur)");
  });
});

describe("Palette & gradient extraction engine", () => {
  test("extracts exact flat hexes and detects 2-stop, 3-stop, and radial blush gradients on demo character", () => {
    const demo = generateDemoCharacter(false);
    const res = extractPaletteAndGradients(demo.rgba, demo.width, demo.height);

    const swatchHexes = res.swatches.map((s) => s.hex);

    expect(swatchHexes).toContain(DEMO_EXPECTED_HEX.body);
    expect(swatchHexes).toContain(DEMO_EXPECTED_HEX.chestnut);
    expect(swatchHexes).toContain(DEMO_EXPECTED_HEX.teal);
    expect(swatchHexes).toContain(DEMO_EXPECTED_HEX.gold);
    expect(swatchHexes).toContain(DEMO_EXPECTED_HEX.line);

    // Demo character uses a transparent canvas so backdrops show behind it
    expect(demo.rgba[3]).toBe(0);
    expect(res.swatches.every((s) => s.role !== "background")).toBe(true);

    // Must detect tail 2-stop, wing 3-stop, and radial blush
    expect(res.gradients.length).toBeGreaterThanOrEqual(3);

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

    const wingGrad = res.gradients.find((g) => g.stops.length >= 3);
    expect(wingGrad).toBeDefined();

    const radialBlush = res.gradients.find((g) => g.kind === "radial");
    expect(radialBlush).toBeDefined();

    const ramp5 = sampleGradientSwatches({ ...res.gradients[0]!, rampSteps: 5 });
    expect(ramp5.length).toBe(5);
  });

  test("detects sRGB vs OKLab gradient interpolation space accurately for ramp swatch sampling", () => {
    // sRGB-interpolated red -> cyan passes through neutral gray (#808080), while OKLab stays saturated purple-slate
    const w = 220;
    const h = 100;
    const start = parseHex("#FF2020")!;
    const end = parseHex("#10E0E0")!;

    const srgbBuf = new Uint8ClampedArray(w * h * 4);
    const oklabBuf = new Uint8ClampedArray(w * h * 4);
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const t = x / (w - 1);
        const i = (y * w + x) * 4;
        const cs = lerpRgbInSrgb(start, end, t);
        srgbBuf[i] = cs.r;
        srgbBuf[i + 1] = cs.g;
        srgbBuf[i + 2] = cs.b;
        srgbBuf[i + 3] = 255;

        const co = lerpRgbInOklab(start, end, t);
        oklabBuf[i] = co.r;
        oklabBuf[i + 1] = co.g;
        oklabBuf[i + 2] = co.b;
        oklabBuf[i + 3] = 255;
      }
    }

    const resSrgb = extractPaletteAndGradients(srgbBuf, w, h);
    expect(resSrgb.gradients.length).toBe(1);
    expect(resSrgb.gradients[0]!.interpSpace).toBe("srgb");
    const srgbMid = sampleGradientSwatches({ ...resSrgb.gradients[0]!, rampSteps: 3 })[1]!;
    const expectedSrgbMid = lerpRgbInSrgb(start, end, 0.5);
    expect(
      oklabDist(rgbToOklab(srgbMid.r, srgbMid.g, srgbMid.b), rgbToOklab(expectedSrgbMid.r, expectedSrgbMid.g, expectedSrgbMid.b)),
    ).toBeLessThan(0.035);

    const resOklab = extractPaletteAndGradients(oklabBuf, w, h);
    expect(resOklab.gradients.length).toBe(1);
    expect(resOklab.gradients[0]!.interpSpace).toBe("oklab");
  });

  test("does NOT merge a linear gradient and a radial gradient that share the same start/end colors", () => {
    const w = 340;
    const h = 160;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const a = parseHex("#FFCC33")!;
    const b = parseHex("#2B1A66")!;
    const sep = parseHex("#111111")!;
    fillSolidRect(rgba, w, 0, 0, w, h, sep);

    // Left half: linear horizontal gradient a -> b
    for (let y = 10; y < 150; y++) {
      for (let x = 10; x < 155; x++) {
        const t = (x - 10) / 144;
        const c = lerpRgbInSrgb(a, b, t);
        const i = (y * w + x) * 4;
        rgba[i] = c.r;
        rgba[i + 1] = c.g;
        rgba[i + 2] = c.b;
        rgba[i + 3] = 255;
      }
    }

    // Right half: radial gradient a (center) -> b (rim)
    const rcx = 255;
    const rcy = 80;
    const maxR = 68;
    for (let y = 12; y < 148; y++) {
      for (let x = 187; x < 323; x++) {
        const d = Math.hypot(x - rcx, y - rcy);
        if (d > maxR) continue;
        const c = lerpRgbInSrgb(a, b, d / maxR);
        const i = (y * w + x) * 4;
        rgba[i] = c.r;
        rgba[i + 1] = c.g;
        rgba[i + 2] = c.b;
        rgba[i + 3] = 255;
      }
    }

    const res = extractPaletteAndGradients(rgba, w, h);
    const kinds = res.gradients.map((g) => g.kind);
    expect(kinds).toContain("linear");
    expect(kinds).toContain("radial");
  });

  test("preserves small critical character details (~100px eye accent) on a large 768x768 opaque reference sheet", () => {
    const w = 768;
    const h = 768;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const bg = parseHex("#FAF6F0")!;
    const fur = parseHex("#C89D7C")!;
    const eyeJewel = parseHex("#00E5FF")!; // tiny 10x10 = 100px accent (0.017% of 589k opaque px!)

    fillSolidRect(rgba, w, 0, 0, w, h, bg);
    fillSolidRect(rgba, w, 160, 160, 448, 448, fur);
    fillSolidRect(rgba, w, 370, 320, 10, 10, eyeJewel);

    const res = extractPaletteAndGradients(rgba, w, h);
    const hexes = res.swatches.map((s) => s.hex);
    expect(hexes).toContain("#00E5FF");
    expect(hexes).toContain("#C89D7C");
  });

  test("resists mild lossy JPEG-like +/-4 LSB noise without fragmenting a flat fill into extra swatches", () => {
    const w = 180;
    const h = 180;
    const rgba = new Uint8ClampedArray(w * h * 4);
    const base = parseHex("#B95D3A")!;
    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        // Deterministic pseudo-ringing +/-3 LSB around base fill
        const delta = (((x * 7 + y * 13) % 7) - 3);
        const i = (y * w + x) * 4;
        rgba[i] = base.r + delta;
        rgba[i + 1] = base.g - delta;
        rgba[i + 2] = base.b + (delta >> 1);
        rgba[i + 3] = 255;
      }
    }
    const res = extractPaletteAndGradients(rgba, w, h);
    expect(res.gradients.length).toBe(0);
    expect(res.swatches.length).toBe(1);
    expect(oklabDist(res.swatches[0]!.lab, rgbToOklab(base.r, base.g, base.b))).toBeLessThan(0.015);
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

    const caughtChestnut = driftedCmp.driftedColors.find(
      (d) => d.foundHex === "#9E632A" && d.closestRefHex === DEMO_EXPECTED_HEX.chestnut,
    );
    expect(caughtChestnut).toBeDefined();

    const goldSwatch = extracted.swatches.find((s) => s.hex === DEMO_EXPECTED_HEX.gold)!;
    expect(driftedCmp.usedSwatchIds.has(goldSwatch.id)).toBe(false);
    expect(rgbToHex(goldSwatch.rgb)).toBe(DEMO_EXPECTED_HEX.gold);
  });

  test("strictly ignores excluded (included=false) and background swatches during WIP matching & closest-ref", () => {
    const w = 100;
    const h = 100;
    const activeTeal = parseHex("#2A8C82")!;
    const excludedBg = parseHex("#FAF6F0")!;
    const excludedPurple = parseHex("#7C3AED")!;

    const swatches = [
      {
        id: "s-active",
        rgb: activeTeal,
        hex: "#2A8C82",
        lab: rgbToOklab(activeTeal.r, activeTeal.g, activeTeal.b),
        pixelCount: 5000,
        coverage: 0.5,
        role: "fill" as const,
        included: true,
      },
      {
        id: "s-bg",
        rgb: excludedBg,
        hex: "#FAF6F0",
        lab: rgbToOklab(excludedBg.r, excludedBg.g, excludedBg.b),
        pixelCount: 5000,
        coverage: 0.5,
        role: "background" as const,
        included: false,
      },
      {
        id: "s-excluded",
        rgb: excludedPurple,
        hex: "#7C3AED",
        lab: rgbToOklab(excludedPurple.r, excludedPurple.g, excludedPurple.b),
        pixelCount: 2000,
        coverage: 0.2,
        role: "fill" as const,
        included: false,
      },
    ];

    // WIP contains 50% active teal and 50% excluded purple (must be flagged as drifted toward #2A8C82, NOT matched!)
    const wip = new Uint8ClampedArray(w * h * 4);
    fillSolidRect(wip, w, 0, 0, 50, 100, activeTeal);
    fillSolidRect(wip, w, 50, 0, 50, 100, excludedPurple);

    const cmp = compareWipAgainstReference(wip, w, h, swatches, [], { ignoreCanvasBg: false });
    expect(cmp.matchRate).toBeCloseTo(0.5, 1);
    expect(cmp.usedSwatchIds.has("s-active")).toBe(true);
    expect(cmp.usedSwatchIds.has("s-excluded")).toBe(false);
    expect(cmp.usedSwatchIds.has("s-bg")).toBe(false);

    const drift = cmp.driftedColors.find((d) => d.foundHex === "#7C3AED");
    expect(drift).toBeDefined();
    // Closest reference MUST be active #2A8C82, NEVER the excluded #7C3AED or #FAF6F0!
    expect(drift!.closestRefHex).toBe("#2A8C82");
  });

  test("ROI crop isolates character from Oekaki UI chrome and ignoreCanvasBg skips blank canvas borders", () => {
    const w = 200;
    const h = 200;
    const uiToolbar = parseHex("#22252A")!;
    const whiteCanvas = parseHex("#FFFFFF")!;
    const fur = parseHex("#B95D3A")!;
    const driftedFur = parseHex("#9E632A")!;

    const swatches = [
      {
        id: "s-fur",
        rgb: fur,
        hex: "#B95D3A",
        lab: rgbToOklab(fur.r, fur.g, fur.b),
        pixelCount: 4000,
        coverage: 1,
        role: "fill" as const,
        included: true,
      },
    ];

    // Simulated Oekaki screenshot: dark UI chrome around edges, white canvas inside (40..160), character inside (70..130)
    const shot = new Uint8ClampedArray(w * h * 4);
    fillSolidRect(shot, w, 0, 0, w, h, uiToolbar);
    fillSolidRect(shot, w, 40, 40, 120, 120, whiteCanvas);
    fillSolidRect(shot, w, 70, 70, 40, 60, fur);
    fillSolidRect(shot, w, 110, 70, 20, 60, driftedFur);

    // Without ROI or bg ignore: toolbar + white canvas ruin matchRate (< 10%)
    const uncropped = compareWipAgainstReference(shot, w, h, swatches, [], { ignoreCanvasBg: false });
    expect(uncropped.matchRate).toBeLessThan(0.15);

    // With ROI boxing the canvas (40..160) + ignoreCanvasBg: white canvas ignored, 2/3 fur exact + 1/3 drifted!
    const cropped = compareWipAgainstReference(shot, w, h, swatches, [], {
      roi: { x: 40, y: 40, width: 120, height: 120 },
      ignoreCanvasBg: true,
    });
    expect(cropped.ignoredBgPixels).toBeGreaterThan(10000);
    expect(cropped.matchRate).toBeGreaterThan(0.6);
    expect(cropped.matchRate).toBeLessThan(0.75);
    // Pixels outside ROI must stay -1 in driftMap
    expect(cropped.driftMap[5 * w + 5]).toBe(-1);
    // Toolbar color must NOT appear in driftedColors; driftedFur MUST appear
    expect(cropped.driftedColors.some((d) => d.foundHex === "#22252A")).toBe(false);
    expect(cropped.driftedColors.some((d) => d.foundHex === "#9E632A" && d.closestRefHex === "#B95D3A")).toBe(true);
  });

  test("findClosestReferenceColor matches active gradients as well as active swatches, ignoring excluded items", () => {
    const ref = generateDemoCharacter(false);
    const extracted = extractPaletteAndGradients(ref.rgba, ref.width, ref.height);

    // Midpoint of tail gradient (#FF8A65 -> #6A2C70) is warm magenta-mauve (~#B45B6A)
    const midTail = lerpRgbInSrgb(parseHex("#FF8A65")!, parseHex("#6A2C70")!, 0.5);
    const match = findClosestReferenceColor(midTail, extracted.swatches, extracted.gradients);
    expect(match).not.toBeNull();
    expect(match!.source).toBe("gradient");
    expect(match!.deltaE).toBeLessThan(0.06);

    // Excluding all swatches except one must never return excluded swatches
    const onlyGold = extracted.swatches.map((s) => ({ ...s, included: s.hex === DEMO_EXPECTED_HEX.gold }));
    const goldOnlyMatch = findClosestReferenceColor(parseHex("#2A8C82")!, onlyGold, []);
    expect(goldOnlyMatch?.hex).toBe(DEMO_EXPECTED_HEX.gold);
  });
});

describe("CanvasInspector loupe coordinate mapping", () => {
  test("accounts for container scrollLeft and scrollTop when zoomed and scrolled", () => {
    const unscrolled = computeLoupePosition(200, 300, 50, 100, 400, 0, 0, false);
    const scrolled = computeLoupePosition(200, 300, 50, 100, 400, 180, 240, false);

    expect(scrolled.left - unscrolled.left).toBe(180);
    expect(scrolled.top - unscrolled.top).toBe(240);

    // Touch mode offsets higher above finger than mouse mode
    const touchPos = computeLoupePosition(200, 320, 50, 100, 400, 0, 0, true);
    const mousePos = computeLoupePosition(200, 320, 50, 100, 400, 0, 0, false);
    expect(touchPos.top).toBeLessThan(mousePos.top);
  });
});

import {
  buildGradientSegments,
  distSqToGradientSegments,
  type DetectedGradient,
  type ExtractedSwatch,
} from "./extract.ts";
import {
  intToRgb,
  oklabDistSq,
  rgbToHex,
  rgbToInt,
  rgbToOklab,
  writeRgbToOklab,
  type OKLab,
  type RGB,
} from "./oklab.ts";

export interface DriftedColor {
  foundRgb: RGB;
  foundHex: string;
  closestRefRgb: RGB;
  closestRefHex: string;
  deltaE: number; // OKLab Euclidean distance
  pixelCount: number;
  coverage: number;
}

export interface ComparisonResult {
  width: number;
  height: number;
  opaquePixels: number;
  matchedPixels: number;
  matchRate: number; // 0..1
  /** Per-pixel OKLab distance to nearest reference swatch/gradient (-1 for transparent). */
  driftMap: Float32Array;
  /** IDs of reference swatches observed in the WIP image. */
  usedSwatchIds: Set<string>;
  /** Top off-palette / drifted flat color clusters in the WIP. */
  driftedColors: DriftedColor[];
}

/**
 * Compare a WIP canvas / screenshot against the active reference swatches & gradients.
 * Flags off-palette colors and measures exact perceptual drift in OKLab.
 */
export function compareWipAgainstReference(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  swatches: readonly ExtractedSwatch[],
  gradients: readonly DetectedGradient[],
  matchTolerance = 0.032,
): ComparisonResult {
  const total = width * height;
  const driftMap = new Float32Array(total);
  driftMap.fill(-1);

  const activeSwatches = swatches.filter((s) => s.role !== "background" || s.included);
  const activeGradients = gradients.filter((g) => g.included);

  if (activeSwatches.length === 0 && activeGradients.length === 0) {
    return {
      width,
      height,
      opaquePixels: 0,
      matchedPixels: 0,
      matchRate: 0,
      driftMap,
      usedSwatchIds: new Set(),
      driftedColors: [],
    };
  }

  const tolSq = matchTolerance * matchTolerance;
  const gradSegs = activeGradients.map((g) => buildGradientSegments(g.stops));
  const labBuf = new Float32Array(total * 3);
  const opaque = new Uint8Array(total);
  const usedSwatchCounts = new Int32Array(swatches.length);

  for (let i = 0; i < total; i++) {
    const p4 = i * 4;
    if (rgba[p4 + 3]! >= 128) {
      opaque[i] = 1;
      writeRgbToOklab(rgba[p4]!, rgba[p4 + 1]!, rgba[p4 + 2]!, labBuf, i * 3);
    }
  }

  let opaquePixels = 0;
  let matchedPixels = 0;

  // Track off-palette non-edge RGB frequencies (ignoring 1px anti-aliasing lineart fringes)
  const driftCounts = new Map<number, number>();
  const EDGE_STEP_SQ = 0.05 * 0.05;

  for (let i = 0; i < total; i++) {
    if (!opaque[i]) continue;
    opaquePixels++;

    const o = i * 3;
    const L = labBuf[o]!;
    const a = labBuf[o + 1]!;
    const bb = labBuf[o + 2]!;

    let bestDistSq = Infinity;
    let bestSwatchIdx = -1;

    for (let si = 0; si < swatches.length; si++) {
      const sl = swatches[si]!.lab;
      const dL = L - sl.L;
      const da = a - sl.a;
      const db = bb - sl.b;
      const d2 = dL * dL + da * da + db * db;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestSwatchIdx = si;
      }
    }

    for (let gi = 0; gi < gradSegs.length; gi++) {
      const d2 = distSqToGradientSegments(L, a, bb, gradSegs[gi]!);
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestSwatchIdx = -1;
      }
    }

    driftMap[i] = Math.sqrt(bestDistSq);

    if (bestDistSq <= tolSq) {
      matchedPixels++;
      if (bestSwatchIdx !== -1) {
        usedSwatchCounts[bestSwatchIdx]!++;
      }
    } else {
      // Skip 1px sharp-transition anti-aliasing fringes from off-palette drift list
      const x = i % width;
      const y = (i - x) / width;
      let isSharpEdge = false;
      const neighbors = [
        x > 0 ? i - 1 : -1,
        x + 1 < width ? i + 1 : -1,
        y > 0 ? i - width : -1,
        y + 1 < height ? i + width : -1,
      ];
      for (const ni of neighbors) {
        if (ni < 0 || !opaque[ni]) continue;
        const no = ni * 3;
        const d2 = (labBuf[no]! - L) ** 2 + (labBuf[no + 1]! - a) ** 2 + (labBuf[no + 2]! - bb) ** 2;
        if (d2 > EDGE_STEP_SQ) {
          isSharpEdge = true;
          break;
        }
      }
      if (!isSharpEdge) {
        const p4 = i * 4;
        const cInt = rgbToInt(rgba[p4]!, rgba[p4 + 1]!, rgba[p4 + 2]!);
        driftCounts.set(cInt, (driftCounts.get(cInt) ?? 0) + 1);
      }
    }
  }

  const usedSwatchIds = new Set<string>();
  const minUsePixels = Math.max(8, Math.floor(opaquePixels * 0.0005));
  for (let si = 0; si < swatches.length; si++) {
    if (usedSwatchCounts[si]! >= minUsePixels) {
      usedSwatchIds.add(swatches[si]!.id);
    }
  }

  // Cluster drifted off-palette colors so artists see concrete "Found #X -> Expected #Y" items
  const driftEntries = Array.from(driftCounts.entries()).sort((a, b) => b[1] - a[1]);
  const driftClusters: Array<{ modeInt: number; lab: OKLab; count: number }> = [];
  const mergeSq = 0.025 * 0.025;

  for (const [cInt, count] of driftEntries) {
    if (count < 4 && driftClusters.length > 30) break;
    const rgb = intToRgb(cInt);
    const lab = rgbToOklab(rgb.r, rgb.g, rgb.b);
    const existing = driftClusters.find((cl) => oklabDistSq(lab, cl.lab) < mergeSq);
    if (existing) {
      existing.count += count;
    } else if (driftClusters.length < 40) {
      driftClusters.push({ modeInt: cInt, lab, count });
    }
  }

  driftClusters.sort((a, b) => b.count - a.count);
  const minDriftPixels = Math.max(16, Math.floor(opaquePixels * 0.0015));

  const driftedColors: DriftedColor[] = [];
  for (const cl of driftClusters) {
    if (cl.count < minDriftPixels) break;
    if (driftedColors.length >= 12) break;

    const foundRgb = intToRgb(cl.modeInt);
    // Find closest reference swatch or gradient stop
    let closestRefRgb: RGB = swatches[0]?.rgb ?? { r: 0, g: 0, b: 0 };
    let bestDistSq = Infinity;

    for (const sw of swatches) {
      const d2 = oklabDistSq(cl.lab, sw.lab);
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        closestRefRgb = sw.rgb;
      }
    }
    for (const gr of activeGradients) {
      for (const st of gr.stops) {
        const d2 = oklabDistSq(cl.lab, st.lab);
        if (d2 < bestDistSq) {
          bestDistSq = d2;
          closestRefRgb = st.rgb;
        }
      }
    }

    driftedColors.push({
      foundRgb,
      foundHex: rgbToHex(foundRgb),
      closestRefRgb,
      closestRefHex: rgbToHex(closestRefRgb),
      deltaE: Math.sqrt(bestDistSq),
      pixelCount: cl.count,
      coverage: opaquePixels > 0 ? cl.count / opaquePixels : 0,
    });
  }

  return {
    width,
    height,
    opaquePixels,
    matchedPixels,
    matchRate: opaquePixels > 0 ? matchedPixels / opaquePixels : 0,
    driftMap,
    usedSwatchIds,
    driftedColors,
  };
}

import {
  buildGradientSegments,
  distSqToGradientSegments,
  sampleGradientSwatches,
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

export interface CompareRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CompareOptions {
  /** OKLab distance tolerance for on-palette pixels (default 0.032). */
  matchTolerance?: number;
  /** Optional crop region (in image pixel coordinates) to evaluate, ignoring UI chrome outside it. */
  roi?: CompareRegion | null;
  /** Ignore dominant solid border/canvas color(s) inside the ROI if not in active swatches (default false). */
  ignoreCanvasBg?: boolean;
}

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
  ignoredBgPixels: number;
  matchedPixels: number;
  matchRate: number; // 0..1
  /** Per-pixel OKLab distance to nearest active reference swatch/gradient (-1 for transparent/out-of-ROI/ignored bg). */
  driftMap: Float32Array;
  /** IDs of active reference swatches observed in the WIP image. */
  usedSwatchIds: Set<string>;
  /** Top off-palette / drifted flat color clusters in the WIP. */
  driftedColors: DriftedColor[];
}

export interface ClosestReferenceMatch {
  rgb: RGB;
  hex: string;
  deltaE: number;
  source: "swatch" | "gradient";
}

/**
 * Find the closest active (included) reference swatch or gradient stop/ramp color to `rgb`.
 */
export function findClosestReferenceColor(
  rgb: RGB,
  swatches: readonly ExtractedSwatch[],
  gradients: readonly DetectedGradient[],
): ClosestReferenceMatch | null {
  const lab = rgbToOklab(rgb.r, rgb.g, rgb.b);
  let bestRgb: RGB | null = null;
  let bestDistSq = Infinity;
  let bestSource: "swatch" | "gradient" = "swatch";

  for (const sw of swatches) {
    if (!sw.included) continue;
    const d2 = oklabDistSq(lab, sw.lab);
    if (d2 < bestDistSq) {
      bestDistSq = d2;
      bestRgb = sw.rgb;
      bestSource = "swatch";
    }
  }

  for (const gr of gradients) {
    if (!gr.included) continue;
    // Check both stops and sampled ramp colors so gradient regions map accurately
    const candidates = gr.rampSteps > 0 ? sampleGradientSwatches(gr) : gr.stops.map((s) => s.rgb);
    for (const c of candidates) {
      const cLab = rgbToOklab(c.r, c.g, c.b);
      const d2 = oklabDistSq(lab, cLab);
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestRgb = c;
        bestSource = "gradient";
      }
    }
  }

  if (!bestRgb) return null;
  return {
    rgb: bestRgb,
    hex: rgbToHex(bestRgb),
    deltaE: Math.sqrt(bestDistSq),
    source: bestSource,
  };
}

/**
 * Detect dominant solid canvas/backdrop color(s) along the ROI border that are NOT in active swatches,
 * so uncropped white-canvas or neutral-gray Oekaki screenshots don't skew drift metrics.
 */
function detectBorderBgColors(
  rgba: Uint8ClampedArray,
  width: number,
  x0: number,
  y0: number,
  x1: number,
  y1: number,
  activeSwatches: readonly ExtractedSwatch[],
  gradSegs: readonly ReturnType<typeof buildGradientSegments>[],
  tolSq: number,
): OKLab[] {
  const borderCounts = new Map<number, number>();
  let borderTotal = 0;

  const sample = (x: number, y: number) => {
    const p4 = (y * width + x) * 4;
    if (rgba[p4 + 3]! < 128) return;
    borderTotal++;
    const cInt = rgbToInt(rgba[p4]!, rgba[p4 + 1]!, rgba[p4 + 2]!);
    borderCounts.set(cInt, (borderCounts.get(cInt) ?? 0) + 1);
  };

  for (let x = x0; x < x1; x++) {
    sample(x, y0);
    if (y1 - 1 > y0) sample(x, y1 - 1);
  }
  for (let y = y0 + 1; y < y1 - 1; y++) {
    sample(x0, y);
    if (x1 - 1 > x0) sample(x1 - 1, y);
  }

  if (borderTotal < 16) return [];

  const entries = Array.from(borderCounts.entries()).sort((a, b) => b[1] - a[1]);
  const bgLabs: OKLab[] = [];

  for (const [cInt, count] of entries.slice(0, 4)) {
    // Must cover at least 18% of the ROI perimeter (handles uniform canvas or 2-color checkerboard)
    if (count / borderTotal < 0.18) break;
    const rgb = intToRgb(cInt);
    const lab = rgbToOklab(rgb.r, rgb.g, rgb.b);

    // Never ignore a color that actually belongs to the active character palette or gradients
    let inPalette = false;
    for (const sw of activeSwatches) {
      if (oklabDistSq(lab, sw.lab) <= tolSq) {
        inPalette = true;
        break;
      }
    }
    if (!inPalette) {
      for (const segs of gradSegs) {
        if (distSqToGradientSegments(lab.L, lab.a, lab.b, segs) <= tolSq) {
          inPalette = true;
          break;
        }
      }
    }
    if (!inPalette) {
      bgLabs.push(lab);
    }
  }

  return bgLabs;
}

/**
 * Compare a WIP canvas / screenshot against active (`included === true`) reference swatches & gradients.
 * Flags off-palette colors and measures exact perceptual drift in OKLab.
 */
export function compareWipAgainstReference(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  swatches: readonly ExtractedSwatch[],
  gradients: readonly DetectedGradient[],
  options: CompareOptions = {},
): ComparisonResult {
  const matchTolerance = options.matchTolerance ?? 0.032;
  const total = width * height;
  const driftMap = new Float32Array(total);
  driftMap.fill(-1);

  const activeSwatches = swatches.filter((s) => s.included);
  const activeGradients = gradients.filter((g) => g.included);

  if (activeSwatches.length === 0 && activeGradients.length === 0) {
    return {
      width,
      height,
      opaquePixels: 0,
      ignoredBgPixels: 0,
      matchedPixels: 0,
      matchRate: 0,
      driftMap,
      usedSwatchIds: new Set(),
      driftedColors: [],
    };
  }

  // Clamp ROI to valid image bounds
  const roi = options.roi;
  const x0 = roi ? Math.max(0, Math.min(width, Math.floor(roi.x))) : 0;
  const y0 = roi ? Math.max(0, Math.min(height, Math.floor(roi.y))) : 0;
  const x1 = roi ? Math.max(x0, Math.min(width, Math.ceil(roi.x + roi.width))) : width;
  const y1 = roi ? Math.max(y0, Math.min(height, Math.ceil(roi.y + roi.height))) : height;

  const tolSq = matchTolerance * matchTolerance;
  const gradSegs = activeGradients.map((g) => buildGradientSegments(g.stops));
  const ignoredBgLabs = options.ignoreCanvasBg
    ? detectBorderBgColors(rgba, width, x0, y0, x1, y1, activeSwatches, gradSegs, tolSq)
    : [];
  const BG_IGNORE_SQ = 0.022 * 0.022;

  const labBuf = new Float32Array(total * 3);
  const opaque = new Uint8Array(total);
  const usedSwatchCounts = new Int32Array(activeSwatches.length);

  for (let y = y0; y < y1; y++) {
    const row = y * width;
    for (let x = x0; x < x1; x++) {
      const i = row + x;
      const p4 = i * 4;
      if (rgba[p4 + 3]! >= 128) {
        opaque[i] = 1;
        writeRgbToOklab(rgba[p4]!, rgba[p4 + 1]!, rgba[p4 + 2]!, labBuf, i * 3);
      }
    }
  }

  let opaquePixels = 0;
  let ignoredBgPixels = 0;
  let matchedPixels = 0;

  // Track off-palette non-edge RGB frequencies (ignoring 1px anti-aliasing lineart fringes)
  const driftCounts = new Map<number, number>();
  const EDGE_STEP_SQ = 0.05 * 0.05;

  for (let y = y0; y < y1; y++) {
    const row = y * width;
    for (let x = x0; x < x1; x++) {
      const i = row + x;
      if (!opaque[i]) continue;

      const o = i * 3;
      const L = labBuf[o]!;
      const a = labBuf[o + 1]!;
      const bb = labBuf[o + 2]!;

      // Skip blank canvas / checkerboard background if requested
      if (ignoredBgLabs.length > 0) {
        let isBg = false;
        for (let bi = 0; bi < ignoredBgLabs.length; bi++) {
          const bg = ignoredBgLabs[bi]!;
          const dL = L - bg.L;
          const da = a - bg.a;
          const db = bb - bg.b;
          if (dL * dL + da * da + db * db <= BG_IGNORE_SQ) {
            isBg = true;
            break;
          }
        }
        if (isBg) {
          ignoredBgPixels++;
          continue;
        }
      }

      opaquePixels++;

      let bestDistSq = Infinity;
      let bestSwatchIdx = -1;

      for (let si = 0; si < activeSwatches.length; si++) {
        const sl = activeSwatches[si]!.lab;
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
        let isSharpEdge = false;
        if (x > x0 && opaque[i - 1]) {
          const no = (i - 1) * 3;
          if ((labBuf[no]! - L) ** 2 + (labBuf[no + 1]! - a) ** 2 + (labBuf[no + 2]! - bb) ** 2 > EDGE_STEP_SQ) {
            isSharpEdge = true;
          }
        }
        if (!isSharpEdge && x + 1 < x1 && opaque[i + 1]) {
          const no = (i + 1) * 3;
          if ((labBuf[no]! - L) ** 2 + (labBuf[no + 1]! - a) ** 2 + (labBuf[no + 2]! - bb) ** 2 > EDGE_STEP_SQ) {
            isSharpEdge = true;
          }
        }
        if (!isSharpEdge && y > y0 && opaque[i - width]) {
          const no = (i - width) * 3;
          if ((labBuf[no]! - L) ** 2 + (labBuf[no + 1]! - a) ** 2 + (labBuf[no + 2]! - bb) ** 2 > EDGE_STEP_SQ) {
            isSharpEdge = true;
          }
        }
        if (!isSharpEdge && y + 1 < y1 && opaque[i + width]) {
          const no = (i + width) * 3;
          if ((labBuf[no]! - L) ** 2 + (labBuf[no + 1]! - a) ** 2 + (labBuf[no + 2]! - bb) ** 2 > EDGE_STEP_SQ) {
            isSharpEdge = true;
          }
        }

        if (!isSharpEdge) {
          const p4 = i * 4;
          const cInt = rgbToInt(rgba[p4]!, rgba[p4 + 1]!, rgba[p4 + 2]!);
          driftCounts.set(cInt, (driftCounts.get(cInt) ?? 0) + 1);
        }
      }
    }
  }

  const usedSwatchIds = new Set<string>();
  const minUsePixels = Math.min(48, Math.max(8, Math.floor(opaquePixels * 0.0005)));
  for (let si = 0; si < activeSwatches.length; si++) {
    if (usedSwatchCounts[si]! >= minUsePixels) {
      usedSwatchIds.add(activeSwatches[si]!.id);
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
    // Find closest ACTIVE reference swatch or gradient stop
    let closestRefRgb: RGB = activeSwatches[0]?.rgb ?? activeGradients[0]?.stops[0]?.rgb ?? { r: 0, g: 0, b: 0 };
    let bestDistSq = Infinity;

    for (const sw of activeSwatches) {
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
    ignoredBgPixels,
    matchedPixels,
    matchRate: opaquePixels > 0 ? matchedPixels / opaquePixels : 0,
    driftMap,
    usedSwatchIds,
    driftedColors,
  };
}

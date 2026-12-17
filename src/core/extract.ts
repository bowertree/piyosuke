import {
  intToHex,
  intToRgb,
  lerpRgbInOklab,
  lerpRgbInSrgb,
  oklabDist,
  oklabDistSq,
  oklabToRgb,
  pointToSegmentOklab,
  rgbToHex,
  rgbToInt,
  rgbToOklab,
  writeRgbToOklab,
  type OKLab,
  type RGB,
} from "./oklab.ts";

export type SwatchRole = "fill" | "lineart" | "accent" | "background" | "custom";

export interface ExtractedSwatch {
  id: string;
  rgb: RGB;
  hex: string;
  lab: OKLab;
  pixelCount: number;
  coverage: number; // 0..1 fraction of opaque pixels
  role: SwatchRole;
  included: boolean; // whether exported into .aco
  label?: string;
}

export interface GradientStop {
  t: number; // 0..1
  rgb: RGB;
  hex: string;
  lab: OKLab;
}

export interface DetectedGradient {
  id: string;
  kind: "linear" | "radial";
  angleDeg: number; // CSS linear-gradient angle in degrees (for linear)
  stops: GradientStop[];
  interpSpace: "srgb" | "oklab";
  pixelCount: number;
  coverage: number;
  rampSteps: number; // 0 = stops only, else N evenly spaced ramp swatches for .aco
  included: boolean;
  label?: string;
}

export interface ExtractionOptions {
  /** OKLab distance for merging similar flat swatches (default 0.022). */
  mergeTolerance?: number;
  /** Maximum flat swatches to return (default 24). */
  maxSwatches?: number;
  /** Maximum gradients to return (default 8). */
  maxGradients?: number;
  /** Minimum OKLab color span to qualify as a gradient (default 0.07). */
  minGradientSpan?: number;
}

export interface ExtractionResult {
  width: number;
  height: number;
  opaquePixels: number;
  swatches: ExtractedSwatch[];
  gradients: DetectedGradient[];
  /**
   * Per-pixel ownership index matching width * height:
   * -1 = transparent / unassigned
   * 0 .. swatches.length-1 = swatch index
   * 10000 + g = gradient index g
   */
  pixelOwner: Int32Array;
}

export const GRADIENT_OWNER_OFFSET = 10000;

interface SmoothRegion {
  pixels: Int32Array;
  size: number;
}

/**
 * Sample N swatches along a multi-stop gradient (or return its exact stops if rampSteps <= 0).
 */
export function sampleGradientSwatches(g: DetectedGradient): RGB[] {
  const stops = g.stops;
  if (stops.length === 0) return [];
  if (g.rampSteps <= 0 || stops.length === 1) {
    return stops.map((s) => s.rgb);
  }
  const n = Math.max(2, g.rampSteps);
  const out: RGB[] = [];
  for (let i = 0; i < n; i++) {
    const t = i / (n - 1);
    out.push(sampleStopsAt(stops, t, g.interpSpace));
  }
  return out;
}

export function sampleStopsAt(
  stops: readonly GradientStop[],
  t: number,
  interpSpace: "srgb" | "oklab" = "oklab",
): RGB {
  if (stops.length === 0) return { r: 0, g: 0, b: 0 };
  if (t <= stops[0]!.t) return stops[0]!.rgb;
  const last = stops[stops.length - 1]!;
  if (t >= last.t) return last.rgb;

  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i]!;
    const b = stops[i + 1]!;
    if (t >= a.t && t <= b.t) {
      const span = b.t - a.t;
      const localT = span > 1e-6 ? (t - a.t) / span : 0;
      return interpSpace === "srgb" ? lerpRgbInSrgb(a.rgb, b.rgb, localT) : lerpRgbInOklab(a.rgb, b.rgb, localT);
    }
  }
  return last.rgb;
}

export interface GradientSegmentPair {
  a: OKLab;
  b: OKLab;
}

/**
 * Precompute OKLab polyline segments (direct OKLab chord + sRGB-midpoint 2-segment chord)
 * so per-pixel distance checks allocate nothing and skip repeated sRGB->OKLab conversions.
 */
export function buildGradientSegments(stops: readonly GradientStop[]): GradientSegmentPair[] {
  const segs: GradientSegmentPair[] = [];
  for (let i = 0; i < stops.length - 1; i++) {
    const a = stops[i]!;
    const b = stops[i + 1]!;
    const midRgb = lerpRgbInSrgb(a.rgb, b.rgb, 0.5);
    const midLab = rgbToOklab(midRgb.r, midRgb.g, midRgb.b);
    segs.push({ a: a.lab, b: b.lab });
    segs.push({ a: a.lab, b: midLab });
    segs.push({ a: midLab, b: b.lab });
  }
  return segs;
}

export function distSqToGradientSegments(
  pL: number,
  pa: number,
  pb: number,
  segs: readonly GradientSegmentPair[],
): number {
  let best = Infinity;
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i]!;
    const d2 = pointToSegmentOklab(pL, pa, pb, s.a, s.b).distSq;
    if (d2 < best) best = d2;
  }
  return best;
}

/**
 * Minimum squared OKLab distance from pixel (L,a,b) to a gradient polyline,
 * accounting for both OKLab and sRGB-interpolated chords (ChickenPaint / CSS gradients).
 */
export function distSqToGradient(pL: number, pa: number, pb: number, stops: readonly GradientStop[]): number {
  if (stops.length === 0) return Infinity;
  if (stops.length === 1) {
    const s = stops[0]!.lab;
    const dL = pL - s.L;
    const da = pa - s.a;
    const db = pb - s.b;
    return dL * dL + da * da + db * db;
  }
  return distSqToGradientSegments(pL, pa, pb, buildGradientSegments(stops));
}

/**
 * Spatial + perceptual (OKLab) palette and gradient extractor designed for
 * Oekaki / digital character art (lineart + flat fills + soft/multi-stop gradients).
 */
export function extractPaletteAndGradients(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  options: ExtractionOptions = {},
): ExtractionResult {
  const mergeTol = options.mergeTolerance ?? 0.022;
  const maxSwatches = options.maxSwatches ?? 24;
  const maxGradients = options.maxGradients ?? 8;
  const minGradientSpan = options.minGradientSpan ?? 0.07;

  const total = width * height;
  const opaque = new Uint8Array(total);
  const labBuf = new Float32Array(total * 3);
  const rgbInt = new Int32Array(total);

  let opaquePixels = 0;
  for (let i = 0; i < total; i++) {
    const p4 = i * 4;
    if (rgba[p4 + 3]! >= 128) {
      opaque[i] = 1;
      opaquePixels++;
      const r = rgba[p4]!;
      const g = rgba[p4 + 1]!;
      const b = rgba[p4 + 2]!;
      rgbInt[i] = rgbToInt(r, g, b);
      writeRgbToOklab(r, g, b, labBuf, i * 3);
    } else {
      rgbInt[i] = -1;
    }
  }

  const pixelOwner = new Int32Array(total);
  pixelOwner.fill(-1);

  if (opaquePixels === 0) {
    return { width, height, opaquePixels: 0, swatches: [], gradients: [], pixelOwner };
  }

  // 1. Identify sharp boundary / anti-aliasing edge pixels via OKLab neighbor step & curvature.
  const STEP_EDGE_SQ = 0.044 * 0.044;
  const AA_STEP_SQ = 0.022 * 0.022;
  const AA_LAP_SQ = 0.045 * 0.045;
  const edgeMask = new Uint8Array(total);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const idx = row + x;
      if (!opaque[idx]) {
        edgeMask[idx] = 1;
        continue;
      }
      const o = idx * 3;
      const L = labBuf[o]!;
      const a = labBuf[o + 1]!;
      const b = labBuf[o + 2]!;

      let maxStepSq = 0;
      let sumL = 0;
      let suma = 0;
      let sumb = 0;
      let nCount = 0;

      if (x > 0 && opaque[idx - 1]) {
        const no = (idx - 1) * 3;
        const dL = labBuf[no]! - L;
        const da = labBuf[no + 1]! - a;
        const db = labBuf[no + 2]! - b;
        const d2 = dL * dL + da * da + db * db;
        if (d2 > maxStepSq) maxStepSq = d2;
        sumL += dL;
        suma += da;
        sumb += db;
        nCount++;
      }
      if (x + 1 < width && opaque[idx + 1]) {
        const no = (idx + 1) * 3;
        const dL = labBuf[no]! - L;
        const da = labBuf[no + 1]! - a;
        const db = labBuf[no + 2]! - b;
        const d2 = dL * dL + da * da + db * db;
        if (d2 > maxStepSq) maxStepSq = d2;
        sumL += dL;
        suma += da;
        sumb += db;
        nCount++;
      }
      if (y > 0 && opaque[idx - width]) {
        const no = (idx - width) * 3;
        const dL = labBuf[no]! - L;
        const da = labBuf[no + 1]! - a;
        const db = labBuf[no + 2]! - b;
        const d2 = dL * dL + da * da + db * db;
        if (d2 > maxStepSq) maxStepSq = d2;
        sumL += dL;
        suma += da;
        sumb += db;
        nCount++;
      }
      if (y + 1 < height && opaque[idx + width]) {
        const no = (idx + width) * 3;
        const dL = labBuf[no]! - L;
        const da = labBuf[no + 1]! - a;
        const db = labBuf[no + 2]! - b;
        const d2 = dL * dL + da * da + db * db;
        if (d2 > maxStepSq) maxStepSq = d2;
        sumL += dL;
        suma += da;
        sumb += db;
        nCount++;
      }

      if (maxStepSq > STEP_EDGE_SQ) {
        edgeMask[idx] = 1;
      } else if (nCount >= 3 && maxStepSq > AA_STEP_SQ) {
        const inv = 1 / nCount;
        const lapL = sumL * inv;
        const lapa = suma * inv;
        const lapb = sumb * inv;
        if (lapL * lapL + lapa * lapa + lapb * lapb > AA_LAP_SQ) {
          edgeMask[idx] = 1;
        }
      }
    }
  }

  // 2. Flood-fill smooth non-edge connected components (4-connected).
  const FLOOD_STEP_SQ = 0.032 * 0.032;
  const visited = new Uint8Array(total);
  const queue = new Int32Array(total);
  const regions: SmoothRegion[] = [];

  for (let start = 0; start < total; start++) {
    if (visited[start] || edgeMask[start] || !opaque[start]) continue;

    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = 1;

    while (head < tail) {
      const cur = queue[head++]!;
      const cx = cur % width;
      const cy = (cur - cx) / width;
      const co = cur * 3;
      const cL = labBuf[co]!;
      const ca = labBuf[co + 1]!;
      const cb = labBuf[co + 2]!;

      const tryNeighbor = (nIdx: number) => {
        if (visited[nIdx] || edgeMask[nIdx] || !opaque[nIdx]) return;
        const no = nIdx * 3;
        const dL = labBuf[no]! - cL;
        const da = labBuf[no + 1]! - ca;
        const db = labBuf[no + 2]! - cb;
        if (dL * dL + da * da + db * db <= FLOOD_STEP_SQ) {
          visited[nIdx] = 1;
          queue[tail++] = nIdx;
        }
      };

      if (cx > 0) tryNeighbor(cur - 1);
      if (cx + 1 < width) tryNeighbor(cur + 1);
      if (cy > 0) tryNeighbor(cur - width);
      if (cy + 1 < height) tryNeighbor(cur + width);
    }

    if (tail >= 16) {
      regions.push({ pixels: queue.slice(0, tail), size: tail });
    }
  }

  // 3. Classify each smooth connected region as either Flat or Gradient.
  const flatColorCounts = new Map<number, number>();
  const flatColorPixels = new Map<number, number[]>();
  const rawGradients: Array<{
    kind: "linear" | "radial";
    angleDeg: number;
    stops: GradientStop[];
    interpSpace: "srgb" | "oklab";
    pixels: Int32Array;
  }> = [];

  // Reusable stamped scratch buffers for splitFlatAndVarying (avoids per-region full-frame allocations)
  const splitScratch: SplitScratch = {
    inRegion: new Int32Array(total),
    varyingMask: new Int32Array(total),
    visited: new Int32Array(total),
    stamp: 0,
  };

  const minGradientPixels = Math.max(80, Math.floor(opaquePixels * 0.0025));

  const addFlatPixels = (pix: Int32Array | number[]) => {
    for (let i = 0; i < pix.length; i++) {
      const idx = pix[i]!;
      const c = rgbInt[idx]!;
      flatColorCounts.set(c, (flatColorCounts.get(c) ?? 0) + 1);
      let arr = flatColorPixels.get(c);
      if (!arr) {
        arr = [];
        flatColorPixels.set(c, arr);
      }
      arr.push(idx);
    }
  };

  for (const region of regions) {
    // Compute OKLab bounding box & quick span estimate
    let minL = Infinity;
    let maxL = -Infinity;
    let mina = Infinity;
    let maxa = -Infinity;
    let minb = Infinity;
    let maxb = -Infinity;

    const pix = region.pixels;
    const n = region.size;

    for (let i = 0; i < n; i++) {
      const o = pix[i]! * 3;
      const L = labBuf[o]!;
      const a = labBuf[o + 1]!;
      const b = labBuf[o + 2]!;
      if (L < minL) minL = L;
      if (L > maxL) maxL = L;
      if (a < mina) mina = a;
      if (a > maxa) maxa = a;
      if (b < minb) minb = b;
      if (b > maxb) maxb = b;
    }

    const bboxSpan = Math.hypot(maxL - minL, maxa - mina, maxb - minb);

    if (n >= minGradientPixels && bboxSpan >= minGradientSpan) {
      // Check if a large portion of this smooth region is completely flat (e.g., flat cheek with
      // unoutlined soft airbrush blush inside it). If so, peel off the flat core and fit gradients
      // individually on each connected non-flat sub-region.
      const split = splitFlatAndVarying(pix, labBuf, width, height, splitScratch);
      if (split) {
        addFlatPixels(split.flatPixels);
        for (const sub of split.varyingRegions) {
          if (sub.length >= minGradientPixels) {
            const subGrad = fitGradientOnRegion(sub, labBuf, rgbInt, opaque, width, height, minGradientSpan);
            if (subGrad) {
              rawGradients.push(subGrad);
              continue;
            }
          }
          addFlatPixels(sub);
        }
        continue;
      }

      const grad = fitGradientOnRegion(pix, labBuf, rgbInt, opaque, width, height, minGradientSpan);
      if (grad) {
        rawGradients.push(grad);
        continue;
      }
    }

    addFlatPixels(pix);
  }

  // 4. Deduplicate/merge detected gradients that have matching stop sequences.
  const mergedGradients = mergeSimilarGradients(rawGradients, maxGradients, opaquePixels);

  // Assign gradient pixel ownership first.
  for (let gi = 0; gi < mergedGradients.length; gi++) {
    const mg = mergedGradients[gi]!;
    for (const chunk of mg.pixelChunks) {
      for (let i = 0; i < chunk.length; i++) {
        pixelOwner[chunk[i]!] = GRADIENT_OWNER_OFFSET + gi;
      }
    }
  }

  const gradients: DetectedGradient[] = mergedGradients.map((mg, gi) => ({
    id: `grad-${gi + 1}`,
    kind: mg.kind,
    angleDeg: mg.angleDeg,
    stops: mg.stops,
    interpSpace: mg.interpSpace,
    pixelCount: mg.pixelCount,
    coverage: mg.pixelCount / opaquePixels,
    rampSteps: mg.stops.length <= 2 ? 5 : 0, // 5-step ramp default for 2-stop, exact stops for multi-stop
    included: true,
  }));

  // 5. Cluster flat interior RGB counts in OKLab, preserving exact mode RGB per cluster.
  const swatches = clusterFlatColors(flatColorCounts, flatColorPixels, mergeTol, maxSwatches, opaquePixels, pixelOwner);

  // 6. Recover thin solid lineart & tiny high-contrast accents (e.g. eye highlights) that were masked as edges.
  recoverLineartAndAccents(
    rgba,
    opaque,
    edgeMask,
    labBuf,
    rgbInt,
    width,
    height,
    opaquePixels,
    swatches,
    gradients,
    pixelOwner,
    mergeTol,
    maxSwatches,
  );

  // 7. Assign remaining unassigned opaque pixels to their nearest swatch or gradient if close enough,
  //    so hover highlight masks look crisp and complete across anti-aliased boundaries.
  const gradSegs = gradients.map((g) => buildGradientSegments(g.stops));
  const ASSIGN_MAX_SQ = Math.max(0.04, mergeTol * 1.8) ** 2;
  for (let i = 0; i < total; i++) {
    if (!opaque[i] || pixelOwner[i] !== -1) continue;
    const o = i * 3;
    const L = labBuf[o]!;
    const a = labBuf[o + 1]!;
    const b = labBuf[o + 2]!;

    let bestOwner = -1;
    let bestDistSq = ASSIGN_MAX_SQ;

    for (let si = 0; si < swatches.length; si++) {
      const sl = swatches[si]!.lab;
      const dL = L - sl.L;
      const da = a - sl.a;
      const db = b - sl.b;
      const d2 = dL * dL + da * da + db * db;
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestOwner = si;
      }
    }
    for (let gi = 0; gi < gradSegs.length; gi++) {
      const d2 = distSqToGradientSegments(L, a, b, gradSegs[gi]!);
      if (d2 < bestDistSq) {
        bestDistSq = d2;
        bestOwner = GRADIENT_OWNER_OFFSET + gi;
      }
    }
    pixelOwner[i] = bestOwner;
  }

  // 8. Detect canvas background swatch from border pixels (tag it, don't delete it).
  tagBackgroundSwatch(swatches, pixelOwner, opaque, width, height);

  // Re-sort swatches cleanly: fills/accents by coverage desc, lineart near end, background last.
  const order = swatches.map((s, oldIdx) => ({ s, oldIdx }));
  order.sort((a, b) => {
    const ra = a.s.role === "background" ? 2 : a.s.role === "lineart" ? 1 : 0;
    const rb = b.s.role === "background" ? 2 : b.s.role === "lineart" ? 1 : 0;
    if (ra !== rb) return ra - rb;
    return b.s.pixelCount - a.s.pixelCount;
  });

  const remap = new Int32Array(swatches.length);
  const sortedSwatches: ExtractedSwatch[] = [];
  for (let newIdx = 0; newIdx < order.length; newIdx++) {
    const { s, oldIdx } = order[newIdx]!;
    remap[oldIdx] = newIdx;
    s.id = `swatch-${newIdx + 1}`;
    sortedSwatches.push(s);
  }
  for (let i = 0; i < total; i++) {
    const own = pixelOwner[i]!;
    if (own >= 0 && own < GRADIENT_OWNER_OFFSET) {
      pixelOwner[i] = remap[own]!;
    }
  }

  return {
    width,
    height,
    opaquePixels,
    swatches: sortedSwatches,
    gradients,
    pixelOwner,
  };
}

/**
 * Attempt to fit a smooth 1D linear or radial color gradient to a connected region.
 * Uses Di Zenzo's 2x2 color structure tensor to find the dominant spatial gradient direction
 * (which works even for multi-stop / rainbow gradients that curve in OKLab).
 */
function fitGradientOnRegion(
  pixels: Int32Array,
  labBuf: Float32Array,
  rgbInt: Int32Array,
  opaque: Uint8Array,
  width: number,
  height: number,
  minSpan: number,
): {
  kind: "linear" | "radial";
  angleDeg: number;
  stops: GradientStop[];
  interpSpace: "srgb" | "oklab";
  pixels: Int32Array;
} | null {
  const n = pixels.length;

  // Build 2x2 Di Zenzo color structure tensor S over interior pixels of the region
  let sxx = 0;
  let sxy = 0;
  let syy = 0;
  let sumX = 0;
  let sumY = 0;

  // Subsample stride if region is huge (keeps runtime instant)
  const stride = n > 25000 ? Math.floor(n / 25000) : 1;

  for (let i = 0; i < n; i += stride) {
    const idx = pixels[i]!;
    const x = idx % width;
    const y = (idx - x) / width;
    sumX += x;
    sumY += y;

    if (x > 1 && x + 2 < width && y > 1 && y + 2 < height) {
      const xm = idx - 2;
      const xp = idx + 2;
      const ym = idx - 2 * width;
      const yp = idx + 2 * width;
      if (opaque[xm] && opaque[xp] && opaque[ym] && opaque[yp]) {
        const dxL = labBuf[xp * 3]! - labBuf[xm * 3]!;
        const dxa = labBuf[xp * 3 + 1]! - labBuf[xm * 3 + 1]!;
        const dxb = labBuf[xp * 3 + 2]! - labBuf[xm * 3 + 2]!;

        const dyL = labBuf[yp * 3]! - labBuf[ym * 3]!;
        const dya = labBuf[yp * 3 + 1]! - labBuf[ym * 3 + 1]!;
        const dyb = labBuf[yp * 3 + 2]! - labBuf[ym * 3 + 2]!;

        const gxx = dxL * dxL + dxa * dxa + dxb * dxb;
        const gyy = dyL * dyL + dya * dya + dyb * dyb;
        const gxy = dxL * dyL + dxa * dya + dxb * dyb;

        // Ignore outliers right next to edges
        if (gxx + gyy < 0.04) {
          sxx += gxx;
          sxy += gxy;
          syy += gyy;
        }
      }
    }
  }

  const samples = Math.ceil(n / stride);
  const cx = sumX / samples;
  const cy = sumY / samples;

  // Top eigenvector of 2x2 symmetric structure tensor [[sxx, sxy], [sxy, syy]]
  const trace = sxx + syy;
  if (trace < 1e-9) return null;

  const diff = sxx - syy;
  const disc = Math.hypot(diff, 2 * sxy);
  const lambda1 = 0.5 * (trace + disc);
  const lambda2 = 0.5 * (trace - disc);

  let ux = 1;
  let uy = 0;
  if (Math.abs(sxy) > 1e-12 || Math.abs(diff) > 1e-12) {
    const theta = 0.5 * Math.atan2(2 * sxy, diff);
    ux = Math.cos(theta);
    uy = Math.sin(theta);
  }

  // Test linear projection along u
  const linearFit = evaluateCurveAlongProjection(
    pixels,
    labBuf,
    rgbInt,
    width,
    (x, y) => x * ux + y * uy,
  );

  // If structure tensor is fairly isotropic (lambda2 / lambda1 > 0.25), also test radial projection
  let chosenFit = linearFit;
  let kind: "linear" | "radial" = "linear";

  if (lambda2 / (lambda1 + 1e-12) > 0.16) {
    // Estimate radial center from centroid of pixels most distant in OKLab from the region rim
    const radCenter = estimateRadialCenter(pixels, labBuf, width, cx, cy);
    let bestRadial = evaluateCurveAlongProjection(
      pixels,
      labBuf,
      rgbInt,
      width,
      (x, y) => Math.hypot(x - radCenter.x, y - radCenter.y),
    );

    // Also test aspect-normalized elliptical radius for oval radial gradients (e.g. cheek blush, glows)
    let varX = 0;
    let varY = 0;
    const radStride = pixels.length > 4000 ? Math.floor(pixels.length / 4000) : 1;
    let radCount = 0;
    for (let i = 0; i < pixels.length; i += radStride) {
      const idx = pixels[i]!;
      const x = idx % width;
      const y = (idx - x) / width;
      varX += (x - radCenter.x) ** 2;
      varY += (y - radCenter.y) ** 2;
      radCount++;
    }
    const sx = Math.max(1, Math.sqrt(varX / Math.max(1, radCount)));
    const sy = Math.max(1, Math.sqrt(varY / Math.max(1, radCount)));
    const aspect = sx / sy;
    if (aspect > 1.12 || aspect < 1 / 1.12) {
      const rScale = Math.sqrt(sx * sy);
      const invSx = rScale / sx;
      const invSy = rScale / sy;
      const ellipFit = evaluateCurveAlongProjection(
        pixels,
        labBuf,
        rgbInt,
        width,
        (x, y) => Math.hypot((x - radCenter.x) * invSx, (y - radCenter.y) * invSy),
      );
      if (ellipFit && (!bestRadial || ellipFit.rmsError < bestRadial.rmsError)) {
        bestRadial = ellipFit;
      }
    }

    if (bestRadial && (!linearFit || bestRadial.rmsError < linearFit.rmsError * 0.85)) {
      chosenFit = bestRadial;
      kind = "radial";
    }
  }

  if (!chosenFit) return null;

  // Validate: meaningful color span and low per-bin color scatter (true smooth gradient, not noisy texture)
  if (chosenFit.curveSpan < minSpan) return null;
  if (chosenFit.rmsError > 0.048) return null;
  // Require the gradient curve to explain at least 65% of the region's OKLab variance
  if (chosenFit.rSquared < 0.65) return null;

  // Orient linear gradient nicely (left-to-right or top-to-bottom) and compute CSS angle
  let stops = chosenFit.stops;
  let dirX = ux;
  let dirY = uy;
  if (kind === "linear") {
    if (dirY < -0.5 || (Math.abs(dirY) <= 0.5 && dirX < 0)) {
      dirX = -dirX;
      dirY = -dirY;
      stops = stops
        .slice()
        .reverse()
        .map((s) => ({ ...s, t: 1 - s.t }));
    }
  }

  // CSS linear-gradient angle: 0deg = up, 90deg = right, 180deg = down
  let angleDeg = Math.round(((Math.atan2(dirX, -dirY) * 180) / Math.PI + 360) % 360);
  if (angleDeg === 360) angleDeg = 0;

  return {
    kind,
    angleDeg,
    stops,
    interpSpace: chosenFit.interpSpace,
    pixels,
  };
}

function estimateRadialCenter(
  pixels: Int32Array,
  labBuf: Float32Array,
  width: number,
  fallbackX: number,
  fallbackY: number,
): { x: number; y: number } {
  const n = pixels.length;
  const stride = n > 4000 ? Math.floor(n / 4000) : 1;

  // Compute mean color of pixels near outer spatial hull, then find pixels farthest from it
  let maxDistSq = 0;
  for (let i = 0; i < n; i += stride) {
    const idx = pixels[i]!;
    const x = idx % width;
    const y = (idx - x) / width;
    const d2 = (x - fallbackX) ** 2 + (y - fallbackY) ** 2;
    if (d2 > maxDistSq) maxDistSq = d2;
  }

  let rimL = 0;
  let rima = 0;
  let rimb = 0;
  let rimCount = 0;
  const rimThresh = maxDistSq * 0.65;
  for (let i = 0; i < n; i += stride) {
    const idx = pixels[i]!;
    const x = idx % width;
    const y = (idx - x) / width;
    if ((x - fallbackX) ** 2 + (y - fallbackY) ** 2 >= rimThresh) {
      const o = idx * 3;
      rimL += labBuf[o]!;
      rima += labBuf[o + 1]!;
      rimb += labBuf[o + 2]!;
      rimCount++;
    }
  }
  if (rimCount === 0) return { x: fallbackX, y: fallbackY };
  rimL /= rimCount;
  rima /= rimCount;
  rimb /= rimCount;

  // Weight pixels by squared color distance from rim color to locate the core
  let wx = 0;
  let wy = 0;
  let wsum = 0;
  for (let i = 0; i < n; i += stride) {
    const idx = pixels[i]!;
    const o = idx * 3;
    const dL = labBuf[o]! - rimL;
    const da = labBuf[o + 1]! - rima;
    const db = labBuf[o + 2]! - rimb;
    const w = (dL * dL + da * da + db * db) ** 2;
    const x = idx % width;
    const y = (idx - x) / width;
    wx += x * w;
    wy += y * w;
    wsum += w;
  }

  return wsum > 1e-12 ? { x: wx / wsum, y: wy / wsum } : { x: fallbackX, y: fallbackY };
}

interface CurveFit {
  stops: GradientStop[];
  interpSpace: "srgb" | "oklab";
  curveSpan: number;
  rmsError: number;
  rSquared: number;
}

function evaluateCurveAlongProjection(
  pixels: Int32Array,
  labBuf: Float32Array,
  rgbInt: Int32Array,
  width: number,
  projFn: (x: number, y: number) => number,
): CurveFit | null {
  const n = pixels.length;
  const stride = n > 12000 ? Math.floor(n / 12000) : 1;
  const sampleCount = Math.ceil(n / stride);

  const tVals = new Float64Array(sampleCount);
  const sampleIdx = new Int32Array(sampleCount);

  let minP = Infinity;
  let maxP = -Infinity;
  let meanL = 0;
  let meana = 0;
  let meanb = 0;

  let k = 0;
  for (let i = 0; i < n && k < sampleCount; i += stride) {
    const idx = pixels[i]!;
    const x = idx % width;
    const y = (idx - x) / width;
    const p = projFn(x, y);
    tVals[k] = p;
    sampleIdx[k] = idx;
    if (p < minP) minP = p;
    if (p > maxP) maxP = p;
    const o = idx * 3;
    meanL += labBuf[o]!;
    meana += labBuf[o + 1]!;
    meanb += labBuf[o + 2]!;
    k++;
  }

  const pSpan = maxP - minP;
  if (pSpan < 4) return null; // Too thin spatially to be a genuine gradient

  meanL /= k;
  meana /= k;
  meanb /= k;

  const BINS = 24;
  const binSumL = new Float64Array(BINS);
  const binSuma = new Float64Array(BINS);
  const binSumb = new Float64Array(BINS);
  const binCount = new Int32Array(BINS);

  let totalVar = 0;
  for (let i = 0; i < k; i++) {
    const idx = sampleIdx[i]!;
    const o = idx * 3;
    const L = labBuf[o]!;
    const a = labBuf[o + 1]!;
    const b = labBuf[o + 2]!;
    totalVar += (L - meanL) ** 2 + (a - meana) ** 2 + (b - meanb) ** 2;

    let bi = Math.floor(((tVals[i]! - minP) / pSpan) * BINS);
    if (bi < 0) bi = 0;
    else if (bi >= BINS) bi = BINS - 1;
    binSumL[bi]! += L;
    binSuma[bi]! += a;
    binSumb[bi]! += b;
    binCount[bi]! += 1;
  }

  if (totalVar < 1e-8) return null;

  // Build populated bin curve points
  const curve: Array<{ t: number; lab: OKLab; bin: number }> = [];
  for (let bi = 0; bi < BINS; bi++) {
    const c = binCount[bi]!;
    if (c < 2) continue;
    curve.push({
      t: (bi + 0.5) / BINS,
      lab: {
        L: binSumL[bi]! / c,
        a: binSuma[bi]! / c,
        b: binSumb[bi]! / c,
      },
      bin: bi,
    });
  }

  if (curve.length < 4) return null;

  // Normalize t to [0, 1] across populated bins
  const t0 = curve[0]!.t;
  const t1 = curve[curve.length - 1]!.t;
  const tRange = Math.max(1e-6, t1 - t0);
  for (const pt of curve) {
    pt.t = (pt.t - t0) / tRange;
  }

  // Compute max curve color span (handles both 2-stop and cyclic/multi-stop curves)
  let curveSpan = 0;
  for (let i = 0; i < curve.length; i++) {
    for (let j = i + 1; j < curve.length; j++) {
      const d = oklabDist(curve[i]!.lab, curve[j]!.lab);
      if (d > curveSpan) curveSpan = d;
    }
  }

  // Compute reconstruction residual against bin means
  const binMeanL = new Float32Array(BINS);
  const binMeana = new Float32Array(BINS);
  const binMeanb = new Float32Array(BINS);
  for (let bi = 0; bi < BINS; bi++) {
    const c = binCount[bi]!;
    if (c > 0) {
      binMeanL[bi] = binSumL[bi]! / c;
      binMeana[bi] = binSuma[bi]! / c;
      binMeanb[bi] = binSumb[bi]! / c;
    }
  }

  let residSq = 0;
  for (let i = 0; i < k; i++) {
    const idx = sampleIdx[i]!;
    const o = idx * 3;
    let bi = Math.floor(((tVals[i]! - minP) / pSpan) * BINS);
    if (bi < 0) bi = 0;
    else if (bi >= BINS) bi = BINS - 1;
    const dL = labBuf[o]! - binMeanL[bi]!;
    const da = labBuf[o + 1]! - binMeana[bi]!;
    const db = labBuf[o + 2]! - binMeanb[bi]!;
    residSq += dL * dL + da * da + db * db;
  }

  const rmsError = Math.sqrt(residSq / k);
  const rSquared = 1 - residSq / totalVar;
  if (!Number.isFinite(rmsError) || !Number.isFinite(rSquared)) return null;

  // Simplify curve in OKLab using Ramer-Douglas-Peucker to extract minimal stops (2..5)
  const simplifiedIdx = rdpOklab(curve, 0.026, 5);

  // Snap each simplified stop to the closest literal pixel RGB in its bin (exact character hex!)
  const stops: GradientStop[] = simplifiedIdx.map((ci) => {
    const pt = curve[ci]!;
    const bestRgbInt = findClosestPixelInBin(sampleIdx, tVals, k, minP, pSpan, BINS, pt.bin, pt.lab, labBuf, rgbInt);
    const rgb = intToRgb(bestRgbInt);
    return {
      t: Math.round(pt.t * 100) / 100,
      rgb,
      hex: rgbToHex(rgb),
      lab: rgbToOklab(rgb.r, rgb.g, rgb.b),
    };
  });

  // Trim redundant near-identical adjacent stops
  const dedupStops: GradientStop[] = [];
  for (const s of stops) {
    const prev = dedupStops[dedupStops.length - 1];
    if (!prev || oklabDist(prev.lab, s.lab) >= 0.022) {
      dedupStops.push(s);
    }
  }
  if (dedupStops.length < 2) return null;
  dedupStops[0]!.t = 0;
  dedupStops[dedupStops.length - 1]!.t = 1;

  // Detect whether observed interior curve bins follow sRGB linear (ChickenPaint/CSS) or OKLab interpolation
  let srgbErr = 0;
  let oklabErr = 0;
  for (let i = 1; i < curve.length - 1; i++) {
    const pt = curve[i]!;
    const srgbRgb = sampleStopsAt(dedupStops, pt.t, "srgb");
    const okRgb = sampleStopsAt(dedupStops, pt.t, "oklab");
    srgbErr += oklabDistSq(pt.lab, rgbToOklab(srgbRgb.r, srgbRgb.g, srgbRgb.b));
    oklabErr += oklabDistSq(pt.lab, rgbToOklab(okRgb.r, okRgb.g, okRgb.b));
  }
  const interpSpace: "srgb" | "oklab" = srgbErr <= oklabErr ? "srgb" : "oklab";

  return { stops: dedupStops, interpSpace, curveSpan, rmsError, rSquared };
}

function findClosestPixelInBin(
  sampleIdx: Int32Array,
  tVals: Float64Array,
  k: number,
  minP: number,
  pSpan: number,
  bins: number,
  targetBin: number,
  targetLab: OKLab,
  labBuf: Float32Array,
  rgbInt: Int32Array,
): number {
  let bestRgb = rgbInt[sampleIdx[0]!]!;
  let bestD2 = Infinity;

  for (let i = 0; i < k; i++) {
    let bi = Math.floor(((tVals[i]! - minP) / pSpan) * bins);
    if (bi < 0) bi = 0;
    else if (bi >= bins) bi = bins - 1;
    if (bi !== targetBin) continue;

    const idx = sampleIdx[i]!;
    const o = idx * 3;
    const dL = labBuf[o]! - targetLab.L;
    const da = labBuf[o + 1]! - targetLab.a;
    const db = labBuf[o + 2]! - targetLab.b;
    const d2 = dL * dL + da * da + db * db;
    if (d2 < bestD2) {
      bestD2 = d2;
      bestRgb = rgbInt[idx]!;
    }
  }

  return bestRgb;
}

/**
 * Separate a smooth connected region that mixes a large truly-flat fill (e.g. a face) with
 * embedded soft-shaded / airbrushed areas (e.g. unoutlined cheek blush).
 * Returns null if the region is predominantly varying (a genuine full-region gradient).
 */
interface SplitScratch {
  inRegion: Int32Array;
  varyingMask: Int32Array;
  visited: Int32Array;
  stamp: number;
}

function splitFlatAndVarying(
  pixels: Int32Array,
  labBuf: Float32Array,
  width: number,
  height: number,
  scratch: SplitScratch,
): { flatPixels: number[]; varyingRegions: Int32Array[] } | null {
  const n = pixels.length;
  const mark = ++scratch.stamp;
  const { inRegion, varyingMask, visited } = scratch;

  for (let i = 0; i < n; i++) {
    inRegion[pixels[i]!] = mark;
  }

  const FLAT_R2_SQ = 0.0025 * 0.0025;
  const flatPixels: number[] = [];
  const varyingList: number[] = [];
  const stride2Y = width * 2;

  for (let i = 0; i < n; i++) {
    const idx = pixels[i]!;
    const x = idx % width;
    const y = (idx - x) / width;
    const o = idx * 3;
    const L = labBuf[o]!;
    const a = labBuf[o + 1]!;
    const b = labBuf[o + 2]!;

    let maxD2 = 0;
    if (x >= 2 && inRegion[idx - 2] === mark) {
      const no = (idx - 2) * 3;
      const d2 = (labBuf[no]! - L) ** 2 + (labBuf[no + 1]! - a) ** 2 + (labBuf[no + 2]! - b) ** 2;
      if (d2 > maxD2) maxD2 = d2;
    }
    if (x + 2 < width && inRegion[idx + 2] === mark) {
      const no = (idx + 2) * 3;
      const d2 = (labBuf[no]! - L) ** 2 + (labBuf[no + 1]! - a) ** 2 + (labBuf[no + 2]! - b) ** 2;
      if (d2 > maxD2) maxD2 = d2;
    }
    if (y >= 2 && inRegion[idx - stride2Y] === mark) {
      const no = (idx - stride2Y) * 3;
      const d2 = (labBuf[no]! - L) ** 2 + (labBuf[no + 1]! - a) ** 2 + (labBuf[no + 2]! - b) ** 2;
      if (d2 > maxD2) maxD2 = d2;
    }
    if (y + 2 < height && inRegion[idx + stride2Y] === mark) {
      const no = (idx + stride2Y) * 3;
      const d2 = (labBuf[no]! - L) ** 2 + (labBuf[no + 1]! - a) ** 2 + (labBuf[no + 2]! - b) ** 2;
      if (d2 > maxD2) maxD2 = d2;
    }

    if (maxD2 <= FLAT_R2_SQ) {
      flatPixels.push(idx);
    } else {
      varyingMask[idx] = mark;
      varyingList.push(idx);
    }
  }

  const flatFrac = flatPixels.length / n;
  // Only split when a substantial flat core (>= 35%) coexists with a real varying sub-area (>= 4%)
  if (flatFrac < 0.35 || varyingList.length < Math.max(60, n * 0.04)) {
    return null;
  }

  // Connected components on the varying pixels
  const queue = new Int32Array(varyingList.length);
  const varyingRegions: Int32Array[] = [];

  for (let v = 0; v < varyingList.length; v++) {
    const start = varyingList[v]!;
    if (visited[start] === mark) continue;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    visited[start] = mark;

    while (head < tail) {
      const cur = queue[head++]!;
      const cx = cur % width;
      const cy = (cur - cx) / width;
      if (cx > 0) {
        const ni = cur - 1;
        if (visited[ni] !== mark && varyingMask[ni] === mark) {
          visited[ni] = mark;
          queue[tail++] = ni;
        }
      }
      if (cx + 1 < width) {
        const ni = cur + 1;
        if (visited[ni] !== mark && varyingMask[ni] === mark) {
          visited[ni] = mark;
          queue[tail++] = ni;
        }
      }
      if (cy > 0) {
        const ni = cur - width;
        if (visited[ni] !== mark && varyingMask[ni] === mark) {
          visited[ni] = mark;
          queue[tail++] = ni;
        }
      }
      if (cy + 1 < height) {
        const ni = cur + width;
        if (visited[ni] !== mark && varyingMask[ni] === mark) {
          visited[ni] = mark;
          queue[tail++] = ni;
        }
      }
    }

    varyingRegions.push(queue.slice(0, tail));
  }

  return { flatPixels, varyingRegions };
}

/**
 * Ramer-Douglas-Peucker simplification on an OKLab color curve, capped at maxPoints stops.
 * Measures deviation against BOTH straight OKLab interpolation and sRGB linear interpolation
 * so pure 2-stop sRGB gradients (like ChickenPaint / CSS) don't spuriously split into 3 stops.
 */
function rdpOklab(curve: readonly { t: number; lab: OKLab }[], epsilon: number, maxPoints: number): number[] {
  const n = curve.length;
  if (n <= 2) return [0, n - 1];

  const kept = new Set<number>([0, n - 1]);

  while (kept.size < maxPoints) {
    const sorted = Array.from(kept).sort((a, b) => a - b);
    let worstIdx = -1;
    let worstDist = epsilon;

    for (let s = 0; s < sorted.length - 1; s++) {
      const i0 = sorted[s]!;
      const i1 = sorted[s + 1]!;
      const p0 = curve[i0]!;
      const p1 = curve[i1]!;
      const rgb0 = oklabToRgb(p0.lab);
      const rgb1 = oklabToRgb(p1.lab);
      const dt = Math.max(1e-6, p1.t - p0.t);

      for (let i = i0 + 1; i < i1; i++) {
        const pt = curve[i]!;
        const f = (pt.t - p0.t) / dt;

        // Deviation from straight OKLab chord
        const dOk = Math.hypot(
          pt.lab.L - (p0.lab.L + (p1.lab.L - p0.lab.L) * f),
          pt.lab.a - (p0.lab.a + (p1.lab.a - p0.lab.a) * f),
          pt.lab.b - (p0.lab.b + (p1.lab.b - p0.lab.b) * f),
        );

        // Deviation from sRGB linear chord (converted to OKLab)
        const srgbMid = lerpRgbInSrgb(rgb0, rgb1, f);
        const srgbLab = rgbToOklab(srgbMid.r, srgbMid.g, srgbMid.b);
        const dSrgb = oklabDist(pt.lab, srgbLab);

        const d = Math.min(dOk, dSrgb);
        if (d > worstDist) {
          worstDist = d;
          worstIdx = i;
        }
      }
    }

    if (worstIdx === -1) break;
    kept.add(worstIdx);
  }

  return Array.from(kept).sort((a, b) => a - b);
}

function gradientsMatch(a: readonly GradientStop[], b: readonly GradientStop[], tol = 0.048): boolean {
  if (a.length !== b.length) return false;
  let fwd = true;
  let rev = true;
  const n = a.length;
  for (let i = 0; i < n; i++) {
    if (oklabDist(a[i]!.lab, b[i]!.lab) > tol) fwd = false;
    if (oklabDist(a[i]!.lab, b[n - 1 - i]!.lab) > tol) rev = false;
  }
  return fwd || rev;
}

function mergeSimilarGradients(
  raw: Array<{
    kind: "linear" | "radial";
    angleDeg: number;
    stops: GradientStop[];
    interpSpace: "srgb" | "oklab";
    pixels: Int32Array;
  }>,
  maxGradients: number,
  _opaquePixels: number,
): Array<{
  kind: "linear" | "radial";
  angleDeg: number;
  stops: GradientStop[];
  interpSpace: "srgb" | "oklab";
  pixelCount: number;
  pixelChunks: Int32Array[];
}> {
  raw.sort((a, b) => b.pixels.length - a.pixels.length);

  const merged: Array<{
    kind: "linear" | "radial";
    angleDeg: number;
    stops: GradientStop[];
    interpSpace: "srgb" | "oklab";
    pixelCount: number;
    pixelChunks: Int32Array[];
  }> = [];

  for (const g of raw) {
    const existing = merged.find((m) => m.kind === g.kind && gradientsMatch(m.stops, g.stops));
    if (existing) {
      existing.pixelCount += g.pixels.length;
      existing.pixelChunks.push(g.pixels);
    } else if (merged.length < maxGradients) {
      merged.push({
        kind: g.kind,
        angleDeg: g.angleDeg,
        stops: g.stops,
        interpSpace: g.interpSpace,
        pixelCount: g.pixels.length,
        pixelChunks: [g.pixels],
      });
    }
  }

  merged.sort((a, b) => b.pixelCount - a.pixelCount);
  return merged;
}

function clusterFlatColors(
  counts: Map<number, number>,
  pixelLists: Map<number, number[]>,
  mergeTol: number,
  maxSwatches: number,
  opaquePixels: number,
  pixelOwner: Int32Array,
): ExtractedSwatch[] {
  // Sort exact RGB entries by frequency descending so the most frequent literal pixel seeds each cluster
  const entries = Array.from(counts.entries()).sort((a, b) => b[1] - a[1]);

  const tolSq = mergeTol * mergeTol;
  const clusters: Array<{
    modeRgbInt: number;
    lab: OKLab;
    pixelCount: number;
    rgbInts: number[];
  }> = [];

  for (const [cInt, count] of entries) {
    const rgb = intToRgb(cInt);
    const lab = rgbToOklab(rgb.r, rgb.g, rgb.b);

    let bestCluster: (typeof clusters)[number] | null = null;
    let bestD2 = tolSq;
    for (const cl of clusters) {
      const d2 = oklabDistSq(lab, cl.lab);
      if (d2 < bestD2) {
        bestD2 = d2;
        bestCluster = cl;
      }
    }

    if (bestCluster) {
      bestCluster.pixelCount += count;
      bestCluster.rgbInts.push(cInt);
    } else {
      clusters.push({
        modeRgbInt: cInt,
        lab,
        pixelCount: count,
        rgbInts: [cInt],
      });
    }
  }

  clusters.sort((a, b) => b.pixelCount - a.pixelCount);

  // Cap floor so small critical character details (eyes, nostrils, claws, piercings) survive on large opaque sheets
  const minPixels = Math.min(64, Math.max(12, Math.floor(opaquePixels * 0.0005)));
  const kept = clusters.filter((c) => c.pixelCount >= minPixels).slice(0, maxSwatches);

  const swatches: ExtractedSwatch[] = [];
  for (let i = 0; i < kept.length; i++) {
    const cl = kept[i]!;
    const rgb = intToRgb(cl.modeRgbInt);
    swatches.push({
      id: `swatch-${i + 1}`,
      rgb,
      hex: intToHex(cl.modeRgbInt),
      lab: cl.lab,
      pixelCount: cl.pixelCount,
      coverage: cl.pixelCount / opaquePixels,
      role: "fill",
      included: true,
    });
    for (const cInt of cl.rgbInts) {
      const pix = pixelLists.get(cInt);
      if (!pix) continue;
      for (let j = 0; j < pix.length; j++) {
        pixelOwner[pix[j]!] = i;
      }
    }
  }

  return swatches;
}

/**
 * Recover thin solid lineart (1-3px dark strokes) and tiny bright accents (e.g. eye highlights)
 * whose pixels were marked as edges during smooth-region segmentation.
 */
function recoverLineartAndAccents(
  _rgba: Uint8ClampedArray,
  opaque: Uint8Array,
  edgeMask: Uint8Array,
  labBuf: Float32Array,
  rgbInt: Int32Array,
  width: number,
  height: number,
  opaquePixels: number,
  swatches: ExtractedSwatch[],
  gradients: DetectedGradient[],
  pixelOwner: Int32Array,
  mergeTol: number,
  maxSwatches: number,
): void {
  if (swatches.length >= maxSwatches) return;

  const total = width * height;
  const distThreshSq = Math.max(0.055, mergeTol * 2.2) ** 2;
  const strokeGradSegs = gradients.map((g) => buildGradientSegments(g.stops));
  const candidateCounts = new Map<number, number>();
  const candidatePixels = new Map<number, number[]>();

  for (let i = 0; i < total; i++) {
    if (!opaque[i] || !edgeMask[i] || pixelOwner[i] !== -1) continue;
    const x = i % width;
    const y = (i - x) / width;
    if (x === 0 || y === 0 || x === width - 1 || y === height - 1) continue;

    // Only consider pixels that are a local color core (at least one 4-neighbor within tight 0.018 OKLab
    // OR local luminance extremum darker/brighter than opposite neighbors) to ignore AA transition pixels.
    const o = i * 3;
    const L = labBuf[o]!;
    const a = labBuf[o + 1]!;
    const b = labBuf[o + 2]!;

    const lL = labBuf[(i - 1) * 3]!;
    const rL = labBuf[(i + 1) * 3]!;
    const uL = labBuf[(i - width) * 3]!;
    const dL = labBuf[(i + width) * 3]!;

    const isDarkRidge = (L < lL - 0.04 && L < rL - 0.04) || (L < uL - 0.04 && L < dL - 0.04);
    const isBrightRidge = (L > lL + 0.05 && L > rL + 0.05) || (L > uL + 0.05 && L > dL + 0.05);

    let hasCloseNeighbor = false;
    const neighbors = [i - 1, i + 1, i - width, i + width];
    for (const ni of neighbors) {
      if (!opaque[ni]) continue;
      const no = ni * 3;
      const d2 = (labBuf[no]! - L) ** 2 + (labBuf[no + 1]! - a) ** 2 + (labBuf[no + 2]! - b) ** 2;
      if (d2 < 0.018 * 0.018) {
        hasCloseNeighbor = true;
        break;
      }
    }

    if (!isDarkRidge && !isBrightRidge && !hasCloseNeighbor) continue;

    // Skip if already well-represented by an existing flat swatch or gradient
    let covered = false;
    for (const sw of swatches) {
      const d2 = (L - sw.lab.L) ** 2 + (a - sw.lab.a) ** 2 + (b - sw.lab.b) ** 2;
      if (d2 < distThreshSq) {
        covered = true;
        break;
      }
    }
    if (covered) continue;
    for (let gi = 0; gi < strokeGradSegs.length; gi++) {
      if (distSqToGradientSegments(L, a, b, strokeGradSegs[gi]!) < distThreshSq) {
        covered = true;
        break;
      }
    }
    if (covered) continue;

    const c = rgbInt[i]!;
    candidateCounts.set(c, (candidateCounts.get(c) ?? 0) + 1);
    let arr = candidatePixels.get(c);
    if (!arr) {
      arr = [];
      candidatePixels.set(c, arr);
    }
    arr.push(i);
  }

  const entries = Array.from(candidateCounts.entries()).sort((a, b) => b[1] - a[1]);
  const clusters: Array<{ modeRgbInt: number; lab: OKLab; count: number; ints: number[] }> = [];
  const tolSq = Math.max(0.028, mergeTol * 1.2) ** 2;

  for (const [cInt, count] of entries) {
    const rgb = intToRgb(cInt);
    const lab = rgbToOklab(rgb.r, rgb.g, rgb.b);
    let found = clusters.find((cl) => oklabDistSq(lab, cl.lab) < tolSq);
    if (found) {
      found.count += count;
      found.ints.push(cInt);
    } else {
      clusters.push({ modeRgbInt: cInt, lab, count, ints: [cInt] });
    }
  }

  clusters.sort((a, b) => b.count - a.count);
  const minStrokePixels = Math.min(80, Math.max(20, Math.floor(opaquePixels * 0.0012)));

  for (const cl of clusters) {
    if (swatches.length >= maxSwatches) break;
    if (cl.count < minStrokePixels) break;

    const rgb = intToRgb(cl.modeRgbInt);
    const role: SwatchRole = cl.lab.L < 0.35 ? "lineart" : "accent";
    const newIdx = swatches.length;
    swatches.push({
      id: `swatch-${newIdx + 1}`,
      rgb,
      hex: intToHex(cl.modeRgbInt),
      lab: cl.lab,
      pixelCount: cl.count,
      coverage: cl.count / opaquePixels,
      role,
      included: true,
    });

    for (const cInt of cl.ints) {
      const pix = candidatePixels.get(cInt);
      if (!pix) continue;
      for (const idx of pix) {
        pixelOwner[idx] = newIdx;
      }
    }
  }
}

function tagBackgroundSwatch(
  swatches: ExtractedSwatch[],
  pixelOwner: Int32Array,
  opaque: Uint8Array,
  width: number,
  height: number,
): void {
  if (swatches.length <= 1) return;
  const borderCounts = new Int32Array(swatches.length);
  let borderOpaque = 0;

  const visit = (idx: number) => {
    if (!opaque[idx]) return;
    borderOpaque++;
    const own = pixelOwner[idx]!;
    if (own >= 0 && own < swatches.length) {
      borderCounts[own]!++;
    }
  };

  for (let x = 0; x < width; x++) {
    visit(x);
    visit((height - 1) * width + x);
  }
  for (let y = 1; y < height - 1; y++) {
    visit(y * width);
    visit(y * width + (width - 1));
  }

  if (borderOpaque < 16) return;

  let topIdx = -1;
  let topCount = 0;
  for (let i = 0; i < swatches.length; i++) {
    if (borderCounts[i]! > topCount) {
      topCount = borderCounts[i]!;
      topIdx = i;
    }
  }

  // Only tag as background if it dominates >= 65% of the canvas border
  if (topIdx !== -1 && topCount / borderOpaque >= 0.65) {
    swatches[topIdx]!.role = "background";
    swatches[topIdx]!.included = false;
  }
}

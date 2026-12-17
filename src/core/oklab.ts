export interface RGB {
  r: number; // 0..255 integer
  g: number; // 0..255 integer
  b: number; // 0..255 integer
}

export interface OKLab {
  L: number; // 0..1
  a: number; // roughly -0.4..0.4
  b: number; // roughly -0.4..0.4
}

export interface OKLCh {
  L: number;
  C: number;
  h: number; // degrees 0..360
}

// Precomputed sRGB byte (0..255) -> linear [0, 1] LUT for fast pixel loops.
const SRGB_TO_LINEAR = new Float32Array(256);
for (let i = 0; i < 256; i++) {
  const c = i / 255;
  SRGB_TO_LINEAR[i] = c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

export function clampByte(v: number): number {
  const n = Math.round(v);
  return n < 0 ? 0 : n > 255 ? 255 : n;
}

export function rgbToInt(r: number, g: number, b: number): number {
  return ((r & 0xff) << 16) | ((g & 0xff) << 8) | (b & 0xff);
}

export function intToRgb(n: number): RGB {
  return {
    r: (n >> 16) & 0xff,
    g: (n >> 8) & 0xff,
    b: n & 0xff,
  };
}

export function rgbToHex(c: RGB): string {
  const n = rgbToInt(c.r, c.g, c.b);
  return "#" + n.toString(16).padStart(6, "0").toUpperCase();
}

export function intToHex(n: number): string {
  return "#" + (n & 0xffffff).toString(16).padStart(6, "0").toUpperCase();
}

export function parseHex(input: string): RGB | null {
  const raw = input.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{6}$/.test(raw)) {
    const n = parseInt(raw, 16);
    return intToRgb(n);
  }
  if (/^[0-9a-fA-F]{3}$/.test(raw)) {
    const r = parseInt(raw[0]! + raw[0]!, 16);
    const g = parseInt(raw[1]! + raw[1]!, 16);
    const b = parseInt(raw[2]! + raw[2]!, 16);
    return { r, g, b };
  }
  return null;
}

/**
 * Convert sRGB bytes (0..255) directly to OKLab (Björn Ottosson).
 */
export function rgbToOklab(r: number, g: number, b: number): OKLab {
  const lr = SRGB_TO_LINEAR[r & 0xff]!;
  const lg = SRGB_TO_LINEAR[g & 0xff]!;
  const lb = SRGB_TO_LINEAR[b & 0xff]!;

  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  return {
    L: 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s,
    a: 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s,
    b: 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s,
  };
}

/**
 * Write OKLab (L, a, b) into a Float32Array at offset without allocating objects.
 */
export function writeRgbToOklab(r: number, g: number, b: number, out: Float32Array, offset: number): void {
  const lr = SRGB_TO_LINEAR[r & 0xff]!;
  const lg = SRGB_TO_LINEAR[g & 0xff]!;
  const lb = SRGB_TO_LINEAR[b & 0xff]!;

  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);

  out[offset] = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  out[offset + 1] = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  out[offset + 2] = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
}

function linearToSrgbByte(c: number): number {
  const clamped = c <= 0 ? 0 : c >= 1 ? 1 : c;
  const s = clamped <= 0.0031308 ? 12.92 * clamped : 1.055 * Math.pow(clamped, 1 / 2.4) - 0.055;
  return clampByte(s * 255);
}

export function oklabToRgb(lab: OKLab): RGB {
  const l_ = lab.L + 0.3963377774 * lab.a + 0.2158037573 * lab.b;
  const m_ = lab.L - 0.1055613458 * lab.a - 0.0638541728 * lab.b;
  const s_ = lab.L - 0.0894841775 * lab.a - 1.2914855480 * lab.b;

  const l = l_ * l_ * l_;
  const m = m_ * m_ * m_;
  const s = s_ * s_ * s_;

  const lr = +4.0767416621 * l - 3.3077115913 * m + 0.2309699292 * s;
  const lg = -1.2684380046 * l + 2.6097574011 * m - 0.3413193965 * s;
  const lb = -0.0041960863 * l - 0.7034186147 * m + 1.7076147010 * s;

  return {
    r: linearToSrgbByte(lr),
    g: linearToSrgbByte(lg),
    b: linearToSrgbByte(lb),
  };
}

export function oklabToOklch(lab: OKLab): OKLCh {
  const C = Math.hypot(lab.a, lab.b);
  let h = (Math.atan2(lab.b, lab.a) * 180) / Math.PI;
  if (h < 0) h += 360;
  return { L: lab.L, C, h };
}

export function oklabDistSq(a: OKLab, b: OKLab): number {
  const dL = a.L - b.L;
  const da = a.a - b.a;
  const db = a.b - b.b;
  return dL * dL + da * da + db * db;
}

export function oklabDist(a: OKLab, b: OKLab): number {
  return Math.sqrt(oklabDistSq(a, b));
}

export function lerpRgbInOklab(c0: RGB, c1: RGB, t: number): RGB {
  const a = rgbToOklab(c0.r, c0.g, c0.b);
  const b = rgbToOklab(c1.r, c1.g, c1.b);
  return oklabToRgb({
    L: a.L + (b.L - a.L) * t,
    a: a.a + (b.a - a.a) * t,
    b: a.b + (b.b - a.b) * t,
  });
}

export function lerpRgbInSrgb(c0: RGB, c1: RGB, t: number): RGB {
  return {
    r: clampByte(c0.r + (c1.r - c0.r) * t),
    g: clampByte(c0.g + (c1.g - c0.g) * t),
    b: clampByte(c0.b + (c1.b - c0.b) * t),
  };
}

/**
 * Returns "#111114" or "#FFFFFF" for readable text overlaid on a swatch.
 */
export function contrastInk(c: RGB): "#111114" | "#FFFFFF" {
  const lab = rgbToOklab(c.r, c.g, c.b);
  return lab.L > 0.64 ? "#111114" : "#FFFFFF";
}

/**
 * Shortest squared distance from point P to segment AB in OKLab, plus parameter t in [0, 1].
 */
export function pointToSegmentOklab(
  pL: number,
  pa: number,
  pb: number,
  a: OKLab,
  b: OKLab,
): { distSq: number; t: number } {
  const abL = b.L - a.L;
  const aba = b.a - a.a;
  const abb = b.b - a.b;
  const lenSq = abL * abL + aba * aba + abb * abb;
  if (lenSq < 1e-12) {
    const dL = pL - a.L;
    const da = pa - a.a;
    const db = pb - a.b;
    return { distSq: dL * dL + da * da + db * db, t: 0 };
  }
  let t = ((pL - a.L) * abL + (pa - a.a) * aba + (pb - a.b) * abb) / lenSq;
  if (t < 0) t = 0;
  else if (t > 1) t = 1;
  const dL = pL - (a.L + abL * t);
  const da = pa - (a.a + aba * t);
  const db = pb - (a.b + abb * t);
  return { distSq: dL * dL + da * da + db * db, t };
}

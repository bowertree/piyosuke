import { clampByte, rgbToHex, type RGB } from "./oklab.ts";

const ACO_COLORSPACE_RGB = 0;

/**
 * Encode RGB swatches into an Adobe Color Swatch (.aco) Version 1 binary.
 *
 * Byte-for-byte compatible with ChickenPaint's `AdobeColorTable.js`:
 * - Version: u16be = 1 (ChickenPaint explicitly rejects non-v1 headers)
 * - Count: u16be = N
 * - Per swatch (10 bytes): u16be(0 = RGB), u16be(r * 257), u16be(g * 257), u16be(b * 257), u16be(0)
 *
 * Because r * 257 * 255 / 65535 === r exactly for all 0..255, ChickenPaint recovers
 * the exact original RGB byte with zero rounding drift.
 */
export function writeAcoV1(colors: readonly RGB[]): Uint8Array {
  const count = Math.min(colors.length, 0xffff);
  const buf = new ArrayBuffer(4 + count * 10);
  const view = new DataView(buf);

  view.setUint16(0, 1, false); // Version 1 (big-endian)
  view.setUint16(2, count, false);

  let offset = 4;
  for (let i = 0; i < count; i++) {
    const c = colors[i]!;
    view.setUint16(offset, ACO_COLORSPACE_RGB, false);
    view.setUint16(offset + 2, clampByte(c.r) * 257, false);
    view.setUint16(offset + 4, clampByte(c.g) * 257, false);
    view.setUint16(offset + 6, clampByte(c.b) * 257, false);
    view.setUint16(offset + 8, 0, false);
    offset += 10;
  }

  return new Uint8Array(buf);
}

/**
 * Decode an Adobe Color Swatch (.aco) file (supports v1 and v2 RGB swatches).
 * If a file contains both v1 and v2 sections (standard Photoshop .aco), reads v1.
 */
export function readAco(input: ArrayBuffer | Uint8Array): RGB[] {
  const bytes = input instanceof Uint8Array ? input : new Uint8Array(input);
  if (bytes.byteLength < 4) return [];

  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const version = view.getUint16(0, false);
  const count = view.getUint16(2, false);

  if (version !== 1 && version !== 2) {
    return [];
  }

  const colors: RGB[] = [];
  let offset = 4;

  for (let i = 0; i < count; i++) {
    if (offset + 10 > bytes.byteLength) break;
    const colorSpace = view.getUint16(offset, false);
    const w = view.getUint16(offset + 2, false);
    const x = view.getUint16(offset + 4, false);
    const y = view.getUint16(offset + 6, false);
    offset += 10;

    if (version === 2) {
      if (offset + 4 > bytes.byteLength) break;
      const nameLen = view.getUint32(offset, false);
      offset += 4 + nameLen * 2;
    }

    if (colorSpace === ACO_COLORSPACE_RGB) {
      colors.push({
        r: Math.round((w * 255) / 65535),
        g: Math.round((x * 255) / 65535),
        b: Math.round((y * 255) / 65535),
      });
    }
  }

  return colors;
}

export function formatHexList(colors: readonly RGB[], includeHash = true): string {
  return colors.map((c) => (includeHash ? rgbToHex(c) : rgbToHex(c).slice(1))).join("\n");
}

/**
 * Chicken Smoothie forum BBCode palette snippet.
 */
export function formatChickenSmoothieBBCode(
  flatColors: readonly { rgb: RGB; label?: string }[],
  gradients: readonly { stops: readonly RGB[]; label?: string }[] = [],
): string {
  const lines: string[] = [];
  if (flatColors.length > 0) {
    lines.push("[b]Palette[/b]");
    for (const item of flatColors) {
      const hex = rgbToHex(item.rgb);
      const tag = item.label ? ` (${item.label})` : "";
      lines.push(`[color=${hex}]██[/color] ${hex}${tag}`);
    }
  }
  if (gradients.length > 0) {
    if (lines.length > 0) lines.push("");
    lines.push("[b]Gradients[/b]");
    for (const g of gradients) {
      const chips = g.stops
        .map((s) => {
          const hex = rgbToHex(s);
          return `[color=${hex}]██[/color] ${hex}`;
        })
        .join(" → ");
      const tag = g.label ? `${g.label}: ` : "";
      lines.push(`${tag}${chips}`);
    }
  }
  return lines.join("\n");
}

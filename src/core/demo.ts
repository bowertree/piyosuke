import { clampByte, parseHex, type RGB } from "./oklab.ts";

export interface RawBitmap {
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

const DEMO_COLORS = {
  line: parseHex("#2B1C19")!,
  body: parseHex("#F4DFC8")!,
  chestnut: parseHex("#B95D3A")!,
  chestnutDrifted: parseHex("#9E632A")!, // intentional WIP drift (shifted warmer/ochre)
  teal: parseHex("#2A8C82")!,
  gold: parseHex("#F2B830")!,
  eyeIris: parseHex("#1C6E7D")!,
  eyeShine: parseHex("#FFFFFF")!,
  tailStart: parseHex("#FF8A65")!,
  tailEnd: parseHex("#6A2C70")!,
  wingA: parseHex("#38BDF8")!,
  wingB: parseHex("#A855F7")!,
  wingC: parseHex("#FACC15")!,
  blushCore: parseHex("#E86A92")!,
};

function setPx(rgba: Uint8ClampedArray, w: number, x: number, y: number, c: RGB): void {
  const i = (y * w + x) * 4;
  rgba[i] = c.r;
  rgba[i + 1] = c.g;
  rgba[i + 2] = c.b;
  rgba[i + 3] = 255;
}

function blendPx(rgba: Uint8ClampedArray, w: number, x: number, y: number, c: RGB, alpha: number): void {
  if (alpha <= 0) return;
  const i = (y * w + x) * 4;
  const dstA = rgba[i + 3]! / 255;
  const outA = alpha + dstA * (1 - alpha);
  if (outA <= 0) return;
  const dstFactor = dstA * (1 - alpha);
  rgba[i] = clampByte((c.r * alpha + rgba[i]! * dstFactor) / outA);
  rgba[i + 1] = clampByte((c.g * alpha + rgba[i + 1]! * dstFactor) / outA);
  rgba[i + 2] = clampByte((c.b * alpha + rgba[i + 2]! * dstFactor) / outA);
  rgba[i + 3] = clampByte(outA * 255);
}

function lerpRgb(a: RGB, b: RGB, t: number): RGB {
  const u = t < 0 ? 0 : t > 1 ? 1 : t;
  return {
    r: clampByte(a.r + (b.r - a.r) * u),
    g: clampByte(a.g + (b.g - a.g) * u),
    b: clampByte(a.b + (b.b - a.b) * u),
  };
}

/**
 * Generates a stylized character sheet sample with flat fills, anti-aliased lineart,
 * a 2-stop linear gradient (tail), a 3-stop multi-stop gradient (wings), and radial blush.
 * If `drifted` is true, produces a matching WIP with deliberate color mistakes for testing Compare mode.
 */
export function generateDemoCharacter(drifted = false): RawBitmap {
  const width = 420;
  const height = 420;
  // Transparent canvas (alpha = 0) so canvas backdrops show behind the character
  const rgba = new Uint8ClampedArray(width * height * 4);

  const fillEllipse = (
    cx: number,
    cy: number,
    rx: number,
    ry: number,
    colorFn: (x: number, y: number) => RGB,
    stroke = true,
  ) => {
    const x0 = Math.max(0, Math.floor(cx - rx - 5));
    const x1 = Math.min(width - 1, Math.ceil(cx + rx + 5));
    const y0 = Math.max(0, Math.floor(cy - ry - 5));
    const y1 = Math.min(height - 1, Math.ceil(cy + ry + 5));
    const strokeW = 3.2;

    for (let y = y0; y <= y1; y++) {
      for (let x = x0; x <= x1; x++) {
        const nx = (x - cx) / rx;
        const ny = (y - cy) / ry;
        const d = Math.hypot(nx, ny);
        const pxDist = (d - 1) * Math.min(rx, ry);

        if (pxDist <= 0) {
          setPx(rgba, width, x, y, colorFn(x, y));
        }
        if (stroke && pxDist >= -strokeW && pxDist <= 1.2) {
          // Anti-aliased lineart border
          const edgeAlpha =
            pxDist < -strokeW + 1
              ? Math.max(0, pxDist - (-strokeW))
              : pxDist > 0.2
                ? Math.max(0, 1.2 - pxDist)
                : 1;
          blendPx(rgba, width, x, y, DEMO_COLORS.line, edgeAlpha);
        }
      }
    }
  };

  // 1. 3-stop linear gradient wing/cape behind character (top-to-bottom so all 3 stops show)
  fillEllipse(112, 236, 86, 76, (_x, y) => {
    const t = (y - 160) / 152;
    return t < 0.5
      ? lerpRgb(DEMO_COLORS.wingA, DEMO_COLORS.wingB, t * 2)
      : lerpRgb(DEMO_COLORS.wingB, DEMO_COLORS.wingC, (t - 0.5) * 2);
  });

  // 2. 2-stop linear gradient tail (coral -> plum)
  fillEllipse(318, 255, 72, 92, (_x, y) => {
    const t = (y - 163) / 184;
    return lerpRgb(DEMO_COLORS.tailStart, DEMO_COLORS.tailEnd, t);
  });

  // 3. Chestnut ears (flat fill; drifted in WIP mode)
  const earColor = drifted ? DEMO_COLORS.chestnutDrifted : DEMO_COLORS.chestnut;
  fillEllipse(152, 102, 34, 58, () => earColor);
  fillEllipse(264, 102, 34, 58, () => earColor);

  // 4. Cream body & head (flat fill)
  fillEllipse(208, 272, 74, 82, () => DEMO_COLORS.body);
  fillEllipse(208, 168, 86, 74, () => DEMO_COLORS.body);

  // 5. Chestnut forehead marking (flat)
  fillEllipse(208, 118, 42, 22, () => earColor, false);

  // 6. Soft radial cheek blush (radial gradient)
  fillEllipse(
    158,
    188,
    24,
    18,
    (x, y) => {
      const d = Math.hypot((x - 158) / 24, (y - 188) / 18);
      return lerpRgb(DEMO_COLORS.blushCore, DEMO_COLORS.body, Math.min(1, d));
    },
    false,
  );
  fillEllipse(
    258,
    188,
    24,
    18,
    (x, y) => {
      const d = Math.hypot((x - 258) / 24, (y - 188) / 18);
      return lerpRgb(DEMO_COLORS.blushCore, DEMO_COLORS.body, Math.min(1, d));
    },
    false,
  );

  // 7. Teal bandana (flat fill)
  fillEllipse(208, 240, 74, 24, () => DEMO_COLORS.teal);

  // 8. Gold bell (omitted in drifted WIP to demonstrate missing-swatch detection)
  if (!drifted) {
    fillEllipse(208, 266, 17, 17, () => DEMO_COLORS.gold);
  }

  // 9. Eyes (teal iris + crisp white shine)
  fillEllipse(174, 164, 14, 17, () => DEMO_COLORS.eyeIris);
  fillEllipse(242, 164, 14, 17, () => DEMO_COLORS.eyeIris);
  fillEllipse(170, 158, 5, 5, () => DEMO_COLORS.eyeShine, false);
  fillEllipse(238, 158, 5, 5, () => DEMO_COLORS.eyeShine, false);

  return { width, height, rgba };
}

export const DEMO_EXPECTED_HEX = {
  line: "#2B1C19",
  body: "#F4DFC8",
  chestnut: "#B95D3A",
  teal: "#2A8C82",
  gold: "#F2B830",
  tailStart: "#FF8A65",
  tailEnd: "#6A2C70",
  wingA: "#38BDF8",
  wingB: "#A855F7",
  wingC: "#FACC15",
} as const;

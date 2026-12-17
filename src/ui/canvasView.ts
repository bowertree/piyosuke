import type { CompareRegion } from "../core/compare.ts";
import { GRADIENT_OWNER_OFFSET } from "../core/extract.ts";
import { contrastInk, rgbToHex, type RGB } from "../core/oklab.ts";

export type BackdropMode = "checker" | "gray" | "dark" | "light";

export interface SampledPixel {
  x: number;
  y: number;
  rgb: RGB;
  hex: string;
  alpha: number;
}

export interface CanvasInspectorCallbacks {
  onPixelHover: (sample: SampledPixel | null) => void;
  onPixelPick: (sample: SampledPixel) => void;
  onRoiChange?: (roi: CompareRegion | null) => void;
}

export interface LoupePosition {
  left: number;
  top: number;
}

/**
 * Pure coordinate helper placing the floating loupe inside a scrolled `overflow: auto` container.
 * Clamps within the visible scrollport and adds `scrollLeft` / `scrollTop` so the loupe stays
 * anchored to the pointer even when zoomed & scrolled.
 */
export function computeLoupePosition(
  clientX: number,
  clientY: number,
  containerLeft: number,
  containerTop: number,
  containerWidth: number,
  scrollLeft: number,
  scrollTop: number,
  isTouch: boolean,
): LoupePosition {
  const relX = clientX - containerLeft;
  const relY = clientY - containerTop;
  const loupeW = 108;
  const loupeH = 132;
  const yOffset = isTouch ? -loupeH - 36 : -loupeH - 18;

  let visLeft = relX - loupeW / 2;
  if (visLeft < 8) visLeft = 8;
  if (visLeft + loupeW > containerWidth - 8) {
    visLeft = Math.max(8, containerWidth - loupeW - 8);
  }
  const visTop = relY + yOffset < 8 ? relY + 24 : relY + yOffset;

  return {
    left: Math.round(scrollLeft + visLeft),
    top: Math.round(scrollTop + visTop),
  };
}

/**
 * Interactive artwork inspector canvas supporting:
 * - Full-resolution sRGB display & 9x9 pixel loupe (scroll-aware, offset above finger on touch)
 * - Native iPad touch scrolling/pinch-zoom when Loupe and Crop modes are off
 * - Region highlight masks for flat swatches and gradients (works even when overlay is lower-res than display)
 * - WIP drift heatmap overlay & interactive Crop / ROI selection box
 * - Zoom modes (fit, 1x, 2x, 4x) and artist-friendly backdrops
 */
export class CanvasInspector {
  private container: HTMLElement;
  private stage: HTMLDivElement;
  private baseCanvas: HTMLCanvasElement;
  private overlayCanvas: HTMLCanvasElement;
  private roiBoxEl: HTMLDivElement;
  private loupeEl: HTMLDivElement;
  private loupeCanvas: HTMLCanvasElement;
  private loupeLabel: HTMLDivElement;

  private width = 0;
  private height = 0;
  private rgba: Uint8ClampedArray | null = null;
  private zoom: "fit" | 1 | 2 | 4 = "fit";
  private loupeEnabled = false;
  private cropMode = false;
  private roi: CompareRegion | null = null;
  private cropAnchor: { x: number; y: number } | null = null;

  private activePointerId: number | null = null;
  private downClientX = 0;
  private downClientY = 0;
  private pointerMoved = false;
  private lastSample: SampledPixel | null = null;
  private callbacks: CanvasInspectorCallbacks;

  constructor(container: HTMLElement, callbacks: CanvasInspectorCallbacks) {
    this.container = container;
    this.callbacks = callbacks;

    this.container.classList.add("backdrop-checker");

    this.stage = document.createElement("div");
    this.stage.className = "canvas-stage backdrop-checker";

    this.baseCanvas = document.createElement("canvas");
    this.baseCanvas.className = "canvas-layer base-layer";

    this.overlayCanvas = document.createElement("canvas");
    this.overlayCanvas.className = "canvas-layer overlay-layer";

    this.roiBoxEl = document.createElement("div");
    this.roiBoxEl.className = "roi-box hidden";

    this.stage.append(this.baseCanvas, this.overlayCanvas, this.roiBoxEl);

    this.loupeEl = document.createElement("div");
    this.loupeEl.className = "pixel-loupe hidden";

    this.loupeCanvas = document.createElement("canvas");
    this.loupeCanvas.width = 99;
    this.loupeCanvas.height = 99;
    this.loupeCanvas.className = "loupe-canvas";

    this.loupeLabel = document.createElement("div");
    this.loupeLabel.className = "loupe-label";

    this.loupeEl.append(this.loupeCanvas, this.loupeLabel);
    this.container.append(this.stage, this.loupeEl);

    this.bindPointerEvents();
  }

  setImage(rgba: Uint8ClampedArray, width: number, height: number): void {
    this.rgba = rgba;
    this.width = width;
    this.height = height;

    this.baseCanvas.width = width;
    this.baseCanvas.height = height;
    this.overlayCanvas.width = width;
    this.overlayCanvas.height = height;

    const ctx = this.baseCanvas.getContext("2d", { colorSpace: "srgb" });
    if (ctx) {
      const imgData = new ImageData(new Uint8ClampedArray(rgba), width, height);
      ctx.putImageData(imgData, 0, 0);
    }

    this.container.classList.add("has-image");
    this.clearOverlay();
    this.renderRoiBox();
    this.applyZoom();
  }

  clearImage(): void {
    this.rgba = null;
    this.width = 0;
    this.height = 0;
    this.baseCanvas.width = 0;
    this.baseCanvas.height = 0;
    this.overlayCanvas.width = 0;
    this.overlayCanvas.height = 0;
    this.container.classList.remove("has-image");
    this.roiBoxEl.classList.add("hidden");
    this.hideLoupe();
  }

  setZoom(zoom: "fit" | 1 | 2 | 4): void {
    this.zoom = zoom;
    this.applyZoom();
  }

  setBackdrop(mode: BackdropMode): void {
    const modes = ["backdrop-checker", "backdrop-gray", "backdrop-dark", "backdrop-light"];
    this.stage.classList.remove(...modes);
    this.stage.classList.add(`backdrop-${mode}`);
    this.container.classList.remove(...modes);
    this.container.classList.add(`backdrop-${mode}`);
  }

  setLoupeMode(enabled: boolean): void {
    this.loupeEnabled = enabled;
    if (enabled && this.cropMode) {
      this.cropMode = false;
      this.stage.classList.remove("crop-active");
    }
    this.stage.classList.toggle("loupe-active", enabled);
    if (!enabled) this.hideLoupe();
  }

  setCropMode(enabled: boolean): void {
    this.cropMode = enabled;
    if (enabled && this.loupeEnabled) {
      this.loupeEnabled = false;
      this.stage.classList.remove("loupe-active");
      this.hideLoupe();
    }
    this.stage.classList.toggle("crop-active", enabled);
  }

  setRoi(roi: CompareRegion | null): void {
    this.roi = roi;
    this.renderRoiBox();
  }

  clearOverlay(): void {
    const ctx = this.overlayCanvas.getContext("2d", { colorSpace: "srgb" });
    if (ctx && this.overlayCanvas.width > 0 && this.overlayCanvas.height > 0) {
      ctx.clearRect(0, 0, this.overlayCanvas.width, this.overlayCanvas.height);
    }
  }

  /**
   * Illuminate pixels owned by a specific swatch index (0..N-1) or gradient index (GRADIENT_OWNER_OFFSET + g).
   * Supports analysis dimensions smaller than display dimensions (overlay scales smoothly via CSS).
   */
  highlightOwner(
    pixelOwner: Int32Array,
    ownerWidth: number,
    ownerHeight: number,
    ownerRgba: Uint8ClampedArray,
    targetOwner: number,
  ): void {
    if (!this.rgba || ownerWidth === 0 || ownerHeight === 0) return;
    this.overlayCanvas.width = ownerWidth;
    this.overlayCanvas.height = ownerHeight;
    const ctx = this.overlayCanvas.getContext("2d", { colorSpace: "srgb" });
    if (!ctx) return;

    const total = ownerWidth * ownerHeight;
    const out = new Uint8ClampedArray(total * 4);
    const isGrad = targetOwner >= GRADIENT_OWNER_OFFSET;

    for (let i = 0; i < total; i++) {
      const p4 = i * 4;
      if (ownerRgba[p4 + 3]! < 16) continue;
      if (pixelOwner[i] === targetOwner) {
        const x = i % ownerWidth;
        const y = (i - x) / ownerWidth;
        const onBorder =
          (x > 0 && pixelOwner[i - 1] !== targetOwner) ||
          (x + 1 < ownerWidth && pixelOwner[i + 1] !== targetOwner) ||
          (y > 0 && pixelOwner[i - ownerWidth] !== targetOwner) ||
          (y + 1 < ownerHeight && pixelOwner[i + ownerWidth] !== targetOwner);
        if (onBorder) {
          out[p4] = 255;
          out[p4 + 1] = isGrad ? 205 : 255;
          out[p4 + 2] = isGrad ? 64 : 255;
          out[p4 + 3] = 220;
        }
      } else {
        out[p4] = 14;
        out[p4 + 1] = 14;
        out[p4 + 2] = 18;
        out[p4 + 3] = 186;
      }
    }

    ctx.putImageData(new ImageData(out, ownerWidth, ownerHeight), 0, 0);
  }

  /**
   * Overlay WIP color-drift heatmap:
   * - <= tolerance: subtle dimmed pass
   * - slight drift (tolerance..0.075): warm amber tint
   * - strong off-palette (>0.075): vivid crimson tint
   */
  showDriftHeatmap(driftMap: Float32Array, mapWidth: number, mapHeight: number, tolerance: number): void {
    if (!this.rgba || mapWidth === 0 || mapHeight === 0) return;
    this.overlayCanvas.width = mapWidth;
    this.overlayCanvas.height = mapHeight;
    const ctx = this.overlayCanvas.getContext("2d", { colorSpace: "srgb" });
    if (!ctx) return;

    const total = mapWidth * mapHeight;
    const out = new Uint8ClampedArray(total * 4);

    for (let i = 0; i < total; i++) {
      const d = driftMap[i]!;
      if (d < 0) continue;
      const p4 = i * 4;
      if (d <= tolerance) {
        out[p4] = 18;
        out[p4 + 1] = 24;
        out[p4 + 2] = 22;
        out[p4 + 3] = 115;
      } else if (d <= 0.075) {
        out[p4] = 245;
        out[p4 + 1] = 158;
        out[p4 + 2] = 11;
        out[p4 + 3] = 155;
      } else {
        out[p4] = 239;
        out[p4 + 1] = 45;
        out[p4 + 2] = 86;
        out[p4 + 3] = 185;
      }
    }

    ctx.putImageData(new ImageData(out, mapWidth, mapHeight), 0, 0);
  }

  private renderRoiBox(): void {
    if (!this.roi || this.width === 0 || this.height === 0) {
      this.roiBoxEl.classList.add("hidden");
      return;
    }
    const leftPct = (this.roi.x / this.width) * 100;
    const topPct = (this.roi.y / this.height) * 100;
    const widthPct = (this.roi.width / this.width) * 100;
    const heightPct = (this.roi.height / this.height) * 100;

    this.roiBoxEl.style.left = `${leftPct}%`;
    this.roiBoxEl.style.top = `${topPct}%`;
    this.roiBoxEl.style.width = `${widthPct}%`;
    this.roiBoxEl.style.height = `${heightPct}%`;
    this.roiBoxEl.classList.remove("hidden");
  }

  private applyZoom(): void {
    if (this.width === 0 || this.height === 0) return;

    if (this.zoom === "fit") {
      this.stage.style.width = "";
      this.stage.style.height = "";
      this.stage.classList.add("zoom-fit");
      this.stage.classList.remove("zoom-pixelated");
    } else {
      const w = Math.round(this.width * this.zoom);
      const h = Math.round(this.height * this.zoom);
      this.stage.style.width = `${w}px`;
      this.stage.style.height = `${h}px`;
      this.stage.classList.remove("zoom-fit");
      this.stage.classList.toggle("zoom-pixelated", this.zoom >= 2);
    }
  }

  private imageCoordsAtClientPoint(clientX: number, clientY: number, clamp = false): { x: number; y: number } | null {
    if (this.width === 0 || this.height === 0) return null;
    const rect = this.baseCanvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    let nx = (clientX - rect.left) / rect.width;
    let ny = (clientY - rect.top) / rect.height;
    if (!clamp && (nx < 0 || nx >= 1 || ny < 0 || ny >= 1)) return null;
    nx = Math.min(1, Math.max(0, nx));
    ny = Math.min(1, Math.max(0, ny));

    const x = Math.min(this.width - 1, Math.max(0, Math.floor(nx * this.width)));
    const y = Math.min(this.height - 1, Math.max(0, Math.floor(ny * this.height)));
    return { x, y };
  }

  private sampleAtClientPoint(clientX: number, clientY: number): SampledPixel | null {
    if (!this.rgba) return null;
    const pt = this.imageCoordsAtClientPoint(clientX, clientY, false);
    if (!pt) return null;
    const p4 = (pt.y * this.width + pt.x) * 4;
    const rgb: RGB = {
      r: this.rgba[p4]!,
      g: this.rgba[p4 + 1]!,
      b: this.rgba[p4 + 2]!,
    };
    return {
      x: pt.x,
      y: pt.y,
      rgb,
      hex: rgbToHex(rgb),
      alpha: this.rgba[p4 + 3]!,
    };
  }

  private renderLoupe(sample: SampledPixel, clientX: number, clientY: number, isTouch: boolean): void {
    if (!this.rgba) return;
    const ctx = this.loupeCanvas.getContext("2d", { colorSpace: "srgb" });
    if (!ctx) return;

    const half = 4;
    const cell = 11; // 9 * 11 = 99px

    ctx.clearRect(0, 0, 99, 99);
    for (let dy = -half; dy <= half; dy++) {
      for (let dx = -half; dx <= half; dx++) {
        const px = sample.x + dx;
        const py = sample.y + dy;
        const gx = (dx + half) * cell;
        const gy = (dy + half) * cell;

        if (px < 0 || py < 0 || px >= this.width || py >= this.height) {
          ctx.fillStyle = (dx + dy) % 2 === 0 ? "#d4d4d8" : "#a1a1aa";
          ctx.fillRect(gx, gy, cell, cell);
          continue;
        }
        const p4 = (py * this.width + px) * 4;
        const a = this.rgba[p4 + 3]! / 255;
        if (a < 1) {
          ctx.fillStyle = (dx + dy) % 2 === 0 ? "#e4e4e7" : "#c4c4cc";
          ctx.fillRect(gx, gy, cell, cell);
        }
        ctx.fillStyle = `rgba(${this.rgba[p4]},${this.rgba[p4 + 1]},${this.rgba[p4 + 2]},${a})`;
        ctx.fillRect(gx, gy, cell, cell);
      }
    }

    ctx.strokeStyle = "rgba(0,0,0,0.8)";
    ctx.lineWidth = 2;
    ctx.strokeRect(half * cell - 1, half * cell - 1, cell + 2, cell + 2);
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1;
    ctx.strokeRect(half * cell, half * cell, cell, cell);

    this.loupeLabel.textContent = sample.hex;
    this.loupeLabel.style.backgroundColor = sample.hex;
    this.loupeLabel.style.color = contrastInk(sample.rgb);

    const cRect = this.container.getBoundingClientRect();
    const pos = computeLoupePosition(
      clientX,
      clientY,
      cRect.left,
      cRect.top,
      cRect.width,
      this.container.scrollLeft,
      this.container.scrollTop,
      isTouch,
    );

    this.loupeEl.style.transform = `translate(${pos.left}px, ${pos.top}px)`;
    this.loupeEl.classList.remove("hidden");
  }

  private hideLoupe(): void {
    this.loupeEl.classList.add("hidden");
  }

  private bindPointerEvents(): void {
    this.stage.addEventListener("pointerdown", (e) => {
      if (!this.rgba) return;
      if (e.button !== 0 && e.pointerType === "mouse") return;

      this.downClientX = e.clientX;
      this.downClientY = e.clientY;
      this.pointerMoved = false;

      // Crop ROI drag mode
      if (this.cropMode) {
        const pt = this.imageCoordsAtClientPoint(e.clientX, e.clientY, true);
        if (!pt) return;
        this.activePointerId = e.pointerId;
        this.cropAnchor = pt;
        try {
          this.stage.setPointerCapture(e.pointerId);
        } catch {
          // Ignore if unsupported
        }
        this.roi = { x: pt.x, y: pt.y, width: 1, height: 1 };
        this.renderRoiBox();
        return;
      }

      this.activePointerId = e.pointerId;
      const sample = this.sampleAtClientPoint(e.clientX, e.clientY);
      this.lastSample = sample;

      // Only capture pointer & show drag-loupe when Loupe mode is explicitly enabled!
      // When Loupe is off, touch gestures stay free for native iPad scrolling & pinch-zoom.
      if (this.loupeEnabled) {
        try {
          this.stage.setPointerCapture(e.pointerId);
        } catch {
          // Ignore if unsupported
        }
        if (sample) {
          this.renderLoupe(sample, e.clientX, e.clientY, e.pointerType === "touch");
          this.callbacks.onPixelHover(sample);
        }
      }
    });

    this.stage.addEventListener("pointermove", (e) => {
      if (!this.rgba) return;
      const isActive = this.activePointerId === e.pointerId;

      if (isActive && this.cropMode && this.cropAnchor) {
        const pt = this.imageCoordsAtClientPoint(e.clientX, e.clientY, true);
        if (!pt) return;
        const x0 = Math.min(this.cropAnchor.x, pt.x);
        const y0 = Math.min(this.cropAnchor.y, pt.y);
        const x1 = Math.max(this.cropAnchor.x, pt.x);
        const y1 = Math.max(this.cropAnchor.y, pt.y);
        this.roi = { x: x0, y: y0, width: Math.max(1, x1 - x0 + 1), height: Math.max(1, y1 - y0 + 1) };
        this.renderRoiBox();
        return;
      }

      if (isActive) {
        const dist = Math.hypot(e.clientX - this.downClientX, e.clientY - this.downClientY);
        if (dist > 7) this.pointerMoved = true;
      }

      const sample = this.sampleAtClientPoint(e.clientX, e.clientY);
      if (this.loupeEnabled && (isActive || e.pointerType === "mouse")) {
        if (sample) {
          this.lastSample = sample;
          this.renderLoupe(sample, e.clientX, e.clientY, e.pointerType === "touch");
          this.callbacks.onPixelHover(sample);
        }
      } else if (!this.loupeEnabled && e.pointerType === "mouse") {
        this.callbacks.onPixelHover(sample);
      }
    });

    const finishPointer = (e: PointerEvent) => {
      if (this.activePointerId !== e.pointerId) return;
      this.activePointerId = null;

      if (this.cropMode && this.cropAnchor) {
        this.cropAnchor = null;
        if (this.roi && (this.roi.width < 12 || this.roi.height < 12)) {
          // Tiny accidental tap clears the ROI crop
          this.roi = null;
          this.renderRoiBox();
        }
        this.callbacks.onRoiChange?.(this.roi);
        return;
      }

      const sample = this.sampleAtClientPoint(e.clientX, e.clientY) ?? this.lastSample;
      this.hideLoupe();
      this.callbacks.onPixelHover(null);
      if (sample && (this.loupeEnabled || !this.pointerMoved)) {
        this.callbacks.onPixelPick(sample);
      }
    };

    this.stage.addEventListener("pointerup", finishPointer);
    this.stage.addEventListener("pointercancel", () => {
      this.activePointerId = null;
      this.cropAnchor = null;
      this.hideLoupe();
      this.callbacks.onPixelHover(null);
    });
    this.stage.addEventListener("pointerleave", (e) => {
      if (e.pointerType === "mouse" && this.activePointerId === null) {
        this.hideLoupe();
        this.callbacks.onPixelHover(null);
      }
    });
  }
}

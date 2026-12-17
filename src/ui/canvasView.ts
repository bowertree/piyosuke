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
}

/**
 * Interactive artwork inspector canvas supporting:
 * - Region highlight masks for flat swatches and gradients
 * - WIP drift heatmap overlay
 * - Touch / Apple Pencil / mouse 9x9 pixel loupe (offset above finger on touch)
 * - Zoom modes (fit, 1x, 2x, 4x) and artist-friendly backdrops
 */
export class CanvasInspector {
  private container: HTMLElement;
  private stage: HTMLDivElement;
  private baseCanvas: HTMLCanvasElement;
  private overlayCanvas: HTMLCanvasElement;
  private loupeEl: HTMLDivElement;
  private loupeCanvas: HTMLCanvasElement;
  private loupeLabel: HTMLDivElement;

  private width = 0;
  private height = 0;
  private rgba: Uint8ClampedArray | null = null;
  private zoom: "fit" | 1 | 2 | 4 = "fit";
  private loupeEnabled = false;
  private activePointerId: number | null = null;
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

    this.stage.append(this.baseCanvas, this.overlayCanvas);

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

    const ctx = this.baseCanvas.getContext("2d");
    if (ctx) {
      const imgData = new ImageData(new Uint8ClampedArray(rgba), width, height);
      ctx.putImageData(imgData, 0, 0);
    }

    this.container.classList.add("has-image");
    this.clearOverlay();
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
    this.stage.classList.toggle("loupe-active", enabled);
    if (!enabled) this.hideLoupe();
  }

  clearOverlay(): void {
    const ctx = this.overlayCanvas.getContext("2d");
    if (ctx && this.width > 0 && this.height > 0) {
      ctx.clearRect(0, 0, this.width, this.height);
    }
  }

  /**
   * Illuminate pixels owned by a specific swatch index (0..N-1) or gradient index (GRADIENT_OWNER_OFFSET + g).
   */
  highlightOwner(pixelOwner: Int32Array, targetOwner: number): void {
    if (!this.rgba || this.width === 0 || this.height === 0) return;
    const ctx = this.overlayCanvas.getContext("2d");
    if (!ctx) return;

    const total = this.width * this.height;
    const out = new Uint8ClampedArray(total * 4);
    const isGrad = targetOwner >= GRADIENT_OWNER_OFFSET;

    for (let i = 0; i < total; i++) {
      const p4 = i * 4;
      if (this.rgba[p4 + 3]! < 16) continue;
      if (pixelOwner[i] === targetOwner) {
        // Keep matching pixel vivid; subtle rim accent on boundary pixels
        const x = i % this.width;
        const y = (i - x) / this.width;
        const onBorder =
          (x > 0 && pixelOwner[i - 1] !== targetOwner) ||
          (x + 1 < this.width && pixelOwner[i + 1] !== targetOwner) ||
          (y > 0 && pixelOwner[i - this.width] !== targetOwner) ||
          (y + 1 < this.height && pixelOwner[i + this.width] !== targetOwner);
        if (onBorder) {
          out[p4] = isGrad ? 255 : 255;
          out[p4 + 1] = isGrad ? 205 : 255;
          out[p4 + 2] = isGrad ? 64 : 255;
          out[p4 + 3] = 220;
        }
      } else {
        // Dim non-matching artwork so the highlighted regions pop unmistakably
        out[p4] = 14;
        out[p4 + 1] = 14;
        out[p4 + 2] = 18;
        out[p4 + 3] = 186;
      }
    }

    ctx.putImageData(new ImageData(out, this.width, this.height), 0, 0);
  }

  /**
   * Overlay WIP color-drift heatmap:
   * - <= tolerance: subtle dimmed pass
   * - slight drift (tolerance..0.075): warm amber tint
   * - strong off-palette (>0.075): vivid crimson tint
   */
  showDriftHeatmap(driftMap: Float32Array, tolerance: number): void {
    if (!this.rgba || this.width === 0 || this.height === 0) return;
    const ctx = this.overlayCanvas.getContext("2d");
    if (!ctx) return;

    const total = this.width * this.height;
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

    ctx.putImageData(new ImageData(out, this.width, this.height), 0, 0);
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

  private sampleAtClientPoint(clientX: number, clientY: number): SampledPixel | null {
    if (!this.rgba || this.width === 0 || this.height === 0) return null;
    const rect = this.baseCanvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;

    const nx = (clientX - rect.left) / rect.width;
    const ny = (clientY - rect.top) / rect.height;
    if (nx < 0 || nx >= 1 || ny < 0 || ny >= 1) return null;

    const x = Math.min(this.width - 1, Math.max(0, Math.floor(nx * this.width)));
    const y = Math.min(this.height - 1, Math.max(0, Math.floor(ny * this.height)));
    const p4 = (y * this.width + x) * 4;
    const rgb: RGB = {
      r: this.rgba[p4]!,
      g: this.rgba[p4 + 1]!,
      b: this.rgba[p4 + 2]!,
    };
    return {
      x,
      y,
      rgb,
      hex: rgbToHex(rgb),
      alpha: this.rgba[p4 + 3]!,
    };
  }

  private renderLoupe(sample: SampledPixel, clientX: number, clientY: number, isTouch: boolean): void {
    if (!this.rgba) return;
    const ctx = this.loupeCanvas.getContext("2d");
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

    // Crisp crosshair around center pixel
    ctx.strokeStyle = "rgba(0,0,0,0.8)";
    ctx.lineWidth = 2;
    ctx.strokeRect(half * cell - 1, half * cell - 1, cell + 2, cell + 2);
    ctx.strokeStyle = "#ffffff";
    ctx.lineWidth = 1;
    ctx.strokeRect(half * cell, half * cell, cell, cell);

    this.loupeLabel.textContent = sample.hex;
    this.loupeLabel.style.backgroundColor = sample.hex;
    this.loupeLabel.style.color = contrastInk(sample.rgb);

    // Position inside container, offset upward on touch so finger/Pencil never obscures the crosshair
    const cRect = this.container.getBoundingClientRect();
    const relX = clientX - cRect.left;
    const relY = clientY - cRect.top;
    const loupeW = 108;
    const loupeH = 132;
    const yOffset = isTouch ? -loupeH - 36 : -loupeH - 18;

    let left = relX - loupeW / 2;
    let top = relY + yOffset;
    if (left < 8) left = 8;
    if (left + loupeW > cRect.width - 8) left = Math.max(8, cRect.width - loupeW - 8);
    if (top < 8) top = relY + 24;

    this.loupeEl.style.transform = `translate(${Math.round(left)}px, ${Math.round(top)}px)`;
    this.loupeEl.classList.remove("hidden");
  }

  private hideLoupe(): void {
    this.loupeEl.classList.add("hidden");
  }

  private bindPointerEvents(): void {
    this.stage.addEventListener("pointerdown", (e) => {
      if (!this.rgba) return;
      // Only engage loupe drag if loupe mode is on OR primary button / touch on canvas
      if (e.button !== 0 && e.pointerType === "mouse") return;
      this.activePointerId = e.pointerId;
      this.pointerMoved = false;
      try {
        this.stage.setPointerCapture(e.pointerId);
      } catch {
        // Ignore if capture unsupported
      }
      const sample = this.sampleAtClientPoint(e.clientX, e.clientY);
      this.lastSample = sample;
      if (sample && (this.loupeEnabled || e.pointerType !== "mouse")) {
        this.renderLoupe(sample, e.clientX, e.clientY, e.pointerType === "touch");
        this.callbacks.onPixelHover(sample);
      }
    });

    this.stage.addEventListener("pointermove", (e) => {
      if (!this.rgba) return;
      const sample = this.sampleAtClientPoint(e.clientX, e.clientY);
      const isDragging = this.activePointerId === e.pointerId;
      if (isDragging) this.pointerMoved = true;

      if (sample && (isDragging || (this.loupeEnabled && e.pointerType === "mouse"))) {
        this.lastSample = sample;
        this.renderLoupe(sample, e.clientX, e.clientY, e.pointerType === "touch");
        this.callbacks.onPixelHover(sample);
      } else if (!isDragging && !this.loupeEnabled) {
        this.hideLoupe();
      }
    });

    const finishPointer = (e: PointerEvent) => {
      if (this.activePointerId !== e.pointerId) return;
      this.activePointerId = null;
      const sample = this.sampleAtClientPoint(e.clientX, e.clientY) ?? this.lastSample;
      this.hideLoupe();
      this.callbacks.onPixelHover(null);
      if (sample && (this.loupeEnabled || !this.pointerMoved || e.pointerType !== "mouse")) {
        this.callbacks.onPixelPick(sample);
      }
    };

    this.stage.addEventListener("pointerup", finishPointer);
    this.stage.addEventListener("pointercancel", () => {
      this.activePointerId = null;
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

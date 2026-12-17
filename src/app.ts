import {
  formatChickenSmoothieBBCode,
  formatHexList,
  readAco,
  writeAcoV1,
} from "./core/aco.ts";
import { compareWipAgainstReference, type ComparisonResult } from "./core/compare.ts";
import { generateDemoCharacter } from "./core/demo.ts";
import {
  extractPaletteAndGradients,
  GRADIENT_OWNER_OFFSET,
  sampleGradientSwatches,
  type DetectedGradient,
  type ExtractedSwatch,
  type ExtractionResult,
} from "./core/extract.ts";
import { contrastInk, parseHex, rgbToHex, rgbToOklab, type RGB } from "./core/oklab.ts";
import { CanvasInspector, type BackdropMode, type SampledPixel } from "./ui/canvasView.ts";

interface LoadedImage {
  name: string;
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
}

type AppMode = "extract" | "compare";

const MAX_ANALYSIS_DIM = 768;

class PiyosukeApp {
  private mode: AppMode = "extract";
  private refImage: LoadedImage | null = null;
  private wipImage: LoadedImage | null = null;

  private extraction: ExtractionResult | null = null;
  private swatches: ExtractedSwatch[] = [];
  private gradients: DetectedGradient[] = [];
  private comparison: ComparisonResult | null = null;

  private mergeTolerance = 0.022;
  private compareTolerance = 0.032;
  private showHeatmap = true;
  private lockedHighlightOwner: number | null = null;
  private loupeMode = false;
  private backdrop: BackdropMode = "checker";
  private zoom: "fit" | 1 | 2 | 4 = "fit";

  private inspector!: CanvasInspector;
  private toastTimer: number | null = null;

  // Key DOM refs
  private elModeExtract!: HTMLButtonElement;
  private elModeCompare!: HTMLButtonElement;
  private elThemeBtn!: HTMLButtonElement;
  private elHelpBtn!: HTMLButtonElement;
  private elHelpModal!: HTMLDivElement;

  private elCanvasTitle!: HTMLElement;
  private elCanvasViewport!: HTMLDivElement;
  private elDropzone!: HTMLDivElement;
  private elDropzoneTitle!: HTMLElement;
  private elDropzoneDesc!: HTMLElement;
  private elReplaceImageBtn!: HTMLButtonElement;
  private elLoadDemoBtn!: HTMLButtonElement;
  private elLoadAcoBtn!: HTMLButtonElement;
  private elFileInput!: HTMLInputElement;
  private elAcoInput!: HTMLInputElement;
  private elWipFileInput!: HTMLInputElement;
  private elCanvasFooterInfo!: HTMLElement;
  private elLiveSample!: HTMLElement;
  private elLoupeBtn!: HTMLButtonElement;
  private elHeatmapBtn!: HTMLButtonElement;
  private elClearHighlightBtn!: HTMLButtonElement;

  private elExtractRail!: HTMLDivElement;
  private elCompareRail!: HTMLDivElement;
  private elExportAcoBtn!: HTMLButtonElement;
  private elCopyHexBtn!: HTMLButtonElement;
  private elCopyBbBtn!: HTMLButtonElement;
  private elSwatchCount!: HTMLElement;
  private elGradientCount!: HTMLElement;
  private elSwatchGrid!: HTMLDivElement;
  private elGradientList!: HTMLDivElement;
  private elTolSlider!: HTMLInputElement;
  private elTolLabel!: HTMLElement;
  private elAddHexForm!: HTMLFormElement;
  private elAddHexInput!: HTMLInputElement;
  private elCompareBody!: HTMLDivElement;
  private elToast!: HTMLDivElement;

  mount(): void {
    this.initTheme();
    this.cacheDom();
    this.inspector = new CanvasInspector(this.elCanvasViewport, {
      onPixelHover: (sample) => this.handlePixelHover(sample),
      onPixelPick: (sample) => this.handlePixelPick(sample),
    });
    this.bindEvents();
    this.registerServiceWorker();
    this.renderAll();
  }

  private initTheme(): void {
    const saved = localStorage.getItem("piyosuke-theme");
    const prefersDark = window.matchMedia?.("(prefers-color-scheme: dark)").matches;
    const theme = saved ?? (prefersDark ? "dark" : "light");
    document.documentElement.setAttribute("data-theme", theme);
  }

  private cacheDom(): void {
    const $ = <T extends HTMLElement>(id: string) => document.getElementById(id) as T;
    this.elModeExtract = $("tab-extract");
    this.elModeCompare = $("tab-compare");
    this.elThemeBtn = $("btn-theme");
    this.elHelpBtn = $("btn-help");
    this.elHelpModal = $("help-modal");

    this.elCanvasTitle = $("canvas-title");
    this.elCanvasViewport = $("canvas-viewport");
    this.elDropzone = $("dropzone");
    this.elDropzoneTitle = $("dropzone-title");
    this.elDropzoneDesc = $("dropzone-desc");
    this.elReplaceImageBtn = $("btn-replace-image");
    this.elLoadDemoBtn = $("btn-load-demo");
    this.elLoadAcoBtn = $("btn-load-aco");
    this.elFileInput = $("file-input");
    this.elAcoInput = $("aco-input");
    this.elWipFileInput = $("wip-file-input");
    this.elCanvasFooterInfo = $("canvas-footer-info");
    this.elLiveSample = $("live-sample");
    this.elLoupeBtn = $("btn-loupe");
    this.elHeatmapBtn = $("btn-heatmap");
    this.elClearHighlightBtn = $("btn-clear-highlight");

    this.elExtractRail = $("rail-extract");
    this.elCompareRail = $("rail-compare");
    this.elExportAcoBtn = $("btn-export-aco");
    this.elCopyHexBtn = $("btn-copy-hex");
    this.elCopyBbBtn = $("btn-copy-bbcode");
    this.elSwatchCount = $("swatch-count");
    this.elGradientCount = $("gradient-count");
    this.elSwatchGrid = $("swatch-grid");
    this.elGradientList = $("gradient-list");
    this.elTolSlider = $("tol-slider");
    this.elTolLabel = $("tol-label");
    this.elAddHexForm = $("add-hex-form");
    this.elAddHexInput = $("add-hex-input");
    this.elCompareBody = $("compare-body");
    this.elToast = $("toast");
  }

  private bindEvents(): void {
    this.elModeExtract.addEventListener("click", () => this.setMode("extract"));
    this.elModeCompare.addEventListener("click", () => this.setMode("compare"));

    this.elThemeBtn.addEventListener("click", () => {
      const next = document.documentElement.getAttribute("data-theme") === "dark" ? "light" : "dark";
      document.documentElement.setAttribute("data-theme", next);
      localStorage.setItem("piyosuke-theme", next);
      this.elThemeBtn.textContent = next === "dark" ? "☀ Light" : "☾ Dark";
    });
    this.elThemeBtn.textContent =
      document.documentElement.getAttribute("data-theme") === "dark" ? "☀ Light" : "☾ Dark";

    this.elHelpBtn.addEventListener("click", () => this.elHelpModal.classList.remove("hidden"));
    document.getElementById("btn-help-close")?.addEventListener("click", () => {
      this.elHelpModal.classList.add("hidden");
    });
    this.elHelpModal.addEventListener("click", (e) => {
      if (e.target === this.elHelpModal) this.elHelpModal.classList.add("hidden");
    });

    // Image loading controls
    document.getElementById("btn-choose-file")?.addEventListener("click", () => {
      if (this.mode === "compare" && this.refImage) {
        this.elWipFileInput.click();
      } else {
        this.elFileInput.click();
      }
    });
    document.getElementById("btn-replace-image")?.addEventListener("click", () => {
      if (this.mode === "compare") {
        this.elWipFileInput.click();
      } else {
        this.elFileInput.click();
      }
    });
    document.getElementById("btn-paste-image")?.addEventListener("click", () => this.pasteFromClipboard());
    this.elLoadDemoBtn.addEventListener("click", () => this.loadDemo(this.mode === "compare"));
    this.elLoadAcoBtn.addEventListener("click", () => this.elAcoInput.click());

    this.elFileInput.addEventListener("change", () => {
      const file = this.elFileInput.files?.[0];
      if (file) void this.loadImageFile(file, "ref");
      this.elFileInput.value = "";
    });
    this.elWipFileInput.addEventListener("change", () => {
      const file = this.elWipFileInput.files?.[0];
      if (file) void this.loadImageFile(file, "wip");
      this.elWipFileInput.value = "";
    });
    this.elAcoInput.addEventListener("change", () => {
      const file = this.elAcoInput.files?.[0];
      if (file) void this.importAcoFile(file);
      this.elAcoInput.value = "";
    });

    // Drag & drop anywhere on the viewport
    const onDrag = (e: DragEvent) => {
      e.preventDefault();
      this.elDropzone.classList.add("drag-over");
    };
    const onDragLeave = () => this.elDropzone.classList.remove("drag-over");
    this.elCanvasViewport.addEventListener("dragover", onDrag);
    this.elCanvasViewport.addEventListener("dragleave", onDragLeave);
    this.elCanvasViewport.addEventListener("drop", (e) => {
      e.preventDefault();
      this.elDropzone.classList.remove("drag-over");
      const file = e.dataTransfer?.files?.[0];
      if (!file) return;
      if (file.name.toLowerCase().endsWith(".aco")) {
        void this.importAcoFile(file);
      } else if (file.type.startsWith("image/")) {
        void this.loadImageFile(file, this.mode === "compare" && this.refImage ? "wip" : "ref");
      }
    });

    // Global paste shortcut (Cmd+V / Ctrl+V)
    window.addEventListener("paste", (e) => {
      if (document.activeElement instanceof HTMLInputElement) return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of items) {
        if (item.type.startsWith("image/")) {
          const blob = item.getAsFile();
          if (blob) {
            e.preventDefault();
            void this.loadImageFile(blob, this.mode === "compare" && this.refImage ? "wip" : "ref");
            return;
          }
        }
      }
    });

    // Canvas toolbar: zoom, backdrop, loupe, heatmap
    document.querySelectorAll<HTMLButtonElement>("[data-zoom]").forEach((btn) => {
      btn.addEventListener("click", () => {
        const val = btn.dataset.zoom!;
        this.zoom = val === "fit" ? "fit" : (Number(val) as 1 | 2 | 4);
        this.inspector.setZoom(this.zoom);
        document.querySelectorAll("[data-zoom]").forEach((b) => b.classList.toggle("btn-active", b === btn));
      });
    });

    document.querySelectorAll<HTMLButtonElement>("[data-backdrop]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.backdrop = btn.dataset.backdrop as BackdropMode;
        this.inspector.setBackdrop(this.backdrop);
        document.querySelectorAll("[data-backdrop]").forEach((b) => b.classList.toggle("btn-active", b === btn));
      });
    });

    this.elLoupeBtn.addEventListener("click", () => {
      this.loupeMode = !this.loupeMode;
      this.inspector.setLoupeMode(this.loupeMode);
      this.elLoupeBtn.classList.toggle("btn-active", this.loupeMode);
      if (this.loupeMode) {
        this.showToast("Loupe active — drag/tap image to sample & add color");
      }
    });

    this.elHeatmapBtn.addEventListener("click", () => {
      this.showHeatmap = !this.showHeatmap;
      this.elHeatmapBtn.classList.toggle("btn-active", this.showHeatmap);
      this.syncCanvasOverlay();
    });

    this.elClearHighlightBtn.addEventListener("click", () => {
      this.lockedHighlightOwner = null;
      this.syncCanvasOverlay();
      this.renderPaletteLists();
    });

    // Sensitivity slider
    this.elTolSlider.addEventListener("input", () => {
      this.mergeTolerance = Number(this.elTolSlider.value) / 1000;
      this.elTolLabel.textContent = this.mergeTolerance.toFixed(3);
    });
    this.elTolSlider.addEventListener("change", () => {
      this.runExtraction();
    });

    // Manual hex add
    this.elAddHexForm.addEventListener("submit", (e) => {
      e.preventDefault();
      const rgb = parseHex(this.elAddHexInput.value);
      if (!rgb) {
        this.showToast("Enter a 6-digit hex like #FF6699");
        return;
      }
      this.addCustomSwatch(rgb);
      this.elAddHexInput.value = "";
    });

    // Exports
    this.elExportAcoBtn.addEventListener("click", () => this.downloadAco());
    this.elCopyHexBtn.addEventListener("click", () => this.copyHexExport());
    this.elCopyBbBtn.addEventListener("click", () => this.copyBbcodeExport());
  }

  private setMode(mode: AppMode): void {
    this.mode = mode;
    this.lockedHighlightOwner = null;
    this.elModeExtract.classList.toggle("active", mode === "extract");
    this.elModeCompare.classList.toggle("active", mode === "compare");
    this.elExtractRail.classList.toggle("hidden", mode !== "extract");
    this.elCompareRail.classList.toggle("hidden", mode !== "compare");
    this.elHeatmapBtn.classList.toggle("hidden", mode !== "compare");

    if (mode === "compare" && this.wipImage && this.refImage) {
      this.runComparison();
    }
    this.syncCanvasImage();
    this.renderAll();
  }

  private async pasteFromClipboard(): Promise<void> {
    if (!navigator.clipboard?.read) {
      this.showToast("Press Cmd/Ctrl+V or use Choose Image");
      return;
    }
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const imgType = item.types.find((t) => t.startsWith("image/"));
        if (imgType) {
          const blob = await item.getType(imgType);
          await this.loadImageFile(blob, this.mode === "compare" && this.refImage ? "wip" : "ref");
          return;
        }
      }
      this.showToast("No image found on clipboard");
    } catch {
      this.showToast("Clipboard blocked — press Cmd/Ctrl+V or pick a file");
    }
  }

  private async loadImageFile(file: Blob, target: "ref" | "wip"): Promise<void> {
    try {
      const bitmap = await createImageBitmap(file);
      const scale = Math.min(1, MAX_ANALYSIS_DIM / Math.max(bitmap.width, bitmap.height));
      const w = Math.max(1, Math.round(bitmap.width * scale));
      const h = Math.max(1, Math.round(bitmap.height * scale));

      const off = document.createElement("canvas");
      off.width = w;
      off.height = h;
      const ctx = off.getContext("2d")!;
      ctx.imageSmoothingEnabled = scale < 1;
      ctx.drawImage(bitmap, 0, 0, w, h);
      bitmap.close();

      const data = ctx.getImageData(0, 0, w, h).data;
      const name = file instanceof File ? file.name.replace(/\.[^.]+$/, "") : "pasted-artwork";
      const loaded: LoadedImage = { name, width: w, height: h, rgba: data };

      if (target === "ref") {
        this.refImage = loaded;
        this.lockedHighlightOwner = null;
        this.runExtraction();
        if (this.wipImage) this.runComparison();
        this.showToast(`Loaded ${name} (${w}×${h})`);
      } else {
        this.wipImage = loaded;
        this.runComparison();
        this.showToast(`Loaded WIP ${name} (${w}×${h})`);
      }
      this.syncCanvasImage();
      this.renderAll();
    } catch {
      this.showToast("Could not decode image file");
    }
  }

  private loadDemo(driftedWip: boolean): void {
    if (!driftedWip) {
      const demo = generateDemoCharacter(false);
      this.refImage = {
        name: "demo-character",
        width: demo.width,
        height: demo.height,
        rgba: demo.rgba,
      };
      this.lockedHighlightOwner = null;
      this.runExtraction();
      if (this.wipImage) this.runComparison();
      this.syncCanvasImage();
      this.renderAll();
      this.showToast("Loaded demo character reference");
    } else {
      if (!this.refImage) {
        this.loadDemo(false);
      }
      const wip = generateDemoCharacter(true);
      this.wipImage = {
        name: "demo-wip-drifted",
        width: wip.width,
        height: wip.height,
        rgba: wip.rgba,
      };
      this.runComparison();
      this.syncCanvasImage();
      this.renderAll();
      this.showToast("Loaded demo WIP with intentional color drift");
    }
  }

  private async importAcoFile(file: File): Promise<void> {
    try {
      const buf = await file.arrayBuffer();
      const colors = readAco(buf);
      if (colors.length === 0) {
        this.showToast("No RGB swatches found in .aco file");
        return;
      }
      const existingHex = new Set(this.swatches.map((s) => s.hex));
      let added = 0;
      for (const rgb of colors) {
        const hex = rgbToHex(rgb);
        if (existingHex.has(hex)) continue;
        existingHex.add(hex);
        this.swatches.push({
          id: `custom-${Date.now()}-${added}`,
          rgb,
          hex,
          lab: rgbToOklab(rgb.r, rgb.g, rgb.b),
          pixelCount: 0,
          coverage: 0,
          role: "custom",
          included: true,
        });
        added++;
      }
      this.renderAll();
      this.showToast(`Imported ${added} swatches from ${file.name}`);
    } catch {
      this.showToast("Failed to read .aco file");
    }
  }

  private runExtraction(): void {
    if (!this.refImage) return;
    const customSwatches = this.swatches.filter((s) => s.role === "custom");
    const res = extractPaletteAndGradients(this.refImage.rgba, this.refImage.width, this.refImage.height, {
      mergeTolerance: this.mergeTolerance,
    });
    this.extraction = res;
    this.swatches = [...res.swatches, ...customSwatches];
    this.gradients = res.gradients;
    if (this.wipImage) this.runComparison();
    this.syncCanvasOverlay();
    this.renderAll();
  }

  private runComparison(): void {
    if (!this.wipImage) {
      this.comparison = null;
      return;
    }
    this.comparison = compareWipAgainstReference(
      this.wipImage.rgba,
      this.wipImage.width,
      this.wipImage.height,
      this.swatches,
      this.gradients,
      this.compareTolerance,
    );
  }

  private syncCanvasImage(): void {
    const isCompare = this.mode === "compare";
    this.elReplaceImageBtn.textContent = isCompare ? "Open WIP…" : "Open Image…";
    const active = isCompare ? this.wipImage : this.refImage;
    if (active) {
      this.elDropzone.classList.add("hidden");
      this.inspector.setImage(active.rgba, active.width, active.height);
      this.elCanvasTitle.textContent = isCompare ? `WIP Canvas — ${active.name}` : `Reference — ${active.name}`;
      this.elCanvasFooterInfo.textContent = `${active.width}×${active.height}px · Drag/tap to inspect pixels`;
      this.syncCanvasOverlay();
    } else {
      this.inspector.clearImage();
      this.elDropzone.classList.remove("hidden");
      this.elDropzoneTitle.textContent = isCompare ? "Load your new WIP canvas" : "Load a character reference";
      this.elDropzoneDesc.textContent = isCompare
        ? "Drop, paste, or pick a screenshot of your new Oekaki canvas to spot off-palette drift and missing swatches."
        : "Drop, paste, or pick an existing artwork to extract exact flat hex codes & gradients for ChickenPaint Oekaki.";
      this.elLoadDemoBtn.textContent = isCompare ? "Try Demo WIP" : "Try Demo Character";
      this.elLoadAcoBtn.classList.toggle("hidden", isCompare);
      this.elCanvasTitle.textContent = isCompare ? "WIP Canvas (Compare Mode)" : "Reference Artwork";
      this.elCanvasFooterInfo.textContent = "Drop, paste, or choose a PNG/JPG/WebP";
    }
  }

  private syncCanvasOverlay(): void {
    this.elClearHighlightBtn.classList.toggle("hidden", this.lockedHighlightOwner === null);
    if (this.mode === "compare") {
      if (this.comparison && this.showHeatmap) {
        this.inspector.showDriftHeatmap(this.comparison.driftMap, this.compareTolerance);
      } else {
        this.inspector.clearOverlay();
      }
      return;
    }

    if (this.extraction && this.lockedHighlightOwner !== null) {
      this.inspector.highlightOwner(this.extraction.pixelOwner, this.lockedHighlightOwner);
    } else {
      this.inspector.clearOverlay();
    }
  }

  private handlePixelHover(sample: SampledPixel | null): void {
    if (!sample) {
      this.elLiveSample.innerHTML = "";
      return;
    }
    this.elLiveSample.innerHTML = `<span class="sample-dot" style="background:${sample.hex}"></span>${sample.hex} (${sample.x}, ${sample.y})`;
  }

  private handlePixelPick(sample: SampledPixel): void {
    if (sample.alpha < 16) return;
    if (this.mode === "compare" && this.swatches.length > 0) {
      // Find closest reference color to tapped WIP pixel
      const lab = rgbToOklab(sample.rgb.r, sample.rgb.g, sample.rgb.b);
      let best = this.swatches[0]!;
      let bestD = Infinity;
      for (const s of this.swatches) {
        const d = Math.hypot(lab.L - s.lab.L, lab.a - s.lab.a, lab.b - s.lab.b);
        if (d < bestD) {
          bestD = d;
          best = s;
        }
      }
      void this.copyText(best.hex, `WIP ${sample.hex} → Copied closest ref ${best.hex} (ΔE ${bestD.toFixed(3)})`);
      return;
    }

    // In extract mode: copy hex, and if loupe mode is active also pin as custom swatch
    if (this.loupeMode) {
      this.addCustomSwatch(sample.rgb);
    }
    void this.copyText(sample.hex, this.loupeMode ? `Pinned & copied ${sample.hex}` : `Copied ${sample.hex}`);
  }

  private addCustomSwatch(rgb: RGB): void {
    const hex = rgbToHex(rgb);
    const exists = this.swatches.find((s) => s.hex === hex);
    if (exists) {
      exists.included = true;
      this.renderAll();
      this.showToast(`${hex} is already in palette`);
      return;
    }
    this.swatches.unshift({
      id: `custom-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      rgb,
      hex,
      lab: rgbToOklab(rgb.r, rgb.g, rgb.b),
      pixelCount: 0,
      coverage: 0,
      role: "custom",
      included: true,
    });
    this.renderAll();
  }

  /**
   * Collect ordered RGB list to write into ChickenPaint .aco:
   * included flat swatches first, then included gradient stops/ramps (deduplicating exact adjacent hexes).
   */
  private getExportColors(): RGB[] {
    const out: RGB[] = [];
    const seen = new Set<string>();

    const pushUnique = (rgb: RGB) => {
      const hex = rgbToHex(rgb);
      if (seen.has(hex)) return;
      seen.add(hex);
      out.push(rgb);
    };

    for (const sw of this.swatches) {
      if (sw.included) pushUnique(sw.rgb);
    }
    for (const gr of this.gradients) {
      if (!gr.included) continue;
      for (const rgb of sampleGradientSwatches(gr)) {
        pushUnique(rgb);
      }
    }
    return out;
  }

  private downloadAco(): void {
    const colors = this.getExportColors();
    if (colors.length === 0) {
      this.showToast("Include at least one swatch or gradient first");
      return;
    }
    const bytes = writeAcoV1(colors);
    const blob = new Blob([bytes.buffer as ArrayBuffer], { type: "application/octet-stream" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    const slug = (this.refImage?.name ?? "palette").replace(/[^a-zA-Z0-9_-]+/g, "-").slice(0, 40);
    a.href = url;
    a.download = `piyosuke-${slug}.aco`;
    document.body.appendChild(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 2000);
    this.showToast(`Downloaded ${colors.length} swatches (.aco for ChickenPaint)`);
  }

  private copyHexExport(): void {
    const colors = this.getExportColors();
    if (colors.length === 0) return;
    void this.copyText(formatHexList(colors), `Copied ${colors.length} hex codes`);
  }

  private copyBbcodeExport(): void {
    const flat = this.swatches.filter((s) => s.included).map((s) => ({ rgb: s.rgb, label: s.role === "lineart" ? "lineart" : undefined }));
    const grads = this.gradients.filter((g) => g.included).map((g) => ({ stops: g.stops.map((s) => s.rgb) }));
    if (flat.length === 0 && grads.length === 0) return;
    void this.copyText(formatChickenSmoothieBBCode(flat, grads), "Copied Chicken Smoothie BBCode palette");
  }

  private async copyText(text: string, message: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.showToast(message);
    } catch {
      // Fallback for older Safari / non-HTTPS local file://
      const ta = document.createElement("textarea");
      ta.value = text;
      ta.style.position = "fixed";
      ta.style.opacity = "0";
      document.body.appendChild(ta);
      ta.select();
      document.execCommand("copy");
      ta.remove();
      this.showToast(message);
    }
  }

  private showToast(message: string): void {
    this.elToast.textContent = message;
    this.elToast.classList.add("visible");
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(() => {
      this.elToast.classList.remove("visible");
    }, 2400);
  }

  private renderAll(): void {
    this.renderExportBar();
    this.renderPaletteLists();
    this.renderComparePanel();
  }

  private renderExportBar(): void {
    const exportCount = this.getExportColors().length;
    this.elExportAcoBtn.disabled = exportCount === 0;
    this.elExportAcoBtn.textContent =
      exportCount > 0 ? `Download .aco (${exportCount} swatches)` : "Download .aco for ChickenPaint";
    this.elCopyHexBtn.disabled = exportCount === 0;
    this.elCopyBbBtn.disabled = exportCount === 0;
  }

  private renderPaletteLists(): void {
    this.elSwatchCount.textContent = String(this.swatches.length);
    this.elGradientCount.textContent = String(this.gradients.length);

    // Flat swatches
    this.elSwatchGrid.innerHTML = "";
    if (this.swatches.length === 0) {
      const p = document.createElement("p");
      p.className = "empty-note";
      p.style.gridColumn = "1 / -1";
      p.textContent = "Load a reference image (or Try Demo) to extract exact hex swatches.";
      this.elSwatchGrid.appendChild(p);
    } else {
      this.swatches.forEach((sw, idx) => {
        const ownerIdx = this.extraction ? this.extraction.swatches.findIndex((s) => s.id === sw.id) : -1;
        const card = document.createElement("div");
        card.className = "swatch-card";
        if (!sw.included) card.classList.add("excluded");
        if (ownerIdx !== -1 && this.lockedHighlightOwner === ownerIdx) card.classList.add("highlighted");

        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "swatch-chip";
        chip.style.backgroundColor = sw.hex;
        chip.style.color = contrastInk(sw.rgb);
        chip.title = `Tap to copy ${sw.hex} and highlight region`;

        const hexSpan = document.createElement("span");
        hexSpan.textContent = sw.hex;
        const pctSpan = document.createElement("span");
        pctSpan.style.fontSize = "11px";
        pctSpan.style.opacity = "0.82";
        pctSpan.textContent = sw.coverage > 0 ? `${(sw.coverage * 100).toFixed(1)}%` : "custom";
        chip.append(hexSpan, pctSpan);

        chip.addEventListener("click", () => {
          void this.copyText(sw.hex, `Copied ${sw.hex}`);
          if (ownerIdx !== -1 && this.mode === "extract") {
            this.lockedHighlightOwner = this.lockedHighlightOwner === ownerIdx ? null : ownerIdx;
            this.syncCanvasOverlay();
            this.renderPaletteLists();
          }
        });

        if (ownerIdx !== -1) {
          card.addEventListener("mouseenter", () => {
            if (this.mode === "extract" && this.extraction && this.lockedHighlightOwner === null) {
              this.inspector.highlightOwner(this.extraction.pixelOwner, ownerIdx);
            }
          });
          card.addEventListener("mouseleave", () => {
            if (this.mode === "extract" && this.lockedHighlightOwner === null) {
              this.inspector.clearOverlay();
            }
          });
        }

        const meta = document.createElement("div");
        meta.className = "swatch-meta";

        const role = document.createElement("span");
        role.className = `role-pill role-${sw.role}`;
        role.textContent = sw.role;

        const acts = document.createElement("div");
        acts.className = "swatch-actions";

        const toggleBtn = document.createElement("button");
        toggleBtn.type = "button";
        toggleBtn.className = "mini-btn";
        toggleBtn.title = sw.included ? "Exclude from .aco export" : "Include in .aco export";
        toggleBtn.textContent = sw.included ? "✓" : "○";
        toggleBtn.addEventListener("click", () => {
          sw.included = !sw.included;
          this.renderExportBar();
          this.renderPaletteLists();
        });

        const upBtn = document.createElement("button");
        upBtn.type = "button";
        upBtn.className = "mini-btn";
        upBtn.title = "Move earlier";
        upBtn.textContent = "↑";
        upBtn.disabled = idx === 0;
        upBtn.addEventListener("click", () => {
          if (idx === 0) return;
          const tmp = this.swatches[idx - 1]!;
          this.swatches[idx - 1] = sw;
          this.swatches[idx] = tmp;
          this.renderPaletteLists();
        });

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "mini-btn danger";
        delBtn.title = "Remove swatch";
        delBtn.textContent = "×";
        delBtn.addEventListener("click", () => {
          this.swatches.splice(idx, 1);
          if (this.lockedHighlightOwner === ownerIdx) this.lockedHighlightOwner = null;
          this.syncCanvasOverlay();
          this.renderAll();
        });

        acts.append(toggleBtn, upBtn, delBtn);
        meta.append(role, acts);
        card.append(chip, meta);
        this.elSwatchGrid.appendChild(card);
      });
    }

    // Detected gradients
    this.elGradientList.innerHTML = "";
    if (this.gradients.length === 0) {
      const p = document.createElement("p");
      p.className = "empty-note";
      p.textContent = this.refImage
        ? "No smooth gradients detected — artwork looks purely flat-shaded."
        : "Detected 2-stop, multi-stop, and radial gradients appear here.";
      this.elGradientList.appendChild(p);
    } else {
      this.gradients.forEach((gr, gi) => {
        const ownerIdx = GRADIENT_OWNER_OFFSET + gi;
        const card = document.createElement("div");
        card.className = "gradient-card";
        if (!gr.included) card.classList.add("excluded");
        if (this.lockedHighlightOwner === ownerIdx) card.classList.add("highlighted");

        const cssStops = gr.stops.map((s) => `${s.hex} ${Math.round(s.t * 100)}%`).join(", ");
        const bar = document.createElement("button");
        bar.type = "button";
        bar.className = "gradient-bar-btn";
        bar.style.background = `linear-gradient(90deg, ${cssStops})`;
        bar.title = "Tap to highlight this gradient region on the artwork";
        bar.addEventListener("click", () => {
          if (this.mode !== "extract") return;
          this.lockedHighlightOwner = this.lockedHighlightOwner === ownerIdx ? null : ownerIdx;
          this.syncCanvasOverlay();
          this.renderPaletteLists();
        });

        card.addEventListener("mouseenter", () => {
          if (this.mode === "extract" && this.extraction && this.lockedHighlightOwner === null) {
            this.inspector.highlightOwner(this.extraction.pixelOwner, ownerIdx);
          }
        });
        card.addEventListener("mouseleave", () => {
          if (this.mode === "extract" && this.lockedHighlightOwner === null) {
            this.inspector.clearOverlay();
          }
        });

        // Clickable stop pills
        const stopsRow = document.createElement("div");
        stopsRow.className = "gradient-stops-row";
        gr.stops.forEach((st, si) => {
          if (si > 0) {
            const arr = document.createElement("span");
            arr.className = "stop-arrow";
            arr.textContent = "→";
            stopsRow.appendChild(arr);
          }
          const pill = document.createElement("button");
          pill.type = "button";
          pill.className = "stop-pill";
          pill.title = `Copy stop ${st.hex}`;
          pill.innerHTML = `<span class="sample-dot" style="background:${st.hex}"></span>${st.hex}`;
          pill.addEventListener("click", () => void this.copyText(st.hex, `Copied gradient stop ${st.hex}`));
          stopsRow.appendChild(pill);
        });

        // Controls row: kind/coverage + .aco ramp step selector + ramp preview + include toggle
        const ctrl = document.createElement("div");
        ctrl.className = "gradient-controls";

        const info = document.createElement("span");
        info.textContent =
          gr.kind === "radial"
            ? `Radial · ${(gr.coverage * 100).toFixed(1)}%`
            : `Linear ${gr.angleDeg}° · ${(gr.coverage * 100).toFixed(1)}%`;

        const stepPills = document.createElement("div");
        stepPills.className = "step-pills";
        const stepOptions: Array<{ label: string; value: number }> = [
          { label: "Stops", value: 0 },
          { label: "3", value: 3 },
          { label: "5", value: 5 },
          { label: "7", value: 7 },
        ];
        for (const opt of stepOptions) {
          const b = document.createElement("button");
          b.type = "button";
          b.className = "step-pill" + (gr.rampSteps === opt.value ? " active" : "");
          b.textContent = opt.label;
          b.title = opt.value === 0 ? "Export exact stops only" : `Sample ${opt.value} ramp swatches into .aco`;
          b.addEventListener("click", () => {
            gr.rampSteps = opt.value;
            this.renderExportBar();
            this.renderPaletteLists();
          });
          stepPills.appendChild(b);
        }

        const right = document.createElement("div");
        right.className = "toolbar-row";

        const preview = document.createElement("div");
        preview.className = "ramp-preview";
        for (const rgb of sampleGradientSwatches(gr)) {
          const hex = rgbToHex(rgb);
          const chip = document.createElement("button");
          chip.type = "button";
          chip.className = "ramp-chip";
          chip.style.background = hex;
          chip.title = `Copy ramp swatch ${hex}`;
          chip.addEventListener("click", () => void this.copyText(hex, `Copied ramp swatch ${hex}`));
          preview.appendChild(chip);
        }

        const incBtn = document.createElement("button");
        incBtn.type = "button";
        incBtn.className = "btn btn-xs" + (gr.included ? " btn-active" : "");
        incBtn.textContent = gr.included ? "In .aco" : "Excluded";
        incBtn.addEventListener("click", () => {
          gr.included = !gr.included;
          this.renderExportBar();
          this.renderPaletteLists();
        });

        right.append(preview, incBtn);
        ctrl.append(info, stepPills, right);
        card.append(bar, stopsRow, ctrl);
        this.elGradientList.appendChild(card);
      });
    }
  }

  private renderComparePanel(): void {
    this.elCompareBody.innerHTML = "";

    if (!this.refImage) {
      const p = document.createElement("p");
      p.className = "empty-note";
      p.textContent = "Load a reference artwork first (in Extract mode) to compare your new WIP against it.";
      this.elCompareBody.appendChild(p);
      return;
    }

    const actions = document.createElement("div");
    actions.className = "controls-strip";
    const loadWipBtn = document.createElement("button");
    loadWipBtn.type = "button";
    loadWipBtn.className = "btn btn-primary btn-xs";
    loadWipBtn.textContent = this.wipImage ? "Load Different WIP…" : "Load WIP Screenshot…";
    loadWipBtn.addEventListener("click", () => this.elWipFileInput.click());

    const demoWipBtn = document.createElement("button");
    demoWipBtn.type = "button";
    demoWipBtn.className = "btn btn-xs";
    demoWipBtn.textContent = "Try Demo WIP";
    demoWipBtn.addEventListener("click", () => this.loadDemo(true));

    actions.append(loadWipBtn, demoWipBtn);
    this.elCompareBody.appendChild(actions);

    if (!this.comparison || !this.wipImage) {
      const p = document.createElement("p");
      p.className = "empty-note";
      p.textContent =
        "Drop, paste, or choose a screenshot of your new Oekaki canvas to check for off-palette colors and missing swatches.";
      this.elCompareBody.appendChild(p);
      return;
    }

    const cmp = this.comparison;
    const matchPct = Math.round(cmp.matchRate * 100);
    const activeSwatches = this.swatches.filter((s) => s.role !== "background");
    const usedCount = activeSwatches.filter((s) => cmp.usedSwatchIds.has(s.id)).length;

    const stats = document.createElement("div");
    stats.className = "compare-summary";
    const matchCls = matchPct >= 92 ? "good" : matchPct >= 75 ? "warn" : "bad";
    stats.innerHTML = `
      <div class="stat-box"><div class="stat-val ${matchCls}">${matchPct}%</div><div class="stat-lbl">On-Palette</div></div>
      <div class="stat-box"><div class="stat-val">${usedCount}/${activeSwatches.length}</div><div class="stat-lbl">Swatches Used</div></div>
      <div class="stat-box"><div class="stat-val ${cmp.driftedColors.length > 0 ? "warn" : "good"}">${cmp.driftedColors.length}</div><div class="stat-lbl">Drifted Colors</div></div>
    `;
    this.elCompareBody.appendChild(stats);

    // Reference swatch coverage checklist
    const covTitle = document.createElement("div");
    covTitle.className = "panel-header";
    covTitle.innerHTML = `<span class="panel-title">Reference Swatch Checklist</span>`;
    this.elCompareBody.appendChild(covTitle);

    const covWrap = document.createElement("div");
    covWrap.className = "coverage-chips";
    covWrap.style.paddingTop = "10px";
    for (const sw of activeSwatches) {
      const used = cmp.usedSwatchIds.has(sw.id);
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "cov-chip" + (used ? "" : " missing");
      chip.title = used ? `${sw.hex} detected in WIP` : `${sw.hex} not yet used — tap to copy`;
      chip.innerHTML = `<span class="sample-dot" style="background:${sw.hex}"></span>${used ? "✓" : "○"} ${sw.hex}`;
      chip.addEventListener("click", () => void this.copyText(sw.hex, `Copied ${sw.hex}`));
      covWrap.appendChild(chip);
    }
    this.elCompareBody.appendChild(covWrap);

    // Off-palette drifted colors
    const driftTitle = document.createElement("div");
    driftTitle.className = "panel-header";
    driftTitle.innerHTML = `<span class="panel-title">Off-Palette / Drifted Colors</span>`;
    this.elCompareBody.appendChild(driftTitle);

    const driftList = document.createElement("div");
    driftList.className = "drift-list";
    driftList.style.paddingTop = "10px";

    if (cmp.driftedColors.length === 0) {
      const ok = document.createElement("p");
      ok.className = "empty-note";
      ok.textContent = "All WIP regions match the reference palette within tolerance.";
      driftList.appendChild(ok);
    } else {
      for (const d of cmp.driftedColors) {
        const row = document.createElement("div");
        row.className = "drift-row";

        const pair = document.createElement("div");
        pair.className = "drift-pair";
        pair.innerHTML = `
          <span class="drift-chip" style="background:${d.foundHex}" title="Found in WIP"></span>
          <span>${d.foundHex}</span>
          <span class="stop-arrow">→</span>
          <span class="drift-chip" style="background:${d.closestRefHex}" title="Closest reference swatch"></span>
          <span>${d.closestRefHex}</span>
        `;

        const fixBtn = document.createElement("button");
        fixBtn.type = "button";
        fixBtn.className = "btn btn-soft btn-xs";
        fixBtn.textContent = `Copy ${d.closestRefHex}`;
        fixBtn.title = `ΔE ${d.deltaE.toFixed(3)} · ${(d.coverage * 100).toFixed(1)}% of WIP`;
        fixBtn.addEventListener("click", () =>
          void this.copyText(d.closestRefHex, `Copied exact reference ${d.closestRefHex}`),
        );

        row.append(pair, fixBtn);
        driftList.appendChild(row);
      }
    }
    this.elCompareBody.appendChild(driftList);
  }

  private registerServiceWorker(): void {
    if ("serviceWorker" in navigator && window.location.protocol.startsWith("http")) {
      navigator.serviceWorker.register("./sw.js").catch(() => {
        // Ignore registration errors in restricted contexts
      });
    }
  }
}

document.addEventListener("DOMContentLoaded", () => {
  new PiyosukeApp().mount();
});

import {
  formatChickenSmoothieBBCode,
  formatHexList,
  readAco,
  writeAcoV1,
} from "./core/aco.ts";
import {
  compareWipAgainstReference,
  findClosestReferenceColor,
  type CompareRegion,
  type ComparisonResult,
} from "./core/compare.ts";
import {
  buildRelayFetchUrl,
  normalizeRelayUrl,
  parseImageInputUrl,
} from "./core/csUrl.ts";
import { generateDemoCharacter } from "./core/demo.ts";
import {
  extractPaletteAndGradients,
  GRADIENT_OWNER_OFFSET,
  sampleGradientSwatches,
  type DetectedGradient,
  type ExtractedSwatch,
  type ExtractionResult,
} from "./core/extract.ts";
import { decodeBase64Image, parseInboundHandoff } from "./core/handoff.ts";
import { contrastInk, parseHex, rgbToHex, rgbToOklab, type RGB } from "./core/oklab.ts";
import { CanvasInspector, type BackdropMode, type SampledPixel } from "./ui/canvasView.ts";

interface LoadedImage {
  name: string;
  /** Full-resolution sRGB display & Loupe buffer (never bilinearly downscaled). */
  width: number;
  height: number;
  rgba: Uint8ClampedArray;
  /** Analysis buffer (identical to full-res <=1024px, else nearest-neighbor subsampled to avoid blended RGBs). */
  analysisWidth: number;
  analysisHeight: number;
  analysisRgba: Uint8ClampedArray;
}

type AppMode = "extract" | "compare";

const MAX_ANALYSIS_DIM = 1024;
const RELAY_STORAGE_KEY = "piyosuke-relay-url";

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
  private ignoreCanvasBg = true;
  private wipRoiDisplay: CompareRegion | null = null;
  private cropMode = false;
  private peekRefInCompare = false;
  private peekRefLabel = "";

  private showHeatmap = true;
  private lockedHighlightOwner: number | null = null;
  private loupeMode = false;
  private copyWithHash = true;
  private backdrop: BackdropMode = "checker";
  private zoom: "fit" | 1 | 2 | 4 = "fit";
  private relayUrl: string | null = null;

  private lastRemovedSwatch: { swatch: ExtractedSwatch; index: number } | null = null;
  private inspector!: CanvasInspector;
  private toastTimer: number | null = null;

  // Key DOM refs
  private elModeExtract!: HTMLButtonElement;
  private elModeCompare!: HTMLButtonElement;
  private elThemeBtn!: HTMLButtonElement;
  private elHelpBtn!: HTMLButtonElement;
  private elHelpModal!: HTMLDivElement;
  private elHelpCloseBtn!: HTMLButtonElement;

  private elCanvasTitle!: HTMLElement;
  private elCanvasViewport!: HTMLDivElement;
  private elDropzone!: HTMLDivElement;
  private elDropzoneTitle!: HTMLElement;
  private elDropzoneDesc!: HTMLElement;
  private elReplaceImageBtn!: HTMLButtonElement;
  private elToolbarPasteBtn!: HTMLButtonElement;
  private elToolbarUrlBtn!: HTMLButtonElement;
  private elLoadDemoBtn!: HTMLButtonElement;
  private elLoadAcoBtn!: HTMLButtonElement;
  private elFileInput!: HTMLInputElement;
  private elAcoInput!: HTMLInputElement;
  private elWipFileInput!: HTMLInputElement;
  private elCanvasFooterInfo!: HTMLElement;
  private elLiveSample!: HTMLElement;
  private elLoupeBtn!: HTMLButtonElement;
  private elCropRoiBtn!: HTMLButtonElement;
  private elPeekRefBtn!: HTMLButtonElement;
  private elHeatmapBtn!: HTMLButtonElement;
  private elClearHighlightBtn!: HTMLButtonElement;
  private elCompareRefBanner!: HTMLDivElement;
  private elCompareRefBannerText!: HTMLElement;
  private elUrlLoaderBar!: HTMLDivElement;
  private elUrlLoaderForm!: HTMLFormElement;
  private elUrlLoaderInput!: HTMLInputElement;
  private elUrlFetchBtn!: HTMLButtonElement;
  private elRelayToggleBtn!: HTMLButtonElement;
  private elRelayConfigRow!: HTMLDivElement;
  private elRelayUrlInput!: HTMLInputElement;
  private elUrlLoaderStatus!: HTMLDivElement;
  private elShortcutPasteBanner!: HTMLDivElement;

  private elExtractRail!: HTMLDivElement;
  private elCompareRail!: HTMLDivElement;
  private elExportAcoBtn!: HTMLButtonElement;
  private elCopyHexBtn!: HTMLButtonElement;
  private elToggleHashBtn!: HTMLButtonElement;
  private elCopyBbBtn!: HTMLButtonElement;
  private elAcoPreviewStrip!: HTMLDivElement;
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
    this.relayUrl = normalizeRelayUrl(localStorage.getItem(RELAY_STORAGE_KEY) ?? "");
    this.cacheDom();
    this.syncRelayUi();
    this.inspector = new CanvasInspector(this.elCanvasViewport, {
      onPixelHover: (sample) => this.handlePixelHover(sample),
      onPixelPick: (sample) => this.handlePixelPick(sample),
      onRoiChange: (roi) => this.handleRoiChange(roi),
    });
    this.bindEvents();
    this.registerServiceWorker();
    this.renderAll();
    void this.handleInboundHandoff();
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
    this.elHelpCloseBtn = $("btn-help-close");

    this.elCanvasTitle = $("canvas-title");
    this.elCanvasViewport = $("canvas-viewport");
    this.elDropzone = $("dropzone");
    this.elDropzoneTitle = $("dropzone-title");
    this.elDropzoneDesc = $("dropzone-desc");
    this.elReplaceImageBtn = $("btn-replace-image");
    this.elToolbarPasteBtn = $("btn-toolbar-paste");
    this.elToolbarUrlBtn = $("btn-toolbar-url");
    this.elLoadDemoBtn = $("btn-load-demo");
    this.elLoadAcoBtn = $("btn-load-aco");
    this.elFileInput = $("file-input");
    this.elAcoInput = $("aco-input");
    this.elWipFileInput = $("wip-file-input");
    this.elCanvasFooterInfo = $("canvas-footer-info");
    this.elLiveSample = $("live-sample");
    this.elLoupeBtn = $("btn-loupe");
    this.elCropRoiBtn = $("btn-crop-roi");
    this.elPeekRefBtn = $("btn-peek-ref");
    this.elHeatmapBtn = $("btn-heatmap");
    this.elClearHighlightBtn = $("btn-clear-highlight");
    this.elCompareRefBanner = $("compare-ref-banner");
    this.elCompareRefBannerText = $("compare-ref-banner-text");
    this.elUrlLoaderBar = $("url-loader-bar");
    this.elUrlLoaderForm = $("url-loader-form");
    this.elUrlLoaderInput = $("url-loader-input");
    this.elUrlFetchBtn = $("btn-url-fetch");
    this.elRelayToggleBtn = $("btn-relay-toggle");
    this.elRelayConfigRow = $("relay-config-row");
    this.elRelayUrlInput = $("relay-url-input");
    this.elUrlLoaderStatus = $("url-loader-status");
    this.elShortcutPasteBanner = $("shortcut-paste-banner");

    this.elExtractRail = $("rail-extract");
    this.elCompareRail = $("rail-compare");
    this.elExportAcoBtn = $("btn-export-aco");
    this.elCopyHexBtn = $("btn-copy-hex");
    this.elToggleHashBtn = $("btn-toggle-hash");
    this.elCopyBbBtn = $("btn-copy-bbcode");
    this.elAcoPreviewStrip = $("aco-preview-strip");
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

  private hasActivePalette(): boolean {
    return this.swatches.some((s) => s.included) || this.gradients.some((g) => g.included);
  }

  private getActiveLoadTarget(): "ref" | "wip" {
    return this.mode === "compare" && !this.peekRefInCompare && (this.refImage || this.hasActivePalette())
      ? "wip"
      : "ref";
  }

  private setUrlLoaderOpen(open: boolean, focusInput = false): void {
    this.elUrlLoaderBar.classList.toggle("hidden", !open);
    this.elToolbarUrlBtn.classList.toggle("btn-active", open);
    if (open && focusInput) {
      this.elUrlLoaderInput.focus();
      this.elUrlLoaderInput.select();
    }
  }

  private setUrlStatus(message: string, isError = false): void {
    this.elUrlLoaderStatus.textContent = message;
    this.elUrlLoaderStatus.classList.toggle("is-error", isError);
  }

  private syncRelayUi(): void {
    this.elRelayUrlInput.value = this.relayUrl ?? "";
    this.elRelayToggleBtn.classList.toggle("btn-active", Boolean(this.relayUrl));
    this.elRelayToggleBtn.textContent = this.relayUrl ? "Relay ✓" : "Relay…";
    if (!this.elUrlLoaderStatus.classList.contains("is-error")) {
      this.elUrlLoaderStatus.textContent = this.relayUrl
        ? `Relay active: ${this.relayUrl}`
        : "Paste a direct Chicken Smoothie image URL or [img]…[/img] BBCode.";
    }
  }

  private formatHexForCopy(hex: string): string {
    return this.copyWithHash ? hex : hex.replace(/^#/, "");
  }

  private openHelpModal(): void {
    this.elHelpModal.classList.remove("hidden");
    this.elHelpCloseBtn.focus();
  }

  private closeHelpModal(): void {
    if (this.elHelpModal.classList.contains("hidden")) return;
    this.elHelpModal.classList.add("hidden");
    this.elHelpBtn.focus();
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

    this.elHelpBtn.addEventListener("click", () => this.openHelpModal());
    this.elHelpCloseBtn.addEventListener("click", () => this.closeHelpModal());
    this.elHelpModal.addEventListener("click", (e) => {
      if (e.target === this.elHelpModal) this.closeHelpModal();
    });
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape" && !this.elHelpModal.classList.contains("hidden")) {
        e.preventDefault();
        this.closeHelpModal();
      }
    });

    // Image loading controls
    document.getElementById("btn-choose-file")?.addEventListener("click", () => {
      if (this.mode === "compare" && (this.refImage || this.hasActivePalette())) {
        this.elWipFileInput.click();
      } else {
        this.elFileInput.click();
      }
    });
    this.elReplaceImageBtn.addEventListener("click", () => {
      if (this.mode === "compare" && !this.peekRefInCompare) {
        this.elWipFileInput.click();
      } else {
        this.elFileInput.click();
      }
    });
    document.getElementById("btn-paste-image")?.addEventListener("click", () => this.pasteFromClipboard());
    this.elToolbarPasteBtn.addEventListener("click", () => this.pasteFromClipboard());
    this.elToolbarUrlBtn.addEventListener("click", () => {
      const opening = this.elUrlLoaderBar.classList.contains("hidden");
      this.setUrlLoaderOpen(opening, opening);
    });
    document.getElementById("btn-dropzone-url")?.addEventListener("click", () => this.setUrlLoaderOpen(true, true));
    document.getElementById("btn-url-close")?.addEventListener("click", () => this.setUrlLoaderOpen(false));
    this.elUrlLoaderForm.addEventListener("submit", (e) => {
      e.preventDefault();
      void this.loadImageFromUrl(this.elUrlLoaderInput.value, this.getActiveLoadTarget());
    });
    this.elRelayToggleBtn.addEventListener("click", () => {
      const opening = this.elRelayConfigRow.classList.contains("hidden");
      this.elRelayConfigRow.classList.toggle("hidden", !opening);
      if (opening) this.elRelayUrlInput.focus();
    });
    document.getElementById("btn-relay-save")?.addEventListener("click", () => {
      const raw = this.elRelayUrlInput.value.trim();
      if (!raw) {
        this.relayUrl = null;
        localStorage.removeItem(RELAY_STORAGE_KEY);
        this.setUrlStatus("Cleared relay URL");
        this.syncRelayUi();
        return;
      }
      const normalized = normalizeRelayUrl(raw);
      if (!normalized) {
        this.setUrlStatus("Relay URL must be https:// (or http://localhost for local dev).", true);
        return;
      }
      this.relayUrl = normalized;
      localStorage.setItem(RELAY_STORAGE_KEY, normalized);
      this.elUrlLoaderStatus.classList.remove("is-error");
      this.syncRelayUi();
      this.elRelayConfigRow.classList.add("hidden");
      this.showToast("Saved Chicken Smoothie relay URL");
    });
    document.getElementById("btn-relay-clear")?.addEventListener("click", () => {
      this.relayUrl = null;
      localStorage.removeItem(RELAY_STORAGE_KEY);
      this.elUrlLoaderStatus.classList.remove("is-error");
      this.syncRelayUi();
      this.showToast("Cleared relay URL");
    });
    document.getElementById("btn-shortcut-paste")?.addEventListener("click", () => {
      void this.pasteFromClipboard();
    });
    document.getElementById("btn-shortcut-dismiss")?.addEventListener("click", () => {
      this.elShortcutPasteBanner.classList.add("hidden");
    });
    window.addEventListener("hashchange", () => {
      void this.handleInboundHandoff();
    });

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
        void this.loadImageFile(file, this.getActiveLoadTarget());
      }
    });

    // Global paste shortcut (Cmd+V / Ctrl+V) — accepts copied images or CS image URLs/BBCode
    window.addEventListener("paste", (e) => {
      if (
        document.activeElement instanceof HTMLInputElement ||
        document.activeElement instanceof HTMLTextAreaElement
      ) {
        return;
      }
      const items = e.clipboardData?.items;
      if (items) {
        for (const item of items) {
          if (item.type.startsWith("image/")) {
            const blob = item.getAsFile();
            if (blob) {
              e.preventDefault();
              this.elShortcutPasteBanner.classList.add("hidden");
              void this.loadImageFile(blob, this.getActiveLoadTarget());
              return;
            }
          }
        }
      }
      const pastedText = e.clipboardData?.getData("text/plain")?.trim();
      if (pastedText && parseImageInputUrl(pastedText)) {
        e.preventDefault();
        this.setUrlLoaderOpen(true, false);
        this.elUrlLoaderInput.value = pastedText;
        void this.loadImageFromUrl(pastedText, this.getActiveLoadTarget());
      }
    });

    // Canvas toolbar: zoom, backdrop, loupe, crop ROI, peek ref, heatmap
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
      if (this.loupeMode && this.cropMode) {
        this.cropMode = false;
        this.elCropRoiBtn.classList.remove("btn-active");
      }
      this.inspector.setLoupeMode(this.loupeMode);
      this.elLoupeBtn.classList.toggle("btn-active", this.loupeMode);
      if (this.loupeMode) {
        this.showToast("Loupe active — drag on image to sample exact full-res hex");
      }
    });

    this.elCropRoiBtn.addEventListener("click", () => {
      this.cropMode = !this.cropMode;
      if (this.cropMode) {
        this.peekRefInCompare = false;
        if (this.loupeMode) {
          this.loupeMode = false;
          this.elLoupeBtn.classList.remove("btn-active");
        }
      }
      this.inspector.setCropMode(this.cropMode);
      this.elCropRoiBtn.classList.toggle("btn-active", this.cropMode);
      this.syncCanvasImage();
      if (this.cropMode) {
        this.showToast("Drag a box around your character to ignore Oekaki toolbars");
      }
    });

    this.elPeekRefBtn.addEventListener("click", () => {
      if (!this.refImage) return;
      this.peekRefInCompare = !this.peekRefInCompare;
      this.peekRefLabel = "Viewing Reference Artwork";
      if (!this.peekRefInCompare) this.lockedHighlightOwner = null;
      this.syncCanvasImage();
    });

    document.getElementById("btn-back-to-wip")?.addEventListener("click", () => {
      this.peekRefInCompare = false;
      this.lockedHighlightOwner = null;
      this.syncCanvasImage();
    });

    this.elHeatmapBtn.addEventListener("click", () => {
      this.showHeatmap = !this.showHeatmap;
      this.elHeatmapBtn.classList.toggle("btn-active", this.showHeatmap);
      this.syncCanvasOverlay();
    });

    this.elClearHighlightBtn.addEventListener("click", () => {
      this.lockedHighlightOwner = null;
      this.syncCanvasOverlay();
      this.syncHighlightClasses();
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

    // Exports & hex prefix format
    this.elExportAcoBtn.addEventListener("click", () => this.downloadAco());
    this.elCopyHexBtn.addEventListener("click", () => this.copyHexExport());
    this.elToggleHashBtn.addEventListener("click", () => {
      this.copyWithHash = !this.copyWithHash;
      this.elToggleHashBtn.textContent = this.copyWithHash ? "Format: #HEX" : "Format: HEX";
      this.showToast(this.copyWithHash ? "Copying hex with # prefix" : "Copying bare RRGGBB (no #)");
    });
    this.elCopyBbBtn.addEventListener("click", () => this.copyBbcodeExport());
  }

  private setMode(mode: AppMode): void {
    this.mode = mode;
    this.lockedHighlightOwner = null;
    this.peekRefInCompare = false;
    if (mode !== "compare" && this.cropMode) {
      this.cropMode = false;
      this.inspector.setCropMode(false);
      this.elCropRoiBtn.classList.remove("btn-active");
    }

    this.elModeExtract.classList.toggle("active", mode === "extract");
    this.elModeCompare.classList.toggle("active", mode === "compare");
    this.elModeExtract.setAttribute("aria-selected", String(mode === "extract"));
    this.elModeCompare.setAttribute("aria-selected", String(mode === "compare"));

    this.elExtractRail.classList.toggle("hidden", mode !== "extract");
    this.elCompareRail.classList.toggle("hidden", mode !== "compare");

    if (mode === "compare" && this.wipImage && this.hasActivePalette()) {
      this.runComparison();
    }
    this.syncCanvasImage();
    this.renderAll();
  }

  private async pasteFromClipboard(): Promise<void> {
    if (!navigator.clipboard?.read) {
      this.showToast("Press Cmd/Ctrl+V or use Open Image…");
      return;
    }
    try {
      const items = await navigator.clipboard.read();
      for (const item of items) {
        const imgType = item.types.find((t) => t.startsWith("image/"));
        if (imgType) {
          const blob = await item.getType(imgType);
          this.elShortcutPasteBanner.classList.add("hidden");
          await this.loadImageFile(blob, this.getActiveLoadTarget());
          return;
        }
      }
      for (const item of items) {
        if (item.types.includes("text/plain")) {
          const textBlob = await item.getType("text/plain");
          const text = (await textBlob.text()).trim();
          if (parseImageInputUrl(text)) {
            this.elShortcutPasteBanner.classList.add("hidden");
            this.setUrlLoaderOpen(true, false);
            this.elUrlLoaderInput.value = text;
            await this.loadImageFromUrl(text, this.getActiveLoadTarget());
            return;
          }
        }
      }
      this.showToast("No image or Chicken Smoothie URL found on clipboard");
    } catch {
      this.showToast("Clipboard blocked — press Cmd/Ctrl+V or tap Open Image…");
    }
  }

  private async loadImageFromUrl(rawInput: string, target: "ref" | "wip"): Promise<void> {
    const parsed = parseImageInputUrl(rawInput);
    if (!parsed) {
      this.setUrlStatus("Enter a valid https:// image URL or Chicken Smoothie [img]…[/img] BBCode.", true);
      return;
    }

    const useRelay = Boolean(this.relayUrl && parsed.isCsHost);
    const fetchUrl = useRelay
      ? buildRelayFetchUrl(this.relayUrl!, parsed.url)
      : parsed.url;
    if (!fetchUrl) {
      this.setUrlStatus("Configured relay URL is invalid. Check Relay… settings.", true);
      return;
    }

    this.elUrlFetchBtn.disabled = true;
    this.elUrlFetchBtn.textContent = "Loading…";
    this.setUrlStatus(useRelay ? "Fetching via Chicken Smoothie relay…" : "Fetching image…");

    try {
      let res: Response;
      try {
        res = await fetch(fetchUrl, { mode: "cors", credentials: "omit" });
      } catch {
        if (parsed.isCsHost && !this.relayUrl) {
          this.elRelayConfigRow.classList.remove("hidden");
          this.setUrlStatus(
            "Chicken Smoothie blocks direct browser fetches (CORS). Copy the image and tap Paste, install the iPad Shortcut (Oekaki Guide), or enter your Cloudflare Relay URL above.",
            true,
          );
          return;
        }
        this.setUrlStatus(
          useRelay
            ? "Could not reach relay Worker — check the Relay URL and that it allows this origin."
            : "Browser blocked fetching this URL (CORS). Copy the image and tap Paste instead.",
          true,
        );
        return;
      }

      if (!res.ok) {
        let serverError = `HTTP ${res.status}`;
        try {
          const data = (await res.json()) as { error?: string };
          if (data?.error) serverError = data.error;
        } catch {
          // Response body was not JSON
        }
        this.setUrlStatus(`Could not load URL: ${serverError}`, true);
        return;
      }

      const contentType = res.headers.get("content-type") ?? "";
      if (contentType && !contentType.toLowerCase().startsWith("image/")) {
        this.setUrlStatus(
          "That link returned a webpage (or login-gated page), not an image. Long-press the artwork and Copy → Paste instead.",
          true,
        );
        return;
      }

      const blob = await res.blob();
      await this.loadImageFile(blob, target, parsed.suggestedName);
      this.elUrlLoaderStatus.classList.remove("is-error");
      this.syncRelayUi();
      this.setUrlLoaderOpen(false);
    } finally {
      this.elUrlFetchBtn.disabled = false;
      this.elUrlFetchBtn.textContent = "Fetch";
    }
  }

  private async handleInboundHandoff(): Promise<void> {
    const handoff = parseInboundHandoff(window.location.search, window.location.hash);
    if (!handoff) return;

    if (handoff.relay) {
      this.relayUrl = handoff.relay;
      localStorage.setItem(RELAY_STORAGE_KEY, handoff.relay);
      this.syncRelayUi();
    }

    if ("mode" in handoff && handoff.mode && handoff.mode !== this.mode) {
      this.setMode(handoff.mode);
    }

    // Clear large base64 fragments or one-shot query params from address bar immediately
    const cleanUrl = `${window.location.pathname}`;
    window.history.replaceState(null, "", cleanUrl);

    if (handoff.kind === "config") {
      this.showToast("Saved Chicken Smoothie relay URL");
      return;
    }

    if (handoff.kind === "clipboard") {
      this.elShortcutPasteBanner.classList.remove("hidden");
      this.showToast("Tap 'Tap to Load Image' to load from Shortcut");
      return;
    }

    const target = this.getActiveLoadTarget();

    if (handoff.kind === "url") {
      this.setUrlLoaderOpen(true, false);
      this.elUrlLoaderInput.value = handoff.rawUrl;
      await this.loadImageFromUrl(handoff.rawUrl, target);
      return;
    }

    const decoded = decodeBase64Image(handoff.rawBase64);
    if (!decoded) {
      this.showToast("Shared image data was invalid or unsupported");
      return;
    }
    const copy = new Uint8Array(decoded.bytes.byteLength);
    copy.set(decoded.bytes);
    const blob = new Blob([copy.buffer], { type: decoded.mime });
    await this.loadImageFile(blob, target, handoff.name ?? "shared-artwork");
  }

  private async loadImageFile(file: Blob, target: "ref" | "wip", fallbackName?: string): Promise<void> {
    try {
      const bitmap = await createImageBitmap(file);
      const fullW = Math.max(1, bitmap.width);
      const fullH = Math.max(1, bitmap.height);

      // 1. Decode exact full-resolution sRGB pixels for display & 9x9 Loupe (no blurring!)
      const fullCanvas = document.createElement("canvas");
      fullCanvas.width = fullW;
      fullCanvas.height = fullH;
      const fullCtx = fullCanvas.getContext("2d", { colorSpace: "srgb" })!;
      fullCtx.drawImage(bitmap, 0, 0, fullW, fullH);
      const fullRgba = fullCtx.getImageData(0, 0, fullW, fullH).data;

      // 2. For very large sheets (>1024px), create a nearest-neighbor subsampled analysis buffer
      //    so synthetic bilinear-blended colors are never invented for extraction/comparison.
      let analysisWidth = fullW;
      let analysisHeight = fullH;
      let analysisRgba = fullRgba;
      const scale = Math.min(1, MAX_ANALYSIS_DIM / Math.max(fullW, fullH));
      if (scale < 1) {
        analysisWidth = Math.max(1, Math.round(fullW * scale));
        analysisHeight = Math.max(1, Math.round(fullH * scale));
        const subCanvas = document.createElement("canvas");
        subCanvas.width = analysisWidth;
        subCanvas.height = analysisHeight;
        const subCtx = subCanvas.getContext("2d", { colorSpace: "srgb" })!;
        subCtx.imageSmoothingEnabled = false;
        subCtx.drawImage(bitmap, 0, 0, analysisWidth, analysisHeight);
        analysisRgba = subCtx.getImageData(0, 0, analysisWidth, analysisHeight).data;
      }
      bitmap.close();

      const rawName = file instanceof File ? file.name : fallbackName ?? "pasted-artwork";
      const name = rawName.replace(/\.[^.]+$/, "") || "artwork";
      const loaded: LoadedImage = {
        name,
        width: fullW,
        height: fullH,
        rgba: fullRgba,
        analysisWidth,
        analysisHeight,
        analysisRgba,
      };

      if (target === "ref") {
        this.refImage = loaded;
        this.lockedHighlightOwner = null;
        this.runExtraction();
        if (this.wipImage) this.runComparison();
        this.showToast(`Loaded ${name} (${fullW}×${fullH})`);
      } else {
        this.wipImage = loaded;
        this.wipRoiDisplay = null;
        this.peekRefInCompare = false;
        this.runComparison();
        this.showToast(`Loaded WIP ${name} (${fullW}×${fullH})`);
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
        analysisWidth: demo.width,
        analysisHeight: demo.height,
        analysisRgba: demo.rgba,
      };
      this.lockedHighlightOwner = null;
      this.runExtraction();
      if (this.wipImage) this.runComparison();
      this.syncCanvasImage();
      this.renderAll();
      this.showToast("Loaded demo character reference");
    } else {
      if (!this.refImage && !this.hasActivePalette()) {
        this.loadDemo(false);
      }
      const wip = generateDemoCharacter(true);
      this.wipImage = {
        name: "demo-wip-drifted",
        width: wip.width,
        height: wip.height,
        rgba: wip.rgba,
        analysisWidth: wip.width,
        analysisHeight: wip.height,
        analysisRgba: wip.rgba,
      };
      this.wipRoiDisplay = null;
      this.peekRefInCompare = false;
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
      this.onPaletteMutated();
      this.showToast(`Imported ${added} swatches from ${file.name}`);
    } catch {
      this.showToast("Failed to read .aco file");
    }
  }

  private runExtraction(): void {
    if (!this.refImage) return;
    // Preserve custom swatches, labels, and explicit exclusions across tolerance adjustments
    const customSwatches = this.swatches.filter((s) => s.role === "custom");
    const prevByHex = new Map(this.swatches.map((s) => [s.hex, s]));

    const res = extractPaletteAndGradients(
      this.refImage.analysisRgba,
      this.refImage.analysisWidth,
      this.refImage.analysisHeight,
      { mergeTolerance: this.mergeTolerance },
    );

    for (const sw of res.swatches) {
      const prev = prevByHex.get(sw.hex);
      if (prev) {
        if (prev.label) sw.label = prev.label;
        sw.included = prev.included;
      }
    }

    this.extraction = res;
    this.swatches = [...res.swatches, ...customSwatches];
    this.gradients = res.gradients;
    if (this.wipImage) this.runComparison();
    this.syncCanvasOverlay();
    this.renderAll();
  }

  private mapRoiToAnalysis(img: LoadedImage, roi: CompareRegion | null): CompareRegion | null {
    if (!roi) return null;
    if (img.width === img.analysisWidth && img.height === img.analysisHeight) return roi;
    const sx = img.analysisWidth / img.width;
    const sy = img.analysisHeight / img.height;
    return {
      x: Math.floor(roi.x * sx),
      y: Math.floor(roi.y * sy),
      width: Math.max(1, Math.ceil(roi.width * sx)),
      height: Math.max(1, Math.ceil(roi.height * sy)),
    };
  }

  private runComparison(): void {
    if (!this.wipImage || !this.hasActivePalette()) {
      this.comparison = null;
      return;
    }
    this.comparison = compareWipAgainstReference(
      this.wipImage.analysisRgba,
      this.wipImage.analysisWidth,
      this.wipImage.analysisHeight,
      this.swatches,
      this.gradients,
      {
        matchTolerance: this.compareTolerance,
        roi: this.mapRoiToAnalysis(this.wipImage, this.wipRoiDisplay),
        ignoreCanvasBg: this.ignoreCanvasBg,
      },
    );
  }

  private onPaletteMutated(): void {
    if (this.wipImage) {
      this.runComparison();
    }
    this.syncCanvasOverlay();
    this.renderAll();
  }

  private handleRoiChange(roi: CompareRegion | null): void {
    this.wipRoiDisplay = roi;
    if (this.cropMode) {
      this.cropMode = false;
      this.inspector.setCropMode(false);
      this.elCropRoiBtn.classList.remove("btn-active");
    }
    this.runComparison();
    this.syncCanvasOverlay();
    this.renderComparePanel();
    if (roi) {
      this.showToast(`Cropped check area: ${roi.width}×${roi.height}px`);
    } else {
      this.showToast("Cleared crop area (checking full WIP)");
    }
  }

  private syncCanvasImage(): void {
    const isCompare = this.mode === "compare";
    const showingRefInCompare = isCompare && this.peekRefInCompare && this.refImage !== null;
    const active = showingRefInCompare ? this.refImage : isCompare ? this.wipImage : this.refImage;

    this.elReplaceImageBtn.textContent = isCompare && !showingRefInCompare ? "Open WIP…" : "Open Image…";
    this.elHeatmapBtn.classList.toggle("hidden", !isCompare || showingRefInCompare || !this.wipImage);
    this.elCropRoiBtn.classList.toggle("hidden", !isCompare || showingRefInCompare || !this.wipImage);
    this.elPeekRefBtn.classList.toggle("hidden", !isCompare || !this.refImage || !this.wipImage);
    this.elPeekRefBtn.classList.toggle("btn-active", showingRefInCompare);
    this.elCompareRefBanner.classList.toggle("hidden", !showingRefInCompare);
    if (showingRefInCompare) {
      this.elCompareRefBannerText.textContent = this.peekRefLabel || "Viewing Reference Artwork";
    }

    if (active) {
      this.elDropzone.classList.add("hidden");
      this.inspector.setImage(active.rgba, active.width, active.height);
      this.inspector.setRoi(isCompare && !showingRefInCompare ? this.wipRoiDisplay : null);
      this.elCanvasTitle.textContent = showingRefInCompare
        ? `Reference Peek — ${active.name}`
        : isCompare
          ? `WIP Canvas — ${active.name}`
          : `Reference — ${active.name}`;
      const zoomHint = this.loupeMode
        ? "Loupe active: drag to sample"
        : this.cropMode
          ? "Drag box around character"
          : "Tap to sample · Scroll/pinch to pan";
      this.elCanvasFooterInfo.textContent = `${active.width}×${active.height}px · ${zoomHint}`;
      this.syncCanvasOverlay();
    } else {
      this.inspector.clearImage();
      this.inspector.setRoi(null);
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
    const showingRef = this.mode === "extract" || (this.mode === "compare" && this.peekRefInCompare);
    this.elClearHighlightBtn.classList.toggle("hidden", !showingRef || this.lockedHighlightOwner === null);

    if (this.mode === "compare" && !this.peekRefInCompare) {
      if (this.comparison && this.wipImage && this.showHeatmap) {
        this.inspector.showDriftHeatmap(
          this.comparison.driftMap,
          this.wipImage.analysisWidth,
          this.wipImage.analysisHeight,
          this.compareTolerance,
        );
      } else {
        this.inspector.clearOverlay();
      }
      return;
    }

    if (this.extraction && this.refImage && this.lockedHighlightOwner !== null) {
      this.inspector.highlightOwner(
        this.extraction.pixelOwner,
        this.refImage.analysisWidth,
        this.refImage.analysisHeight,
        this.refImage.analysisRgba,
        this.lockedHighlightOwner,
      );
    } else {
      this.inspector.clearOverlay();
    }
  }

  private syncHighlightClasses(): void {
    this.elSwatchGrid.querySelectorAll<HTMLElement>("[data-owner-idx]").forEach((el) => {
      const owner = Number(el.dataset.ownerIdx);
      el.classList.toggle("highlighted", this.lockedHighlightOwner !== null && owner === this.lockedHighlightOwner);
    });
    this.elGradientList.querySelectorAll<HTMLElement>("[data-owner-idx]").forEach((el) => {
      const owner = Number(el.dataset.ownerIdx);
      el.classList.toggle("highlighted", this.lockedHighlightOwner !== null && owner === this.lockedHighlightOwner);
    });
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
    if (this.mode === "compare" && !this.peekRefInCompare) {
      const match = findClosestReferenceColor(sample.rgb, this.swatches, this.gradients);
      if (!match) return;
      const copied = this.formatHexForCopy(match.hex);
      const kindTag = match.source === "gradient" ? " gradient" : "";
      void this.copyText(
        copied,
        `WIP ${sample.hex} → Copied closest${kindTag} ref ${copied} (ΔE ${match.deltaE.toFixed(3)})`,
      );
      return;
    }

    // In extract mode (or peeking reference): copy hex, and if loupe mode is active also pin as custom swatch
    const copied = this.formatHexForCopy(sample.hex);
    if (this.loupeMode && this.mode === "extract") {
      this.addCustomSwatch(sample.rgb);
      void this.copyText(copied, `Pinned & copied ${copied}`);
    } else {
      void this.copyText(copied, `Copied ${copied}`);
    }
  }

  private addCustomSwatch(rgb: RGB): void {
    const hex = rgbToHex(rgb);
    const exists = this.swatches.find((s) => s.hex === hex);
    if (exists) {
      exists.included = true;
      this.onPaletteMutated();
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
    this.onPaletteMutated();
  }

  /**
   * Collect ordered RGB list to write into ChickenPaint .aco:
   * included flat swatches first, then included gradient stops/ramps (deduplicating exact hexes).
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
    void this.copyText(formatHexList(colors, this.copyWithHash), `Copied ${colors.length} hex codes`);
  }

  private copyBbcodeExport(): void {
    const flat = this.swatches
      .filter((s) => s.included)
      .map((s) => ({ rgb: s.rgb, label: s.label || (s.role === "lineart" ? "lineart" : undefined) }));
    const grads = this.gradients
      .filter((g) => g.included)
      .map((g) => ({ stops: g.stops.map((s) => s.rgb), label: g.label }));
    if (flat.length === 0 && grads.length === 0) return;
    void this.copyText(formatChickenSmoothieBBCode(flat, grads), "Copied Chicken Smoothie BBCode palette");
  }

  private async copyText(text: string, message: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      this.showToast(message);
    } catch {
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

  private showToast(message: string, undoAction?: { label: string; onUndo: () => void }): void {
    this.elToast.innerHTML = "";
    const span = document.createElement("span");
    span.textContent = message;
    this.elToast.appendChild(span);

    if (undoAction) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "toast-undo";
      btn.textContent = undoAction.label;
      btn.addEventListener("click", () => {
        undoAction.onUndo();
        this.elToast.classList.remove("visible");
      });
      this.elToast.appendChild(btn);
    }

    this.elToast.classList.add("visible");
    if (this.toastTimer !== null) window.clearTimeout(this.toastTimer);
    this.toastTimer = window.setTimeout(
      () => {
        this.elToast.classList.remove("visible");
      },
      undoAction ? 5000 : 2400,
    );
  }

  private renderAll(): void {
    this.renderExportBar();
    this.renderPaletteLists();
    this.renderComparePanel();
  }

  private renderExportBar(): void {
    const colors = this.getExportColors();
    const exportCount = colors.length;
    this.elExportAcoBtn.disabled = exportCount === 0;
    this.elExportAcoBtn.textContent =
      exportCount > 0 ? `Download .aco (${exportCount} swatches)` : "Download .aco for ChickenPaint";
    this.elCopyHexBtn.disabled = exportCount === 0;
    this.elCopyBbBtn.disabled = exportCount === 0;

    // Preview exact ordered swatch grid written into ChickenPaint .aco
    this.elAcoPreviewStrip.innerHTML = "";
    if (exportCount === 0) {
      this.elAcoPreviewStrip.classList.add("hidden");
    } else {
      this.elAcoPreviewStrip.classList.remove("hidden");
      for (const rgb of colors) {
        const dot = document.createElement("span");
        dot.className = "aco-preview-dot";
        const hex = rgbToHex(rgb);
        dot.style.background = hex;
        dot.title = hex;
        this.elAcoPreviewStrip.appendChild(dot);
      }
    }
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
        if (ownerIdx !== -1) card.dataset.ownerIdx = String(ownerIdx);
        if (!sw.included) card.classList.add("excluded");
        if (ownerIdx !== -1 && this.lockedHighlightOwner === ownerIdx) card.classList.add("highlighted");

        const chip = document.createElement("button");
        chip.type = "button";
        chip.className = "swatch-chip";
        chip.style.backgroundColor = sw.hex;
        chip.style.color = contrastInk(sw.rgb);
        chip.title = `Tap to copy ${this.formatHexForCopy(sw.hex)} and highlight region`;

        const hexSpan = document.createElement("span");
        hexSpan.textContent = sw.hex;
        const pctSpan = document.createElement("span");
        pctSpan.style.fontSize = "11px";
        pctSpan.style.opacity = "0.82";
        pctSpan.textContent = sw.coverage > 0 ? `${(sw.coverage * 100).toFixed(1)}%` : "custom";
        chip.append(hexSpan, pctSpan);

        chip.addEventListener("click", () => {
          const copied = this.formatHexForCopy(sw.hex);
          void this.copyText(copied, `Copied ${copied}`);
          if (ownerIdx !== -1 && this.mode === "extract") {
            this.lockedHighlightOwner = this.lockedHighlightOwner === ownerIdx ? null : ownerIdx;
            this.syncCanvasOverlay();
            this.syncHighlightClasses();
          }
        });

        if (ownerIdx !== -1) {
          card.addEventListener("mouseenter", () => {
            if (this.mode === "extract" && this.extraction && this.refImage && this.lockedHighlightOwner === null) {
              this.inspector.highlightOwner(
                this.extraction.pixelOwner,
                this.refImage.analysisWidth,
                this.refImage.analysisHeight,
                this.refImage.analysisRgba,
                ownerIdx,
              );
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
        toggleBtn.title = sw.included ? "Exclude from .aco & Compare" : "Include in .aco & Compare";
        toggleBtn.setAttribute("aria-label", toggleBtn.title);
        toggleBtn.textContent = sw.included ? "✓" : "○";
        toggleBtn.addEventListener("click", () => {
          sw.included = !sw.included;
          this.onPaletteMutated();
        });

        const upBtn = document.createElement("button");
        upBtn.type = "button";
        upBtn.className = "mini-btn";
        upBtn.title = "Move earlier";
        upBtn.setAttribute("aria-label", "Move earlier");
        upBtn.textContent = "↑";
        upBtn.disabled = idx === 0;
        upBtn.addEventListener("click", () => {
          if (idx === 0) return;
          const tmp = this.swatches[idx - 1]!;
          this.swatches[idx - 1] = sw;
          this.swatches[idx] = tmp;
          this.renderExportBar();
          this.renderPaletteLists();
        });

        const downBtn = document.createElement("button");
        downBtn.type = "button";
        downBtn.className = "mini-btn";
        downBtn.title = "Move later";
        downBtn.setAttribute("aria-label", "Move later");
        downBtn.textContent = "↓";
        downBtn.disabled = idx === this.swatches.length - 1;
        downBtn.addEventListener("click", () => {
          if (idx >= this.swatches.length - 1) return;
          const tmp = this.swatches[idx + 1]!;
          this.swatches[idx + 1] = sw;
          this.swatches[idx] = tmp;
          this.renderExportBar();
          this.renderPaletteLists();
        });

        const delBtn = document.createElement("button");
        delBtn.type = "button";
        delBtn.className = "mini-btn danger";
        delBtn.title = "Remove swatch";
        delBtn.setAttribute("aria-label", `Remove ${sw.hex}`);
        delBtn.textContent = "×";
        delBtn.addEventListener("click", () => {
          this.lastRemovedSwatch = { swatch: sw, index: idx };
          this.swatches.splice(idx, 1);
          if (this.lockedHighlightOwner === ownerIdx) this.lockedHighlightOwner = null;
          this.onPaletteMutated();
          this.showToast(`Removed ${sw.hex}`, {
            label: "Undo",
            onUndo: () => {
              if (!this.lastRemovedSwatch) return;
              const { swatch, index } = this.lastRemovedSwatch;
              this.lastRemovedSwatch = null;
              this.swatches.splice(Math.min(index, this.swatches.length), 0, swatch);
              this.onPaletteMutated();
            },
          });
        });

        acts.append(toggleBtn, upBtn, downBtn, delBtn);
        meta.append(role, acts);

        const labelRow = document.createElement("div");
        labelRow.className = "swatch-label-row";
        const labelInput = document.createElement("input");
        labelInput.type = "text";
        labelInput.className = "swatch-label-input";
        labelInput.placeholder = "Label (e.g. Base fur)";
        labelInput.maxLength = 28;
        labelInput.value = sw.label ?? "";
        labelInput.setAttribute("aria-label", `Label for ${sw.hex}`);
        labelInput.addEventListener("input", () => {
          const val = labelInput.value.trim();
          sw.label = val || undefined;
        });
        labelRow.appendChild(labelInput);

        card.append(chip, meta, labelRow);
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
        card.dataset.ownerIdx = String(ownerIdx);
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
          this.syncHighlightClasses();
        });

        card.addEventListener("mouseenter", () => {
          if (this.mode === "extract" && this.extraction && this.refImage && this.lockedHighlightOwner === null) {
            this.inspector.highlightOwner(
              this.extraction.pixelOwner,
              this.refImage.analysisWidth,
              this.refImage.analysisHeight,
              this.refImage.analysisRgba,
              ownerIdx,
            );
          }
        });
        card.addEventListener("mouseleave", () => {
          if (this.mode === "extract" && this.lockedHighlightOwner === null) {
            this.inspector.clearOverlay();
          }
        });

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
          pill.title = `Copy stop ${this.formatHexForCopy(st.hex)}`;
          pill.innerHTML = `<span class="sample-dot" style="background:${st.hex}"></span>${st.hex}`;
          pill.addEventListener("click", () => {
            const copied = this.formatHexForCopy(st.hex);
            void this.copyText(copied, `Copied gradient stop ${copied}`);
          });
          stopsRow.appendChild(pill);
        });

        const ctrl = document.createElement("div");
        ctrl.className = "gradient-controls";

        const info = document.createElement("span");
        const spaceTag = gr.interpSpace === "srgb" ? "sRGB" : "OKLab";
        info.textContent =
          gr.kind === "radial"
            ? `Radial · ${(gr.coverage * 100).toFixed(1)}% · ${spaceTag}`
            : `Linear ${gr.angleDeg}° · ${(gr.coverage * 100).toFixed(1)}% · ${spaceTag}`;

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
          chip.title = `Copy ramp swatch ${this.formatHexForCopy(hex)}`;
          chip.addEventListener("click", () => {
            const copied = this.formatHexForCopy(hex);
            void this.copyText(copied, `Copied ramp swatch ${copied}`);
          });
          preview.appendChild(chip);
        }

        const incBtn = document.createElement("button");
        incBtn.type = "button";
        incBtn.className = "btn btn-xs" + (gr.included ? " btn-active" : "");
        incBtn.textContent = gr.included ? "In .aco" : "Excluded";
        incBtn.addEventListener("click", () => {
          gr.included = !gr.included;
          this.onPaletteMutated();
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

    if (!this.hasActivePalette()) {
      const p = document.createElement("p");
      p.className = "empty-note";
      p.textContent =
        "Load a reference artwork or import an .aco palette first (in Extract mode) to compare your new WIP against it.";
      this.elCompareBody.appendChild(p);
      return;
    }

    const actions = document.createElement("div");
    actions.className = "controls-strip";

    const leftBtns = document.createElement("div");
    leftBtns.className = "toolbar-row";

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

    leftBtns.append(loadWipBtn, demoWipBtn);

    if (this.wipRoiDisplay) {
      const clearCropBtn = document.createElement("button");
      clearCropBtn.type = "button";
      clearCropBtn.className = "btn btn-soft btn-xs";
      clearCropBtn.textContent = "Clear Crop";
      clearCropBtn.addEventListener("click", () => {
        this.wipRoiDisplay = null;
        this.inspector.setRoi(null);
        this.runComparison();
        this.syncCanvasOverlay();
        this.renderComparePanel();
      });
      leftBtns.appendChild(clearCropBtn);
    }

    const bgToggle = document.createElement("label");
    bgToggle.className = "slider-group";
    bgToggle.style.cursor = "pointer";
    const bgChk = document.createElement("input");
    bgChk.type = "checkbox";
    bgChk.checked = this.ignoreCanvasBg;
    bgChk.addEventListener("change", () => {
      this.ignoreCanvasBg = bgChk.checked;
      this.runComparison();
      this.syncCanvasOverlay();
      this.renderComparePanel();
    });
    const bgSpan = document.createElement("span");
    bgSpan.textContent = "Ignore canvas BG";
    bgToggle.title = "Ignore dominant white/neutral border canvas background not in your active palette";
    bgToggle.append(bgChk, bgSpan);

    actions.append(leftBtns, bgToggle);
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
    const activeSwatches = this.swatches.filter((s) => s.included);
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

    // Reference swatch coverage checklist (tapping copies hex AND locates on reference when available)
    const covTitle = document.createElement("div");
    covTitle.className = "panel-header";
    covTitle.innerHTML = `<span class="panel-title">Reference Swatch Checklist</span>${
      this.refImage ? `<span style="font-size:11px;color:var(--muted)">Tap to copy &amp; locate on ref</span>` : ""
    }`;
    this.elCompareBody.appendChild(covTitle);

    const covWrap = document.createElement("div");
    covWrap.className = "coverage-chips";
    covWrap.style.paddingTop = "10px";
    for (const sw of activeSwatches) {
      const used = cmp.usedSwatchIds.has(sw.id);
      const ownerIdx = this.extraction ? this.extraction.swatches.findIndex((s) => s.id === sw.id) : -1;
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "cov-chip" + (used ? "" : " missing");
      chip.title = used
        ? `${sw.hex} detected in WIP — tap to copy${ownerIdx !== -1 ? " & locate on reference" : ""}`
        : `${sw.hex} not yet used — tap to copy${ownerIdx !== -1 ? " & locate on reference" : ""}`;
      const labelSuffix = sw.label ? ` ${sw.label}` : "";
      chip.innerHTML = `<span class="sample-dot" style="background:${sw.hex}"></span>${used ? "✓" : "○"} ${sw.hex}${labelSuffix}`;
      chip.addEventListener("click", () => {
        const copied = this.formatHexForCopy(sw.hex);
        void this.copyText(copied, `Copied ${copied}`);
        if (this.refImage && ownerIdx !== -1) {
          this.peekRefInCompare = true;
          this.peekRefLabel = `Locating ${sw.hex}${labelSuffix} on Reference`;
          this.lockedHighlightOwner = ownerIdx;
          this.syncCanvasImage();
        }
      });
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
      ok.textContent = "All WIP regions match the active reference palette within tolerance.";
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
          <span class="drift-chip" style="background:${d.closestRefHex}" title="Closest active reference"></span>
          <span>${d.closestRefHex}</span>
        `;

        const copiedRef = this.formatHexForCopy(d.closestRefHex);
        const fixBtn = document.createElement("button");
        fixBtn.type = "button";
        fixBtn.className = "btn btn-soft btn-xs";
        fixBtn.textContent = `Copy ${copiedRef}`;
        fixBtn.title = `ΔE ${d.deltaE.toFixed(3)} · ${(d.coverage * 100).toFixed(1)}% of checked area`;
        fixBtn.addEventListener("click", () =>
          void this.copyText(copiedRef, `Copied exact reference ${copiedRef}`),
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

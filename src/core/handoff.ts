/**
 * Inbound handoff parser for iOS/iPadOS Shortcuts and deep links:
 * - `#img=<base64-or-data-url>` (lossless PNG/JPEG/WebP/GIF directly in URL fragment; never sent to server)
 * - `#url=<encoded-url>` or `?url=<encoded-url>` (auto-loads a Chicken Smoothie image URL)
 * - `?from=shortcut` or `#paste=1` (shows one-tap clipboard load banner for large screenshots)
 * - `?relay=<worker-url>` (saves CORS relay URL automatically)
 */

import { normalizeRelayUrl } from "./csUrl";

export const MAX_HANDOFF_IMAGE_BYTES = 15 * 1024 * 1024;

export interface DecodedBase64Image {
  bytes: Uint8Array;
  mime: string;
}

export type InboundHandoff =
  | {
      kind: "image";
      rawBase64: string;
      name: string | null;
      mode: "extract" | "compare" | null;
      relay: string | null;
    }
  | {
      kind: "url";
      rawUrl: string;
      mode: "extract" | "compare" | null;
      relay: string | null;
    }
  | {
      kind: "clipboard";
      mode: "extract" | "compare" | null;
      relay: string | null;
    }
  | {
      kind: "config";
      relay: string;
    };

/**
 * Sniffs raster image MIME type from raw magic bytes (rejects SVG/HTML/unknown payloads).
 */
export function detectImageMimeFromBytes(bytes: Uint8Array): string | null {
  if (bytes.length < 4) return null;

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    bytes.length >= 8 &&
    bytes[0] === 0x89 &&
    bytes[1] === 0x50 &&
    bytes[2] === 0x4e &&
    bytes[3] === 0x47 &&
    bytes[4] === 0x0d &&
    bytes[5] === 0x0a &&
    bytes[6] === 0x1a &&
    bytes[7] === 0x0a
  ) {
    return "image/png";
  }

  // JPEG: FF D8 FF
  if (bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff) {
    return "image/jpeg";
  }

  // GIF: GIF87a / GIF89a
  if (bytes[0] === 0x47 && bytes[1] === 0x49 && bytes[2] === 0x46 && bytes[3] === 0x38) {
    return "image/gif";
  }

  // WebP: RIFF....WEBP
  if (
    bytes.length >= 12 &&
    bytes[0] === 0x52 &&
    bytes[1] === 0x49 &&
    bytes[2] === 0x46 &&
    bytes[3] === 0x46 &&
    bytes[8] === 0x57 &&
    bytes[9] === 0x45 &&
    bytes[10] === 0x42 &&
    bytes[11] === 0x50
  ) {
    return "image/webp";
  }

  // BMP: BM
  if (bytes[0] === 0x42 && bytes[1] === 0x4d) {
    return "image/bmp";
  }

  return null;
}

/**
 * Decodes either raw base64 (standard or URL-safe) or a `data:image/...;base64,...` URI
 * into validated raster image bytes and magic-byte-verified MIME type.
 */
export function decodeBase64Image(raw: string): DecodedBase64Image | null {
  let payload = raw.trim();
  if (!payload) return null;

  const dataUriMatch = /^data:[^;,]+;base64,([\s\S]+)$/i.exec(payload);
  if (dataUriMatch && dataUriMatch[1]) {
    payload = dataUriMatch[1];
  }

  // Normalize URL-safe base64 and strip whitespace/newlines; tolerate URLSearchParams '+' -> ' ' decoding
  let normalized = payload.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!normalized || /[^A-Za-z0-9+/=]/.test(normalized)) return null;

  const rem = normalized.length % 4;
  if (rem === 1) return null;
  if (rem === 2) normalized += "==";
  else if (rem === 3) normalized += "=";

  // Reject oversize payloads before allocating
  const estimatedBytes = Math.floor((normalized.length * 3) / 4);
  if (estimatedBytes === 0 || estimatedBytes > MAX_HANDOFF_IMAGE_BYTES) return null;

  let binary: string;
  try {
    binary = atob(normalized);
  } catch {
    return null;
  }
  if (binary.length === 0 || binary.length > MAX_HANDOFF_IMAGE_BYTES) return null;

  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  const mime = detectImageMimeFromBytes(bytes);
  if (!mime) return null;

  return { bytes, mime };
}

function parseModeParam(val: string | null): "extract" | "compare" | null {
  if (val === "extract" || val === "compare") return val;
  return null;
}

/**
 * Parses `window.location.search` and `window.location.hash` for inbound Shortcut or deep-link handoffs.
 */
export function parseInboundHandoff(search: string, hash: string): InboundHandoff | null {
  const searchParams = new URLSearchParams(search.startsWith("?") ? search.slice(1) : search);
  const hashStr = hash.startsWith("#") ? hash.slice(1) : hash;
  const hashParams = new URLSearchParams(hashStr);

  const getParam = (key: string): string | null => hashParams.get(key) ?? searchParams.get(key);

  const rawRelay = getParam("relay");
  const relay = rawRelay ? normalizeRelayUrl(rawRelay) : null;
  const mode = parseModeParam(getParam("mode"));

  // URLSearchParams decodes '+' as space, which breaks standard base64 if '+' wasn't percent-encoded.
  // Re-normalize spaces back to '+' for `img` payloads.
  const rawImg = getParam("img");
  if (rawImg && rawImg.trim().length > 0) {
    return {
      kind: "image",
      rawBase64: rawImg.replace(/ /g, "+"),
      name: getParam("name")?.trim() || null,
      mode,
      relay,
    };
  }

  const rawUrl = getParam("url");
  if (rawUrl && rawUrl.trim().length > 0) {
    return {
      kind: "url",
      rawUrl: rawUrl.trim(),
      mode,
      relay,
    };
  }

  if (getParam("from") === "shortcut" || getParam("paste") === "1") {
    return {
      kind: "clipboard",
      mode,
      relay,
    };
  }

  if (relay) {
    return { kind: "config", relay };
  }

  return null;
}

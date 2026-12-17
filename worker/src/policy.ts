/**
 * Pure security & validation policy for the Piyosuke Chicken Smoothie CORS relay Worker.
 * Kept runtime-agnostic so it is directly unit-tested and mutation-tested with Bun.
 */

export const WORKER_MAX_IMAGE_BYTES = 15 * 1024 * 1024;
export const WORKER_MAX_REDIRECTS = 3;

const HOSTNAME_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;

const ALLOWED_IMAGE_MIME: Record<string, true> = {
  "image/png": true,
  "image/jpeg": true,
  "image/jpg": true,
  "image/gif": true,
  "image/webp": true,
  "image/avif": true,
  "image/bmp": true,
};

export type TargetUrlCheck =
  | { ok: true; url: URL }
  | { ok: false; status: number; error: string };

/**
 * Strictly allows chickensmoothie.com and its subdomains.
 */
export function isAllowedCsHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!host || !HOSTNAME_RE.test(host)) return false;
  return host === "chickensmoothie.com" || host.endsWith(".chickensmoothie.com");
}

/**
 * Validates a target URL to proxy: HTTPS only, default port, no credentials, CS host only.
 */
export function validateTargetUrl(raw: string | null): TargetUrlCheck {
  if (!raw || !raw.trim()) {
    return { ok: false, status: 400, error: "Missing required ?url= parameter" };
  }

  let parsed: URL;
  try {
    parsed = new URL(raw.trim());
  } catch {
    return { ok: false, status: 400, error: "Invalid target URL" };
  }

  if (parsed.protocol !== "https:") {
    return { ok: false, status: 400, error: "Only https:// URLs are allowed" };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, status: 400, error: "Credentials in URL are not allowed" };
  }
  if (parsed.port && parsed.port !== "443") {
    return { ok: false, status: 400, error: "Non-standard ports are not allowed" };
  }
  if (!isAllowedCsHost(parsed.hostname)) {
    return {
      ok: false,
      status: 403,
      error: "Relay only allows chickensmoothie.com image hosts",
    };
  }

  return { ok: true, url: parsed };
}

/**
 * Checks an Origin header against comma-separated allowed origins.
 * Supports exact origins (e.g. `https://bowertree.github.io`) and localhost wildcards (`http://localhost:*`).
 */
export function resolveAllowedOrigin(
  requestOrigin: string | null,
  configuredOrigins: string,
): string | null {
  if (!requestOrigin) return null;

  let parsedReq: URL;
  try {
    parsedReq = new URL(requestOrigin);
  } catch {
    return null;
  }
  const normalizedReq = parsedReq.origin;

  const entries = configuredOrigins
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);

  for (const entry of entries) {
    if (entry === normalizedReq) return normalizedReq;
    if (
      entry === "http://localhost:*" &&
      parsedReq.protocol === "http:" &&
      parsedReq.hostname === "localhost"
    ) {
      return normalizedReq;
    }
    if (
      entry === "http://127.0.0.1:*" &&
      parsedReq.protocol === "http:" &&
      parsedReq.hostname === "127.0.0.1"
    ) {
      return normalizedReq;
    }
  }

  return null;
}

/**
 * Only allows raster image MIME types (blocks HTML login pages, JSON, scripts, and SVG).
 */
export function isAllowedImageContentType(contentType: string | null): boolean {
  if (!contentType) return false;
  const mediaType = contentType.split(";")[0]?.trim().toLowerCase() ?? "";
  return ALLOWED_IMAGE_MIME[mediaType] === true;
}

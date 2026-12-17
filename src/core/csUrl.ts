/**
 * Chicken Smoothie image URL / BBCode parser and CORS relay URL helpers.
 */

export interface ParsedImageUrl {
  url: string;
  isCsHost: boolean;
  suggestedName: string;
}

const HOSTNAME_RE = /^[a-z0-9-]+(?:\.[a-z0-9-]+)*$/;
const BBCODE_IMG_RE = /\[img\]([\s\S]*?)\[\/img\]/i;

/**
 * Returns true strictly for chickensmoothie.com and its subdomains.
 */
export function isAllowedCsHost(hostname: string): boolean {
  const host = hostname.trim().toLowerCase().replace(/\.+$/, "");
  if (!host || !HOSTNAME_RE.test(host)) return false;
  return host === "chickensmoothie.com" || host.endsWith(".chickensmoothie.com");
}

function deriveSuggestedName(u: URL): string {
  const pathParts = u.pathname.split("/").filter(Boolean);
  const last = pathParts[pathParts.length - 1] ?? "";

  // Chicken Smoothie Oekaki dynamic image endpoint: /oekaki/image/image.php?id=12345&format=png
  if (last.toLowerCase() === "image.php") {
    const id = u.searchParams.get("id")?.replace(/[^a-zA-Z0-9_-]/g, "");
    const fmt = u.searchParams.get("format")?.replace(/[^a-zA-Z0-9]/g, "").toLowerCase();
    const ext = fmt === "jpg" || fmt === "jpeg" || fmt === "gif" || fmt === "webp" ? fmt : "png";
    if (id) return `oekaki-${id}.${ext}`;
    return `oekaki.${ext}`;
  }

  // phpBB attachment endpoint: /Forum/download/file.php?id=12345
  if (last.toLowerCase() === "file.php") {
    const id = u.searchParams.get("id")?.replace(/[^a-zA-Z0-9_-]/g, "");
    return id ? `cs-file-${id}` : "cs-attachment";
  }

  const cleaned = last.replace(/[^a-zA-Z0-9._-]/g, "");
  if (cleaned && cleaned.length <= 80) return cleaned;
  return "cs-artwork";
}

/**
 * Parses a pasted image URL or Chicken Smoothie BBCode snippet (`[url=...][img]...[/img][/url]`).
 * Upgrades `http://*.chickensmoothie.com` to `https://` to avoid mixed-content failures.
 */
export function parseImageInputUrl(raw: string): ParsedImageUrl | null {
  let candidate = raw.trim();
  if (!candidate) return null;

  const bbMatch = BBCODE_IMG_RE.exec(candidate);
  if (bbMatch && bbMatch[1]) {
    candidate = bbMatch[1].trim();
  }

  // Strip optional angle brackets or quotes around pasted URLs
  candidate = candidate.replace(/^[<"']+|[>"']+$/g, "").trim();
  if (!candidate) return null;

  let parsed: URL;
  try {
    parsed = new URL(candidate);
  } catch {
    return null;
  }

  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;
  if (parsed.username || parsed.password) return null;

  const isCsHost = isAllowedCsHost(parsed.hostname);
  if (isCsHost && parsed.protocol === "http:") {
    parsed.protocol = "https:";
  }

  return {
    url: parsed.toString(),
    isCsHost,
    suggestedName: deriveSuggestedName(parsed),
  };
}

/**
 * Validates and normalizes a Cloudflare Worker CORS relay base URL.
 * Allows https:// anywhere, or http://localhost / http://127.0.0.1 for local dev.
 */
export function normalizeRelayUrl(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.username || parsed.password) return null;

  const isLocal = parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1";
  if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && isLocal)) {
    return null;
  }

  const cleanPath = parsed.pathname.replace(/\/+$/, "");
  return `${parsed.origin}${cleanPath}`;
}

/**
 * Builds the relay fetch URL for a validated target image URL.
 */
export function buildRelayFetchUrl(relayBase: string, targetUrl: string): string | null {
  const base = normalizeRelayUrl(relayBase);
  if (!base) return null;
  const parsedTarget = parseImageInputUrl(targetUrl);
  if (!parsedTarget) return null;
  return `${base}/?url=${encodeURIComponent(parsedTarget.url)}`;
}

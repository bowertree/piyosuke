import {
  WORKER_MAX_IMAGE_BYTES,
  WORKER_MAX_REDIRECTS,
  isAllowedImageContentType,
  resolveAllowedOrigin,
  validateTargetUrl,
} from "./policy";

export interface Env {
  ALLOWED_ORIGINS?: string;
}

const DEFAULT_ALLOWED_ORIGINS = "https://bowertree.github.io,http://localhost:*,http://127.0.0.1:*";

function corsHeaders(allowedOrigin: string | null): Headers {
  const headers = new Headers();
  if (allowedOrigin) {
    headers.set("Access-Control-Allow-Origin", allowedOrigin);
    headers.set("Vary", "Origin");
  }
  headers.set("Access-Control-Allow-Methods", "GET, HEAD, OPTIONS");
  headers.set("Access-Control-Max-Age", "86400");
  return headers;
}

function jsonError(status: number, error: string, allowedOrigin: string | null): Response {
  const headers = corsHeaders(allowedOrigin);
  headers.set("Content-Type", "application/json; charset=utf-8");
  headers.set("Cache-Control", "no-store");
  return new Response(JSON.stringify({ error }), { status, headers });
}

function createByteLimitStream(maxBytes: number): TransformStream<Uint8Array, Uint8Array> {
  let total = 0;
  return new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      total += chunk.byteLength;
      if (total > maxBytes) {
        controller.error(new Error("Upstream image exceeded maximum size"));
        return;
      }
      controller.enqueue(chunk);
    },
  });
}

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const configuredOrigins = env.ALLOWED_ORIGINS || DEFAULT_ALLOWED_ORIGINS;
    const reqOrigin = request.headers.get("Origin");
    const allowedOrigin = resolveAllowedOrigin(reqOrigin, configuredOrigins);

    if (reqOrigin && !allowedOrigin) {
      return jsonError(403, "Origin not allowed", null);
    }

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(allowedOrigin) });
    }

    if (request.method !== "GET" && request.method !== "HEAD") {
      return jsonError(405, "Method not allowed", allowedOrigin);
    }

    const reqUrl = new URL(request.url);
    const initialCheck = validateTargetUrl(reqUrl.searchParams.get("url"));
    if (!initialCheck.ok) {
      return jsonError(initialCheck.status, initialCheck.error, allowedOrigin);
    }

    let currentUrl = initialCheck.url;
    let upstream: Response | null = null;

    for (let hop = 0; hop <= WORKER_MAX_REDIRECTS; hop++) {
      upstream = await fetch(currentUrl.toString(), {
        method: request.method,
        redirect: "manual",
        headers: {
          Accept: "image/png,image/webp,image/jpeg,image/gif;q=0.9,*/*;q=0.1",
          "User-Agent": "PiyosukeRelay/1.0 (+https://bowertree.github.io/piyosuke/)",
        },
      });

      if (upstream.status >= 300 && upstream.status < 400) {
        const location = upstream.headers.get("Location");
        if (!location || hop === WORKER_MAX_REDIRECTS) {
          return jsonError(502, "Too many redirects from upstream host", allowedOrigin);
        }
        let nextResolved: string;
        try {
          nextResolved = new URL(location, currentUrl).toString();
        } catch {
          return jsonError(502, "Invalid redirect target from upstream host", allowedOrigin);
        }
        const hopCheck = validateTargetUrl(nextResolved);
        if (!hopCheck.ok) {
          return jsonError(403, "Redirect target is not an allowed Chicken Smoothie host", allowedOrigin);
        }
        currentUrl = hopCheck.url;
        continue;
      }

      break;
    }

    if (!upstream) {
      return jsonError(502, "Failed to reach upstream host", allowedOrigin);
    }

    if (!upstream.ok) {
      return jsonError(
        upstream.status === 404 ? 404 : 502,
        `Chicken Smoothie returned HTTP ${upstream.status}`,
        allowedOrigin,
      );
    }

    const contentType = upstream.headers.get("Content-Type");
    if (!isAllowedImageContentType(contentType)) {
      return jsonError(
        415,
        "URL did not return a raster image (it may be a forum page or require Chicken Smoothie login)",
        allowedOrigin,
      );
    }

    const contentLengthHeader = upstream.headers.get("Content-Length");
    if (contentLengthHeader) {
      const length = Number(contentLengthHeader);
      if (Number.isFinite(length) && length > WORKER_MAX_IMAGE_BYTES) {
        return jsonError(413, "Image exceeds 15 MiB relay limit", allowedOrigin);
      }
    }

    const outHeaders = corsHeaders(allowedOrigin);
    outHeaders.set("Content-Type", contentType!);
    outHeaders.set("Cache-Control", "public, max-age=3600");
    outHeaders.set("X-Content-Type-Options", "nosniff");
    outHeaders.set("Content-Disposition", "inline");

    if (request.method === "HEAD" || !upstream.body) {
      return new Response(null, { status: 200, headers: outHeaders });
    }

    const guardedBody = upstream.body.pipeThrough(createByteLimitStream(WORKER_MAX_IMAGE_BYTES));
    return new Response(guardedBody, { status: 200, headers: outHeaders });
  },
};

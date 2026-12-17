import { describe, expect, test } from "bun:test";
import {
  buildRelayFetchUrl,
  isAllowedCsHost,
  normalizeRelayUrl,
  parseImageInputUrl,
} from "../src/core/csUrl.ts";
import {
  decodeBase64Image,
  detectImageMimeFromBytes,
  parseInboundHandoff,
} from "../src/core/handoff.ts";
import worker from "../worker/src/index.ts";
import {
  WORKER_MAX_IMAGE_BYTES,
  isAllowedCsHost as workerIsAllowedCsHost,
  isAllowedImageContentType,
  resolveAllowedOrigin,
  validateTargetUrl,
} from "../worker/src/policy.ts";

// Minimal valid 1x1 PNG header + body bytes for magic-byte & base64 tests
const SAMPLE_PNG_BYTES = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
]);

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]!);
  return btoa(bin);
}

describe("csUrl — Chicken Smoothie URL & BBCode parsing", () => {
  test("isAllowedCsHost strictly matches chickensmoothie.com and subdomains", () => {
    expect(isAllowedCsHost("chickensmoothie.com")).toBe(true);
    expect(isAllowedCsHost("www.chickensmoothie.com")).toBe(true);
    expect(isAllowedCsHost("STATIC.ChickenSmoothie.com.")).toBe(true);

    expect(isAllowedCsHost("evil-chickensmoothie.com")).toBe(false);
    expect(isAllowedCsHost("chickensmoothie.com.evil.com")).toBe(false);
    expect(isAllowedCsHost("example.com")).toBe(false);
    expect(isAllowedCsHost("")).toBe(false);
    expect(isAllowedCsHost("www..chickensmoothie.com")).toBe(false);
  });

  test("parseImageInputUrl extracts BBCode [img] URLs, upgrades CS http -> https, and derives names", () => {
    const bbcode =
      "[url=https://www.chickensmoothie.com/Forum/viewtopic.php?t=123][img]http://www.chickensmoothie.com/oekaki/image/image.php?id=98765&size=large&format=png&rev=2[/img][/url]";
    const parsed = parseImageInputUrl(bbcode);
    expect(parsed).not.toBeNull();
    expect(parsed!.url).toBe(
      "https://www.chickensmoothie.com/oekaki/image/image.php?id=98765&size=large&format=png&rev=2",
    );
    expect(parsed!.isCsHost).toBe(true);
    expect(parsed!.suggestedName).toBe("oekaki-98765.png");

    const pet = parseImageInputUrl("<https://www.chickensmoothie.com/pet/44123.jpg>");
    expect(pet).not.toBeNull();
    expect(pet!.isCsHost).toBe(true);
    expect(pet!.suggestedName).toBe("44123.jpg");

    const external = parseImageInputUrl("https://images.example.org/ref.webp");
    expect(external).not.toBeNull();
    expect(external!.isCsHost).toBe(false);
    expect(external!.suggestedName).toBe("ref.webp");
  });

  test("parseImageInputUrl rejects non-http protocols and embedded credentials", () => {
    expect(parseImageInputUrl("javascript:alert(1)")).toBeNull();
    expect(parseImageInputUrl("data:image/png;base64,iVBORw0KGgo=")).toBeNull();
    expect(parseImageInputUrl("https://user:pass@www.chickensmoothie.com/pet/1.png")).toBeNull();
    expect(parseImageInputUrl("   ")).toBeNull();
  });

  test("normalizeRelayUrl and buildRelayFetchUrl enforce https or localhost", () => {
    expect(normalizeRelayUrl("https://piyosuke-cs-relay.zac.workers.dev///")).toBe(
      "https://piyosuke-cs-relay.zac.workers.dev",
    );
    expect(normalizeRelayUrl("http://localhost:8787/")).toBe("http://localhost:8787");
    expect(normalizeRelayUrl("http://127.0.0.1:8787")).toBe("http://127.0.0.1:8787");
    expect(normalizeRelayUrl("http://evil.example.com")).toBeNull();
    expect(normalizeRelayUrl("https://u:p@relay.workers.dev")).toBeNull();

    const built = buildRelayFetchUrl(
      "https://piyosuke-cs-relay.zac.workers.dev/",
      "http://www.chickensmoothie.com/pet/10.png",
    );
    expect(built).toBe(
      "https://piyosuke-cs-relay.zac.workers.dev/?url=https%3A%2F%2Fwww.chickensmoothie.com%2Fpet%2F10.png",
    );
  });
});

describe("handoff — iOS Shortcut & deep-link parsing", () => {
  test("detectImageMimeFromBytes validates raster magic bytes and rejects SVG/HTML", () => {
    expect(detectImageMimeFromBytes(SAMPLE_PNG_BYTES)).toBe("image/png");
    expect(detectImageMimeFromBytes(new Uint8Array([0xff, 0xd8, 0xff, 0xe0]))).toBe("image/jpeg");
    expect(detectImageMimeFromBytes(new Uint8Array([0x47, 0x49, 0x46, 0x38, 0x39, 0x61]))).toBe("image/gif");
    expect(
      detectImageMimeFromBytes(
        new Uint8Array([0x52, 0x49, 0x46, 0x46, 0x24, 0x00, 0x00, 0x00, 0x57, 0x45, 0x42, 0x50]),
      ),
    ).toBe("image/webp");
    expect(detectImageMimeFromBytes(new TextEncoder().encode("<svg onload=alert(1)>"))).toBeNull();
    expect(detectImageMimeFromBytes(new TextEncoder().encode("<html>login</html>"))).toBeNull();
  });

  test("decodeBase64Image handles raw, URL-safe, and data-URI base64 while rejecting spoofed headers", () => {
    const stdB64 = toBase64(SAMPLE_PNG_BYTES);
    const urlSafeB64 = stdB64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");

    const d1 = decodeBase64Image(stdB64);
    expect(d1?.mime).toBe("image/png");
    expect(Array.from(d1!.bytes)).toEqual(Array.from(SAMPLE_PNG_BYTES));

    const d2 = decodeBase64Image(urlSafeB64);
    expect(d2?.mime).toBe("image/png");
    expect(Array.from(d2!.bytes)).toEqual(Array.from(SAMPLE_PNG_BYTES));

    const d3 = decodeBase64Image(`data:image/png;base64,${stdB64}`);
    expect(d3?.mime).toBe("image/png");

    // Spoofed PNG data URI wrapping an SVG payload must be rejected
    const fakeSvg = btoa("<svg xmlns='http://www.w3.org/2000/svg'></svg>");
    expect(decodeBase64Image(`data:image/png;base64,${fakeSvg}`)).toBeNull();
  });

  test("parseInboundHandoff parses #img (recovering '+' from spaces), #url, ?from=shortcut, and ?relay", () => {
    // '+' in raw unencoded hash gets decoded to ' ' by URLSearchParams; verify recovery
    // 0x3e at byte index 8 (third byte of triplet) produces 6-bit value 62 ('+') in standard base64
    const stdB64 = toBase64(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x3e, 0x00, 0x00]));
    expect(stdB64).toContain("+");
    const hImg = parseInboundHandoff("", `#img=${stdB64}&name=wolf-ref&mode=compare`);
    expect(hImg).not.toBeNull();
    if (!hImg || hImg.kind !== "image") throw new Error("Expected image handoff");
    expect(hImg.rawBase64).toBe(stdB64);
    expect(hImg.name).toBe("wolf-ref");
    expect(hImg.mode).toBe("compare");
    expect(decodeBase64Image(hImg.rawBase64)?.mime).toBe("image/png");

    const hUrl = parseInboundHandoff(
      "?relay=https%3A%2F%2Frelay.workers.dev",
      "#url=https%3A%2F%2Fwww.chickensmoothie.com%2Fpet%2F1.png",
    );
    expect(hUrl).toEqual({
      kind: "url",
      rawUrl: "https://www.chickensmoothie.com/pet/1.png",
      mode: null,
      relay: "https://relay.workers.dev",
    });

    const hClip = parseInboundHandoff("?from=shortcut&mode=extract", "");
    expect(hClip).toEqual({
      kind: "clipboard",
      mode: "extract",
      relay: null,
    });

    const hCfg = parseInboundHandoff("?relay=https%3A%2F%2Frelay.workers.dev%2F", "");
    expect(hCfg).toEqual({
      kind: "config",
      relay: "https://relay.workers.dev",
    });

    // Disallowed insecure relay URL must be ignored
    expect(parseInboundHandoff("?relay=http%3A%2F%2Fevil.com", "")).toBeNull();
  });
});

describe("worker — Cloudflare CORS relay security policy & fetch handler", () => {
  test("validateTargetUrl strictly allows HTTPS default-port chickensmoothie.com hosts", () => {
    expect(workerIsAllowedCsHost("www.chickensmoothie.com")).toBe(true);
    expect(workerIsAllowedCsHost("notchickensmoothie.com")).toBe(false);

    const ok = validateTargetUrl("https://www.chickensmoothie.com/oekaki/image/image.php?id=55");
    expect(ok.ok).toBe(true);

    expect(validateTargetUrl("http://www.chickensmoothie.com/pet/1.png").ok).toBe(false);
    expect(validateTargetUrl("https://www.chickensmoothie.com:8443/pet/1.png").ok).toBe(false);
    expect(validateTargetUrl("https://u:p@www.chickensmoothie.com/pet/1.png").ok).toBe(false);
    const badHost = validateTargetUrl("https://evil.example/pet/1.png");
    expect(badHost.ok).toBe(false);
    if (!badHost.ok) expect(badHost.status).toBe(403);
  });

  test("resolveAllowedOrigin restricts to configured origins and localhost wildcard", () => {
    const cfg = "https://bowertree.github.io,http://localhost:*,http://127.0.0.1:*";
    expect(resolveAllowedOrigin("https://bowertree.github.io", cfg)).toBe("https://bowertree.github.io");
    expect(resolveAllowedOrigin("http://localhost:5173", cfg)).toBe("http://localhost:5173");
    expect(resolveAllowedOrigin("http://127.0.0.1:4123", cfg)).toBe("http://127.0.0.1:4123");
    expect(resolveAllowedOrigin("https://bowertree.github.io.evil.com", cfg)).toBeNull();
    expect(resolveAllowedOrigin("https://evil.com", cfg)).toBeNull();
  });

  test("isAllowedImageContentType allows raster images and rejects SVG/HTML", () => {
    expect(isAllowedImageContentType("image/png")).toBe(true);
    expect(isAllowedImageContentType("image/jpeg; charset=binary")).toBe(true);
    expect(isAllowedImageContentType("image/webp")).toBe(true);
    expect(isAllowedImageContentType("image/gif")).toBe(true);
    expect(isAllowedImageContentType("image/svg+xml")).toBe(false);
    expect(isAllowedImageContentType("text/html; charset=utf-8")).toBe(false);
    expect(isAllowedImageContentType(null)).toBe(false);
  });

  test("worker.fetch enforces origin, redirect host validation, raster MIME, and size cap", async () => {
    const origFetch = globalThis.fetch;
    try {
      // 1. Disallowed origin -> 403
      const rBadOrigin = await worker.fetch(
        new Request("https://relay.workers.dev/?url=https%3A%2F%2Fwww.chickensmoothie.com%2Fpet%2F1.png", {
          headers: { Origin: "https://attacker.example" },
        }),
        {},
      );
      expect(rBadOrigin.status).toBe(403);

      // 2. OPTIONS preflight for allowed origin -> 204
      const rPreflight = await worker.fetch(
        new Request("https://relay.workers.dev/?url=https%3A%2F%2Fwww.chickensmoothie.com%2Fpet%2F1.png", {
          method: "OPTIONS",
          headers: { Origin: "https://bowertree.github.io" },
        }),
        {},
      );
      expect(rPreflight.status).toBe(204);
      expect(rPreflight.headers.get("Access-Control-Allow-Origin")).toBe("https://bowertree.github.io");

      // 3. Redirect to disallowed external host -> 403 (SSRF / open-redirect guard)
      globalThis.fetch = (async () =>
        new Response(null, {
          status: 302,
          headers: { Location: "https://evil.example/secret.png" },
        })) as unknown as typeof fetch;

      const rBadRedirect = await worker.fetch(
        new Request("https://relay.workers.dev/?url=https%3A%2F%2Fwww.chickensmoothie.com%2Fpet%2F1.png", {
          headers: { Origin: "https://bowertree.github.io" },
        }),
        {},
      );
      expect(rBadRedirect.status).toBe(403);

      // 4. Redirect within chickensmoothie.com -> follows & returns image with CORS + nosniff
      let callCount = 0;
      globalThis.fetch = (async (input: string | URL | Request) => {
        callCount++;
        const u = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
        if (callCount === 1) {
          expect(u).toBe("https://www.chickensmoothie.com/pet/1.png");
          return new Response(null, {
            status: 302,
            headers: { Location: "https://static.chickensmoothie.com/pet/1.png" },
          });
        }
        expect(u).toBe("https://static.chickensmoothie.com/pet/1.png");
        return new Response(SAMPLE_PNG_BYTES, {
          status: 200,
          headers: { "Content-Type": "image/png" },
        });
      }) as unknown as typeof fetch;

      const rOk = await worker.fetch(
        new Request("https://relay.workers.dev/?url=https%3A%2F%2Fwww.chickensmoothie.com%2Fpet%2F1.png", {
          headers: { Origin: "https://bowertree.github.io" },
        }),
        {},
      );
      expect(rOk.status).toBe(200);
      expect(rOk.headers.get("Access-Control-Allow-Origin")).toBe("https://bowertree.github.io");
      expect(rOk.headers.get("X-Content-Type-Options")).toBe("nosniff");
      const outBytes = new Uint8Array(await rOk.arrayBuffer());
      expect(Array.from(outBytes)).toEqual(Array.from(SAMPLE_PNG_BYTES));

      // 5. Upstream returns HTML login page -> 415
      globalThis.fetch = (async () =>
        new Response("<html>Login</html>", {
          status: 200,
          headers: { "Content-Type": "text/html; charset=utf-8" },
        })) as unknown as typeof fetch;

      const rHtml = await worker.fetch(
        new Request("https://relay.workers.dev/?url=https%3A%2F%2Fwww.chickensmoothie.com%2Foekaki%2F1", {
          headers: { Origin: "https://bowertree.github.io" },
        }),
        {},
      );
      expect(rHtml.status).toBe(415);

      // 6. Upstream advertises Content-Length > 15 MiB -> 413
      globalThis.fetch = (async () =>
        new Response(null, {
          status: 200,
          headers: {
            "Content-Type": "image/png",
            "Content-Length": String(WORKER_MAX_IMAGE_BYTES + 1),
          },
        })) as unknown as typeof fetch;

      const rTooBig = await worker.fetch(
        new Request("https://relay.workers.dev/?url=https%3A%2F%2Fwww.chickensmoothie.com%2Fpet%2Fhuge.png", {
          headers: { Origin: "https://bowertree.github.io" },
        }),
        {},
      );
      expect(rTooBig.status).toBe(413);
    } finally {
      globalThis.fetch = origFetch;
    }
  });
});

import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const port = Number(process.env.PORT ?? 4173);

async function buildAppJs(): Promise<string> {
  const res = await Bun.build({
    entrypoints: [path.join(root, "src/app.ts")],
    target: "browser",
    format: "esm",
    minify: false,
  });
  if (!res.success) {
    throw new Error(res.logs.map((l) => l.message).join("\n"));
  }
  return await res.outputs[0]!.text();
}

const server = Bun.serve({
  port,
  async fetch(req) {
    const url = new URL(req.url);
    let pathname = url.pathname;
    if (pathname === "/") pathname = "/index.html";

    if (pathname === "/app.js") {
      const code = await buildAppJs();
      return new Response(code, { headers: { "content-type": "application/javascript; charset=utf-8" } });
    }
    if (pathname === "/styles.css") {
      return new Response(Bun.file(path.join(root, "src/styles.css")), {
        headers: { "content-type": "text/css; charset=utf-8" },
      });
    }

    const pubFile = Bun.file(path.join(root, "public", pathname.replace(/^\/+/, "")));
    if (await pubFile.exists()) {
      return new Response(pubFile);
    }
    return new Response("Not Found", { status: 404 });
  },
});

console.log(`Piyosuke dev server listening on http://localhost:${server.port}`);

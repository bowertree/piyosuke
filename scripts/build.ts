import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";

const root = path.resolve(import.meta.dir, "..");
const distDir = path.join(root, "dist");
const publicDir = path.join(root, "public");

await rm(distDir, { recursive: true, force: true });
await mkdir(distDir, { recursive: true });

// 1. Bundle TypeScript app with Bun.build
const result = await Bun.build({
  entrypoints: [path.join(root, "src/app.ts")],
  outdir: distDir,
  target: "browser",
  format: "esm",
  minify: true,
  sourcemap: "external",
});

if (!result.success) {
  for (const msg of result.logs) console.error(msg);
  process.exit(1);
}

// 2. Copy static web / PWA files
await cp(path.join(root, "src/styles.css"), path.join(distDir, "styles.css"));
for (const file of [
  "index.html",
  "manifest.webmanifest",
  "sw.js",
  "icon.svg",
  "icon-maskable.svg",
  "apple-touch-icon.png",
  "Send-to-Piyosuke.shortcut",
]) {
  await cp(path.join(publicDir, file), path.join(distDir, file));
}

// 3. Emit single-file standalone HTML (download & open anywhere with zero server)
const [html, css, js] = await Promise.all([
  readFile(path.join(publicDir, "index.html"), "utf8"),
  readFile(path.join(root, "src/styles.css"), "utf8"),
  readFile(path.join(distDir, "app.js"), "utf8"),
]);

// Escape closing script tags safely for inline embedding
const safeJs = js.replace(/<\/script/gi, "<\\/script");
const standalone = html
  .replace(/<link rel="manifest"[^>]*>\s*/i, "")
  .replace(/<link rel="stylesheet" href="\.\/styles\.css"\s*\/?>/i, `<style>\n${css}\n</style>`)
  .replace(
    /<script type="module" src="\.\/app\.js"><\/script>/i,
    `<script type="module">\n${safeJs}\n</script>`,
  );

const standalonePath = path.join(distDir, "piyosuke-standalone.html");
await writeFile(standalonePath, standalone, "utf8");

console.log(
  `Built dist/ (app.js: ${(js.length / 1024).toFixed(1)} KB, piyosuke-standalone.html: ${(standalone.length / 1024).toFixed(1)} KB)`,
);

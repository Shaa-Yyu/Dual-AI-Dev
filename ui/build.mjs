import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const OUT_PATH = path.resolve(__dirname, "..", "server", "assets", "task-tree.html");

const result = await esbuild.build({
  entryPoints: [path.join(__dirname, "src", "main.js")],
  bundle: true,
  minify: true,
  format: "iife",
  target: ["es2022"],
  write: false,
  logLevel: "info",
});

const jsBundle = result.outputFiles[0].text.replace(/<\/script>/gi, "<\\/script>");
const cssText = fs.readFileSync(path.join(__dirname, "src", "styles.css"), "utf8");

const html = `<!doctype html>
<html lang="zh-CN">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>多 Agent 任务树</title>
  <style>${cssText}</style>
</head>
<body>
  <div id="app"></div>
  <script>${jsBundle}</script>
</body>
</html>
`;

fs.mkdirSync(path.dirname(OUT_PATH), { recursive: true });
fs.writeFileSync(OUT_PATH, html, "utf8");
console.log(`Built single-file MCP App: ${OUT_PATH} (${(Buffer.byteLength(html, "utf8") / 1024).toFixed(1)} KiB)`);

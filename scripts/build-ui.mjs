#!/usr/bin/env node
/**
 * Bundles `ui/src/app.js` + `ui/src/styles.css` + `ui/src/index.html` into a single
 * self-contained MCP App HTML resource (`ui/dist/app.html`, <500 KB, zero external URLs,
 * zero `localStorage` references).
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, "..");
const SRC_DIR = path.join(ROOT, "ui/src");
const DIST_FILE = path.join(ROOT, "ui/dist/app.html");

async function build() {
  const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, "package.json"), "utf8"));
  const appVersion = typeof pkg?.version === "string" && pkg.version.trim() ? pkg.version.trim() : "1.0.0";
  const htmlTemplate = fs.readFileSync(path.join(SRC_DIR, "index.html"), "utf8");
  const rawCss = fs.readFileSync(path.join(SRC_DIR, "styles.css"), "utf8");
  const cssMinified = await esbuild.transform(rawCss, { loader: "css", minify: true });
  const stylesCss = cssMinified.code.trim();

  const bundleResult = await esbuild.build({
    entryPoints: [path.join(SRC_DIR, "app.js")],
    bundle: true,
    write: false,
    format: "iife",
    platform: "browser",
    target: ["es2022"],
    minify: true,
    legalComments: "eof",
    define: {
      __APP_VERSION__: JSON.stringify(appVersion),
    },
    banner: {
      js: "/*! AGY Lazy Prompt (MIT). Includes @modelcontextprotocol/ext-apps (Apache-2.0/MIT), @modelcontextprotocol/sdk (MIT), zod (MIT), and Lucide/Feather icon paths (ISC/MIT). See THIRD_PARTY_NOTICES.md. */",
    },
  });

  const jsCode = bundleResult.outputFiles[0].text;
  const safeCss = stylesCss.replace(/<\/style/gi, "<\\/style");
  const safeJs = jsCode.replace(/<\/script/gi, "<\\/script");

  const outHtml = htmlTemplate
    .replace("<!-- INLINE_STYLES -->", () => `<style>${safeCss}</style>`)
    .replace("<!-- INLINE_SCRIPT -->", () => `<script>${safeJs}</script>`);

  // Validate strict MCP App single-file invariants
  const byteSize = Buffer.byteLength(outHtml, "utf8");
  assert.ok(byteSize < 500 * 1024, `ui/dist/app.html exceeds 500 KB (${byteSize} bytes)`);
  assert.equal(
    /<(?:script|link|img)\b[^>]+(?:src|href)=["']https?:/i.test(outHtml),
    false,
    "ui/dist/app.html must not reference external http(s) assets"
  );
  assert.equal(
    /\blocalStorage\b/.test(outHtml),
    false,
    "ui/dist/app.html must not use localStorage"
  );

  fs.mkdirSync(path.dirname(DIST_FILE), { recursive: true });
  fs.writeFileSync(DIST_FILE, outHtml, "utf8");
  console.log(`Built ui/dist/app.html (${(byteSize / 1024).toFixed(1)} KB)`);
}

build().catch((err) => {
  console.error("Build failed:", err);
  process.exit(1);
});

// Site bundler.
//
// The repository holds the TUI as plain ES modules and stylesheets, served as
// they are for local work. A browser finds each module only after fetching the
// one that imports it, so serving them unbundled costs a round trip per level
// of the import graph. This script builds the deployable site in _site/: a copy
// of the repository in which index.html carries its stylesheets minified and
// inline and loads one minified module bundle. What gets bundled is the markup
// between the bundle markers in index.html: its stylesheets in document order
// and its module script as the entry. Dynamic import() targets become chunks
// loaded on demand. Run via `make build` / `npm run build`; CI runs it before
// every deploy (.github/workflows/deploy.yml).

import { copyFile, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import path from "node:path";
import * as esbuild from "esbuild";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const OUT_DIR = "_site";
const ASSETS_DIR = "assets";
const INDENT = " ".repeat(8);
const MARKERS = /<!-- bundle:start -->([\s\S]*?)<!-- bundle:end -->/;
const STYLESHEET = /<link rel="stylesheet" href="([^"]+)" \/>/g;
const MODULE_SCRIPT = /<script type="module" src="([^"]+)"><\/script>/;

// Lists the repository files present on disk: tracked ones and untracked ones
// git does not ignore.
function repoFiles() {
  const out = execFileSync(
    "git",
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    { cwd: ROOT, encoding: "utf8" },
  );
  return out.split("\0").filter((f) => f && existsSync(path.join(ROOT, f)));
}

async function copyRepo(outDir) {
  const files = repoFiles();
  for (const file of files) {
    const to = path.join(outDir, file);
    await mkdir(path.dirname(to), { recursive: true });
    await copyFile(path.join(ROOT, file), to);
  }
  return files.length;
}

// Reads the stylesheets and module entry between the bundle markers; throws on
// any other markup there.
function bundleInputs(index) {
  const block = index.match(MARKERS)?.[1];
  if (block === undefined) throw new Error("index.html has no bundle markers");

  const stylesheets = [...block.matchAll(STYLESHEET)].map((m) => m[1]);
  const entry = block.match(MODULE_SCRIPT)?.[1];
  const rest = block.replace(STYLESHEET, "").replace(MODULE_SCRIPT, "").trim();
  if (rest) throw new Error(`unexpected markup between bundle markers: ${rest}`);
  if (!entry) throw new Error("no module script between bundle markers");
  return { stylesheets, entry };
}

// Bundles the stylesheets in order into one minified stylesheet; returns its text.
async function bundleCss(stylesheets) {
  const result = await esbuild.build({
    stdin: {
      contents: stylesheets.map((href) => `@import "./${href}";`).join("\n"),
      resolveDir: ROOT,
      loader: "css",
    },
    bundle: true,
    minify: true,
    write: false,
    logLevel: "warning",
  });
  return result.outputFiles[0].text.trim();
}

// Bundles the module graph from `entry` into content-hashed files under the
// assets directory; returns the entry bundle's path relative to the site root.
async function bundleJs(entry, outDir) {
  const result = await esbuild.build({
    absWorkingDir: ROOT,
    entryPoints: [entry],
    bundle: true,
    minify: true,
    format: "esm",
    splitting: true,
    outdir: path.join(outDir, ASSETS_DIR),
    entryNames: "[name]-[hash]",
    chunkNames: "[name]-[hash]",
    metafile: true,
    logLevel: "warning",
  });
  const [main] = Object.entries(result.metafile.outputs).find(([, o]) => o.entryPoint);
  return path.posix.relative(OUT_DIR, main);
}

async function main() {
  const outDir = path.join(ROOT, OUT_DIR);
  await rm(outDir, { recursive: true, force: true });
  const fileCount = await copyRepo(outDir);

  const index = await readFile(path.join(ROOT, "index.html"), "utf8");
  const { stylesheets, entry } = bundleInputs(index);
  const style = await bundleCss(stylesheets);
  const script = await bundleJs(entry, outDir);

  const html = index.replace(
    MARKERS,
    `<style>${style}</style>\n${INDENT}<script type="module" src="${script}"></script>`,
  );
  await writeFile(path.join(outDir, "index.html"), html);

  console.log(
    `✓ ${OUT_DIR}: ${fileCount} files, ${stylesheets.length} stylesheets inline, ${entry} -> ${script}`,
  );
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});

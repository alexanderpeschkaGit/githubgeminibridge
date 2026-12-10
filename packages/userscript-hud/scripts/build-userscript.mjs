import fs from "fs";
import path from "path";
import { fileURLToPath } from "url";
import { createRequire } from "module";
import { spawnSync } from "node:child_process";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, "../../..");
const hudDir = path.resolve(__dirname, "..");

// Resolve esbuild via packages/edge-worker/node_modules if needed
const req = createRequire(
  path.join(rootDir, "packages/edge-worker/package.json"),
);
let esbuild;
try {
  esbuild = req("esbuild");
} catch (e) {
  esbuild = await import("esbuild");
}

const USERSCRIPT_BANNER = (version) => `// ==UserScript==
// @name         Gemini Git Bridge & Shadow-DOM HUD
// @namespace    https://gemini-git-bridge.sikanda.workers.dev/
// @version      ${version}
// @description  Commit code & search/replace patches directly from Google Gemini & AI Studio to GitHub via Cloudflare Worker (Shadow-DOM HUD)
// @author       Antigravity
// @match        https://gemini.google.com/*
// @match        https://aistudio.google.com/*
// @grant        GM_xmlhttpRequest
// @grant        GM_notification
// @grant        GM_setValue
// @grant        GM_getValue
// @grant        GM_addStyle
// @noframes
// @connect      gemini-git-bridge.sikanda.workers.dev
// @connect      *.workers.dev
// @connect      raw.githubusercontent.com
// @downloadURL  https://raw.githubusercontent.com/alexanderpeschkaGit/githubgeminibridge/main/gemini-bridge.user.js
// @updateURL    https://raw.githubusercontent.com/alexanderpeschkaGit/githubgeminibridge/main/gemini-bridge.user.js
// @run-at       document-idle
// ==/UserScript==
`;

const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;
const BUMP_KINDS = ["major", "minor", "patch"];
const SHARED_VERSION_PATTERN =
  /(export\s+const\s+BRIDGE_VERSION\s*=\s*['"])([^'"]+)(['"]\s*;)/;

function readCliOption(name) {
  const option = process.argv
    .slice(2)
    .find((arg) => arg.startsWith(`--${name}=`));
  return option ? option.slice(name.length + 3).trim() : "";
}

function bumpSemver(version, kind) {
  const match = version.match(SEMVER_PATTERN);
  if (!match)
    throw new Error(`Unsupported version "${version}" (expected x.y.z)`);
  const [major, minor, patch] = match.slice(1).map(Number);
  if (kind === "major") return `${major + 1}.0.0`;
  if (kind === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

/**
 * shared/version.ts is the single source of truth for the release version.
 * Tampermonkey only re-downloads when @version increases, so releases pass
 * --bump=patch|minor|major (or --version=x.y.z); a plain build never bumps.
 * Sub-package package.json manifests remain static ("0.0.0") and are never mutated.
 */
function resolveSharedVersion(targetRootDir) {
  const sharedVersionPath = path.join(targetRootDir, "shared/version.ts");
  if (!fs.existsSync(sharedVersionPath)) {
    throw new Error(`Shared version file not found: ${sharedVersionPath}`);
  }
  const raw = fs.readFileSync(sharedVersionPath, "utf8");
  const match = raw.match(SHARED_VERSION_PATTERN);
  const current = match ? match[2].trim() : "";
  if (!SEMVER_PATTERN.test(current)) {
    throw new Error(
      `Invalid or missing BRIDGE_VERSION in ${sharedVersionPath}`,
    );
  }

  const bumpKind = readCliOption("bump").toLowerCase();
  const pinned = readCliOption("version");
  if (bumpKind && !BUMP_KINDS.includes(bumpKind)) {
    throw new Error(`--bump must be one of: ${BUMP_KINDS.join(", ")}`);
  }
  if (pinned && !SEMVER_PATTERN.test(pinned)) {
    throw new Error(`--version must match x.y.z, got "${pinned}"`);
  }

  const next = pinned || (bumpKind ? bumpSemver(current, bumpKind) : current);
  if (next !== current) {
    fs.writeFileSync(
      sharedVersionPath,
      raw.replace(SHARED_VERSION_PATTERN, `$1${next}$3`),
      "utf8",
    );
    console.log(
      `[Build Userscript] Version ${current} -> ${next} (shared/version.ts)`,
    );
  }

  return next;
}

async function build() {
  const version = resolveSharedVersion(rootDir);
  console.log(
    `[Build Userscript] Bundling packages/userscript-hud/src/index.ts... (v${version})`,
  );
  const entryPoint = path.join(hudDir, "src/index.ts");
  const distDir = path.join(hudDir, "dist");
  const distTarget = path.join(distDir, "gemini-bridge.user.js");
  const rootTarget = path.join(rootDir, "gemini-bridge.user.js");

  if (!fs.existsSync(distDir)) {
    fs.mkdirSync(distDir, { recursive: true });
  }

  let tscPath;
  try {
    const tsPkgPath = req.resolve("typescript/package.json");
    const tsPkg = JSON.parse(fs.readFileSync(tsPkgPath, "utf8"));
    const binRel =
      typeof tsPkg.bin === "string" ? tsPkg.bin : tsPkg.bin?.tsc || "bin/tsc";
    tscPath = path.resolve(path.dirname(tsPkgPath), binRel);
  } catch {
    tscPath = req.resolve("typescript/bin/tsc");
  }
  const typecheck = spawnSync(process.execPath, [tscPath, "--noEmit"], {
    cwd: hudDir,
    stdio: "inherit",
  });
  if (typecheck.status !== 0) {
    console.error("[Build Userscript] Typecheck failed; aborting bundle.");
    process.exit(1);
  }

  const result = await esbuild.build({
    entryPoints: [entryPoint],
    bundle: true,
    write: false,
    format: "iife",
    target: "es2022",
    minify: false,
    banner: {
      js: USERSCRIPT_BANNER(version),
    },
  });

  if (result.errors.length > 0) {
    console.error(
      "[Build Userscript] Build failed with errors:",
      result.errors,
    );
    process.exit(1);
  }

  const bundledCode = result.outputFiles[0].text;

  fs.writeFileSync(distTarget, bundledCode, "utf8");
  console.log(
    `[Build Userscript] Wrote: ${distTarget} (${(bundledCode.length / 1024).toFixed(1)} KB)`,
  );

  fs.writeFileSync(rootTarget, bundledCode, "utf8");
  console.log(`[Build Userscript] Synced to root: ${rootTarget}`);
  console.log("✅ [Build Userscript] Userscript successfully built.");
}

build().catch((err) => {
  console.error("[Build Userscript] Fatal error:", err);
  process.exit(1);
});

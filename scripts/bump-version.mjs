#!/usr/bin/env node
/**
 * Single-source version management utility for shared/version.ts.
 *
 * Exports pure helpers for build scripts, CI, smoke tests, and dev-server parity:
 *   - readSharedVersion(rootDir?)
 *   - writeSharedVersion(nextVersion, rootDir?)
 *   - bumpSemver(version, kind)
 *   - parseBumpTagFromMessage(message)
 *
 * CLI usage:
 *   node scripts/bump-version.mjs              # prints current BRIDGE_VERSION
 *   node scripts/bump-version.mjs patch        # bumps +0.0.1 in shared/version.ts
 *   node scripts/bump-version.mjs minor        # bumps +0.1.0 in shared/version.ts
 *   node scripts/bump-version.mjs major        # bumps +1.0.0 in shared/version.ts
 *   node scripts/bump-version.mjs 3.2.0        # sets explicit x.y.z in shared/version.ts
 */
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_ROOT_DIR = path.resolve(__dirname, "..");
export const SHARED_VERSION_REL_PATH = "shared/version.ts";

export const SEMVER_PATTERN = /^(\d+)\.(\d+)\.(\d+)$/;
export const BUMP_KINDS = ["major", "minor", "patch"];
const VERSION_EXPORT_PATTERN =
  /(export\s+const\s+BRIDGE_VERSION\s*=\s*['"])([^'"]+)(['"]\s*;)/;

export function parseSharedVersionSource(source) {
  const match = String(source || "").match(VERSION_EXPORT_PATTERN);
  const version = match ? match[2].trim() : "";
  if (!SEMVER_PATTERN.test(version)) {
    throw new Error(
      `Invalid or missing BRIDGE_VERSION in ${SHARED_VERSION_REL_PATH} (got "${version}")`,
    );
  }
  return version;
}

export function readSharedVersion(rootDir = DEFAULT_ROOT_DIR) {
  const versionPath = path.join(rootDir, SHARED_VERSION_REL_PATH);
  if (!fs.existsSync(versionPath)) {
    throw new Error(`Shared version file not found: ${versionPath}`);
  }
  const raw = fs.readFileSync(versionPath, "utf8");
  return parseSharedVersionSource(raw);
}

export function bumpSemver(version, kind) {
  const normalizedKind = String(kind || "")
    .trim()
    .toLowerCase();
  if (!BUMP_KINDS.includes(normalizedKind)) {
    throw new Error(
      `Unsupported bump kind "${kind}" (expected one of: ${BUMP_KINDS.join(", ")})`,
    );
  }
  const match = String(version || "")
    .trim()
    .match(SEMVER_PATTERN);
  if (!match) {
    throw new Error(`Unsupported version "${version}" (expected x.y.z)`);
  }
  const [major, minor, patch] = match.slice(1).map(Number);
  if (normalizedKind === "major") return `${major + 1}.0.0`;
  if (normalizedKind === "minor") return `${major}.${minor + 1}.0`;
  return `${major}.${minor}.${patch + 1}`;
}

export function writeSharedVersion(nextVersion, rootDir = DEFAULT_ROOT_DIR) {
  const trimmed = String(nextVersion || "").trim();
  if (!SEMVER_PATTERN.test(trimmed)) {
    throw new Error(`Version must match x.y.z, got "${nextVersion}"`);
  }
  const versionPath = path.join(rootDir, SHARED_VERSION_REL_PATH);
  const currentRaw = fs.existsSync(versionPath)
    ? fs.readFileSync(versionPath, "utf8")
    : `export const BRIDGE_VERSION = '${trimmed}';\n`;

  if (!VERSION_EXPORT_PATTERN.test(currentRaw)) {
    throw new Error(`Could not locate BRIDGE_VERSION export in ${versionPath}`);
  }
  const updated = currentRaw.replace(VERSION_EXPORT_PATTERN, `$1${trimmed}$3`);
  if (updated !== currentRaw) {
    fs.writeFileSync(versionPath, updated, "utf8");
  }
  return trimmed;
}

/**
 * Parses commit/PR bump directives from a commit subject or message.
 * Supports both concise tags ([no-bump], [major], [minor], [patch]) and
 * explicit aliases ([bump:none], [bump:major], [bump:minor], [bump:patch]).
 *
 * Precedence: none > major > minor > patch. Returns '' when no tag is present.
 */
export function parseBumpTagFromMessage(message) {
  const text = String(message || "");
  if (!text) return "";
  if (/\[(?:no-bump|bump:none)\]/i.test(text)) return "none";
  if (/\[(?:major|bump:major)\]/i.test(text)) return "major";
  if (/\[(?:minor|bump:minor)\]/i.test(text)) return "minor";
  if (/\[(?:patch|bump:patch)\]/i.test(text)) return "patch";
  return "";
}

function runCli(argv = process.argv.slice(2)) {
  const arg = (argv[0] || "").trim();
  const current = readSharedVersion(DEFAULT_ROOT_DIR);
  if (!arg || arg === "--print" || arg === "current") {
    console.log(current);
    return;
  }

  let next = "";
  const lower = arg.toLowerCase();
  if (BUMP_KINDS.includes(lower)) {
    next = bumpSemver(current, lower);
  } else if (SEMVER_PATTERN.test(arg)) {
    next = arg;
  } else {
    console.error(
      `Usage: node scripts/bump-version.mjs [patch|minor|major|x.y.z] (got "${arg}")`,
    );
    process.exit(1);
  }

  writeSharedVersion(next, DEFAULT_ROOT_DIR);
  console.log(
    `[bump-version] ${SHARED_VERSION_REL_PATH}: ${current} -> ${next}`,
  );
}

const isDirectRun =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(__filename);
if (isDirectRun) {
  try {
    runCli();
  } catch (err) {
    console.error(`[bump-version] Error: ${err?.message || String(err)}`);
    process.exit(1);
  }
}

#!/usr/bin/env node
/**
 * Regression Suite: "Only Last Commits" changed-file mix mode
 *
 * Asserts (fully offline):
 * 1. shouldSkipTarEntry onlyPaths allowlist: include/exclude, .repomixignore* exemption,
 *    intersection with includePaths, empty/undefined allowlist, oversized precedence and
 *    backward-compatible 4-argument calls.
 * 2. Only-mode mixer integration with a mocked fetch (1 commit list + at most 1 compare +
 *    at most 1 root detail + tarball): only changed tarball files are emitted, <recent_commits>
 *    present, <volatile_files> absent, Link rel=next ignored (first-page-only compare),
 *    300-file cap flag, rename (previous_filename), root-commit detail union,
 *    24,000-char metadata cap and changedFileCount.
 * 3. Hard errors: failed commit list fetch, non-OK compare fetch, zero commits, zero
 *    resolved paths and an empty post-scan inclusion (only ignore files survive) => status
 *    ERROR; count clamping 1 / 50 / 999 (999 => 50) and default 30.
 * 4. HUD storage defaults (false / 30), shared clamping and persisted mutual exclusion.
 * 5. HUD source wiring: labels, shared min/max bounds, disabled state and persistence keys.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";
import { resolveEsbuild } from "./ts-loader.mjs";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const esbuild = resolveEsbuild(ROOT);

const HEAD_OID = "abcdef0123456789abcdef0123456789abcdef01";
const CHANGED_ONE = "src/changed.ts";
const CHANGED_TWO = "src/changed-two.ts";
const CHANGED_DOCS_ONLY = "docs/only-meta.md";
const UNCHANGED = "src/unchanged.ts";

function writeOctal(buffer, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, "0");
  buffer.write(text, offset, length - 1, "ascii");
  buffer[offset + length - 1] = 0;
}

function tarHeader({ name, size, typeflag }) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, "utf8");
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, "ascii");
  header.write("ustar", 257, 6, "ascii");
  header.write("00", 263, 2, "ascii");
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, "0"), 148, 6, "ascii");
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function buildTarGz(entries) {
  const blocks = [];
  const pax = Buffer.from(`52 comment=${HEAD_OID}\n`, "utf8");
  blocks.push(
    tarHeader({ name: "pax_global_header", size: pax.length, typeflag: "g" }),
  );
  blocks.push(pax, Buffer.alloc((512 - (pax.length % 512)) % 512, 0));

  for (const entry of entries) {
    const content = Buffer.from(entry.content, "utf8");
    blocks.push(
      tarHeader({
        name: `owner-repo-${HEAD_OID}/${entry.path}`,
        size: content.length,
        typeflag: "0",
      }),
    );
    blocks.push(content, Buffer.alloc((512 - (content.length % 512)) % 512, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function buildTarGzNoPax(entries) {
  const blocks = [];
  for (const entry of entries) {
    const content = Buffer.from(entry.content, "utf8");
    blocks.push(
      tarHeader({
        name: `owner-repo-shortref/${entry.path}`,
        size: content.length,
        typeflag: "0",
      }),
    );
    blocks.push(content, Buffer.alloc((512 - (content.length % 512)) % 512, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function bundleUrl(entryRelativePath) {
  return esbuild
    .build({
      entryPoints: [path.join(ROOT, entryRelativePath)],
      bundle: true,
      write: false,
      format: "esm",
      platform: "node",
    })
    .then(
      (build) =>
        `data:text/javascript;base64,${Buffer.from(build.outputFiles[0].text).toString("base64")}`,
    );
}

// --- 1. Header-level allowlist -------------------------------------------------
const tarScanUrl = await bundleUrl(
  "packages/edge-worker/src/modules/mixerTarScan.ts",
);
const { shouldSkipTarEntry } = await import(tarScanUrl);

const skip = (relPath, size, typeflag, includePaths, onlyPaths) =>
  shouldSkipTarEntry(relPath, size, typeflag, includePaths, onlyPaths);

assert.equal(
  skip(CHANGED_ONE, 100, "0", undefined, new Set([CHANGED_ONE])).skip,
  false,
  "allowlisted path is included",
);
assert.equal(
  skip(UNCHANGED, 100, "0", undefined, new Set([CHANGED_ONE])).reason,
  "NOT_INCLUDED",
  "non-allowlisted path is skipped",
);
assert.equal(
  skip(".repomixignore", 100, "0", undefined, new Set([CHANGED_ONE])).skip,
  false,
  ".repomixignore is exempt from onlyPaths",
);
assert.equal(
  skip(".repomixignore.cf", 100, "0", undefined, new Set([CHANGED_ONE])).skip,
  false,
  ".repomixignore.cf is exempt from onlyPaths",
);
assert.equal(
  skip(CHANGED_ONE, 100, "0", ["src/"], new Set([CHANGED_ONE])).skip,
  false,
  "includePaths and onlyPaths intersect",
);
assert.equal(
  skip("src/other.ts", 100, "0", ["src/"], new Set([CHANGED_DOCS_ONLY])).reason,
  "NOT_INCLUDED",
  "onlyPaths cannot bypass includePaths",
);
assert.equal(
  skip(CHANGED_DOCS_ONLY, 100, "0", ["src/"], new Set([CHANGED_DOCS_ONLY]))
    .reason,
  "NOT_INCLUDED",
  "includePaths still excludes outside paths",
);
assert.equal(
  skip("src/free.ts", 100, "0", undefined, undefined).skip,
  false,
  "undefined onlyPaths skips nothing extra",
);
assert.equal(
  skip("src/free.ts", 100, "0", ["src/"], new Set()).skip,
  false,
  "empty onlyPaths skips nothing extra",
);
assert.equal(
  skip("src/free.ts", 100, "0", ["src/"]).skip,
  false,
  "4-argument calls stay backward compatible",
);
assert.equal(
  skip("src/free.ts", 100, "0").skip,
  false,
  "3-argument calls stay backward compatible",
);
assert.equal(
  skip("src/big.ts", 600000, "0", undefined, new Set(["src/big.ts"])).reason,
  "OVERSIZED",
  "allowlisted oversized files stay OVERSIZED",
);
assert.equal(
  skip("src/big.ts", 600000, "0", ["src/"], new Set(["src/big.ts"])).reason,
  "OVERSIZED",
  "intersection never bypasses the size guard",
);
console.log(
  "PASS: onlyPaths header allowlist, intersection, ignore exemption and size precedence",
);

// --- 2. Mixer integration (mocked fetch, real recentCommits) -------------------
const mixerBuild = await esbuild.build({
  entryPoints: [path.join(ROOT, "packages/edge-worker/src/modules/mixer.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "mock-github-only-test",
      setup(build) {
        build.onResolve({ filter: /\.\.\/utils\/github$/ }, () => ({
          path: "github-mocks",
          namespace: "test-mock",
        }));
        build.onLoad(
          { filter: /^github-mocks$/, namespace: "test-mock" },
          () => ({
            contents: `
          export const parseRepoOwner = (...args) => globalThis.__onlyMixMocks.parseRepoOwner(...args);
          export const getBranchHeadOid = (...args) => globalThis.__onlyMixMocks.getBranchHeadOid(...args);
          export const commitSingleFileViaGraphQL = (...args) => globalThis.__onlyMixMocks.commitSingleFileViaGraphQL(...args);
          export class BranchNotFoundError extends Error { constructor(o, r, b, d) { super(); this.defaultBranch = d; } }
        `,
            loader: "js",
          }),
        );
      },
    },
  ],
});

let getBranchHeadOidCalls = 0;
globalThis.__onlyMixMocks = {
  parseRepoOwner(value) {
    const [owner, repo] = value.split("/");
    return { owner, repo };
  },
  async getBranchHeadOid() {
    getBranchHeadOidCalls++;
    return {
      headOid: HEAD_OID,
      resolvedBranch: "main",
      repositoryId: "repo-id",
    };
  },
  async commitSingleFileViaGraphQL() {
    return { oid: HEAD_OID, url: "https://github.com/test/repo/commit/next" };
  },
};

const mixerUrl = `data:text/javascript;base64,${Buffer.from(mixerBuild.outputFiles[0].text).toString("base64")}`;
const { handleMixRequest } = await import(mixerUrl);

const mixLimitsUrl = await bundleUrl("shared/mixLimits.ts");
const sharedMixLimits = await import(mixLimitsUrl);

const chunkerUrl = await bundleUrl(
  "packages/edge-worker/src/modules/mixChunker.ts",
);
const {
  ONLY_LAST_COMMITS_METADATA_CHARS,
  MAX_RECENT_COMMITS_CHARS,
  RECENT_COMMITS_TRUNCATION_MARKER,
} = await import(chunkerUrl);

const tarballGz = buildTarGz([
  { path: ".repomixignore", content: "# no ignore rules\n" },
  { path: CHANGED_ONE, content: "export const changed = 1;\n" },
  { path: CHANGED_TWO, content: "export const changedTwo = 2;\n" },
  { path: UNCHANGED, content: "export const untouched = 3;\n" },
]);

const sha = (index) => index.toString(16).padStart(40, "0");
const PARENT_SHA = sha(9999);
const makeCommits = (count, titleLength = 0, { rootCommit = false } = {}) =>
  Array.from({ length: count }, (_, index) => ({
    sha: sha(index),
    title: `${titleLength > 0 ? "x".repeat(titleLength) : "feat: change"} ${index}`,
    parents:
      rootCommit && index === count - 1
        ? []
        : [{ sha: index === count - 1 ? PARENT_SHA : sha(index + 1) }],
  }));

const realFetch = globalThis.fetch;
const listCalls = [];
const compareCalls = [];
const detailCalls = [];
const tarballCalls = [];
let activeCommits = [];
let activeCompareFiles = [];
let activeCompareNextPage = null;
let activeDetailFiles = {};
let activeFailed = false;
let activeCompareFailed = false;
let activeTarballGz = tarballGz;

const jsonResponse = (value, extraHeaders = {}) =>
  new Response(JSON.stringify(value), {
    status: 200,
    headers: { "content-type": "application/json", ...extraHeaders },
  });

globalThis.fetch = async (url) => {
  const target = String(url);
  if (target.includes("/tarball/")) {
    tarballCalls.push(target);
    return new Response(activeTarballGz, {
      status: 200,
      headers: { "content-type": "application/gzip" },
    });
  }
  const listMatch = target.match(/\/commits\?sha=[^&]*&per_page=(\d+)/);
  if (listMatch) {
    listCalls.push(Number(listMatch[1]));
    if (activeFailed) return new Response("forbidden", { status: 403 });
    return jsonResponse(
      activeCommits.map((commit) => ({
        sha: commit.sha,
        commit: {
          message: commit.title,
          author: { name: "Dev", date: "2026-11-20" },
        },
        parents: commit.parents ?? [],
      })),
    );
  }
  const compareMatch = target.match(/\/compare\/([^?]+)/);
  if (compareMatch) {
    const parsedUrl = new URL(target);
    const page = Number(parsedUrl.searchParams.get("page") || "1");
    compareCalls.push({
      url: target,
      spec: decodeURIComponent(compareMatch[1]),
      page,
    });
    if (activeCompareFailed)
      return new Response("compare failed", { status: 500 });
    const headers = activeCompareNextPage
      ? {
          Link: `<https://api.github.com/repos/test/repo/compare/${compareMatch[1]}?per_page=300&page=${activeCompareNextPage}>; rel="next"`,
        }
      : {};
    return jsonResponse(
      {
        files: activeCompareFiles.map((entry) =>
          typeof entry === "string"
            ? { filename: entry, status: "modified" }
            : entry,
        ),
      },
      headers,
    );
  }
  const detailMatch = target.match(/\/commits\/([0-9a-f]+)$/);
  if (detailMatch) {
    const shaValue = detailMatch[1];
    detailCalls.push(shaValue);
    return jsonResponse({
      files: (activeDetailFiles[shaValue] ?? []).map((entry) =>
        typeof entry === "string"
          ? { filename: entry, status: "added" }
          : entry,
      ),
    });
  }
  throw new Error(`Unexpected fetch: ${target}`);
};

async function runMix(overrides, plan = {}) {
  listCalls.length = 0;
  compareCalls.length = 0;
  detailCalls.length = 0;
  tarballCalls.length = 0;
  getBranchHeadOidCalls = 0;
  activeFailed = plan.failed === true;
  activeCompareFailed = plan.compareFailed === true;
  activeTarballGz = plan.tarballGz ?? tarballGz;
  activeCommits =
    plan.commits ??
    makeCommits(plan.count ?? 2, 0, { rootCommit: plan.rootCommit });
  activeCompareFiles = plan.compareFiles ?? [
    CHANGED_ONE,
    CHANGED_DOCS_ONLY,
    CHANGED_TWO,
  ];
  activeCompareNextPage = plan.compareNextPage ?? null;
  activeDetailFiles = plan.detailFilesBySha ?? {};
  return handleMixRequest(
    { repo: "test/repo", branch: "main", ...overrides },
    "token",
  );
}

const contentFiles = (xml) =>
  Array.from(
    xml.matchAll(/  <file path="([^"]+)"><!\[CDATA\[/g),
    (match) => match[1],
  );

{
  const result = await runMix({ onlyLastCommits: true });
  assert.equal(
    result.status,
    "OK",
    `only-mode mix succeeds: ${result.errorMessage || ""}`,
  );
  assert.equal(result.headOid, HEAD_OID);
  assert.equal(tarballCalls.length, 1, "tarball is fetched exactly once");
  assert.equal(
    tarballCalls[0],
    `https://api.github.com/repos/test/repo/tarball/${sha(0)}`,
    "only-mode pins tarball fetch to exact 40-char newestOid SHA",
  );
  assert.equal(listCalls.length, 1, "commit list is fetched exactly once");
  assert.equal(
    listCalls[0],
    sharedMixLimits.DEFAULT_LAST_COMMITS_COUNT,
    "omitted count defaults to shared default",
  );
  assert.equal(
    compareCalls.length,
    1,
    "compare endpoint is fetched exactly once",
  );
  assert.equal(
    compareCalls[0].spec,
    `${PARENT_SHA}...${sha(0)}`,
    "compare uses oldest first parent to newest",
  );
  assert.equal(
    detailCalls.length,
    0,
    "only-mode issues zero per-commit detail calls",
  );
  assert.ok(
    result.xmlContent.includes("<recent_commits>"),
    "only-mode embeds recent commit metadata",
  );
  assert.equal(
    result.xmlContent.includes("<volatile_files>"),
    false,
    "only-mode omits <volatile_files>",
  );
  assert.deepEqual(
    contentFiles(result.xmlContent).sort(),
    [CHANGED_ONE, CHANGED_TWO].sort(),
    "only changed tarball files are emitted (.repomixignore stays parse-only)",
  );
  assert.equal(
    result.xmlContent.includes(`<file path="${UNCHANGED}"><![CDATA[`),
    false,
    "unchanged file content is excluded",
  );
  const tree = result.xmlContent.match(
    /<file_tree>\n([\s\S]*?)\n<\/file_tree>/,
  )[1];
  assert.ok(
    tree.includes(CHANGED_ONE) &&
      tree.includes(CHANGED_TWO) &&
      !tree.includes(".repomixignore"),
    "file_tree lists only included files",
  );
  assert.equal(
    tree.includes(UNCHANGED),
    false,
    "file_tree omits unchanged files",
  );
  assert.equal(
    result.stats.changedFileCount,
    3,
    "changedFileCount reports the union of changed paths",
  );
  assert.equal(
    result.stats.recentCommitsCount,
    2,
    "metadata commit count is reported",
  );
  assert.equal(
    result.stats.volatileFilesCount,
    0,
    "only-mode reports no volatile files",
  );
  console.log(
    "PASS: only-mode mix uses 1 list + 1 compare (0 detail calls) and emits changed files only",
  );
}

{
  const noPaxTarGz = buildTarGzNoPax([
    { path: ".repomixignore", content: "# no ignore rules\n" },
    { path: CHANGED_ONE, content: "export const changed = 1;\n" },
    { path: UNCHANGED, content: "export const untouched = 3;\n" },
  ]);
  const result = await runMix(
    { onlyLastCommits: true },
    { tarballGz: noPaxTarGz, compareFiles: [CHANGED_ONE] },
  );
  assert.equal(
    result.status,
    "OK",
    `PAX-less only-mode mix succeeds: ${result.errorMessage || ""}`,
  );
  assert.equal(
    getBranchHeadOidCalls,
    0,
    "PAX-less tarball in onlyLastCommits mode never falls back to mutable getBranchHeadOid",
  );
  assert.equal(
    result.headOid,
    sha(0),
    "PAX-less tarball in onlyLastCommits mode falls back to pinned diffNewestOid",
  );
  console.log(
    "PASS: PAX-less tarball in onlyLastCommits mode reuses pinned diffNewestOid with 0 GraphQL calls",
  );
}

{
  for (const [requested, expected] of [
    [
      sharedMixLimits.MIN_LAST_COMMITS_COUNT,
      sharedMixLimits.MIN_LAST_COMMITS_COUNT,
    ],
    [
      sharedMixLimits.MAX_LAST_COMMITS_COUNT,
      sharedMixLimits.MAX_LAST_COMMITS_COUNT,
    ],
    [999, sharedMixLimits.MAX_LAST_COMMITS_COUNT],
  ]) {
    const result = await runMix(
      { onlyLastCommits: true, recentCommitsCount: requested },
      { count: expected },
    );
    assert.equal(
      result.status,
      "OK",
      `count ${requested} mix succeeds: ${result.errorMessage || ""}`,
    );
    assert.equal(listCalls.length, 1);
    assert.equal(
      listCalls[0],
      expected,
      `requested count ${requested} clamps to ${expected}`,
    );
    assert.equal(
      compareCalls.length,
      1,
      "compare remains 1 call regardless of commit depth",
    );
    assert.equal(
      detailCalls.length,
      0,
      "zero detail calls regardless of commit depth",
    );
  }
  console.log(
    "PASS: only-mode count clamps to 1..50 (999 => 50) with depth-independent 1 list + 1 compare",
  );
}

{
  const result = await runMix(
    { onlyLastCommits: true },
    { compareFiles: [CHANGED_ONE], compareNextPage: 2 },
  );
  assert.equal(
    result.status,
    "OK",
    `first-page compare succeeds: ${result.errorMessage || ""}`,
  );
  assert.equal(
    compareCalls.length,
    1,
    "compare is fetched exactly once; Link rel=next is ignored",
  );
  assert.equal(
    detailCalls.length,
    0,
    "first-page compare issues zero detail calls",
  );
  assert.deepEqual(
    contentFiles(result.xmlContent).sort(),
    [CHANGED_ONE].sort(),
    "collects only first-page changed files",
  );
  console.log('PASS: compare Link rel="next" is ignored (first page only)');
}

{
  const result = await runMix(
    { onlyLastCommits: true },
    {
      compareFiles: [
        {
          filename: CHANGED_TWO,
          previous_filename: CHANGED_ONE,
          status: "renamed",
        },
      ],
    },
  );
  assert.equal(
    result.status,
    "OK",
    `rename compare succeeds: ${result.errorMessage || ""}`,
  );
  assert.equal(compareCalls.length, 1);
  assert.equal(detailCalls.length, 0);
  assert.deepEqual(
    contentFiles(result.xmlContent).sort(),
    [CHANGED_ONE, CHANGED_TWO].sort(),
    "includes both filename and previous_filename on renames",
  );
  assert.equal(result.stats.changedFileCount, 2);
  console.log("PASS: rename compare entries include previous_filename");
}

{
  const result = await runMix(
    { onlyLastCommits: true },
    {
      count: 2,
      rootCommit: true,
      compareFiles: [CHANGED_ONE],
      detailFilesBySha: { [sha(1)]: [CHANGED_DOCS_ONLY] },
    },
  );
  assert.equal(
    result.status,
    "OK",
    `root-commit fallback succeeds: ${result.errorMessage || ""}`,
  );
  assert.equal(compareCalls.length, 1);
  assert.equal(
    compareCalls[0].spec,
    `${sha(1)}...${sha(0)}`,
    "falls back to oldest...newest when oldest has no parent",
  );
  assert.equal(
    detailCalls.length,
    1,
    "fetches the root commit delta exactly once",
  );
  assert.equal(
    detailCalls[0],
    sha(1),
    "root detail targets the oldest (root) commit",
  );
  assert.equal(
    result.stats.changedFileCount,
    2,
    "unions compare paths with the root commit delta",
  );
  assert.ok(
    contentFiles(result.xmlContent).includes(CHANGED_ONE),
    "compare changed file is emitted",
  );
  console.log(
    "PASS: root-commit window unions compare paths with the root commit delta",
  );
}

{
  const result = await runMix(
    { onlyLastCommits: true },
    {
      count: 1,
      rootCommit: true,
      detailFilesBySha: { [sha(0)]: [CHANGED_TWO] },
    },
  );
  assert.equal(
    result.status,
    "OK",
    `single root commit succeeds: ${result.errorMessage || ""}`,
  );
  assert.equal(
    compareCalls.length,
    0,
    "single root commit skips the compare call",
  );
  assert.equal(
    detailCalls.length,
    1,
    "single root commit fetches one root detail",
  );
  assert.equal(detailCalls[0], sha(0), "root detail targets the only commit");
  assert.equal(result.stats.changedFileCount, 1);
  assert.ok(
    contentFiles(result.xmlContent).includes(CHANGED_TWO),
    "root commit delta is emitted",
  );
  console.log(
    "PASS: single-root-commit branch uses the root detail delta without a compare call",
  );
}

{
  const bulkFiles = [
    CHANGED_ONE,
    ...Array.from({ length: 299 }, (_, index) => `src/bulk-${index}.ts`),
  ];
  const result = await runMix(
    { onlyLastCommits: true },
    { compareFiles: bulkFiles },
  );
  assert.equal(
    result.status,
    "OK",
    `300-file compare succeeds: ${result.errorMessage || ""}`,
  );
  assert.equal(compareCalls.length, 1);
  assert.equal(detailCalls.length, 0);
  assert.equal(result.stats.changedFileCount, 300);
  assert.equal(
    result.stats.changedFilesCapped,
    true,
    "a 300-entry compare is flagged as possibly truncated",
  );
  assert.ok(
    contentFiles(result.xmlContent).includes(CHANGED_ONE),
    "the surviving changed file is emitted alongside the cap flag",
  );
  console.log(
    "PASS: 300-file compare cap is surfaced via stats.changedFilesCapped",
  );
}

{
  const failed = await runMix({ onlyLastCommits: true }, { failed: true });
  assert.equal(
    failed.status,
    "ERROR",
    "failed commit list fetch is a hard error",
  );
  assert.match(
    failed.errorMessage,
    /could not load the commit history/,
    "failed fetch message is actionable",
  );
  assert.equal(
    failed.xmlContent,
    "",
    "failed fetch never falls back to a full-repo mix",
  );
  assert.equal(compareCalls.length, 0);
  assert.equal(detailCalls.length, 0);
  assert.equal(
    tarballCalls.length,
    0,
    "failed commit list fetch does not waste a tarball subrequest",
  );

  const failedCompare = await runMix(
    { onlyLastCommits: true },
    { compareFailed: true },
  );
  assert.equal(
    failedCompare.status,
    "ERROR",
    "non-OK compare fetch is a hard error",
  );
  assert.match(
    failedCompare.errorMessage,
    /could not load the commit history/,
    "failed compare message is actionable",
  );
  assert.equal(
    failedCompare.xmlContent,
    "",
    "failed compare never falls back to a full-repo mix",
  );
  assert.equal(compareCalls.length, 1);
  assert.equal(detailCalls.length, 0);
  assert.equal(
    tarballCalls.length,
    0,
    "failed compare fetch does not waste a tarball subrequest",
  );

  const empty = await runMix({ onlyLastCommits: true }, { commits: [] });
  assert.equal(empty.status, "ERROR", "zero commits is a hard error");
  assert.match(
    empty.errorMessage,
    /found no commits/,
    "zero-commit message is actionable",
  );
  assert.equal(compareCalls.length, 0);
  assert.equal(
    tarballCalls.length,
    0,
    "zero commits does not waste a tarball subrequest",
  );

  const noPaths = await runMix({ onlyLastCommits: true }, { compareFiles: [] });
  assert.equal(noPaths.status, "ERROR", "zero changed paths is a hard error");
  assert.match(
    noPaths.errorMessage,
    /found no changed file paths/,
    "zero-path message is actionable",
  );
  assert.equal(compareCalls.length, 1);
  assert.equal(detailCalls.length, 0);
  assert.equal(
    tarballCalls.length,
    0,
    "zero changed paths does not waste a tarball subrequest",
  );
  console.log(
    "PASS: failed list, non-OK compare, zero commits and zero paths return ERROR without full-repo fallback or wasted tarball fetch",
  );
}

{
  const normalRes = await runMix({ onlyLastCommits: false });
  assert.equal(normalRes.status, "OK", "normal mode still succeeds");
  assert.equal(
    tarballCalls.length,
    1,
    "normal mode makes exactly 1 tarball fetch",
  );
  assert.equal(
    tarballCalls[0],
    "https://api.github.com/repos/test/repo/tarball/main",
    "normal mode fetches tarball by branch name without commit lookups",
  );
  assert.equal(listCalls.length, 0, "normal mode makes 0 commit list calls");
  console.log("PASS: normal mode keeps 1-subrequest branch tarball fetch");
}

{
  const emptyScan = await runMix(
    { onlyLastCommits: true },
    { compareFiles: ["src/deleted-only.ts"] },
  );
  assert.equal(
    emptyScan.status,
    "ERROR",
    "zero surviving non-ignore files is a hard error",
  );
  assert.match(
    emptyScan.errorMessage,
    /none are included/,
    "empty-inclusion message is actionable",
  );
  assert.equal(
    emptyScan.stats.fileCount,
    0,
    "empty-inclusion failure reports zero files",
  );
  assert.equal(
    emptyScan.xmlContent,
    "",
    "empty-inclusion failure never returns a useless mix",
  );
  console.log(
    "PASS: only-mode with an empty post-scan inclusion returns ERROR",
  );
}

{
  const longCommits = makeCommits(sharedMixLimits.MAX_LAST_COMMITS_COUNT, 900);
  const result = await runMix(
    {
      onlyLastCommits: true,
      recentCommitsCount: sharedMixLimits.MAX_LAST_COMMITS_COUNT,
    },
    { commits: longCommits, compareFiles: [CHANGED_ONE] },
  );
  assert.equal(
    result.status,
    "OK",
    `metadata mix succeeds: ${result.errorMessage || ""}`,
  );
  assert.equal(listCalls.length, 1);
  assert.equal(compareCalls.length, 1);
  assert.equal(detailCalls.length, 0);
  const start = result.xmlContent.indexOf("<recent_commits>");
  const markerIndex = result.xmlContent.indexOf(
    RECENT_COMMITS_TRUNCATION_MARKER,
    start,
  );
  const closingIndex = result.xmlContent.indexOf("</recent_commits>", start);
  const cut =
    closingIndex !== -1 && (markerIndex === -1 || closingIndex < markerIndex)
      ? closingIndex + "</recent_commits>".length
      : markerIndex + RECENT_COMMITS_TRUNCATION_MARKER.length;
  const metadata = result.xmlContent.slice(start, cut);
  assert.ok(
    metadata.length <= ONLY_LAST_COMMITS_METADATA_CHARS,
    "only-mode metadata stays within the 24,000-char cap",
  );
  assert.ok(
    metadata.length > MAX_RECENT_COMMITS_CHARS,
    "only-mode metadata cap is raised above the normal 8,000 chars",
  );
  assert.ok(
    metadata.includes(RECENT_COMMITS_TRUNCATION_MARKER),
    "truncated only-mode metadata carries the marker",
  );
  console.log("PASS: only-mode metadata uses the 24,000-char budget");
}

globalThis.fetch = realFetch;

// --- 3. HUD storage defaults, clamping and mutual exclusion -------------------
const storageUrl = await bundleUrl(
  "packages/userscript-hud/src/services/storage.ts",
);
const {
  loadHudConfig,
  saveHudConfig,
  DEFAULT_HUD_CONFIG,
  DEFAULT_LAST_COMMITS_COUNT,
  MIN_LAST_COMMITS_COUNT,
  MAX_LAST_COMMITS_COUNT,
  clampLastCommitsCount,
} = await import(storageUrl);

function installStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  globalThis.GM_getValue = (key) => store.get(key);
  globalThis.GM_setValue = (key, value) => store.set(key, value);
  return store;
}

{
  installStorage();
  assert.equal(
    MIN_LAST_COMMITS_COUNT,
    sharedMixLimits.MIN_LAST_COMMITS_COUNT,
    "storage re-exports shared MIN",
  );
  assert.equal(
    DEFAULT_LAST_COMMITS_COUNT,
    sharedMixLimits.DEFAULT_LAST_COMMITS_COUNT,
    "storage re-exports shared DEFAULT",
  );
  assert.equal(
    MAX_LAST_COMMITS_COUNT,
    sharedMixLimits.MAX_LAST_COMMITS_COUNT,
    "storage re-exports shared MAX",
  );
  assert.equal(
    DEFAULT_HUD_CONFIG.onlyLastCommits,
    false,
    "only-last-commits defaults to off",
  );
  assert.equal(
    DEFAULT_HUD_CONFIG.lastCommitsCount,
    DEFAULT_LAST_COMMITS_COUNT,
    "count defaults to the shared constant",
  );
  assert.equal(DEFAULT_LAST_COMMITS_COUNT, 30, "default count is 30");
  const loaded = loadHudConfig();
  assert.equal(
    loaded.onlyLastCommits,
    false,
    "new installation loads only-mode unchecked",
  );
  assert.equal(
    loaded.lastCommitsCount,
    DEFAULT_LAST_COMMITS_COUNT,
    "new installation loads shared default count",
  );
  console.log(
    "PASS: HUD storage defaults are false / 30 from shared mixLimits",
  );
}

{
  assert.equal(MIN_LAST_COMMITS_COUNT, 1);
  assert.equal(MAX_LAST_COMMITS_COUNT, 50);
  assert.equal(
    clampLastCommitsCount("0"),
    MIN_LAST_COMMITS_COUNT,
    "count clamps up to MIN",
  );
  assert.equal(
    clampLastCommitsCount("999"),
    MAX_LAST_COMMITS_COUNT,
    "count clamps down to MAX",
  );
  assert.equal(clampLastCommitsCount("25"), 25, "in-range count is preserved");
  assert.equal(
    clampLastCommitsCount("nope"),
    DEFAULT_LAST_COMMITS_COUNT,
    "invalid count falls back to DEFAULT",
  );

  const store = installStorage();
  saveHudConfig({ lastCommitsCount: 999 });
  assert.equal(
    store.get("last_commits_count"),
    String(MAX_LAST_COMMITS_COUNT),
    "saved count clamps to MAX",
  );
  saveHudConfig({ lastCommitsCount: 0 });
  assert.equal(
    store.get("last_commits_count"),
    String(MIN_LAST_COMMITS_COUNT),
    "saved count clamps to MIN",
  );
  console.log("PASS: HUD count clamping is persisted");
}

{
  const store = installStorage();
  saveHudConfig({ includeRecentCommits: true, onlyLastCommits: true });
  assert.equal(
    store.get("only_last_commits"),
    "true",
    "only-mode is persisted",
  );
  assert.equal(
    store.get("include_recent_commits"),
    "false",
    "mutual exclusion persists only-mode alone",
  );
  let loaded = loadHudConfig();
  assert.equal(loaded.onlyLastCommits, true);
  assert.equal(loaded.includeRecentCommits, false);

  saveHudConfig({ includeRecentCommits: true, onlyLastCommits: false });
  assert.equal(
    store.get("include_recent_commits"),
    "true",
    "normal last-commits opt-in is persisted",
  );
  assert.equal(
    store.get("only_last_commits"),
    "false",
    "mutual exclusion persists last-commits alone",
  );
  loaded = loadHudConfig();
  assert.equal(loaded.includeRecentCommits, true);
  assert.equal(loaded.onlyLastCommits, false);

  installStorage({
    include_recent_commits: "true",
    only_last_commits: "true",
    recent_commits_opt_in_migration_v1: "true",
  });
  loaded = loadHudConfig();
  assert.equal(
    loaded.onlyLastCommits,
    true,
    "stale both-true storage keeps only-mode",
  );
  assert.equal(
    loaded.includeRecentCommits,
    false,
    "stale both-true storage never loads both modes",
  );
  console.log("PASS: HUD persisted mutual exclusion never stores both modes");
}

// --- 4. HUD source wiring ------------------------------------------------------
{
  const domSource = fs.readFileSync(
    path.join(ROOT, "packages/userscript-hud/src/ui/hudDomTree.ts"),
    "utf8",
  );
  const bindingsSource = fs.readFileSync(
    path.join(ROOT, "packages/userscript-hud/src/ui/hudConfigBindings.ts"),
    "utf8",
  );
  const storageSource = fs.readFileSync(
    path.join(ROOT, "packages/userscript-hud/src/services/storage.ts"),
    "utf8",
  );
  const count = (haystack, needle) => haystack.split(needle).length - 1;

  assert.equal(
    count(domSource, "🕒 Last Commits"),
    1,
    "exactly one 🕒 Last Commits label",
  );
  assert.equal(
    count(domSource, "🕒 Only Last Commits"),
    1,
    "exactly one 🕒 Only Last Commits label",
  );
  assert.equal(
    domSource.includes("Letzte Commits"),
    false,
    "no German commit labels remain",
  );
  assert.ok(
    domSource.includes("shared/mixLimits"),
    "hudDomTree imports shared mixLimits",
  );
  assert.ok(
    domSource.includes(
      "lastCommitsCountInput.min = String(MIN_LAST_COMMITS_COUNT)",
    ),
    "count input min derives from MIN_LAST_COMMITS_COUNT",
  );
  assert.ok(
    domSource.includes(
      "lastCommitsCountInput.max = String(MAX_LAST_COMMITS_COUNT)",
    ),
    "count input max derives from MAX_LAST_COMMITS_COUNT",
  );
  assert.ok(
    domSource.includes(
      "lastCommitsCountInput.disabled = config.onlyLastCommits !== true",
    ),
    "count input starts disabled unless only-mode is on",
  );
  assert.ok(
    bindingsSource.includes(
      "dom.lastCommitsCountInput.disabled = !config.onlyLastCommits",
    ),
    "count input disabled state follows only-mode",
  );
  assert.ok(
    bindingsSource.includes("saveHudConfig({ lastCommitsCount: safe })"),
    "count changes persist",
  );
  assert.ok(
    /onlyLastCommits:\s*config\.onlyLastCommits/.test(bindingsSource),
    "only-mode toggle persists its state",
  );
  assert.ok(
    storageSource.includes("shared/mixLimits"),
    "storage re-exports shared mixLimits",
  );
  assert.ok(
    storageSource.includes("setStoredValue('only_last_commits'"),
    "only_last_commits is persisted",
  );
  assert.ok(
    storageSource.includes("setStoredValue('last_commits_count'"),
    "last_commits_count is persisted",
  );
  const mixActionSource = fs.readFileSync(
    path.join(ROOT, "packages/userscript-hud/src/ui/hudMixAction.ts"),
    "utf8",
  );
  assert.ok(
    mixActionSource.includes("changedFilesCapped"),
    "HUD reads the changedFilesCapped stat",
  );
  assert.ok(
    mixActionSource.includes("GitHub compare capped at 300 files"),
    "HUD warns when the compare is capped",
  );
  console.log(
    "PASS: HUD labels, shared count bounds, disabled wiring, persistence keys and 300-file cap notice",
  );
}

console.log("Only-last-commits contract: PASS");

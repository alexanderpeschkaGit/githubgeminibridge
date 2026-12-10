#!/usr/bin/env node
/**
 * Regression Suite: "Additional Files" (includeFiles) exact-path RepoMix override
 *
 * Asserts (fully offline):
 * 1. normalizeIncludeFileList: array & comma-string input, canonicalization of ./, /, \,
 *    deduplication preserving order, and rejection of C:/..., .., ., and empty entries.
 * 2. shouldSkipTarEntry: explicit exact match (including ./-prefixed TAR paths) bypasses
 *    positive/negative includePaths, onlyPaths, and default ignores; OVERSIZED and
 *    GENERATED_BUNDLE still win; 5-arg and 6-arg calls remain backward compatible.
 * 3. scanTarGzipStream: explicit file outside includePaths is collected; explicit file
 *    matching .repomixignore survives both pre-parse skip and retroactive purge (including
 *    fileTreeEntries), while non-explicit matches are removed; binary (\0) is still dropped.
 * 4. mixSelection / mixChunker: under tight part-limit truncation, an explicit file in
 *    docs/ ranks tier -1 and survives ahead of non-explicit files.
 * 5. handleMixRequest (mocked fetch): includeFiles merges with onlyLastCommits for an
 *    unchanged explicit file; top-level missingIncludeFiles lists only absent/binary/bundle-
 *    rejected paths while status stays OK; 0-file ERROR propagates missingIncludeFiles;
 *    explicitly requested .repomixignore counts as includable.
 * 6. HUD storage round-trip (include_files, PAT guardrail rejection), requestRepoMix
 *    omission when empty (including req.includeFiles: [] and partial cfg), batchFormula.ts
 *    scope line (with and without includeFiles), and HUD source wiring.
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

const HEAD_OID = "fedcba9876543210fedcba9876543210fedcba98";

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
    const content = Buffer.isBuffer(entry.content)
      ? entry.content
      : Buffer.from(entry.content, "utf8");
    const entryName = entry.rawName ?? `owner-repo-${HEAD_OID}/${entry.path}`;
    blocks.push(
      tarHeader({ name: entryName, size: content.length, typeflag: "0" }),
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

function toReadableStream(buffer) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(buffer));
      controller.close();
    },
  });
}

// --- 1. Shared normalizeIncludeFileList ---------------------------------------
const repoPathsUrl = await bundleUrl("shared/repoPaths.ts");
const { normalizeIncludeFileList } = await import(repoPathsUrl);

assert.deepEqual(
  normalizeIncludeFileList([
    "./README.md",
    "/shared\\types.ts",
    "src//index.ts/",
    "README.md",
    "C:/secret/file.ts",
    "D:\\win\\path.ts",
    "../outside.ts",
    "src/../escape.ts",
    "./a/./b.ts",
    ".",
    "   ",
    "",
    "docs/guide.md",
  ]),
  ["README.md", "shared/types.ts", "src/index.ts", "docs/guide.md"],
  "normalizeIncludeFileList canonicalizes ./, /, \\, dedupes preserving order, and rejects invalid paths",
);

assert.deepEqual(
  normalizeIncludeFileList(
    " ./README.md , /shared\\types.ts, ../bad.ts , C:/abs.ts , README.md , , docs/a.md ",
  ),
  ["README.md", "shared/types.ts", "docs/a.md"],
  "normalizeIncludeFileList supports comma-separated string input",
);

assert.deepEqual(
  normalizeIncludeFileList(["AGENTS.md", "agents.md", "./Agents.md"]),
  ["AGENTS.md"],
  "normalizeIncludeFileList deduplicates case-insensitively while preserving first casing",
);

assert.deepEqual(normalizeIncludeFileList(undefined), []);
assert.deepEqual(normalizeIncludeFileList(null), []);
console.log(
  "PASS: normalizeIncludeFileList canonicalization, deduplication, and invalid-path rejection",
);

// --- 2. shouldSkipTarEntry precedence & compatibility -------------------------
const tarScanUrl = await bundleUrl(
  "packages/edge-worker/src/modules/mixerTarScan.ts",
);
const { isDefaultIgnoredPath, shouldSkipTarEntry, scanTarGzipStream } =
  await import(tarScanUrl);

assert.equal(
  isDefaultIgnoredPath("session-changes.diff"),
  true,
  "session-changes.diff is default-ignored",
);
assert.equal(
  isDefaultIgnoredPath("repo-mix.part1_07e8284f.txt"),
  true,
  "repo-mix.part1_<hash>.txt is default-ignored",
);
assert.equal(
  isDefaultIgnoredPath("public/assets/aistudio/repo-mix_618cf036.txt"),
  true,
  "public/assets/aistudio/* is default-ignored",
);
assert.equal(
  shouldSkipTarEntry("session-changes.diff", 100, "0").reason,
  "IGNORED_PATH",
  "shouldSkipTarEntry skips session-changes.diff by default",
);
assert.equal(
  shouldSkipTarEntry("repo-mix.part1_07e8284f.txt", 100, "0").reason,
  "IGNORED_PATH",
  "shouldSkipTarEntry skips repo-mix*.txt by default",
);
assert.equal(
  shouldSkipTarEntry("public/assets/aistudio/repo-mix_618cf036.txt", 100, "0")
    .reason,
  "IGNORED_PATH",
  "shouldSkipTarEntry skips public/assets/aistudio/* by default",
);
assert.equal(
  shouldSkipTarEntry(
    "session-changes.diff",
    100,
    "0",
    undefined,
    undefined,
    new Set(["session-changes.diff"]),
  ).skip,
  false,
  "explicitly listed session-changes.diff in includeFiles is allowed",
);

const explicitSet = new Set([
  "src/x.ts",
  "node_modules/pkg/index.js",
  "package-lock.json",
  "assets/logo.png",
]);

assert.equal(
  shouldSkipTarEntry(
    "src/x.ts",
    100,
    "0",
    ["lib/"],
    new Set(["other"]),
    new Set(["src/x.ts"]),
  ).skip,
  false,
  "explicit file bypasses positive includePaths and onlyPaths",
);
assert.equal(
  shouldSkipTarEntry(
    "./src/x.ts",
    100,
    "0",
    ["lib/"],
    new Set(["other"]),
    new Set(["src/x.ts"]),
  ).skip,
  false,
  "./-prefixed TAR path matches canonicalized includeFiles entry",
);
assert.equal(
  shouldSkipTarEntry(
    "src/x.ts",
    100,
    "0",
    ["!src/"],
    undefined,
    new Set(["src/x.ts"]),
  ).skip,
  false,
  "explicit file bypasses negative ! includePaths",
);
assert.equal(
  shouldSkipTarEntry(
    "node_modules/pkg/index.js",
    100,
    "0",
    undefined,
    undefined,
    explicitSet,
  ).skip,
  false,
  "explicit file bypasses default ignored directories",
);
assert.equal(
  shouldSkipTarEntry(
    "package-lock.json",
    100,
    "0",
    undefined,
    undefined,
    explicitSet,
  ).skip,
  false,
  "explicit file bypasses default ignored lockfiles",
);
assert.equal(
  shouldSkipTarEntry(
    "assets/logo.png",
    100,
    "0",
    undefined,
    undefined,
    explicitSet,
  ).skip,
  false,
  "explicit file bypasses default ignored extensions",
);
assert.equal(
  shouldSkipTarEntry(
    "src/x.ts",
    600000,
    "0",
    ["lib/"],
    new Set(["other"]),
    new Set(["src/x.ts"]),
  ).reason,
  "OVERSIZED",
  "OVERSIZED hard guard still wins over includeFiles",
);
assert.equal(
  shouldSkipTarEntry(
    "gemini-bridge.user.js",
    100,
    "0",
    undefined,
    undefined,
    new Set(["gemini-bridge.user.js"]),
  ).reason,
  "GENERATED_BUNDLE",
  "GENERATED_BUNDLE hard guard still wins over includeFiles",
);
assert.equal(
  shouldSkipTarEntry("src/", 0, "5", undefined, undefined, new Set(["src"]))
    .reason,
  "DIR_OR_NON_FILE",
  "DIR_OR_NON_FILE hard guard still wins over includeFiles",
);
assert.equal(
  shouldSkipTarEntry("src/a.ts", 100, "0", ["src/"], new Set(["src/a.ts"]))
    .skip,
  false,
  "5-argument call remains backward compatible (included)",
);
assert.equal(
  shouldSkipTarEntry(
    "agents.md",
    100,
    "0",
    ["src/"],
    new Set(["other"]),
    new Set(["AGENTS.md"]),
  ).skip,
  false,
  "explicit file matches case-insensitively against includeFiles",
);
assert.equal(
  shouldSkipTarEntry("src/b.ts", 100, "0", ["src/"], new Set(["src/a.ts"]))
    .reason,
  "NOT_INCLUDED",
  "5-argument call remains backward compatible (excluded)",
);
console.log(
  "PASS: shouldSkipTarEntry filter precedence, canonical path parity, and backward compatibility",
);

// --- 3. scanTarGzipStream ignore survival & retroactive purge ----------------
{
  const tarGz = buildTarGz([
    { path: "docs/keep-retro.md", content: "# keep retro\n" },
    { path: "docs/drop-retro.md", content: "# drop retro\n" },
    { path: ".repomixignore", content: "docs/*.md\n" },
    { path: "docs/keep-post.md", content: "# keep post\n" },
    { path: "docs/drop-post.md", content: "# drop post\n" },
    { path: "extra/outside.ts", content: "export const outside = true;\n" },
    { path: "src/normal.ts", content: "export const normal = true;\n" },
    { path: "assets/binary.bin", content: Buffer.from([0x41, 0x00, 0x42]) },
  ]);

  const scan = await scanTarGzipStream(toReadableStream(tarGz), ["src/"], {
    includeFiles: new Set([
      "docs/keep-retro.md",
      "docs/keep-post.md",
      "extra/outside.ts",
      "assets/binary.bin",
    ]),
  });

  const collectedPaths = scan.files.map((f) => f.path);
  assert.ok(
    collectedPaths.includes("docs/keep-retro.md"),
    "explicit file survives retroactive .repomixignore purge",
  );
  assert.ok(
    collectedPaths.includes("docs/keep-post.md"),
    "explicit file survives post-ignore early skip",
  );
  assert.ok(
    collectedPaths.includes("extra/outside.ts"),
    "explicit file outside includePaths is collected",
  );
  assert.ok(
    collectedPaths.includes("src/normal.ts"),
    "normal includePaths file is collected",
  );
  assert.equal(
    collectedPaths.includes("docs/drop-retro.md"),
    false,
    "non-explicit file is retroactively purged",
  );
  assert.equal(
    collectedPaths.includes("docs/drop-post.md"),
    false,
    "non-explicit file is skipped by dynamic ignore",
  );
  assert.equal(
    collectedPaths.includes("assets/binary.bin"),
    false,
    "binary explicit file with null byte is still dropped",
  );

  assert.ok(
    scan.fileTreeEntries.includes("docs/keep-retro.md"),
    "fileTreeEntries retains explicit file after retroactive purge",
  );
  assert.ok(
    scan.fileTreeEntries.includes("docs/keep-post.md"),
    "fileTreeEntries includes explicit post-ignore file",
  );
  assert.ok(
    scan.fileTreeEntries.includes("extra/outside.ts"),
    "fileTreeEntries includes explicit outside file",
  );
  assert.equal(
    scan.fileTreeEntries.includes("docs/drop-retro.md"),
    false,
    "fileTreeEntries purges non-explicit ignored file",
  );
  assert.equal(
    scan.fileTreeEntries.includes("docs/drop-post.md"),
    false,
    "fileTreeEntries omits non-explicit post-ignore file",
  );
  assert.equal(
    scan.fileTreeEntries.includes("assets/binary.bin"),
    false,
    "fileTreeEntries omits binary explicit file",
  );
  console.log(
    "PASS: scanTarGzipStream keeps explicit files across includePaths, dynamic ignore, retroactive purge, and drops binary",
  );
}

// --- 4. mixSelection / mixChunker truncation priority (tier -1) ---------------
{
  const selectionUrl = await bundleUrl(
    "packages/edge-worker/src/modules/mixSelection.ts",
  );
  const { rankFilesForOmission } = await import(selectionUrl);
  const chunkerUrl = await bundleUrl(
    "packages/edge-worker/src/modules/mixChunker.ts",
  );
  const { buildChunkedMixXml } = await import(chunkerUrl);

  const ranked = rankFilesForOmission(
    [
      {
        path: "package.json",
        content: "{}",
        fileXml: '<file path="package.json"><![CDATA[{}]]></file>',
      },
      {
        path: "src/index.ts",
        content: "export {};",
        fileXml: '<file path="src/index.ts"><![CDATA[export {};]]></file>',
      },
      {
        path: "docs/pinned.md",
        content: "# pinned",
        fileXml: '<file path="docs/pinned.md"><![CDATA[# pinned]]></file>',
      },
    ],
    new Set(["docs/pinned.md"]),
  );
  assert.equal(
    ranked[0].path,
    "docs/pinned.md",
    "priorityPaths ranks tier -1 ahead of root configs and src/",
  );

  const rankedIgnoreCase = rankFilesForOmission(
    [
      {
        path: "package.json",
        content: "{}",
        fileXml: '<file path="package.json"><![CDATA[{}]]></file>',
      },
      {
        path: "docs/pinned.md",
        content: "# pinned",
        fileXml: '<file path="docs/pinned.md"><![CDATA[# pinned]]></file>',
      },
    ],
    new Set(["Docs/Pinned.md"]),
  );
  assert.equal(
    rankedIgnoreCase[0].path,
    "docs/pinned.md",
    "priorityPaths ranks tier -1 case-insensitively",
  );

  const largeBody = "x".repeat(9_500);
  const files = [
    ...Array.from({ length: 12 }, (_, idx) => ({
      path: `src/item-${String(idx).padStart(2, "0")}.ts`,
      content: `export const v${idx} = "${largeBody}";\n`,
    })),
    {
      path: "docs/pinned.md",
      content: `# pinned documentation\n${largeBody}\n`,
    },
  ];

  const chunked = buildChunkedMixXml({
    owner: "test",
    repo: "repo",
    branch: "main",
    headOid: HEAD_OID,
    fileTreeEntries: files.map((f) => f.path),
    files,
    priorityPaths: new Set(["docs/pinned.md"]),
    maxChunkChars: 12_000,
    splitOutput: true,
    enableContinuation: false,
  });

  assert.ok(chunked.truncation, "tight part budget triggers truncation");
  const omittedSet = new Set(
    chunked.truncation.omittedFiles.map((entry) => entry.path),
  );
  assert.equal(
    omittedSet.has("docs/pinned.md"),
    false,
    "explicit docs/ file survives part-limit truncation",
  );
  const emittedXml = chunked.parts.map((part) => part.xmlContent).join("\n");
  assert.ok(
    emittedXml.includes('<file path="docs/pinned.md"><![CDATA['),
    "explicit docs/ file is emitted in output parts",
  );
  console.log(
    "PASS: mixSelection and mixChunker keep tier -1 explicit docs/ file ahead of non-explicit files under truncation",
  );
}

// --- 5. handleMixRequest integration (mocked fetch) ---------------------------
const mixerBuild = await esbuild.build({
  entryPoints: [path.join(ROOT, "packages/edge-worker/src/modules/mixer.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "mock-github-extra-files-test",
      setup(build) {
        build.onResolve({ filter: /\.\.\/utils\/github$/ }, () => ({
          path: "github-mocks",
          namespace: "test-mock",
        }));
        build.onLoad(
          { filter: /^github-mocks$/, namespace: "test-mock" },
          () => ({
            contents: `
          export const parseRepoOwner = (...args) => globalThis.__extraMixMocks.parseRepoOwner(...args);
          export const getBranchHeadOid = (...args) => globalThis.__extraMixMocks.getBranchHeadOid(...args);
          export const commitSingleFileViaGraphQL = (...args) => globalThis.__extraMixMocks.commitSingleFileViaGraphQL(...args);
          export class BranchNotFoundError extends Error { constructor(o, r, b, d) { super(); this.defaultBranch = d; } }
        `,
            loader: "js",
          }),
        );
      },
    },
  ],
});

globalThis.__extraMixMocks = {
  parseRepoOwner(value) {
    const [owner, repo] = value.split("/");
    return { owner, repo };
  },
  async getBranchHeadOid() {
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

const sha = (index) => index.toString(16).padStart(40, "0");
const realFetch = globalThis.fetch;

let activeTarball = null;
let activeCompareFiles = [];

globalThis.fetch = async (url) => {
  const target = String(url);
  if (target.includes("/tarball/")) {
    return new Response(activeTarball, {
      status: 200,
      headers: { "content-type": "application/gzip" },
    });
  }
  if (/\/commits\?sha=/.test(target)) {
    return new Response(
      JSON.stringify([
        {
          sha: sha(1),
          commit: {
            message: "feat: latest",
            author: { name: "Dev", date: "2026-11-26" },
          },
          parents: [{ sha: sha(0) }],
        },
      ]),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (/\/compare\//.test(target)) {
    return new Response(
      JSON.stringify({
        files: activeCompareFiles.map((filename) => ({
          filename,
          status: "modified",
        })),
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  throw new Error(`Unexpected fetch: ${target}`);
};

try {
  // 5a. onlyLastCommits merges unchanged explicit file; missingIncludeFiles omits skippedFiles & collected files
  activeTarball = buildTarGz([
    { path: ".repomixignore", content: "# empty\n" },
    { path: "src/changed.ts", content: "export const changed = 1;\n" },
    { path: "src/unchanged.ts", content: "export const unchanged = 2;\n" },
    { path: "assets/binary.bin", content: Buffer.from([0x00, 0x01, 0x02]) },
    { path: "gemini-bridge.user.js", content: "// bundle\n" },
    { path: "huge.txt", content: "a".repeat(600_000) },
  ]);
  activeCompareFiles = ["src/changed.ts"];

  const onlyMerged = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      onlyLastCommits: true,
      includeFiles: [
        "./src/unchanged.ts",
        "assets/binary.bin",
        "gemini-bridge.user.js",
        "huge.txt",
        "does/not/exist.ts",
      ],
    },
    "token",
  );
  assert.equal(
    onlyMerged.status,
    "OK",
    `only-mode merge succeeds: ${onlyMerged.errorMessage || ""}`,
  );
  assert.ok(
    onlyMerged.xmlContent.includes('<file path="src/changed.ts"><![CDATA['),
    "changed file included",
  );
  assert.ok(
    onlyMerged.xmlContent.includes('<file path="src/unchanged.ts"><![CDATA['),
    "unchanged explicit file included",
  );
  assert.deepEqual(
    onlyMerged.missingIncludeFiles,
    ["assets/binary.bin", "gemini-bridge.user.js", "does/not/exist.ts"],
    "missingIncludeFiles reports absent, binary, and bundle-rejected paths without duplicating skippedFiles",
  );
  assert.deepEqual(
    onlyMerged.skippedFiles?.map((s) => s.path),
    ["huge.txt"],
    "oversized explicit file stays in skippedFiles",
  );

  // 5b. Normal-mode 0-file ERROR propagates missingIncludeFiles
  activeTarball = buildTarGz([
    { path: "src/ignored.ts", content: "export const ignored = true;\n" },
  ]);
  const emptyNormal = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      includePaths: ["other/"],
      includeFiles: ["absent.ts"],
    },
    "token",
  );
  assert.equal(emptyNormal.status, "ERROR");
  assert.equal(emptyNormal.stats.fileCount, 0);
  assert.deepEqual(emptyNormal.missingIncludeFiles, ["absent.ts"]);
  assert.match(
    emptyNormal.errorMessage,
    /Additional file\(s\) not included: absent\.ts/,
  );

  // 5c. Only-mode 0-file ERROR propagates missingIncludeFiles
  activeTarball = buildTarGz([
    { path: ".repomixignore", content: "# ignore\n" },
    { path: "src/other.ts", content: "export const other = true;\n" },
  ]);
  activeCompareFiles = ["src/deleted.ts"];
  const emptyOnly = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      onlyLastCommits: true,
      includeFiles: ["absent-only.ts"],
    },
    "token",
  );
  assert.equal(emptyOnly.status, "ERROR");
  assert.deepEqual(emptyOnly.missingIncludeFiles, ["absent-only.ts"]);

  // 5d. Explicitly requested .repomixignore counts as includable
  activeTarball = buildTarGz([
    { path: ".repomixignore", content: "*.log\n" },
    { path: "src/excluded.ts", content: "export const excluded = 1;\n" },
  ]);
  const ignoreOnly = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      includePaths: ["nonexistent/"],
      includeFiles: [".repomixignore"],
    },
    "token",
  );
  assert.equal(
    ignoreOnly.status,
    "OK",
    `explicit .repomixignore counts as includable: ${ignoreOnly.errorMessage || ""}`,
  );
  assert.ok(
    ignoreOnly.xmlContent.includes('<file path=".repomixignore"><![CDATA['),
    "explicit .repomixignore is emitted",
  );
  assert.deepEqual(
    ignoreOnly.missingIncludeFiles,
    undefined,
    "no missingIncludeFiles when .repomixignore is collected",
  );

  // 5e. Case-insensitive includeFiles matching across normal and onlyLastCommits modes
  activeTarball = buildTarGz([
    { path: ".repomixignore", content: "agents.md\n" },
    { path: "agents.md", content: "# Agent instructions\n" },
    { path: "src/changed.ts", content: "export const changed = 1;\n" },
  ]);
  activeCompareFiles = ["src/changed.ts"];

  const caseInsensitiveNormal = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      includePaths: ["src/"],
      includeFiles: ["AGENTS.md", "MissingFile.ts"],
    },
    "token",
  );
  assert.equal(
    caseInsensitiveNormal.status,
    "OK",
    "case-insensitive normal mix succeeds",
  );
  assert.ok(
    caseInsensitiveNormal.xmlContent.includes(
      '<file path="agents.md"><![CDATA[',
    ),
    "AGENTS.md matches agents.md despite includePaths and .repomixignore",
  );
  assert.deepEqual(
    caseInsensitiveNormal.missingIncludeFiles,
    ["MissingFile.ts"],
    "missingIncludeFiles excludes matched agents.md and preserves casing for absent files",
  );

  const caseInsensitiveOnly = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      onlyLastCommits: true,
      includeFiles: ["AGENTS.md"],
    },
    "token",
  );
  assert.equal(
    caseInsensitiveOnly.status,
    "OK",
    "case-insensitive onlyLastCommits mix succeeds",
  );
  assert.ok(
    caseInsensitiveOnly.xmlContent.includes('<file path="agents.md"><![CDATA['),
    "onlyLastCommits includes agents.md when AGENTS.md is requested",
  );
  assert.equal(
    caseInsensitiveOnly.missingIncludeFiles,
    undefined,
    "no missingIncludeFiles for case-variant match",
  );
  console.log(
    "PASS: handleMixRequest only-mode merge, missingIncludeFiles on OK/ERROR, and explicit .repomixignore includability",
  );
} finally {
  globalThis.fetch = realFetch;
}

// --- 6. HUD storage, requestRepoMix, batchFormula, and source wiring ----------
const storageUrl = await bundleUrl(
  "packages/userscript-hud/src/services/storage.ts",
);
const { loadHudConfig, saveHudConfig, DEFAULT_HUD_CONFIG } = await import(
  storageUrl
);

function installStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  globalThis.GM_getValue = (key) => store.get(key);
  globalThis.GM_setValue = (key, value) => store.set(key, value);
  return store;
}

{
  const store = installStorage();
  assert.deepEqual(DEFAULT_HUD_CONFIG.includeFiles, []);
  assert.deepEqual(loadHudConfig().includeFiles, []);

  const saved = saveHudConfig({
    includeFiles: [
      "./README.md",
      "shared\\types.ts",
      "README.md",
      "../bad.ts",
      "C:/abs.ts",
    ],
  });
  assert.deepEqual(saved.includeFiles, ["README.md", "shared/types.ts"]);
  assert.equal(
    store.get("include_files"),
    JSON.stringify(["README.md", "shared/types.ts"]),
  );
  assert.deepEqual(loadHudConfig().includeFiles, [
    "README.md",
    "shared/types.ts",
  ]);

  installStorage({ include_files: " ./a.ts , b.ts , a.ts " });
  assert.deepEqual(
    loadHudConfig().includeFiles,
    ["a.ts", "b.ts"],
    "comma-separated legacy storage loads normalized",
  );

  const safeStore = installStorage({
    include_files: JSON.stringify(["README.md"]),
  });
  assert.throws(
    () => saveHudConfig({ includeFiles: ["ghp_1234567890abcdefghij123456"] }),
    /Security Guardrail/,
    "PAT in includeFiles is rejected by storage guardrail",
  );
  assert.equal(
    safeStore.get("include_files"),
    JSON.stringify(["README.md"]),
    "rejected PAT does not overwrite stored include_files",
  );
  console.log(
    "PASS: HUD include_files storage round-trip and PAT guardrail rejection",
  );
}

{
  const workerClientUrl = await bundleUrl(
    "packages/userscript-hud/src/services/workerClient.ts",
  );
  const { requestRepoMix } = await import(workerClientUrl);

  const capturedPayloads = [];
  const origFetch = globalThis.fetch;
  const origGmXhr = globalThis.GM_xmlhttpRequest;
  delete globalThis.GM_xmlhttpRequest;
  globalThis.fetch = async (_url, init) => {
    capturedPayloads.push(JSON.parse(init.body));
    return new Response(
      JSON.stringify({
        status: "OK",
        headOid: HEAD_OID,
        xmlContent: "<x/>",
        stats: { fileCount: 1, estimatedTokens: 1 },
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  };

  try {
    await requestRepoMix({
      ...DEFAULT_HUD_CONFIG,
      workerUrl: "https://worker.example",
      repo: "owner/repo",
      includeFiles: ["README.md", "shared/types.ts"],
    });
    assert.deepEqual(capturedPayloads.at(-1).includeFiles, [
      "README.md",
      "shared/types.ts",
    ]);

    await requestRepoMix({
      ...DEFAULT_HUD_CONFIG,
      workerUrl: "https://worker.example",
      repo: "owner/repo",
      includeFiles: [],
    });
    assert.equal(
      "includeFiles" in capturedPayloads.at(-1),
      false,
      "empty cfg.includeFiles is omitted from wire JSON",
    );

    await requestRepoMix(
      {
        ...DEFAULT_HUD_CONFIG,
        workerUrl: "https://worker.example",
        repo: "owner/repo",
        includeFiles: ["README.md"],
      },
      { includeFiles: [] },
    );
    assert.equal(
      "includeFiles" in capturedPayloads.at(-1),
      false,
      "explicit req.includeFiles: [] omits includeFiles",
    );

    const partialCfg = {
      ...DEFAULT_HUD_CONFIG,
      workerUrl: "https://worker.example",
      repo: "owner/repo",
    };
    delete partialCfg.includeFiles;
    await requestRepoMix(partialCfg);
    assert.equal(
      "includeFiles" in capturedPayloads.at(-1),
      false,
      "partial config without includeFiles omits includeFiles",
    );
  } finally {
    globalThis.fetch = origFetch;
    if (origGmXhr !== undefined) globalThis.GM_xmlhttpRequest = origGmXhr;
  }
  console.log(
    "PASS: requestRepoMix sends non-empty includeFiles and omits empty/partial values",
  );
}

{
  const batchFormulaUrl = await bundleUrl(
    "packages/userscript-hud/src/services/batchFormula.ts",
  );
  const { buildBatchFormulaPrompt } = await import(batchFormulaUrl);

  const withoutFiles = buildBatchFormulaPrompt(
    {
      repo: "owner/repo",
      branch: "main",
      targetBranch: "",
      includePaths: ["src/"],
    },
    { headOid: HEAD_OID },
  );
  assert.equal(
    withoutFiles.includes("Additional files (always include):"),
    false,
    "scope line omitted when includeFiles is absent",
  );

  const emptyFiles = buildBatchFormulaPrompt(
    {
      repo: "owner/repo",
      branch: "main",
      targetBranch: "",
      includePaths: ["src/"],
      includeFiles: [],
    },
    { headOid: HEAD_OID },
  );
  assert.equal(
    emptyFiles.includes("Additional files (always include):"),
    false,
    "scope line omitted when includeFiles is empty",
  );

  const withFiles = buildBatchFormulaPrompt(
    {
      repo: "owner/repo",
      branch: "main",
      targetBranch: "",
      includePaths: ["src/"],
      includeFiles: ["README.md", "shared/types.ts"],
    },
    { headOid: HEAD_OID },
  );
  assert.ok(
    withFiles.includes(
      "\n- Additional files (always include): README.md, shared/types.ts",
    ),
    "batchFormula includes Additional files scope line when non-empty",
  );
  console.log(
    "PASS: batchFormula scope line renders conditionally for includeFiles",
  );
}

{
  const domSource = [
    path.join(ROOT, "packages/userscript-hud/src/ui/hudDomTree.ts"),
    path.join(ROOT, "packages/userscript-hud/src/ui/hudDomSections.ts"),
  ]
    .map((p) => (fs.existsSync(p) ? fs.readFileSync(p, "utf8") : ""))
    .join("\n");
  const bindingsSource = fs.readFileSync(
    path.join(ROOT, "packages/userscript-hud/src/ui/hudConfigBindings.ts"),
    "utf8",
  );
  const mixActionSource = fs.readFileSync(
    path.join(ROOT, "packages/userscript-hud/src/ui/hudMixAction.ts"),
    "utf8",
  );

  assert.ok(
    domSource.includes("Additional Files (comma-separated, exact paths)"),
    "hudDomTree renders Additional Files label",
  );
  assert.ok(
    domSource.includes("includeFilesInput"),
    "hudDomTree exposes includeFilesInput",
  );
  assert.ok(
    bindingsSource.includes("dom.includeFilesInput.onchange"),
    "hudConfigBindings binds includeFilesInput.onchange",
  );
  assert.ok(
    bindingsSource.includes("normalizeIncludeFileList"),
    "hudConfigBindings normalizes includeFiles input",
  );
  assert.ok(
    bindingsSource.includes(
      "const saved = saveHudConfig({ includeFiles: normalized })",
    ),
    "hudConfigBindings persists before mutating config",
  );
  assert.ok(
    mixActionSource.includes("res.missingIncludeFiles"),
    "hudMixAction reads top-level missingIncludeFiles",
  );
  assert.ok(
    mixActionSource.includes("Additional file(s) not included:"),
    "hudMixAction formats missingIncludeFiles warning",
  );
  assert.ok(
    mixActionSource.includes("${missingIncludeFilesNotice}"),
    "hudMixAction surfaces missingIncludeFilesNotice in status branches",
  );
  console.log("PASS: HUD DOM, config bindings, and mix action source wiring");
}

console.log("Additional files (includeFiles) contract: PASS");

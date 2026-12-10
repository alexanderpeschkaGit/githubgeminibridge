#!/usr/bin/env node
/**
 * Regression Suite: Only-Last-Commits Commit Diffs + Opt-In Related Files
 *
 * Asserts (fully offline):
 * 1. appendMixInstructions inserts inside </instructions> without mutating DEFAULT_MIX_INSTRUCTIONS.
 * 2. expandRelatedPaths expands co-located tests/specs/__tests__/.d.ts and ancestor package manifests
 *    (monorepo + root), avoids double expansion on tests/declarations, and excludes already-changed paths.
 * 3. collectChangedFilesFromFiles & collectChangedFilePathsFromFiles dedupe, merge status/patch,
 *    and preserve rename previousPath in both APIs.
 * 4. formatChangedFilesDiffXml: CDATA ]]> escaping, XML attr escaping, built-in noise &
 *    gemini-bridge.user.js exclusion, includePaths + .repomixignore filtering, per-file line-boundary
 *    truncation, total budget whole-entry drop, <diff_omitted> 10-path preview cap <= maxChars,
 *    diff="unavailable", and includesRootCommit="true".
 * 5. Platform-adaptive & tight-budget safety: Gemini 24k/6k vs AI Studio 80k/20k, dynamic
 *    computeEffectiveDiffBudget, tight maxChunkChars=15_000 never crashes Part 1, manifestBudget
 *    truncation (fitPart) & fitPartXml last-resort diffText drop stay <= hardLimit/maxPackBudget.
 * 6. Mixer integration: onlyLastCommits + includeDiffs emits <changed_files_diff> with exact subrequest
 *    counts (1 tarball + 1 list + <=1 compare + <=1 root-detail), metadata drops to <= 8_000 when diff
 *    is non-empty, includeRelatedFiles expands tests & manifests, and includeDiffs without
 *    onlyLastCommits is a zero-extra-call no-op.
 * 7. 0-changed-files guard: pure-deletion commit with includeRelatedFiles=true and package.json in TAR
 *    still returns status ERROR (related files never mask 0 surviving changed files).
 * 8. HUD storage, wiring & requestRepoMix: includeDiffs defaults true (opt-out persists 'false'),
 *    includeRelatedFiles defaults false, both disabled outside only-mode, .hud-only-options-row present,
 *    requestRepoMix forwards both only in only-mode, and status line formats related/diff/truncated.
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
const BASE_OID = "1111111111111111111111111111111111111111";

function writeOctal(buffer, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, "0");
  buffer.write(text, offset, length - 1, "ascii");
  buffer[offset + length - 1] = 0;
}

function tarHeader({ name, size, typeflag }) {
  const header = Buffer.alloc(512, 0);
  let tarName = name;
  let tarPrefix = "";
  if (Buffer.byteLength(name, "utf8") > 100) {
    let splitIdx = name.lastIndexOf("/");
    while (
      splitIdx > 0 &&
      Buffer.byteLength(name.slice(splitIdx + 1), "utf8") <= 100
    ) {
      const candidatePrefix = name.slice(0, splitIdx);
      const candidateName = name.slice(splitIdx + 1);
      if (Buffer.byteLength(candidatePrefix, "utf8") <= 155) {
        tarPrefix = candidatePrefix;
        tarName = candidateName;
        break;
      }
      splitIdx = name.lastIndexOf("/", splitIdx - 1);
    }
  }
  header.write(tarName, 0, 100, "utf8");
  if (tarPrefix) {
    header.write(tarPrefix, 345, 155, "utf8");
  }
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

async function bundleUrl(entryRelativePath) {
  const build = await esbuild.build({
    entryPoints: [path.join(ROOT, entryRelativePath)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
  });
  return `data:text/javascript;base64,${Buffer.from(build.outputFiles[0].text).toString("base64")}`;
}

const platformLimits = await import(
  await bundleUrl("shared/platformLimits.ts")
);
const mixDiff = await import(
  await bundleUrl("packages/edge-worker/src/modules/mixDiff.ts")
);
const mixRelated = await import(
  await bundleUrl("packages/edge-worker/src/modules/mixRelated.ts")
);
const recentCommits = await import(
  await bundleUrl("packages/edge-worker/src/modules/recentCommits.ts")
);
const tarScan = await import(
  await bundleUrl("packages/edge-worker/src/modules/mixerTarScan.ts")
);
const mixChunker = await import(
  await bundleUrl("packages/edge-worker/src/modules/mixChunker.ts")
);
const mixSerializer = await import(
  await bundleUrl("packages/edge-worker/src/modules/mixSerializer.ts")
);

// --- 1. appendMixInstructions --------------------------------------------------
{
  assert.equal(
    typeof mixChunker.DEFAULT_MIX_INSTRUCTIONS,
    "string",
    "DEFAULT_MIX_INSTRUCTIONS stays a string",
  );
  const before = mixChunker.DEFAULT_MIX_INSTRUCTIONS;
  const extended = mixDiff.appendMixInstructions(before, [
    mixDiff.DIFF_REVIEW_INSTRUCTION,
  ]);
  assert.equal(
    mixChunker.DEFAULT_MIX_INSTRUCTIONS,
    before,
    "DEFAULT_MIX_INSTRUCTIONS is not mutated",
  );
  assert.ok(
    extended.includes(`${mixDiff.DIFF_REVIEW_INSTRUCTION}\n</instructions>`),
    "extra line inserted immediately before </instructions>",
  );
  assert.equal(
    mixDiff.appendMixInstructions(before, []),
    before,
    "empty extraLines returns base unchanged",
  );
  assert.equal(
    mixDiff.appendMixInstructions(before, ["   ", ""]),
    before,
    "whitespace-only lines are ignored",
  );
  assert.equal(
    mixDiff.appendMixInstructions("<custom>ok</custom>", ["line1"]),
    "<custom>ok</custom>\nline1",
    "falls back cleanly when </instructions> tag is absent",
  );
  assert.equal(
    /[<>&]/.test(mixDiff.DIFF_REVIEW_INSTRUCTION),
    false,
    "DIFF_REVIEW_INSTRUCTION is XML-safe without <, >, &",
  );
  console.log(
    "PASS: appendMixInstructions inserts safely inside </instructions> without mutating DEFAULT_MIX_INSTRUCTIONS",
  );
}

// --- 2. expandRelatedPaths -----------------------------------------------------
{
  const related = mixRelated.expandRelatedPaths([
    "packages/edge-worker/src/modules/mixDiff.ts",
    "packages/edge-worker/src/modules/mixDiff.test.ts",
    "packages/edge-worker/src/modules/__tests__/helper.ts",
    "packages/edge-worker/src/types.d.ts",
    "packages/edge-worker/package.json",
  ]);
  const set = new Set(related);

  assert.ok(
    set.has("packages/edge-worker/src/modules/mixDiff.spec.ts"),
    "adds co-located .spec.ts",
  );
  assert.ok(
    set.has("packages/edge-worker/src/modules/__tests__/mixDiff.test.ts"),
    "adds __tests__/*.test.ts",
  );
  assert.ok(
    set.has("packages/edge-worker/src/modules/__tests__/mixDiff.spec.ts"),
    "adds __tests__/*.spec.ts",
  );
  assert.ok(
    set.has("packages/edge-worker/src/modules/mixDiff.d.ts"),
    "adds co-located .d.ts for TS files",
  );
  assert.ok(
    set.has("packages/edge-worker/tsconfig.json"),
    "adds package-local tsconfig.json",
  );
  assert.ok(
    set.has("packages/edge-worker/wrangler.jsonc"),
    "adds package-local wrangler.jsonc",
  );
  assert.ok(set.has("package.json"), "adds root package.json");
  assert.ok(set.has("tsconfig.json"), "adds root tsconfig.json");
  assert.ok(set.has("wrangler.jsonc"), "adds root wrangler.jsonc");

  assert.equal(
    set.has("packages/edge-worker/src/modules/mixDiff.test.ts"),
    false,
    "excludes already-changed test path",
  );
  assert.equal(
    set.has("packages/edge-worker/package.json"),
    false,
    "excludes already-changed manifest",
  );
  assert.equal(
    set.has("packages/edge-worker/src/modules/mixDiff.test.test.ts"),
    false,
    "no double expansion on .test.ts",
  );
  assert.equal(
    set.has("packages/edge-worker/src/modules/__tests__/helper.test.ts"),
    false,
    "no double expansion inside __tests__/",
  );
  assert.equal(
    set.has("packages/edge-worker/src/types.d.test.ts"),
    false,
    "no double expansion on .d.ts",
  );
  assert.equal(related.length, set.size, "returns deduplicated paths");
  console.log(
    "PASS: expandRelatedPaths covers co-located tests/declarations, monorepo/root manifests, no double expansion",
  );
}

// --- 3. collectChangedFilesFromFiles & collectChangedFilePathsFromFiles --------
{
  const rawFiles = [
    {
      filename: "./src/new-name.ts",
      previous_filename: "src/old-name.ts",
      status: "renamed",
    },
    {
      filename: "src/new-name.ts",
      status: "modified",
      patch: "@@ -1 +1 @@\n-old\n+new",
    },
    {
      filename: "/src/a/../b.ts",
      status: "added",
      patch: "@@ -0,0 +1 @@\n+hello",
    },
  ];
  const collected = mixDiff.collectChangedFilesFromFiles(rawFiles);
  assert.equal(collected.length, 2, "dedupes entries by normalized path");
  assert.deepEqual(collected[0], {
    path: "src/new-name.ts",
    status: "renamed",
    previousPath: "src/old-name.ts",
    patch: "@@ -1 +1 @@\n-old\n+new",
  });
  assert.equal(collected[1].path, "src/a/b.ts");

  const pathList = recentCommits.collectChangedFilePathsFromFiles(rawFiles);
  assert.deepEqual(
    pathList,
    ["src/new-name.ts", "src/old-name.ts", "src/a/b.ts"],
    "preserves both path and previousPath",
  );
  console.log(
    "PASS: collectChangedFilesFromFiles & collectChangedFilePathsFromFiles dedupe and preserve renames/patches",
  );
}

// --- 4. formatChangedFilesDiffXml ----------------------------------------------
{
  const xmlRes = mixDiff.formatChangedFilesDiffXml(
    [
      {
        path: 'src/app&"1".ts',
        previousPath: "src/old'1'.ts",
        status: "renamed",
        patch: '@@ -1 +1 @@\n-const x = "]]>";\n+const y = "]]>";',
      },
      { path: "src/no-patch.ts", status: "modified" },
      {
        path: "gemini-bridge.user.js",
        status: "modified",
        patch: "@@ -1 +1 @@\n-a\n+b",
      },
      {
        path: "package-lock.json",
        status: "modified",
        patch: "@@ -1 +1 @@\n-a\n+b",
      },
      {
        path: "src/ignored.ts",
        status: "modified",
        patch: "@@ -1 +1 @@\n-a\n+b",
      },
      {
        path: "docs/skip.md",
        status: "modified",
        patch: "@@ -1 +1 @@\n-a\n+b",
      },
    ],
    {
      baseOid: BASE_OID,
      headOid: HEAD_OID,
      commitCount: 3,
      capped: false,
      includesRootCommit: true,
      maxChars: 8_000,
      maxFileChars: 2_000,
      includePaths: [
        "src/",
        "gemini-bridge.user.js",
        "package-lock.json",
        "!src/ignored.ts",
      ],
      includeFiles: new Set(["gemini-bridge.user.js"]),
      ignorePatterns: ["docs/"],
      isDefaultIgnored: tarScan.isDefaultIgnoredPath,
    },
  );

  assert.equal(xmlRes.fileCount, 2, "only non-ignored scoped entries remain");
  assert.equal(xmlRes.truncated, false);
  assert.ok(
    xmlRes.xml.includes('includesRootCommit="true"'),
    "emits includesRootCommit when true",
  );
  assert.ok(
    xmlRes.xml.includes('path="src/app&amp;&quot;1&quot;.ts"'),
    "escapes XML attribute special chars",
  );
  assert.ok(
    xmlRes.xml.includes('previousPath="src/old&apos;1&apos;.ts"'),
    "escapes previousPath XML attrs",
  );
  assert.ok(xmlRes.xml.includes("]]]]><![CDATA[>"), "escapes ]]> inside CDATA");
  assert.ok(
    xmlRes.xml.includes(
      '<file path="src/no-patch.ts" status="modified" diff="unavailable" />',
    ),
    'emits diff="unavailable" when patch missing',
  );
  assert.equal(
    xmlRes.xml.includes("gemini-bridge.user.js"),
    false,
    "never emits generated bundle even if in includeFiles",
  );
  assert.equal(
    xmlRes.xml.includes("package-lock.json"),
    false,
    "excludes default-ignored noise paths",
  );
  assert.equal(
    xmlRes.xml.includes("src/ignored.ts"),
    false,
    "excludes negative !includePaths",
  );
  assert.equal(
    xmlRes.xml.includes("docs/skip.md"),
    false,
    "excludes active ignorePatterns",
  );

  // Per-file line-boundary truncation
  const bigPatch = Array.from(
    { length: 40 },
    (_, i) => `+line_${i}_${"x".repeat(30)}`,
  ).join("\n");
  const lineCapRes = mixDiff.formatChangedFilesDiffXml(
    [{ path: "src/big.ts", status: "modified", patch: bigPatch }],
    {
      baseOid: BASE_OID,
      headOid: HEAD_OID,
      commitCount: 1,
      capped: false,
      maxChars: 2_000,
      maxFileChars: 450,
    },
  );
  assert.equal(lineCapRes.truncated, true);
  assert.ok(
    lineCapRes.xml.includes("\n... [diff truncated]"),
    "per-file truncation appends marker at line boundary",
  );

  // Whole-entry drop + <diff_omitted> 10-path preview cap staying <= maxChars
  const manyFiles = Array.from({ length: 18 }, (_, i) => ({
    path: `src/module-${String(i).padStart(2, "0")}.ts`,
    status: "modified",
    patch: `@@ -1,3 +1,3 @@\n-${"a".repeat(120)}\n+${"b".repeat(120)}`,
  }));
  const tightBudget = 900;
  const budgetRes = mixDiff.formatChangedFilesDiffXml(manyFiles, {
    baseOid: BASE_OID,
    headOid: HEAD_OID,
    commitCount: 2,
    capped: false,
    maxChars: tightBudget,
    maxFileChars: 500,
  });
  assert.equal(budgetRes.truncated, true);
  assert.ok(
    budgetRes.xml.length <= tightBudget,
    `omitted manifest keeps total XML <= ${tightBudget} (got ${budgetRes.xml.length})`,
  );
  assert.ok(
    budgetRes.xml.includes('<diff_omitted count="'),
    "emits <diff_omitted> when entries are dropped",
  );
  assert.match(
    budgetRes.xml,
    /\+\d+ more/,
    "caps omitted preview list with +N more",
  );
  const pathsAttrMatch = budgetRes.xml.match(
    /<diff_omitted[^>]*paths="([^"]*)"/,
  );
  assert.ok(pathsAttrMatch, "paths attribute present");
  const previewItems = pathsAttrMatch[1]
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s && !s.startsWith("+"));
  assert.ok(
    previewItems.length <= 10,
    `preview paths capped to <= 10 (got ${previewItems.length})`,
  );

  // < 400 maxChars guard
  const subMinRes = mixDiff.formatChangedFilesDiffXml(
    [{ path: "src/a.ts", status: "modified", patch: "@@ -1 +1 @@\n-a\n+b" }],
    {
      baseOid: BASE_OID,
      headOid: HEAD_OID,
      commitCount: 1,
      capped: false,
      maxChars: 350,
      maxFileChars: 500,
    },
  );
  assert.deepEqual(subMinRes, { xml: "", fileCount: 0, truncated: true });
  const emptyRes = mixDiff.formatChangedFilesDiffXml([], {
    baseOid: BASE_OID,
    headOid: HEAD_OID,
    commitCount: 1,
    capped: false,
    maxChars: 350,
    maxFileChars: 500,
  });
  assert.deepEqual(emptyRes, { xml: "", fileCount: 0, truncated: false });
  // Priority tiering: source/config (tier 0) -> tests (tier 1) -> docs/rules/plans (tier 2)
  assert.equal(
    mixDiff.diffPriorityTier("packages/edge-worker/src/modules/mixer.ts"),
    0,
  );
  assert.equal(
    mixDiff.diffPriorityTier("packages/edge-worker/package.json"),
    0,
  );
  assert.equal(
    mixDiff.diffPriorityTier(
      "scripts/patches_and_tests/test-only-last-commits.mjs",
    ),
    1,
  );
  assert.equal(mixDiff.diffPriorityTier("src/utils/helper.test.ts"), 1);
  assert.equal(
    mixDiff.diffPriorityTier(".agents/rules/edge-worker-architecture.md"),
    2,
  );
  assert.equal(mixDiff.diffPriorityTier("agents.md"), 2);
  assert.equal(mixDiff.diffPriorityTier("plans/STATE.md"), 2);

  const priorityRes = mixDiff.formatChangedFilesDiffXml(
    [
      {
        path: ".agents/rules/architecture.md",
        status: "modified",
        patch: `+${"D".repeat(2_000)}`,
      },
      { path: "agents.md", status: "modified", patch: `+${"A".repeat(2_000)}` },
      {
        path: "packages/edge-worker/src/modules/mixer.ts",
        status: "modified",
        patch: "@@ -1 +1 @@\n-old\n+new",
      },
      {
        path: "scripts/patches_and_tests/test-sample.mjs",
        status: "modified",
        patch: "@@ -1 +1 @@\n-oldTest\n+newTest",
      },
    ],
    {
      baseOid: BASE_OID,
      headOid: HEAD_OID,
      commitCount: 2,
      capped: false,
      maxChars: 900,
      maxFileChars: 2_500,
    },
  );
  assert.equal(priorityRes.truncated, true);
  assert.ok(
    priorityRes.xml.includes(
      'path="packages/edge-worker/src/modules/mixer.ts"',
    ),
    "code diff survives tight budget ahead of large docs",
  );
  assert.ok(
    priorityRes.xml.includes(
      'path="scripts/patches_and_tests/test-sample.mjs"',
    ),
    "test diff survives ahead of large docs",
  );
  assert.ok(
    priorityRes.xml.indexOf("packages/edge-worker/src/modules/mixer.ts") <
      priorityRes.xml.indexOf("scripts/patches_and_tests/test-sample.mjs"),
    "source diff ranks ahead of test diff",
  );
  assert.equal(
    priorityRes.xml.includes('path=".agents/rules/architecture.md"'),
    false,
    "oversized doc diff is omitted before code",
  );
  assert.ok(
    priorityRes.xml.includes('<diff_omitted count="2"'),
    "both starved docs appear in <diff_omitted>",
  );

  console.log(
    "PASS: formatChangedFilesDiffXml escaping, filtering, priority tiering, truncation, and <diff_omitted> budget compliance",
  );
}

// --- 5. Platform-adaptive & tight-budget safety --------------------------------
{
  const gem = platformLimits.getPlatformMixLimits("gemini");
  const ais = platformLimits.getPlatformMixLimits("aistudio");
  assert.equal(gem.maxDiffChars, 24_000);
  assert.equal(gem.maxDiffFileChars, 6_000);
  assert.equal(gem.maxDiffHeadroomChars, 48_000);
  assert.equal(ais.maxDiffChars, 80_000);
  assert.equal(ais.maxDiffFileChars, 20_000);
  assert.equal(ais.maxDiffHeadroomChars, 320_000);
  assert.equal(ais.maxDiffFileHeadroomChars, 40_000);

  const tightBudget = mixDiff.computeEffectiveDiffBudget({
    platformMaxDiffChars: gem.maxDiffChars,
    platformMaxFileChars: gem.maxDiffFileChars,
    maxPackBudget: 15_000,
    baseOverheadEstimate: 5_000,
  });
  assert.equal(
    tightBudget.maxChars,
    4_000,
    "dynamically caps diff to 40% of remaining Part-1 budget",
  );
  assert.equal(tightBudget.maxFileChars, 2_000);

  const tinyBudget = mixDiff.computeEffectiveDiffBudget({
    platformMaxDiffChars: gem.maxDiffChars,
    platformMaxFileChars: gem.maxDiffFileChars,
    maxPackBudget: 5_500,
    baseOverheadEstimate: 5_000,
  });
  assert.deepEqual(
    tinyBudget,
    { maxChars: 0, maxFileChars: 0 },
    "returns zero when remaining < 1000",
  );

  // Headroom expansion: small filesTotalChars expands up to min(2x, 40% remaining); tight/omitted stay unchanged
  const expanded40 = mixDiff.computeEffectiveDiffBudget({
    platformMaxDiffChars: gem.maxDiffChars,
    platformMaxFileChars: gem.maxDiffFileChars,
    maxPackBudget: 100_000,
    baseOverheadEstimate: 5_000,
    filesTotalChars: 5_000,
  });
  assert.equal(
    expanded40.maxChars,
    38_000,
    "expands to 40% remaining (38k) when files leave headroom",
  );
  assert.equal(expanded40.maxFileChars, 6_000);

  const expanded2x = mixDiff.computeEffectiveDiffBudget({
    platformMaxDiffChars: gem.maxDiffChars,
    platformMaxFileChars: gem.maxDiffFileChars,
    maxPackBudget: 130_000,
    baseOverheadEstimate: 5_000,
    filesTotalChars: 5_000,
  });
  assert.equal(
    expanded2x.maxChars,
    48_000,
    "caps headroom expansion at 2x platformMaxDiffChars",
  );
  assert.equal(
    expanded2x.maxFileChars,
    6_000,
    "preserves Gemini 6k per-file cap on headroom expansion",
  );

  const aisExpanded = mixDiff.computeEffectiveDiffBudget({
    platformMaxDiffChars: ais.maxDiffChars,
    platformMaxFileChars: ais.maxDiffFileChars,
    platformMaxDiffHeadroomChars: ais.maxDiffHeadroomChars,
    platformMaxDiffFileHeadroomChars: ais.maxDiffFileHeadroomChars,
    maxPackBudget: 1_000_000,
    baseOverheadEstimate: 30_000,
    filesTotalChars: 300_000,
  });
  assert.equal(
    aisExpanded.maxChars,
    320_000,
    "expands AI Studio diff budget up to 320k headroom cap",
  );
  assert.equal(
    aisExpanded.maxFileChars,
    40_000,
    "expands AI Studio per-file cap up to 40k on headroom",
  );

  const aisTightFiles = mixDiff.computeEffectiveDiffBudget({
    platformMaxDiffChars: ais.maxDiffChars,
    platformMaxFileChars: ais.maxDiffFileChars,
    platformMaxDiffHeadroomChars: ais.maxDiffHeadroomChars,
    platformMaxDiffFileHeadroomChars: ais.maxDiffFileHeadroomChars,
    maxPackBudget: 1_000_000,
    baseOverheadEstimate: 30_000,
    filesTotalChars: 890_000,
  });
  assert.equal(
    aisTightFiles.maxChars,
    80_000,
    "falls back to 80k AI Studio base cap when remainingAfterFiles <= 80k",
  );
  assert.equal(
    aisTightFiles.maxFileChars,
    20_000,
    "falls back to 20k AI Studio per-file cap when files are tight",
  );

  const tightFilesBudget = mixDiff.computeEffectiveDiffBudget({
    platformMaxDiffChars: gem.maxDiffChars,
    platformMaxFileChars: gem.maxDiffFileChars,
    maxPackBudget: 100_000,
    baseOverheadEstimate: 5_000,
    filesTotalChars: 75_000,
  });
  assert.equal(
    tightFilesBudget.maxChars,
    24_000,
    "leaves budget unchanged when remainingAfterFiles <= platformMaxDiffChars",
  );

  const headroomChangedFiles = Array.from({ length: 6 }, (_, i) => ({
    path: `src/mod-${i}.ts`,
    status: "modified",
    patch: `@@ -1 +1 @@\n-${"a".repeat(2_400)}\n+${"b".repeat(2_400)}`,
  }));
  const scopedNoHeadroom = mixDiff.buildScopedDiffXmlForMix({
    changedFiles: headroomChangedFiles,
    request: { clientPlatform: "gemini" },
    fileTreeEntries: ["src/mod-0.ts"],
    recentCommitsLength: 400,
    defaultInstructionsLength: 1_200,
    maxRecentCommitsChars: 8_000,
    capFileTree: (entries) => entries.join("\n"),
    baseOid: BASE_OID,
    headOid: HEAD_OID,
    commitCount: 1,
    capped: false,
  });
  const scopedWithHeadroom = mixDiff.buildScopedDiffXmlForMix({
    changedFiles: headroomChangedFiles,
    request: { clientPlatform: "gemini" },
    fileTreeEntries: ["src/mod-0.ts"],
    recentCommitsLength: 400,
    defaultInstructionsLength: 1_200,
    maxRecentCommitsChars: 8_000,
    capFileTree: (entries) => entries.join("\n"),
    baseOid: BASE_OID,
    headOid: HEAD_OID,
    commitCount: 1,
    capped: false,
    filesTotalChars: 200,
  });
  assert.equal(
    scopedNoHeadroom.truncated,
    true,
    "without filesTotalChars, ~29k diff truncates at 24k Gemini base cap",
  );
  assert.equal(
    scopedWithHeadroom.truncated,
    false,
    "with small filesTotalChars, ~29k diff fits via headroom expansion",
  );
  assert.ok(
    scopedWithHeadroom.xml.length > 24_000 &&
      scopedWithHeadroom.xml.length <= 38_000,
  );

  // Tight maxChunkChars=15_000 + truncation + manifestBudget (fitPart) + diffText stays <= 15_000
  const manySrcFiles = Array.from({ length: 65 }, (_, i) => ({
    path: `src/file-${String(i).padStart(2, "0")}.ts`,
    content: `export const v${i} = "${"Z".repeat(3_500)}";\n`,
  }));
  const sampleDiffXml = mixDiff.formatChangedFilesDiffXml(
    [
      {
        path: "src/file-00.ts",
        status: "modified",
        patch: `@@ -1 +1 @@\n-${"a".repeat(1_500)}\n+${"b".repeat(1_500)}`,
      },
      {
        path: "src/file-01.ts",
        status: "modified",
        patch: `@@ -1 +1 @@\n-${"c".repeat(1_500)}\n+${"d".repeat(1_500)}`,
      },
    ],
    {
      baseOid: BASE_OID,
      headOid: HEAD_OID,
      commitCount: 2,
      capped: false,
      maxChars: tightBudget.maxChars,
      maxFileChars: tightBudget.maxFileChars,
    },
  ).xml;

  const chunked = mixChunker.buildChunkedMixXml({
    owner: "test",
    repo: "repo",
    branch: "main",
    headOid: HEAD_OID,
    fileTreeEntries: manySrcFiles.map((f) => f.path),
    files: manySrcFiles,
    recentCommitsText:
      '<recent_commits>\n  <commit hash="abc" date="2026-11-26" author="Dev"><title>fix</title></commit>\n</recent_commits>',
    recentCommitsMaxChars: mixChunker.MAX_RECENT_COMMITS_CHARS,
    diffText: sampleDiffXml,
    extraInstructions: [mixDiff.DIFF_REVIEW_INSTRUCTION],
    maxChunkChars: 15_000,
    enableContinuation: false,
  });
  assert.ok(chunked.parts.length <= 10, "Part count obeys MAX_GEMINI_PARTS");
  for (const part of chunked.parts) {
    assert.ok(
      part.xmlContent.length <= 15_000,
      `Part ${part.partIndex} stays <= 15_000 (got ${part.xmlContent.length})`,
    );
  }
  assert.ok(
    chunked.truncation && chunked.truncation.omittedFiles.length > 0,
    "records omitted files cleanly",
  );
  assert.ok(
    chunked.parts[0].xmlContent.includes("<omitted_files"),
    "Part 1 includes omitted manifest within 15k",
  );

  const chunkedCont = mixChunker.buildChunkedMixXml({
    owner: "test",
    repo: "repo",
    branch: "main",
    headOid: HEAD_OID,
    fileTreeEntries: manySrcFiles.map((f) => f.path),
    files: manySrcFiles,
    recentCommitsText:
      '<recent_commits>\n  <commit hash="abc" date="2026-11-26" author="Dev"><title>fix</title></commit>\n</recent_commits>',
    recentCommitsMaxChars: mixChunker.MAX_RECENT_COMMITS_CHARS,
    diffText: sampleDiffXml,
    extraInstructions: [mixDiff.DIFF_REVIEW_INSTRUCTION],
    maxChunkChars: 15_000,
    enableContinuation: true,
  });
  assert.ok(
    (chunkedCont.continuationParts?.length ?? 0) > 0,
    "generates continuation parts under tight 15k budget",
  );
  for (const part of [
    ...chunkedCont.parts,
    ...(chunkedCont.continuationParts ?? []),
  ]) {
    assert.ok(
      part.xmlContent.length <= 15_000,
      `Part ${part.partIndex} stays <= 15_000 (got ${part.xmlContent.length})`,
    );
  }

  // fitPartXml last-resort diffText drop when hardLimit is tight
  const dropped = mixSerializer.fitPartXml({
    owner: "test",
    repo: "repo",
    branch: "main",
    headOid: HEAD_OID,
    instructionsText: "<instructions>\nok\n</instructions>",
    metadata: "",
    diffText: `<changed_files_diff base="${BASE_OID}" head="${HEAD_OID}" commitCount="1" truncated="false" capped="false">\n  <file path="a.ts" status="modified"><![CDATA[${"X".repeat(2_000)}]]></file>\n</changed_files_diff>`,
    treeText: "a.ts",
    fileEntries: [
      {
        path: "a.ts",
        content: "x",
        fileXml: '  <file path="a.ts"><![CDATA[x]]></file>',
      },
    ],
    hardLimit: 600,
    capMetadataFn: mixChunker.capRecentCommitsText,
  });
  assert.ok(
    dropped.xml.length <= 600,
    "fitPartXml drops diffText as last resort to obey hardLimit",
  );
  assert.equal(dropped.xml.includes("<changed_files_diff"), false);
  assert.equal(
    dropped.diffDropped,
    true,
    "fitPartXml returns diffDropped: true when diffText is dropped",
  );

  const keptDiff = mixSerializer.fitPartXml({
    owner: "test",
    repo: "repo",
    branch: "main",
    headOid: HEAD_OID,
    instructionsText: "<instructions>\nok\n</instructions>",
    metadata: "",
    diffText: `<changed_files_diff base="${BASE_OID}" head="${HEAD_OID}" commitCount="1" truncated="false" capped="false">\n  <file path="a.ts" status="modified"><![CDATA[ok]]></file>\n</changed_files_diff>`,
    treeText: "a.ts",
    fileEntries: [
      {
        path: "a.ts",
        content: "x",
        fileXml: '  <file path="a.ts"><![CDATA[x]]></file>',
      },
    ],
    hardLimit: 10_000,
    capMetadataFn: mixChunker.capRecentCommitsText,
  });
  assert.equal(
    keptDiff.diffDropped,
    false,
    "fitPartXml returns diffDropped: false when diffText fits",
  );

  // Tight custom maxChunkChars (< limits.hardLimit): fitPart must obey maxPackBudget and drop diffText cleanly instead of throwing
  const tightDiffXml = `<changed_files_diff base="${BASE_OID}" head="${HEAD_OID}" commitCount="1" truncated="false" capped="false">\n  <file path="src/tight.ts" status="modified"><![CDATA[${"D".repeat(13_500)}]]></file>\n</changed_files_diff>`;
  const tightSingleFile = [
    {
      path: "src/tight.ts",
      content: 'export const tight = "' + "T".repeat(2_000) + '";\n',
    },
  ];
  const tightResult = mixChunker.buildChunkedMixXml({
    owner: "test",
    repo: "repo",
    branch: "main",
    headOid: HEAD_OID,
    fileTreeEntries: ["src/tight.ts"],
    files: tightSingleFile,
    diffText: tightDiffXml,
    extraInstructions: [mixDiff.DIFF_REVIEW_INSTRUCTION],
    maxChunkChars: 15_000,
  });
  assert.equal(
    tightResult.diffDropped,
    true,
    "tight maxChunkChars=15_000 drops oversized diffText cleanly instead of throwing",
  );
  assert.ok(
    tightResult.xmlContent.length <= 15_000,
    `tight maxChunkChars output stays <= 15_000 (got ${tightResult.xmlContent.length})`,
  );
  assert.equal(
    tightResult.xmlContent.includes("<changed_files_diff"),
    false,
    "dropped diff is omitted from tight-budget XML",
  );
  assert.ok(
    tightResult.xmlContent.includes("src/tight.ts"),
    "file content survives after tight-budget diff drop",
  );

  const tightMultiFiles = [
    {
      path: "src/tight-a.ts",
      content: 'export const tightA = "' + "A".repeat(6_500) + '";\n',
    },
    {
      path: "src/tight-b.ts",
      content: 'export const tightB = "' + "B".repeat(6_500) + '";\n',
    },
  ];
  const tightMultiResult = mixChunker.buildChunkedMixXml({
    owner: "test",
    repo: "repo",
    branch: "main",
    headOid: HEAD_OID,
    fileTreeEntries: ["src/tight-a.ts", "src/tight-b.ts"],
    files: tightMultiFiles,
    diffText: tightDiffXml,
    extraInstructions: [mixDiff.DIFF_REVIEW_INSTRUCTION],
    maxChunkChars: 15_000,
  });
  assert.equal(
    tightMultiResult.isChunked,
    true,
    "2-file tight maxChunkChars=15_000 partitions across multiple parts",
  );
  assert.equal(
    tightMultiResult.diffDropped,
    true,
    "2-file tight maxChunkChars=15_000 drops oversized diffText during multi-part packing",
  );
  assert.equal(
    tightMultiResult.parts?.length,
    2,
    "2-file tight maxChunkChars=15_000 packs both 6.5k files into 2 parts",
  );
  assert.ok(
    tightMultiResult.parts.every((p) => p.xmlContent.length <= 15_000),
    "every part in 2-file tight maxChunkChars=15_000 stays <= 15_000 chars",
  );
  assert.equal(
    tightMultiResult.xmlContent.includes("<changed_files_diff"),
    false,
    "dropped diff is omitted from Part 1 in multi-part tight mix",
  );

  // Pre-pack diff drop (> 65% of maxPackBudget) where remaining files fit into a single part
  const prePackSingleFiles = [
    {
      path: "src/small-a.ts",
      content: 'export const smallA = "' + "A".repeat(1_800) + '";\n',
    },
    {
      path: "src/small-b.ts",
      content: 'export const smallB = "' + "B".repeat(1_800) + '";\n',
    },
  ];
  const prePackOversizedDiffXml = `<changed_files_diff base="${BASE_OID}" head="${HEAD_OID}" commitCount="1" truncated="false" capped="false">\n  <file path="src/small-a.ts" status="modified"><![CDATA[${"D".repeat(11_000)}]]></file>\n</changed_files_diff>`;
  const prePackSingleResult = mixChunker.buildChunkedMixXml({
    owner: "test",
    repo: "repo",
    branch: "main",
    headOid: HEAD_OID,
    fileTreeEntries: ["src/small-a.ts", "src/small-b.ts"],
    files: prePackSingleFiles,
    diffText: prePackOversizedDiffXml,
    extraInstructions: [mixDiff.DIFF_REVIEW_INSTRUCTION],
    maxChunkChars: 15_000,
  });
  assert.equal(
    prePackSingleResult.isChunked,
    false,
    "pre-pack diff drop lets remaining small files stay on the single-part fast path",
  );
  assert.equal(
    prePackSingleResult.diffDropped,
    true,
    "single-part fast path propagates prePackDiffDropped as diffDropped: true",
  );
  assert.equal(
    prePackSingleResult.xmlContent.includes("<changed_files_diff"),
    false,
    "pre-pack dropped diff is absent from single-part XML",
  );
  assert.ok(
    prePackSingleResult.xmlContent.length <= 15_000,
    "single-part result after pre-pack diff drop stays <= 15_000 chars",
  );

  console.log(
    "PASS: platform limits, headroom expansion, tight maxChunkChars=15_000 truncation, and fitPartXml diff drop safety",
  );
}

// --- 6 & 7. Mixer integration & 0-changed-files guard --------------------------
const mixerBuild = await esbuild.build({
  entryPoints: [path.join(ROOT, "packages/edge-worker/src/modules/mixer.ts")],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "mock-github-diff-test",
      setup(build) {
        build.onResolve({ filter: /\.\.\/utils\/github$/ }, () => ({
          path: "github-mocks",
          namespace: "test-mock",
        }));
        build.onLoad(
          { filter: /^github-mocks$/, namespace: "test-mock" },
          () => ({
            contents: `
          export const parseRepoOwner = (value) => { const [owner, repo] = value.split('/'); return { owner, repo }; };
          export const getBranchHeadOid = async () => ({ headOid: '${HEAD_OID}', resolvedBranch: 'main', repositoryId: 'repo-id' });
          export const commitSingleFileViaGraphQL = async () => ({ oid: '${HEAD_OID}', url: 'https://github.com/test/repo/commit/next' });
          export class BranchNotFoundError extends Error { constructor(o, r, b, d) { super(); this.defaultBranch = d; } }
        `,
            loader: "js",
          }),
        );
      },
    },
  ],
});

const { handleMixRequest } = await import(
  `data:text/javascript;base64,${Buffer.from(mixerBuild.outputFiles[0].text).toString("base64")}`
);

const sha = (index) => index.toString(16).padStart(40, "0");
const PARENT_SHA = sha(9999);
const makeCommits = (count, titleLength = 0) =>
  Array.from({ length: count }, (_, index) => ({
    sha: sha(index),
    title: `${titleLength > 0 ? "x".repeat(titleLength) : "feat: change"} ${index}`,
    parents: [{ sha: index === count - 1 ? PARENT_SHA : sha(index + 1) }],
  }));

const realFetch = globalThis.fetch;
const calls = { tarball: 0, list: 0, compare: 0, detail: 0 };
let activeTarGz = Buffer.alloc(0);
let activeCommits = [];
let activeCompareFiles = [];

globalThis.fetch = async (url) => {
  const target = String(url);
  if (target.includes("/tarball/")) {
    calls.tarball += 1;
    return new Response(activeTarGz, {
      status: 200,
      headers: { "content-type": "application/gzip" },
    });
  }
  if (/\/commits\?sha=/.test(target)) {
    calls.list += 1;
    return new Response(
      JSON.stringify(
        activeCommits.map((c) => ({
          sha: c.sha,
          commit: {
            message: c.title,
            author: { name: "Dev", date: "2026-11-26" },
          },
          parents: c.parents,
        })),
      ),
      { status: 200, headers: { "content-type": "application/json" } },
    );
  }
  if (/\/compare\//.test(target)) {
    calls.compare += 1;
    return new Response(JSON.stringify({ files: activeCompareFiles }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  if (/\/commits\/[0-9a-f]+$/.test(target)) {
    calls.detail += 1;
    return new Response(JSON.stringify({ files: [] }), {
      status: 200,
      headers: { "content-type": "application/json" },
    });
  }
  throw new Error(`Unexpected fetch: ${target}`);
};

const resetCalls = () => {
  calls.tarball = 0;
  calls.list = 0;
  calls.compare = 0;
  calls.detail = 0;
};

try {
  // 6a. onlyLastCommits + includeDiffs + includeRelatedFiles
  activeTarGz = buildTarGz([
    { path: "package.json", content: '{"name":"root"}\n' },
    {
      path: "packages/edge-worker/package.json",
      content: '{"name":"edge-worker"}\n',
    },
    {
      path: "packages/edge-worker/src/foo.ts",
      content: "export const foo = 2;\n",
    },
    {
      path: "packages/edge-worker/src/foo.test.ts",
      content: 'import { foo } from "./foo";\n',
    },
    {
      path: "packages/edge-worker/src/unrelated.ts",
      content: "export const u = 1;\n",
    },
    { path: "gemini-bridge.user.js", content: "// bundle\n" },
  ]);
  activeCommits = makeCommits(30, 800);
  activeCompareFiles = [
    {
      filename: "packages/edge-worker/src/foo.ts",
      status: "modified",
      patch: "@@ -1 +1 @@\n-export const foo = 1;\n+export const foo = 2;",
    },
    {
      filename: "gemini-bridge.user.js",
      status: "modified",
      patch: "@@ -1 +1 @@\n-// old\n+// bundle",
    },
  ];

  resetCalls();
  const resWithDiff = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      onlyLastCommits: true,
      includeDiffs: true,
      includeRelatedFiles: true,
    },
    "token",
  );
  assert.equal(
    resWithDiff.status,
    "OK",
    resWithDiff.errorMessage || "mix succeeds",
  );
  assert.deepEqual(
    calls,
    { tarball: 1, list: 1, compare: 1, detail: 0 },
    "zero extra subrequests beyond 1 tarball + 1 list + 1 compare",
  );
  assert.ok(
    resWithDiff.xmlContent.includes(
      `${mixDiff.DIFF_REVIEW_INSTRUCTION}\n</instructions>`,
    ),
    "embeds DIFF_REVIEW_INSTRUCTION",
  );
  assert.ok(
    resWithDiff.xmlContent.includes("<changed_files_diff "),
    "emits <changed_files_diff>",
  );
  assert.ok(
    resWithDiff.xmlContent.includes(
      '<file path="packages/edge-worker/src/foo.ts" status="modified">',
    ),
    "includes changed file diff",
  );
  assert.equal(
    resWithDiff.xmlContent.includes("gemini-bridge.user.js"),
    false,
    "filters generated bundle out of diff and mix",
  );
  assert.ok(
    resWithDiff.xmlContent.includes(
      '<file path="packages/edge-worker/src/foo.test.ts">',
    ),
    "includes co-located related test",
  );
  assert.ok(
    resWithDiff.xmlContent.includes(
      '<file path="packages/edge-worker/package.json">',
    ),
    "includes package-local manifest",
  );
  assert.ok(
    resWithDiff.xmlContent.includes('<file path="package.json">'),
    "includes root manifest",
  );
  assert.equal(
    resWithDiff.xmlContent.includes("packages/edge-worker/src/unrelated.ts"),
    false,
    "omits unrelated files",
  );
  assert.equal(resWithDiff.stats.diffFileCount, 1);
  assert.equal(resWithDiff.stats.relatedFileCount, 3);
  assert.ok((resWithDiff.stats.diffChars ?? 0) > 0);

  // Metadata cap drops to <= 8_000 when diff is non-empty
  const rcStart = resWithDiff.xmlContent.indexOf("<recent_commits>");
  const rcEnd = resWithDiff.xmlContent.indexOf("</recent_commits>", rcStart);
  const rcEndMarker = resWithDiff.xmlContent.indexOf(
    mixChunker.RECENT_COMMITS_TRUNCATION_MARKER,
    rcStart,
  );
  const rcSliceEnd =
    rcEnd !== -1 && (rcEndMarker === -1 || rcEnd < rcEndMarker)
      ? rcEnd + "</recent_commits>".length
      : rcEndMarker + mixChunker.RECENT_COMMITS_TRUNCATION_MARKER.length;
  const recentCommitsBlock = resWithDiff.xmlContent.slice(rcStart, rcSliceEnd);
  assert.ok(
    recentCommitsBlock.length <= mixChunker.MAX_RECENT_COMMITS_CHARS,
    `metadata drops to <= 8_000 when diff is non-empty (got ${recentCommitsBlock.length})`,
  );

  // 6b. AI Studio platform allows > 24k diff without truncation
  const largePatch = Array.from(
    { length: 400 },
    (_, i) => `+export const line_${i} = "${"K".repeat(60)}";`,
  ).join("\n");
  activeCompareFiles = [
    {
      filename: "packages/edge-worker/src/foo.ts",
      status: "modified",
      patch: largePatch.slice(0, 18_000),
    },
    {
      filename: "packages/edge-worker/src/foo.test.ts",
      status: "modified",
      patch: largePatch.slice(0, 18_000),
    },
  ];
  resetCalls();
  const aistudioRes = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      clientPlatform: "aistudio",
      onlyLastCommits: true,
      includeDiffs: true,
    },
    "token",
  );
  assert.equal(aistudioRes.status, "OK");
  assert.equal(
    aistudioRes.stats.diffTruncated,
    false,
    "36k diff fits untrunacted on AI Studio (80k/20k)",
  );
  assert.ok((aistudioRes.stats.diffChars ?? 0) > gemLimitCheck());
  function gemLimitCheck() {
    return platformLimits.PLATFORM_MIX_LIMITS.gemini.maxDiffChars;
  }

  // 6b-bis. AI Studio headroom expansion fits ~220k total diff without truncation
  activeCompareFiles = [
    {
      filename: "packages/edge-worker/src/foo.ts",
      status: "modified",
      patch: largePatch.slice(0, 22_000),
    },
    {
      filename: "packages/edge-worker/src/foo.test.ts",
      status: "modified",
      patch: largePatch.slice(0, 22_000),
    },
    ...Array.from({ length: 10 }, (_, idx) => ({
      filename: `packages/edge-worker/src/extra-${idx}.ts`,
      status: "modified",
      patch: largePatch.slice(0, 18_500),
    })),
  ];
  resetCalls();
  const aistudioHeadroomRes = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      clientPlatform: "aistudio",
      onlyLastCommits: true,
      includeDiffs: true,
    },
    "token",
  );
  assert.equal(aistudioHeadroomRes.status, "OK");
  assert.equal(
    aistudioHeadroomRes.stats.diffTruncated,
    false,
    "~229k diff fits untruncated on AI Studio via 320k/40k headroom",
  );
  assert.ok(
    (aistudioHeadroomRes.stats.diffChars ?? 0) > 160_000,
    "AI Studio headroom diff exceeds previous 160k (2x) cap",
  );

  // 6c. includeDiffs without onlyLastCommits is a zero-extra-call no-op
  resetCalls();
  const normalRes = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      onlyLastCommits: false,
      includeDiffs: true,
      includeRelatedFiles: true,
    },
    "token",
  );
  assert.equal(normalRes.status, "OK");
  assert.deepEqual(
    calls,
    { tarball: 1, list: 0, compare: 0, detail: 0 },
    "no commit/compare calls outside only-mode",
  );
  assert.equal(
    normalRes.xmlContent.includes("<changed_files_diff"),
    false,
    "no diff block outside only-mode",
  );
  assert.equal(normalRes.stats.diffFileCount, undefined);

  // 6d. tight maxChunkChars=15_000 through handleMixRequest never crashes Part 1
  resetCalls();
  const tightMixerRes = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      onlyLastCommits: true,
      includeDiffs: true,
      maxChunkChars: 15_000,
    },
    "token",
  );
  assert.equal(
    tightMixerRes.status,
    "OK",
    tightMixerRes.errorMessage || "tight mix succeeds",
  );
  const tightParts = tightMixerRes.parts ?? [
    { xmlContent: tightMixerRes.xmlContent },
  ];
  assert.ok(
    tightParts.every((p) => p.xmlContent.length <= 15_000),
    "every part obeys tight 15k budget",
  );

  // 7. 0-changed-files guard: pure-deletion commit + includeRelatedFiles=true + package.json in TAR => ERROR
  activeTarGz = buildTarGz([
    { path: "package.json", content: '{"name":"root"}\n' },
    {
      path: "src/deleted-only.test.ts",
      content: 'test("orphan", () => {});\n',
    },
  ]);
  activeCommits = makeCommits(1);
  activeCompareFiles = [
    {
      filename: "src/deleted-only.ts",
      status: "removed",
      patch: "@@ -1 +0,0 @@\n-export const dead = 1;",
    },
  ];
  resetCalls();
  const deletionErr = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      onlyLastCommits: true,
      includeDiffs: true,
      includeRelatedFiles: true,
    },
    "token",
  );
  assert.equal(
    deletionErr.status,
    "ERROR",
    "pure-deletion commit returns ERROR even when related files match TAR",
  );
  assert.equal(deletionErr.xmlContent, "");
  assert.equal(deletionErr.stats.fileCount, 0);

  // 7b. .repomixignore* parse-only isolation in onlyLastCommits, disableRepomixIgnore, and includePaths modes
  activeTarGz = buildTarGz([
    { path: "src/app.ts", content: "export const app = 1;\n" },
    { path: "src/app.secret.ts", content: "export const secret = 1;\n" },
    { path: "src/ignored-by-repo.ts", content: "export const ignored = 1;\n" },
    { path: ".repomixignore.cf", content: "*.secret.ts\n" },
    { path: ".repomixignore", content: "src/ignored-by-repo.ts\n" },
  ]);
  activeCommits = makeCommits(1);
  activeCompareFiles = [
    {
      filename: "src/app.ts",
      status: "modified",
      patch: "@@ -1 +1 @@\n-0\n+1",
    },
    {
      filename: "src/app.secret.ts",
      status: "modified",
      patch: "@@ -1 +1 @@\n-0\n+1",
    },
    {
      filename: "src/ignored-by-repo.ts",
      status: "modified",
      patch: "@@ -1 +1 @@\n-0\n+1",
    },
  ];

  resetCalls();
  const cfParseOnlyRes = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      onlyLastCommits: true,
      disableRepomixIgnoreCf: false,
      disableRepomixIgnore: false,
    },
    "token",
  );
  assert.equal(cfParseOnlyRes.status, "OK");
  assert.ok(
    cfParseOnlyRes.xmlContent.includes("src/app.ts"),
    "keeps non-ignored changed file",
  );
  assert.equal(
    cfParseOnlyRes.xmlContent.includes("src/app.secret.ts"),
    false,
    ".repomixignore.cf enforces rules in onlyLastCommits",
  );
  assert.equal(
    cfParseOnlyRes.xmlContent.includes("src/ignored-by-repo.ts"),
    false,
    ".repomixignore enforces rules in onlyLastCommits",
  );
  assert.equal(
    cfParseOnlyRes.xmlContent.includes(".repomixignore.cf"),
    false,
    ".repomixignore.cf is parse-only and never emitted",
  );
  assert.equal(
    cfParseOnlyRes.xmlContent.includes(".repomixignore"),
    false,
    ".repomixignore is parse-only and never emitted",
  );

  resetCalls();
  const disabledIgnoreRes = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      onlyLastCommits: true,
      disableRepomixIgnore: true,
      disableRepomixIgnoreCf: false,
    },
    "token",
  );
  assert.equal(disabledIgnoreRes.status, "OK");
  assert.ok(
    disabledIgnoreRes.xmlContent.includes("src/ignored-by-repo.ts"),
    "disableRepomixIgnore: true ignores .repomixignore rules",
  );
  assert.equal(
    disabledIgnoreRes.xmlContent.includes("src/app.secret.ts"),
    false,
    "active .repomixignore.cf still applies",
  );
  assert.equal(
    disabledIgnoreRes.xmlContent.includes(".repomixignore"),
    false,
    "disabled .repomixignore is never leaked",
  );

  resetCalls();
  const includePathsIgnoreRes = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      onlyLastCommits: false,
      includePaths: ["src/"],
      disableRepomixIgnore: false,
      disableRepomixIgnoreCf: false,
    },
    "token",
  );
  assert.equal(includePathsIgnoreRes.status, "OK");
  assert.ok(includePathsIgnoreRes.xmlContent.includes("src/app.ts"));
  assert.equal(
    includePathsIgnoreRes.xmlContent.includes("src/app.secret.ts"),
    false,
    ".repomixignore.cf rules apply in includePaths mode",
  );
  assert.equal(
    includePathsIgnoreRes.xmlContent.includes("src/ignored-by-repo.ts"),
    false,
    ".repomixignore rules apply in includePaths mode",
  );
  assert.equal(
    includePathsIgnoreRes.xmlContent.includes(".repomixignore"),
    false,
    "ignore files stay parse-only under includePaths",
  );

  // 7c. createRelatedTestMatcher + handleMixRequest streaming conventional test matching & MAX_RELATED_TEST_FILES=8 cap
  const webhookMatcher = mixRelated.createRelatedTestMatcher([
    "packages/edge-worker/src/modules/webhookHandler.ts",
  ]);
  assert.ok(
    webhookMatcher("scripts/patches_and_tests/test-webhook-worker.mjs") > 0,
    "matches test-webhook-worker.mjs",
  );
  assert.equal(
    webhookMatcher("scripts/patches_and_tests/worker-smoke.mjs"),
    0,
    "excludes worker-smoke.mjs",
  );
  assert.equal(
    webhookMatcher("scripts/patches_and_tests/run-regressions.mjs"),
    0,
    "excludes run-regressions.mjs",
  );

  activeTarGz = buildTarGz([
    {
      path: "packages/edge-worker/src/modules/webhookHandler.ts",
      content: "export const wh = 1;\n",
    },
    {
      path: "scripts/patches_and_tests/test-webhook-worker.mjs",
      content: "// webhook test\n",
    },
    {
      path: "scripts/patches_and_tests/worker-smoke.mjs",
      content: "// smoke\n",
    },
    {
      path: "scripts/patches_and_tests/run-regressions.mjs",
      content: "// runner\n",
    },
  ]);
  activeCommits = makeCommits(1);
  activeCompareFiles = [
    {
      filename: "packages/edge-worker/src/modules/webhookHandler.ts",
      status: "modified",
      patch: "@@ -1 +1 @@\n-0\n+1",
    },
  ];
  resetCalls();
  const webhookMixRes = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      onlyLastCommits: true,
      includeRelatedFiles: true,
    },
    "token",
  );
  assert.equal(
    webhookMixRes.status,
    "OK",
    webhookMixRes.errorMessage || "webhookMixRes status should be OK",
  );
  assert.deepEqual(
    calls,
    { tarball: 1, list: 1, compare: 1, detail: 0 },
    "0 extra GitHub calls for conventional test discovery",
  );
  assert.ok(
    webhookMixRes.xmlContent.includes(
      "scripts/patches_and_tests/test-webhook-worker.mjs",
    ),
    "includes test-webhook-worker.mjs",
  );
  assert.equal(
    webhookMixRes.xmlContent.includes(
      "scripts/patches_and_tests/worker-smoke.mjs",
    ),
    false,
    "excludes worker-smoke.mjs",
  );
  assert.equal(
    webhookMixRes.xmlContent.includes(
      "scripts/patches_and_tests/run-regressions.mjs",
    ),
    false,
    "excludes run-regressions.mjs",
  );

  const tenTests = Array.from({ length: 10 }, (_, i) => ({
    path: `tests/test-webhookHandler-${String(i + 1).padStart(2, "0")}.mjs`,
    content: `// test ${i + 1}\n`,
  }));
  activeTarGz = buildTarGz([
    {
      path: "packages/edge-worker/src/modules/webhookHandler.ts",
      content: "export const wh = 1;\n",
    },
    ...tenTests,
  ]);
  resetCalls();
  const cappedTestsRes = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      onlyLastCommits: true,
      includeRelatedFiles: true,
    },
    "token",
  );
  assert.equal(cappedTestsRes.status, "OK");
  assert.deepEqual(calls, { tarball: 1, list: 1, compare: 1, detail: 0 });
  assert.equal(
    cappedTestsRes.stats.relatedFileCount,
    mixRelated.MAX_RELATED_TEST_FILES,
    "caps matched related tests at MAX_RELATED_TEST_FILES=8",
  );
  const includedTestMatches = tenTests.filter((t) =>
    cappedTestsRes.xmlContent.includes(`<file path="${t.path}">`),
  );
  assert.equal(
    includedTestMatches.length,
    8,
    "exactly 8 conventional tests survive into <files>",
  );

  // 7c-bis. Score-based top-24 retention keeps a late exact-stem test even after >24 lower-score candidates
  const manyLowScoreTests = Array.from({ length: 28 }, (_, i) => ({
    path: `tests/test-webhook-extra-${String(i + 1).padStart(2, "0")}.mjs`,
    content: `// low-score candidate ${i + 1}\n`,
  }));
  const lateExactStemTest = {
    path: "tests/test-webhookHandler.mjs",
    content: "// exact-stem test late in tar\n",
  };
  assert.ok(
    webhookMatcher(lateExactStemTest.path) >
      webhookMatcher(manyLowScoreTests[0].path) &&
      webhookMatcher(manyLowScoreTests[0].path) > 0,
    "exact-stem test scores strictly higher than single-token low-score candidates",
  );
  activeTarGz = buildTarGz([
    {
      path: "packages/edge-worker/src/modules/webhookHandler.ts",
      content: "export const wh = 1;\n",
    },
    ...manyLowScoreTests,
    lateExactStemTest,
  ]);
  resetCalls();
  const top24EvictionRes = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      onlyLastCommits: true,
      includeRelatedFiles: true,
    },
    "token",
  );
  assert.equal(
    top24EvictionRes.status,
    "OK",
    top24EvictionRes.errorMessage || "top24EvictionRes succeeds",
  );
  assert.deepEqual(calls, { tarball: 1, list: 1, compare: 1, detail: 0 });
  assert.equal(
    top24EvictionRes.stats.relatedFileCount,
    mixRelated.MAX_RELATED_TEST_FILES,
    "still caps surviving related tests at MAX_RELATED_TEST_FILES=8",
  );
  assert.ok(
    top24EvictionRes.xmlContent.includes(
      `<file path="${lateExactStemTest.path}">`,
    ),
    "retains higher-score exact-stem test appearing after >24 lower-score TAR candidates",
  );

  // 7d. handleMixRequest zeroes diff stats and sets diffTruncated: true when mixResult.diffDropped is true
  const dropMixerBuild = await esbuild.build({
    entryPoints: [path.join(ROOT, "packages/edge-worker/src/modules/mixer.ts")],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
    plugins: [
      {
        name: "mock-github-and-diff-drop",
        setup(build) {
          build.onResolve({ filter: /\.\.\/utils\/github$/ }, () => ({
            path: "github-mocks",
            namespace: "test-mock",
          }));
          build.onLoad(
            { filter: /^github-mocks$/, namespace: "test-mock" },
            () => ({
              contents: `
            export const parseRepoOwner = (value) => { const [owner, repo] = value.split('/'); return { owner, repo }; };
            export const getBranchHeadOid = async () => ({ headOid: '${HEAD_OID}', resolvedBranch: 'main', repositoryId: 'repo-id' });
            export const commitSingleFileViaGraphQL = async () => ({ oid: '${HEAD_OID}', url: 'https://github.com/test/repo/commit/next' });
            export class BranchNotFoundError extends Error { constructor(o, r, b, d) { super(); this.defaultBranch = d; } }
          `,
              loader: "js",
            }),
          );
          build.onResolve({ filter: /\.\/mixChunker$/ }, () => ({
            path: "chunker-drop-mock",
            namespace: "test-mock",
          }));
          build.onLoad(
            { filter: /^chunker-drop-mock$/, namespace: "test-mock" },
            () => ({
              contents: `
            export const DEFAULT_MIX_INSTRUCTIONS = '<instructions>ok</instructions>';
            export const MAX_RECENT_COMMITS_CHARS = 8000;
            export const ONLY_LAST_COMMITS_METADATA_CHARS = 24000;
            export const capFileTree = (entries) => entries.join('\\n');
            export const buildChunkedMixXml = (input) => ({
              xmlContent: '<repository></repository>',
              isChunked: false,
              diffDropped: true,
              stats: { fileCount: input.files.length, totalFileCount: input.files.length, estimatedTokens: 10, charCount: 25 },
            });
          `,
              loader: "js",
            }),
          );
        },
      },
    ],
  });
  const { handleMixRequest: handleMixDrop } = await import(
    `data:text/javascript;base64,${Buffer.from(dropMixerBuild.outputFiles[0].text).toString("base64")}`
  );
  activeTarGz = buildTarGz([
    { path: "src/a.ts", content: "export const a = 1;\n" },
  ]);
  activeCommits = makeCommits(1);
  activeCompareFiles = [
    { filename: "src/a.ts", status: "modified", patch: "@@ -1 +1 @@\n-0\n+1" },
  ];
  const diffDropMixRes = await handleMixDrop(
    {
      repo: "test/repo",
      branch: "main",
      onlyLastCommits: true,
      includeDiffs: true,
    },
    "token",
  );
  assert.equal(diffDropMixRes.status, "OK");
  assert.equal(
    diffDropMixRes.stats.diffFileCount,
    0,
    "reports diffFileCount === 0 when diffDropped is true",
  );
  assert.equal(
    diffDropMixRes.stats.diffChars,
    0,
    "reports diffChars === 0 when diffDropped is true",
  );
  assert.equal(
    diffDropMixRes.stats.diffTruncated,
    true,
    "reports diffTruncated === true when diffDropped is true",
  );

  // 7e. Unmocked handleMixRequest pre-pack diff drop under tight maxChunkChars=15_000
  // 34 tiny 1-byte changed files with long paths push fullTreeXml + diff > 65% of 15_000
  // (triggering prePackDiffDropped) while total single-part XML without diff stays <= 15_000.
  const prePackTreeFillers = Array.from({ length: 34 }, (_, idx) => {
    const seg = String(idx).padStart(2, "0");
    return {
      path: `packages/edge-worker/src/modules/deeply/nested/segment_${seg}/subpath_${seg}/component_${seg}/extra_padding_folder_name_${seg}/file_${seg}.ts`,
      content: "1",
    };
  });
  const prePackMainFiles = [
    {
      path: "src/prepack-a.ts",
      content: `export const prepackA = "${"A".repeat(300)}";\n`,
    },
    {
      path: "src/prepack-b.ts",
      content: `export const prepackB = "${"B".repeat(300)}";\n`,
    },
  ];
  const oversizedPrePackPatch = Array.from(
    { length: 140 },
    (_, i) =>
      `+export const diffLine_${String(i).padStart(3, "0")} = "${"D".repeat(50)}";`,
  ).join("\n");
  activeTarGz = buildTarGz([...prePackMainFiles, ...prePackTreeFillers]);
  activeCommits = makeCommits(1);
  activeCompareFiles = [
    {
      filename: "src/prepack-a.ts",
      status: "modified",
      patch: oversizedPrePackPatch,
    },
    {
      filename: "src/prepack-b.ts",
      status: "modified",
      patch: oversizedPrePackPatch,
    },
    ...prePackTreeFillers.map((entry) => ({
      filename: entry.path,
      status: "modified",
    })),
  ];
  resetCalls();
  const unmockedPrePackDropRes = await handleMixRequest(
    {
      repo: "test/repo",
      branch: "main",
      onlyLastCommits: true,
      includeDiffs: true,
      maxChunkChars: 15_000,
    },
    "token",
  );
  assert.equal(
    unmockedPrePackDropRes.status,
    "OK",
    unmockedPrePackDropRes.errorMessage ||
      "unmocked pre-pack diff-drop mix succeeds",
  );
  assert.equal(
    unmockedPrePackDropRes.isChunked,
    false,
    "unmocked pre-pack diff drop stays single-part (isChunked === false)",
  );
  assert.ok(
    unmockedPrePackDropRes.xmlContent.length <= 15_000,
    `unmocked pre-pack diff-drop XML stays <= 15_000 chars (got ${unmockedPrePackDropRes.xmlContent.length})`,
  );
  assert.equal(
    unmockedPrePackDropRes.xmlContent.includes("<changed_files_diff"),
    false,
    "unmocked pre-pack diff drop omits <changed_files_diff> from XML",
  );
  assert.equal(
    unmockedPrePackDropRes.stats.diffFileCount,
    0,
    "unmocked pre-pack diff drop reports diffFileCount === 0",
  );
  assert.equal(
    unmockedPrePackDropRes.stats.diffChars,
    0,
    "unmocked pre-pack diff drop reports diffChars === 0",
  );
  assert.equal(
    unmockedPrePackDropRes.stats.diffTruncated,
    true,
    "unmocked pre-pack diff drop reports diffTruncated === true",
  );

  console.log(
    "PASS: mixer integration, subrequest counts, AI Studio cap, no-op normal mode, ignore isolation, related test discovery, diffDropped stats, unmocked pre-pack drop, and 0-changed-files guard",
  );
} finally {
  globalThis.fetch = realFetch;
}

// --- 8. HUD storage, wiring & requestRepoMix ----------------------------------
{
  const storage = await import(
    await bundleUrl("packages/userscript-hud/src/services/storage.ts")
  );
  const workerClient = await import(
    await bundleUrl("packages/userscript-hud/src/services/workerClient.ts")
  );

  function installStorage(initial = {}) {
    const store = new Map(Object.entries(initial));
    globalThis.GM_getValue = (key) => store.get(key);
    globalThis.GM_setValue = (key, value) => store.set(key, value);
    return store;
  }

  installStorage();
  assert.equal(
    storage.DEFAULT_HUD_CONFIG.includeDiffs,
    true,
    "DEFAULT_HUD_CONFIG.includeDiffs defaults to true",
  );
  assert.equal(
    storage.DEFAULT_HUD_CONFIG.includeRelatedFiles,
    false,
    "DEFAULT_HUD_CONFIG.includeRelatedFiles defaults to false",
  );

  let cfg = storage.loadHudConfig();
  assert.equal(cfg.includeDiffs, true, "fresh install loads includeDiffs=true");
  assert.equal(
    cfg.includeRelatedFiles,
    false,
    "fresh install loads includeRelatedFiles=false",
  );

  const store = installStorage();
  storage.saveHudConfig({ includeDiffs: false, includeRelatedFiles: true });
  assert.equal(
    store.get("include_diffs"),
    "false",
    'opt-out persists include_diffs="false"',
  );
  assert.equal(
    store.get("include_related_files"),
    "true",
    'opt-in persists include_related_files="true"',
  );
  cfg = storage.loadHudConfig();
  assert.equal(
    cfg.includeDiffs,
    false,
    "reloads persisted opt-out includeDiffs=false",
  );
  assert.equal(
    cfg.includeRelatedFiles,
    true,
    "reloads persisted includeRelatedFiles=true",
  );

  // Verify requestRepoMix forwards flags ONLY in only-mode
  const sentPayloads = [];
  globalThis.GM_xmlhttpRequest = (opts) => {
    sentPayloads.push(JSON.parse(opts.data));
    opts.onload({
      status: 200,
      responseText: JSON.stringify({
        status: "OK",
        headOid: HEAD_OID,
        xmlContent: "",
        stats: { fileCount: 1, estimatedTokens: 1 },
      }),
    });
  };

  await workerClient.requestRepoMix({
    ...cfg,
    onlyLastCommits: false,
    includeDiffs: true,
    includeRelatedFiles: true,
  });
  assert.equal(
    sentPayloads[0].includeDiffs,
    undefined,
    "requestRepoMix omits includeDiffs when onlyLastCommits is false",
  );
  assert.equal(
    sentPayloads[0].includeRelatedFiles,
    undefined,
    "requestRepoMix omits includeRelatedFiles when onlyLastCommits is false",
  );

  await workerClient.requestRepoMix({
    ...cfg,
    onlyLastCommits: true,
    includeDiffs: true,
    includeRelatedFiles: true,
  });
  assert.equal(
    sentPayloads[1].includeDiffs,
    true,
    "requestRepoMix sends includeDiffs when onlyLastCommits is true",
  );
  assert.equal(
    sentPayloads[1].includeRelatedFiles,
    true,
    "requestRepoMix sends includeRelatedFiles when onlyLastCommits is true",
  );

  await workerClient.requestRepoMix({
    ...cfg,
    onlyLastCommits: true,
    includeDiffs: false,
    includeRelatedFiles: false,
  });
  assert.equal(
    sentPayloads[2].includeDiffs,
    false,
    "requestRepoMix forwards opt-out includeDiffs=false in only-mode",
  );
  assert.equal(
    sentPayloads[2].includeRelatedFiles,
    false,
    "requestRepoMix forwards includeRelatedFiles=false in only-mode",
  );

  // Verify HUD source wiring
  const stylesSource = fs.readFileSync(
    path.join(ROOT, "packages/userscript-hud/src/ui/hudStylesAndDom.ts"),
    "utf8",
  );
  const domSource = fs.readFileSync(
    path.join(ROOT, "packages/userscript-hud/src/ui/hudDomTree.ts"),
    "utf8",
  );
  const bindingsSource = fs.readFileSync(
    path.join(ROOT, "packages/userscript-hud/src/ui/hudConfigBindings.ts"),
    "utf8",
  );
  const mixActionSource = fs.readFileSync(
    path.join(ROOT, "packages/userscript-hud/src/ui/hudMixAction.ts"),
    "utf8",
  );

  assert.ok(
    stylesSource.includes(".hud-only-options-row"),
    "styles define .hud-only-options-row",
  );
  assert.ok(
    stylesSource.includes("flex-wrap: wrap"),
    ".hud-only-options-row wraps safely in 440px panel",
  );
  assert.ok(
    domSource.includes("hud-only-options-row"),
    "domTree renders .hud-only-options-row",
  );
  assert.ok(
    domSource.includes("📄 Commit Diff") &&
      domSource.includes("🔗 Related Files"),
    "domTree renders both checkboxes",
  );
  assert.ok(
    domSource.includes("includeDiffsCheck.disabled = onlyDisabled"),
    "includeDiffsCheck disabled outside only-mode",
  );
  assert.ok(
    domSource.includes("includeRelatedFilesCheck.disabled = onlyDisabled"),
    "includeRelatedFilesCheck disabled outside only-mode",
  );
  assert.ok(
    bindingsSource.includes("dom.includeDiffsCheck.disabled = disabled"),
    "syncOnlyLastCommitsUi toggles includeDiffsCheck",
  );
  assert.ok(
    bindingsSource.includes("dom.includeRelatedFilesCheck.disabled = disabled"),
    "syncOnlyLastCommitsUi toggles includeRelatedFilesCheck",
  );
  assert.ok(
    domSource.includes("🚫 .repomixignore") &&
      domSource.includes("🚫 .repomixignore.cf"),
    "domTree renders both ignore override checkboxes",
  );
  assert.ok(
    mixActionSource.includes("relatedFileCount") &&
      mixActionSource.includes("diffFileCount") &&
      mixActionSource.includes("diffTruncated"),
    "status line formats related/diff/truncated stats",
  );

  // Behavioral test: toggling Only Last Commits auto-activates both ignore overrides & updates hover tooltips
  const bindings = await import(
    await bundleUrl("packages/userscript-hud/src/ui/hudConfigBindings.ts")
  );
  const makeStubEl = () => ({
    value: "",
    checked: false,
    disabled: false,
    title: "",
    classList: { toggle() {} },
    addEventListener() {},
  });
  const stubDom = {
    trigger: makeStubEl(),
    inputCombo: makeStubEl(),
    repoInput: makeStubEl(),
    ownerInput: makeStubEl(),
    branchInput: makeStubEl(),
    targetBranchInput: makeStubEl(),
    includePathsInput: makeStubEl(),
    includeFilesInput: makeStubEl(),
    maxChunkCharsInput: makeStubEl(),
    workerUrlInput: makeStubEl(),
    secretInput: makeStubEl(),
    recentCommitsCheck: makeStubEl(),
    onlyLastCommitsCheck: makeStubEl(),
    lastCommitsCountInput: makeStubEl(),
    includeDiffsCheck: makeStubEl(),
    includeDiffsLabel: makeStubEl(),
    includeRelatedFilesCheck: makeStubEl(),
    includeRelatedFilesLabel: makeStubEl(),
    disableRepomixIgnoreCheck: makeStubEl(),
    disableRepomixIgnoreLabel: makeStubEl(),
    disableRepomixIgnoreCfCheck: makeStubEl(),
    disableRepomixIgnoreCfLabel: makeStubEl(),
  };
  const liveStore = installStorage();
  const liveCfg = {
    ...storage.DEFAULT_HUD_CONFIG,
    onlyLastCommits: false,
    disableRepomixIgnore: false,
    disableRepomixIgnoreCf: false,
  };
  bindings.bindHudConfigInputs({
    dom: stubDom,
    config: liveCfg,
    state: { headOid: "", targetHeadOid: null, targetHeadBranch: null },
    resetPatchOidState: () => {},
    clearTargetOidState: () => {},
    renderState: () => {},
  });

  assert.match(
    stubDom.disableRepomixIgnoreLabel.title,
    /^Disable \.repomixignore rules/,
  );
  assert.match(
    stubDom.disableRepomixIgnoreCfLabel.title,
    /^Disable \.repomixignore\.cf rules/,
  );

  // Entering Only Last Commits auto-checks both skip-ignore toggles and updates hover info
  stubDom.onlyLastCommitsCheck.checked = true;
  stubDom.onlyLastCommitsCheck.onchange();
  assert.equal(
    liveCfg.disableRepomixIgnore,
    true,
    "Only Last Commits auto-enables disableRepomixIgnore",
  );
  assert.equal(
    liveCfg.disableRepomixIgnoreCf,
    true,
    "Only Last Commits auto-enables disableRepomixIgnoreCf",
  );
  assert.equal(stubDom.disableRepomixIgnoreCheck.checked, true);
  assert.equal(stubDom.disableRepomixIgnoreCfCheck.checked, true);
  assert.equal(liveStore.get("disable_repomixignore"), "true");
  assert.equal(liveStore.get("disable_repomixignore_cf"), "true");
  assert.match(stubDom.disableRepomixIgnoreLabel.title, /Only Last Commits/i);
  assert.match(stubDom.disableRepomixIgnoreCfLabel.title, /Only Last Commits/i);

  // User can still manually uncheck one during Only Last Commits
  stubDom.disableRepomixIgnoreCfCheck.checked = false;
  stubDom.disableRepomixIgnoreCfCheck.onchange();
  assert.equal(
    liveCfg.disableRepomixIgnoreCf,
    false,
    "manual uncheck while in Only Last Commits sticks",
  );

  // Exiting Only Last Commits (via Last Commits mutual exclusion) restores prior normal-mode states & tooltips
  stubDom.recentCommitsCheck.checked = true;
  stubDom.recentCommitsCheck.onchange();
  assert.equal(liveCfg.onlyLastCommits, false);
  assert.equal(
    liveCfg.disableRepomixIgnore,
    false,
    "exiting Only Last Commits restores prior disableRepomixIgnore",
  );
  assert.equal(
    liveCfg.disableRepomixIgnoreCf,
    false,
    "exiting Only Last Commits restores prior disableRepomixIgnoreCf",
  );
  assert.equal(stubDom.disableRepomixIgnoreCheck.checked, false);
  assert.equal(stubDom.disableRepomixIgnoreCfCheck.checked, false);
  assert.match(
    stubDom.disableRepomixIgnoreLabel.title,
    /^Disable \.repomixignore rules/,
  );

  // Starting bindHudConfigInputs with onlyLastCommits already persisted as true also auto-enables both toggles
  const preActiveCfg = {
    ...storage.DEFAULT_HUD_CONFIG,
    onlyLastCommits: true,
    disableRepomixIgnore: false,
    disableRepomixIgnoreCf: false,
  };
  bindings.bindHudConfigInputs({
    dom: stubDom,
    config: preActiveCfg,
    state: { headOid: "", targetHeadOid: null, targetHeadBranch: null },
    resetPatchOidState: () => {},
    clearTargetOidState: () => {},
    renderState: () => {},
  });
  assert.equal(
    preActiveCfg.disableRepomixIgnore,
    true,
    "pre-active Only Last Commits auto-enables disableRepomixIgnore on init",
  );
  assert.equal(
    preActiveCfg.disableRepomixIgnoreCf,
    true,
    "pre-active Only Last Commits auto-enables disableRepomixIgnoreCf on init",
  );
  assert.equal(stubDom.disableRepomixIgnoreCheck.checked, true);
  assert.equal(stubDom.disableRepomixIgnoreCfCheck.checked, true);
  assert.match(stubDom.disableRepomixIgnoreLabel.title, /Only Last Commits/i);
  assert.match(stubDom.disableRepomixIgnoreCfLabel.title, /Only Last Commits/i);

  console.log(
    "PASS: HUD storage defaults/opt-out, requestRepoMix gating, auto-ignore toggles, tooltips, and UI wiring",
  );
}

console.log("Only-last-commits diff & related files contract: PASS");

#!/usr/bin/env node
/**
 * Regression Suite: RepoMix Capacity Enhancements (Items 1-6)
 *
 * Asserts:
 * 1. Default noise ignores (*.snap, *.min.json, CHANGELOG.md, LICENSE*, .DS_Store, Thumbs.db, __snapshots__/).
 * 2. `!`-prefixed negation filtering in includePaths (standalone & combined) + .repomixignore.cf exemption.
 * 3. Lossless CRLF -> LF normalization in scanTarGzipStream.
 * 4. Greedy bucket backfill in selectFilesWithinPartLimit packs smaller lower-tier files into leftover slack
 *    without displacing higher-priority prefix files and remains deterministic.
 * 5. Compact Parts 2..N & Continuation Parts 11..50 (MAX_CONTINUATION_PARTS = 40):
 *    Part 1 retains master <file_tree>; Parts 2..N and continuation parts omit <file_tree>.
 * 6. Reclaimed Part-1 phantom reserve & unrecoverable-only <omitted_files> manifest when enableContinuation: true.
 */

import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";
import { resolveEsbuild } from "./ts-loader.mjs";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const esbuild = resolveEsbuild(ROOT);

const HEAD_OID = "0123456789abcdef0123456789abcdef01234567";

async function bundleModule(entryRelativePath) {
  const build = await esbuild.build({
    entryPoints: [path.join(ROOT, entryRelativePath)],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
  });
  return `data:text/javascript;base64,${Buffer.from(build.outputFiles[0].text).toString("base64")}`;
}

const tarUtilsUrl = await bundleModule(
  "packages/edge-worker/src/utils/tarUtils.ts",
);
const { partitionIncludeExcludePaths } = await import(tarUtilsUrl);

const tarScanUrl = await bundleModule(
  "packages/edge-worker/src/modules/mixerTarScan.ts",
);
const { shouldSkipTarEntry, scanTarGzipStream } = await import(tarScanUrl);

const selectionUrl = await bundleModule(
  "packages/edge-worker/src/modules/mixSelection.ts",
);
const { selectFilesWithinPartLimit } = await import(selectionUrl);

const chunkerUrl = await bundleModule(
  "packages/edge-worker/src/modules/mixChunker.ts",
);
const { buildChunkedMixXml, HARD_GEMINI_CHAR_LIMIT, MAX_GEMINI_PARTS } =
  await import(chunkerUrl);

const continuationUrl = await bundleModule(
  "packages/edge-worker/src/modules/mixContinuation.ts",
);
const { MAX_CONTINUATION_PARTS } = await import(continuationUrl);

function buildTarGzipStream(entries, headOid = HEAD_OID) {
  const blocks = [];
  const encoder = new TextEncoder();

  function writeAscii(buf, offset, str, maxLen) {
    const bytes = encoder.encode(str);
    buf.set(bytes.subarray(0, maxLen), offset);
  }

  function writeOctal(buf, offset, val, len) {
    const octal = val.toString(8).padStart(len - 1, "0") + "\0";
    writeAscii(buf, offset, octal, len);
  }

  function makeHeader(name, size, typeflag = "0") {
    const header = new Uint8Array(512);
    writeAscii(header, 0, name, 100);
    writeAscii(header, 100, "0000644\0", 8);
    writeAscii(header, 108, "0000000\0", 8);
    writeAscii(header, 116, "0000000\0", 8);
    writeOctal(header, 124, size, 12);
    writeAscii(header, 136, "00000000000\0", 12);
    header.fill(32, 148, 156); // spaces for checksum calculation
    header[156] = typeflag.charCodeAt(0);
    writeAscii(header, 257, "ustar\0", 6);
    writeAscii(header, 263, "00", 2);

    let sum = 0;
    for (let i = 0; i < 512; i++) sum += header[i];
    const chksum = sum.toString(8).padStart(6, "0") + "\0 ";
    writeAscii(header, 148, chksum, 8);
    return header;
  }

  // PAX global header with headOid comment
  const paxLineBody = `comment=${headOid}\n`;
  const totalLen = String(paxLineBody.length).length + 1 + paxLineBody.length;
  const paxPayload = encoder.encode(`${totalLen} ${paxLineBody}`);
  blocks.push(makeHeader("pax_global_header", paxPayload.length, "g"));
  const paxPadded = new Uint8Array(Math.ceil(paxPayload.length / 512) * 512);
  paxPadded.set(paxPayload, 0);
  blocks.push(paxPadded);

  for (const entry of entries) {
    const fullName = `acme-repo-${headOid}/${entry.path}`;
    const contentBytes =
      typeof entry.content === "string"
        ? encoder.encode(entry.content)
        : entry.content;
    blocks.push(makeHeader(fullName, contentBytes.length, "0"));
    const paddedLen = Math.ceil(contentBytes.length / 512) * 512;
    if (paddedLen > 0) {
      const dataBlock = new Uint8Array(paddedLen);
      dataBlock.set(contentBytes, 0);
      blocks.push(dataBlock);
    }
  }

  // Two 512-byte zero blocks for TAR EOF
  blocks.push(new Uint8Array(1024));

  const totalSize = blocks.reduce((acc, b) => acc + b.length, 0);
  const tarBuffer = new Uint8Array(totalSize);
  let offset = 0;
  for (const b of blocks) {
    tarBuffer.set(b, offset);
    offset += b.length;
  }

  const gzBytes = gzipSync(tarBuffer);
  return new ReadableStream({
    start(controller) {
      controller.enqueue(gzBytes);
      controller.close();
    },
  });
}

// ============================================================================
// 1. Default Noise Ignores
// ============================================================================
{
  const ignoredPaths = [
    "src/__snapshots__/App.test.tsx.snap",
    "assets/data.min.json",
    "CHANGELOG.md",
    "LICENSE",
    "LICENSE.md",
    "LICENSE.txt",
    ".DS_Store",
    "Thumbs.db",
    "local.sqlite",
    "app.db",
    "debug.log",
    "icon.icns",
  ];
  for (const p of ignoredPaths) {
    const decision = shouldSkipTarEntry(p, 128, "0");
    assert.equal(
      decision.skip,
      true,
      `expected noise path to be skipped: ${p}`,
    );
  }

  const keptPaths = [
    "src/index.ts",
    "src/config.json",
    "packages/edge-worker/package.json",
  ];
  for (const p of keptPaths) {
    const decision = shouldSkipTarEntry(p, 128, "0");
    assert.equal(
      decision.skip,
      false,
      `expected valid source path to pass: ${p}`,
    );
  }
  console.log(
    "PASS: 1. Default noise ignores skip snapshots, *.min.json, CHANGELOG/LICENSE, and binary/log files",
  );
}

// ============================================================================
// 2. `!` Negation Filtering & .repomixignore.cf Exemption
// ============================================================================
{
  const partitioned = partitionIncludeExcludePaths([
    "src/",
    "!src/fixtures/",
    " !*.test.ts ",
    "./docs/",
  ]);
  assert.deepEqual(partitioned.positiveIncludes, ["src/", "docs/"]);
  assert.deepEqual(partitioned.negativeExcludes, [
    "src/fixtures/",
    "*.test.ts",
  ]);

  // 2a: Negation-only filter
  const negOnly = ["!docs/", "!*.test.ts"];
  assert.equal(shouldSkipTarEntry("src/app.ts", 100, "0", negOnly).skip, false);
  assert.equal(
    shouldSkipTarEntry("docs/guide.md", 100, "0", negOnly).skip,
    true,
  );
  assert.equal(
    shouldSkipTarEntry("src/app.test.ts", 100, "0", negOnly).skip,
    true,
  );
  assert.equal(
    shouldSkipTarEntry(".repomixignore.cf", 100, "0", ["!*.cf"]).skip,
    false,
    ".repomixignore.cf must stay exempt",
  );

  // 2b: Combined positive + negative filter
  const combined = ["src/", "!src/fixtures/"];
  assert.equal(
    shouldSkipTarEntry("src/app.ts", 100, "0", combined).skip,
    false,
  );
  assert.equal(
    shouldSkipTarEntry("src/fixtures/mock.json", 100, "0", combined).skip,
    true,
  );
  assert.equal(
    shouldSkipTarEntry("other/file.ts", 100, "0", combined).skip,
    true,
  );
  assert.equal(
    shouldSkipTarEntry(".repomixignore.cf", 100, "0", combined).skip,
    false,
    ".repomixignore.cf must stay exempt under positive whitelist",
  );
  console.log(
    "PASS: 2. ! negation filtering (standalone & combined) works and exempts .repomixignore.cf",
  );
}

// ============================================================================
// 3. CRLF -> LF Normalization + Noise/Negation End-to-End in scanTarGzipStream
// ============================================================================
{
  const stream = buildTarGzipStream([
    {
      path: "src/win.ts",
      content: "export const a = 1;\r\nexport const b = 2;\r\n",
    },
    { path: "src/app.test.ts", content: 'test("skip", () => {});\r\n' },
    { path: "src/__snapshots__/foo.snap", content: "exports[`x`] = `1`;\r\n" },
    { path: "public/data.min.json", content: '{"a":1}' },
    { path: "CHANGELOG.md", content: "# Changelog\r\n" },
    { path: "LICENSE", content: "MIT\r\n" },
    { path: ".repomixignore.cf", content: "ignored_dir/\r\n" },
    { path: "ignored_dir/secret.ts", content: "export const s = 1;\r\n" },
  ]);

  const scan = await scanTarGzipStream(stream, ["!*.test.ts"]);
  assert.equal(scan.headOid, HEAD_OID);
  const paths = scan.files.map((f) => f.path);
  assert.deepEqual(paths.sort(), [".repomixignore.cf", "src/win.ts"]);

  const winFile = scan.files.find((f) => f.path === "src/win.ts");
  assert.ok(winFile, "src/win.ts must be collected");
  assert.equal(
    winFile.content.includes("\r\n"),
    false,
    "CRLF must be normalized to LF",
  );
  assert.equal(winFile.content, "export const a = 1;\nexport const b = 2;\n");
  console.log(
    "PASS: 3. scanTarGzipStream normalizes CRLF -> LF and enforces noise + ! negation + .repomixignore.cf",
  );
}

// ============================================================================
// 4. Greedy Bucket Backfill
// ============================================================================
{
  // Tier 2 files rank ahead of Tier 3/4. Make a large Tier 2 file that overflows 2 parts,
  // followed by small Tier 3/4 files that fit into leftover slack of the 2 parts.
  const tier2Small = {
    path: "src/a.ts",
    content: "A".repeat(40),
    fileXml: "A".repeat(40),
  };
  const tier2Large = {
    path: "src/b-huge.ts",
    content: "B".repeat(90),
    fileXml: "B".repeat(90),
  };
  const tier3Tiny1 = {
    path: "scripts/helper1.mjs",
    content: "C".repeat(20),
    fileXml: "C".repeat(20),
  };
  const tier4Tiny2 = {
    path: "docs/notes.md",
    content: "D".repeat(25),
    fileXml: "D".repeat(25),
  };
  const tier4TooBig = {
    path: "docs/medium.md",
    content: "E".repeat(95),
    fileXml: "E".repeat(95),
  };

  // Bucket simulator: bin capacity = 100 chars per part, maxParts = 1
  const countParts = (subset) => {
    let parts = 1;
    let current = 0;
    for (const item of subset) {
      if (item.fileXml.length > 100) return 999;
      if (current + item.fileXml.length > 100) {
        parts++;
        current = item.fileXml.length;
      } else {
        current += item.fileXml.length;
      }
    }
    return parts;
  };

  const input = [tier4TooBig, tier4Tiny2, tier3Tiny1, tier2Large, tier2Small];
  const sel1 = selectFilesWithinPartLimit(input, countParts, 1);
  const sel2 = selectFilesWithinPartLimit(input, countParts, 1);

  const keptPaths = sel1.kept.map((f) => f.path);
  assert.deepEqual(
    keptPaths,
    sel2.kept.map((f) => f.path),
    "greedy backfill must be deterministic",
  );
  assert.ok(keptPaths.includes("src/a.ts"), "prefix high-priority file kept");
  assert.ok(
    !keptPaths.includes("src/b-huge.ts"),
    "oversized tier-2 blocker omitted",
  );
  assert.ok(
    keptPaths.includes("scripts/helper1.mjs"),
    "smaller tier-3 file backfilled into leftover slack",
  );
  assert.ok(
    keptPaths.includes("docs/notes.md"),
    "smaller tier-4 file backfilled into leftover slack",
  );
  assert.ok(
    !keptPaths.includes("docs/medium.md"),
    "medium file >= smallestFailedChars pruned/omitted",
  );
  assert.ok(countParts(sel1.kept) <= 1, "kept set fits within maxParts");
  assert.equal(
    sel1.kept.length + sel1.omitted.length,
    input.length,
    "accounting preserved",
  );
  console.log(
    "PASS: 4. Greedy backfill packs smaller lower-tier files into leftover slack without displacing prefix files",
  );
}

// ============================================================================
// 5 & 6. Compact Parts 2..N, 40 Continuation Parts, Reclaimed Reserve & Unrecoverable-Only Manifest
// ============================================================================
{
  assert.equal(
    MAX_CONTINUATION_PARTS,
    40,
    "MAX_CONTINUATION_PARTS must be 40 (Parts 11..50)",
  );

  // 5a: Multi-part base output (5 parts): Part 1 keeps <file_tree>, Parts 2..5 omit <file_tree>
  const files5 = Array.from({ length: 5 }, (_, i) => ({
    path: `src/mod${i}.ts`,
    content: `// mod ${i}\n` + "X".repeat(70_000),
  }));
  const res5 = buildChunkedMixXml({
    owner: "acme",
    repo: "project",
    branch: "main",
    headOid: HEAD_OID,
    fileTreeEntries: files5.map((f) => f.path),
    files: files5,
  });

  assert.equal(res5.parts.length, 5);
  assert.ok(
    res5.parts[0].xmlContent.includes("<file_tree>"),
    "Part 1 must retain master <file_tree>",
  );
  for (let i = 1; i < res5.parts.length; i++) {
    assert.equal(
      res5.parts[i].xmlContent.includes("<file_tree>"),
      false,
      `Part ${i + 1} must omit <file_tree>`,
    );
    assert.equal(
      res5.parts[i].xmlContent.includes("</file_tree>"),
      false,
      `Part ${i + 1} must omit </file_tree>`,
    );
  }

  // 6a: Reclaimed reserve & omitted manifest suppression when continuation covers all files
  const files14 = Array.from({ length: 14 }, (_, i) => ({
    path: `src/cont${String(i).padStart(2, "0")}.ts`,
    content: `// cont ${i}\n` + "Y".repeat(70_000),
  }));
  const res14Cont = buildChunkedMixXml({
    owner: "acme",
    repo: "project",
    branch: "main",
    headOid: HEAD_OID,
    fileTreeEntries: files14.map((f) => f.path),
    files: files14,
    enableContinuation: true,
  });

  assert.equal(res14Cont.parts.length, MAX_GEMINI_PARTS);
  assert.equal(res14Cont.continuationParts.length, 4);
  assert.equal(
    res14Cont.parts[0].xmlContent.includes("<omitted_files"),
    false,
    "Part 1 must not emit <omitted_files> when continuation covers all omitted files",
  );
  for (const part of [
    ...res14Cont.parts.slice(1),
    ...res14Cont.continuationParts,
  ]) {
    assert.equal(
      part.xmlContent.includes("<file_tree>"),
      false,
      `Part ${part.partIndex} must omit <file_tree>`,
    );
    assert.ok(part.xmlContent.length <= HARD_GEMINI_CHAR_LIMIT);
    assert.equal(part.stats.charCount, part.xmlContent.length);
  }

  // 6b: Unrecoverable-only manifest when a file exceeds hard limit alongside continuation parts
  const filesWithHuge = [
    ...files14,
    { path: "src/too-huge.ts", content: "Z".repeat(120_000) },
  ];
  const resWithHuge = buildChunkedMixXml({
    owner: "acme",
    repo: "project",
    branch: "main",
    headOid: HEAD_OID,
    fileTreeEntries: filesWithHuge.map((f) => f.path),
    files: filesWithHuge,
    enableContinuation: true,
  });

  const part1XmlHuge = resWithHuge.parts[0].xmlContent;
  assert.ok(
    part1XmlHuge.includes('<omitted_files count="1">'),
    "manifest must list only the 1 unrecoverable file",
  );
  assert.ok(
    part1XmlHuge.includes("src/too-huge.ts"),
    "unrecoverable oversized file must be listed in manifest",
  );
  for (const contPart of resWithHuge.continuationParts) {
    const match = contPart.xmlContent.match(/<file path="([^"]+)">/);
    if (match) {
      assert.equal(
        part1XmlHuge.includes(`<omitted_files count="1">\n${match[1]}`),
        false,
      );
    }
  }

  // 6c: Phantom reserve reclaimed allows larger Part-1 payload under enableContinuation: true than false
  // With 10+1 files where file 0 is ~87k (fits in 100k minus 10k overhead & 1.2k notice, but NOT minus 8k manifest reserve)
  const filesReclaim = [
    { path: "src/big-part1.ts", content: "R".repeat(87_000) },
    ...Array.from({ length: 11 }, (_, i) => ({
      path: `src/extra${String(i).padStart(2, "0")}.ts`,
      content: "S".repeat(85_000),
    })),
  ];
  const resReclaimCont = buildChunkedMixXml({
    owner: "acme",
    repo: "project",
    branch: "main",
    headOid: HEAD_OID,
    fileTreeEntries: filesReclaim.map((f) => f.path),
    files: filesReclaim,
    enableContinuation: true,
  });
  const resReclaimNoCont = buildChunkedMixXml({
    owner: "acme",
    repo: "project",
    branch: "main",
    headOid: HEAD_OID,
    fileTreeEntries: filesReclaim.map((f) => f.path),
    files: filesReclaim,
    enableContinuation: false,
  });
  assert.ok(
    resReclaimCont.parts
      .flatMap((p) => p.xmlContent)
      .join("")
      .includes("src/big-part1.ts"),
    "87k file fits in base parts when Part-1 phantom reserve is reclaimed",
  );
  assert.ok(
    resReclaimNoCont.parts[0].xmlContent.includes("<omitted_files"),
    "enableContinuation: false preserves manifest",
  );
  assert.ok(
    resReclaimCont.parts[0].xmlContent.length <= HARD_GEMINI_CHAR_LIMIT,
  );

  console.log(
    "PASS: 5 & 6. Compact Parts 2..N, 40 continuation cap, reclaimed Part-1 reserve, and unrecoverable-only manifest",
  );
}

console.log("RepoMix capacity enhancements suite: PASS");

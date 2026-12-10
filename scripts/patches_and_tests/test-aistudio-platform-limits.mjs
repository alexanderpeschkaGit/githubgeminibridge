#!/usr/bin/env node
/**
 * Regression Suite: AI Studio Activation & Platform-Adaptive RepoMix Limits (Plan 18)
 *
 * Asserts:
 * 1. `clientPlatform: undefined` and `clientPlatform: 'gemini'` strictly enforce
 *    100_000 char hard limit, 10 primary parts, and 40 continuation parts.
 * 2. `clientPlatform: 'aistudio'` packs > 500k chars into a single part (verifying the
 *    legacy 500k byte/token cap bug is gone) up to 1_000_000 chars without splitting prematurely.
 * 3. `clientPlatform: 'aistudio'` scales up to 50 primary parts without truncation and
 *    pre-packs continuation parts starting at Part 51 (up to 100 continuation parts, Parts 51..150).
 * 4. `budgetLadder` on AI Studio escalates cleanly (950_000 -> 980_000 -> 1_000_000)
 *    and never tries 95_000.
 * 5. HUD platform detection & storage isolation: aistudio.google.com defaults maxChunkChars
 *    to 950_000 (using `aistudio_max_chunk_chars`) without overwriting Gemini's 85_000
 *    (`max_chunk_chars`), `requestRepoMix` sends `clientPlatform: 'aistudio'`, and
 *    `hudDomTree` / `hudRender` display AI Studio labels and 50-part continuation batches.
 */

import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveEsbuild } from "./ts-loader.mjs";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const esbuild = resolveEsbuild(ROOT);

const HEAD_OID = "abcdef0123456789abcdef0123456789abcdef01";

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

const platformLimitsUrl = await bundleModule("shared/platformLimits.ts");
const { PLATFORM_MIX_LIMITS, getPlatformMixLimits } = await import(
  platformLimitsUrl
);

const chunkerUrl = await bundleModule(
  "packages/edge-worker/src/modules/mixChunker.ts",
);
const {
  buildChunkedMixXml,
  DEFAULT_MAX_CHUNK_CHARS,
  HARD_GEMINI_CHAR_LIMIT,
  MAX_GEMINI_PARTS,
} = await import(chunkerUrl);

const continuationUrl = await bundleModule(
  "packages/edge-worker/src/modules/mixContinuation.ts",
);
const { buildContinuationParts, MAX_CONTINUATION_PARTS } = await import(
  continuationUrl
);

function makeUniformFiles(count, size, prefix = "src/file") {
  const body = "A".repeat(size);
  return Array.from({ length: count }, (_, i) => ({
    path: `${prefix}${String(i).padStart(3, "0")}.ts`,
    content: `// file ${i}\n${body}`,
  }));
}

function makeChunkInput(files, options = {}) {
  return {
    owner: "acme",
    repo: "project",
    branch: "main",
    headOid: HEAD_OID,
    fileTreeEntries: files.map((f) => f.path),
    files,
    ...options,
  };
}

function extractFilePathsFromPartXml(xml) {
  const paths = [];
  const regex = /<file path="([^"]+)">/g;
  let match;
  while ((match = regex.exec(xml)) !== null) {
    paths.push(match[1]);
  }
  return paths;
}

// ============================================================================
// Case 1: Omitted & 'gemini' clientPlatform enforce 100k / 10 parts / 40 cont
// ============================================================================
{
  assert.deepEqual(getPlatformMixLimits(undefined), PLATFORM_MIX_LIMITS.gemini);
  assert.deepEqual(getPlatformMixLimits("gemini"), PLATFORM_MIX_LIMITS.gemini);
  assert.equal(DEFAULT_MAX_CHUNK_CHARS, 85_000);
  assert.equal(HARD_GEMINI_CHAR_LIMIT, 100_000);
  assert.equal(MAX_GEMINI_PARTS, 10);
  assert.equal(MAX_CONTINUATION_PARTS, 40);

  for (const clientPlatform of [undefined, "gemini"]) {
    const label = clientPlatform ?? "undefined";
    const files55 = makeUniformFiles(55, 70_000);
    const res55 = buildChunkedMixXml(
      makeChunkInput(files55, { clientPlatform, enableContinuation: true }),
    );

    assert.equal(
      res55.parts.length,
      10,
      `${label}: primary parts capped at 10`,
    );
    assert.equal(
      res55.continuationParts.length,
      40,
      `${label}: continuation parts capped at 40`,
    );
    assert.equal(
      res55.continuationParts[0].partIndex,
      11,
      `${label}: continuation starts at Part 11`,
    );
    assert.equal(
      res55.continuationParts[39].partIndex,
      50,
      `${label}: continuation ends at Part 50`,
    );
    assert.equal(
      res55.truncation?.availableParts,
      10,
      `${label}: truncation reports 10 available parts`,
    );
    assert.equal(
      res55.truncation?.unrecoverableFilesCount,
      5,
      `${label}: 5 files remain unrecoverable`,
    );
    assert.ok(
      res55.parts[0].xmlContent.includes("Gemini's 10-file attachment limit"),
      `${label}: truncation notice names Gemini's 10-file limit`,
    );

    for (const part of [...res55.parts, ...res55.continuationParts]) {
      assert.ok(
        part.xmlContent.length <= 100_000,
        `${label}: ${part.fileName} (${part.xmlContent.length}) must stay <= 100_000`,
      );
    }

    const oversized = { path: "src/too-big.ts", content: "Z".repeat(120_000) };
    const normal = { path: "src/ok.ts", content: "export const ok = true;\n" };
    const resOver = buildChunkedMixXml(
      makeChunkInput([oversized, normal], { clientPlatform }),
    );
    assert.equal(
      resOver.truncation?.reason,
      "file_over_hard_limit",
      `${label}: >100k file omitted`,
    );
    assert.equal(
      resOver.stats.fileCount,
      1,
      `${label}: normal file still included`,
    );
  }

  console.log(
    "PASS: Case 1 — omitted and gemini clientPlatform enforce 100k hard limit, 10 primary, 40 continuation parts",
  );
}

// ============================================================================
// Case 2: 'aistudio' packs > 500k chars into a single part up to 1_000_000
// ============================================================================
{
  const limits = getPlatformMixLimits("aistudio");
  assert.equal(limits.defaultChars, 950_000);
  assert.equal(limits.escalateChars, 980_000);
  assert.equal(limits.hardLimit, 1_000_000);
  assert.equal(limits.maxParts, 50);
  assert.equal(limits.maxContinuationParts, 100);

  // Two files totaling ~640k (> legacy 524_288 byte cap and > 500_000 token*4 cap) fit in 1 unchunked part.
  const files640k = [
    { path: "src/alpha.ts", content: "A".repeat(320_000) },
    { path: "src/beta.ts", content: "B".repeat(320_000) },
  ];
  const res640k = buildChunkedMixXml(
    makeChunkInput(files640k, { clientPlatform: "aistudio" }),
  );
  assert.equal(
    res640k.isChunked,
    false,
    "640k total on AI Studio stays a single unchunked part",
  );
  assert.equal(
    res640k.parts,
    undefined,
    "single unchunked part exposes no parts array",
  );
  assert.equal(res640k.stats.fileCount, 2);
  assert.equal(res640k.truncation, undefined);
  assert.ok(
    res640k.xmlContent.length > 640_000 && res640k.xmlContent.length <= 950_000,
  );

  // Single 600k file (would fail file_over_hard_limit under legacy 500k ceiling) succeeds cleanly.
  const single600k = [
    { path: "src/monolith.ts", content: "M".repeat(600_000) },
  ];
  const resSingle600k = buildChunkedMixXml(
    makeChunkInput(single600k, { clientPlatform: "aistudio" }),
  );
  assert.equal(resSingle600k.isChunked, false);
  assert.equal(resSingle600k.stats.fileCount, 1);
  assert.equal(resSingle600k.truncation, undefined);
  assert.ok(
    resSingle600k.xmlContent.length > 600_000 &&
      resSingle600k.xmlContent.length <= 950_000,
  );

  // Single 965k file (> 950k defaultChars, <= 1_000_000 hardLimit) packs into 1 part without splitting.
  const single965k = [{ path: "src/large.ts", content: "L".repeat(965_000) }];
  const res965k = buildChunkedMixXml(
    makeChunkInput(single965k, { clientPlatform: "aistudio" }),
  );
  assert.equal(
    res965k.isChunked,
    false,
    "965k single file fits within 1M AI Studio hard limit",
  );
  assert.equal(res965k.stats.fileCount, 1);
  assert.equal(res965k.truncation, undefined);
  assert.ok(
    res965k.xmlContent.length > 965_000 &&
      res965k.xmlContent.length <= 1_000_000,
  );

  // Two 490k files with splitOutput: false pack together up to ~984k <= 1_000_000.
  const files980k = [
    { path: "src/partA.ts", content: "C".repeat(490_000) },
    { path: "src/partB.ts", content: "D".repeat(490_000) },
  ];
  const res980k = buildChunkedMixXml(
    makeChunkInput(files980k, {
      clientPlatform: "aistudio",
      splitOutput: false,
    }),
  );
  assert.equal(
    res980k.isChunked,
    false,
    "splitOutput: false packs 980k+ into 1 part under 1M hardLimit",
  );
  assert.equal(res980k.stats.fileCount, 2);
  assert.ok(
    res980k.xmlContent.length > 980_000 &&
      res980k.xmlContent.length <= 1_000_000,
  );

  // File strictly over 1_000_000 chars is omitted explicitly as file_over_hard_limit.
  const over1m = [
    { path: "src/over-1m.ts", content: "X".repeat(1_050_000) },
    { path: "src/small.ts", content: "export const ok = 1;\n" },
  ];
  const resOver1m = buildChunkedMixXml(
    makeChunkInput(over1m, { clientPlatform: "aistudio" }),
  );
  assert.equal(resOver1m.truncation?.reason, "file_over_hard_limit");
  assert.equal(resOver1m.truncation?.omittedFiles[0]?.path, "src/over-1m.ts");
  assert.equal(resOver1m.stats.fileCount, 1);

  console.log(
    "PASS: Case 2 — AI Studio packs > 500k chars (legacy cap gone) up to 1_000_000 chars in 1 part",
  );
}

// ============================================================================
// Case 3: 'aistudio' scales to 50 primary parts + continuation Parts 51..150
// ============================================================================
{
  // 50 files of 900k chars -> 50 primary parts, zero truncation.
  const files50 = makeUniformFiles(50, 900_000);
  const res50 = buildChunkedMixXml(
    makeChunkInput(files50, { clientPlatform: "aistudio" }),
  );
  assert.equal(res50.isChunked, true);
  assert.equal(
    res50.parts.length,
    50,
    "50 files fit within AI Studio 50-part limit",
  );
  assert.equal(
    res50.truncation,
    undefined,
    "no truncation at 50-part boundary",
  );
  assert.equal(res50.continuationParts, undefined);
  assert.equal(res50.stats.fileCount, 50);
  for (const part of res50.parts) {
    assert.ok(
      part.xmlContent.length <= 1_000_000,
      `${part.fileName} <= 1_000_000`,
    );
    assert.equal(part.stats.charCount, part.xmlContent.length);
  }

  // 65 files with enableContinuation: true -> Parts 1..50 + continuation Parts 51..65.
  const files65 = makeUniformFiles(65, 900_000);
  const res65 = buildChunkedMixXml(
    makeChunkInput(files65, {
      clientPlatform: "aistudio",
      enableContinuation: true,
    }),
  );
  assert.equal(res65.parts.length, 50);
  assert.equal(res65.continuationParts.length, 15);
  assert.equal(
    res65.continuationParts[0].partIndex,
    51,
    "AI Studio continuation starts at Part 51",
  );
  assert.equal(res65.continuationParts[14].partIndex, 65);
  assert.equal(res65.truncation?.availableParts, 50);
  assert.equal(res65.truncation?.continuationPartsCount, 15);
  assert.equal(res65.truncation?.continuationFilesCount, 15);
  assert.equal(res65.truncation?.unrecoverableFilesCount, 0);
  assert.ok(
    res65.parts[0].xmlContent.includes("AI Studio's 50-file attachment limit"),
    "Part 1 truncation notice references AI Studio 50-file limit",
  );
  assert.ok(
    res65.parts[0].xmlContent.includes("Parts 51-65"),
    "Part 1 truncation notice references Parts 51-65",
  );

  const basePaths = new Set(
    res65.parts.flatMap((p) => extractFilePathsFromPartXml(p.xmlContent)),
  );
  const contPaths = new Set(
    res65.continuationParts.flatMap((p) =>
      extractFilePathsFromPartXml(p.xmlContent),
    ),
  );
  assert.equal(basePaths.size, 50);
  assert.equal(contPaths.size, 15);
  for (const p of basePaths) assert.ok(!contPaths.has(p), `disjoint: ${p}`);

  // 160 files with enableContinuation: true -> Parts 1..50 + 100 continuation Parts (51..150), 10 unrecoverable.
  const files160 = makeUniformFiles(160, 900_000);
  const res160 = buildChunkedMixXml(
    makeChunkInput(files160, {
      clientPlatform: "aistudio",
      enableContinuation: true,
    }),
  );
  assert.equal(res160.parts.length, 50);
  assert.equal(
    res160.continuationParts.length,
    100,
    "AI Studio caps continuationParts at 100",
  );
  assert.equal(res160.continuationParts[0].partIndex, 51);
  assert.equal(res160.continuationParts[99].partIndex, 150);
  assert.equal(res160.truncation?.continuationPartsCount, 100);
  assert.equal(res160.truncation?.continuationFilesCount, 100);
  assert.equal(res160.truncation?.unrecoverableFilesCount, 10);
  for (const part of [...res160.parts, ...res160.continuationParts]) {
    assert.ok(
      part.xmlContent.length <= 1_000_000,
      `${part.fileName} <= 1_000_000`,
    );
  }

  console.log(
    "PASS: Case 3 — AI Studio scales to 50 primary parts + 100 continuation parts (Parts 51..150)",
  );
}

// ============================================================================
// Case 4: budgetLadder on AI Studio escalates 950_000 -> 980_000 -> 1_000_000
// ============================================================================
{
  // 4a: Two 488k files (~976k serialized together) + 49 x 900k files = 51 files.
  // Fails 950_000 (needs 51 parts), succeeds at 980_000 (escalateChars) in 50 parts without reaching 1_000_000.
  const filesEscalate980 = [
    ...makeUniformFiles(49, 900_000, "src/base"),
    { path: "src/pairA.ts", content: "P".repeat(488_000) },
    { path: "src/pairB.ts", content: "Q".repeat(488_000) },
  ];
  for (const maxChunkChars of [undefined, 950_000]) {
    const res = buildChunkedMixXml(
      makeChunkInput(filesEscalate980, {
        clientPlatform: "aistudio",
        maxChunkChars,
      }),
    );
    assert.equal(
      res.parts.length,
      50,
      `escalates from 950k to 980k to fit 51 files in 50 parts (maxChunkChars=${maxChunkChars})`,
    );
    assert.equal(res.truncation, undefined);
    assert.equal(res.stats.fileCount, 51);
    const maxObserved = Math.max(...res.parts.map((p) => p.xmlContent.length));
    assert.ok(
      maxObserved > 950_000 && maxObserved <= 980_000,
      `escalate step 980_000 selected before 1_000_000 (max observed=${maxObserved})`,
    );
  }

  // 4b: Two 495k files (~990k serialized together) + 49 x 900k files = 51 files.
  // Exceeds 950_000 and 980_000, escalates to 1_000_000 (hardLimit) and fits all 51 files in 50 parts.
  const filesEscalate1M = [
    ...makeUniformFiles(49, 900_000, "src/base"),
    { path: "src/pairC.ts", content: "R".repeat(495_000) },
    { path: "src/pairD.ts", content: "S".repeat(495_000) },
  ];
  const res1M = buildChunkedMixXml(
    makeChunkInput(filesEscalate1M, { clientPlatform: "aistudio" }),
  );
  assert.equal(res1M.parts.length, 50);
  assert.equal(res1M.truncation, undefined);
  assert.equal(res1M.stats.fileCount, 51);
  const maxObserved1M = Math.max(
    ...res1M.parts.map((p) => p.xmlContent.length),
  );
  assert.ok(
    maxObserved1M > 980_000 && maxObserved1M <= 1_000_000,
    `final ladder step 1_000_000 used (max observed=${maxObserved1M})`,
  );

  // 4c: Continuation ladder also escalates 950_000 -> 980_000 (never 95_000).
  const contRes = buildContinuationParts({
    owner: "acme",
    repo: "project",
    branch: "main",
    headOid: HEAD_OID,
    basePartCount: 50,
    omittedEntries: [
      { path: "src/c1.ts", content: "C".repeat(488_000) },
      { path: "src/c2.ts", content: "D".repeat(488_000) },
      { path: "src/c3.ts", content: "E".repeat(900_000) },
    ],
    effectiveMaxChars: 950_000,
    maxPackBudget: 1_000_000,
    canEscalateBudget: true,
    hardLimit: 1_000_000,
    maxContinuationParts: 2,
    escalateChars: 980_000,
  });
  assert.equal(
    contRes.continuationParts.length,
    2,
    "continuation escalates cleanly to 980_000",
  );
  assert.equal(contRes.coveredFilesCount, 3);
  assert.equal(contRes.continuationParts[0].partIndex, 51);
  assert.equal(contRes.continuationParts[1].partIndex, 52);
  const contMax = Math.max(
    ...contRes.continuationParts.map((p) => p.xmlContent.length),
  );
  assert.ok(
    contMax > 950_000 && contMax <= 980_000,
    `continuation max ${contMax} <= 980_000`,
  );

  // 4d: Explicit tighter user budget (e.g. 900_000) is never escalated.
  const tightFiles = [
    { path: "src/t1.ts", content: "T".repeat(460_000) },
    { path: "src/t2.ts", content: "U".repeat(460_000) },
  ];
  const resTight = buildChunkedMixXml(
    makeChunkInput(tightFiles, {
      clientPlatform: "aistudio",
      maxChunkChars: 900_000,
    }),
  );
  assert.equal(
    resTight.parts.length,
    2,
    "tight 900k ceiling splits instead of escalating",
  );
  assert.ok(resTight.parts.every((p) => p.xmlContent.length <= 900_000));

  console.log(
    "PASS: Case 4 — AI Studio budgetLadder escalates 950_000 -> 980_000 -> 1_000_000 cleanly",
  );
}

// ============================================================================
// Case 5: HUD platform detection, storage isolation, workerClient & UI labels
// ============================================================================
{
  const gmStore = new Map();
  const localStore = new Map();
  const locationState = { hostname: "gemini.google.com" };

  globalThis.location = locationState;
  globalThis.window = { location: locationState };
  globalThis.GM_getValue = (key, def) =>
    gmStore.has(key) ? gmStore.get(key) : def;
  globalThis.GM_setValue = (key, val) => gmStore.set(key, val);
  globalThis.localStorage = {
    getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
    setItem: (k, v) => localStore.set(k, String(v)),
    removeItem: (k) => localStore.delete(k),
    clear: () => localStore.clear(),
  };

  class FakeElement {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.style = {};
      this.className = "";
      this._text = "";
      this.id = "";
      this.title = "";
      this.type = "";
      this.value = "";
      this.min = "";
      this.max = "";
      this.checked = false;
      this.disabled = false;
      this.attributes = new Map();
      this.listeners = new Map();
      this.shadowRoot = null;
      this.onclick = null;
    }
    get textContent() {
      return this._text;
    }
    set textContent(v) {
      this._text = String(v);
      if (v === "") this.children = [];
    }
    appendChild(c) {
      this.children.push(c);
      c.parentNode = this;
      return c;
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    addEventListener(t, f) {
      const a = this.listeners.get(t) || [];
      a.push(f);
      this.listeners.set(t, a);
    }
    removeEventListener(t, f) {
      const a = this.listeners.get(t) || [];
      this.listeners.set(
        t,
        a.filter((x) => x !== f),
      );
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
    attachShadow() {
      this.shadowRoot = new FakeElement("shadow-root");
      this.shadowRoot.parentNode = this;
      return this.shadowRoot;
    }
  }

  globalThis.document = {
    body: new FakeElement("body"),
    createElement(tag) {
      return new FakeElement(tag);
    },
    getElementById() {
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };

  function findDescendants(root, predicate) {
    const matches = [];
    function walk(node) {
      if (!node) return;
      if (predicate(node)) matches.push(node);
      if (node.shadowRoot) walk(node.shadowRoot);
      if (node.children) {
        for (const child of node.children) walk(child);
      }
    }
    walk(root);
    return matches;
  }

  const platformUrl = await bundleModule(
    "packages/userscript-hud/src/services/platform.ts",
  );
  const {
    detectClientPlatform,
    getActivePlatformLimits,
    getMaxChunkCharsStorageKey,
  } = await import(platformUrl);

  const storageUrl = await bundleModule(
    "packages/userscript-hud/src/services/storage.ts",
  );
  const { loadHudConfig, saveHudConfig, DEFAULT_HUD_CONFIG } = await import(
    storageUrl
  );

  const workerClientUrl = await bundleModule(
    "packages/userscript-hud/src/services/workerClient.ts",
  );
  const { requestRepoMix } = await import(workerClientUrl);

  const hudTreeUrl = await bundleModule(
    "packages/userscript-hud/src/ui/hudDomTree.ts",
  );
  const { buildHudDomTree } = await import(hudTreeUrl);

  const hudRenderUrl = await bundleModule(
    "packages/userscript-hud/src/ui/hudRender.ts",
  );
  const { renderHudState } = await import(hudRenderUrl);

  // 5a: Platform detection & storage key mapping
  assert.equal(detectClientPlatform("gemini.google.com"), "gemini");
  assert.equal(detectClientPlatform("aistudio.google.com"), "aistudio");
  assert.equal(getMaxChunkCharsStorageKey("gemini"), "max_chunk_chars");
  assert.equal(
    getMaxChunkCharsStorageKey("aistudio"),
    "aistudio_max_chunk_chars",
  );
  assert.equal(
    getActivePlatformLimits("aistudio.google.com").hardLimit,
    1_000_000,
  );
  assert.equal(getActivePlatformLimits("aistudio.google.com").maxParts, 50);

  // 5b: Cross-host storage isolation (Gemini 85k vs AI Studio 950k)
  // Exported default is baseline-only; runtime maxChunkChars is platform-scoped via loadHudConfig().
  assert.equal(
    DEFAULT_HUD_CONFIG.maxChunkChars,
    PLATFORM_MIX_LIMITS.gemini.defaultChars,
    "DEFAULT_HUD_CONFIG.maxChunkChars tracks Gemini SSOT",
  );
  gmStore.clear();
  localStore.clear();
  locationState.hostname = "gemini.google.com";
  const gemDefault = loadHudConfig();
  assert.equal(gemDefault.maxChunkChars, 85_000, "Gemini defaults to 85_000");
  saveHudConfig({ maxChunkChars: 75_000 });
  assert.equal(gmStore.get("max_chunk_chars"), "75000");

  locationState.hostname = "aistudio.google.com";
  assert.equal(detectClientPlatform(), "aistudio");
  const aiDefault = loadHudConfig();
  assert.equal(
    aiDefault.maxChunkChars,
    950_000,
    "AI Studio ignores Gemini max_chunk_chars and defaults to 950_000",
  );

  saveHudConfig({ maxChunkChars: 800_000 });
  assert.equal(
    gmStore.get("aistudio_max_chunk_chars"),
    "800000",
    "AI Studio writes to aistudio_max_chunk_chars",
  );
  assert.equal(
    gmStore.get("max_chunk_chars"),
    "75000",
    "Gemini max_chunk_chars remains untouched",
  );

  locationState.hostname = "gemini.google.com";
  assert.equal(
    loadHudConfig().maxChunkChars,
    75_000,
    "Gemini still reads its isolated 75_000 value",
  );

  // 5c: requestRepoMix sends clientPlatform & platform-aware maxChunkChars omission
  const capturedPayloads = [];
  globalThis.GM_xmlhttpRequest = (opts) => {
    capturedPayloads.push(JSON.parse(opts.data));
    opts.onload({
      status: 200,
      responseText: JSON.stringify({
        status: "OK",
        headOid: HEAD_OID,
        xmlContent: "<repository/>",
        stats: { fileCount: 1, estimatedTokens: 10 },
      }),
    });
  };

  locationState.hostname = "aistudio.google.com";
  await requestRepoMix({
    ...aiDefault,
    workerUrl: "https://edge.example.com",
    workerSecret: "sec",
  });
  assert.equal(
    capturedPayloads[0].clientPlatform,
    "aistudio",
    "requestRepoMix sends clientPlatform: aistudio",
  );
  assert.equal(
    capturedPayloads[0].maxChunkChars,
    undefined,
    "requestRepoMix omits maxChunkChars when equal to AI Studio default (950_000)",
  );

  await requestRepoMix({
    ...aiDefault,
    maxChunkChars: 800_000,
    workerUrl: "https://edge.example.com",
    workerSecret: "sec",
  });
  assert.equal(capturedPayloads[1].clientPlatform, "aistudio");
  assert.equal(
    capturedPayloads[1].maxChunkChars,
    800_000,
    "custom AI Studio maxChunkChars is forwarded",
  );

  locationState.hostname = "gemini.google.com";
  await requestRepoMix({
    ...gemDefault,
    workerUrl: "https://edge.example.com",
    workerSecret: "sec",
  });
  assert.equal(capturedPayloads[2].clientPlatform, "gemini");
  assert.equal(
    capturedPayloads[2].maxChunkChars,
    undefined,
    "Gemini default 85_000 is omitted",
  );

  // 5d: hudDomTree & hudRender display AI Studio labels, max=1000000, and 50-part continuation batches
  locationState.hostname = "aistudio.google.com";
  const aiState = {
    status: "IDLE",
    statusMessage: "Ready",
    headOid: HEAD_OID,
    retryCount: 0,
    harvestedPatches: [],
    continuationQueue: Array.from({ length: 65 }, (_, i) => ({
      partIndex: 51 + i,
      totalParts: 115,
      fileName: `repo-mix.part${51 + i}.txt`,
      xmlContent: `<test part="${51 + i}"/>`,
      stats: { fileCount: 1, estimatedTokens: 10, charCount: 40 },
    })),
  };
  const aiDom = buildHudDomTree(aiDefault, aiState);
  const maxChunkLabels = findDescendants(
    aiDom.host,
    (node) =>
      node.tagName === "SPAN" &&
      node.className === "hud-label" &&
      node.textContent.includes("Max Chunk Chars"),
  );
  assert.equal(maxChunkLabels.length, 1);
  assert.ok(
    maxChunkLabels[0].textContent.includes("AI Studio"),
    "HUD label names AI Studio",
  );
  assert.ok(
    maxChunkLabels[0].textContent.includes("Max 50 Parts"),
    "HUD label shows Max 50 Parts",
  );
  assert.equal(
    aiDom.maxChunkCharsInput.max,
    "1000000",
    "AI Studio input max is 1000000",
  );
  assert.equal(
    aiDom.maxChunkCharsInput.value,
    "950000",
    "AI Studio input value defaults to 950000",
  );

  renderHudState({
    dom: aiDom,
    state: aiState,
    config: aiDefault,
    updateState: () => {},
    onApplyPatch: () => {},
  });
  assert.equal(aiDom.continueMixBtn.style.display, "inline-flex");
  assert.equal(
    aiDom.continueMixBtn.textContent,
    "⏭️ Parts 51–100",
    "AI Studio continuation button slices 50 parts (51..100)",
  );

  aiState.continuationQueue = aiState.continuationQueue.slice(50);
  renderHudState({
    dom: aiDom,
    state: aiState,
    config: aiDefault,
    updateState: () => {},
    onApplyPatch: () => {},
  });
  assert.equal(
    aiDom.continueMixBtn.textContent,
    "⏭️ Parts 101–115",
    "AI Studio continuation button advances to remaining Parts 101–115",
  );

  console.log(
    "PASS: Case 5 — HUD detects aistudio.google.com, isolates storage, sends clientPlatform, and renders 50-part continuation batches",
  );
}

console.log("AI Studio platform limits regression suite: PASS");

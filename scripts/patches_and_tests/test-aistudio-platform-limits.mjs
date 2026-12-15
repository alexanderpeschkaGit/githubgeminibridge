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

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import { resolveEsbuild } from './ts-loader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const esbuild = resolveEsbuild(ROOT);

const HEAD_OID = 'abcdef0123456789abcdef0123456789abcdef01';

async function bundleModule(entryRelativePath) {
  const build = await esbuild.build({
    entryPoints: [path.join(ROOT, entryRelativePath)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  return `data:text/javascript;base64,${Buffer.from(build.outputFiles[0].text).toString('base64')}`;
}

const platformLimitsUrl = await bundleModule('shared/platformLimits.ts');
const { PLATFORM_MIX_LIMITS, getPlatformMixLimits, estimateMixTokens, clampPlatformTotalChars } = await import(
  platformLimitsUrl
);

const chunkerUrl = await bundleModule('packages/edge-worker/src/modules/mixChunker.ts');
const { buildChunkedMixXml, DEFAULT_MAX_CHUNK_CHARS, HARD_GEMINI_CHAR_LIMIT, MAX_GEMINI_PARTS } = await import(
  chunkerUrl
);

const continuationUrl = await bundleModule('packages/edge-worker/src/modules/mixContinuation.ts');
const { buildContinuationParts, MAX_CONTINUATION_PARTS } = await import(continuationUrl);

const tarScanUrl = await bundleModule('packages/edge-worker/src/modules/mixerTarScan.ts');
const { isDefaultIgnoredPath, isLikelyMinifiedGeneratedBlob, scanTarGzipStream } = await import(tarScanUrl);

function makeUniformFiles(count, size, prefix = 'src/file') {
  const body = 'A'.repeat(size);
  return Array.from({ length: count }, (_, i) => ({
    path: `${prefix}${String(i).padStart(3, '0')}.ts`,
    content: `// file ${i}\n${body}`,
  }));
}

function makeChunkInput(files, options = {}) {
  return {
    owner: 'acme',
    repo: 'project',
    branch: 'main',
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
  assert.deepEqual(getPlatformMixLimits('gemini'), PLATFORM_MIX_LIMITS.gemini);
  assert.equal(PLATFORM_MIX_LIMITS.gemini.charsPerToken, 4);
  assert.equal(PLATFORM_MIX_LIMITS.gemini.defaultTotalChars, undefined);
  assert.equal(clampPlatformTotalChars(2_400_000, undefined), undefined);
  assert.equal(clampPlatformTotalChars(2_400_000, 'gemini'), undefined);
  assert.equal(DEFAULT_MAX_CHUNK_CHARS, 85_000);
  assert.equal(HARD_GEMINI_CHAR_LIMIT, 100_000);
  assert.equal(MAX_GEMINI_PARTS, 10);
  assert.equal(MAX_CONTINUATION_PARTS, 40);

  for (const clientPlatform of [undefined, 'gemini']) {
    const label = clientPlatform ?? 'undefined';
    const files55 = makeUniformFiles(55, 70_000);
    const res55 = buildChunkedMixXml(
      makeChunkInput(files55, { clientPlatform, enableContinuation: true, maxTotalChars: 200_000 }),
    );

    assert.equal(res55.parts.length, 10, `${label}: primary parts capped at 10 (ignores maxTotalChars)`);
    assert.equal(res55.continuationParts.length, 40, `${label}: continuation parts capped at 40`);
    assert.equal(res55.continuationParts[0].partIndex, 11, `${label}: continuation starts at Part 11`);
    assert.equal(res55.continuationParts[39].partIndex, 50, `${label}: continuation ends at Part 50`);
    assert.equal(res55.truncation?.reason, 'part_limit_exceeded', `${label}: never emits context_budget_exceeded`);
    assert.equal(res55.truncation?.availableParts, 10, `${label}: truncation reports 10 available parts`);
    assert.equal(res55.truncation?.contextBudgetChars, undefined, `${label}: no contextBudgetChars on truncation`);
    assert.equal(res55.stats.contextBudgetChars, undefined, `${label}: no contextBudgetChars on stats`);
    assert.equal(
      res55.stats.estimatedTokens,
      Math.ceil(res55.stats.charCount / 4),
      `${label}: Gemini keeps chars/4 token estimation`,
    );
    assert.equal(res55.truncation?.unrecoverableFilesCount, 5, `${label}: 5 files remain unrecoverable`);
    assert.ok(
      res55.parts[0].xmlContent.includes("Gemini's 10-file attachment limit"),
      `${label}: truncation notice names Gemini's 10-file limit`,
    );

    for (const part of [...res55.parts, ...res55.continuationParts]) {
      assert.ok(
        part.xmlContent.length <= 100_000,
        `${label}: ${part.fileName} (${part.xmlContent.length}) must stay <= 100_000`,
      );
      assert.equal(
        part.stats.estimatedTokens,
        Math.ceil(part.xmlContent.length / 4),
        `${label}: ${part.fileName} uses chars/4`,
      );
    }

    const oversized = { path: 'src/too-big.ts', content: 'Z'.repeat(120_000) };
    const normal = { path: 'src/ok.ts', content: 'export const ok = true;\n' };
    const resOver = buildChunkedMixXml(makeChunkInput([oversized, normal], { clientPlatform }));
    assert.equal(resOver.truncation?.reason, 'file_over_hard_limit', `${label}: >100k file omitted`);
    assert.equal(resOver.stats.fileCount, 1, `${label}: normal file still included`);
  }

  console.log(
    'PASS: Case 1 — omitted and gemini clientPlatform enforce 100k hard limit, 10 primary, 40 continuation parts, chars/4, zero total cap',
  );
}

// ============================================================================
// Case 2: 'aistudio' packs > 500k chars into a single part up to 1_000_000
// ============================================================================
{
  const limits = getPlatformMixLimits('aistudio');
  assert.equal(limits.defaultChars, 950_000);
  assert.equal(limits.escalateChars, 980_000);
  assert.equal(limits.hardLimit, 1_000_000);
  assert.equal(limits.maxParts, 50);
  assert.equal(limits.maxContinuationParts, 100);
  assert.equal(limits.charsPerToken, 3.2);
  assert.equal(limits.defaultTotalChars, 2_400_000);
  assert.equal(limits.minTotalChars, 200_000);
  assert.equal(limits.maxTotalCharsLimit, 6_400_000);
  assert.equal(limits.safeContextWarnChars, 2_800_000);
  assert.equal(clampPlatformTotalChars(50_000, 'aistudio'), 200_000);
  assert.equal(clampPlatformTotalChars(9_999_999, 'aistudio'), 6_400_000);
  assert.equal(clampPlatformTotalChars('not-a-number', 'aistudio'), 2_400_000);
  assert.equal(estimateMixTokens(320_000, 'aistudio'), 100_000);
  assert.equal(estimateMixTokens(320_000, 'gemini'), 80_000);

  // Two files totaling ~640k (> legacy 524_288 byte cap and > 500_000 token*4 cap) fit in 1 unchunked part.
  const files640k = [
    { path: 'src/alpha.ts', content: 'A'.repeat(320_000) },
    { path: 'src/beta.ts', content: 'B'.repeat(320_000) },
  ];
  const res640k = buildChunkedMixXml(makeChunkInput(files640k, { clientPlatform: 'aistudio' }));
  assert.equal(res640k.isChunked, false, '640k total on AI Studio stays a single unchunked part');
  assert.equal(res640k.parts, undefined, 'single unchunked part exposes no parts array');
  assert.equal(res640k.stats.fileCount, 2);
  assert.equal(res640k.stats.contextBudgetChars, 2_400_000);
  assert.equal(res640k.stats.estimatedTokens, Math.ceil(res640k.xmlContent.length / 3.2));
  assert.equal(res640k.truncation, undefined);
  assert.ok(res640k.xmlContent.length > 640_000 && res640k.xmlContent.length <= 950_000);

  // Single 600k file (would fail file_over_hard_limit under legacy 500k ceiling) succeeds cleanly.
  const single600k = [{ path: 'src/monolith.ts', content: 'M'.repeat(600_000) }];
  const resSingle600k = buildChunkedMixXml(makeChunkInput(single600k, { clientPlatform: 'aistudio' }));
  assert.equal(resSingle600k.isChunked, false);
  assert.equal(resSingle600k.stats.fileCount, 1);
  assert.equal(resSingle600k.truncation, undefined);
  assert.ok(resSingle600k.xmlContent.length > 600_000 && resSingle600k.xmlContent.length <= 950_000);

  // Single 965k file (> 950k defaultChars, <= 1_000_000 hardLimit) packs into 1 part without splitting.
  const single965k = [{ path: 'src/large.ts', content: 'L'.repeat(965_000) }];
  const res965k = buildChunkedMixXml(makeChunkInput(single965k, { clientPlatform: 'aistudio' }));
  assert.equal(res965k.isChunked, false, '965k single file fits within 1M AI Studio hard limit');
  assert.equal(res965k.stats.fileCount, 1);
  assert.equal(res965k.truncation, undefined);
  assert.ok(res965k.xmlContent.length > 965_000 && res965k.xmlContent.length <= 1_000_000);

  // Two 490k files with splitOutput: false pack together up to ~984k <= 1_000_000.
  const files980k = [
    { path: 'src/partA.ts', content: 'C'.repeat(490_000) },
    { path: 'src/partB.ts', content: 'D'.repeat(490_000) },
  ];
  const res980k = buildChunkedMixXml(
    makeChunkInput(files980k, {
      clientPlatform: 'aistudio',
      splitOutput: false,
    }),
  );
  assert.equal(res980k.isChunked, false, 'splitOutput: false packs 980k+ into 1 part under 1M hardLimit');
  assert.equal(res980k.stats.fileCount, 2);
  assert.ok(res980k.xmlContent.length > 980_000 && res980k.xmlContent.length <= 1_000_000);

  // File strictly over 1_000_000 chars is omitted explicitly as file_over_hard_limit.
  const over1m = [
    { path: 'src/over-1m.ts', content: 'X'.repeat(1_050_000) },
    { path: 'src/small.ts', content: 'export const ok = 1;\n' },
  ];
  const resOver1m = buildChunkedMixXml(makeChunkInput(over1m, { clientPlatform: 'aistudio' }));
  assert.equal(resOver1m.truncation?.reason, 'file_over_hard_limit');
  assert.equal(resOver1m.truncation?.omittedFiles[0]?.path, 'src/over-1m.ts');
  assert.equal(resOver1m.stats.fileCount, 1);

  console.log('PASS: Case 2 — AI Studio packs > 500k chars (legacy cap gone) up to 1_000_000 chars in 1 part');
}

// ============================================================================
// Case 3: 'aistudio' with explicit maxTotalChars override scales to 50 primary + 100 cont
// ============================================================================
{
  // 50 files of 100k chars (~5.05M total) with maxChunkChars=125k & maxTotalChars=6.4M -> 50 primary parts, zero truncation.
  const files50 = makeUniformFiles(50, 100_000);
  const res50 = buildChunkedMixXml(
    makeChunkInput(files50, {
      clientPlatform: 'aistudio',
      maxChunkChars: 125_000,
      maxTotalChars: 6_400_000,
    }),
  );
  assert.equal(res50.isChunked, true);
  assert.equal(res50.parts.length, 50, '50 files fit within AI Studio 50-part limit');
  assert.equal(res50.truncation, undefined, 'no truncation at 50-part boundary under 6.4M total budget');
  assert.equal(res50.continuationParts, undefined);
  assert.equal(res50.stats.fileCount, 50);
  assert.equal(res50.stats.contextBudgetChars, 6_400_000);
  assert.ok(res50.stats.charCount <= 6_400_000);
  for (const part of res50.parts) {
    assert.ok(part.xmlContent.length <= 125_000, `${part.fileName} <= 125_000`);
    assert.equal(part.stats.charCount, part.xmlContent.length);
    assert.equal(part.stats.estimatedTokens, Math.ceil(part.xmlContent.length / 3.2));
  }

  // 65 files with enableContinuation: true -> Parts 1..50 + continuation Parts 51..65 (part-limit bound).
  const files65 = makeUniformFiles(65, 100_000);
  const res65 = buildChunkedMixXml(
    makeChunkInput(files65, {
      clientPlatform: 'aistudio',
      maxChunkChars: 125_000,
      maxTotalChars: 6_400_000,
      enableContinuation: true,
    }),
  );
  assert.equal(res65.parts.length, 50);
  assert.equal(res65.continuationParts.length, 15);
  assert.equal(res65.continuationParts[0].partIndex, 51, 'AI Studio continuation starts at Part 51');
  assert.equal(res65.continuationParts[14].partIndex, 65);
  assert.equal(res65.truncation?.reason, 'part_limit_exceeded');
  assert.equal(res65.truncation?.availableParts, 50);
  assert.equal(res65.truncation?.continuationPartsCount, 15);
  assert.equal(res65.truncation?.continuationFilesCount, 15);
  assert.equal(res65.truncation?.unrecoverableFilesCount, 0);
  assert.ok(
    res65.parts[0].xmlContent.includes("AI Studio's 50-file attachment limit"),
    'Part 1 truncation notice references AI Studio 50-file limit',
  );
  assert.ok(res65.parts[0].xmlContent.includes('Parts 51-65'), 'Part 1 truncation notice references Parts 51-65');

  const basePaths = new Set(res65.parts.flatMap((p) => extractFilePathsFromPartXml(p.xmlContent)));
  const contPaths = new Set(res65.continuationParts.flatMap((p) => extractFilePathsFromPartXml(p.xmlContent)));
  assert.equal(basePaths.size, 50);
  assert.equal(contPaths.size, 15);
  for (const p of basePaths) assert.ok(!contPaths.has(p), `disjoint: ${p}`);

  // 160 files with enableContinuation: true -> Parts 1..50 + 100 continuation Parts (51..150), 10 unrecoverable.
  const files160 = makeUniformFiles(160, 100_000);
  const res160 = buildChunkedMixXml(
    makeChunkInput(files160, {
      clientPlatform: 'aistudio',
      maxChunkChars: 125_000,
      maxTotalChars: 6_400_000,
      enableContinuation: true,
    }),
  );
  assert.equal(res160.parts.length, 50);
  assert.equal(res160.continuationParts.length, 100, 'AI Studio caps continuationParts at 100');
  assert.equal(res160.continuationParts[0].partIndex, 51);
  assert.equal(res160.continuationParts[99].partIndex, 150);
  assert.equal(res160.truncation?.continuationPartsCount, 100);
  assert.equal(res160.truncation?.continuationFilesCount, 100);
  assert.equal(res160.truncation?.unrecoverableFilesCount, 10);
  for (const part of [...res160.parts, ...res160.continuationParts]) {
    assert.ok(part.xmlContent.length <= 125_000, `${part.fileName} <= 125_000`);
    assert.equal(part.stats.estimatedTokens, Math.ceil(part.xmlContent.length / 3.2));
  }

  console.log('PASS: Case 3 — AI Studio scales to 50 primary parts + 100 continuation parts (Parts 51..150)');
}

// ============================================================================
// Case 4: budgetLadder on AI Studio escalates 950_000 -> 980_000 -> 1_000_000
// ============================================================================
{
  // 4a: One 965k file + one 500k file (~1.47M total <= 2.4M default).
  // Fails 950_000 (single file > 950k), succeeds at 980_000 (escalateChars) without reaching 1_000_000.
  const filesEscalate980 = [
    { path: 'src/large965k.ts', content: 'P'.repeat(965_000) },
    { path: 'src/medium500k.ts', content: 'Q'.repeat(500_000) },
  ];
  for (const maxChunkChars of [undefined, 950_000]) {
    const res = buildChunkedMixXml(
      makeChunkInput(filesEscalate980, {
        clientPlatform: 'aistudio',
        maxChunkChars,
      }),
    );
    assert.equal(
      res.parts.length,
      2,
      `escalates from 950k to 980k to fit 965k+500k files in 2 parts (maxChunkChars=${maxChunkChars})`,
    );
    assert.equal(res.truncation, undefined);
    assert.equal(res.stats.fileCount, 2);
    const maxObserved = Math.max(...res.parts.map((p) => p.xmlContent.length));
    assert.ok(
      maxObserved > 950_000 && maxObserved <= 980_000,
      `escalate step 980_000 selected before 1_000_000 (max observed=${maxObserved})`,
    );
  }

  // 4b: One 990k file + one 500k file (~1.49M total <= 2.4M default).
  // Exceeds 950_000 and 980_000, escalates to 1_000_000 (hardLimit) and fits in 2 parts.
  const filesEscalate1M = [
    { path: 'src/large990k.ts', content: 'R'.repeat(990_000) },
    { path: 'src/medium500k.ts', content: 'S'.repeat(500_000) },
  ];
  const res1M = buildChunkedMixXml(makeChunkInput(filesEscalate1M, { clientPlatform: 'aistudio' }));
  assert.equal(res1M.parts.length, 2);
  assert.equal(res1M.truncation, undefined);
  assert.equal(res1M.stats.fileCount, 2);
  const maxObserved1M = Math.max(...res1M.parts.map((p) => p.xmlContent.length));
  assert.ok(
    maxObserved1M > 980_000 && maxObserved1M <= 1_000_000,
    `final ladder step 1_000_000 used (max observed=${maxObserved1M})`,
  );

  // 4c: Continuation ladder also escalates 950_000 -> 980_000 (never 95_000) and uses 3.2 chars/token.
  const contRes = buildContinuationParts({
    owner: 'acme',
    repo: 'project',
    branch: 'main',
    headOid: HEAD_OID,
    basePartCount: 50,
    omittedEntries: [
      { path: 'src/c1.ts', content: 'C'.repeat(488_000) },
      { path: 'src/c2.ts', content: 'D'.repeat(488_000) },
      { path: 'src/c3.ts', content: 'E'.repeat(900_000) },
    ],
    effectiveMaxChars: 950_000,
    maxPackBudget: 1_000_000,
    canEscalateBudget: true,
    hardLimit: 1_000_000,
    maxContinuationParts: 2,
    escalateChars: 980_000,
    clientPlatform: 'aistudio',
  });
  assert.equal(contRes.continuationParts.length, 2, 'continuation escalates cleanly to 980_000');
  assert.equal(contRes.coveredFilesCount, 3);
  assert.equal(contRes.continuationParts[0].partIndex, 51);
  assert.equal(contRes.continuationParts[1].partIndex, 52);
  assert.equal(
    contRes.continuationParts[0].stats.estimatedTokens,
    Math.ceil(contRes.continuationParts[0].xmlContent.length / 3.2),
  );
  const contMax = Math.max(...contRes.continuationParts.map((p) => p.xmlContent.length));
  assert.ok(contMax > 950_000 && contMax <= 980_000, `continuation max ${contMax} <= 980_000`);

  // 4d: Explicit tighter user budget (e.g. 900_000) is never escalated.
  const tightFiles = [
    { path: 'src/t1.ts', content: 'T'.repeat(460_000) },
    { path: 'src/t2.ts', content: 'U'.repeat(460_000) },
  ];
  const resTight = buildChunkedMixXml(
    makeChunkInput(tightFiles, {
      clientPlatform: 'aistudio',
      maxChunkChars: 900_000,
    }),
  );
  assert.equal(resTight.parts.length, 2, 'tight 900k ceiling splits instead of escalating');
  assert.ok(resTight.parts.every((p) => p.xmlContent.length <= 900_000));

  console.log('PASS: Case 4 — AI Studio budgetLadder escalates 950_000 -> 980_000 -> 1_000_000 cleanly');
}

// ============================================================================
// Case 5: HUD platform detection, storage isolation, workerClient & UI labels
// ============================================================================
{
  const gmStore = new Map();
  const localStore = new Map();
  const locationState = { hostname: 'gemini.google.com' };

  globalThis.location = locationState;
  globalThis.window = { location: locationState };
  globalThis.GM_getValue = (key, def) => (gmStore.has(key) ? gmStore.get(key) : def);
  globalThis.GM_setValue = (key, val) => gmStore.set(key, val);
  globalThis.localStorage = {
    getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
    setItem: (k, v) => localStore.set(k, String(v)),
    removeItem: (k) => localStore.delete(k),
    clear: () => localStore.clear(),
  };

  class FakeElement {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.style = {};
      this.className = '';
      this._text = '';
      this.id = '';
      this.title = '';
      this.type = '';
      this.value = '';
      this.min = '';
      this.max = '';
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
      if (v === '') this.children = [];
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
      this.shadowRoot = new FakeElement('shadow-root');
      this.shadowRoot.parentNode = this;
      return this.shadowRoot;
    }
  }

  globalThis.document = {
    body: new FakeElement('body'),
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

  const platformUrl = await bundleModule('packages/userscript-hud/src/services/platform.ts');
  const { detectClientPlatform, getActivePlatformLimits, getMaxChunkCharsStorageKey } = await import(platformUrl);

  const storageUrl = await bundleModule('packages/userscript-hud/src/services/storage.ts');
  const { loadHudConfig, saveHudConfig, DEFAULT_HUD_CONFIG } = await import(storageUrl);

  const workerClientUrl = await bundleModule('packages/userscript-hud/src/services/workerClient.ts');
  const { requestRepoMix } = await import(workerClientUrl);

  const hudTreeUrl = await bundleModule('packages/userscript-hud/src/ui/hudDomTree.ts');
  const { buildHudDomTree } = await import(hudTreeUrl);

  const hudRenderUrl = await bundleModule('packages/userscript-hud/src/ui/hudRender.ts');
  const { renderHudState } = await import(hudRenderUrl);

  // 5a: Platform detection & storage key mapping
  assert.equal(detectClientPlatform('gemini.google.com'), 'gemini');
  assert.equal(detectClientPlatform('aistudio.google.com'), 'aistudio');
  assert.equal(getMaxChunkCharsStorageKey('gemini'), 'max_chunk_chars');
  assert.equal(getMaxChunkCharsStorageKey('aistudio'), 'aistudio_max_chunk_chars');
  assert.equal(getActivePlatformLimits('aistudio.google.com').hardLimit, 1_000_000);
  assert.equal(getActivePlatformLimits('aistudio.google.com').maxParts, 50);

  // 5b: Cross-host storage isolation (Gemini 85k vs AI Studio 950k)
  // Exported default is baseline-only; runtime maxChunkChars is platform-scoped via loadHudConfig().
  assert.equal(
    DEFAULT_HUD_CONFIG.maxChunkChars,
    PLATFORM_MIX_LIMITS.gemini.defaultChars,
    'DEFAULT_HUD_CONFIG.maxChunkChars tracks Gemini SSOT',
  );
  gmStore.clear();
  localStore.clear();
  locationState.hostname = 'gemini.google.com';
  const gemDefault = loadHudConfig();
  assert.equal(gemDefault.maxChunkChars, 85_000, 'Gemini defaults to 85_000');
  saveHudConfig({ maxChunkChars: 75_000 });
  assert.equal(gmStore.get('max_chunk_chars'), '75000');

  locationState.hostname = 'aistudio.google.com';
  assert.equal(detectClientPlatform(), 'aistudio');
  const aiDefault = loadHudConfig();
  assert.equal(aiDefault.maxChunkChars, 950_000, 'AI Studio ignores Gemini max_chunk_chars and defaults to 950_000');

  saveHudConfig({ maxChunkChars: 800_000 });
  assert.equal(gmStore.get('aistudio_max_chunk_chars'), '800000', 'AI Studio writes to aistudio_max_chunk_chars');
  assert.equal(gmStore.get('max_chunk_chars'), '75000', 'Gemini max_chunk_chars remains untouched');

  locationState.hostname = 'gemini.google.com';
  assert.equal(loadHudConfig().maxChunkChars, 75_000, 'Gemini still reads its isolated 75_000 value');

  // 5c: requestRepoMix sends clientPlatform & platform-aware maxChunkChars omission
  const capturedPayloads = [];
  globalThis.GM_xmlhttpRequest = (opts) => {
    capturedPayloads.push(JSON.parse(opts.data));
    opts.onload({
      status: 200,
      responseText: JSON.stringify({
        status: 'OK',
        headOid: HEAD_OID,
        xmlContent: '<repository/>',
        stats: { fileCount: 1, estimatedTokens: 10 },
      }),
    });
  };

  locationState.hostname = 'aistudio.google.com';
  await requestRepoMix({
    ...aiDefault,
    workerUrl: 'https://edge.example.com',
    workerSecret: 'sec',
  });
  assert.equal(capturedPayloads[0].clientPlatform, 'aistudio', 'requestRepoMix sends clientPlatform: aistudio');
  assert.equal(
    capturedPayloads[0].maxChunkChars,
    undefined,
    'requestRepoMix omits maxChunkChars when equal to AI Studio default (950_000)',
  );

  await requestRepoMix({
    ...aiDefault,
    maxChunkChars: 800_000,
    workerUrl: 'https://edge.example.com',
    workerSecret: 'sec',
  });
  assert.equal(capturedPayloads[1].clientPlatform, 'aistudio');
  assert.equal(capturedPayloads[1].maxChunkChars, 800_000, 'custom AI Studio maxChunkChars is forwarded');

  locationState.hostname = 'gemini.google.com';
  await requestRepoMix({
    ...gemDefault,
    workerUrl: 'https://edge.example.com',
    workerSecret: 'sec',
  });
  assert.equal(capturedPayloads[2].clientPlatform, 'gemini');
  assert.equal(capturedPayloads[2].maxChunkChars, undefined, 'Gemini default 85_000 is omitted');

  // 5d: hudDomTree & hudRender display AI Studio labels, max=1000000, and 50-part continuation batches
  locationState.hostname = 'aistudio.google.com';
  const aiState = {
    status: 'IDLE',
    statusMessage: 'Ready',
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
    (node) => node.tagName === 'SPAN' && node.className === 'hud-label' && node.textContent.includes('Max Chunk Chars'),
  );
  assert.equal(maxChunkLabels.length, 1);
  assert.ok(maxChunkLabels[0].textContent.includes('AI Studio'), 'HUD label names AI Studio');
  assert.ok(maxChunkLabels[0].textContent.includes('Max 50 Parts'), 'HUD label shows Max 50 Parts');
  assert.equal(aiDom.maxChunkCharsInput.max, '1000000', 'AI Studio input max is 1000000');
  assert.equal(aiDom.maxChunkCharsInput.value, '950000', 'AI Studio input value defaults to 950000');

  renderHudState({
    dom: aiDom,
    state: aiState,
    config: aiDefault,
    updateState: () => {},
    onApplyPatch: () => {},
  });
  assert.equal(aiDom.continueMixBtn.style.display, 'inline-flex');
  assert.equal(
    aiDom.continueMixBtn.textContent,
    '⏭️ Parts 51–100',
    'AI Studio continuation button slices 50 parts (51..100)',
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
    '⏭️ Parts 101–115',
    'AI Studio continuation button advances to remaining Parts 101–115',
  );

  console.log(
    'PASS: Case 5 — HUD detects aistudio.google.com, isolates storage, sends clientPlatform, and renders 50-part continuation batches',
  );
}

// ============================================================================
// Case 6: 3.73M-char (4-part) AI Studio repro -> capped <= 2.4M, context_budget_exceeded,
//         continuationParts, topSizeDrivers, 3.2 chars/token & explicit override
// ============================================================================
{
  const files304 = [
    { path: 'package.json', content: '{"name":"monorepo"}\n' },
    { path: 'data/catalog.json', content: `${'{"item":1}\n'.repeat(20_000)}` }, // ~220k chars (largest file)
    ...makeUniformFiles(150, 12_000, 'packages/edge-worker/src/mod'), // ~1.8M chars
    ...makeUniformFiles(100, 11_000, 'docs/guide/page'), // ~1.1M chars
    ...makeUniformFiles(52, 11_800, 'scripts/tool'), // ~613k chars -> grand total ~3.73M chars
  ];
  assert.equal(files304.length, 304);

  const resCapped = buildChunkedMixXml(
    makeChunkInput(files304, {
      clientPlatform: 'aistudio',
      enableContinuation: true,
    }),
  );
  const sumPrimaryChars = resCapped.parts.reduce((sum, p) => sum + p.stats.charCount, 0);
  assert.ok(sumPrimaryChars <= 2_400_000, `AI Studio default total cap <= 2_400_000 (got ${sumPrimaryChars})`);
  assert.equal(resCapped.stats.charCount, sumPrimaryChars);
  assert.equal(resCapped.stats.contextBudgetChars, 2_400_000);
  assert.equal(resCapped.stats.estimatedTokens, Math.ceil(sumPrimaryChars / 3.2));
  assert.equal(resCapped.truncation?.reason, 'context_budget_exceeded');
  assert.equal(resCapped.truncation?.contextBudgetChars, 2_400_000);
  assert.equal(resCapped.truncation?.unrecoverableFilesCount, 0);
  assert.ok(resCapped.continuationParts && resCapped.continuationParts.length > 0, 'continuationParts populated');

  const primaryPaths = new Set(resCapped.parts.flatMap((p) => extractFilePathsFromPartXml(p.xmlContent)));
  const contPaths = new Set(resCapped.continuationParts.flatMap((p) => extractFilePathsFromPartXml(p.xmlContent)));
  assert.equal(primaryPaths.size + contPaths.size, 304, 'primary + continuation cover all 304 files');
  for (const p of primaryPaths) assert.ok(!contPaths.has(p), `disjoint path: ${p}`);
  for (const part of [...resCapped.parts, ...resCapped.continuationParts]) {
    assert.equal(part.stats.estimatedTokens, Math.ceil(part.xmlContent.length / 3.2));
  }

  assert.ok(resCapped.stats.topSizeDrivers, 'topSizeDrivers populated on context-capped mix');
  assert.equal(resCapped.stats.topSizeDrivers.folders[0]?.path, 'packages/edge-worker/');
  assert.equal(resCapped.stats.topSizeDrivers.files[0]?.path, 'data/catalog.json');
  assert.ok(resCapped.parts[0].xmlContent.includes('2400000-char'), 'notice reports 2.4M context budget');
  assert.ok(resCapped.parts[0].xmlContent.includes('Top folders:'), 'notice includes top folders');
  assert.ok(resCapped.parts[0].xmlContent.includes('Largest files:'), 'notice includes largest files');
  assert.ok(
    resCapped.parts[0].xmlContent.includes('same 1M-token AI Studio chat'),
    'notice warns about same-chat continuation overflow',
  );

  // Without continuation, omitted manifest still fits strictly within <= 2_400_000 total chars.
  const resNoCont = buildChunkedMixXml(
    makeChunkInput(files304, {
      clientPlatform: 'aistudio',
      enableContinuation: false,
    }),
  );
  assert.ok(resNoCont.stats.charCount <= 2_400_000, `no-cont total <= 2_400_000 (got ${resNoCont.stats.charCount})`);
  assert.equal(resNoCont.truncation?.reason, 'context_budget_exceeded');
  assert.ok(resNoCont.parts[0].xmlContent.includes('<omitted_files'), 'omitted manifest present when cont disabled');

  // Raising maxTotalChars to 4_000_000 includes all 304 files without truncation and attaches topSizeDrivers (>= 75%).
  const resOverride = buildChunkedMixXml(
    makeChunkInput(files304, {
      clientPlatform: 'aistudio',
      maxTotalChars: 4_000_000,
    }),
  );
  assert.equal(resOverride.truncation, undefined, '4M override fits 3.73M repo without truncation');
  assert.equal(resOverride.stats.fileCount, 304);
  assert.equal(resOverride.stats.contextBudgetChars, 4_000_000);
  assert.ok(resOverride.stats.charCount <= 4_000_000);
  assert.ok(resOverride.stats.topSizeDrivers, 'topSizeDrivers attached when >= 75% of budget');

  console.log(
    'PASS: Case 6 — 3.73M AI Studio repro capped <= 2.4M with context_budget_exceeded, continuationParts, topSizeDrivers & 3.2 chars/token',
  );
}

// ============================================================================
// Case 7: Leaner default ignores + minified/generated blob stream skip + includeFiles override
// ============================================================================
{
  function createTarGzStream(entries) {
    const chunks = [];
    for (const entry of entries) {
      const nameBytes = Buffer.from(`acme-repo-${HEAD_OID}/${entry.path}`, 'utf8');
      const contentBytes = Buffer.from(entry.content, 'utf8');
      const header = Buffer.alloc(512, 0);
      nameBytes.copy(header, 0, 0, Math.min(nameBytes.length, 100));
      header.write('0000644\0', 100, 'ascii');
      header.write('0000000\0', 108, 'ascii');
      header.write('0000000\0', 116, 'ascii');
      header.write(`${contentBytes.length.toString(8).padStart(11, '0')}\0`, 124, 'ascii');
      header.write('00000000000\0', 136, 'ascii');
      header.fill(0x20, 148, 156);
      header.write('0', 156, 'ascii');
      header.write('ustar\0', 257, 'ascii');
      header.write('00', 263, 'ascii');
      let sum = 0;
      for (let i = 0; i < 512; i++) sum += header[i];
      header.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
      chunks.push(header);
      chunks.push(contentBytes);
      const rem = contentBytes.length % 512;
      if (rem !== 0) chunks.push(Buffer.alloc(512 - rem, 0));
    }
    chunks.push(Buffer.alloc(1024, 0));
    const gzipped = gzipSync(Buffer.concat(chunks));
    return new ReadableStream({
      start(controller) {
        controller.enqueue(new Uint8Array(gzipped));
        controller.close();
      },
    });
  }

  // Pure heuristic & path-filter checks
  assert.equal(isLikelyMinifiedGeneratedBlob('vendor/app.js', 'a'.repeat(70_000)), true);
  assert.equal(isLikelyMinifiedGeneratedBlob('data/compact.json', `{"d":"${'x'.repeat(70_000)}"}`), true);
  assert.equal(
    isLikelyMinifiedGeneratedBlob('data/longline.json', `{\n"a":1,\n"b":"${'y'.repeat(70_000)}"\n}`),
    true,
  );
  assert.equal(
    isLikelyMinifiedGeneratedBlob('src/normal.js', `${'export const line = 1234567890;\n'.repeat(2_500)}`),
    false,
    'normal multi-line JS is never skipped',
  );
  assert.equal(isLikelyMinifiedGeneratedBlob('src/large.ts', 'a'.repeat(70_000)), false, '.ts is never skipped');
  assert.equal(isLikelyMinifiedGeneratedBlob('vendor/small.js', 'a'.repeat(40_000)), false, '<=64KB is never skipped');

  assert.equal(isDefaultIgnoredPath('.nx/cache.json'), true);
  assert.equal(isDefaultIgnoredPath('go.sum'), true);
  assert.equal(isDefaultIgnoredPath('dist-custom/app.bundle.js'), true);
  assert.equal(isDefaultIgnoredPath('src/schema.generated.ts'), true);
  assert.equal(isDefaultIgnoredPath('proto/service.pb.go'), true);
  assert.equal(isDefaultIgnoredPath('types/index.d.ts.map'), true);
  assert.equal(isDefaultIgnoredPath('data/metrics.parquet'), true);
  assert.equal(isDefaultIgnoredPath('data/report.csv'), false, '.csv remains allowed by default');
  assert.equal(isDefaultIgnoredPath('config/settings.json'), false, '.json remains allowed by default');

  const tarEntries = [
    { path: 'src/index.ts', content: 'export const ok = true;\n' },
    { path: 'vendor/unmarked.js', content: `const x="${'z'.repeat(80_000)}";` },
    { path: 'data/forced.json', content: `{"blob":"${'q'.repeat(80_000)}"}` },
    { path: 'src/readable.js', content: `${'const value = 42;\n'.repeat(4_500)}` },
  ];

  // Default scan skips both >64KB minified blobs and preserves normal readable JS & TS.
  const scanDefault = await scanTarGzipStream(createTarGzStream(tarEntries));
  const includedDefault = scanDefault.files.map((f) => f.path).sort();
  assert.deepEqual(includedDefault, ['src/index.ts', 'src/readable.js']);
  assert.equal(scanDefault.skippedFiles?.length, 2);
  assert.ok(scanDefault.skippedFiles.every((s) => s.reason === 'minified_or_generated'));
  assert.ok(scanDefault.fileTreeEntries.includes('vendor/unmarked.js [SKIPPED: minified/generated]'));

  // Explicit includeFiles force-includes data/forced.json despite minified heuristic.
  const scanForced = await scanTarGzipStream(createTarGzStream(tarEntries), undefined, {
    includeFiles: new Set(['data/forced.json']),
  });
  const includedForced = scanForced.files.map((f) => f.path).sort();
  assert.deepEqual(includedForced, ['data/forced.json', 'src/index.ts', 'src/readable.js']);
  assert.equal(scanForced.skippedFiles?.length, 1);
  assert.equal(scanForced.skippedFiles[0]?.path, 'vendor/unmarked.js');

  console.log(
    'PASS: Case 7 — leaner default ignores + minified/generated blob skip + includeFiles force-include override',
  );
}

// ============================================================================
// Case 8: AI Studio HUD Max Total Chars, History/Repeat/High-Budget/Continuation
//         Warnings, Continuation Budget Slicing & Strict Gemini Web Isolation
// ============================================================================
{
  const gmStore = new Map();
  const localStore = new Map();
  const locationState = {
    hostname: 'aistudio.google.com',
    href: 'https://aistudio.google.com/prompts/chat-alpha-1',
  };

  globalThis.location = locationState;
  globalThis.window = { location: locationState };
  globalThis.GM_getValue = (key, def) => (gmStore.has(key) ? gmStore.get(key) : def);
  globalThis.GM_setValue = (key, val) => gmStore.set(key, val);
  globalThis.localStorage = {
    getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
    setItem: (k, v) => localStore.set(k, String(v)),
    removeItem: (k) => localStore.delete(k),
    clear: () => localStore.clear(),
  };

  class FakeElement {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.style = {};
      this.className = '';
      this._text = '';
      this.id = '';
      this.title = '';
      this.type = '';
      this.value = '';
      this.min = '';
      this.max = '';
      this.step = '';
      this.checked = false;
      this.disabled = false;
      this.isConnected = true;
      this.attributes = new Map();
      this.listeners = new Map();
      this.shadowRoot = null;
      this.onclick = null;
      this.onchange = null;
      this.dispatchedEvents = [];
    }
    get textContent() {
      return this._text;
    }
    set textContent(v) {
      this._text = String(v);
      if (v === '') this.children = [];
    }
    appendChild(c) {
      this.children.push(c);
      c.parentNode = this;
      return c;
    }
    remove() {
      if (this.parentNode) {
        this.parentNode.children = this.parentNode.children.filter((x) => x !== this);
        this.parentNode = null;
      }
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
    focus() {}
    dispatchEvent(evt) {
      this.dispatchedEvents.push(evt);
      return true;
    }
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
    attachShadow() {
      this.shadowRoot = new FakeElement('shadow-root');
      this.shadowRoot.parentNode = this;
      return this.shadowRoot;
    }
  }

  let activePromptEl = new FakeElement('textarea');
  let activeTurns = [];
  let activeTokenNodes = [];

  globalThis.File = class FakeFile {
    constructor(parts, name, opts = {}) {
      this.parts = parts;
      this.name = name;
      this.type = opts.type || '';
    }
  };
  globalThis.DataTransfer = class FakeDataTransfer {
    constructor() {
      this.files = [];
      this.items = { add: (f) => this.files.push(f) };
    }
  };
  globalThis.ClipboardEvent = class FakeClipboardEvent {
    constructor(type, init = {}) {
      this.type = type;
      this.clipboardData = init.clipboardData;
    }
  };
  globalThis.InputEvent = class FakeInputEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  };
  globalThis.Event = class FakeEvent {
    constructor(type, init = {}) {
      this.type = type;
      Object.assign(this, init);
    }
  };

  globalThis.document = {
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
    hidden: true,
    createElement(tag) {
      return new FakeElement(tag);
    },
    getElementById() {
      return null;
    },
    execCommand() {
      return false;
    },
    addEventListener() {},
    removeEventListener() {},
    querySelector(sel) {
      if (sel.includes('textarea') || sel.includes('contenteditable') || sel.includes('textbox')) {
        return activePromptEl;
      }
      return null;
    },
    querySelectorAll(sel) {
      if (sel.includes('ms-chat-turn')) return activeTurns;
      if (sel.includes('ms-token-count')) return activeTokenNodes;
      return [];
    },
  };

  const platformUrl = await bundleModule('packages/userscript-hud/src/services/platform.ts');
  const { getMaxTotalCharsStorageKey } = await import(platformUrl);

  const storageUrl = await bundleModule('packages/userscript-hud/src/services/storage.ts');
  const { loadHudConfig, saveHudConfig } = await import(storageUrl);

  const workerClientUrl = await bundleModule('packages/userscript-hud/src/services/workerClient.ts');
  const { requestRepoMix } = await import(workerClientUrl);

  const guardUrl = await bundleModule('packages/userscript-hud/src/services/aiStudioContextGuard.ts');
  const {
    formatAiStudioTotalBudgetLabel,
    inspectAiStudioChatHistory,
    recordAiStudioMixInjection,
    getAiStudioSessionMixUsage,
    resetAiStudioSessionMixUsage,
    selectContinuationBatch,
  } = await import(guardUrl);

  const hudTreeUrl = await bundleModule('packages/userscript-hud/src/ui/hudDomTree.ts');
  const { buildHudDomTree } = await import(hudTreeUrl);

  const hudBindingsUrl = await bundleModule('packages/userscript-hud/src/ui/hudConfigBindings.ts');
  const { bindHudConfigInputs } = await import(hudBindingsUrl);

  const hudMixActionUrl = await bundleModule('packages/userscript-hud/src/ui/hudMixAction.ts');
  const { bindMixAction } = await import(hudMixActionUrl);

  const hudMixStatusUrl = await bundleModule('packages/userscript-hud/src/ui/hudMixStatus.ts');
  const { isAiStudioContextBudgetTruncation } = await import(hudMixStatusUrl);

  const hudRenderUrl = await bundleModule('packages/userscript-hud/src/ui/hudRender.ts');
  const { renderHudState } = await import(hudRenderUrl);

  // 8a: Storage key & isolation between AI Studio and Gemini Web
  assert.equal(getMaxTotalCharsStorageKey('aistudio'), 'aistudio_max_total_chars');
  assert.equal(getMaxTotalCharsStorageKey('gemini'), null);

  gmStore.clear();
  localStore.clear();
  locationState.hostname = 'gemini.google.com';
  locationState.href = 'https://gemini.google.com/app/gem-chat-1';
  const geminiCfg = loadHudConfig();
  assert.equal(geminiCfg.maxTotalChars, undefined, 'Gemini loadHudConfig leaves maxTotalChars undefined');
  const geminiSaved = saveHudConfig({ maxTotalChars: 3_200_000 });
  assert.equal(geminiSaved.maxTotalChars, undefined, 'Gemini saveHudConfig ignores maxTotalChars');
  assert.equal(gmStore.has('aistudio_max_total_chars'), false, 'Gemini never writes aistudio_max_total_chars');

  locationState.hostname = 'aistudio.google.com';
  locationState.href = 'https://aistudio.google.com/prompts/chat-alpha-1';
  const aiCfg = loadHudConfig();
  assert.equal(aiCfg.maxTotalChars, 2_400_000, 'AI Studio defaults maxTotalChars to 2_400_000');
  saveHudConfig({ maxTotalChars: 3_200_000 });
  assert.equal(gmStore.get('aistudio_max_total_chars'), '3200000', 'AI Studio persists under aistudio_max_total_chars');
  assert.equal(gmStore.has('max_chunk_chars'), false, 'max_chunk_chars untouched');
  assert.equal(loadHudConfig().maxTotalChars, 3_200_000);
  saveHudConfig({ maxTotalChars: 99_000_000 });
  assert.equal(loadHudConfig().maxTotalChars, 6_400_000, 'maxTotalChars clamps to 6_400_000 ceiling');
  saveHudConfig({ maxTotalChars: 2_400_000 });

  // 8b: requestRepoMix forwards maxTotalChars ONLY on AI Studio when overridden or explicit
  const capturedPayloads = [];
  let mockMixResponse = {
    status: 'OK',
    headOid: HEAD_OID,
    xmlContent: '<repository/>',
    stats: { fileCount: 1, estimatedTokens: 10, charCount: 32 },
  };
  globalThis.GM_xmlhttpRequest = (opts) => {
    capturedPayloads.push(JSON.parse(opts.data));
    opts.onload({
      status: 200,
      responseText: JSON.stringify(mockMixResponse),
    });
  };

  locationState.hostname = 'aistudio.google.com';
  await requestRepoMix({ ...aiCfg, maxTotalChars: 2_400_000, workerUrl: 'https://edge.example.com', workerSecret: 's' });
  assert.equal(capturedPayloads[0].maxTotalChars, undefined, 'AI Studio default 2_400_000 is omitted from payload');

  await requestRepoMix({ ...aiCfg, maxTotalChars: 3_200_000, workerUrl: 'https://edge.example.com', workerSecret: 's' });
  assert.equal(capturedPayloads[1].maxTotalChars, 3_200_000, 'AI Studio custom maxTotalChars is forwarded');

  locationState.hostname = 'gemini.google.com';
  await requestRepoMix(
    { ...geminiCfg, maxTotalChars: 3_200_000, workerUrl: 'https://edge.example.com', workerSecret: 's' },
    { maxTotalChars: 3_200_000 },
  );
  assert.equal(capturedPayloads[2].maxTotalChars, undefined, 'Gemini never sends maxTotalChars even if passed');

  // 8c: HUD DOM renders Max Total Chars ONLY on AI Studio and updates live token label via onchange
  locationState.hostname = 'gemini.google.com';
  const gemState = {
    status: 'IDLE',
    statusMessage: 'Ready',
    headOid: '',
    targetHeadOid: '',
    targetHeadBranch: '',
    lastMixStats: null,
    retryCount: 0,
    lastErrors: [],
    harvestedPatches: [],
    continuationQueue: [],
  };
  const gemDom = buildHudDomTree(geminiCfg, gemState);
  assert.equal(gemDom.maxTotalCharsInput, undefined, 'Gemini Web does not render maxTotalCharsInput');
  assert.equal(gemDom.maxTotalCharsLabel, undefined, 'Gemini Web does not render maxTotalCharsLabel');

  locationState.hostname = 'aistudio.google.com';
  locationState.href = 'https://aistudio.google.com/prompts/chat-alpha-1';
  const aiState = {
    ...gemState,
    continuationQueue: [
      { partIndex: 51, totalParts: 53, fileName: 'p51.txt', xmlContent: 'x'.repeat(900_000), stats: { fileCount: 10, estimatedTokens: 281_250, charCount: 900_000 } },
      { partIndex: 52, totalParts: 53, fileName: 'p52.txt', xmlContent: 'y'.repeat(900_000), stats: { fileCount: 10, estimatedTokens: 281_250, charCount: 900_000 } },
      { partIndex: 53, totalParts: 53, fileName: 'p53.txt', xmlContent: 'z'.repeat(900_000), stats: { fileCount: 10, estimatedTokens: 281_250, charCount: 900_000 } },
    ],
  };
  const liveAiCfg = loadHudConfig();
  const aiDom = buildHudDomTree(liveAiCfg, aiState);
  assert.ok(aiDom.maxTotalCharsInput, 'AI Studio renders maxTotalCharsInput');
  assert.equal(aiDom.maxTotalCharsInput.value, '2400000');
  assert.equal(aiDom.maxTotalCharsInput.min, '200000');
  assert.equal(aiDom.maxTotalCharsInput.max, '6400000');
  assert.equal(aiDom.maxTotalCharsLabel.textContent, formatAiStudioTotalBudgetLabel(2_400_000));
  assert.ok(aiDom.maxTotalCharsLabel.textContent.includes('~750k tok'));

  let renderCount = 0;
  bindHudConfigInputs({
    dom: aiDom,
    config: liveAiCfg,
    state: aiState,
    resetPatchOidState: () => {},
    clearTargetOidState: () => {},
    renderState: () => {
      renderCount += 1;
      renderHudState({ dom: aiDom, state: aiState, config: liveAiCfg, updateState: () => {}, onApplyPatch: () => {} });
    },
  });

  // Initial render with 2.4M budget slices 3 x 900k parts to Parts 51–52 (1.8M <= 2.4M, 2.7M > 2.4M).
  renderHudState({ dom: aiDom, state: aiState, config: liveAiCfg, updateState: () => {}, onApplyPatch: () => {} });
  assert.equal(aiDom.continueMixBtn.textContent, '⏭️ Parts 51–52', 'AI Studio continuation slices by maxTotalChars');

  // Raising Max Total Chars to 3_200_000 persists, updates token label to ~1000k tok, and expands batch to Parts 51–53.
  aiDom.maxTotalCharsInput.value = '3200000';
  aiDom.maxTotalCharsInput.onchange();
  assert.equal(gmStore.get('aistudio_max_total_chars'), '3200000');
  assert.equal(liveAiCfg.maxTotalChars, 3_200_000);
  assert.ok(aiDom.maxTotalCharsLabel.textContent.includes('~1000k tok'), 'label updates live on change');
  assert.ok(renderCount >= 1);
  assert.equal(aiDom.continueMixBtn.textContent, '⏭️ Parts 51–53', '3.2M budget fits all 3 x 900k parts');

  // Single oversized continuation part still yields batch of length 1 (never deadlocks).
  assert.equal(
    selectContinuationBatch(aiState.continuationQueue, PLATFORM_MIX_LIMITS.aistudio, 200_000).length,
    1,
    'selectContinuationBatch always includes at least 1 part',
  );
  // Gemini ignores maxTotalChars and slices up to 10 parts.
  const gemQueue15 = Array.from({ length: 15 }, (_, i) => ({
    partIndex: 11 + i,
    totalParts: 25,
    fileName: `p${11 + i}.txt`,
    xmlContent: 'a'.repeat(90_000),
    stats: { fileCount: 1, estimatedTokens: 22_500, charCount: 90_000 },
  }));
  assert.equal(selectContinuationBatch(gemQueue15, PLATFORM_MIX_LIMITS.gemini, 200_000).length, 10);

  // 8d: inspectAiStudioChatHistory & session tracker (ignores HUD root, deduplicates nested turns, no-op on Gemini)
  const hudRoot = new FakeElement('div');
  hudRoot.id = 'gemini-edge-hud-root';
  const hudInnerTurn = new FakeElement('ms-chat-turn');
  hudRoot.appendChild(hudInnerTurn);

  const turn1 = new FakeElement('ms-chat-turn');
  const turn1Nested = new FakeElement('div');
  turn1.appendChild(turn1Nested);
  const turn2 = new FakeElement('ms-chat-turn');
  activeTurns = [hudInnerTurn, turn1, turn1Nested, turn2];

  const tokNode = new FakeElement('span');
  tokNode.textContent = '412,300 / 1,048,576 tokens';
  activeTokenNodes = [tokNode];

  const aiHist = inspectAiStudioChatHistory(globalThis.document, 'https://aistudio.google.com/prompts/chat-alpha-1');
  assert.equal(aiHist.existingTurnCount, 2, 'counts only top-level turns outside HUD root');
  assert.equal(aiHist.domUsedTokens, 412_300);
  assert.equal(aiHist.domLimitTokens, 1_048_576);

  const gemHist = inspectAiStudioChatHistory(globalThis.document, 'https://gemini.google.com/app/gem-chat-1');
  assert.equal(gemHist.existingTurnCount, 0, 'Gemini inspection is a strict no-op');
  assert.equal(gemHist.domUsedTokens, undefined);

  resetAiStudioSessionMixUsage();
  assert.equal(getAiStudioSessionMixUsage('https://gemini.google.com/app/gem-chat-1').mixCount, 0);
  recordAiStudioMixInjection(500_000, 'https://gemini.google.com/app/gem-chat-1');
  assert.equal(getAiStudioSessionMixUsage('https://gemini.google.com/app/gem-chat-1').mixCount, 0);

  // 8e: hudMixAction end-to-end warnings on AI Studio vs silence on Gemini Web
  locationState.hostname = 'aistudio.google.com';
  locationState.href = 'https://aistudio.google.com/prompts/chat-alpha-1';
  resetAiStudioSessionMixUsage();
  liveAiCfg.maxTotalChars = 2_400_000;
  saveHudConfig({ maxTotalChars: 2_400_000 });
  const aiStatusHistory = [];
  const aiActionState = {
    ...gemState,
    continuationQueue: [],
  };
  bindMixAction({
    dom: aiDom,
    config: { ...liveAiCfg, workerUrl: 'https://edge.example.com', workerSecret: 's' },
    state: aiActionState,
    updateState: (partial) => {
      Object.assign(aiActionState, partial);
      if (partial.statusMessage) aiStatusHistory.push(partial.statusMessage);
    },
  });

  mockMixResponse = {
    status: 'OK',
    headOid: HEAD_OID,
    xmlContent: '<repository/>',
    parts: [
      { partIndex: 1, totalParts: 3, fileName: 'p1.txt', xmlContent: 'A'.repeat(900_000), stats: { fileCount: 100, estimatedTokens: 281_250, charCount: 900_000 } },
      { partIndex: 2, totalParts: 3, fileName: 'p2.txt', xmlContent: 'B'.repeat(900_000), stats: { fileCount: 100, estimatedTokens: 281_250, charCount: 900_000 } },
      { partIndex: 3, totalParts: 3, fileName: 'p3.txt', xmlContent: 'C'.repeat(550_000), stats: { fileCount: 40, estimatedTokens: 171_875, charCount: 550_000 } },
    ],
    continuationParts: [
      { partIndex: 4, totalParts: 6, fileName: 'p4.txt', xmlContent: 'D'.repeat(900_000), stats: { fileCount: 25, estimatedTokens: 281_250, charCount: 900_000 } },
      { partIndex: 5, totalParts: 6, fileName: 'p5.txt', xmlContent: 'E'.repeat(900_000), stats: { fileCount: 25, estimatedTokens: 281_250, charCount: 900_000 } },
      { partIndex: 6, totalParts: 6, fileName: 'p6.txt', xmlContent: 'F'.repeat(900_000), stats: { fileCount: 14, estimatedTokens: 281_250, charCount: 900_000 } },
    ],
    truncation: {
      reason: 'context_budget_exceeded',
      requiredParts: 6,
      availableParts: 50,
      includedFiles: 240,
      totalFiles: 304,
      omittedFiles: Array.from({ length: 64 }, (_, i) => ({ path: `docs/f${i}.md`, reason: 'context_budget_exceeded' })),
      omittedChars: 1_380_000,
      contextBudgetChars: 2_400_000,
    },
    stats: {
      fileCount: 240,
      totalFileCount: 304,
      estimatedTokens: 734_375,
      charCount: 2_350_000,
      contextBudgetChars: 2_400_000,
      topSizeDrivers: {
        folders: [
          { path: 'packages/edge-worker/', chars: 1_400_000, fileCount: 120, kind: 'folder' },
          { path: 'docs/', chars: 890_000, fileCount: 90, kind: 'folder' },
        ],
        files: [{ path: 'data/catalog.json', chars: 420_000, fileCount: 1, kind: 'file' }],
      },
    },
  };

  await aiDom.mixBtn.onclick();
  const mixMsg = aiActionState.statusMessage;
  assert.ok(mixMsg.includes('Context-capped for AI Studio (~750k tok budget): 240/304 files'), 'shows context-capped notice');
  assert.ok(mixMsg.includes('⏭️ Parts 4–5'), 'truncation notice reflects budget-capped continuation batch Parts 4–5');
  assert.ok(mixMsg.includes('Top drivers: packages/edge-worker/ (1.4M), docs/ (890k)'), 'shows top folder drivers');
  assert.ok(mixMsg.includes('Largest: data/catalog.json (420k)'), 'shows largest file driver');
  assert.ok(mixMsg.includes('Active AI Studio chat history (2 existing turn(s)'), 'warns about existing chat turns');
  assert.ok(mixMsg.includes('DOM ~412k + ~734k new tok'), 'warns about projected DOM token overflow');

  // Clicking continueMixBtn slices Parts 4–5 (leaving Part 6 queued) and appends AI Studio continuation warning.
  activePromptEl.value = '';
  await aiDom.continueMixBtn.onclick();
  assert.equal(aiActionState.continuationQueue.length, 1, 'Parts 4–5 injected, leaving Part 6 in queue');
  assert.equal(aiActionState.continuationQueue[0].partIndex, 6);
  assert.ok(
    aiActionState.statusMessage.includes('Continuation adds ~563k tok to this AI Studio chat'),
    'appends non-blocking AI Studio continuation warning',
  );

  // High-budget risk warning when user raises maxTotalChars > 2.8M and injected chars > 2.8M
  liveAiCfg.maxTotalChars = 4_000_000;
  mockMixResponse = {
    status: 'OK',
    headOid: HEAD_OID,
    xmlContent: '<repository/>',
    parts: [
      { partIndex: 1, totalParts: 4, fileName: 'p1.txt', xmlContent: 'A'.repeat(900_000), stats: { fileCount: 80, estimatedTokens: 281_250, charCount: 900_000 } },
      { partIndex: 2, totalParts: 4, fileName: 'p2.txt', xmlContent: 'B'.repeat(900_000), stats: { fileCount: 80, estimatedTokens: 281_250, charCount: 900_000 } },
      { partIndex: 3, totalParts: 4, fileName: 'p3.txt', xmlContent: 'C'.repeat(900_000), stats: { fileCount: 80, estimatedTokens: 281_250, charCount: 900_000 } },
      { partIndex: 4, totalParts: 4, fileName: 'p4.txt', xmlContent: 'D'.repeat(500_000), stats: { fileCount: 64, estimatedTokens: 156_250, charCount: 500_000 } },
    ],
    stats: {
      fileCount: 304,
      estimatedTokens: 1_000_000,
      charCount: 3_200_000,
      contextBudgetChars: 4_000_000,
    },
  };
  await aiDom.mixBtn.onclick();
  assert.ok(aiActionState.statusMessage.includes('High AI Studio budget'), 'emits high-budget risk warning');
  assert.ok(aiActionState.statusMessage.includes('prior mix(es) in this chat'), 'warns on repeat upload in same chat');

  // Mixed truncation parity: AI Studio mixed truncation WITH context_budget_exceeded emits Context-capped notice
  const mixedWithBudgetTruncation = {
    reason: 'mixed',
    requiredParts: 4,
    availableParts: 50,
    includedFiles: 180,
    totalFiles: 182,
    omittedFiles: [
      { path: 'src/over-1m.ts', reason: 'file_over_hard_limit' },
      { path: 'docs/extra.md', reason: 'context_budget_exceeded' },
    ],
    omittedChars: 1_300_000,
    contextBudgetChars: 2_400_000,
  };
  const mixedWithoutBudgetTruncation = {
    reason: 'mixed',
    requiredParts: 51,
    availableParts: 50,
    includedFiles: 180,
    totalFiles: 182,
    omittedFiles: [
      { path: 'src/over-1m.ts', reason: 'file_over_hard_limit' },
      { path: 'src/overflow-part.ts', reason: 'part_limit_exceeded' },
    ],
    omittedChars: 1_300_000,
    contextBudgetChars: 2_400_000,
  };
  assert.equal(
    isAiStudioContextBudgetTruncation(mixedWithBudgetTruncation, PLATFORM_MIX_LIMITS.aistudio),
    true,
    'isAiStudioContextBudgetTruncation returns true for mixed with context_budget_exceeded on AI Studio',
  );
  assert.equal(
    isAiStudioContextBudgetTruncation(mixedWithoutBudgetTruncation, PLATFORM_MIX_LIMITS.aistudio),
    false,
    'isAiStudioContextBudgetTruncation returns false for mixed without context_budget_exceeded on AI Studio',
  );
  assert.equal(
    isAiStudioContextBudgetTruncation(mixedWithBudgetTruncation, PLATFORM_MIX_LIMITS.gemini),
    false,
    'isAiStudioContextBudgetTruncation returns false on Gemini Web regardless of reason',
  );

  liveAiCfg.maxTotalChars = 2_400_000;
  mockMixResponse = {
    status: 'OK',
    headOid: HEAD_OID,
    xmlContent: '<repository/>',
    parts: [
      { partIndex: 1, totalParts: 2, fileName: 'p1.txt', xmlContent: 'A'.repeat(900_000), stats: { fileCount: 100, estimatedTokens: 281_250, charCount: 900_000 } },
      { partIndex: 2, totalParts: 2, fileName: 'p2.txt', xmlContent: 'B'.repeat(900_000), stats: { fileCount: 80, estimatedTokens: 281_250, charCount: 900_000 } },
    ],
    truncation: mixedWithBudgetTruncation,
    stats: {
      fileCount: 180,
      totalFileCount: 182,
      estimatedTokens: 562_500,
      charCount: 1_800_000,
      contextBudgetChars: 2_400_000,
    },
  };
  await aiDom.mixBtn.onclick();
  assert.ok(
    aiActionState.statusMessage.includes('Context-capped for AI Studio (~750k tok budget): 180/182 files'),
    'AI Studio mixed truncation with context_budget_exceeded emits Context-capped notice',
  );
  assert.ok(
    !aiActionState.statusMessage.includes('⚠️ Truncated:'),
    'AI Studio mixed truncation with context_budget_exceeded does not fall back to generic Truncated notice',
  );

  // Mixed truncation WITHOUT context_budget_exceeded falls back to generic Truncated notice
  mockMixResponse = {
    ...mockMixResponse,
    truncation: mixedWithoutBudgetTruncation,
  };
  await aiDom.mixBtn.onclick();
  assert.ok(
    !aiActionState.statusMessage.includes('Context-capped for AI Studio'),
    'AI Studio mixed truncation without context_budget_exceeded does not emit Context-capped notice',
  );
  assert.ok(
    aiActionState.statusMessage.includes('⚠️ Truncated: 180/182 files'),
    'AI Studio mixed truncation without context_budget_exceeded emits generic Truncated notice',
  );

  // Gemini Web: ZERO AI Studio warnings on mix or continuation, and preserves 10-part continuation batches!
  locationState.hostname = 'gemini.google.com';
  locationState.href = 'https://gemini.google.com/app/gem-chat-1';
  const gemActionState = {
    ...gemState,
    continuationQueue: [],
  };
  bindMixAction({
    dom: gemDom,
    config: { ...geminiCfg, workerUrl: 'https://edge.example.com', workerSecret: 's' },
    state: gemActionState,
    updateState: (partial) => Object.assign(gemActionState, partial),
  });
  mockMixResponse = {
    status: 'OK',
    headOid: HEAD_OID,
    xmlContent: '<repository/>',
    parts: Array.from({ length: 10 }, (_, i) => ({
      partIndex: i + 1,
      totalParts: 10,
      fileName: `p${i + 1}.txt`,
      xmlContent: 'G'.repeat(80_000),
      stats: { fileCount: 2, estimatedTokens: 20_000, charCount: 80_000 },
    })),
    continuationParts: gemQueue15,
    truncation: {
      reason: 'part_limit_exceeded',
      requiredParts: 25,
      availableParts: 10,
      includedFiles: 20,
      totalFiles: 35,
      omittedFiles: Array.from({ length: 15 }, (_, i) => ({ path: `src/g${i}.ts`, reason: 'part_limit_exceeded' })),
      omittedChars: 1_350_000,
    },
    stats: {
      fileCount: 20,
      estimatedTokens: 200_000,
      charCount: 800_000,
    },
  };
  await gemDom.mixBtn.onclick();
  assert.ok(!gemActionState.statusMessage.includes('AI Studio'), 'Gemini mix never mentions AI Studio');
  assert.ok(!gemActionState.statusMessage.includes('Top drivers:'), 'Gemini mix never shows AI Studio top drivers');
  assert.ok(!gemActionState.statusMessage.includes('Active AI Studio chat history'), 'Gemini mix never shows history warning');
  assert.ok(gemActionState.statusMessage.includes('⏭️ Parts 11–20'), 'Gemini preserves 10-part continuation hint');

  await gemDom.continueMixBtn.onclick();
  assert.equal(gemActionState.continuationQueue.length, 5, 'Gemini continuation injects 10 parts, leaving 5');
  assert.ok(
    !gemActionState.statusMessage.includes('AI Studio'),
    'Gemini continuation emits zero AI Studio warnings',
  );

  console.log(
    'PASS: Case 8 — AI Studio HUD Max Total Chars, history/driver/high-budget/continuation warnings, budget slicing & Gemini Web isolation',
  );
}

console.log('AI Studio platform limits regression suite: PASS');

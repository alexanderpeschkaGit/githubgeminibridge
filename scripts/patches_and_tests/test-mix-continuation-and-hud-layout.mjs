#!/usr/bin/env node
/**
 * Regression Suite: Multi-Turn Mix Continuation & Compact 4-Row HUD Layout
 *
 * Asserts:
 * 1. RepoMix continuation parts (mixChunker.ts + mixContinuation.ts):
 *    - Default (enableContinuation omitted/false) preserves continuationParts === undefined on >10-part input.
 *    - enableContinuation: true on a 24-part fixture emits parts (1..10) + continuationParts (11..24),
 *      every single part <= HARD_GEMINI_CHAR_LIMIT (100_000), disjoint file sets covering 100% of valid files,
 *      and <truncation_notice> mentions pre-packed continuation parts.
 *    - enableContinuation: true on a 55-part fixture caps continuationParts at MAX_CONTINUATION_PARTS = 40 (Parts 11..50)
 *      and reports unrecoverableFilesCount > 0.
 *    - file_over_hard_limit (>100k single file) is never placed in continuationParts.
 * 2. Compact HUD DOM & Dropdown (hudDomTree.ts + hudRepoHistoryDropdown.ts + hudRender.ts):
 *    - Single-row containers .hud-repo-owner-grid and .hud-toggles-row exist (account switcher removed);
 *      standalone <select> is absent.
 *    - repoHistoryBtn opens/closes repoHistoryMenu; selecting an item updates repo/owner/branch/targetBranch
 *      and resets OID state; Escape keydown closes the menu.
 *    - continueMixBtn stays hidden when continuationQueue is empty, renders '⏭️ Parts 11–20' when 14 parts
 *      are queued, and advances to '⏭️ Parts 21–24' after slicing 10 parts.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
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

// ============================================================================
// PART 1: Edge-Worker RepoMix Continuation (mixChunker.ts)
// ============================================================================

const chunkerUrl = await bundleModule('packages/edge-worker/src/modules/mixChunker.ts');
const { buildChunkedMixXml, HARD_GEMINI_CHAR_LIMIT, MAX_GEMINI_PARTS } = await import(chunkerUrl);

const continuationUrl = await bundleModule('packages/edge-worker/src/modules/mixContinuation.ts');
const { MAX_CONTINUATION_PARTS } = await import(continuationUrl);

function makeUniformFiles(count, size = 70_000, prefix = 'src/file') {
  return Array.from({ length: count }, (_, i) => ({
    path: `${prefix}${String(i).padStart(2, '0')}.ts`,
    content: `// file ${i}\n` + 'A'.repeat(size),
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

// 1.1: Default (omitted / false) preserves continuationParts === undefined on >10-part input
{
  const files15 = makeUniformFiles(15, 70_000);

  const resOmitted = buildChunkedMixXml(makeChunkInput(files15));
  assert.equal(resOmitted.isChunked, true);
  assert.equal(resOmitted.parts.length, MAX_GEMINI_PARTS);
  assert.equal(resOmitted.continuationParts, undefined, 'continuationParts must be undefined when omitted');
  assert.equal(resOmitted.truncation?.reason, 'part_limit_exceeded');

  const resFalse = buildChunkedMixXml(makeChunkInput(files15, { enableContinuation: false }));
  assert.equal(resFalse.continuationParts, undefined, 'continuationParts must be undefined when false');
  console.log('PASS: default (enableContinuation omitted/false) leaves continuationParts undefined');
}

// 1.2: enableContinuation: true on a 24-part fixture emits parts (1..10) + continuationParts (11..24)
{
  const files24 = makeUniformFiles(24, 70_000);
  const res24 = buildChunkedMixXml(makeChunkInput(files24, { enableContinuation: true }));

  assert.equal(res24.parts.length, 10, 'base parts must equal MAX_GEMINI_PARTS (10)');
  assert.ok(Array.isArray(res24.continuationParts), 'continuationParts must be an array');
  assert.equal(res24.continuationParts.length, 14, 'continuationParts must contain 14 parts (total 24)');

  for (let i = 0; i < res24.parts.length; i++) {
    assert.equal(res24.parts[i].partIndex, i + 1, `base part index should be ${i + 1}`);
  }
  for (let i = 0; i < res24.continuationParts.length; i++) {
    assert.equal(res24.continuationParts[i].partIndex, 11 + i, `continuation part index should be ${11 + i}`);
  }

  const allParts = [...res24.parts, ...res24.continuationParts];
  for (const part of allParts) {
    assert.ok(
      part.xmlContent.length <= HARD_GEMINI_CHAR_LIMIT,
      `${part.fileName} exceeds hard ceiling: ${part.xmlContent.length} > ${HARD_GEMINI_CHAR_LIMIT}`,
    );
    assert.equal(part.stats.charCount, part.xmlContent.length, 'stats.charCount matches xmlContent length');
  }

  const basePaths = res24.parts.flatMap((p) => extractFilePathsFromPartXml(p.xmlContent));
  const contPaths = res24.continuationParts.flatMap((p) => extractFilePathsFromPartXml(p.xmlContent));
  const baseSet = new Set(basePaths);
  const contSet = new Set(contPaths);

  assert.equal(baseSet.size, 10, 'base parts cover 10 files');
  assert.equal(contSet.size, 14, 'continuation parts cover 14 files');

  for (const path of baseSet) {
    assert.ok(!contSet.has(path), `disjoint violation: ${path} appears in both base and continuation parts`);
  }

  const unionSet = new Set([...baseSet, ...contSet]);
  assert.equal(unionSet.size, 24, 'union covers exactly 24 files');
  for (const file of files24) {
    assert.ok(unionSet.has(file.path), `missing file from union: ${file.path}`);
  }

  const part1Xml = res24.parts[0].xmlContent;
  assert.ok(part1Xml.includes('<truncation_notice>'), 'Part 1 must include <truncation_notice>');
  assert.ok(
    part1Xml.includes('14 omitted file(s) are pre-packed into 14 continuation part(s) (Parts 11-24)'),
    'truncation_notice must describe pre-packed continuation parts',
  );
  console.log('PASS: 24-part fixture emits conforming, disjoint, 100%-covered continuation parts (11..24)');
}

// 1.3: enableContinuation: true on a 55-part fixture caps continuationParts at MAX_CONTINUATION_PARTS = 40
{
  const files55 = makeUniformFiles(55, 70_000);
  const res55 = buildChunkedMixXml(makeChunkInput(files55, { enableContinuation: true }));

  assert.equal(res55.parts.length, 10, 'base parts capped at 10');
  assert.equal(res55.continuationParts.length, MAX_CONTINUATION_PARTS, 'continuationParts capped at 40');
  assert.equal(res55.continuationParts[0].partIndex, 11);
  assert.equal(res55.continuationParts[39].partIndex, 50);

  assert.ok(res55.truncation, 'truncation summary must be present');
  assert.equal(res55.truncation.continuationPartsCount, 40);
  assert.equal(res55.truncation.continuationFilesCount, 40);
  assert.ok(res55.truncation.unrecoverableFilesCount > 0, 'unrecoverableFilesCount > 0 when repository > 50 parts');
  assert.equal(res55.truncation.unrecoverableFilesCount, 5, '55 files - 10 base - 40 continuation = 5 unrecoverable');
  console.log(
    'PASS: 55-part fixture caps continuationParts at 40 (Parts 11..50) and reports unrecoverableFilesCount > 0',
  );
}

// 1.4: file_over_hard_limit (>100k single file) is never placed in continuationParts
{
  const normalFiles = makeUniformFiles(15, 70_000);
  const oversizedFile = {
    path: 'src/huge-file.ts',
    content: 'Z'.repeat(120_000),
  };
  const resMixed = buildChunkedMixXml(
    makeChunkInput([...normalFiles, oversizedFile], {
      enableContinuation: true,
    }),
  );

  assert.equal(resMixed.parts.length, 10);
  assert.equal(resMixed.continuationParts.length, 5);

  for (const part of resMixed.continuationParts) {
    assert.ok(!part.xmlContent.includes('src/huge-file.ts'), `oversized file in continuation part ${part.fileName}`);
  }
  for (const part of resMixed.parts) {
    assert.ok(
      !part.xmlContent.includes('<file path="src/huge-file.ts">'),
      `oversized file body emitted in part ${part.fileName}`,
    );
  }

  const omittedOversized = resMixed.truncation?.omittedFiles.find((f) => f.path === 'src/huge-file.ts');
  assert.ok(omittedOversized, 'huge file must be recorded in omittedFiles');
  assert.equal(omittedOversized.reason, 'file_over_hard_limit');
  assert.ok(
    (resMixed.truncation?.unrecoverableFilesCount ?? 0) > 0,
    'unrecoverableFilesCount accounts for oversized file',
  );
  console.log('PASS: file_over_hard_limit (>100k) is never placed in continuationParts');
}

// 1.5: Priority ranking and file line-budget enforcement
{
  const selectionUrl = await bundleModule('packages/edge-worker/src/modules/mixSelection.ts');
  const { rankFilesForOmission } = await import(selectionUrl);

  const sampleFiles = [
    {
      path: 'cf-gemini-git-bridge/src/index.ts',
      content: 'legacy',
      fileXml: '<file>legacy</file>',
    },
    {
      path: 'plans/00_MASTER_ROADMAP.md',
      content: 'plan',
      fileXml: '<file>plan</file>',
    },
    {
      path: 'scripts/worker-smoke.mjs',
      content: 'smoke',
      fileXml: '<file>smoke</file>',
    },
    {
      path: '.agents/rules/test.md',
      content: 'rule',
      fileXml: '<file>rule</file>',
    },
    {
      path: 'packages/edge-worker/src/index.ts',
      content: 'entry',
      fileXml: '<file>entry</file>',
    },
    { path: 'package.json', content: 'config', fileXml: '<file>config</file>' },
  ];

  const ranked = rankFilesForOmission(sampleFiles);
  const paths = ranked.map((f) => f.path);

  const ruleIdx = paths.indexOf('.agents/rules/test.md');
  const scriptIdx = paths.indexOf('scripts/worker-smoke.mjs');
  const planIdx = paths.indexOf('plans/00_MASTER_ROADMAP.md');
  const legacyIdx = paths.indexOf('cf-gemini-git-bridge/src/index.ts');

  assert.ok(ruleIdx !== -1 && scriptIdx !== -1 && planIdx !== -1 && legacyIdx !== -1, 'all test files found');
  assert.ok(ruleIdx < planIdx, '.agents/rules/* must rank ahead of plans/*');
  assert.ok(ruleIdx < legacyIdx, '.agents/rules/* must rank ahead of cf-gemini-git-bridge/*');
  assert.ok(scriptIdx < planIdx, 'scripts/* must rank ahead of plans/*');
  assert.ok(scriptIdx < legacyIdx, 'scripts/* must rank ahead of cf-gemini-git-bridge/*');

  // Line count assertions (< 500 lines, matching repo modularity ceiling)
  const fs = await import('node:fs');
  const mixChunkerLines = fs
    .readFileSync(path.join(ROOT, 'packages/edge-worker/src/modules/mixChunker.ts'), 'utf8')
    .split('\n').length;
  const hudStylesLines = fs
    .readFileSync(path.join(ROOT, 'packages/userscript-hud/src/ui/hudStylesAndDom.ts'), 'utf8')
    .split('\n').length;
  const hudMergeConfirmPath = path.join(ROOT, 'packages/userscript-hud/src/ui/hudMergeConfirm.ts');
  const hudMergeConfirmSrc = fs.readFileSync(hudMergeConfirmPath, 'utf8');
  const hudMergeConfirmLines = hudMergeConfirmSrc.split('\n').length;
  const hudMergeActionSrc = fs.readFileSync(
    path.join(ROOT, 'packages/userscript-hud/src/ui/hudMergeAction.ts'),
    'utf8',
  );
  const hudMergeActionLines = hudMergeActionSrc.split('\n').length;
  const hudDomSectionsLines = fs
    .readFileSync(path.join(ROOT, 'packages/userscript-hud/src/ui/hudDomSections.ts'), 'utf8')
    .split('\n').length;

  assert.ok(mixChunkerLines < 500, `mixChunker.ts must stay under 500 lines (got ${mixChunkerLines})`);
  assert.ok(hudStylesLines < 500, `hudStylesAndDom.ts must stay under 500 lines (got ${hudStylesLines})`);
  assert.ok(hudMergeConfirmLines < 500, `hudMergeConfirm.ts must stay under 500 lines (got ${hudMergeConfirmLines})`);
  assert.ok(hudMergeActionLines < 500, `hudMergeAction.ts must stay under 500 lines (got ${hudMergeActionLines})`);
  assert.ok(hudDomSectionsLines < 500, `hudDomSections.ts must stay under 500 lines (got ${hudDomSectionsLines})`);

  for (const [name, src] of [
    ['hudMergeConfirm.ts', hudMergeConfirmSrc],
    ['hudMergeAction.ts', hudMergeActionSrc],
  ]) {
    const stripped = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
    assert.ok(!/\.(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(stripped), `${name} must have zero innerHTML`);
    assert.ok(!/\bwindow\.confirm\b|\bconfirm\s*\(/.test(stripped), `${name} must have zero window.confirm`);
  }
  console.log(
    `PASS: priority tiers rank rules/scripts ahead of plans/legacy; LOC & Trusted-Types gate enforced (mixChunker.ts=${mixChunkerLines}L, hudStylesAndDom.ts=${hudStylesLines}L, hudMergeConfirm.ts=${hudMergeConfirmLines}L, hudMergeAction.ts=${hudMergeActionLines}L)`,
  );
}

// ============================================================================
// PART 2: Compact 4-Row HUD DOM, History Popover & Continuation Button
// ============================================================================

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
  dispatchEvent(e) {
    if (!e.target) e.target = this;
    if (e.type === 'click' && typeof this.onclick === 'function') this.onclick(e);
    for (const f of this.listeners.get(e.type) || []) f(e);
    if (this.parentNode && e.bubbles && !e._stopped) this.parentNode.dispatchEvent(e);
  }
  contains(n) {
    let c = n;
    while (c) {
      if (c === this) return true;
      c = c.parentNode;
    }
    return false;
  }
  attachShadow() {
    this.shadowRoot = new FakeElement('shadow-root');
    this.shadowRoot.parentNode = this;
    return this.shadowRoot;
  }
}

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = !!init.bubbles;
    this.target = null;
    this._stopped = false;
    this._composedPath = init.composedPath || null;
  }
  stopPropagation() {
    this._stopped = true;
  }
  composedPath() {
    return typeof this._composedPath === 'function'
      ? this._composedPath()
      : this._composedPath || (this.target ? [this.target] : []);
  }
}

class FakeKeyboardEvent extends FakeEvent {
  constructor(type, init = {}) {
    super(type, init);
    this.key = init.key || '';
  }
}

const docListeners = new Map();
globalThis.document = {
  body: new FakeElement('body'),
  createElement(tag) {
    return new FakeElement(tag);
  },
  getElementById(id) {
    return null;
  },
  addEventListener(t, f) {
    const a = docListeners.get(t) || [];
    a.push(f);
    docListeners.set(t, a);
  },
  removeEventListener(t, f) {
    const a = docListeners.get(t) || [];
    docListeners.set(
      t,
      a.filter((x) => x !== f),
    );
  },
  dispatchEvent(e) {
    if (!e.target) e.target = this;
    for (const f of docListeners.get(e.type) || []) f(e);
  },
  querySelector() {
    return null;
  },
  querySelectorAll() {
    return [];
  },
};
globalThis.Event = FakeEvent;
globalThis.KeyboardEvent = FakeKeyboardEvent;

const gmStore = new Map();
globalThis.GM_getValue = (key, def) => (gmStore.has(key) ? gmStore.get(key) : def);
globalThis.GM_setValue = (key, val) => gmStore.set(key, val);

const hudTreeUrl = await bundleModule('packages/userscript-hud/src/ui/hudDomTree.ts');
const { buildHudDomTree: createHudDom } = await import(hudTreeUrl);

const hudDropdownUrl = await bundleModule('packages/userscript-hud/src/ui/hudRepoHistoryDropdown.ts');
const { bindRepoHistoryDropdown } = await import(hudDropdownUrl);

const hudRenderUrl = await bundleModule('packages/userscript-hud/src/ui/hudRender.ts');
const { renderHudState } = await import(hudRenderUrl);

const hudBindingsUrl = await bundleModule('packages/userscript-hud/src/ui/hudConfigBindings.ts');
const { bindHudConfigInputs } = await import(hudBindingsUrl);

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

function findByClass(root, className) {
  return findDescendants(root, (node) => (node.className || '').split(/\s+/).includes(className));
}

function findByTag(root, tag) {
  return findDescendants(root, (node) => node.tagName === tag.toUpperCase());
}

// 2.1: Single-row containers exist and standalone <select> is absent
{
  const config = {
    owner: 'testowner',
    repo: 'testrepo',
    branch: 'main',
    targetBranch: '',
    workerUrl: 'https://edge.example.com',
    workerSecret: 'secret123',
    includePaths: ['src/'],
    maxChunkChars: 85000,
    includeRecentCommits: false,
  };
  const state = {
    status: 'IDLE',
    statusMessage: 'Ready',
    headOid: '',
    retryCount: 0,
    harvestedPatches: [],
    continuationQueue: [],
  };

  const dom = createHudDom(config, state);

  const repoOwnerGrids = findByClass(dom.host, 'hud-repo-owner-grid');
  assert.equal(repoOwnerGrids.length, 1, 'single-row container .hud-repo-owner-grid must exist');

  assert.equal(findByClass(dom.host, 'hud-account-worker-grid').length, 0, '.hud-account-worker-grid must be removed');
  assert.equal(findByClass(dom.host, 'hud-account-btns').length, 0, 'account switcher buttons must be removed');
  assert.equal(findByClass(dom.host, 'hud-account-hint').length, 0, 'foreign-owner account hint must be removed');
  assert.ok(dom.workerUrlInput, 'workerUrlInput must remain present');

  const togglesRows = findByClass(dom.host, 'hud-toggles-row');
  assert.equal(togglesRows.length, 1, 'single-row container .hud-toggles-row must exist');

  const selects = findByTag(dom.host, 'select');
  assert.equal(
    selects.length,
    1,
    'only the compact inline .hud-merge-bump-select may exist (no standalone repo-history <select>)',
  );
  assert.ok(
    (selects[0].className || '').split(/\s+/).includes('hud-merge-bump-select'),
    'the single <select> in HUD DOM must be .hud-merge-bump-select',
  );

  // Compact branch row controls: neutral ← adopt button, icon-only accented 🔀 button, inline confirm bar below branch grid
  const adoptBtns = findByClass(dom.host, 'hud-target-adopt-btn');
  const mergeBtns = findByClass(dom.host, 'hud-merge-btn');
  const confirmBars = findByClass(dom.host, 'hud-merge-confirm-bar');
  assert.equal(adoptBtns.length, 1, 'neutral .hud-target-adopt-btn must exist in compact branch row');
  assert.equal(adoptBtns[0].textContent, '←');
  assert.equal(mergeBtns.length, 1, 'accented icon-only .hud-merge-btn must exist');
  assert.equal(mergeBtns[0].textContent, '🔀');
  assert.ok(
    !(mergeBtns[0].className || '').split(/\s+/).includes('hud-target-adopt-btn'),
    'merge button styling class must stay visually distinct from neutral adopt button',
  );
  assert.equal(confirmBars.length, 1, 'inline .hud-merge-confirm-bar must exist below branch row');
  assert.equal(confirmBars[0].style.display, 'none', 'inline confirm bar starts hidden');
  const branchGrids = findByClass(dom.host, 'hud-branch-grid');
  assert.equal(branchGrids.length, 1);
  const bodyChildren = branchGrids[0].parentNode.children;
  assert.equal(
    bodyChildren.indexOf(confirmBars[0]),
    bodyChildren.indexOf(branchGrids[0]) + 1,
    'inline confirm bar must sit directly below .hud-branch-grid',
  );
  console.log(
    'PASS: 4-row compact HUD containers, compact branch row (← + narrow bump + 🔀), and inline confirm bar verified',
  );
}

// 2.2: repoHistoryBtn opens/closes repoHistoryMenu, item selection updates state, Escape closes menu
{
  const historyEntries = [
    {
      owner: 'histowner',
      repo: 'histrepo',
      branch: 'feat/test',
      targetBranch: 'target-main',
    },
  ];
  gmStore.set('repo_history_v1', JSON.stringify(historyEntries));

  const config = {
    owner: 'currentowner',
    repo: 'currentrepo',
    branch: 'main',
    targetBranch: '',
    workerUrl: 'https://edge.example.com',
    workerSecret: 'secret',
    includePaths: [],
    maxChunkChars: 85000,
    includeRecentCommits: false,
  };
  const state = {
    status: 'IDLE',
    statusMessage: 'Ready',
    headOid: HEAD_OID,
    retryCount: 0,
    harvestedPatches: [],
    continuationQueue: [],
  };

  const dom = createHudDom(config, state);

  let resetOidCalled = false;
  let resetOidReason = '';
  const resetPatchOidState = (reason) => {
    resetOidCalled = true;
    resetOidReason = reason;
    state.headOid = '';
  };
  const clearTargetOidState = () => {};
  const renderState = () => {};

  bindRepoHistoryDropdown({
    dom,
    config,
    state,
    resetPatchOidState,
    clearTargetOidState,
    renderState,
  });

  // Initially closed
  assert.equal(dom.repoHistoryMenu.style.display, 'none');

  // Toggle open
  dom.repoHistoryBtn.onclick(new FakeEvent('click', { bubbles: true }));
  assert.equal(dom.repoHistoryMenu.style.display, 'flex', 'menu opens on button click');
  assert.equal(dom.repoHistoryBtn.getAttribute('aria-expanded'), 'true');

  // Toggle close
  dom.repoHistoryBtn.onclick(new FakeEvent('click', { bubbles: true }));
  assert.equal(dom.repoHistoryMenu.style.display, 'none', 'menu closes on second button click');
  assert.equal(dom.repoHistoryBtn.getAttribute('aria-expanded'), 'false');

  // Open again, then close via Escape
  dom.repoHistoryBtn.onclick(new FakeEvent('click', { bubbles: true }));
  assert.equal(dom.repoHistoryMenu.style.display, 'flex');
  globalThis.document.dispatchEvent(new FakeKeyboardEvent('keydown', { key: 'Escape' }));
  assert.equal(dom.repoHistoryMenu.style.display, 'none', 'Escape key closes open repo history menu');

  // Open again, verify container click does not dismiss but outside click does
  dom.repoHistoryBtn.onclick(new FakeEvent('click', { bubbles: true }));
  assert.equal(dom.repoHistoryMenu.style.display, 'flex');

  const menuContainerClick = new FakeEvent('click', {
    bubbles: true,
    composedPath: [dom.repoHistoryMenu, dom.shadowRoot, dom.host],
  });
  menuContainerClick.target = dom.repoHistoryMenu;
  globalThis.document.dispatchEvent(menuContainerClick);
  assert.equal(
    dom.repoHistoryMenu.style.display,
    'flex',
    'container click inside repoHistoryMenu must not dismiss menu',
  );

  const outsideClick = new FakeEvent('click', {
    bubbles: true,
    composedPath: [globalThis.document.body],
  });
  outsideClick.target = globalThis.document.body;
  globalThis.document.dispatchEvent(outsideClick);
  assert.equal(dom.repoHistoryMenu.style.display, 'none', 'outside click closes repo history menu');

  // Open again, select item from menu
  dom.repoHistoryBtn.onclick(new FakeEvent('click', { bubbles: true }));
  assert.equal(dom.repoHistoryMenu.style.display, 'flex');
  assert.equal(dom.repoHistoryMenu.children.length, 1, 'history menu has 1 item button');

  const itemBtn = dom.repoHistoryMenu.children[0];
  itemBtn.onclick(new FakeEvent('click', { bubbles: true }));

  assert.equal(config.owner, 'histowner', 'selecting item updates config.owner');
  assert.equal(config.repo, 'histowner/histrepo', 'selecting item updates config.repo');
  assert.equal(config.branch, 'feat/test', 'selecting item updates config.branch');
  assert.equal(config.targetBranch, 'target-main', 'selecting item updates config.targetBranch');

  assert.equal(dom.ownerInput.value, 'histowner', 'dom.ownerInput reflects selected item');
  assert.equal(dom.repoInput.value, 'histowner/histrepo', 'dom.repoInput reflects selected item');
  assert.equal(dom.branchInput.value, 'feat/test', 'dom.branchInput reflects selected item');
  assert.equal(dom.targetBranchInput.value, 'target-main', 'dom.targetBranchInput reflects selected item');

  assert.equal(resetOidCalled, true, 'resetPatchOidState must be triggered on repo switch');
  assert.ok(resetOidReason.includes('histrepo'), 'reset reason names selected repo');
  assert.equal(dom.repoHistoryMenu.style.display, 'none', 'menu closes after selecting item');
  console.log('PASS: repoHistory popover toggle, Escape dismissal, and selection updates state and resets OID');
}

// 2.3: continueMixBtn dynamic visibility and label advancement
{
  const config = {
    owner: 'acme',
    repo: 'project',
    branch: 'main',
    targetBranch: '',
    workerUrl: 'https://edge.example.com',
    workerSecret: 'secret',
    includePaths: [],
    maxChunkChars: 85000,
    includeRecentCommits: false,
  };
  const state = {
    status: 'IDLE',
    statusMessage: 'Ready',
    headOid: HEAD_OID,
    retryCount: 0,
    harvestedPatches: [],
    continuationQueue: [],
  };

  const dom = createHudDom(config, state);

  // Hidden when queue is empty
  renderHudState({
    dom,
    state,
    config,
    updateState: () => {},
    onApplyPatch: () => {},
  });
  assert.equal(dom.continueMixBtn.style.display, 'none', 'continueMixBtn stays hidden when continuationQueue is empty');

  // Queue 14 parts (indexed 11..24)
  state.continuationQueue = Array.from({ length: 14 }, (_, i) => ({
    partIndex: 11 + i,
    totalParts: 24,
    fileName: `repo-mix.part${11 + i}.txt`,
    xmlContent: `<test part="${11 + i}"/>`,
    stats: { fileCount: 1, estimatedTokens: 10, charCount: 40 },
  }));

  renderHudState({
    dom,
    state,
    config,
    updateState: () => {},
    onApplyPatch: () => {},
  });
  assert.equal(
    dom.continueMixBtn.style.display,
    'inline-flex',
    'continueMixBtn visible when continuationQueue has parts',
  );
  assert.equal(dom.continueMixBtn.textContent, '⏭️ Parts 11–20', 'label reflects first batch of 10 (11..20)');

  // Advance by slicing 10 parts (leaving 4 parts indexed 21..24)
  state.continuationQueue = state.continuationQueue.slice(10);
  assert.equal(state.continuationQueue.length, 4);

  renderHudState({
    dom,
    state,
    config,
    updateState: () => {},
    onApplyPatch: () => {},
  });
  assert.equal(dom.continueMixBtn.style.display, 'inline-flex', 'continueMixBtn remains visible for remaining parts');
  assert.equal(dom.continueMixBtn.textContent, '⏭️ Parts 21–24', 'label advances to Parts 21–24');

  // Slice remaining parts
  state.continuationQueue = state.continuationQueue.slice(4);
  assert.equal(state.continuationQueue.length, 0);

  renderHudState({
    dom,
    state,
    config,
    updateState: () => {},
    onApplyPatch: () => {},
  });
  assert.equal(dom.continueMixBtn.style.display, 'none', 'continueMixBtn hidden when continuationQueue becomes empty');
  console.log('PASS: continueMixBtn displays ⏭️ Parts 11–20, advances to ⏭️ Parts 21–24, and hides when empty');
}

// 2.4: dom.repoInput.onchange writes sanitized owner/repo back to dom.repoInput.value
{
  const config = {
    owner: 'acme',
    repo: 'project',
    branch: 'main',
    targetBranch: '',
    workerUrl: 'https://edge.example.com',
    workerSecret: 'secret',
    includePaths: [],
    maxChunkChars: 85000,
    includeRecentCommits: false,
  };
  const state = {
    headOid: HEAD_OID,
    targetHeadOid: null,
    targetHeadBranch: null,
  };
  const dom = createHudDom(config, {
    status: 'IDLE',
    statusMessage: 'Ready',
    headOid: HEAD_OID,
    retryCount: 0,
    harvestedPatches: [],
    continuationQueue: [],
  });

  bindHudConfigInputs({
    dom,
    config,
    state,
    resetPatchOidState: () => {},
    clearTargetOidState: () => {},
    renderState: () => {},
  });

  dom.repoInput.value = ' https://github.com/my-org/my-new-repo ';
  dom.repoInput.onchange();
  assert.equal(
    dom.repoInput.value,
    'my-org/my-new-repo',
    'dom.repoInput.value must be updated with sanitized owner/repo',
  );
  assert.equal(config.repo, 'my-org/my-new-repo', 'config.repo must be updated with sanitized owner/repo');
  console.log('PASS: dom.repoInput.onchange writes sanitized owner/repo back to dom.repoInput.value');
}

// 2.5: Repo history global key, legacy account1_* read fallback & flat storage
{
  const historyUrl = await bundleModule('packages/userscript-hud/src/services/repoHistory.ts');
  const { pushRepoHistory, loadRepoHistory } = await import(historyUrl);
  const storageUrl = await bundleModule('packages/userscript-hud/src/services/storage.ts');
  const { loadHudConfig, saveHudConfig } = await import(storageUrl);

  gmStore.clear();
  gmStore.set('repo_history_v1_account1', JSON.stringify([{ owner: 'LegacyOrg', repo: 'LegacyRepo', branch: 'main' }]));
  const migratedHistory = loadRepoHistory();
  assert.equal(migratedHistory.length, 1, 'loadRepoHistory falls back to legacy repo_history_v1_account1');
  assert.equal(migratedHistory[0].repo, 'LegacyRepo');

  gmStore.clear();
  pushRepoHistory({ owner: 'MyOrg', repo: 'MyOrg/MyRepo', branch: 'Main' });
  pushRepoHistory({ owner: '', repo: 'myorg/myrepo', branch: 'main' });
  const history = loadRepoHistory();
  assert.equal(history.length, 1, 'case-insensitive dedupe must collapse MyOrg/MyRepo and myorg/myrepo into 1 entry');
  assert.equal(history[0].owner, 'myorg', 'owner is correctly derived or preserved lowercase');
  assert.equal(history[0].repo, 'myrepo', 'repo is normalized to pure repo name');
  assert.ok(gmStore.has('repo_history_v1'), 'repo history writes to single global key');

  gmStore.clear();
  gmStore.set('account1_worker_url', 'https://legacy-acc1.workers.dev');
  gmStore.set('account1_worker_secret', 'legacy-secret');
  gmStore.set('account1_owner', 'legacyOwner');
  gmStore.set('account1_owner_repo', 'legacyOwner/legacyRepo');
  gmStore.set('account1_branch', 'legacy-branch');
  gmStore.set('account1_target_branch', 'legacy-target');
  const loadedLegacy = loadHudConfig();
  assert.equal(loadedLegacy.workerUrl, 'https://legacy-acc1.workers.dev');
  assert.equal(loadedLegacy.workerSecret, 'legacy-secret');
  assert.equal(loadedLegacy.owner, 'legacyOwner');
  assert.equal(loadedLegacy.repo, 'legacyOwner/legacyRepo');
  assert.equal(loadedLegacy.branch, 'legacy-branch');
  assert.equal(loadedLegacy.targetBranch, 'legacy-target');

  saveHudConfig({
    workerUrl: 'https://flat.workers.dev',
    workerSecret: 'flat-secret',
  });
  assert.equal(gmStore.get('worker_url'), 'https://flat.workers.dev', 'saveHudConfig writes flat worker_url');
  assert.equal(gmStore.get('worker_secret'), 'flat-secret', 'saveHudConfig writes flat worker_secret');
  assert.equal(
    gmStore.get('account1_worker_url'),
    'https://legacy-acc1.workers.dev',
    'saveHudConfig does not mutate legacy account1_* keys',
  );
  assert.equal(
    loadHudConfig().workerUrl,
    'https://flat.workers.dev',
    'flat key takes precedence over legacy account1_* key',
  );
  console.log('PASS: repo history global key, case-insensitive dedupe, and flat storage with account1_* fallback');
}

console.log('Multi-turn mix continuation & compact HUD layout suite: PASS');

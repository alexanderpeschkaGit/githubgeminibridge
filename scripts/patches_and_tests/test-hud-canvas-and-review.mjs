#!/usr/bin/env node
/**
 * Regression Suite: Plan 20 — Canvas Harvester Split, Reload-Safe Revision-Pending Recovery,
 * Shared Review Scope, Unified Holistic Apply All, Worker Status Handling & Trusted Types Hygiene.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureBuiltBundle, resolveEsbuild } from './ts-loader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const esbuild = resolveEsbuild(ROOT);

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

/* ---------------------------- minimal DOM shim ---------------------------- */

const NOT_PSEUDO = ':not(';

function splitTopLevel(selector) {
  const parts = [];
  let depth = 0;
  let current = '';
  for (const char of selector) {
    if (char === '[' || char === '(') depth++;
    if (char === ']' || char === ')') depth--;
    if (char === ',' && depth === 0) {
      parts.push(current.trim());
      current = '';
      continue;
    }
    current += char;
  }
  if (current.trim()) parts.push(current.trim());
  return parts;
}

function readBalanced(text, startIndex) {
  let depth = 0;
  for (let index = startIndex; index < text.length; index++) {
    if (text[index] === '(') depth++;
    else if (text[index] === ')') {
      depth--;
      if (depth === 0) return { inner: text.slice(startIndex + 1, index), end: index };
    }
  }
  throw new Error(`unbalanced selector: ${text}`);
}

function readIdentifier(text, startIndex) {
  let index = startIndex;
  while (index < text.length && /[A-Za-z0-9_-]/.test(text[index])) index++;
  return { value: text.slice(startIndex, index), end: index };
}

function matchesAttribute(element, inner) {
  const match = inner.match(/^([A-Za-z0-9_-]+)(?:(\*=|=)"?([^"]*)"?)?(?:\s+([iI]))?$/);
  if (!match) throw new Error(`unsupported attribute selector: [${inner}]`);
  const [, name, operator, expected, caseFlag] = match;
  const actual = name === 'class' ? element.className || element.getAttribute(name) : element.getAttribute(name);
  if (!operator) return actual !== null && actual !== '';
  if (actual === null) return false;
  const a = caseFlag ? String(actual).toLowerCase() : String(actual);
  const b = caseFlag ? String(expected).toLowerCase() : String(expected);
  return operator === '*=' ? a.includes(b) : a === b;
}

function matchesCompound(element, compound) {
  let index = 0;
  if (compound === '*') return true;
  while (index < compound.length) {
    const char = compound[index];
    if (char === '.') {
      const { value, end } = readIdentifier(compound, index + 1);
      const classes = String(element.className || '')
        .split(/\s+/)
        .filter(Boolean);
      if (!classes.includes(value)) return false;
      index = end;
    } else if (char === '#') {
      const { value, end } = readIdentifier(compound, index + 1);
      if (element.id !== value) return false;
      index = end;
    } else if (char === '[') {
      const close = compound.indexOf(']', index);
      if (!matchesAttribute(element, compound.slice(index + 1, close))) return false;
      index = close + 1;
    } else if (compound.startsWith(NOT_PSEUDO, index)) {
      const { inner, end } = readBalanced(compound, index + NOT_PSEUDO.length - 1);
      if (matchesCompound(element, inner)) return false;
      index = end + 1;
    } else if (/[A-Za-z]/.test(char)) {
      const { value, end } = readIdentifier(compound, index);
      if (element.tagName !== value.toUpperCase()) return false;
      index = end;
    } else {
      index++;
    }
  }
  return true;
}

function matchesSelector(element, selector) {
  return splitTopLevel(selector).some((compound) => matchesCompound(element, compound));
}

class FakeClassList {
  constructor(el) {
    this.el = el;
  }
  _tokens() {
    return (this.el.className || '').split(/\s+/).filter(Boolean);
  }
  _set(tokens) {
    this.el.className = Array.from(new Set(tokens)).join(' ');
  }
  contains(cls) {
    return this._tokens().includes(cls);
  }
  add(...names) {
    this._set([...this._tokens(), ...names]);
  }
  remove(...names) {
    this._set(this._tokens().filter((t) => !names.includes(t)));
  }
  toggle(cls, force) {
    const has = this.contains(cls);
    const shouldHave = force === undefined ? !has : Boolean(force);
    if (shouldHave) this.add(cls);
    else this.remove(cls);
    return shouldHave;
  }
}

class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName.toUpperCase();
    this.ownerDocument = ownerDocument;
    this.attributes = new Map();
    this.children = [];
    this.parentElement = null;
    this.parentNode = null;
    this.style = {
      cssText: '',
      display: '',
      position: '',
      top: '',
      right: '',
      left: '',
      bottom: '',
      color: '',
    };
    this.className = '';
    this.classList = new FakeClassList(this);
    this.id = '';
    this.title = '';
    this.type = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.onclick = null;
    this.onchange = null;
    this.oninput = null;
    this._text = '';
    this.shadowRoot = null;
    this.adoptedStyleSheets = [];
    this.isConnected = false;
  }

  get textContent() {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((child) => child.textContent).join('');
  }

  set textContent(value) {
    this._text = String(value);
    this.children = [];
  }

  get previousElementSibling() {
    if (!this.parentElement) return null;
    const siblings = this.parentElement.children;
    const index = siblings.indexOf(this);
    return index > 0 ? siblings[index - 1] : null;
  }

  getAttribute(name) {
    if (name === 'id' && this.id) return this.id;
    return this.attributes.has(name) ? this.attributes.get(name) : null;
  }

  hasAttribute(name) {
    return this.getAttribute(name) !== null;
  }

  setAttribute(name, value) {
    const str = String(value);
    if (name === 'id') this.id = str;
    if (name === 'class') this.className = str;
    this.attributes.set(name, str);
  }

  removeAttribute(name) {
    if (name === 'id') this.id = '';
    this.attributes.delete(name);
  }

  appendChild(child) {
    child.parentElement = this;
    child.parentNode = this;
    child.isConnected = true;
    this.children.push(child);
    return child;
  }

  append(...nodes) {
    for (const node of nodes) {
      if (typeof node === 'string') {
        this._text += node;
      } else if (node) {
        this.appendChild(node);
      }
    }
  }

  insertBefore(child, reference) {
    const index = this.children.indexOf(reference);
    child.parentElement = this;
    child.parentNode = this;
    child.isConnected = true;
    if (index === -1) this.children.push(child);
    else this.children.splice(index, 0, child);
    return child;
  }

  remove() {
    if (!this.parentElement) return;
    const idx = this.parentElement.children.indexOf(this);
    if (idx >= 0) this.parentElement.children.splice(idx, 1);
    this.parentElement = null;
    this.parentNode = null;
    this.isConnected = false;
  }

  contains(node) {
    if (node === this) return true;
    return this.children.some((child) => child.contains(node));
  }

  matches(selector) {
    return matchesSelector(this, selector);
  }

  closest(selector) {
    let current = this;
    while (current) {
      if (current.matches(selector)) return current;
      current = current.parentElement;
    }
    return null;
  }

  querySelectorAll(selector) {
    const found = [];
    const walk = (element) => {
      for (const child of element.children) {
        if (matchesSelector(child, selector)) found.push(child);
        walk(child);
      }
    };
    walk(this);
    return found;
  }

  querySelector(selector) {
    return this.querySelectorAll(selector)[0] || null;
  }

  attachShadow() {
    this.shadowRoot = new FakeElement('shadow-root', this.ownerDocument);
    return this.shadowRoot;
  }

  getBoundingClientRect() {
    return {
      left: 100,
      top: 72,
      right: 200,
      bottom: 104,
      width: 100,
      height: 32,
    };
  }

  addEventListener() {}
  removeEventListener() {}
}

class FakeDocument {
  constructor() {
    this.documentElement = new FakeElement('html', this);
    this.documentElement.isConnected = true;
    this.body = new FakeElement('body', this);
    this.head = new FakeElement('head', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }

  createElement(tagName) {
    return new FakeElement(tagName, this);
  }

  getElementById(id) {
    return this.documentElement.querySelector(`#${id}`);
  }

  querySelectorAll(selector) {
    return this.documentElement.querySelectorAll(selector);
  }

  querySelector(selector) {
    return this.documentElement.querySelector(selector);
  }

  addEventListener() {}
  removeEventListener() {}
}

function setupEnv({ origin = 'https://gemini.google.com', pathname = '/app/chat-plan20' } = {}) {
  const store = new Map();
  const doc = new FakeDocument();
  globalThis.document = doc;
  globalThis.window = {
    location: {
      origin,
      pathname,
      hostname: new URL(origin).hostname,
      href: origin + pathname,
    },
    innerWidth: 1280,
    innerHeight: 800,
    addEventListener() {},
    removeEventListener() {},
    confirm: () => true,
    prompt: () => null,
  };
  globalThis.localStorage = {
    getItem: (k) => (store.has(k) ? store.get(k) : null),
    setItem: (k, v) => store.set(k, String(v)),
    removeItem: (k) => store.delete(k),
    clear: () => store.clear(),
  };
  globalThis.GM_getValue = (key, def) => {
    const full = 'gm_' + key;
    return store.has(full) ? store.get(full) : def;
  };
  globalThis.GM_setValue = (key, val) => {
    store.set('gm_' + key, String(val));
  };
  globalThis.GM_info = { script: { version: '0.80.42' } };
  globalThis.MutationObserver = class {
    constructor(cb) {
      this.callback = cb;
    }
    observe() {}
    disconnect() {}
  };
  globalThis.requestAnimationFrame = (cb) => {
    cb(0);
    return 1;
  };
  globalThis.fetch = async (url) => {
    if (String(url || '').includes('/releases/latest/download/gemini-bridge.user.js')) {
      return new Response('// ==UserScript==\n// @version 0.0.0\n// ==/UserScript==\n', { status: 200 });
    }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  return { doc, store };
}

/* ========================================================================== */
/* Case 1: Canvas Harvester Split & Scoping (harvesterCanvas.ts)              */
/* ========================================================================== */
{
  const { doc } = setupEnv();
  const canvasModUrl = await bundleModule('packages/userscript-hud/src/dom/harvesterCanvas.ts');
  const { processCanvasCards } = await import(canvasModUrl);

  // 1a. Generic Export / Export to Docs buttons OUTSIDE Canvas containers are completely ignored
  const outerToolbar = doc.createElement('div');
  const outerExport = doc.createElement('button');
  outerExport.textContent = 'Export to Docs';
  const outerPlainExport = doc.createElement('button');
  outerPlainExport.textContent = 'Export';
  outerToolbar.appendChild(outerExport);
  outerToolbar.appendChild(outerPlainExport);
  doc.body.appendChild(outerToolbar);

  // 1b. Canvas container with non-export buttons, Docs/Sheets exports, and a valid V2 JSON Canvas card
  const canvasV2 = doc.createElement('immersive-editor');
  const toolbarV2 = doc.createElement('div');
  const copyBtn = doc.createElement('button');
  copyBtn.textContent = 'Copy';
  const docsBtn = doc.createElement('button');
  docsBtn.textContent = 'Export to Docs';
  const sheetsBtn = doc.createElement('button');
  sheetsBtn.setAttribute('aria-label', 'In Google Tabellen exportieren');
  const exportCodeBtn = doc.createElement('button');
  exportCodeBtn.textContent = 'Export';
  toolbarV2.appendChild(copyBtn);
  toolbarV2.appendChild(docsBtn);
  toolbarV2.appendChild(sheetsBtn);
  toolbarV2.appendChild(exportCodeBtn);
  const editorSurfaceV2 = doc.createElement('div');
  editorSurfaceV2.setAttribute('contenteditable', 'true');
  editorSurfaceV2.textContent = JSON.stringify({
    commitMessage: 'feat(canvas): apply V2 json patch',
    patches: [
      {
        path: 'src/canvasFeature.ts',
        action: 'modify',
        blocks: [{ search: 'a', replace: 'b' }],
      },
    ],
  });
  canvasV2.appendChild(toolbarV2);
  canvasV2.appendChild(editorSurfaceV2);
  doc.body.appendChild(canvasV2);

  // 1c. Pathless Canvas card — must leave path === '' (NEVER 'canvas-update.md')
  const canvasPathless = doc.createElement('canvas-panel');
  const toolbarPathless = doc.createElement('div');
  const exportPathlessBtn = doc.createElement('button');
  exportPathlessBtn.textContent = 'Exportieren';
  toolbarPathless.appendChild(exportPathlessBtn);
  const codeSurfacePathless = doc.createElement('pre');
  codeSurfacePathless.textContent = 'export const hello = "world";\n';
  canvasPathless.appendChild(toolbarPathless);
  canvasPathless.appendChild(codeSurfacePathless);
  doc.body.appendChild(canvasPathless);

  // 1d. Canvas container with NO dedicated editor surface (only toolbar chrome) — must abort cleanly
  const canvasNoEditor = doc.createElement('code-immersive-panel');
  const toolbarNoEditor = doc.createElement('div');
  const exportNoEditorBtn = doc.createElement('button');
  exportNoEditorBtn.textContent = 'Export';
  toolbarNoEditor.appendChild(exportNoEditorBtn);
  canvasNoEditor.appendChild(toolbarNoEditor);
  doc.body.appendChild(canvasNoEditor);

  const applied = [];
  processCanvasCards((patch) => applied.push(patch));

  // Verify outside-canvas buttons were never touched
  assert.equal(
    outerToolbar.querySelectorAll('.ggb-canvas-btn').length,
    0,
    'outer generic export buttons receive no push button',
  );
  assert.equal(outerExport.getAttribute('data-ggh-canvas-processed'), null, 'outer buttons are not even scanned');
  assert.equal(
    outerPlainExport.getAttribute('data-ggh-canvas-processed'),
    null,
    'outer plain export buttons are not scanned',
  );

  // Verify non-export and excluded export buttons inside Canvas ARE stamped processed on first pass
  assert.equal(
    copyBtn.getAttribute('data-ggh-canvas-processed'),
    'true',
    'non-export button inside Canvas is stamped processed immediately',
  );
  assert.equal(
    docsBtn.getAttribute('data-ggh-canvas-processed'),
    'true',
    'Export to Docs inside Canvas is stamped processed',
  );
  assert.equal(
    sheetsBtn.getAttribute('data-ggh-canvas-processed'),
    'true',
    'In Google Tabellen inside Canvas is stamped processed',
  );

  // Only one push button per eligible Canvas toolbar
  assert.equal(toolbarV2.querySelectorAll('.ggb-canvas-btn').length, 1, 'V2 Canvas toolbar gets exactly 1 push button');
  assert.equal(
    toolbarPathless.querySelectorAll('.ggb-canvas-btn').length,
    1,
    'pathless Canvas toolbar gets exactly 1 push button',
  );

  // Re-running processCanvasCards adds no duplicates
  processCanvasCards((patch) => applied.push(patch));
  assert.equal(
    toolbarV2.querySelectorAll('.ggb-canvas-btn').length,
    1,
    'repeated scan adds no duplicate Canvas button',
  );

  // Click V2 JSON Canvas button
  toolbarV2.querySelector('.ggb-canvas-btn').onclick({ preventDefault() {}, stopPropagation() {} });
  assert.equal(applied.length, 1, 'V2 JSON Canvas card emits a patch on click');
  assert.equal(applied[0].mode, 'v2_json', 'V2 JSON Canvas card parses as mode v2_json');
  assert.equal(applied[0].commitMessage, 'feat(canvas): apply V2 json patch');
  assert.equal(applied[0].payload.patches[0].path, 'src/canvasFeature.ts');

  // Click pathless Canvas button
  toolbarPathless.querySelector('.ggb-canvas-btn').onclick({ preventDefault() {}, stopPropagation() {} });
  assert.equal(applied.length, 2, 'pathless Canvas card emits a patch on click');
  assert.equal(
    applied[1].payload.patches[0].path,
    '',
    'pathless Canvas card keeps path empty (never invents canvas-update.md)',
  );
  assert.ok(!JSON.stringify(applied[1]).includes('canvas-update.md'), 'canvas-update.md is never invented');

  // Click no-editor Canvas button — must NOT capture toolbar chrome
  toolbarNoEditor.querySelector('.ggb-canvas-btn').onclick({ preventDefault() {}, stopPropagation() {} });
  assert.equal(
    applied.length,
    2,
    'Canvas container without editor content aborts cleanly without emitting toolbar chrome',
  );

  console.log(
    'PASS: Case 1 — Canvas harvester scoping, non-export stamping, V2 JSON parsing, and zero canvas-update.md',
  );
}

/* ========================================================================== */
/* Case 2: Shared buildHudReviewScope (profile + canonical owner/repo)        */
/* ========================================================================== */
{
  setupEnv({ pathname: '/app/scope-check' });
  const reviewUrl = await bundleModule('packages/userscript-hud/src/services/patchReviewStore.ts');
  const { buildHudReviewScope, buildReviewScopeKey } = await import(reviewUrl);

  const baseConfig = {
    workerUrl: 'https://edge.example.com',
    workerSecret: 'sec',
    owner: 'alexanderpeschkaGit',
    repo: 'Portfolio',
    branch: 'main',
    targetBranch: 'preview',
    includePaths: [],
    includeFiles: [],
    persistToGitHub: false,
    maxChunkChars: 85000,
    includeRecentCommits: false,
    onlyLastCommits: false,
    lastCommitsCount: 30,
    includeDiffs: true,
    includeRelatedFiles: false,
    disableRepomixIgnore: false,
    disableRepomixIgnoreCf: false,
  };

  const bareScope = buildHudReviewScope(baseConfig);
  const fullScope = buildHudReviewScope({
    ...baseConfig,
    repo: 'alexanderpeschkaGit/Portfolio',
  });
  assert.equal(bareScope.profileKey, 'default', 'uses single-account default profileKey');
  assert.equal(
    bareScope.repoFullName,
    'alexanderpeschkaGit/Portfolio',
    'canonicalizes bare repo via formatFullRepoName',
  );
  assert.equal(
    buildReviewScopeKey(bareScope),
    buildReviewScopeKey(fullScope),
    'bare repo + owner and full owner/repo produce identical review scope keys',
  );

  const otherRepoScope = buildHudReviewScope({
    ...baseConfig,
    repo: 'alexanderpeschkaGit/OtherRepo',
  });
  assert.equal(otherRepoScope.profileKey, 'default', 'always uses default profileKey in single-account mode');
  assert.notEqual(
    buildReviewScopeKey(otherRepoScope),
    buildReviewScopeKey(bareScope),
    'different repositories produce isolated review scope keys',
  );

  console.log('PASS: Case 2 — buildHudReviewScope uses default profileKey and canonical owner/repo');
}

/* ========================================================================== */
/* Case 3: Reload-Safe Parked revision-pending Restoration & Replacement      */
/* ========================================================================== */
{
  setupEnv({ pathname: '/app/reload-parked-test' });
  globalThis.GM_setValue('worker_url', 'https://edge.example.com');
  globalThis.GM_setValue('worker_secret', 'sec');
  globalThis.GM_setValue('owner', 'alexanderpeschkaGit');
  globalThis.GM_setValue('owner_repo', 'alexanderpeschkaGit/DemoRepo');
  globalThis.GM_setValue('branch', 'main');
  globalThis.GM_setValue('target_branch', '');

  const reviewUrl = await bundleModule('packages/userscript-hud/src/services/patchReviewStore.ts');
  const shadowHudUrl = await bundleModule('packages/userscript-hud/src/ui/shadowHud.ts');
  const patchQueueUrl = await bundleModule('packages/userscript-hud/src/services/patchQueue.ts');
  const { buildHudReviewScope, isRevisionPending, markRevisionPending } = await import(reviewUrl);
  const { mountShadowHud } = await import(shadowHudUrl);
  const { activeQueue } = await import(patchQueueUrl);

  const parkedPatch = {
    id: 'patch-parked-reload-1',
    mode: 'v2_json',
    commitMessage: 'fix: broken import',
    payload: {
      commitMessage: 'fix: broken import',
      patches: [
        {
          path: 'src/broken.ts',
          action: 'modify',
          blocks: [{ search: 'old', replace: 'new' }],
        },
      ],
    },
    timestamp: '10:00:00',
  };

  // Persist revision-pending marker BEFORE mounting (simulates state surviving a page reload)
  const preReloadScope = buildHudReviewScope({
    workerUrl: 'https://edge.example.com',
    workerSecret: 'sec',
    owner: 'alexanderpeschkaGit',
    repo: 'DemoRepo',
    branch: 'main',
    targetBranch: '',
    includePaths: [],
    includeFiles: [],
    persistToGitHub: false,
    maxChunkChars: 85000,
    includeRecentCommits: false,
    onlyLastCommits: false,
    lastCommitsCount: 30,
    includeDiffs: true,
    includeRelatedFiles: false,
    disableRepomixIgnore: false,
    disableRepomixIgnoreCf: false,
  });
  markRevisionPending(parkedPatch.id, preReloadScope, ['src/broken.ts']);

  const hud = mountShadowHud();
  hud.addHarvestedPatch(parkedPatch);

  const reloadedPatches = hud.getState().harvestedPatches;
  assert.equal(reloadedPatches.length, 1, 'parked patch is re-enqueued after reload instead of silently dropped');
  assert.equal(
    reloadedPatches[0].reviewStatus,
    'revision-pending',
    're-enqueued patch retains revision-pending status',
  );
  assert.equal(activeQueue(reloadedPatches).length, 0, 'parked patch stays excluded from activeQueue / Apply All');

  const shadowRoot = hud.getHostElement().shadowRoot;
  const pendingNote = shadowRoot.querySelector('.hud-patch-item-pending-note');
  assert.ok(pendingNote, 'HUD renders the revision-pending note after reload');
  const buttons = shadowRoot.querySelectorAll('button');
  const restoreBtn = buttons.find((b) => b.textContent === 'Restore');
  const applyAllBtn = buttons.find((b) => b.textContent.includes('Apply All'));
  const checkAllBtn = buttons.find((b) => b.textContent.includes('Check All'));
  assert.ok(restoreBtn, 'HUD renders a working Restore button for the reloaded parked patch');
  assert.equal(applyAllBtn.disabled, true, 'Apply All remains disabled while only parked patches exist');
  assert.equal(checkAllBtn.disabled, true, 'Check All remains disabled while only parked patches exist');

  // Clicking Restore unlocks the patch and clears the persisted marker
  restoreBtn.onclick();
  assert.equal(hud.getState().harvestedPatches[0].reviewStatus, 'active', 'Restore sets reviewStatus back to active');
  assert.equal(activeQueue(hud.getState().harvestedPatches).length, 1, 'restored patch enters activeQueue');
  assert.equal(
    isRevisionPending(parkedPatch.id, preReloadScope),
    false,
    'Restore clears persisted revision-pending record',
  );
  assert.equal(applyAllBtn.disabled, false, 'Apply All re-enables after Restore');

  // Also verify overlap-replacement still removes a parked predecessor when a new fix arrives
  markRevisionPending(parkedPatch.id, preReloadScope, ['src/broken.ts']);
  hud.getState(); // no-op read
  const hud2 = mountShadowHud();
  hud2.addHarvestedPatch(parkedPatch);
  assert.equal(hud2.getState().harvestedPatches.length, 1);
  assert.equal(hud2.getState().harvestedPatches[0].reviewStatus, 'revision-pending');

  const replacementFix = {
    id: 'patch-fixed-2',
    mode: 'v2_json',
    commitMessage: 'fix: corrected import',
    payload: {
      commitMessage: 'fix: corrected import',
      patches: [
        {
          path: 'src/broken.ts',
          action: 'modify',
          blocks: [{ search: 'old2', replace: 'new2' }],
        },
      ],
    },
    timestamp: '10:01:00',
  };
  hud2.addHarvestedPatch(replacementFix);
  assert.equal(hud2.getState().harvestedPatches.length, 1, 'overlapping fix replaces the parked predecessor');
  assert.equal(hud2.getState().harvestedPatches[0].id, 'patch-fixed-2');
  assert.equal(
    isRevisionPending(parkedPatch.id, preReloadScope),
    false,
    'overlap replacement clears predecessor pending record',
  );

  console.log(
    'PASS: Case 3 — Reload-safe parked revision-pending restoration, Restore button, and overlap replacement',
  );
}

/* ========================================================================== */
/* Case 4: LOCAL_HEAD_MISMATCH, VALIDATED, Unexpected Status & Apply All      */
/* ========================================================================== */
{
  setupEnv({ pathname: '/app/apply-status-test' });
  globalThis.GM_setValue('owner', 'alexanderpeschkaGit');

  let nextWorkerResponse = null;
  const sentBodies = [];
  globalThis.GM_xmlhttpRequest = (opts) => {
    if (opts.data) {
      try {
        sentBodies.push(JSON.parse(opts.data));
      } catch {}
    }
    opts.onload({
      status: 200,
      statusText: 'OK',
      responseText: JSON.stringify(nextWorkerResponse),
      responseHeaders: '',
    });
  };

  const applyUrl = await bundleModule('packages/userscript-hud/src/ui/hudApplyPatch.ts');
  const { applyHudPatch, runHolisticQueuePatch } = await import(applyUrl);

  const headOid = '1111111111111111111111111111111111111111';
  const baseConfig = {
    workerUrl: 'https://edge.example.com',
    workerSecret: 'secret-token',
    owner: 'alexanderpeschkaGit',
    repo: 'alexanderpeschkaGit/DemoRepo',
    branch: 'main',
    targetBranch: '',
    includePaths: [],
    includeFiles: [],
    persistToGitHub: false,
    maxChunkChars: 85000,
    includeRecentCommits: false,
    onlyLastCommits: false,
    lastCommitsCount: 30,
    includeDiffs: true,
    includeRelatedFiles: false,
    disableRepomixIgnore: false,
    disableRepomixIgnoreCf: false,
  };

  const makeState = (patches) => ({
    headOid,
    targetHeadOid: '',
    targetHeadBranch: '',
    lastMixStats: null,
    status: 'IDLE',
    statusMessage: '',
    retryCount: 0,
    lastErrors: [],
    lastFileContexts: [],
    harvestedPatches: patches,
    continuationQueue: [],
  });

  const singlePatch = {
    id: 'p-1',
    mode: 'v2_json',
    commitMessage: 'fix: step 1',
    payload: {
      commitMessage: 'fix: step 1',
      patches: [
        {
          path: 'src/a.ts',
          action: 'modify',
          blocks: [{ search: 'a1', replace: 'a2' }],
        },
      ],
    },
    timestamp: '',
  };
  const secondSameFilePatch = {
    id: 'p-2',
    mode: 'v2_json',
    commitMessage: 'fix: step 2',
    payload: {
      commitMessage: 'fix: step 2',
      patches: [
        {
          path: 'src/a.ts',
          action: 'modify',
          blocks: [{ search: 'b1', replace: 'b2' }],
        },
      ],
    },
    timestamp: '',
  };

  // 4a. applyHudPatch handles LOCAL_HEAD_MISMATCH accurately (never falls through to "No repo mix snapshot")
  nextWorkerResponse = {
    status: 'LOCAL_HEAD_MISMATCH',
    errorMessage: 'Local checkout HEAD differs from expectedHeadOid',
    localHeadOid: 'aaaaaaa000000000000000000000000000000000',
    expectedHeadOid: 'bbbbbbb000000000000000000000000000000000',
  };
  const state4a = makeState([singlePatch]);
  const ok4a = await applyHudPatch(singlePatch, {
    config: baseConfig,
    state: state4a,
    openPanel() {},
    updateState: (p) => Object.assign(state4a, p),
  });
  assert.equal(ok4a, false, 'LOCAL_HEAD_MISMATCH returns false');
  assert.equal(state4a.status, 'ERROR');
  assert.match(state4a.statusMessage, /LOCAL_HEAD_MISMATCH/, 'displays LOCAL_HEAD_MISMATCH status');
  assert.match(state4a.statusMessage, /Local checkout HEAD differs/, 'displays worker errorMessage');
  assert.match(state4a.statusMessage, /local=aaaaaaa/, 'includes localHeadOid hint');
  assert.match(state4a.statusMessage, /expected=bbbbbbb/, 'includes expectedHeadOid hint');
  assert.ok(!state4a.statusMessage.includes('No repo mix snapshot'), 'never falsely claims missing snapshot');

  // 4b. applyHudPatch handles VALIDATED cleanly
  nextWorkerResponse = { status: 'VALIDATED' };
  const state4b = makeState([singlePatch]);
  const ok4b = await applyHudPatch(singlePatch, {
    config: baseConfig,
    state: state4b,
    openPanel() {},
    updateState: (p) => Object.assign(state4b, p),
  });
  assert.equal(ok4b, true, 'VALIDATED returns true');
  assert.equal(state4b.status, 'IDLE');
  assert.match(state4b.statusMessage, /passed preflight/i);

  // 4c. applyHudPatch unexpected status reports explicit status instead of missing snapshot
  nextWorkerResponse = { status: 'FUTURE_STATUS' };
  const state4c = makeState([singlePatch]);
  const ok4c = await applyHudPatch(singlePatch, {
    config: baseConfig,
    state: state4c,
    openPanel() {},
    updateState: (p) => Object.assign(state4c, p),
  });
  assert.equal(ok4c, false);
  assert.equal(state4c.status, 'ERROR');
  assert.match(state4c.statusMessage, /Unexpected worker response status: "FUTURE_STATUS"/);
  assert.ok(
    !state4c.statusMessage.includes('No repo mix snapshot'),
    'unexpected status never falsely claims missing snapshot',
  );

  // 4d. runHolisticQueuePatch handles LOCAL_HEAD_MISMATCH cleanly
  nextWorkerResponse = {
    status: 'LOCAL_HEAD_MISMATCH',
    errorMessage: 'Holistic local head mismatch',
    localHeadOid: 'ccccccc000000000000000000000000000000000',
    expectedHeadOid: 'ddddddd000000000000000000000000000000000',
  };
  const state4d = makeState([secondSameFilePatch, singlePatch]);
  const ok4d = await runHolisticQueuePatch({
    config: baseConfig,
    state: state4d,
    openPanel() {},
    updateState: (p) => Object.assign(state4d, p),
    dryRun: false,
    isFocused: false,
  });
  assert.equal(ok4d, false);
  assert.equal(state4d.status, 'ERROR');
  assert.match(state4d.statusMessage, /LOCAL_HEAD_MISMATCH/);
  assert.match(state4d.statusMessage, /local=ccccccc/);
  assert.ok(!state4d.statusMessage.includes('No repo mix snapshot'));

  // 4e. runHolisticQueuePatch merges same-file modify blocks in FIFO order into 1 commit request
  sentBodies.length = 0;
  nextWorkerResponse = {
    status: 'COMMITTED',
    newHeadOid: '2222222222222222222222222222222222222222',
    targetBranch: 'main',
  };
  const state4e = makeState([secondSameFilePatch, singlePatch]);
  const ok4e = await runHolisticQueuePatch({
    config: baseConfig,
    state: state4e,
    openPanel() {},
    updateState: (p) => Object.assign(state4e, p),
    dryRun: false,
    isFocused: false,
  });
  assert.equal(ok4e, true);
  assert.equal(sentBodies.length, 1, 'holistic Apply All sends exactly 1 /api/patch request');
  assert.equal(sentBodies[0].payload.patches.length, 1, 'same-file modify operations are merged into 1 file entry');
  assert.deepEqual(
    sentBodies[0].payload.patches[0].blocks,
    [
      { search: 'a1', replace: 'a2' },
      { search: 'b1', replace: 'b2' },
    ],
    'merged modify blocks preserve FIFO order',
  );
  assert.equal(state4e.harvestedPatches.length, 0, 'committed active queue entries are cleared');

  // 4f. Focused dry-run (Check Patch) handles NO_CHANGES_NEEDED cleanly without altering queue
  sentBodies.length = 0;
  nextWorkerResponse = {
    status: 'NO_CHANGES_NEEDED',
    newHeadOid: headOid,
    targetBranch: 'main',
  };
  const state4f = {
    ...makeState([secondSameFilePatch, singlePatch]),
    retryCount: 2,
    lastErrors: [{ file: 'src/a.ts', stage: 'SEARCH_REPLACE', message: 'stale error' }],
    lastFileContexts: [{ path: 'src/a.ts', source: 'live', content: 'old' }],
    lastRepairMeta: {
      commitMessage: 'old',
      evaluatedBranch: 'main',
      evaluatedHeadOid: headOid,
    },
  };
  const ok4f = await runHolisticQueuePatch({
    config: baseConfig,
    state: state4f,
    openPanel() {},
    updateState: (p) => Object.assign(state4f, p),
    dryRun: true,
    isFocused: true,
    focusedPatchId: singlePatch.id,
  });
  assert.equal(ok4f, true, 'focused dry-run NO_CHANGES_NEEDED returns true');
  assert.equal(sentBodies.length, 1, 'focused dry-run sends 1 /api/patch request');
  assert.equal(sentBodies[0].dryRun, true, 'focused dry-run sets dryRun: true');
  assert.equal(state4f.status, 'IDLE', 'focused dry-run NO_CHANGES_NEEDED settles to IDLE');
  assert.match(
    state4f.statusMessage,
    /no changes needed/i,
    'focused dry-run reports informative NO_CHANGES_NEEDED message',
  );
  assert.deepEqual(state4f.lastErrors, [], 'focused dry-run NO_CHANGES_NEEDED clears lastErrors');
  assert.deepEqual(state4f.lastFileContexts, [], 'focused dry-run NO_CHANGES_NEEDED clears lastFileContexts');
  assert.equal(state4f.lastRepairMeta, undefined, 'focused dry-run NO_CHANGES_NEEDED clears lastRepairMeta');
  assert.equal(state4f.retryCount, 0, 'focused dry-run NO_CHANGES_NEEDED resets retryCount to 0');
  assert.deepEqual(
    state4f.harvestedPatches.map((p) => p.id),
    [secondSameFilePatch.id, singlePatch.id],
    'focused dry-run NO_CHANGES_NEEDED leaves harvestedPatches untouched',
  );

  // 4g. Holistic dry-run (Check All) handles NO_CHANGES_NEEDED cleanly without altering queue
  sentBodies.length = 0;
  nextWorkerResponse = {
    status: 'NO_CHANGES_NEEDED',
    newHeadOid: headOid,
    targetBranch: 'main',
  };
  const state4g = {
    ...makeState([secondSameFilePatch, singlePatch]),
    retryCount: 3,
    lastErrors: [{ file: 'src/a.ts', stage: 'OXC_SYNTAX', message: 'previous error' }],
    lastFileContexts: [{ path: 'src/a.ts', source: 'post_patch', content: 'bad' }],
    lastRepairMeta: {
      commitMessage: 'prev',
      evaluatedBranch: 'main',
      evaluatedHeadOid: headOid,
    },
  };
  const ok4g = await runHolisticQueuePatch({
    config: baseConfig,
    state: state4g,
    openPanel() {},
    updateState: (p) => Object.assign(state4g, p),
    dryRun: true,
    isFocused: false,
  });
  assert.equal(ok4g, true, 'holistic dry-run NO_CHANGES_NEEDED returns true');
  assert.equal(sentBodies.length, 1, 'holistic dry-run sends 1 /api/patch request');
  assert.equal(sentBodies[0].dryRun, true, 'holistic dry-run sets dryRun: true');
  assert.equal(state4g.status, 'IDLE', 'holistic dry-run NO_CHANGES_NEEDED settles to IDLE');
  assert.match(
    state4g.statusMessage,
    /no changes needed/i,
    'holistic dry-run reports informative NO_CHANGES_NEEDED message',
  );
  assert.deepEqual(state4g.lastErrors, [], 'holistic dry-run NO_CHANGES_NEEDED clears lastErrors');
  assert.deepEqual(state4g.lastFileContexts, [], 'holistic dry-run NO_CHANGES_NEEDED clears lastFileContexts');
  assert.equal(state4g.lastRepairMeta, undefined, 'holistic dry-run NO_CHANGES_NEEDED clears lastRepairMeta');
  assert.equal(state4g.retryCount, 0, 'holistic dry-run NO_CHANGES_NEEDED resets retryCount to 0');
  assert.deepEqual(
    state4g.harvestedPatches.map((p) => p.id),
    [secondSameFilePatch.id, singlePatch.id],
    'holistic dry-run NO_CHANGES_NEEDED leaves harvestedPatches untouched',
  );

  // 4h. Live-HEAD dry-run VALIDATED updates stored headOid so immediate Apply uses new HEAD
  const movedHeadOid = '511d223e08bb8e21175ab75c9d4b1b115c9dd996';
  sentBodies.length = 0;
  nextWorkerResponse = {
    status: 'VALIDATED',
    newHeadOid: movedHeadOid,
    targetBranch: 'main',
    evaluatedBranch: 'main',
    evaluatedHeadOid: movedHeadOid,
    resolvedSourceHeadOid: movedHeadOid,
    headMoved: true,
    previousHeadOid: headOid,
  };
  const state4h = makeState([singlePatch]);
  const ok4h = await runHolisticQueuePatch({
    config: baseConfig,
    state: state4h,
    openPanel() {},
    updateState: (p) => Object.assign(state4h, p),
    dryRun: true,
    isFocused: true,
    focusedPatchId: singlePatch.id,
  });
  assert.equal(ok4h, true, 'live-HEAD dry-run VALIDATED returns true');
  assert.equal(state4h.headOid, movedHeadOid, 'passing live-HEAD dry-run syncs state.headOid');
  assert.match(state4h.statusMessage, /live main HEAD \(1111111 → 511d223\), snapshot synced/);

  // 4i. Live-HEAD dry-run PREFLIGHT_FAILED surfaces branch-moved hint and keeps stored headOid unchanged
  nextWorkerResponse = {
    status: 'PREFLIGHT_FAILED',
    errors: [{ file: 'src/a.ts', stage: 'SEARCH_REPLACE', message: 'Block not found' }],
    evaluatedBranch: 'main',
    evaluatedHeadOid: movedHeadOid,
    resolvedSourceHeadOid: movedHeadOid,
    headMoved: true,
    previousHeadOid: headOid,
  };
  const state4i = makeState([singlePatch]);
  const ok4i = await runHolisticQueuePatch({
    config: baseConfig,
    state: state4i,
    openPanel() {},
    updateState: (p) => Object.assign(state4i, p),
    dryRun: true,
    isFocused: false,
  });
  assert.equal(ok4i, false, 'live-HEAD dry-run PREFLIGHT_FAILED returns false');
  assert.equal(state4i.headOid, headOid, 'failed dry-run does not overwrite stored headOid');
  assert.match(state4i.statusMessage, /main moved: 1111111 → 511d223/);
  assert.match(
    state4i.statusMessage,
    /\[alexanderpeschkaGit\/DemoRepo@main @ 511d223\]/,
    'dry-run PREFLIGHT_FAILED displays [owner/repo@branch @ shortOid]',
  );

  const state4iApply = makeState([singlePatch]);
  const ok4iApply = await runHolisticQueuePatch({
    config: {
      ...baseConfig,
      repo: 'repo-a',
      targetBranch: 'feature/preflight',
    },
    state: state4iApply,
    openPanel() {},
    updateState: (p) => Object.assign(state4iApply, p),
    dryRun: false,
    isFocused: false,
  });
  assert.equal(ok4iApply, false, 'apply PREFLIGHT_FAILED returns false');
  assert.match(
    state4iApply.statusMessage,
    /\[alexanderpeschkaGit\/repo-a@main @ 511d223\]/,
    'apply PREFLIGHT_FAILED displays [owner/repo@branch @ shortOid] using formatFullRepoName and evaluatedBranch',
  );

  // Single-patch applyHudPatch PREFLIGHT_FAILED displays [owner/repo@branch @ shortOid]
  nextWorkerResponse = {
    status: 'PREFLIGHT_FAILED',
    errors: [{ file: 'src/a.ts', stage: 'SEARCH_REPLACE', message: 'Block not found' }],
    evaluatedBranch: 'feature/preflight',
    evaluatedHeadOid: '89abcdef0123456789abcdef0123456789abcdef',
  };
  const state4iSingle = makeState([singlePatch]);
  const ok4iSingle = await applyHudPatch(singlePatch, {
    config: {
      ...baseConfig,
      repo: 'repo-a',
      targetBranch: 'feature/preflight',
    },
    state: state4iSingle,
    openPanel() {},
    updateState: (p) => Object.assign(state4iSingle, p),
  });
  assert.equal(ok4iSingle, false, 'single apply PREFLIGHT_FAILED returns false');
  assert.match(
    state4iSingle.statusMessage,
    /\[alexanderpeschkaGit\/repo-a@feature\/preflight @ 89abcde\]/,
    'single apply PREFLIGHT_FAILED displays [owner/repo@evaluatedBranch @ shortOid]',
  );

  // Graceful degradation when evaluatedBranch and evaluatedHeadOid are absent on a distinct target branch
  nextWorkerResponse = {
    status: 'PREFLIGHT_FAILED',
    errors: [{ file: 'src/a.ts', stage: 'SEARCH_REPLACE', message: 'Block not found' }],
  };
  const state4iDegraded = makeState([singlePatch]);
  const ok4iDegraded = await applyHudPatch(singlePatch, {
    config: { ...baseConfig, repo: 'repo-a', targetBranch: 'feature/no-oid' },
    state: state4iDegraded,
    openPanel() {},
    updateState: (p) => Object.assign(state4iDegraded, p),
  });
  assert.equal(ok4iDegraded, false, 'degraded PREFLIGHT_FAILED returns false');
  assert.match(
    state4iDegraded.statusMessage,
    /\[alexanderpeschkaGit\/repo-a@feature\/no-oid\]/,
    'degrades cleanly to [owner/repo@branch] without stale source OID when evaluatedHeadOid is absent',
  );
  assert.ok(
    !state4iDegraded.statusMessage.includes('1111111'),
    'does not print main source headOid as evaluatedHeadOid for an unrelated target branch',
  );

  // 4j. Legacy worker returning source GIT_CONFLICT on dry-run triggers 1 auto-retry against newHeadOid
  sentBodies.length = 0;
  const origGmXhr = globalThis.GM_xmlhttpRequest;
  let xhrAttempt = 0;
  globalThis.GM_xmlhttpRequest = (opts) => {
    sentBodies.push(JSON.parse(opts.data));
    xhrAttempt++;
    const payloadResp =
      xhrAttempt === 1
        ? {
            status: 'GIT_CONFLICT',
            newHeadOid: movedHeadOid,
            errorMessage: `Expected HEAD "${headOid}" but branch "main" is at "${movedHeadOid}".`,
          }
        : {
            status: 'VALIDATED',
            newHeadOid: movedHeadOid,
            targetBranch: 'main',
          };
    opts.onload({
      status: 200,
      responseText: JSON.stringify(payloadResp),
      responseHeaders: '',
    });
  };
  try {
    const state4j = makeState([singlePatch]);
    const ok4j = await runHolisticQueuePatch({
      config: baseConfig,
      state: state4j,
      openPanel() {},
      updateState: (p) => Object.assign(state4j, p),
      dryRun: true,
      isFocused: true,
      focusedPatchId: singlePatch.id,
    });
    assert.equal(ok4j, true, 'legacy worker dry-run conflict recovers automatically in 1 retry');
    assert.equal(sentBodies.length, 2, 'legacy dry-run retry sends exactly 2 requests');
    assert.equal(sentBodies[1].expectedHeadOid, movedHeadOid, 'retry uses reported live HEAD OID');
    assert.equal(state4j.headOid, movedHeadOid, 'recovered dry-run syncs state.headOid');
    assert.match(state4j.statusMessage, /1111111 → 511d223/);
  } finally {
    globalThis.GM_xmlhttpRequest = origGmXhr;
  }

  // 4k. Real Apply GIT_CONFLICT discards stale OID and gives accurate retry vs Load Repo Mix guidance
  nextWorkerResponse = {
    status: 'GIT_CONFLICT',
    newHeadOid: movedHeadOid,
    errorMessage: `Expected HEAD "${headOid}" but branch "main" is at "${movedHeadOid}".`,
  };
  const state4k = makeState([singlePatch]);
  const ok4k = await runHolisticQueuePatch({
    config: baseConfig,
    state: state4k,
    openPanel() {},
    updateState: (p) => Object.assign(state4k, p),
    dryRun: false,
    isFocused: false,
  });
  assert.equal(ok4k, false, 'real Apply GIT_CONFLICT returns false');
  assert.equal(state4k.status, 'GIT_CONFLICT');
  assert.equal(state4k.headOid, '', 'real Apply GIT_CONFLICT discards stale headOid');
  assert.match(state4k.statusMessage, /1111111 → 511d223/);
  assert.match(state4k.statusMessage, /click Apply\/Check again to use the current HEAD automatically/);

  // 4l. Distinct-target dry-run where only source moved prints source branch + source SHAs (no cross-branch SHA mixing)
  const targetFeatureOid = '7777777e08bb8e21175ab75c9d4b1b115c9dd777';
  nextWorkerResponse = {
    status: 'VALIDATED',
    newHeadOid: targetFeatureOid,
    targetBranch: 'feature/x',
    evaluatedBranch: 'feature/x',
    evaluatedHeadOid: targetFeatureOid,
    resolvedSourceHeadOid: movedHeadOid,
    headMoved: true,
    headMovedBranch: 'main',
    previousHeadOid: headOid,
  };
  const state4l = makeState([singlePatch]);
  const ok4l = await runHolisticQueuePatch({
    config: { ...baseConfig, targetBranch: 'feature/x' },
    state: state4l,
    openPanel() {},
    updateState: (p) => Object.assign(state4l, p),
    dryRun: true,
    isFocused: true,
    focusedPatchId: singlePatch.id,
  });
  assert.equal(ok4l, true, 'distinct-target source-moved dry-run returns true');
  assert.equal(state4l.headOid, movedHeadOid, 'syncs source headOid');
  assert.equal(state4l.targetHeadOid, targetFeatureOid, 'syncs targetHeadOid');
  assert.match(state4l.statusMessage, /live main HEAD \(1111111 → 511d223\), snapshot synced/);

  // 4m. Focused single-patch apply removes ONLY focusedPatch (even if revision-pending) and preserves other queued patches
  const reviewMod = await import(await bundleModule('packages/userscript-hud/src/services/patchReviewStore.ts'));
  const patchThree = {
    id: 'p-3',
    mode: 'v2_json',
    commitMessage: 'fix: step 3',
    payload: {
      commitMessage: 'fix: step 3',
      patches: [{ path: 'src/c.ts', action: 'modify', blocks: [{ search: 'c1', replace: 'c2' }] }],
    },
    timestamp: '',
  };
  const focusedParkedPatch = {
    ...singlePatch,
    id: 'p-focused-parked',
    reviewStatus: 'revision-pending',
  };
  const scope4m = reviewMod.buildHudReviewScope(baseConfig);
  reviewMod.markRevisionPending(focusedParkedPatch.id, scope4m, ['src/a.ts']);
  assert.equal(reviewMod.isRevisionPending(focusedParkedPatch.id, scope4m), true);

  nextWorkerResponse = {
    status: 'COMMITTED',
    newHeadOid: '8888888888888888888888888888888888888888',
    targetBranch: 'main',
  };
  const state4m = makeState([secondSameFilePatch, focusedParkedPatch, patchThree]);
  const ok4m = await runHolisticQueuePatch({
    config: baseConfig,
    state: state4m,
    openPanel() {},
    updateState: (p) => Object.assign(state4m, p),
    dryRun: false,
    isFocused: true,
    focusedPatch: focusedParkedPatch,
  });
  assert.equal(ok4m, true, 'focused apply on revision-pending patch returns true');
  assert.deepEqual(
    state4m.harvestedPatches.map((p) => p.id),
    [secondSameFilePatch.id, patchThree.id],
    'focused apply removes ONLY focusedPatch and keeps the other 2 queued patches intact',
  );
  assert.equal(
    reviewMod.isRevisionPending(focusedParkedPatch.id, scope4m),
    false,
    'focused apply clears persisted revision-pending record for focusedPatch',
  );

  // 4n. Compact HUD undoModeBtn toggles config.undoMode and updates tooltip/aria-pressed
  const shadowHudMod = await import(await bundleModule('packages/userscript-hud/src/ui/shadowHud.ts'));
  const hud4n = shadowHudMod.mountShadowHud();
  const root4n = hud4n.getHostElement().shadowRoot;
  const undoModeBtn4n = root4n.querySelector('.hud-undo-mode-btn');
  const undoBtn4n = root4n.querySelectorAll('button').find((b) => b.textContent === '↩');
  assert.ok(undoModeBtn4n, 'undoModeBtn renders in queue actions');
  assert.equal(undoModeBtn4n.getAttribute('aria-pressed'), 'false', 'defaults to ref_move (aria-pressed=false)');
  assert.match(undoBtn4n.title, /ref reset/i);
  undoModeBtn4n.onclick();
  assert.equal(undoModeBtn4n.getAttribute('aria-pressed'), 'true', 'clicking undoModeBtn toggles to revert_commit');
  assert.match(undoBtn4n.title, /revert commit/i);
  undoModeBtn4n.onclick();
  assert.equal(undoModeBtn4n.getAttribute('aria-pressed'), 'false', 'second click toggles back to ref_move');

  console.log(
    'PASS: Case 4 — LOCAL_HEAD_MISMATCH, VALIDATED, live-HEAD dry-run sync, legacy retry fallback, improved GIT_CONFLICT copy, holistic same-file merge, focused queue preservation, and undoModeBtn toggle',
  );
}

/* ========================================================================== */
/* Case 5: Static Hygiene — Zero 'default' TT Policy, Zero Orphan CSS & LOC   */
/* ========================================================================== */
{
  const buildScript = fs.readFileSync(path.join(ROOT, 'packages/userscript-hud/scripts/build-userscript.mjs'), 'utf8');
  assert.equal(
    /createPolicy\s*\(\s*['"]default['"]/.test(buildScript),
    false,
    'build-userscript.mjs must not register default Trusted Types policy',
  );
  assert.equal(
    buildScript.includes('geminiBridgePolicy'),
    false,
    'build-userscript.mjs must not register geminiBridgePolicy',
  );

  ensureBuiltBundle(ROOT, 'gemini-bridge.user.js', 'packages/userscript-hud/scripts/build-userscript.mjs');
  const rootBundle = fs.readFileSync(path.join(ROOT, 'gemini-bridge.user.js'), 'utf8');
  assert.equal(
    /createPolicy\s*\(\s*['"]default['"]/.test(rootBundle),
    false,
    'built gemini-bridge.user.js must not register default Trusted Types policy',
  );
  assert.equal(
    rootBundle.includes('geminiBridgePolicy'),
    false,
    'built gemini-bridge.user.js must not register geminiBridgePolicy',
  );
  assert.equal(
    rootBundle.includes('target_branch_stale'),
    false,
    'built gemini-bridge.user.js must not contain orphaned target_branch_stale CSS',
  );

  const stylesSrc = fs.readFileSync(path.join(ROOT, 'packages/userscript-hud/src/ui/hudStylesAndDom.ts'), 'utf8');
  assert.equal(
    stylesSrc.includes('target_branch_stale'),
    false,
    'hudStylesAndDom.ts must not contain target_branch_stale',
  );

  const shadowHudSrc = fs.readFileSync(path.join(ROOT, 'packages/userscript-hud/src/ui/shadowHud.ts'), 'utf8');
  assert.equal(
    shadowHudSrc.includes('coalescePatchesIntoBatch'),
    false,
    'shadowHud.ts production Apply All must route solely via runHolisticQueuePatch',
  );

  const harvesterLines = fs
    .readFileSync(path.join(ROOT, 'packages/userscript-hud/src/dom/harvester.ts'), 'utf8')
    .split('\n').length;
  const harvesterThrottleLines = fs
    .readFileSync(path.join(ROOT, 'packages/userscript-hud/src/dom/harvesterThrottle.ts'), 'utf8')
    .split('\n').length;
  const harvesterCanvasLines = fs
    .readFileSync(path.join(ROOT, 'packages/userscript-hud/src/dom/harvesterCanvas.ts'), 'utf8')
    .split('\n').length;
  const hudApplyLines = fs
    .readFileSync(path.join(ROOT, 'packages/userscript-hud/src/ui/hudApplyPatch.ts'), 'utf8')
    .split('\n').length;
  const hudPatchStatusLines = fs
    .readFileSync(path.join(ROOT, 'packages/userscript-hud/src/ui/hudPatchStatus.ts'), 'utf8')
    .split('\n').length;
  assert.ok(harvesterLines < 500, `harvester.ts must stay under 500 lines (got ${harvesterLines})`);
  assert.ok(
    harvesterThrottleLines < 300,
    `harvesterThrottle.ts must stay under 300 lines (got ${harvesterThrottleLines})`,
  );
  assert.ok(harvesterCanvasLines < 200, `harvesterCanvas.ts must stay under 200 lines (got ${harvesterCanvasLines})`);
  assert.ok(hudApplyLines < 500, `hudApplyPatch.ts must stay under 500 lines (got ${hudApplyLines})`);
  assert.ok(hudPatchStatusLines < 200, `hudPatchStatus.ts must stay under 200 lines (got ${hudPatchStatusLines})`);

  console.log(
    `PASS: Case 5 — Zero default TT policy, zero target_branch_stale CSS, harvester.ts=${harvesterLines}, harvesterThrottle.ts=${harvesterThrottleLines}, harvesterCanvas.ts=${harvesterCanvasLines}, hudApplyPatch.ts=${hudApplyLines}, hudPatchStatus.ts=${hudPatchStatusLines}`,
  );
}

/* ========================================================================== */
/* Case 6: Queue Button isBusy Locks & Load Repo Mix HEAD OID Sync            */
/* ========================================================================== */
{
  const { doc } = setupEnv({ pathname: '/app/busy-and-oid-sync' });
  globalThis.GM_setValue('worker_url', 'https://edge.example.com');
  globalThis.GM_setValue('worker_secret', 'sec');
  globalThis.GM_setValue('owner', 'alexanderpeschkaGit');
  globalThis.GM_setValue('owner_repo', 'alexanderpeschkaGit/DemoRepo');
  globalThis.GM_setValue('branch', 'main');
  globalThis.GM_setValue('target_branch', '');

  const reviewUrl = await bundleModule('packages/userscript-hud/src/services/patchReviewStore.ts');
  const shadowHudUrl = await bundleModule('packages/userscript-hud/src/ui/shadowHud.ts');
  const { buildHudReviewScope, markRevisionPending } = await import(reviewUrl);
  const { mountShadowHud } = await import(shadowHudUrl);

  const scope = buildHudReviewScope({
    workerUrl: 'https://edge.example.com',
    workerSecret: 'sec',
    owner: 'alexanderpeschkaGit',
    repo: 'DemoRepo',
    branch: 'main',
    targetBranch: '',
    includePaths: [],
    includeFiles: [],
    persistToGitHub: false,
    maxChunkChars: 85000,
    includeRecentCommits: false,
    onlyLastCommits: false,
    lastCommitsCount: 30,
    includeDiffs: true,
    includeRelatedFiles: false,
    disableRepomixIgnore: false,
    disableRepomixIgnoreCf: false,
  });

  const activePatch = {
    id: 'patch-active-busy-1',
    mode: 'v2_json',
    commitMessage: 'feat: active patch',
    payload: {
      commitMessage: 'feat: active patch',
      patches: [
        {
          path: 'src/active.ts',
          action: 'modify',
          blocks: [{ search: 'a', replace: 'b' }],
        },
      ],
    },
    timestamp: '10:00:00',
  };
  const parkedPatch = {
    id: 'patch-parked-busy-2',
    mode: 'v2_json',
    commitMessage: 'fix: parked patch',
    payload: {
      commitMessage: 'fix: parked patch',
      patches: [
        {
          path: 'src/parked.ts',
          action: 'modify',
          blocks: [{ search: 'c', replace: 'd' }],
        },
      ],
    },
    timestamp: '10:01:00',
  };
  markRevisionPending(parkedPatch.id, scope, ['src/parked.ts']);

  const origGmXhr = globalThis.GM_xmlhttpRequest;
  let queuedMixResponse = null;
  globalThis.GM_xmlhttpRequest = (opts) => {
    if (String(opts.url || '').includes('/releases/latest/download/gemini-bridge.user.js')) {
      opts.onload({
        status: 200,
        statusText: 'OK',
        responseText: '// ==UserScript==\n// @version 0.0.0\n// ==/UserScript==\n',
        responseHeaders: '',
      });
      return;
    }
    opts.onload({
      status: 200,
      statusText: 'OK',
      responseText: JSON.stringify(queuedMixResponse),
      responseHeaders: '',
    });
  };

  const hud = mountShadowHud();
  hud.addHarvestedPatch(activePatch);
  hud.addHarvestedPatch(parkedPatch);

  const shadowRoot = hud.getHostElement().shadowRoot;
  const getQueueButtons = () => {
    const btns = shadowRoot.querySelectorAll('button');
    return {
      checkBtn: btns.find((b) => b.textContent === 'Check'),
      applyBtn: btns.find((b) => b.textContent === 'Apply'),
      reviseBtn: btns.find((b) => b.textContent === 'Revise'),
      restoreBtn: btns.find((b) => b.textContent === 'Restore'),
    };
  };

  for (const busyStatus of ['PATCHING', 'MIXING']) {
    hud.updateState({ status: busyStatus });
    const { checkBtn, applyBtn, reviseBtn, restoreBtn } = getQueueButtons();
    assert.ok(checkBtn && applyBtn && reviseBtn && restoreBtn, `all 4 queue buttons exist during ${busyStatus}`);
    assert.equal(checkBtn.disabled, true, `Check button disabled during ${busyStatus}`);
    assert.equal(applyBtn.disabled, true, `Apply button disabled during ${busyStatus}`);
    assert.equal(reviseBtn.disabled, true, `Revise button disabled during ${busyStatus}`);
    assert.equal(restoreBtn.disabled, true, `Restore button disabled during ${busyStatus}`);
  }

  hud.updateState({ status: 'IDLE' });
  {
    const { checkBtn, applyBtn, reviseBtn, restoreBtn } = getQueueButtons();
    assert.equal(checkBtn.disabled, false, 'Check button re-enabled on IDLE');
    assert.equal(applyBtn.disabled, false, 'Apply button re-enabled on IDLE');
    assert.equal(reviseBtn.disabled, false, 'Revise button re-enabled on IDLE');
    assert.equal(restoreBtn.disabled, false, 'Restore button re-enabled on IDLE');
  }

  // Load Repo Mix (normal + onlyLastCommits) updates persisted scoped head_oid and dom.oidBadge
  const promptEl = doc.createElement('div');
  promptEl.setAttribute('contenteditable', 'true');
  promptEl.dispatchEvent = () => true;
  doc.body.appendChild(promptEl);

  const origDataTransfer = globalThis.DataTransfer;
  const origClipboardEvent = globalThis.ClipboardEvent;
  const origFile = globalThis.File;

  globalThis.File = class FakeFile {
    constructor(parts, name, opts) {
      this.parts = parts;
      this.name = name;
      this.type = opts?.type || '';
    }
  };
  globalThis.DataTransfer = class FakeDataTransfer {
    constructor() {
      const files = [];
      this.files = files;
      this.items = { add: (file) => files.push(file) };
    }
  };
  globalThis.ClipboardEvent = class FakeClipboardEvent {
    constructor(type, init) {
      this.type = type;
      this.clipboardData = init?.clipboardData;
    }
  };

  const normalHeadOid = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
  const onlyModeHeadOid = 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';

  try {
    const mixBtn = shadowRoot.querySelectorAll('button').find((b) => b.textContent.includes('Load Repo Mix'));
    const oidBadge = shadowRoot.querySelector('.hud-badge-oid');
    assert.ok(mixBtn, 'Load Repo Mix button exists');
    assert.ok(oidBadge, 'oidBadge exists');

    // Normal single-part mix
    queuedMixResponse = {
      status: 'OK',
      headOid: normalHeadOid,
      xmlContent: '<repository><files><file path="a.ts">ok</file></files></repository>',
      isChunked: false,
      stats: { fileCount: 1, estimatedTokens: 10, charCount: 68 },
    };
    await mixBtn.onclick();
    assert.equal(hud.getState().headOid, normalHeadOid, 'normal mix updates state.headOid');
    assert.equal(globalThis.GM_getValue('head_oid', ''), normalHeadOid, 'normal mix persists head_oid');
    assert.equal(
      globalThis.GM_getValue('head_oid_scope', ''),
      'alexanderpeschkagit/demorepo#main',
      'normal mix persists scoped head_oid_scope',
    );
    assert.equal(oidBadge.textContent, normalHeadOid, 'normal mix renders dom.oidBadge with res.headOid');
    assert.equal(oidBadge.style.color, '#6ee7b7', 'normal mix renders oidBadge with #6ee7b7');

    // onlyLastCommits multi-part mix
    const onlyToggle = shadowRoot
      .querySelectorAll('label')
      .find((lbl) => lbl.textContent.includes('Only Last Commits'))
      ?.querySelector('input');
    assert.ok(onlyToggle, 'Only Last Commits checkbox exists');
    onlyToggle.checked = true;
    onlyToggle.onchange();

    queuedMixResponse = {
      status: 'OK',
      headOid: onlyModeHeadOid,
      xmlContent: '<repository part="1" totalParts="2"></repository>',
      isChunked: true,
      parts: [
        {
          partIndex: 1,
          totalParts: 2,
          fileName: 'repo-mix.part1.txt',
          xmlContent: '<repository>1</repository>',
          stats: { fileCount: 1, estimatedTokens: 5, charCount: 25 },
        },
        {
          partIndex: 2,
          totalParts: 2,
          fileName: 'repo-mix.part2.txt',
          xmlContent: '<repository>2</repository>',
          stats: { fileCount: 1, estimatedTokens: 5, charCount: 25 },
        },
      ],
      stats: {
        fileCount: 2,
        estimatedTokens: 10,
        charCount: 50,
        changedFileCount: 1,
        diffFileCount: 1,
        diffChars: 120,
      },
    };
    await mixBtn.onclick();
    assert.equal(hud.getState().headOid, onlyModeHeadOid, 'onlyLastCommits mix updates state.headOid');
    assert.equal(globalThis.GM_getValue('head_oid', ''), onlyModeHeadOid, 'onlyLastCommits mix persists head_oid');
    assert.equal(
      globalThis.GM_getValue('head_oid_scope', ''),
      'alexanderpeschkagit/demorepo#main',
      'onlyLastCommits mix persists scoped head_oid_scope',
    );
    assert.equal(oidBadge.textContent, onlyModeHeadOid, 'onlyLastCommits mix renders dom.oidBadge with res.headOid');
    assert.equal(oidBadge.style.color, '#6ee7b7', 'onlyLastCommits mix renders oidBadge with #6ee7b7');
  } finally {
    globalThis.GM_xmlhttpRequest = origGmXhr;
    globalThis.DataTransfer = origDataTransfer;
    globalThis.ClipboardEvent = origClipboardEvent;
    globalThis.File = origFile;
  }

  console.log(
    'PASS: Case 6 — Queue button isBusy locks (Check/Apply/Revise/Restore) and Load Repo Mix oidBadge + scoped OID sync',
  );
}

/* ========================================================================== */
/* Case 7: healBtn isBusy Lock & includePaths Save-Before-Assign Rollback     */
/* ========================================================================== */
{
  const { doc } = setupEnv({ pathname: '/app/heal-and-include-paths-guard' });
  const renderUrl = await bundleModule('packages/userscript-hud/src/ui/hudRender.ts');
  const domTreeUrl = await bundleModule('packages/userscript-hud/src/ui/hudDomTree.ts');
  const bindingsUrl = await bundleModule('packages/userscript-hud/src/ui/hudConfigBindings.ts');
  const storageUrl = await bundleModule('packages/userscript-hud/src/services/storage.ts');
  const { renderHudState } = await import(renderUrl);
  const { buildHudDomTree } = await import(domTreeUrl);
  const { bindHudConfigInputs } = await import(bindingsUrl);
  const { DEFAULT_HUD_CONFIG } = await import(storageUrl);

  const config = {
    ...DEFAULT_HUD_CONFIG,
    workerUrl: 'https://edge.example.com',
    workerSecret: 'sec',
    owner: 'alexanderpeschkaGit',
    repo: 'alexanderpeschkaGit/DemoRepo',
    branch: 'main',
    includePaths: ['src/', 'shared/'],
  };

  const activePatch = {
    id: 'patch-busy-heal-1',
    mode: 'v2_json',
    commitMessage: 'fix: active patch',
    payload: {
      commitMessage: 'fix: active patch',
      patches: [
        {
          path: 'src/a.ts',
          action: 'modify',
          blocks: [{ search: 'a', replace: 'b' }],
        },
      ],
    },
    timestamp: '10:00:00',
  };
  const state = {
    headOid: '1111111111111111111111111111111111111111',
    targetHeadOid: '',
    targetHeadBranch: '',
    lastMixStats: null,
    status: 'PATCHING',
    statusMessage: 'Applying patch...',
    retryCount: 0,
    lastErrors: [{ file: 'src/a.ts', stage: 'SEARCH_REPLACE', message: 'Block not found' }],
    lastFileContexts: [],
    harvestedPatches: [activePatch],
    continuationQueue: [],
  };
  const dom = buildHudDomTree(config, state);
  doc.documentElement.appendChild(dom.host);

  let supersededCalls = 0;
  let updateCalls = 0;
  for (const busyStatus of ['PATCHING', 'MIXING']) {
    state.status = busyStatus;
    renderHudState({
      dom,
      state,
      config,
      updateState: () => {
        updateCalls++;
      },
      onApplyPatch: () => {},
      onMarkQueueSuperseded: () => {
        supersededCalls++;
      },
    });
    const healBtn = dom.statusBox.querySelectorAll('button').find((b) => b.textContent.includes('Send Repair Prompt'));
    assert.ok(healBtn, `healBtn renders during ${busyStatus}`);
    assert.equal(healBtn.disabled, true, `healBtn is disabled during ${busyStatus}`);
    healBtn.onclick();
    assert.equal(supersededCalls, 0, `healBtn.onclick does not supersede queue items during ${busyStatus}`);
    assert.equal(updateCalls, 0, `healBtn.onclick is a no-op during ${busyStatus}`);
  }

  state.status = 'PREFLIGHT_FAILED';
  renderHudState({
    dom,
    state,
    config,
    updateState: () => {},
    onApplyPatch: () => {},
  });
  const idleHealBtn = dom.statusBox
    .querySelectorAll('button')
    .find((b) => b.textContent.includes('Send Repair Prompt'));
  assert.ok(idleHealBtn, 'healBtn renders during PREFLIGHT_FAILED');
  assert.equal(idleHealBtn.disabled, false, 'healBtn re-enables when not busy');

  // 7b. Rejected includePaths save (e.g. PAT guardrail) leaves prior config.includePaths intact
  const origAlert = globalThis.alert;
  const alerts = [];
  globalThis.alert = (msg) => alerts.push(String(msg));
  try {
    bindHudConfigInputs({
      dom,
      config,
      state,
      resetPatchOidState: () => {},
      clearTargetOidState: () => {},
      renderState: () => {},
    });
    dom.includePathsInput.value = 'src/, ghp_1234567890abcdefghijklmnop123456';
    dom.includePathsInput.onchange();
    assert.equal(alerts.length, 1, 'rejected includePaths triggers security guardrail alert');
    assert.match(alerts[0], /GitHub Personal Access Token/i, 'alert cites PAT security guardrail');
    assert.deepEqual(
      config.includePaths,
      ['src/', 'shared/'],
      'rejected includePaths leaves prior config.includePaths intact',
    );
    assert.equal(
      dom.includePathsInput.value,
      'src/, shared/',
      'rejected includePaths restores DOM input value from intact config',
    );

    dom.includePathsInput.value = ' packages/edge-worker/ , shared/ ';
    dom.includePathsInput.onchange();
    assert.deepEqual(
      config.includePaths,
      ['packages/edge-worker/', 'shared/'],
      'valid includePaths updates config after save',
    );
    assert.equal(
      dom.includePathsInput.value,
      'packages/edge-worker/, shared/',
      'valid includePaths syncs normalized DOM input value',
    );

    // 7c. Throwing storage write during repo/branch/other text inputs leaves config intact and skips OID reset
    const throwingBindingsBuild = await esbuild.build({
      entryPoints: [path.join(ROOT, 'packages/userscript-hud/src/ui/hudConfigBindings.ts')],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
      plugins: [
        {
          name: 'mock-throwing-save-hud-config',
          setup(build) {
            build.onResolve({ filter: /^\.\.\/services\/storage$/ }, () => ({
              path: 'throwing-storage',
              namespace: 'test-mock',
            }));
            build.onLoad({ filter: /^throwing-storage$/, namespace: 'test-mock' }, () => ({
              contents: `
              export const clampLastCommitsCount = (v) => Number(v) || 30;
              export const formatFullRepoName = (r, o) => (r && r.includes('/') ? r : (o ? o + '/' + r : r));
              export const sanitizeNoGithubPat = (v) => String(v || '').trim();
              export const sanitizeRepo = (v) => String(v || '').trim();
              export const saveHudConfig = () => { throw new Error('Simulated GM_setValue failure'); };
            `,
              loader: 'js',
            }));
          },
        },
      ],
    });
    const { bindHudConfigInputs: bindThrowingInputs } = await import(
      `data:text/javascript;base64,${Buffer.from(throwingBindingsBuild.outputFiles[0].text).toString('base64')}`
    );

    const rollbackConfig = { ...config, targetBranch: 'feature/base' };
    const rollbackDom = buildHudDomTree(rollbackConfig, state);
    let resetOidCalls = 0;
    let clearTargetOidCalls = 0;
    alerts.length = 0;
    bindThrowingInputs({
      dom: rollbackDom,
      config: rollbackConfig,
      state,
      resetPatchOidState: () => {
        resetOidCalls++;
      },
      clearTargetOidState: () => {
        clearTargetOidCalls++;
      },
      renderState: () => {},
    });

    rollbackDom.repoInput.value = 'otherOwner/otherRepo';
    rollbackDom.repoInput.onchange();
    assert.equal(rollbackConfig.repo, config.repo, 'throwing save leaves config.repo intact');
    assert.equal(rollbackDom.repoInput.value, config.repo, 'throwing save restores dom.repoInput.value');
    assert.equal(resetOidCalls, 0, 'throwing repo save does not call resetPatchOidState');

    rollbackDom.branchInput.value = 'develop';
    rollbackDom.branchInput.onchange();
    assert.equal(rollbackConfig.branch, config.branch, 'throwing save leaves config.branch intact');
    assert.equal(rollbackDom.branchInput.value, config.branch, 'throwing save restores dom.branchInput.value');
    assert.equal(resetOidCalls, 0, 'throwing branch save does not call resetPatchOidState');

    rollbackDom.targetBranchInput.value = 'feature/next';
    rollbackDom.targetBranchInput.onchange();
    assert.equal(rollbackConfig.targetBranch, 'feature/base', 'throwing save leaves config.targetBranch intact');
    assert.equal(
      rollbackDom.targetBranchInput.value,
      'feature/base',
      'throwing save restores dom.targetBranchInput.value',
    );
    assert.equal(clearTargetOidCalls, 0, 'throwing targetBranch save does not call clearTargetOidState');

    rollbackDom.ownerInput.value = 'newOwner';
    rollbackDom.ownerInput.onchange();
    assert.equal(rollbackConfig.owner, config.owner, 'throwing save leaves config.owner intact');
    assert.equal(rollbackDom.ownerInput.value, config.owner, 'throwing save restores dom.ownerInput.value');

    rollbackDom.maxChunkCharsInput.value = '60000';
    rollbackDom.maxChunkCharsInput.onchange();
    assert.equal(
      rollbackConfig.maxChunkChars,
      config.maxChunkChars,
      'throwing save leaves config.maxChunkChars intact',
    );
    assert.equal(
      rollbackDom.maxChunkCharsInput.value,
      String(config.maxChunkChars),
      'throwing save restores dom.maxChunkCharsInput.value',
    );

    rollbackDom.workerUrlInput.value = 'https://other.example.com/';
    rollbackDom.workerUrlInput.onchange();
    assert.equal(rollbackConfig.workerUrl, config.workerUrl, 'throwing save leaves config.workerUrl intact');
    assert.equal(rollbackDom.workerUrlInput.value, config.workerUrl, 'throwing save restores dom.workerUrlInput.value');

    rollbackDom.secretInput.value = 'new-secret';
    rollbackDom.secretInput.onchange();
    assert.equal(rollbackConfig.workerSecret, config.workerSecret, 'throwing save leaves config.workerSecret intact');
    assert.equal(rollbackDom.secretInput.value, config.workerSecret, 'throwing save restores dom.secretInput.value');
    assert.equal(alerts.length, 7, 'every throwing text-input save alerts the user');
  } finally {
    globalThis.alert = origAlert;
  }

  console.log('PASS: Case 7 — healBtn isBusy lock & save-before-assign rollback across all text inputs verified');
}

/* ========================================================================== */
/* Case 8: Next Batch Button, Repair Double-Click Lock & Wrong-Repo Warning   */
/* ========================================================================== */
{
  const { doc } = setupEnv({ pathname: '/app/next-batch-and-wrong-repo' });
  globalThis.GM_setValue('worker_url', 'https://edge.example.com');
  globalThis.GM_setValue('worker_secret', 'sec');
  globalThis.GM_setValue('owner', 'alexanderpeschkaGit');
  globalThis.GM_setValue('owner_repo', 'alexanderpeschkaGit/DemoRepo');
  globalThis.GM_setValue('branch', 'main');
  globalThis.GM_setValue('target_branch', '8_12');
  globalThis.GM_setValue('head_oid', '1111111111111111111111111111111111111111');
  globalThis.GM_setValue('head_oid_scope', 'alexanderpeschkagit/demorepo#main');

  const composerEl = doc.createElement('textarea');
  composerEl.setAttribute('aria-label', 'Enter a prompt');
  composerEl.value = '';
  composerEl.focus = () => {};
  composerEl.dispatchEvent = () => true;
  doc.body.appendChild(composerEl);

  const shadowHudUrl = await bundleModule('packages/userscript-hud/src/ui/shadowHud.ts');
  const { mountShadowHud } = await import(shadowHudUrl);

  const origGmXhr = globalThis.GM_xmlhttpRequest;
  let queuedPatchRes = null;
  globalThis.GM_xmlhttpRequest = (opts) => {
    if (String(opts.url || '').includes('/releases/latest/download/gemini-bridge.user.js')) {
      opts.onload({
        status: 200,
        statusText: 'OK',
        responseText: '// ==UserScript==\n// @version 0.0.0\n// ==/UserScript==\n',
        responseHeaders: '',
      });
      return;
    }
    opts.onload({
      status: 200,
      statusText: 'OK',
      responseText: JSON.stringify(queuedPatchRes),
      responseHeaders: '',
    });
  };

  try {
    const hud = mountShadowHud();
    const shadowRoot = hud.getHostElement().shadowRoot;
    const statusBox = shadowRoot.querySelector('.hud-status-box');
    const applyAllBtn = shadowRoot.querySelectorAll('button').find((b) => b.textContent.includes('Apply All'));
    const checkAllBtn = shadowRoot.querySelectorAll('button').find((b) => b.textContent.includes('Check All'));

    // 8a. COMMITTED on distinct targetBranch -> ▶ Next Batch button injects live targetHeadOid
    const batch1Patch = {
      id: 'patch-batch1-commit',
      mode: 'v2_json',
      commitMessage: 'feat: batch 1',
      payload: {
        commitMessage: 'feat: batch 1',
        patches: [
          {
            path: 'src/batch1.ts',
            action: 'modify',
            blocks: [{ search: 'a', replace: 'b' }],
          },
        ],
      },
      timestamp: '11:00:00',
    };
    hud.addHarvestedPatch(batch1Patch);

    const committedTargetOid = '9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b';
    queuedPatchRes = {
      status: 'COMMITTED',
      newHeadOid: committedTargetOid,
      targetBranch: '8_12',
      pullRequestUrl: 'https://github.com/alexanderpeschkaGit/DemoRepo/compare/main...8_12?expand=1',
    };

    await applyAllBtn.onclick();
    assert.equal(hud.getState().status, 'COMMITTED', 'Apply All transitions to COMMITTED');
    assert.equal(hud.getState().targetHeadOid, committedTargetOid, 'targetHeadOid updated to newHeadOid');

    const findNextBatchBtn = () =>
      statusBox.querySelectorAll('button').find((b) => b.className.includes('hud-next-batch-btn'));
    const nextBatchBtn1 = findNextBatchBtn();
    assert.ok(nextBatchBtn1, '▶ Next Batch button renders in statusBox after COMMITTED');
    assert.equal(nextBatchBtn1.textContent, '▶ Next Batch');

    nextBatchBtn1.onclick();
    assert.equal(
      composerEl.value,
      'Next batch — targeting alexanderpeschkaGit/DemoRepo@8_12 (base headOid: 9a8b7c6)',
      'composer receives exact Next batch prompt with live targetBranch and 7-char targetHeadOid',
    );
    assert.equal(hud.getState().status, 'COMMITTED', 'clicking ▶ Next Batch preserves COMMITTED status');
    assert.match(hud.getState().statusMessage, /🔗 PR:/, 'clicking ▶ Next Batch preserves PR link in statusMessage');

    const nextBatchBtn2 = findNextBatchBtn();
    assert.equal(nextBatchBtn2.textContent, '✅ Next Batch Inserted', 'button transitions to ✅ Next Batch Inserted');
    nextBatchBtn2.onclick();
    assert.equal(
      composerEl.value,
      'Next batch — targeting alexanderpeschkaGit/DemoRepo@8_12 (base headOid: 9a8b7c6)',
      'clicking Next Batch a second time replaces in-place rather than concatenating',
    );

    // 8b. Double-click guard on 🔧 Send Repair Prompt to Chat
    composerEl.value = '';
    const failingPatch = {
      id: 'patch-fail-double-click',
      mode: 'v2_json',
      commitMessage: 'fix: failing syntax',
      payload: {
        commitMessage: 'fix: failing syntax',
        patches: [
          {
            path: 'src/fail.ts',
            action: 'modify',
            blocks: [{ search: 'const x = 1;', replace: 'const x = ;' }],
          },
        ],
      },
      timestamp: '11:01:00',
    };
    hud.addHarvestedPatch(failingPatch);

    queuedPatchRes = {
      status: 'PREFLIGHT_FAILED',
      evaluatedBranch: '8_12',
      evaluatedHeadOid: committedTargetOid,
      errors: [
        {
          file: 'src/fail.ts',
          line: 1,
          column: 11,
          stage: 'OXC_SYNTAX',
          message: 'Unexpected token',
        },
      ],
      fileContexts: [
        {
          path: 'src/fail.ts',
          source: 'post_patch',
          startLine: 1,
          endLine: 1,
          content: 'const x = ;',
        },
      ],
    };

    await checkAllBtn.onclick();
    assert.equal(hud.getState().status, 'PREFLIGHT_FAILED');
    assert.equal(hud.getState().repairPromptInserted, false);

    const findRepairBtn = () =>
      statusBox
        .querySelectorAll('button')
        .find((b) => b.textContent.includes('Send Repair Prompt') || b.textContent === '✅ Inserted');
    const repairBtn1 = findRepairBtn();
    assert.ok(repairBtn1, 'Send Repair Prompt button renders on PREFLIGHT_FAILED');
    assert.equal(repairBtn1.textContent, '🔧 Send Repair Prompt to Chat');
    assert.equal(repairBtn1.disabled, false);

    repairBtn1.onclick();
    assert.match(composerEl.value, /#solve Linter & Preflight Repair Prompt \(Repair #1\)/);
    assert.equal(hud.getState().retryCount, 1);
    assert.equal(hud.getState().repairPromptInserted, true);

    const repairBtnAfterClick = findRepairBtn();
    assert.equal(repairBtnAfterClick.textContent, '✅ Inserted', 'repair button transitions to ✅ Inserted');
    assert.equal(repairBtnAfterClick.disabled, true, 'repair button is disabled after insertion');

    const promptSnapshotAfterFirstClick = composerEl.value;
    repairBtnAfterClick.onclick();
    assert.equal(composerEl.value, promptSnapshotAfterFirstClick, 'second click on repair button is a strict no-op');
    assert.equal(hud.getState().retryCount, 1, 'retryCount does not increment on second click');

    // Fresh Check All resets repairPromptInserted and re-enables button
    await checkAllBtn.onclick();
    assert.equal(hud.getState().repairPromptInserted, false, 'fresh Check All resets repairPromptInserted');
    const repairBtnReenabled = findRepairBtn();
    assert.equal(repairBtnReenabled.disabled, false, 'repair button re-enables after fresh Check All');
    assert.equal(repairBtnReenabled.textContent, '🔧 Send Repair Prompt to Chat');

    // 8c. Wrong-repo / 100%-missing-file guard (>= 2 modify files all missing)
    hud.getState().harvestedPatches.length = 0;
    const wrongRepoPatch = {
      id: 'patch-wrong-repo-3-files',
      mode: 'v2_json',
      commitMessage: 'feat: wrong repo',
      payload: {
        commitMessage: 'feat: wrong repo',
        patches: [
          {
            path: 'src/one.ts',
            action: 'modify',
            blocks: [{ search: '1', replace: '2' }],
          },
          {
            path: 'src/two.ts',
            action: 'modify',
            blocks: [{ search: '1', replace: '2' }],
          },
          {
            path: 'src/three.ts',
            action: 'modify',
            blocks: [{ search: '1', replace: '2' }],
          },
        ],
      },
      timestamp: '11:02:00',
    };
    hud.addHarvestedPatch(wrongRepoPatch);

    queuedPatchRes = {
      status: 'PREFLIGHT_FAILED',
      evaluatedBranch: '8_12',
      evaluatedHeadOid: committedTargetOid,
      errors: [
        {
          file: 'src/one.ts',
          stage: 'SEARCH_REPLACE',
          message: 'Target file does not exist in branch (cannot apply modify action)',
        },
        {
          file: 'src/two.ts',
          stage: 'SEARCH_REPLACE',
          message: 'Target file does not exist in branch (cannot apply modify action)',
        },
        {
          file: 'src/three.ts',
          stage: 'SEARCH_REPLACE',
          message: 'Target file does not exist in branch (cannot apply modify action)',
        },
      ],
    };

    await checkAllBtn.onclick();
    assert.equal(
      hud.getState().lastRepairMeta?.likelyWrongRepoOrBranch,
      true,
      '3/3 missing modify files sets likelyWrongRepoOrBranch',
    );
    const wrongRepoWarnEl = statusBox.querySelector('.hud-wrong-repo-warning');
    assert.ok(wrongRepoWarnEl, '.hud-wrong-repo-warning renders when all modify files are missing');
    assert.match(wrongRepoWarnEl.textContent, /Wrong repo\/branch selected in HUD\?/);
    assert.match(wrongRepoWarnEl.textContent, /All 3 modified file\(s\) do not exist/);
    const cautiousRepairBtn = findRepairBtn();
    assert.equal(
      cautiousRepairBtn.textContent,
      '🔧 Send Repair Prompt Anyway',
      'button label switches to cautious variant',
    );

    // Single missing file does NOT trigger wrong-repo warning
    const clearQueueBtn = shadowRoot.querySelectorAll('button').find((b) => b.textContent.includes('Clear'));
    clearQueueBtn.onclick();
    hud.addHarvestedPatch({
      id: 'patch-single-missing',
      mode: 'v2_json',
      commitMessage: 'feat: single missing',
      payload: {
        commitMessage: 'feat: single missing',
        patches: [
          {
            path: 'src/only-one.ts',
            action: 'modify',
            blocks: [{ search: '1', replace: '2' }],
          },
        ],
      },
      timestamp: '11:03:00',
    });
    queuedPatchRes = {
      status: 'PREFLIGHT_FAILED',
      evaluatedBranch: '8_12',
      evaluatedHeadOid: committedTargetOid,
      errors: [
        {
          file: 'src/only-one.ts',
          stage: 'SEARCH_REPLACE',
          message: 'Target file does not exist in branch (cannot apply modify action)',
        },
      ],
    };
    await checkAllBtn.onclick();
    assert.equal(
      Boolean(hud.getState().lastRepairMeta?.likelyWrongRepoOrBranch),
      false,
      'single missing file does NOT trigger wrong-repo warning',
    );
    assert.equal(
      statusBox.querySelector('.hud-wrong-repo-warning'),
      null,
      'no .hud-wrong-repo-warning for 1 missing file',
    );
    assert.equal(findRepairBtn().textContent, '🔧 Send Repair Prompt to Chat');

    // 1 missing + 1 search-mismatch does NOT trigger wrong-repo warning
    clearQueueBtn.onclick();
    hud.addHarvestedPatch({
      id: 'patch-mixed-errors',
      mode: 'v2_json',
      commitMessage: 'feat: mixed errors',
      payload: {
        commitMessage: 'feat: mixed errors',
        patches: [
          {
            path: 'src/missing.ts',
            action: 'modify',
            blocks: [{ search: '1', replace: '2' }],
          },
          {
            path: 'src/existing.ts',
            action: 'modify',
            blocks: [{ search: 'old', replace: 'new' }],
          },
        ],
      },
      timestamp: '11:04:00',
    });
    queuedPatchRes = {
      status: 'PREFLIGHT_FAILED',
      evaluatedBranch: '8_12',
      evaluatedHeadOid: committedTargetOid,
      errors: [
        {
          file: 'src/missing.ts',
          stage: 'SEARCH_REPLACE',
          message: 'Target file does not exist in branch (cannot apply modify action)',
        },
        {
          file: 'src/existing.ts',
          stage: 'SEARCH_REPLACE',
          message: 'Search block not found in file',
        },
      ],
    };
    await checkAllBtn.onclick();
    assert.equal(
      Boolean(hud.getState().lastRepairMeta?.likelyWrongRepoOrBranch),
      false,
      '1 missing + 1 search mismatch does NOT trigger wrong-repo warning',
    );
    assert.equal(
      statusBox.querySelector('.hud-wrong-repo-warning'),
      null,
      'no .hud-wrong-repo-warning for mixed errors',
    );
    assert.equal(findRepairBtn().textContent, '🔧 Send Repair Prompt to Chat');
  } finally {
    globalThis.GM_xmlhttpRequest = origGmXhr;
  }

  console.log(
    'PASS: Case 8 — COMMITTED ▶ Next Batch button, repair double-click lock, and wrong-repo 100%-missing-file warning verified',
  );
}

console.log('HUD Canvas, Review Scope & Apply-All regression suite: PASS');

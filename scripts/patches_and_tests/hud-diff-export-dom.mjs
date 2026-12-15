/**
 * Lightweight Fake DOM, browser/Tampermonkey globals, and Shadow HUD bundle loader
 * for test-hud-diff-export.mjs.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export class FakeClassList {
  constructor(el) {
    this.el = el;
  }
  get tokens() {
    return String(this.el.className || '').split(/\s+/).filter(Boolean);
  }
  add(...names) {
    const set = new Set(this.tokens);
    for (const n of names) set.add(n);
    this.el.className = [...set].join(' ');
  }
  remove(...names) {
    const rm = new Set(names);
    this.el.className = this.tokens.filter((t) => !rm.has(t)).join(' ');
  }
  contains(name) {
    return this.tokens.includes(name);
  }
  toggle(name, force) {
    const next = force === undefined ? !this.contains(name) : Boolean(force);
    if (next) this.add(name);
    else this.remove(name);
    return next;
  }
}

export class FakeElement {
  constructor(tagName, doc) {
    this.tagName = String(tagName).toUpperCase();
    this.ownerDocument = doc;
    this.id = '';
    this.className = '';
    this.classList = new FakeClassList(this);
    this.style = { cssText: '' };
    this.attributes = new Map();
    this.children = [];
    this.parentElement = null;
    this.parentNode = null;
    this._text = '';
    this.value = '';
    this.checked = false;
    this.disabled = false;
    this.onclick = null;
    this.onchange = null;
    this.oninput = null;
    this.title = '';
    this.type = '';
    this.shadowRoot = null;
    this.isConnected = false;
  }
  get textContent() {
    if (this.children.length === 0) return this._text;
    return this._text + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v) {
    this._text = String(v);
    this.children = [];
  }
  get previousElementSibling() {
    if (!this.parentElement) return null;
    const idx = this.parentElement.children.indexOf(this);
    return idx > 0 ? this.parentElement.children[idx - 1] : null;
  }
  setAttribute(k, v) {
    const s = String(v);
    if (k === 'id') this.id = s;
    if (k === 'class') this.className = s;
    this.attributes.set(k, s);
  }
  getAttribute(k) {
    if (k === 'id' && this.id) return this.id;
    return this.attributes.has(k) ? this.attributes.get(k) : null;
  }
  hasAttribute(k) { return this.getAttribute(k) !== null; }
  removeAttribute(k) { this.attributes.delete(k); }
  appendChild(child) {
    child.parentElement = this;
    child.parentNode = this;
    child.isConnected = true;
    this.children.push(child);
    return child;
  }
  append(...nodes) {
    for (const node of nodes) {
      if (typeof node === 'string') this._text += node;
      else if (node) this.appendChild(node);
    }
  }
  insertBefore(child, ref) {
    const idx = this.children.indexOf(ref);
    child.parentElement = this;
    child.parentNode = this;
    child.isConnected = true;
    if (idx === -1) this.children.push(child);
    else this.children.splice(idx, 0, child);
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
    return node === this || this.children.some((c) => c.contains(node));
  }
  attachShadow() {
    this.shadowRoot = new FakeElement('shadow-root', this.ownerDocument);
    return this.shadowRoot;
  }
  addEventListener() {}
  removeEventListener() {}
  setPointerCapture() {}
  releasePointerCapture() {}
  getBoundingClientRect() {
    return { left: 100, top: 100, right: 200, bottom: 132, width: 100, height: 32 };
  }
  click() {
    if (typeof this.onclick === 'function') this.onclick({ target: this });
  }
  querySelectorAll(sel) {
    const res = [];
    const walk = (el) => {
      for (const ch of el.children) {
        if (
          (sel.startsWith('.') && ch.classList.contains(sel.slice(1))) ||
          (sel.startsWith('#') && ch.id === sel.slice(1)) ||
          ch.tagName === sel.toUpperCase()
        ) {
          res.push(ch);
        }
        walk(ch);
      }
    };
    walk(this);
    return res;
  }
  querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
}

export class FakeDocument {
  constructor() {
    this.documentElement = new FakeElement('html', this);
    this.documentElement.isConnected = true;
    this.body = new FakeElement('body', this);
    this.head = new FakeElement('head', this);
    this.documentElement.appendChild(this.head);
    this.documentElement.appendChild(this.body);
  }
  createElement(tag) { return new FakeElement(tag, this); }
  getElementById(id) { return this.documentElement.querySelector(`#${id}`); }
  querySelector(sel) { return this.documentElement.querySelector(sel); }
  querySelectorAll(sel) { return this.documentElement.querySelectorAll(sel); }
  addEventListener() {}
  removeEventListener() {}
}

export function installHudDiffGlobals({ oidMain, initialDryRunResponse }) {
  const gmStore = new Map([
    ['worker_url', 'https://worker.example.dev'],
    ['worker_secret', 'test-secret'],
    ['owner', 'test'],
    ['owner_repo', 'test/demo'],
    ['branch', 'main'],
  ]);
  const copiedTexts = [];
  const lsStore = new Map();

  globalThis.document = new FakeDocument();
  globalThis.window = {
    location: {
      origin: 'https://gemini.google.com',
      pathname: '/app/diff-test',
      hostname: 'gemini.google.com',
      href: 'https://gemini.google.com/app/diff-test',
    },
    innerWidth: 1440,
    innerHeight: 900,
    addEventListener() {},
    removeEventListener() {},
    confirm: () => true,
    prompt: () => null,
  };
  globalThis.localStorage = {
    getItem: (k) => (lsStore.has(k) ? lsStore.get(k) : null),
    setItem: (k, v) => lsStore.set(k, String(v)),
    removeItem: (k) => lsStore.delete(k),
    clear: () => lsStore.clear(),
  };
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  globalThis.requestAnimationFrame = (cb) => {
    cb(0);
    return 1;
  };
  globalThis.fetch = async (url) => {
    if (String(url || '').includes('gemini-bridge.user.js')) {
      return new Response('// ==UserScript==\n// @version 2.0.0\n// ==/UserScript==\n', { status: 200 });
    }
    return new Response('{}', { status: 200, headers: { 'Content-Type': 'application/json' } });
  };
  Object.defineProperty(globalThis, 'navigator', {
    configurable: true,
    value: {
      clipboard: {
        writeText: async (txt) => {
          copiedTexts.push(txt);
        },
      },
    },
  });
  globalThis.GM_getValue = (k, def) => (gmStore.has(k) ? gmStore.get(k) : def);
  globalThis.GM_setValue = (k, v) => {
    gmStore.set(k, v);
  };
  globalThis.GM_info = { script: { version: '2.0.0' } };

  let nextDryRunResponse = initialDryRunResponse;
  let nextApplyResponse = {
    status: 'COMMITTED',
    newHeadOid: '2222222222222222222222222222222222222222',
    targetBranch: 'main',
  };

  globalThis.GM_xmlhttpRequest = (opts) => {
    const ok = (body) =>
      opts.onload?.({
        status: 200,
        statusText: 'OK',
        responseText: typeof body === 'string' ? body : JSON.stringify(body),
        responseHeaders: '',
      });
    const url = String(opts.url || '');
    if (url.endsWith('/api/patch')) {
      const reqBody = JSON.parse(opts.data || '{}');
      ok(reqBody.dryRun ? nextDryRunResponse : nextApplyResponse);
      return;
    }
    if (url.endsWith('/api/merge')) {
      ok({
        status: 'MERGED',
        mergeCommitOid: '3333333333333333333333333333333333333333',
        branchDeleted: true,
        mergeMethod: 'pr_squash',
      });
      return;
    }
    if (url.endsWith('/api/branch-head')) {
      ok({ headOid: oidMain });
      return;
    }
    if (url.includes('gemini-bridge.user.js')) {
      ok('// ==UserScript==\n// @version 2.0.0\n// ==/UserScript==\n');
      return;
    }
    ok({ status: 'ok', version: '2.0.0' });
  };

  return {
    copiedTexts,
    gmStore,
    setNextDryRunResponse: (res) => {
      nextDryRunResponse = res;
    },
    setNextApplyResponse: (res) => {
      nextApplyResponse = res;
    },
  };
}

export async function loadMountShadowHud({ rootDir, esbuild }) {
  const hudTmp = path.join(os.tmpdir(), `hud-diff-test-${process.pid}.mjs`);
  await esbuild.build({
    entryPoints: [path.join(rootDir, 'packages/userscript-hud/src/ui/shadowHud.ts')],
    bundle: true,
    outfile: hudTmp,
    format: 'esm',
    platform: 'node',
  });
  const { mountShadowHud } = await import(pathToFileURL(hudTmp).href);
  try {
    fs.unlinkSync(hudTmp);
  } catch {}
  return mountShadowHud;
}

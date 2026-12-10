#!/usr/bin/env node
/**
 * Regression Suite: SPA Mount Guard, AI Studio /apps Recovery & CSP Styling
 *
 * Asserts:
 * 1. `resolveHudMountParent()` prefers `document.documentElement` and falls back to `document.body`.
 * 2. `buildHudDomTree()` sets `HUD_HOST_CSS_TEXT`, adds `pointer-events: auto` to `.hud-trigger`/`.hud-panel`,
 *    propagates CSP `nonce` (IDL `.nonce` & attribute) to `<style>`, and assigns `adoptedStyleSheets`.
 * 3. `startHudMountGuard()` detects `#gemini-edge-hud-root` detachment, re-attaches the same host
 *    without duplicates or infinite observer loops, and restores tampered `hidden`/`style` attributes.
 * 4. `observeSpaNavigations()` & `startHudMountGuard()` handle `history.pushState`, `replaceState`,
 *    `popstate`, and `window.navigation` (`currententrychange`), aborting prior route settle timers
 *    on rapid navigation; `stop()` restores `history` methods and removes listeners.
 * 5. `reportHudInitFailure()` mounts `#gemini-edge-hud-init-error` onto `document.documentElement`
 *    even when `document.body` is `null`.
 * 6. Zero raw `innerHTML` / `outerHTML` / `insertAdjacentHTML` in `spaMountGuard.ts` and modified HUD files.
 */

import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveEsbuild } from "./ts-loader.mjs";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const esbuild = resolveEsbuild(ROOT);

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

const activeObservers = new Set();

function notifyObservers(target, type, attributeName = null) {
  for (const obs of activeObservers) {
    obs._enqueue(target, type, attributeName);
  }
}

class FakeClassList {
  constructor(el) {
    this.el = el;
  }
  _tokens() {
    return (this.el.className || "").split(/\s+/).filter(Boolean);
  }
  _set(tokens) {
    this.el.className = Array.from(new Set(tokens)).join(" ");
  }
  contains(cls) {
    return this._tokens().includes(cls);
  }
  add(...classes) {
    this._set([...this._tokens(), ...classes]);
  }
  remove(...classes) {
    this._set(this._tokens().filter((t) => !classes.includes(t)));
  }
  toggle(cls, force) {
    const has = this.contains(cls);
    const next = force !== undefined ? Boolean(force) : !has;
    if (next) this.add(cls);
    else this.remove(cls);
    return next;
  }
}

class FakeStyle {
  constructor(el) {
    this._el = el;
    this._cssText = "";
    this.display = "";
    this.visibility = "";
    this.opacity = "";
    this.position = "";
    this.zIndex = "";
    this.pointerEvents = "";
    this.left = "";
    this.top = "";
    this.right = "";
    this.bottom = "";
    this.color = "";
    this.flex = "";
  }
  get cssText() {
    return this._cssText;
  }
  set cssText(val) {
    this._cssText = String(val);
    if (this._cssText.includes("display: block")) this.display = "block";
    if (this._cssText.includes("visibility: visible"))
      this.visibility = "visible";
    if (this._cssText.includes("opacity: 1")) this.opacity = "1";
    if (this._cssText.includes("display: none")) this.display = "none";
    if (this._el) {
      this._el.attributes.set("style", this._cssText);
      notifyObservers(this._el, "attributes", "style");
    }
  }
}

class FakeElement {
  constructor(tag = "div", ownerDoc = null) {
    this.tagName = tag.toUpperCase();
    this._doc = ownerDoc;
    this.children = [];
    this.childNodes = this.children;
    this.parentNode = null;
    this.style = new FakeStyle(this);
    this.className = "";
    this.classList = new FakeClassList(this);
    this._text = "";
    this.id = "";
    this.title = "";
    this.type = "";
    this.value = "";
    this.min = "";
    this.max = "";
    this.placeholder = "";
    this.checked = false;
    this.disabled = false;
    this.tabIndex = -1;
    this.nonce = "";
    this.attributes = new Map();
    this.listeners = new Map();
    this.shadowRoot = null;
    this.onclick = null;
    this.onchange = null;
  }
  get isConnected() {
    let cur = this;
    while (cur) {
      if (
        this._doc &&
        (cur === this._doc.documentElement || cur === this._doc.body)
      ) {
        return true;
      }
      cur = cur.parentNode;
    }
    return false;
  }
  get parentElement() {
    return this.parentNode;
  }
  get previousElementSibling() {
    if (!this.parentNode) return null;
    const idx = this.parentNode.children.indexOf(this);
    return idx > 0 ? this.parentNode.children[idx - 1] : null;
  }
  get textContent() {
    return this._text;
  }
  set textContent(v) {
    this._text = String(v);
    if (v === "") this.children = [];
  }
  appendChild(child) {
    if (child.parentNode && child.parentNode !== this) {
      child.parentNode.removeChild(child);
    }
    if (!this.children.includes(child)) {
      this.children.push(child);
    }
    child.parentNode = this;
    notifyObservers(this, "childList");
    return child;
  }
  insertBefore(newNode, refNode) {
    if (!refNode) return this.appendChild(newNode);
    const idx = this.children.indexOf(refNode);
    if (idx === -1) return this.appendChild(newNode);
    this.children.splice(idx, 0, newNode);
    newNode.parentNode = this;
    notifyObservers(this, "childList");
    return newNode;
  }
  removeChild(child) {
    const idx = this.children.indexOf(child);
    if (idx !== -1) {
      this.children.splice(idx, 1);
      child.parentNode = null;
      notifyObservers(this, "childList");
    }
    return child;
  }
  remove() {
    if (this.parentNode) {
      this.parentNode.removeChild(this);
    }
  }
  setAttribute(k, v) {
    const strVal = String(v);
    this.attributes.set(k, strVal);
    if (k === "style") {
      this.style._cssText = strVal;
      if (strVal.includes("display: none")) this.style.display = "none";
    }
    notifyObservers(this, "attributes", k);
  }
  getAttribute(k) {
    return this.attributes.get(k) ?? null;
  }
  hasAttribute(k) {
    return this.attributes.has(k);
  }
  removeAttribute(k) {
    if (this.attributes.delete(k)) {
      notifyObservers(this, "attributes", k);
    }
  }
  addEventListener(t, f) {
    const arr = this.listeners.get(t) || [];
    arr.push(f);
    this.listeners.set(t, arr);
  }
  removeEventListener(t, f) {
    const arr = this.listeners.get(t) || [];
    this.listeners.set(
      t,
      arr.filter((x) => x !== f),
    );
  }
  dispatchEvent(e) {
    for (const f of this.listeners.get(e.type) || []) f(e);
  }
  querySelector() {
    return null;
  }
  querySelectorAll() {
    return [];
  }
  getBoundingClientRect() {
    return {
      left: 1228,
      top: 72,
      width: 36,
      height: 36,
      right: 1264,
      bottom: 108,
    };
  }
  attachShadow() {
    this.shadowRoot = new FakeElement("shadow-root", this._doc);
    this.shadowRoot.parentNode = this;
    this.shadowRoot.adoptedStyleSheets = [];
    return this.shadowRoot;
  }
}

class FakeMutationObserver {
  constructor(callback) {
    this.callback = callback;
    this.targets = [];
    this.queue = [];
    this.scheduled = false;
  }
  observe(target, options = {}) {
    this.targets.push({ target, options });
    activeObservers.add(this);
  }
  disconnect() {
    this.targets = [];
    this.queue = [];
    activeObservers.delete(this);
  }
  takeRecords() {
    const records = this.queue.slice();
    this.queue = [];
    return records;
  }
  _enqueue(target, type, attributeName) {
    const matches = this.targets.some(({ target: t, options }) => {
      if (t !== target) return false;
      if (type === "childList") return Boolean(options.childList);
      if (type === "attributes") {
        if (!options.attributes) return false;
        if (Array.isArray(options.attributeFilter)) {
          return options.attributeFilter.includes(attributeName);
        }
        return true;
      }
      return false;
    });
    if (!matches) return;
    this.queue.push({ type, target, attributeName });
    if (!this.scheduled) {
      this.scheduled = true;
      queueMicrotask(() => {
        this.scheduled = false;
        const batch = this.takeRecords();
        if (batch.length > 0 && this.targets.length > 0) {
          this.callback(batch, this);
        }
      });
    }
  }
}

class FakeCSSStyleSheet {
  constructor() {
    this.cssText = "";
  }
  replaceSync(text) {
    this.cssText = String(text);
  }
}

function createMockEnv(
  initialUrl = "https://aistudio.google.com/prompts/new_chat",
) {
  activeObservers.clear();
  const gmStore = new Map();
  const localStore = new Map();
  const winListeners = new Map();
  const docListeners = new Map();
  const navListeners = new Map();
  const locationState = {
    href: initialUrl,
    hostname: new URL(initialUrl).hostname,
    origin: new URL(initialUrl).origin,
    pathname: new URL(initialUrl).pathname,
  };

  const doc = {
    hidden: false,
    readyState: "complete",
    documentElement: null,
    body: null,
    nonceElements: [],
    createElement(tag) {
      return new FakeElement(tag, doc);
    },
    getElementById(id) {
      const search = (node) => {
        if (!node) return null;
        if (node.id === id) return node;
        for (const child of node.children || []) {
          const hit = search(child);
          if (hit) return hit;
        }
        return null;
      };
      return search(doc.documentElement) || search(doc.body);
    },
    querySelectorAll(selector) {
      if (selector === "style[nonce], script[nonce]") {
        return doc.nonceElements;
      }
      return [];
    },
    querySelector() {
      return null;
    },
    addEventListener(t, f) {
      const arr = docListeners.get(t) || [];
      arr.push(f);
      docListeners.set(t, arr);
    },
    removeEventListener(t, f) {
      const arr = docListeners.get(t) || [];
      docListeners.set(
        t,
        arr.filter((x) => x !== f),
      );
    },
    dispatchEvent(e) {
      for (const f of docListeners.get(e.type) || []) f(e);
    },
  };

  doc.documentElement = new FakeElement("html", doc);
  doc.body = new FakeElement("body", doc);
  doc.documentElement.appendChild(doc.body);

  const navigationTarget = {
    addEventListener(t, f) {
      const arr = navListeners.get(t) || [];
      arr.push(f);
      navListeners.set(t, arr);
    },
    removeEventListener(t, f) {
      const arr = navListeners.get(t) || [];
      navListeners.set(
        t,
        arr.filter((x) => x !== f),
      );
    },
    dispatchEvent(e) {
      for (const f of navListeners.get(e.type) || []) f(e);
    },
  };

  const updateUrl = (url) => {
    const resolved = new URL(String(url), locationState.href);
    locationState.href = resolved.href;
    locationState.hostname = resolved.hostname;
    locationState.origin = resolved.origin;
    locationState.pathname = resolved.pathname;
  };

  const historyMock = {
    pushState(_state, _title, url) {
      if (url !== undefined) updateUrl(url);
    },
    replaceState(_state, _title, url) {
      if (url !== undefined) updateUrl(url);
    },
  };

  const win = {
    innerWidth: 1280,
    innerHeight: 800,
    location: locationState,
    history: historyMock,
    navigation: navigationTarget,
    addEventListener(t, f) {
      const arr = winListeners.get(t) || [];
      arr.push(f);
      winListeners.set(t, arr);
    },
    removeEventListener(t, f) {
      const arr = winListeners.get(t) || [];
      winListeners.set(
        t,
        arr.filter((x) => x !== f),
      );
    },
    dispatchEvent(e) {
      for (const f of winListeners.get(e.type) || []) f(e);
    },
  };
  win.top = win;
  win.self = win;

  globalThis.window = win;
  globalThis.document = doc;
  globalThis.location = locationState;
  globalThis.history = historyMock;
  globalThis.MutationObserver = FakeMutationObserver;
  globalThis.CSSStyleSheet = FakeCSSStyleSheet;
  globalThis.GM_info = { script: { version: "0.80.30" } };
  globalThis.GM_getValue = (k, def) => (gmStore.has(k) ? gmStore.get(k) : def);
  globalThis.GM_setValue = (k, v) => gmStore.set(k, v);
  globalThis.GM_xmlhttpRequest = () => {};
  globalThis.localStorage = {
    getItem: (k) => (localStore.has(k) ? localStore.get(k) : null),
    setItem: (k, v) => localStore.set(k, String(v)),
    removeItem: (k) => localStore.delete(k),
    clear: () => localStore.clear(),
  };

  return {
    doc,
    win,
    locationState,
    historyMock,
    navigationTarget,
    updateUrl,
    winListeners,
    navListeners,
  };
}

const spaGuardUrl = await bundleModule(
  "packages/userscript-hud/src/dom/spaMountGuard.ts",
);
const {
  resolveHudMountParent,
  findDocumentStyleNonce,
  observeSpaNavigations,
  startHudMountGuard,
} = await import(spaGuardUrl);

const stylesUrl = await bundleModule(
  "packages/userscript-hud/src/ui/hudStylesAndDom.ts",
);
const { HUD_HOST_CSS_TEXT, HUD_STYLES } = await import(stylesUrl);

const domTreeUrl = await bundleModule(
  "packages/userscript-hud/src/ui/hudDomTree.ts",
);
const { buildHudDomTree } = await import(domTreeUrl);

const shadowHudUrl = await bundleModule(
  "packages/userscript-hud/src/ui/shadowHud.ts",
);
const { mountShadowHud } = await import(shadowHudUrl);

const runtimeInfoUrl = await bundleModule(
  "packages/userscript-hud/src/services/runtimeInfo.ts",
);
const { reportHudInitFailure } = await import(runtimeInfoUrl);

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ============================================================================
// Case 1: resolveHudMountParent prefers documentElement & falls back to body
// ============================================================================
{
  const env = createMockEnv();
  assert.equal(
    resolveHudMountParent(),
    env.doc.documentElement,
    "prefers documentElement over body",
  );

  env.doc.body = null;
  assert.equal(
    resolveHudMountParent(),
    env.doc.documentElement,
    "works even when body is null",
  );

  env.doc.documentElement = null;
  env.doc.body = new FakeElement("body", env.doc);
  assert.equal(
    resolveHudMountParent(),
    env.doc.body,
    "falls back to document.body when documentElement is absent",
  );
  console.log(
    "PASS: Case 1 — resolveHudMountParent prefers documentElement and falls back to body",
  );
}

// ============================================================================
// Case 2: buildHudDomTree host CSS, pointer-events, CSP nonce & adoptedStyleSheets
// ============================================================================
{
  const env = createMockEnv("https://aistudio.google.com/apps");

  // Chromium clears getAttribute('nonce') while exposing el.nonce
  const scriptWithIdlNonce = new FakeElement("script", env.doc);
  scriptWithIdlNonce.nonce = "idl-nonce-abc123";
  env.doc.nonceElements = [scriptWithIdlNonce];
  assert.equal(
    findDocumentStyleNonce(),
    "idl-nonce-abc123",
    "reads IDL .nonce when attribute is empty",
  );

  const config = {
    workerUrl: "https://edge.example.com",
    workerSecret: "secret",
    owner: "acme",
    repo: "acme/project",
    branch: "main",
    targetBranch: "",
    includePaths: [],
    persistToGitHub: false,
    maxChunkChars: 950000,
    includeRecentCommits: false,
  };
  const state = {
    headOid: "",
    targetHeadOid: "",
    targetHeadBranch: "",
    lastMixStats: null,
    status: "IDLE",
    statusMessage: "Ready",
    retryCount: 0,
    lastErrors: [],
    harvestedPatches: [],
    continuationQueue: [],
  };

  const dom = buildHudDomTree(config, state);
  assert.equal(
    dom.host.parentNode,
    env.doc.documentElement,
    "host mounts directly onto documentElement",
  );
  assert.equal(
    dom.host.style.cssText,
    HUD_HOST_CSS_TEXT,
    "host uses isolated HUD_HOST_CSS_TEXT",
  );
  assert.match(HUD_HOST_CSS_TEXT, /pointer-events:\s*none\s*!important/);
  assert.match(HUD_STYLES, /\.hud-trigger\s*\{[^}]*pointer-events:\s*auto;/);
  assert.match(HUD_STYLES, /\.hud-panel\s*\{[^}]*pointer-events:\s*auto;/);

  const styleEl = dom.shadowRoot.children.find((c) => c.tagName === "STYLE");
  assert.ok(styleEl, "Shadow DOM style element exists");
  assert.equal(
    styleEl.nonce,
    "idl-nonce-abc123",
    "styleEl.nonce receives CSP nonce",
  );
  assert.equal(
    styleEl.getAttribute("nonce"),
    "idl-nonce-abc123",
    "styleEl nonce attribute receives CSP nonce",
  );
  assert.equal(
    dom.shadowRoot.adoptedStyleSheets.length,
    1,
    "adoptedStyleSheets populated when CSSStyleSheet exists",
  );
  assert.equal(dom.shadowRoot.adoptedStyleSheets[0].cssText, HUD_STYLES);

  // Attribute-only fallback nonce check
  const attrOnlyEl = new FakeElement("style", env.doc);
  attrOnlyEl.setAttribute("nonce", "attr-nonce-xyz");
  env.doc.nonceElements = [attrOnlyEl];
  assert.equal(
    findDocumentStyleNonce(),
    "attr-nonce-xyz",
    "falls back to attribute nonce",
  );
  console.log(
    "PASS: Case 2 — buildHudDomTree hardens host CSS, pointer-events, CSP nonce, and adoptedStyleSheets",
  );
}

// ============================================================================
// Case 3: startHudMountGuard recovers detached/tampered host without loops
// ============================================================================
{
  const env = createMockEnv("https://aistudio.google.com/apps");
  const controller = mountShadowHud();
  const host = controller.getHostElement();
  assert.ok(host, "controller exposes getHostElement()");
  assert.equal(host.parentNode, env.doc.documentElement);

  let ensureCalls = 0;
  const stop = startHudMountGuard({
    getHost: () => controller.getHostElement?.() ?? null,
    ensureMounted: () => {
      ensureCalls += 1;
      return controller.ensureMounted?.() ?? false;
    },
    settleMs: 15,
    followUpMs: 40,
  });

  const initialCalls = ensureCalls;

  // Simulate hydration sweep detaching the HUD host and replacing document.body
  host.remove();
  env.doc.body.remove();
  const newBody = env.doc.createElement("body");
  env.doc.documentElement.appendChild(newBody);
  env.doc.body = newBody;

  await delay(40);
  assert.equal(
    host.parentNode,
    env.doc.documentElement,
    "detached host is re-attached onto documentElement",
  );
  assert.equal(
    env.doc.documentElement.children.filter(
      (c) => c.id === "gemini-edge-hud-root",
    ).length,
    1,
    "re-attaches same host with zero duplicates",
  );

  // Simulate framework tampering with hidden/style attributes
  host.setAttribute("hidden", "");
  host.setAttribute("style", "display: none");
  host.style.cssText = "display: none";

  await delay(40);
  assert.equal(host.hasAttribute("hidden"), false, "hidden attribute stripped");
  assert.equal(
    host.style.cssText,
    HUD_HOST_CSS_TEXT,
    "HUD_HOST_CSS_TEXT restored",
  );

  // Verify no runaway MutationObserver feedback loop after stabilization
  const callsAfterRecovery = ensureCalls;
  await delay(50);
  assert.equal(
    ensureCalls,
    callsAfterRecovery,
    "observer stops firing once host is stabilized (no infinite loop)",
  );
  assert.ok(
    callsAfterRecovery > initialCalls && callsAfterRecovery < initialCalls + 10,
  );

  stop();
  console.log(
    "PASS: Case 3 — startHudMountGuard recovers detached/tampered host cleanly with zero loops",
  );
}

// ============================================================================
// Case 4: observeSpaNavigations & startHudMountGuard abort stale route settles
// ============================================================================
{
  const env = createMockEnv("https://aistudio.google.com/prompts/new_chat");
  const controller = mountShadowHud();
  const origPush = env.historyMock.pushState;
  const origReplace = env.historyMock.replaceState;

  const settledUrls = [];
  const seenNavEvents = [];

  const stopNavOnly = observeSpaNavigations((url, signal) => {
    seenNavEvents.push({ url, signal });
  });

  const stopGuard = startHudMountGuard({
    getHost: () => controller.getHostElement?.() ?? null,
    ensureMounted: () => controller.ensureMounted?.() ?? false,
    onRouteSettled: (url) => settledUrls.push(url),
    settleMs: 35,
    followUpMs: 80,
  });

  // Rapid Route A -> Route B transition before settleMs elapses
  env.historyMock.pushState({}, "", "/apps");
  await Promise.resolve(); // flush microtask for pushState
  assert.equal(seenNavEvents.length, 1);
  assert.equal(seenNavEvents[0].url, "https://aistudio.google.com/apps");
  assert.equal(seenNavEvents[0].signal.aborted, false);

  // Immediate second navigation via replaceState aborts Route A signal & timers
  env.historyMock.replaceState({}, "", "/apps/my-app");
  await Promise.resolve();
  assert.equal(seenNavEvents.length, 2);
  assert.equal(
    seenNavEvents[0].signal.aborted,
    true,
    "prior route AbortSignal aborted on navigation",
  );
  assert.equal(seenNavEvents[1].signal.aborted, false);

  await delay(100);
  assert.ok(
    settledUrls.every((u) => u === "https://aistudio.google.com/apps/my-app"),
    "stale Route A (/apps) settle callbacks never fired after Route B replaced it",
  );
  assert.ok(
    settledUrls.length >= 1,
    "settled Route B triggered onRouteSettled",
  );

  // popstate navigation
  env.updateUrl("/prompts/abc");
  env.win.dispatchEvent({ type: "popstate" });
  await delay(50);
  assert.equal(
    seenNavEvents.at(-1).url,
    "https://aistudio.google.com/prompts/abc",
  );
  assert.ok(settledUrls.includes("https://aistudio.google.com/prompts/abc"));

  // window.navigation currententrychange navigation
  env.updateUrl("/apps");
  env.navigationTarget.dispatchEvent({ type: "currententrychange" });
  await delay(50);
  assert.equal(seenNavEvents.at(-1).url, "https://aistudio.google.com/apps");
  assert.ok(settledUrls.at(-1) === "https://aistudio.google.com/apps");

  // Teardown restores history methods & stops notifications
  const countBeforeStop = settledUrls.length;
  stopGuard();
  stopNavOnly();
  assert.equal(
    env.historyMock.pushState,
    origPush,
    "stop() restores original history.pushState",
  );
  assert.equal(
    env.historyMock.replaceState,
    origReplace,
    "stop() restores original history.replaceState",
  );

  env.historyMock.pushState({}, "", "/after-stop");
  await delay(50);
  assert.equal(
    settledUrls.length,
    countBeforeStop,
    "no callbacks fire after stop()",
  );
  console.log(
    "PASS: Case 4 — SPA navigation observer handles pushState/replaceState/popstate/navigation and aborts stale routes",
  );
}

// ============================================================================
// Case 5: reportHudInitFailure mounts error box when document.body is null
// ============================================================================
{
  const env = createMockEnv("https://aistudio.google.com/apps");
  env.doc.body = null;

  reportHudInitFailure(new Error("Simulated mount error"));
  const errBox = env.doc.getElementById("gemini-edge-hud-init-error");
  assert.ok(errBox, "error box created even when document.body is null");
  assert.equal(
    errBox.parentNode,
    env.doc.documentElement,
    "error box mounted onto documentElement",
  );
  assert.match(errBox.textContent, /Simulated mount error/);
  console.log(
    "PASS: Case 5 — reportHudInitFailure mounts onto documentElement when document.body is null",
  );
}

// ============================================================================
// Case 6: Zero raw innerHTML / outerHTML / insertAdjacentHTML across modified files
// ============================================================================
{
  const files = [
    "packages/userscript-hud/src/dom/spaMountGuard.ts",
    "packages/userscript-hud/src/ui/hudStylesAndDom.ts",
    "packages/userscript-hud/src/ui/hudDomTree.ts",
    "packages/userscript-hud/src/ui/shadowHud.ts",
    "packages/userscript-hud/src/dom/harvester.ts",
    "packages/userscript-hud/src/services/runtimeInfo.ts",
    "packages/userscript-hud/src/index.ts",
  ];
  for (const rel of files) {
    const codeOnly = fs
      .readFileSync(path.join(ROOT, rel), "utf8")
      .replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.equal(
      /\.(?:innerHTML|outerHTML|insertAdjacentHTML)\b/.test(codeOnly),
      false,
      `Trusted-Types violation in ${rel}`,
    );
  }
  console.log(
    "PASS: Case 6 — zero innerHTML/outerHTML/insertAdjacentHTML across all modified HUD modules",
  );
}

console.log("HUD SPA mount guard regression suite: PASS");

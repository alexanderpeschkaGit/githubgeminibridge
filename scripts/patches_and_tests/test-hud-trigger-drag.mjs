#!/usr/bin/env node
/**
 * Regression Suite: Compact Hover-Expanding HUD Trigger, Drag-and-Drop & Smart Panel Anchoring
 *
 * Asserts:
 * 1. Geometry helpers (`clampTriggerPosition`, `computePanelPosition`):
 *    - Clamps coordinates inside [margin, viewport - size - margin], handles narrow viewports and non-finite inputs.
 *    - Anchors `.hud-panel` seamlessly at the trigger's corner (top-aligned in upper viewport half,
 *      bottom-aligned in lower viewport half) with horizontal clamping so the 440px drawer never clips off-screen.
 * 2. Persistence (`hud_trigger_pos` via `storage.ts`):
 *    - Round-trip save/load with rounding, malformed JSON fallback to null, and clearing via null.
 * 3. Pointer-Event drag-vs-click & resize behavior (`bindHudTriggerDrag`):
 *    - Threshold <= 5px acts as click (`onToggle`), > 5px drags with `.dragging`, persists `hud_trigger_pos`,
 *      suppresses trailing click, repositions open `.hud-panel`, supports Alt+Click / dblclick reset,
 *      Enter/Space keyboard toggle, and re-clamps on `window.resize`.
 * 4. Trusted-Types DOM, CSS & Render invariants (`hudStylesAndDom.ts`, `hudDomTree.ts`, `hudRender.ts`):
 *    - Default safe dock (`top: 72px; right: 16px;`), `.hud-trigger-dot`, `.hud-trigger-expand`,
 *      accessibility attributes, `.active-state` toggle, and zero `innerHTML` usage.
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

// ============================================================================
// Minimal Trusted-Types-Safe Mock DOM & GM Storage Environment
// ============================================================================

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
    const shouldAdd = force !== undefined ? Boolean(force) : !has;
    if (shouldAdd) {
      this.add(cls);
    } else {
      this.remove(cls);
    }
    return shouldAdd;
  }
}

class FakeElement {
  constructor(tag = "div") {
    this.tagName = tag.toUpperCase();
    this.children = [];
    this.childNodes = this.children;
    this.parentNode = null;
    this.style = {};
    this.className = "";
    this.classList = new FakeClassList(this);
    this._text = "";
    this.id = "";
    this.title = "";
    this.type = "";
    this.value = "";
    this.checked = false;
    this.disabled = false;
    this.tabIndex = -1;
    this.attributes = new Map();
    this.listeners = new Map();
    this.shadowRoot = null;
    this.onclick = null;
    this._mockRect = { left: 1228, top: 72, width: 36, height: 36 };
    this._capturedPointers = new Set();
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
  appendChild(c) {
    this.children.push(c);
    c.parentNode = this;
    return c;
  }
  insertBefore(newNode, refNode) {
    if (!refNode) return this.appendChild(newNode);
    const idx = this.children.indexOf(refNode);
    if (idx === -1) return this.appendChild(newNode);
    this.children.splice(idx, 0, newNode);
    newNode.parentNode = this;
    return newNode;
  }
  remove() {
    if (this.parentNode) {
      this.parentNode.children = this.parentNode.children.filter(
        (c) => c !== this,
      );
      this.parentNode = null;
    }
  }
  setAttribute(k, v) {
    this.attributes.set(k, String(v));
  }
  getAttribute(k) {
    return this.attributes.get(k) ?? null;
  }
  querySelector(selector) {
    if (selector.startsWith(".")) {
      const cls = selector.slice(1);
      const walk = (node) => {
        for (const child of node.children) {
          if (child.classList.contains(cls)) return child;
          const nested = walk(child);
          if (nested) return nested;
        }
        return null;
      };
      return walk(this);
    }
    return null;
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
    if (!e.target) e.target = this;
    if (e.type === "click" && typeof this.onclick === "function")
      this.onclick(e);
    for (const f of this.listeners.get(e.type) || []) f(e);
    if (this.parentNode && e.bubbles && !e._stopped)
      this.parentNode.dispatchEvent(e);
  }
  attachShadow() {
    this.shadowRoot = new FakeElement("shadow-root");
    this.shadowRoot.parentNode = this;
    return this.shadowRoot;
  }
  setPointerCapture(id) {
    this._capturedPointers.add(id);
  }
  releasePointerCapture(id) {
    this._capturedPointers.delete(id);
  }
  getBoundingClientRect() {
    const left =
      typeof this.style.left === "string" && this.style.left.endsWith("px")
        ? parseFloat(this.style.left)
        : this._mockRect.left;
    const top =
      typeof this.style.top === "string" && this.style.top.endsWith("px")
        ? parseFloat(this.style.top)
        : this._mockRect.top;
    return {
      left,
      top,
      width: this._mockRect.width,
      height: this._mockRect.height,
      right: left + this._mockRect.width,
      bottom: top + this._mockRect.height,
    };
  }
}

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.target = null;
    this.defaultPrevented = false;
    this._stopped = false;
    this.altKey = Boolean(init.altKey);
    this.pointerId = init.pointerId ?? 1;
    this.pointerType = init.pointerType ?? "mouse";
    this.button = init.button ?? 0;
    this.clientX = init.clientX ?? 0;
    this.clientY = init.clientY ?? 0;
    this.key = init.key ?? "";
  }
  preventDefault() {
    this.defaultPrevented = true;
  }
  stopPropagation() {
    this._stopped = true;
  }
}

const windowListeners = new Map();
globalThis.window = {
  innerWidth: 1280,
  innerHeight: 800,
  addEventListener(t, f) {
    const arr = windowListeners.get(t) || [];
    arr.push(f);
    windowListeners.set(t, arr);
  },
  removeEventListener(t, f) {
    const arr = windowListeners.get(t) || [];
    windowListeners.set(
      t,
      arr.filter((x) => x !== f),
    );
  },
  dispatchEvent(e) {
    for (const f of windowListeners.get(e.type) || []) f(e);
  },
};

const documentListeners = new Map();
globalThis.document = {
  body: new FakeElement("body"),
  createElement(tag) {
    return new FakeElement(tag);
  },
  getElementById() {
    return null;
  },
  addEventListener(t, f) {
    const arr = documentListeners.get(t) || [];
    arr.push(f);
    documentListeners.set(t, arr);
  },
  removeEventListener(t, f) {
    const arr = documentListeners.get(t) || [];
    documentListeners.set(
      t,
      arr.filter((x) => x !== f),
    );
  },
  dispatchEvent(e) {
    for (const f of documentListeners.get(e.type) || []) f(e);
  },
};

const gmStore = new Map();
globalThis.GM_getValue = (key, def) =>
  gmStore.has(key) ? gmStore.get(key) : def;
globalThis.GM_setValue = (key, val) => {
  gmStore.set(key, val);
};

// ============================================================================
// Load Bundled Modules
// ============================================================================

const dragUrl = await bundleModule(
  "packages/userscript-hud/src/ui/hudTriggerDrag.ts",
);
const {
  DRAG_THRESHOLD_PX,
  HUD_TRIGGER_POS_KEY,
  clampTriggerPosition,
  computePanelPosition,
  loadTriggerPosition,
  saveTriggerPosition,
  applyTriggerPosition,
  positionPanelRelativeToTrigger,
  bindHudTriggerDrag,
} = await import(dragUrl);

const panelDragUrl = await bundleModule(
  "packages/userscript-hud/src/ui/hudPanelDrag.ts",
);
const {
  HUD_PANEL_POS_KEY,
  clampPanelPosition,
  loadPanelPosition,
  savePanelPosition,
  applyPanelPosition,
  syncPanelPosition,
  isInteractiveHeaderTarget,
  bindHudPanelDrag,
} = await import(panelDragUrl);

const stylesUrl = await bundleModule(
  "packages/userscript-hud/src/ui/hudStylesAndDom.ts",
);
const { HUD_STYLES } = await import(stylesUrl);

const domTreeUrl = await bundleModule(
  "packages/userscript-hud/src/ui/hudDomTree.ts",
);
const { buildHudDomTree } = await import(domTreeUrl);

const renderUrl = await bundleModule(
  "packages/userscript-hud/src/ui/hudRender.ts",
);
const { renderHudState } = await import(renderUrl);

// ============================================================================
// 1. Geometry Helpers: clampTriggerPosition & computePanelPosition
// ============================================================================

assert.equal(DRAG_THRESHOLD_PX, 5, "DRAG_THRESHOLD_PX must be 5");
assert.equal(
  HUD_TRIGGER_POS_KEY,
  "hud_trigger_pos",
  "HUD_TRIGGER_POS_KEY must be hud_trigger_pos",
);

// 1.1: clampTriggerPosition within bounds, negative clamp, bottom-right clamp, narrow viewport
assert.deepEqual(clampTriggerPosition(100.4, 200.6, 36, 36, 1280, 800), {
  left: 100,
  top: 201,
});
assert.deepEqual(clampTriggerPosition(-50, -20, 36, 36, 1280, 800), {
  left: 8,
  top: 8,
});
assert.deepEqual(clampTriggerPosition(5000, 3000, 36, 36, 1280, 800), {
  left: 1236,
  top: 756,
});
assert.deepEqual(clampTriggerPosition(200, 200, 100, 100, 90, 90, 8), {
  left: 8,
  top: 8,
});
assert.deepEqual(
  clampTriggerPosition(Number.NaN, Number.POSITIVE_INFINITY, 0, -5, 1280, 800),
  {
    left: 8,
    top: 8,
  },
);
console.log(
  "PASS: clampTriggerPosition enforces viewport margins and handles narrow/non-finite inputs",
);

// 1.2: computePanelPosition (upper-half aligns top, lower-half aligns bottom, horizontal clamp)
{
  // Upper-right trigger (default dock area): centerY = 90 <= 400 -> top-aligned at trigger top; right-aligned & clamped
  const upperRight = computePanelPosition(
    { left: 1228, top: 72, width: 36, height: 36 },
    440,
    480,
    1280,
    800,
  );
  assert.equal(
    upperRight.top,
    72,
    "upper-half trigger unfolds panel seamlessly at trigger top",
  );
  assert.equal(
    upperRight.left,
    1228 + 36 - 440,
    "right-half trigger right-aligns panel with trigger",
  );

  // Lower-right trigger: centerY = 718 > 400 -> bottom-aligned with trigger bottom edge
  const lowerRight = computePanelPosition(
    { left: 1200, top: 700, width: 36, height: 36 },
    440,
    480,
    1280,
    800,
  );
  assert.equal(
    lowerRight.top,
    700 + 36 - 480,
    "lower-half trigger unfolds panel upward from trigger bottom edge",
  );
  assert.equal(lowerRight.left, 1200 + 36 - 440);

  // Upper-left trigger near left edge -> left-aligned, top-aligned at trigger top
  const upperLeft = computePanelPosition(
    { left: 10, top: 20, width: 36, height: 36 },
    440,
    480,
    1280,
    800,
  );
  assert.equal(upperLeft.left, 10);
  assert.equal(upperLeft.top, 20);

  // Narrow viewport (380px wide < 440px panel): horizontal clamp keeps left = margin (8)
  const narrow = computePanelPosition(
    { left: 320, top: 60, width: 36, height: 36 },
    440,
    300,
    380,
    700,
  );
  assert.equal(
    narrow.left,
    8,
    "narrow viewport clamps panel left to margin instead of negative",
  );
  assert.equal(narrow.top, 60);
  console.log(
    "PASS: computePanelPosition unfolds seamlessly at trigger corner and clamps horizontally on narrow viewports",
  );
}

// ============================================================================
// 2. Persistence Round-Trip: hud_trigger_pos
// ============================================================================
{
  gmStore.clear();
  assert.equal(loadTriggerPosition(), null, "empty storage yields null");

  saveTriggerPosition({ left: 142.7, top: 311.2 });
  assert.equal(
    gmStore.get(HUD_TRIGGER_POS_KEY),
    JSON.stringify({ left: 143, top: 311 }),
  );
  assert.deepEqual(loadTriggerPosition(), { left: 143, top: 311 });

  gmStore.set(HUD_TRIGGER_POS_KEY, "{broken-json");
  assert.equal(
    loadTriggerPosition(),
    null,
    "malformed JSON falls back to null",
  );

  gmStore.set(HUD_TRIGGER_POS_KEY, JSON.stringify({ left: "bad", top: 10 }));
  assert.equal(
    loadTriggerPosition(),
    null,
    "invalid coordinate types fall back to null",
  );

  saveTriggerPosition(null);
  assert.equal(
    loadTriggerPosition(),
    null,
    "saving null clears hud_trigger_pos",
  );

  const el = new FakeElement("div");
  applyTriggerPosition(el, { left: 50, top: 90 });
  assert.equal(el.style.left, "50px");
  assert.equal(el.style.top, "90px");
  assert.equal(el.style.right, "auto");
  assert.equal(el.style.bottom, "auto");

  applyTriggerPosition(el, null);
  assert.equal(el.style.left, "");
  assert.equal(el.style.top, "");
  assert.equal(el.style.right, "");
  assert.equal(el.style.bottom, "");
  console.log(
    "PASS: hud_trigger_pos persistence round-trip, malformed fallback, and style reset work",
  );
}

// ============================================================================
// 3. bindHudTriggerDrag: Drag Threshold, Click Suppression, Reset & Resize
// ============================================================================
{
  gmStore.clear();
  globalThis.window.innerWidth = 1280;
  globalThis.window.innerHeight = 800;

  // Pre-seed out-of-bounds saved position to verify initial load clamping
  saveTriggerPosition({ left: 5000, top: 5000 });

  const trigger = new FakeElement("div");
  trigger._mockRect = { left: 1228, top: 72, width: 36, height: 36 };
  const panel = new FakeElement("div");
  panel._mockRect = { left: 824, top: 116, width: 440, height: 480 };

  let toggleCount = 0;
  const unbind = bindHudTriggerDrag({
    trigger,
    panel,
    onToggle: () => {
      toggleCount++;
      panel.classList.toggle("open");
      if (panel.classList.contains("open")) {
        positionPanelRelativeToTrigger(trigger, panel);
      }
    },
  });

  // Initial out-of-bounds position clamped to 1280x800
  assert.equal(trigger.style.left, "1236px");
  assert.equal(trigger.style.top, "756px");

  // 3.1: Movement <= DRAG_THRESHOLD_PX (3,4 => hypot 5 <= 5) acts as click & suppresses trailing click
  trigger.dispatchEvent(
    new FakeEvent("pointerdown", { pointerId: 1, clientX: 1240, clientY: 760 }),
  );
  trigger.dispatchEvent(
    new FakeEvent("pointermove", { pointerId: 1, clientX: 1243, clientY: 764 }),
  );
  assert.equal(
    trigger.classList.contains("dragging"),
    false,
    "movement <= 5px must not enter dragging mode",
  );
  trigger.dispatchEvent(
    new FakeEvent("pointerup", { pointerId: 1, clientX: 1243, clientY: 764 }),
  );
  assert.equal(toggleCount, 1, "pointerup after <= 5px movement toggles panel");
  assert.equal(panel.classList.contains("open"), true);
  // Trailing synthetic click right after pointerup must be suppressed (no double toggle)
  trigger.dispatchEvent(new FakeEvent("click"));
  assert.equal(toggleCount, 1, "trailing click after pointerup is suppressed");

  // 3.2: Movement > DRAG_THRESHOLD_PX drags trigger, repositions open panel, saves pos, suppresses click
  trigger.dispatchEvent(
    new FakeEvent("pointerdown", { pointerId: 2, clientX: 1240, clientY: 760 }),
  );
  trigger.dispatchEvent(
    new FakeEvent("pointermove", { pointerId: 2, clientX: 200, clientY: 120 }),
  );
  assert.equal(
    trigger.classList.contains("dragging"),
    true,
    "movement > 5px adds .dragging class",
  );

  trigger.dispatchEvent(
    new FakeEvent("pointerup", { pointerId: 2, clientX: 200, clientY: 120 }),
  );
  assert.equal(
    trigger.classList.contains("dragging"),
    false,
    ".dragging removed on pointerup",
  );
  assert.equal(toggleCount, 1, "dragging > 5px must not toggle panel");

  // Origin was (1236, 756); dx = -1040, dy = -640 -> (196, 116)
  assert.equal(trigger.style.left, "196px");
  assert.equal(trigger.style.top, "116px");
  assert.deepEqual(
    loadTriggerPosition(),
    { left: 196, top: 116 },
    "drag release persists hud_trigger_pos",
  );
  // Panel is open and trigger is now in upper-left half (centerY = 134 <= 400) -> aligns at trigger top-left
  assert.equal(
    panel.style.top,
    "116px",
    "open panel follows dragged trigger seamlessly at top",
  );
  assert.equal(panel.style.left, "196px");

  // Trailing click after drag must be suppressed
  trigger.dispatchEvent(new FakeEvent("click"));
  assert.equal(toggleCount, 1, "click following drag is suppressed");

  // 3.3: Keyboard Enter and Space toggle panel
  trigger.dispatchEvent(new FakeEvent("keydown", { key: "Enter" }));
  assert.equal(toggleCount, 2, "Enter key toggles panel");
  assert.equal(panel.classList.contains("open"), false);
  trigger.dispatchEvent(new FakeEvent("keydown", { key: " " }));
  assert.equal(toggleCount, 3, "Space key toggles panel");
  assert.equal(panel.classList.contains("open"), true);

  // 3.4: window.resize re-clamps trigger and repositions open panel
  // Move trigger near bottom-right of 1280x800 first
  trigger.dispatchEvent(
    new FakeEvent("pointerdown", { pointerId: 3, clientX: 200, clientY: 120 }),
  );
  trigger.dispatchEvent(
    new FakeEvent("pointermove", { pointerId: 3, clientX: 1100, clientY: 700 }),
  );
  trigger.dispatchEvent(
    new FakeEvent("pointerup", { pointerId: 3, clientX: 1100, clientY: 700 }),
  );
  // Consume the browser's trailing synthetic click after drag pointerup
  trigger.dispatchEvent(new FakeEvent("click"));
  assert.deepEqual(loadTriggerPosition(), { left: 1096, top: 696 });

  globalThis.window.innerWidth = 600;
  globalThis.window.innerHeight = 400;
  globalThis.window.dispatchEvent(new FakeEvent("resize"));
  assert.equal(
    trigger.style.left,
    `${600 - 36 - 8}px`,
    "resize re-clamps trigger left",
  );
  assert.equal(
    trigger.style.top,
    `${400 - 36 - 8}px`,
    "resize re-clamps trigger top",
  );
  assert.deepEqual(
    loadTriggerPosition(),
    { left: 556, top: 356 },
    "resize persists clamped position",
  );

  // 3.5: Alt+Click resets to default safe dock and clears hud_trigger_pos
  trigger.dispatchEvent(new FakeEvent("click", { altKey: true }));
  assert.equal(trigger.style.left, "", "Alt+Click clears inline left");
  assert.equal(trigger.style.top, "", "Alt+Click clears inline top");
  assert.equal(trigger.style.right, "", "Alt+Click clears inline right");
  assert.equal(trigger.style.bottom, "", "Alt+Click clears inline bottom");
  assert.equal(
    loadTriggerPosition(),
    null,
    "Alt+Click clears saved hud_trigger_pos",
  );
  assert.equal(toggleCount, 3, "Alt+Click does not toggle panel");

  // Alt+PointerUp without drag also resets to default dock without toggling
  saveTriggerPosition({ left: 80, top: 90 });
  applyTriggerPosition(trigger, { left: 80, top: 90 });
  trigger.dispatchEvent(
    new FakeEvent("pointerdown", { pointerId: 4, clientX: 85, clientY: 95 }),
  );
  trigger.dispatchEvent(
    new FakeEvent("pointerup", {
      pointerId: 4,
      clientX: 85,
      clientY: 95,
      altKey: true,
    }),
  );
  trigger.dispatchEvent(new FakeEvent("click", { altKey: true }));
  assert.equal(trigger.style.left, "", "Alt+PointerUp clears inline left");
  assert.equal(
    loadTriggerPosition(),
    null,
    "Alt+PointerUp clears saved hud_trigger_pos",
  );
  assert.equal(toggleCount, 3, "Alt+PointerUp does not toggle panel");

  // 3.6: dblclick also resets to default dock
  saveTriggerPosition({ left: 40, top: 50 });
  applyTriggerPosition(trigger, { left: 40, top: 50 });
  trigger.dispatchEvent(new FakeEvent("dblclick"));
  assert.equal(trigger.style.left, "");
  assert.equal(loadTriggerPosition(), null);

  unbind();
  console.log(
    "PASS: bindHudTriggerDrag enforces threshold, click suppression, persistence, resize clamp, and reset",
  );
}

// ============================================================================
// 4. Trusted-Types DOM, CSS & Render Invariants
// ============================================================================
{
  // 4.1: CSS assertions
  assert.match(
    HUD_STYLES,
    /\.hud-trigger\s*\{[^}]*top:\s*72px;\s*right:\s*16px;/,
    "default trigger dock is top: 72px; right: 16px;",
  );
  assert.match(
    HUD_STYLES,
    /\.hud-trigger\.dragging\s*\{[^}]*cursor:\s*grabbing;/,
    ".hud-trigger.dragging style exists",
  );
  assert.match(
    HUD_STYLES,
    /\.hud-trigger\.expanded\s*\{[^}]*opacity:\s*0;\s*visibility:\s*hidden;\s*pointer-events:\s*none;/,
    ".hud-trigger.expanded hides trigger via opacity/visibility/pointer-events without display:none",
  );
  assert.match(
    HUD_STYLES,
    /\.hud-panel\.dragging\s*\{[^}]*transition:\s*none;/,
    ".hud-panel.dragging disables transition",
  );
  assert.match(
    HUD_STYLES,
    /\.hud-header\s*\{[^}]*cursor:\s*grab;[^}]*touch-action:\s*none;/,
    ".hud-header has grab cursor and touch-action: none",
  );
  assert.match(
    HUD_STYLES,
    /\.hud-panel\.dragging\s+\.hud-header\s*\{[^}]*cursor:\s*grabbing;/,
    ".hud-panel.dragging .hud-header switches to grabbing",
  );
  assert.match(
    HUD_STYLES,
    /\.hud-trigger-dot\b/,
    ".hud-trigger-dot style exists",
  );
  assert.match(
    HUD_STYLES,
    /\.hud-trigger-expand\s*\{[^}]*max-width:\s*0;\s*opacity:\s*0;/,
    ".hud-trigger-expand collapses by default",
  );
  assert.match(
    HUD_STYLES,
    /\.hud-trigger\.active-state\s+\.hud-trigger-expand/,
    ".active-state expands trigger label/badge",
  );

  // 4.2: Zero innerHTML across trigger/panel/HUD UI modules
  const uiFiles = [
    "packages/userscript-hud/src/ui/hudTriggerDrag.ts",
    "packages/userscript-hud/src/ui/hudPanelDrag.ts",
    "packages/userscript-hud/src/ui/hudStylesAndDom.ts",
    "packages/userscript-hud/src/ui/hudDomSections.ts",
    "packages/userscript-hud/src/ui/hudDomTree.ts",
    "packages/userscript-hud/src/ui/hudRender.ts",
    "packages/userscript-hud/src/ui/shadowHud.ts",
  ];
  for (const rel of uiFiles) {
    const src = fs.readFileSync(path.join(ROOT, rel), "utf8");
    const codeOnly = src.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, "");
    assert.equal(
      /\binnerHTML\b/.test(codeOnly),
      false,
      `Trusted-Types violation: innerHTML found in ${rel}`,
    );
  }

  // 4.3: buildHudDomTree & renderHudState sync triggerDot, .hud-trigger-expand, and .active-state
  const config = {
    owner: "acme",
    repo: "acme/project",
    branch: "main",
    targetBranch: "",
    workerUrl: "https://edge.example.com",
    workerSecret: "secret",
    includePaths: [],
    maxChunkChars: 85000,
    includeRecentCommits: false,
  };
  const state = {
    status: "IDLE",
    statusMessage: "Ready",
    headOid: "",
    retryCount: 0,
    lastErrors: [],
    harvestedPatches: [],
    continuationQueue: [],
  };

  const dom = buildHudDomTree(config, state);
  assert.ok(dom.header, "dom.header must be exposed on HudDomElements");
  assert.equal(dom.header.className, "hud-header");
  assert.equal(
    dom.trigger.tabIndex,
    0,
    "trigger must be keyboard focusable (tabIndex = 0)",
  );
  assert.equal(dom.trigger.getAttribute("role"), "button");
  assert.equal(
    dom.trigger.getAttribute("aria-label"),
    "Toggle Gemini Edge HUD",
  );
  assert.ok(dom.triggerDot, "dom.triggerDot must be returned");
  assert.equal(dom.triggerDot.className, "hud-trigger-dot idle");

  const expandEls = dom.trigger.children.filter((c) =>
    c.classList.contains("hud-trigger-expand"),
  );
  assert.equal(
    expandEls.length,
    1,
    ".hud-trigger-expand wrapper must exist inside dom.trigger",
  );
  assert.ok(
    expandEls[0].children.includes(dom.triggerBadge),
    "triggerBadge must be nested inside .hud-trigger-expand",
  );

  const noopDeps = {
    dom,
    state,
    config,
    updateState: () => {},
    onApplyPatch: () => {},
  };

  renderHudState(noopDeps);
  assert.equal(
    dom.trigger.classList.contains("active-state"),
    false,
    "IDLE status must not have active-state",
  );
  assert.equal(dom.triggerDot.className, "hud-trigger-dot idle");

  for (const activeStatus of ["MIXING", "PATCHING", "COMMITTED", "ERROR"]) {
    state.status = activeStatus;
    renderHudState(noopDeps);
    assert.equal(
      dom.trigger.classList.contains("active-state"),
      true,
      `${activeStatus} must toggle active-state on trigger`,
    );
    assert.equal(
      dom.triggerDot.className,
      `hud-trigger-dot ${activeStatus.toLowerCase()}`,
      `triggerDot must reflect ${activeStatus}`,
    );
  }

  state.status = "IDLE";
  renderHudState(noopDeps);
  assert.equal(dom.trigger.classList.contains("active-state"), false);
  assert.equal(dom.triggerDot.className, "hud-trigger-dot idle");
  console.log(
    "PASS: Trusted-Types DOM, CSS, zero innerHTML, and renderHudState triggerDot/active-state invariants hold",
  );
}

// ============================================================================
// 5. bindHudPanelDrag: Header Dragging, Button Protection, Persistence & Reset
// ============================================================================
{
  gmStore.clear();
  globalThis.window.innerWidth = 1280;
  globalThis.window.innerHeight = 800;

  assert.equal(HUD_PANEL_POS_KEY, "hud_panel_pos");
  assert.deepEqual(clampPanelPosition(-30, 900, 440, 480, 1280, 800), {
    left: 8,
    top: 800 - 480 - 8,
  });

  savePanelPosition({ left: 222.4, top: 144.8 });
  assert.deepEqual(loadPanelPosition(), { left: 222, top: 145 });
  gmStore.set(HUD_PANEL_POS_KEY, "{invalid");
  assert.equal(loadPanelPosition(), null);
  savePanelPosition(null);
  assert.equal(loadPanelPosition(), null);

  const trigger = new FakeElement("div");
  trigger._mockRect = { left: 1228, top: 72, width: 36, height: 36 };
  const panel = new FakeElement("div");
  panel.classList.add("open");
  panel._mockRect = { left: 824, top: 116, width: 440, height: 480 };
  const header = new FakeElement("div");
  header.className = "hud-header";
  const title = new FakeElement("div");
  const titleSpan = new FakeElement("span");
  title.appendChild(titleSpan);
  const closeBtn = new FakeElement("button");
  const closeIcon = new FakeElement("span");
  closeBtn.appendChild(closeIcon);
  header.appendChild(title);
  header.appendChild(closeBtn);
  panel.appendChild(header);

  assert.equal(isInteractiveHeaderTarget(closeBtn, header), true);
  assert.equal(isInteractiveHeaderTarget(closeIcon, header), true);
  assert.equal(isInteractiveHeaderTarget(titleSpan, header), false);
  assert.equal(isInteractiveHeaderTarget(header, header), false);

  let panelMinimizeCalls = 0;
  const unbindTrigger = bindHudTriggerDrag({
    trigger,
    panel,
    onToggle: () => {},
    onTriggerReposition: () => savePanelPosition(null),
    onSyncPanel: () => syncPanelPosition(trigger, panel),
  });
  const unbindPanel = bindHudPanelDrag({
    header,
    trigger,
    panel,
    onMinimize: () => {
      panelMinimizeCalls += 1;
    },
  });

  // 5.1: Pointerdown on a button child inside header must NOT initiate drag
  const btnDown = new FakeEvent("pointerdown", {
    pointerId: 10,
    clientX: 1240,
    clientY: 130,
  });
  btnDown.target = closeIcon;
  header.dispatchEvent(btnDown);
  header.dispatchEvent(
    new FakeEvent("pointermove", { pointerId: 10, clientX: 900, clientY: 400 }),
  );
  assert.equal(
    panel.classList.contains("dragging"),
    false,
    "button pointerdown must not start panel drag",
  );
  assert.equal(
    loadPanelPosition(),
    null,
    "button interaction must not persist hud_panel_pos",
  );

  // 5.2: Dragging header title > 5px moves panel, clamps to viewport, and persists hud_panel_pos
  const hdrDown = new FakeEvent("pointerdown", {
    pointerId: 11,
    clientX: 900,
    clientY: 130,
  });
  hdrDown.target = titleSpan;
  header.dispatchEvent(hdrDown);
  header.dispatchEvent(
    new FakeEvent("pointermove", { pointerId: 11, clientX: 400, clientY: 230 }),
  );
  assert.equal(
    panel.classList.contains("dragging"),
    true,
    "header drag > 5px adds .dragging to panel",
  );
  header.dispatchEvent(
    new FakeEvent("pointerup", { pointerId: 11, clientX: 400, clientY: 230 }),
  );
  assert.equal(
    panel.classList.contains("dragging"),
    false,
    "pointerup removes .dragging",
  );

  // Origin (824, 116) + (-500, +100) => (324, 216)
  assert.equal(panel.style.left, "324px");
  assert.equal(panel.style.top, "216px");
  assert.equal(panel.style.right, "auto");
  assert.equal(panel.style.bottom, "auto");
  assert.deepEqual(loadPanelPosition(), { left: 324, top: 216 });

  // 5.3: syncPanelPosition (called by openPanel / ensureMounted) preserves custom panel position
  applyPanelPosition(panel, null);
  syncPanelPosition(trigger, panel);
  assert.equal(
    panel.style.left,
    "324px",
    "syncPanelPosition keeps custom dragged panel left",
  );
  assert.equal(
    panel.style.top,
    "216px",
    "syncPanelPosition keeps custom dragged panel top",
  );

  // 5.4: window.resize re-clamps custom panel position instead of snapping back to trigger
  globalThis.window.innerWidth = 600;
  globalThis.window.innerHeight = 520;
  globalThis.window.dispatchEvent(new FakeEvent("resize"));
  assert.equal(
    panel.style.left,
    `${600 - 440 - 8}px`,
    "resize clamps custom panel left to viewport",
  );
  assert.equal(
    panel.style.top,
    `${520 - 480 - 8}px`,
    "resize clamps custom panel top to viewport",
  );
  assert.deepEqual(loadPanelPosition(), { left: 152, top: 32 });

  // 5.5: Alt+Click on header re-docks panel while onMinimize is active (and dead dblclick listener is removed)
  globalThis.window.innerWidth = 1280;
  globalThis.window.innerHeight = 800;
  const dbl = new FakeEvent("dblclick");
  dbl.target = title;
  header.dispatchEvent(dbl);
  assert.deepEqual(
    loadPanelPosition(),
    { left: 152, top: 32 },
    "dead dblclick must not reset hud_panel_pos",
  );
  assert.equal(panelMinimizeCalls, 0, "dblclick must not invoke onMinimize");

  const altDown = new FakeEvent("pointerdown", {
    pointerId: 115,
    clientX: 200,
    clientY: 50,
    altKey: true,
  });
  altDown.target = title;
  header.dispatchEvent(altDown);
  const altUp = new FakeEvent("pointerup", {
    pointerId: 115,
    clientX: 200,
    clientY: 50,
    altKey: true,
  });
  altUp.target = title;
  header.dispatchEvent(altUp);
  const altTrailingClick = new FakeEvent("click", { altKey: true });
  altTrailingClick.target = title;
  header.dispatchEvent(altTrailingClick);
  assert.equal(
    loadPanelPosition(),
    null,
    "Alt+Click on header clears hud_panel_pos while onMinimize is active",
  );
  assert.equal(
    panel.style.left,
    `${1228 + 36 - 440}px`,
    "Alt+Click re-anchors panel to trigger",
  );
  assert.equal(panel.style.top, "72px");
  assert.equal(
    panelMinimizeCalls,
    0,
    "Alt+Click re-dock must not trigger onMinimize",
  );

  // 5.6: Dragging trigger clears custom hud_panel_pos so open panel follows trigger again
  const hdrDown2 = new FakeEvent("pointerdown", {
    pointerId: 12,
    clientX: 900,
    clientY: 130,
  });
  hdrDown2.target = title;
  header.dispatchEvent(hdrDown2);
  header.dispatchEvent(
    new FakeEvent("pointermove", { pointerId: 12, clientX: 600, clientY: 300 }),
  );
  header.dispatchEvent(
    new FakeEvent("pointerup", { pointerId: 12, clientX: 600, clientY: 300 }),
  );
  assert.ok(loadPanelPosition() !== null);

  trigger.dispatchEvent(
    new FakeEvent("pointerdown", { pointerId: 13, clientX: 1240, clientY: 85 }),
  );
  trigger.dispatchEvent(
    new FakeEvent("pointermove", { pointerId: 13, clientX: 100, clientY: 100 }),
  );
  trigger.dispatchEvent(
    new FakeEvent("pointerup", { pointerId: 13, clientX: 100, clientY: 100 }),
  );
  assert.equal(
    loadPanelPosition(),
    null,
    "explicit trigger drag clears custom hud_panel_pos",
  );
  assert.equal(
    panel.style.left,
    "88px",
    "panel re-anchors to newly dragged trigger",
  );

  unbindPanel();
  unbindTrigger();

  // 5.7: Header click minimizes panel (excluding interactive buttons, drag, and Alt+Click)
  let minimizeCalls = 0;
  const headerMin = new FakeElement("div");
  headerMin.className = "hud-header";
  const titleMin = new FakeElement("div");
  const titleTextMin = new FakeElement("span");
  titleMin.appendChild(titleTextMin);
  const updateBtnMin = new FakeElement("button");
  const updateIconMin = new FakeElement("span");
  updateBtnMin.appendChild(updateIconMin);
  const closeBtnMin = new FakeElement("button");
  headerMin.appendChild(titleMin);
  headerMin.appendChild(updateBtnMin);
  headerMin.appendChild(closeBtnMin);
  panel.appendChild(headerMin);

  const unbindMin = bindHudPanelDrag({
    header: headerMin,
    trigger,
    panel,
    onMinimize: () => {
      minimizeCalls += 1;
    },
  });

  // Pointerdown + pointerup + trailing click on title fires onMinimize exactly once
  const minDown = new FakeEvent("pointerdown", {
    pointerId: 20,
    clientX: 900,
    clientY: 130,
  });
  minDown.target = titleTextMin;
  headerMin.dispatchEvent(minDown);
  const minUp = new FakeEvent("pointerup", {
    pointerId: 20,
    clientX: 901,
    clientY: 131,
  });
  minUp.target = titleTextMin;
  headerMin.dispatchEvent(minUp);
  const minClick = new FakeEvent("click");
  minClick.target = titleTextMin;
  headerMin.dispatchEvent(minClick);
  assert.equal(
    minimizeCalls,
    1,
    "clicking header title minimizes once even with trailing click",
  );

  // Direct click on empty header area without pointerup also minimizes
  const directClick = new FakeEvent("click");
  directClick.target = headerMin;
  headerMin.dispatchEvent(directClick);
  assert.equal(
    minimizeCalls,
    2,
    "direct click on header empty area invokes onMinimize",
  );

  // Dragging > 5px moves panel without minimizing
  const dragDown = new FakeEvent("pointerdown", {
    pointerId: 21,
    clientX: 900,
    clientY: 130,
  });
  dragDown.target = headerMin;
  headerMin.dispatchEvent(dragDown);
  headerMin.dispatchEvent(
    new FakeEvent("pointermove", { pointerId: 21, clientX: 800, clientY: 160 }),
  );
  const dragUp = new FakeEvent("pointerup", {
    pointerId: 21,
    clientX: 800,
    clientY: 160,
  });
  dragUp.target = headerMin;
  headerMin.dispatchEvent(dragUp);
  const dragClick = new FakeEvent("click");
  dragClick.target = headerMin;
  headerMin.dispatchEvent(dragClick);
  assert.equal(minimizeCalls, 2, "dragging header must not trigger onMinimize");

  // Clicking update button (or its child) inside header must NOT minimize
  const updDown = new FakeEvent("pointerdown", {
    pointerId: 22,
    clientX: 1180,
    clientY: 130,
  });
  updDown.target = updateIconMin;
  headerMin.dispatchEvent(updDown);
  const updUp = new FakeEvent("pointerup", {
    pointerId: 22,
    clientX: 1180,
    clientY: 130,
  });
  updUp.target = updateIconMin;
  headerMin.dispatchEvent(updUp);
  const updClick = new FakeEvent("click");
  updClick.target = updateIconMin;
  headerMin.dispatchEvent(updClick);
  assert.equal(
    minimizeCalls,
    2,
    "clicking update button in header must not minimize panel",
  );

  // Alt+Click on header re-docks without minimizing
  savePanelPosition({ left: 180, top: 140 });
  applyPanelPosition(panel, { left: 180, top: 140 });
  const altClick = new FakeEvent("click", { altKey: true });
  altClick.target = titleMin;
  headerMin.dispatchEvent(altClick);
  assert.equal(
    loadPanelPosition(),
    null,
    "direct Alt+Click clears hud_panel_pos",
  );
  assert.equal(
    minimizeCalls,
    2,
    "Alt+Click on header re-docks without minimizing",
  );

  // Alt+move > 5px then releasing Alt before pointerup must neither minimize nor persist drag
  const altMoveDown = new FakeEvent("pointerdown", {
    pointerId: 23,
    clientX: 900,
    clientY: 130,
    altKey: true,
  });
  altMoveDown.target = titleMin;
  headerMin.dispatchEvent(altMoveDown);
  headerMin.dispatchEvent(
    new FakeEvent("pointermove", {
      pointerId: 23,
      clientX: 840,
      clientY: 160,
      altKey: true,
    }),
  );
  const altMoveUp = new FakeEvent("pointerup", {
    pointerId: 23,
    clientX: 840,
    clientY: 160,
    altKey: false,
  });
  altMoveUp.target = titleMin;
  headerMin.dispatchEvent(altMoveUp);
  const altMoveClick = new FakeEvent("click", { altKey: false });
  altMoveClick.target = titleMin;
  headerMin.dispatchEvent(altMoveClick);
  assert.equal(
    minimizeCalls,
    2,
    "releasing Alt after >5px pointer move must not trigger onMinimize",
  );
  assert.equal(
    loadPanelPosition(),
    null,
    "Alt+move must not persist custom hud_panel_pos",
  );

  // Rapid next pointerdown clears stale drag click-suppression timer immediately
  const quickDragDown = new FakeEvent("pointerdown", {
    pointerId: 24,
    clientX: 900,
    clientY: 130,
  });
  quickDragDown.target = headerMin;
  headerMin.dispatchEvent(quickDragDown);
  headerMin.dispatchEvent(
    new FakeEvent("pointermove", { pointerId: 24, clientX: 850, clientY: 140 }),
  );
  headerMin.dispatchEvent(
    new FakeEvent("pointerup", { pointerId: 24, clientX: 850, clientY: 140 }),
  );
  const quickClickDown = new FakeEvent("pointerdown", {
    pointerId: 25,
    clientX: 850,
    clientY: 140,
  });
  quickClickDown.target = headerMin;
  headerMin.dispatchEvent(quickClickDown);
  const quickClickUp = new FakeEvent("pointerup", {
    pointerId: 25,
    clientX: 850,
    clientY: 140,
  });
  quickClickUp.target = headerMin;
  headerMin.dispatchEvent(quickClickUp);
  const quickClick = new FakeEvent("click");
  quickClick.target = headerMin;
  headerMin.dispatchEvent(quickClick);
  assert.equal(
    minimizeCalls,
    3,
    "rapid pointer click immediately after drag still invokes onMinimize once",
  );
  savePanelPosition(null);

  unbindMin();
  console.log(
    "PASS: bindHudPanelDrag supports header dragging, click-to-minimize, button-click protection, persistence, resize clamp, and re-dock reset",
  );
}

// ============================================================================
// 6. mountShadowHud: Hidden Expanded Trigger, ARIA Sync & Escape Key Close
// ============================================================================
{
  gmStore.clear();
  globalThis.window.innerWidth = 1280;
  globalThis.window.innerHeight = 800;

  const shadowHudUrl = await bundleModule(
    "packages/userscript-hud/src/ui/shadowHud.ts",
  );
  const { mountShadowHud } = await import(shadowHudUrl);
  const controller = mountShadowHud();
  const host = controller.getHostElement();
  const trigger = host.shadowRoot.querySelector(".hud-trigger");
  const panel = host.shadowRoot.querySelector(".hud-panel");
  const header = host.shadowRoot.querySelector(".hud-header");
  const title = host.shadowRoot.querySelector(".hud-title");
  const updateCheckBtn = host.shadowRoot.querySelector(".hud-header-icon");
  const repoMenu = host.shadowRoot.querySelector(".hud-repo-menu");

  assert.equal(
    trigger.classList.contains("expanded"),
    false,
    "trigger starts collapsed",
  );
  assert.equal(
    trigger.getAttribute("aria-expanded"),
    "false",
    'trigger starts aria-expanded="false"',
  );
  assert.equal(panel.classList.contains("open"), false, "panel starts closed");

  // Opening panel hides trigger via .expanded + aria-hidden="true" and anchors seamlessly
  controller.openPanel();
  assert.equal(panel.classList.contains("open"), true, "openPanel opens panel");
  assert.equal(
    trigger.classList.contains("expanded"),
    true,
    "openPanel marks trigger expanded (hidden)",
  );
  assert.equal(
    trigger.getAttribute("aria-hidden"),
    "true",
    'openPanel sets aria-hidden="true" on trigger',
  );
  assert.equal(
    trigger.getAttribute("aria-expanded"),
    "true",
    'openPanel sets aria-expanded="true" on trigger',
  );
  assert.equal(
    panel.style.top,
    "72px",
    "openPanel unfolds panel seamlessly at trigger top",
  );

  // Clicking the update button inside the header keeps the panel open
  const updateClick = new FakeEvent("click");
  updateClick.target = updateCheckBtn;
  header.dispatchEvent(updateClick);
  assert.equal(
    panel.classList.contains("open"),
    true,
    "clicking update button in header keeps panel open",
  );

  // Clicking the header title area minimizes the panel and restores the trigger
  const headerClick = new FakeEvent("click");
  headerClick.target = title;
  header.dispatchEvent(headerClick);
  assert.equal(
    panel.classList.contains("open"),
    false,
    "clicking header title minimizes HUD panel",
  );
  assert.equal(
    trigger.classList.contains("expanded"),
    false,
    "minimizing via header restores visible trigger",
  );

  // Re-open for Escape key layering assertions
  controller.openPanel();
  assert.equal(
    panel.classList.contains("open"),
    true,
    "panel re-opens for Escape assertions",
  );

  // Escape closes open repo history menu first without closing the HUD panel
  repoMenu.style.display = "flex";
  globalThis.document.dispatchEvent(
    new FakeEvent("keydown", { key: "Escape" }),
  );
  assert.equal(
    repoMenu.style.display,
    "none",
    "first Escape closes repo history dropdown",
  );
  assert.equal(
    panel.classList.contains("open"),
    true,
    "first Escape keeps HUD panel open while dropdown was open",
  );

  // Second Escape (with dropdown closed) closes HUD panel and restores trigger
  globalThis.document.dispatchEvent(
    new FakeEvent("keydown", { key: "Escape" }),
  );
  assert.equal(
    panel.classList.contains("open"),
    false,
    "second Escape closes HUD panel",
  );
  assert.equal(
    trigger.classList.contains("expanded"),
    false,
    "closing panel restores visible trigger",
  );
  assert.equal(
    trigger.getAttribute("aria-hidden"),
    "false",
    'closing panel sets aria-hidden="false" on trigger',
  );
  assert.equal(
    trigger.getAttribute("aria-expanded"),
    "false",
    'closing panel sets aria-expanded="false" on trigger',
  );

  // 6.2: Pre-seeded stale hud_panel_pos is cleared on open from closed and anchors at trigger
  panel._mockRect = { left: 824, top: 72, width: 440, height: 480 };
  savePanelPosition({ left: 120, top: 260 });
  assert.deepEqual(
    loadPanelPosition(),
    { left: 120, top: 260 },
    "pre-seeded hud_panel_pos stored",
  );
  controller.openPanel();
  assert.equal(
    loadPanelPosition(),
    null,
    "opening from closed clears stale hud_panel_pos",
  );
  assert.equal(
    panel.style.left,
    `${1228 + 36 - 440}px`,
    "openPanel anchors horizontally at trigger corner",
  );
  assert.equal(
    panel.style.top,
    "72px",
    "openPanel anchors vertically at trigger top",
  );

  // 6.3: Dragging open panel persists across ensureMounted() and redundant openPanel(), then closePanel() clears it
  const dragOpenDown = new FakeEvent("pointerdown", {
    pointerId: 90,
    clientX: 900,
    clientY: 90,
  });
  dragOpenDown.target = title;
  header.dispatchEvent(dragOpenDown);
  header.dispatchEvent(
    new FakeEvent("pointermove", { pointerId: 90, clientX: 500, clientY: 210 }),
  );
  header.dispatchEvent(
    new FakeEvent("pointerup", { pointerId: 90, clientX: 500, clientY: 210 }),
  );
  const draggedPos = loadPanelPosition();
  assert.ok(
    draggedPos !== null,
    "dragging open panel stores temporary hud_panel_pos",
  );
  assert.equal(panel.style.left, `${draggedPos.left}px`);
  assert.equal(panel.style.top, `${draggedPos.top}px`);

  // SPA ensureMounted() and already-open openPanel() keep dragged position without jumping back
  controller.ensureMounted();
  assert.equal(
    panel.style.left,
    `${draggedPos.left}px`,
    "ensureMounted preserves in-session dragged panel left",
  );
  assert.equal(
    panel.style.top,
    `${draggedPos.top}px`,
    "ensureMounted preserves in-session dragged panel top",
  );
  controller.openPanel();
  assert.equal(
    panel.style.left,
    `${draggedPos.left}px`,
    "calling openPanel while already open preserves dragged left",
  );
  assert.equal(
    panel.style.top,
    `${draggedPos.top}px`,
    "calling openPanel while already open preserves dragged top",
  );

  // Closing clears temporary offset so reopening anchors at the minimised trigger
  controller.closePanel();
  assert.equal(
    loadPanelPosition(),
    null,
    "closePanel clears temporary hud_panel_pos",
  );
  controller.openPanel();
  assert.equal(
    panel.style.left,
    `${1228 + 36 - 440}px`,
    "reopening after closePanel anchors at minimised trigger",
  );
  assert.equal(
    panel.style.top,
    "72px",
    "reopening after closePanel restores trigger top anchor",
  );
  controller.closePanel();

  // 6.4: positionPanelRelativeToTrigger prefers untransformed offsetWidth/offsetHeight over scaled getBoundingClientRect()
  const scaledTrigger = new FakeElement("div");
  scaledTrigger._mockRect = { left: 1200, top: 700, width: 36, height: 36 };
  const scaledPanel = new FakeElement("div");
  // Simulate scale(0.97) animation reporting shrunk rect while layout offsetWidth/offsetHeight remain 440x480
  scaledPanel._mockRect = { left: 0, top: 0, width: 426.8, height: 465.6 };
  scaledPanel.offsetWidth = 440;
  scaledPanel.offsetHeight = 480;
  positionPanelRelativeToTrigger(scaledTrigger, scaledPanel);
  assert.equal(
    scaledPanel.style.left,
    `${1200 + 36 - 440}px`,
    "positionPanelRelativeToTrigger uses untransformed offsetWidth instead of scaled getBoundingClientRect().width",
  );
  assert.equal(
    scaledPanel.style.top,
    `${700 + 36 - 480}px`,
    "positionPanelRelativeToTrigger uses untransformed offsetHeight instead of scaled getBoundingClientRect().height",
  );
  assert.match(
    HUD_STYLES,
    /\.hud-trigger\.expanded\s*\{[^}]*transform:\s*none;/,
    ".hud-trigger.expanded resets hover transform so trigger anchor rect is unshifted",
  );
  assert.ok(
    HUD_STYLES.indexOf(".hud-trigger.expanded {") >
      HUD_STYLES.indexOf(".hud-trigger:hover {"),
    ".hud-trigger.expanded must appear after .hud-trigger:hover so transform: none wins the CSS cascade",
  );

  console.log(
    "PASS: mountShadowHud hides expanded trigger, anchors at trigger on open, preserves in-session drag, prefers offsetWidth/Height, and handles Escape close",
  );
}

// ============================================================================
// 7. hudConfigBindings: Trigger Tooltip Preserves data-update-version Suffix
// ============================================================================
{
  const configBindingsUrl = await bundleModule(
    "packages/userscript-hud/src/ui/hudConfigBindings.ts",
  );
  const { bindHudConfigInputs } = await import(configBindingsUrl);

  const config = {
    owner: "acme",
    repo: "acme/project",
    branch: "main",
    targetBranch: "",
    workerUrl: "https://edge.example.com",
    workerSecret: "secret",
    includePaths: [],
    includeFiles: [],
    maxChunkChars: 85000,
    includeRecentCommits: false,
  };
  const state = {
    headOid: "",
    targetHeadOid: "",
    targetHeadBranch: "",
    status: "IDLE",
    statusMessage: "Ready",
    retryCount: 0,
    lastErrors: [],
    harvestedPatches: [],
    continuationQueue: [],
  };

  const dom = buildHudDomTree(config, state);
  bindHudConfigInputs({
    dom,
    config,
    state,
    resetPatchOidState: () => {},
    clearTargetOidState: () => {},
    renderState: () => {},
  });

  dom.trigger.setAttribute("data-update-version", "2.9.0");

  dom.repoInput.value = "acme/bridge";
  dom.repoInput.dispatchEvent(new FakeEvent("input"));
  assert.equal(
    dom.trigger.title,
    "Gemini Edge HUD (acme/bridge @ main) — ⬆ Update v2.9.0 available",
    "repoInput input preserves data-update-version tooltip suffix",
  );

  dom.inputCombo.dispatchEvent(new FakeEvent("mouseenter"));
  assert.equal(
    dom.trigger.title,
    "Gemini Edge HUD (acme/bridge @ main) — ⬆ Update v2.9.0 available",
    "inputCombo hover preserves data-update-version tooltip suffix",
  );

  dom.repoInput.value = "bridge";
  dom.ownerInput.value = "other-org";
  dom.ownerInput.dispatchEvent(new FakeEvent("input"));
  assert.equal(
    dom.trigger.title,
    "Gemini Edge HUD (other-org/bridge @ main) — ⬆ Update v2.9.0 available",
    "ownerInput input preserves data-update-version tooltip suffix",
  );

  dom.branchInput.value = "feat/hud";
  dom.branchInput.dispatchEvent(new FakeEvent("input"));
  assert.equal(
    dom.trigger.title,
    "Gemini Edge HUD (other-org/bridge @ feat/hud) — ⬆ Update v2.9.0 available",
    "branchInput input preserves data-update-version tooltip suffix",
  );
  dom.branchInput.onchange();
  assert.equal(
    dom.trigger.title,
    "Gemini Edge HUD (other-org/bridge @ feat/hud) — ⬆ Update v2.9.0 available",
    "branchInput onchange preserves data-update-version tooltip suffix",
  );

  dom.trigger.setAttribute("data-update-version", "");
  dom.repoInput.dispatchEvent(new FakeEvent("mouseenter"));
  assert.equal(
    dom.trigger.title,
    "Gemini Edge HUD (other-org/bridge @ feat/hud)",
    "empty data-update-version omits update tooltip suffix",
  );
  console.log(
    "PASS: hudConfigBindings preserves data-update-version suffix on repo/owner/branch input and hover",
  );
}

console.log("HUD trigger drag & anchoring suite: PASS");

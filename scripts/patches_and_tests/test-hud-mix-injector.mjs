#!/usr/bin/env node
/**
 * Regression Suite: Async Batched Mix Injection, Auto-Submit Selectors & Continuation Guards
 *
 * Covers:
 * 1. Batched paste (`12` parts -> `3` `ClipboardEvent('paste')` dispatches of `5 + 5 + 2`
 *    files with `text/plain` MIME and preserved filenames/order).
 * 2. Invalid `batchSize` (`0`, `-3`, `NaN`) safely defaults to `DEFAULT_PASTE_BATCH_SIZE`
 *    without hanging.
 * 3. Background tab (`document.hidden = true`) and absent `requestAnimationFrame` resolve
 *    cleanly via `setTimeout` fallback.
 * 4. `injectRepoMixFile` resolves `true` and dispatches 1 file.
 * 5. `injectPromptText(..., true)` ignores `<button aria-label="Run settings">` and clicks
 *    `<ms-run-button><button aria-label="Run">`.
 * 6. `bindMixAction` `continueMixBtn.onclick` blocks concurrent double-clicks during async
 *    paste and aborts cleanly if `state.continuationQueue` is cleared mid-paste.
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

class FakeFile {
  constructor(parts, name, options = {}) {
    this.parts = parts;
    this.name = name;
    this.type = options.type || "";
  }
}

class FakeDataTransfer {
  constructor() {
    this._files = [];
    this.items = {
      add: (file) => {
        this._files.push(file);
      },
    };
  }
  get files() {
    return this._files;
  }
}

class FakeEvent {
  constructor(type, init = {}) {
    this.type = type;
    this.bubbles = Boolean(init.bubbles);
    this.cancelable = Boolean(init.cancelable);
  }
}

class FakeInputEvent extends FakeEvent {
  constructor(type, init = {}) {
    super(type, init);
    this.inputType = init.inputType;
    this.data = init.data;
  }
}

class FakeClipboardEvent extends FakeEvent {
  constructor(type, init = {}) {
    super(type, init);
    this.clipboardData = init.clipboardData;
  }
}

class FakeHTMLTextAreaElement {
  constructor() {
    this.value = "";
    this.selectionStart = 0;
    this.selectionEnd = 0;
    this.offsetParent = {};
    this.isConnected = true;
    this.focused = false;
    this.dispatched = [];
  }
  focus() {
    this.focused = true;
  }
  dispatchEvent(ev) {
    this.dispatched.push(ev);
    return true;
  }
}

function setupFakeEnvironment(options = {}) {
  const textarea = new FakeHTMLTextAreaElement();
  const selectorMap = new Map(options.selectorMap || []);
  if (!selectorMap.has("ms-autosize-textarea textarea")) {
    selectorMap.set("ms-autosize-textarea textarea", textarea);
  }

  let rafCalls = 0;
  let cancelRafCalls = 0;
  let nextRafId = 1;
  const pendingRafCallbacks = new Map();

  const documentMock = {
    hidden: options.hidden ?? false,
    activeElement: textarea,
    body: textarea,
    querySelector(sel) {
      return selectorMap.get(sel) ?? null;
    },
    execCommand() {
      return false;
    },
  };

  globalThis.window = {
    location: { hostname: options.hostname ?? "gemini.google.com" },
  };
  globalThis.location = globalThis.window.location;
  globalThis.document = documentMock;
  globalThis.HTMLTextAreaElement = FakeHTMLTextAreaElement;
  globalThis.File = FakeFile;
  globalThis.DataTransfer = FakeDataTransfer;
  globalThis.Event = FakeEvent;
  globalThis.InputEvent = FakeInputEvent;
  globalThis.ClipboardEvent = FakeClipboardEvent;

  if (options.disableRaf) {
    delete globalThis.requestAnimationFrame;
    delete globalThis.cancelAnimationFrame;
  } else {
    globalThis.requestAnimationFrame = (cb) => {
      rafCalls += 1;
      const id = nextRafId++;
      if (options.manualRaf) {
        pendingRafCallbacks.set(id, cb);
      } else {
        setTimeout(() => cb(Date.now()), 0);
      }
      return id;
    };
    globalThis.cancelAnimationFrame = (id) => {
      cancelRafCalls += 1;
      pendingRafCallbacks.delete(id);
    };
  }

  return {
    textarea,
    documentMock,
    getRafCalls: () => rafCalls,
    getCancelRafCalls: () => cancelRafCalls,
    flushRaf: () => {
      const entries = [...pendingRafCallbacks.entries()];
      pendingRafCallbacks.clear();
      for (const [, cb] of entries) cb(Date.now());
    },
  };
}

const injectorUrl = await bundleModule(
  "packages/userscript-hud/src/dom/injector.ts",
);
const {
  DEFAULT_PASTE_BATCH_SIZE,
  findPromptInputElement,
  injectRepoMixParts,
  injectRepoMixFile,
  injectPromptText,
} = await import(injectorUrl);

const hudMixActionUrl = await bundleModule(
  "packages/userscript-hud/src/ui/hudMixAction.ts",
);
const { bindMixAction } = await import(hudMixActionUrl);

function makeParts(count) {
  return Array.from({ length: count }, (_, idx) => ({
    fileName: `repo-mix.part${idx + 1}.txt`,
    xmlContent: `<repository part="${idx + 1}">content-${idx + 1}</repository>`,
  }));
}

// ============================================================================
// Case 1: Batched paste (12 parts -> 3 ClipboardEvents of 5 + 5 + 2)
// ============================================================================
{
  const { textarea } = setupFakeEnvironment();
  assert.equal(
    DEFAULT_PASTE_BATCH_SIZE,
    5,
    "DEFAULT_PASTE_BATCH_SIZE must be 5",
  );

  const parts = makeParts(12);
  const ok = await injectRepoMixParts(parts);
  assert.equal(ok, true, "12-part batched paste should return true");

  const pasteEvents = textarea.dispatched.filter((ev) => ev.type === "paste");
  assert.equal(
    pasteEvents.length,
    3,
    "12 parts at batchSize 5 must dispatch 3 paste events",
  );
  assert.deepEqual(
    pasteEvents.map((ev) => ev.clipboardData.files.length),
    [5, 5, 2],
    "Batch sizes must be 5 + 5 + 2",
  );

  const pastedFiles = pasteEvents.flatMap((ev) => ev.clipboardData.files);
  assert.deepEqual(
    pastedFiles.map((f) => f.name),
    parts.map((p) => p.fileName),
    "Pasted filenames and order must be preserved",
  );
  assert.ok(
    pastedFiles.every((f) => f.type === "text/plain"),
    "Every pasted File must use text/plain MIME type",
  );

  console.log(
    "PASS: Case 1 — 12 parts batched into 3 paste events (5 + 5 + 2) with text/plain MIME",
  );
}

// ============================================================================
// Case 2: Invalid batchSize (0, -3, NaN) safely defaults without hanging
// ============================================================================
{
  for (const invalidBatchSize of [0, -3, Number.NaN]) {
    const { textarea } = setupFakeEnvironment();
    const parts = makeParts(6);
    const ok = await injectRepoMixParts(parts, invalidBatchSize);
    assert.equal(
      ok,
      true,
      `Invalid batchSize (${invalidBatchSize}) should still resolve true`,
    );
    const pasteEvents = textarea.dispatched.filter((ev) => ev.type === "paste");
    assert.deepEqual(
      pasteEvents.map((ev) => ev.clipboardData.files.length),
      [5, 1],
      `Invalid batchSize (${invalidBatchSize}) must fall back to DEFAULT_PASTE_BATCH_SIZE (5 + 1)`,
    );
  }

  console.log(
    "PASS: Case 2 — invalid batchSize (0, -3, NaN) defaults cleanly to 5",
  );
}

// ============================================================================
// Case 3: Background tab (document.hidden = true) and absent requestAnimationFrame
// ============================================================================
{
  const hiddenEnv = setupFakeEnvironment({ hidden: true, manualRaf: true });
  const hiddenOk = await injectRepoMixParts(makeParts(6));
  assert.equal(
    hiddenOk,
    true,
    "Hidden tab should resolve via setTimeout fallback without rAF",
  );
  assert.equal(
    hiddenEnv.getRafCalls(),
    0,
    "Hidden tab must not wait on requestAnimationFrame",
  );
  assert.equal(
    hiddenEnv.textarea.dispatched.filter((ev) => ev.type === "paste").length,
    2,
    "Hidden tab must still dispatch all batches",
  );

  const noRafEnv = setupFakeEnvironment({ disableRaf: true });
  const noRafOk = await injectRepoMixParts(makeParts(6));
  assert.equal(
    noRafOk,
    true,
    "Missing requestAnimationFrame must resolve via setTimeout fallback",
  );
  assert.equal(
    noRafEnv.textarea.dispatched.filter((ev) => ev.type === "paste").length,
    2,
    "No-rAF environment must still dispatch all batches",
  );

  console.log(
    "PASS: Case 3 — hidden tab and missing requestAnimationFrame resolve cleanly",
  );
}

// ============================================================================
// Case 4: injectRepoMixFile resolves true and dispatches 1 file
// ============================================================================
{
  const { textarea } = setupFakeEnvironment();
  const ok = await injectRepoMixFile(
    "<repository>single</repository>",
    "custom-mix.txt",
  );
  assert.equal(ok, true, "injectRepoMixFile should resolve true");
  const pasteEvents = textarea.dispatched.filter((ev) => ev.type === "paste");
  assert.equal(pasteEvents.length, 1);
  assert.equal(pasteEvents[0].clipboardData.files.length, 1);
  assert.equal(pasteEvents[0].clipboardData.files[0].name, "custom-mix.txt");
  assert.equal(pasteEvents[0].clipboardData.files[0].type, "text/plain");

  console.log(
    "PASS: Case 4 — injectRepoMixFile resolves true and dispatches 1 file",
  );
}

// ============================================================================
// Case 5: injectPromptText(..., true) ignores "Run settings" and clicks ms-run-button
// ============================================================================
{
  let settingsClicks = 0;
  let runClicks = 0;
  const runSettingsBtn = {
    disabled: false,
    click() {
      settingsClicks += 1;
    },
  };
  const msRunButton = {
    disabled: false,
    click() {
      runClicks += 1;
    },
  };

  const selectorMap = new Map([
    ['button[aria-label*="Run" i]', runSettingsBtn],
    ["ms-run-button button", msRunButton],
  ]);
  const { textarea } = setupFakeEnvironment({
    selectorMap,
    hostname: "aistudio.google.com",
  });

  const scheduled = [];
  const origSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, delay, ...args) => {
    if (delay === 300) {
      scheduled.push(() => fn(...args));
      return scheduled.length;
    }
    return origSetTimeout(fn, delay, ...args);
  };

  try {
    const inserted = injectPromptText("Hello AI Studio", true);
    assert.equal(inserted, true);
    assert.equal(textarea.value, "Hello AI Studio");
    assert.equal(
      scheduled.length,
      1,
      "autoSubmit should schedule the submit click",
    );
    scheduled[0]();
  } finally {
    globalThis.setTimeout = origSetTimeout;
  }

  assert.equal(
    settingsClicks,
    0,
    'Must never click button[aria-label="Run settings"]',
  );
  assert.equal(runClicks, 1, "Must click ms-run-button button");

  console.log(
    "PASS: Case 5 — injectPromptText autoSubmit ignores Run settings and clicks ms-run-button",
  );
}

// ============================================================================
// Case 6: continueMixBtn.onclick blocks double-clicks and aborts on queue reset
// ============================================================================
{
  function createHudHarness(queueParts, envOptions = {}) {
    const env = setupFakeEnvironment({
      ...envOptions,
      hostname: "gemini.google.com",
    });
    env.textarea.value = "Existing prompt text";

    const makeBtn = () => ({
      disabled: false,
      style: { opacity: "1" },
      onclick: null,
    });
    const dom = {
      mixBtn: makeBtn(),
      continueMixBtn: makeBtn(),
      batchFormulaBtn: makeBtn(),
    };
    const config = {
      workerUrl: "https://worker.example.com",
      workerSecret: "secret",
      repo: "owner/repo",
      branch: "main",
      targetBranch: "",
      includePaths: "",
      persistToGithub: false,
      maxChunkChars: 85_000,
      includeRecentCommits: false,
    };
    const state = {
      status: "IDLE",
      statusMessage: "",
      headOid: "a".repeat(40),
      targetHeadOid: null,
      targetHeadBranch: null,
      retryCount: 0,
      harvestedPatches: [],
      continuationQueue: queueParts,
    };
    const statusHistory = [];
    const updateState = (partial) => {
      Object.assign(state, partial);
      if (partial.status) statusHistory.push(partial.status);
    };

    bindMixAction({ dom, config, state, updateState });
    return { env, dom, state, statusHistory };
  }

  // 6a: Concurrent double-click while async paste is yielding between batches
  {
    const initialQueue = Array.from({ length: 12 }, (_, idx) => ({
      partIndex: 11 + idx,
      fileName: `repo-mix.part${11 + idx}.txt`,
      xmlContent: `<repository part="${11 + idx}" />`,
    }));

    const { env, dom, state, statusHistory } = createHudHarness(initialQueue, {
      manualRaf: true,
    });

    const firstClick = dom.continueMixBtn.onclick();
    // Yield once so batch 1 (5 files) is pasted and yieldToMainThread awaits rAF
    await Promise.resolve();
    assert.equal(
      dom.continueMixBtn.disabled,
      true,
      "continueMixBtn must be disabled while continuing",
    );
    assert.equal(
      state.status,
      "MIXING",
      "state.status must transition to MIXING",
    );

    // Second click during active yield must be ignored
    const secondClick = dom.continueMixBtn.onclick();
    await secondClick;

    // Complete first batch's yield (rAF -> setTimeout 0 -> batch 2 of 5 -> rAF)
    env.flushRaf();
    await new Promise((r) => setTimeout(r, 15));
    env.flushRaf();
    await firstClick;

    const pasteEvents = env.textarea.dispatched.filter(
      (ev) => ev.type === "paste",
    );
    assert.equal(
      pasteEvents.length,
      2,
      "10 continuation parts (Gemini maxParts) -> 2 paste events (5 + 5), never duplicated",
    );
    assert.equal(
      pasteEvents.reduce((sum, ev) => sum + ev.clipboardData.files.length, 0),
      10,
      "Must inject 10 parts once, never 20 from double-click",
    );
    assert.equal(
      state.continuationQueue.length,
      2,
      "Queue must be sliced once (12 - 10 = 2 remaining)",
    );
    assert.deepEqual(
      state.continuationQueue.map((p) => p.partIndex),
      [21, 22],
      "Remaining queue items must be parts 21 and 22",
    );
    assert.equal(state.status, "IDLE");
    assert.equal(dom.continueMixBtn.disabled, false);
    assert.deepEqual(statusHistory, ["MIXING", "IDLE"]);
  }

  // 6b: Mid-paste queue reset (e.g. repo/account switch) aborts without restoring stale queue
  {
    const initialQueue = Array.from({ length: 7 }, (_, idx) => ({
      partIndex: 11 + idx,
      fileName: `repo-mix.part${11 + idx}.txt`,
      xmlContent: `<repository part="${11 + idx}" />`,
    }));

    const { env, dom, state } = createHudHarness(initialQueue, {
      manualRaf: true,
    });

    const runPromise = dom.continueMixBtn.onclick();
    await Promise.resolve();
    assert.equal(state.status, "MIXING");

    // Simulate repo/account switch clearing continuationQueue and resetting status mid-paste
    const replacementQueue = [];
    state.continuationQueue = replacementQueue;
    state.status = "IDLE";
    state.statusMessage = "Reset by repo switch";

    env.flushRaf();
    await runPromise;

    assert.equal(
      state.continuationQueue,
      replacementQueue,
      "Stale snapshot must not overwrite cleared queue",
    );
    assert.equal(state.continuationQueue.length, 0);
    assert.equal(
      state.statusMessage,
      "Reset by repo switch",
      "Aborted continuation must not overwrite reset status",
    );
    assert.equal(
      dom.continueMixBtn.disabled,
      false,
      "Button must re-enable in finally block",
    );
  }

  console.log(
    "PASS: Case 6 — continueMixBtn blocks concurrent double-clicks and aborts cleanly on queue reset",
  );
}

// ============================================================================
// Case 7: AI Studio /apps contenteditable="plaintext-only" prompt textbox
// ============================================================================
{
  const bodyDispatched = [];
  const bodyStub = {
    dispatched: bodyDispatched,
    dispatchEvent(ev) {
      bodyDispatched.push(ev);
      return true;
    },
  };
  const appsTextbox = {
    tagName: "DIV",
    textContent: "",
    offsetParent: {},
    isConnected: true,
    isContentEditable: true,
    focused: false,
    dispatched: [],
    getAttribute(name) {
      if (name === "contenteditable") return "plaintext-only";
      if (name === "role") return "textbox";
      return null;
    },
    focus() {
      this.focused = true;
    },
    dispatchEvent(ev) {
      this.dispatched.push(ev);
      return true;
    },
  };

  globalThis.window = { location: { hostname: "aistudio.google.com" } };
  globalThis.location = globalThis.window.location;
  globalThis.document = {
    hidden: false,
    activeElement: bodyStub,
    body: bodyStub,
    documentElement: {},
    querySelector(sel) {
      return sel === 'ms-autocomplete-textarea div[role="textbox"]'
        ? appsTextbox
        : null;
    },
    execCommand() {
      return false;
    },
  };

  assert.equal(
    findPromptInputElement(),
    appsTextbox,
    "Must find AI Studio /apps plaintext-only textbox",
  );
  const injectedFiles = await injectRepoMixParts(makeParts(2));
  assert.equal(
    injectedFiles,
    true,
    "injectRepoMixParts must succeed on /apps textbox",
  );
  assert.equal(
    appsTextbox.dispatched.filter((ev) => ev.type === "paste").length,
    1,
  );
  assert.equal(
    bodyDispatched.length,
    0,
    "Must never dispatch paste to document.body when /apps textbox exists",
  );

  const injectedText = injectPromptText("Build an app");
  assert.equal(injectedText, true);
  assert.equal(appsTextbox.textContent, "Build an app");

  console.log(
    'PASS: Case 7 — AI Studio /apps contenteditable="plaintext-only" textbox receives mix files and prompt text',
  );
}

// ============================================================================
// Case 8: AI Studio /apps/<id> prefers visible textarea[msfilecopypaste] over hidden Monaco textarea
// ============================================================================
{
  const hiddenMonaco = new FakeHTMLTextAreaElement();
  hiddenMonaco.offsetParent = null;
  const appChatTextarea = new FakeHTMLTextAreaElement();

  globalThis.window = { location: { hostname: "aistudio.google.com" } };
  globalThis.location = globalThis.window.location;
  globalThis.document = {
    hidden: false,
    activeElement: null,
    body: {},
    documentElement: {},
    querySelectorAll(sel) {
      if (sel === "textarea[msfilecopypaste]") return [appChatTextarea];
      if (sel === "textarea") return [hiddenMonaco, appChatTextarea];
      return [];
    },
    querySelector(sel) {
      if (sel === "textarea[msfilecopypaste]") return appChatTextarea;
      if (sel === "textarea") return hiddenMonaco;
      return null;
    },
  };

  assert.equal(
    findPromptInputElement(),
    appChatTextarea,
    "Must pick visible textarea[msfilecopypaste]",
  );
  console.log(
    "PASS: Case 8 — AI Studio /apps/<id> picks visible textarea[msfilecopypaste] over hidden Monaco textarea",
  );
}

// ============================================================================
// Case 9: Missing prompt input returns false without dispatching onto document.body
// ============================================================================
{
  const bodyDispatched = [];
  const bodyStub = {
    dispatchEvent(ev) {
      bodyDispatched.push(ev);
      return true;
    },
  };

  globalThis.window = { location: { hostname: "aistudio.google.com" } };
  globalThis.location = globalThis.window.location;
  globalThis.document = {
    hidden: false,
    activeElement: bodyStub,
    body: bodyStub,
    documentElement: {},
    querySelectorAll() {
      return [];
    },
    querySelector() {
      return null;
    },
  };

  const ok = await injectRepoMixParts(makeParts(1));
  assert.equal(
    ok,
    false,
    "injectRepoMixParts must return false when no editable prompt target exists",
  );
  assert.equal(
    bodyDispatched.length,
    0,
    "Must never dispatch paste onto document.body",
  );

  console.log(
    "PASS: Case 9 — missing prompt input returns false without falling back to document.body",
  );
}

// ============================================================================
// Case 10: injectPromptText(..., false, { replacePrefix }) replaces in-place without concatenation
// ============================================================================
{
  const REPAIR_PREFIX = "#solve Linter & Preflight Repair Prompt";
  const repair1 = `${REPAIR_PREFIX} (Repair #1)\nFix src/a.ts`;
  const repair2 = `${REPAIR_PREFIX} (Repair #2)\nFix src/a.ts and src/b.ts`;

  // 10a: HTMLTextAreaElement replace-in-place + user preface preservation + append without replacePrefix
  {
    const { textarea } = setupFakeEnvironment();
    textarea.value = "User notes before repair:";
    textarea.selectionStart = textarea.value.length;
    textarea.selectionEnd = textarea.value.length;

    assert.equal(
      injectPromptText(repair1, false, { replacePrefix: REPAIR_PREFIX }),
      true,
    );
    assert.equal(
      textarea.value,
      `User notes before repair:\n\n${repair1}`,
      "First repair injection appends below user preface",
    );

    assert.equal(
      injectPromptText(repair2, false, { replacePrefix: REPAIR_PREFIX }),
      true,
    );
    assert.equal(
      textarea.value,
      `User notes before repair:\n\n${repair2}`,
      "Second repair injection with replacePrefix replaces Repair #1 in-place while preserving user preface",
    );
    assert.equal(
      textarea.value.includes("Repair #1"),
      false,
      "Replaced textarea content must not retain Repair #1",
    );

    // Without replacePrefix: preserves existing append behavior
    assert.equal(injectPromptText("Extra trailing note", false), true);
    assert.equal(
      textarea.value,
      `User notes before repair:\n\n${repair2}\n\nExtra trailing note`,
      "Calling injectPromptText without replacePrefix preserves standard append behavior",
    );
  }

  // 10b: AI Studio contenteditable="plaintext-only" replace-in-place with InputEvent dispatch
  {
    const appsTextbox = {
      tagName: "DIV",
      textContent: "Initial note",
      offsetParent: {},
      isConnected: true,
      isContentEditable: true,
      focused: false,
      dispatched: [],
      getAttribute(name) {
        if (name === "contenteditable") return "plaintext-only";
        if (name === "role") return "textbox";
        return null;
      },
      focus() {
        this.focused = true;
      },
      dispatchEvent(ev) {
        this.dispatched.push(ev);
        return true;
      },
    };

    globalThis.window = { location: { hostname: "aistudio.google.com" } };
    globalThis.location = globalThis.window.location;
    globalThis.document = {
      hidden: false,
      activeElement: appsTextbox,
      body: {},
      documentElement: {},
      querySelector(sel) {
        return sel === 'ms-autocomplete-textarea div[role="textbox"]'
          ? appsTextbox
          : null;
      },
      execCommand() {
        return false;
      },
    };

    assert.equal(
      injectPromptText(repair1, false, { replacePrefix: REPAIR_PREFIX }),
      true,
    );
    assert.equal(appsTextbox.textContent, `Initial note\n\n${repair1}`);

    appsTextbox.dispatched = [];
    assert.equal(
      injectPromptText(repair2, false, { replacePrefix: REPAIR_PREFIX }),
      true,
    );
    assert.equal(
      appsTextbox.textContent,
      `Initial note\n\n${repair2}`,
      "Contenteditable replacePrefix replaces Repair #1 in-place while preserving preface",
    );
    assert.equal(appsTextbox.textContent.includes("Repair #1"), false);
    const inputEvents = appsTextbox.dispatched.filter(
      (ev) => ev.type === "input",
    );
    assert.equal(
      inputEvents.length,
      1,
      "Contenteditable fallback must dispatch an InputEvent on replacement",
    );
    assert.equal(inputEvents[0].inputType, "insertReplacementText");
  }

  console.log(
    "PASS: Case 10 — injectPromptText replacePrefix replaces existing prompt in-place on textarea & contenteditable",
  );
}

console.log("\nAll HUD mix-injector regression assertions passed.");

/**
 * Regression suite:
 * 1. Edge Worker POST /api/history hybrid Undo/Redo (ref move + protected-branch tree-snapshot commit fallback + GIT_CONFLICT guard).
 * 2. HUD persisted per-repo/branch multi-step Apply History store + OID sync.
 * 3. Startup update check (cached hydration + every-startup check) lighting up both header button and collapsed trigger.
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

async function loadTsModule(relPath) {
  const entry = path.join(ROOT, relPath);
  const build = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
  });
  const moduleUrl = `data:text/javascript;base64,${Buffer.from(build.outputFiles[0].text).toString("base64")}`;
  return import(moduleUrl);
}

const OID_A = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const OID_B = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const OID_C = "cccccccccccccccccccccccccccccccccccccccc";
const OID_D = "dddddddddddddddddddddddddddddddddddddddd";
const OID_E = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee";
const TREE_A = "1111111111111111111111111111111111111111";
const TREE_B = "2222222222222222222222222222222222222222";

function makeJsonResponse(status, body) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

// ===========================================================================
// PART 1: Edge Worker POST /api/history (hybrid ref rollback + revert commit)
// ===========================================================================
{
  const { handleHistoryRequest } = await loadTsModule(
    "packages/edge-worker/src/modules/history.ts",
  );
  const origFetch = globalThis.fetch;

  try {
    // 1a. Validation errors & NO_CHANGES_NEEDED
    const badOid = await handleHistoryRequest(
      {
        repo: "octo/repo",
        branch: "main",
        direction: "undo",
        expectedHeadOid: "short",
        targetOid: OID_A,
      },
      "tok",
    );
    assert.equal(badOid.status, "ERROR");
    assert.equal(badOid.errorCode, "VALIDATION_FAILED");

    const badDir = await handleHistoryRequest(
      {
        repo: "octo/repo",
        branch: "main",
        direction: "sideways",
        expectedHeadOid: OID_B,
        targetOid: OID_A,
      },
      "tok",
    );
    assert.equal(badDir.status, "ERROR");
    assert.equal(badDir.errorCode, "VALIDATION_FAILED");

    const noop = await handleHistoryRequest(
      {
        repo: "octo/repo",
        branch: "main",
        direction: "undo",
        expectedHeadOid: OID_A,
        targetOid: OID_A,
      },
      "tok",
    );
    assert.equal(noop.status, "NO_CHANGES_NEEDED");

    // 1b. Clean ref-move Undo (force: true) and Redo (force: false)
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = init.method || "GET";
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      calls.push({ method, url: u, body });

      if (method === "GET" && u.endsWith("/git/ref/heads/feature/demo")) {
        return makeJsonResponse(200, {
          object: { sha: calls.length === 1 ? OID_B : OID_A },
        });
      }
      if (method === "PATCH" && u.endsWith("/git/refs/heads/feature/demo")) {
        return makeJsonResponse(200, { object: { sha: body.sha } });
      }
      throw new Error(`Unexpected fetch: ${method} ${u}`);
    };

    const undoRes = await handleHistoryRequest(
      {
        repo: "octo/repo",
        branch: "feature/demo",
        direction: "undo",
        expectedHeadOid: OID_B,
        targetOid: OID_A,
        commitMessage: "feat: button",
      },
      "tok",
    );
    assert.equal(undoRes.status, "UPDATED");
    assert.equal(undoRes.mode, "ref_move");
    assert.equal(undoRes.newHeadOid, OID_A);
    assert.equal(
      calls[1].body.force,
      true,
      "undo primary ref move uses force: true",
    );

    const redoRes = await handleHistoryRequest(
      {
        repo: "octo/repo",
        branch: "feature/demo",
        direction: "redo",
        expectedHeadOid: OID_A,
        targetOid: OID_B,
        commitMessage: "feat: button",
      },
      "tok",
    );
    assert.equal(redoRes.status, "UPDATED");
    assert.equal(redoRes.mode, "ref_move");
    assert.equal(redoRes.newHeadOid, OID_B);
    assert.equal(
      calls[3].body.force,
      false,
      "redo primary ref move uses strict fast-forward (force: false)",
    );

    // 1c. Optimistic concurrency GIT_CONFLICT blocks ref mutation completely
    let patchCalled = false;
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method || "GET";
      if (method === "GET") {
        return makeJsonResponse(200, { object: { sha: OID_E } });
      }
      patchCalled = true;
      return makeJsonResponse(200, {});
    };

    const conflictRes = await handleHistoryRequest(
      {
        repo: "octo/repo",
        branch: "main",
        direction: "undo",
        expectedHeadOid: OID_B,
        targetOid: OID_A,
      },
      "tok",
    );
    assert.equal(conflictRes.status, "GIT_CONFLICT");
    assert.equal(conflictRes.newHeadOid, OID_E);
    assert.equal(
      patchCalled,
      false,
      "must never PATCH ref when live HEAD differs from expectedHeadOid",
    );

    // 1d. Hybrid protected-branch fallback: 422/403 on force ref-move -> tree-snapshot forward commit
    const fbCalls = [];
    let currentMainHead = OID_B;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const method = init.method || "GET";
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      fbCalls.push({ method, url: u, body });

      if (method === "GET" && u.endsWith("/git/ref/heads/main")) {
        return makeJsonResponse(200, { object: { sha: currentMainHead } });
      }
      if (method === "PATCH" && u.endsWith("/git/refs/heads/main")) {
        if (body.force === true || body.sha === OID_B) {
          return makeJsonResponse(422, {
            message: "Cannot force-push to protected branch main",
          });
        }
        currentMainHead = body.sha;
        return makeJsonResponse(200, { object: { sha: body.sha } });
      }
      if (method === "GET" && u.endsWith(`/git/commits/${OID_A}`)) {
        return makeJsonResponse(200, { sha: OID_A, tree: { sha: TREE_A } });
      }
      if (method === "GET" && u.endsWith(`/git/commits/${OID_B}`)) {
        return makeJsonResponse(200, { sha: OID_B, tree: { sha: TREE_B } });
      }
      if (method === "POST" && u.endsWith("/git/commits")) {
        const nextSha = body.tree === TREE_A ? OID_C : OID_D;
        return makeJsonResponse(201, {
          sha: nextSha,
          html_url: `https://github.com/octo/repo/commit/${nextSha}`,
        });
      }
      throw new Error(`Unexpected fallback fetch: ${method} ${u}`);
    };

    const fbUndo = await handleHistoryRequest(
      {
        repo: "octo/repo",
        branch: "main",
        direction: "undo",
        expectedHeadOid: OID_B,
        targetOid: OID_A,
        commitMessage: "fix: header layout",
      },
      "tok",
    );
    assert.equal(fbUndo.status, "UPDATED");
    assert.equal(fbUndo.mode, "revert_commit");
    assert.equal(fbUndo.newHeadOid, OID_C);
    const createdUndoCommit = fbCalls.find(
      (c) => c.method === "POST" && c.url.endsWith("/git/commits"),
    );
    assert.equal(createdUndoCommit.body.tree, TREE_A);
    assert.deepEqual(createdUndoCommit.body.parents, [OID_B]);
    assert.match(
      createdUndoCommit.body.message,
      /^Revert "fix: header layout"/,
    );

    // Follow-up Redo after fallback revert commit: C -> tree(B) -> D
    const fbRedo = await handleHistoryRequest(
      {
        repo: "octo/repo",
        branch: "main",
        direction: "redo",
        expectedHeadOid: OID_C,
        targetOid: OID_B,
        commitMessage: "fix: header layout",
      },
      "tok",
    );
    assert.equal(fbRedo.status, "UPDATED");
    assert.equal(fbRedo.mode, "revert_commit");
    assert.equal(fbRedo.newHeadOid, OID_D);

    // 1e. Rate-limit 403 must NOT trigger fallback commit creation
    let commitCreatedOnRateLimit = false;
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method || "GET";
      if (method === "GET")
        return makeJsonResponse(200, { object: { sha: OID_B } });
      if (method === "PATCH")
        return makeJsonResponse(403, { message: "API rate limit exceeded" });
      commitCreatedOnRateLimit = true;
      return makeJsonResponse(201, {});
    };
    const rateLimited = await handleHistoryRequest(
      {
        repo: "octo/repo",
        branch: "main",
        direction: "undo",
        expectedHeadOid: OID_B,
        targetOid: OID_A,
      },
      "tok",
    );
    assert.equal(rateLimited.status, "ERROR");
    assert.equal(commitCreatedOnRateLimit, false);

    // 1e-ii. Integration 403 on primary PATCH must NOT trigger fallback commit creation
    let commitCreatedOnIntegration403 = false;
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method || "GET";
      if (method === "GET")
        return makeJsonResponse(200, { object: { sha: OID_B } });
      if (method === "PATCH") {
        return makeJsonResponse(403, {
          message: "Resource not accessible by integration",
        });
      }
      commitCreatedOnIntegration403 = true;
      return makeJsonResponse(201, {});
    };
    const primaryIntegration = await handleHistoryRequest(
      {
        repo: "octo/repo",
        branch: "main",
        direction: "undo",
        expectedHeadOid: OID_B,
        targetOid: OID_A,
      },
      "tok",
    );
    assert.equal(primaryIntegration.status, "ERROR");
    assert.equal(primaryIntegration.errorCode, "AUTH_FORBIDDEN");
    assert.equal(commitCreatedOnIntegration403, false);

    // 1e-iii. Shared githubRest.extractGithubApiMessage handles errors-only JSON bodies
    const { extractGithubApiMessage } = await loadTsModule(
      "packages/edge-worker/src/utils/githubRest.ts",
    );
    assert.equal(
      extractGithubApiMessage(
        JSON.stringify({
          errors: [{ message: "Branch locked" }, { message: "Retry later" }],
        }),
      ),
      "Branch locked; Retry later",
    );
    assert.equal(
      extractGithubApiMessage(
        JSON.stringify({
          message: "Validation Failed",
          errors: [{ message: "Invalid SHA" }],
        }),
      ),
      "Validation Failed (Invalid SHA)",
    );

    // 1f. Fallback fast-forward PATCH 403 rate-limit / workflow-scope must NOT report BRANCH_PROTECTED
    const mockFallbackFastForward403 = (ffBody) => {
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        const method = init.method || "GET";
        const body = init.body ? JSON.parse(String(init.body)) : undefined;
        if (method === "GET" && u.endsWith("/git/ref/heads/main")) {
          return makeJsonResponse(200, { object: { sha: OID_B } });
        }
        if (method === "PATCH" && u.endsWith("/git/refs/heads/main")) {
          if (body.force === true) {
            return makeJsonResponse(422, {
              message: "Cannot force-push to protected branch main",
            });
          }
          return makeJsonResponse(403, ffBody);
        }
        if (method === "GET" && u.endsWith(`/git/commits/${OID_A}`)) {
          return makeJsonResponse(200, { sha: OID_A, tree: { sha: TREE_A } });
        }
        if (method === "POST" && u.endsWith("/git/commits")) {
          return makeJsonResponse(201, { sha: OID_C });
        }
        throw new Error(`Unexpected fetch: ${method} ${u}`);
      };
    };

    mockFallbackFastForward403({ message: "API rate limit exceeded for user" });
    const ffRateLimited = await handleHistoryRequest(
      {
        repo: "octo/repo",
        branch: "main",
        direction: "undo",
        expectedHeadOid: OID_B,
        targetOid: OID_A,
      },
      "tok",
    );
    assert.equal(ffRateLimited.status, "ERROR");
    assert.equal(ffRateLimited.errorCode, "RATE_LIMITED");
    assert.equal(ffRateLimited.retryable, true);
    assert.doesNotMatch(ffRateLimited.errorMessage, /branch protection/i);

    mockFallbackFastForward403({
      message:
        "refusing to allow a Personal Access Token to create or update workflow `.github/workflows/release-and-deploy.yml` without `workflow` scope",
    });
    const ffWorkflowScope = await handleHistoryRequest(
      {
        repo: "octo/repo",
        branch: "main",
        direction: "undo",
        expectedHeadOid: OID_B,
        targetOid: OID_A,
      },
      "tok",
    );
    assert.equal(ffWorkflowScope.status, "ERROR");
    assert.equal(ffWorkflowScope.errorCode, "AUTH_FORBIDDEN");
    assert.equal(ffWorkflowScope.retryable, false);
    assert.match(ffWorkflowScope.errorMessage, /Workflows: Read and write/i);
    assert.doesNotMatch(ffWorkflowScope.errorMessage, /branch protection/i);

    mockFallbackFastForward403({
      message: "Resource not accessible by integration",
    });
    const ffIntegration = await handleHistoryRequest(
      {
        repo: "octo/repo",
        branch: "main",
        direction: "undo",
        expectedHeadOid: OID_B,
        targetOid: OID_A,
      },
      "tok",
    );
    assert.equal(ffIntegration.status, "ERROR");
    assert.equal(ffIntegration.errorCode, "AUTH_FORBIDDEN");
    assert.equal(ffIntegration.retryable, false);
    assert.doesNotMatch(ffIntegration.errorMessage, /branch protection/i);

    mockFallbackFastForward403({
      message: "Protected branch update failed for refs/heads/main",
    });
    const ffProtected = await handleHistoryRequest(
      {
        repo: "octo/repo",
        branch: "main",
        direction: "undo",
        expectedHeadOid: OID_B,
        targetOid: OID_A,
      },
      "tok",
    );
    assert.equal(ffProtected.status, "ERROR");
    assert.equal(ffProtected.errorCode, "BRANCH_PROTECTED");
  } finally {
    globalThis.fetch = origFetch;
  }
}

// ===========================================================================
// PART 2: HUD Scoped Apply History Store + Action Controller
// ===========================================================================
{
  const backing = new Map();
  globalThis.GM_getValue = (key, def) =>
    backing.has(key) ? backing.get(key) : def;
  globalThis.GM_setValue = (key, val) => {
    backing.set(key, val);
  };

  const historyStore = await loadTsModule(
    "packages/userscript-hud/src/services/applyHistoryStore.ts",
  );
  const historyAction = await loadTsModule(
    "packages/userscript-hud/src/ui/hudHistoryAction.ts",
  );

  const scopePreview = historyStore.buildHistoryScopeKey(
    "repo-a",
    "preview",
    "octo",
  );
  const scopeMain = historyStore.buildHistoryScopeKey("repo-a", "main", "octo");
  assert.equal(scopePreview, "octo/repo-a#preview");
  assert.equal(scopeMain, "octo/repo-a#main");

  // Record 2 commits on preview, 1 on main — verify isolation
  historyStore.recordAppliedCommit(scopePreview, {
    beforeOid: OID_A,
    afterOid: OID_B,
    commitMessage: "step 1",
    nowMs: 1000,
  });
  historyStore.recordAppliedCommit(scopePreview, {
    beforeOid: OID_B,
    afterOid: OID_C,
    commitMessage: "step 2",
    nowMs: 2000,
  });
  historyStore.recordAppliedCommit(scopeMain, {
    beforeOid: OID_A,
    afterOid: OID_D,
    commitMessage: "main step",
    nowMs: 3000,
  });

  const previewSum = historyStore.getApplyHistorySummary(scopePreview);
  assert.equal(previewSum.undoCount, 2);
  assert.equal(previewSum.redoCount, 0);
  assert.equal(previewSum.headOid, OID_C);
  assert.equal(previewSum.nextUndo.commitMessage, "step 2");

  const mainSum = historyStore.getApplyHistorySummary(scopeMain);
  assert.equal(mainSum.undoCount, 1);
  assert.equal(mainSum.headOid, OID_D);

  // Execute HUD undo on distinct target branch 'preview' — must update targetHeadOid only, never headOid
  const config = {
    workerUrl: "https://worker.test",
    workerSecret: "sec",
    owner: "octo",
    repo: "repo-a",
    branch: "main",
    targetBranch: "preview",
    includePaths: [],
    onlyIncludePaths: true,
    includeFiles: [],
    onlyIncludeFiles: false,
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
  const state = {
    headOid: OID_A,
    targetHeadOid: OID_C,
    targetHeadBranch: "preview",
    lastMixStats: null,
    status: "IDLE",
    statusMessage: "Ready",
    retryCount: 0,
    lastErrors: [],
    lastFileContexts: [],
    harvestedPatches: [],
    continuationQueue: [],
  };
  const updates = [];
  const updateState = (partial) => {
    Object.assign(state, partial);
    updates.push(partial);
  };

  const undoOk = await historyAction.executeHudHistoryStep("undo", {
    config,
    state,
    openPanel: () => {},
    updateState,
    requestStep: async (_cfg, req) => {
      assert.equal(req.direction, "undo");
      assert.equal(req.branch, "preview");
      assert.equal(req.expectedHeadOid, OID_C);
      assert.equal(req.targetOid, OID_B);
      return {
        status: "UPDATED",
        mode: "ref_move",
        branch: "preview",
        previousHeadOid: OID_C,
        newHeadOid: OID_B,
      };
    },
  });
  assert.equal(undoOk, true);
  assert.equal(
    state.headOid,
    OID_A,
    "source headOid must stay untouched when undoing a distinct target branch",
  );
  assert.equal(state.targetHeadOid, OID_B);
  assert.equal(state.targetHeadBranch, "preview");

  const afterUndoSum = historyStore.getApplyHistorySummary(scopePreview);
  assert.equal(afterUndoSum.undoCount, 1);
  assert.equal(afterUndoSum.redoCount, 1);
  assert.equal(afterUndoSum.headOid, OID_B);

  // Conflict must keep stack untouched
  const conflictOk = await historyAction.executeHudHistoryStep("redo", {
    config,
    state,
    openPanel: () => {},
    updateState,
    requestStep: async () => ({
      status: "GIT_CONFLICT",
      branch: "preview",
      newHeadOid: OID_E,
      errorMessage: "Branch moved externally",
    }),
  });
  assert.equal(conflictOk, false);
  assert.equal(state.status, "GIT_CONFLICT");
  assert.equal(
    historyStore.getApplyHistorySummary(scopePreview).redoCount,
    1,
    "conflict must not pop redo stack",
  );

  // Successful Redo restores stack
  state.status = "IDLE";
  const redoOk = await historyAction.executeHudHistoryStep("redo", {
    config,
    state,
    openPanel: () => {},
    updateState,
    requestStep: async (_cfg, req) => {
      assert.equal(req.direction, "redo");
      assert.equal(req.expectedHeadOid, OID_B);
      assert.equal(req.targetOid, OID_C);
      return {
        status: "UPDATED",
        mode: "revert_commit",
        branch: "preview",
        previousHeadOid: OID_B,
        newHeadOid: OID_E,
      };
    },
  });
  assert.equal(redoOk, true);
  assert.equal(state.targetHeadOid, OID_E);
  assert.equal(
    historyStore.getApplyHistorySummary(scopePreview).headOid,
    OID_E,
  );
  assert.equal(historyStore.getApplyHistorySummary(scopePreview).undoCount, 2);
  assert.equal(historyStore.getApplyHistorySummary(scopePreview).redoCount, 0);

  // New apply clears redo stack and caps at MAX_HISTORY_DEPTH_PER_SCOPE (10)
  historyStore.commitUndoTransition(
    scopePreview,
    historyStore.getApplyHistorySummary(scopePreview).nextUndo.id,
    OID_B,
  );
  assert.equal(historyStore.getApplyHistorySummary(scopePreview).redoCount, 1);
  for (let i = 0; i < 12; i++) {
    const before = String(i).padStart(40, "0");
    const after = String(i + 1).padStart(40, "0");
    historyStore.recordAppliedCommit(scopePreview, {
      beforeOid: before,
      afterOid: after,
      commitMessage: `commit #${i + 1}`,
      nowMs: 10_000 + i,
    });
  }
  const capped = historyStore.getApplyHistorySummary(scopePreview);
  assert.equal(capped.undoCount, historyStore.MAX_HISTORY_DEPTH_PER_SCOPE);
  assert.equal(capped.redoCount, 0, "new apply must clear redo stack");

  // clearHistoryScope removes deleted branch history
  historyStore.clearHistoryScope(scopePreview);
  assert.equal(historyStore.getApplyHistorySummary(scopePreview).undoCount, 0);
}

// ===========================================================================
// PART 3: Startup Update Lighting (Header Button + Collapsed Trigger)
// ===========================================================================
{
  const backing = new Map();
  globalThis.GM_getValue = (key, def) =>
    backing.has(key) ? backing.get(key) : def;
  globalThis.GM_setValue = (key, val) => {
    backing.set(key, val);
  };

  const {
    checkForScriptUpdate,
    getCachedLatestVersion,
    setCachedLatestVersion,
  } = await loadTsModule(
    "packages/userscript-hud/src/services/updateChecker.ts",
  );
  const { initHudUpdateBanner } = await loadTsModule(
    "packages/userscript-hud/src/ui/updateBanner.ts",
  );

  // 3a. Startup check bypasses 6h throttle & caches latest version
  const origFetch = globalThis.fetch;
  globalThis.GM_info = { script: { version: "3.1.1" } };
  backing.set("script_update_last_check", String(Date.now())); // recently checked!
  let fetchCalls = 0;
  globalThis.fetch = async () => {
    fetchCalls += 1;
    return new Response(
      "// ==UserScript==\n// @version 3.2.0\n// ==/UserScript==\n",
      { status: 200 },
    );
  };
  try {
    const throttled = await checkForScriptUpdate({ force: false });
    assert.equal(
      throttled,
      null,
      "non-startup non-forced check remains throttled",
    );
    assert.equal(fetchCalls, 0);

    const startupRes = await checkForScriptUpdate({
      force: false,
      startup: true,
    });
    assert.equal(fetchCalls, 1, "startup check bypasses 6h throttle");
    assert.equal(startupRes.hasUpdate, true);
    assert.equal(startupRes.latestVersion, "3.2.0");
    assert.equal(getCachedLatestVersion(), "3.2.0");
  } finally {
    globalThis.fetch = origFetch;
  }

  // 3b. Immediate cached hydration lights up BOTH updateCheckBtn and trigger synchronously on startup
  function makeMockEl(initialClass = "") {
    const attrs = new Map();
    const handlers = new Map();
    const children = [];
    return {
      style: {},
      className: initialClass,
      textContent: "",
      title: "",
      disabled: false,
      children,
      appendChild(child) {
        children.push(child);
        return child;
      },
      setAttribute(k, v) {
        attrs.set(k, String(v));
      },
      getAttribute(k) {
        return attrs.has(k) ? attrs.get(k) : null;
      },
      removeAttribute(k) {
        attrs.delete(k);
      },
      addEventListener(type, fn) {
        handlers.set(type, [...(handlers.get(type) || []), fn]);
      },
      fire(type, event = { stopPropagation() {} }) {
        for (const fn of handlers.get(type) || []) fn(event);
      },
    };
  }

  const flush = () => new Promise((r) => setImmediate(r));
  setCachedLatestVersion("3.2.0");

  const origDocument = globalThis.document;
  globalThis.document = {
    createElement() {
      return makeMockEl();
    },
  };

  try {
    const dom = {
      trigger: makeMockEl("hud-trigger"),
      updateCheckBtn: makeMockEl("hud-header-icon"),
      updateBanner: makeMockEl("hud-update-banner"),
      updateBannerText: makeMockEl(),
      updateBannerBtn: makeMockEl("hud-btn hud-btn-primary"),
    };

    let receivedStartupFlag = null;
    let resolveLiveCheck;
    initHudUpdateBanner(dom, {
      getRunningVersion: () => "3.1.1",
      getLastVersion: () => "3.1.1",
      setLastVersion: () => {},
      getCachedLatest: () => "3.2.0",
      setCachedLatest: () => {},
      check: (opts) => {
        receivedStartupFlag = opts;
        return new Promise((resolve) => {
          resolveLiveCheck = resolve;
        });
      },
    });

    // BEFORE the async live check even finishes, BOTH controls must already be lit!
    assert.match(
      dom.updateCheckBtn.className,
      /\bhas-update\b/,
      "header button lights up immediately from cache",
    );
    assert.match(
      dom.trigger.className,
      /\bhas-update\b/,
      "collapsed trigger lights up immediately from cache",
    );
    assert.equal(dom.trigger.getAttribute("data-update-version"), "3.2.0");
    assert.match(dom.trigger.title, /Update v3\.2\.0 available/);
    assert.equal(dom.updateBanner.style.display, "flex");
    assert.deepEqual(receivedStartupFlag, { force: false, startup: true });

    // Dismissing the banner hides only the banner, keeping BOTH update indicators lit
    const dismissBtn = dom.updateBanner.children[0];
    assert.ok(
      dismissBtn,
      "dismiss button should be mounted inside updateBanner",
    );
    dismissBtn.fire("click");
    assert.equal(
      dom.updateBanner.style.display,
      "none",
      "dismiss hides the banner",
    );
    assert.match(
      dom.updateCheckBtn.className,
      /\bhas-update\b/,
      "header button remains lit after banner dismiss",
    );
    assert.match(
      dom.trigger.className,
      /\bhas-update\b/,
      "collapsed trigger remains lit after banner dismiss",
    );

    // When live check resolves with up-to-date, both indicators clear
    resolveLiveCheck({
      currentVersion: "3.1.1",
      latestVersion: "3.1.1",
      hasUpdate: false,
    });
    await flush();
    assert.doesNotMatch(
      dom.updateCheckBtn.className,
      /\bhas-update\b/,
      "header button clears when up to date",
    );
    assert.doesNotMatch(
      dom.trigger.className,
      /\bhas-update\b/,
      "collapsed trigger clears when up to date",
    );
    assert.equal(dom.trigger.getAttribute("data-update-version"), null);
  } finally {
    globalThis.document = origDocument;
  }
}

console.log(
  "✅ apply-undo-redo-and-startup-update: hybrid Git history, scoped store, and startup update lighting passed.",
);

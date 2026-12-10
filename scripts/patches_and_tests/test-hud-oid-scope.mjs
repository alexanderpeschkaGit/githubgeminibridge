/**
 * Regression: persisted HUD patch OIDs must be scoped to the configured repo+branch.
 *
 * Bug history: `head_oid` was stored repo-agnostically. After switching the repo field
 * (e.g. `sikanda_projectinart_11` -> `sikanda_projectinart_11-on-main`) the HUD sent the
 * OID of the *other* repo as `expectedHeadOid`, so the worker correctly answered
 * GIT_CONFLICT even though nothing in the target branch had been touched by the user.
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

const OID_REPO_A = "639fb9e522800b24e9693bbc17558b7c4db2ec50";
const OID_REPO_B = "715102671660f74ad289e27a1e30a154490d902b";
const OID_TARGET = "3333333333333333333333333333333333333333";

const entry = path.join(
  ROOT,
  "packages/userscript-hud/src/services/patchOidState.ts",
);
const build = await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const moduleUrl = `data:text/javascript;base64,${Buffer.from(build.outputFiles[0].text).toString("base64")}`;
const {
  buildOidScope,
  resolvePatchOidState,
  buildWorkerPatchRequest,
  isPatchSnapshotReady,
  patchSnapshotRequiredMessage,
  resolveConflictOidReset,
} = await import(moduleUrl);

const configA = {
  repo: "alexanderpeschkaGit/sikanda_projectinart_11",
  branch: "main",
  targetBranch: "",
  includePaths: [],
  workerUrl: "",
  workerSecret: "",
  persistToGitHub: false,
  maxChunkChars: 85000,
  includeRecentCommits: false,
};
const configB = {
  ...configA,
  repo: "alexanderpeschkaGit/sikanda_projectinart_11-on-main",
};

assert.equal(
  buildOidScope(configA),
  "alexanderpeschkagit/sikanda_projectinart_11#main",
);
assert.notEqual(buildOidScope(configA), buildOidScope(configB));
assert.equal(
  buildOidScope({ repo: " A/B ", branch: "refs/heads/Main" }),
  "a/b#main",
);
// Bare repo scope normalization
assert.equal(
  buildOidScope({
    repo: "githubgeminibridge",
    owner: "alexanderpeschkaGit",
    branch: "main",
  }),
  "alexanderpeschkagit/githubgeminibridge#main",
  "bare repo combined with owner normalizes correctly in oid scope",
);
assert.equal(
  buildWorkerPatchRequest(
    {
      repo: "githubgeminibridge",
      owner: "alexanderpeschkaGit",
      branch: "main",
    },
    { headOid: OID_REPO_A, targetHeadOid: "", targetHeadBranch: "" },
    { patches: [] },
  ).repo,
  "alexanderpeschkaGit/githubgeminibridge",
  "buildWorkerPatchRequest formats bare repo with owner",
);

const stored = {
  headOidScope: buildOidScope(configA),
  headOid: OID_REPO_A,
  targetHeadOid: "",
  targetHeadBranch: "",
};

// 1. Same repo+branch: the stored snapshot OID is reused.
assert.deepEqual(resolvePatchOidState(configA, stored), {
  headOid: OID_REPO_A,
  targetHeadOid: "",
  targetHeadBranch: "",
});
assert.equal(
  buildWorkerPatchRequest(configA, resolvePatchOidState(configA, stored), {
    patches: [],
  }).expectedHeadOid,
  OID_REPO_A,
);

// 2. Repo switched: the foreign OID must never be sent as expectedHeadOid.
const restoredB = resolvePatchOidState(configB, stored);
assert.deepEqual(restoredB, {
  headOid: "",
  targetHeadOid: "",
  targetHeadBranch: "",
});
assert.equal(
  buildWorkerPatchRequest(configB, restoredB, { patches: [] }).expectedHeadOid,
  "",
);

// 3. Branch switched within the same repo: also invalid.
assert.deepEqual(
  resolvePatchOidState({ ...configA, branch: "preview" }, stored),
  { headOid: "", targetHeadOid: "", targetHeadBranch: "" },
);

// 4. Legacy entries without a scope marker (pre-2.0.3 storage) are discarded.
assert.deepEqual(
  resolvePatchOidState(configA, { ...stored, headOidScope: "" }),
  { headOid: "", targetHeadOid: "", targetHeadBranch: "" },
);

// 5. Malformed/stale OIDs are dropped even when the scope matches.
assert.deepEqual(
  resolvePatchOidState(configA, { ...stored, headOid: "not-an-oid" }),
  { headOid: "", targetHeadOid: "", targetHeadBranch: "" },
);

// 6. Target OIDs survive only for the configured distinct target branch of that scope.
const distinctTarget = { ...configA, targetBranch: "feature" };
const targetStored = {
  headOidScope: buildOidScope(distinctTarget),
  headOid: OID_REPO_A,
  targetHeadOid: OID_TARGET,
  targetHeadBranch: "feature",
};
assert.deepEqual(resolvePatchOidState(distinctTarget, targetStored), {
  headOid: OID_REPO_A,
  targetHeadOid: OID_TARGET,
  targetHeadBranch: "feature",
});
assert.deepEqual(
  resolvePatchOidState(
    { ...distinctTarget, targetBranch: "other" },
    targetStored,
  ),
  { headOid: OID_REPO_A, targetHeadOid: "", targetHeadBranch: "" },
);
assert.deepEqual(
  resolvePatchOidState({ ...distinctTarget, repo: "other/repo" }, targetStored),
  { headOid: "", targetHeadOid: "", targetHeadBranch: "" },
);

// 7. A patch is never committed without a validated snapshot OID (no V1 /push fallback).
assert.equal(isPatchSnapshotReady({ headOid: "" }), false);
assert.equal(isPatchSnapshotReady({ headOid: "not-an-oid" }), false);
assert.equal(isPatchSnapshotReady({ headOid: OID_REPO_A }), true);
const refusal = patchSnapshotRequiredMessage(configA, "feat: x");
assert.match(
  refusal,
  /No repo mix snapshot for alexanderpeschkaGit\/sikanda_projectinart_11@main/,
);
assert.match(refusal, /Load Repo Mix/);

// 8. A GIT_CONFLICT must invalidate the token that lost the check, so a stale OID
//    can never be replayed on the next retry (source conflict) and a target race
//    never throws away a still-valid mix snapshot.
assert.equal(
  resolveConflictOidReset({ status: "GIT_CONFLICT", newHeadOid: OID_REPO_B }),
  "source",
);
assert.equal(
  resolveConflictOidReset({
    status: "GIT_CONFLICT",
    newHeadOid: OID_TARGET,
    targetBranch: "bridge",
  }),
  "target",
);
assert.equal(
  resolveConflictOidReset({ status: "COMMITTED", newHeadOid: OID_TARGET }),
  "none",
);
assert.equal(
  resolveConflictOidReset({
    status: "NO_CHANGES_NEEDED",
    newHeadOid: OID_TARGET,
  }),
  "none",
);
assert.equal(resolveConflictOidReset({ status: "PREFLIGHT_FAILED" }), "none");
assert.equal(
  resolveConflictOidReset({ status: "ERROR", errorMessage: "boom" }),
  "none",
);

// 9. A missing snapshot is recovered by resolving the branch HEAD through the V1
//    /graphql proxy instead of dead-ending on "Load Repo Mix first". The resolved OID
//    is still a validated concurrency token, so the patch is never committed blindly.
const clientEntry = path.join(
  ROOT,
  "packages/userscript-hud/src/services/workerClient.ts",
);
const clientBuild = await esbuild.build({
  entryPoints: [clientEntry],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const clientModuleUrl = `data:text/javascript;base64,${Buffer.from(clientBuild.outputFiles[0].text).toString("base64")}`;
const { buildBranchHeadRequestBody, extractBranchHeadOid, parseRepoSlug } =
  await import(clientModuleUrl);

assert.deepEqual(
  parseRepoSlug("alexanderpeschkaGit/sikanda_projectinart_11-on-main"),
  {
    owner: "alexanderpeschkaGit",
    name: "sikanda_projectinart_11-on-main",
  },
);
assert.deepEqual(parseRepoSlug("https://github.com/a/b.git"), {
  owner: "a",
  name: "b",
});
assert.deepEqual(parseRepoSlug("git@github.com:a/b/"), {
  owner: "a",
  name: "b",
});
assert.throws(() => parseRepoSlug("not-a-repo"), /expected "owner\/name"/);

const headBody = buildBranchHeadRequestBody(
  "alexanderpeschkaGit/sikanda_projectinart_11-on-main",
  "preview",
);
assert.match(
  headBody.query,
  /ref\(qualifiedName: \$branch\) \{ target \{ oid \} \}/,
);
assert.deepEqual(headBody.variables, {
  owner: "alexanderpeschkaGit",
  repo: "sikanda_projectinart_11-on-main",
  branch: "refs/heads/preview",
});
assert.equal(
  buildBranchHeadRequestBody("a/b", "refs/heads/bridge").variables.branch,
  "refs/heads/bridge",
);
assert.throws(
  () => buildBranchHeadRequestBody("a/b", "   "),
  /without a branch name/,
);

assert.equal(
  extractBranchHeadOid({
    success: true,
    data: { repository: { ref: { target: { oid: OID_REPO_A } } } },
  }),
  OID_REPO_A,
);
assert.equal(
  extractBranchHeadOid({ success: true, data: { repository: { ref: null } } }),
  "",
);
assert.equal(extractBranchHeadOid({ success: true, data: null }), "");
assert.equal(extractBranchHeadOid(undefined), "");

// 10. requestBranchHead() talks to the existing authenticated V1 /graphql proxy and
//     refuses to invent an OID when the branch does not exist.
const { requestBranchHead } = await import(clientModuleUrl);
const cfg = {
  ...configA,
  workerUrl: "https://worker.test",
  workerSecret: "secret",
};

let capturedUrl = "";
let capturedBody = null;
const originalFetch = globalThis.fetch;

globalThis.fetch = async (url, options) => {
  capturedUrl = String(url);
  capturedBody = JSON.parse(options.body);
  return {
    ok: true,
    status: 200,
    text: async () =>
      JSON.stringify({
        success: true,
        data: { repository: { ref: { target: { oid: OID_REPO_B } } } },
      }),
  };
};
assert.equal(await requestBranchHead(cfg, configB.repo, "preview"), OID_REPO_B);
assert.equal(capturedUrl, "https://worker.test/graphql");
assert.deepEqual(capturedBody.variables, {
  owner: "alexanderpeschkaGit",
  repo: "sikanda_projectinart_11-on-main",
  branch: "refs/heads/preview",
});

globalThis.fetch = async () => ({
  ok: true,
  status: 200,
  text: async () =>
    JSON.stringify({ success: true, data: { repository: { ref: null } } }),
});
await assert.rejects(
  () => requestBranchHead(cfg, configB.repo, "does-not-exist"),
  /Branch "refs\/heads\/does-not-exist" was not found/,
);

globalThis.fetch = originalFetch;

// 11. ownerInput change resets OID/CI when repo is bare (resolved slug changes), but NOT for explicit owner/repo
{
  const bindingsEntry = path.join(
    ROOT,
    "packages/userscript-hud/src/ui/hudConfigBindings.ts",
  );
  const bindingsBuild = await esbuild.build({
    entryPoints: [bindingsEntry],
    bundle: true,
    write: false,
    format: "esm",
    platform: "node",
  });
  const bindingsUrl = `data:text/javascript;base64,${Buffer.from(bindingsBuild.outputFiles[0].text).toString("base64")}`;
  const { bindHudConfigInputs } = await import(bindingsUrl);

  const gmStore = new Map();
  const prevGmGet = globalThis.GM_getValue;
  const prevGmSet = globalThis.GM_setValue;
  const prevAlert = globalThis.alert;
  globalThis.GM_getValue = (k, fallback) =>
    gmStore.has(k) ? gmStore.get(k) : fallback;
  globalThis.GM_setValue = (k, v) => gmStore.set(k, v);
  globalThis.alert = (msg) => {
    throw new Error(`Unexpected alert in ownerInput test: ${msg}`);
  };

  const makeInput = (value = "", checked = false) => ({
    value,
    checked,
    disabled: false,
    title: "",
    onchange: null,
    addEventListener() {},
    getAttribute() {
      return null;
    },
  });

  try {
    const dom = {
      repoInput: makeInput("githubgeminibridge"),
      inputCombo: makeInput(),
      ownerInput: makeInput("alice"),
      branchInput: makeInput("main"),
      trigger: makeInput(),
      targetBranchInput: makeInput(""),
      includePathsInput: makeInput(""),
      includeFilesInput: makeInput(""),
      maxChunkCharsInput: makeInput("85000"),
      workerUrlInput: makeInput("https://worker.test"),
      secretInput: makeInput("secret"),
      recentCommitsCheck: makeInput("", false),
      onlyLastCommitsCheck: makeInput("", false),
      lastCommitsCountInput: makeInput("30"),
      includeDiffsCheck: makeInput("", true),
      includeRelatedFilesCheck: makeInput("", false),
      disableRepomixIgnoreCheck: makeInput("", false),
      disableRepomixIgnoreCfCheck: makeInput("", false),
    };
    const cfgForBindings = {
      ...configA,
      owner: "alice",
      repo: "githubgeminibridge",
      branch: "main",
      targetBranch: "",
      includePaths: [],
      includeFiles: [],
      onlyIncludePaths: true,
      onlyIncludeFiles: false,
      onlyLastCommits: false,
      lastCommitsCount: 30,
      includeDiffs: true,
      includeRelatedFiles: false,
      disableRepomixIgnore: false,
      disableRepomixIgnoreCf: false,
    };
    const hudState = {
      headOid: OID_REPO_A,
      targetHeadOid: OID_TARGET,
      targetHeadBranch: "feat",
    };
    const resetReasons = [];
    let repoConfigChangedCount = 0;

    bindHudConfigInputs({
      dom,
      config: cfgForBindings,
      state: hudState,
      resetPatchOidState: (reason) => {
        resetReasons.push(reason);
        hudState.headOid = "";
        hudState.targetHeadOid = "";
        hudState.targetHeadBranch = "";
      },
      clearTargetOidState: () => {},
      renderState: () => {},
      onRepoConfigChanged: () => {
        repoConfigChangedCount += 1;
      },
    });

    // Bare repo: changing owner changes resolved slug (alice/githubgeminibridge -> bob/githubgeminibridge) => must reset OID/CI
    dom.ownerInput.value = "bob";
    dom.ownerInput.onchange();
    assert.equal(cfgForBindings.owner, "bob");
    assert.equal(
      resetReasons.length,
      1,
      "ownerInput change on bare repo must call resetPatchOidState",
    );
    assert.match(resetReasons[0], /bob\/githubgeminibridge/);
    assert.equal(hudState.headOid, "");
    assert.equal(repoConfigChangedCount, 1);

    // Explicit owner/repo: changing default owner does NOT change resolved slug => must NOT reset OID/CI
    cfgForBindings.repo = "acme/explicit-app";
    dom.repoInput.value = "acme/explicit-app";
    hudState.headOid = OID_REPO_B;
    dom.ownerInput.value = "charlie";
    dom.ownerInput.onchange();
    assert.equal(cfgForBindings.owner, "charlie");
    assert.equal(
      resetReasons.length,
      1,
      "ownerInput change on explicit owner/repo must NOT reset OID/CI",
    );
    assert.equal(hudState.headOid, OID_REPO_B);
    assert.equal(repoConfigChangedCount, 2);
  } finally {
    globalThis.GM_getValue = prevGmGet;
    globalThis.GM_setValue = prevGmSet;
    globalThis.alert = prevAlert;
  }
}

console.log(
  "PASS: persisted patch OIDs are repo+branch scoped, ownerInput bare-repo changes reset OIDs, and foreign snapshots are never replayed",
);

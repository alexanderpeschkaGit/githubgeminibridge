import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { resolveEsbuild } from "./ts-loader.mjs";

const ROOT = path.resolve(
  path.dirname(fileURLToPath(import.meta.url)),
  "../..",
);
const esbuild = resolveEsbuild(ROOT);
const OID_SOURCE = "1111111111111111111111111111111111111111";
const OID_SOURCE_NEXT = "2222222222222222222222222222222222222222";
const OID_TARGET = "3333333333333333333333333333333333333333";
const OID_TARGET_NEXT = "4444444444444444444444444444444444444444";
const OID_TARGET_LATER = "5555555555555555555555555555555555555555";

const branches = new Map();
const calls = [];
globalThis.__patchMocks = {
  branches,
  calls,
  parseRepoOwner(value) {
    const [owner, repo] = value.split("/");
    return { owner, repo };
  },
  async getBranchHeadOid(_owner, _repo, branch) {
    const key = branch.replace(/^refs\/heads\//, "");
    if (globalThis.__patchMocks.lookupFailure && key === "feature") {
      throw new Error("GitHub GraphQL unavailable");
    }
    const entry = branches.get(key);
    if (!entry) {
      throw new globalThis.__patchMocks.BranchNotFoundError(
        "test",
        "repo",
        key,
      );
    }
    return {
      headOid: entry.headOid,
      resolvedBranch: key,
      repositoryId: "repo-id",
    };
  },
  async createBranchRef(_owner, _repo, branch, oid) {
    calls.push({ kind: "create", branch, oid });
    if (globalThis.__patchMocks.createRace) {
      branches.set(branch, {
        headOid: OID_TARGET,
        files: { "src/file.txt": "target\ncreated concurrently\n" },
      });
      delete globalThis.__patchMocks.createRace;
      throw new Error("Reference already exists");
    }
    if (branches.has(branch)) throw new Error("Reference already exists");
    const source = branches.get("main");
    branches.set(branch, { headOid: oid, files: { ...source.files } });
    return { refName: `refs/heads/${branch}`, oid };
  },
  async fetchMultipleFilesViaGraphQL(_owner, _repo, revision, paths) {
    calls.push({ kind: "fetch", revision });
    const entry = [...branches.values()].find(
      (candidate) => candidate.headOid === revision,
    );
    assert.ok(entry, `file read uses resolved commit OID ${revision}`);
    const result = Object.fromEntries(
      paths.map((file) => [file, entry.files[file] ?? null]),
    );
    if (globalThis.__patchMocks.afterFetch)
      globalThis.__patchMocks.afterFetch(revision);
    return result;
  },
  async createCommitOnBranch(
    _owner,
    _repo,
    branch,
    expectedOid,
    _message,
    additions,
    deletions,
  ) {
    calls.push({ kind: "commit", branch, expectedOid });
    if (globalThis.__patchMocks.commitError) {
      const errToThrow = globalThis.__patchMocks.commitError;
      delete globalThis.__patchMocks.commitError;
      throw errToThrow;
    }
    const entry = branches.get(branch);
    if (entry.headOid !== expectedOid)
      throw new Error("expectedHeadOid conflict");
    for (const addition of additions) {
      entry.files[addition.path] = Buffer.from(
        addition.contents,
        "base64",
      ).toString("utf8");
    }
    for (const deletion of deletions) delete entry.files[deletion.path];
    entry.headOid = branch === "main" ? OID_SOURCE_NEXT : OID_TARGET_NEXT;
    return {
      oid: entry.headOid,
      url: "https://github.com/test/repo/commit/next",
    };
  },
};

const patcherEntry = path.join(
  ROOT,
  "packages/edge-worker/src/modules/patcher.ts",
);
const patcherBuild = await esbuild.build({
  entryPoints: [patcherEntry],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
  plugins: [
    {
      name: "mock-github-and-linter",
      setup(build) {
        build.onResolve({ filter: /\.\.\/utils\/github$/ }, () => ({
          path: "github-mocks",
          namespace: "test-mock",
        }));
        build.onLoad(
          { filter: /^github-mocks$/, namespace: "test-mock" },
          () => ({
            contents: `
          export class BranchNotFoundError extends Error {}
          globalThis.__patchMocks.BranchNotFoundError = BranchNotFoundError;
          export const parseRepoOwner = (...args) => globalThis.__patchMocks.parseRepoOwner(...args);
          export const getBranchHeadOid = (...args) => globalThis.__patchMocks.getBranchHeadOid(...args);
          export const createBranchRef = (...args) => globalThis.__patchMocks.createBranchRef(...args);
          export const fetchMultipleFilesViaGraphQL = (...args) => globalThis.__patchMocks.fetchMultipleFilesViaGraphQL(...args);
          export const createCommitOnBranch = (...args) => globalThis.__patchMocks.createCommitOnBranch(...args);
        `,
            loader: "js",
          }),
        );
        build.onResolve({ filter: /(^|\/)linter$/ }, () => ({
          path: "linter-mock",
          namespace: "test-mock",
        }));
        build.onLoad(
          { filter: /^linter-mock$/, namespace: "test-mock" },
          () => ({
            contents:
              "export async function runPreflightLinter() { return []; }",
            loader: "js",
          }),
        );
      },
    },
  ],
});
const patcherUrl = `data:text/javascript;base64,${Buffer.from(patcherBuild.outputFiles[0].text).toString("base64")}`;
const { handlePatchRequest, handleCommitRequest } = await import(patcherUrl);

const helperEntry = path.join(
  ROOT,
  "packages/userscript-hud/src/services/patchOidState.ts",
);
const helperBuild = await esbuild.build({
  entryPoints: [helperEntry],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const helperUrl = `data:text/javascript;base64,${Buffer.from(helperBuild.outputFiles[0].text).toString("base64")}`;
const {
  advancePatchOidState,
  buildWorkerPatchRequest,
  resolveConflictOidReset,
} = await import(helperUrl);

const payload = {
  commitMessage: "preserve target content",
  patches: [
    {
      path: "src/file.txt",
      action: "modify",
      blocks: [{ search: "target", replace: "patched target" }],
    },
  ],
};
const sourceEntry = {
  headOid: OID_SOURCE,
  files: { "src/file.txt": "source-only\n" },
};
const targetEntry = {
  headOid: OID_TARGET,
  files: { "src/file.txt": "target\nkeep me\n" },
};
const sourceConfig = {
  repo: "test/repo",
  branch: "main",
  targetBranch: "feature",
  includePaths: [],
  workerUrl: "",
  workerSecret: "",
  persistToGitHub: false,
  maxChunkChars: 85000,
  includeRecentCommits: false,
};

function reset(entries) {
  branches.clear();
  calls.length = 0;
  for (const [branch, entry] of Object.entries(entries)) {
    branches.set(branch, { headOid: entry.headOid, files: { ...entry.files } });
  }
  delete globalThis.__patchMocks.afterFetch;
  delete globalThis.__patchMocks.lookupFailure;
}

function request(overrides = {}) {
  return {
    repo: "test/repo",
    branch: "main",
    expectedHeadOid: OID_SOURCE,
    targetBranch: "feature",
    payload,
    ...overrides,
  };
}

{
  reset({ main: sourceEntry });
  globalThis.__patchMocks.createRace = true;
  const result = await handlePatchRequest(request(), "token", async () => []);
  assert.equal(result.status, "COMMITTED");
  assert.equal(result.createdBranch, false);
  assert.equal(
    calls.find((call) => call.kind === "fetch").revision,
    OID_TARGET,
  );
  assert.equal(
    calls.find((call) => call.kind === "commit").expectedOid,
    OID_TARGET,
  );
  assert.equal(
    branches.get("feature").files["src/file.txt"],
    "patched target\ncreated concurrently\n",
  );
  console.log(
    "PASS: concurrent target creation is re-resolved and applied against the winner branch",
  );
}

{
  reset({ main: sourceEntry, feature: targetEntry });
  const result = await handlePatchRequest(request(), "token", async () => []);
  assert.equal(result.status, "COMMITTED");
  assert.equal(
    calls.find((call) => call.kind === "fetch").revision,
    OID_TARGET,
  );
  assert.equal(
    calls.find((call) => call.kind === "commit").expectedOid,
    OID_TARGET,
  );
  assert.equal(
    branches.get("feature").files["src/file.txt"],
    "patched target\nkeep me\n",
  );
  assert.equal(branches.get("main").files["src/file.txt"], "source-only\n");
  console.log(
    "PASS: existing target content is patched and committed against its own HEAD",
  );
}

{
  reset({ main: sourceEntry, feature: targetEntry });
  const result = await handlePatchRequest(
    request({ expectedTargetHeadOid: OID_TARGET_NEXT }),
    "token",
    async () => [],
  );
  assert.equal(result.status, "GIT_CONFLICT");
  assert.equal(
    calls.some((call) => call.kind === "fetch" || call.kind === "commit"),
    false,
  );
  console.log(
    "PASS: stale queued target OID conflicts before reading or committing",
  );
}

{
  reset({ main: sourceEntry });
  globalThis.__patchMocks.lookupFailure = true;
  const lookupResult = await handlePatchRequest(
    request(),
    "token",
    async () => [],
  );
  assert.equal(lookupResult.status, "ERROR");
  assert.equal(
    calls.some((call) => call.kind === "create"),
    false,
  );
  const invalidOidResult = await handlePatchRequest(
    request({ expectedTargetHeadOid: "not-an-oid" }),
    "token",
    async () => [],
  );
  assert.equal(invalidOidResult.status, "ERROR");
  assert.equal(
    calls.some((call) => call.kind === "create"),
    false,
  );
  console.log(
    "PASS: target lookup failures and malformed OIDs are not treated as missing branches",
  );
}

{
  const creationSource = {
    headOid: OID_SOURCE,
    files: { "src/file.txt": "target\nsource base\n" },
  };
  reset({ main: creationSource });
  const result = await handlePatchRequest(request(), "token", async () => []);
  assert.equal(result.status, "COMMITTED");
  assert.deepEqual(
    calls.find((call) => call.kind === "create"),
    {
      kind: "create",
      branch: "feature",
      oid: OID_SOURCE,
    },
  );
  assert.equal(
    calls.find((call) => call.kind === "commit").expectedOid,
    OID_SOURCE,
  );
  assert.equal(result.createdBranch, true);
  assert.equal(
    branches.get("feature").files["src/file.txt"],
    "patched target\nsource base\n",
  );
  console.log(
    "PASS: missing target is created from the source's validated expected OID",
  );
}

{
  reset({
    main: { headOid: OID_SOURCE_NEXT, files: { ...sourceEntry.files } },
  });
  const result = await handlePatchRequest(request(), "token", async () => []);
  assert.equal(result.status, "GIT_CONFLICT");
  assert.equal(
    calls.some((call) => call.kind === "create"),
    false,
  );
  console.log(
    "PASS: stale source snapshot cannot create or patch a target branch",
  );
}

{
  reset({
    main: sourceEntry,
    feature: {
      headOid: OID_TARGET,
      files: { "src/file.txt": "target\nkeep me\n" },
    },
  });
  const noOpPayload = {
    commitMessage: "idempotent",
    patches: [
      {
        path: "src/file.txt",
        action: "modify",
        blocks: [{ search: "target", replace: "target" }],
      },
    ],
  };
  const result = await handlePatchRequest(
    request({ payload: noOpPayload }),
    "token",
    async () => [],
  );
  assert.equal(result.status, "NO_CHANGES_NEEDED");
  assert.equal(result.newHeadOid, OID_TARGET);
  assert.equal(result.targetBranch, "feature");
  assert.equal(
    calls.some((call) => call.kind === "commit"),
    false,
  );
  console.log(
    "PASS: no-op response carries the effective target OID without committing",
  );
}

{
  reset({ main: sourceEntry, feature: targetEntry });
  globalThis.__patchMocks.afterFetch = (revision) => {
    if (revision === OID_TARGET)
      branches.get("feature").headOid = OID_TARGET_LATER;
  };
  const result = await handlePatchRequest(request(), "token", async () => []);
  assert.equal(result.status, "GIT_CONFLICT");
  assert.equal(result.newHeadOid, OID_TARGET_LATER);
  assert.equal(
    branches.get("feature").files["src/file.txt"],
    "target\nkeep me\n",
  );
  console.log(
    "PASS: target race after read is rejected by the atomic commit OID gate",
  );
}

{
  const creationSource = {
    headOid: OID_SOURCE,
    files: { "src/file.txt": "target\nsource base\n" },
  };
  reset({ main: creationSource });
  const result = await handlePatchRequest(
    request({ dryRun: true }),
    "token",
    async () => [],
  );
  assert.equal(result.status, "VALIDATED");
  assert.equal(result.createdBranch, false);
  assert.equal(result.newHeadOid, OID_SOURCE);
  assert.equal(result.targetBranch, "feature");
  assert.equal(
    calls.some((call) => call.kind === "create" || call.kind === "commit"),
    false,
    "dry run never creates refs or commits",
  );
  console.log(
    "PASS: dryRun skips branch ref creation and commit, returning VALIDATED",
  );
}

{
  reset({ main: sourceEntry, feature: targetEntry });
  const failingResult = await handlePatchRequest(
    request({ dryRun: true }),
    "token",
    async () => [
      { file: "src/file.txt", stage: "CUSTOM_RULE", message: "Forbidden rule" },
    ],
  );
  assert.equal(failingResult.status, "PREFLIGHT_FAILED");
  assert.equal(failingResult.errors.length, 1);
  assert.equal(
    calls.some((call) => call.kind === "commit"),
    false,
  );
  console.log("PASS: dryRun reports preflight failures without committing");
}

{
  const state = {
    headOid: OID_SOURCE,
    targetHeadOid: OID_TARGET,
    targetHeadBranch: "feature",
  };
  const first = buildWorkerPatchRequest(sourceConfig, state, payload);
  assert.equal(first.expectedHeadOid, OID_SOURCE);
  assert.equal(first.expectedTargetHeadOid, OID_TARGET);
  Object.assign(
    state,
    advancePatchOidState(sourceConfig, {
      status: "COMMITTED",
      targetBranch: "feature",
      newHeadOid: OID_TARGET_NEXT,
    }),
  );
  const second = buildWorkerPatchRequest(sourceConfig, state, payload);
  assert.equal(second.expectedHeadOid, OID_SOURCE);
  assert.equal(second.expectedTargetHeadOid, OID_TARGET_NEXT);

  Object.assign(
    state,
    advancePatchOidState(sourceConfig, {
      status: "NO_CHANGES_NEEDED",
      targetBranch: "feature",
      newHeadOid: OID_TARGET_LATER,
    }),
  );
  assert.equal(state.targetHeadOid, OID_TARGET_LATER);
  assert.equal(state.headOid, OID_SOURCE);

  const beforeFailure = { ...state };
  Object.assign(
    state,
    advancePatchOidState(sourceConfig, {
      status: "NO_CHANGES_NEEDED",
      newHeadOid: OID_TARGET,
    }),
  );
  assert.deepEqual(state, beforeFailure);
  Object.assign(
    state,
    advancePatchOidState(sourceConfig, {
      status: "GIT_CONFLICT",
      targetBranch: "feature",
      newHeadOid: OID_TARGET,
    }),
  );
  assert.deepEqual(state, beforeFailure);
  Object.assign(
    state,
    advancePatchOidState(sourceConfig, {
      status: "PREFLIGHT_FAILED",
      targetBranch: "feature",
      newHeadOid: OID_TARGET,
    }),
  );
  assert.deepEqual(state, beforeFailure);

  Object.assign(
    state,
    advancePatchOidState(sourceConfig, {
      status: "COMMITTED",
      targetBranch: "main",
      newHeadOid: OID_SOURCE_NEXT,
    }),
  );
  assert.equal(state.headOid, OID_SOURCE_NEXT);
  assert.equal(state.targetHeadOid, OID_TARGET_LATER);
  console.log(
    "PASS: FIFO target OIDs advance independently; no-op/failure and source-branch handling stay consistent",
  );
}

{
  // Deleted target branch with expectedTargetHeadOid sets targetBranch on GIT_CONFLICT (normal & dryRun)
  reset({ main: sourceEntry });
  const deletedNormal = await handlePatchRequest(
    request({ expectedTargetHeadOid: OID_TARGET }),
    "token",
    async () => [],
  );
  assert.equal(deletedNormal.status, "GIT_CONFLICT");
  assert.equal(deletedNormal.errorCode, "GIT_CONFLICT");
  assert.equal(deletedNormal.targetBranch, "feature");
  assert.equal(resolveConflictOidReset(deletedNormal, sourceConfig), "target");

  const deletedDryRun = await handlePatchRequest(
    request({ expectedTargetHeadOid: OID_TARGET, dryRun: true }),
    "token",
    async () => [],
  );
  assert.equal(deletedDryRun.status, "GIT_CONFLICT");
  assert.equal(deletedDryRun.targetBranch, "feature");

  // Same-branch conflict vs distinct-target conflict in resolveConflictOidReset
  const sameBranchConfig = { ...sourceConfig, targetBranch: "" };
  assert.equal(
    resolveConflictOidReset(
      {
        status: "GIT_CONFLICT",
        newHeadOid: OID_SOURCE_NEXT,
        targetBranch: "main",
      },
      sameBranchConfig,
    ),
    "source",
  );
  console.log(
    "PASS: deleted target branch with expectedTargetHeadOid and same-branch conflicts reset the exact OID scope",
  );
}

{
  // Normalized GitHub GraphQL error statuses (non-fast-forward race, branch protection, auth forbidden)
  reset({ main: sourceEntry, feature: targetEntry });
  globalThis.__patchMocks.commitError = new Error(
    `GitHub GraphQL error: Expected branch to point to "${OID_TARGET}" but it points to "${OID_TARGET_LATER}"`,
  );
  const raceRes = await handlePatchRequest(request(), "token", async () => []);
  assert.equal(raceRes.status, "GIT_CONFLICT");
  assert.equal(raceRes.errorCode, "GIT_CONFLICT");
  assert.equal(raceRes.newHeadOid, OID_TARGET_LATER);
  assert.equal(raceRes.targetBranch, "feature");

  reset({ main: sourceEntry, feature: targetEntry });
  globalThis.__patchMocks.commitError = new Error(
    "GitHub GraphQL error: GH006: Protected branch update failed — Changes must be made through a pull request.",
  );
  const protectedRes = await handlePatchRequest(
    request(),
    "token",
    async () => [],
  );
  assert.equal(protectedRes.status, "ERROR");
  assert.equal(protectedRes.errorCode, "BRANCH_PROTECTED");
  assert.equal(protectedRes.retryable, false);
  assert.match(protectedRes.errorMessage, /Actionable Fix:.*Target Branch/);

  reset({ main: sourceEntry, feature: targetEntry });
  globalThis.__patchMocks.commitError = new Error(
    "GitHub GraphQL HTTP error 403 (Forbidden): Write access to HEAD ref not granted",
  );
  const authRes = await handlePatchRequest(request(), "token", async () => []);
  assert.equal(authRes.status, "ERROR");
  assert.equal(authRes.errorCode, "AUTH_FORBIDDEN");
  assert.equal(authRes.retryable, false);
  assert.match(authRes.errorMessage, /Contents: Read and write/);

  reset({
    main: {
      headOid: OID_SOURCE,
      files: { ".github/workflows/release.yml": "name: Release\n" },
    },
    feature: {
      headOid: OID_TARGET,
      files: { ".github/workflows/release.yml": "name: Release\n" },
    },
  });
  globalThis.__patchMocks.commitError = new Error(
    "GitHub GraphQL error: Resource not accessible by personal access token",
  );
  const workflowPathAuthRes = await handlePatchRequest(
    request({
      payload: {
        commitMessage: "ci: update release workflow",
        patches: [
          {
            path: ".github/workflows/release.yml",
            action: "modify",
            blocks: [
              { search: "name: Release", replace: "name: Release Pipeline" },
            ],
          },
        ],
      },
    }),
    "token",
    async () => [],
  );
  assert.equal(workflowPathAuthRes.status, "ERROR");
  assert.equal(workflowPathAuthRes.errorCode, "AUTH_FORBIDDEN");
  assert.equal(workflowPathAuthRes.retryable, false);
  assert.match(workflowPathAuthRes.errorMessage, /Workflows: Read and write/);
  assert.match(workflowPathAuthRes.errorMessage, /"workflow" scope/);

  reset({ main: sourceEntry, feature: targetEntry });
  globalThis.__patchMocks.commitError = new Error(
    "GitHub GraphQL error: refusing to allow a Personal Access Token to create or update workflow `.github/workflows/release.yml` without `workflow` scope",
  );
  const workflowMsgAuthRes = await handlePatchRequest(
    request(),
    "token",
    async () => [],
  );
  assert.equal(workflowMsgAuthRes.status, "ERROR");
  assert.equal(workflowMsgAuthRes.errorCode, "AUTH_FORBIDDEN");
  assert.match(workflowMsgAuthRes.errorMessage, /Workflows: Read and write/);
  console.log(
    "PASS: GitHub GraphQL errors normalize into GIT_CONFLICT, BRANCH_PROTECTED, and AUTH_FORBIDDEN (including workflow PAT hints)",
  );
}

{
  // Diverged target branch annotates SEARCH_REPLACE errors with source/target OIDs
  reset({
    main: {
      headOid: OID_SOURCE,
      files: { "src/file.txt": "target\nfresh main\n" },
    },
    feature: {
      headOid: OID_TARGET,
      files: { "src/file.txt": "diverged old content\n" },
    },
  });
  const divergedRes = await handlePatchRequest(
    request(),
    "token",
    async () => [],
  );
  assert.equal(divergedRes.status, "PREFLIGHT_FAILED");
  assert.match(
    divergedRes.errors[0].message,
    /may be stale relative to "main"/,
  );
  console.log(
    "PASS: diverged target branch annotates SEARCH_REPLACE errors with staleness diagnostics",
  );
}

{
  // Unified V1 handleCommitRequest uses 1-subrequest GraphQL batch read, chains edits, and normalizes conflicts
  reset({
    main: { headOid: OID_SOURCE, files: { "src/file.txt": "line1\nline2\n" } },
  });
  const v1Res = await handleCommitRequest(
    {
      repo: "test/repo",
      branch: "main",
      targetBranch: "feature",
      expectedHeadOid: OID_SOURCE,
      commitMessage: "feat(v1): unified commit pipeline",
      changes: [
        { path: "./src/file.txt", search: "line1", replace: "line1_updated" },
        {
          path: "src/file.txt",
          search: "line1_updated",
          replace: "line1_chained",
        },
      ],
    },
    "token",
  );
  assert.equal(v1Res.httpStatus, 200);
  assert.equal(v1Res.body.success, true);
  assert.equal(v1Res.body.status, "COMMITTED");
  assert.equal(v1Res.body.createdBranch, true);
  assert.equal(
    branches.get("feature").files["src/file.txt"],
    "line1_chained\nline2\n",
  );
  assert.equal(
    calls.filter((c) => c.kind === "fetch").length,
    1,
    "V1 batch-fetches in 1 GraphQL call",
  );

  const v1Conflict = await handleCommitRequest(
    {
      repo: "test/repo",
      branch: "main",
      expectedHeadOid: OID_SOURCE_NEXT,
      commitMessage: "feat(v1): stale head check",
      changes: [{ path: "src/file.txt", search: "line1", replace: "line1_x" }],
    },
    "token",
  );
  assert.equal(v1Conflict.httpStatus, 409);
  assert.equal(v1Conflict.body.success, false);
  assert.equal(v1Conflict.body.status, "GIT_CONFLICT");
  assert.equal(v1Conflict.body.errorCode, "GIT_CONFLICT");
  assert.ok(
    typeof v1Conflict.body.error === "string" &&
      v1Conflict.body.error.length > 0,
  );
  console.log(
    "PASS: unified V1 handleCommitRequest batch-reads at target OID and chains multi-entry file edits",
  );
}

{
  // Same-branch dryRun on a moved source HEAD discards stale prefetch and validates against live HEAD blobs
  reset({
    main: {
      headOid: OID_SOURCE_NEXT,
      files: { "src/file.txt": "target\nlive main content\n" },
    },
  });
  // Make fetch tolerate stale OID_SOURCE prefetch returning stale content while live OID_SOURCE_NEXT returns real content
  const origFetch = globalThis.__patchMocks.fetchMultipleFilesViaGraphQL;
  globalThis.__patchMocks.fetchMultipleFilesViaGraphQL = async (
    _owner,
    _repo,
    revision,
    paths,
  ) => {
    calls.push({ kind: "fetch", revision });
    if (revision === OID_SOURCE) {
      return Object.fromEntries(
        paths.map((file) => [file, "stale-content-must-not-be-used\n"]),
      );
    }
    const entry = [...branches.values()].find(
      (candidate) => candidate.headOid === revision,
    );
    assert.ok(entry, `live fetch uses resolved commit OID ${revision}`);
    return Object.fromEntries(
      paths.map((file) => [file, entry.files[file] ?? null]),
    );
  };
  try {
    const dryRes = await handlePatchRequest(
      request({
        targetBranch: undefined,
        expectedHeadOid: OID_SOURCE,
        dryRun: true,
      }),
      "token",
      async () => [],
    );
    assert.equal(dryRes.status, "VALIDATED");
    assert.equal(dryRes.headMoved, true);
    assert.equal(dryRes.previousHeadOid, OID_SOURCE);
    assert.equal(dryRes.newHeadOid, OID_SOURCE_NEXT);
    assert.equal(dryRes.resolvedSourceHeadOid, OID_SOURCE_NEXT);
    assert.equal(dryRes.evaluatedHeadOid, OID_SOURCE_NEXT);
    assert.equal(
      calls.some((c) => c.kind === "fetch" && c.revision === OID_SOURCE_NEXT),
      true,
    );
    assert.equal(
      calls.some((c) => c.kind === "commit"),
      false,
    );

    // Same stale OID on a real commit (dryRun: false) MUST still reject with GIT_CONFLICT
    const realRes = await handlePatchRequest(
      request({
        targetBranch: undefined,
        expectedHeadOid: OID_SOURCE,
        dryRun: false,
      }),
      "token",
      async () => [],
    );
    assert.equal(realRes.status, "GIT_CONFLICT");
    assert.equal(realRes.newHeadOid, OID_SOURCE_NEXT);
    assert.match(realRes.errorMessage, /Branch moved since your last snapshot/);
  } finally {
    globalThis.__patchMocks.fetchMultipleFilesViaGraphQL = origFetch;
  }

  // Dry-run on moved source HEAD that fails preflight surfaces headMoved + live evaluatedHeadOid
  reset({
    main: {
      headOid: OID_SOURCE_NEXT,
      files: { "src/file.txt": "completely different content\n" },
    },
  });
  const failDry = await handlePatchRequest(
    request({
      targetBranch: undefined,
      expectedHeadOid: OID_SOURCE,
      dryRun: true,
    }),
    "token",
    async () => [],
  );
  assert.equal(failDry.status, "PREFLIGHT_FAILED");
  assert.equal(failDry.headMoved, true);
  assert.equal(failDry.previousHeadOid, OID_SOURCE);
  assert.equal(failDry.evaluatedHeadOid, OID_SOURCE_NEXT);
  assert.equal(failDry.resolvedSourceHeadOid, OID_SOURCE_NEXT);

  // Dry-run against a missing distinct target branch flags targetBranchPendingCreate so HUD syncs source OID only
  reset({
    main: {
      headOid: OID_SOURCE_NEXT,
      files: { "src/file.txt": "target\nfrom live main\n" },
    },
  });
  const missingTargetDry = await handlePatchRequest(
    request({ expectedHeadOid: OID_SOURCE, dryRun: true }),
    "token",
    async () => [],
  );
  assert.equal(missingTargetDry.status, "VALIDATED");
  assert.equal(missingTargetDry.headMoved, true);
  assert.equal(missingTargetDry.targetBranchPendingCreate, true);
  assert.equal(missingTargetDry.resolvedSourceHeadOid, OID_SOURCE_NEXT);
  assert.deepEqual(
    advancePatchOidState(sourceConfig, missingTargetDry),
    { headOid: OID_SOURCE_NEXT },
    "pending-create target dryRun advances source headOid without inventing a targetHeadOid",
  );

  // Dry-run against an existing distinct target branch where ONLY source moved reports headMovedBranch='main'
  reset({
    main: {
      headOid: OID_SOURCE_NEXT,
      files: { "src/file.txt": "target\nfrom main\n" },
    },
    feature: {
      headOid: OID_TARGET,
      files: { "src/file.txt": "target\nfrom feature\n" },
    },
  });
  const sourceOnlyMovedDry = await handlePatchRequest(
    request({
      expectedHeadOid: OID_SOURCE,
      expectedTargetHeadOid: OID_TARGET,
      dryRun: true,
    }),
    "token",
    async () => [],
  );
  assert.equal(sourceOnlyMovedDry.status, "VALIDATED");
  assert.equal(sourceOnlyMovedDry.headMoved, true);
  assert.equal(sourceOnlyMovedDry.headMovedBranch, "main");
  assert.equal(sourceOnlyMovedDry.previousHeadOid, OID_SOURCE);
  assert.equal(sourceOnlyMovedDry.resolvedSourceHeadOid, OID_SOURCE_NEXT);
  assert.equal(sourceOnlyMovedDry.evaluatedBranch, "feature");
  assert.equal(sourceOnlyMovedDry.evaluatedHeadOid, OID_TARGET);

  // Dry-run where BOTH source and distinct target moved attributes previousHeadOid to target ('feature')
  reset({
    main: {
      headOid: OID_SOURCE_NEXT,
      files: { "src/file.txt": "target\nfrom main\n" },
    },
    feature: {
      headOid: OID_TARGET_NEXT,
      files: { "src/file.txt": "target\nfrom newer feature\n" },
    },
  });
  const bothMovedDry = await handlePatchRequest(
    request({
      expectedHeadOid: OID_SOURCE,
      expectedTargetHeadOid: OID_TARGET,
      dryRun: true,
    }),
    "token",
    async () => [],
  );
  assert.equal(bothMovedDry.status, "VALIDATED");
  assert.equal(bothMovedDry.headMoved, true);
  assert.equal(bothMovedDry.headMovedBranch, "feature");
  assert.equal(bothMovedDry.previousHeadOid, OID_TARGET);
  assert.equal(bothMovedDry.evaluatedHeadOid, OID_TARGET_NEXT);
  assert.equal(bothMovedDry.resolvedSourceHeadOid, OID_SOURCE_NEXT);

  // Dry-run against an existing distinct target branch advances both source and target OIDs
  assert.deepEqual(
    advancePatchOidState(sourceConfig, {
      status: "VALIDATED",
      newHeadOid: OID_TARGET_NEXT,
      targetBranch: "feature",
      resolvedSourceHeadOid: OID_SOURCE_NEXT,
    }),
    {
      headOid: OID_SOURCE_NEXT,
      targetHeadOid: OID_TARGET_NEXT,
      targetHeadBranch: "feature",
    },
  );
  console.log(
    "PASS: dryRun evaluates against live HEAD when branch moved, syncs OID safely, and real commits stay strictly gated",
  );
}

#!/usr/bin/env node
/**
 * Regression Suite: Track 1 — Edge Worker POST /api/merge (Squash & Merge + Forbidden-File Preflight)
 * & Shadow-DOM HUD Inline Merge Button.
 */
import assert from "node:assert/strict";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

function makeJsonResponse(status, body) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? "OK" : status === 204 ? "No Content" : "Error",
    async json() {
      return JSON.parse(text);
    },
    async text() {
      return text;
    },
  };
}

const MERGE_SHA = "9988776655443322110099887766554433221100";
const INITIAL_SHA = "1111111111111111111111111111111111111111";

// ============================================================================
// PART 1: Edge Worker merger.ts + POST /api/merge route
// ============================================================================
const mergerUrl = await bundleModule(
  "packages/edge-worker/src/modules/merger.ts",
);
const {
  handleMergeRequest,
  findForbiddenMergeFiles,
  FORBIDDEN_MERGE_PATTERNS,
} = await import(mergerUrl);

const mergerTitleUrl = await bundleModule(
  "packages/edge-worker/src/modules/mergerTitle.ts",
);
const { resolveMergeCommitTitle } = await import(mergerTitleUrl);

const mergeReleaseCli = await import(
  pathToFileURL(path.join(ROOT, "scripts/merge-release.mjs")).href
);

const workerEntryUrl = await bundleModule("packages/edge-worker/src/index.ts");
const { default: workerEntry } = await import(workerEntryUrl);

// 1.1: Forbidden-file matcher covers all 7 patterns and renames, allows package-nested package.json & src files
{
  assert.equal(FORBIDDEN_MERGE_PATTERNS.length, 7);
  const blocked = findForbiddenMergeFiles([
    { filename: "server.mjs" },
    { filename: "sub/server.mjs" },
    { filename: "package.json" },
    { filename: "packages/edge-worker/dist/worker.mjs" },
    { filename: "dist/bundle.js" },
    { filename: "gemini-bridge.user.js" },
    { filename: "public/assets/aistudio/logo.png" },
    { filename: "scripts/dev-server-ui.mjs" },
    { filename: "scripts/hud-preview-entry.mjs" },
    { filename: "src/renamed.ts", previous_filename: "./server.mjs" },
    // Allowed files:
    { filename: "packages/edge-worker/package.json" },
    { filename: "packages/edge-worker/src/modules/merger.ts" },
    { filename: "shared/types.ts" },
  ]);
  assert.deepEqual(blocked, [
    "server.mjs",
    "sub/server.mjs",
    "package.json",
    "packages/edge-worker/dist/worker.mjs",
    "dist/bundle.js",
    "gemini-bridge.user.js",
    "public/assets/aistudio/logo.png",
    "scripts/dev-server-ui.mjs",
    "scripts/hud-preview-entry.mjs",
  ]);
  console.log(
    "PASS: forbidden-file preflight matcher catches all 7 forbidden patterns (including renames) and permits valid paths",
  );
}

const originalFetch = globalThis.fetch;

try {
  // 1.2: Input validation rejects missing fields, invalid repo, and identical branches before any fetch
  {
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount += 1;
      throw new Error("fetch should not be called on invalid input");
    };

    const sameBranch = await handleMergeRequest(
      {
        repo: "owner/repo",
        baseBranch: "main",
        targetBranch: "refs/heads/main",
      },
      "gh-token",
    );
    assert.equal(sameBranch.status, "ERROR");
    assert.match(sameBranch.errorMessage, /must be different/);

    const missingTarget = await handleMergeRequest(
      { repo: "owner/repo", baseBranch: "main", targetBranch: "   " },
      "gh-token",
    );
    assert.equal(missingTarget.status, "ERROR");

    const badRepo = await handleMergeRequest(
      { repo: "invalid-slug", baseBranch: "main", targetBranch: "feat/a" },
      "gh-token",
    );
    assert.equal(badRepo.status, "ERROR");

    const traversalBranch = await handleMergeRequest(
      { repo: "owner/repo", baseBranch: "main", targetBranch: "feat/../evil" },
      "gh-token",
    );
    assert.equal(traversalBranch.status, "ERROR");

    const badBump = await handleMergeRequest(
      {
        repo: "owner/repo",
        baseBranch: "main",
        targetBranch: "feat/a",
        bump: "ultra",
      },
      "gh-token",
    );
    assert.equal(badBump.status, "ERROR");
    assert.match(badBump.errorMessage, /Invalid "bump"/);
    assert.equal(
      fetchCount,
      0,
      "invalid merge requests must not make outbound GitHub calls",
    );

    // 1.2b: Bump tagging propagates [minor]/[major]/[no-bump] into PR squash commit_title & direct squash commit message
    let prCreateTitle = "";
    let prMergeCommitTitle = "";
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const m = (init?.method || "GET").toUpperCase();
      if (u.includes("/compare/")) {
        return makeJsonResponse(200, {
          status: "ahead",
          behind_by: 0,
          ahead_by: 1,
          base_commit: { sha: INITIAL_SHA },
          commits: [{ sha: MERGE_SHA, commit: { tree: { sha: INITIAL_SHA } } }],
          files: [{ filename: "shared/version.ts" }],
        });
      }
      if (m === "GET" && u.includes("/pulls?")) {
        return makeJsonResponse(200, []);
      }
      if (m === "POST" && u.endsWith("/pulls")) {
        prCreateTitle = JSON.parse(String(init.body)).title;
        return makeJsonResponse(201, {
          number: 77,
          html_url: "https://github.com/owner/repo/pull/77",
        });
      }
      if (m === "PUT" && u.endsWith("/pulls/77/merge")) {
        prMergeCommitTitle = JSON.parse(String(init.body)).commit_title || "";
        return makeJsonResponse(200, { sha: MERGE_SHA });
      }
      if (m === "DELETE" && u.includes("/git/refs/heads/")) {
        return makeJsonResponse(204, "");
      }
      throw new Error(`Unexpected fetch ${m} ${u}`);
    };
    const minorMerge = await handleMergeRequest(
      {
        repo: "owner/repo",
        baseBranch: "main",
        targetBranch: "feat/minor-bump",
        bump: "minor",
      },
      "gh-token",
    );
    assert.equal(minorMerge.status, "MERGED");
    assert.match(prCreateTitle, /\[minor\]$/);
    assert.equal(
      prMergeCommitTitle,
      prCreateTitle,
      "PR squash commit_title must carry [minor]",
    );

    // Direct squash fallback embeds [no-bump] in commit message when PR permissions return 403
    let directCommitMsg = "";
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const m = (init?.method || "GET").toUpperCase();
      if (u.includes("/compare/")) {
        return makeJsonResponse(200, {
          status: "ahead",
          behind_by: 0,
          ahead_by: 1,
          base_commit: { sha: INITIAL_SHA },
          commits: [{ sha: MERGE_SHA, commit: { tree: { sha: INITIAL_SHA } } }],
          files: [{ filename: "README.md" }],
        });
      }
      if (m === "GET" && u.includes("/pulls?")) {
        return makeJsonResponse(403, {
          message: "Resource not accessible by personal access token",
        });
      }
      if (m === "GET" && u.includes("/git/ref/heads/main")) {
        return makeJsonResponse(200, { object: { sha: INITIAL_SHA } });
      }
      if (m === "POST" && u.endsWith("/git/commits")) {
        directCommitMsg = JSON.parse(String(init.body)).message;
        return makeJsonResponse(201, { sha: MERGE_SHA });
      }
      if (m === "PATCH" && u.includes("/git/refs/heads/main")) {
        return makeJsonResponse(200, { object: { sha: MERGE_SHA } });
      }
      if (m === "DELETE" && u.includes("/git/refs/heads/")) {
        return makeJsonResponse(204, "");
      }
      throw new Error(`Unexpected direct squash fetch ${m} ${u}`);
    };
    const noBumpDirect = await handleMergeRequest(
      {
        repo: "owner/repo",
        baseBranch: "main",
        targetBranch: "docs/typo",
        bump: "none",
      },
      "gh-token",
    );
    assert.equal(noBumpDirect.status, "MERGED");
    assert.equal(noBumpDirect.mergeMethod, "direct_squash");
    assert.match(directCommitMsg, /^Merge docs\/typo into main \[no-bump\]/);

    // 1.2c: Conflicting bump-tag override in mergerTitle.ts & scripts/merge-release.mjs CLI parity
    assert.deepEqual(
      resolveMergeCommitTitle("main", "feat/x", "feat: x [major]", "patch"),
      {
        effectiveTitle: "feat: x [patch]",
        commitTitle: "feat: x [patch]",
        bumpTag: "[patch]",
      },
    );
    assert.equal(
      resolveMergeCommitTitle(
        "main",
        "feat/x",
        "feat: x [no-bump] [bump:minor]",
        "patch",
      ).effectiveTitle,
      "feat: x [patch]",
    );
    assert.equal(
      resolveMergeCommitTitle("main", "feat/x", "[bump:major] feat: x", "none")
        .effectiveTitle,
      "feat: x [no-bump]",
    );
    assert.equal(
      resolveMergeCommitTitle("main", "feat/x", "[major]", "patch")
        .effectiveTitle,
      "Merge feat/x into main [patch]",
    );
    assert.equal(
      resolveMergeCommitTitle("main", "feat/x", "feat: x [major]", "auto")
        .effectiveTitle,
      "feat: x [major]",
    );

    // CLI parity: applyBumpTag, FORBIDDEN (all 7 patterns), and --flag value / --flag=value parsing
    assert.equal(
      mergeReleaseCli.applyBumpTag("feat: x [major]", "patch"),
      "feat: x [patch]",
    );
    assert.equal(
      mergeReleaseCli.applyBumpTag("feat: x [no-bump] [bump:minor]", "patch"),
      "feat: x [patch]",
    );
    assert.equal(
      mergeReleaseCli.applyBumpTag(
        "[major]",
        "patch",
        "Merge feat/x into main",
      ),
      "Merge feat/x into main [patch]",
    );
    assert.equal(
      mergeReleaseCli.applyBumpTag("feat: x [major]", "auto"),
      "feat: x [major]",
    );
    assert.equal(
      mergeReleaseCli.FORBIDDEN.length,
      FORBIDDEN_MERGE_PATTERNS.length,
    );
    for (const sample of [
      "server.mjs",
      "package.json",
      "dist/bundle.js",
      "gemini-bridge.user.js",
      "public/assets/aistudio/logo.png",
      "scripts/dev-server-ui.mjs",
      "scripts/hud-preview-entry.mjs",
    ]) {
      assert.equal(
        mergeReleaseCli.FORBIDDEN.some((re) => re.test(sample)),
        true,
        `CLI FORBIDDEN must block ${sample}`,
      );
    }
    const parsedEq = mergeReleaseCli.parseCliArgs([
      "--bump=patch",
      "--base=release",
      "--title=feat: x [major]",
      "feat/parity",
      "--dry-run",
    ]);
    assert.equal(parsedEq.branch, "feat/parity");
    assert.equal(parsedEq.opt("--bump", ""), "patch");
    assert.equal(parsedEq.opt("--base", "main"), "release");
    assert.equal(parsedEq.opt("--title", ""), "feat: x [major]");
    assert.equal(parsedEq.flag("--dry-run"), true);

    const parsedSpace = mergeReleaseCli.parseCliArgs([
      "feat/parity-2",
      "--bump",
      "minor",
      "--base",
      "main",
      "--title",
      "feat: y",
    ]);
    assert.equal(parsedSpace.branch, "feat/parity-2");
    assert.equal(parsedSpace.opt("--bump", ""), "minor");
    assert.equal(parsedSpace.opt("--base", "dev"), "main");
    assert.equal(parsedSpace.opt("--title", ""), "feat: y");

    const parsedEmptyBump = mergeReleaseCli.parseCliArgs([
      "feat/parity-3",
      "--bump",
    ]);
    assert.equal(parsedEmptyBump.hasOpt("--bump"), true);
    assert.equal(parsedEmptyBump.opt("--bump", ""), "");
    console.log(
      "PASS: handleMergeRequest, mergerTitle, and merge-release CLI enforce bump-tag override and CLI parity",
    );
    console.log(
      "PASS: input validation rejects identical branches, missing fields, and unsafe branch names",
    );
  }

  // 1.3: Empty diff returns NO_CHANGES_NEEDED without touching PRs
  {
    const requests = [];
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), method: init?.method || "GET" });
      return makeJsonResponse(200, { status: "identical", files: [] });
    };

    const res = await handleMergeRequest(
      { repo: "acme/bridge", baseBranch: "main", targetBranch: "feat/empty" },
      "gh-token",
    );
    assert.equal(res.status, "NO_CHANGES_NEEDED");
    assert.equal(res.changedFileCount, 0);
    assert.equal(requests.length, 1);
    assert.match(requests[0].url, /\/compare\/main\.\.\.feat\/empty/);
    console.log(
      "PASS: 0-file compare returns NO_CHANGES_NEEDED without creating PRs",
    );
  }

  // 1.4: Forbidden files block with PREFLIGHT_FAILED without touching PRs
  {
    const requests = [];
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), method: init?.method || "GET" });
      return makeJsonResponse(200, {
        files: [
          { filename: "shared/types.ts" },
          { filename: "server.mjs" },
          { filename: "packages/userscript-hud/dist/gemini-bridge.user.js" },
        ],
      });
    };

    const res = await handleMergeRequest(
      { repo: "acme/bridge", baseBranch: "main", targetBranch: "feat/dirty" },
      "gh-token",
    );
    assert.equal(res.status, "PREFLIGHT_FAILED");
    assert.deepEqual(res.forbiddenFiles, [
      "server.mjs",
      "packages/userscript-hud/dist/gemini-bridge.user.js",
    ]);
    assert.equal(res.changedFileCount, 3);
    assert.equal(
      requests.length,
      1,
      "forbidden files must abort after compare without PR calls",
    );
    console.log(
      "PASS: forbidden-file preflight returns PREFLIGHT_FAILED with forbiddenFiles[] and zero PR calls",
    );
  }

  // 1.5: dryRun returns VALIDATED with changedFileCount and zero PR calls
  {
    const requests = [];
    globalThis.fetch = async (url, init) => {
      requests.push({ url: String(url), method: init?.method || "GET" });
      return makeJsonResponse(200, {
        files: [
          { filename: "shared/types.ts" },
          { filename: "packages/edge-worker/src/modules/merger.ts" },
        ],
      });
    };

    const res = await handleMergeRequest(
      {
        repo: "acme/bridge",
        baseBranch: "main",
        targetBranch: "feat/clean",
        dryRun: true,
      },
      "gh-token",
    );
    assert.equal(res.status, "VALIDATED");
    assert.equal(res.changedFileCount, 2);
    assert.equal(requests.length, 1);
    console.log(
      "PASS: dryRun validates clean branch diff and returns VALIDATED without PR calls",
    );
  }

  // 1.6: Happy-path Squash & Merge (create PR -> squash merge -> delete branch)
  {
    const requests = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method || "GET";
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ url: u, method, body });

      if (method === "GET" && u.includes("/compare/")) {
        return makeJsonResponse(200, {
          files: [
            { filename: "shared/types.ts" },
            { filename: "packages/edge-worker/src/index.ts" },
          ],
        });
      }
      if (method === "GET" && u.includes("/pulls?state=open")) {
        return makeJsonResponse(200, []);
      }
      if (method === "POST" && u.endsWith("/pulls")) {
        return makeJsonResponse(201, {
          number: 42,
          html_url: "https://github.com/acme/bridge/pull/42",
        });
      }
      if (method === "PUT" && u.endsWith("/pulls/42/merge")) {
        return makeJsonResponse(200, { sha: MERGE_SHA, merged: true });
      }
      if (method === "DELETE" && u.endsWith("/git/refs/heads/feat/track-1")) {
        return makeJsonResponse(204, "");
      }
      throw new Error(`Unexpected request: ${method} ${u}`);
    };

    const res = await handleMergeRequest(
      {
        repo: "acme/bridge",
        baseBranch: "main",
        targetBranch: "feat/track-1",
        title: "feat: track 1",
      },
      "gh-token",
    );
    assert.equal(res.status, "MERGED");
    assert.equal(res.mergeCommitOid, MERGE_SHA);
    assert.equal(res.pullRequestNumber, 42);
    assert.equal(res.pullRequestUrl, "https://github.com/acme/bridge/pull/42");
    assert.equal(res.changedFileCount, 2);
    assert.equal(res.branchDeleted, true);
    assert.equal(requests.length, 5);
    assert.equal(requests[3].body.merge_method, "squash");
    assert.equal(requests[3].body.commit_title, "feat: track 1");
    console.log(
      "PASS: happy-path Squash & Merge creates PR, squashes, and deletes feature branch",
    );
  }

  // 1.7: Reuses existing open PR and gracefully ignores 422/404 on branch delete; deleteBranch: false skips delete
  {
    const requests = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method || "GET";
      requests.push({ url: u, method });

      if (method === "GET" && u.includes("/compare/")) {
        return makeJsonResponse(200, {
          files: [{ filename: "shared/types.ts" }],
        });
      }
      if (method === "GET" && u.includes("/pulls?state=open")) {
        return makeJsonResponse(200, [
          { number: 77, html_url: "https://github.com/acme/bridge/pull/77" },
        ]);
      }
      if (method === "PUT" && u.endsWith("/pulls/77/merge")) {
        return makeJsonResponse(200, { sha: MERGE_SHA, merged: true });
      }
      if (
        method === "DELETE" &&
        u.endsWith("/git/refs/heads/feat/existing-pr")
      ) {
        return makeJsonResponse(422, { message: "Reference does not exist" });
      }
      throw new Error(`Unexpected request: ${method} ${u}`);
    };

    const res = await handleMergeRequest(
      {
        repo: "acme/bridge",
        baseBranch: "main",
        targetBranch: "feat/existing-pr",
      },
      "gh-token",
    );
    assert.equal(res.status, "MERGED");
    assert.equal(res.pullRequestNumber, 77);
    assert.equal(res.branchDeleted, true);
    assert.equal(
      requests.some((r) => r.method === "POST" && r.url.endsWith("/pulls")),
      false,
    );

    requests.length = 0;
    const keepBranch = await handleMergeRequest(
      {
        repo: "acme/bridge",
        baseBranch: "main",
        targetBranch: "feat/existing-pr",
        deleteBranch: false,
      },
      "gh-token",
    );
    assert.equal(keepBranch.status, "MERGED");
    assert.equal(keepBranch.branchDeleted, false);
    assert.equal(
      requests.some((r) => r.method === "DELETE"),
      false,
    );
    console.log(
      "PASS: reuses existing open PR, ignores 422 on already-deleted ref, and honors deleteBranch: false",
    );
  }

  // 1.8: 405 and 409 genuine conflicts (mergeable: false / dirty) fail fast as GIT_CONFLICT without sleeping or deleting branch
  {
    for (const conflictStatus of [405, 409]) {
      const requests = [];
      const sleeps = [];
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const method = init?.method || "GET";
        requests.push({ url: u, method });

        if (method === "GET" && u.includes("/compare/")) {
          return makeJsonResponse(200, {
            files: [{ filename: "shared/types.ts" }],
          });
        }
        if (method === "GET" && u.includes("/pulls?state=open")) {
          return makeJsonResponse(200, [
            { number: 91, html_url: "https://github.com/acme/bridge/pull/91" },
          ]);
        }
        if (method === "PUT" && u.endsWith("/pulls/91/merge")) {
          return makeJsonResponse(conflictStatus, {
            message: "Pull Request is not mergeable",
          });
        }
        if (method === "GET" && u.endsWith("/pulls/91")) {
          return makeJsonResponse(200, {
            mergeable: false,
            mergeable_state: "dirty",
          });
        }
        throw new Error(`Unexpected request: ${method} ${u}`);
      };

      const res = await handleMergeRequest(
        {
          repo: "acme/bridge",
          baseBranch: "main",
          targetBranch: "feat/conflict",
        },
        "gh-token",
        {
          retryDelaysMs: [10, 20],
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      );
      assert.equal(res.status, "GIT_CONFLICT");
      assert.equal(res.pullRequestNumber, 91);
      assert.equal(
        res.pullRequestUrl,
        "https://github.com/acme/bridge/pull/91",
      );
      assert.equal(res.retryable, false);
      assert.equal(res.mergeableState, "dirty");
      assert.match(res.errorMessage, /PR #91/);
      assert.equal(
        sleeps.length,
        0,
        "genuine conflict must fail fast without sleeping",
      );
      assert.equal(
        requests.some((r) => r.method === "DELETE"),
        false,
      );
    }
    console.log(
      "PASS: 405 and 409 genuine merge conflicts fail fast as GIT_CONFLICT without deleting feature branch",
    );
  }

  // 1.8a: PR mergeability auto-wait recovers on unknown->clean, returns MERGE_PENDING on timeout/blocked, and recovers on 409 race
  {
    // (a) unknown -> clean auto-retry succeeds seamlessly
    {
      let mergeAttempts = 0;
      let prPolls = 0;
      const sleeps = [];
      const requests = [];
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const method = init?.method || "GET";
        requests.push({ url: u, method });
        if (method === "GET" && u.includes("/compare/")) {
          return makeJsonResponse(200, {
            files: [{ filename: "shared/types.ts" }],
          });
        }
        if (method === "GET" && u.includes("/pulls?state=open")) {
          return makeJsonResponse(200, [
            { number: 92, html_url: "https://github.com/acme/bridge/pull/92" },
          ]);
        }
        if (method === "PUT" && u.endsWith("/pulls/92/merge")) {
          mergeAttempts += 1;
          if (mergeAttempts === 1) {
            return makeJsonResponse(405, {
              message: "Pull Request is not mergeable",
            });
          }
          return makeJsonResponse(200, { sha: MERGE_SHA, merged: true });
        }
        if (method === "GET" && u.endsWith("/pulls/92")) {
          prPolls += 1;
          return prPolls === 1
            ? makeJsonResponse(200, {
                mergeable: null,
                mergeable_state: "unknown",
              })
            : makeJsonResponse(200, {
                mergeable: true,
                mergeable_state: "clean",
              });
        }
        if (
          method === "DELETE" &&
          u.includes("/git/refs/heads/feat/pending-ok")
        ) {
          return makeJsonResponse(204, null);
        }
        throw new Error(`Unexpected request in 1.8a(a): ${method} ${u}`);
      };

      const res = await handleMergeRequest(
        {
          repo: "acme/bridge",
          baseBranch: "main",
          targetBranch: "feat/pending-ok",
        },
        "gh-token",
        {
          retryDelaysMs: [15, 25],
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      );
      assert.equal(res.status, "MERGED");
      assert.equal(res.mergeCommitOid, MERGE_SHA);
      assert.equal(res.waitAttempts, 1);
      assert.deepEqual(sleeps, [15]);
      assert.equal(mergeAttempts, 2);
      assert.equal(res.branchDeleted, true);
    }

    // (b) still unknown after bounded retry budget -> MERGE_PENDING without deleting branch
    {
      const sleeps = [];
      const requests = [];
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const method = init?.method || "GET";
        requests.push({ url: u, method });
        if (method === "GET" && u.includes("/compare/")) {
          return makeJsonResponse(200, {
            files: [{ filename: "shared/types.ts" }],
          });
        }
        if (method === "GET" && u.includes("/pulls?state=open")) {
          return makeJsonResponse(200, [
            { number: 93, html_url: "https://github.com/acme/bridge/pull/93" },
          ]);
        }
        if (method === "PUT" && u.endsWith("/pulls/93/merge")) {
          return makeJsonResponse(405, {
            message: "Pull Request is not mergeable",
          });
        }
        if (method === "GET" && u.endsWith("/pulls/93")) {
          return makeJsonResponse(200, {
            mergeable: null,
            mergeable_state: "unknown",
          });
        }
        throw new Error(`Unexpected request in 1.8a(b): ${method} ${u}`);
      };

      const res = await handleMergeRequest(
        {
          repo: "acme/bridge",
          baseBranch: "main",
          targetBranch: "feat/still-computing",
        },
        "gh-token",
        {
          retryDelaysMs: [10, 20],
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      );
      assert.equal(res.status, "MERGE_PENDING");
      assert.equal(res.retryable, true);
      assert.equal(res.mergeableState, "unknown");
      assert.equal(res.waitAttempts, 2);
      assert.equal(res.pullRequestNumber, 93);
      assert.equal(
        res.pullRequestUrl,
        "https://github.com/acme/bridge/pull/93",
      );
      assert.match(res.errorMessage, /still processing PR #93/i);
      assert.deepEqual(sleeps, [10, 20]);
      assert.equal(
        requests.some((r) => r.method === "DELETE"),
        false,
      );
    }

    // (c) mergeable_state === 'blocked' returns MERGE_PENDING immediately with 0 sleeps
    {
      const sleeps = [];
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const method = init?.method || "GET";
        if (method === "GET" && u.includes("/compare/")) {
          return makeJsonResponse(200, {
            files: [{ filename: "shared/types.ts" }],
          });
        }
        if (method === "GET" && u.includes("/pulls?state=open")) {
          return makeJsonResponse(200, [
            { number: 94, html_url: "https://github.com/acme/bridge/pull/94" },
          ]);
        }
        if (method === "PUT" && u.endsWith("/pulls/94/merge")) {
          return makeJsonResponse(405, {
            message: 'Required status check "build" is pending',
          });
        }
        if (method === "GET" && u.endsWith("/pulls/94")) {
          return makeJsonResponse(200, {
            mergeable: true,
            mergeable_state: "blocked",
          });
        }
        throw new Error(`Unexpected request in 1.8a(c): ${method} ${u}`);
      };

      const res = await handleMergeRequest(
        {
          repo: "acme/bridge",
          baseBranch: "main",
          targetBranch: "feat/checks-pending",
        },
        "gh-token",
        {
          retryDelaysMs: [10, 20],
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      );
      assert.equal(res.status, "MERGE_PENDING");
      assert.equal(res.mergeableState, "blocked");
      assert.equal(res.retryable, true);
      assert.equal(
        sleeps.length,
        0,
        "blocked PR must surface MERGE_PENDING without spinning",
      );
      assert.match(
        res.errorMessage,
        /required GitHub checks|branch protection/i,
      );
    }

    // (d) 409 "Head branch was modified" recovers when PR is already clean
    {
      let mergeAttempts = 0;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const method = init?.method || "GET";
        if (method === "GET" && u.includes("/compare/")) {
          return makeJsonResponse(200, {
            files: [{ filename: "shared/types.ts" }],
          });
        }
        if (method === "GET" && u.includes("/pulls?state=open")) {
          return makeJsonResponse(200, [
            { number: 95, html_url: "https://github.com/acme/bridge/pull/95" },
          ]);
        }
        if (method === "PUT" && u.endsWith("/pulls/95/merge")) {
          mergeAttempts += 1;
          return mergeAttempts === 1
            ? makeJsonResponse(409, {
                message:
                  "Head branch was modified. Review and try the merge again.",
              })
            : makeJsonResponse(200, { sha: MERGE_SHA, merged: true });
        }
        if (method === "GET" && u.endsWith("/pulls/95")) {
          return makeJsonResponse(200, {
            mergeable: true,
            mergeable_state: "clean",
          });
        }
        if (method === "DELETE") {
          return makeJsonResponse(204, null);
        }
        throw new Error(`Unexpected request in 1.8a(d): ${method} ${u}`);
      };

      const res = await handleMergeRequest(
        {
          repo: "acme/bridge",
          baseBranch: "main",
          targetBranch: "feat/race-409",
        },
        "gh-token",
        { retryDelaysMs: [10], sleep: async () => {} },
      );
      assert.equal(res.status, "MERGED");
      assert.equal(mergeAttempts, 2);
    }
    console.log(
      "PASS: mergerPrReady auto-waits on unknown->clean, reports MERGE_PENDING on timeout/blocked, and recovers from 409 race",
    );
  }

  // 1.8b: Direct-squash fallback fast-forward 403 rate-limit / workflow-scope must not report branch protection
  {
    const setupDirectSquashPatch403 = (patchBody) => {
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const m = (init?.method || "GET").toUpperCase();
        if (u.includes("/compare/")) {
          return makeJsonResponse(200, {
            status: "ahead",
            behind_by: 0,
            ahead_by: 1,
            base_commit: { sha: INITIAL_SHA },
            commits: [
              { sha: MERGE_SHA, commit: { tree: { sha: INITIAL_SHA } } },
            ],
            files: [{ filename: "shared/types.ts" }],
          });
        }
        if (m === "GET" && u.includes("/pulls?")) {
          return makeJsonResponse(403, {
            message: "Resource not accessible by personal access token",
          });
        }
        if (m === "GET" && u.includes("/git/ref/heads/main")) {
          return makeJsonResponse(200, { object: { sha: INITIAL_SHA } });
        }
        if (m === "POST" && u.endsWith("/git/commits")) {
          return makeJsonResponse(201, { sha: MERGE_SHA });
        }
        if (m === "PATCH" && u.includes("/git/refs/heads/main")) {
          return makeJsonResponse(403, patchBody);
        }
        throw new Error(`Unexpected direct squash 403 test fetch ${m} ${u}`);
      };
    };

    setupDirectSquashPatch403({ message: "API rate limit exceeded for user" });
    const rateRes = await handleMergeRequest(
      {
        repo: "acme/bridge",
        baseBranch: "main",
        targetBranch: "feat/rate-limit",
      },
      "gh-token",
    );
    assert.equal(rateRes.status, "ERROR");
    assert.match(rateRes.errorMessage, /rate limit/i);
    assert.doesNotMatch(rateRes.errorMessage, /branch protection/i);

    setupDirectSquashPatch403({
      message:
        "refusing to allow a Personal Access Token to create or update workflow `.github/workflows/release-and-deploy.yml` without `workflow` scope",
    });
    const workflowRes = await handleMergeRequest(
      {
        repo: "acme/bridge",
        baseBranch: "main",
        targetBranch: "feat/workflow-scope",
      },
      "gh-token",
    );
    assert.equal(workflowRes.status, "ERROR");
    assert.match(workflowRes.errorMessage, /Workflows: Read and write/i);
    assert.doesNotMatch(workflowRes.errorMessage, /branch protection/i);

    setupDirectSquashPatch403({
      message: "Resource not accessible by integration",
    });
    const integrationRes = await handleMergeRequest(
      {
        repo: "acme/bridge",
        baseBranch: "main",
        targetBranch: "feat/integration-403",
      },
      "gh-token",
    );
    assert.equal(integrationRes.status, "ERROR");
    assert.doesNotMatch(integrationRes.errorMessage, /branch protection/i);

    setupDirectSquashPatch403({
      message: "Protected branch update failed for refs/heads/main",
    });
    const protectedRes = await handleMergeRequest(
      {
        repo: "acme/bridge",
        baseBranch: "main",
        targetBranch: "feat/protected",
      },
      "gh-token",
    );
    assert.equal(protectedRes.status, "ERROR");
    assert.match(protectedRes.errorMessage, /branch protection/i);
    console.log(
      "PASS: direct-squash fallback 403 separates rate-limit & workflow-scope from branch protection",
    );
  }

  // 1.9: POST /api/merge route enforces verifyAuth and maps HTTP status codes
  {
    const env = {
      WORKER_SECRET: "top-secret",
      BRIDGE_SECRET: "",
      GITHUB_PAT: "gh-pat",
      GITHUB_TOKEN: "",
    };
    const unauthReq = new Request("https://worker.test/api/merge", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        repo: "acme/bridge",
        baseBranch: "main",
        targetBranch: "feat/a",
      }),
    });
    const unauthRes = await workerEntry.fetch(unauthReq, env);
    assert.equal(unauthRes.status, 401, "POST /api/merge must require auth");

    globalThis.fetch = async () =>
      makeJsonResponse(200, { files: [{ filename: "shared/types.ts" }] });
    const dryReq = new Request("https://worker.test/api/merge", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer top-secret",
      },
      body: JSON.stringify({
        repo: "acme/bridge",
        baseBranch: "main",
        targetBranch: "feat/a",
        dryRun: true,
      }),
    });
    const dryRes = await workerEntry.fetch(dryReq, env);
    assert.equal(dryRes.status, 200);
    const dryBody = await dryRes.json();
    assert.equal(dryBody.status, "VALIDATED");

    const badReq = new Request("https://worker.test/api/merge", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-bridge-secret": "top-secret",
      },
      body: JSON.stringify({
        repo: "acme/bridge",
        baseBranch: "main",
        targetBranch: "main",
      }),
    });
    const badRes = await workerEntry.fetch(badReq, env);
    assert.equal(badRes.status, 400);
    const badBody = await badRes.json();
    assert.equal(badBody.status, "ERROR");
    console.log(
      "PASS: POST /api/merge is gated by verifyAuth and routes cleanly",
    );
  }

  // ============================================================================
  // PART 2: Shadow-DOM HUD Merge Client & Inline Merge Button State Transitions
  // ============================================================================
  class FakeElement {
    constructor(tag = "div") {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.style = {};
      this.className = "";
      this._text = "";
      this.id = "";
      this.title = "";
      this.type = "";
      this.value = "";
      this.checked = false;
      this.disabled = false;
      this.attributes = new Map();
      this.listeners = new Map();
      this.shadowRoot = null;
      this.onclick = null;
      this.onchange = null;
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
    dispatchEvent(e) {
      for (const f of this.listeners.get(e.type) || []) f(e);
    }
    attachShadow() {
      this.shadowRoot = new FakeElement("shadow-root");
      this.shadowRoot.parentNode = this;
      return this.shadowRoot;
    }
  }

  globalThis.document = {
    body: new FakeElement("body"),
    documentElement: new FakeElement("html"),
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
  const gmStore = new Map();
  globalThis.GM_getValue = (key, def) =>
    gmStore.has(key) ? gmStore.get(key) : def;
  globalThis.GM_setValue = (key, val) => gmStore.set(key, val);

  const workerClientUrl = await bundleModule(
    "packages/userscript-hud/src/services/workerClient.ts",
  );
  const { requestBranchMerge } = await import(workerClientUrl);

  const hudTreeUrl = await bundleModule(
    "packages/userscript-hud/src/ui/hudDomTree.ts",
  );
  const { buildHudDomTree } = await import(hudTreeUrl);

  const hudRenderUrl = await bundleModule(
    "packages/userscript-hud/src/ui/hudRender.ts",
  );
  const { renderHudState } = await import(hudRenderUrl);

  const hudMixActionUrl = await bundleModule(
    "packages/userscript-hud/src/ui/hudMixAction.ts",
  );
  const { bindMixAction, isMergeButtonEnabled } = await import(hudMixActionUrl);

  // 2.1: requestBranchMerge sends POST /api/merge with formatted repo slug
  {
    let capturedUrl = "";
    let capturedBody = null;
    globalThis.fetch = async (url, init) => {
      capturedUrl = String(url);
      capturedBody = JSON.parse(String(init.body));
      return makeJsonResponse(200, {
        status: "VALIDATED",
        changedFileCount: 1,
      });
    };

    const res = await requestBranchMerge(
      {
        workerUrl: "https://worker.test",
        workerSecret: "secret",
        owner: "acme",
        repo: "bridge",
        branch: "main",
        targetBranch: "feat/x",
      },
      { dryRun: true },
    );
    assert.equal(res.status, "VALIDATED");
    assert.equal(capturedUrl, "https://worker.test/api/merge");
    assert.deepEqual(capturedBody, {
      repo: "acme/bridge",
      baseBranch: "main",
      targetBranch: "feat/x",
      dryRun: true,
    });
    console.log(
      "PASS: workerClient.requestBranchMerge posts formatted payload to /api/merge",
    );
  }

  // 2.2: Inline Merge button disable/enable state transitions (empty, equal, MIXING, PATCHING, live input)
  {
    assert.equal(
      isMergeButtonEnabled({ branch: "main", targetBranch: "" }, "IDLE"),
      false,
    );
    assert.equal(
      isMergeButtonEnabled({ branch: "main", targetBranch: "main" }, "IDLE"),
      false,
    );
    assert.equal(
      isMergeButtonEnabled(
        { branch: "main", targetBranch: "refs/heads/main" },
        "IDLE",
      ),
      false,
    );
    assert.equal(
      isMergeButtonEnabled(
        { branch: "main", targetBranch: "feat/track-1" },
        "MIXING",
      ),
      false,
    );
    assert.equal(
      isMergeButtonEnabled(
        { branch: "main", targetBranch: "feat/track-1" },
        "PATCHING",
      ),
      false,
    );
    assert.equal(
      isMergeButtonEnabled(
        { branch: "main", targetBranch: "feat/track-1" },
        "IDLE",
      ),
      true,
    );

    const config = {
      workerUrl: "https://worker.test",
      workerSecret: "secret",
      owner: "acme",
      repo: "acme/bridge",
      branch: "main",
      targetBranch: "",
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
    const state = {
      headOid: INITIAL_SHA,
      targetHeadOid: "2222222222222222222222222222222222222222",
      targetHeadBranch: "feat/track-1",
      lastMixStats: null,
      status: "IDLE",
      statusMessage: "Ready",
      retryCount: 0,
      lastErrors: [],
      lastFileContexts: [],
      harvestedPatches: [],
      continuationQueue: [],
    };

    const dom = buildHudDomTree(config, state);
    assert.ok(
      dom.mergeBranchBtn,
      "inline mergeBranchBtn must exist in HUD DOM",
    );
    assert.ok(
      dom.mergeBumpSelect,
      "inline mergeBumpSelect dropdown must exist in HUD DOM",
    );
    assert.equal(dom.mergeBranchBtn.textContent, "🔀 Merge");
    assert.equal(
      dom.mergeBranchBtn.disabled,
      true,
      "disabled initially when targetBranch is empty",
    );
    assert.equal(
      dom.mergeBumpSelect.disabled,
      true,
      "bump selector disabled initially when targetBranch is empty",
    );
    assert.equal(
      dom.mergeBumpSelect.value,
      "auto",
      "bump selector defaults to auto",
    );

    const updateState = (partial) => {
      Object.assign(state, partial);
      renderHudState({
        dom,
        state,
        config,
        updateState,
        onApplyPatch: () => {},
      });
    };
    bindMixAction({ dom, config, state, updateState });

    // Live input enables button & bump selector when distinct target branch is typed
    dom.targetBranchInput.value = "feat/track-1";
    dom.targetBranchInput.dispatchEvent({ type: "input" });
    assert.equal(
      dom.mergeBranchBtn.disabled,
      false,
      "enabled once targetBranch differs from branch",
    );
    assert.equal(
      dom.mergeBumpSelect.disabled,
      false,
      "bump selector enabled with merge button",
    );

    // Typing same branch disables button & bump selector again
    dom.targetBranchInput.value = "main";
    dom.targetBranchInput.dispatchEvent({ type: "input" });
    assert.equal(
      dom.mergeBranchBtn.disabled,
      true,
      "disabled when targetBranch equals branch",
    );
    assert.equal(
      dom.mergeBumpSelect.disabled,
      true,
      "bump selector disabled when targetBranch equals branch",
    );

    // Busy states (MIXING / PATCHING) lock the button & selector even when targetBranch is set
    config.targetBranch = "feat/track-1";
    dom.targetBranchInput.value = "feat/track-1";
    updateState({ status: "MIXING" });
    assert.equal(dom.mergeBranchBtn.disabled, true, "disabled while MIXING");
    assert.equal(
      dom.mergeBumpSelect.disabled,
      true,
      "bump selector disabled while MIXING",
    );
    updateState({ status: "PATCHING" });
    assert.equal(dom.mergeBranchBtn.disabled, true, "disabled while PATCHING");
    assert.equal(
      dom.mergeBumpSelect.disabled,
      true,
      "bump selector disabled while PATCHING",
    );
    updateState({ status: "IDLE" });
    assert.equal(dom.mergeBranchBtn.disabled, false, "re-enabled when IDLE");
    assert.equal(
      dom.mergeBumpSelect.disabled,
      false,
      "bump selector re-enabled when IDLE",
    );

    // 2.3: Click -> PREFLIGHT_FAILED shows blocked forbiddenFiles and preserves targetBranch
    let lockedDuringCall = false;
    globalThis.fetch = async () => {
      lockedDuringCall =
        state.status === "PATCHING" &&
        dom.mergeBranchBtn.disabled === true &&
        dom.mergeBumpSelect.disabled === true;
      return makeJsonResponse(200, {
        status: "PREFLIGHT_FAILED",
        forbiddenFiles: ["server.mjs", "package.json"],
        changedFileCount: 3,
      });
    };
    await dom.mergeBranchBtn.onclick();
    assert.equal(
      lockedDuringCall,
      true,
      "controls must lock while /api/merge is in flight",
    );
    assert.equal(state.status, "PREFLIGHT_FAILED");
    assert.match(state.statusMessage, /server\.mjs/);
    assert.match(state.statusMessage, /package\.json/);
    assert.equal(
      config.targetBranch,
      "feat/track-1",
      "PREFLIGHT_FAILED must not clear targetBranch",
    );
    assert.equal(
      dom.mergeBranchBtn.disabled,
      false,
      "button unlocks after PREFLIGHT_FAILED",
    );

    // 2.3b: Click -> MERGE_PENDING shows amber warning, preserves targetBranch & bump selection, and unlocks for retry
    dom.mergeBumpSelect.value = "minor";
    globalThis.fetch = async () =>
      makeJsonResponse(200, {
        status: "MERGE_PENDING",
        pullRequestNumber: 42,
        pullRequestUrl: "https://github.com/acme/bridge/pull/42",
        mergeableState: "unknown",
        retryable: true,
        errorMessage:
          "GitHub is still processing PR #42 (computing mergeability). Wait a few seconds and click Merge again.",
      });
    await dom.mergeBranchBtn.onclick();
    assert.equal(state.status, "MERGE_PENDING");
    assert.equal(dom.statusBox.className, "hud-status-box warn");
    assert.match(state.statusMessage, /^⏳ /);
    assert.match(
      state.statusMessage,
      /https:\/\/github\.com\/acme\/bridge\/pull\/42/,
    );
    assert.equal(
      config.targetBranch,
      "feat/track-1",
      "MERGE_PENDING must preserve targetBranch for one-click retry",
    );
    assert.equal(
      dom.mergeBumpSelect.value,
      "minor",
      "MERGE_PENDING must preserve selected bump",
    );
    assert.equal(
      dom.mergeBranchBtn.disabled,
      false,
      "merge button unlocks after MERGE_PENDING",
    );
    assert.equal(
      dom.mergeBumpSelect.disabled,
      false,
      "bump selector unlocks after MERGE_PENDING",
    );

    // 2.4: Click -> MERGED forwards selected bump, updates headOid, clears targetBranch, and resets bump selector to auto
    gmStore.set("target_branch", "feat/track-1");
    gmStore.set("target_head_oid", "2222222222222222222222222222222222222222");
    gmStore.set("target_head_branch", "feat/track-1");
    dom.mergeBumpSelect.value = "minor";
    let mergedRequestPayload = null;
    globalThis.fetch = async (_url, init) => {
      mergedRequestPayload = JSON.parse(String(init.body));
      return makeJsonResponse(200, {
        status: "MERGED",
        mergeCommitOid: MERGE_SHA,
        pullRequestNumber: 42,
        pullRequestUrl: "https://github.com/acme/bridge/pull/42",
        changedFileCount: 2,
        branchDeleted: true,
      });
    };

    await dom.mergeBranchBtn.onclick();
    assert.equal(
      mergedRequestPayload?.bump,
      "minor",
      "HUD forwards selected merge bump to /api/merge",
    );
    assert.equal(state.status, "COMMITTED");
    assert.equal(state.headOid, MERGE_SHA, "headOid updated to mergeCommitOid");
    assert.equal(gmStore.get("head_oid"), MERGE_SHA, "head_oid persisted");
    assert.equal(config.targetBranch, "", "config.targetBranch cleared");
    assert.equal(dom.targetBranchInput.value, "", "targetBranchInput cleared");
    assert.equal(
      dom.mergeBumpSelect.value,
      "auto",
      "bump selector resets to auto after MERGED",
    );
    assert.equal(
      dom.mergeBumpSelect.disabled,
      true,
      "bump selector disables after targetBranch is cleared",
    );
    assert.equal(
      gmStore.get("target_branch"),
      "",
      "target_branch cleared in storage",
    );
    assert.equal(state.targetHeadOid, "", "targetHeadOid cleared");
    assert.equal(state.targetHeadBranch, "", "targetHeadBranch cleared");
    assert.equal(
      gmStore.get("target_head_oid"),
      "",
      "target_head_oid cleared in storage",
    );
    assert.equal(
      dom.mergeBranchBtn.disabled,
      true,
      "merge button disabled after targetBranch is cleared",
    );
    assert.equal(
      state.statusMessage,
      "✅ Squash-merged PR #42 into main (@9988776) — CI release triggered (click ⟳ once Actions finish)",
    );
    console.log(
      "PASS: HUD Merge button & bump selector handle disable/enable transitions, PREFLIGHT_FAILED, bump forwarding, and MERGED reset",
    );
  }
} finally {
  globalThis.fetch = originalFetch;
}

console.log("Branch merge (Worker /api/merge + HUD Merge button) suite: PASS");

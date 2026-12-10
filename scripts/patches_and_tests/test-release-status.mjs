#!/usr/bin/env node
/**
 * Regression Suite: Edge Worker POST /api/release-status
 *
 * Verifies:
 *  1. `selectRelevantRun` and `handleReleaseStatusRequest` exact `headSha` matching
 *     vs. `null` when `headSha` is absent from GitHub Actions runs (no stale `runs[0]` fallback).
 *  2. Public-repo 403 -> 200 unauthenticated fallback (`actionsAccess: 'public_fallback'`).
 *  3. Private-repo 403 -> 404 preserves original 403 and returns actionable Actions: Read guidance.
 *  4. Failed step (and job fallback) extraction plus GitHub HTML URL sanitization.
 *  5. Input validation rejects malformed repo/branch/workflowFile/headSha before any fetch.
 *  6. `POST /api/release-status` route enforces `verifyAuth` and maps HTTP status codes.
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

function makeJsonResponse(status, body, headers = {}) {
  const text = typeof body === "string" ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText:
      status === 200
        ? "OK"
        : status === 403
          ? "Forbidden"
          : status === 404
            ? "Not Found"
            : "Error",
    headers: new Headers(headers),
    async json() {
      return JSON.parse(text);
    },
    async text() {
      return text;
    },
  };
}

const SHA_OLDER = "1111111111111111111111111111111111111111";
const SHA_TARGET = "2222222222222222222222222222222222222222";
const SHA_PENDING = "3333333333333333333333333333333333333333";
const WORKER_VER = "9.9.9";

const githubRestUrl = await bundleModule(
  "packages/edge-worker/src/utils/githubRest.ts",
);
const { extractGithubApiMessage } = await import(githubRestUrl);

const releaseStatusUrl = await bundleModule(
  "packages/edge-worker/src/modules/releaseStatus.ts",
);
const { handleReleaseStatusRequest, selectRelevantRun } = await import(
  releaseStatusUrl
);

const workerEntryUrl = await bundleModule("packages/edge-worker/src/index.ts");
const { default: workerEntry } = await import(workerEntryUrl);

const originalFetch = globalThis.fetch;

try {
  // 1. selectRelevantRun & handleReleaseStatusRequest: headSha exact match vs null when absent
  {
    const runs = [
      {
        id: 101,
        status: "completed",
        conclusion: "success",
        head_sha: SHA_OLDER,
        html_url: "https://github.com/acme/bridge/actions/runs/101",
      },
      {
        id: 102,
        status: "in_progress",
        conclusion: null,
        head_sha: SHA_TARGET,
        html_url: "https://github.com/acme/bridge/actions/runs/102",
      },
    ];

    assert.equal(
      selectRelevantRun(runs)?.id,
      101,
      "without headSha returns latest run",
    );
    assert.equal(
      selectRelevantRun(runs, SHA_TARGET)?.id,
      102,
      "matches exact full headSha",
    );
    assert.equal(
      selectRelevantRun(runs, SHA_TARGET.slice(0, 7).toUpperCase())?.id,
      102,
      "matches short case-insensitive headSha",
    );
    assert.equal(
      selectRelevantRun(runs, SHA_PENDING),
      null,
      "returns null when headSha is not yet listed",
    );

    globalThis.fetch = async () =>
      makeJsonResponse(200, { workflow_runs: runs });

    const matchedRes = await handleReleaseStatusRequest(
      { repo: "acme/bridge", headSha: SHA_TARGET },
      "gh-pat",
      WORKER_VER,
    );
    assert.equal(matchedRes.status, "OK");
    assert.equal(matchedRes.workerVersion, WORKER_VER);
    assert.equal(matchedRes.actionsAccess, "ok");
    assert.equal(matchedRes.run?.id, 102);
    assert.equal(matchedRes.run?.headSha, SHA_TARGET);

    const pendingRes = await handleReleaseStatusRequest(
      { repo: "acme/bridge", headSha: SHA_PENDING },
      "gh-pat",
      WORKER_VER,
    );
    assert.equal(pendingRes.status, "OK");
    assert.equal(pendingRes.actionsAccess, "ok");
    assert.equal(
      pendingRes.run,
      null,
      "must return run: null instead of stale runs[0] when headSha is absent",
    );

    console.log(
      "PASS: headSha exact matching returns matching run and returns null when absent",
    );
  }

  // 2. Public-repo 403 -> 200 unauthenticated fallback
  {
    const seenAuthHeaders = [];
    globalThis.fetch = async (_url, init) => {
      const auth =
        init?.headers?.Authorization || init?.headers?.authorization || null;
      seenAuthHeaders.push(auth);
      if (auth) {
        return makeJsonResponse(403, {
          message: "Resource not accessible by personal access token",
        });
      }
      return makeJsonResponse(200, {
        workflow_runs: [
          {
            id: 205,
            status: "completed",
            conclusion: "success",
            head_sha: SHA_TARGET,
            html_url: "https://github.com/acme/bridge/actions/runs/205",
          },
        ],
      });
    };

    const res = await handleReleaseStatusRequest(
      { repo: "acme/bridge", headSha: SHA_TARGET },
      "fine-grained-pat",
      WORKER_VER,
    );
    assert.deepEqual(seenAuthHeaders, ["Bearer fine-grained-pat", null]);
    assert.equal(res.status, "OK");
    assert.equal(res.actionsAccess, "public_fallback");
    assert.equal(res.run?.id, 205);
    console.log(
      "PASS: public-repo 403 falls back to unauthenticated 200 with actionsAccess=public_fallback",
    );
  }

  // 3. Private-repo 403 -> 404 preserves original 403 and actionable Actions: Read guidance
  {
    let callCount = 0;
    globalThis.fetch = async (_url, init) => {
      callCount += 1;
      const auth =
        init?.headers?.Authorization || init?.headers?.authorization || null;
      if (auth) {
        return makeJsonResponse(403, {
          message: "Resource not accessible by personal access token",
        });
      }
      return makeJsonResponse(404, { message: "Not Found" });
    };

    const res = await handleReleaseStatusRequest(
      { repo: "acme/private-bridge", headSha: SHA_TARGET },
      "fine-grained-pat",
      WORKER_VER,
    );
    assert.equal(callCount, 2);
    assert.equal(res.status, "OK");
    assert.equal(res.workerVersion, WORKER_VER);
    assert.equal(res.actionsAccess, "unavailable");
    assert.equal(res.run, null);
    assert.match(res.errorMessage, /Actions: Read/);
    assert.match(res.errorMessage, /GITHUB_PAT/);
    assert.doesNotMatch(res.errorMessage, /not found/i);
    console.log(
      "PASS: private-repo 403 -> 404 preserves Actions: Read guidance instead of masking as 404",
    );
  }

  // 4. Failed step extraction, job fallback, and htmlUrl origin sanitization
  {
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/actions/workflows/")) {
        return makeJsonResponse(200, {
          workflow_runs: [
            {
              id: 309,
              status: "completed",
              conclusion: "failure",
              head_sha: SHA_TARGET,
              html_url: "https://evil.example/fake/run/309",
              created_at: "2026-01-01T00:00:00Z",
              updated_at: "2026-01-01T00:02:00Z",
            },
          ],
        });
      }
      if (u.endsWith("/actions/runs/309/jobs?per_page=10")) {
        return makeJsonResponse(200, {
          jobs: [
            {
              name: "Build & Deploy",
              conclusion: "failure",
              steps: [
                { name: "Checkout repository", conclusion: "success" },
                { name: "Run Regression Suite", conclusion: "failure" },
              ],
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };

    const res = await handleReleaseStatusRequest(
      { repo: "acme/bridge", headSha: SHA_TARGET },
      "gh-pat",
      WORKER_VER,
    );
    assert.equal(res.status, "OK");
    assert.equal(res.run?.id, 309);
    assert.equal(res.run?.conclusion, "failure");
    assert.equal(res.run?.failedStepName, "Run Regression Suite");
    assert.equal(
      res.run?.htmlUrl,
      "",
      "non-github.com html_url must be sanitized to empty string",
    );

    // Job-level fallback when no individual step reports a failure conclusion
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes("/actions/workflows/")) {
        return makeJsonResponse(200, {
          workflow_runs: [
            {
              id: 310,
              status: "completed",
              conclusion: "failure",
              head_sha: SHA_TARGET,
              html_url: "https://github.com/acme/bridge/actions/runs/310",
            },
          ],
        });
      }
      if (u.endsWith("/actions/runs/310/jobs?per_page=10")) {
        return makeJsonResponse(200, {
          jobs: [
            {
              name: "Deploy Worker Job",
              conclusion: "failure",
              steps: [{ name: "Checkout repository", conclusion: "success" }],
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };

    const jobFallbackRes = await handleReleaseStatusRequest(
      { repo: "acme/bridge", headSha: SHA_TARGET },
      "gh-pat",
      WORKER_VER,
    );
    assert.equal(jobFallbackRes.status, "OK");
    assert.equal(jobFallbackRes.run?.id, 310);
    assert.equal(jobFallbackRes.run?.failedStepName, "Deploy Worker Job");
    assert.equal(
      jobFallbackRes.run?.htmlUrl,
      "https://github.com/acme/bridge/actions/runs/310",
    );
    console.log(
      "PASS: failed step/job fallback extraction and github.com htmlUrl sanitization work cleanly",
    );
  }

  // 5. Input validation rejects malformed fields with zero outbound fetches
  {
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount += 1;
      throw new Error(
        "fetch should not be invoked for invalid release-status inputs",
      );
    };

    const invalidPayloads = [
      null,
      { repo: "" },
      { repo: "bad-slug" },
      { repo: "acme/bridge", branch: "feat/../evil" },
      { repo: "acme/bridge", workflowFile: "../evil.yml" },
      { repo: "acme/bridge", workflowFile: "deploy.sh" },
      { repo: "acme/bridge", headSha: "not-hex!" },
      { repo: "acme/bridge", headSha: "abc123" },
    ];
    for (const payload of invalidPayloads) {
      const res = await handleReleaseStatusRequest(
        payload,
        "gh-pat",
        WORKER_VER,
      );
      assert.equal(
        res.status,
        "ERROR",
        `expected ERROR for payload ${JSON.stringify(payload)}`,
      );
      assert.equal(res.workerVersion, WORKER_VER);
      assert.ok(res.errorMessage);
    }
    assert.equal(
      fetchCount,
      0,
      "invalid inputs must never issue GitHub API requests",
    );
    console.log(
      "PASS: input validation rejects malformed repo/branch/workflowFile/headSha with zero fetches",
    );
  }

  // 6. POST /api/release-status auth gate & status mapping
  {
    const env = {
      WORKER_SECRET: "top-secret",
      BRIDGE_SECRET: "",
      GITHUB_PAT: "gh-pat",
      GITHUB_TOKEN: "",
    };

    const unauthReq = new Request("https://worker.test/api/release-status", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ repo: "acme/bridge" }),
    });
    const unauthRes = await workerEntry.fetch(unauthReq, env);
    assert.equal(
      unauthRes.status,
      401,
      "POST /api/release-status must require verifyAuth",
    );

    globalThis.fetch = async () =>
      makeJsonResponse(200, {
        workflow_runs: [
          {
            id: 410,
            status: "completed",
            conclusion: "success",
            head_sha: SHA_TARGET,
            html_url: "https://github.com/acme/bridge/actions/runs/410",
          },
        ],
      });

    const okReq = new Request("https://worker.test/api/release-status", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: "Bearer top-secret",
      },
      body: JSON.stringify({ repo: "acme/bridge", headSha: SHA_TARGET }),
    });
    const okRes = await workerEntry.fetch(okReq, env);
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.status, "OK");
    assert.equal(okBody.run?.id, 410);
    assert.match(okBody.workerVersion, /^\d+\.\d+\.\d+/);

    const badReq = new Request("https://worker.test/api/release-status", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "x-bridge-secret": "top-secret",
      },
      body: JSON.stringify({ repo: "invalid-slug" }),
    });
    const badRes = await workerEntry.fetch(badReq, env);
    assert.equal(badRes.status, 400);
    const badBody = await badRes.json();
    assert.equal(badBody.status, "ERROR");
    console.log(
      "PASS: POST /api/release-status enforces verifyAuth and maps HTTP 200/400/401 cleanly",
    );
  }

  // 7. extractGithubApiMessage handles plain-string and mixed errors[] payloads
  {
    const stringErrorsMsg = extractGithubApiMessage(
      JSON.stringify({
        message: "Validation Failed",
        errors: ["Validation failed", "Branch protected"],
      }),
    );
    assert.equal(
      stringErrorsMsg,
      "Validation Failed (Validation failed; Branch protected)",
      "must preserve plain-string entries in errors[] alongside main message",
    );

    const mixedErrorsMsg = extractGithubApiMessage(
      JSON.stringify({
        errors: ["raw error", { message: "obj error" }, { code: "missing" }],
      }),
    );
    assert.equal(
      mixedErrorsMsg,
      "raw error; obj error",
      "must extract string and { message } entries while ignoring objects without string message",
    );
    console.log(
      "PASS: extractGithubApiMessage preserves plain-string and mixed errors[] entries",
    );
  }

  // 8. Rate-limit 403 returns actionable rate-limit diagnostic without firing unauthenticated fallback
  {
    // 8a. Header-based rate-limit (x-ratelimit-remaining: 0)
    let headerFetchCount = 0;
    globalThis.fetch = async () => {
      headerFetchCount += 1;
      return makeJsonResponse(
        403,
        { message: "Forbidden" },
        { "x-ratelimit-remaining": "0" },
      );
    };

    const headerRes = await handleReleaseStatusRequest(
      { repo: "acme/bridge", headSha: SHA_TARGET },
      "gh-pat",
      WORKER_VER,
    );
    assert.equal(
      headerFetchCount,
      1,
      "rate-limit 403 (header) must NOT trigger unauthenticated fallback fetch",
    );
    assert.equal(headerRes.status, "OK");
    assert.equal(headerRes.workerVersion, WORKER_VER);
    assert.equal(headerRes.actionsAccess, "unavailable");
    assert.equal(headerRes.run, null);
    assert.match(headerRes.errorMessage, /rate limit/i);
    assert.doesNotMatch(headerRes.errorMessage, /Actions: Read/);

    // 8b. Body-based secondary rate-limit without x-ratelimit-remaining: 0
    let bodyFetchCount = 0;
    globalThis.fetch = async () => {
      bodyFetchCount += 1;
      return makeJsonResponse(403, {
        message:
          "You have exceeded a secondary rate limit. Please wait a few minutes before you try again.",
      });
    };

    const bodyRes = await handleReleaseStatusRequest(
      { repo: "acme/bridge", headSha: SHA_TARGET },
      "gh-pat",
      WORKER_VER,
    );
    assert.equal(
      bodyFetchCount,
      1,
      "rate-limit 403 (body) must NOT trigger unauthenticated fallback fetch",
    );
    assert.equal(bodyRes.status, "OK");
    assert.equal(bodyRes.actionsAccess, "unavailable");
    assert.equal(bodyRes.run, null);
    assert.match(bodyRes.errorMessage, /rate limit/i);
    assert.doesNotMatch(bodyRes.errorMessage, /Actions: Read/);

    // 8c. Public fallback itself hits rate limit 403 -> reports rate limit rather than Actions: Read
    let fallbackFetchCount = 0;
    globalThis.fetch = async (_url, init) => {
      fallbackFetchCount += 1;
      const auth =
        init?.headers?.Authorization || init?.headers?.authorization || null;
      if (auth) {
        return makeJsonResponse(403, {
          message: "Resource not accessible by personal access token",
        });
      }
      return makeJsonResponse(
        403,
        { message: "API rate limit exceeded for 203.0.113.1." },
        { "x-ratelimit-remaining": "0" },
      );
    };

    const fallbackRes = await handleReleaseStatusRequest(
      { repo: "acme/bridge", headSha: SHA_TARGET },
      "fine-grained-pat",
      WORKER_VER,
    );
    assert.equal(fallbackFetchCount, 2);
    assert.equal(fallbackRes.status, "OK");
    assert.equal(fallbackRes.actionsAccess, "unavailable");
    assert.equal(fallbackRes.run, null);
    assert.match(fallbackRes.errorMessage, /rate limit/i);
    assert.doesNotMatch(fallbackRes.errorMessage, /Actions: Read/);

    console.log(
      "PASS: rate-limit 403 returns rate-limit diagnostic without firing unauthenticated fallback",
    );
  }

  // 9. includePublishedScript resolves commit-SHA-pinned @version (public + private fallback) even when Actions returns 403
  {
    const COMMIT_SHA = "abcdef0123456789abcdef0123456789abcdef01";
    const seenUrls = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      seenUrls.push(u);
      if (u.includes("/actions/workflows/")) {
        return makeJsonResponse(200, {
          workflow_runs: [
            {
              id: 501,
              status: "completed",
              conclusion: "success",
              head_sha: SHA_TARGET,
              html_url: "https://github.com/acme/bridge/actions/runs/501",
            },
          ],
        });
      }
      if (u.endsWith("/git/ref/heads/main")) {
        return makeJsonResponse(200, { object: { sha: COMMIT_SHA } });
      }
      if (
        u ===
        `https://raw.githubusercontent.com/acme/bridge/${COMMIT_SHA}/gemini-bridge.user.js`
      ) {
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          headers: new Headers(),
          async text() {
            return "// ==UserScript==\n// @name Test\n// @version      3.2.0\n// ==/UserScript==\nconsole.log(1);\n";
          },
        };
      }
      throw new Error(`Unexpected fetch in test 9a: ${u}`);
    };

    const pubRes = await handleReleaseStatusRequest(
      {
        repo: "acme/bridge",
        headSha: SHA_TARGET,
        includePublishedScript: true,
      },
      "gh-pat",
      "3.2.0",
    );
    assert.equal(pubRes.status, "OK");
    assert.equal(pubRes.publishedScriptCommitSha, COMMIT_SHA);
    assert.equal(pubRes.publishedScriptVersion, "3.2.0");
    assert.ok(
      seenUrls.some((u) => u.includes(`/${COMMIT_SHA}/gemini-bridge.user.js`)),
    );

    // 9b. Private repo: raw.githubusercontent returns 404 -> falls back to authenticated /contents?ref={sha} even if Actions is 403/404
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const auth =
        init?.headers?.Authorization || init?.headers?.authorization || "";
      if (u.includes("/actions/workflows/")) {
        return makeJsonResponse(auth ? 403 : 404, { message: "Forbidden" });
      }
      if (u.endsWith("/git/ref/heads/main")) {
        return auth
          ? makeJsonResponse(200, { object: { sha: COMMIT_SHA } })
          : makeJsonResponse(404, {});
      }
      if (u.startsWith("https://raw.githubusercontent.com/")) {
        return {
          ok: false,
          status: 404,
          statusText: "Not Found",
          headers: new Headers(),
          async text() {
            return "";
          },
        };
      }
      if (
        u.includes(`/contents/gemini-bridge.user.js?ref=${COMMIT_SHA}`) &&
        auth === "Bearer gh-pat"
      ) {
        assert.equal(init?.headers?.Accept, "application/vnd.github.v3.raw");
        return {
          ok: true,
          status: 200,
          statusText: "OK",
          headers: new Headers(),
          async text() {
            return "// ==UserScript==\n// @version 3.2.1\n// ==/UserScript==\n";
          },
        };
      }
      throw new Error(`Unexpected fetch in test 9b: ${u}`);
    };

    const privRes = await handleReleaseStatusRequest(
      { repo: "acme/private-bridge", includePublishedScript: true },
      "gh-pat",
      "3.2.1",
    );
    assert.equal(privRes.status, "OK");
    assert.equal(privRes.actionsAccess, "unavailable");
    assert.equal(privRes.publishedScriptCommitSha, COMMIT_SHA);
    assert.equal(privRes.publishedScriptVersion, "3.2.1");
    console.log(
      "PASS: includePublishedScript resolves uncached commit-SHA userscript version on public and private repos",
    );
  }
} finally {
  globalThis.fetch = originalFetch;
}

console.log("Release status (/api/release-status) suite: PASS");

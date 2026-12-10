/**
 * Regression: a GitHub tarball 404 must say whether the branch or the repository
 * access is wrong. GitHub returns the same status for a missing ref and for a
 * private/inaccessible repository, so the raw "404: Not Found" body alone sends
 * users into a retry loop.
 *
 * Bug history: the shipped default pair (`Portfolio_VJ_Brave_V2_0@preview`) did not
 * exist (that repository's default branch is `main`), so every "Load Repo Mix"
 * returned `GitHub tarball fetch failed with HTTP 404 (Not Found): 404: Not Found`.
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

const OID_MAIN = "a".repeat(40);
const originalFetch = globalThis.fetch;

function jsonResponse(payload) {
  return { ok: true, status: 200, json: async () => payload };
}

function tarballNotFound() {
  return {
    ok: false,
    status: 404,
    statusText: "Not Found",
    text: async () => "404: Not Found",
  };
}

function tarballAuthFailure(status, message) {
  return {
    ok: false,
    status,
    statusText: status === 401 ? "Unauthorized" : "Forbidden",
    text: async () =>
      JSON.stringify({ message, diagnostic: TEST_SECRET_SENTINEL }),
  };
}

const TEST_SECRET_SENTINEL = "must-not-appear-in-hud";

const entry = path.join(ROOT, "packages/edge-worker/src/modules/mixer.ts");
const build = await esbuild.build({
  entryPoints: [entry],
  bundle: true,
  write: false,
  format: "esm",
  platform: "node",
});
const moduleUrl = `data:text/javascript;base64,${Buffer.from(build.outputFiles[0].text).toString("base64")}`;
const { handleMixRequest } = await import(moduleUrl);

try {
  // 1. Repository is accessible, configured branch is missing: name the default branch.
  const graphqlBodies = [];
  globalThis.fetch = async (url, options) => {
    const target = String(url);
    if (target.includes("/tarball/")) return tarballNotFound();
    if (target.includes("/graphql")) {
      graphqlBodies.push(JSON.parse(options.body));
      return jsonResponse({
        data: {
          repository: {
            id: "repo-id",
            ref: null,
            defaultBranchRef: { name: "main", target: { oid: OID_MAIN } },
          },
        },
      });
    }
    throw new Error(`unexpected URL ${target}`);
  };

  const missingBranch = await handleMixRequest(
    { repo: "alexanderpeschkaGit/Portfolio_VJ_Brave_V2_0", branch: "preview" },
    "token",
  );
  assert.equal(missingBranch.status, "ERROR");
  assert.match(
    missingBranch.errorMessage,
    /GitHub tarball fetch failed with HTTP 404/,
  );
  assert.match(
    missingBranch.errorMessage,
    /alexanderpeschkaGit\/Portfolio_VJ_Brave_V2_0@preview/,
  );
  assert.match(missingBranch.errorMessage, /Branch "preview" does not exist/);
  assert.match(missingBranch.errorMessage, /default branch is "main"/);
  assert.match(missingBranch.errorMessage, /Update the Branch field/);
  assert.equal(
    graphqlBodies.length,
    1,
    "single GraphQL query resolves missing ref and defaultBranchRef together",
  );
  assert.deepEqual(graphqlBodies[0].variables, {
    owner: "alexanderpeschkaGit",
    repo: "Portfolio_VJ_Brave_V2_0",
    branch: "refs/heads/preview",
  });

  // 2. Repository is missing or the worker token cannot see it: name access, not the branch.
  let accessCalls = 0;
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes("/tarball/")) return tarballNotFound();
    if (target.includes("/graphql")) {
      accessCalls += 1;
      return jsonResponse({
        errors: [
          {
            message:
              "Could not resolve to a Repository with the name 'acme/missing'.",
          },
        ],
      });
    }
    throw new Error(`unexpected URL ${target}`);
  };

  const inaccessible = await handleMixRequest(
    { repo: "acme/missing", branch: "main" },
    "token",
  );
  assert.equal(inaccessible.status, "ERROR");
  assert.match(inaccessible.errorMessage, /not found or is not accessible/);
  assert.match(inaccessible.errorMessage, /worker's GITHUB_PAT/);
  assert.match(
    inaccessible.errorMessage,
    /Check the Repo field and verify repository access/,
  );
  assert.equal(
    accessCalls,
    1,
    "no fallback lookup for an inaccessible repository",
  );

  // 3. The ref exists but GitHub still returned 404: report the unexpected tarball failure.
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes("/tarball/")) return tarballNotFound();
    if (target.includes("/graphql")) {
      return jsonResponse({
        data: {
          repository: {
            id: "repo-id",
            ref: { name: "main", target: { oid: OID_MAIN } },
            defaultBranchRef: { name: "main", target: { oid: OID_MAIN } },
          },
        },
      });
    }
    throw new Error(`unexpected URL ${target}`);
  };

  const unexpected = await handleMixRequest(
    { repo: "owner/repo", branch: "main" },
    "token",
  );
  assert.equal(unexpected.status, "ERROR");
  assert.match(unexpected.errorMessage, /The branch exists \(HEAD aaaaaaa\)/);
  assert.match(unexpected.errorMessage, /failed unexpectedly/);

  // 4. Known auth failures give recovery guidance without falling through to GraphQL or exposing response data.
  for (const authCase of [
    { status: 401, message: "Bad credentials" },
    {
      status: 403,
      message: "Resource not accessible by personal access token",
    },
    // Shared-classifier parity fixture (pattern lives in githubError.ts).
    { status: 403, message: "HTTP error 403" },
  ]) {
    let graphqlCalls = 0;
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes("/tarball/"))
        return tarballAuthFailure(authCase.status, authCase.message);
      if (target.includes("/graphql")) graphqlCalls += 1;
      throw new Error(`unexpected URL ${target}`);
    };

    const authFailure = await handleMixRequest(
      { repo: "alexanderpeschkaGit/githubgeminibridge", branch: "main" },
      "test-token-must-not-leak",
    );
    assert.equal(authFailure.status, "ERROR");
    assert.match(
      authFailure.errorMessage,
      new RegExp(`HTTP ${authCase.status}`),
    );
    assert.match(authFailure.errorMessage, /GITHUB_PAT \/ GITHUB_TOKEN/);
    assert.match(authFailure.errorMessage, /Contents: Read and write/);
    assert.match(
      authFailure.errorMessage,
      /alexanderpeschkaGit\/githubgeminibridge/,
    );
    assert.match(authFailure.errorMessage, /repository access/);
    assert.doesNotMatch(authFailure.errorMessage, /active HUD Account/i);
    assert.doesNotMatch(
      authFailure.errorMessage,
      new RegExp(TEST_SECRET_SENTINEL),
    );
    assert.doesNotMatch(authFailure.errorMessage, /test-token-must-not-leak/);
    assert.equal(
      graphqlCalls,
      0,
      `HTTP ${authCase.status} must not use GraphQL fallback`,
    );
  }

  // 4b. Every 401/403 tarball body is suppressed, even when it matches no known auth pattern.
  for (const unmatchedCase of [
    {
      status: 401,
      message: "Requires authentication",
      hint: /GITHUB_PAT \/ GITHUB_TOKEN/,
      label: "401 unmatched body falls back to the auth hint",
    },
    {
      status: 403,
      message: "Resource protected by organization SAML enforcement.",
      hint: /SSO is authorized/,
      label: "403 unmatched body falls back to the generic forbidden hint",
    },
    {
      status: 403,
      message: "API rate limit exceeded for user ID 12345.",
      hint: /rate limit reached/,
      label: "403 rate-limit body uses the rate-limit hint",
    },
  ]) {
    let graphqlCalls = 0;
    globalThis.fetch = async (url) => {
      const target = String(url);
      if (target.includes("/tarball/"))
        return tarballAuthFailure(unmatchedCase.status, unmatchedCase.message);
      if (target.includes("/graphql")) graphqlCalls += 1;
      throw new Error(`unexpected URL ${target}`);
    };

    const unmatched = await handleMixRequest(
      { repo: "alexanderpeschkaGit/githubgeminibridge", branch: "main" },
      "test-token-must-not-leak",
    );
    assert.equal(unmatched.status, "ERROR", unmatchedCase.label);
    assert.match(
      unmatched.errorMessage,
      new RegExp(`HTTP ${unmatchedCase.status}`),
      unmatchedCase.label,
    );
    assert.match(
      unmatched.errorMessage,
      unmatchedCase.hint,
      unmatchedCase.label,
    );
    assert.match(
      unmatched.errorMessage,
      /alexanderpeschkaGit\/githubgeminibridge/,
      unmatchedCase.label,
    );
    assert.doesNotMatch(
      unmatched.errorMessage,
      new RegExp(TEST_SECRET_SENTINEL),
      unmatchedCase.label,
    );
    assert.doesNotMatch(
      unmatched.errorMessage,
      /test-token-must-not-leak/,
      unmatchedCase.label,
    );
    assert.equal(
      graphqlCalls,
      0,
      `${unmatchedCase.label}: no GraphQL fallback`,
    );
  }

  // 5. A qualified or blank branch field is normalized before it reaches the tarball route.
  const tarUrls = [];
  globalThis.fetch = async (url) => {
    const target = String(url);
    if (target.includes("/tarball/")) {
      tarUrls.push(target);
      return tarballNotFound();
    }
    if (target.includes("/graphql")) {
      return jsonResponse({ errors: [{ message: "verification skipped" }] });
    }
    throw new Error(`unexpected URL ${target}`);
  };

  await handleMixRequest(
    { repo: "owner/repo", branch: " refs/heads/main " },
    "token",
  );
  await handleMixRequest({ repo: "owner/repo", branch: "   " }, "token");
  assert.match(tarUrls[0], /\/tarball\/main$/);
  assert.match(tarUrls[1], /\/tarball\/main$/);
} finally {
  globalThis.fetch = originalFetch;
}

console.log(
  "PASS: tarball 404 and 401/403 failures produce safe actionable diagnoses",
);

#!/usr/bin/env node
/**
 * Regression Suite: Edge Worker POST /api/release-status
 *
 * Verifies:
 *  1. `selectRelevantRun` and `handleReleaseStatusRequest` exact `headSha` matching
 *     vs. `null` when `headSha` is absent from GitHub Actions runs (no stale `runs[0]` fallback).
 *  2. Fail-closed 403 on missing Actions: Read permission (`callCount === 1`, zero unauthenticated retry).
 *  3. Private-repo 403 fails closed in 1 call and returns actionable Actions: Read guidance.
 *  4. Failed step (and job fallback) extraction plus GitHub HTML URL sanitization.
 *  5. Input validation rejects malformed repo/branch/workflowFile/headSha before any fetch.
 *  6. `POST /api/release-status` route enforces `verifyAuth` and maps HTTP status codes.
 *  7. Rate-limit 403/429 parses `Retry-After` / `x-ratelimit-reset` into `retryAfterMs` / `rateLimitResetAt`.
 *  8. Conditional `If-None-Match` -> `304 Not Modified` returns `notModified: true` and `etag` without parsing body.
 */
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveEsbuild } from './ts-loader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const esbuild = resolveEsbuild(ROOT);

async function bundleModule(entryRelativePath) {
  const build = await esbuild.build({
    entryPoints: [path.join(ROOT, entryRelativePath)],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  return `data:text/javascript;base64,${Buffer.from(build.outputFiles[0].text).toString('base64')}`;
}

function makeJsonResponse(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : status === 403 ? 'Forbidden' : status === 404 ? 'Not Found' : 'Error',
    headers: new Headers(headers),
    async json() {
      return JSON.parse(text);
    },
    async text() {
      return text;
    },
  };
}

const SHA_OLDER = '1111111111111111111111111111111111111111';
const SHA_TARGET = '2222222222222222222222222222222222222222';
const SHA_PENDING = '3333333333333333333333333333333333333333';
const WORKER_VER = '9.9.9';

const githubRestUrl = await bundleModule('packages/edge-worker/src/utils/githubRest.ts');
const { extractGithubApiMessage } = await import(githubRestUrl);

const releaseStatusUrl = await bundleModule('packages/edge-worker/src/modules/releaseStatus.ts');
const { handleReleaseStatusRequest, selectRelevantRun, clearRepoBridgeConfigCache } = await import(releaseStatusUrl);

const workerEntryUrl = await bundleModule('packages/edge-worker/src/index.ts');
const { default: workerEntry } = await import(workerEntryUrl);

const originalFetch = globalThis.fetch;

try {
  // 1. selectRelevantRun & handleReleaseStatusRequest: headSha exact match vs null when absent
  {
    const runs = [
      {
        id: 101,
        status: 'completed',
        conclusion: 'success',
        head_sha: SHA_OLDER,
        html_url: 'https://github.com/acme/bridge/actions/runs/101',
      },
      {
        id: 102,
        status: 'in_progress',
        conclusion: null,
        head_sha: SHA_TARGET,
        html_url: 'https://github.com/acme/bridge/actions/runs/102',
      },
    ];

    assert.equal(selectRelevantRun(runs)?.id, 101, 'without headSha returns latest run');
    assert.equal(selectRelevantRun(runs, SHA_TARGET)?.id, 102, 'matches exact full headSha');
    assert.equal(
      selectRelevantRun(runs, SHA_TARGET.slice(0, 7).toUpperCase())?.id,
      102,
      'matches short case-insensitive headSha',
    );
    assert.equal(selectRelevantRun(runs, SHA_PENDING), null, 'returns null when headSha is not yet listed');

    clearRepoBridgeConfigCache();
    globalThis.fetch = async (url) => {
      if (String(url).includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      return makeJsonResponse(200, { workflow_runs: runs });
    };

    const matchedRes = await handleReleaseStatusRequest(
      { repo: 'acme/bridge', headSha: SHA_TARGET },
      'gh-pat',
      WORKER_VER,
    );
    assert.equal(matchedRes.status, 'OK');
    assert.equal(matchedRes.workerVersion, WORKER_VER);
    assert.equal(matchedRes.actionsAccess, 'ok');
    assert.equal(matchedRes.run?.id, 102);
    assert.equal(matchedRes.run?.headSha, SHA_TARGET);

    const pendingRes = await handleReleaseStatusRequest(
      { repo: 'acme/bridge', headSha: SHA_PENDING },
      'gh-pat',
      WORKER_VER,
    );
    assert.equal(pendingRes.status, 'OK');
    assert.equal(pendingRes.actionsAccess, 'ok');
    assert.equal(pendingRes.run, null, 'must return run: null instead of stale runs[0] when headSha is absent');

    console.log('PASS: headSha exact matching returns matching run and returns null when absent');
  }

  // 2. Authenticated 403 fails closed with zero unauthenticated retry
  {
    clearRepoBridgeConfigCache();
    let callCount = 0;
    const seenAuthHeaders = [];
    globalThis.fetch = async (_url, init) => {
      callCount += 1;
      const auth = init?.headers?.Authorization || init?.headers?.authorization || null;
      seenAuthHeaders.push(auth);
      return makeJsonResponse(403, {
        message: 'Resource not accessible by personal access token',
      });
    };

    const res = await handleReleaseStatusRequest(
      { repo: 'acme/bridge', branch: 'main', workflowFile: 'release-and-deploy.yml', headSha: SHA_TARGET },
      'fine-grained-pat',
      WORKER_VER,
    );
    assert.equal(callCount, 1, 'HTTP 403 must fail closed without firing an unauthenticated fallback request');
    assert.deepEqual(seenAuthHeaders, ['Bearer fine-grained-pat']);
    assert.equal(res.status, 'OK');
    assert.equal(res.workerVersion, WORKER_VER);
    assert.equal(res.actionsAccess, 'unavailable');
    assert.equal(res.run, null);
    assert.match(res.errorMessage, /Actions: Read/);
    assert.match(res.errorMessage, /GITHUB_PAT/);
    console.log('PASS: 403 fails closed in 1 call (zero public_fallback) with Actions: Read guidance');
  }

  // 3. Private-repo 403 fails closed in 1 call and preserves actionable Actions: Read guidance
  {
    clearRepoBridgeConfigCache();
    let callCount = 0;
    globalThis.fetch = async (_url, init) => {
      callCount += 1;
      const auth = init?.headers?.Authorization || init?.headers?.authorization || null;
      assert.equal(auth, 'Bearer fine-grained-pat');
      return makeJsonResponse(403, {
        message: 'Resource not accessible by personal access token',
      });
    };

    const res = await handleReleaseStatusRequest(
      { repo: 'acme/private-bridge', branch: 'main', workflowFile: 'release-and-deploy.yml', headSha: SHA_TARGET },
      'fine-grained-pat',
      WORKER_VER,
    );
    assert.equal(callCount, 1, 'private-repo 403 must not retry unauthenticated');
    assert.equal(res.status, 'OK');
    assert.equal(res.workerVersion, WORKER_VER);
    assert.equal(res.actionsAccess, 'unavailable');
    assert.equal(res.run, null);
    assert.match(res.errorMessage, /Actions: Read/);
    assert.match(res.errorMessage, /GITHUB_PAT/);
    assert.doesNotMatch(res.errorMessage, /not found/i);
    console.log('PASS: private-repo 403 fails closed in 1 call with Actions: Read guidance');
  }

  // 4. Failed step extraction, job fallback, and htmlUrl origin sanitization
  {
    clearRepoBridgeConfigCache();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      if (u.includes('/actions/workflows/')) {
        return makeJsonResponse(200, {
          workflow_runs: [
            {
              id: 309,
              status: 'completed',
              conclusion: 'failure',
              head_sha: SHA_TARGET,
              html_url: 'https://evil.example/fake/run/309',
              created_at: '2026-01-01T00:00:00Z',
              updated_at: '2026-01-01T00:02:00Z',
            },
          ],
        });
      }
      if (u.endsWith('/actions/runs/309/jobs?per_page=10')) {
        return makeJsonResponse(200, {
          jobs: [
            {
              name: 'Build & Deploy',
              conclusion: 'failure',
              steps: [
                { name: 'Checkout repository', conclusion: 'success' },
                { name: 'Run Regression Suite', conclusion: 'failure' },
              ],
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };

    const res = await handleReleaseStatusRequest({ repo: 'acme/bridge', headSha: SHA_TARGET }, 'gh-pat', WORKER_VER);
    assert.equal(res.status, 'OK');
    assert.equal(res.run?.id, 309);
    assert.equal(res.run?.conclusion, 'failure');
    assert.equal(res.run?.failedStepName, 'Run Regression Suite');
    assert.equal(res.run?.htmlUrl, '', 'non-github.com html_url must be sanitized to empty string');

    // Job-level fallback when no individual step reports a failure conclusion
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      if (u.includes('/actions/workflows/')) {
        return makeJsonResponse(200, {
          workflow_runs: [
            {
              id: 310,
              status: 'completed',
              conclusion: 'failure',
              head_sha: SHA_TARGET,
              html_url: 'https://github.com/acme/bridge/actions/runs/310',
            },
          ],
        });
      }
      if (u.endsWith('/actions/runs/310/jobs?per_page=10')) {
        return makeJsonResponse(200, {
          jobs: [
            {
              name: 'Deploy Worker Job',
              conclusion: 'failure',
              steps: [{ name: 'Checkout repository', conclusion: 'success' }],
            },
          ],
        });
      }
      throw new Error(`Unexpected fetch: ${u}`);
    };

    const jobFallbackRes = await handleReleaseStatusRequest(
      { repo: 'acme/bridge', headSha: SHA_TARGET },
      'gh-pat',
      WORKER_VER,
    );
    assert.equal(jobFallbackRes.status, 'OK');
    assert.equal(jobFallbackRes.run?.id, 310);
    assert.equal(jobFallbackRes.run?.failedStepName, 'Deploy Worker Job');
    assert.equal(jobFallbackRes.run?.htmlUrl, 'https://github.com/acme/bridge/actions/runs/310');
    console.log('PASS: failed step/job fallback extraction and github.com htmlUrl sanitization work cleanly');
  }

  // 5. Input validation rejects malformed fields with zero outbound fetches
  {
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount += 1;
      throw new Error('fetch should not be invoked for invalid release-status inputs');
    };

    const invalidPayloads = [
      null,
      { repo: '' },
      { repo: 'bad-slug' },
      { repo: 'acme/bridge', branch: 'feat/../evil' },
      { repo: 'acme/bridge', workflowFile: '../evil.yml' },
      { repo: 'acme/bridge', workflowFile: 'deploy.sh' },
      { repo: 'acme/bridge', headSha: 'not-hex!' },
      { repo: 'acme/bridge', headSha: 'abc123' },
    ];
    for (const payload of invalidPayloads) {
      const res = await handleReleaseStatusRequest(payload, 'gh-pat', WORKER_VER);
      assert.equal(res.status, 'ERROR', `expected ERROR for payload ${JSON.stringify(payload)}`);
      assert.equal(res.workerVersion, WORKER_VER);
      assert.ok(res.errorMessage);
    }
    assert.equal(fetchCount, 0, 'invalid inputs must never issue GitHub API requests');
    console.log('PASS: input validation rejects malformed repo/branch/workflowFile/headSha with zero fetches');
  }

  // 6. POST /api/release-status auth gate & status mapping
  {
    const env = {
      WORKER_SECRET: 'top-secret',
      BRIDGE_SECRET: '',
      GITHUB_PAT: 'gh-pat',
      GITHUB_TOKEN: '',
    };

    const unauthReq = new Request('https://worker.test/api/release-status', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ repo: 'acme/bridge' }),
    });
    const unauthRes = await workerEntry.fetch(unauthReq, env);
    assert.equal(unauthRes.status, 401, 'POST /api/release-status must require verifyAuth');

    globalThis.fetch = async (url) => {
      if (String(url).includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      return makeJsonResponse(200, {
        workflow_runs: [
          {
            id: 410,
            status: 'completed',
            conclusion: 'success',
            head_sha: SHA_TARGET,
            html_url: 'https://github.com/acme/bridge/actions/runs/410',
          },
        ],
      });
    };

    const okReq = new Request('https://worker.test/api/release-status', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer top-secret',
      },
      body: JSON.stringify({ repo: 'acme/bridge', headSha: SHA_TARGET }),
    });
    const okRes = await workerEntry.fetch(okReq, env);
    assert.equal(okRes.status, 200);
    const okBody = await okRes.json();
    assert.equal(okBody.status, 'OK');
    assert.equal(okBody.run?.id, 410);
    assert.match(okBody.workerVersion, /^\d+\.\d+\.\d+/);

    const badReq = new Request('https://worker.test/api/release-status', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-bridge-secret': 'top-secret',
      },
      body: JSON.stringify({ repo: 'invalid-slug' }),
    });
    const badRes = await workerEntry.fetch(badReq, env);
    assert.equal(badRes.status, 400);
    const badBody = await badRes.json();
    assert.equal(badBody.status, 'ERROR');
    console.log('PASS: POST /api/release-status enforces verifyAuth and maps HTTP 200/400/401 cleanly');
  }

  // 7. extractGithubApiMessage handles plain-string and mixed errors[] payloads
  {
    const stringErrorsMsg = extractGithubApiMessage(
      JSON.stringify({
        message: 'Validation Failed',
        errors: ['Validation failed', 'Branch protected'],
      }),
    );
    assert.equal(
      stringErrorsMsg,
      'Validation Failed (Validation failed; Branch protected)',
      'must preserve plain-string entries in errors[] alongside main message',
    );

    const mixedErrorsMsg = extractGithubApiMessage(
      JSON.stringify({
        errors: ['raw error', { message: 'obj error' }, { code: 'missing' }],
      }),
    );
    assert.equal(
      mixedErrorsMsg,
      'raw error; obj error',
      'must extract string and { message } entries while ignoring objects without string message',
    );
    console.log('PASS: extractGithubApiMessage preserves plain-string and mixed errors[] entries');
  }

  // 8. Rate-limit 403 / 429 parses x-ratelimit-reset and Retry-After into retryAfterMs without firing fallback
  {
    // 8a. Header-based rate-limit (x-ratelimit-remaining: 0 + x-ratelimit-reset)
    let headerFetchCount = 0;
    const futureResetSec = Math.floor(Date.now() / 1000) + 42;
    globalThis.fetch = async () => {
      headerFetchCount += 1;
      return makeJsonResponse(
        403,
        { message: 'Forbidden' },
        { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(futureResetSec) },
      );
    };

    const headerRes = await handleReleaseStatusRequest(
      { repo: 'acme/bridge', branch: 'main', workflowFile: 'release-and-deploy.yml', headSha: SHA_TARGET },
      'gh-pat',
      WORKER_VER,
    );
    assert.equal(headerFetchCount, 1, 'rate-limit 403 (header) must NOT trigger unauthenticated fallback fetch');
    assert.equal(headerRes.status, 'OK');
    assert.equal(headerRes.workerVersion, WORKER_VER);
    assert.equal(headerRes.actionsAccess, 'unavailable');
    assert.equal(headerRes.run, null);
    assert.ok(
      typeof headerRes.retryAfterMs === 'number' &&
        headerRes.retryAfterMs >= 5_000 &&
        headerRes.retryAfterMs <= 300_000,
      `expected structured retryAfterMs from x-ratelimit-reset, got ${headerRes.retryAfterMs}`,
    );
    assert.equal(headerRes.rateLimitResetAt, new Date(futureResetSec * 1000).toISOString());
    assert.match(headerRes.errorMessage, /rate limit/i);
    assert.doesNotMatch(headerRes.errorMessage, /Actions: Read/);

    // 8b. Body-based secondary rate-limit without x-ratelimit-remaining: 0
    let bodyFetchCount = 0;
    globalThis.fetch = async () => {
      bodyFetchCount += 1;
      return makeJsonResponse(403, {
        message: 'You have exceeded a secondary rate limit. Please wait a few minutes before you try again.',
      });
    };

    const bodyRes = await handleReleaseStatusRequest(
      { repo: 'acme/bridge', branch: 'main', workflowFile: 'release-and-deploy.yml', headSha: SHA_TARGET },
      'gh-pat',
      WORKER_VER,
    );
    assert.equal(bodyFetchCount, 1, 'rate-limit 403 (body) must NOT trigger unauthenticated fallback fetch');
    assert.equal(bodyRes.status, 'OK');
    assert.equal(bodyRes.actionsAccess, 'unavailable');
    assert.equal(bodyRes.run, null);
    assert.equal(bodyRes.retryAfterMs, 60_000);
    assert.match(bodyRes.errorMessage, /rate limit/i);
    assert.doesNotMatch(bodyRes.errorMessage, /Actions: Read/);

    // 8c. HTTP 429 with Retry-After header surfaces exact retryAfterMs backoff
    let retryAfterFetchCount = 0;
    globalThis.fetch = async () => {
      retryAfterFetchCount += 1;
      return makeJsonResponse(429, { message: 'Too Many Requests' }, { 'Retry-After': '25' });
    };

    const retryAfterRes = await handleReleaseStatusRequest(
      { repo: 'acme/bridge', branch: 'main', workflowFile: 'release-and-deploy.yml', headSha: SHA_TARGET },
      'fine-grained-pat',
      WORKER_VER,
    );
    assert.equal(retryAfterFetchCount, 1);
    assert.equal(retryAfterRes.status, 'OK');
    assert.equal(retryAfterRes.actionsAccess, 'unavailable');
    assert.equal(retryAfterRes.run, null);
    assert.equal(retryAfterRes.retryAfterMs, 25_000);
    assert.match(retryAfterRes.errorMessage, /rate limit/i);
    assert.match(retryAfterRes.errorMessage, /25s/);
    assert.doesNotMatch(retryAfterRes.errorMessage, /Actions: Read/);

    console.log('PASS: rate-limit 403/429 parses Retry-After/x-ratelimit-reset into retryAfterMs with 1 call');
  }

  // 9. includePublishedScript reads /releases/latest via githubRestFetch (zero raw.githubusercontent.com fetches)
  {
    const COMMIT_SHA = 'abcdef0123456789abcdef0123456789abcdef01';
    const seenUrls = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      seenUrls.push(u);
      assert.ok(!u.includes('raw.githubusercontent.com'), `must never fetch raw.githubusercontent.com, got ${u}`);
      if (u.includes('/actions/workflows/')) {
        return makeJsonResponse(200, {
          workflow_runs: [
            {
              id: 501,
              status: 'completed',
              conclusion: 'success',
              head_sha: SHA_TARGET,
              html_url: 'https://github.com/acme/bridge/actions/runs/501',
            },
          ],
        });
      }
      if (u === 'https://api.github.com/repos/acme/bridge/releases/latest') {
        assert.equal(init?.headers?.Authorization, 'Bearer gh-pat');
        return makeJsonResponse(200, {
          tag_name: 'v3.2.0',
          target_commitish: COMMIT_SHA,
          draft: false,
          assets: [{ name: 'gemini-bridge.user.js', state: 'uploaded' }],
        });
      }
      throw new Error(`Unexpected fetch in test 9a: ${u}`);
    };

    const pubRes = await handleReleaseStatusRequest(
      {
        repo: 'acme/bridge',
        headSha: SHA_TARGET,
        includePublishedScript: true,
      },
      'gh-pat',
      '3.2.0',
    );
    assert.equal(pubRes.status, 'OK');
    assert.equal(pubRes.publishedScriptCommitSha, COMMIT_SHA);
    assert.equal(pubRes.publishedScriptVersion, '3.2.0');
    assert.ok(seenUrls.includes('https://api.github.com/repos/acme/bridge/releases/latest'));

    // 9b. Private repo: Actions returns 403 -> /releases/latest still resolves publishedScriptVersion when asset is attached
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      const auth = init?.headers?.Authorization || init?.headers?.authorization || '';
      assert.ok(!u.includes('raw.githubusercontent.com'), `must never fetch raw.githubusercontent.com, got ${u}`);
      if (u.includes('/actions/workflows/')) {
        return makeJsonResponse(403, { message: 'Forbidden' });
      }
      if (u === 'https://api.github.com/repos/acme/private-bridge/releases/latest' && auth === 'Bearer gh-pat') {
        return makeJsonResponse(200, {
          tag_name: 'v3.2.1',
          target_commitish: 'main',
          draft: false,
          assets: [{ name: 'gemini-bridge.user.js', state: 'uploaded' }],
        });
      }
      throw new Error(`Unexpected fetch in test 9b: ${u}`);
    };

    const privRes = await handleReleaseStatusRequest(
      { repo: 'acme/private-bridge', includePublishedScript: true },
      'gh-pat',
      '3.2.1',
    );
    assert.equal(privRes.status, 'OK');
    assert.equal(privRes.actionsAccess, 'unavailable');
    assert.equal(privRes.publishedScriptVersion, '3.2.1');
    assert.equal(
      privRes.publishedScriptCommitSha,
      undefined,
      'branch-name target_commitish must not be treated as a 40-char SHA',
    );

    // 9c. Release without gemini-bridge.user.js asset does not report publishedScriptVersion
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      if (u.includes('/actions/workflows/')) {
        return makeJsonResponse(200, { workflow_runs: [] });
      }
      if (u === 'https://api.github.com/repos/acme/bridge/releases/latest') {
        return makeJsonResponse(200, {
          tag_name: 'v3.2.2',
          target_commitish: COMMIT_SHA,
          draft: false,
          assets: [{ name: 'other-file.zip', state: 'uploaded' }],
        });
      }
      throw new Error(`Unexpected fetch in test 9c: ${u}`);
    };

    const missingAssetRes = await handleReleaseStatusRequest(
      { repo: 'acme/bridge', includePublishedScript: true },
      'gh-pat',
      '3.2.1',
    );
    assert.equal(missingAssetRes.status, 'OK');
    assert.equal(missingAssetRes.publishedScriptVersion, undefined);
    assert.equal(missingAssetRes.publishedScriptCommitSha, undefined);

    console.log(
      'PASS: includePublishedScript reads /releases/latest with asset check and zero raw.githubusercontent.com fetches',
    );
  }

  // 10. Conditional If-None-Match -> 304 Not Modified echoes etag without parsing JSON body
  {
    const seenIfNoneMatch = [];
    globalThis.fetch = async (url, init = {}) => {
      if (String(url).includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      const inm = init?.headers?.['If-None-Match'] || init?.headers?.['if-none-match'] || null;
      seenIfNoneMatch.push(inm);
      if (!inm) {
        return makeJsonResponse(
          200,
          {
            workflow_runs: [
              {
                id: 601,
                status: 'in_progress',
                conclusion: null,
                head_sha: SHA_TARGET,
                html_url: 'https://github.com/acme/bridge/actions/runs/601',
              },
            ],
          },
          { ETag: 'W/"rel-601"' },
        );
      }
      return {
        ok: false,
        status: 304,
        statusText: 'Not Modified',
        headers: new Headers({ ETag: 'W/"rel-601"' }),
        async json() {
          throw new Error('304 Not Modified must never call response.json()');
        },
        async text() {
          return '';
        },
      };
    };

    const firstRes = await handleReleaseStatusRequest(
      { repo: 'acme/bridge', headSha: SHA_TARGET },
      'gh-pat',
      WORKER_VER,
    );
    assert.equal(firstRes.status, 'OK');
    assert.equal(firstRes.etag, 'W/"rel-601"');
    assert.equal(firstRes.notModified, undefined);
    assert.equal(firstRes.run?.id, 601);

    const secondRes = await handleReleaseStatusRequest(
      { repo: 'acme/bridge', headSha: SHA_TARGET, etag: firstRes.etag },
      'gh-pat',
      WORKER_VER,
    );
    assert.deepEqual(seenIfNoneMatch, [null, 'W/"rel-601"']);
    assert.equal(secondRes.status, 'OK');
    assert.equal(secondRes.workerVersion, WORKER_VER);
    assert.equal(secondRes.actionsAccess, 'ok');
    assert.equal(secondRes.notModified, true);
    assert.equal(secondRes.etag, 'W/"rel-601"');
    console.log('PASS: If-None-Match forwards ETag and 304 Not Modified returns notModified=true cleanly');
  }

  // 11. .bridge.json supplies defaultBranch and releaseWorkflow when omitted, bypassed when explicit
  {
    clearRepoBridgeConfigCache();
    let configFetches = 0;
    const seenActionsUrls = [];
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) {
        configFetches += 1;
        return makeJsonResponse(200, {
          defaultBranch: 'production',
          releaseWorkflow: 'custom-release.yml',
        });
      }
      seenActionsUrls.push(u);
      return makeJsonResponse(200, {
        workflow_runs: [
          {
            id: 777,
            status: 'completed',
            conclusion: 'success',
            head_sha: SHA_TARGET,
            html_url: 'https://github.com/custom/app/actions/runs/777',
          },
        ],
      });
    };

    const fromCfg = await handleReleaseStatusRequest({ repo: 'custom/app', headSha: SHA_TARGET }, 'gh-pat', WORKER_VER);
    assert.equal(fromCfg.status, 'OK');
    assert.equal(fromCfg.run?.id, 777);
    assert.equal(configFetches, 1);
    assert.match(seenActionsUrls[0], /\/actions\/workflows\/custom-release\.yml\/runs\?branch=production/);

    // Explicit branch + workflowFile skips .bridge.json fetch completely
    clearRepoBridgeConfigCache();
    configFetches = 0;
    seenActionsUrls.length = 0;
    const explicitRes = await handleReleaseStatusRequest(
      { repo: 'custom/app', branch: 'release', workflowFile: 'override.yaml', headSha: SHA_TARGET },
      'gh-pat',
      WORKER_VER,
    );
    assert.equal(explicitRes.status, 'OK');
    assert.equal(configFetches, 0, 'explicit branch and workflowFile must skip .bridge.json lookup');
    assert.match(seenActionsUrls[0], /\/actions\/workflows\/override\.yaml\/runs\?branch=release/);
    console.log('PASS: releaseStatus loads .bridge.json defaults when omitted and skips lookup when explicit');
  }
} finally {
  globalThis.fetch = originalFetch;
}

console.log('Release status (/api/release-status) suite: PASS');

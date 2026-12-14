#!/usr/bin/env node
/**
 * Regression Suite: Resilient Branch Merge (Pull Request 403 permission hint +
 * Contents-only direct squash fallback), POST /api/release-status (fail-closed 403,
 * ETag/304, failed step extraction), and Self-Hosting HUD Deploy Monitor + Target Branch Quick-Clear.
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

function makeJsonResponse(status, body) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText: status === 200 ? 'OK' : status === 204 ? 'No Content' : 'Error',
    async json() {
      return JSON.parse(text);
    },
    async text() {
      return text;
    },
  };
}

const BASE_SHA = '1111111111111111111111111111111111111111';
const TARGET_SHA = '2222222222222222222222222222222222222222';
const TREE_SHA = '3333333333333333333333333333333333333333';
const SQUASH_SHA = '4444444444444444444444444444444444444444';

const mergerUrl = await bundleModule('packages/edge-worker/src/modules/merger.ts');
const { handleMergeRequest, clearRepoBridgeConfigCache } = await import(mergerUrl);

const githubErrorUrl = await bundleModule('packages/edge-worker/src/utils/githubError.ts');
const { classifyGitHubError } = await import(githubErrorUrl);

const releaseStatusUrl = await bundleModule('packages/edge-worker/src/modules/releaseStatus.ts');
const { handleReleaseStatusRequest } = await import(releaseStatusUrl);

const workerEntryUrl = await bundleModule('packages/edge-worker/src/index.ts');
const { default: workerEntry } = await import(workerEntryUrl);

const deployMonitorUrl = await bundleModule('packages/userscript-hud/src/services/deployMonitor.ts');
const {
  DEPLOY_CI_HANG_WARN_MS,
  DEPLOY_TRACKING_TTL_MS,
  POST_CI_NO_BUMP_GRACE_POLLS,
  clearDeployTrackingSession,
  isSelfBridgeRepo,
  isSafeGithubRunUrl,
  evaluateDeployProgress,
  loadDeployTrackingSession,
  saveDeployTrackingSession,
} = await import(deployMonitorUrl);

const hudDeployMonitorUrl = await bundleModule('packages/userscript-hud/src/ui/hudDeployMonitor.ts');
const { initHudDeployMonitor } = await import(hudDeployMonitorUrl);

const hudMixActionUrl = await bundleModule('packages/userscript-hud/src/ui/hudMixAction.ts');
const { bindMergeAction } = await import(hudMixActionUrl);

const originalFetch = globalThis.fetch;

try {
  // 1. PR 403 error classification must explicitly name "Pull requests: Read and write"
  {
    const classified = classifyGitHubError(
      new Error('GitHub REST create PR HTTP error 403: Resource not accessible by personal access token'),
      {
        repo: 'alexanderpeschkaGit/githubgeminibridge',
        branch: 'main',
        operation: 'pull_request',
      },
    );
    assert.equal(classified.code, 'AUTH_FORBIDDEN');
    assert.match(classified.message, /Pull requests: Read and write/);
    assert.doesNotMatch(classified.message, /Contents: Read and write/);
    console.log('PASS: PR 403 error classification gives accurate Pull requests: Read and write hint');
  }

  // 2. Direct squash fallback succeeds when PR creation returns 403 and targetBranch is strictly ahead
  {
    clearRepoBridgeConfigCache();
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      const u = String(url);
      calls.push(`${method} ${u}`);

      if (method === 'GET' && u.includes('/contents/.bridge.json')) {
        return makeJsonResponse(404, { message: 'Not Found' });
      }
      if (method === 'GET' && u.includes('/compare/main...feat/self-opt')) {
        return makeJsonResponse(200, {
          status: 'ahead',
          ahead_by: 2,
          behind_by: 0,
          base_commit: { sha: BASE_SHA },
          commits: [
            {
              sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
              commit: {
                tree: { sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' },
              },
            },
            { sha: TARGET_SHA, commit: { tree: { sha: TREE_SHA } } },
          ],
          files: [{ filename: 'packages/edge-worker/src/modules/merger.ts' }],
        });
      }
      if (method === 'GET' && u.includes('/pulls?state=open')) {
        return makeJsonResponse(200, []);
      }
      if (method === 'POST' && u.endsWith('/pulls')) {
        return makeJsonResponse(403, {
          message: 'Resource not accessible by personal access token',
        });
      }
      if (method === 'GET' && u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      }
      if (method === 'POST' && u.endsWith('/git/commits')) {
        const body = JSON.parse(init.body);
        assert.equal(body.tree, TREE_SHA);
        assert.deepEqual(body.parents, [BASE_SHA]);
        return makeJsonResponse(201, { sha: SQUASH_SHA });
      }
      if (method === 'PATCH' && u.endsWith('/git/refs/heads/main')) {
        const body = JSON.parse(init.body);
        assert.equal(body.sha, SQUASH_SHA);
        assert.equal(body.force, false, 'direct squash must never force-update baseBranch');
        return makeJsonResponse(200, {
          ref: 'refs/heads/main',
          object: { sha: SQUASH_SHA },
        });
      }
      if (method === 'DELETE' && u.endsWith('/git/refs/heads/feat/self-opt')) {
        return makeJsonResponse(204, '');
      }
      throw new Error(`Unexpected fetch: ${method} ${u}`);
    };

    const res = await handleMergeRequest(
      {
        repo: 'alexanderpeschkaGit/githubgeminibridge',
        baseBranch: 'main',
        targetBranch: 'feat/self-opt',
      },
      'gh-pat',
    );
    assert.equal(res.status, 'MERGED');
    assert.equal(res.mergeMethod, 'direct_squash');
    assert.equal(res.mergeCommitOid, SQUASH_SHA);
    assert.equal(res.branchDeleted, true);
    assert.equal(res.changedFileCount, 1);
    console.log(
      'PASS: Contents-only direct squash fallback succeeds cleanly on PR 403 when targetBranch is strictly ahead',
    );
  }

  // 3. Direct squash fallback refuses to overwrite diverged baseBranch (behind_by > 0)
  {
    clearRepoBridgeConfigCache();
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      const u = String(url);
      if (method === 'GET' && u.includes('/contents/.bridge.json')) {
        return makeJsonResponse(404, { message: 'Not Found' });
      }
      if (method === 'GET' && u.includes('/compare/main...feat/stale')) {
        return makeJsonResponse(200, {
          status: 'diverged',
          ahead_by: 1,
          behind_by: 2,
          base_commit: { sha: BASE_SHA },
          files: [{ filename: 'shared/types.ts' }],
        });
      }
      if (method === 'GET' && u.includes('/pulls?state=open')) {
        return makeJsonResponse(403, {
          message: 'Resource not accessible by personal access token',
        });
      }
      throw new Error(`Should not mutate Git refs when diverged: ${method} ${u}`);
    };

    const res = await handleMergeRequest(
      {
        repo: 'alexanderpeschkaGit/githubgeminibridge',
        baseBranch: 'main',
        targetBranch: 'feat/stale',
      },
      'gh-pat',
    );
    assert.equal(res.status, 'GIT_CONFLICT');
    assert.match(res.errorMessage, /Pull requests: Read and write/);
    assert.match(res.errorMessage, /ahead by 2 commit/);
    console.log('PASS: Direct squash fallback halts safely with GIT_CONFLICT when baseBranch has diverged');
  }

  // 4. Direct squash fallback reports clear combined error when branch protection blocks direct ref update
  {
    clearRepoBridgeConfigCache();
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      const u = String(url);
      if (method === 'GET' && u.includes('/contents/.bridge.json')) {
        return makeJsonResponse(404, { message: 'Not Found' });
      }
      if (method === 'GET' && u.includes('/compare/')) {
        return makeJsonResponse(200, {
          status: 'ahead',
          ahead_by: 1,
          behind_by: 0,
          base_commit: { sha: BASE_SHA },
          commits: [{ sha: TARGET_SHA, commit: { tree: { sha: TREE_SHA } } }],
          files: [{ filename: 'shared/types.ts' }],
        });
      }
      if (method === 'GET' && u.includes('/pulls?state=open')) return makeJsonResponse(200, []);
      if (method === 'POST' && u.endsWith('/pulls')) {
        return makeJsonResponse(403, {
          message: 'Resource not accessible by personal access token',
        });
      }
      if (method === 'GET' && u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      }
      if (method === 'POST' && u.endsWith('/git/commits')) {
        return makeJsonResponse(201, { sha: SQUASH_SHA });
      }
      if (method === 'PATCH' && u.endsWith('/git/refs/heads/main')) {
        return makeJsonResponse(422, {
          message: 'Changes must be made through a pull request.',
        });
      }
      throw new Error(`Unexpected fetch: ${method} ${u}`);
    };

    const res = await handleMergeRequest(
      {
        repo: 'owner/protected-repo',
        baseBranch: 'main',
        targetBranch: 'feat/a',
      },
      'gh-pat',
    );
    assert.equal(res.status, 'ERROR');
    assert.match(res.errorMessage, /branch protection/i);
    assert.match(res.errorMessage, /Pull requests: Read and write/);
    console.log(
      'PASS: Branch protection on direct squash fallback surfaces both protection and Pull requests PAT guidance',
    );
  }

  // 5. POST /api/release-status validates inputs, fails closed on 403, extracts failed step, returns ETag, and enforces auth
  {
    const badWorkflow = await handleReleaseStatusRequest(
      {
        repo: 'alexanderpeschkaGit/githubgeminibridge',
        workflowFile: '../evil.yml',
      },
      'gh-pat',
      '3.1.1',
    );
    assert.equal(badWorkflow.status, 'ERROR');

    let forbiddenCalls = 0;
    globalThis.fetch = async (_url, init = {}) => {
      forbiddenCalls += 1;
      assert.equal(init.headers?.Authorization || init.headers?.authorization, 'Bearer gh-pat');
      return makeJsonResponse(403, {
        message: 'Resource not accessible by personal access token',
      });
    };
    const forbiddenRes = await handleReleaseStatusRequest(
      {
        repo: 'alexanderpeschkaGit/githubgeminibridge',
        branch: 'main',
        workflowFile: 'release-and-deploy.yml',
        headSha: SQUASH_SHA,
      },
      'gh-pat',
      '3.1.1',
    );
    assert.equal(forbiddenCalls, 1, '403 must fail closed in 1 call (zero unauthenticated retry)');
    assert.equal(forbiddenRes.status, 'OK');
    assert.equal(forbiddenRes.actionsAccess, 'unavailable');
    assert.match(forbiddenRes.errorMessage, /Actions: Read/);

    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      assert.equal(init.headers?.Authorization || init.headers?.authorization, 'Bearer gh-pat');
      if (u.includes('/contents/.bridge.json')) {
        return makeJsonResponse(404, { message: 'Not Found' });
      }
      if (u.includes('/actions/workflows/release-and-deploy.yml/runs')) {
        return {
          ...makeJsonResponse(200, {
            workflow_runs: [
              {
                id: 777,
                status: 'completed',
                conclusion: 'failure',
                head_sha: SQUASH_SHA,
                html_url: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/777',
                created_at: '2026-12-07T10:00:00Z',
              },
            ],
          }),
          headers: new Headers({ ETag: 'W/"rel-777"' }),
        };
      }
      if (u.includes('/actions/runs/777/jobs')) {
        return makeJsonResponse(200, {
          jobs: [
            {
              name: 'Build Userscript, Commit Bundle & Deploy Worker',
              conclusion: 'failure',
              steps: [
                { name: 'Run Regression Suite', conclusion: 'success' },
                {
                  name: 'Deploy Cloudflare Edge Worker',
                  conclusion: 'failure',
                },
              ],
            },
          ],
        });
      }
      throw new Error(`Unexpected release-status fetch: ${u}`);
    };

    const routeRes = await workerEntry.fetch(
      new Request('https://worker.test/api/release-status', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer test-secret',
        },
        body: JSON.stringify({
          repo: 'alexanderpeschkaGit/githubgeminibridge',
          headSha: SQUASH_SHA,
        }),
      }),
      { WORKER_SECRET: 'test-secret', GITHUB_PAT: 'gh-pat' },
    );
    assert.equal(routeRes.status, 200);
    const data = await routeRes.json();
    assert.equal(data.status, 'OK');
    assert.equal(data.actionsAccess, 'ok');
    assert.equal(data.etag, 'W/"rel-777"');
    assert.ok(data.workerVersion);
    assert.equal(data.run.id, 777);
    assert.equal(data.run.failedStepName, 'Deploy Cloudflare Edge Worker');
    assert.equal(data.run.htmlUrl, 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/777');
    console.log(
      'PASS: POST /api/release-status fails closed on 403, returns ETag and failed step name, and enforces auth',
    );
  }

  // 6. Self-Deploy Monitor scoping, safe URL check, and rollout state machine
  {
    assert.equal(isSelfBridgeRepo('alexanderpeschkaGit/githubgeminibridge'), true);
    assert.equal(isSelfBridgeRepo('githubgeminibridge', 'ALEXANDERPESCHKAGIT'), true);
    assert.equal(isSelfBridgeRepo('otheruser/githubgeminibridge'), false);
    assert.equal(isSelfBridgeRepo('alexanderpeschkaGit/other-repo'), false);

    assert.equal(isSafeGithubRunUrl('https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/1'), true);
    assert.equal(isSafeGithubRunUrl('javascript:alert(1)'), false);
    assert.equal(isSafeGithubRunUrl('https://evil.example.com/actions/runs/1'), false);

    const ready = evaluateDeployProgress({
      ciRun: {
        id: 1,
        status: 'completed',
        conclusion: 'success',
        headSha: SQUASH_SHA,
        htmlUrl: 'https://github.com/a/b/actions/runs/1',
      },
      actionsAccess: 'ok',
      liveWorkerVersion: '3.1.2',
      publishedScriptVersion: '3.1.2',
      runningScriptVersion: '3.1.1',
      baselineWorkerVersion: '3.1.1',
      baselineScriptVersion: '3.1.1',
      mergeCommitOid: SQUASH_SHA,
      watching: true,
    });
    assert.equal(ready.phase, 'ready');
    assert.equal(ready.shouldStopPolling, true);
    assert.equal(ready.hasNewPublishedScript, true);

    const failed = evaluateDeployProgress({
      ciRun: {
        id: 2,
        status: 'completed',
        conclusion: 'failure',
        headSha: SQUASH_SHA,
        htmlUrl: 'https://github.com/a/b/actions/runs/2',
        failedStepName: 'Deploy Cloudflare Edge Worker',
      },
      actionsAccess: 'ok',
      liveWorkerVersion: '3.1.1',
      publishedScriptVersion: '3.1.1',
      runningScriptVersion: '3.1.1',
      baselineWorkerVersion: '3.1.1',
      baselineScriptVersion: '3.1.1',
      mergeCommitOid: SQUASH_SHA,
      watching: true,
    });
    assert.equal(failed.phase, 'failed');
    assert.equal(failed.shouldStopPolling, true);
    assert.match(failed.summaryMessage, /Deploy Cloudflare Edge Worker/);

    // 6b. Stale running HUD (3.1.13) with baseline 3.1.14 must stay watching while Worker is 3.1.15 and CDN lags at 3.1.14
    const staleHudLaggingCdn = evaluateDeployProgress({
      ciRun: {
        id: 3,
        status: 'completed',
        conclusion: 'success',
        headSha: SQUASH_SHA,
        htmlUrl: 'https://github.com/a/b/actions/runs/3',
      },
      actionsAccess: 'ok',
      liveWorkerVersion: '3.1.15',
      publishedScriptVersion: '3.1.14',
      runningScriptVersion: '3.1.13',
      baselineWorkerVersion: '3.1.14',
      baselineScriptVersion: '3.1.14',
      mergeCommitOid: SQUASH_SHA,
      watching: true,
    });
    assert.equal(
      staleHudLaggingCdn.phase,
      'watching',
      'lagging CDN at baseline must not conclude ready on stale local HUD',
    );
    assert.equal(staleHudLaggingCdn.shouldStopPolling, false);
    assert.match(staleHudLaggingCdn.summaryMessage, /waiting for GitHub Release asset/i);

    const staleHudCaughtUp = evaluateDeployProgress({
      ciRun: {
        id: 3,
        status: 'completed',
        conclusion: 'success',
        headSha: SQUASH_SHA,
        htmlUrl: 'https://github.com/a/b/actions/runs/3',
      },
      actionsAccess: 'ok',
      liveWorkerVersion: '3.1.15',
      publishedScriptVersion: '3.1.15',
      runningScriptVersion: '3.1.13',
      baselineWorkerVersion: '3.1.14',
      baselineScriptVersion: '3.1.14',
      mergeCommitOid: SQUASH_SHA,
      watching: true,
    });
    assert.equal(staleHudCaughtUp.phase, 'ready');
    assert.equal(staleHudCaughtUp.shouldStopPolling, true);

    // 6c. In-progress CI must NOT conclude ready even if versions appear higher
    const ciStillRunning = evaluateDeployProgress({
      ciRun: {
        id: 4,
        status: 'in_progress',
        conclusion: null,
        headSha: SQUASH_SHA,
        htmlUrl: 'https://github.com/a/b/actions/runs/4',
      },
      actionsAccess: 'ok',
      liveWorkerVersion: '3.1.15',
      publishedScriptVersion: '3.1.15',
      runningScriptVersion: '3.1.14',
      baselineWorkerVersion: '3.1.14',
      baselineScriptVersion: '3.1.14',
      mergeCommitOid: SQUASH_SHA,
      watching: true,
    });
    assert.equal(ciStillRunning.phase, 'watching', 'in-progress CI must never prematurely declare ready');
    assert.equal(ciStillRunning.shouldStopPolling, false);

    // 6d. Post-CI no-bump convergence respects expectedBump & POST_CI_NO_BUMP_GRACE_POLLS
    assert.equal(POST_CI_NO_BUMP_GRACE_POLLS, 2);
    const postCiBaseInput = {
      ciRun: {
        id: 5,
        status: 'completed',
        conclusion: 'success',
        headSha: SQUASH_SHA,
        htmlUrl: 'https://github.com/a/b/actions/runs/5',
      },
      actionsAccess: 'ok',
      liveWorkerVersion: '3.1.14',
      publishedScriptVersion: '3.1.14',
      runningScriptVersion: '3.1.14',
      baselineWorkerVersion: '3.1.14',
      baselineScriptVersion: '3.1.14',
      mergeCommitOid: SQUASH_SHA,
      watching: true,
    };

    const minorWaiting = evaluateDeployProgress({
      ...postCiBaseInput,
      expectedBump: 'minor',
      postCiStablePolls: 5,
    });
    assert.equal(
      minorWaiting.phase,
      'watching',
      'explicit minor bump must keep watching when versions have not advanced',
    );
    assert.equal(minorWaiting.shouldStopPolling, false);
    assert.match(minorWaiting.summaryMessage, /waiting for Worker v3\.1\.14 & userscript CDN propagation/);

    const autoGraceZero = evaluateDeployProgress({
      ...postCiBaseInput,
      expectedBump: 'auto',
      postCiStablePolls: 0,
    });
    assert.equal(autoGraceZero.phase, 'watching', 'auto bump inside grace window must keep watching');
    assert.equal(autoGraceZero.shouldStopPolling, false);

    const autoGraceOne = evaluateDeployProgress({
      ...postCiBaseInput,
      expectedBump: 'auto',
      postCiStablePolls: 1,
    });
    assert.equal(autoGraceOne.phase, 'watching', 'auto bump still below grace threshold must keep watching');
    assert.equal(autoGraceOne.shouldStopPolling, false);

    const autoGraceMet = evaluateDeployProgress({
      ...postCiBaseInput,
      expectedBump: 'auto',
      postCiStablePolls: POST_CI_NO_BUMP_GRACE_POLLS,
    });
    assert.equal(autoGraceMet.phase, 'ready', 'auto bump concludes ready once grace polls pass with stable versions');
    assert.equal(autoGraceMet.shouldStopPolling, true);
    assert.match(autoGraceMet.summaryMessage, /no version bump/);

    const explicitNoBump = evaluateDeployProgress({
      ...postCiBaseInput,
      expectedBump: 'none',
      postCiStablePolls: 0,
    });
    assert.equal(explicitNoBump.phase, 'ready', 'explicit no-bump concludes ready immediately on CI success');
    assert.equal(explicitNoBump.shouldStopPolling, true);
    assert.match(explicitNoBump.summaryMessage, /no version bump/);

    // 6e. Live Worker ahead of lagging CDN HUD must NOT show green checkmark on stale HUD
    const idleWorkerAhead = evaluateDeployProgress({
      ciRun: {
        id: 6,
        status: 'completed',
        conclusion: 'success',
        headSha: SQUASH_SHA,
        htmlUrl: 'https://github.com/a/b/actions/runs/6',
      },
      actionsAccess: 'ok',
      liveWorkerVersion: '3.2.0',
      publishedScriptVersion: '3.1.16',
      runningScriptVersion: '3.1.16',
      baselineWorkerVersion: '',
      baselineScriptVersion: '',
      mergeCommitOid: '',
      watching: false,
    });
    assert.equal(idleWorkerAhead.workerBadgeText, 'Worker: v3.2.0 ✓');
    assert.equal(idleWorkerAhead.workerBadgeTone, 'success');
    assert.equal(idleWorkerAhead.hudBadgeText, 'HUD: v3.1.16 (behind)');
    assert.equal(idleWorkerAhead.hudBadgeTone, 'warn');
    assert.match(idleWorkerAhead.summaryMessage, /Worker v3\.2\.0 is live.*still v3\.1\.16/i);

    const watchingWorkerAhead = evaluateDeployProgress({
      ciRun: {
        id: 6,
        status: 'completed',
        conclusion: 'success',
        headSha: SQUASH_SHA,
        htmlUrl: 'https://github.com/a/b/actions/runs/6',
      },
      actionsAccess: 'ok',
      liveWorkerVersion: '3.2.0',
      publishedScriptVersion: '3.1.16',
      runningScriptVersion: '3.1.16',
      baselineWorkerVersion: '3.1.16',
      baselineScriptVersion: '3.1.16',
      mergeCommitOid: SQUASH_SHA,
      watching: true,
    });
    assert.equal(watchingWorkerAhead.hudBadgeText, 'HUD: v3.1.16 ⏳');
    assert.equal(watchingWorkerAhead.hudBadgeTone, 'info');

    console.log(
      'PASS: Self-Deploy Monitor scoping, safe link validation, stale HUD/CDN gating, and bump grace transitions verified',
    );
  }

  // 7. HUD Deploy Monitor DOM visibility gating, polling completion -> update banner handoff, and Target Branch quick-clear
  {
    const makeEl = (tag = 'div') => {
      const el = {
        tagName: tag.toUpperCase(),
        className: '',
        textContent: '',
        value: '',
        title: '',
        disabled: false,
        type: '',
        style: {},
        attrs: {},
        children: [],
        listeners: {},
        appendChild(child) {
          this.children.push(child);
          return child;
        },
        setAttribute(k, v) {
          this.attrs[k] = String(v);
        },
        getAttribute(k) {
          return this.attrs[k] ?? null;
        },
        addEventListener(type, fn) {
          this.listeners[type] = this.listeners[type] || [];
          this.listeners[type].push(fn);
        },
        click() {
          if (typeof this.onclick === 'function') this.onclick();
        },
      };
      return el;
    };

    const findAll = (root, predicate, acc = []) => {
      if (!root) return acc;
      if (predicate(root)) acc.push(root);
      for (const child of root.children || []) findAll(child, predicate, acc);
      return acc;
    };
    const findByClass = (root, cls) =>
      findAll(root, (el) =>
        String(el.className || '')
          .split(/\s+/)
          .includes(cls),
      )[0];
    const findButtonByText = (root, text) =>
      findAll(root, (el) => el.tagName === 'BUTTON' && String(el.textContent || '').includes(text))[0];
    const findPillByPrefix = (root, prefix) =>
      findAll(
        root,
        (el) =>
          String(el.className || '')
            .split(/\s+/)
            .includes('hud-deploy-pill') && String(el.textContent || '').startsWith(prefix),
      )[0];

    const prevDocument = globalThis.document;
    const prevGmGet = globalThis.GM_getValue;
    const prevGmSet = globalThis.GM_setValue;
    const gmStore = new Map();
    globalThis.document = { createElement: (tag) => makeEl(tag) };
    globalThis.GM_getValue = (key, fallback) => (gmStore.has(key) ? gmStore.get(key) : fallback);
    globalThis.GM_setValue = (key, value) => {
      gmStore.set(key, value);
    };

    try {
      const deployMonitorSlot = makeEl('div');
      const repoInput = makeEl('input');
      const ownerInput = makeEl('input');
      const branchInput = makeEl('input');
      const targetBranchInput = makeEl('input');
      const targetBranchClearBtn = makeEl('button');
      const mergeBranchBtn = makeEl('button');

      repoInput.value = 'other-repo';
      ownerInput.value = 'alexanderpeschkaGit';
      branchInput.value = 'main';
      targetBranchInput.value = 'feat/test';

      const config = {
        workerUrl: 'https://worker.test',
        workerSecret: 'secret',
        owner: 'alexanderpeschkaGit',
        repo: 'other-repo',
        branch: 'main',
        targetBranch: 'feat/test',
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

      const detectedUpdates = [];
      const monitor = initHudDeployMonitor({
        dom: { deployMonitorSlot, repoInput, ownerInput },
        config,
        onScriptUpdateDetected: (ver) => detectedUpdates.push(ver),
        fetchReleaseStatus: async () => ({
          status: 'OK',
          workerVersion: '3.1.2',
          actionsAccess: 'ok',
          run: {
            id: 101,
            status: 'completed',
            conclusion: 'success',
            headSha: SQUASH_SHA,
            htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/101',
          },
        }),
        fetchWorkerHealth: async () => ({ status: 'ok', version: '3.1.2' }),
        fetchScriptVersion: async () => '3.1.2',
        getRunningVersion: () => '3.1.1',
        initialDelayMs: 5,
        pollIntervalMs: 5,
        maxPolls: 3,
      });

      // Hidden for other repos
      assert.equal(deployMonitorSlot.style.display, 'none');

      // Visible when switched to githubgeminibridge
      config.repo = 'githubgeminibridge';
      repoInput.value = 'githubgeminibridge';
      assert.equal(monitor.syncVisibility(), true);
      assert.equal(deployMonitorSlot.style.display, 'block');

      // Start tracking & wait for quick poll to converge to ready + notify update banner
      monitor.startTracking({ mergeCommitOid: SQUASH_SHA });
      assert.equal(monitor.isPolling(), true);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(monitor.isPolling(), false, 'polling should auto-stop once Worker & userscript are ready');
      assert.deepEqual(detectedUpdates, ['3.1.2']);

      // 7b. Mid-flight stopPolling() and repo switch during async checkNow() must abort without mutating DOM or notifying
      let resolvePendingHealth;
      const raceSlot = makeEl('div');
      const raceRepoInput = makeEl('input');
      const raceOwnerInput = makeEl('input');
      raceRepoInput.value = 'githubgeminibridge';
      raceOwnerInput.value = 'alexanderpeschkaGit';
      const raceConfig = { ...config, repo: 'githubgeminibridge' };
      const raceUpdates = [];
      const raceMonitor = initHudDeployMonitor({
        dom: {
          deployMonitorSlot: raceSlot,
          repoInput: raceRepoInput,
          ownerInput: raceOwnerInput,
        },
        config: raceConfig,
        onScriptUpdateDetected: (ver) => raceUpdates.push(ver),
        fetchReleaseStatus: async () => ({
          status: 'OK',
          workerVersion: '3.1.16',
          actionsAccess: 'ok',
          run: {
            id: 202,
            status: 'completed',
            conclusion: 'success',
            headSha: SQUASH_SHA,
            htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/202',
          },
        }),
        fetchWorkerHealth: () =>
          new Promise((resolve) => {
            resolvePendingHealth = resolve;
          }),
        fetchScriptVersion: async () => '3.1.16',
        getRunningVersion: () => '3.1.14',
        initialDelayMs: 5,
        pollIntervalMs: 5,
        maxPolls: 5,
      });

      const pendingCheck = raceMonitor.checkNow();
      // Cancel via stopPolling while fetchWorkerHealth is still in flight
      raceMonitor.stopPolling('⏹️ Cancelled by test');
      const cardEl = findByClass(raceSlot, 'hud-deploy-monitor');
      const msgEl = findByClass(cardEl, 'hud-deploy-msg');
      assert.equal(msgEl.textContent, '⏹️ Cancelled by test');
      resolvePendingHealth({ status: 'ok', version: '3.1.16' });
      await pendingCheck;
      assert.equal(
        msgEl.textContent,
        '⏹️ Cancelled by test',
        'stale in-flight check must not overwrite cancelled message',
      );
      assert.deepEqual(raceUpdates, [], 'stale in-flight check must not emit onScriptUpdateDetected');

      // Repo switch mid-flight during checkNow() also aborts silently
      let resolveSwitchHealth;
      const switchSlot = makeEl('div');
      const switchRepoInput = makeEl('input');
      const switchOwnerInput = makeEl('input');
      switchRepoInput.value = 'githubgeminibridge';
      switchOwnerInput.value = 'alexanderpeschkaGit';
      const switchConfig = { ...config, repo: 'githubgeminibridge' };
      const switchUpdates = [];
      const switchMonitor = initHudDeployMonitor({
        dom: {
          deployMonitorSlot: switchSlot,
          repoInput: switchRepoInput,
          ownerInput: switchOwnerInput,
        },
        config: switchConfig,
        onScriptUpdateDetected: (ver) => switchUpdates.push(ver),
        fetchReleaseStatus: async () => ({
          status: 'OK',
          workerVersion: '3.1.17',
          actionsAccess: 'ok',
          run: null,
        }),
        fetchWorkerHealth: () =>
          new Promise((resolve) => {
            resolveSwitchHealth = resolve;
          }),
        fetchScriptVersion: async () => '3.1.17',
        getRunningVersion: () => '3.1.14',
      });
      const initialSwitchMsg = findByClass(switchSlot, 'hud-deploy-msg').textContent;
      const switchCheck = switchMonitor.checkNow();
      switchConfig.repo = 'other-repo';
      switchRepoInput.value = 'other-repo';
      assert.equal(switchMonitor.syncVisibility(), false);
      resolveSwitchHealth({ status: 'ok', version: '3.1.17' });
      await switchCheck;
      assert.equal(
        findByClass(switchSlot, 'hud-deploy-msg').textContent,
        initialSwitchMsg,
        'repo switch mid-flight must not mutate message',
      );
      assert.deepEqual(switchUpdates, [], 'repo switch mid-flight must not emit update callback');

      // 7c. Baseline script version seeds from lastPublishedScriptVersion across startTracking
      let seedPollStep = 0;
      const seedSlot = makeEl('div');
      const seedMonitor = initHudDeployMonitor({
        dom: { deployMonitorSlot: seedSlot, repoInput, ownerInput },
        config,
        fetchReleaseStatus: async () => ({
          status: 'OK',
          workerVersion: seedPollStep === 0 ? '3.1.14' : '3.1.15',
          actionsAccess: 'ok',
          run: {
            id: 303,
            status: 'completed',
            conclusion: 'success',
            headSha: SQUASH_SHA,
            htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/303',
          },
        }),
        fetchWorkerHealth: async () => ({
          status: 'ok',
          version: seedPollStep === 0 ? '3.1.14' : '3.1.15',
        }),
        fetchScriptVersion: async () => (seedPollStep < 2 ? '3.1.14' : '3.1.15'),
        getRunningVersion: () => '3.1.13',
        initialDelayMs: 5,
        pollIntervalMs: 5,
        maxPolls: 5,
      });
      await seedMonitor.checkNow(); // populates lastLiveWorkerVersion=3.1.14, lastPublishedScriptVersion=3.1.14
      seedPollStep = 1; // Worker advances to 3.1.15 while CDN still serves 3.1.14
      seedMonitor.startTracking({
        mergeCommitOid: SQUASH_SHA,
        expectedBump: 'patch',
      });
      await new Promise((r) => setTimeout(r, 12));
      assert.equal(
        seedMonitor.isPolling(),
        true,
        'seeded 3.1.14 script baseline keeps polling while CDN lags at 3.1.14',
      );
      seedPollStep = 2; // CDN catches up to 3.1.15
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(seedMonitor.isPolling(), false, 'polling stops once CDN catches up to 3.1.15');

      // 7d. Target Branch quick-clear resets ERROR status, lastErrors, uses live branchInput.value, and resets OID state
      branchInput.value = 'release/v3';
      config.branch = 'main';
      config.targetBranch = 'feat/test';
      targetBranchInput.value = 'feat/test';
      const state = {
        headOid: BASE_SHA,
        targetHeadOid: TARGET_SHA,
        targetHeadBranch: 'feat/test',
        lastMixStats: null,
        status: 'ERROR',
        statusMessage: '❌ Merge failed',
        retryCount: 0,
        lastErrors: [
          {
            file: 'src/a.ts',
            line: 1,
            stage: 'CUSTOM_RULE',
            message: 'prior error',
          },
        ],
        harvestedPatches: [],
        continuationQueue: [],
      };
      const updates = [];
      bindMergeAction({
        dom: {
          branchInput,
          targetBranchInput,
          targetBranchClearBtn,
          mergeBranchBtn,
          repoInput,
          ownerInput,
        },
        config,
        state,
        updateState: (partial) => {
          Object.assign(state, partial);
          updates.push(partial);
        },
      });
      targetBranchClearBtn.onclick();
      assert.equal(config.targetBranch, '');
      assert.equal(targetBranchInput.value, '');
      assert.equal(state.targetHeadOid, '');
      assert.equal(state.status, 'IDLE', 'clearing Target Branch must reset ERROR status to IDLE');
      assert.deepEqual(state.lastErrors, [], 'clearing Target Branch must clear stale lastErrors');
      assert.match(state.statusMessage, /"release\/v3"/, 'clearing Target Branch must use live branchInput.value');
      assert.equal(targetBranchClearBtn.style.display, 'none');
      assert.equal(mergeBranchBtn.disabled, true);
      assert.ok(updates.length > 0);

      // 7e. Uncached releaseData.publishedScriptVersion overrides stale main CDN version and forwards commitSha
      const apiSlot = makeEl('div');
      const apiEvents = [];
      let receivedIncludePublished = false;
      const apiMonitor = initHudDeployMonitor({
        dom: { deployMonitorSlot: apiSlot, repoInput, ownerInput },
        config,
        onScriptUpdateDetected: (ver, sha) => apiEvents.push({ ver, sha }),
        fetchReleaseStatus: async (_cfg, req) => {
          receivedIncludePublished = req?.includePublishedScript === true;
          return {
            status: 'OK',
            workerVersion: '3.2.0',
            actionsAccess: 'ok',
            publishedScriptVersion: '3.2.0',
            publishedScriptCommitSha: SQUASH_SHA,
            run: {
              id: 404,
              status: 'completed',
              conclusion: 'success',
              headSha: SQUASH_SHA,
              htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/404',
            },
          };
        },
        fetchWorkerHealth: async () => ({ status: 'ok', version: '3.2.0' }),
        fetchScriptVersion: async () => '3.1.16', // Stale 5m Fastly CDN response
        getRunningVersion: () => '3.1.16',
      });
      await apiMonitor.checkNow();
      assert.equal(receivedIncludePublished, true);
      assert.deepEqual(apiEvents, [{ ver: '3.2.0', sha: SQUASH_SHA }]);
      const apiHudPill = findPillByPrefix(apiSlot, 'HUD:');
      assert.ok(apiHudPill, 'HUD pill must exist inside collapsible body');
      assert.equal(apiHudPill.textContent, 'HUD: ⬆ v3.2.0');
      const apiSummaryPill = findPillByPrefix(apiSlot, 'Deploy:');
      assert.equal(apiSummaryPill.textContent, 'Deploy: ⬆ v3.2.0');
      assert.equal(apiSummaryPill.className, 'hud-deploy-pill warn');

      // 7f. evaluateDeployProgress stuck-CI (> 5m), post-update pubVer > liveVer watching status, and idle sync @shortSha
      assert.equal(DEPLOY_CI_HANG_WARN_MS, 5 * 60 * 1000);
      assert.equal(DEPLOY_TRACKING_TTL_MS, 10 * 60 * 1000);
      const createdAtIso = '2026-12-08T10:00:00Z';
      const stuckNowMs = Date.parse(createdAtIso) + 6 * 60 * 1000;
      const stuckCiEval = evaluateDeployProgress({
        ciRun: {
          id: 505,
          status: 'in_progress',
          conclusion: null,
          headSha: SQUASH_SHA,
          htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/505',
          createdAt: createdAtIso,
        },
        actionsAccess: 'ok',
        liveWorkerVersion: '3.3.0',
        publishedScriptVersion: '3.3.1',
        runningScriptVersion: '3.3.1',
        baselineWorkerVersion: '3.3.0',
        baselineScriptVersion: '3.3.0',
        mergeCommitOid: SQUASH_SHA,
        watching: true,
        nowMs: stuckNowMs,
      });
      assert.equal(stuckCiEval.phase, 'watching');
      assert.equal(stuckCiEval.ciBadgeText, 'CI: 6m ⏳');
      assert.equal(stuckCiEval.ciBadgeTone, 'warn');
      assert.equal(stuckCiEval.compactBadgeText, 'Deploy: CI 6m ⏳');
      assert.equal(stuckCiEval.compactBadgeTone, 'warn');
      assert.equal(stuckCiEval.shouldAutoExpand, true);
      assert.equal(stuckCiEval.workerBadgeText, 'Worker: v3.3.0 ⏳');
      assert.match(stuckCiEval.summaryMessage, /running for 6m.*Worker deploy may be stuck/i);

      const postUpdateMidCiEval = evaluateDeployProgress({
        ciRun: {
          id: 506,
          status: 'in_progress',
          conclusion: null,
          headSha: SQUASH_SHA,
          htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/506',
          createdAt: createdAtIso,
        },
        actionsAccess: 'ok',
        liveWorkerVersion: '3.3.0',
        publishedScriptVersion: '3.3.1',
        runningScriptVersion: '3.3.1',
        baselineWorkerVersion: '',
        baselineScriptVersion: '',
        mergeCommitOid: '',
        watching: false,
        nowMs: Date.parse(createdAtIso) + 60 * 1000,
      });
      assert.equal(
        postUpdateMidCiEval.phase,
        'watching',
        'non-polling check during active CI must return watching phase',
      );
      assert.equal(postUpdateMidCiEval.shouldStopPolling, false);
      assert.equal(postUpdateMidCiEval.shouldAutoExpand, true, 'version skew during CI must set shouldAutoExpand');
      assert.equal(postUpdateMidCiEval.workerBadgeText, 'Worker: v3.3.0 ⏳');
      assert.equal(postUpdateMidCiEval.hudBadgeText, 'HUD: v3.3.1 ✓');
      assert.match(
        postUpdateMidCiEval.summaryMessage,
        /HUD v3\.3\.1 published — waiting for Worker v3\.3\.0 → v3\.3\.1 deploy/,
      );

      const idleSyncWithSha = evaluateDeployProgress({
        ciRun: {
          id: 507,
          status: 'completed',
          conclusion: 'success',
          headSha: SQUASH_SHA,
          htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/507',
        },
        actionsAccess: 'ok',
        liveWorkerVersion: '3.3.1',
        publishedScriptVersion: '3.3.1',
        runningScriptVersion: '3.3.1',
        baselineWorkerVersion: '',
        baselineScriptVersion: '',
        mergeCommitOid: '',
        watching: false,
      });
      assert.equal(idleSyncWithSha.phase, 'idle');
      assert.equal(idleSyncWithSha.compactBadgeText, 'Deploy: sync ✓');
      assert.equal(idleSyncWithSha.compactBadgeTone, 'success');
      assert.equal(idleSyncWithSha.shouldAutoExpand, false, 'routine in-sync idle check must stay collapsed');
      assert.equal(idleSyncWithSha.workerBadgeText, 'Worker: v3.3.1 ✓');
      assert.equal(idleSyncWithSha.workerBadgeTone, 'success');
      assert.equal(idleSyncWithSha.hudBadgeText, 'HUD: v3.3.1 ✓');
      assert.match(idleSyncWithSha.summaryMessage, /Self-deploy in sync \(Worker & HUD v3\.3\.1 · CI @4444444\)/);

      const idleSkewEval = evaluateDeployProgress({
        ciRun: null,
        actionsAccess: 'ok',
        liveWorkerVersion: '3.3.2',
        publishedScriptVersion: '3.3.1',
        runningScriptVersion: '3.3.1',
        baselineWorkerVersion: '',
        baselineScriptVersion: '',
        mergeCommitOid: '',
        watching: false,
      });
      assert.equal(idleSkewEval.compactBadgeText, 'Deploy: skew ⚠');
      assert.equal(idleSkewEval.compactBadgeTone, 'warn');
      assert.equal(idleSkewEval.shouldAutoExpand, true);

      // 7g. Persisted tracking session reload recovery & deferred onScriptUpdateDetected until Worker catches up
      saveDeployTrackingSession({
        mergeCommitOid: SQUASH_SHA,
        baselineWorkerVersion: '3.3.0',
        baselineScriptVersion: '3.3.0',
        expectedBump: 'patch',
        startedAt: Date.now() - DEPLOY_TRACKING_TTL_MS - 1000,
      });
      assert.equal(loadDeployTrackingSession(), null, 'expired tracking session beyond TTL must be cleared');

      let deferredStep = 0;
      const deferredSlot = makeEl('div');
      const deferredUpdates = [];
      const deferredMonitor = initHudDeployMonitor({
        dom: { deployMonitorSlot: deferredSlot, repoInput, ownerInput },
        config,
        onScriptUpdateDetected: (ver, sha) => deferredUpdates.push({ ver, sha }),
        fetchReleaseStatus: async () => ({
          status: 'OK',
          workerVersion: deferredStep === 0 ? '3.3.0' : '3.3.1',
          actionsAccess: 'ok',
          publishedScriptVersion: '3.3.1',
          publishedScriptCommitSha: SQUASH_SHA,
          run: {
            id: 606,
            status: deferredStep === 0 ? 'in_progress' : 'completed',
            conclusion: deferredStep === 0 ? null : 'success',
            headSha: SQUASH_SHA,
            htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/606',
          },
        }),
        fetchWorkerHealth: async () => ({
          status: 'ok',
          version: deferredStep === 0 ? '3.3.0' : '3.3.1',
        }),
        fetchScriptVersion: async () => '3.3.1',
        getRunningVersion: () => '3.3.0',
        initialDelayMs: 5,
        pollIntervalMs: 10,
        maxPolls: 6,
      });

      deferredMonitor.startTracking({
        mergeCommitOid: SQUASH_SHA,
        expectedBump: 'patch',
      });
      const persistedAfterStart = loadDeployTrackingSession();
      assert.ok(persistedAfterStart, 'startTracking must persist active tracking session');
      assert.equal(persistedAfterStart.mergeCommitOid, SQUASH_SHA);
      assert.equal(persistedAfterStart.expectedBump, 'patch');

      await new Promise((r) => setTimeout(r, 12));
      assert.equal(deferredMonitor.isPolling(), true);
      assert.deepEqual(
        deferredUpdates,
        [],
        'onScriptUpdateDetected must wait while CI is in_progress and liveWorkerVersion < publishedScriptVersion',
      );

      // Simulate page reload after installing userscript v3.3.1 while persisted session is still active
      const reloadSlot = makeEl('div');
      const reloadMonitor = initHudDeployMonitor({
        dom: { deployMonitorSlot: reloadSlot, repoInput, ownerInput },
        config,
        fetchReleaseStatus: async () => ({
          status: 'OK',
          workerVersion: deferredStep === 0 ? '3.3.0' : '3.3.1',
          actionsAccess: 'ok',
          publishedScriptVersion: '3.3.1',
          run: {
            id: 606,
            status: deferredStep === 0 ? 'in_progress' : 'completed',
            conclusion: deferredStep === 0 ? null : 'success',
            headSha: SQUASH_SHA,
            htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/606',
          },
        }),
        fetchWorkerHealth: async () => ({
          status: 'ok',
          version: deferredStep === 0 ? '3.3.0' : '3.3.1',
        }),
        fetchScriptVersion: async () => '3.3.1',
        getRunningVersion: () => '3.3.1',
        initialDelayMs: 5,
        pollIntervalMs: 10,
        maxPolls: 6,
      });
      assert.equal(
        reloadMonitor.isPolling(),
        true,
        'reloaded HUD must auto-resume polling from persisted tracking session',
      );

      // Advance Worker to 3.3.1 and CI to completed
      deferredStep = 1;
      await new Promise((r) => setTimeout(r, 35));
      assert.equal(deferredMonitor.isPolling(), false, 'polling concludes once Worker catches up and CI completes');
      assert.equal(reloadMonitor.isPolling(), false, 'reloaded monitor also concludes once Worker catches up');
      assert.deepEqual(
        deferredUpdates,
        [{ ver: '3.3.1', sha: SQUASH_SHA }],
        'onScriptUpdateDetected fires once Worker deploy finishes',
      );
      assert.equal(loadDeployTrackingSession(), null, 'persisted tracking session is cleared upon completion');
      clearDeployTrackingSession();

      // 7h. Non-polling active-CI Worker badge, mid-CI auto-promotion convergence, and repo-switch session preservation
      const activeCiSameVer = evaluateDeployProgress({
        ciRun: {
          id: 701,
          status: 'in_progress',
          conclusion: null,
          headSha: SQUASH_SHA,
          htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/701',
        },
        actionsAccess: 'ok',
        liveWorkerVersion: '3.3.0',
        publishedScriptVersion: '3.3.0',
        runningScriptVersion: '3.3.0',
        baselineWorkerVersion: '',
        baselineScriptVersion: '',
        mergeCommitOid: '',
        watching: false,
      });
      assert.equal(activeCiSameVer.phase, 'watching');
      assert.equal(activeCiSameVer.workerBadgeTone, 'info', 'active CI must use neutral info tone for Worker badge');
      assert.ok(
        !activeCiSameVer.workerBadgeText.includes('✓'),
        'non-polling check during active CI must never show green checkmark on Worker badge',
      );

      // Unpolled checkNow() mid-CI with pub > live must defer banner, auto-promote with baselineScriptVersion = live, and converge cleanly
      clearDeployTrackingSession();
      let promoStep = 0;
      const promoSlot = makeEl('div');
      const promoUpdates = [];
      const promoMonitor = initHudDeployMonitor({
        dom: { deployMonitorSlot: promoSlot, repoInput, ownerInput },
        config,
        onScriptUpdateDetected: (ver, sha) => promoUpdates.push({ ver, sha }),
        fetchReleaseStatus: async () => ({
          status: 'OK',
          workerVersion: promoStep === 0 ? '3.3.0' : '3.3.1',
          actionsAccess: 'ok',
          publishedScriptVersion: '3.3.1',
          publishedScriptCommitSha: SQUASH_SHA,
          run: {
            id: 702,
            status: promoStep === 0 ? 'in_progress' : 'completed',
            conclusion: promoStep === 0 ? null : 'success',
            headSha: SQUASH_SHA,
            htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/702',
          },
        }),
        fetchWorkerHealth: async () => ({
          status: 'ok',
          version: promoStep === 0 ? '3.3.0' : '3.3.1',
        }),
        fetchScriptVersion: async () => '3.3.1',
        getRunningVersion: () => '3.3.0',
        initialDelayMs: 5,
        pollIntervalMs: 10,
        maxPolls: 6,
      });
      await promoMonitor.checkNow();
      assert.equal(promoMonitor.isPolling(), true, 'unpolled mid-CI checkNow() must auto-promote to polling');
      assert.deepEqual(
        promoUpdates,
        [],
        'initial unpolled mid-CI checkNow() must defer onScriptUpdateDetected until Worker catches up',
      );
      promoStep = 1;
      await new Promise((r) => setTimeout(r, 35));
      assert.equal(
        promoMonitor.isPolling(),
        false,
        'auto-promoted mid-CI monitor must conclude cleanly without hanging until timeout',
      );
      assert.equal(promoSlot.children[0].className, 'hud-deploy-monitor ready');
      assert.deepEqual(promoUpdates, [{ ver: '3.3.1', sha: SQUASH_SHA }]);

      // Temporarily switching repo away and back preserves persisted session and resumes polling; explicit stopPolling clears it
      clearDeployTrackingSession();
      const preserveSlot = makeEl('div');
      const preserveRepoInput = makeEl('input');
      const preserveOwnerInput = makeEl('input');
      preserveRepoInput.value = 'githubgeminibridge';
      preserveOwnerInput.value = 'alexanderpeschkaGit';
      const preserveConfig = { ...config, repo: 'githubgeminibridge' };
      const preserveMonitor = initHudDeployMonitor({
        dom: {
          deployMonitorSlot: preserveSlot,
          repoInput: preserveRepoInput,
          ownerInput: preserveOwnerInput,
        },
        config: preserveConfig,
        fetchReleaseStatus: async () => ({
          status: 'OK',
          workerVersion: '3.3.0',
          actionsAccess: 'ok',
          publishedScriptVersion: '3.3.0',
          run: {
            id: 703,
            status: 'in_progress',
            conclusion: null,
            headSha: SQUASH_SHA,
            htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/703',
          },
        }),
        fetchWorkerHealth: async () => ({ status: 'ok', version: '3.3.0' }),
        fetchScriptVersion: async () => '3.3.0',
        getRunningVersion: () => '3.3.0',
        initialDelayMs: 50,
        pollIntervalMs: 50,
        maxPolls: 10,
      });
      preserveMonitor.startTracking({
        mergeCommitOid: SQUASH_SHA,
        expectedBump: 'patch',
      });
      assert.equal(preserveMonitor.isPolling(), true);
      assert.ok(loadDeployTrackingSession(), 'session persisted after startTracking');

      preserveConfig.repo = 'other-repo';
      preserveRepoInput.value = 'other-repo';
      assert.equal(preserveMonitor.syncVisibility(), false);
      assert.equal(preserveMonitor.isPolling(), false, 'hiding monitor pauses in-memory polling');
      assert.ok(loadDeployTrackingSession(), 'temporary repo switch must preserve persisted deploy tracking session');

      preserveConfig.repo = 'githubgeminibridge';
      preserveRepoInput.value = 'githubgeminibridge';
      assert.equal(preserveMonitor.syncVisibility(), true);
      assert.equal(
        preserveMonitor.isPolling(),
        true,
        'switching back to self-bridge repo resumes polling from persisted session',
      );

      preserveMonitor.stopPolling('⏹️ Explicit stop');
      assert.equal(preserveMonitor.isPolling(), false);
      assert.equal(
        loadDeployTrackingSession(),
        null,
        'explicit stopPolling() must clear persisted deploy tracking session',
      );
      clearDeployTrackingSession();

      // 7i. Stopping, completing, or returning after TTL expiry must clear mergeCommitOid & baselines (no stale headSha pin)
      const seenHeadShas = [];
      let resetStep = 0; // 0: idle 3.3.0, 1: deploy1 ready 3.3.1, 2: deploy2 mid-CI (worker 3.3.1, hud 3.3.2), 3: deploy2 ready 3.3.2
      const resetSlot = makeEl('div');
      const resetRepoInput = makeEl('input');
      const resetOwnerInput = makeEl('input');
      resetRepoInput.value = 'githubgeminibridge';
      resetOwnerInput.value = 'alexanderpeschkaGit';
      const resetConfig = { ...config, repo: 'githubgeminibridge' };
      const resetMonitor = initHudDeployMonitor({
        dom: {
          deployMonitorSlot: resetSlot,
          repoInput: resetRepoInput,
          ownerInput: resetOwnerInput,
        },
        config: resetConfig,
        fetchReleaseStatus: async (_cfg, req) => {
          seenHeadShas.push(req?.headSha ?? null);
          const workerVer = resetStep === 0 ? '3.3.0' : resetStep < 3 ? '3.3.1' : '3.3.2';
          const scriptVer = resetStep === 0 ? '3.3.0' : resetStep === 1 ? '3.3.1' : '3.3.2';
          return {
            status: 'OK',
            workerVersion: workerVer,
            actionsAccess: 'ok',
            publishedScriptVersion: scriptVer,
            run: {
              id: 710 + resetStep,
              status: resetStep === 2 ? 'in_progress' : 'completed',
              conclusion: resetStep === 2 ? null : 'success',
              headSha: resetStep <= 1 ? SQUASH_SHA : TARGET_SHA,
              htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/710',
            },
          };
        },
        fetchWorkerHealth: async () => ({
          status: 'ok',
          version: resetStep === 0 ? '3.3.0' : resetStep < 3 ? '3.3.1' : '3.3.2',
        }),
        fetchScriptVersion: async () => (resetStep === 0 ? '3.3.0' : resetStep === 1 ? '3.3.1' : '3.3.2'),
        getRunningVersion: () => '3.3.0',
        initialDelayMs: 5,
        pollIntervalMs: 10,
        maxPolls: 5,
      });

      // (a) Explicit stopPolling() clears pinned headSha before next checkNow()
      resetMonitor.startTracking({
        mergeCommitOid: SQUASH_SHA,
        expectedBump: 'patch',
      });
      resetMonitor.stopPolling('⏹️ Stopped');
      await resetMonitor.checkNow();
      assert.equal(seenHeadShas.at(-1), null, 'checkNow() after stopPolling() must not send stale headSha');

      // (b) Completed tracking clears pinned headSha and re-seeds baselines on a later CI run
      resetStep = 1; // First deploy completes at 3.3.1 (above 3.3.0 baseline)
      resetMonitor.startTracking({
        mergeCommitOid: SQUASH_SHA,
        expectedBump: 'patch',
      });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(resetMonitor.isPolling(), false, 'first tracked deploy completes cleanly');
      assert.equal(seenHeadShas.at(-1), SQUASH_SHA, 'active deploy poll sends mergeCommitOid as headSha');

      resetStep = 2; // Later external CI run for 3.3.2 (Worker still 3.3.1, HUD 3.3.2)
      await resetMonitor.checkNow();
      assert.equal(seenHeadShas.at(-1), null, 'checkNow() after completed deploy must not stay pinned to old headSha');
      assert.equal(resetMonitor.isPolling(), true, 'new external CI run promotes to watching');
      resetStep = 3; // Worker deploys 3.3.2
      await new Promise((r) => setTimeout(r, 30));
      assert.equal(resetMonitor.isPolling(), false, 're-seeded baselines converge cleanly on second deploy');
      assert.equal(resetSlot.children[0].className, 'hud-deploy-monitor ready');

      // (c) Switching away and returning after persisted session expires must not pin fetchRelease to expired headSha
      resetMonitor.startTracking({
        mergeCommitOid: SQUASH_SHA,
        expectedBump: 'patch',
      });
      resetConfig.repo = 'other-repo';
      resetRepoInput.value = 'other-repo';
      assert.equal(resetMonitor.syncVisibility(), false);
      clearDeployTrackingSession(); // simulate TTL expiry while on other repo
      resetConfig.repo = 'githubgeminibridge';
      resetRepoInput.value = 'githubgeminibridge';
      assert.equal(resetMonitor.syncVisibility(), true);
      assert.equal(resetMonitor.isPolling(), false);
      await resetMonitor.checkNow();
      assert.equal(seenHeadShas.at(-1), null, 'returning after expired session must not send stale headSha');

      // 7j. HUD Deploy Monitor caches ETag/run for 304 Not Modified and respects retryAfterMs backoff (clamped to 120s)
      clearDeployTrackingSession();
      const backoffSlot = makeEl('div');
      const backoffRepoInput = makeEl('input');
      const backoffOwnerInput = makeEl('input');
      backoffRepoInput.value = 'githubgeminibridge';
      backoffOwnerInput.value = 'alexanderpeschkaGit';
      const backoffConfig = { ...config, repo: 'githubgeminibridge' };
      const backoffReqs = [];
      const deployDelays = [];
      let backoffStep = 0;
      const prevSetTimeout = globalThis.setTimeout;
      const prevClearTimeout = globalThis.clearTimeout;
      globalThis.setTimeout = (fn, delay) => {
        deployDelays.push(delay);
        return { fn, delay };
      };
      globalThis.clearTimeout = () => {};
      try {
        const backoffMonitor = initHudDeployMonitor({
          dom: {
            deployMonitorSlot: backoffSlot,
            repoInput: backoffRepoInput,
            ownerInput: backoffOwnerInput,
          },
          config: backoffConfig,
          fetchReleaseStatus: async (_cfg, req) => {
            backoffReqs.push(req);
            backoffStep += 1;
            if (backoffStep === 1) {
              return {
                status: 'OK',
                workerVersion: '3.3.0',
                actionsAccess: 'ok',
                etag: 'W/"deploy-1"',
                run: {
                  id: 880,
                  status: 'in_progress',
                  conclusion: null,
                  headSha: SQUASH_SHA,
                  htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/880',
                },
              };
            }
            if (backoffStep === 2) {
              return {
                status: 'OK',
                workerVersion: '3.3.0',
                actionsAccess: 'ok',
                notModified: true,
                etag: 'W/"deploy-1"',
              };
            }
            if (backoffStep === 3) {
              return {
                status: 'OK',
                workerVersion: '3.3.0',
                actionsAccess: 'unavailable',
                run: null,
                retryAfterMs: 24_000,
                errorMessage: 'GitHub Actions API rate limit reached — wait 24s and retry.',
              };
            }
            if (backoffStep === 4) {
              return {
                status: 'OK',
                workerVersion: '3.3.0',
                actionsAccess: 'unavailable',
                run: null,
                retryAfterMs: 250_000,
                errorMessage: 'GitHub Actions API rate limit reached — wait 250s and retry.',
              };
            }
            return {
              status: 'OK',
              workerVersion: '3.3.0',
              actionsAccess: 'ok',
              run: null,
            };
          },
          fetchWorkerHealth: async () => ({ status: 'ok', version: '3.3.0' }),
          fetchScriptVersion: async () => '3.3.0',
          getRunningVersion: () => '3.3.0',
          initialDelayMs: 2_500,
          pollIntervalMs: 8_000,
          maxPolls: 10,
        });

        const backoffCard = findByClass(backoffSlot, 'hud-deploy-monitor');
        const backoffCiPill = findPillByPrefix(backoffCard, 'CI:');
        const backoffMsg = findByClass(backoffCard, 'hud-deploy-msg');
        const backoffOpenBtn = findButtonByText(backoffCard, 'Logs');

        backoffMonitor.startTracking({ mergeCommitOid: SQUASH_SHA, expectedBump: 'patch' });
        assert.equal(deployDelays.at(-1), 2_500);

        await backoffMonitor.checkNow();
        assert.equal(backoffReqs[0].etag, undefined);
        assert.equal(backoffCiPill.textContent, 'CI: running');
        assert.equal(backoffOpenBtn.style.display, 'inline-flex');
        assert.equal(deployDelays.at(-1), 8_000);

        // Poll 2 sends cached ETag and preserves cached run on 304 Not Modified
        await backoffMonitor.checkNow();
        assert.equal(backoffReqs[1].etag, 'W/"deploy-1"', 'deploy poll must forward cached ETag');
        assert.equal(backoffCiPill.textContent, 'CI: running', '304 Not Modified must preserve cached run state');
        assert.equal(backoffOpenBtn.style.display, 'inline-flex', '304 Not Modified must keep Logs button visible');

        // Poll 3 applies retryAfterMs backoff (24s)
        await backoffMonitor.checkNow();
        assert.equal(deployDelays.at(-1), 24_000, 'deploy poll must reschedule using retryAfterMs');
        assert.match(backoffMsg.textContent, /24s/, 'status message must include backoff wait duration');

        // Poll 4 clamps excessive retryAfterMs to 120_000ms
        await backoffMonitor.checkNow();
        assert.equal(deployDelays.at(-1), 120_000, 'deploy poll backoff must clamp at 120_000ms');
        assert.match(backoffMsg.textContent, /120s/);

        // stopPolling clears cached ETag
        backoffMonitor.stopPolling();
        await backoffMonitor.checkNow();
        assert.equal(backoffReqs[4].etag, undefined, 'stopPolling must clear cached deploy ETag');
      } finally {
        globalThis.setTimeout = prevSetTimeout;
        globalThis.clearTimeout = prevClearTimeout;
        clearDeployTrackingSession();
      }

      // 7k. Collapsible Self-Deploy default, persistence, hover tooltips, auto-expand triggers & per-run manual-collapse suppression
      {
        clearDeployTrackingSession();
        const colSlot = makeEl('div');
        const colRepoInput = makeEl('input');
        const colOwnerInput = makeEl('input');
        colRepoInput.value = 'githubgeminibridge';
        colOwnerInput.value = 'alexanderpeschkaGit';
        const colConfig = { ...config, repo: 'githubgeminibridge', deployMonitorExpanded: false };
        let colStep = 0; // 0: routine sync idle, 1: watching + actions unavailable, 2: failed, 3: update ready
        const colMonitor = initHudDeployMonitor({
          dom: { deployMonitorSlot: colSlot, repoInput: colRepoInput, ownerInput: colOwnerInput },
          config: colConfig,
          fetchReleaseStatus: async () => {
            if (colStep === 0) {
              return {
                status: 'OK',
                workerVersion: '3.4.0',
                actionsAccess: 'ok',
                publishedScriptVersion: '3.4.0',
                run: {
                  id: 901,
                  status: 'completed',
                  conclusion: 'success',
                  headSha: SQUASH_SHA,
                  htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/901',
                },
              };
            }
            if (colStep === 1) {
              return {
                status: 'OK',
                workerVersion: '3.4.0',
                actionsAccess: 'unavailable',
                errorMessage: 'Actions API rate-limited',
                run: null,
              };
            }
            if (colStep === 2) {
              return {
                status: 'OK',
                workerVersion: '3.4.0',
                actionsAccess: 'ok',
                run: {
                  id: 902,
                  status: 'completed',
                  conclusion: 'failure',
                  failedStepName: 'Deploy Worker',
                  headSha: SQUASH_SHA,
                  htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/902',
                },
              };
            }
            return {
              status: 'OK',
              workerVersion: '3.4.1',
              actionsAccess: 'ok',
              publishedScriptVersion: '3.4.1',
              run: {
                id: 903,
                status: 'completed',
                conclusion: 'success',
                headSha: TARGET_SHA,
                htmlUrl: 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/903',
              },
            };
          },
          fetchWorkerHealth: async () => ({ status: 'ok', version: colStep === 3 ? '3.4.1' : '3.4.0' }),
          fetchScriptVersion: async () => (colStep === 3 ? '3.4.1' : '3.4.0'),
          getRunningVersion: () => '3.4.0',
          initialDelayMs: 60_000,
          pollIntervalMs: 60_000,
          maxPolls: 5,
        });

        const toggleBtn = findByClass(colSlot, 'hud-deploy-toggle-btn');
        const bodyEl = findByClass(colSlot, 'hud-deploy-body');
        const titleEl = findByClass(colSlot, 'hud-deploy-title');
        const summaryPill = findPillByPrefix(colSlot, 'Deploy:');
        const ciPill = findPillByPrefix(colSlot, 'CI:');
        const workerPill = findPillByPrefix(colSlot, 'Worker:');
        const hudPill = findPillByPrefix(colSlot, 'HUD:');
        const checkBtn = findButtonByText(colSlot, '↻');
        const stopBtn = findButtonByText(colSlot, '■');
        const openRunBtn = findButtonByText(colSlot, 'Logs');

        // Default collapsed
        assert.ok(toggleBtn && bodyEl && titleEl && summaryPill && ciPill && workerPill && hudPill);
        assert.equal(bodyEl.className, 'hud-deploy-body collapsed');
        assert.equal(toggleBtn.textContent, '▸');
        assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');
        assert.equal(summaryPill.textContent, 'Deploy: idle');

        // Descriptive hover tooltips on every header and detail element
        for (const el of [
          toggleBtn,
          titleEl,
          summaryPill,
          ciPill,
          workerPill,
          hudPill,
          checkBtn,
          stopBtn,
          openRunBtn,
        ]) {
          assert.ok(
            el && typeof el.title === 'string' && el.title.trim().length > 0,
            'element must have non-empty .title',
          );
        }

        // Routine idle/sync check stays collapsed and updates summaryPill + dynamic tooltip
        await colMonitor.checkNow();
        assert.equal(
          bodyEl.className,
          'hud-deploy-body collapsed',
          'routine sync check must keep deploy monitor collapsed',
        );
        assert.equal(summaryPill.textContent, 'Deploy: sync ✓');
        assert.equal(summaryPill.className, 'hud-deploy-pill success');
        assert.match(summaryPill.title, /Self-deploy in sync/);

        // Manual toggle persists deploy_monitor_expanded
        toggleBtn.click();
        assert.equal(bodyEl.className, 'hud-deploy-body');
        assert.equal(toggleBtn.textContent, '▾');
        assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true');
        assert.equal(colConfig.deployMonitorExpanded, true);
        toggleBtn.click();
        assert.equal(bodyEl.className, 'hud-deploy-body collapsed');
        assert.equal(colConfig.deployMonitorExpanded, false);

        // startTracking auto-expands in-memory without mutating saved preference
        colStep = 1;
        colMonitor.startTracking({ mergeCommitOid: SQUASH_SHA, expectedBump: 'patch' });
        assert.equal(bodyEl.className, 'hud-deploy-body', 'startTracking must auto-expand');
        assert.equal(colConfig.deployMonitorExpanded, false, 'auto-expand must not mutate saved preference');

        // Manual collapse during active run suppresses re-auto-expand on subsequent polls of same run
        toggleBtn.click();
        assert.equal(bodyEl.className, 'hud-deploy-body collapsed');
        await colMonitor.checkNow(); // actions unavailable in same merge session
        assert.equal(
          bodyEl.className,
          'hud-deploy-body collapsed',
          'manual collapse during active run must suppress re-auto-expand on subsequent polls',
        );

        // Failure resets suppression and auto-expands
        colStep = 2;
        await colMonitor.checkNow();
        assert.equal(bodyEl.className, 'hud-deploy-body', 'failure must auto-expand');
        assert.equal(summaryPill.textContent, 'Deploy: failed');
        assert.equal(summaryPill.className, 'hud-deploy-pill error');

        // Collapsing failure suppresses repeat check of same failure, while new version/run auto-expands
        toggleBtn.click();
        assert.equal(bodyEl.className, 'hud-deploy-body collapsed');
        await colMonitor.checkNow();
        assert.equal(bodyEl.className, 'hud-deploy-body collapsed');

        colStep = 3;
        await colMonitor.checkNow();
        assert.equal(bodyEl.className, 'hud-deploy-body', 'new published version must auto-expand');
        assert.equal(summaryPill.textContent, 'Deploy: ⬆ v3.4.1');
        colMonitor.stopPolling();
        clearDeployTrackingSession();
      }

      console.log(
        'PASS: HUD Deploy Monitor visibility gating, async race guard, baseline seeding, uncached script override, reload persistence, mid-CI auto-promotion, repo-switch session preservation, stale-state reset, ETag/304 + retryAfterMs backoff, collapsible tooltips/auto-expand, and Target Branch clear-reset verified',
      );
    } finally {
      globalThis.document = prevDocument;
      globalThis.GM_getValue = prevGmGet;
      globalThis.GM_setValue = prevGmSet;
    }
  }
} finally {
  globalThis.fetch = originalFetch;
}

console.log('\n✅ All merge fallback, release-status, and self-deploy monitor regression tests passed!');

#!/usr/bin/env node
/**
 * Regression Suite: Resilient Branch Merge (Pull Request 403 permission hint +
 * Contents-only direct squash fallback), POST /api/release-status (with public-repo
 * Actions fallback), and Self-Hosting HUD Deploy Monitor + Target Branch Quick-Clear.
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
const { handleMergeRequest } = await import(mergerUrl);

const githubErrorUrl = await bundleModule('packages/edge-worker/src/utils/githubError.ts');
const { classifyGitHubError } = await import(githubErrorUrl);

const releaseStatusUrl = await bundleModule('packages/edge-worker/src/modules/releaseStatus.ts');
const { handleReleaseStatusRequest } = await import(releaseStatusUrl);

const workerEntryUrl = await bundleModule('packages/edge-worker/src/index.ts');
const { default: workerEntry } = await import(workerEntryUrl);

const deployMonitorUrl = await bundleModule('packages/userscript-hud/src/services/deployMonitor.ts');
const {
  POST_CI_NO_BUMP_GRACE_POLLS,
  isSelfBridgeRepo,
  isSafeGithubRunUrl,
  evaluateDeployProgress,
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
      { repo: 'alexanderpeschkaGit/githubgeminibridge', branch: 'main', operation: 'pull_request' }
    );
    assert.equal(classified.code, 'AUTH_FORBIDDEN');
    assert.match(classified.message, /Pull requests: Read and write/);
    assert.doesNotMatch(classified.message, /Contents: Read and write/);
    console.log('PASS: PR 403 error classification gives accurate Pull requests: Read and write hint');
  }

  // 2. Direct squash fallback succeeds when PR creation returns 403 and targetBranch is strictly ahead
  {
    const calls = [];
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      const u = String(url);
      calls.push(`${method} ${u}`);

      if (method === 'GET' && u.includes('/compare/main...feat/self-opt')) {
        return makeJsonResponse(200, {
          status: 'ahead',
          ahead_by: 2,
          behind_by: 0,
          base_commit: { sha: BASE_SHA },
          commits: [
            { sha: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', commit: { tree: { sha: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb' } } },
            { sha: TARGET_SHA, commit: { tree: { sha: TREE_SHA } } },
          ],
          files: [{ filename: 'packages/edge-worker/src/modules/merger.ts' }],
        });
      }
      if (method === 'GET' && u.includes('/pulls?state=open')) {
        return makeJsonResponse(200, []);
      }
      if (method === 'POST' && u.endsWith('/pulls')) {
        return makeJsonResponse(403, { message: 'Resource not accessible by personal access token' });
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
        return makeJsonResponse(200, { ref: 'refs/heads/main', object: { sha: SQUASH_SHA } });
      }
      if (method === 'DELETE' && u.endsWith('/git/refs/heads/feat/self-opt')) {
        return makeJsonResponse(204, '');
      }
      throw new Error(`Unexpected fetch: ${method} ${u}`);
    };

    const res = await handleMergeRequest(
      { repo: 'alexanderpeschkaGit/githubgeminibridge', baseBranch: 'main', targetBranch: 'feat/self-opt' },
      'gh-pat'
    );
    assert.equal(res.status, 'MERGED');
    assert.equal(res.mergeMethod, 'direct_squash');
    assert.equal(res.mergeCommitOid, SQUASH_SHA);
    assert.equal(res.branchDeleted, true);
    assert.equal(res.changedFileCount, 1);
    console.log('PASS: Contents-only direct squash fallback succeeds cleanly on PR 403 when targetBranch is strictly ahead');
  }

  // 3. Direct squash fallback refuses to overwrite diverged baseBranch (behind_by > 0)
  {
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      const u = String(url);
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
        return makeJsonResponse(403, { message: 'Resource not accessible by personal access token' });
      }
      throw new Error(`Should not mutate Git refs when diverged: ${method} ${u}`);
    };

    const res = await handleMergeRequest(
      { repo: 'alexanderpeschkaGit/githubgeminibridge', baseBranch: 'main', targetBranch: 'feat/stale' },
      'gh-pat'
    );
    assert.equal(res.status, 'GIT_CONFLICT');
    assert.match(res.errorMessage, /Pull requests: Read and write/);
    assert.match(res.errorMessage, /ahead by 2 commit/);
    console.log('PASS: Direct squash fallback halts safely with GIT_CONFLICT when baseBranch has diverged');
  }

  // 4. Direct squash fallback reports clear combined error when branch protection blocks direct ref update
  {
    globalThis.fetch = async (url, init = {}) => {
      const method = init.method || 'GET';
      const u = String(url);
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
        return makeJsonResponse(403, { message: 'Resource not accessible by personal access token' });
      }
      if (method === 'GET' && u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      }
      if (method === 'POST' && u.endsWith('/git/commits')) {
        return makeJsonResponse(201, { sha: SQUASH_SHA });
      }
      if (method === 'PATCH' && u.endsWith('/git/refs/heads/main')) {
        return makeJsonResponse(422, { message: 'Changes must be made through a pull request.' });
      }
      throw new Error(`Unexpected fetch: ${method} ${u}`);
    };

    const res = await handleMergeRequest(
      { repo: 'owner/protected-repo', baseBranch: 'main', targetBranch: 'feat/a' },
      'gh-pat'
    );
    assert.equal(res.status, 'ERROR');
    assert.match(res.errorMessage, /branch protection/i);
    assert.match(res.errorMessage, /Pull requests: Read and write/);
    console.log('PASS: Branch protection on direct squash fallback surfaces both protection and Pull requests PAT guidance');
  }

  // 5. POST /api/release-status validates inputs, supports public-repo fallback, extracts failed step, and sanitizes URLs
  {
    const badWorkflow = await handleReleaseStatusRequest(
      { repo: 'alexanderpeschkaGit/githubgeminibridge', workflowFile: '../evil.yml' },
      'gh-pat',
      '3.1.1'
    );
    assert.equal(badWorkflow.status, 'ERROR');

    let sawAuthAttempt = false;
    let sawPublicFallback = false;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const auth = init.headers?.Authorization || init.headers?.authorization || '';
      if (u.includes('/actions/workflows/release-and-deploy.yml/runs')) {
        if (auth) {
          sawAuthAttempt = true;
          return makeJsonResponse(403, { message: 'Resource not accessible by personal access token' });
        }
        sawPublicFallback = true;
        return makeJsonResponse(200, {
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
        });
      }
      if (u.includes('/actions/runs/777/jobs')) {
        return makeJsonResponse(200, {
          jobs: [
            {
              name: 'Build Userscript, Commit Bundle & Deploy Worker',
              conclusion: 'failure',
              steps: [
                { name: 'Run Regression Suite', conclusion: 'success' },
                { name: 'Deploy Cloudflare Edge Worker', conclusion: 'failure' },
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
          'Authorization': 'Bearer test-secret',
        },
        body: JSON.stringify({
          repo: 'alexanderpeschkaGit/githubgeminibridge',
          headSha: SQUASH_SHA,
        }),
      }),
      { WORKER_SECRET: 'test-secret', GITHUB_PAT: 'gh-pat' }
    );
    assert.equal(routeRes.status, 200);
    const data = await routeRes.json();
    assert.equal(sawAuthAttempt, true);
    assert.equal(sawPublicFallback, true);
    assert.equal(data.status, 'OK');
    assert.equal(data.actionsAccess, 'public_fallback');
    assert.ok(data.workerVersion);
    assert.equal(data.run.id, 777);
    assert.equal(data.run.failedStepName, 'Deploy Cloudflare Edge Worker');
    assert.equal(data.run.htmlUrl, 'https://github.com/alexanderpeschkaGit/githubgeminibridge/actions/runs/777');
    console.log('PASS: POST /api/release-status performs public-repo fallback, returns failed step name, and enforces auth');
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
      ciRun: { id: 1, status: 'completed', conclusion: 'success', headSha: SQUASH_SHA, htmlUrl: 'https://github.com/a/b/actions/runs/1' },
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
      ciRun: { id: 2, status: 'completed', conclusion: 'failure', headSha: SQUASH_SHA, htmlUrl: 'https://github.com/a/b/actions/runs/2', failedStepName: 'Deploy Cloudflare Edge Worker' },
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
      ciRun: { id: 3, status: 'completed', conclusion: 'success', headSha: SQUASH_SHA, htmlUrl: 'https://github.com/a/b/actions/runs/3' },
      actionsAccess: 'ok',
      liveWorkerVersion: '3.1.15',
      publishedScriptVersion: '3.1.14',
      runningScriptVersion: '3.1.13',
      baselineWorkerVersion: '3.1.14',
      baselineScriptVersion: '3.1.14',
      mergeCommitOid: SQUASH_SHA,
      watching: true,
    });
    assert.equal(staleHudLaggingCdn.phase, 'watching', 'lagging CDN at baseline must not conclude ready on stale local HUD');
    assert.equal(staleHudLaggingCdn.shouldStopPolling, false);
    assert.match(staleHudLaggingCdn.summaryMessage, /waiting for raw\.githubusercontent\.com/i);

    const staleHudCaughtUp = evaluateDeployProgress({
      ciRun: { id: 3, status: 'completed', conclusion: 'success', headSha: SQUASH_SHA, htmlUrl: 'https://github.com/a/b/actions/runs/3' },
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
      ciRun: { id: 4, status: 'in_progress', conclusion: null, headSha: SQUASH_SHA, htmlUrl: 'https://github.com/a/b/actions/runs/4' },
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
      ciRun: { id: 5, status: 'completed', conclusion: 'success', headSha: SQUASH_SHA, htmlUrl: 'https://github.com/a/b/actions/runs/5' },
      actionsAccess: 'ok',
      liveWorkerVersion: '3.1.14',
      publishedScriptVersion: '3.1.14',
      runningScriptVersion: '3.1.14',
      baselineWorkerVersion: '3.1.14',
      baselineScriptVersion: '3.1.14',
      mergeCommitOid: SQUASH_SHA,
      watching: true,
    };

    const minorWaiting = evaluateDeployProgress({ ...postCiBaseInput, expectedBump: 'minor', postCiStablePolls: 5 });
    assert.equal(minorWaiting.phase, 'watching', 'explicit minor bump must keep watching when versions have not advanced');
    assert.equal(minorWaiting.shouldStopPolling, false);
    assert.match(minorWaiting.summaryMessage, /waiting for Worker v3\.1\.14 & userscript CDN propagation/);

    const autoGraceZero = evaluateDeployProgress({ ...postCiBaseInput, expectedBump: 'auto', postCiStablePolls: 0 });
    assert.equal(autoGraceZero.phase, 'watching', 'auto bump inside grace window must keep watching');
    assert.equal(autoGraceZero.shouldStopPolling, false);

    const autoGraceOne = evaluateDeployProgress({ ...postCiBaseInput, expectedBump: 'auto', postCiStablePolls: 1 });
    assert.equal(autoGraceOne.phase, 'watching', 'auto bump still below grace threshold must keep watching');
    assert.equal(autoGraceOne.shouldStopPolling, false);

    const autoGraceMet = evaluateDeployProgress({ ...postCiBaseInput, expectedBump: 'auto', postCiStablePolls: POST_CI_NO_BUMP_GRACE_POLLS });
    assert.equal(autoGraceMet.phase, 'ready', 'auto bump concludes ready once grace polls pass with stable versions');
    assert.equal(autoGraceMet.shouldStopPolling, true);
    assert.match(autoGraceMet.summaryMessage, /no version bump/);

    const explicitNoBump = evaluateDeployProgress({ ...postCiBaseInput, expectedBump: 'none', postCiStablePolls: 0 });
    assert.equal(explicitNoBump.phase, 'ready', 'explicit no-bump concludes ready immediately on CI success');
    assert.equal(explicitNoBump.shouldStopPolling, true);
    assert.match(explicitNoBump.summaryMessage, /no version bump/);

    // 6e. Live Worker ahead of lagging CDN HUD must NOT show green checkmark on stale HUD
    const idleWorkerAhead = evaluateDeployProgress({
      ciRun: { id: 6, status: 'completed', conclusion: 'success', headSha: SQUASH_SHA, htmlUrl: 'https://github.com/a/b/actions/runs/6' },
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
      ciRun: { id: 6, status: 'completed', conclusion: 'success', headSha: SQUASH_SHA, htmlUrl: 'https://github.com/a/b/actions/runs/6' },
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

    console.log('PASS: Self-Deploy Monitor scoping, safe link validation, stale HUD/CDN gating, and bump grace transitions verified');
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
      };
      return el;
    };

    const prevDocument = globalThis.document;
    globalThis.document = { createElement: (tag) => makeEl(tag) };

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
        dom: { deployMonitorSlot: raceSlot, repoInput: raceRepoInput, ownerInput: raceOwnerInput },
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
      const cardEl = raceSlot.children[0];
      const msgEl = cardEl.children[2];
      assert.equal(msgEl.textContent, '⏹️ Cancelled by test');
      resolvePendingHealth({ status: 'ok', version: '3.1.16' });
      await pendingCheck;
      assert.equal(msgEl.textContent, '⏹️ Cancelled by test', 'stale in-flight check must not overwrite cancelled message');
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
        dom: { deployMonitorSlot: switchSlot, repoInput: switchRepoInput, ownerInput: switchOwnerInput },
        config: switchConfig,
        onScriptUpdateDetected: (ver) => switchUpdates.push(ver),
        fetchReleaseStatus: async () => ({ status: 'OK', workerVersion: '3.1.17', actionsAccess: 'ok', run: null }),
        fetchWorkerHealth: () =>
          new Promise((resolve) => {
            resolveSwitchHealth = resolve;
          }),
        fetchScriptVersion: async () => '3.1.17',
        getRunningVersion: () => '3.1.14',
      });
      const initialSwitchMsg = switchSlot.children[0].children[2].textContent;
      const switchCheck = switchMonitor.checkNow();
      switchConfig.repo = 'other-repo';
      switchRepoInput.value = 'other-repo';
      assert.equal(switchMonitor.syncVisibility(), false);
      resolveSwitchHealth({ status: 'ok', version: '3.1.17' });
      await switchCheck;
      assert.equal(switchSlot.children[0].children[2].textContent, initialSwitchMsg, 'repo switch mid-flight must not mutate message');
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
        fetchWorkerHealth: async () => ({ status: 'ok', version: seedPollStep === 0 ? '3.1.14' : '3.1.15' }),
        fetchScriptVersion: async () => (seedPollStep < 2 ? '3.1.14' : '3.1.15'),
        getRunningVersion: () => '3.1.13',
        initialDelayMs: 5,
        pollIntervalMs: 5,
        maxPolls: 5,
      });
      await seedMonitor.checkNow(); // populates lastLiveWorkerVersion=3.1.14, lastPublishedScriptVersion=3.1.14
      seedPollStep = 1; // Worker advances to 3.1.15 while CDN still serves 3.1.14
      seedMonitor.startTracking({ mergeCommitOid: SQUASH_SHA, expectedBump: 'patch' });
      await new Promise((r) => setTimeout(r, 12));
      assert.equal(seedMonitor.isPolling(), true, 'seeded 3.1.14 script baseline keeps polling while CDN lags at 3.1.14');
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
        lastErrors: [{ file: 'src/a.ts', line: 1, stage: 'CUSTOM_RULE', message: 'prior error' }],
        harvestedPatches: [],
        continuationQueue: [],
      };
      const updates = [];
      bindMergeAction({
        dom: { branchInput, targetBranchInput, targetBranchClearBtn, mergeBranchBtn, repoInput, ownerInput },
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
      const apiHudPill = apiSlot.children[0].children[1].children[2];
      assert.equal(apiHudPill.textContent, 'HUD: ⬆ v3.2.0');

      console.log('PASS: HUD Deploy Monitor visibility gating, async race guard, baseline seeding, uncached script override, and Target Branch clear-reset verified');
    } finally {
      globalThis.document = prevDocument;
    }
  }
} finally {
  globalThis.fetch = originalFetch;
}

console.log('\n✅ All merge fallback, release-status, and self-deploy monitor regression tests passed!');

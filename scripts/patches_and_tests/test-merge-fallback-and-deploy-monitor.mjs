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
const { isSelfBridgeRepo, isSafeGithubRunUrl, evaluateDeployProgress } = await import(deployMonitorUrl);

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
    console.log('PASS: Self-Deploy Monitor scoping, safe link validation, and rollout state transitions verified');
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

      // Target Branch quick-clear button resets config, input, and OID state
      const state = {
        headOid: BASE_SHA,
        targetHeadOid: TARGET_SHA,
        targetHeadBranch: 'feat/test',
        lastMixStats: null,
        status: 'IDLE',
        statusMessage: '',
        retryCount: 0,
        lastErrors: [],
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
      assert.equal(targetBranchClearBtn.style.display, 'none');
      assert.equal(mergeBranchBtn.disabled, true);
      assert.ok(updates.length > 0);
      console.log('PASS: HUD Deploy Monitor visibility gating, auto-stop + update banner handoff, and Target Branch quick-clear verified');
    } finally {
      globalThis.document = prevDocument;
    }
  }
} finally {
  globalThis.fetch = originalFetch;
}

console.log('\n✅ All merge fallback, release-status, and self-deploy monitor regression tests passed!');

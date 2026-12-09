#!/usr/bin/env node
/**
 * Regression Suite: Configurable Post-Update GitHub Actions Quality Checks
 *
 * Verifies:
 *  1. `.github/workflows/bridge-checks.yml` security invariants (workflow_dispatch inputs,
 *     zero eval, [skip ci] loop protection, and [skip ci] [no-bump] on prettier --write commit).
 *  2. Edge Worker `handleCiChecksRequest` (`POST /api/ci-checks`):
 *     - Input validation & rejection of empty check selection (`runCheck: false, runTest: false, prettierMode: 'off'`).
 *     - `action: 'dispatch'` posts `{ ref, inputs: { run_check, run_test, prettier_mode } }`,
 *       returns `status: 'DISPATCHED'` with `latestBranchHeadOid`, distinguishes rate-limit 403
 *       from missing "Actions: Read and write" 403, and guides user on 404 missing workflow.
 *     - `action: 'status'` resolves `run`, `latestBranchHeadOid`, `failedStepName`, and
 *       `failureLogExcerpt` (when `includeFailureLogs: true`), plus fallback to `/actions/runs?branch=...` on 404.
 *     - `sanitizeCiLogExcerpt` strips ANSI codes and ISO timestamps and redacts `ghp_...`,
 *       `github_pat_...`, `Bearer ...`, and `AIza...` secrets.
 *  3. HUD pure helpers (`evaluateCiCheckRun`, `buildCiFailureRepairPrompt`, `buildBridgeChecksWorkflowPatchPayload`):
 *     - Detects `headMoved: true` and `newBranchHeadOid` when `prettier --write` advances branch HEAD.
 *     - Builds `#solve CI Workflow Failure Repair Prompt` with failed step and sanitized log excerpt.
 *  4. Shadow-DOM HUD CI Checks Bar (`initHudCiChecks`):
 *     - Persists toggles (`ciRunCheck`, `ciRunTest`, `ciPrettierMode`, `ciAutoTriggerOnCommit`).
 *     - Dispatches checks, polls status, and auto-updates `state.headOid` / `state.targetHeadOid`
 *       when `prettier --write` pushes a formatting commit.
 *     - Reveals `🔧 Send CI Failure to Chat` on failure and injects with `autoSubmit = false`
 *       and `replacePrefix: CI_FAILURE_PROMPT_HEADER_PREFIX`.
 *     - `📋 +Workflow` queues `.github/workflows/bridge-checks.yml` into `state.harvestedPatches`.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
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

function makeEl(tag) {
  const el = {
    tagName: String(tag).toUpperCase(),
    className: '',
    textContent: '',
    title: '',
    type: '',
    value: '',
    checked: false,
    disabled: false,
    style: {},
    attrs: {},
    children: [],
    listeners: {},
    onclick: null,
    onchange: null,
    appendChild(child) {
      this.children.push(child);
      return child;
    },
    append(...nodes) {
      for (const n of nodes) this.children.push(n);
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
    querySelectorAll(selector) {
      const targetTag = selector.toUpperCase();
      const out = [];
      const walk = (node) => {
        for (const c of node.children || []) {
          if (c.tagName === targetTag) out.push(c);
          walk(c);
        }
      };
      walk(this);
      return out;
    },
  };
  return el;
}

function makeJsonResponse(status, body, headers = {}) {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  return {
    ok: status >= 200 && status < 300,
    status,
    statusText:
      status === 200
        ? 'OK'
        : status === 204
          ? 'No Content'
          : status === 403
            ? 'Forbidden'
            : status === 404
              ? 'Not Found'
              : 'Error',
    headers: new Headers(headers),
    async json() {
      return text ? JSON.parse(text) : {};
    },
    async text() {
      return text;
    },
  };
}

const BASE_SHA = '1111111111111111111111111111111111111111';
const PRETTIER_SHA = '2222222222222222222222222222222222222222';

const ciChecksUrl = await bundleModule('packages/edge-worker/src/modules/ciChecks.ts');
const {
  handleCiChecksRequest,
  sanitizeCiLogExcerpt,
  DEFAULT_CI_WORKFLOW_FILE,
} = await import(ciChecksUrl);

const workerEntryUrl = await bundleModule('packages/edge-worker/src/index.ts');
const { default: workerEntry } = await import(workerEntryUrl);

const ciMonitorUrl = await bundleModule('packages/userscript-hud/src/services/ciChecksMonitor.ts');
const {
  evaluateCiCheckRun,
  buildCiFailureRepairPrompt,
  buildBridgeChecksWorkflowPatchPayload,
  BRIDGE_CHECKS_WORKFLOW_YAML,
  CI_FAILURE_PROMPT_HEADER_PREFIX,
} = await import(ciMonitorUrl);

const hudCiChecksUrl = await bundleModule('packages/userscript-hud/src/ui/hudCiChecks.ts');
const { initHudCiChecks } = await import(hudCiChecksUrl);

const originalFetch = globalThis.fetch;

try {
  // 1. Verify .github/workflows/bridge-checks.yml security & structure invariants
  {
    const workflowPath = path.join(ROOT, '.github/workflows/bridge-checks.yml');
    assert.ok(fs.existsSync(workflowPath), '.github/workflows/bridge-checks.yml must exist');
    const yamlText = fs.readFileSync(workflowPath, 'utf8');

    assert.match(yamlText, /workflow_dispatch:/, 'must support workflow_dispatch');
    assert.match(yamlText, /run_check:/, 'must define run_check input');
    assert.match(yamlText, /run_test:/, 'must define run_test input');
    assert.match(yamlText, /prettier_mode:/, 'must define prettier_mode input');
    assert.match(
      yamlText,
      /!contains\(github\.event\.head_commit\.message,\s*'\[skip ci\]'\)/,
      'must guard against [skip ci] loops'
    );
    assert.match(
      yamlText,
      /style: auto-format with prettier \[skip ci\] \[no-bump\]/,
      'prettier --write commit must include [skip ci] [no-bump]'
    );
    assert.doesNotMatch(yamlText, /\beval\b/, 'workflow YAML must contain zero eval statements');
    assert.equal(
      yamlText.replace(/\r\n/g, '\n').trim(),
      BRIDGE_CHECKS_WORKFLOW_YAML.replace(/\r\n/g, '\n').trim(),
      'bundled BRIDGE_CHECKS_WORKFLOW_YAML template must stay in sync with .github/workflows/bridge-checks.yml'
    );
    console.log('PASS: .github/workflows/bridge-checks.yml satisfies security and loop-guard invariants');
  }

  // 2. sanitizeCiLogExcerpt: ANSI stripping, timestamp removal, secret redaction, tail clamping
  {
    const rawLog = [
      '2026-12-09T18:00:01.1234567Z \u001b[32m> npm test\u001b[0m',
      '2026-12-09T18:00:02.9876543Z Auth token leak ghp_1234567890abcdef1234567890abcdef1234',
      '2026-12-09T18:00:03.0000000Z Fine-grained github_pat_11AA22BB33CC44DD55EE_66FF77GG88HH99II',
      '2026-12-09T18:00:04.0000000Z Header Authorization: Bearer topsecretvalue123456',
      '2026-12-09T18:00:05.0000000Z Google key AIzaSyA1234567890abcdefghijklmnopqrstuv',
      '2026-12-09T18:00:06.0000000Z \u001b[31mAssertionError: expected 1 to equal 2\u001b[39m',
    ].join('\n');

    const cleaned = sanitizeCiLogExcerpt(rawLog, 4000);
    assert.doesNotMatch(cleaned, /\u001b\[/, 'must strip ANSI escape codes');
    assert.doesNotMatch(cleaned, /2026-12-09T18:00:/, 'must strip GitHub ISO line timestamps');
    assert.doesNotMatch(cleaned, /ghp_1234567890/, 'must redact ghp_ tokens');
    assert.doesNotMatch(cleaned, /github_pat_11AA/, 'must redact github_pat_ tokens');
    assert.doesNotMatch(cleaned, /topsecretvalue123456/, 'must redact Bearer tokens');
    assert.doesNotMatch(cleaned, /AIzaSyA1234567890/, 'must redact AIza keys');
    assert.match(cleaned, /\[REDACTED_GITHUB_TOKEN\]/);
    assert.match(cleaned, /\[REDACTED_GITHUB_PAT\]/);
    assert.match(cleaned, /Bearer \[REDACTED_TOKEN\]/);
    assert.match(cleaned, /\[REDACTED_API_KEY\]/);
    assert.match(cleaned, /AssertionError: expected 1 to equal 2/);
    console.log('PASS: sanitizeCiLogExcerpt strips ANSI/timestamps and redacts secret tokens');
  }

  // 3. handleCiChecksRequest input validation & empty selection rejection
  {
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount += 1;
      throw new Error('fetch should not be called on invalid ci-checks inputs');
    };

    const invalidInputs = [
      null,
      { repo: 'bad-repo', branch: 'main', action: 'status' },
      { repo: 'acme/app', branch: 'feat/../bad', action: 'status' },
      { repo: 'acme/app', branch: 'main', action: 'unknown' },
      { repo: 'acme/app', branch: 'main', action: 'status', workflowFile: '../hack.yml' },
      { repo: 'acme/app', branch: 'main', action: 'status', headSha: 'not-a-sha!' },
      {
        repo: 'acme/app',
        branch: 'main',
        action: 'dispatch',
        checks: { runCheck: false, runTest: false, prettierMode: 'off' },
      },
    ];

    for (const input of invalidInputs) {
      const res = await handleCiChecksRequest(input, 'gh-pat');
      assert.equal(res.status, 'ERROR', `expected ERROR for ${JSON.stringify(input)}`);
      assert.ok(res.errorMessage);
    }
    assert.equal(fetchCount, 0);
    console.log('PASS: handleCiChecksRequest validates inputs and rejects empty check selection with 0 fetches');
  }

  // 4. handleCiChecksRequest action='dispatch' (204 success, 404 missing workflow, 403 rate-limit vs 403 permissions)
  {
    let dispatchedBody = null;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/dispatches`)) {
        dispatchedBody = JSON.parse(init.body);
        return makeJsonResponse(204, '');
      }
      if (u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      }
      throw new Error(`Unexpected URL in dispatch success test: ${u}`);
    };

    const dispatchRes = await handleCiChecksRequest(
      {
        repo: 'acme/app',
        branch: 'main',
        action: 'dispatch',
        checks: { runCheck: true, runTest: false, prettierMode: 'write' },
      },
      'gh-pat'
    );
    assert.equal(dispatchRes.status, 'DISPATCHED');
    assert.equal(dispatchRes.actionsAccess, 'ok');
    assert.equal(dispatchRes.latestBranchHeadOid, BASE_SHA);
    assert.deepEqual(dispatchedBody, {
      ref: 'main',
      inputs: {
        run_check: 'true',
        run_test: 'false',
        prettier_mode: 'write',
      },
    });

    // 4b. 404 missing workflow file
    globalThis.fetch = async () => makeJsonResponse(404, { message: 'Not Found' });
    const missingWfRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'dispatch' },
      'gh-pat'
    );
    assert.equal(missingWfRes.status, 'ERROR');
    assert.equal(missingWfRes.actionsAccess, 'unavailable');
    assert.match(missingWfRes.errorMessage, /\+Workflow/);

    // 4c. 403 rate-limit vs 403 missing Actions: Read and write
    globalThis.fetch = async () =>
      makeJsonResponse(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' });
    const rateLimitRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'dispatch' },
      'gh-pat'
    );
    assert.equal(rateLimitRes.status, 'ERROR');
    assert.match(rateLimitRes.errorMessage, /rate limit/i);

    globalThis.fetch = async () =>
      makeJsonResponse(403, { message: 'Resource not accessible by personal access token' });
    const permRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'dispatch' },
      'gh-pat'
    );
    assert.equal(permRes.status, 'ERROR');
    assert.match(permRes.errorMessage, /Actions: Read and write/);

    console.log('PASS: handleCiChecksRequest action=dispatch handles 204, 404 missing workflow, and 403 classification');
  }

  // 5. handleCiChecksRequest action='status' with failure log extraction & 404 generic runs fallback
  {
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: PRETTIER_SHA } });
      }
      if (u.includes(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/runs`)) {
        return makeJsonResponse(200, {
          workflow_runs: [
            {
              id: 701,
              name: 'Bridge Quality Checks',
              event: 'workflow_dispatch',
              status: 'completed',
              conclusion: 'failure',
              head_sha: BASE_SHA,
              html_url: 'https://github.com/acme/app/actions/runs/701',
              created_at: '2026-12-09T18:00:00Z',
              updated_at: '2026-12-09T18:01:00Z',
            },
          ],
        });
      }
      if (u.endsWith('/actions/runs/701/jobs?per_page=10')) {
        return makeJsonResponse(200, {
          jobs: [
            {
              id: 801,
              name: 'Quality Checks',
              conclusion: 'failure',
              steps: [
                { name: 'Checkout repository', conclusion: 'success' },
                { name: 'Run Check (Typecheck / Lint)', conclusion: 'failure' },
              ],
            },
          ],
        });
      }
      if (u.endsWith('/actions/jobs/801/logs')) {
        return makeJsonResponse(
          200,
          '2026-12-09T18:00:50.0000000Z \u001b[31msrc/app.ts(12,5): error TS2322: Type string is not assignable to number.\u001b[0m\nToken ghp_secret1234567890abcdef'
        );
      }
      throw new Error(`Unexpected URL in status test: ${u}`);
    };

    const statusRes = await handleCiChecksRequest(
      {
        repo: 'acme/app',
        branch: 'main',
        action: 'status',
        headSha: BASE_SHA,
        includeFailureLogs: true,
      },
      'gh-pat'
    );
    assert.equal(statusRes.status, 'OK');
    assert.equal(statusRes.latestBranchHeadOid, PRETTIER_SHA);
    assert.equal(statusRes.run?.id, 701);
    assert.equal(statusRes.run?.failedStepName, 'Run Check (Typecheck / Lint)');
    assert.equal(statusRes.failedStepName, 'Run Check (Typecheck / Lint)');
    assert.match(statusRes.failureLogExcerpt, /error TS2322/);
    assert.doesNotMatch(statusRes.failureLogExcerpt, /ghp_secret/);

    // 5b. 404 on bridge-checks.yml falls back to generic /actions/runs?branch=main
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      }
      if (u.includes(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/runs`)) {
        return makeJsonResponse(404, { message: 'Not Found' });
      }
      if (u.includes('/actions/runs?branch=main')) {
        return makeJsonResponse(200, {
          workflow_runs: [
            {
              id: 702,
              name: 'CI',
              event: 'push',
              status: 'completed',
              conclusion: 'success',
              head_sha: BASE_SHA,
              html_url: 'https://github.com/acme/app/actions/runs/702',
            },
          ],
        });
      }
      throw new Error(`Unexpected URL in fallback test: ${u}`);
    };

    const fallbackRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'status' },
      'gh-pat'
    );
    assert.equal(fallbackRes.status, 'OK');
    assert.equal(fallbackRes.run?.id, 702);
    assert.equal(fallbackRes.run?.conclusion, 'success');

    // 5c. Public fallback 403 rate-limit parity (F3) & headSha fallback when branch SHA moved (F1)
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: PRETTIER_SHA } });
      }
      const hasAuth = Boolean(init?.headers?.Authorization);
      if (hasAuth) {
        return makeJsonResponse(403, { message: 'Resource not accessible by personal access token' });
      }
      return makeJsonResponse(
        403,
        { message: 'API rate limit exceeded for public IP' },
        { 'x-ratelimit-remaining': '0' }
      );
    };
    const publicRateLimitRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'status' },
      'gh-pat'
    );
    assert.equal(publicRateLimitRes.status, 'OK');
    assert.equal(publicRateLimitRes.actionsAccess, 'unavailable');
    assert.match(publicRateLimitRes.errorMessage, /rate limit/i);

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: PRETTIER_SHA } });
      }
      return makeJsonResponse(200, {
        workflow_runs: [
          {
            id: 703,
            status: 'completed',
            conclusion: 'success',
            head_sha: PRETTIER_SHA,
            html_url: 'https://github.com/acme/app/actions/runs/703',
          },
        ],
      });
    };
    const movedShaStatusRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'status', headSha: BASE_SHA },
      'gh-pat'
    );
    assert.equal(movedShaStatusRes.status, 'OK');
    assert.equal(movedShaStatusRes.run?.id, 703, 'must fall back to latest branch run when headSha moved');

    // 5d. POST /api/ci-checks route auth gate in index.ts
    const env = { WORKER_SECRET: 'sec-123', BRIDGE_SECRET: '', GITHUB_PAT: 'gh-pat', GITHUB_TOKEN: '' };
    const unauthRes = await workerEntry.fetch(
      new Request('https://worker.test/api/ci-checks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ repo: 'acme/app', branch: 'main', action: 'status' }),
      }),
      env
    );
    assert.equal(unauthRes.status, 401);

    const authRes = await workerEntry.fetch(
      new Request('https://worker.test/api/ci-checks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: 'Bearer sec-123' },
        body: JSON.stringify({ repo: 'acme/app', branch: 'main', action: 'status' }),
      }),
      env
    );
    assert.equal(authRes.status, 200);
    const authJson = await authRes.json();
    assert.equal(authJson.status, 'OK');

    console.log('PASS: handleCiChecksRequest action=status extracts sanitized failure logs, falls back on 404/headSha move, classifies public 403 rate-limit, and enforces auth');
  }

  // 6. Pure HUD monitor evaluation & #solve repair prompt builder
  {
    const passedWithPrettierMove = evaluateCiCheckRun({
      run: {
        id: 900,
        status: 'completed',
        conclusion: 'success',
        headSha: BASE_SHA,
        htmlUrl: 'https://github.com/acme/app/actions/runs/900',
      },
      actionsAccess: 'ok',
      branch: 'main',
      baselineBranchHeadOid: BASE_SHA,
      latestBranchHeadOid: PRETTIER_SHA,
      polling: true,
      prettierMode: 'write',
    });
    assert.equal(passedWithPrettierMove.phase, 'passed');
    assert.equal(passedWithPrettierMove.headMoved, true);
    assert.equal(passedWithPrettierMove.newBranchHeadOid, PRETTIER_SHA);
    assert.match(passedWithPrettierMove.summaryMessage, /Prettier formatted branch/);

    const prompt = buildCiFailureRepairPrompt({
      repo: 'acme/app',
      branch: 'main',
      headSha: BASE_SHA,
      failedStepName: 'Run Tests',
      failureLogExcerpt: 'FAIL test/math.test.ts\nAssertionError: 2 !== 3',
      runUrl: 'https://github.com/acme/app/actions/runs/901',
    });
    assert.ok(prompt.startsWith(CI_FAILURE_PROMPT_HEADER_PREFIX));
    assert.match(prompt, /acme\/app/);
    assert.match(prompt, /Run Tests/);
    assert.match(prompt, /AssertionError: 2 !== 3/);

    const wfPatch = buildBridgeChecksWorkflowPatchPayload();
    assert.equal(wfPatch.patches.length, 1);
    assert.equal(wfPatch.patches[0].path, '.github/workflows/bridge-checks.yml');
    assert.equal(wfPatch.patches[0].action, 'create');
    console.log('PASS: evaluateCiCheckRun detects prettier --write HEAD advancement and builds #solve repair prompts');
  }

  // 7. Shadow-DOM HUD CI Checks UI controller (`initHudCiChecks`)
  {
    const gmStore = new Map();
    globalThis.document = { createElement: (tag) => makeEl(tag) };
    globalThis.GM_getValue = (key, fallback) => (gmStore.has(key) ? gmStore.get(key) : fallback);
    globalThis.GM_setValue = (key, value) => gmStore.set(key, value);

    const slot = makeEl('div');
    const oidBadge = makeEl('span');
    const queuedWorkflows = [];
    const injectedPrompts = [];

    const config = {
      workerUrl: 'https://worker.test',
      workerSecret: 'secret-token',
      owner: 'acme',
      repo: 'acme/app',
      branch: 'main',
      targetBranch: '',
      includePaths: '',
      includeFiles: '',
      onlyIncludePaths: false,
      onlyIncludeFiles: false,
      maxChunkChars: 85000,
      customInstruction: '',
      autoSend: false,
      includeRecentCommits: false,
      onlyLastCommits: false,
      lastCommitsCount: 30,
      includeDiffs: true,
      includeRelatedFiles: false,
      ciRunCheck: true,
      ciRunTest: true,
      ciPrettierMode: 'write',
      ciAutoTriggerOnCommit: true,
    };

    const state = {
      status: 'IDLE',
      statusMessage: 'Ready',
      headOid: BASE_SHA,
      targetHeadOid: '',
      targetHeadBranch: '',
      retryCount: 0,
      lastErrors: [],
      harvestedPatches: [],
      continuationQueue: [],
      continuationTotalParts: 0,
      continuationNextPartNumber: 0,
    };

    const dom = {
      ciChecksSlot: slot,
      oidBadge,
    };

    let apiCallIndex = 0;
    const apiResponses = [
      // 1st call: dispatch
      {
        status: 'DISPATCHED',
        actionsAccess: 'ok',
        latestBranchHeadOid: BASE_SHA,
        run: null,
      },
      // 2nd call: status poll -> completed with prettier --write moving branch HEAD to PRETTIER_SHA
      {
        status: 'OK',
        actionsAccess: 'ok',
        latestBranchHeadOid: PRETTIER_SHA,
        run: {
          id: 1001,
          status: 'completed',
          conclusion: 'success',
          headSha: BASE_SHA,
          htmlUrl: 'https://github.com/acme/app/actions/runs/1001',
        },
      },
      // 3rd call: manual refresh -> returns failure with log excerpt
      {
        status: 'OK',
        actionsAccess: 'ok',
        latestBranchHeadOid: PRETTIER_SHA,
        failedStepName: 'Run Check (Typecheck / Lint)',
        failureLogExcerpt: 'error TS2304: Cannot find name foo.',
        run: {
          id: 1002,
          status: 'completed',
          conclusion: 'failure',
          headSha: PRETTIER_SHA,
          htmlUrl: 'https://github.com/acme/app/actions/runs/1002',
          failedStepName: 'Run Check (Typecheck / Lint)',
        },
      },
    ];

    const controller = initHudCiChecks({
      dom,
      config,
      state,
      updateState: (partial) => {
        Object.assign(state, partial);
      },
      onQueueWorkflowPatch: (payload) => queuedWorkflows.push(payload),
      fetchCiChecks: async () => {
        const next = apiResponses[apiCallIndex] || apiResponses[apiResponses.length - 1];
        apiCallIndex += 1;
        return next;
      },
      injectPrompt: (promptText, autoSubmit, options) => {
        injectedPrompts.push({ promptText, autoSubmit, options });
        return true;
      },
      pollIntervalMs: 60_000,
      initialDelayMs: 60_000,
    });

    // Verify 1-click "+Workflow" button queues .github/workflows/bridge-checks.yml
    const buttons = Array.from(slot.querySelectorAll('button'));
    const addWfBtn = buttons.find((b) => b.textContent.includes('+Workflow'));
    assert.ok(addWfBtn, '+Workflow button must be rendered');
    addWfBtn.click();
    assert.equal(queuedWorkflows.length, 1);
    assert.equal(queuedWorkflows[0].patches[0].path, '.github/workflows/bridge-checks.yml');

    // Verify dispatchChecksNow + checkStatusNow syncs new HEAD when prettier --write commits
    await controller.dispatchChecksNow();
    await controller.checkStatusNow();
    assert.equal(state.headOid, PRETTIER_SHA, 'prettier --write SHA change must auto-sync state.headOid');
    assert.equal(oidBadge.textContent, PRETTIER_SHA, 'oidBadge must update to new prettier commit SHA');

    // Verify failure state reveals "🔧 Send CI Failure to Chat" and injects with autoSubmit=false
    await controller.checkStatusNow();
    const repairBtn = Array.from(slot.querySelectorAll('button')).find((b) =>
      b.textContent.includes('Send CI Failure to Chat')
    );
    assert.ok(repairBtn, 'repair button must exist');
    assert.equal(repairBtn.style.display, 'inline-flex', 'repair button must be visible on CI failure');
    repairBtn.click();

    assert.equal(injectedPrompts.length, 1);
    assert.equal(injectedPrompts[0].autoSubmit, false, 'CI repair prompt must never auto-submit');
    assert.equal(
      injectedPrompts[0].options?.replacePrefix,
      CI_FAILURE_PROMPT_HEADER_PREFIX,
      'must replace existing CI repair prompt in-place'
    );
    assert.match(injectedPrompts[0].promptText, /Cannot find name foo/);
    assert.equal(repairBtn.textContent, '✅ CI Repair Prompt Inserted');

    controller.stopPolling();

    // 7b. Manual checkStatusNow() (↻ without prior dispatchChecksNow) syncs OID & target-branch isolation (F1 & F2)
    state.headOid = BASE_SHA;
    state.targetHeadOid = '';
    state.targetHeadBranch = '';
    oidBadge.textContent = BASE_SHA;

    const recordedRequests = [];
    const manualController = initHudCiChecks({
      dom,
      config,
      state,
      updateState: (partial) => Object.assign(state, partial),
      fetchCiChecks: async (_cfg, req) => {
        recordedRequests.push(req);
        if (req.action === 'dispatch') {
          return { status: 'DISPATCHED', actionsAccess: 'ok' };
        }
        return {
          status: 'OK',
          actionsAccess: 'ok',
          latestBranchHeadOid: PRETTIER_SHA,
          run: {
            id: 1003,
            status: 'completed',
            conclusion: 'success',
            headSha: PRETTIER_SHA,
            htmlUrl: 'https://github.com/acme/app/actions/runs/1003',
          },
        };
      },
      pollIntervalMs: 60_000,
      initialDelayMs: 60_000,
    });

    await manualController.checkStatusNow();
    assert.equal(recordedRequests[0].headSha, undefined, 'manual ↻ when not polling must not send stale headSha');
    assert.equal(
      state.headOid,
      PRETTIER_SHA,
      'manual ↻ without prior dispatch must compare against state.headOid and sync prettier SHA'
    );
    assert.equal(oidBadge.textContent, PRETTIER_SHA);

    // Target-branch isolation: when targetBranch is active and state.targetHeadOid is empty,
    // dispatch must NOT leak base-branch state.headOid as headSha on subsequent poll.
    config.targetBranch = 'feat/ci';
    state.headOid = BASE_SHA;
    state.targetHeadOid = '';
    state.targetHeadBranch = '';
    await manualController.dispatchChecksNow();
    assert.equal(manualController.isPolling(), true);
    await manualController.checkStatusNow();
    const lastStatusReq = recordedRequests[recordedRequests.length - 1];
    assert.equal(lastStatusReq.branch, 'feat/ci');
    assert.equal(
      lastStatusReq.headSha,
      undefined,
      'targetBranch dispatch must not fall back to base-branch state.headOid'
    );
    manualController.stopPolling();
    assert.equal(manualController.isPolling(), false);

    console.log('PASS: initHudCiChecks dispatches, auto-syncs prettier --write OIDs (including manual ↻), isolates targetBranch baselines, queues workflow template, and injects #solve prompt');
  }

  // 8. Verify <= 440 line-count headroom for ciChecks.ts and hudCiChecks.ts (F5)
  {
    const ciChecksLines = fs
      .readFileSync(path.join(ROOT, 'packages/edge-worker/src/modules/ciChecks.ts'), 'utf8')
      .split(/\r?\n/).length;
    const hudCiChecksLines = fs
      .readFileSync(path.join(ROOT, 'packages/userscript-hud/src/ui/hudCiChecks.ts'), 'utf8')
      .split(/\r?\n/).length;
    assert.ok(ciChecksLines <= 440, `ciChecks.ts must be <= 440 lines (got ${ciChecksLines})`);
    assert.ok(hudCiChecksLines <= 440, `hudCiChecks.ts must be <= 440 lines (got ${hudCiChecksLines})`);
    console.log(`PASS: line-count headroom verified (ciChecks.ts=${ciChecksLines}L, hudCiChecks.ts=${hudCiChecksLines}L)`);
  }
} finally {
  globalThis.fetch = originalFetch;
}

console.log('Configurable CI checks (/api/ci-checks & HUD bar) suite: PASS');

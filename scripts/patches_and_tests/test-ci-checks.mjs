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
      const isClass = selector.startsWith('.');
      const targetClass = isClass ? selector.slice(1) : '';
      const targetTag = selector.toUpperCase();
      const out = [];
      const walk = (node) => {
        for (const c of node.children || []) {
          const matched = isClass
            ? String(c.className || '')
                .split(/\s+/)
                .includes(targetClass)
            : c.tagName === targetTag;
          if (matched) out.push(c);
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
  readResponseTailText,
  DEFAULT_CI_WORKFLOW_FILE,
  MAX_FAILURE_LOG_CHARS,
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

const storageUrl = await bundleModule('packages/userscript-hud/src/services/storage.ts');
const { loadHudConfig } = await import(storageUrl);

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
      'must guard against [skip ci] loops',
    );
    assert.match(
      yamlText,
      /style: auto-format with prettier \[skip ci\] \[no-bump\]/,
      'prettier --write commit must include [skip ci] [no-bump]',
    );
    assert.doesNotMatch(yamlText, /\beval\b/, 'workflow YAML must contain zero eval statements');
    assert.equal(
      yamlText.replace(/\r\n/g, '\n').trim(),
      BRIDGE_CHECKS_WORKFLOW_YAML.replace(/\r\n/g, '\n').trim(),
      'bundled BRIDGE_CHECKS_WORKFLOW_YAML template must stay in sync with .github/workflows/bridge-checks.yml',
    );
    assert.match(
      yamlText,
      /'!\.github\/workflows\/\*\*'/,
      'prettier steps must exclude .github/workflows/** so GITHUB_TOKEN never modifies workflow files',
    );
    assert.match(
      yamlText,
      /git checkout -- \.github\/workflows\//,
      'prettier --write step must restore .github/workflows/ before staging and pushing',
    );
    assert.match(
      yamlText,
      /--end-of-line auto --write \./,
      'prettier --write step must pass --end-of-line auto for CRLF repo compatibility',
    );
    assert.match(
      yamlText,
      /--end-of-line auto --check \./,
      'prettier --check step must pass --end-of-line auto for CRLF repo compatibility',
    );
    const prettierrcPath = path.join(ROOT, '.prettierrc');
    if (fs.existsSync(prettierrcPath)) {
      const prettierrc = JSON.parse(fs.readFileSync(prettierrcPath, 'utf8'));
      assert.equal(prettierrc.endOfLine, 'auto', '.prettierrc must set endOfLine to "auto" for CRLF checkouts');
    }
    const writeStepIdx = yamlText.indexOf('- name: Run Prettier (Write)');
    const checkStepIdx = yamlText.indexOf('- name: Run Check / Typecheck');
    const testStepIdx = yamlText.indexOf('- name: Run Tests');
    const commitStepIdx = yamlText.indexOf('- name: Commit & Push Prettier Changes');
    assert.ok(
      writeStepIdx !== -1 && checkStepIdx !== -1 && testStepIdx !== -1 && commitStepIdx !== -1,
      'workflow must define Run Prettier (Write), Run Check / Typecheck, Run Tests, and Commit & Push Prettier Changes steps',
    );
    assert.ok(
      writeStepIdx < checkStepIdx && writeStepIdx < testStepIdx,
      'Run Prettier (Write) must appear before Run Check / Typecheck and Run Tests',
    );
    assert.ok(
      commitStepIdx > checkStepIdx && commitStepIdx > testStepIdx,
      'Commit & Push Prettier Changes must appear after Run Check / Typecheck and Run Tests',
    );
    const prettierIgnoreText = fs.readFileSync(path.join(ROOT, '.prettierignore'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(prettierIgnoreText, /^\.github\/workflows\/$/m, '.prettierignore must exclude .github/workflows/');
    assert.match(prettierIgnoreText, /^\*\.jsonc$/m, '.prettierignore must exclude *.jsonc');
    assert.match(prettierIgnoreText, /^\*\.md$/m, '.prettierignore must exclude *.md');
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
      {
        repo: 'acme/app',
        branch: 'main',
        action: 'status',
        workflowFile: '../hack.yml',
      },
      {
        repo: 'acme/app',
        branch: 'main',
        action: 'status',
        headSha: 'not-a-sha!',
      },
      { repo: 'acme/app', branch: 'main', action: 'status', afterRunId: -1 },
      { repo: 'acme/app', branch: 'main', action: 'status', afterRunId: 1.5 },
      {
        repo: 'acme/app',
        branch: 'main',
        action: 'status',
        minCreatedAt: 'not-a-date',
      },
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

  // 4. handleCiChecksRequest action='dispatch' (baselineRunId + dispatchedAt, 204 success, 404 missing workflow, 403 classification)
  {
    let dispatchedBody = null;
    const callOrder = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/runs?branch=main&per_page=1`)) {
        callOrder.push('baseline');
        return makeJsonResponse(200, { workflow_runs: [{ id: 699 }] });
      }
      if (u.endsWith(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/dispatches`)) {
        callOrder.push('dispatch');
        dispatchedBody = JSON.parse(init.body);
        return makeJsonResponse(204, '');
      }
      if (u.endsWith('/git/ref/heads/main')) {
        callOrder.push('ref');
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
      'gh-pat',
    );
    assert.equal(dispatchRes.status, 'DISPATCHED');
    assert.equal(dispatchRes.actionsAccess, 'ok');
    assert.equal(dispatchRes.latestBranchHeadOid, BASE_SHA);
    assert.equal(dispatchRes.baselineRunId, 699, 'dispatch must capture baselineRunId before POST dispatches');
    assert.ok(
      typeof dispatchRes.dispatchedAt === 'string' && Number.isFinite(Date.parse(dispatchRes.dispatchedAt)),
      'dispatch must return valid ISO dispatchedAt timestamp',
    );
    assert.ok(
      callOrder.indexOf('baseline') !== -1 && callOrder.indexOf('baseline') < callOrder.indexOf('dispatch'),
      'baseline run lookup must execute before POST dispatches',
    );
    assert.deepEqual(dispatchedBody, {
      ref: 'main',
      inputs: {
        run_check: 'true',
        run_test: 'false',
        prettier_mode: 'write',
      },
    });

    // 4a. Empty workflow_runs history yields baselineRunId === 0
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/runs?branch=main&per_page=1`)) {
        return makeJsonResponse(200, { workflow_runs: [] });
      }
      if (u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      }
      if (u.endsWith(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/dispatches`)) {
        return makeJsonResponse(204, '');
      }
      throw new Error(`Unexpected URL in empty baseline dispatch test: ${u}`);
    };
    const emptyBaselineRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'dispatch' },
      'gh-pat',
    );
    assert.equal(emptyBaselineRes.status, 'DISPATCHED');
    assert.equal(emptyBaselineRes.baselineRunId, 0);

    // 4b. 404 missing workflow file
    globalThis.fetch = async () => makeJsonResponse(404, { message: 'Not Found' });
    const missingWfRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'dispatch' },
      'gh-pat',
    );
    assert.equal(missingWfRes.status, 'ERROR');
    assert.equal(missingWfRes.actionsAccess, 'unavailable');
    assert.match(missingWfRes.errorMessage, /\+Workflow/);

    // 4c. 403 rate-limit vs 403 missing Actions: Read and write
    globalThis.fetch = async () =>
      makeJsonResponse(403, { message: 'API rate limit exceeded' }, { 'x-ratelimit-remaining': '0' });
    const rateLimitRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'dispatch' },
      'gh-pat',
    );
    assert.equal(rateLimitRes.status, 'ERROR');
    assert.match(rateLimitRes.errorMessage, /rate limit/i);

    globalThis.fetch = async () =>
      makeJsonResponse(403, {
        message: 'Resource not accessible by personal access token',
      });
    const permRes = await handleCiChecksRequest({ repo: 'acme/app', branch: 'main', action: 'dispatch' }, 'gh-pat');
    assert.equal(permRes.status, 'ERROR');
    assert.match(permRes.errorMessage, /Actions: Read and write/);

    console.log(
      'PASS: handleCiChecksRequest action=dispatch handles 204, 404 missing workflow, and 403 classification',
    );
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
          '2026-12-09T18:00:50.0000000Z \u001b[31msrc/app.ts(12,5): error TS2322: Type string is not assignable to number.\u001b[0m\nToken ghp_secret1234567890abcdef',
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
      'gh-pat',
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

    const fallbackRes = await handleCiChecksRequest({ repo: 'acme/app', branch: 'main', action: 'status' }, 'gh-pat');
    assert.equal(fallbackRes.status, 'OK');
    assert.equal(fallbackRes.run?.id, 702);
    assert.equal(fallbackRes.run?.conclusion, 'success');

    // 5c. Public fallback 403 rate-limit parity, private-repo 403->404 Actions: Read preservation, and strict run correlation
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: PRETTIER_SHA } });
      }
      const hasAuth = Boolean(init?.headers?.Authorization);
      if (hasAuth) {
        return makeJsonResponse(403, {
          message: 'Resource not accessible by personal access token',
        });
      }
      return makeJsonResponse(
        403,
        { message: 'API rate limit exceeded for public IP' },
        { 'x-ratelimit-remaining': '0' },
      );
    };
    const publicRateLimitRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'status' },
      'gh-pat',
    );
    assert.equal(publicRateLimitRes.status, 'OK');
    assert.equal(publicRateLimitRes.actionsAccess, 'unavailable');
    assert.match(publicRateLimitRes.errorMessage, /rate limit/i);

    // 5c-ii. Private-repo 403 -> unauthenticated 404 must preserve original authenticated 403 Actions: Read guidance
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      }
      const hasAuth = Boolean(init?.headers?.Authorization);
      if (hasAuth) {
        return makeJsonResponse(403, {
          message: 'Resource not accessible by personal access token',
        });
      }
      return makeJsonResponse(404, { message: 'Not Found' });
    };
    const privateRepo403Res = await handleCiChecksRequest(
      { repo: 'acme/private-app', branch: 'main', action: 'status' },
      'gh-pat',
    );
    assert.equal(privateRepo403Res.status, 'OK');
    assert.equal(privateRepo403Res.actionsAccess, 'unavailable');
    assert.equal(privateRepo403Res.run, null);
    assert.match(privateRepo403Res.errorMessage, /Actions: Read/);
    assert.doesNotMatch(privateRepo403Res.errorMessage, /not found/i);

    // 5c-iii. Strict run correlation: absent matching run returns run=null (no stale runs[0] fallback)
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
            created_at: '2026-12-09T18:00:00Z',
          },
        ],
      });
    };
    const absentRunRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'status', headSha: BASE_SHA },
      'gh-pat',
    );
    assert.equal(absentRunRes.status, 'OK');
    assert.equal(absentRunRes.run, null, 'must return run=null when headSha does not match instead of stale runs[0]');
    assert.equal(absentRunRes.latestBranchHeadOid, PRETTIER_SHA);

    // 5c-iv. Same-SHA re-run ignores id <= afterRunId and selects id > afterRunId
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      }
      return makeJsonResponse(200, {
        workflow_runs: [
          {
            id: 700,
            status: 'completed',
            conclusion: 'failure',
            head_sha: BASE_SHA,
            html_url: 'https://github.com/acme/app/actions/runs/700',
            created_at: '2026-12-09T18:00:00Z',
          },
        ],
      });
    };
    const preNewRunRes = await handleCiChecksRequest(
      {
        repo: 'acme/app',
        branch: 'main',
        action: 'status',
        headSha: BASE_SHA,
        afterRunId: 700,
      },
      'gh-pat',
    );
    assert.equal(preNewRunRes.status, 'OK');
    assert.equal(preNewRunRes.run, null, 'same-SHA run with id <= afterRunId must be ignored');

    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      }
      return makeJsonResponse(200, {
        workflow_runs: [
          {
            id: 705,
            status: 'in_progress',
            conclusion: null,
            head_sha: BASE_SHA,
            html_url: 'https://github.com/acme/app/actions/runs/705',
            created_at: '2026-12-09T18:05:02Z',
          },
          {
            id: 700,
            status: 'completed',
            conclusion: 'failure',
            head_sha: BASE_SHA,
            html_url: 'https://github.com/acme/app/actions/runs/700',
            created_at: '2026-12-09T18:00:00Z',
          },
        ],
      });
    };
    const rerunSelectedRes = await handleCiChecksRequest(
      {
        repo: 'acme/app',
        branch: 'main',
        action: 'status',
        headSha: BASE_SHA,
        afterRunId: 700,
      },
      'gh-pat',
    );
    assert.equal(rerunSelectedRes.status, 'OK');
    assert.equal(rerunSelectedRes.run?.id, 705, 'must select strictly newer run with id > afterRunId');
    assert.equal(rerunSelectedRes.run?.status, 'in_progress');

    // 5c-v. minCreatedAt correlation ignores older runs and picks runs created after dispatch
    const minCreatedMatchRes = await handleCiChecksRequest(
      {
        repo: 'acme/app',
        branch: 'main',
        action: 'status',
        headSha: BASE_SHA,
        minCreatedAt: '2026-12-09T18:05:00Z',
      },
      'gh-pat',
    );
    assert.equal(minCreatedMatchRes.status, 'OK');
    assert.equal(minCreatedMatchRes.run?.id, 705);
    const minCreatedFutureRes = await handleCiChecksRequest(
      {
        repo: 'acme/app',
        branch: 'main',
        action: 'status',
        headSha: BASE_SHA,
        minCreatedAt: '2026-12-09T18:10:00Z',
      },
      'gh-pat',
    );
    assert.equal(minCreatedFutureRes.status, 'OK');
    assert.equal(minCreatedFutureRes.run, null);

    // 5c-vi. Post-dispatch concurrent push: when afterRunId filters to strictly newer runs, fall back to filteredRuns[0] even if head_sha moved
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: PRETTIER_SHA } });
      }
      return makeJsonResponse(200, {
        workflow_runs: [
          {
            id: 706,
            status: 'in_progress',
            conclusion: null,
            head_sha: PRETTIER_SHA,
            html_url: 'https://github.com/acme/app/actions/runs/706',
            created_at: '2026-12-09T18:06:00Z',
          },
          {
            id: 700,
            status: 'completed',
            conclusion: 'failure',
            head_sha: BASE_SHA,
            html_url: 'https://github.com/acme/app/actions/runs/700',
            created_at: '2026-12-09T18:00:00Z',
          },
        ],
      });
    };
    const concurrentPushRes = await handleCiChecksRequest(
      {
        repo: 'acme/app',
        branch: 'main',
        action: 'status',
        headSha: BASE_SHA,
        afterRunId: 700,
      },
      'gh-pat',
    );
    assert.equal(concurrentPushRes.status, 'OK');
    assert.equal(
      concurrentPushRes.run?.id,
      706,
      'post-dispatch filter must correlate to strictly newer filteredRuns[0] when head_sha moved concurrently',
    );

    // 5d. POST /api/ci-checks route auth gate in index.ts
    const env = {
      WORKER_SECRET: 'sec-123',
      BRIDGE_SECRET: '',
      GITHUB_PAT: 'gh-pat',
      GITHUB_TOKEN: '',
    };
    const unauthRes = await workerEntry.fetch(
      new Request('https://worker.test/api/ci-checks', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          repo: 'acme/app',
          branch: 'main',
          action: 'status',
        }),
      }),
      env,
    );
    assert.equal(unauthRes.status, 401);

    const authRes = await workerEntry.fetch(
      new Request('https://worker.test/api/ci-checks', {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: 'Bearer sec-123',
        },
        body: JSON.stringify({
          repo: 'acme/app',
          branch: 'main',
          action: 'status',
        }),
      }),
      env,
    );
    assert.equal(authRes.status, 200);
    const authJson = await authRes.json();
    assert.equal(authJson.status, 'OK');

    // 5e. Bounded streaming job log reader (`readResponseTailText` cap + end-to-end streaming tail extraction)
    let chunksPulled = 0;
    let streamCancelled = false;
    const encoder = new TextEncoder();
    const cappedStream = new ReadableStream(
      {
        pull(controller) {
          chunksPulled += 1;
          const marker = `CHUNK_${String(chunksPulled).padStart(2, '0')}_`;
          const payload = marker + 'x'.repeat(256 - marker.length);
          controller.enqueue(encoder.encode(payload));
        },
        cancel() {
          streamCancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const cappedTail = await readResponseTailText(new Response(cappedStream, { status: 200 }), 128, 512);
    assert.equal(streamCancelled, true, 'readResponseTailText must cancel stream once maxReadBytes is reached');
    assert.equal(chunksPulled, 2, 'readResponseTailText must stop pulling chunks after hitting maxReadBytes');
    assert.equal(cappedTail.length, 128, 'readResponseTailText must keep bounded maxTailBytes rolling tail');
    assert.ok(cappedTail.endsWith('x'.repeat(128)), 'rolling tail must contain the final chunk bytes');

    const streamLogChunks = [];
    const noiseLine = '2026-12-09T18:00:00.0000000Z ' + 'a'.repeat(1000) + '\n';
    for (let i = 0; i < 80; i += 1) streamLogChunks.push(encoder.encode(noiseLine));
    streamLogChunks.push(
      encoder.encode(
        '2026-12-09T18:00:59.0000000Z \u001b[31mFAIL: streaming tail error\u001b[0m ghp_streamsecret1234567890abcd\n',
      ),
    );
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.endsWith('/git/ref/heads/main')) return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      if (u.includes(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/runs`)) {
        return makeJsonResponse(200, {
          workflow_runs: [
            {
              id: 709,
              status: 'completed',
              conclusion: 'failure',
              head_sha: BASE_SHA,
              html_url: 'https://github.com/acme/app/actions/runs/709',
            },
          ],
        });
      }
      if (u.endsWith('/actions/runs/709/jobs?per_page=10')) {
        return makeJsonResponse(200, {
          jobs: [
            {
              id: 809,
              name: 'Quality Checks',
              conclusion: 'failure',
              steps: [{ name: 'Run Tests', conclusion: 'failure' }],
            },
          ],
        });
      }
      if (u.endsWith('/actions/jobs/809/logs')) {
        let idx = 0;
        const bodyStream = new ReadableStream({
          pull(controller) {
            if (idx < streamLogChunks.length) controller.enqueue(streamLogChunks[idx++]);
            else controller.close();
          },
        });
        return new Response(bodyStream, { status: 200 });
      }
      throw new Error(`Unexpected URL in streaming log test: ${u}`);
    };
    const streamStatusRes = await handleCiChecksRequest(
      {
        repo: 'acme/app',
        branch: 'main',
        action: 'status',
        headSha: BASE_SHA,
        includeFailureLogs: true,
      },
      'gh-pat',
    );
    assert.equal(streamStatusRes.status, 'OK');
    assert.match(streamStatusRes.failureLogExcerpt, /FAIL: streaming tail error/);
    assert.doesNotMatch(streamStatusRes.failureLogExcerpt, /ghp_streamsecret/);
    assert.match(streamStatusRes.failureLogExcerpt, /\[REDACTED_GITHUB_TOKEN\]/);
    assert.doesNotMatch(streamStatusRes.failureLogExcerpt, /\u001b\[/);
    assert.ok(
      streamStatusRes.failureLogExcerpt.length <= MAX_FAILURE_LOG_CHARS + 64,
      'streamed failureLogExcerpt must stay bounded to MAX_FAILURE_LOG_CHARS',
    );

    console.log(
      'PASS: handleCiChecksRequest action=status enforces strict correlation, preserves private-repo 403->404, caps streaming logs, and enforces auth',
    );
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
      ciChecksExpanded: false,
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

    const updateStateCalls = [];
    const sentRequests = [];
    let apiCallIndex = 0;
    const apiResponses = [
      // 1st call: dispatch
      {
        status: 'DISPATCHED',
        actionsAccess: 'ok',
        baselineRunId: 999,
        dispatchedAt: '2026-12-09T18:00:00.000Z',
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
        updateStateCalls.push(partial);
        Object.assign(state, partial);
      },
      onQueueWorkflowPatch: (payload) => queuedWorkflows.push(payload),
      fetchCiChecks: async (_cfg, req) => {
        sentRequests.push(req);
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

    const toggleBtn = slot.querySelectorAll('.hud-ci-toggle-btn')[0];
    const bodyEl = slot.querySelectorAll('.hud-ci-checks-body')[0];
    const ciPill = slot.querySelectorAll('.hud-deploy-pill')[0];
    const msgEl = slot.querySelectorAll('.hud-deploy-msg')[0];
    const buttons = Array.from(slot.querySelectorAll('button'));
    const addWfBtn = buttons.find((b) => b.textContent.includes('+Workflow'));
    const openRunBtn = buttons.find((b) => b.textContent.includes('Logs'));
    const repairBtn = buttons.find((b) => b.textContent.includes('Send CI Failure to Chat'));

    // Verify collapsible CI bar defaults collapsed and persists toggle state via ci_checks_expanded
    assert.ok(
      toggleBtn && bodyEl && ciPill && msgEl && openRunBtn && repairBtn,
      'collapsible CI bar elements must exist',
    );
    assert.equal(bodyEl.className, 'hud-ci-checks-body collapsed');
    assert.equal(toggleBtn.textContent, '▸');
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'false');

    toggleBtn.click();
    assert.equal(bodyEl.className, 'hud-ci-checks-body');
    assert.equal(toggleBtn.textContent, '▾');
    assert.equal(toggleBtn.getAttribute('aria-expanded'), 'true');
    assert.equal(config.ciChecksExpanded, true);
    assert.equal(loadHudConfig().ciChecksExpanded, true, 'expanding CI bar must persist ci_checks_expanded=true');

    toggleBtn.click();
    assert.equal(bodyEl.className, 'hud-ci-checks-body collapsed');
    assert.equal(toggleBtn.textContent, '▸');
    assert.equal(config.ciChecksExpanded, false);
    assert.equal(loadHudConfig().ciChecksExpanded, false, 'collapsing CI bar must persist ci_checks_expanded=false');

    // Verify 1-click "+Workflow" button queues .github/workflows/bridge-checks.yml and auto-expands in-memory only
    assert.ok(addWfBtn, '+Workflow button must be rendered');
    addWfBtn.click();
    assert.equal(queuedWorkflows.length, 1);
    assert.equal(queuedWorkflows[0].patches[0].path, '.github/workflows/bridge-checks.yml');
    assert.equal(bodyEl.className, 'hud-ci-checks-body');
    assert.equal(config.ciChecksExpanded, false, 'auto-expand on +Workflow must not overwrite saved preference');
    toggleBtn.click();
    assert.equal(bodyEl.className, 'hud-ci-checks-body collapsed');

    // Verify dispatchChecksNow + checkStatusNow forwards afterRunId/minCreatedAt and syncs HEAD via updateState
    const updateCallsBeforeMove = updateStateCalls.length;
    await controller.dispatchChecksNow();
    await controller.checkStatusNow();
    assert.equal(sentRequests[1].afterRunId, 999, 'active poll must forward baselineRunId as afterRunId');
    assert.equal(
      sentRequests[1].minCreatedAt,
      '2026-12-09T18:00:00.000Z',
      'active poll must forward dispatchedAt as minCreatedAt',
    );
    assert.equal(state.headOid, PRETTIER_SHA, 'prettier --write SHA change must auto-sync state.headOid');
    assert.equal(oidBadge.textContent, PRETTIER_SHA, 'oidBadge must update to new prettier commit SHA');
    assert.ok(
      updateStateCalls.length > updateCallsBeforeMove,
      'syncBranchOidIfMoved must call updateState so oidBadge styling and Next Batch stay in sync',
    );

    // Verify failure state auto-expands body (without mutating saved preference), reveals repair button, and injects safely
    assert.equal(bodyEl.className, 'hud-ci-checks-body collapsed');
    await controller.checkStatusNow();
    assert.equal(
      sentRequests[2].afterRunId,
      undefined,
      'manual refresh after polling stops must not send stale afterRunId',
    );
    assert.equal(bodyEl.className, 'hud-ci-checks-body', 'CI failure must auto-expand collapsible body');
    assert.equal(config.ciChecksExpanded, false, 'CI failure auto-expand must preserve user collapsed preference');
    assert.equal(loadHudConfig().ciChecksExpanded, false);
    assert.equal(openRunBtn.style.display, 'inline-flex', 'Logs link button must be visible on CI run');
    assert.equal(repairBtn.style.display, 'inline-flex', 'repair button must be visible on CI failure');
    repairBtn.click();

    assert.equal(injectedPrompts.length, 1);
    assert.equal(injectedPrompts[0].autoSubmit, false, 'CI repair prompt must never auto-submit');
    assert.equal(
      injectedPrompts[0].options?.replacePrefix,
      CI_FAILURE_PROMPT_HEADER_PREFIX,
      'must replace existing CI repair prompt in-place',
    );
    assert.match(injectedPrompts[0].promptText, /Cannot find name foo/);
    assert.equal(repairBtn.textContent, '✅ CI Repair Prompt Inserted');

    // Verify stopPolling() resets repairBtn, openRunBtn, ciPill, default message, and cached failure details
    controller.stopPolling();
    assert.equal(controller.isPolling(), false);
    assert.equal(repairBtn.style.display, 'none', 'stopPolling must hide repairBtn');
    assert.equal(openRunBtn.style.display, 'none', 'stopPolling must hide openRunBtn');
    assert.equal(ciPill.className, 'hud-deploy-pill idle', 'stopPolling must reset ciPill tone');
    assert.equal(ciPill.textContent, 'CI: idle', 'stopPolling must reset ciPill text');
    assert.match(msgEl.textContent, /Select checks/);
    repairBtn.click();
    assert.doesNotMatch(
      injectedPrompts[1].promptText,
      /Cannot find name foo|Run Check \(Typecheck \/ Lint\)|runs\/1002/,
      'stopPolling must clear cached failure step, log excerpt, and run URL',
    );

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
      'manual ↻ without prior dispatch must compare against state.headOid and sync prettier SHA',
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
      'targetBranch dispatch must not fall back to base-branch state.headOid',
    );
    manualController.stopPolling();
    assert.equal(manualController.isPolling(), false);

    // 7c. Manual ↻ without workerSecret displays warning, auto-expands body, and skips fetch
    const noSecretSlot = makeEl('div');
    const noSecretConfig = {
      ...config,
      workerSecret: '',
      ciChecksExpanded: false,
    };
    let noSecretFetchCount = 0;
    const noSecretController = initHudCiChecks({
      dom: { ciChecksSlot: noSecretSlot, oidBadge: makeEl('span') },
      config: noSecretConfig,
      state,
      updateState: () => {},
      fetchCiChecks: async () => {
        noSecretFetchCount += 1;
        return { status: 'OK' };
      },
      pollIntervalMs: 60_000,
      initialDelayMs: 60_000,
    });
    const noSecretBody = noSecretSlot.querySelectorAll('.hud-ci-checks-body')[0];
    const noSecretMsg = noSecretSlot.querySelectorAll('.hud-deploy-msg')[0];
    assert.equal(noSecretBody.className, 'hud-ci-checks-body collapsed');
    await noSecretController.checkStatusNow();
    assert.equal(noSecretFetchCount, 0, 'manual ↻ without workerSecret must not call worker');
    assert.match(noSecretMsg.textContent, /Set your Worker Secret/i);
    assert.equal(noSecretBody.className, 'hud-ci-checks-body', 'missing-secret warning must auto-expand body');
    assert.equal(noSecretConfig.ciChecksExpanded, false, 'missing-secret auto-expand must not mutate saved preference');

    // 7d. Mid-run head-move polling correlation: latestBranchHeadOid moves while run is in_progress
    // HUD must sync state.headOid immediately AND keep sending dispatchedHeadSha (BASE_SHA) + afterRunId on poll 2.
    const midSlot = makeEl('div');
    const midOidBadge = makeEl('span');
    midOidBadge.textContent = BASE_SHA;
    const midConfig = {
      ...config,
      targetBranch: '',
      ciPrettierMode: 'write',
    };
    const midState = {
      ...state,
      headOid: BASE_SHA,
      targetHeadOid: '',
      targetHeadBranch: '',
    };
    const midRequests = [];
    let midCallIdx = 0;
    const midResponses = [
      {
        status: 'DISPATCHED',
        actionsAccess: 'ok',
        baselineRunId: 1200,
        dispatchedAt: '2026-12-09T19:00:00.000Z',
        latestBranchHeadOid: BASE_SHA,
        run: null,
      },
      {
        status: 'OK',
        actionsAccess: 'ok',
        latestBranchHeadOid: PRETTIER_SHA,
        run: {
          id: 1201,
          status: 'in_progress',
          conclusion: null,
          headSha: BASE_SHA,
          htmlUrl: 'https://github.com/acme/app/actions/runs/1201',
        },
      },
      {
        status: 'OK',
        actionsAccess: 'ok',
        latestBranchHeadOid: PRETTIER_SHA,
        run: {
          id: 1201,
          status: 'completed',
          conclusion: 'success',
          headSha: BASE_SHA,
          htmlUrl: 'https://github.com/acme/app/actions/runs/1201',
        },
      },
    ];
    const midController = initHudCiChecks({
      dom: { ciChecksSlot: midSlot, oidBadge: midOidBadge },
      config: midConfig,
      state: midState,
      updateState: (partial) => Object.assign(midState, partial),
      fetchCiChecks: async (_cfg, req) => {
        midRequests.push(req);
        const res = midResponses[midCallIdx] || midResponses[midResponses.length - 1];
        midCallIdx += 1;
        return res;
      },
      pollIntervalMs: 60_000,
      initialDelayMs: 60_000,
    });
    await midController.dispatchChecksNow();
    assert.equal(midController.isPolling(), true);
    // Poll 1: run still in_progress while branch head moved to PRETTIER_SHA
    await midController.checkStatusNow();
    assert.equal(midState.headOid, PRETTIER_SHA, 'mid-run head move must sync state.headOid immediately');
    assert.equal(midOidBadge.textContent, PRETTIER_SHA, 'mid-run head move must update oidBadge');
    assert.equal(midController.isPolling(), true, 'polling must continue while run is still in_progress');
    // Poll 2: must keep sending dispatched BASE_SHA (not PRETTIER_SHA) and afterRunId, then complete cleanly
    await midController.checkStatusNow();
    assert.equal(
      midRequests[2].headSha,
      BASE_SHA,
      'poll 2 must still send dispatchedHeadSha (BASE_SHA), not moved PRETTIER_SHA',
    );
    assert.equal(midRequests[2].afterRunId, 1200, 'poll 2 must preserve afterRunId');
    assert.equal(midController.isPolling(), false, 'poll 2 completion must stop polling cleanly');

    // 7e. Failed re-dispatch while polling must reset polling=false & clear stale dispatch correlation,
    // and switching active branch mid-poll must clear stale afterRunId/minCreatedAt/headSha.
    const edgeSlot = makeEl('div');
    const edgeConfig = { ...config, targetBranch: 'feat/ci', ciChecksExpanded: false };
    const edgeState = { ...state, headOid: BASE_SHA, targetHeadOid: '', targetHeadBranch: '' };
    const edgeRequests = [];
    let edgeStep = 0;
    const edgeController = initHudCiChecks({
      dom: { ciChecksSlot: edgeSlot, oidBadge: makeEl('span') },
      config: edgeConfig,
      state: edgeState,
      updateState: (partial) => Object.assign(edgeState, partial),
      fetchCiChecks: async (_cfg, req) => {
        edgeRequests.push(req);
        edgeStep += 1;
        if (edgeStep === 1) {
          return {
            status: 'DISPATCHED',
            actionsAccess: 'ok',
            baselineRunId: 2000,
            dispatchedAt: '2026-12-10T04:00:00.000Z',
            latestBranchHeadOid: BASE_SHA,
          };
        }
        if (edgeStep === 2) {
          return { status: 'ERROR', actionsAccess: 'unavailable', errorMessage: 'Rate limit' };
        }
        if (edgeStep === 4) {
          return {
            status: 'DISPATCHED',
            actionsAccess: 'ok',
            baselineRunId: 2100,
            dispatchedAt: '2026-12-10T04:05:00.000Z',
            latestBranchHeadOid: BASE_SHA,
          };
        }
        return { status: 'OK', actionsAccess: 'ok', latestBranchHeadOid: BASE_SHA, run: null };
      },
      pollIntervalMs: 60_000,
      initialDelayMs: 60_000,
    });
    const edgeTitle = edgeSlot.querySelectorAll('.hud-deploy-title')[0];
    await edgeController.dispatchChecksNow();
    assert.equal(edgeController.isPolling(), true);
    // Re-dispatch fails while already polling -> polling must stop and title reset
    await edgeController.dispatchChecksNow();
    assert.equal(edgeController.isPolling(), false, 'failed re-dispatch must stop prior active polling');
    assert.equal(
      edgeTitle.textContent,
      '🧪 CI',
      'title must not remain stuck showing poll counter after failed re-dispatch',
    );
    // Subsequent manual ↻ must not carry stale afterRunId / minCreatedAt / headSha
    await edgeController.checkStatusNow();
    assert.equal(edgeRequests[2].afterRunId, undefined);
    assert.equal(edgeRequests[2].minCreatedAt, undefined);
    assert.equal(edgeRequests[2].headSha, undefined);

    // Branch switches programmatically while polling -> stale correlation filters must be cleared
    await edgeController.dispatchChecksNow();
    assert.equal(edgeController.isPolling(), true);
    edgeConfig.targetBranch = '';
    await edgeController.checkStatusNow();
    assert.equal(edgeRequests[4].branch, 'main');
    assert.equal(edgeRequests[4].afterRunId, undefined, 'branch switch mid-poll must clear stale afterRunId');
    assert.equal(edgeRequests[4].minCreatedAt, undefined, 'branch switch mid-poll must clear stale minCreatedAt');
    assert.equal(edgeRequests[4].headSha, undefined, 'branch switch mid-poll must clear stale headSha');
    edgeController.stopPolling();

    // 7f. shadowHud.ts must stop CI polling when Squash & Merge succeeds (targetBranch cleared programmatically)
    const shadowHudSrc = fs.readFileSync(path.join(ROOT, 'packages/userscript-hud/src/ui/shadowHud.ts'), 'utf8');
    const mergeCallbackMatch = shadowHudSrc.match(/onMergeSucceeded:\s*\([^)]*\)\s*=>\s*\{[\s\S]*?\n\s*\},/);
    assert.ok(mergeCallbackMatch, 'shadowHud.ts must define onMergeSucceeded callback');
    assert.match(
      mergeCallbackMatch[0],
      /ciChecks\?\.stopPolling\(\)/,
      'onMergeSucceeded must call ciChecks?.stopPolling() so merged target-branch CI state resets',
    );

    console.log(
      'PASS: initHudCiChecks handles collapsible toggle, strict polling correlation, mid-run head-move stability, failed re-dispatch/branch-switch resets, merge reset wiring, updateState OID sync, stopPolling reset, missing-secret warning, and #solve prompt injection',
    );
  }

  // 8. Verify < 500 line-count headroom for ciChecks.ts and hudCiChecks.ts (F5)
  {
    const ciChecksLines = fs
      .readFileSync(path.join(ROOT, 'packages/edge-worker/src/modules/ciChecks.ts'), 'utf8')
      .split(/\r?\n/).length;
    const hudCiChecksLines = fs
      .readFileSync(path.join(ROOT, 'packages/userscript-hud/src/ui/hudCiChecks.ts'), 'utf8')
      .split(/\r?\n/).length;
    assert.ok(ciChecksLines < 500, `ciChecks.ts must stay under 500 lines (got ${ciChecksLines})`);
    assert.ok(hudCiChecksLines < 500, `hudCiChecks.ts must stay under 500 lines (got ${hudCiChecksLines})`);
    console.log(`PASS: line-count gate enforced (ciChecks.ts=${ciChecksLines}L, hudCiChecks.ts=${hudCiChecksLines}L)`);
  }
} finally {
  globalThis.fetch = originalFetch;
}

console.log('Configurable CI checks (/api/ci-checks & HUD bar) suite: PASS');

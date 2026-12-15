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
  clearRepoBridgeConfigCache,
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
const { loadHudConfig, saveHudConfig, DEFAULT_HUD_CONFIG } = await import(storageUrl);

const originalFetch = globalThis.fetch;

try {
  // 1. Verify .github/workflows/bridge-checks.yml security & structure invariants
  {
    const workflowPath = path.join(ROOT, '.github/workflows/bridge-checks.yml');
    assert.ok(fs.existsSync(workflowPath), '.github/workflows/bridge-checks.yml must exist');
    const rawYamlText = fs.readFileSync(workflowPath, 'utf8');
    assert.equal(
      rawYamlText.includes('\r'),
      false,
      '.github/workflows/bridge-checks.yml must contain zero \\r characters',
    );
    assert.ok(
      rawYamlText.endsWith('\n') && !rawYamlText.endsWith('\n\n'),
      '.github/workflows/bridge-checks.yml must end with a single \\n',
    );
    const yamlText = rawYamlText.replace(/\r\n/g, '\n');

    assert.match(yamlText, /workflow_dispatch:/, 'must support workflow_dispatch');
    assert.match(yamlText, /^\s*pull_request:\s*$/m, 'must support pull_request trigger');
    assert.match(yamlText, /run_check:/, 'must define run_check input');
    assert.match(yamlText, /run_test:/, 'must define run_test input');
    assert.match(yamlText, /prettier_mode:/, 'must define prettier_mode input');
    assert.match(yamlText, /run_build:/, 'must define run_build input');
    assert.match(yamlText, /run_audit:/, 'must define run_audit input');
    assert.match(yamlText, /prettier_plugins:/, 'must define prettier_plugins input');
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
      yamlText,
      BRIDGE_CHECKS_WORKFLOW_YAML.replace(/\r\n/g, '\n'),
      'bundled BRIDGE_CHECKS_WORKFLOW_YAML template must be 100% byte-identical to .github/workflows/bridge-checks.yml',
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
      /--end-of-line auto --ignore-unknown --no-error-on-unmatched-pattern --write \./,
      'prettier --write step must pass --end-of-line auto for CRLF repo compatibility',
    );
    assert.match(
      yamlText,
      /--end-of-line auto --ignore-unknown --no-error-on-unmatched-pattern --check \./,
      'prettier --check step must pass --end-of-line auto for CRLF repo compatibility',
    );
    const prettierrcPath = path.join(ROOT, '.prettierrc');
    if (fs.existsSync(prettierrcPath)) {
      const prettierrc = JSON.parse(fs.readFileSync(prettierrcPath, 'utf8'));
      assert.equal(prettierrc.endOfLine, 'lf', '.prettierrc must set endOfLine to "lf" for Linux LF consistency');
    }
    assert.match(
      yamlText,
      /- name: Run Prettier \(Write\)\r?\n\s+if: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.prettier_mode == 'write' \}\}/,
      'Run Prettier (Write) must be strictly gated to workflow_dispatch',
    );
    assert.match(
      yamlText,
      /- name: Commit & Push Prettier Changes\r?\n\s+if: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.prettier_mode == 'write' \}\}/,
      'Commit & Push Prettier Changes must be strictly gated to workflow_dispatch',
    );
    const prettierWriteSection = yamlText.slice(
      yamlText.indexOf('- name: Run Prettier (Write)'),
      yamlText.indexOf('- name: Run Check / Typecheck'),
    );
    const prettierCommitSection = yamlText.slice(
      yamlText.indexOf('- name: Commit & Push Prettier Changes'),
      yamlText.indexOf('- name: Summarize Check Coverage'),
    );
    assert.match(
      prettierWriteSection,
      /git diff --name-only -z -- ':\(exclude\)\.github\/workflows\/\*\*' > \/tmp\/\.bridge-prettier-files/,
      'Run Prettier (Write) must capture Prettier-modified files into /tmp/.bridge-prettier-files with git diff --name-only -z',
    );
    assert.doesNotMatch(
      prettierCommitSection,
      /\bgit add -u\b/,
      'Commit & Push Prettier Changes must not contain git add -u',
    );
    assert.match(
      prettierCommitSection,
      /xargs -0 -r git add -- < \/tmp\/\.bridge-prettier-files/,
      'Commit & Push Prettier Changes must stage /tmp/.bridge-prettier-files via xargs -0 -r',
    );
    assert.match(
      prettierCommitSection,
      /git diff --cached --quiet/,
      'Commit & Push Prettier Changes must guard git commit with git diff --cached --quiet',
    );
    assert.match(yamlText, /\bruff check\b/, 'must support Python ruff checks');
    assert.match(yamlText, /\bpytest\b/, 'must support Python pytest');
    assert.match(yamlText, /\bgofmt -l\b/, 'must support Go gofmt');
    assert.match(yamlText, /\bgo vet \.\/\.\.\./, 'must support Go vet');
    assert.match(yamlText, /\bgo test \.\/\.\.\./, 'must support Go test');
    assert.match(yamlText, /\bgo build \.\/\.\.\./, 'must support Go build');
    assert.match(yamlText, /\bcargo check\b/, 'must support Rust cargo check');
    assert.match(yamlText, /\bcargo clippy\b/, 'must support Rust cargo clippy');
    assert.match(yamlText, /\bcargo test\b/, 'must support Rust cargo test');
    assert.match(yamlText, /\bcargo build\b/, 'must support Rust cargo build');
    assert.match(yamlText, /prettier-plugin-sh/, 'must support optional Shell prettier plugin');
    assert.match(yamlText, /@prettier\/plugin-php/, 'must support optional PHP prettier plugin');
    assert.match(yamlText, /@prettier\/plugin-xml/, 'must support optional XML prettier plugin');
    assert.match(yamlText, /prettier-plugin-java/, 'must support optional Java prettier plugin');
    assert.match(
      yamlText,
      /- name: No Checks Executed Warning\r?\n\s+if: \$\{\{ steps\.coverage\.outputs\.executed == '0' \}\}/,
      'must define No Checks Executed Warning step guarded by executed == 0',
    );
    assert.match(yamlText, /::warning title=No Checks Executed::/, 'No Checks Executed Warning must emit ::warning::');
    const writeStepIdx = yamlText.indexOf('- name: Run Prettier (Write)');
    const checkStepIdx = yamlText.indexOf('- name: Run Check / Typecheck');
    const testStepIdx = yamlText.indexOf('- name: Run Tests');
    const prettierCheckStepIdx = yamlText.indexOf('- name: Run Prettier (Check)');
    const commitStepIdx = yamlText.indexOf('- name: Commit & Push Prettier Changes');
    const warningStepIdx = yamlText.indexOf('- name: No Checks Executed Warning');
    assert.ok(
      writeStepIdx !== -1 &&
        checkStepIdx !== -1 &&
        testStepIdx !== -1 &&
        prettierCheckStepIdx !== -1 &&
        commitStepIdx !== -1 &&
        warningStepIdx !== -1,
      'workflow must define Prettier (Write), Check, Tests, Prettier (Check), Commit & Push, and No Checks Executed Warning steps',
    );
    assert.ok(
      writeStepIdx < checkStepIdx && writeStepIdx < testStepIdx,
      'Run Prettier (Write) must appear before Run Check / Typecheck and Run Tests',
    );
    assert.ok(
      prettierCheckStepIdx > testStepIdx && commitStepIdx > prettierCheckStepIdx && warningStepIdx > commitStepIdx,
      'Step order must preserve Check/Test -> Prettier (Check) -> Commit & Push -> No Checks Executed Warning',
    );
    assert.match(
      yamlText,
      /^permissions:\r?\n  contents: read\r?$/m,
      'top-level permissions must default to least-privilege contents: read',
    );
    const prJobIdx = yamlText.indexOf('\n  pr-checks:');
    assert.ok(prJobIdx > 0, 'workflow must isolate pull_request runs into a dedicated pr-checks job');
    const dispatchJobSection = yamlText.slice(0, prJobIdx);
    const prJobSection = yamlText.slice(prJobIdx);
    assert.match(
      dispatchJobSection,
      /if:\s*github\.event_name == 'workflow_dispatch'[\s\S]*?permissions:\r?\n\s+contents: write/,
      'quality-checks job must gate contents: write strictly to workflow_dispatch',
    );
    assert.match(
      prJobSection,
      /if:\s*github\.event_name == 'pull_request'/,
      'pr-checks job must run strictly on pull_request',
    );
    assert.match(
      prJobSection,
      /permissions:\r?\n\s+contents: read/,
      'pr-checks job must declare read-only contents: read permission',
    );
    assert.doesNotMatch(
      prJobSection,
      /contents:\s*write/,
      'pr-checks job must NEVER acquire contents: write',
    );
    assert.doesNotMatch(
      prJobSection,
      /Commit & Push Prettier Changes|Run Prettier \(Write\)/,
      'pr-checks job must never run write/commit Prettier steps',
    );
    const extractJobSteps = (jobYaml) => {
      const normalized = jobYaml.replace(/\r\n/g, '\n');
      const stepsIdx = normalized.indexOf('\n    steps:\n');
      assert.ok(stepsIdx !== -1, 'job must define steps:');
      const stepsBlock = normalized.slice(stepsIdx + '\n    steps:\n'.length);
      const stepMap = new Map();
      const chunks = stepsBlock.split(/(?=^      - name: )/m).filter((c) => c.trim().length > 0);
      for (const chunk of chunks) {
        const nlIdx = chunk.indexOf('\n');
        const header = nlIdx === -1 ? chunk : chunk.slice(0, nlIdx);
        const nameMatch = header.match(/^      - name: (.+)$/);
        assert.ok(nameMatch, `unexpected workflow step header: ${header}`);
        const stepName = nameMatch[1].trim();
        const body = (nlIdx === -1 ? '' : chunk.slice(nlIdx + 1)).replace(/[\r\n]+$/, '');
        stepMap.set(stepName, body);
      }
      return stepMap;
    };
    const dispatchSteps = extractJobSteps(dispatchJobSection);
    const prSteps = extractJobSteps(prJobSection);
    for (const exactStep of [
      'Detect Repository Stacks',
      'Setup Node.js (cached npm)',
      'Cache npm packages (no lockfile)',
      'Setup Python (cached pip)',
      'Setup Python',
      'Setup Go',
      'Cache Rust Cargo',
      'Setup Rust',
      'Install Dependencies',
      'Summarize Check Coverage',
      'No Checks Executed Warning',
    ]) {
      assert.ok(dispatchSteps.has(exactStep), `quality-checks must define step "${exactStep}"`);
      assert.ok(prSteps.has(exactStep), `pr-checks must define step "${exactStep}"`);
      assert.equal(
        prSteps.get(exactStep),
        dispatchSteps.get(exactStep),
        `quality-checks and pr-checks must share identical "${exactStep}" step body`,
      );
    }
    const stripIfLine = (body) => body.replace(/^        if: .*\n/, '');
    for (const conditionalStep of ['Setup Node.js', 'Run Check / Typecheck', 'Run Tests']) {
      assert.ok(dispatchSteps.has(conditionalStep), `quality-checks must define step "${conditionalStep}"`);
      assert.ok(prSteps.has(conditionalStep), `pr-checks must define step "${conditionalStep}"`);
      assert.equal(
        stripIfLine(prSteps.get(conditionalStep)),
        stripIfLine(dispatchSteps.get(conditionalStep)),
        `quality-checks and pr-checks must share identical "${conditionalStep}" step body (modulo if: guard)`,
      );
    }
    assert.match(yamlText, /has_npm_lock=/, 'workflow must detect package-lock.json before enabling setup-node npm cache');
    assert.match(yamlText, /cache:\s*'npm'/, 'workflow must enable setup-node npm caching when lockfile exists');
    assert.match(yamlText, /path:\s*~\/\.npm/, 'workflow must cache ~/.npm when package-lock.json is absent');
    assert.match(yamlText, /cache:\s*'pip'/, 'workflow must enable setup-python pip caching when requirements/pyproject exists');
    assert.match(yamlText, /uses:\s*actions\/setup-go@v5[\s\S]*?cache:\s*true/, 'workflow must enable setup-go caching');
    assert.match(yamlText, /~\/\.cargo\/registry\/cache\//, 'workflow must cache Rust Cargo registry and target directories');
    const prettierIgnoreText = fs.readFileSync(path.join(ROOT, '.prettierignore'), 'utf8').replace(/\r\n/g, '\n');
    assert.match(prettierIgnoreText, /^\.github\/workflows\/$/m, '.prettierignore must exclude .github/workflows/');
    assert.match(prettierIgnoreText, /^\*\.jsonc$/m, '.prettierignore must exclude *.jsonc');
    assert.match(prettierIgnoreText, /^\*\.md$/m, '.prettierignore must exclude *.md');
    console.log(
      'PASS: .github/workflows/bridge-checks.yml satisfies multi-language, caching, least-privilege PR, step-body parity, coverage, security, and byte-identity invariants',
    );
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
      {
        repo: 'acme/app',
        branch: 'main',
        action: 'dispatch',
        checks: {
          runCheck: false,
          runTest: false,
          prettierMode: 'off',
          runBuild: false,
          runAudit: false,
          prettierPlugins: true,
        },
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
    clearRepoBridgeConfigCache();
    let dispatchedBody = null;
    const callOrder = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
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
    clearRepoBridgeConfigCache();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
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

    // 4b. 404 missing workflow file sets workflowMissing: true
    globalThis.fetch = async () => makeJsonResponse(404, { message: 'Not Found' });
    const missingWfRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'dispatch' },
      'gh-pat',
    );
    assert.equal(missingWfRes.status, 'ERROR');
    assert.equal(missingWfRes.actionsAccess, 'unavailable');
    assert.equal(missingWfRes.workflowMissing, true, 'dispatch 404 must explicitly set workflowMissing=true');
    assert.match(missingWfRes.errorMessage, /\+Workflow/);

    // 4b-ii. Extended dispatch inputs (runBuild, runAudit, prettierPlugins) + build-only allowed
    clearRepoBridgeConfigCache();
    const extendedBodies = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      if (u.endsWith(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/runs?branch=main&per_page=1`)) {
        return makeJsonResponse(200, { workflow_runs: [{ id: 750 }] });
      }
      if (u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      }
      if (u.endsWith(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/dispatches`)) {
        extendedBodies.push(JSON.parse(init.body));
        return makeJsonResponse(204, '');
      }
      throw new Error(`Unexpected URL in extended dispatch test: ${u}`);
    };
    const extRes = await handleCiChecksRequest(
      {
        repo: 'acme/app',
        branch: 'main',
        action: 'dispatch',
        checks: {
          runCheck: true,
          runTest: true,
          prettierMode: 'check',
          runBuild: true,
          runAudit: true,
          prettierPlugins: true,
        },
      },
      'gh-pat',
    );
    assert.equal(extRes.status, 'DISPATCHED');
    assert.deepEqual(extendedBodies[0], {
      ref: 'main',
      inputs: {
        run_check: 'true',
        run_test: 'true',
        prettier_mode: 'check',
        run_build: 'true',
        run_audit: 'true',
        prettier_plugins: 'true',
      },
    });

    const buildOnlyRes = await handleCiChecksRequest(
      {
        repo: 'acme/app',
        branch: 'main',
        action: 'dispatch',
        checks: { runCheck: false, runTest: false, prettierMode: 'off', runBuild: true },
      },
      'gh-pat',
    );
    assert.equal(buildOnlyRes.status, 'DISPATCHED', 'runBuild=true alone must be accepted as non-empty selection');
    assert.deepEqual(extendedBodies[1], {
      ref: 'main',
      inputs: {
        run_check: 'false',
        run_test: 'false',
        prettier_mode: 'off',
        run_build: 'true',
      },
    });

    // 4b-iii. HTTP 422 fallback when older remote workflow rejects extended inputs
    clearRepoBridgeConfigCache();
    const fallbackDispatchBodies = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      if (u.endsWith(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/runs?branch=main&per_page=1`)) {
        return makeJsonResponse(200, { workflow_runs: [{ id: 751 }] });
      }
      if (u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      }
      if (u.endsWith(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/dispatches`)) {
        const parsed = JSON.parse(init.body);
        fallbackDispatchBodies.push(parsed);
        if (parsed.inputs.run_build || parsed.inputs.run_audit || parsed.inputs.prettier_plugins) {
          return makeJsonResponse(422, { message: 'Unexpected inputs provided: ["run_build"]' });
        }
        return makeJsonResponse(204, '');
      }
      throw new Error(`Unexpected URL in 422 legacy fallback dispatch test: ${u}`);
    };
    const legacyFallbackRes = await handleCiChecksRequest(
      {
        repo: 'acme/app',
        branch: 'main',
        action: 'dispatch',
        checks: { runCheck: true, runTest: false, prettierMode: 'off', runBuild: true },
      },
      'gh-pat',
    );
    assert.equal(legacyFallbackRes.status, 'DISPATCHED', 'HTTP 422 unexpected inputs must retry legacy inputs');
    assert.equal(fallbackDispatchBodies.length, 2);
    assert.deepEqual(fallbackDispatchBodies[1].inputs, {
      run_check: 'true',
      run_test: 'false',
      prettier_mode: 'off',
    });
    assert.match(legacyFallbackRes.coverageWarning || '', /\+Workflow/);

    // 4b-iv. HTTP 422 legacy retry failure must propagate retry error (never swallow behind HTTP 422)
    const legacyRetryFailureCases = [
      {
        label: '403 rate-limit',
        makeRetryResponse: () =>
          makeJsonResponse(
            403,
            { message: 'API rate limit exceeded' },
            { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(Math.floor(Date.now() / 1000) + 45) },
          ),
        verify: (res) => {
          assert.equal(res.status, 'ERROR');
          assert.equal(res.actionsAccess, 'unavailable');
          assert.ok(typeof res.retryAfterMs === 'number' && res.retryAfterMs >= 5_000);
          assert.match(res.errorMessage, /rate limit/i);
          assert.doesNotMatch(res.errorMessage, /HTTP 422/);
        },
      },
      {
        label: '403 permission refused',
        makeRetryResponse: () =>
          makeJsonResponse(403, { message: 'Resource not accessible by personal access token' }),
        verify: (res) => {
          assert.equal(res.status, 'ERROR');
          assert.equal(res.actionsAccess, 'unavailable');
          assert.match(res.errorMessage, /Actions: Read and write/);
          assert.doesNotMatch(res.errorMessage, /HTTP 422/);
        },
      },
      {
        label: '404 workflow missing',
        makeRetryResponse: () => makeJsonResponse(404, { message: 'Not Found' }),
        verify: (res) => {
          assert.equal(res.status, 'ERROR');
          assert.equal(res.actionsAccess, 'unavailable');
          assert.equal(res.workflowMissing, true);
          assert.match(res.errorMessage, /not found/i);
          assert.doesNotMatch(res.errorMessage, /HTTP 422/);
        },
      },
      {
        label: '500 upstream error',
        makeRetryResponse: () => makeJsonResponse(500, { message: 'Internal Server Error' }),
        verify: (res) => {
          assert.equal(res.status, 'ERROR');
          assert.match(res.errorMessage, /HTTP 500/);
          assert.match(res.errorMessage, /Internal Server Error/);
          assert.doesNotMatch(res.errorMessage, /HTTP 422/);
        },
      },
    ];

    for (const tc of legacyRetryFailureCases) {
      clearRepoBridgeConfigCache();
      let dispatchAttempts = 0;
      globalThis.fetch = async (url, init = {}) => {
        const u = String(url);
        if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
        if (u.endsWith(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/runs?branch=main&per_page=1`)) {
          return makeJsonResponse(200, { workflow_runs: [{ id: 752 }] });
        }
        if (u.endsWith('/git/ref/heads/main')) {
          return makeJsonResponse(200, { object: { sha: BASE_SHA } });
        }
        if (u.endsWith(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/dispatches`)) {
          dispatchAttempts += 1;
          const parsed = JSON.parse(init.body);
          if (parsed.inputs.run_build || parsed.inputs.run_audit || parsed.inputs.prettier_plugins) {
            return makeJsonResponse(422, { message: 'Unexpected inputs provided: ["run_build"]' });
          }
          return tc.makeRetryResponse();
        }
        throw new Error(`Unexpected URL in 422 legacy retry (${tc.label}) test: ${u}`);
      };
      const retryFailRes = await handleCiChecksRequest(
        {
          repo: 'acme/app',
          branch: 'main',
          action: 'dispatch',
          checks: { runCheck: true, runTest: false, prettierMode: 'off', runBuild: true },
        },
        'gh-pat',
      );
      assert.equal(dispatchAttempts, 2, `legacy retry (${tc.label}) must attempt both extended and legacy dispatch`);
      tc.verify(retryFailRes);
    }

    // 4c. 403/429 rate-limit (with Retry-After/x-ratelimit-reset) vs 403 missing Actions: Read and write
    const dispatchResetSec = Math.floor(Date.now() / 1000) + 50;
    globalThis.fetch = async () =>
      makeJsonResponse(
        403,
        { message: 'API rate limit exceeded' },
        { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': String(dispatchResetSec) },
      );
    const rateLimitRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'dispatch' },
      'gh-pat',
    );
    assert.equal(rateLimitRes.status, 'ERROR');
    assert.ok(typeof rateLimitRes.retryAfterMs === 'number' && rateLimitRes.retryAfterMs >= 5_000);
    assert.equal(rateLimitRes.rateLimitResetAt, new Date(dispatchResetSec * 1000).toISOString());
    assert.match(rateLimitRes.errorMessage, /rate limit/i);

    globalThis.fetch = async () =>
      makeJsonResponse(429, { message: 'Too Many Requests' }, { 'Retry-After': '18' });
    const retryAfterDispatchRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'dispatch' },
      'gh-pat',
    );
    assert.equal(retryAfterDispatchRes.status, 'ERROR');
    assert.equal(retryAfterDispatchRes.retryAfterMs, 18_000);
    assert.match(retryAfterDispatchRes.errorMessage, /rate limit/i);

    globalThis.fetch = async () =>
      makeJsonResponse(403, {
        message: 'Resource not accessible by personal access token',
      });
    const permRes = await handleCiChecksRequest({ repo: 'acme/app', branch: 'main', action: 'dispatch' }, 'gh-pat');
    assert.equal(permRes.status, 'ERROR');
    assert.match(permRes.errorMessage, /Actions: Read and write/);

    console.log(
      'PASS: handleCiChecksRequest action=dispatch handles 204, 404 missing workflow, and 403/429 backoff classification',
    );
  }

  // 5. handleCiChecksRequest action='status' with failure log extraction & 404 generic runs fallback
  {
    clearRepoBridgeConfigCache();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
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
    assert.equal(statusRes.checksOutcome, 'failed', 'failed completed run must set checksOutcome=failed');
    assert.match(statusRes.failureLogExcerpt, /error TS2322/);
    assert.doesNotMatch(statusRes.failureLogExcerpt, /ghp_secret/);

    // 5b. 404 on bridge-checks.yml falls back to generic /actions/runs?branch=main and sets workflowMissing + fallbackToRepoRuns
    clearRepoBridgeConfigCache();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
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
    assert.equal(fallbackRes.workflowMissing, true, '404 on bridge-checks.yml must set workflowMissing=true');
    assert.equal(fallbackRes.fallbackToRepoRuns, true, 'fallback to /actions/runs must set fallbackToRepoRuns=true');
    assert.equal(fallbackRes.checksOutcome, 'passed');

    // 5b-ii. 404 on bridge-checks.yml with empty fallback runs still reports workflowMissing=true + fallbackToRepoRuns=true
    clearRepoBridgeConfigCache();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      if (u.endsWith('/git/ref/heads/main')) return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      if (u.includes(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/runs`)) {
        return makeJsonResponse(404, { message: 'Not Found' });
      }
      if (u.includes('/actions/runs?branch=main')) return makeJsonResponse(200, { workflow_runs: [] });
      throw new Error(`Unexpected URL in empty fallback test: ${u}`);
    };
    const emptyFallbackRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'status' },
      'gh-pat',
    );
    assert.equal(emptyFallbackRes.status, 'OK');
    assert.equal(emptyFallbackRes.run, null);
    assert.equal(emptyFallbackRes.workflowMissing, true);
    assert.equal(emptyFallbackRes.fallbackToRepoRuns, true);

    // 5b-iii. Authenticated 403 fails closed with zero unauthenticated public fallback retry
    clearRepoBridgeConfigCache();
    let actions403Calls = 0;
    let unauthCalls = 0;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      const hasAuth = Boolean(init?.headers?.Authorization);
      if (!hasAuth) unauthCalls += 1;
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      if (u.endsWith('/git/ref/heads/main')) return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      actions403Calls += 1;
      return makeJsonResponse(403, { message: 'Resource not accessible by personal access token' });
    };
    const failClosed403Res = await handleCiChecksRequest(
      { repo: 'acme/public-app', branch: 'main', action: 'status' },
      'gh-pat',
    );
    assert.equal(actions403Calls, 1, '403 status must fail closed in 1 Actions request (zero public_fallback)');
    assert.equal(unauthCalls, 0, 'status must never send unauthenticated fallback requests');
    assert.equal(failClosed403Res.status, 'OK');
    assert.equal(failClosed403Res.actionsAccess, 'unavailable');
    assert.equal(failClosed403Res.run, null);
    assert.equal(failClosed403Res.workflowMissing, undefined);
    assert.match(failClosed403Res.errorMessage, /Actions: Read/);

    // 5c. Rate-limit 429 / 403 propagates retryAfterMs & rateLimitResetAt without fallback retry
    clearRepoBridgeConfigCache();
    let rateLimitCalls = 0;
    const statusResetSec = Math.floor(Date.now() / 1000) + 60;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      assert.ok(init?.headers?.Authorization, 'rate-limit path must stay authenticated');
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      if (u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: PRETTIER_SHA } });
      }
      rateLimitCalls += 1;
      return makeJsonResponse(
        429,
        { message: 'API rate limit exceeded' },
        { 'Retry-After': '32', 'x-ratelimit-reset': String(statusResetSec) },
      );
    };
    const statusRateLimitRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'status' },
      'gh-pat',
    );
    assert.equal(rateLimitCalls, 1);
    assert.equal(statusRateLimitRes.status, 'OK');
    assert.equal(statusRateLimitRes.actionsAccess, 'unavailable');
    assert.equal(statusRateLimitRes.retryAfterMs, 32_000);
    assert.equal(statusRateLimitRes.rateLimitResetAt, new Date(statusResetSec * 1000).toISOString());
    assert.match(statusRateLimitRes.errorMessage, /rate limit/i);
    assert.match(statusRateLimitRes.errorMessage, /32s/);

    // 5c-ii. Private-repo 403 fails closed in 1 call and preserves Actions: Read guidance
    clearRepoBridgeConfigCache();
    let privateActionsCalls = 0;
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      assert.equal(init?.headers?.Authorization, 'Bearer gh-pat');
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      if (u.endsWith('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      }
      privateActionsCalls += 1;
      return makeJsonResponse(403, {
        message: 'Resource not accessible by personal access token',
      });
    };
    const privateRepo403Res = await handleCiChecksRequest(
      { repo: 'acme/private-app', branch: 'main', action: 'status' },
      'gh-pat',
    );
    assert.equal(privateActionsCalls, 1);
    assert.equal(privateRepo403Res.status, 'OK');
    assert.equal(privateRepo403Res.actionsAccess, 'unavailable');
    assert.equal(privateRepo403Res.run, null);
    assert.equal(
      privateRepo403Res.workflowMissing,
      undefined,
      'private-repo 403 must not misclassify permission error as workflowMissing',
    );
    assert.equal(privateRepo403Res.fallbackToRepoRuns, undefined);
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
    clearRepoBridgeConfigCache();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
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

    // 5f. Honest coverage check: completed success run with `No Checks Executed Warning` (success vs skipped)
    clearRepoBridgeConfigCache();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      if (u.endsWith('/git/ref/heads/main')) return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      if (u.includes(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/runs`)) {
        return makeJsonResponse(200, {
          workflow_runs: [
            {
              id: 720,
              status: 'completed',
              conclusion: 'success',
              head_sha: BASE_SHA,
              html_url: 'https://github.com/acme/app/actions/runs/720',
            },
          ],
        });
      }
      if (u.endsWith('/actions/runs/720/jobs?per_page=10')) {
        return makeJsonResponse(200, {
          jobs: [
            {
              id: 820,
              name: 'Configurable Quality Checks',
              conclusion: 'success',
              steps: [
                { name: 'Summarize Check Coverage', conclusion: 'success' },
                { name: 'No Checks Executed Warning', conclusion: 'success' },
              ],
            },
          ],
        });
      }
      throw new Error(`Unexpected URL in no_checks coverage test: ${u}`);
    };
    const noChecksRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'status', headSha: BASE_SHA },
      'gh-pat',
    );
    assert.equal(noChecksRes.status, 'OK');
    assert.equal(
      noChecksRes.checksOutcome,
      'no_checks',
      'No Checks Executed Warning with conclusion=success must yield checksOutcome=no_checks',
    );
    assert.ok(
      typeof noChecksRes.coverageWarning === 'string' && noChecksRes.coverageWarning.length > 0,
      'no_checks outcome must include clear coverageWarning',
    );

    // 5f-ii. Completed success run with `No Checks Executed Warning` skipped -> checksOutcome='passed', no coverageWarning
    clearRepoBridgeConfigCache();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      if (u.endsWith('/git/ref/heads/main')) return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      if (u.includes(`/actions/workflows/${DEFAULT_CI_WORKFLOW_FILE}/runs`)) {
        return makeJsonResponse(200, {
          workflow_runs: [
            {
              id: 721,
              status: 'completed',
              conclusion: 'success',
              head_sha: BASE_SHA,
              html_url: 'https://github.com/acme/app/actions/runs/721',
            },
          ],
        });
      }
      if (u.endsWith('/actions/runs/721/jobs?per_page=10')) {
        return makeJsonResponse(200, {
          jobs: [
            {
              id: 821,
              name: 'Configurable Quality Checks',
              conclusion: 'success',
              steps: [
                { name: 'Run Check / Typecheck', conclusion: 'success' },
                { name: 'Summarize Check Coverage', conclusion: 'success' },
                { name: 'No Checks Executed Warning', conclusion: 'skipped' },
              ],
            },
          ],
        });
      }
      throw new Error(`Unexpected URL in passed coverage test: ${u}`);
    };
    const passedChecksRes = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'status', headSha: BASE_SHA, includeJobSummary: true },
      'gh-pat',
    );
    assert.equal(passedChecksRes.status, 'OK');
    assert.equal(
      passedChecksRes.checksOutcome,
      'passed',
      'No Checks Executed Warning with conclusion=skipped must yield checksOutcome=passed',
    );
    assert.equal(passedChecksRes.coverageWarning, undefined);

    // 5g. Conditional If-None-Match -> 304 Not Modified echoes etag and latestBranchHeadOid without parsing JSON
    clearRepoBridgeConfigCache();
    const seenCiIfNoneMatch = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) return makeJsonResponse(404, { message: 'Not Found' });
      if (u.endsWith('/git/ref/heads/main')) return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      const inm = init?.headers?.['If-None-Match'] || init?.headers?.['if-none-match'] || null;
      seenCiIfNoneMatch.push(inm);
      if (!inm) {
        return makeJsonResponse(
          200,
          {
            workflow_runs: [
              {
                id: 730,
                status: 'in_progress',
                conclusion: null,
                head_sha: BASE_SHA,
                html_url: 'https://github.com/acme/app/actions/runs/730',
              },
            ],
          },
          { ETag: 'W/"ci-730"' },
        );
      }
      return {
        ok: false,
        status: 304,
        statusText: 'Not Modified',
        headers: new Headers({ ETag: 'W/"ci-730"' }),
        async json() {
          throw new Error('304 Not Modified must not parse JSON body');
        },
        async text() {
          return '';
        },
      };
    };
    const ciPoll1 = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'status', headSha: BASE_SHA },
      'gh-pat',
    );
    assert.equal(ciPoll1.status, 'OK');
    assert.equal(ciPoll1.etag, 'W/"ci-730"');
    assert.equal(ciPoll1.run?.id, 730);
    const ciPoll2 = await handleCiChecksRequest(
      { repo: 'acme/app', branch: 'main', action: 'status', headSha: BASE_SHA, etag: ciPoll1.etag },
      'gh-pat',
    );
    assert.deepEqual(seenCiIfNoneMatch, [null, 'W/"ci-730"']);
    assert.equal(ciPoll2.status, 'OK');
    assert.equal(ciPoll2.actionsAccess, 'ok');
    assert.equal(ciPoll2.notModified, true);
    assert.equal(ciPoll2.etag, 'W/"ci-730"');
    assert.equal(ciPoll2.latestBranchHeadOid, BASE_SHA);

    // 5h. Per-repo .bridge.json supplies defaultBranch + ciWorkflow when omitted, explicit fields override & bypass fetch
    clearRepoBridgeConfigCache();
    let cfgFetchUrls = [];
    globalThis.fetch = async (url, init = {}) => {
      const u = String(url);
      cfgFetchUrls.push(u);
      if (u.includes('/contents/.bridge.json')) {
        return makeJsonResponse(200, JSON.stringify({ defaultBranch: 'develop', ciWorkflow: 'custom-ci.yml' }));
      }
      if (u.endsWith('/git/ref/heads/develop')) {
        return makeJsonResponse(200, { object: { sha: BASE_SHA } });
      }
      if (u.endsWith('/actions/workflows/custom-ci.yml/runs?branch=develop&per_page=1')) {
        return makeJsonResponse(200, { workflow_runs: [{ id: 880 }] });
      }
      if (u.endsWith('/actions/workflows/custom-ci.yml/dispatches')) {
        const body = JSON.parse(init.body);
        assert.equal(body.ref, 'develop');
        return makeJsonResponse(204, '');
      }
      if (u.includes('/actions/workflows/custom-ci.yml/runs?branch=develop')) {
        return makeJsonResponse(200, {
          workflow_runs: [
            {
              id: 881,
              status: 'completed',
              conclusion: 'success',
              head_sha: BASE_SHA,
              html_url: 'https://github.com/acme/custom-ci-app/actions/runs/881',
            },
          ],
        });
      }
      if (u.endsWith('/git/ref/heads/release') || u.includes('/actions/workflows/override.yml/runs?branch=release')) {
        if (u.endsWith('/git/ref/heads/release')) return makeJsonResponse(200, { object: { sha: BASE_SHA } });
        return makeJsonResponse(200, { workflow_runs: [] });
      }
      throw new Error(`Unexpected URL in .bridge.json ci-checks test: ${u}`);
    };
    const cfgDispatch = await handleCiChecksRequest(
      { repo: 'acme/custom-ci-app', action: 'dispatch', checks: { runCheck: true } },
      'gh-pat',
    );
    assert.equal(cfgDispatch.status, 'DISPATCHED');
    assert.equal(cfgDispatch.branch, 'develop');
    assert.equal(cfgDispatch.workflowFile, 'custom-ci.yml');
    assert.equal(cfgDispatch.baselineRunId, 880);

    const cfgStatus = await handleCiChecksRequest(
      { repo: 'acme/custom-ci-app', action: 'status', headSha: BASE_SHA },
      'gh-pat',
    );
    assert.equal(cfgStatus.status, 'OK');
    assert.equal(cfgStatus.branch, 'develop');
    assert.equal(cfgStatus.workflowFile, 'custom-ci.yml');
    assert.equal(cfgStatus.run?.id, 881);

    // Explicit branch + workflowFile must bypass .bridge.json lookup completely (0 config fetches)
    clearRepoBridgeConfigCache();
    cfgFetchUrls = [];
    const explicitCiRes = await handleCiChecksRequest(
      { repo: 'acme/custom-ci-app', branch: 'release', workflowFile: 'override.yml', action: 'status' },
      'gh-pat',
    );
    assert.equal(explicitCiRes.status, 'OK');
    assert.equal(explicitCiRes.branch, 'release');
    assert.equal(explicitCiRes.workflowFile, 'override.yml');
    assert.equal(
      cfgFetchUrls.some((u) => u.includes('/contents/.bridge.json')),
      false,
      'explicit branch and workflowFile must bypass .bridge.json fetch',
    );

    console.log(
      'PASS: handleCiChecksRequest action=status enforces fail-closed 403, 304/ETag, rate-limit backoff, strict correlation, 404 workflowMissing fallback, honest no_checks coverage, caps streaming logs, .bridge.json defaults, and enforces auth',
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

    // Batch 3: workflowMissing + null run
    const missingWfNoRun = evaluateCiCheckRun({
      run: null,
      actionsAccess: 'ok',
      branch: 'main',
      polling: true,
      workflowMissing: true,
    });
    assert.equal(missingWfNoRun.phase, 'warn');
    assert.equal(missingWfNoRun.badgeText, 'CI: no workflow');
    assert.equal(missingWfNoRun.badgeTone, 'warn');
    assert.equal(missingWfNoRun.highlightWorkflowButton, true);
    assert.equal(missingWfNoRun.shouldAutoExpand, true);
    assert.equal(missingWfNoRun.shouldStopPolling, true);

    // Batch 3: workflowMissing + actionsAccess unavailable
    const missingWfUnavailable = evaluateCiCheckRun({
      run: null,
      actionsAccess: 'unavailable',
      errorMessage: 'Not Found',
      branch: 'main',
      polling: false,
      workflowMissing: true,
    });
    assert.equal(missingWfUnavailable.phase, 'warn');
    assert.equal(missingWfUnavailable.badgeText, 'CI: no workflow');
    assert.equal(missingWfUnavailable.highlightWorkflowButton, true);
    assert.equal(missingWfUnavailable.shouldAutoExpand, true);

    // Batch 3: workflowMissing + fallbackToRepoRuns with completed success run
    const fallbackRepoRunPassed = evaluateCiCheckRun({
      run: {
        id: 902,
        status: 'completed',
        conclusion: 'success',
        headSha: BASE_SHA,
        htmlUrl: 'https://github.com/acme/app/actions/runs/902',
      },
      actionsAccess: 'ok',
      branch: 'main',
      polling: false,
      workflowMissing: true,
      fallbackToRepoRuns: true,
    });
    assert.equal(fallbackRepoRunPassed.phase, 'passed');
    assert.equal(fallbackRepoRunPassed.badgeText, 'CI: passed ✓');
    assert.equal(fallbackRepoRunPassed.highlightWorkflowButton, true);
    assert.equal(fallbackRepoRunPassed.shouldAutoExpand, true);
    assert.match(fallbackRepoRunPassed.summaryMessage, /fallback workflow shown/i);

    // Batch 3: checksOutcome='no_checks' warns with coverageWarning and preserves headMoved sync
    const noChecksEval = evaluateCiCheckRun({
      run: {
        id: 903,
        status: 'completed',
        conclusion: 'success',
        headSha: BASE_SHA,
        htmlUrl: 'https://github.com/acme/app/actions/runs/903',
      },
      actionsAccess: 'ok',
      branch: 'main',
      baselineBranchHeadOid: BASE_SHA,
      latestBranchHeadOid: PRETTIER_SHA,
      polling: true,
      checksOutcome: 'no_checks',
      coverageWarning: 'No checks matched detected project files.',
    });
    assert.equal(noChecksEval.phase, 'warn');
    assert.equal(noChecksEval.badgeText, 'CI: no checks');
    assert.equal(noChecksEval.badgeTone, 'warn');
    assert.equal(noChecksEval.shouldAutoExpand, true);
    assert.equal(noChecksEval.shouldStopPolling, true);
    assert.equal(noChecksEval.headMoved, true);
    assert.equal(noChecksEval.newBranchHeadOid, PRETTIER_SHA);
    assert.match(noChecksEval.summaryMessage, /No checks matched detected project files/);

    console.log(
      'PASS: evaluateCiCheckRun handles prettier --write HEAD moves, workflowMissing, fallbackToRepoRuns, no_checks warnings, and #solve prompts',
    );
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

    const titleEl = slot.querySelectorAll('.hud-deploy-title')[0];
    const toggleBtn = slot.querySelectorAll('.hud-ci-toggle-btn')[0];
    const bodyEl = slot.querySelectorAll('.hud-ci-checks-body')[0];
    const ciPill = slot.querySelectorAll('.hud-deploy-pill')[0];
    const msgEl = slot.querySelectorAll('.hud-deploy-msg')[0];
    const buttons = Array.from(slot.querySelectorAll('button'));
    const runBtn = buttons.find((b) => b.textContent.includes('Run'));
    const checkBtn = buttons.find((b) => b.textContent.includes('↻'));
    const addWfBtn = buttons.find((b) => b.textContent.includes('+Workflow'));
    const openRunBtn = buttons.find((b) => b.textContent.includes('Logs'));
    const repairBtn = buttons.find((b) => b.textContent.includes('Send CI Failure to Chat'));

    // Verify collapsible CI bar defaults collapsed, has descriptive tooltips, and persists toggle state via ci_checks_expanded
    assert.ok(
      titleEl && toggleBtn && bodyEl && ciPill && msgEl && runBtn && checkBtn && openRunBtn && repairBtn,
      'collapsible CI bar elements must exist',
    );
    for (const el of [titleEl, toggleBtn, ciPill, runBtn, checkBtn, openRunBtn, addWfBtn, repairBtn]) {
      assert.ok(el && typeof el.title === 'string' && el.title.trim().length > 0, 'CI element must have descriptive .title');
    }
    assert.match(ciPill.title, /Select checks/);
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

    // Verify dispatchChecksNow + checkStatusNow auto-expands in-memory, forwards afterRunId/minCreatedAt, and syncs HEAD via updateState
    const updateCallsBeforeMove = updateStateCalls.length;
    await controller.dispatchChecksNow();
    assert.equal(bodyEl.className, 'hud-ci-checks-body', 'manual dispatch must auto-expand body in-memory');
    assert.equal(config.ciChecksExpanded, false, 'dispatch auto-expand must not overwrite saved preference');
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
    assert.equal(bodyEl.className, 'hud-ci-checks-body', 'passed state must remain auto-expanded in-memory');
    assert.match(ciPill.title, /GitHub Actions checks passed/);

    // Collapse manually, then verify failure state auto-expands body (without mutating saved preference), reveals repair button, and injects safely
    toggleBtn.click();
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

    // 7g. Batch 3 HUD UI coverage: build/audit/+plugins toggles & persistence, includeJobSummary,
    // workflowMissing highlight + clear, no_checks amber pill, and dispatch 422/404 handling
    const b3Slot = makeEl('div');
    const b3Config = {
      ...config,
      targetBranch: '',
      ciRunCheck: true,
      ciRunTest: true,
      ciRunBuild: false,
      ciRunAudit: false,
      ciPrettierMode: 'off',
      ciPrettierPlugins: false,
      ciAutoTriggerOnCommit: false,
      ciChecksExpanded: false,
    };
    const b3State = { ...state, headOid: BASE_SHA, targetHeadOid: '', targetHeadBranch: '' };
    const b3Requests = [];
    let b3CallIdx = 0;
    const b3Responses = [
      // 1. status -> workflowMissing: true, run: null
      {
        status: 'OK',
        actionsAccess: 'ok',
        latestBranchHeadOid: BASE_SHA,
        workflowMissing: true,
        fallbackToRepoRuns: true,
        run: null,
      },
      // 2. status -> checksOutcome: 'no_checks' with coverageWarning
      {
        status: 'OK',
        actionsAccess: 'ok',
        latestBranchHeadOid: BASE_SHA,
        checksOutcome: 'no_checks',
        coverageWarning: 'No language scripts matched.',
        run: {
          id: 1401,
          status: 'completed',
          conclusion: 'success',
          headSha: BASE_SHA,
          htmlUrl: 'https://github.com/acme/app/actions/runs/1401',
        },
      },
      // 3. dispatch with extended options
      {
        status: 'DISPATCHED',
        actionsAccess: 'ok',
        baselineRunId: 1402,
        dispatchedAt: '2026-12-11T03:00:00.000Z',
        latestBranchHeadOid: BASE_SHA,
      },
      // 4. dispatch -> HTTP 422 legacy fallback (DISPATCHED with coverageWarning)
      {
        status: 'DISPATCHED',
        actionsAccess: 'ok',
        baselineRunId: 1403,
        dispatchedAt: '2026-12-11T03:05:00.000Z',
        latestBranchHeadOid: BASE_SHA,
        coverageWarning: 'Legacy workflow ignored build/audit inputs — click 📋 +Workflow to upgrade.',
      },
      // 5. dispatch -> 404 workflowMissing ERROR
      {
        status: 'ERROR',
        actionsAccess: 'unavailable',
        workflowMissing: true,
        errorMessage: 'bridge-checks.yml missing on main.',
      },
    ];
    const b3Queued = [];
    const b3Controller = initHudCiChecks({
      dom: { ciChecksSlot: b3Slot, oidBadge: makeEl('span') },
      config: b3Config,
      state: b3State,
      updateState: (partial) => Object.assign(b3State, partial),
      onQueueWorkflowPatch: (payload) => b3Queued.push(payload),
      fetchCiChecks: async (_cfg, req) => {
        b3Requests.push(req);
        const res = b3Responses[b3CallIdx] || b3Responses[b3Responses.length - 1];
        b3CallIdx += 1;
        return res;
      },
      pollIntervalMs: 60_000,
      initialDelayMs: 60_000,
    });

    const b3Inputs = Array.from(b3Slot.querySelectorAll('input'));
    const buildCb = b3Inputs.find((i) => i.getAttribute('aria-label') === 'build');
    const auditCb = b3Inputs.find((i) => i.getAttribute('aria-label') === 'audit');
    const pluginsCb = b3Inputs.find((i) => i.getAttribute('aria-label') === '+plugins');
    const autoCb = b3Inputs.find((i) => i.getAttribute('aria-label') === 'Auto on Apply');
    const pluginsLabel = Array.from(b3Slot.querySelectorAll('.hud-inline-check')).find((l) =>
      l.querySelectorAll('input').some((i) => i.getAttribute('aria-label') === '+plugins'),
    );
    const b3Buttons = Array.from(b3Slot.querySelectorAll('button'));
    const b3TemplateBtn = b3Buttons.find((b) => b.textContent.includes('+Workflow'));
    const b3OpenRunBtn = b3Buttons.find((b) => b.textContent.includes('Logs'));
    const b3MoreBtn = b3Slot.querySelectorAll('.hud-ci-more-btn')[0];
    const b3MoreRow = b3Slot.querySelectorAll('.hud-ci-more-row')[0];
    const b3SecondaryRow = b3Slot.querySelectorAll('.hud-ci-secondary-actions')[0];
    const b3PrettierSelect = b3Slot.querySelectorAll('select')[0];
    const b3ToggleBtn = b3Slot.querySelectorAll('.hud-ci-toggle-btn')[0];
    const b3Card = b3Slot.querySelectorAll('.hud-deploy-monitor')[0];
    const b3Body = b3Slot.querySelectorAll('.hud-ci-checks-body')[0];
    const b3Pill = b3Slot.querySelectorAll('.hud-deploy-pill')[0];
    const b3Msg = b3Slot.querySelectorAll('.hud-deploy-msg')[0];

    assert.ok(
      buildCb && auditCb && pluginsCb && autoCb && pluginsLabel && b3TemplateBtn && b3MoreBtn && b3MoreRow && b3SecondaryRow,
      'Batch 3 checkboxes and compact CI controls must exist',
    );
    assert.equal(buildCb.checked, false);
    assert.equal(auditCb.checked, false);
    assert.equal(pluginsCb.checked, false);
    assert.equal(pluginsLabel.style.display, 'none', '+plugins hidden when Prettier Off');
    assert.equal(b3MoreRow.style.display, 'none', 'More row collapsed initially');
    assert.equal(b3MoreBtn.textContent, 'More ▸');
    assert.ok(
      b3SecondaryRow.querySelectorAll('input').includes(autoCb) &&
        b3SecondaryRow.querySelectorAll('button').includes(b3TemplateBtn),
      'Auto on Apply and +Workflow share one line',
    );

    b3PrettierSelect.value = 'check';
    b3PrettierSelect.onchange();
    assert.equal(pluginsLabel.style.display, 'inline-flex', '+plugins visible when Prettier Check active');
    b3PrettierSelect.value = 'off';
    b3PrettierSelect.onchange();
    assert.equal(pluginsLabel.style.display, 'none', '+plugins hidden again when Prettier Off');

    b3MoreBtn.click();
    assert.equal(b3MoreRow.style.display, 'flex', 'More toggle expands build/audit row');
    assert.equal(b3MoreBtn.textContent, 'More ▾');

    // Toggle and verify config persistence
    buildCb.checked = true;
    buildCb.onchange();
    assert.equal(b3MoreBtn.textContent, 'More (1) ▾', 'More badge counts checked extras');
    auditCb.checked = true;
    auditCb.onchange();
    assert.equal(b3MoreBtn.textContent, 'More (2) ▾');
    pluginsCb.checked = true;
    pluginsCb.onchange();
    assert.equal(b3Config.ciRunBuild, true);
    assert.equal(b3Config.ciRunAudit, true);
    assert.equal(b3Config.ciPrettierPlugins, true);
    const savedB3 = loadHudConfig();
    assert.equal(savedB3.ciRunBuild, true);
    assert.equal(savedB3.ciRunAudit, true);
    assert.equal(savedB3.ciPrettierPlugins, true);

    // Status #1: workflowMissing highlights +Workflow & auto-expands in-memory
    await b3Controller.checkStatusNow();
    assert.equal(b3Requests[0].includeJobSummary, true, 'status request must send includeJobSummary: true');
    assert.equal(b3Pill.textContent, 'CI: no workflow');
    assert.equal(b3Pill.className, 'hud-deploy-pill warn');
    assert.match(b3Card.className, /\bwarn\b/);
    assert.match(b3TemplateBtn.className, /hud-ci-workflow-highlight/);
    assert.equal(b3Body.className, 'hud-ci-checks-body', 'workflowMissing must auto-expand body');
    assert.equal(b3Msg.style.display, 'block', 'non-idle CI message must be visible');
    assert.equal(b3Config.ciChecksExpanded, false, 'auto-expand must not mutate saved ciChecksExpanded');

    // Clicking +Workflow clears highlight
    b3TemplateBtn.click();
    assert.equal(b3Queued.length, 1);
    assert.doesNotMatch(b3TemplateBtn.className, /hud-ci-workflow-highlight/);

    // Collapse manually before next status check
    b3ToggleBtn.click();
    assert.equal(b3Body.className, 'hud-ci-checks-body collapsed');

    // Status #2: no_checks shows amber CI: no checks, keeps Logs link visible, auto-expands in-memory
    await b3Controller.checkStatusNow();
    assert.equal(b3Pill.textContent, 'CI: no checks');
    assert.equal(b3Pill.className, 'hud-deploy-pill warn');
    assert.match(b3Card.className, /\bwarn\b/);
    assert.match(b3Msg.textContent, /No language scripts matched/);
    assert.equal(b3OpenRunBtn.style.display, 'inline-flex', 'Logs link must remain visible on no_checks');
    assert.equal(b3Body.className, 'hud-ci-checks-body');
    assert.equal(b3Config.ciChecksExpanded, false);

    // Dispatch #3: forwards extended checks
    await b3Controller.dispatchChecksNow();
    assert.deepEqual(b3Requests[2].checks, {
      runCheck: true,
      runTest: true,
      prettierMode: 'off',
      runBuild: true,
      runAudit: true,
      prettierPlugins: true,
    });
    b3Controller.stopPolling();
    assert.doesNotMatch(b3TemplateBtn.className, /hud-ci-workflow-highlight/);

    // Dispatch #4: HTTP 422 legacy fallback warns + highlights +Workflow
    await b3Controller.dispatchChecksNow();
    assert.match(b3Msg.textContent, /Legacy workflow ignored build\/audit inputs/);
    assert.match(b3TemplateBtn.className, /hud-ci-workflow-highlight/);
    assert.equal(b3Body.className, 'hud-ci-checks-body');
    b3Controller.stopPolling();
    assert.doesNotMatch(b3TemplateBtn.className, /hud-ci-workflow-highlight/, 'stopPolling must clear highlight');

    // Dispatch #5: 404 workflowMissing sets CI: no workflow and highlights +Workflow
    await b3Controller.dispatchChecksNow();
    assert.equal(b3Pill.textContent, 'CI: no workflow');
    assert.match(b3TemplateBtn.className, /hud-ci-workflow-highlight/);
    assert.match(b3Card.className, /\bwarn\b/);

    // 7h. HUD CI monitor caches ETag/run across 304 Not Modified and backs off on retryAfterMs
    const etagSlot = makeEl('div');
    const etagConfig = { ...config, targetBranch: '' };
    const etagState = { ...state, headOid: BASE_SHA, targetHeadOid: '', targetHeadBranch: '' };
    const etagRequests = [];
    const scheduledDelays = [];
    let etagStep = 0;
    const origSetTimeout = globalThis.setTimeout;
    const origClearTimeout = globalThis.clearTimeout;
    globalThis.setTimeout = (fn, delay) => {
      scheduledDelays.push(delay);
      return { fn, delay };
    };
    globalThis.clearTimeout = () => {};
    try {
      const etagController = initHudCiChecks({
        dom: { ciChecksSlot: etagSlot, oidBadge: makeEl('span') },
        config: etagConfig,
        state: etagState,
        updateState: (partial) => Object.assign(etagState, partial),
        fetchCiChecks: async (_cfg, req) => {
          etagRequests.push(req);
          etagStep += 1;
          if (etagStep === 1) {
            return {
              status: 'DISPATCHED',
              actionsAccess: 'ok',
              baselineRunId: 1500,
              dispatchedAt: '2026-12-12T01:00:00.000Z',
              latestBranchHeadOid: BASE_SHA,
            };
          }
          if (etagStep === 2) {
            return {
              status: 'OK',
              actionsAccess: 'ok',
              etag: 'W/"hud-ci-1"',
              latestBranchHeadOid: BASE_SHA,
              run: {
                id: 1501,
                status: 'in_progress',
                conclusion: null,
                headSha: BASE_SHA,
                htmlUrl: 'https://github.com/acme/app/actions/runs/1501',
              },
            };
          }
          if (etagStep === 3) {
            return {
              status: 'OK',
              actionsAccess: 'ok',
              notModified: true,
              etag: 'W/"hud-ci-1"',
              latestBranchHeadOid: BASE_SHA,
            };
          }
          if (etagStep === 4) {
            return {
              status: 'OK',
              actionsAccess: 'unavailable',
              run: null,
              retryAfterMs: 19_000,
              errorMessage: 'GitHub Actions API rate limit reached — wait 19s and retry.',
            };
          }
          return {
            status: 'OK',
            actionsAccess: 'ok',
            run: null,
          };
        },
        pollIntervalMs: 6_000,
        initialDelayMs: 2_500,
      });

      const etagMsg = etagSlot.querySelectorAll('.hud-deploy-msg')[0];
      const etagPill = etagSlot.querySelectorAll('.hud-deploy-pill')[0];
      const etagOpenRunBtn = Array.from(etagSlot.querySelectorAll('button')).find((b) =>
        b.textContent.includes('Logs'),
      );

      await etagController.dispatchChecksNow();
      assert.equal(scheduledDelays.at(-1), 2_500);
      await etagController.checkStatusNow();
      assert.equal(etagRequests[1].etag, undefined);
      assert.equal(etagPill.textContent, 'CI: running');
      assert.equal(etagOpenRunBtn.style.display, 'inline-flex');
      assert.equal(scheduledDelays.at(-1), 6_000);

      // Next poll sends cached ETag and handles 304 Not Modified by preserving cached run
      await etagController.checkStatusNow();
      assert.equal(etagRequests[2].etag, 'W/"hud-ci-1"', 'poll must forward cached ETag');
      assert.equal(etagPill.textContent, 'CI: running', '304 Not Modified must keep cached running UI steady');
      assert.equal(etagOpenRunBtn.style.display, 'inline-flex', '304 Not Modified must keep Logs link visible');
      assert.equal(etagController.isPolling(), true);

      // Rate-limit response backs off poll timer to retryAfterMs and displays wait duration
      await etagController.checkStatusNow();
      assert.equal(etagController.isPolling(), true, 'rate-limit backoff must keep polling alive');
      assert.equal(scheduledDelays.at(-1), 19_000, 'next poll must respect retryAfterMs backoff');
      assert.match(etagMsg.textContent, /19s/, 'status message must show backoff wait duration');

      // stopPolling clears cached ETag
      etagController.stopPolling();
      await etagController.checkStatusNow();
      assert.equal(etagRequests[4].etag, undefined, 'stopPolling must clear cached ETag');
    } finally {
      globalThis.setTimeout = origSetTimeout;
      globalThis.clearTimeout = origClearTimeout;
    }

    // 7i. Batch 4: Prettier (--write) auto-format commit syncs applyHistoryStore & refreshes HUD Undo/Redo buttons
    {
      const applyStoreUrl = await bundleModule('packages/userscript-hud/src/services/applyHistoryStore.ts');
      const historyActionUrl = await bundleModule('packages/userscript-hud/src/ui/hudHistoryAction.ts');
      const applyStore = await import(applyStoreUrl);
      const historyAction = await import(historyActionUrl);

      const APPLY_SHA = '3333333333333333333333333333333333333333';
      const scopeMain = applyStore.buildHistoryScopeKey('acme/app', 'main');
      applyStore.clearHistoryScope(scopeMain);

      const syncSlot = makeEl('div');
      const syncOidBadge = makeEl('span');
      const undoApplyBtn = makeEl('button');
      const redoApplyBtn = makeEl('button');
      const queueHistoryMeta = makeEl('span');
      const syncDom = {
        ciChecksSlot: syncSlot,
        oidBadge: syncOidBadge,
        undoApplyBtn,
        redoApplyBtn,
        queueHistoryMeta,
      };
      const syncConfig = {
        ...config,
        owner: 'acme',
        repo: 'acme/app',
        branch: 'main',
        targetBranch: '',
        ciPrettierMode: 'write',
      };
      const syncState = { ...state, headOid: BASE_SHA, targetHeadOid: '', targetHeadBranch: '', status: 'IDLE' };
      let syncStep = 0;
      const syncController = initHudCiChecks({
        dom: syncDom,
        config: syncConfig,
        state: syncState,
        updateState: (partial) => Object.assign(syncState, partial),
        fetchCiChecks: async () => {
          syncStep += 1;
          if (syncStep === 1) {
            return {
              status: 'OK',
              actionsAccess: 'ok',
              latestBranchHeadOid: PRETTIER_SHA,
              run: {
                id: 1601,
                status: 'completed',
                conclusion: 'success',
                headSha: BASE_SHA,
                htmlUrl: 'https://github.com/acme/app/actions/runs/1601',
              },
            };
          }
          if (syncStep === 2) {
            return {
              status: 'DISPATCHED',
              actionsAccess: 'ok',
              baselineRunId: 1602,
              dispatchedAt: '2026-12-12T02:00:00.000Z',
              latestBranchHeadOid: APPLY_SHA,
            };
          }
          if (syncStep === 3) {
            return {
              status: 'OK',
              actionsAccess: 'ok',
              latestBranchHeadOid: PRETTIER_SHA,
              run: {
                id: 1603,
                status: 'completed',
                conclusion: 'success',
                headSha: APPLY_SHA,
                htmlUrl: 'https://github.com/acme/app/actions/runs/1603',
              },
            };
          }
          return {
            status: 'OK',
            actionsAccess: 'ok',
            latestBranchHeadOid: '4444444444444444444444444444444444444444',
            run: {
              id: 1604,
              status: 'completed',
              conclusion: 'success',
              headSha: PRETTIER_SHA,
              htmlUrl: 'https://github.com/acme/app/actions/runs/1604',
            },
          };
        },
        pollIntervalMs: 60_000,
        initialDelayMs: 60_000,
      });

      // Without prior HUD apply history, Prettier head move must NOT fabricate undo entries
      await syncController.checkStatusNow();
      assert.equal(applyStore.getApplyHistorySummary(scopeMain).undoCount, 0);
      assert.equal(undoApplyBtn.disabled, true);

      // Record a HUD apply (BASE_SHA -> APPLY_SHA), then CI Prettier pushes APPLY_SHA -> PRETTIER_SHA
      syncState.headOid = APPLY_SHA;
      applyStore.recordAppliedCommit(scopeMain, {
        beforeOid: BASE_SHA,
        afterOid: APPLY_SHA,
        commitMessage: 'feat: user change',
        nowMs: 50_000,
      });
      historyAction.syncHistoryButtons(syncDom, syncConfig, syncState);
      assert.equal(queueHistoryMeta.textContent, '↩ 1');

      await syncController.dispatchChecksNow();
      await syncController.checkStatusNow();
      assert.equal(syncState.headOid, PRETTIER_SHA);
      const afterPrettier = applyStore.getApplyHistorySummary(scopeMain);
      assert.equal(afterPrettier.headOid, PRETTIER_SHA);
      assert.equal(afterPrettier.undoCount, 2);
      assert.equal(afterPrettier.nextUndo?.beforeOid, APPLY_SHA);
      assert.equal(afterPrettier.nextUndo?.afterOid, PRETTIER_SHA);
      assert.equal(afterPrettier.nextUndo?.commitMessage, 'style: prettier auto-format (CI)');
      assert.equal(undoApplyBtn.disabled, false, 'Undo button must be enabled immediately after Prettier sync');
      assert.match(undoApplyBtn.title, /style: prettier auto-format \(CI\)/);
      assert.equal(queueHistoryMeta.textContent, '↩ 2', 'Undo counter badge must refresh immediately');

      const undoOk = await historyAction.executeHudHistoryStep('undo', {
        config: syncConfig,
        state: syncState,
        openPanel: () => {},
        updateState: (partial) => Object.assign(syncState, partial),
        requestStep: async (_cfg, req) => {
          assert.equal(req.expectedHeadOid, PRETTIER_SHA, 'Undo after Prettier must send PRETTIER_SHA');
          assert.equal(req.targetOid, APPLY_SHA);
          return {
            status: 'UPDATED',
            mode: 'ref_move',
            branch: 'main',
            previousHeadOid: PRETTIER_SHA,
            newHeadOid: APPLY_SHA,
          };
        },
      });
      assert.equal(undoOk, true);
      syncState.status = 'IDLE';

      // When ciPrettierMode is 'off', an external branch move must NOT push into applyHistoryStore
      syncConfig.ciPrettierMode = 'off';
      await syncController.checkStatusNow();
      assert.equal(
        applyStore.getApplyHistorySummary(scopeMain).headOid,
        APPLY_SHA,
        'external move with prettier off must preserve applyHistoryStore headOid',
      );
      applyStore.clearHistoryScope(scopeMain);
    }

    // 7j. Per-run manual-collapse suppression during running -> passed, reset on new dispatch
    {
      const supSlot = makeEl('div');
      const supConfig = { ...config, targetBranch: '', ciChecksExpanded: false };
      const supState = { ...state, headOid: BASE_SHA, targetHeadOid: '', targetHeadBranch: '' };
      let supStep = 0;
      const supResponses = [
        { status: 'DISPATCHED', actionsAccess: 'ok', baselineRunId: 1700, dispatchedAt: '2026-12-12T03:00:00.000Z', latestBranchHeadOid: BASE_SHA },
        { status: 'OK', actionsAccess: 'ok', latestBranchHeadOid: BASE_SHA, run: { id: 1701, status: 'in_progress', conclusion: null, headSha: BASE_SHA, htmlUrl: 'https://github.com/acme/app/actions/runs/1701' } },
        { status: 'OK', actionsAccess: 'ok', latestBranchHeadOid: BASE_SHA, run: { id: 1701, status: 'completed', conclusion: 'success', headSha: BASE_SHA, htmlUrl: 'https://github.com/acme/app/actions/runs/1701' } },
        { status: 'DISPATCHED', actionsAccess: 'ok', baselineRunId: 1701, dispatchedAt: '2026-12-12T03:05:00.000Z', latestBranchHeadOid: BASE_SHA },
      ];
      const supController = initHudCiChecks({
        dom: { ciChecksSlot: supSlot, oidBadge: makeEl('span') },
        config: supConfig,
        state: supState,
        updateState: (partial) => Object.assign(supState, partial),
        fetchCiChecks: async () => supResponses[supStep++] || supResponses[supResponses.length - 1],
        pollIntervalMs: 60_000,
        initialDelayMs: 60_000,
      });
      const supToggle = supSlot.querySelectorAll('.hud-ci-toggle-btn')[0];
      const supBody = supSlot.querySelectorAll('.hud-ci-checks-body')[0];

      await supController.dispatchChecksNow();
      assert.equal(supBody.className, 'hud-ci-checks-body', 'dispatch auto-expands body');
      supToggle.click();
      assert.equal(supBody.className, 'hud-ci-checks-body collapsed', 'manual collapse hides body');
      await supController.checkStatusNow(); // running (run 1701)
      assert.equal(supBody.className, 'hud-ci-checks-body collapsed', 'manual collapse suppresses auto-expand during running poll');
      await supController.checkStatusNow(); // passed (run 1701)
      assert.equal(supBody.className, 'hud-ci-checks-body collapsed', 'manual collapse suppresses auto-expand on pass of same run');
      await supController.dispatchChecksNow(); // new dispatch resets suppression
      assert.equal(supBody.className, 'hud-ci-checks-body', 'new dispatch resets manual-collapse suppression and expands');
      supController.stopPolling();
    }

    console.log(
      'PASS: initHudCiChecks handles collapsible toggle, Batch 3 toggles/persistence, ETag/304 caching, retryAfterMs backoff, workflowMissing highlight, no_checks amber state, dispatch 422/404 handling, strict polling correlation, merge reset wiring, Prettier applyHistoryStore sync, per-run collapse suppression, hover tooltips, and #solve prompt injection',
    );
  }

  // 8. Verify HUD storage defaults & persistence for Batch 1 config fields
  {
    const freshStore = new Map();
    globalThis.GM_getValue = (key, fallback) => (freshStore.has(key) ? freshStore.get(key) : fallback);
    globalThis.GM_setValue = (key, value) => freshStore.set(key, value);

    assert.equal(DEFAULT_HUD_CONFIG.ciRunBuild, false);
    assert.equal(DEFAULT_HUD_CONFIG.ciRunAudit, false);
    assert.equal(DEFAULT_HUD_CONFIG.ciPrettierPlugins, false);
    assert.equal(DEFAULT_HUD_CONFIG.deployMonitorExpanded, false);

    const defaults = loadHudConfig();
    assert.equal(defaults.ciRunBuild, false);
    assert.equal(defaults.ciRunAudit, false);
    assert.equal(defaults.ciPrettierPlugins, false);
    assert.equal(defaults.deployMonitorExpanded, false);

    saveHudConfig({
      ciRunBuild: true,
      ciRunAudit: true,
      ciPrettierPlugins: true,
      deployMonitorExpanded: true,
    });
    const persisted = loadHudConfig();
    assert.equal(persisted.ciRunBuild, true);
    assert.equal(persisted.ciRunAudit, true);
    assert.equal(persisted.ciPrettierPlugins, true);
    assert.equal(persisted.deployMonitorExpanded, true);

    saveHudConfig({
      ciRunBuild: false,
      ciRunAudit: false,
      ciPrettierPlugins: false,
      deployMonitorExpanded: false,
    });
    const reset = loadHudConfig();
    assert.equal(reset.ciRunBuild, false);
    assert.equal(reset.ciRunAudit, false);
    assert.equal(reset.ciPrettierPlugins, false);
    assert.equal(reset.deployMonitorExpanded, false);
    console.log(
      'PASS: HUD storage persists ciRunBuild, ciRunAudit, ciPrettierPlugins, and deployMonitorExpanded defaults and updates',
    );
  }

  // 9. Verify < 500 line-count headroom (< 450 for hudCiChecks.ts) for active CI & storage modules
  {
    const checkedFiles = [
      'shared/types.ts',
      'packages/edge-worker/src/modules/ciChecks.ts',
      'packages/edge-worker/src/modules/ciChecksDispatch.ts',
      'packages/edge-worker/src/modules/ciChecksLogs.ts',
      'packages/userscript-hud/src/ui/hudCiChecks.ts',
      'packages/userscript-hud/src/ui/hudCiChecksDom.ts',
      'packages/userscript-hud/src/services/storage.ts',
      'packages/userscript-hud/src/services/ciChecksMonitor.ts',
      'packages/userscript-hud/src/services/bridgeChecksWorkflowTemplate.ts',
      'packages/userscript-hud/src/services/bridgeChecksWorkflowSharedSteps.ts',
      'packages/userscript-hud/src/services/bridgeChecksWorkflowDispatchSetup.ts',
      'packages/userscript-hud/src/services/bridgeChecksWorkflowDispatchChecks.ts',
      'packages/userscript-hud/src/services/bridgeChecksWorkflowPrJob.ts',
    ];
    const counts = [];
    for (const relPath of checkedFiles) {
      const lineCount = fs.readFileSync(path.join(ROOT, relPath), 'utf8').split(/\r?\n/).length;
      const limit = relPath.endsWith('/hudCiChecks.ts') ? 450 : 500;
      assert.ok(lineCount < limit, `${relPath} must stay under ${limit} lines (got ${lineCount})`);
      counts.push(`${path.basename(relPath)}=${lineCount}L`);
    }
    console.log(`PASS: line-count gate enforced (${counts.join(', ')})`);
  }
} finally {
  globalThis.fetch = originalFetch;
}

console.log('Configurable CI checks (/api/ci-checks & HUD bar) suite: PASS');

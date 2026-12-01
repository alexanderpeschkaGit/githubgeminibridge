#!/usr/bin/env node
/**
 * Release Workflow & Post-Deploy Smoke Contract Suite.
 *
 * Proves offline (with zero mutations to tracked repository files):
 *  1. `.github/workflows/release-and-deploy.yml` satisfies GitHub Actions parser,
 *     security, concurrency, loop-prevention, and lockstep staging invariants.
 *  2. The workflow's embedded `check_bump` Node script resolves `patch` vs `none`
 *     correctly across real temporary git histories (code change, already-bumped
 *     commit, out-of-sync banner, docs-only change).
 *  3. `packages/userscript-hud/scripts/build-userscript.mjs` runs cleanly in an
 *     isolated temp sandbox and keeps all 5 lockstep targets in sync across
 *     plain, `--bump=patch`, `--bump=minor`, `--bump=major`, `--version=x.y.z`,
 *     and rejects invalid `--bump` values.
 *  4. `scripts/patches_and_tests/worker-smoke.mjs` opt-in version-parity and
 *     dual-worker Account 2 probing catches stale deployments and secret gaps.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(HERE, '../..');
const WORKFLOW_PATH = path.join(ROOT, '.github/workflows/release-and-deploy.yml');
const BUILD_USERSCRIPT_PATH = path.join(ROOT, 'packages/userscript-hud/scripts/build-userscript.mjs');
const WORKER_SMOKE_PATH = path.join(ROOT, 'scripts/patches_and_tests/worker-smoke.mjs');

let passCount = 0;
function check(condition, label) {
  assert.ok(condition, label);
  passCount += 1;
  console.log(`  [PASS] ${label}`);
}

console.log('=== Release Workflow & Post-Deploy Smoke Contract Suite ===\n');

// ---------------------------------------------------------------------------
// 1. Workflow YAML parser, security, loop-guard, and lockstep staging rules
// ---------------------------------------------------------------------------
console.log('[1/4] Auditing .github/workflows/release-and-deploy.yml invariants...');
assert.ok(fs.existsSync(WORKFLOW_PATH), 'release-and-deploy.yml must exist');
const workflowYaml = fs.readFileSync(WORKFLOW_PATH, 'utf8').replace(/\r\n/g, '\n');
const workflowLines = workflowYaml.split('\n');

// 1a. GitHub Actions forbids `secrets.*` inside `if:` expressions
const badSecretIfLines = workflowLines
  .map((line, idx) => ({ line, num: idx + 1 }))
  .filter(({ line }) => /^\s*if\s*:/.test(line) && /\bsecrets\./.test(line));
check(
  badSecretIfLines.length === 0,
  `zero secrets.* references inside if: conditionals (found ${badSecretIfLines.length})`
);

// 1b. permissions, concurrency, and [skip ci] loop prevention
check(/^\s*permissions:\s*\n\s+contents:\s*write\b/m.test(workflowYaml), 'permissions grants contents: write');
check(
  /^\s*concurrency:\s*\n(?:\s+\S.*\n)*?\s+cancel-in-progress:\s*false\b/m.test(workflowYaml),
  'concurrency group disables cancel-in-progress during release/deploy'
);
check(
  /^\s*if:\s*github\.event_name\s*==\s*'workflow_dispatch'\s*\|\|\s*!contains\(github\.event\.head_commit\.message,\s*'\[skip ci\]'\)/m.test(
    workflowYaml
  ),
  'job-level if: allows workflow_dispatch and skips [skip ci] commits'
);
check(
  /git commit -m "chore\(release\): auto-build gemini-bridge\.user\.js v\$\{VERSION\} \[skip ci\]"/.test(workflowYaml),
  'bot release commit embeds [skip ci] marker to prevent trigger loops'
);

// 1c. workflow_dispatch bump input contract
check(/^\s*workflow_dispatch:\s*$/m.test(workflowYaml), 'workflow_dispatch trigger is enabled');
for (const opt of ['patch', 'minor', 'major', 'none']) {
  check(new RegExp(`^\\s*-\\s+${opt}\\s*$`, 'm').test(workflowYaml), `workflow_dispatch bump option includes "${opt}"`);
}
check(/^\s*default:\s*'patch'\s*$/m.test(workflowYaml), "workflow_dispatch bump defaults to 'patch'");

// 1d. CLOUDFLARE_API_TOKEN is scoped exclusively to the final deploy step
const deployStepIndex = workflowYaml.indexOf('- name: Deploy Cloudflare Edge Worker');
check(deployStepIndex > 0, 'Deploy Cloudflare Edge Worker step exists');
const beforeDeploy = workflowYaml.slice(0, deployStepIndex);
const deploySection = workflowYaml.slice(deployStepIndex);
check(
  !beforeDeploy.includes('CLOUDFLARE_API_TOKEN'),
  'CLOUDFLARE_API_TOKEN is never referenced before the Cloudflare deploy step'
);
check(
  /CLOUDFLARE_API_TOKEN:\s*\$\{\{\s*secrets\.CLOUDFLARE_API_TOKEN\s*\}\}/.test(deploySection) &&
    /if\s+\[\s+-n\s+"\$CLOUDFLARE_API_TOKEN"\s+\];\s*then/.test(deploySection),
  'deploy step injects CLOUDFLARE_API_TOKEN via env: and guards with shell [ -n "$CLOUDFLARE_API_TOKEN" ]'
);
check(
  deploySection.includes('npx wrangler deploy') && deploySection.includes('npx wrangler deploy --env account2'),
  'deploy step deploys both default Worker and --env account2 Worker'
);

// 1e. Regression gate runs before git commit/push and all 8 lockstep artifacts are staged
const regIndex = workflowYaml.indexOf('node scripts/patches_and_tests/run-regressions.mjs');
const commitIndex = workflowYaml.indexOf('- name: Commit & Push Updated Userscript Bundle to GitHub');
check(regIndex > 0 && commitIndex > regIndex, 'regression suite runs before bot commit & push');
check(
  workflowYaml.includes('git push origin HEAD:main'),
  'bot commit step pushes explicitly to origin HEAD:main (run workflow_dispatch from main)'
);

const expectedStagedFiles = [
  'gemini-bridge.user.js',
  'packages/userscript-hud/dist/gemini-bridge.user.js',
  'packages/userscript-hud/package.json',
  'packages/edge-worker/package.json',
  'packages/edge-worker/src/index.ts',
  'packages/edge-worker/dist/worker.mjs',
  'packages/local-cli/package.json',
  'packages/local-cli/dist/cli.mjs',
];
const commitSection = workflowYaml.slice(commitIndex, deployStepIndex);
for (const file of expectedStagedFiles) {
  check(commitSection.includes(file), `bot git add stages lockstep artifact: ${file}`);
}

// ---------------------------------------------------------------------------
// 2. Execute the workflow's embedded `check_bump` Node script in temp git repos
// ---------------------------------------------------------------------------
console.log('\n[2/4] Exercising workflow check_bump script across temporary git scenarios...');
const checkBumpMatch = workflowYaml.match(/BUMP_ARG=\$\(node -e '([\s\S]*?)'\)/);
assert.ok(checkBumpMatch, 'could not extract embedded node -e script from check_bump step');
const embeddedBumpScript = checkBumpMatch[1];

function runGit(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
}

function makeTempGitRepo(initialPkgVer, initialBannerVer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ggh-ci-bump-'));
  runGit(dir, ['init']);
  runGit(dir, ['config', 'user.email', 'ci-test@example.com']);
  runGit(dir, ['config', 'user.name', 'CI Test']);

  fs.mkdirSync(path.join(dir, 'packages/userscript-hud'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'packages/edge-worker/src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'packages/userscript-hud/package.json'),
    JSON.stringify({ name: 'gemini-edge-hud', version: initialPkgVer }, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'gemini-bridge.user.js'),
    `// ==UserScript==\n// @version      ${initialBannerVer}\n// ==/UserScript==\n`,
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'packages/edge-worker/src/index.ts'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Test\n', 'utf8');
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-m', 'initial']);
  return dir;
}

function evalEmbeddedBump(cwd) {
  const res = spawnSync(process.execPath, ['-e', embeddedBumpScript], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(res.status, 0, `embedded check_bump failed: ${res.stderr}`);
  return res.stdout.trim();
}

const tempDirs = [];
try {
  // Scenario A: code change in packages/ without manual bump -> patch
  const repoA = makeTempGitRepo('0.80.48', '0.80.48');
  tempDirs.push(repoA);
  fs.writeFileSync(path.join(repoA, 'packages/edge-worker/src/index.ts'), 'export const v = 2;\n', 'utf8');
  runGit(repoA, ['add', '.']);
  runGit(repoA, ['commit', '-m', 'feat: update worker logic']);
  check(evalEmbeddedBump(repoA) === 'patch', 'push with package code change & no bump -> resolves "patch"');

  // Scenario B: commit already touched packages/userscript-hud/package.json -> none
  const repoB = makeTempGitRepo('0.80.48', '0.80.48');
  tempDirs.push(repoB);
  fs.writeFileSync(
    path.join(repoB, 'packages/userscript-hud/package.json'),
    JSON.stringify({ name: 'gemini-edge-hud', version: '0.80.49' }, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(repoB, 'gemini-bridge.user.js'),
    '// ==UserScript==\n// @version      0.80.49\n// ==/UserScript==\n',
    'utf8'
  );
  runGit(repoB, ['add', '.']);
  runGit(repoB, ['commit', '-m', 'chore: manual bump']);
  check(evalEmbeddedBump(repoB) === 'none', 'push that already bumped package/bundle -> resolves "none"');

  // Scenario C: banner @version out of sync with package.json -> none (rebuild without double bump)
  const repoC = makeTempGitRepo('0.80.49', '0.80.48');
  tempDirs.push(repoC);
  fs.writeFileSync(path.join(repoC, 'packages/edge-worker/src/index.ts'), 'export const v = 3;\n', 'utf8');
  runGit(repoC, ['add', '.']);
  runGit(repoC, ['commit', '-m', 'fix: code tweak while banner stale']);
  check(evalEmbeddedBump(repoC) === 'none', 'push with out-of-sync @version banner -> resolves "none"');

  // Scenario D: docs-only change outside packages/ and shared/ -> none
  const repoD = makeTempGitRepo('0.80.48', '0.80.48');
  tempDirs.push(repoD);
  fs.writeFileSync(path.join(repoD, 'README.md'), '# Updated docs\n', 'utf8');
  runGit(repoD, ['add', '.']);
  runGit(repoD, ['commit', '-m', 'docs: update readme']);
  check(evalEmbeddedBump(repoD) === 'none', 'push with docs-only change -> resolves "none"');

  // -------------------------------------------------------------------------
  // 3. Isolated sandbox run of build-userscript.mjs lockstep version bumping
  // -------------------------------------------------------------------------
  console.log('\n[3/4] Running build-userscript.mjs in an isolated temporary sandbox...');
  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ggh-build-sandbox-'));
  tempDirs.push(sandboxRoot);

  fs.mkdirSync(path.join(sandboxRoot, 'packages/userscript-hud/scripts'), { recursive: true });
  fs.mkdirSync(path.join(sandboxRoot, 'packages/userscript-hud/src'), { recursive: true });
  fs.mkdirSync(path.join(sandboxRoot, 'packages/edge-worker/src'), { recursive: true });
  fs.mkdirSync(path.join(sandboxRoot, 'packages/local-cli'), { recursive: true });
  fs.mkdirSync(path.join(sandboxRoot, 'shared'), { recursive: true });

  // Link available node_modules (works both in CI where edge-worker/node_modules exists and locally)
  const symlinkType = process.platform === 'win32' ? 'junction' : 'dir';
  const edgeNodeModules = path.join(ROOT, 'packages/edge-worker/node_modules');
  const rootNodeModules = path.join(ROOT, 'node_modules');
  if (fs.existsSync(edgeNodeModules)) {
    fs.symlinkSync(edgeNodeModules, path.join(sandboxRoot, 'packages/edge-worker/node_modules'), symlinkType);
  }
  if (fs.existsSync(rootNodeModules)) {
    fs.symlinkSync(rootNodeModules, path.join(sandboxRoot, 'node_modules'), symlinkType);
  }

  fs.copyFileSync(
    BUILD_USERSCRIPT_PATH,
    path.join(sandboxRoot, 'packages/userscript-hud/scripts/build-userscript.mjs')
  );
  fs.writeFileSync(
    path.join(sandboxRoot, 'packages/userscript-hud/tsconfig.json'),
    JSON.stringify(
      {
        compilerOptions: {
          target: 'ES2022',
          module: 'ESNext',
          moduleResolution: 'bundler',
          strict: true,
          noEmit: true,
          skipLibCheck: true,
        },
        include: ['src/**/*.ts'],
      },
      null,
      2
    ),
    'utf8'
  );
  fs.writeFileSync(
    path.join(sandboxRoot, 'packages/userscript-hud/src/index.ts'),
    'export const sandboxReady: boolean = true;\nconsole.log(sandboxReady);\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(sandboxRoot, 'packages/userscript-hud/package.json'),
    JSON.stringify({ name: 'gemini-edge-hud', version: '1.2.3', type: 'module' }, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(sandboxRoot, 'packages/edge-worker/package.json'),
    JSON.stringify({ name: 'gemini-git-bridge', version: '1.2.3', type: 'module' }, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(sandboxRoot, 'packages/edge-worker/src/index.ts'),
    "export const health = { service: 'gemini-git-bridge', version: '1.2.3', status: 'ok' };\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(sandboxRoot, 'packages/local-cli/package.json'),
    JSON.stringify({ name: 'gemini-bridge-local-cli', version: '1.2.3', type: 'module' }, null, 2) + '\n',
    'utf8'
  );

  function runSandboxBuild(extraArgs = []) {
    return spawnSync(
      process.execPath,
      [path.join(sandboxRoot, 'packages/userscript-hud/scripts/build-userscript.mjs'), ...extraArgs],
      {
        cwd: path.join(sandboxRoot, 'packages/userscript-hud'),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
  }

  function assertSandboxLockstep(expectedVer, label) {
    const hudVer = JSON.parse(fs.readFileSync(path.join(sandboxRoot, 'packages/userscript-hud/package.json'), 'utf8')).version;
    const workerVer = JSON.parse(fs.readFileSync(path.join(sandboxRoot, 'packages/edge-worker/package.json'), 'utf8')).version;
    const cliVer = JSON.parse(fs.readFileSync(path.join(sandboxRoot, 'packages/local-cli/package.json'), 'utf8')).version;
    const workerIndex = fs.readFileSync(path.join(sandboxRoot, 'packages/edge-worker/src/index.ts'), 'utf8');
    const rootBundle = fs.readFileSync(path.join(sandboxRoot, 'gemini-bridge.user.js'), 'utf8');
    const distBundle = fs.readFileSync(path.join(sandboxRoot, 'packages/userscript-hud/dist/gemini-bridge.user.js'), 'utf8');
    const bannerVer = (rootBundle.match(/@version\s+(\S+)/) || [])[1];
    check(
      hudVer === expectedVer &&
        workerVer === expectedVer &&
        cliVer === expectedVer &&
        workerIndex.includes(`version: '${expectedVer}',`) &&
        bannerVer === expectedVer &&
        rootBundle === distBundle,
      `${label} -> all 5 lockstep targets synced to v${expectedVer}`
    );
  }

  const plainRes = runSandboxBuild([]);
  assert.equal(plainRes.status, 0, `plain build failed: ${plainRes.stderr}`);
  assertSandboxLockstep('1.2.3', 'plain build (bump=none)');

  const patchRes = runSandboxBuild(['--bump=patch']);
  assert.equal(patchRes.status, 0, `patch build failed: ${patchRes.stderr}`);
  assertSandboxLockstep('1.2.4', '--bump=patch');

  const minorRes = runSandboxBuild(['--bump=minor']);
  assert.equal(minorRes.status, 0, `minor build failed: ${minorRes.stderr}`);
  assertSandboxLockstep('1.3.0', '--bump=minor');

  const majorRes = runSandboxBuild(['--bump=major']);
  assert.equal(majorRes.status, 0, `major build failed: ${majorRes.stderr}`);
  assertSandboxLockstep('2.0.0', '--bump=major');

  const pinnedRes = runSandboxBuild(['--version=3.4.5']);
  assert.equal(pinnedRes.status, 0, `pinned build failed: ${pinnedRes.stderr}`);
  assertSandboxLockstep('3.4.5', '--version=3.4.5');

  const invalidRes = runSandboxBuild(['--bump=invalid']);
  check(invalidRes.status !== 0, 'invalid --bump value exits non-zero');
} finally {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 4. Verify worker-smoke.mjs version-parity & dual-worker Account 2 probing
// ---------------------------------------------------------------------------
console.log('\n[4/4] Testing worker-smoke.mjs version-parity & Account 2 health probes...');
const {
  parseSmokeOptions,
  probeWorkerHealth,
  probeWorkerHealthWithRetry,
  readLocalEdgeWorkerVersion,
} = await import(pathToFileURL(WORKER_SMOKE_PATH).href);

const localVer = readLocalEdgeWorkerVersion(ROOT);
check(/^\d+\.\d+\.\d+$/.test(localVer), `readLocalEdgeWorkerVersion reads valid semver (${localVer})`);

const defaultOpts = parseSmokeOptions([], {}, ROOT);
check(
  defaultOpts.expectedVersion === '' && defaultOpts.checkAccount2 === false,
  'default smoke options stay backward-compatible (no forced version or Account 2 check)'
);

const parityOpts = parseSmokeOptions(['--match-local-version', '--check-account2'], {}, ROOT);
check(
  parityOpts.expectedVersion === localVer &&
    parityOpts.checkAccount2 === true &&
    parityOpts.account2Url.includes('gemini-git-bridge-account2'),
  '--match-local-version --check-account2 resolves local version and Account 2 URL'
);

const explicitOpts = parseSmokeOptions(
  ['--expect-version=0.80.99', '--account2-url', 'https://custom-acc2.workers.dev/'],
  {},
  ROOT
);
check(
  explicitOpts.expectedVersion === '0.80.99' &&
    explicitOpts.checkAccount2 === true &&
    explicitOpts.account2Url === 'https://custom-acc2.workers.dev',
  '--expect-version and --account2-url parse and normalize trailing slashes'
);

// Spin up ephemeral local HTTP servers to verify live /health probe behavior end-to-end
function startHealthServer(payload, statusCode = 200) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (req.url === '/health') {
        res.writeHead(statusCode, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(payload));
      } else {
        res.writeHead(404);
        res.end();
      }
    });
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

const worker1 = await startHealthServer({
  status: 'ok',
  service: 'gemini-git-bridge',
  version: '0.80.49',
  hasBridgeSecret: true,
  hasGithubToken: true,
});
const worker2Stale = await startHealthServer({
  status: 'ok',
  service: 'gemini-git-bridge',
  version: '0.80.48',
  hasBridgeSecret: true,
  hasGithubToken: true,
});
const workerMissingSecret = await startHealthServer({
  status: 'ok',
  service: 'gemini-git-bridge',
  version: '0.80.49',
  hasBridgeSecret: true,
  hasGithubToken: false,
});

// Simulates Cloudflare serving the previous version for the first requests after
// a deploy, then switching to the new version (propagation window).
let propagatingRequests = 0;
const workerPropagating = await new Promise((resolve) => {
  const server = http.createServer((req, res) => {
    if (req.url !== '/health') {
      res.writeHead(404);
      res.end();
      return;
    }
    propagatingRequests += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(
      JSON.stringify({
        status: 'ok',
        service: 'gemini-git-bridge',
        version: propagatingRequests >= 3 ? '0.80.49' : '0.80.48',
        hasBridgeSecret: true,
        hasGithubToken: true,
      })
    );
  });
  server.listen(0, '127.0.0.1', () => {
    const addr = server.address();
    resolve({ server, url: `http://127.0.0.1:${addr.port}` });
  });
});

try {
  const okRes = await probeWorkerHealth(worker1.url, '0.80.49');
  check(
    okRes.pass === true && okRes.versionMatches === true && okRes.expectedVersion === '0.80.49',
    'probeWorkerHealth passes when Worker 1 version and secrets match'
  );

  const staleRes = await probeWorkerHealth(worker2Stale.url, '0.80.49');
  check(
    staleRes.pass === false && staleRes.versionMatches === false && staleRes.version === '0.80.48',
    'probeWorkerHealth fails when Worker 2 serves stale version (catches silent deploy skip)'
  );

  const secretFailRes = await probeWorkerHealth(workerMissingSecret.url, '0.80.49');
  check(
    secretFailRes.pass === false && secretFailRes.hasGithubToken === false,
    'probeWorkerHealth fails when a required Worker secret binding is missing'
  );

  const retryRes = await probeWorkerHealthWithRetry(workerPropagating.url, '0.80.49', fetch, {
    attempts: 5,
    delayMs: 10,
  });
  check(
    retryRes.pass === true && retryRes.version === '0.80.49' && retryRes.attempts === 3,
    'probeWorkerHealthWithRetry waits out the deploy propagation window'
  );

  const retryGiveUpRes = await probeWorkerHealthWithRetry(worker2Stale.url, '0.80.49', fetch, {
    attempts: 3,
    delayMs: 5,
  });
  check(
    retryGiveUpRes.pass === false && retryGiveUpRes.attempts === 3,
    'probeWorkerHealthWithRetry fails after bounded attempts on a genuinely stale Worker'
  );

  const defaultRetryOpts = parseSmokeOptions([], {}, ROOT);
  check(
    defaultRetryOpts.healthRetryAttempts > 1 && defaultRetryOpts.healthRetryDelayMs > 0,
    'smoke options expose bounded health retry defaults for release deployments'
  );
} finally {
  await Promise.all([
    new Promise((r) => worker1.server.close(r)),
    new Promise((r) => worker2Stale.server.close(r)),
    new Promise((r) => workerMissingSecret.server.close(r)),
    new Promise((r) => workerPropagating.server.close(r)),
  ]);
}

const deployAllSource = fs.readFileSync(path.join(ROOT, 'scripts/deploy-all.mjs'), 'utf8');
check(
  deployAllSource.includes('--match-local-version') && deployAllSource.includes('--check-account2'),
  'scripts/deploy-all.mjs enforces dual-worker version parity in live smoke step'
);
check(
  deployAllSource.includes('[skip ci]'),
  'scripts/deploy-all.mjs tags local release commits with [skip ci] to prevent redundant CI deploy'
);

console.log(`\nPASS: Release workflow & smoke contract suite (${passCount}/${passCount} checks passed)`);

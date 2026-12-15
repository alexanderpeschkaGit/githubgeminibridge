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
 *     single-worker probing catches stale deployments and secret gaps.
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
  `zero secrets.* references inside if: conditionals (found ${badSecretIfLines.length})`,
);

// 1b. permissions, concurrency, and [skip ci] loop prevention
check(/^\s*permissions:\s*\n\s+contents:\s*write\b/m.test(workflowYaml), 'permissions grants contents: write');
check(
  /^\s*concurrency:\s*\n(?:\s+\S.*\n)*?\s+cancel-in-progress:\s*false\b/m.test(workflowYaml),
  'concurrency group disables cancel-in-progress during release/deploy',
);
check(
  /^\s*if:\s*github\.event_name\s*==\s*'workflow_dispatch'\s*\|\|\s*!contains\(github\.event\.head_commit\.message,\s*'\[skip ci\]'\)/m.test(
    workflowYaml,
  ),
  'job-level if: allows workflow_dispatch and skips [skip ci] commits',
);
check(
  /git commit -m "chore\(release\): bump version to v\$\{VERSION\} \[skip ci\]"/.test(workflowYaml),
  'bot release commit embeds [skip ci] marker to prevent trigger loops',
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
  'CLOUDFLARE_API_TOKEN is never referenced before the Cloudflare deploy step',
);
check(
  /CLOUDFLARE_API_TOKEN:\s*\$\{\{\s*secrets\.CLOUDFLARE_API_TOKEN\s*\}\}/.test(deploySection) &&
    /if\s+\[\s+-n\s+"\$CLOUDFLARE_API_TOKEN"\s+\];\s*then/.test(deploySection),
  'deploy step injects CLOUDFLARE_API_TOKEN via env: and guards with shell [ -n "$CLOUDFLARE_API_TOKEN" ]',
);
check(
  deploySection.includes('npx wrangler deploy') && !deploySection.includes('account2'),
  'deploy step deploys single default Worker without --env account2',
);
check(/^\s*timeout-minutes:\s*10\b/m.test(beforeDeploy), 'release-and-deploy job enforces timeout-minutes: 10');
check(
  /^\s*timeout-minutes:\s*6\b/m.test(deploySection) &&
    /CI:\s*'true'/.test(deploySection) &&
    /WRANGLER_SEND_METRICS:\s*'false'/.test(deploySection) &&
    /for attempt in 1 2 3;\s*do[\s\S]*?timeout\s+--kill-after=10s\s+90s\s+npx\s+wrangler\s+deploy/.test(
      deploySection,
    ) &&
    /if\s+\[\s+"\$attempt"\s+-lt\s+3\s+\];\s*then[\s\S]*?sleep\s+5[\s\S]*?fi/.test(deploySection),
  'deploy step enforces timeout-minutes: 6, CI=true, WRANGLER_SEND_METRICS=false, 3-attempt 90s timeout retry loop, and skips retry sleep on attempt 3',
);

// 1e. npm cache, regression gate, version-only git staging (zero dist/ commits), and GitHub Release asset publishing
check(
  /uses:\s*actions\/cache@v4[\s\S]*?path:\s*~\/\.npm/.test(beforeDeploy),
  'release workflow caches ~/.npm via actions/cache@v4',
);
const regIndex = workflowYaml.indexOf('node scripts/patches_and_tests/run-regressions.mjs');
const commitIndex = workflowYaml.indexOf('- name: Commit & Push Version Bump to GitHub');
const releaseAssetIndex = workflowYaml.indexOf('- name: Publish GitHub Release Asset');
check(regIndex > 0 && commitIndex > regIndex, 'regression suite runs before bot commit & push');
check(
  releaseAssetIndex > commitIndex && releaseAssetIndex < deployStepIndex,
  'Publish GitHub Release Asset runs after version commit and before Cloudflare deploy',
);
check(
  workflowYaml.includes('git push origin HEAD:main'),
  'bot commit step pushes explicitly to origin HEAD:main (run workflow_dispatch from main)',
);

const commitSection = workflowYaml.slice(commitIndex, releaseAssetIndex);
check(
  /git add shared\/version\.ts gemini-bridge\.user\.js\b/.test(commitSection) &&
    /1-release @updateURL migration bridge/i.test(commitSection),
  'bot git add stages shared/version.ts SSOT + temporary 1-release root gemini-bridge.user.js migration bridge',
);
check(
  !commitSection.includes('dist/') &&
    !commitSection.includes('worker.mjs') &&
    !commitSection.includes('cli.mjs'),
  'bot git add never commits dist/ bundles, worker.mjs, or cli.mjs to main',
);
const gitignoreText = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').replace(/\r\n/g, '\n');
check(
  /^\*\.user\.js$/m.test(gitignoreText) && /^!\/gemini-bridge\.user\.js$/m.test(gitignoreText),
  '.gitignore keeps *.user.js ignored while allowing temporary 1-release root !/gemini-bridge.user.js exception',
);
check(
  !commitSection.includes('packages/userscript-hud/package.json') &&
    !commitSection.includes('packages/edge-worker/package.json') &&
    !commitSection.includes('packages/local-cli/package.json') &&
    !commitSection.includes('packages/edge-worker/src/index.ts'),
  'bot git add does not stage static sub-package manifests or edge-worker index.ts',
);

const releaseSection = workflowYaml.slice(releaseAssetIndex, deployStepIndex);
check(
  /GH_TOKEN:\s*\$\{\{\s*secrets\.GITHUB_TOKEN\s*\}\}/.test(releaseSection) &&
    releaseSection.includes('packages/userscript-hud/dist/gemini-bridge.user.js#gemini-bridge.user.js') &&
    releaseSection.includes('gh release upload') &&
    releaseSection.includes('gh release create'),
  'Publish GitHub Release Asset uploads gemini-bridge.user.js via gh release create/upload',
);

// ---------------------------------------------------------------------------
// 2. Execute the workflow's embedded `check_bump` Node script in temp git repos
// ---------------------------------------------------------------------------
console.log('\n[2/4] Exercising workflow check_bump script across temporary git scenarios...');
const checkBumpMatch = workflowYaml.match(/BUMP_ARG=\$\(node -e '([\s\S]*?)'\)/);
assert.ok(checkBumpMatch, 'could not extract embedded node -e script from check_bump step');
const embeddedBumpScript = checkBumpMatch[1];

function runGit(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function makeTempGitRepo(initialSharedVer, initialBannerVer) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ggh-ci-bump-'));
  runGit(dir, ['init']);
  runGit(dir, ['config', 'user.email', 'ci-test@example.com']);
  runGit(dir, ['config', 'user.name', 'CI Test']);

  fs.mkdirSync(path.join(dir, 'shared'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'packages/userscript-hud'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'packages/edge-worker/src'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'shared/version.ts'),
    `export const BRIDGE_VERSION = '${initialSharedVer}';\n`,
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'packages/userscript-hud/package.json'),
    JSON.stringify({ name: 'gemini-edge-hud', version: '0.0.0' }, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(dir, 'gemini-bridge.user.js'),
    `// ==UserScript==\n// @version      ${initialBannerVer}\n// ==/UserScript==\n`,
    'utf8',
  );
  fs.writeFileSync(path.join(dir, 'packages/edge-worker/src/index.ts'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'README.md'), '# Test\n', 'utf8');
  runGit(dir, ['add', '.']);
  runGit(dir, ['commit', '-m', 'initial']);
  return dir;
}

function evalEmbeddedBump(cwd, extraEnv = {}) {
  const res = spawnSync(process.execPath, ['-e', embeddedBumpScript], {
    cwd,
    env: { ...process.env, ...extraEnv },
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.equal(res.status, 0, `embedded check_bump failed: ${res.stderr}`);
  return res.stdout.trim();
}

const tempDirs = [];
try {
  // Scenario A: code change in packages/ without manual bump or tag -> patch
  const repoA = makeTempGitRepo('3.1.9', '3.1.9');
  tempDirs.push(repoA);
  fs.writeFileSync(path.join(repoA, 'packages/edge-worker/src/index.ts'), 'export const v = 2;\n', 'utf8');
  runGit(repoA, ['add', '.']);
  runGit(repoA, ['commit', '-m', 'feat: update worker logic']);
  check(evalEmbeddedBump(repoA) === 'patch', 'push with package code change & no bump -> resolves "patch"');

  // Scenario B: commit already touched shared/version.ts -> none (even with [minor] tag)
  const repoB = makeTempGitRepo('3.1.9', '3.1.9');
  tempDirs.push(repoB);
  fs.writeFileSync(path.join(repoB, 'shared/version.ts'), "export const BRIDGE_VERSION = '3.2.0';\n", 'utf8');
  runGit(repoB, ['add', '.']);
  runGit(repoB, ['commit', '-m', 'chore: manual bump [minor]']);
  check(evalEmbeddedBump(repoB) === 'none', 'push that already edited shared/version.ts -> resolves "none"');

  // Scenario C: banner @version out of sync with shared/version.ts -> none (rebuild without double bump)
  const repoC = makeTempGitRepo('3.1.10', '3.1.9');
  tempDirs.push(repoC);
  fs.writeFileSync(path.join(repoC, 'packages/edge-worker/src/index.ts'), 'export const v = 3;\n', 'utf8');
  runGit(repoC, ['add', '.']);
  runGit(repoC, ['commit', '-m', 'fix: code tweak while banner stale']);
  check(evalEmbeddedBump(repoC) === 'none', 'push with out-of-sync @version banner -> resolves "none"');

  // Scenario D: docs-only change outside packages/ and shared/ -> none
  const repoD = makeTempGitRepo('3.1.9', '3.1.9');
  tempDirs.push(repoD);
  fs.writeFileSync(path.join(repoD, 'README.md'), '# Updated docs\n', 'utf8');
  runGit(repoD, ['add', '.']);
  runGit(repoD, ['commit', '-m', 'docs: update readme']);
  check(evalEmbeddedBump(repoD) === 'none', 'push with docs-only change -> resolves "none"');

  // Scenario E: commit tag overrides ([minor], [major], [patch], [no-bump] + [bump:*] aliases)
  const repoE = makeTempGitRepo('3.1.9', '3.1.9');
  tempDirs.push(repoE);
  const tagCases = [
    ['feat: add bump selector [minor]', 'minor'],
    ['feat: alias bump selector [bump:minor]', 'minor'],
    ['feat!: breaking api [major]', 'major'],
    ['feat!: alias breaking [bump:major]', 'major'],
    ['fix: explicit patch [patch]', 'patch'],
    ['chore: skip release [no-bump] [major]', 'none'],
    ['chore: alias skip [bump:none] [minor]', 'none'],
  ];
  for (let i = 0; i < tagCases.length; i += 1) {
    const [msg, expected] = tagCases[i];
    fs.writeFileSync(path.join(repoE, 'packages/edge-worker/src/index.ts'), `export const v = ${10 + i};\n`, 'utf8');
    runGit(repoE, ['add', '.']);
    runGit(repoE, ['commit', '-m', msg]);
    check(evalEmbeddedBump(repoE) === expected, `commit "${msg}" -> resolves "${expected}"`);
  }

  // Scenario F: shared/version.ts edited without changing BRIDGE_VERSION -> still resolves patch / tag
  const repoF = makeTempGitRepo('3.1.9', '3.1.9');
  tempDirs.push(repoF);
  fs.writeFileSync(
    path.join(repoF, 'shared/version.ts'),
    "// comment tweak only\nexport const BRIDGE_VERSION = '3.1.9';\n",
    'utf8',
  );
  runGit(repoF, ['add', '.']);
  runGit(repoF, ['commit', '-m', 'chore: merge branch touching version.ts without bumping']);
  check(
    evalEmbeddedBump(repoF) === 'patch',
    'push editing shared/version.ts without changing BRIDGE_VERSION -> resolves "patch"',
  );
  fs.writeFileSync(
    path.join(repoF, 'shared/version.ts'),
    "// second comment tweak\nexport const BRIDGE_VERSION = '3.1.9';\n",
    'utf8',
  );
  runGit(repoF, ['add', '.']);
  runGit(repoF, ['commit', '-m', 'feat: merge plan30 into main [minor]']);
  check(
    evalEmbeddedBump(repoF) === 'minor',
    'push editing shared/version.ts without changing BRIDGE_VERSION + [minor] -> resolves "minor"',
  );

  // Scenario G: multi-commit push inspects GITHUB_EVENT_BEFORE..HEAD when before is a valid ancestor
  const repoG = makeTempGitRepo('3.1.9', '3.1.9');
  tempDirs.push(repoG);
  const beforeSha = runGit(repoG, ['rev-parse', 'HEAD']);
  fs.writeFileSync(path.join(repoG, 'packages/edge-worker/src/index.ts'), 'export const v = 99;\n', 'utf8');
  runGit(repoG, ['add', '.']);
  runGit(repoG, ['commit', '-m', 'feat: code change in first commit']);
  fs.writeFileSync(path.join(repoG, 'README.md'), '# Docs follow-up\n', 'utf8');
  runGit(repoG, ['add', '.']);
  runGit(repoG, ['commit', '-m', 'docs: follow-up in second commit']);
  check(
    evalEmbeddedBump(repoG, { GITHUB_EVENT_BEFORE: beforeSha }) === 'patch',
    'multi-commit push with GITHUB_EVENT_BEFORE detects earlier package change -> resolves "patch"',
  );

  // Scenario G2: multi-commit push honors bump tags ([minor], [major], [no-bump]) on earlier commits in baseRef..HEAD
  const multiCommitTagCases = [
    ['feat: earlier feature [minor]', 'minor'],
    ['feat!: earlier breaking change [major]', 'major'],
    ['chore: earlier skip release [no-bump]', 'none'],
  ];
  for (let i = 0; i < multiCommitTagCases.length; i += 1) {
    const [firstMsg, expected] = multiCommitTagCases[i];
    const rangeBeforeSha = runGit(repoG, ['rev-parse', 'HEAD']);
    fs.writeFileSync(
      path.join(repoG, 'packages/edge-worker/src/index.ts'),
      `export const v = ${100 + i * 2};\n`,
      'utf8',
    );
    runGit(repoG, ['add', '.']);
    runGit(repoG, ['commit', '-m', firstMsg]);
    fs.writeFileSync(
      path.join(repoG, 'packages/edge-worker/src/index.ts'),
      `export const v = ${101 + i * 2};\n`,
      'utf8',
    );
    runGit(repoG, ['add', '.']);
    runGit(repoG, ['commit', '-m', 'fix: plain follow-up commit without tag']);
    check(
      evalEmbeddedBump(repoG, { GITHUB_EVENT_BEFORE: rangeBeforeSha }) === expected,
      `multi-commit push with earlier "${firstMsg}" + untagged follow-up -> resolves "${expected}"`,
    );
  }

  // -------------------------------------------------------------------------
  // 3. Isolated sandbox run of build-userscript.mjs + scripts/bump-version.mjs
  // -------------------------------------------------------------------------
  console.log('\n[3/4] Running build-userscript.mjs & bump-version.mjs in an isolated sandbox...');
  const { readSharedVersion, writeSharedVersion, bumpSemver, parseBumpTagFromMessage } = await import(
    pathToFileURL(path.join(ROOT, 'scripts/bump-version.mjs')).href
  );

  check(bumpSemver('3.1.9', 'patch') === '3.1.10', 'bumpSemver patch increments patch');
  check(bumpSemver('3.1.9', 'minor') === '3.2.0', 'bumpSemver minor increments minor and resets patch');
  check(bumpSemver('3.1.9', 'major') === '4.0.0', 'bumpSemver major increments major and resets minor/patch');
  check(parseBumpTagFromMessage('feat: x [minor]') === 'minor', 'parseBumpTagFromMessage reads [minor]');
  check(parseBumpTagFromMessage('feat: x [bump:major]') === 'major', 'parseBumpTagFromMessage reads [bump:major]');
  check(
    parseBumpTagFromMessage('chore: x [major] [no-bump]') === 'none',
    'parseBumpTagFromMessage gives [no-bump] highest precedence',
  );
  check(parseBumpTagFromMessage('feat: plain commit') === '', 'parseBumpTagFromMessage returns empty when untagged');

  const sandboxRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ggh-build-sandbox-'));
  tempDirs.push(sandboxRoot);

  fs.mkdirSync(path.join(sandboxRoot, 'packages/userscript-hud/scripts'), {
    recursive: true,
  });
  fs.mkdirSync(path.join(sandboxRoot, 'packages/userscript-hud/src'), {
    recursive: true,
  });
  fs.mkdirSync(path.join(sandboxRoot, 'packages/edge-worker/src'), {
    recursive: true,
  });
  fs.mkdirSync(path.join(sandboxRoot, 'packages/local-cli'), {
    recursive: true,
  });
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
    path.join(sandboxRoot, 'packages/userscript-hud/scripts/build-userscript.mjs'),
  );
  fs.writeFileSync(path.join(sandboxRoot, 'shared/version.ts'), "export const BRIDGE_VERSION = '1.2.3';\n", 'utf8');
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
      2,
    ),
    'utf8',
  );
  fs.writeFileSync(
    path.join(sandboxRoot, 'packages/userscript-hud/src/index.ts'),
    'export const sandboxReady: boolean = true;\nconsole.log(sandboxReady);\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(sandboxRoot, 'packages/userscript-hud/package.json'),
    JSON.stringify({ name: 'gemini-edge-hud', version: '0.0.0', type: 'module' }, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(sandboxRoot, 'packages/edge-worker/package.json'),
    JSON.stringify({ name: 'gemini-git-bridge', version: '0.0.0', type: 'module' }, null, 2) + '\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(sandboxRoot, 'packages/local-cli/package.json'),
    JSON.stringify({ name: 'gemini-bridge-local-cli', version: '0.0.0', type: 'module' }, null, 2) + '\n',
    'utf8',
  );

  function runSandboxBuild(extraArgs = []) {
    return spawnSync(
      process.execPath,
      [path.join(sandboxRoot, 'packages/userscript-hud/scripts/build-userscript.mjs'), ...extraArgs],
      {
        cwd: path.join(sandboxRoot, 'packages/userscript-hud'),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      },
    );
  }

  function assertSandboxSsot(expectedVer, label) {
    const sharedVer = readSharedVersion(sandboxRoot);
    const hudVer = JSON.parse(
      fs.readFileSync(path.join(sandboxRoot, 'packages/userscript-hud/package.json'), 'utf8'),
    ).version;
    const workerVer = JSON.parse(
      fs.readFileSync(path.join(sandboxRoot, 'packages/edge-worker/package.json'), 'utf8'),
    ).version;
    const cliVer = JSON.parse(
      fs.readFileSync(path.join(sandboxRoot, 'packages/local-cli/package.json'), 'utf8'),
    ).version;
    const rootBundle = fs.readFileSync(path.join(sandboxRoot, 'gemini-bridge.user.js'), 'utf8');
    const distBundle = fs.readFileSync(
      path.join(sandboxRoot, 'packages/userscript-hud/dist/gemini-bridge.user.js'),
      'utf8',
    );
    const bannerVer = (rootBundle.match(/@version\s+(\S+)/) || [])[1];
    check(
      sharedVer === expectedVer &&
        bannerVer === expectedVer &&
        rootBundle === distBundle &&
        hudVer === '0.0.0' &&
        workerVer === '0.0.0' &&
        cliVer === '0.0.0',
      `${label} -> shared/version.ts & bundles synced to v${expectedVer} while sub-package manifests remain static 0.0.0`,
    );
  }

  const plainRes = runSandboxBuild([]);
  assert.equal(plainRes.status, 0, `plain build failed: ${plainRes.stderr}`);
  assertSandboxSsot('1.2.3', 'plain build (bump=none)');

  const patchRes = runSandboxBuild(['--bump=patch']);
  assert.equal(patchRes.status, 0, `patch build failed: ${patchRes.stderr}`);
  assertSandboxSsot('1.2.4', '--bump=patch');

  const minorRes = runSandboxBuild(['--bump=minor']);
  assert.equal(minorRes.status, 0, `minor build failed: ${minorRes.stderr}`);
  assertSandboxSsot('1.3.0', '--bump=minor');

  const majorRes = runSandboxBuild(['--bump=major']);
  assert.equal(majorRes.status, 0, `major build failed: ${majorRes.stderr}`);
  assertSandboxSsot('2.0.0', '--bump=major');

  const pinnedRes = runSandboxBuild(['--version=3.4.5']);
  assert.equal(pinnedRes.status, 0, `pinned build failed: ${pinnedRes.stderr}`);
  assertSandboxSsot('3.4.5', '--version=3.4.5');

  writeSharedVersion('4.5.6', sandboxRoot);
  check(readSharedVersion(sandboxRoot) === '4.5.6', 'writeSharedVersion updates shared/version.ts cleanly');

  const invalidRes = runSandboxBuild(['--bump=invalid']);
  check(invalidRes.status !== 0, 'invalid --bump value exits non-zero');
} finally {
  for (const dir of tempDirs) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// ---------------------------------------------------------------------------
// 4. Verify worker-smoke.mjs version-parity & single-worker health probing
// ---------------------------------------------------------------------------
console.log('\n[4/4] Testing worker-smoke.mjs version-parity & health probes...');
const { parseSmokeOptions, probeWorkerHealth, probeWorkerHealthWithRetry, readLocalEdgeWorkerVersion } = await import(
  pathToFileURL(WORKER_SMOKE_PATH).href
);

const localVer = readLocalEdgeWorkerVersion(ROOT);
check(/^\d+\.\d+\.\d+$/.test(localVer), `readLocalEdgeWorkerVersion reads valid semver (${localVer})`);

const defaultOpts = parseSmokeOptions([], {}, ROOT);
check(defaultOpts.expectedVersion === '', 'default smoke options stay backward-compatible (no forced version)');

const parityOpts = parseSmokeOptions(['--match-local-version'], {}, ROOT);
check(
  parityOpts.expectedVersion === localVer && parityOpts.matchLocalVersion === true,
  '--match-local-version resolves local Edge Worker version',
);

const explicitOpts = parseSmokeOptions(
  ['--expect-version=0.80.99', '--base-url', 'https://custom-worker.workers.dev/'],
  {},
  ROOT,
);
check(
  explicitOpts.expectedVersion === '0.80.99' && explicitOpts.liveUrl === 'https://custom-worker.workers.dev',
  '--expect-version and --base-url parse and normalize trailing slashes',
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
      }),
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
    'probeWorkerHealth passes when Worker version and secrets match',
  );

  const staleRes = await probeWorkerHealth(worker2Stale.url, '0.80.49');
  check(
    staleRes.pass === false && staleRes.versionMatches === false && staleRes.version === '0.80.48',
    'probeWorkerHealth fails when Worker serves stale version (catches silent deploy skip)',
  );

  const secretFailRes = await probeWorkerHealth(workerMissingSecret.url, '0.80.49');
  check(
    secretFailRes.pass === false && secretFailRes.hasGithubToken === false,
    'probeWorkerHealth fails when a required Worker secret binding is missing',
  );

  const retryRes = await probeWorkerHealthWithRetry(workerPropagating.url, '0.80.49', fetch, {
    attempts: 5,
    delayMs: 10,
  });
  check(
    retryRes.pass === true && retryRes.version === '0.80.49' && retryRes.attempts === 3,
    'probeWorkerHealthWithRetry waits out the deploy propagation window',
  );

  const retryGiveUpRes = await probeWorkerHealthWithRetry(worker2Stale.url, '0.80.49', fetch, {
    attempts: 3,
    delayMs: 5,
  });
  check(
    retryGiveUpRes.pass === false && retryGiveUpRes.attempts === 3,
    'probeWorkerHealthWithRetry fails after bounded attempts on a genuinely stale Worker',
  );

  const defaultRetryOpts = parseSmokeOptions([], {}, ROOT);
  check(
    defaultRetryOpts.healthRetryAttempts > 1 && defaultRetryOpts.healthRetryDelayMs > 0,
    'smoke options expose bounded health retry defaults for release deployments',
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
  deployAllSource.includes('--match-local-version') && !deployAllSource.includes('account2'),
  'scripts/deploy-all.mjs enforces single-worker version parity without account2',
);
check(
  deployAllSource.includes('[skip ci]'),
  'scripts/deploy-all.mjs tags local release commits with [skip ci] to prevent redundant CI deploy',
);
check(
  /runGit\(\['add',\s*'shared\/version\.ts',\s*'scripts\/patches_and_tests\/worker-baseline\.json'\]\)/.test(
    deployAllSource,
  ) &&
    deployAllSource.includes("runGh(['release', 'upload'") &&
    deployAllSource.includes("runGh(['release', 'create'"),
  'scripts/deploy-all.mjs commits only version SSOT + baseline (no dist/ bundles) and publishes GitHub Release asset',
);
const deployBatSource = fs.readFileSync(path.join(ROOT, 'deploy-worker.bat'), 'utf8');
check(
  deployBatSource.includes('npx wrangler deploy') && !/account2/i.test(deployBatSource),
  'deploy-worker.bat deploys single Worker and contains no account2 references',
);
const mergeReleaseSource = fs.readFileSync(path.join(ROOT, 'scripts/merge-release.mjs'), 'utf8');
check(
  /gh\(\s*['"]workflow['"]\s*,\s*['"]run['"]\s*,\s*workflow\s*,\s*['"]--ref['"]\s*,\s*base\b/.test(mergeReleaseSource),
  'scripts/merge-release.mjs passes --ref base to gh workflow run (--redeploy)',
);
const prListCalls = mergeReleaseSource.match(/gh\(\s*['"]pr['"]\s*,\s*['"]list['"][^)]*\)/g) || [];
check(
  prListCalls.length >= 2 && prListCalls.every((call) => /['"]--base['"]\s*,\s*base\b/.test(call)),
  `scripts/merge-release.mjs passes --base base to all gh pr list calls (${prListCalls.length} checked)`,
);

console.log(`\nPASS: Release workflow & smoke contract suite (${passCount}/${passCount} checks passed)`);

#!/usr/bin/env node
/**
 * Regression Suite: Track 1 — Edge Worker POST /api/merge (Squash & Merge + Forbidden-File Preflight)
 * & Shadow-DOM HUD Inline Merge Button.
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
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

const MERGE_SHA = '9988776655443322110099887766554433221100';
const INITIAL_SHA = '1111111111111111111111111111111111111111';

// ============================================================================
// PART 1: Edge Worker merger.ts + POST /api/merge route
// ============================================================================
const mergerUrl = await bundleModule('packages/edge-worker/src/modules/merger.ts');
const {
  handleMergeRequest,
  findForbiddenMergeFiles,
  FORBIDDEN_MERGE_PATTERNS,
  clearRepoBridgeConfigCache,
} = await import(mergerUrl);

const repoConfigUrl = await bundleModule('packages/edge-worker/src/utils/repoConfig.ts');
const { parseBridgeRepoConfig, matchesBridgePathPattern } = await import(repoConfigUrl);

const mergerTitleUrl = await bundleModule('packages/edge-worker/src/modules/mergerTitle.ts');
const { resolveMergeCommitTitle } = await import(mergerTitleUrl);

const mergeReleaseCli = await import(pathToFileURL(path.join(ROOT, 'scripts/merge-release.mjs')).href);

const workerEntryUrl = await bundleModule('packages/edge-worker/src/index.ts');
const { default: workerEntry } = await import(workerEntryUrl);

const ROOT_BRIDGE_JSON_RAW = fs.readFileSync(path.join(ROOT, '.bridge.json'), 'utf8');
const ROOT_BRIDGE_PARSED = parseBridgeRepoConfig(ROOT_BRIDGE_JSON_RAW);
assert.equal(ROOT_BRIDGE_PARSED.ok, true, 'root .bridge.json must parse cleanly');

// 1.1: Opt-in-only forbidden-file matcher, root .bridge.json parity, bounds validation & ReDoS safety
{
  const sampleFiles = [
    { filename: 'server.mjs' },
    { filename: 'sub/server.mjs' },
    { filename: 'package.json' },
    { filename: 'packages/edge-worker/dist/worker.mjs' },
    { filename: 'dist/bundle.js' },
    { filename: 'gemini-bridge.user.js' },
    { filename: 'public/assets/aistudio/logo.png' },
    { filename: 'scripts/dev-server-ui.mjs' },
    { filename: 'scripts/hud-preview-entry.mjs' },
    { filename: 'src/renamed.ts', previous_filename: './server.mjs' },
    // Allowed files:
    { filename: 'packages/edge-worker/package.json' },
    { filename: 'packages/edge-worker/src/modules/merger.ts' },
    { filename: 'shared/types.ts' },
  ];
  const expectedBlocked = [
    'server.mjs',
    'sub/server.mjs',
    'package.json',
    'packages/edge-worker/dist/worker.mjs',
    'dist/bundle.js',
    'gemini-bridge.user.js',
    'public/assets/aistudio/logo.png',
    'scripts/dev-server-ui.mjs',
    'scripts/hud-preview-entry.mjs',
  ];

  assert.deepEqual(
    findForbiddenMergeFiles(sampleFiles),
    [],
    'findForbiddenMergeFiles must be opt-in only and return [] when no patterns are passed',
  );
  assert.deepEqual(findForbiddenMergeFiles(sampleFiles, []), []);
  assert.equal(FORBIDDEN_MERGE_PATTERNS.length, 7);
  assert.deepEqual(findForbiddenMergeFiles(sampleFiles, FORBIDDEN_MERGE_PATTERNS), expectedBlocked);
  assert.deepEqual(
    findForbiddenMergeFiles(sampleFiles, ROOT_BRIDGE_PARSED.config.forbiddenMergePaths),
    expectedBlocked,
    'root .bridge.json forbiddenMergePaths must block all 7 bridge patterns (including renames) and permit nested package.json',
  );
  assert.deepEqual(
    mergeReleaseCli.findForbiddenReleaseFiles(sampleFiles.map((f) => f.filename)),
    expectedBlocked,
    'scripts/merge-release.mjs must read root .bridge.json with identical forbidden-file parity',
  );

  // Bounded parsing & ReDoS-safe glob matching
  assert.equal(parseBridgeRepoConfig('x'.repeat(16_385)).ok, false, 'must reject .bridge.json > 16 KB');
  assert.equal(parseBridgeRepoConfig('[]').ok, false, 'must reject non-object root');
  assert.equal(
    parseBridgeRepoConfig(JSON.stringify({ defaultBranch: 'bad/../branch' })).ok,
    false,
    'must reject invalid defaultBranch',
  );
  assert.equal(
    parseBridgeRepoConfig(JSON.stringify({ releaseWorkflow: '../evil.sh' })).ok,
    false,
    'must reject invalid releaseWorkflow',
  );
  assert.equal(
    parseBridgeRepoConfig(JSON.stringify({ forbiddenMergePaths: Array.from({ length: 51 }, (_, i) => `f${i}`) })).ok,
    false,
    'must reject > 50 forbiddenMergePaths entries',
  );
  assert.equal(
    parseBridgeRepoConfig(JSON.stringify({ ignoreGlobs: ['a'.repeat(201)] })).ok,
    false,
    'must reject > 200-char glob pattern',
  );

  const redosStart = Date.now();
  const redosMatched = matchesBridgePathPattern('a'.repeat(400) + 'c', 'a*a*a*a*a*a*a*a*a*a*a*a*a*a*b');
  assert.equal(redosMatched, false);
  assert.ok(Date.now() - redosStart < 100, 'glob matcher must remain ReDoS-safe and linear-time');
  console.log(
    'PASS: opt-in forbidden-file matcher, root .bridge.json parity, bounded parsing, and ReDoS-safe globs work cleanly',
  );
}

const originalFetch = globalThis.fetch;

try {
  // 1.2: Input validation rejects missing fields, invalid repo, and identical branches before any fetch
  {
    let fetchCount = 0;
    globalThis.fetch = async () => {
      fetchCount += 1;
      throw new Error('fetch should not be called on invalid input');
    };

    const sameBranch = await handleMergeRequest(
      {
        repo: 'owner/repo',
        baseBranch: 'main',
        targetBranch: 'refs/heads/main',
      },
      'gh-token',
    );
    assert.equal(sameBranch.status, 'ERROR');
    assert.match(sameBranch.errorMessage, /must be different/);

    const missingTarget = await handleMergeRequest(
      { repo: 'owner/repo', baseBranch: 'main', targetBranch: '   ' },
      'gh-token',
    );
    assert.equal(missingTarget.status, 'ERROR');

    const badRepo = await handleMergeRequest(
      { repo: 'invalid-slug', baseBranch: 'main', targetBranch: 'feat/a' },
      'gh-token',
    );
    assert.equal(badRepo.status, 'ERROR');

    const traversalBranch = await handleMergeRequest(
      { repo: 'owner/repo', baseBranch: 'main', targetBranch: 'feat/../evil' },
      'gh-token',
    );
    assert.equal(traversalBranch.status, 'ERROR');

    const badBump = await handleMergeRequest(
      {
        repo: 'owner/repo',
        baseBranch: 'main',
        targetBranch: 'feat/a',
        bump: 'ultra',
      },
      'gh-token',
    );
    assert.equal(badBump.status, 'ERROR');
    assert.match(badBump.errorMessage, /Invalid "bump"/);
    assert.equal(fetchCount, 0, 'invalid merge requests must not make outbound GitHub calls');

    // 1.2b: Bump tagging propagates [minor]/[major]/[no-bump] into PR squash commit_title & direct squash commit message
    let prCreateTitle = '';
    let prMergeCommitTitle = '';
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const m = (init?.method || 'GET').toUpperCase();
      if (u.includes('/contents/.bridge.json')) {
        return makeJsonResponse(404, { message: 'Not Found' });
      }
      if (u.includes('/compare/')) {
        return makeJsonResponse(200, {
          status: 'ahead',
          behind_by: 0,
          ahead_by: 1,
          base_commit: { sha: INITIAL_SHA },
          commits: [{ sha: MERGE_SHA, commit: { tree: { sha: INITIAL_SHA } } }],
          files: [{ filename: 'shared/version.ts' }],
        });
      }
      if (m === 'GET' && u.includes('/pulls?')) {
        return makeJsonResponse(200, []);
      }
      if (m === 'POST' && u.endsWith('/pulls')) {
        prCreateTitle = JSON.parse(String(init.body)).title;
        return makeJsonResponse(201, {
          number: 77,
          html_url: 'https://github.com/owner/repo/pull/77',
        });
      }
      if (m === 'PUT' && u.endsWith('/pulls/77/merge')) {
        prMergeCommitTitle = JSON.parse(String(init.body)).commit_title || '';
        return makeJsonResponse(200, { sha: MERGE_SHA });
      }
      if (m === 'DELETE' && u.includes('/git/refs/heads/')) {
        return makeJsonResponse(204, '');
      }
      throw new Error(`Unexpected fetch ${m} ${u}`);
    };
    const minorMerge = await handleMergeRequest(
      {
        repo: 'owner/repo',
        baseBranch: 'main',
        targetBranch: 'feat/minor-bump',
        bump: 'minor',
      },
      'gh-token',
    );
    assert.equal(minorMerge.status, 'MERGED');
    assert.match(prCreateTitle, /\[minor\]$/);
    assert.equal(prMergeCommitTitle, prCreateTitle, 'PR squash commit_title must carry [minor]');

    // Direct squash fallback embeds [no-bump] in commit message when PR permissions return 403
    let directCommitMsg = '';
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const m = (init?.method || 'GET').toUpperCase();
      if (u.includes('/contents/.bridge.json')) {
        return makeJsonResponse(404, { message: 'Not Found' });
      }
      if (u.includes('/compare/')) {
        return makeJsonResponse(200, {
          status: 'ahead',
          behind_by: 0,
          ahead_by: 1,
          base_commit: { sha: INITIAL_SHA },
          commits: [{ sha: MERGE_SHA, commit: { tree: { sha: INITIAL_SHA } } }],
          files: [{ filename: 'README.md' }],
        });
      }
      if (m === 'GET' && u.includes('/pulls?')) {
        return makeJsonResponse(403, {
          message: 'Resource not accessible by personal access token',
        });
      }
      if (m === 'GET' && u.includes('/git/ref/heads/main')) {
        return makeJsonResponse(200, { object: { sha: INITIAL_SHA } });
      }
      if (m === 'POST' && u.endsWith('/git/commits')) {
        directCommitMsg = JSON.parse(String(init.body)).message;
        return makeJsonResponse(201, { sha: MERGE_SHA });
      }
      if (m === 'PATCH' && u.includes('/git/refs/heads/main')) {
        return makeJsonResponse(200, { object: { sha: MERGE_SHA } });
      }
      if (m === 'DELETE' && u.includes('/git/refs/heads/')) {
        return makeJsonResponse(204, '');
      }
      throw new Error(`Unexpected direct squash fetch ${m} ${u}`);
    };
    const noBumpDirect = await handleMergeRequest(
      {
        repo: 'owner/repo',
        baseBranch: 'main',
        targetBranch: 'docs/typo',
        bump: 'none',
      },
      'gh-token',
    );
    assert.equal(noBumpDirect.status, 'MERGED');
    assert.equal(noBumpDirect.mergeMethod, 'direct_squash');
    assert.match(directCommitMsg, /^Merge docs\/typo into main \[no-bump\]/);

    // 1.2c: Conflicting bump-tag override in mergerTitle.ts & scripts/merge-release.mjs CLI parity
    assert.deepEqual(resolveMergeCommitTitle('main', 'feat/x', 'feat: x [major]', 'patch'), {
      effectiveTitle: 'feat: x [patch]',
      commitTitle: 'feat: x [patch]',
      bumpTag: '[patch]',
    });
    assert.equal(
      resolveMergeCommitTitle('main', 'feat/x', 'feat: x [no-bump] [bump:minor]', 'patch').effectiveTitle,
      'feat: x [patch]',
    );
    assert.equal(
      resolveMergeCommitTitle('main', 'feat/x', '[bump:major] feat: x', 'none').effectiveTitle,
      'feat: x [no-bump]',
    );
    assert.equal(
      resolveMergeCommitTitle('main', 'feat/x', '[major]', 'patch').effectiveTitle,
      'Merge feat/x into main [patch]',
    );
    assert.equal(
      resolveMergeCommitTitle('main', 'feat/x', 'feat: x [major]', 'auto').effectiveTitle,
      'feat: x [major]',
    );

    // CLI parity: applyBumpTag, FORBIDDEN (all 7 patterns), and --flag value / --flag=value parsing
    assert.equal(mergeReleaseCli.applyBumpTag('feat: x [major]', 'patch'), 'feat: x [patch]');
    assert.equal(mergeReleaseCli.applyBumpTag('feat: x [no-bump] [bump:minor]', 'patch'), 'feat: x [patch]');
    assert.equal(
      mergeReleaseCli.applyBumpTag('[major]', 'patch', 'Merge feat/x into main'),
      'Merge feat/x into main [patch]',
    );
    assert.equal(mergeReleaseCli.applyBumpTag('feat: x [major]', 'auto'), 'feat: x [major]');
    assert.equal(mergeReleaseCli.FORBIDDEN.length, FORBIDDEN_MERGE_PATTERNS.length);
    for (const sample of [
      'server.mjs',
      'package.json',
      'dist/bundle.js',
      'gemini-bridge.user.js',
      'public/assets/aistudio/logo.png',
      'scripts/dev-server-ui.mjs',
      'scripts/hud-preview-entry.mjs',
    ]) {
      assert.equal(
        mergeReleaseCli.FORBIDDEN.some((re) => re.test(sample)),
        true,
        `CLI FORBIDDEN must block ${sample}`,
      );
    }
    const parsedEq = mergeReleaseCli.parseCliArgs([
      '--bump=patch',
      '--base=release',
      '--title=feat: x [major]',
      'feat/parity',
      '--dry-run',
    ]);
    assert.equal(parsedEq.branch, 'feat/parity');
    assert.equal(parsedEq.opt('--bump', ''), 'patch');
    assert.equal(parsedEq.opt('--base', 'main'), 'release');
    assert.equal(parsedEq.opt('--title', ''), 'feat: x [major]');
    assert.equal(parsedEq.flag('--dry-run'), true);

    const parsedSpace = mergeReleaseCli.parseCliArgs([
      'feat/parity-2',
      '--bump',
      'minor',
      '--base',
      'main',
      '--title',
      'feat: y',
    ]);
    assert.equal(parsedSpace.branch, 'feat/parity-2');
    assert.equal(parsedSpace.opt('--bump', ''), 'minor');
    assert.equal(parsedSpace.opt('--base', 'dev'), 'main');
    assert.equal(parsedSpace.opt('--title', ''), 'feat: y');

    const parsedEmptyBump = mergeReleaseCli.parseCliArgs(['feat/parity-3', '--bump']);
    assert.equal(parsedEmptyBump.hasOpt('--bump'), true);
    assert.equal(parsedEmptyBump.opt('--bump', ''), '');
    console.log(
      'PASS: handleMergeRequest, mergerTitle, and merge-release CLI enforce bump-tag override and CLI parity',
    );
    console.log('PASS: input validation rejects identical branches, missing fields, and unsafe branch names');
  }

  // 1.3: Empty diff returns NO_CHANGES_NEEDED without touching PRs
  {
    clearRepoBridgeConfigCache();
    const requests = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      requests.push({ url: u, method: init?.method || 'GET' });
      if (u.includes('/contents/.bridge.json')) {
        return makeJsonResponse(404, { message: 'Not Found' });
      }
      return makeJsonResponse(200, { status: 'identical', files: [] });
    };

    const res = await handleMergeRequest(
      { repo: 'acme/bridge', baseBranch: 'main', targetBranch: 'feat/empty' },
      'gh-token',
    );
    assert.equal(res.status, 'NO_CHANGES_NEEDED');
    assert.equal(res.changedFileCount, 0);
    assert.equal(
      requests.some((r) => r.url.includes('/pulls')),
      false,
    );
    assert.ok(requests.some((r) => /\/compare\/main\.\.\.feat\/empty/.test(r.url)));
    console.log('PASS: 0-file compare returns NO_CHANGES_NEEDED without creating PRs');
  }

  // 1.4: Opt-in .bridge.json blocks forbidden files with PREFLIGHT_FAILED; repos without .bridge.json merge freely; malformed .bridge.json fails closed
  {
    // 1.4a: Repo WITHOUT .bridge.json merges package.json, server.mjs, and dist/ cleanly
    clearRepoBridgeConfigCache();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) {
        return makeJsonResponse(404, { message: 'Not Found' });
      }
      if (u.includes('/compare/')) {
        return makeJsonResponse(200, {
          files: [{ filename: 'package.json' }, { filename: 'server.mjs' }, { filename: 'dist/index.js' }],
        });
      }
      throw new Error(`Unexpected fetch in 1.4a: ${u}`);
    };
    const noConfigRes = await handleMergeRequest(
      { repo: 'external/normal-app', baseBranch: 'main', targetBranch: 'feat/pkg-update', dryRun: true },
      'gh-token',
    );
    assert.equal(
      noConfigRes.status,
      'VALIDATED',
      'repo without .bridge.json must be able to merge package.json, server.mjs, and dist/',
    );
    assert.equal(noConfigRes.changedFileCount, 3);

    // 1.4b: Repo WITH root .bridge.json blocks forbidden paths with PREFLIGHT_FAILED and zero PR calls
    clearRepoBridgeConfigCache();
    const requests = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      requests.push({ url: u, method: init?.method || 'GET' });
      if (u.includes('/contents/.bridge.json')) {
        return makeJsonResponse(200, ROOT_BRIDGE_JSON_RAW);
      }
      return makeJsonResponse(200, {
        files: [
          { filename: 'shared/types.ts' },
          { filename: 'server.mjs' },
          { filename: 'packages/userscript-hud/dist/gemini-bridge.user.js' },
        ],
      });
    };

    const res = await handleMergeRequest(
      { repo: 'acme/bridge', baseBranch: 'main', targetBranch: 'feat/dirty' },
      'gh-token',
    );
    assert.equal(res.status, 'PREFLIGHT_FAILED');
    assert.deepEqual(res.forbiddenFiles, ['server.mjs', 'packages/userscript-hud/dist/gemini-bridge.user.js']);
    assert.equal(res.changedFileCount, 3);
    assert.equal(
      requests.some((r) => r.url.includes('/pulls')),
      false,
      'forbidden files must abort after compare without PR calls',
    );

    // 1.4c: Malformed .bridge.json on base branch fails closed with PREFLIGHT_FAILED
    clearRepoBridgeConfigCache();
    const badCfgRequests = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      badCfgRequests.push({ url: u, method: init?.method || 'GET' });
      if (u.includes('/contents/.bridge.json')) {
        return makeJsonResponse(200, '{ not valid json');
      }
      return makeJsonResponse(200, { files: [{ filename: 'README.md' }] });
    };
    const badCfgRes = await handleMergeRequest(
      { repo: 'acme/broken-config', baseBranch: 'main', targetBranch: 'feat/x' },
      'gh-token',
    );
    assert.equal(badCfgRes.status, 'PREFLIGHT_FAILED');
    assert.match(badCfgRes.errorMessage, /Invalid \.bridge\.json/);
    assert.equal(
      badCfgRequests.some((r) => r.url.includes('/pulls')),
      false,
    );

    // 1.4d: Non-404 HTTP 403/500 or network error fetching .bridge.json fails closed with ERROR and zero PR writes, while 404 still merges cleanly
    for (const mode of ['http-403', 'http-500', 'network-error']) {
      clearRepoBridgeConfigCache();
      const errRequests = [];
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        errRequests.push({ url: u, method: init?.method || 'GET' });
        if (u.includes('/contents/.bridge.json')) {
          if (mode === 'network-error') {
            throw new Error('simulated network timeout');
          }
          if (mode === 'http-403') {
            return makeJsonResponse(403, { message: 'Resource not accessible by integration' });
          }
          return makeJsonResponse(500, { message: 'Internal Server Error' });
        }
        if (u.includes('/compare/')) {
          return makeJsonResponse(200, {
            files: [{ filename: 'package.json' }],
          });
        }
        throw new Error(`Unexpected request in 1.4d (${mode}): ${u}`);
      };

      const errRes = await handleMergeRequest(
        { repo: 'acme/transient-err', baseBranch: 'main', targetBranch: 'feat/pkg-change' },
        'gh-token',
      );
      assert.equal(errRes.status, 'ERROR', `mode ${mode} must fail closed with ERROR`);
      assert.match(errRes.errorMessage, /\.bridge\.json/);
      assert.equal(
        errRequests.some((r) => r.url.includes('/pulls')),
        false,
        `mode ${mode} must perform zero /pulls writes`,
      );
    }

    clearRepoBridgeConfigCache();
    globalThis.fetch = async (url) => {
      const u = String(url);
      if (u.includes('/contents/.bridge.json')) {
        return makeJsonResponse(404, { message: 'Not Found' });
      }
      if (u.includes('/compare/')) {
        return makeJsonResponse(200, {
          files: [{ filename: 'package.json' }],
        });
      }
      throw new Error(`Unexpected request in 1.4d 404 check: ${u}`);
    };
    const optOut404Res = await handleMergeRequest(
      { repo: 'acme/no-config', baseBranch: 'main', targetBranch: 'feat/pkg-change', dryRun: true },
      'gh-token',
    );
    assert.equal(optOut404Res.status, 'VALIDATED', 'HTTP 404 .bridge.json must still opt out cleanly');

    console.log(
      'PASS: .bridge.json opt-in merge guards allow unconfigured repos, block configured forbidden files, reject malformed configs, and fail closed on fetch errors',
    );
  }

  // 1.5: dryRun returns VALIDATED with changedFileCount and zero PR calls
  {
    clearRepoBridgeConfigCache();
    const requests = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      requests.push({ url: u, method: init?.method || 'GET' });
      if (u.includes('/contents/.bridge.json')) {
        return makeJsonResponse(200, ROOT_BRIDGE_JSON_RAW);
      }
      return makeJsonResponse(200, {
        files: [{ filename: 'shared/types.ts' }, { filename: 'packages/edge-worker/src/modules/merger.ts' }],
      });
    };

    const res = await handleMergeRequest(
      {
        repo: 'acme/bridge',
        baseBranch: 'main',
        targetBranch: 'feat/clean',
        dryRun: true,
      },
      'gh-token',
    );
    assert.equal(res.status, 'VALIDATED');
    assert.equal(res.changedFileCount, 2);
    assert.equal(
      requests.some((r) => r.url.includes('/pulls')),
      false,
    );
    console.log('PASS: dryRun validates clean branch diff and returns VALIDATED without PR calls');
  }

  // 1.6: Happy-path Squash & Merge (create PR -> squash merge -> delete branch)
  {
    clearRepoBridgeConfigCache();
    const requests = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method || 'GET';
      const body = init?.body ? JSON.parse(String(init.body)) : undefined;
      if (u.includes('/contents/.bridge.json')) {
        return makeJsonResponse(404, { message: 'Not Found' });
      }
      requests.push({ url: u, method, body });

      if (method === 'GET' && u.includes('/compare/')) {
        return makeJsonResponse(200, {
          files: [{ filename: 'shared/types.ts' }, { filename: 'packages/edge-worker/src/index.ts' }],
        });
      }
      if (method === 'GET' && u.includes('/pulls?state=open')) {
        return makeJsonResponse(200, []);
      }
      if (method === 'POST' && u.endsWith('/pulls')) {
        return makeJsonResponse(201, {
          number: 42,
          html_url: 'https://github.com/acme/bridge/pull/42',
        });
      }
      if (method === 'PUT' && u.endsWith('/pulls/42/merge')) {
        return makeJsonResponse(200, { sha: MERGE_SHA, merged: true });
      }
      if (method === 'DELETE' && u.endsWith('/git/refs/heads/feat/track-1')) {
        return makeJsonResponse(204, '');
      }
      throw new Error(`Unexpected request: ${method} ${u}`);
    };

    const res = await handleMergeRequest(
      {
        repo: 'acme/bridge',
        baseBranch: 'main',
        targetBranch: 'feat/track-1',
        title: 'feat: track 1',
      },
      'gh-token',
    );
    assert.equal(res.status, 'MERGED');
    assert.equal(res.mergeCommitOid, MERGE_SHA);
    assert.equal(res.pullRequestNumber, 42);
    assert.equal(res.pullRequestUrl, 'https://github.com/acme/bridge/pull/42');
    assert.equal(res.changedFileCount, 2);
    assert.equal(res.branchDeleted, true);
    assert.equal(requests.length, 5);
    assert.equal(requests[3].body.merge_method, 'squash');
    assert.equal(requests[3].body.commit_title, 'feat: track 1');
    console.log('PASS: happy-path Squash & Merge creates PR, squashes, and deletes feature branch');
  }

  // 1.7: Reuses existing open PR and gracefully ignores 422/404 on branch delete; deleteBranch: false skips delete
  {
    clearRepoBridgeConfigCache();
    const requests = [];
    globalThis.fetch = async (url, init) => {
      const u = String(url);
      const method = init?.method || 'GET';
      if (u.includes('/contents/.bridge.json')) {
        return makeJsonResponse(404, { message: 'Not Found' });
      }
      requests.push({ url: u, method });

      if (method === 'GET' && u.includes('/compare/')) {
        return makeJsonResponse(200, {
          files: [{ filename: 'shared/types.ts' }],
        });
      }
      if (method === 'GET' && u.includes('/pulls?state=open')) {
        return makeJsonResponse(200, [{ number: 77, html_url: 'https://github.com/acme/bridge/pull/77' }]);
      }
      if (method === 'PUT' && u.endsWith('/pulls/77/merge')) {
        return makeJsonResponse(200, { sha: MERGE_SHA, merged: true });
      }
      if (method === 'DELETE' && u.endsWith('/git/refs/heads/feat/existing-pr')) {
        return makeJsonResponse(422, { message: 'Reference does not exist' });
      }
      throw new Error(`Unexpected request: ${method} ${u}`);
    };

    const res = await handleMergeRequest(
      {
        repo: 'acme/bridge',
        baseBranch: 'main',
        targetBranch: 'feat/existing-pr',
      },
      'gh-token',
    );
    assert.equal(res.status, 'MERGED');
    assert.equal(res.pullRequestNumber, 77);
    assert.equal(res.branchDeleted, true);
    assert.equal(
      requests.some((r) => r.method === 'POST' && r.url.endsWith('/pulls')),
      false,
    );

    requests.length = 0;
    const keepBranch = await handleMergeRequest(
      {
        repo: 'acme/bridge',
        baseBranch: 'main',
        targetBranch: 'feat/existing-pr',
        deleteBranch: false,
      },
      'gh-token',
    );
    assert.equal(keepBranch.status, 'MERGED');
    assert.equal(keepBranch.branchDeleted, false);
    assert.equal(
      requests.some((r) => r.method === 'DELETE'),
      false,
    );
    console.log('PASS: reuses existing open PR, ignores 422 on already-deleted ref, and honors deleteBranch: false');
  }

  // 1.8: 405 and 409 genuine conflicts (mergeable: false / dirty) fail fast as GIT_CONFLICT without sleeping or deleting branch
  {
    for (const conflictStatus of [405, 409]) {
      clearRepoBridgeConfigCache();
      const requests = [];
      const sleeps = [];
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const method = init?.method || 'GET';
        if (u.includes('/contents/.bridge.json')) {
          return makeJsonResponse(404, { message: 'Not Found' });
        }
        requests.push({ url: u, method });

        if (method === 'GET' && u.includes('/compare/')) {
          return makeJsonResponse(200, {
            files: [{ filename: 'shared/types.ts' }],
          });
        }
        if (method === 'GET' && u.includes('/pulls?state=open')) {
          return makeJsonResponse(200, [{ number: 91, html_url: 'https://github.com/acme/bridge/pull/91' }]);
        }
        if (method === 'PUT' && u.endsWith('/pulls/91/merge')) {
          return makeJsonResponse(conflictStatus, {
            message: 'Pull Request is not mergeable',
          });
        }
        if (method === 'GET' && u.endsWith('/pulls/91')) {
          return makeJsonResponse(200, {
            mergeable: false,
            mergeable_state: 'dirty',
          });
        }
        throw new Error(`Unexpected request: ${method} ${u}`);
      };

      const res = await handleMergeRequest(
        {
          repo: 'acme/bridge',
          baseBranch: 'main',
          targetBranch: 'feat/conflict',
        },
        'gh-token',
        {
          retryDelaysMs: [10, 20],
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      );
      assert.equal(res.status, 'GIT_CONFLICT');
      assert.equal(res.pullRequestNumber, 91);
      assert.equal(res.pullRequestUrl, 'https://github.com/acme/bridge/pull/91');
      assert.equal(res.retryable, false);
      assert.equal(res.mergeableState, 'dirty');
      assert.match(res.errorMessage, /PR #91/);
      assert.equal(sleeps.length, 0, 'genuine conflict must fail fast without sleeping');
      assert.equal(
        requests.some((r) => r.method === 'DELETE'),
        false,
      );
    }
    console.log('PASS: 405 and 409 genuine merge conflicts fail fast as GIT_CONFLICT without deleting feature branch');
  }

  // 1.8a: PR mergeability auto-wait recovers on unknown->clean, returns MERGE_PENDING on timeout/blocked, and recovers on 409 race
  {
    // (a) unknown -> clean auto-retry succeeds seamlessly
    {
      clearRepoBridgeConfigCache();
      let mergeAttempts = 0;
      let prPolls = 0;
      const sleeps = [];
      const requests = [];
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const method = init?.method || 'GET';
        if (u.includes('/contents/.bridge.json')) {
          return makeJsonResponse(404, { message: 'Not Found' });
        }
        requests.push({ url: u, method });
        if (method === 'GET' && u.includes('/compare/')) {
          return makeJsonResponse(200, {
            files: [{ filename: 'shared/types.ts' }],
          });
        }
        if (method === 'GET' && u.includes('/pulls?state=open')) {
          return makeJsonResponse(200, [{ number: 92, html_url: 'https://github.com/acme/bridge/pull/92' }]);
        }
        if (method === 'PUT' && u.endsWith('/pulls/92/merge')) {
          mergeAttempts += 1;
          if (mergeAttempts === 1) {
            return makeJsonResponse(405, {
              message: 'Pull Request is not mergeable',
            });
          }
          return makeJsonResponse(200, { sha: MERGE_SHA, merged: true });
        }
        if (method === 'GET' && u.endsWith('/pulls/92')) {
          prPolls += 1;
          return prPolls === 1
            ? makeJsonResponse(200, {
                mergeable: null,
                mergeable_state: 'unknown',
              })
            : makeJsonResponse(200, {
                mergeable: true,
                mergeable_state: 'clean',
              });
        }
        if (method === 'DELETE' && u.includes('/git/refs/heads/feat/pending-ok')) {
          return makeJsonResponse(204, null);
        }
        throw new Error(`Unexpected request in 1.8a(a): ${method} ${u}`);
      };

      const res = await handleMergeRequest(
        {
          repo: 'acme/bridge',
          baseBranch: 'main',
          targetBranch: 'feat/pending-ok',
        },
        'gh-token',
        {
          retryDelaysMs: [15, 25],
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      );
      assert.equal(res.status, 'MERGED');
      assert.equal(res.mergeCommitOid, MERGE_SHA);
      assert.equal(res.waitAttempts, 1);
      assert.deepEqual(sleeps, [15]);
      assert.equal(mergeAttempts, 2);
      assert.equal(res.branchDeleted, true);
    }

    // (b) still unknown after bounded retry budget -> MERGE_PENDING without deleting branch
    {
      clearRepoBridgeConfigCache();
      const sleeps = [];
      const requests = [];
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const method = init?.method || 'GET';
        if (u.includes('/contents/.bridge.json')) {
          return makeJsonResponse(404, { message: 'Not Found' });
        }
        requests.push({ url: u, method });
        if (method === 'GET' && u.includes('/compare/')) {
          return makeJsonResponse(200, {
            files: [{ filename: 'shared/types.ts' }],
          });
        }
        if (method === 'GET' && u.includes('/pulls?state=open')) {
          return makeJsonResponse(200, [{ number: 93, html_url: 'https://github.com/acme/bridge/pull/93' }]);
        }
        if (method === 'PUT' && u.endsWith('/pulls/93/merge')) {
          return makeJsonResponse(405, {
            message: 'Pull Request is not mergeable',
          });
        }
        if (method === 'GET' && u.endsWith('/pulls/93')) {
          return makeJsonResponse(200, {
            mergeable: null,
            mergeable_state: 'unknown',
          });
        }
        throw new Error(`Unexpected request in 1.8a(b): ${method} ${u}`);
      };

      const res = await handleMergeRequest(
        {
          repo: 'acme/bridge',
          baseBranch: 'main',
          targetBranch: 'feat/still-computing',
        },
        'gh-token',
        {
          retryDelaysMs: [10, 20],
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      );
      assert.equal(res.status, 'MERGE_PENDING');
      assert.equal(res.retryable, true);
      assert.equal(res.mergeableState, 'unknown');
      assert.equal(res.waitAttempts, 2);
      assert.equal(res.pullRequestNumber, 93);
      assert.equal(res.pullRequestUrl, 'https://github.com/acme/bridge/pull/93');
      assert.match(res.errorMessage, /still processing PR #93/i);
      assert.deepEqual(sleeps, [10, 20]);
      assert.equal(
        requests.some((r) => r.method === 'DELETE'),
        false,
      );
    }

    // (c) mergeable_state === 'blocked' returns MERGE_PENDING immediately with 0 sleeps
    {
      clearRepoBridgeConfigCache();
      const sleeps = [];
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const method = init?.method || 'GET';
        if (u.includes('/contents/.bridge.json')) {
          return makeJsonResponse(404, { message: 'Not Found' });
        }
        if (method === 'GET' && u.includes('/compare/')) {
          return makeJsonResponse(200, {
            files: [{ filename: 'shared/types.ts' }],
          });
        }
        if (method === 'GET' && u.includes('/pulls?state=open')) {
          return makeJsonResponse(200, [{ number: 94, html_url: 'https://github.com/acme/bridge/pull/94' }]);
        }
        if (method === 'PUT' && u.endsWith('/pulls/94/merge')) {
          return makeJsonResponse(405, {
            message: 'Required status check "build" is pending',
          });
        }
        if (method === 'GET' && u.endsWith('/pulls/94')) {
          return makeJsonResponse(200, {
            mergeable: true,
            mergeable_state: 'blocked',
          });
        }
        throw new Error(`Unexpected request in 1.8a(c): ${method} ${u}`);
      };

      const res = await handleMergeRequest(
        {
          repo: 'acme/bridge',
          baseBranch: 'main',
          targetBranch: 'feat/checks-pending',
        },
        'gh-token',
        {
          retryDelaysMs: [10, 20],
          sleep: async (ms) => {
            sleeps.push(ms);
          },
        },
      );
      assert.equal(res.status, 'MERGE_PENDING');
      assert.equal(res.mergeableState, 'blocked');
      assert.equal(res.retryable, true);
      assert.equal(sleeps.length, 0, 'blocked PR must surface MERGE_PENDING without spinning');
      assert.match(res.errorMessage, /required GitHub checks|branch protection/i);
    }

    // (d) 409 "Head branch was modified" recovers when PR is already clean
    {
      clearRepoBridgeConfigCache();
      let mergeAttempts = 0;
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const method = init?.method || 'GET';
        if (u.includes('/contents/.bridge.json')) {
          return makeJsonResponse(404, { message: 'Not Found' });
        }
        if (method === 'GET' && u.includes('/compare/')) {
          return makeJsonResponse(200, {
            files: [{ filename: 'shared/types.ts' }],
          });
        }
        if (method === 'GET' && u.includes('/pulls?state=open')) {
          return makeJsonResponse(200, [{ number: 95, html_url: 'https://github.com/acme/bridge/pull/95' }]);
        }
        if (method === 'PUT' && u.endsWith('/pulls/95/merge')) {
          mergeAttempts += 1;
          return mergeAttempts === 1
            ? makeJsonResponse(409, {
                message: 'Head branch was modified. Review and try the merge again.',
              })
            : makeJsonResponse(200, { sha: MERGE_SHA, merged: true });
        }
        if (method === 'GET' && u.endsWith('/pulls/95')) {
          return makeJsonResponse(200, {
            mergeable: true,
            mergeable_state: 'clean',
          });
        }
        if (method === 'DELETE') {
          return makeJsonResponse(204, null);
        }
        throw new Error(`Unexpected request in 1.8a(d): ${method} ${u}`);
      };

      const res = await handleMergeRequest(
        {
          repo: 'acme/bridge',
          baseBranch: 'main',
          targetBranch: 'feat/race-409',
        },
        'gh-token',
        { retryDelaysMs: [10], sleep: async () => {} },
      );
      assert.equal(res.status, 'MERGED');
      assert.equal(mergeAttempts, 2);
    }
    console.log(
      'PASS: mergerPrReady auto-waits on unknown->clean, reports MERGE_PENDING on timeout/blocked, and recovers from 409 race',
    );
  }

  // 1.8b: Direct-squash fallback fast-forward 403 rate-limit / workflow-scope must not report branch protection
  {
    const setupDirectSquashPatch403 = (patchBody) => {
      clearRepoBridgeConfigCache();
      globalThis.fetch = async (url, init) => {
        const u = String(url);
        const m = (init?.method || 'GET').toUpperCase();
        if (u.includes('/contents/.bridge.json')) {
          return makeJsonResponse(404, { message: 'Not Found' });
        }
        if (u.includes('/compare/')) {
          return makeJsonResponse(200, {
            status: 'ahead',
            behind_by: 0,
            ahead_by: 1,
            base_commit: { sha: INITIAL_SHA },
            commits: [{ sha: MERGE_SHA, commit: { tree: { sha: INITIAL_SHA } } }],
            files: [{ filename: 'shared/types.ts' }],
          });
        }
        if (m === 'GET' && u.includes('/pulls?')) {
          return makeJsonResponse(403, {
            message: 'Resource not accessible by personal access token',
          });
        }
        if (m === 'GET' && u.includes('/git/ref/heads/main')) {
          return makeJsonResponse(200, { object: { sha: INITIAL_SHA } });
        }
        if (m === 'POST' && u.endsWith('/git/commits')) {
          return makeJsonResponse(201, { sha: MERGE_SHA });
        }
        if (m === 'PATCH' && u.includes('/git/refs/heads/main')) {
          return makeJsonResponse(403, patchBody);
        }
        throw new Error(`Unexpected direct squash 403 test fetch ${m} ${u}`);
      };
    };

    setupDirectSquashPatch403({ message: 'API rate limit exceeded for user' });
    const rateRes = await handleMergeRequest(
      {
        repo: 'acme/bridge',
        baseBranch: 'main',
        targetBranch: 'feat/rate-limit',
      },
      'gh-token',
    );
    assert.equal(rateRes.status, 'ERROR');
    assert.match(rateRes.errorMessage, /rate limit/i);
    assert.doesNotMatch(rateRes.errorMessage, /branch protection/i);

    setupDirectSquashPatch403({
      message:
        'refusing to allow a Personal Access Token to create or update workflow `.github/workflows/release-and-deploy.yml` without `workflow` scope',
    });
    const workflowRes = await handleMergeRequest(
      {
        repo: 'acme/bridge',
        baseBranch: 'main',
        targetBranch: 'feat/workflow-scope',
      },
      'gh-token',
    );
    assert.equal(workflowRes.status, 'ERROR');
    assert.match(workflowRes.errorMessage, /least-privilege GITHUB_PAT/i);
    assert.doesNotMatch(workflowRes.errorMessage, /Workflows: Read and write/i);
    assert.doesNotMatch(workflowRes.errorMessage, /branch protection/i);

    setupDirectSquashPatch403({
      message: 'Resource not accessible by integration',
    });
    const integrationRes = await handleMergeRequest(
      {
        repo: 'acme/bridge',
        baseBranch: 'main',
        targetBranch: 'feat/integration-403',
      },
      'gh-token',
    );
    assert.equal(integrationRes.status, 'ERROR');
    assert.doesNotMatch(integrationRes.errorMessage, /branch protection/i);

    setupDirectSquashPatch403({
      message: 'Protected branch update failed for refs/heads/main',
    });
    const protectedRes = await handleMergeRequest(
      {
        repo: 'acme/bridge',
        baseBranch: 'main',
        targetBranch: 'feat/protected',
      },
      'gh-token',
    );
    assert.equal(protectedRes.status, 'ERROR');
    assert.match(protectedRes.errorMessage, /branch protection/i);
    console.log('PASS: direct-squash fallback 403 separates rate-limit & workflow-scope from branch protection');
  }

  // 1.9: POST /api/merge route enforces verifyAuth and maps HTTP status codes
  {
    const env = {
      WORKER_SECRET: 'top-secret',
      BRIDGE_SECRET: '',
      GITHUB_PAT: 'gh-pat',
      GITHUB_TOKEN: '',
    };
    const unauthReq = new Request('https://worker.test/api/merge', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        repo: 'acme/bridge',
        baseBranch: 'main',
        targetBranch: 'feat/a',
      }),
    });
    const unauthRes = await workerEntry.fetch(unauthReq, env);
    assert.equal(unauthRes.status, 401, 'POST /api/merge must require auth');

    globalThis.fetch = async (url) => {
      if (String(url).includes('/contents/.bridge.json')) {
        return makeJsonResponse(404, { message: 'Not Found' });
      }
      return makeJsonResponse(200, { files: [{ filename: 'shared/types.ts' }] });
    };
    const dryReq = new Request('https://worker.test/api/merge', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: 'Bearer top-secret',
      },
      body: JSON.stringify({
        repo: 'acme/bridge',
        baseBranch: 'main',
        targetBranch: 'feat/a',
        dryRun: true,
      }),
    });
    const dryRes = await workerEntry.fetch(dryReq, env);
    assert.equal(dryRes.status, 200);
    const dryBody = await dryRes.json();
    assert.equal(dryBody.status, 'VALIDATED');

    const badReq = new Request('https://worker.test/api/merge', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-bridge-secret': 'top-secret',
      },
      body: JSON.stringify({
        repo: 'acme/bridge',
        baseBranch: 'main',
        targetBranch: 'main',
      }),
    });
    const badRes = await workerEntry.fetch(badReq, env);
    assert.equal(badRes.status, 400);
    const badBody = await badRes.json();
    assert.equal(badBody.status, 'ERROR');
    console.log('PASS: POST /api/merge is gated by verifyAuth and routes cleanly');
  }

  // ============================================================================
  // PART 2: Shadow-DOM HUD Merge Client & Inline Merge Button State Transitions
  // ============================================================================
  class FakeElement {
    constructor(tag = 'div') {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.childNodes = this.children;
      this.parentNode = null;
      this.style = {};
      this.className = '';
      this._text = '';
      this.id = '';
      this.title = '';
      this.type = '';
      this.value = '';
      this.checked = false;
      this.disabled = false;
      this.attributes = new Map();
      this.listeners = new Map();
      this.shadowRoot = null;
      this.onclick = null;
      this.onchange = null;
      this._classes = new Set();
      this.classList = {
        add: (...names) => {
          for (const n of names) {
            if (n) this._classes.add(n);
          }
          this.className = Array.from(this._classes).join(' ');
        },
        remove: (...names) => {
          for (const n of names) this._classes.delete(n);
          this.className = Array.from(this._classes).join(' ');
        },
        contains: (name) => this._classes.has(name),
        toggle: (name, force) => {
          const next = force !== undefined ? Boolean(force) : !this._classes.has(name);
          if (next) this._classes.add(name);
          else this._classes.delete(name);
          this.className = Array.from(this._classes).join(' ');
          return next;
        },
      };
    }
    get className() {
      return Array.from(this._classes).join(' ');
    }
    set className(val) {
      this._classes = new Set(
        String(val || '')
          .split(/\s+/)
          .filter(Boolean),
      );
    }
    get textContent() {
      return this._text;
    }
    set textContent(v) {
      this._text = String(v);
      if (v === '') this.children = [];
    }
    appendChild(c) {
      if (typeof c === 'string') {
        const txt = new FakeElement('#text');
        txt.textContent = c;
        this.children.push(txt);
        txt.parentNode = this;
        return txt;
      }
      this.children.push(c);
      c.parentNode = this;
      return c;
    }
    append(...nodes) {
      for (const n of nodes) this.appendChild(n);
    }
    remove() {
      if (this.parentNode && Array.isArray(this.parentNode.children)) {
        this.parentNode.children = this.parentNode.children.filter((c) => c !== this);
      }
      this.parentNode = null;
    }
    getBoundingClientRect() {
      return { left: 0, top: 0, right: 320, bottom: 200, width: 320, height: 200 };
    }
    focus() {}
    blur() {}
    querySelector() {
      return null;
    }
    querySelectorAll() {
      return [];
    }
    setAttribute(k, v) {
      this.attributes.set(k, String(v));
    }
    getAttribute(k) {
      return this.attributes.get(k) ?? null;
    }
    removeAttribute(k) {
      this.attributes.delete(k);
    }
    addEventListener(t, f) {
      const a = this.listeners.get(t) || [];
      a.push(f);
      this.listeners.set(t, a);
    }
    removeEventListener(t, f) {
      const a = this.listeners.get(t) || [];
      this.listeners.set(
        t,
        a.filter((fn) => fn !== f),
      );
    }
    dispatchEvent(e) {
      for (const f of this.listeners.get(e.type) || []) f(e);
    }
    contains(n) {
      let c = n;
      while (c) {
        if (c === this) return true;
        c = c.parentNode;
      }
      return false;
    }
    attachShadow() {
      this.shadowRoot = new FakeElement('shadow-root');
      this.shadowRoot.parentNode = this;
      return this.shadowRoot;
    }
  }

  const docListeners = new Map();
  globalThis.document = {
    body: new FakeElement('body'),
    documentElement: new FakeElement('html'),
    createElement(tag) {
      return new FakeElement(tag);
    },
    getElementById() {
      return null;
    },
    addEventListener(t, f) {
      const a = docListeners.get(t) || [];
      a.push(f);
      docListeners.set(t, a);
    },
    removeEventListener(t, f) {
      const a = docListeners.get(t) || [];
      docListeners.set(
        t,
        a.filter((fn) => fn !== f),
      );
    },
    dispatchEvent(e) {
      for (const f of docListeners.get(e.type) || []) f(e);
    },
    querySelector() {
      return null;
    },
    querySelectorAll() {
      return [];
    },
  };
  globalThis.window = {
    innerWidth: 1280,
    innerHeight: 800,
    location: { href: 'https://gemini.google.com/app', hostname: 'gemini.google.com' },
    addEventListener() {},
    removeEventListener() {},
    setTimeout: globalThis.setTimeout,
    clearTimeout: globalThis.clearTimeout,
    setInterval: globalThis.setInterval,
    clearInterval: globalThis.clearInterval,
  };
  globalThis.MutationObserver = class {
    observe() {}
    disconnect() {}
  };
  const gmStore = new Map();
  globalThis.GM_getValue = (key, def) => (gmStore.has(key) ? gmStore.get(key) : def);
  globalThis.GM_setValue = (key, val) => gmStore.set(key, val);

  const workerClientUrl = await bundleModule('packages/userscript-hud/src/services/workerClient.ts');
  const { requestBranchMerge } = await import(workerClientUrl);

  const hudTreeUrl = await bundleModule('packages/userscript-hud/src/ui/hudDomTree.ts');
  const { buildHudDomTree } = await import(hudTreeUrl);

  const hudRenderUrl = await bundleModule('packages/userscript-hud/src/ui/hudRender.ts');
  const { renderHudState } = await import(hudRenderUrl);

  const hudMixActionUrl = await bundleModule('packages/userscript-hud/src/ui/hudMixAction.ts');
  const { bindMixAction, isAdoptTargetButtonEnabled, isMergeButtonEnabled } = await import(hudMixActionUrl);

  const shadowHudUrl = await bundleModule('packages/userscript-hud/src/ui/shadowHud.ts');
  const { mountShadowHud } = await import(shadowHudUrl);

  // 2.1: requestBranchMerge sends POST /api/merge with formatted repo slug
  {
    let capturedUrl = '';
    let capturedBody = null;
    globalThis.fetch = async (url, init) => {
      capturedUrl = String(url);
      capturedBody = JSON.parse(String(init.body));
      return makeJsonResponse(200, {
        status: 'VALIDATED',
        changedFileCount: 1,
      });
    };

    const res = await requestBranchMerge(
      {
        workerUrl: 'https://worker.test',
        workerSecret: 'secret',
        owner: 'acme',
        repo: 'bridge',
        branch: 'main',
        targetBranch: 'feat/x',
      },
      { dryRun: true },
    );
    assert.equal(res.status, 'VALIDATED');
    assert.equal(capturedUrl, 'https://worker.test/api/merge');
    assert.deepEqual(capturedBody, {
      repo: 'acme/bridge',
      baseBranch: 'main',
      targetBranch: 'feat/x',
      dryRun: true,
    });
    console.log('PASS: workerClient.requestBranchMerge posts formatted payload to /api/merge');
  }

  // 2.2: Inline Merge button disable/enable state transitions (empty, equal, MIXING, PATCHING, live input)
  {
    assert.equal(isMergeButtonEnabled({ branch: 'main', targetBranch: '' }, 'IDLE'), false);
    assert.equal(isMergeButtonEnabled({ branch: 'main', targetBranch: 'main' }, 'IDLE'), false);
    assert.equal(isMergeButtonEnabled({ branch: 'main', targetBranch: 'refs/heads/main' }, 'IDLE'), false);
    assert.equal(isMergeButtonEnabled({ branch: 'main', targetBranch: 'feat/track-1' }, 'MIXING'), false);
    assert.equal(isMergeButtonEnabled({ branch: 'main', targetBranch: 'feat/track-1' }, 'PATCHING'), false);
    assert.equal(isMergeButtonEnabled({ branch: 'main', targetBranch: 'feat/track-1' }, 'IDLE'), true);

    const config = {
      workerUrl: 'https://worker.test',
      workerSecret: 'secret',
      owner: 'acme',
      repo: 'acme/bridge',
      branch: 'main',
      targetBranch: '',
      includePaths: [],
      includeFiles: [],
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
    const state = {
      headOid: INITIAL_SHA,
      targetHeadOid: '2222222222222222222222222222222222222222',
      targetHeadBranch: 'feat/track-1',
      lastMixStats: null,
      status: 'IDLE',
      statusMessage: 'Ready',
      retryCount: 0,
      lastErrors: [],
      lastFileContexts: [],
      harvestedPatches: [],
      continuationQueue: [],
    };

    const dom = buildHudDomTree(config, state);
    assert.ok(dom.mergeBranchBtn, 'inline mergeBranchBtn must exist in HUD DOM');
    assert.ok(dom.mergeBumpSelect, 'inline mergeBumpSelect dropdown must exist in HUD DOM');
    assert.ok(dom.targetBranchAdoptBtn, 'neutral ← targetBranchAdoptBtn must exist in HUD DOM');
    assert.ok(dom.mergeConfirmBar, 'inline mergeConfirmBar must exist in HUD DOM');
    assert.equal(dom.mergeBranchBtn.textContent, '🔀', 'merge button must be compact icon-only');
    assert.equal(dom.targetBranchAdoptBtn.textContent, '←', 'adopt button must show ←');
    assert.equal(dom.mergeBranchBtn.disabled, true, 'disabled initially when targetBranch is empty');
    assert.equal(dom.targetBranchAdoptBtn.disabled, true, 'adopt button disabled initially when targetBranch is empty');
    assert.equal(dom.mergeBumpSelect.disabled, true, 'bump selector disabled initially when targetBranch is empty');
    assert.equal(dom.mergeBumpSelect.value, 'auto', 'bump selector defaults to auto');
    assert.equal(dom.mergeConfirmBar.style.display, 'none', 'inline confirm bar hidden initially');
    assert.equal(isAdoptTargetButtonEnabled({ branch: 'main', targetBranch: '' }, 'IDLE'), false);
    assert.equal(isAdoptTargetButtonEnabled({ branch: 'main', targetBranch: 'main' }, 'IDLE'), false);
    assert.equal(isAdoptTargetButtonEnabled({ branch: 'main', targetBranch: 'feat/track-1' }, 'IDLE'), true);
    assert.equal(isAdoptTargetButtonEnabled({ branch: 'main', targetBranch: 'feat/track-1' }, 'PATCHING'), false);

    let stopCiPollingCount = 0;
    const updateState = (partial) => {
      Object.assign(state, partial);
      renderHudState({
        dom,
        state,
        config,
        updateState,
        onApplyPatch: () => {},
      });
    };
    bindMixAction({
      dom,
      config,
      state,
      updateState,
      onStopCiPolling: () => {
        stopCiPollingCount += 1;
      },
    });

    // Live input enables buttons & bump selector and populates dynamic rollover tooltip with delete warning
    dom.targetBranchInput.value = 'feat/track-1';
    dom.targetBranchInput.dispatchEvent({ type: 'input' });
    assert.equal(dom.mergeBranchBtn.disabled, false, 'enabled once targetBranch differs from branch');
    assert.equal(
      dom.targetBranchAdoptBtn.disabled,
      false,
      'adopt button enabled once targetBranch differs from branch',
    );
    assert.equal(dom.mergeBumpSelect.disabled, false, 'bump selector enabled with merge button');
    assert.match(
      dom.mergeBranchBtn.title,
      /feat\/track-1.*main.*deletes Target Branch/i,
      'merge tooltip must show target -> base and branch deletion warning',
    );

    // Typing same branch disables buttons & bump selector with clear same-branch hint
    dom.targetBranchInput.value = 'main';
    dom.targetBranchInput.dispatchEvent({ type: 'input' });
    assert.equal(dom.mergeBranchBtn.disabled, true, 'disabled when targetBranch equals branch');
    assert.equal(dom.targetBranchAdoptBtn.disabled, true, 'adopt button disabled when targetBranch equals branch');
    assert.equal(dom.mergeBumpSelect.disabled, true, 'bump selector disabled when targetBranch equals branch');
    assert.match(dom.mergeBranchBtn.title, /matches Branch/i, 'disabled merge tooltip explains identical branches');

    // Busy states (MIXING / PATCHING) lock the buttons & selector even when targetBranch is set
    config.targetBranch = 'feat/track-1';
    dom.targetBranchInput.value = 'feat/track-1';
    updateState({ status: 'MIXING' });
    assert.equal(dom.mergeBranchBtn.disabled, true, 'disabled while MIXING');
    assert.equal(dom.targetBranchAdoptBtn.disabled, true, 'adopt disabled while MIXING');
    assert.equal(dom.mergeBumpSelect.disabled, true, 'bump selector disabled while MIXING');
    updateState({ status: 'PATCHING' });
    assert.equal(dom.mergeBranchBtn.disabled, true, 'disabled while PATCHING');
    assert.equal(dom.targetBranchAdoptBtn.disabled, true, 'adopt disabled while PATCHING');
    assert.equal(dom.mergeBumpSelect.disabled, true, 'bump selector disabled while PATCHING');
    updateState({ status: 'IDLE' });
    assert.equal(dom.mergeBranchBtn.disabled, false, 're-enabled when IDLE');
    assert.equal(dom.targetBranchAdoptBtn.disabled, false, 'adopt re-enabled when IDLE');
    assert.equal(dom.mergeBumpSelect.disabled, false, 'bump selector re-enabled when IDLE');

    // 2.2b: Inline Shadow-DOM Confirm Bar — open, dynamic warning toggle, Cancel, Escape, and auto-dismiss
    let fetchFiredBeforeConfirm = false;
    globalThis.fetch = async () => {
      fetchFiredBeforeConfirm = true;
      throw new Error('fetch must not fire before clicking Confirm Merge');
    };
    await dom.mergeBranchBtn.onclick();
    assert.equal(fetchFiredBeforeConfirm, false, 'clicking 🔀 opens inline confirm bar without calling /api/merge');
    assert.equal(dom.mergeConfirmBar.style.display, 'flex', 'inline confirm bar opens on 🔀 click');
    assert.match(dom.mergeConfirmSummary.textContent, /feat\/track-1.*→.*main.*Bump: Auto/);
    assert.equal(dom.mergeDeleteBranchCheck.checked, true, 'deleteBranch defaults to true');
    assert.match(dom.mergeConfirmWarning.textContent, /will be deleted on GitHub/i);

    // Unchecking deleteBranch updates warning text dynamically to safe keep-branch notice
    dom.mergeDeleteBranchCheck.checked = false;
    dom.mergeDeleteBranchCheck.onchange();
    assert.match(dom.mergeConfirmWarning.textContent, /will be kept on GitHub/i);
    assert.ok(dom.mergeConfirmWarning.className.includes('safe'), 'warning banner switches to calm .safe style');

    // Changing bump updates summary live while open
    dom.mergeBumpSelect.value = 'minor';
    dom.mergeBumpSelect.dispatchEvent({ type: 'change' });
    assert.match(dom.mergeConfirmSummary.textContent, /Bump: Minor/);

    // Escape closes confirm bar
    globalThis.document.dispatchEvent({ type: 'keydown', key: 'Escape', stopPropagation() {} });
    assert.equal(dom.mergeConfirmBar.style.display, 'none', 'Escape closes inline confirm bar');

    // Auto-dismiss on Repo / Branch / Target changes
    for (const inputEl of [dom.repoInput, dom.ownerInput, dom.branchInput, dom.targetBranchInput]) {
      await dom.mergeBranchBtn.onclick();
      assert.equal(dom.mergeConfirmBar.style.display, 'flex');
      assert.equal(dom.mergeDeleteBranchCheck.checked, true, 're-opening confirm bar resets deleteBranch to true');
      inputEl.dispatchEvent({ type: 'input' });
      assert.equal(dom.mergeConfirmBar.style.display, 'none', 'confirm bar auto-dismisses on repo/branch/target input');
    }
    dom.mergeBumpSelect.value = 'auto';

    // Helper: click 🔀 to open confirm bar, optionally toggle deleteBranch, then click Confirm Merge
    const confirmAndRunMerge = async ({ deleteBranch = true } = {}) => {
      await dom.mergeBranchBtn.onclick();
      assert.equal(dom.mergeConfirmBar.style.display, 'flex');
      if (dom.mergeDeleteBranchCheck.checked !== deleteBranch) {
        dom.mergeDeleteBranchCheck.checked = deleteBranch;
        dom.mergeDeleteBranchCheck.onchange();
      }
      await dom.mergeConfirmExecBtn.onclick();
    };

    // 2.3: Confirm -> PREFLIGHT_FAILED shows blocked forbiddenFiles and preserves targetBranch
    let lockedDuringCall = false;
    globalThis.fetch = async () => {
      lockedDuringCall =
        state.status === 'PATCHING' && dom.mergeBranchBtn.disabled === true && dom.mergeBumpSelect.disabled === true;
      return makeJsonResponse(200, {
        status: 'PREFLIGHT_FAILED',
        forbiddenFiles: ['server.mjs', 'package.json'],
        changedFileCount: 3,
      });
    };
    await confirmAndRunMerge();
    assert.equal(lockedDuringCall, true, 'controls must lock while /api/merge is in flight');
    assert.equal(state.status, 'PREFLIGHT_FAILED');
    assert.match(state.statusMessage, /server\.mjs/);
    assert.match(state.statusMessage, /package\.json/);
    assert.equal(config.targetBranch, 'feat/track-1', 'PREFLIGHT_FAILED must not clear targetBranch');
    assert.equal(dom.mergeBranchBtn.disabled, false, 'button unlocks after PREFLIGHT_FAILED');

    // 2.3b: Confirm -> MERGE_PENDING shows amber warning, preserves targetBranch & bump selection, and unlocks for retry
    dom.mergeBumpSelect.value = 'minor';
    globalThis.fetch = async () =>
      makeJsonResponse(200, {
        status: 'MERGE_PENDING',
        pullRequestNumber: 42,
        pullRequestUrl: 'https://github.com/acme/bridge/pull/42',
        mergeableState: 'unknown',
        retryable: true,
        errorMessage:
          'GitHub is still processing PR #42 (computing mergeability). Wait a few seconds and click Merge again.',
      });
    await confirmAndRunMerge();
    assert.equal(state.status, 'MERGE_PENDING');
    assert.equal(dom.statusBox.className, 'hud-status-box warn');
    assert.match(state.statusMessage, /^⏳ /);
    assert.match(state.statusMessage, /https:\/\/github\.com\/acme\/bridge\/pull\/42/);
    assert.equal(config.targetBranch, 'feat/track-1', 'MERGE_PENDING must preserve targetBranch for one-click retry');
    assert.equal(dom.mergeBumpSelect.value, 'minor', 'MERGE_PENDING must preserve selected bump');
    assert.equal(dom.mergeBranchBtn.disabled, false, 'merge button unlocks after MERGE_PENDING');
    assert.equal(dom.mergeBumpSelect.disabled, false, 'bump selector unlocks after MERGE_PENDING');

    // 2.4: Confirm (deleteBranch: true) -> MERGED forwards bump + deleteBranch: true, updates headOid, clears targetBranch, honest deleted notice
    gmStore.set('target_branch', 'feat/track-1');
    gmStore.set('target_head_oid', '2222222222222222222222222222222222222222');
    gmStore.set('target_head_branch', 'feat/track-1');
    dom.mergeBumpSelect.value = 'minor';
    let mergedRequestPayload = null;
    globalThis.fetch = async (_url, init) => {
      mergedRequestPayload = JSON.parse(String(init.body));
      return makeJsonResponse(200, {
        status: 'MERGED',
        mergeCommitOid: MERGE_SHA,
        pullRequestNumber: 42,
        pullRequestUrl: 'https://github.com/acme/bridge/pull/42',
        changedFileCount: 2,
        branchDeleted: true,
      });
    };

    await confirmAndRunMerge({ deleteBranch: true });
    assert.equal(mergedRequestPayload?.bump, 'minor', 'HUD forwards selected merge bump to /api/merge');
    assert.equal(mergedRequestPayload?.deleteBranch, true, 'HUD forwards deleteBranch: true to /api/merge');
    assert.equal(state.status, 'COMMITTED');
    assert.equal(state.headOid, MERGE_SHA, 'headOid updated to mergeCommitOid');
    assert.equal(gmStore.get('head_oid'), MERGE_SHA, 'head_oid persisted');
    assert.equal(config.targetBranch, '', 'config.targetBranch cleared');
    assert.equal(dom.targetBranchInput.value, '', 'targetBranchInput cleared');
    assert.equal(dom.mergeBumpSelect.value, 'auto', 'bump selector resets to auto after MERGED');
    assert.equal(dom.mergeBumpSelect.disabled, true, 'bump selector disables after targetBranch is cleared');
    assert.equal(gmStore.get('target_branch'), '', 'target_branch cleared in storage');
    assert.equal(state.targetHeadOid, '', 'targetHeadOid cleared');
    assert.equal(state.targetHeadBranch, '', 'targetHeadBranch cleared');
    assert.equal(gmStore.get('target_head_oid'), '', 'target_head_oid cleared in storage');
    assert.equal(dom.mergeBranchBtn.disabled, true, 'merge button disabled after targetBranch is cleared');
    assert.match(
      state.statusMessage,
      /Squash-merged PR #42 into main \(@9988776\) — Target Branch "feat\/track-1" deleted on GitHub/,
    );

    // 2.4b: Confirm (deleteBranch: false) -> MERGED forwards deleteBranch: false and honestly reports kept on GitHub
    config.targetBranch = 'feat/keep-me';
    dom.targetBranchInput.value = 'feat/keep-me';
    dom.targetBranchInput.dispatchEvent({ type: 'input' });
    let keepPayload = null;
    globalThis.fetch = async (_url, init) => {
      keepPayload = JSON.parse(String(init.body));
      return makeJsonResponse(200, {
        status: 'MERGED',
        mergeCommitOid: MERGE_SHA,
        pullRequestNumber: 43,
        pullRequestUrl: 'https://github.com/acme/bridge/pull/43',
        changedFileCount: 1,
        branchDeleted: false,
      });
    };
    await confirmAndRunMerge({ deleteBranch: false });
    assert.equal(keepPayload?.deleteBranch, false, 'HUD forwards deleteBranch: false when unchecked');
    assert.equal(state.status, 'COMMITTED');
    assert.match(
      state.statusMessage,
      /Target Branch "feat\/keep-me" kept on GitHub/,
      'status message must honestly state target branch was kept on GitHub',
    );

    // 2.4c: Confirm (deleteBranch: true) but backend returns branchDeleted: false -> honest failure-to-delete notice
    config.targetBranch = 'feat/protected-delete';
    dom.targetBranchInput.value = 'feat/protected-delete';
    dom.targetBranchInput.dispatchEvent({ type: 'input' });
    globalThis.fetch = async () =>
      makeJsonResponse(200, {
        status: 'MERGED',
        mergeMethod: 'direct_squash',
        mergeCommitOid: MERGE_SHA,
        changedFileCount: 1,
        branchDeleted: false,
      });
    await confirmAndRunMerge({ deleteBranch: true });
    assert.match(
      state.statusMessage,
      /could not be deleted \(kept on GitHub\)/,
      'status message must honestly report when branch deletion did not succeed',
    );

    // 2.5: Neutral ← Adopt Target Branch — preserves matching targetHeadOid, stops CI polling, closes confirm bar, disables 🔀
    const TARGET_OID_A = 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa';
    config.branch = 'main';
    dom.branchInput.value = 'main';
    config.targetBranch = 'feat/adopt-preserved';
    dom.targetBranchInput.value = 'feat/adopt-preserved';
    state.headOid = INITIAL_SHA;
    state.targetHeadOid = TARGET_OID_A;
    state.targetHeadBranch = 'feat/adopt-preserved';
    dom.targetBranchInput.dispatchEvent({ type: 'input' });
    await dom.mergeBranchBtn.onclick();
    assert.equal(dom.mergeConfirmBar.style.display, 'flex', 'confirm bar open prior to ← click');

    const prevCiStops = stopCiPollingCount;
    dom.targetBranchAdoptBtn.onclick();
    assert.equal(config.branch, 'feat/adopt-preserved', '← adopts targetBranch into config.branch');
    assert.equal(dom.branchInput.value, 'feat/adopt-preserved', '← updates branchInput.value');
    assert.equal(gmStore.get('branch'), 'feat/adopt-preserved', '← persists adopted branch');
    assert.equal(state.headOid, TARGET_OID_A, '← promotes matching targetHeadOid to headOid');
    assert.equal(gmStore.get('head_oid'), TARGET_OID_A, '← persists promoted head_oid');
    assert.equal(gmStore.get('head_oid_scope'), 'acme/bridge#feat/adopt-preserved', '← updates head_oid_scope');
    assert.equal(state.targetHeadOid, '', '← clears targetHeadOid');
    assert.equal(state.targetHeadBranch, '', '← clears targetHeadBranch');
    assert.equal(gmStore.get('target_head_oid'), '', '← clears target_head_oid in storage');
    assert.equal(stopCiPollingCount, prevCiStops + 1, '← stops CI polling');
    assert.equal(dom.mergeConfirmBar.style.display, 'none', '← dismisses open inline confirm bar');
    assert.equal(dom.mergeBranchBtn.disabled, true, '← disables 🔀 because baseBranch === targetBranch');
    assert.equal(dom.targetBranchAdoptBtn.disabled, true, '← disables itself once branches match');
    assert.match(dom.mergeBranchBtn.title, /matches Branch/i);
    assert.match(dom.trigger.title, /@ feat\/adopt-preserved/);
    assert.match(state.statusMessage, /Adopted Target Branch "feat\/adopt-preserved".*preserved.*Merge disabled/i);

    // 2.5b: ← Adopt Target Branch without matching targetHeadOid cleanly resets Source OID
    config.branch = 'main';
    dom.branchInput.value = 'main';
    config.targetBranch = 'feat/adopt-fresh';
    dom.targetBranchInput.value = 'feat/adopt-fresh';
    state.headOid = INITIAL_SHA;
    state.targetHeadOid = TARGET_OID_A;
    state.targetHeadBranch = 'feat/different-branch';
    dom.targetBranchInput.dispatchEvent({ type: 'input' });
    dom.targetBranchAdoptBtn.onclick();
    assert.equal(config.branch, 'feat/adopt-fresh');
    assert.equal(state.headOid, '', '← resets headOid cleanly when targetHeadOid belongs to another branch');
    assert.equal(gmStore.get('head_oid'), '', '← clears head_oid in storage on OID reset');
    assert.equal(gmStore.get('head_oid_scope'), '', '← clears head_oid_scope on OID reset');
    assert.equal(state.targetHeadOid, '');
    assert.equal(dom.mergeBranchBtn.disabled, true);
    assert.match(state.statusMessage, /Snapshot OID reset.*Merge disabled/i);

    // 2.6: Full mountShadowHud Escape test — Escape closes confirm bar WITHOUT closing the HUD panel
    gmStore.set('owner', 'acme');
    gmStore.set('owner_repo', 'acme/bridge');
    gmStore.set('branch', 'main');
    gmStore.set('target_branch', 'feat/esc-test');
    gmStore.set('script_update_last_check', String(Date.now()));
    const mounted = mountShadowHud();
    mounted.openPanel();
    const hostEl = mounted.getHostElement();
    const findInShadow = (node, cls) => {
      if (!node) return null;
      if ((node.className || '').split(/\s+/).includes(cls)) return node;
      if (node.shadowRoot) {
        const hit = findInShadow(node.shadowRoot, cls);
        if (hit) return hit;
      }
      for (const ch of node.children || []) {
        const hit = findInShadow(ch, cls);
        if (hit) return hit;
      }
      return null;
    };
    const panelEl = findInShadow(hostEl, 'hud-panel');
    const mergeBtnEl = findInShadow(hostEl, 'hud-merge-btn');
    const confirmBarEl = findInShadow(hostEl, 'hud-merge-confirm-bar');
    assert.ok(panelEl.classList.contains('open'), 'HUD panel is open');
    await mergeBtnEl.onclick();
    assert.equal(confirmBarEl.style.display, 'flex', 'inline confirm bar opens inside mounted HUD');
    globalThis.document.dispatchEvent({ type: 'keydown', key: 'Escape', stopPropagation() {} });
    assert.equal(confirmBarEl.style.display, 'none', 'first Escape dismisses inline confirm bar');
    assert.equal(panelEl.classList.contains('open'), true, 'first Escape must NOT close the HUD panel');
    globalThis.document.dispatchEvent({ type: 'keydown', key: 'Escape', stopPropagation() {} });
    assert.equal(panelEl.classList.contains('open'), false, 'second Escape closes HUD panel normally');

    console.log(
      'PASS: HUD icon-only 🔀 Merge, inline confirm bar (deleteBranch/Escape/auto-dismiss), honest MERGED notices, and ← target adoption verified',
    );
  }
} finally {
  globalThis.fetch = originalFetch;
}

console.log('Branch merge (Worker /api/merge + HUD Merge button) suite: PASS');

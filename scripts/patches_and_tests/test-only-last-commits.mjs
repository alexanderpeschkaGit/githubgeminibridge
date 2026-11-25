#!/usr/bin/env node
/**
 * Regression Suite: "Only Last Commits" changed-file mix mode
 *
 * Asserts (fully offline):
 * 1. shouldSkipTarEntry onlyPaths allowlist: include/exclude, .repomixignore* exemption,
 *    intersection with includePaths, empty/undefined allowlist, oversized precedence and
 *    backward-compatible 4-argument calls.
 * 2. Only-mode mixer integration with a mocked fetch (commit list + details + tarball):
 *    only changed tarball files are emitted, <recent_commits> present, <volatile_files>
 *    absent, the 24,000-char metadata cap applies and changedFileCount is reported.
 * 3. Hard errors: failed commit fetch, zero commits and zero resolved paths => status ERROR;
 *    count clamping 1 / 50 / 999 (999 => 50) and the default 30 when omitted.
 * 4. HUD storage defaults (false / 30), clamping and persisted mutual exclusion.
 * 5. HUD source wiring: labels, min/max, disabled state and persistence keys.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const require = createRequire(import.meta.url);
const esbuild = require(path.join(ROOT, 'packages/edge-worker/node_modules/esbuild'));

const HEAD_OID = 'abcdef0123456789abcdef0123456789abcdef01';
const CHANGED_ONE = 'src/changed.ts';
const CHANGED_TWO = 'src/changed-two.ts';
const CHANGED_DOCS_ONLY = 'docs/only-meta.md';
const UNCHANGED = 'src/unchanged.ts';

function writeOctal(buffer, offset, length, value) {
  const text = value.toString(8).padStart(length - 1, '0');
  buffer.write(text, offset, length - 1, 'ascii');
  buffer[offset + length - 1] = 0;
}

function tarHeader({ name, size, typeflag }) {
  const header = Buffer.alloc(512, 0);
  header.write(name, 0, 100, 'utf8');
  writeOctal(header, 100, 8, 0o644);
  writeOctal(header, 108, 8, 0);
  writeOctal(header, 116, 8, 0);
  writeOctal(header, 124, 12, size);
  writeOctal(header, 136, 12, 0);
  header.fill(0x20, 148, 156);
  header.write(typeflag, 156, 1, 'ascii');
  header.write('ustar', 257, 6, 'ascii');
  header.write('00', 263, 2, 'ascii');
  let checksum = 0;
  for (const byte of header) checksum += byte;
  header.write(checksum.toString(8).padStart(6, '0'), 148, 6, 'ascii');
  header[154] = 0;
  header[155] = 0x20;
  return header;
}

function buildTarGz(entries) {
  const blocks = [];
  const pax = Buffer.from(`52 comment=${HEAD_OID}\n`, 'utf8');
  blocks.push(tarHeader({ name: 'pax_global_header', size: pax.length, typeflag: 'g' }));
  blocks.push(pax, Buffer.alloc((512 - (pax.length % 512)) % 512, 0));

  for (const entry of entries) {
    const content = Buffer.from(entry.content, 'utf8');
    blocks.push(tarHeader({ name: `owner-repo-${HEAD_OID}/${entry.path}`, size: content.length, typeflag: '0' }));
    blocks.push(content, Buffer.alloc((512 - (content.length % 512)) % 512, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function bundleUrl(entryRelativePath) {
  return esbuild
    .build({
      entryPoints: [path.join(ROOT, entryRelativePath)],
      bundle: true,
      write: false,
      format: 'esm',
      platform: 'node',
    })
    .then((build) => `data:text/javascript;base64,${Buffer.from(build.outputFiles[0].text).toString('base64')}`);
}

// --- 1. Header-level allowlist -------------------------------------------------
const tarScanUrl = await bundleUrl('packages/edge-worker/src/modules/mixerTarScan.ts');
const { shouldSkipTarEntry } = await import(tarScanUrl);

const skip = (relPath, size, typeflag, includePaths, onlyPaths) =>
  shouldSkipTarEntry(relPath, size, typeflag, includePaths, onlyPaths);

assert.equal(skip(CHANGED_ONE, 100, '0', undefined, new Set([CHANGED_ONE])).skip, false, 'allowlisted path is included');
assert.equal(skip(UNCHANGED, 100, '0', undefined, new Set([CHANGED_ONE])).reason, 'NOT_INCLUDED', 'non-allowlisted path is skipped');
assert.equal(skip('.repomixignore', 100, '0', undefined, new Set([CHANGED_ONE])).skip, false, '.repomixignore is exempt from onlyPaths');
assert.equal(skip('.repomixignore.cf', 100, '0', undefined, new Set([CHANGED_ONE])).skip, false, '.repomixignore.cf is exempt from onlyPaths');
assert.equal(skip(CHANGED_ONE, 100, '0', ['src/'], new Set([CHANGED_ONE])).skip, false, 'includePaths and onlyPaths intersect');
assert.equal(skip('src/other.ts', 100, '0', ['src/'], new Set([CHANGED_DOCS_ONLY])).reason, 'NOT_INCLUDED', 'onlyPaths cannot bypass includePaths');
assert.equal(skip(CHANGED_DOCS_ONLY, 100, '0', ['src/'], new Set([CHANGED_DOCS_ONLY])).reason, 'NOT_INCLUDED', 'includePaths still excludes outside paths');
assert.equal(skip('src/free.ts', 100, '0', undefined, undefined).skip, false, 'undefined onlyPaths skips nothing extra');
assert.equal(skip('src/free.ts', 100, '0', ['src/'], new Set()).skip, false, 'empty onlyPaths skips nothing extra');
assert.equal(skip('src/free.ts', 100, '0', ['src/']).skip, false, '4-argument calls stay backward compatible');
assert.equal(skip('src/free.ts', 100, '0').skip, false, '3-argument calls stay backward compatible');
assert.equal(skip('src/big.ts', 600000, '0', undefined, new Set(['src/big.ts'])).reason, 'OVERSIZED', 'allowlisted oversized files stay OVERSIZED');
assert.equal(skip('src/big.ts', 600000, '0', ['src/'], new Set(['src/big.ts'])).reason, 'OVERSIZED', 'intersection never bypasses the size guard');
console.log('PASS: onlyPaths header allowlist, intersection, ignore exemption and size precedence');

// --- 2. Mixer integration (mocked fetch, real recentCommits) -------------------
const mixerBuild = await esbuild.build({
  entryPoints: [path.join(ROOT, 'packages/edge-worker/src/modules/mixer.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  plugins: [{
    name: 'mock-github-only-test',
    setup(build) {
      build.onResolve({ filter: /\.\.\/utils\/github$/ }, () => ({ path: 'github-mocks', namespace: 'test-mock' }));
      build.onLoad({ filter: /^github-mocks$/, namespace: 'test-mock' }, () => ({
        contents: `
          export const parseRepoOwner = (...args) => globalThis.__onlyMixMocks.parseRepoOwner(...args);
          export const getBranchHeadOid = (...args) => globalThis.__onlyMixMocks.getBranchHeadOid(...args);
          export const commitSingleFileViaGraphQL = (...args) => globalThis.__onlyMixMocks.commitSingleFileViaGraphQL(...args);
          export class BranchNotFoundError extends Error { constructor(o, r, b, d) { super(); this.defaultBranch = d; } }
        `,
        loader: 'js',
      }));
    },
  }],
});

globalThis.__onlyMixMocks = {
  parseRepoOwner(value) {
    const [owner, repo] = value.split('/');
    return { owner, repo };
  },
  async getBranchHeadOid() {
    return { headOid: HEAD_OID, resolvedBranch: 'main', repositoryId: 'repo-id' };
  },
  async commitSingleFileViaGraphQL() {
    return { oid: HEAD_OID, url: 'https://github.com/test/repo/commit/next' };
  },
};

const mixerUrl = `data:text/javascript;base64,${Buffer.from(mixerBuild.outputFiles[0].text).toString('base64')}`;
const { handleMixRequest } = await import(mixerUrl);

const chunkerUrl = await bundleUrl('packages/edge-worker/src/modules/mixChunker.ts');
const {
  ONLY_LAST_COMMITS_METADATA_CHARS,
  MAX_RECENT_COMMITS_CHARS,
  RECENT_COMMITS_TRUNCATION_MARKER,
} = await import(chunkerUrl);

const tarballGz = buildTarGz([
  { path: '.repomixignore', content: '# no ignore rules\n' },
  { path: CHANGED_ONE, content: 'export const changed = 1;\n' },
  { path: CHANGED_TWO, content: 'export const changedTwo = 2;\n' },
  { path: UNCHANGED, content: 'export const untouched = 3;\n' },
]);

const sha = (index) => index.toString(16).padStart(40, '0');
const makeCommits = (count, filesFn = () => [CHANGED_ONE], titleLength = 0) =>
  Array.from({ length: count }, (_, index) => ({
    sha: sha(index),
    title: `${titleLength > 0 ? 'x'.repeat(titleLength) : 'feat: change'} ${index}`,
    files: filesFn(index),
  }));

const defaultCommits = () => [
  { sha: sha(0), title: 'feat: change one', files: [CHANGED_ONE, CHANGED_DOCS_ONLY] },
  { sha: sha(1), title: 'feat: change two', files: [CHANGED_TWO, CHANGED_ONE] },
];

const realFetch = globalThis.fetch;
const listCalls = [];
const detailCalls = [];
const tarballCalls = [];
let activeCommits = [];
let activeFailed = false;

const jsonResponse = (value) =>
  new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });

globalThis.fetch = async (url) => {
  const target = String(url);
  if (target.includes('/tarball/')) {
    tarballCalls.push(target);
    return new Response(tarballGz, { status: 200, headers: { 'content-type': 'application/gzip' } });
  }
  const listMatch = target.match(/\/commits\?sha=[^&]*&per_page=(\d+)/);
  if (listMatch) {
    listCalls.push(Number(listMatch[1]));
    if (activeFailed) return new Response('forbidden', { status: 403 });
    return jsonResponse(
      activeCommits.map((commit) => ({
        sha: commit.sha,
        commit: { message: commit.title, author: { name: 'Dev', date: '2026-11-20' } },
      }))
    );
  }
  const detailMatch = target.match(/\/commits\/([0-9a-f]+)$/);
  if (detailMatch) {
    detailCalls.push(detailMatch[1]);
    const commit = activeCommits.find((candidate) => candidate.sha === detailMatch[1]);
    if (!commit) throw new Error(`Unexpected commit detail request: ${target}`);
    return jsonResponse({
      commit: { message: commit.title, author: { name: 'Dev', date: '2026-11-20' } },
      files: commit.files.map((file) => ({ filename: file, status: 'modified' })),
    });
  }
  throw new Error(`Unexpected fetch: ${target}`);
};

async function runMix(overrides, plan = {}) {
  listCalls.length = 0;
  detailCalls.length = 0;
  tarballCalls.length = 0;
  activeFailed = plan.failed === true;
  activeCommits = plan.commits ?? makeCommits(plan.count ?? 2);
  return handleMixRequest({ repo: 'test/repo', branch: 'main', ...overrides }, 'token');
}

const contentFiles = (xml) =>
  Array.from(xml.matchAll(/  <file path="([^"]+)"><!\[CDATA\[/g), (match) => match[1]);

{
  const result = await runMix({ onlyLastCommits: true }, { commits: defaultCommits() });
  assert.equal(result.status, 'OK', `only-mode mix succeeds: ${result.errorMessage || ''}`);
  assert.equal(result.headOid, HEAD_OID);
  assert.equal(tarballCalls.length, 1, 'tarball is fetched exactly once');
  assert.equal(listCalls.length, 1, 'commit list is fetched exactly once');
  assert.equal(listCalls[0], 30, 'omitted count defaults to 30');
  assert.equal(detailCalls.length, 2, 'one detail request per listed commit');
  assert.ok(result.xmlContent.includes('<recent_commits>'), 'only-mode embeds recent commit metadata');
  assert.equal(result.xmlContent.includes('<volatile_files>'), false, 'only-mode omits <volatile_files>');
  assert.deepEqual(
    contentFiles(result.xmlContent).sort(),
    ['.repomixignore', CHANGED_ONE, CHANGED_TWO].sort(),
    'only changed tarball files (plus the ignore config) are emitted'
  );
  assert.equal(result.xmlContent.includes(`<file path="${UNCHANGED}"><![CDATA[`), false, 'unchanged file content is excluded');
  const tree = result.xmlContent.match(/<file_tree>\n([\s\S]*?)\n<\/file_tree>/)[1];
  assert.ok(tree.includes(CHANGED_ONE) && tree.includes(CHANGED_TWO) && tree.includes('.repomixignore'), 'file_tree lists only included files');
  assert.equal(tree.includes(UNCHANGED), false, 'file_tree omits unchanged files');
  assert.equal(result.stats.changedFileCount, 3, 'changedFileCount reports the union of changed paths');
  assert.equal(result.stats.recentCommitsCount, 2, 'metadata commit count is reported');
  assert.equal(result.stats.volatileFilesCount, 0, 'only-mode reports no volatile files');
  console.log('PASS: only-mode mix emits changed files only, with recent_commits and no volatile_files');
}

{
  for (const [requested, expected] of [[1, 1], [50, 50], [999, 50]]) {
    const result = await runMix(
      { onlyLastCommits: true, recentCommitsCount: requested },
      { count: expected }
    );
    assert.equal(result.status, 'OK', `count ${requested} mix succeeds: ${result.errorMessage || ''}`);
    assert.equal(listCalls[0], expected, `requested count ${requested} clamps to ${expected}`);
    assert.equal(detailCalls.length, expected, `detail requests follow the clamped count ${expected}`);
  }
  console.log('PASS: only-mode count clamps to 1..50 (999 => 50)');
}

{
  const failed = await runMix({ onlyLastCommits: true }, { failed: true });
  assert.equal(failed.status, 'ERROR', 'failed commit fetch is a hard error');
  assert.match(failed.errorMessage, /could not load the commit history/, 'failed fetch message is actionable');
  assert.equal(failed.xmlContent, '', 'failed fetch never falls back to a full-repo mix');

  const empty = await runMix({ onlyLastCommits: true }, { commits: [] });
  assert.equal(empty.status, 'ERROR', 'zero commits is a hard error');
  assert.match(empty.errorMessage, /found no commits/, 'zero-commit message is actionable');

  const noPaths = await runMix({ onlyLastCommits: true }, { commits: makeCommits(2, () => []) });
  assert.equal(noPaths.status, 'ERROR', 'zero changed paths is a hard error');
  assert.match(noPaths.errorMessage, /found no changed file paths/, 'zero-path message is actionable');
  console.log('PASS: failed/zero commits/zero paths return ERROR without full-repo fallback');
}

{
  const longCommits = makeCommits(50, () => [CHANGED_ONE], 900);
  const result = await runMix({ onlyLastCommits: true, recentCommitsCount: 50 }, { commits: longCommits });
  assert.equal(result.status, 'OK', `metadata mix succeeds: ${result.errorMessage || ''}`);
  const start = result.xmlContent.indexOf('<recent_commits>');
  const markerIndex = result.xmlContent.indexOf(RECENT_COMMITS_TRUNCATION_MARKER, start);
  const closingIndex = result.xmlContent.indexOf('</recent_commits>', start);
  const cut = closingIndex !== -1 && (markerIndex === -1 || closingIndex < markerIndex)
    ? closingIndex + '</recent_commits>'.length
    : markerIndex + RECENT_COMMITS_TRUNCATION_MARKER.length;
  const metadata = result.xmlContent.slice(start, cut);
  assert.ok(metadata.length <= ONLY_LAST_COMMITS_METADATA_CHARS, 'only-mode metadata stays within the 24,000-char cap');
  assert.ok(metadata.length > MAX_RECENT_COMMITS_CHARS, 'only-mode metadata cap is raised above the normal 8,000 chars');
  assert.ok(metadata.includes(RECENT_COMMITS_TRUNCATION_MARKER), 'truncated only-mode metadata carries the marker');
  console.log('PASS: only-mode metadata uses the 24,000-char budget');
}

globalThis.fetch = realFetch;

// --- 3. HUD storage defaults, clamping and mutual exclusion -------------------
const storageUrl = await bundleUrl('packages/userscript-hud/src/services/storage.ts');
const {
  loadHudConfig,
  saveHudConfig,
  DEFAULT_HUD_CONFIG,
  DEFAULT_LAST_COMMITS_COUNT,
  MIN_LAST_COMMITS_COUNT,
  MAX_LAST_COMMITS_COUNT,
  clampLastCommitsCount,
} = await import(storageUrl);

function installStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  globalThis.GM_getValue = (key) => store.get(key);
  globalThis.GM_setValue = (key, value) => store.set(key, value);
  return store;
}

{
  installStorage();
  assert.equal(DEFAULT_HUD_CONFIG.onlyLastCommits, false, 'only-last-commits defaults to off');
  assert.equal(DEFAULT_HUD_CONFIG.lastCommitsCount, DEFAULT_LAST_COMMITS_COUNT, 'count defaults to the shared constant');
  assert.equal(DEFAULT_LAST_COMMITS_COUNT, 30, 'default count is 30');
  const loaded = loadHudConfig();
  assert.equal(loaded.onlyLastCommits, false, 'new installation loads only-mode unchecked');
  assert.equal(loaded.lastCommitsCount, 30, 'new installation loads count 30');
  console.log('PASS: HUD storage defaults are false / 30');
}

{
  assert.equal(MIN_LAST_COMMITS_COUNT, 1);
  assert.equal(MAX_LAST_COMMITS_COUNT, 50);
  assert.equal(clampLastCommitsCount('0'), 1, 'count clamps up to 1');
  assert.equal(clampLastCommitsCount('999'), 50, 'count clamps down to 50');
  assert.equal(clampLastCommitsCount('25'), 25, 'in-range count is preserved');
  assert.equal(clampLastCommitsCount('nope'), 30, 'invalid count falls back to 30');

  const store = installStorage();
  saveHudConfig({ lastCommitsCount: 999 });
  assert.equal(store.get('last_commits_count'), '50', 'saved count clamps to 50');
  saveHudConfig({ lastCommitsCount: 0 });
  assert.equal(store.get('last_commits_count'), '1', 'saved count clamps to 1');
  console.log('PASS: HUD count clamping is persisted');
}

{
  const store = installStorage();
  saveHudConfig({ includeRecentCommits: true, onlyLastCommits: true });
  assert.equal(store.get('only_last_commits'), 'true', 'only-mode is persisted');
  assert.equal(store.get('include_recent_commits'), 'false', 'mutual exclusion persists only-mode alone');
  let loaded = loadHudConfig();
  assert.equal(loaded.onlyLastCommits, true);
  assert.equal(loaded.includeRecentCommits, false);

  saveHudConfig({ includeRecentCommits: true, onlyLastCommits: false });
  assert.equal(store.get('include_recent_commits'), 'true', 'normal last-commits opt-in is persisted');
  assert.equal(store.get('only_last_commits'), 'false', 'mutual exclusion persists last-commits alone');
  loaded = loadHudConfig();
  assert.equal(loaded.includeRecentCommits, true);
  assert.equal(loaded.onlyLastCommits, false);

  installStorage({ include_recent_commits: 'true', only_last_commits: 'true', recent_commits_opt_in_migration_v1: 'true' });
  loaded = loadHudConfig();
  assert.equal(loaded.onlyLastCommits, true, 'stale both-true storage keeps only-mode');
  assert.equal(loaded.includeRecentCommits, false, 'stale both-true storage never loads both modes');
  console.log('PASS: HUD persisted mutual exclusion never stores both modes');
}

// --- 4. HUD source wiring ------------------------------------------------------
{
  const domSource = fs.readFileSync(path.join(ROOT, 'packages/userscript-hud/src/ui/hudDomTree.ts'), 'utf8');
  const bindingsSource = fs.readFileSync(path.join(ROOT, 'packages/userscript-hud/src/ui/hudConfigBindings.ts'), 'utf8');
  const storageSource = fs.readFileSync(path.join(ROOT, 'packages/userscript-hud/src/services/storage.ts'), 'utf8');
  const count = (haystack, needle) => haystack.split(needle).length - 1;

  assert.equal(count(domSource, '🕒 Last Commits'), 1, 'exactly one 🕒 Last Commits label');
  assert.equal(count(domSource, '🕒 Only Last Commits'), 1, 'exactly one 🕒 Only Last Commits label');
  assert.equal(domSource.includes('Letzte Commits'), false, 'no German commit labels remain');
  assert.ok(domSource.includes("lastCommitsCountInput.min = '1'"), 'count input min=1');
  assert.ok(domSource.includes("lastCommitsCountInput.max = '50'"), 'count input max=50');
  assert.ok(domSource.includes('lastCommitsCountInput.disabled = config.onlyLastCommits !== true'), 'count input starts disabled unless only-mode is on');
  assert.ok(bindingsSource.includes('dom.lastCommitsCountInput.disabled = !config.onlyLastCommits'), 'count input disabled state follows only-mode');
  assert.ok(bindingsSource.includes('saveHudConfig({ lastCommitsCount: safe })'), 'count changes persist');
  assert.ok(/onlyLastCommits:\s*config\.onlyLastCommits/.test(bindingsSource), 'only-mode toggle persists its state');
  assert.ok(storageSource.includes("setStoredValue('only_last_commits'"), 'only_last_commits is persisted');
  assert.ok(storageSource.includes("setStoredValue('last_commits_count'"), 'last_commits_count is persisted');
  console.log('PASS: HUD labels, count bounds, disabled wiring and persistence keys');
}

console.log('Only-last-commits contract: PASS');

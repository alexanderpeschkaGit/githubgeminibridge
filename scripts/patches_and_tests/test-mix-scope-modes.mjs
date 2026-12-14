#!/usr/bin/env node
/**
 * Regression Suite: Explicit Only vs. Additive RepoMix scope checkboxes
 * (`onlyIncludePaths` x `onlyIncludeFiles`) across Edge Worker + Shadow-DOM HUD.
 *
 * Asserts (fully offline):
 * 1. `isFilesOnlyScopeActive`, `matchesSelectionFilters`, and `shouldSkipTarEntry`
 *    across all 4 `(onlyIncludePaths, onlyIncludeFiles)` combinations, empty-list
 *    fallbacks, `!`-negation excludes, and hard safety guards (512 KB, bundle).
 * 2. `scanTarGzipStream`: `.repomixignore` parse-only isolation across all 4 modes,
 *    binary `\0` drop, and `missingIncludePaths` suppression when Files-Only bypasses folders.
 * 3. `handleMixRequest` (mocked fetch): all 4 modes in both normal mode and
 *    `onlyLastCommits: true` mode, Files-Only bypassing commits/compare fetches,
 *    additive folders unioning on top of `onlyPaths` (and preserving commit diffs for
 *    changed files outside additive folders + surviving deleted-only commit deltas),
 *    empty-list fallbacks, `missingIncludePaths`/`missingIncludeFiles`, and 0-file guard.
 * 4. HUD storage (`only_include_paths`, `only_include_files`), `requestRepoMix()` payload
 *    forwarding, `bindHudConfigInputs()` persistence & empty-`Additional Files` `.warning`
 *    tooltip toggling, and Trusted-Types-safe HUD DOM wiring.
 */

import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { resolveEsbuild } from './ts-loader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const esbuild = resolveEsbuild(ROOT);

const HEAD_OID = '1234567890abcdef1234567890abcdef12345678';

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
    const content = Buffer.isBuffer(entry.content) ? entry.content : Buffer.from(entry.content, 'utf8');
    const entryName = entry.rawName ?? `owner-repo-${HEAD_OID}/${entry.path}`;
    blocks.push(tarHeader({ name: entryName, size: content.length, typeflag: '0' }));
    blocks.push(content, Buffer.alloc((512 - (content.length % 512)) % 512, 0));
  }
  blocks.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(blocks));
}

function toReadableStream(buffer) {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array(buffer));
      controller.close();
    },
  });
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

function emittedFilePaths(mixResult) {
  const matches = [...(mixResult.xmlContent || '').matchAll(/<file path="([^"]+)"><!\[CDATA\[/g)];
  return matches.map((m) => m[1]).sort();
}

// --- 1. Unit tests: isFilesOnlyScopeActive, matchesSelectionFilters, shouldSkipTarEntry ---
const tarFiltersUrl = await bundleUrl('packages/edge-worker/src/modules/mixerTarFilters.ts');
const { isFilesOnlyScopeActive, matchesSelectionFilters, shouldSkipTarEntry } = await import(tarFiltersUrl);

const tarScanUrl = await bundleUrl('packages/edge-worker/src/modules/mixerTarScan.ts');
const { scanTarGzipStream } = await import(tarScanUrl);

assert.equal(
  isFilesOnlyScopeActive(['src/'], new Set(['README.md']), {
    onlyIncludePaths: false,
    onlyIncludeFiles: true,
  }),
  true,
  'Files-Only active when onlyIncludePaths=false, onlyIncludeFiles=true, includeFiles non-empty',
);
assert.equal(
  isFilesOnlyScopeActive(['src/'], new Set(), {
    onlyIncludePaths: false,
    onlyIncludeFiles: true,
  }),
  false,
  'Files-Only inactive when includeFiles is empty',
);
assert.equal(
  isFilesOnlyScopeActive(['src/'], new Set(['README.md']), {
    onlyIncludePaths: true,
    onlyIncludeFiles: true,
  }),
  false,
  'Both-Only with positive folders is Union, not Files-Only',
);
assert.equal(
  isFilesOnlyScopeActive(['!docs/'], new Set(['README.md']), {
    onlyIncludePaths: true,
    onlyIncludeFiles: true,
  }),
  true,
  'Both-Only with only negative excludes falls back to Files-Only',
);
assert.equal(
  isFilesOnlyScopeActive([], new Set(['README.md']), {
    onlyIncludePaths: true,
    onlyIncludeFiles: true,
  }),
  true,
  'Both-Only with empty folders falls back to Files-Only',
);
assert.equal(
  isFilesOnlyScopeActive(['src/'], new Set(['README.md']), {
    onlyIncludePaths: true,
    onlyIncludeFiles: false,
  }),
  false,
  'Default (Folders Only + Additive Files) is never Files-Only',
);
assert.equal(
  isFilesOnlyScopeActive(['src/'], new Set(['README.md']), {
    onlyIncludePaths: false,
    onlyIncludeFiles: false,
  }),
  false,
  'Both-Additive is never Files-Only',
);

// Hard safety guards & negation excludes
const extra = new Set(['docs/pinned.md']);
assert.equal(
  shouldSkipTarEntry('docs/pinned.md', 600_000, '0', ['src/'], undefined, extra, {
    onlyIncludePaths: false,
    onlyIncludeFiles: true,
  }).reason,
  'OVERSIZED',
  '512 KB hard cap still blocks oversized files in Files-Only mode',
);
assert.equal(
  shouldSkipTarEntry('gemini-bridge.user.js', 100, '0', ['src/'], undefined, new Set(['gemini-bridge.user.js']), {
    onlyIncludePaths: false,
    onlyIncludeFiles: true,
  }).reason,
  'GENERATED_BUNDLE',
  'generated bundle hard block still wins in Files-Only mode',
);
assert.equal(
  shouldSkipTarEntry('src/secret.ts', 100, '0', ['src/', '!src/secret.ts'], undefined, extra, {
    onlyIncludePaths: false,
    onlyIncludeFiles: false,
  }).reason,
  'IGNORED_PATH',
  'negative ! exclude still applies in Both-Additive mode',
);
assert.equal(
  shouldSkipTarEntry('src/app.ts', 100, '0', ['src/'], undefined, extra, {
    onlyIncludePaths: false,
    onlyIncludeFiles: true,
  }).reason,
  'NOT_INCLUDED',
  'Files-Only excludes non-listed files even if they match includePaths',
);
assert.equal(
  shouldSkipTarEntry('docs/pinned.md', 100, '0', ['src/'], undefined, extra, {
    onlyIncludePaths: false,
    onlyIncludeFiles: true,
  }).skip,
  false,
  'Files-Only keeps explicitly listed file',
);
assert.equal(
  matchesSelectionFilters('src/app.ts', ['src/'], new Set(['other/changed.ts']), extra, {
    onlyIncludePaths: false,
    onlyIncludeFiles: false,
  }),
  true,
  'Both-Additive in onlyLastCommits mode unions positive includePaths on top of onlyPaths',
);
assert.equal(
  matchesSelectionFilters('other/changed.ts', ['src/'], new Set(['other/changed.ts']), extra, {
    onlyIncludePaths: false,
    onlyIncludeFiles: false,
  }),
  true,
  'Both-Additive in onlyLastCommits mode keeps changed files outside includePaths',
);
assert.equal(
  matchesSelectionFilters('other/unchanged.ts', ['src/'], new Set(['other/changed.ts']), extra, {
    onlyIncludePaths: false,
    onlyIncludeFiles: false,
  }),
  false,
  'Both-Additive in onlyLastCommits mode skips unchanged files outside includePaths and includeFiles',
);
console.log('PASS: unit filter helpers cover 2x2 matrix, fallbacks, negation excludes, and safety guards');

// --- 2. scanTarGzipStream: .repomixignore isolation, binary drop, missingIncludePaths ---
{
  const archive = buildTarGz([
    { path: '.repomixignore', content: 'docs/ignored.md\nsrc/ignored.ts\n' },
    { path: 'src/a.ts', content: 'export const a = 1;\n' },
    { path: 'src/ignored.ts', content: 'export const ignored = 1;\n' },
    { path: 'docs/ignored.md', content: '# explicitly requested\n' },
    { path: 'lib/other.ts', content: 'export const other = 1;\n' },
    { path: 'assets/bin.dat', content: Buffer.from([0x00, 0x01, 0x02]) },
  ]);

  // Files-Only: bypasses includePaths (so missingIncludePaths stays empty), keeps .repomixignore parse-only,
  // allows explicitly listed docs/ignored.md despite .repomixignore, drops binary.
  const filesOnlyScan = await scanTarGzipStream(toReadableStream(archive), ['missing-folder/'], {
    includeFiles: new Set(['docs/ignored.md', 'assets/bin.dat']),
    onlyIncludePaths: false,
    onlyIncludeFiles: true,
  });
  assert.deepEqual(
    filesOnlyScan.files.map((f) => f.path).sort(),
    ['docs/ignored.md'],
    'Files-Only scan emits strictly explicit non-binary files and keeps .repomixignore parse-only',
  );
  assert.equal(
    filesOnlyScan.missingIncludePaths,
    undefined,
    'Files-Only suppresses missingIncludePaths when includePaths is bypassed',
  );

  // Both-Additive (normal full-repo): includes repo files + explicit ignored file while purging non-explicit .repomixignore matches
  const bothAdditiveScan = await scanTarGzipStream(toReadableStream(archive), ['src/', 'missing-folder/'], {
    includeFiles: new Set(['docs/ignored.md']),
    onlyIncludePaths: false,
    onlyIncludeFiles: false,
  });
  assert.deepEqual(
    bothAdditiveScan.files.map((f) => f.path).sort(),
    ['.repomixignore', 'docs/ignored.md', 'lib/other.ts', 'src/a.ts'],
    'Both-Additive normal scan keeps full repo + explicit ignored file while purging non-explicit .repomixignore matches',
  );
  assert.deepEqual(
    bothAdditiveScan.missingIncludePaths,
    ['missing-folder/'],
    'Both-Additive still reports unmatched positive includePaths',
  );

  // Both-Additive (onlyLastCommits): keeps .repomixignore strictly parse-only while unioning onlyPaths + src/ + includeFiles
  const bothAdditiveOnlyScan = await scanTarGzipStream(toReadableStream(archive), ['src/'], {
    onlyPaths: new Set(['lib/other.ts']),
    includeFiles: new Set(['docs/ignored.md']),
    onlyIncludePaths: false,
    onlyIncludeFiles: false,
  });
  assert.deepEqual(
    bothAdditiveOnlyScan.files.map((f) => f.path).sort(),
    ['docs/ignored.md', 'lib/other.ts', 'src/a.ts'],
    'Both-Additive with onlyPaths keeps .repomixignore parse-only while unioning onlyPaths + additive folder + includeFiles',
  );
  console.log('PASS: scanTarGzipStream preserves .repomixignore isolation, binary drop, and missingIncludePaths rules');
}

// --- 3. handleMixRequest integration (mocked fetch): 2x2 x (normal & onlyLastCommits) ---
const mixerBuild = await esbuild.build({
  entryPoints: [path.join(ROOT, 'packages/edge-worker/src/modules/mixer.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  plugins: [
    {
      name: 'mock-github-scope-modes-test',
      setup(build) {
        build.onResolve({ filter: /\.\.\/utils\/github$/ }, () => ({
          path: 'github-mocks',
          namespace: 'test-mock',
        }));
        build.onLoad({ filter: /^github-mocks$/, namespace: 'test-mock' }, () => ({
          contents: `
          export const parseRepoOwner = (...args) => globalThis.__scopeMixMocks.parseRepoOwner(...args);
          export const getBranchHeadOid = (...args) => globalThis.__scopeMixMocks.getBranchHeadOid(...args);
          export const commitSingleFileViaGraphQL = (...args) => globalThis.__scopeMixMocks.commitSingleFileViaGraphQL(...args);
          export class BranchNotFoundError extends Error { constructor(o, r, b, d) { super(); this.defaultBranch = d; } }
        `,
          loader: 'js',
        }));
      },
    },
  ],
});

globalThis.__scopeMixMocks = {
  parseRepoOwner(value) {
    const [owner, repo] = value.split('/');
    return { owner, repo };
  },
  async getBranchHeadOid() {
    return {
      headOid: HEAD_OID,
      resolvedBranch: 'main',
      repositoryId: 'repo-id',
    };
  },
  async commitSingleFileViaGraphQL() {
    return { oid: HEAD_OID, url: 'https://github.com/test/repo/commit/next' };
  },
};

const mixerUrl = `data:text/javascript;base64,${Buffer.from(mixerBuild.outputFiles[0].text).toString('base64')}`;
const { handleMixRequest } = await import(mixerUrl);

const sha = (index) => index.toString(16).padStart(40, '0');
const realFetch = globalThis.fetch;

let activeTarball = null;
let activeCompareFiles = [];
let commitsFetchCount = 0;
let compareFetchCount = 0;

globalThis.fetch = async (url) => {
  const target = String(url);
  if (target.includes('/tarball/')) {
    return new Response(activeTarball, {
      status: 200,
      headers: { 'content-type': 'application/gzip' },
    });
  }
  if (/\/commits\?sha=/.test(target)) {
    commitsFetchCount++;
    return new Response(
      JSON.stringify([
        {
          sha: sha(1),
          commit: {
            message: 'feat: scope change',
            author: { name: 'Dev', date: '2026-12-06' },
          },
          parents: [{ sha: sha(0) }],
        },
      ]),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }
  if (/\/compare\//.test(target)) {
    compareFetchCount++;
    return new Response(
      JSON.stringify({
        files: activeCompareFiles.map((entry) =>
          typeof entry === 'string'
            ? {
                filename: entry,
                status: 'modified',
                patch: `@@ -1 +1 @@\n-old\n+new in ${entry}`,
              }
            : entry,
        ),
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  }
  throw new Error(`Unexpected fetch: ${target}`);
};

try {
  activeTarball = buildTarGz([
    { path: '.repomixignore', content: 'docs/secret.md\n' },
    { path: 'src/a.ts', content: 'export const a = 1;\n' },
    { path: 'src/b.ts', content: 'export const b = 2;\n' },
    { path: 'lib/changed.ts', content: 'export const libChanged = 3;\n' },
    { path: 'lib/unchanged.ts', content: 'export const libUnchanged = 4;\n' },
    { path: 'docs/secret.md', content: '# secret explicit doc\n' },
    { path: 'README.md', content: '# Repo\n' },
  ]);
  activeCompareFiles = ['src/a.ts', 'lib/changed.ts'];

  // --- Normal Mode (4 combinations) ---
  // (a) Both Only -> Union: positive includePaths OR includeFiles
  const normalBothOnly = await handleMixRequest(
    {
      repo: 'test/repo',
      branch: 'main',
      includePaths: ['src/'],
      includeFiles: ['docs/secret.md'],
      onlyIncludePaths: true,
      onlyIncludeFiles: true,
    },
    'token',
  );
  assert.equal(normalBothOnly.status, 'OK');
  assert.deepEqual(
    emittedFilePaths(normalBothOnly),
    ['docs/secret.md', 'src/a.ts', 'src/b.ts'],
    'Normal (true, true): union of positive includePaths and includeFiles (bypassing .repomixignore for includeFiles)',
  );

  // (a) fallback when includePaths empty -> Files-Only
  const normalBothOnlyEmptyFolders = await handleMixRequest(
    {
      repo: 'test/repo',
      branch: 'main',
      includePaths: [],
      includeFiles: ['docs/secret.md'],
      onlyIncludePaths: true,
      onlyIncludeFiles: true,
    },
    'token',
  );
  assert.equal(normalBothOnlyEmptyFolders.status, 'OK');
  assert.deepEqual(
    emittedFilePaths(normalBothOnlyEmptyFolders),
    ['docs/secret.md'],
    'Normal (true, true) with empty includePaths falls back cleanly to Files-Only',
  );

  // (a) fallback when includeFiles empty -> Folders-Only
  const normalBothOnlyEmptyFiles = await handleMixRequest(
    {
      repo: 'test/repo',
      branch: 'main',
      includePaths: ['src/'],
      includeFiles: [],
      onlyIncludePaths: true,
      onlyIncludeFiles: true,
    },
    'token',
  );
  assert.equal(normalBothOnlyEmptyFiles.status, 'OK');
  assert.deepEqual(
    emittedFilePaths(normalBothOnlyEmptyFiles),
    ['src/a.ts', 'src/b.ts'],
    'Normal (true, true) with empty includeFiles falls back cleanly to Folders-Only',
  );

  // (b) Files Only (false, true): strictly includeFiles, bypasses includePaths & .repomixignore
  const normalFilesOnly = await handleMixRequest(
    {
      repo: 'test/repo',
      branch: 'main',
      includePaths: ['src/', 'missing-dir/'],
      includeFiles: ['docs/secret.md', 'README.md'],
      onlyIncludePaths: false,
      onlyIncludeFiles: true,
    },
    'token',
  );
  assert.equal(normalFilesOnly.status, 'OK');
  assert.deepEqual(
    emittedFilePaths(normalFilesOnly),
    ['README.md', 'docs/secret.md'],
    'Normal (false, true): strictly includeFiles, ignoring includePaths',
  );
  assert.equal(normalFilesOnly.missingIncludePaths, undefined, 'Normal (false, true) suppresses missingIncludePaths');

  // (b) fallback when includeFiles is empty -> additive (whole repo minus .repomixignore)
  const normalFilesOnlyEmpty = await handleMixRequest(
    {
      repo: 'test/repo',
      branch: 'main',
      includePaths: ['src/'],
      includeFiles: [],
      onlyIncludePaths: false,
      onlyIncludeFiles: true,
    },
    'token',
  );
  assert.equal(normalFilesOnlyEmpty.status, 'OK');
  assert.deepEqual(
    emittedFilePaths(normalFilesOnlyEmpty),
    ['.repomixignore', 'README.md', 'lib/changed.ts', 'lib/unchanged.ts', 'src/a.ts', 'src/b.ts'],
    'Normal (false, true) with empty includeFiles falls back cleanly to additive repo mix',
  );

  // (c) Folders Only + Additive Files (true, false - default & omitted)
  const normalFoldersOnly = await handleMixRequest(
    {
      repo: 'test/repo',
      branch: 'main',
      includePaths: ['src/'],
      includeFiles: ['docs/secret.md'],
      onlyIncludePaths: true,
      onlyIncludeFiles: false,
    },
    'token',
  );
  const normalDefaultOmitted = await handleMixRequest(
    {
      repo: 'test/repo',
      branch: 'main',
      includePaths: ['src/'],
      includeFiles: ['docs/secret.md'],
    },
    'token',
  );
  assert.deepEqual(emittedFilePaths(normalFoldersOnly), ['docs/secret.md', 'src/a.ts', 'src/b.ts']);
  assert.deepEqual(
    emittedFilePaths(normalDefaultOmitted),
    emittedFilePaths(normalFoldersOnly),
    'Omitting onlyIncludePaths/onlyIncludeFiles preserves exact (true, false) backward-compatible behavior',
  );

  // (d) Both Additive (false, false): whole repo + force-added includeFiles (still respecting ! excludes)
  const normalBothAdditive = await handleMixRequest(
    {
      repo: 'test/repo',
      branch: 'main',
      includePaths: ['src/', '!lib/unchanged.ts'],
      includeFiles: ['docs/secret.md'],
      onlyIncludePaths: false,
      onlyIncludeFiles: false,
    },
    'token',
  );
  assert.equal(normalBothAdditive.status, 'OK');
  assert.deepEqual(
    emittedFilePaths(normalBothAdditive),
    ['.repomixignore', 'README.md', 'docs/secret.md', 'lib/changed.ts', 'src/a.ts', 'src/b.ts'],
    'Normal (false, false): includes whole repo with includeFiles force-added and ! excludes intact',
  );
  console.log(
    'PASS: handleMixRequest normal mode covers all 4 (onlyIncludePaths, onlyIncludeFiles) combinations + fallbacks',
  );

  // --- onlyLastCommits Mode (4 combinations) ---
  // (a) Both Only (true, true) with positive folders + files: (onlyPaths ∩ positiveIncludes) ∪ includeFiles
  commitsFetchCount = 0;
  compareFetchCount = 0;
  const onlyBothOnly = await handleMixRequest(
    {
      repo: 'test/repo',
      branch: 'main',
      onlyLastCommits: true,
      includePaths: ['src/'],
      includeFiles: ['docs/secret.md'],
      onlyIncludePaths: true,
      onlyIncludeFiles: true,
    },
    'token',
  );
  assert.equal(onlyBothOnly.status, 'OK');
  assert.deepEqual(
    emittedFilePaths(onlyBothOnly),
    ['docs/secret.md', 'src/a.ts'],
    'onlyLastCommits (true, true): (onlyPaths ∩ positiveIncludes) ∪ includeFiles',
  );
  assert.equal(commitsFetchCount, 1, 'onlyLastCommits (true, true) with positive folders still consults commits');

  // (a) fallback: (true, true) with empty folders + non-empty files -> Files-Only bypasses onlyLastCommits
  commitsFetchCount = 0;
  compareFetchCount = 0;
  const onlyBothOnlyEmptyFolders = await handleMixRequest(
    {
      repo: 'test/repo',
      branch: 'main',
      onlyLastCommits: true,
      includePaths: [],
      includeFiles: ['docs/secret.md'],
      onlyIncludePaths: true,
      onlyIncludeFiles: true,
    },
    'token',
  );
  assert.equal(onlyBothOnlyEmptyFolders.status, 'OK');
  assert.deepEqual(emittedFilePaths(onlyBothOnlyEmptyFolders), ['docs/secret.md']);
  assert.equal(
    commitsFetchCount,
    0,
    'onlyLastCommits (true, true) with empty folders bypasses commits fetch via Files-Only fallback',
  );

  // (b) Files Only (false, true): bypasses includePaths, onlyLastCommits, and .repomixignore
  commitsFetchCount = 0;
  compareFetchCount = 0;
  const onlyFilesOnly = await handleMixRequest(
    {
      repo: 'test/repo',
      branch: 'main',
      onlyLastCommits: true,
      includePaths: ['src/', 'absent-folder/'],
      includeFiles: ['docs/secret.md', 'absent-file.ts'],
      onlyIncludePaths: false,
      onlyIncludeFiles: true,
    },
    'token',
  );
  assert.equal(onlyFilesOnly.status, 'OK');
  assert.deepEqual(
    emittedFilePaths(onlyFilesOnly),
    ['docs/secret.md'],
    'onlyLastCommits (false, true): emits strictly includeFiles, bypassing onlyLastCommits and includePaths',
  );
  assert.equal(commitsFetchCount, 0, 'Files-Only skips commits fetch completely');
  assert.equal(compareFetchCount, 0, 'Files-Only skips compare fetch completely');
  assert.deepEqual(
    onlyFilesOnly.missingIncludeFiles,
    ['absent-file.ts'],
    'Files-Only still reports missingIncludeFiles',
  );
  assert.equal(onlyFilesOnly.missingIncludePaths, undefined, 'Files-Only does not report missingIncludePaths');

  // (b) 0-file guard when all requested files in Files-Only are missing
  const filesOnlyZero = await handleMixRequest(
    {
      repo: 'test/repo',
      branch: 'main',
      onlyLastCommits: true,
      includePaths: ['src/'],
      includeFiles: ['nope.ts'],
      onlyIncludePaths: false,
      onlyIncludeFiles: true,
    },
    'token',
  );
  assert.equal(filesOnlyZero.status, 'ERROR', 'Files-Only with zero surviving files triggers 0-file ERROR guard');
  assert.deepEqual(filesOnlyZero.missingIncludeFiles, ['nope.ts']);

  // (c) Folders Only + Additive Files (true, false): existing behavior
  const onlyFoldersOnly = await handleMixRequest(
    {
      repo: 'test/repo',
      branch: 'main',
      onlyLastCommits: true,
      includePaths: ['src/'],
      includeFiles: ['docs/secret.md'],
      onlyIncludePaths: true,
      onlyIncludeFiles: false,
    },
    'token',
  );
  assert.equal(onlyFoldersOnly.status, 'OK');
  assert.deepEqual(
    emittedFilePaths(onlyFoldersOnly),
    ['docs/secret.md', 'src/a.ts'],
    'onlyLastCommits (true, false): intersects onlyPaths with src/ and force-adds docs/secret.md',
  );

  // (d) Both Additive (false, false): union of onlyPaths OR positive includePaths OR includeFiles,
  // AND commit diffs for changed files outside additive folders are preserved.
  const onlyBothAdditive = await handleMixRequest(
    {
      repo: 'test/repo',
      branch: 'main',
      onlyLastCommits: true,
      includeDiffs: true,
      includePaths: ['src/'],
      includeFiles: ['docs/secret.md'],
      onlyIncludePaths: false,
      onlyIncludeFiles: false,
    },
    'token',
  );
  assert.equal(onlyBothAdditive.status, 'OK');
  assert.deepEqual(
    emittedFilePaths(onlyBothAdditive),
    ['docs/secret.md', 'lib/changed.ts', 'src/a.ts', 'src/b.ts'],
    'onlyLastCommits (false, false): unions onlyPaths (lib/changed.ts, src/a.ts) + additive src/ (src/b.ts) + includeFiles (docs/secret.md)',
  );
  assert.ok(
    onlyBothAdditive.xmlContent.includes('lib/changed.ts') &&
      onlyBothAdditive.xmlContent.includes('+new in lib/changed.ts'),
    'onlyLastCommits (false, false) with includeDiffs keeps diff for changed file outside additive folder',
  );

  // (d) Surviving additive folder rescues deleted-only commit delta
  activeCompareFiles = ['deleted/gone.ts'];
  const onlyAdditiveRescuesDeleted = await handleMixRequest(
    {
      repo: 'test/repo',
      branch: 'main',
      onlyLastCommits: true,
      includePaths: ['src/'],
      onlyIncludePaths: false,
      onlyIncludeFiles: false,
    },
    'token',
  );
  assert.equal(
    onlyAdditiveRescuesDeleted.status,
    'OK',
    `onlyLastCommits (false, false) succeeds when additive folder has surviving files even if changed files were deleted: ${onlyAdditiveRescuesDeleted.errorMessage || ''}`,
  );
  assert.deepEqual(emittedFilePaths(onlyAdditiveRescuesDeleted), ['src/a.ts', 'src/b.ts']);
  console.log(
    'PASS: handleMixRequest onlyLastCommits covers all 4 combinations, diff retention, and deleted-delta survival',
  );

  // --- 3b. Per-repo .bridge.json ignoreGlobs (in-stream tar filtering, retroactive purge, explicit override, diff filtering, 0 extra subrequests) ---
  {
    const bridgeTarball = buildTarGz([
      // Appears BEFORE .bridge.json in archive to verify retroactive purge
      { path: 'generated/early.ts', content: 'export const early = 1;\n' },
      { path: 'src/early.snap.ts', content: 'export const snap1 = 1;\n' },
      {
        path: '.bridge.json',
        content: JSON.stringify({
          ignoreGlobs: ['generated/', '*.snap.ts', 'docs/hidden.md'],
        }),
      },
      // Appears AFTER .bridge.json in archive to verify forward purge
      { path: 'generated/late.ts', content: 'export const late = 2;\n' },
      { path: 'src/late.snap.ts', content: 'export const snap2 = 2;\n' },
      { path: 'src/keep.ts', content: 'export const keep = 3;\n' },
      { path: 'docs/hidden.md', content: '# hidden unless explicitly requested\n' },
    ]);

    // Direct scanTarGzipStream check (both forward & retroactive filtering + explicit includeFiles override)
    const directScan = await scanTarGzipStream(toReadableStream(bridgeTarball), [], {
      includeFiles: new Set(['docs/hidden.md']),
    });
    assert.deepEqual(
      directScan.files.map((f) => f.path).sort(),
      ['.bridge.json', 'docs/hidden.md', 'src/keep.ts'],
      '.bridge.json ignoreGlobs must purge both retroactive and forward matches while honoring explicit includeFiles',
    );
    assert.deepEqual(
      directScan.fileTreeEntries.sort(),
      ['.bridge.json', 'docs/hidden.md', 'src/keep.ts'],
      '.bridge.json ignoreGlobs must also filter fileTreeEntries',
    );
    assert.deepEqual(directScan.bridgeIgnoreGlobs, ['generated/', '*.snap.ts', 'docs/hidden.md']);

    // Scoped scan: .bridge.json outside includePaths stays parse-only while still enforcing ignoreGlobs
    const scopedScan = await scanTarGzipStream(toReadableStream(bridgeTarball), ['src/'], {
      onlyIncludePaths: true,
      onlyIncludeFiles: false,
    });
    assert.deepEqual(
      scopedScan.files.map((f) => f.path).sort(),
      ['src/keep.ts'],
      '.bridge.json outside includePaths must remain parse-only and still enforce ignoreGlobs',
    );

    // End-to-end handleMixRequest (normal mode): 0 extra subrequests beyond /tarball/
    activeTarball = bridgeTarball;
    commitsFetchCount = 0;
    compareFetchCount = 0;
    const mixWithBridgeJson = await handleMixRequest(
      {
        repo: 'test/repo',
        branch: 'main',
        includeFiles: ['docs/hidden.md'],
      },
      'token',
    );
    assert.equal(mixWithBridgeJson.status, 'OK');
    assert.deepEqual(emittedFilePaths(mixWithBridgeJson), ['.bridge.json', 'docs/hidden.md', 'src/keep.ts']);
    assert.equal(commitsFetchCount, 0);
    assert.equal(compareFetchCount, 0);

    // End-to-end handleMixRequest (onlyLastCommits + includeDiffs): diffs matching .bridge.json ignoreGlobs are filtered out
    activeCompareFiles = ['src/keep.ts', 'generated/early.ts', 'src/late.snap.ts'];
    const mixDiffFiltered = await handleMixRequest(
      {
        repo: 'test/repo',
        branch: 'main',
        onlyLastCommits: true,
        includeDiffs: true,
      },
      'token',
    );
    assert.equal(mixDiffFiltered.status, 'OK');
    assert.deepEqual(emittedFilePaths(mixDiffFiltered), ['src/keep.ts']);
    assert.ok(mixDiffFiltered.xmlContent.includes('+new in src/keep.ts'));
    assert.equal(mixDiffFiltered.xmlContent.includes('generated/early.ts'), false);
    assert.equal(mixDiffFiltered.xmlContent.includes('src/late.snap.ts'), false);

    // Malformed .bridge.json inside tarball must not crash /api/mix
    activeTarball = buildTarGz([
      { path: '.bridge.json', content: '{ invalid json' },
      { path: 'src/ok.ts', content: 'export const ok = true;\n' },
    ]);
    const malformedMix = await handleMixRequest({ repo: 'test/repo', branch: 'main' }, 'token');
    assert.equal(malformedMix.status, 'OK');
    assert.deepEqual(emittedFilePaths(malformedMix), ['.bridge.json', 'src/ok.ts']);
    console.log(
      'PASS: .bridge.json ignoreGlobs filters tar entries (forward + retroactive) and commit diffs in-stream with 0 extra subrequests',
    );
  }

  // --- 3c. includeFilesRelated (+ Related files under Only these files) ---
  {
    const tenExtraTests = Array.from({ length: 10 }, (_, i) => ({
      path: `tests/test-widgetHandler-${String(i + 1).padStart(2, '0')}.mjs`,
      content: `// related test ${i + 1}\n`,
    }));
    activeTarball = buildTarGz([
      { path: '.repomixignore', content: 'scripts/patches_and_tests/test-widget-ign.mjs\nsrc/pinned.ts\n' },
      { path: 'package.json', content: '{"name":"root"}\n' },
      { path: 'packages/app/package.json', content: '{"name":"app"}\n' },
      { path: 'packages/app/src/widgetHandler.ts', content: 'export const widget = 1;\n' },
      { path: 'packages/app/src/widgetHandler.test.ts', content: '// colocated test\n' },
      { path: 'packages/app/src/unrelated.ts', content: 'export const unrelated = 1;\n' },
      { path: 'shared/helper.ts', content: 'export const helper = 1;\n' },
      { path: 'src/pinned.ts', content: 'export const pinned = 1;\n' },
      { path: 'scripts/patches_and_tests/test-widget-ign.mjs', content: '// ignored conventional test\n' },
      { path: 'node_modules/pkg/index.js', content: 'module.exports = {};\n' },
      ...tenExtraTests,
    ]);

    // Files-Only + includeFilesRelated: loads explicit files + co-located test + ancestor manifests + top-8 conventional tests,
    // keeps .repomixignore parse-only (respected for related tests while bypassed for explicit includeFiles), 0 commit calls.
    commitsFetchCount = 0;
    compareFetchCount = 0;
    const filesOnlyRelated = await handleMixRequest(
      {
        repo: 'test/repo',
        branch: 'main',
        includePaths: ['shared/'],
        onlyIncludePaths: false,
        includeFiles: ['packages/app/src/widgetHandler.ts', 'src/pinned.ts'],
        onlyIncludeFiles: true,
        includeFilesRelated: true,
        onlyLastCommits: true, // Still bypassed by strict Files-Only
      },
      'token',
    );
    assert.equal(filesOnlyRelated.status, 'OK', filesOnlyRelated.errorMessage || 'filesOnlyRelated succeeds');
    assert.equal(commitsFetchCount, 0, 'Files-Only + includeFilesRelated skips commits API');
    assert.equal(compareFetchCount, 0, 'Files-Only + includeFilesRelated skips compare API');
    const filesOnlyPaths = emittedFilePaths(filesOnlyRelated);
    assert.ok(filesOnlyPaths.includes('packages/app/src/widgetHandler.ts'), 'keeps explicit widgetHandler.ts');
    assert.ok(filesOnlyPaths.includes('src/pinned.ts'), 'explicit includeFile bypasses .repomixignore');
    assert.ok(filesOnlyPaths.includes('packages/app/src/widgetHandler.test.ts'), 'includes co-located test');
    assert.ok(filesOnlyPaths.includes('packages/app/package.json'), 'includes ancestor package.json');
    assert.ok(filesOnlyPaths.includes('package.json'), 'includes root package.json');
    assert.equal(filesOnlyPaths.includes('packages/app/src/unrelated.ts'), false, 'omits unrelated source file');
    assert.equal(filesOnlyPaths.includes('shared/helper.ts'), false, 'omits additive folder file in Files-Only');
    assert.equal(filesOnlyPaths.includes('.repomixignore'), false, '.repomixignore stays parse-only');
    assert.equal(
      filesOnlyPaths.includes('scripts/patches_and_tests/test-widget-ign.mjs'),
      false,
      '.repomixignore excludes matched related test',
    );
    const survivingConventional = tenExtraTests.filter((t) => filesOnlyPaths.includes(t.path));
    assert.equal(survivingConventional.length, 8, 'caps conventional related tests at MAX_RELATED_TEST_FILES=8');
    assert.equal(filesOnlyRelated.stats.relatedFileCount, 11, 'counts 3 direct related + 8 conventional tests');

    // Union mode (onlyIncludePaths=true, onlyIncludeFiles=true, non-empty includePaths) + includeFilesRelated=true
    const unionRelated = await handleMixRequest(
      {
        repo: 'test/repo',
        branch: 'main',
        includePaths: ['shared/'],
        onlyIncludePaths: true,
        includeFiles: ['packages/app/src/widgetHandler.ts'],
        onlyIncludeFiles: true,
        includeFilesRelated: true,
      },
      'token',
    );
    assert.equal(unionRelated.status, 'OK', unionRelated.errorMessage || 'unionRelated succeeds');
    const unionPaths = emittedFilePaths(unionRelated);
    assert.ok(unionPaths.includes('shared/helper.ts'), 'Union keeps positive includePaths files');
    assert.ok(unionPaths.includes('packages/app/src/widgetHandler.ts'), 'Union keeps explicit includeFiles');
    assert.ok(
      unionPaths.includes('packages/app/src/widgetHandler.test.ts'),
      'Union + includeFilesRelated includes related test outside includePaths',
    );
    assert.ok(unionPaths.includes('package.json'), 'Union + includeFilesRelated includes root manifest');
    assert.equal(unionPaths.includes('packages/app/src/unrelated.ts'), false, 'Union omits unrelated file');

    // No-op when onlyIncludeFiles is false
    const additiveNoRelated = await handleMixRequest(
      {
        repo: 'test/repo',
        branch: 'main',
        includePaths: ['shared/'],
        onlyIncludePaths: true,
        includeFiles: ['packages/app/src/widgetHandler.ts'],
        onlyIncludeFiles: false,
        includeFilesRelated: true,
      },
      'token',
    );
    assert.equal(additiveNoRelated.status, 'OK');
    assert.deepEqual(
      emittedFilePaths(additiveNoRelated),
      ['packages/app/src/widgetHandler.ts', 'shared/helper.ts'],
      'includeFilesRelated has no effect when onlyIncludeFiles is false',
    );
    assert.equal(additiveNoRelated.stats.relatedFileCount, undefined);
    console.log(
      'PASS: handleMixRequest includeFilesRelated covers Files-Only, Union mode, .repomixignore isolation, and 8-test cap',
    );
  }
} finally {
  globalThis.fetch = realFetch;
}

// --- 4. HUD storage, requestRepoMix, config bindings, and DOM wiring ---
const storageUrl = await bundleUrl('packages/userscript-hud/src/services/storage.ts');
const { loadHudConfig, saveHudConfig, DEFAULT_HUD_CONFIG } = await import(storageUrl);

function installStorage(initial = {}) {
  const store = new Map(Object.entries(initial));
  globalThis.GM_getValue = (key) => store.get(key);
  globalThis.GM_setValue = (key, value) => store.set(key, value);
  return store;
}

{
  const store = installStorage();
  assert.equal(DEFAULT_HUD_CONFIG.onlyIncludePaths, true, 'DEFAULT_HUD_CONFIG.onlyIncludePaths defaults to true');
  assert.equal(DEFAULT_HUD_CONFIG.onlyIncludeFiles, false, 'DEFAULT_HUD_CONFIG.onlyIncludeFiles defaults to false');
  assert.equal(
    DEFAULT_HUD_CONFIG.includeFilesRelated,
    false,
    'DEFAULT_HUD_CONFIG.includeFilesRelated defaults to false',
  );

  const initial = loadHudConfig();
  assert.equal(initial.onlyIncludePaths, true, 'fresh storage loads onlyIncludePaths=true');
  assert.equal(initial.onlyIncludeFiles, false, 'fresh storage loads onlyIncludeFiles=false');
  assert.equal(initial.includeFilesRelated, false, 'fresh storage loads includeFilesRelated=false');

  const saved = saveHudConfig({
    onlyIncludePaths: false,
    onlyIncludeFiles: true,
    includeFilesRelated: true,
  });
  assert.equal(saved.onlyIncludePaths, false);
  assert.equal(saved.onlyIncludeFiles, true);
  assert.equal(saved.includeFilesRelated, true);
  assert.equal(store.get('only_include_paths'), 'false', 'persists only_include_paths storage key');
  assert.equal(store.get('only_include_files'), 'true', 'persists only_include_files storage key');
  assert.equal(store.get('include_files_related'), 'true', 'persists include_files_related storage key');

  const reloaded = loadHudConfig();
  assert.equal(reloaded.onlyIncludePaths, false);
  assert.equal(reloaded.onlyIncludeFiles, true);
  assert.equal(reloaded.includeFilesRelated, true);
  console.log(
    'PASS: HUD storage round-trips only_include_paths (default true), only_include_files (default false), and include_files_related (default false)',
  );
}

{
  const workerClientUrl = await bundleUrl('packages/userscript-hud/src/services/workerClient.ts');
  const { requestRepoMix } = await import(workerClientUrl);

  const capturedPayloads = [];
  const origFetch = globalThis.fetch;
  const origGmXhr = globalThis.GM_xmlhttpRequest;
  delete globalThis.GM_xmlhttpRequest;
  globalThis.fetch = async (_url, init) => {
    capturedPayloads.push(JSON.parse(init.body));
    return new Response(
      JSON.stringify({
        status: 'OK',
        headOid: HEAD_OID,
        xmlContent: '<x/>',
        stats: { fileCount: 1, estimatedTokens: 1 },
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  try {
    await requestRepoMix({
      ...DEFAULT_HUD_CONFIG,
      workerUrl: 'https://worker.example',
      repo: 'owner/repo',
      onlyIncludePaths: false,
      onlyIncludeFiles: true,
      includeFilesRelated: true,
      includeFiles: ['README.md'],
    });
    assert.equal(capturedPayloads.at(-1).onlyIncludePaths, false, 'requestRepoMix forwards cfg.onlyIncludePaths');
    assert.equal(capturedPayloads.at(-1).onlyIncludeFiles, true, 'requestRepoMix forwards cfg.onlyIncludeFiles');
    assert.equal(
      capturedPayloads.at(-1).includeFilesRelated,
      true,
      'requestRepoMix forwards cfg.includeFilesRelated when onlyIncludeFiles is true',
    );

    await requestRepoMix(
      {
        ...DEFAULT_HUD_CONFIG,
        workerUrl: 'https://worker.example',
        repo: 'owner/repo',
        onlyIncludePaths: false,
        onlyIncludeFiles: true,
        includeFilesRelated: true,
      },
      { onlyIncludePaths: true, onlyIncludeFiles: false },
    );
    assert.equal(capturedPayloads.at(-1).onlyIncludePaths, true, 'explicit req.onlyIncludePaths overrides cfg');
    assert.equal(capturedPayloads.at(-1).onlyIncludeFiles, false, 'explicit req.onlyIncludeFiles overrides cfg');
    assert.equal(
      capturedPayloads.at(-1).includeFilesRelated,
      undefined,
      'requestRepoMix omits includeFilesRelated when onlyIncludeFiles is false',
    );

    const partialCfg = {
      ...DEFAULT_HUD_CONFIG,
      workerUrl: 'https://worker.example',
      repo: 'owner/repo',
    };
    delete partialCfg.onlyIncludePaths;
    delete partialCfg.onlyIncludeFiles;
    delete partialCfg.includeFilesRelated;
    await requestRepoMix(partialCfg);
    assert.equal(capturedPayloads.at(-1).onlyIncludePaths, true, 'partial cfg defaults onlyIncludePaths to true');
    assert.equal(capturedPayloads.at(-1).onlyIncludeFiles, false, 'partial cfg defaults onlyIncludeFiles to false');
    assert.equal(
      capturedPayloads.at(-1).includeFilesRelated,
      undefined,
      'partial cfg omits includeFilesRelated when onlyIncludeFiles defaults false',
    );
  } finally {
    globalThis.fetch = origFetch;
    if (origGmXhr !== undefined) globalThis.GM_xmlhttpRequest = origGmXhr;
  }
  console.log('PASS: requestRepoMix forwards onlyIncludePaths & onlyIncludeFiles with override and default fallbacks');
}

{
  // Interactive binding test for hudConfigBindings: persistence + live warning tooltip
  const bindingsUrl = await bundleUrl('packages/userscript-hud/src/ui/hudConfigBindings.ts');
  const { bindHudConfigInputs } = await import(bindingsUrl);

  const store = installStorage();
  const makeClassList = () => {
    const set = new Set();
    return {
      add: (c) => set.add(c),
      remove: (c) => set.delete(c),
      toggle: (c, force) =>
        force === undefined ? (set.has(c) ? set.delete(c) : set.add(c)) : force ? set.add(c) : set.delete(c),
      contains: (c) => set.has(c),
    };
  };
  const makeInput = (value = '') => ({
    value,
    checked: false,
    disabled: false,
    title: '',
    style: {},
    classList: makeClassList(),
    listeners: new Map(),
    addEventListener(type, fn) {
      const list = this.listeners.get(type) || [];
      list.push(fn);
      this.listeners.set(type, list);
    },
    emit(type) {
      for (const fn of this.listeners.get(type) || []) fn();
    },
  });

  const config = loadHudConfig();
  const dom = {
    workerUrlInput: makeInput(config.workerUrl),
    secretInput: makeInput(config.workerSecret),
    repoInput: makeInput(config.repo),
    ownerInput: makeInput(config.owner),
    inputCombo: makeInput(),
    trigger: makeInput(),
    branchInput: makeInput(config.branch),
    targetBranchInput: makeInput(config.targetBranch),
    includePathsInput: makeInput('src/'),
    onlyIncludePathsCheck: Object.assign(makeInput(), { checked: true }),
    onlyIncludePathsLabel: makeInput(),
    includeFilesInput: makeInput(''),
    onlyIncludeFilesCheck: Object.assign(makeInput(), { checked: false }),
    onlyIncludeFilesLabel: makeInput(),
    includeFilesRelatedCheck: Object.assign(makeInput(), { checked: false }),
    includeFilesRelatedLabel: makeInput(),
    maxChunkCharsInput: makeInput('100000'),
    recentCommitsCheck: makeInput(),
    onlyLastCommitsCheck: makeInput(),
    lastCommitsCountInput: makeInput('5'),
    includeDiffsCheck: makeInput(),
    includeDiffsLabel: makeInput(),
    includeRelatedFilesCheck: makeInput(),
    includeRelatedFilesLabel: makeInput(),
    disableRepomixIgnoreCheck: makeInput(),
    disableRepomixIgnoreLabel: makeInput(),
    disableRepomixIgnoreCfCheck: makeInput(),
    disableRepomixIgnoreCfLabel: makeInput(),
  };

  bindHudConfigInputs({
    dom,
    config,
    state: { headOid: null, targetHeadOid: null, targetHeadBranch: null },
    resetPatchOidState: () => {},
    clearTargetOidState: () => {},
    renderState: () => {},
  });

  // Initially unchecked: no warning class, + Related files disabled
  assert.equal(
    dom.onlyIncludeFilesLabel.classList.contains('warning'),
    false,
    'no warning when Only these files is unchecked',
  );
  assert.equal(
    dom.includeFilesRelatedCheck.disabled,
    true,
    '+ Related files checkbox disabled while Only these files is unchecked',
  );
  assert.equal(
    dom.includeFilesRelatedLabel.classList.contains('disabled'),
    true,
    '+ Related files label has disabled class while Only these files is unchecked',
  );
  assert.match(
    dom.onlyIncludePathsLabel.title,
    /Exclusive folder filter/,
    'initial Only these folders tooltip reflects exclusive mode',
  );

  // Check Only these files while Additional Files is empty -> warning class + empty warning tooltip, + Related files enabled
  dom.onlyIncludeFilesCheck.checked = true;
  dom.onlyIncludeFilesCheck.onchange();
  assert.equal(config.onlyIncludeFiles, true, 'checking Only these files updates config');
  assert.equal(store.get('only_include_files'), 'true', 'checking Only these files persists storage');
  assert.equal(
    dom.includeFilesRelatedCheck.disabled,
    false,
    '+ Related files enabled when Only these files is checked',
  );
  assert.equal(dom.includeFilesRelatedLabel.classList.contains('disabled'), false);
  assert.equal(
    dom.onlyIncludeFilesLabel.classList.contains('warning'),
    true,
    'empty Additional Files triggers warning highlight',
  );
  assert.match(
    dom.onlyIncludeFilesLabel.title,
    /Additional Files is empty/,
    'tooltip warns when Additional Files is empty',
  );

  // Check + Related files -> persists and highlights warning if Additional Files still empty
  dom.includeFilesRelatedCheck.checked = true;
  dom.includeFilesRelatedCheck.onchange();
  assert.equal(config.includeFilesRelated, true, 'checking + Related files updates config');
  assert.equal(store.get('include_files_related'), 'true', 'checking + Related files persists storage');
  assert.equal(dom.includeFilesRelatedLabel.classList.contains('warning'), true);

  // Typing a path into Additional Files clears warning live
  dom.includeFilesInput.value = 'README.md';
  dom.includeFilesInput.emit('input');
  assert.equal(
    dom.onlyIncludeFilesLabel.classList.contains('warning'),
    false,
    'typing a file path clears warning live',
  );
  assert.equal(dom.includeFilesRelatedLabel.classList.contains('warning'), false);
  assert.match(dom.onlyIncludeFilesLabel.title, /Union mode/, 'Both-Only tooltip explains Union mode');
  assert.match(
    dom.includeFilesRelatedLabel.title,
    /Also includes co-located tests/,
    'active + Related files tooltip explains expansion',
  );

  // Uncheck Only these folders -> Files-Only tooltip + persistence
  dom.onlyIncludePathsCheck.checked = false;
  dom.onlyIncludePathsCheck.onchange();
  assert.equal(config.onlyIncludePaths, false);
  assert.equal(store.get('only_include_paths'), 'false');
  assert.match(
    dom.onlyIncludePathsLabel.title,
    /Additive folders/,
    'unchecked Only these folders tooltip explains additive mode',
  );
  assert.match(dom.onlyIncludeFilesLabel.title, /Files-only mode/, 'Files-Only tooltip explains exclusive files mode');

  console.log('PASS: bindHudConfigInputs persists both checkboxes and toggles dynamic/warning tooltips live');
}

{
  // Static Trusted-Types & HUD DOM wiring checks
  const sectionsSource = fs.readFileSync(path.join(ROOT, 'packages/userscript-hud/src/ui/hudDomSections.ts'), 'utf8');
  const stylesSource = fs.readFileSync(path.join(ROOT, 'packages/userscript-hud/src/ui/hudStylesAndDom.ts'), 'utf8');
  assert.ok(sectionsSource.includes('Only these folders'), 'hudDomSections renders Only these folders checkbox');
  assert.ok(sectionsSource.includes('Only these files'), 'hudDomSections renders Only these files checkbox');
  assert.ok(sectionsSource.includes('+ Related files'), 'hudDomSections renders + Related files checkbox');
  assert.equal(sectionsSource.includes('innerHTML'), false, 'hudDomSections stays Trusted-Types safe (zero innerHTML)');
  assert.ok(stylesSource.includes('.hud-label-row'), 'hudStylesAndDom defines inline .hud-label-row layout');
  assert.ok(stylesSource.includes('.hud-inline-checks-group'), 'hudStylesAndDom defines .hud-inline-checks-group');
  assert.ok(
    stylesSource.includes('.hud-inline-check.warning'),
    'hudStylesAndDom defines warning state for empty Additional Files',
  );
  console.log('PASS: HUD DOM sections and styles enforce inline checkboxes without innerHTML');
}

console.log('RepoMix scope modes (onlyIncludePaths x onlyIncludeFiles) contract: PASS');

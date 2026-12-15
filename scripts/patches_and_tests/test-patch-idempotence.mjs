import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveEsbuild } from './ts-loader.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const esbuild = resolveEsbuild(ROOT);

const build = await esbuild.build({
  entryPoints: [path.join(ROOT, 'packages/edge-worker/src/modules/patchInMemory.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
  plugins: [
    {
      name: 'mock-github-and-linter',
      setup(b) {
        b.onResolve({ filter: /\.\.\/utils\/github$/ }, () => ({
          path: 'github-mocks',
          namespace: 'test-mock',
        }));
        b.onLoad({ filter: /^github-mocks$/, namespace: 'test-mock' }, () => ({
          contents: `
          export class BranchNotFoundError extends Error {}
          const unused = () => { throw new Error('github mock not expected in this suite'); };
          export const parseRepoOwner = unused;
          export const getBranchHeadOid = unused;
          export const createBranchRef = unused;
          export const fetchMultipleFilesViaGraphQL = unused;
          export const createCommitOnBranch = unused;
        `,
          loader: 'js',
        }));
        b.onResolve({ filter: /(^|\/)linter$/ }, () => ({
          path: 'linter-mock',
          namespace: 'test-mock',
        }));
        b.onLoad({ filter: /^linter-mock$/, namespace: 'test-mock' }, () => ({
          contents: 'export async function runPreflightLinter() { return []; }',
          loader: 'js',
        }));
      },
    },
  ],
});

const moduleUrl = `data:text/javascript;base64,${Buffer.from(build.outputFiles[0].text).toString('base64')}`;
const {
  AmbiguousSearchMatchError,
  applyPatchesInMemory,
  isInsertStyleBlockApplied,
  isAlreadyAppliedReplacement,
  MIN_ALREADY_APPLIED_REPLACE_CHARS,
} = await import(moduleUrl);

const searchReplaceBuild = await esbuild.build({
  entryPoints: [path.join(ROOT, 'packages/edge-worker/src/modules/searchReplace.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});
const { applySearchReplace } = await import(
  `data:text/javascript;base64,${Buffer.from(searchReplaceBuild.outputFiles[0].text).toString('base64')}`
);

const v1AdapterBuild = await esbuild.build({
  entryPoints: [path.join(ROOT, 'packages/edge-worker/src/modules/v1PatchAdapter.ts')],
  bundle: true,
  write: false,
  format: 'esm',
  platform: 'node',
});
const { fileChangeNeedsExistingContent, resolveFileContent } = await import(
  `data:text/javascript;base64,${Buffer.from(v1AdapterBuild.outputFiles[0].text).toString('base64')}`
);

const FILE = 'src/store/example.ts';
const noLint = () => [];

async function apply(content, blocks) {
  return applyPatchesInMemory([{ path: FILE, action: 'modify', blocks }], { [FILE]: content }, undefined, noLint);
}

const count = (haystack, needle) => haystack.split(needle).length - 1;

const ANCHOR = ['    if (data.theme) {', '      baseSettings = data.theme;', '    }'].join('\n');
const SOCIAL_LINE = '      set({ socialLinks: data.socialLinks });';
const INSERT_STYLE = {
  search: ANCHOR,
  replace: [ANCHOR, '    if (data.socialLinks && data.socialLinks.length > 0) {', SOCIAL_LINE, '    }'].join('\n'),
};
const BASE = ['function run(data) {', ANCHOR, '}', ''].join('\n');

// 1. Insert-style block: applying it twice must not duplicate the inserted lines.
assert.equal(
  isInsertStyleBlockApplied(BASE, INSERT_STYLE),
  false,
  'fresh content must not be treated as already patched',
);

const first = await apply(BASE, [INSERT_STYLE]);
assert.equal(first.errors.length, 0, 'first application must not report errors');
assert.equal(first.hasEffectiveChanges, true, 'first application must change the file');
const patched = first.additions[0].content;
assert.equal(count(patched, SOCIAL_LINE), 1, 'first application inserts the block exactly once');

const second = await apply(patched, [INSERT_STYLE]);
assert.equal(second.errors.length, 0, 're-application must not report errors');
assert.equal(
  second.hasEffectiveChanges,
  false,
  're-applying an insert-style patch must be a no-op (NO_CHANGES_NEEDED)',
);
assert.equal(second.additions.length, 0, 're-application must not produce an addition');
assert.equal(count(patched, SOCIAL_LINE), 1, 'committed content stays deduplicated');

// 2. Replace-style blocks keep their previous idempotency behaviour.
const REPLACE_STYLE = {
  search: ANCHOR,
  replace: ANCHOR.replace('= data.theme;', '= { ...data.theme };'),
};
const replaceFirst = await apply(BASE, [REPLACE_STYLE]);
assert.equal(replaceFirst.hasEffectiveChanges, true, 'replace-style applies on fresh content');
const replaceSecond = await apply(replaceFirst.additions[0].content, [REPLACE_STYLE]);
assert.equal(replaceSecond.errors.length, 0, 'replace-style re-application stays error-free');
assert.equal(replaceSecond.hasEffectiveChanges, false, 'replace-style re-application is a no-op');

// 3. A replace-style block whose replacement text already exists elsewhere in the
//    file must still be applied (no false-positive skip).
const coincidence = ['const a = 1;', '// const a = 2;', ''].join('\n');
const coincidencePatch = { search: 'const a = 1;', replace: 'const a = 2;' };
const coincidenceRun = await apply(coincidence, [coincidencePatch]);
assert.equal(
  coincidenceRun.hasEffectiveChanges,
  true,
  'replace-style blocks are not skipped because of an unrelated identical string',
);
assert.ok(
  coincidenceRun.additions[0].content.startsWith('const a = 2;'),
  'replace-style block is applied at its anchor',
);

// 4. Mixed queue: an already applied block plus a new one applies only the new one.
const SECOND_BLOCK = {
  search: [SOCIAL_LINE, '    }'].join('\n'),
  replace: [SOCIAL_LINE, '    }', '    runSideEffect(data);'].join('\n'),
};
const mixed = await apply(patched, [INSERT_STYLE, SECOND_BLOCK]);
assert.equal(mixed.errors.length, 0, 'mixed queue stays error-free');
assert.equal(mixed.hasEffectiveChanges, true, 'mixed queue still applies the pending block');
const mixedContent = mixed.additions[0].content;
assert.equal(count(mixedContent, SOCIAL_LINE), 1, 'already applied block is not duplicated');
assert.equal(count(mixedContent, 'runSideEffect(data);'), 1, 'pending block is applied once');

// 5. A failed search whose replacement text merely coincides with existing content
//    must be reported instead of being silently treated as "already applied".
const ambiguous = ['const flag = true;', "const marker = 'x';", ''].join('\n');
const ambiguousRun = await apply(ambiguous, [{ search: 'const missing = 1;', replace: 'x' }]);
assert.equal(ambiguousRun.errors.length, 1, 'a generic replacement is not proof of an applied patch');
assert.match(ambiguousRun.errors[0].message, /could not be resolved/i);
assert.equal(ambiguousRun.hasEffectiveChanges, false);

// 6. A specific replacement keeps the legitimate replay idempotent.
const specificContent = ['if (ready) {', '  run();', '}', ''].join('\n');
const specificReplay = await apply(specificContent, [
  {
    search: ['if (ready) {', '  start();', '}'].join('\n'),
    replace: ['if (ready) {', '  run();', '}'].join('\n'),
  },
]);
assert.equal(specificReplay.errors.length, 0, 'a committed replacement stays error-free');
assert.equal(specificReplay.hasEffectiveChanges, false, 'a committed replacement stays a no-op');

// 7. Boundary of the marker heuristic.
assert.equal(MIN_ALREADY_APPLIED_REPLACE_CHARS, 8);
assert.equal(isAlreadyAppliedReplacement('const x = 1;', 'x'), false, 'a one-character marker is not trusted');
assert.equal(isAlreadyAppliedReplacement('const x = 1;', 'const x = 1;'), true, 'a full statement is trusted');
assert.equal(
  isAlreadyAppliedReplacement('const x = 1;', '  con st  '),
  false,
  'whitespace does not inflate the marker',
);

// 8. Two modify operations on the same file chain sequentially inside one call.
const chained = await applyPatchesInMemory(
  [
    { path: FILE, action: 'modify', blocks: [INSERT_STYLE] },
    {
      path: FILE,
      action: 'modify',
      blocks: [
        {
          search: SOCIAL_LINE,
          replace: [SOCIAL_LINE, '      set({ chained: true });'].join('\n'),
        },
      ],
    },
  ],
  { [FILE]: BASE },
  undefined,
  noLint,
);
assert.equal(chained.errors.length, 0, 'chained modify operations must not report errors');
assert.equal(chained.hasEffectiveChanges, true, 'chained modify operations change the file');
assert.equal(chained.additions.length, 1, 'chained modify operations produce exactly one addition');
assert.equal(count(chained.additions[0].content, SOCIAL_LINE), 1, 'chained insert-style block is not duplicated');
assert.ok(
  chained.additions[0].content.includes('set({ chained: true });'),
  'second operation anchors on first operation output',
);

// 9. An empty search string is rejected before any patching happens.
const emptySearch = await apply(BASE, [{ search: '', replace: 'const invalid = true;' }]);
assert.ok(emptySearch.errors.length > 0, 'empty search string produces a SEARCH_REPLACE error');
assert.match(emptySearch.errors[0].message, /non-empty string/i);
assert.equal(emptySearch.hasEffectiveChanges, false, 'empty search does not report effective changes');
assert.equal(emptySearch.additions.length, 0, 'empty search does not produce an addition');

// 10. Three modify operations on the same file collapse into one addition with all changes.
const threeOps = await applyPatchesInMemory(
  [
    { path: FILE, action: 'modify', blocks: [INSERT_STYLE] },
    {
      path: FILE,
      action: 'modify',
      blocks: [
        {
          search: SOCIAL_LINE,
          replace: [SOCIAL_LINE, '      set({ second: true });'].join('\n'),
        },
      ],
    },
    {
      path: FILE,
      action: 'modify',
      blocks: [
        {
          search: 'function run(data) {',
          replace: ['function run(data) {', '  const prepared = true;'].join('\n'),
        },
      ],
    },
  ],
  { [FILE]: BASE },
  undefined,
  noLint,
);
assert.equal(threeOps.errors.length, 0, 'three chained modify operations stay error-free');
assert.equal(threeOps.additions.length, 1, 'three chained operations produce exactly one addition');
const threeOpsContent = threeOps.additions[0].content;
assert.equal(count(threeOpsContent, SOCIAL_LINE), 1, 'social line is inserted exactly once');
assert.ok(threeOpsContent.includes('set({ second: true });'), 'second operation is present');
assert.ok(threeOpsContent.includes('const prepared = true;'), 'third operation is present');

// 11. Normal (.ts) files normalize CRLF->LF cleanly and idempotently, while *.bat/*.cmd preserve CRLF.
const toCrlf = (s) => s.replace(/\r?\n/g, '\r\n');
const BAT_FILE = 'scripts/deploy.bat';
const CMD_FILE = 'scripts/setup.cmd';

const crlfReplacePatched = toCrlf(replaceFirst.additions[0].content);
assert.equal(
  isAlreadyAppliedReplacement(crlfReplacePatched, REPLACE_STYLE.replace),
  true,
  'isAlreadyAppliedReplacement matches LF replace against CRLF content',
);
const crlfReplaceReplay = await apply(crlfReplacePatched, [REPLACE_STYLE]);
assert.equal(crlfReplaceReplay.errors.length, 0, 'CRLF .ts replace-style replay stays error-free');
assert.equal(
  crlfReplaceReplay.hasEffectiveChanges,
  true,
  'CRLF .ts replace-style replay normalizes existing CRLF file to LF',
);
assert.equal(
  crlfReplaceReplay.additions[0].content,
  replaceFirst.additions[0].content,
  'normalized .ts output matches LF replace output',
);
assert.equal(crlfReplaceReplay.additions[0].content.includes('\r'), false, 'normalized .ts output has zero CR');
const crlfReplaceSecondReplay = await apply(crlfReplaceReplay.additions[0].content, [REPLACE_STYLE]);
assert.equal(crlfReplaceSecondReplay.errors.length, 0);
assert.equal(crlfReplaceSecondReplay.hasEffectiveChanges, false, 'LF-normalized .ts replay is a no-op');

const crlfPatched = toCrlf(patched);
assert.equal(
  isInsertStyleBlockApplied(crlfPatched, INSERT_STYLE),
  true,
  'isInsertStyleBlockApplied matches LF insert block against CRLF content',
);
const crlfInsertReplay = await apply(crlfPatched, [INSERT_STYLE]);
assert.equal(crlfInsertReplay.errors.length, 0, 'CRLF .ts insert-style replay stays error-free');
assert.equal(
  crlfInsertReplay.hasEffectiveChanges,
  true,
  'CRLF .ts insert-style replay normalizes existing CRLF file to LF',
);
assert.equal(crlfInsertReplay.additions[0].content, patched, 'normalized .ts insert output matches LF patched');
assert.equal(
  count(crlfInsertReplay.additions[0].content, SOCIAL_LINE),
  1,
  'CRLF insert-style replay does not duplicate lines',
);
const crlfInsertSecondReplay = await apply(crlfInsertReplay.additions[0].content, [INSERT_STYLE]);
assert.equal(crlfInsertSecondReplay.errors.length, 0);
assert.equal(crlfInsertSecondReplay.hasEffectiveChanges, false, 'LF-normalized .ts insert replay is a no-op');

const batReplaceFirst = await applyPatchesInMemory(
  [{ path: BAT_FILE, action: 'modify', blocks: [REPLACE_STYLE] }],
  { [BAT_FILE]: toCrlf(BASE) },
  undefined,
  noLint,
);
assert.equal(batReplaceFirst.errors.length, 0);
assert.equal(batReplaceFirst.additions[0].content, crlfReplacePatched, '.bat patch preserves CRLF');
assert.equal(
  batReplaceFirst.additions[0].content.replace(/\r\n/g, '').includes('\n'),
  false,
  '.bat output has zero stray LF',
);
const batReplaceReplay = await applyPatchesInMemory(
  [{ path: BAT_FILE, action: 'modify', blocks: [REPLACE_STYLE] }],
  { [BAT_FILE]: crlfReplacePatched },
  undefined,
  noLint,
);
assert.equal(batReplaceReplay.errors.length, 0);
assert.equal(batReplaceReplay.hasEffectiveChanges, false, '.bat CRLF replay stays immediately idempotent');

const batInsertFirst = await applyPatchesInMemory(
  [{ path: BAT_FILE, action: 'modify', blocks: [INSERT_STYLE] }],
  { [BAT_FILE]: toCrlf(BASE) },
  undefined,
  noLint,
);
assert.equal(batInsertFirst.errors.length, 0);
assert.equal(batInsertFirst.additions[0].content, crlfPatched, '.bat insert patch preserves CRLF');
const batInsertReplay = await applyPatchesInMemory(
  [{ path: BAT_FILE, action: 'modify', blocks: [INSERT_STYLE] }],
  { [BAT_FILE]: crlfPatched },
  undefined,
  noLint,
);
assert.equal(batInsertReplay.errors.length, 0);
assert.equal(batInsertReplay.hasEffectiveChanges, false, '.bat CRLF insert replay stays immediately idempotent');

// 12. Ambiguous SEARCH/REPLACE blocks matching > 1 time are rejected across all 3 tiers
//     with AmbiguousSearchMatchError carrying 1-based line numbers and bypassing idempotency.
{
  // Tier 1: exact multi-match
  const dupExact = ['function a() {', '  return value;', '}', 'function b() {', '  return value;', '}'].join('\n');
  assert.throws(
    () => applySearchReplace(dupExact, '  return value;', '  return nextValue;', FILE),
    (err) =>
      err?.name === 'AmbiguousSearchMatchError' &&
      err.matchCount === 2 &&
      err.matchLines.length === 2 &&
      err.matchLines[0] === 2 &&
      err.matchLines[1] === 5 &&
      /matched 2 times \(lines 2, 5\)/i.test(err.message),
    'Tier 1 exact duplicate match throws AmbiguousSearchMatchError with exact 1-based lines',
  );

  // Even if the replacement already exists elsewhere in the file (>= 8 non-ws chars),
  // an ambiguous search block must NEVER collapse into NO_CHANGES_NEEDED.
  const dupWithExistingReplacement = [
    'const target = computeValue();',
    'const alreadyHere = computeUpdatedValue();',
    'const target = computeValue();',
  ].join('\n');
  const ambigExactRes = await apply(dupWithExistingReplacement, [
    { search: 'const target = computeValue();', replace: 'const alreadyHere = computeUpdatedValue();' },
  ]);
  assert.equal(ambigExactRes.errors.length, 1, 'ambiguous Tier 1 block reports an error');
  assert.equal(ambigExactRes.errors[0].stage, 'SEARCH_REPLACE');
  assert.equal(ambigExactRes.errors[0].line, 1, 'reports first match line on error');
  assert.equal(ambigExactRes.errors[0].actualLineStart, 1, 'sets actualLineStart to first match line');
  assert.match(ambigExactRes.errors[0].message, /matched 2 times \(lines 1, 3\)/i);
  assert.equal(ambigExactRes.hasEffectiveChanges, false, 'ambiguous block never mutates file');
  assert.equal(ambigExactRes.additions.length, 0);

  // Tier 2: CRLF file with LF search snippet matching multiple times
  const dupCrlf = ['const x = 1;', 'if (ready) {', '  run();', '}', 'if (ready) {', '  run();', '}'].join('\r\n');
  const ambigTier2 = await apply(dupCrlf, [
    { search: 'if (ready) {\n  run();\n}', replace: 'if (ready) {\n  runSafely();\n}' },
  ]);
  assert.equal(ambigTier2.errors.length, 1, 'ambiguous Tier 2 CRLF->LF block fails');
  assert.equal(ambigTier2.errors[0].line, 2);
  assert.match(ambigTier2.errors[0].message, /matched 2 times \(lines 2, 5\)/i);
  assert.equal(ambigTier2.hasEffectiveChanges, false);

  // Tier 3: trimmed-line match with differing indentation matching multiple times
  const dupTrimmed = [
    'function one() {',
    '    const count = 1;',
    '    return count;',
    '}',
    'function two() {',
    '\t\tconst count = 1;',
    '\t\treturn count;',
    '}',
  ].join('\n');
  const ambigTier3 = await apply(dupTrimmed, [
    { search: 'const count = 1;\nreturn count;', replace: 'const count = 2;\nreturn count;' },
  ]);
  assert.equal(ambigTier3.errors.length, 1, 'ambiguous Tier 3 trimmed block fails');
  assert.equal(ambigTier3.errors[0].line, 2);
  assert.match(ambigTier3.errors[0].message, /matched 2 times \(lines 2, 6\)/i);
  assert.equal(ambigTier3.hasEffectiveChanges, false);
  assert.equal(AmbiguousSearchMatchError.name, 'AmbiguousSearchMatchError');
}

// 13. Unified-diff (@@ -a,b +c,d @@) support in V2 applyPatchesInMemory & V1 v1PatchAdapter
{
  const sourceFile = [
    'export const A = 1;',
    'export const B = 2;',
    'export const C = 3;',
    'export const D = 4;',
    'export const E = 5;',
    'export const F = 6;',
    '',
  ].join('\n');

  // 13a. Multi-hunk V2 unifiedDiff
  const multiHunkDiff = [
    '--- a/src/store/example.ts',
    '+++ b/src/store/example.ts',
    '@@ -1,3 +1,4 @@',
    ' export const A = 1;',
    '-export const B = 2;',
    '+export const B = 20;',
    '+export const B2 = 21;',
    ' export const C = 3;',
    '@@ -5,2 +6,2 @@',
    ' export const E = 5;',
    '-export const F = 6;',
    '+export const F = 60;',
  ].join('\n');

  const v2MultiRes = await applyPatchesInMemory(
    [{ path: FILE, action: 'modify', unifiedDiff: multiHunkDiff }],
    { [FILE]: sourceFile },
    undefined,
    noLint,
  );
  assert.equal(v2MultiRes.errors.length, 0, 'multi-hunk V2 unifiedDiff applies cleanly');
  assert.equal(v2MultiRes.hasEffectiveChanges, true);
  assert.equal(
    v2MultiRes.additions[0].content,
    [
      'export const A = 1;',
      'export const B = 20;',
      'export const B2 = 21;',
      'export const C = 3;',
      'export const D = 4;',
      'export const E = 5;',
      'export const F = 60;',
      '',
    ].join('\n'),
  );

  // 13b. Shifted-line hunk (oldStart off by several lines) resolves uniquely
  const shiftedDiff = [
    '@@ -12,3 +12,3 @@',
    ' export const C = 3;',
    '-export const D = 4;',
    '+export const D = 40;',
    ' export const E = 5;',
  ].join('\n');
  const shiftedRes = await applyPatchesInMemory(
    [{ path: FILE, action: 'modify', unifiedDiff: shiftedDiff }],
    { [FILE]: sourceFile },
    undefined,
    noLint,
  );
  assert.equal(shiftedRes.errors.length, 0, 'shifted unique hunk resolves cleanly');
  assert.ok(shiftedRes.additions[0].content.includes('export const D = 40;'));

  // 13c. LF enforcement for normal files (.ts) vs CRLF preservation for *.bat/*.cmd in unifiedDiff
  const crlfSource = sourceFile.replace(/\n/g, '\r\n');
  const crlfTsDiffRes = await applyPatchesInMemory(
    [{ path: FILE, action: 'modify', unifiedDiff: multiHunkDiff }],
    { [FILE]: crlfSource },
    undefined,
    noLint,
  );
  assert.equal(crlfTsDiffRes.errors.length, 0, 'CRLF .ts unifiedDiff applies cleanly');
  assert.equal(crlfTsDiffRes.additions[0].content.includes('\r'), false, 'normalizes .ts CRLF input to pure LF');
  assert.equal(crlfTsDiffRes.additions[0].content, v2MultiRes.additions[0].content, 'matches pure LF output');

  for (const winScriptPath of [BAT_FILE, CMD_FILE]) {
    const crlfWinDiffRes = await applyPatchesInMemory(
      [{ path: winScriptPath, action: 'modify', unifiedDiff: multiHunkDiff }],
      { [winScriptPath]: crlfSource },
      undefined,
      noLint,
    );
    assert.equal(crlfWinDiffRes.errors.length, 0, `${winScriptPath} CRLF unifiedDiff applies cleanly`);
    assert.ok(crlfWinDiffRes.additions[0].content.includes('\r\n'), `${winScriptPath} preserves CRLF line endings`);
    assert.ok(
      !crlfWinDiffRes.additions[0].content.replace(/\r\n/g, '').includes('\n'),
      `${winScriptPath} has zero stray LF lines`,
    );
  }

  // 13d. Ambiguous shifted hunk is rejected with AmbiguousSearchMatchError -> SEARCH_REPLACE error
  const dupHunkTarget = ['const header = 0;', 'const dup = 1;', 'const mid = 2;', 'const dup = 1;', ''].join('\n');
  const ambigHunkDiff = ['@@ -10,1 +10,1 @@', '-const dup = 1;', '+const dup = 9;'].join('\n');
  const ambigHunkRes = await applyPatchesInMemory(
    [{ path: FILE, action: 'modify', unifiedDiff: ambigHunkDiff }],
    { [FILE]: dupHunkTarget },
    undefined,
    noLint,
  );
  assert.equal(ambigHunkRes.errors.length, 1, 'ambiguous unifiedDiff hunk fails');
  assert.equal(ambigHunkRes.errors[0].stage, 'SEARCH_REPLACE');
  assert.equal(ambigHunkRes.errors[0].line, 2);
  assert.match(ambigHunkRes.errors[0].message, /Ambiguous unified diff hunk #1/i);
  assert.match(ambigHunkRes.errors[0].message, /lines 2, 4/i);
  assert.equal(ambigHunkRes.hasEffectiveChanges, false);

  // 13e. LLM placeholder inside unifiedDiff `+` line is rejected
  const placeholderDiff = [
    '@@ -1,3 +1,4 @@',
    ' export const A = 1;',
    '+// ... existing code ...',
    ' export const B = 2;',
    ' export const C = 3;',
  ].join('\n');
  const phDiffRes = await applyPatchesInMemory(
    [{ path: FILE, action: 'modify', unifiedDiff: placeholderDiff }],
    { [FILE]: sourceFile },
    undefined,
    noLint,
  );
  const phCustomErrors = phDiffRes.errors.filter((e) => e.stage === 'CUSTOM_RULE' && /placeholder/i.test(e.message));
  assert.equal(phCustomErrors.length, 1, 'emits exactly one deduplicated CUSTOM_RULE placeholder error');
  assert.equal(phCustomErrors[0].line, 2, 'reports placeholder error at file-relative line 2');
  assert.equal(phDiffRes.hasEffectiveChanges, false);

  // 13f. V1 adapter (fileChangeNeedsExistingContent & resolveFileContent) supports unified diffs
  const v1Input = { path: FILE, diff: multiHunkDiff };
  assert.equal(fileChangeNeedsExistingContent(v1Input), true, 'V1 detects unified diff needs existing content');
  const v1Resolved = await resolveFileContent(v1Input, async () => sourceFile);
  assert.equal(v1Resolved, v2MultiRes.additions[0].content, 'V1 resolveFileContent matches V2 unifiedDiff output');

  await assert.rejects(
    () => resolveFileContent({ path: FILE, diff: placeholderDiff }, async () => sourceFile),
    /Hard Guardrail Rejection/i,
    'V1 rejects LLM placeholders inside unifiedDiff + lines',
  );

  // 13g. Non-ambiguous unifiedDiff hunk mismatch populates line and actualLineStart from hunk.oldStart
  const badHunkDiff = [
    '@@ -12,2 +12,2 @@',
    ' export const NON_EXISTENT_A = 999;',
    '-export const NON_EXISTENT_B = 888;',
    '+export const NON_EXISTENT_B = 777;',
  ].join('\n');
  const badHunkRes = await applyPatchesInMemory(
    [{ path: FILE, action: 'modify', unifiedDiff: badHunkDiff }],
    { [FILE]: sourceFile },
    undefined,
    noLint,
  );
  assert.equal(badHunkRes.errors.length, 1, 'non-ambiguous hunk mismatch emits one SEARCH_REPLACE error');
  assert.equal(badHunkRes.errors[0].stage, 'SEARCH_REPLACE');
  assert.equal(badHunkRes.errors[0].line, 12, 'sets line to hunk.oldStart (12)');
  assert.equal(badHunkRes.errors[0].actualLineStart, 12, 'sets actualLineStart to hunk.oldStart (12)');
  assert.equal(badHunkRes.hasEffectiveChanges, false);
}

// 14. Problem A & F: Overlapping matches in Tiers 1-2 & exact ambiguity counts in Tier 3
{
  // Tier 1 multi-line overlap: "}\n}\n}" with "}\n}" matches at lines 1 and 2
  assert.throws(
    () => applySearchReplace('}\n}\n}', '}\n}', '}\n// replaced\n}', FILE),
    (err) =>
      err?.name === 'AmbiguousSearchMatchError' &&
      err.matchCount === 2 &&
      err.matchLines.length === 2 &&
      err.matchLines[0] === 1 &&
      err.matchLines[1] === 2,
    'Tier 1 detects multi-line overlapping matches',
  );

  // Tier 1 single-line overlap: "ababab" with "abab" matches twice on line 1
  assert.throws(
    () => applySearchReplace('ababab', 'abab', 'xxxx', FILE),
    (err) =>
      err?.name === 'AmbiguousSearchMatchError' &&
      err.matchCount === 2 &&
      err.matchLines.length === 2 &&
      err.matchLines[0] === 1 &&
      err.matchLines[1] === 1,
    'Tier 1 detects single-line overlapping matches',
  );

  // Tier 2 (CRLF file, LF search) multi-line overlap: 2 matches and 3 matches preserve exact counts
  assert.throws(
    () => applySearchReplace('}\r\n}\r\n}', '}\n}', '}\n// replaced\n}', FILE),
    (err) =>
      err?.name === 'AmbiguousSearchMatchError' &&
      err.matchCount === 2 &&
      err.matchLines[0] === 1 &&
      err.matchLines[1] === 2,
    'Tier 2 detects multi-line overlapping matches across CRLF/LF',
  );
  assert.throws(
    () => applySearchReplace('a\r\na\r\na\r\na', 'a\na', 'b\nb', FILE),
    (err) =>
      err?.name === 'AmbiguousSearchMatchError' &&
      err.matchCount === 3 &&
      err.matchLines.join(',') === '1,2,3',
    'Tier 2 preserves exact overlap matchCount >= 3',
  );

  // Tier 3 pre-trimmed fallback preserves exact matchCount === 3
  const tripleTrimmed = [
    'function one() {',
    '  const x = 1;',
    '}',
    'function two() {',
    '    const x = 1;',
    '}',
    'function three() {',
    '\tconst x = 1;',
    '}',
  ].join('\n');
  assert.throws(
    () => applySearchReplace(tripleTrimmed, 'const x = 1;', 'const x = 2;', FILE),
    (err) =>
      err?.name === 'AmbiguousSearchMatchError' &&
      err.matchCount === 3 &&
      err.matchLines.join(',') === '2,5,8',
    'Tier 3 pre-trimmed scan preserves exact matchCount === 3',
  );
}

// 15. Problem B & G: Unified-diff EOF newline handling & drifted/trimmed hunk matching
{
  const unifiedDiffBuild = await esbuild.build({
    entryPoints: [path.join(ROOT, 'packages/edge-worker/src/modules/unifiedDiff.ts')],
    bundle: true,
    write: false,
    format: 'esm',
    platform: 'node',
  });
  const { applyUnifiedDiff } = await import(
    `data:text/javascript;base64,${Buffer.from(unifiedDiffBuild.outputFiles[0].text).toString('base64')}`
  );

  // 15a. 0-context deletion of an unterminated final line restores trailing newline on preceding line
  const deleteUnterminatedDiff = ['@@ -2,1 +2,0 @@', '-line2', '\\ No newline at end of file'].join('\n');
  assert.equal(
    applyUnifiedDiff('line1\nline2', deleteUnterminatedDiff, FILE),
    'line1\n',
    'deleting unterminated final line preserves newline on preceding line (LF)',
  );
  assert.equal(
    applyUnifiedDiff('line1\r\nline2', deleteUnterminatedDiff, FILE),
    'line1\n',
    'deleting unterminated final line normalizes .ts output to LF',
  );
  assert.equal(
    applyUnifiedDiff('line1\r\nline2', deleteUnterminatedDiff, BAT_FILE),
    'line1\r\n',
    'deleting unterminated final line preserves CRLF on .bat preceding line',
  );

  // 15b. Deleting the only unterminated line yields empty string
  const deleteOnlyLineDiff = ['@@ -1,1 +0,0 @@', '-only', '\\ No newline at end of file'].join('\n');
  assert.equal(applyUnifiedDiff('only', deleteOnlyLineDiff, FILE), '', 'deleting only unterminated line yields ""');

  // 15c. Adding lines to an empty file respects trailing newline presence/absence
  const addToEmptyWithNl = ['@@ -0,0 +1,2 @@', '+hello', '+world'].join('\n');
  assert.equal(
    applyUnifiedDiff('', addToEmptyWithNl, FILE),
    'hello\nworld\n',
    'adding lines to empty file without no-newline marker emits trailing newline',
  );
  const addToEmptyNoNl = ['@@ -0,0 +1,1 @@', '+hello', '\\ No newline at end of file'].join('\n');
  assert.equal(
    applyUnifiedDiff('', addToEmptyNoNl, FILE),
    'hello',
    'adding unterminated line to empty file omits trailing newline',
  );

  // 15d. Drifted hunk beyond +-50 window resolves uniquely and rejects >1 exact matches with exact counts
  const bigLines = Array.from({ length: 140 }, (_, i) => `export const line_${i + 1} = ${i + 1};`);
  const driftedUniqueDiff = ['@@ -1,1 +1,1 @@', '-export const line_120 = 120;', '+export const line_120 = 999;'].join(
    '\n',
  );
  const driftedApplied = applyUnifiedDiff(bigLines.join('\n') + '\n', driftedUniqueDiff, FILE);
  assert.ok(driftedApplied.includes('export const line_120 = 999;'), 'hunk drifted beyond +-50 window applies uniquely');

  const bigDupLines = [...bigLines];
  bigDupLines[5] = 'const repeatedOutsideWindow = true;';
  bigDupLines[120] = 'const repeatedOutsideWindow = true;';
  bigDupLines[135] = 'const repeatedOutsideWindow = true;';
  const driftedAmbigDiff = [
    '@@ -65,1 +65,1 @@',
    '-const repeatedOutsideWindow = true;',
    '+const repeatedOutsideWindow = false;',
  ].join('\n');
  assert.throws(
    () => applyUnifiedDiff(bigDupLines.join('\n') + '\n', driftedAmbigDiff, FILE),
    (err) =>
      err?.name === 'AmbiguousSearchMatchError' &&
      err.matchCount === 3 &&
      err.matchLines.join(',') === '6,121,136',
    'full exact fallback outside +-50 window preserves exact matchCount === 3',
  );

  // 15e. Multi-hunk trimmed fallback keeps lazily cached trimmed lines in sync across splices
  const indentedSource = ['function a() {', '    const first = 1;', '    const second = 2;', '}', ''].join('\n');
  const multiTrimmedDiff = [
    '@@ -1,1 +1,2 @@',
    '-const first = 1;',
    '+    const first = 10;',
    '+    const inserted = 15;',
    '@@ -2,1 +3,1 @@',
    '-const second = 2;',
    '+    const second = 20;',
  ].join('\n');
  const multiTrimmedRes = applyUnifiedDiff(indentedSource, multiTrimmedDiff, FILE);
  assert.equal(
    multiTrimmedRes,
    ['function a() {', '    const first = 10;', '    const inserted = 15;', '    const second = 20;', '}', ''].join(
      '\n',
    ),
    'multi-hunk pre-trimmed fallback stays in sync after splicing',
  );
  // 16. Create / fullContent modify / V1 resolveFileContent enforce LF with single trailing newline (except *.bat/*.cmd)
  {
    const createdNormal = await applyPatchesInMemory(
      [
        {
          path: '.github/workflows/bridge-checks.yml',
          action: 'create',
          fullContent: 'name: CI\r\non: push\r\n\r\n',
        },
        {
          path: 'src/unterminated.ts',
          action: 'create',
          fullContent: 'export const x = 1;',
        },
        {
          path: 'src/empty.ts',
          action: 'create',
          fullContent: '',
        },
        {
          path: 'scripts/BUILD.BAT',
          action: 'create',
          fullContent: '@echo off\necho hi',
        },
        {
          path: 'scripts/HELPER.CMD',
          action: 'modify',
          fullContent: '@echo off\r\necho updated\n\n',
        },
      ],
      { 'scripts/HELPER.CMD': '@echo off\r\necho old\r\n' },
      undefined,
      noLint,
    );
    assert.equal(createdNormal.errors.length, 0);
    assert.equal(createdNormal.resultingFiles['.github/workflows/bridge-checks.yml'], 'name: CI\non: push\n');
    assert.equal(createdNormal.resultingFiles['src/unterminated.ts'], 'export const x = 1;\n');
    assert.equal(createdNormal.resultingFiles['src/empty.ts'], '');
    assert.equal(createdNormal.resultingFiles['scripts/BUILD.BAT'], '@echo off\r\necho hi\r\n');
    assert.equal(createdNormal.resultingFiles['scripts/HELPER.CMD'], '@echo off\r\necho updated\r\n');

    // Tier 1/2/3 applySearchReplace enforce LF for .ts and CRLF for .bat
    assert.equal(applySearchReplace('a\r\nb\r\n', 'a', 'a2', FILE), 'a2\nb\n');
    assert.equal(applySearchReplace('a\r\nb\r\n', 'a\nb', 'a2\nb2', FILE), 'a2\nb2\n');
    assert.equal(applySearchReplace('  a\r\n  b\r\n', 'a\nb', '  a2\n  b2', FILE), '  a2\n  b2\n');
    assert.equal(applySearchReplace('@echo off\r\necho a\r\n', 'echo a', 'echo a\necho b', BAT_FILE), '@echo off\r\necho a\r\necho b\r\n');

    // V1 resolveFileContent enforces LF for .ts and CRLF for .cmd
    assert.equal(
      await resolveFileContent({ path: 'src/v1.ts', content: 'export const v = 1;\r\n\r\n' }, async () => ''),
      'export const v = 1;\n',
    );
    assert.equal(
      await resolveFileContent(
        { path: 'src/v1.ts', search: 'const v = 1;', replace: 'const v = 2;' },
        async () => 'export const v = 1;\r\n',
      ),
      'export const v = 2;\n',
    );
    assert.equal(
      await resolveFileContent(
        { path: CMD_FILE, search: 'echo old', replace: 'echo new\necho done' },
        async () => '@echo off\r\necho old\r\n',
      ),
      '@echo off\r\necho new\r\necho done\r\n',
    );
  }
}

console.log(
  'PASS: insert-style patches are idempotent, normal files enforce Linux LF while *.bat/*.cmd preserve CRLF, ambiguous & overlapping matches fail across all tiers, and V1/V2 unified diffs handle EOF newlines & drift safely',
);

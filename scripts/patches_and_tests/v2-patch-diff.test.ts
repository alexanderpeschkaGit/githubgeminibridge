import assert from 'node:assert/strict';
import test from 'node:test';
import {
  EOL_ONLY_DIFF_META_LINE,
  isCrlfFilePath as sharedIsCrlfFilePath,
} from '../../shared/lineDiff';
import { isCrlfFilePath as searchReplaceIsCrlfFilePath } from '../../packages/edge-worker/src/modules/searchReplace';
import {
  buildDryRunDiffSummary,
  buildUnifiedDiffFromContents,
  MAX_FILE_DIFF_CHARS,
  MAX_TOTAL_DIFF_CHARS,
} from '../../packages/edge-worker/src/modules/patchDiffSummary';
import {
  buildCanonicalV2Payload,
  buildExportFilename,
  buildPatchDiffViews,
  formatV2PayloadJson,
  isCrlfFilePath as canonicalIsCrlfFilePath,
  normalizeTextForRepoPath,
  parseUnifiedDiffLines,
  summarizePatchDiffs,
} from '../../packages/userscript-hud/src/services/v2PatchDiff';
import { isExportableUnifiedDiff } from '../../packages/userscript-hud/src/services/v2PatchCanonical';
import type { HarvestedPatch } from '../../packages/userscript-hud/src/types';

test('buildUnifiedDiffFromContents generates accurate Myers hunks and counts', () => {
  const oldText = ['line 1', 'line 2', 'line 3', 'line 4', 'line 5'].join('\n') + '\n';
  const newText = ['line 1', 'line 2 updated', 'line 3', 'line 4', 'line 4.5', 'line 5'].join('\n') + '\n';
  const diff = buildUnifiedDiffFromContents(oldText, newText);
  assert.equal(diff.additions, 2);
  assert.equal(diff.deletions, 1);
  assert.ok(diff.unifiedDiff.includes('@@ -1,5 +1,6 @@'));
  assert.ok(diff.unifiedDiff.includes('-line 2'));
  assert.ok(diff.unifiedDiff.includes('+line 2 updated'));
  assert.ok(diff.unifiedDiff.includes('+line 4.5'));
});

test('buildUnifiedDiffFromContents handles 600-line file with edits on line 1 and 600 as exact +2 -2 in 2 hunks', () => {
  const baseLines = Array.from({ length: 600 }, (_, idx) => `export const line_${idx + 1} = ${idx + 1};`);
  const nextLines = [...baseLines];
  nextLines[0] = 'export const line_1 = 1001; // edited top';
  nextLines[599] = 'export const line_600 = 1600; // edited bottom';

  const diff = buildUnifiedDiffFromContents(`${baseLines.join('\n')}\n`, `${nextLines.join('\n')}\n`);
  assert.equal(diff.additions, 2);
  assert.equal(diff.deletions, 2);

  const hunkHeaders = diff.unifiedDiff.match(/^@@ .+ @@$/gm) || [];
  assert.equal(hunkHeaders.length, 2);
  assert.equal(hunkHeaders[0], '@@ -1,4 +1,4 @@');
  assert.equal(hunkHeaders[1], '@@ -597,4 +597,4 @@');
  assert.ok(diff.unifiedDiff.includes('-export const line_1 = 1;'));
  assert.ok(diff.unifiedDiff.includes('+export const line_1 = 1001; // edited top'));
  assert.ok(diff.unifiedDiff.includes('-export const line_600 = 600;'));
  assert.ok(diff.unifiedDiff.includes('+export const line_600 = 1600; // edited bottom'));
});

test('pure EOL and trailing-newline changes emit explicit meta line instead of empty diff', () => {
  const crlfToLf = buildUnifiedDiffFromContents('alpha\r\nbeta\r\n', 'alpha\nbeta\n');
  assert.equal(crlfToLf.additions, 0);
  assert.equal(crlfToLf.deletions, 0);
  assert.equal(crlfToLf.unifiedDiff, EOL_ONLY_DIFF_META_LINE);
  assert.equal(crlfToLf.unifiedDiff, '\\ Line endings / trailing newline changed');

  const trailingNewlineAdded = buildUnifiedDiffFromContents('alpha\nbeta', 'alpha\nbeta\n');
  assert.equal(trailingNewlineAdded.additions, 0);
  assert.equal(trailingNewlineAdded.deletions, 0);
  assert.equal(trailingNewlineAdded.unifiedDiff, EOL_ONLY_DIFF_META_LINE);

  const identical = buildUnifiedDiffFromContents('alpha\nbeta\n', 'alpha\nbeta\n');
  assert.deepEqual(identical, { additions: 0, deletions: 0, unifiedDiff: '' });

  const dryRunEol = buildDryRunDiffSummary(
    [{ path: 'src/eol.ts', action: 'modify', blocks: [{ search: 'alpha', replace: 'alpha' }] }],
    { 'src/eol.ts': 'alpha\r\nbeta\r\n' },
    { 'src/eol.ts': 'alpha\nbeta\n' },
    [],
  );
  assert.equal(dryRunEol.length, 1);
  assert.equal(dryRunEol[0].action, 'modify');
  assert.equal(dryRunEol[0].additions, 0);
  assert.equal(dryRunEol[0].deletions, 0);
  assert.equal(dryRunEol[0].unifiedDiff, '\\ Line endings / trailing newline changed');
});

test('shared isCrlfFilePath is re-exported by searchReplace without duplication and Myers safety cap falls back cleanly', () => {
  assert.strictEqual(searchReplaceIsCrlfFilePath, sharedIsCrlfFilePath);
  assert.equal(sharedIsCrlfFilePath('deploy-worker.bat'), true);
  assert.equal(sharedIsCrlfFilePath('  scripts/RUN.CMD '), true);
  assert.equal(sharedIsCrlfFilePath('src/app.ts'), false);
  assert.equal(sharedIsCrlfFilePath(''), false);

  const oldText = Array.from({ length: 10 }, (_, i) => `old_${i}`).join('\n') + '\n';
  const newText = Array.from({ length: 10 }, (_, i) => `new_${i}`).join('\n') + '\n';
  const capped = buildUnifiedDiffFromContents(oldText, newText, { maxEditDistance: 2 });
  assert.equal(capped.additions, 10);
  assert.equal(capped.deletions, 10);
  assert.ok(capped.unifiedDiff.includes('@@ -1,10 +1,10 @@'));
});

test('buildDryRunDiffSummary covers create, modify, delete and caps oversized diffs within 24KB/80KB budgets', () => {
  const bigLines = Array.from({ length: 1200 }, (_, i) => `export const item_${i} = ${i}; // padding line`).join('\n');
  const summaries = buildDryRunDiffSummary(
    [
      { path: 'src/newFile.ts', action: 'create', fullContent: 'export const created = true;\n' },
      { path: 'src/modFile.ts', action: 'modify', blocks: [{ search: 'oldVal', replace: 'newVal' }] },
      { path: 'src/oldFile.ts', action: 'delete' },
      { path: 'src/hugeFile.ts', action: 'create', fullContent: `${bigLines}\n` },
    ],
    {
      'src/newFile.ts': null,
      'src/modFile.ts': 'export const x = oldVal;\n',
      'src/oldFile.ts': 'a\nb\n',
      'src/hugeFile.ts': null,
    },
    {
      'src/newFile.ts': 'export const created = true;\n',
      'src/modFile.ts': 'export const x = newVal;\n',
      'src/hugeFile.ts': `${bigLines}\n`,
    },
    [{ path: 'src/oldFile.ts' }],
  );

  assert.equal(summaries.length, 4);
  assert.equal(summaries[0].action, 'create');
  assert.equal(summaries[0].additions, 1);
  assert.equal(summaries[1].action, 'modify');
  assert.equal(summaries[1].additions, 1);
  assert.equal(summaries[1].deletions, 1);
  assert.equal(summaries[2].action, 'delete');
  assert.equal(summaries[2].deletions, 2);
  assert.equal(summaries[3].truncated, true);
  assert.ok(summaries[3].unifiedDiff.length <= MAX_FILE_DIFF_CHARS);
  assert.ok(summaries[3].unifiedDiff.endsWith('... [diff truncated]'));

  const multiHugePatches = Array.from({ length: 5 }, (_, idx) => ({
    path: `src/huge_${idx}.ts`,
    action: 'create' as const,
    fullContent: `${bigLines}\n`,
  }));
  const multiExisting = Object.fromEntries(multiHugePatches.map((p) => [p.path, null]));
  const multiResulting = Object.fromEntries(multiHugePatches.map((p) => [p.path, p.fullContent]));
  const multiSummaries = buildDryRunDiffSummary(multiHugePatches, multiExisting, multiResulting, []);
  const totalChars = multiSummaries.reduce((acc, item) => acc + item.unifiedDiff.length, 0);
  assert.ok(totalChars <= MAX_TOTAL_DIFF_CHARS);
  assert.equal(multiSummaries[multiSummaries.length - 1].truncated, true);
});

test('buildCanonicalV2Payload normalizes V1 and multi-entry active queues and strips HUD wrappers', () => {
  const v1Item: HarvestedPatch = {
    id: 'p1',
    mode: 'v1_search_replace',
    commitMessage: 'update greeting',
    payload: {
      commitMessage: 'update greeting',
      patches: [
        {
          path: './src/app.ts',
          action: 'modify',
          blocks: [{ search: 'hello\r\nworld', replace: 'hello\r\nv2' }],
        },
      ],
    },
    legacyPayload: { repo: 'o/r', branch: 'main', commitMessage: 'legacy' },
    timestamp: '10:00:00',
    reviewStatus: 'active',
  };
  const v2Item: HarvestedPatch = {
    id: 'p2',
    mode: 'v2_json',
    commitMessage: 'add helper',
    payload: {
      commitMessage: 'add helper',
      preflight: { forbidPatterns: ['console\\.log'] },
      patches: [
        {
          path: 'scripts/run.bat',
          action: 'create',
          fullContent: '@echo off\necho hi\n',
        },
        {
          path: 'src/app.ts',
          action: 'modify',
          blocks: [{ search: 'foo', replace: 'bar' }],
        },
      ],
    },
    timestamp: '10:01:00',
    reviewStatus: 'active',
  };
  const parkedItem: HarvestedPatch = {
    id: 'p3',
    mode: 'v2_json',
    commitMessage: 'parked change',
    payload: {
      commitMessage: 'parked change',
      patches: [{ path: 'src/ignored.ts', action: 'delete' }],
    },
    timestamp: '10:02:00',
    reviewStatus: 'revision-pending',
  };

  const single = buildCanonicalV2Payload(v1Item);
  assert.equal('id' in single, false);
  assert.equal('legacyPayload' in single, false);
  assert.equal(single.patches[0].path, 'src/app.ts');
  assert.equal(single.patches[0].blocks?.[0].search, 'hello\nworld');

  // Notice FIFO order reverses array order: parked skipped, p2 then p1 or p1 then p2 depending on order.
  const batch = buildCanonicalV2Payload([v2Item, v1Item, parkedItem]);
  assert.ok(!batch.patches.some((p) => p.path === 'src/ignored.ts'));
  assert.equal(batch.preflight?.forbidPatterns?.[0], 'console\\.log');
  const batCreate = batch.patches.find((p) => p.path === 'scripts/run.bat');
  assert.equal(batCreate?.fullContent, '@echo off\r\necho hi\r\n');

  const appModify = batch.patches.find((p) => p.path === 'src/app.ts');
  assert.equal(appModify?.blocks?.length, 2);

  const json = formatV2PayloadJson(batch);
  assert.equal(json.includes('\r'), false);
  assert.ok(json.endsWith('\n'));
  const filename = buildExportFilename('octo/demo-app', 'feat/hud-diff', batch);
  assert.equal(filename.endsWith('.patch.json'), true);
  assert.ok(filename.startsWith('demo-app-feat-hud-diff-'));
});

test('buildPatchDiffViews prefers worker diffSummary and synthesizes local Search/Replace hunks', () => {
  const payload = {
    commitMessage: 'demo changes',
    patches: [
      {
        path: 'src/alpha.ts',
        action: 'modify' as const,
        blocks: [{ search: 'const a = 1;', replace: 'const a = 2;\nconst b = 3;' }],
      },
      {
        path: 'src/beta.ts',
        action: 'create' as const,
        fullContent: 'export const beta = 1;\n',
      },
    ],
  };

  const localViews = buildPatchDiffViews(payload);
  assert.equal(localViews.length, 2);
  assert.equal(localViews[0].source, 'local');
  assert.equal(localViews[0].additions, 2);
  assert.equal(localViews[0].deletions, 1);
  assert.equal(localViews[1].source, 'local');
  assert.equal(localViews[1].additions, 1);

  const parsedLines = parseUnifiedDiffLines(localViews[0].unifiedDiff);
  assert.equal(parsedLines[0].type, 'hunk');
  assert.equal(parsedLines[1].type, 'del');
  assert.equal(parsedLines[1].oldLineNumber, 1);
  assert.equal(parsedLines[2].type, 'add');
  assert.equal(parsedLines[2].newLineNumber, 1);

  const workerViews = buildPatchDiffViews(payload, [
    {
      path: 'src/alpha.ts',
      action: 'modify',
      additions: 5,
      deletions: 2,
      unifiedDiff: '@@ -10,2 +10,5 @@\n-const a = 1;\n+const a = 2;',
    },
  ]);
  assert.equal(workerViews[0].source, 'worker');
  assert.equal(workerViews[0].additions, 5);
  assert.equal(workerViews[0].deletions, 2);
  assert.equal(workerViews[1].source, 'local');

  const summary = summarizePatchDiffs(workerViews);
  assert.deepEqual(summary, { fileCount: 2, additions: 6, deletions: 2 });
});

test('HUD local Myers diff handles large search/replace blocks cleanly and emits EOL-only meta line', () => {
  const baseLines = Array.from({ length: 500 }, (_, idx) => `const row_${idx + 1} = ${idx + 1};`);
  const nextLines = [...baseLines];
  nextLines[0] = 'const row_1 = 9001;';
  nextLines[499] = 'const row_500 = 9500;';

  const views = buildPatchDiffViews({
    commitMessage: 'large local block and eol preview',
    patches: [
      {
        path: 'src/large.ts',
        action: 'modify',
        blocks: [{ search: `${baseLines.join('\n')}\n`, replace: `${nextLines.join('\n')}\n` }],
      },
      {
        path: 'src/eolOnly.ts',
        action: 'modify',
        blocks: [{ search: 'alpha\r\nbeta\r\n', replace: 'alpha\nbeta\n' }],
      },
      {
        path: 'src/trailingNl.ts',
        action: 'modify',
        blocks: [{ search: 'alpha\nbeta', replace: 'alpha\nbeta\n' }],
      },
    ],
  });

  assert.equal(views[0].source, 'local');
  assert.equal(views[0].additions, 2);
  assert.equal(views[0].deletions, 2);
  assert.equal(views[0].truncated, undefined);
  const hunks = views[0].unifiedDiff.match(/^@@ .+ @@$/gm) || [];
  assert.equal(hunks.length, 2);
  assert.equal(hunks[0], '@@ -1,4 +1,4 @@');
  assert.equal(hunks[1], '@@ -497,4 +497,4 @@');

  for (const eolView of [views[1], views[2]]) {
    assert.equal(eolView.additions, 0);
    assert.equal(eolView.deletions, 0);
    assert.equal(eolView.unifiedDiff, EOL_ONLY_DIFF_META_LINE);
    const parsed = parseUnifiedDiffLines(eolView.unifiedDiff);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].type, 'meta');
    assert.equal(parsed[0].text, EOL_ONLY_DIFF_META_LINE);
  }
});

test('canonical V2 preferUnifiedDiff rejects meta-only/truncated/incomplete diffs and keeps .bat/.cmd CRLF consistent', () => {
  assert.strictEqual(canonicalIsCrlfFilePath, sharedIsCrlfFilePath);
  assert.equal(normalizeTextForRepoPath('a\rb\r\nc\n', 'src/file.ts'), 'a\nb\nc\n');
  assert.equal(normalizeTextForRepoPath('a\rb\r\nc\n', 'scripts/build.BAT'), 'a\r\nb\r\nc\r\n');
  assert.equal(normalizeTextForRepoPath('a\nb\n', 'tools/run.cmd'), 'a\r\nb\r\n');

  const patchItem: HarvestedPatch = {
    id: 'canon-1',
    mode: 'v2_json',
    commitMessage: 'prefer unified diff safety',
    payload: {
      commitMessage: 'prefer unified diff safety',
      patches: [
        { path: 'src/eol.ts', action: 'modify', blocks: [{ search: 'a\rb', replace: 'a\nb\n' }] },
        { path: 'src/trunc-flag.ts', action: 'modify', blocks: [{ search: 'old1', replace: 'new1' }] },
        { path: 'src/trunc-line.ts', action: 'modify', blocks: [{ search: 'old2', replace: 'new2' }] },
        { path: 'src/incomplete.ts', action: 'modify', blocks: [{ search: 'old3', replace: 'new3' }] },
        { path: 'scripts/deploy.cmd', action: 'modify', blocks: [{ search: 'echo old', replace: 'echo new' }] },
      ],
    },
    timestamp: '12:00:00',
  };

  const exported = buildCanonicalV2Payload(patchItem, {
    preferUnifiedDiff: true,
    dryRunDiffs: [
      { path: 'src/eol.ts', action: 'modify', additions: 0, deletions: 0, unifiedDiff: EOL_ONLY_DIFF_META_LINE },
      {
        path: 'src/trunc-flag.ts',
        action: 'modify',
        additions: 1,
        deletions: 1,
        truncated: true,
        unifiedDiff: '@@ -1,1 +1,1 @@\n-old1\n+new1',
      },
      {
        path: 'src/trunc-line.ts',
        action: 'modify',
        additions: 1,
        deletions: 1,
        unifiedDiff: '@@ -1,1 +1,1 @@\n-old2\n+new2\n... [diff truncated]',
      },
      {
        path: 'src/incomplete.ts',
        action: 'modify',
        additions: 1,
        deletions: 1,
        unifiedDiff: '@@ -1,5 +1,5 @@\n-old3\n+new3',
      },
      {
        path: 'scripts/deploy.cmd',
        action: 'modify',
        additions: 1,
        deletions: 1,
        unifiedDiff: '@@ -1,1 +1,1 @@\n-echo old\n+echo new',
      },
    ],
  });

  const byPath = new Map(exported.patches.map((op) => [op.path, op]));
  for (const rejectedPath of ['src/eol.ts', 'src/trunc-flag.ts', 'src/trunc-line.ts', 'src/incomplete.ts']) {
    const op = byPath.get(rejectedPath);
    assert.equal(op?.unifiedDiff, undefined, `${rejectedPath} must not export unsafe unifiedDiff`);
    assert.ok(Array.isArray(op?.blocks) && op.blocks.length === 1, `${rejectedPath} must preserve blocks fallback`);
  }
  assert.equal(byPath.get('src/eol.ts')?.blocks?.[0].search, 'a\nb');

  const cmdOp = byPath.get('scripts/deploy.cmd');
  assert.equal(cmdOp?.blocks, undefined);
  assert.equal(cmdOp?.unifiedDiff, '@@ -1,1 +1,1 @@\r\n-echo old\r\n+echo new');
  assert.equal(isExportableUnifiedDiff({ path: 'x.ts', action: 'modify', additions: 1, deletions: 0, unifiedDiff: EOL_ONLY_DIFF_META_LINE }), false);
});

test('fullContent modify preview parses @@ -1,? +1,N @@ hunk header with 1..300 line numbers and 300L cap', () => {
  const lines = Array.from({ length: 320 }, (_, i) => `export const line_${i + 1} = ${i + 1};`);
  const views = buildPatchDiffViews({
    commitMessage: 'full content overwrite',
    patches: [{ path: 'src/full.ts', action: 'modify', fullContent: `${lines.join('\n')}\n` }],
  });
  assert.equal(views.length, 1);
  assert.equal(views[0].additions, 320);
  assert.equal(views[0].deletions, 0);
  assert.equal(views[0].truncated, true);
  assert.ok(views[0].unifiedDiff.includes('@@ -1,? +1,320 @@'));
  assert.ok(views[0].unifiedDiff.includes('... [20 more lines truncated]'));

  const parsed = parseUnifiedDiffLines(views[0].unifiedDiff);
  const hunk = parsed.find((l) => l.text === '@@ -1,? +1,320 @@');
  assert.equal(hunk?.type, 'hunk');
  const addLines = parsed.filter((l) => l.type === 'add');
  assert.equal(addLines.length, 300);
  assert.equal(addLines[0].newLineNumber, 1);
  assert.equal(addLines[299].newLineNumber, 300);
  assert.equal(parsed[parsed.length - 1].type, 'meta');
});

test('buildCanonicalV2Payload(array) never leaks revision-pending patches (1-item array, all-parked, and fallback path)', () => {
  const parked: HarvestedPatch = {
    id: 'parked-1',
    mode: 'v2_json',
    commitMessage: 'parked secret change',
    payload: { commitMessage: 'parked secret change', patches: [{ path: 'src/leaked.ts', action: 'delete' }] },
    timestamp: '10:00:00',
    reviewStatus: 'revision-pending',
  };
  const pathlessA: HarvestedPatch = {
    id: 'active-pathless-1',
    mode: 'v1_search_replace',
    commitMessage: 'active one',
    payload: { commitMessage: 'active one', patches: [{ path: '', action: 'modify', blocks: [{ search: 'a', replace: 'b' }] }] },
    timestamp: '10:01:00',
    reviewStatus: 'active',
  };
  const pathlessB: HarvestedPatch = {
    id: 'active-pathless-2',
    mode: 'v1_search_replace',
    commitMessage: 'active two',
    payload: { commitMessage: 'active two', patches: [{ path: '', action: 'modify', blocks: [{ search: 'c', replace: 'd' }] }] },
    timestamp: '10:02:00',
    reviewStatus: 'active',
  };

  assert.deepEqual(buildCanonicalV2Payload([parked]).patches, []);
  assert.deepEqual(buildCanonicalV2Payload([parked, { ...parked, id: 'parked-2' }]).patches, []);
  assert.deepEqual(buildCanonicalV2Payload([]).patches, []);

  const singleActiveWithParked = buildCanonicalV2Payload([pathlessA, parked]);
  assert.equal(singleActiveWithParked.patches.length, 1);
  assert.equal(singleActiveWithParked.commitMessage, 'active one');
  assert.ok(!singleActiveWithParked.patches.some((p) => p.path === 'src/leaked.ts'));

  const fallbackBatch = buildCanonicalV2Payload([pathlessB, pathlessA, parked]);
  assert.equal(fallbackBatch.patches.length, 2);
  assert.ok(!fallbackBatch.patches.some((p) => p.path === 'src/leaked.ts'));
  assert.equal(fallbackBatch.commitMessage.includes('parked secret change'), false);
});

test('buildPatchDiffViews memoizes local and worker-backed views per payload reference via WeakMap', () => {
  const payload = {
    commitMessage: 'memo test',
    patches: [{ path: 'src/m.ts', action: 'modify' as const, blocks: [{ search: 'x = 1', replace: 'x = 2' }] }],
  };
  const local1 = buildPatchDiffViews(payload);
  const local2 = buildPatchDiffViews(payload);
  const localEmptyWorker = buildPatchDiffViews(payload, []);
  assert.strictEqual(local1, local2);
  assert.strictEqual(local1, localEmptyWorker);

  const workerDiffsA = [
    { path: 'src/m.ts', action: 'modify' as const, additions: 3, deletions: 1, unifiedDiff: '@@ -1,1 +1,3 @@\n-x = 1\n+x = 2' },
  ];
  const workerDiffsB = [
    { path: 'src/m.ts', action: 'modify' as const, additions: 4, deletions: 2, unifiedDiff: '@@ -1,2 +1,4 @@\n-x = 1\n+x = 3' },
  ];
  const workerView1 = buildPatchDiffViews(payload, workerDiffsA);
  const workerView2 = buildPatchDiffViews(payload, workerDiffsA);
  const workerViewB = buildPatchDiffViews(payload, workerDiffsB);
  assert.strictEqual(workerView1, workerView2);
  assert.notStrictEqual(workerView1, local1);
  assert.notStrictEqual(workerView1, workerViewB);
  assert.equal(workerView1[0].additions, 3);
  assert.equal(workerViewB[0].additions, 4);
  assert.strictEqual(buildPatchDiffViews(payload), local1);
});

#!/usr/bin/env node
/**
 * Regression Suite: Edge Worker dry-run diffSummary + Shadow-DOM HUD interactive V2 Diff,
 * Check Results difference inspection, and canonical V2 JSON export controls.
 */

import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveEsbuild } from './ts-loader.mjs';
import { runWorkerDryRunDiffSuite } from './hud-diff-export-worker.mjs';
import { installHudDiffGlobals, loadMountShadowHud } from './hud-diff-export-dom.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const esbuild = resolveEsbuild(ROOT);
const OID_MAIN = '1111111111111111111111111111111111111111';

/* ------------------ 1. Edge Worker dry-run diffSummary ------------------ */

const { dryRunValidRes, dryRunPartialRes } = await runWorkerDryRunDiffSuite({
  rootDir: ROOT,
  esbuild,
  oidMain: OID_MAIN,
});

/* ------------------ 2. Shadow-DOM HUD Diff & Export UI ------------------ */

const { copiedTexts, setNextDryRunResponse, setNextApplyResponse } = installHudDiffGlobals({
  oidMain: OID_MAIN,
  initialDryRunResponse: dryRunValidRes,
});
const mountShadowHud = await loadMountShadowHud({ rootDir: ROOT, esbuild });

const hud = mountShadowHud();
hud.updateState({ headOid: OID_MAIN });
hud.addHarvestedPatch({
  id: 'v1-patch-item',
  mode: 'v1_search_replace',
  commitMessage: 'feat: v1 update app flag',
  payload: {
    commitMessage: 'feat: v1 update app flag',
    patches: [
      {
        path: 'src/app.ts',
        action: 'modify',
        blocks: [
          { search: 'export const flag = false;', replace: 'export const flag = true;\nexport const extra = 2;' },
        ],
      },
    ],
  },
  timestamp: '10:00:00',
});
hud.addHarvestedPatch({
  id: 'v2-patch-item',
  mode: 'v2_json',
  commitMessage: 'feat: add module',
  payload: {
    commitMessage: 'feat: add module',
    patches: [{ path: 'src/added.ts', action: 'create', fullContent: 'export const added = 1;\n' }],
  },
  timestamp: '10:01:00',
});

const shadow = hud.getHostElement().shadowRoot;
assert.equal(hud.getState().itemDiffViewMode, 'diff');
assert.equal(hud.getState().batchDiffViewMode, 'json');
assert.equal(hud.getState().checkDiffViewMode, 'diff');

const deltaLines = shadow.querySelectorAll('.hud-patch-delta-line');
assert.equal(deltaLines.length, 2);

const diffBtns = shadow.querySelectorAll('button').filter((b) => b.textContent === 'Diff');
assert.equal(diffBtns.length, 2);
diffBtns[0].click();
assert.ok(shadow.querySelector('.hud-diff-drawer'), 'Queued item diff drawer renders when Diff clicked');
assert.ok(shadow.querySelectorAll('.hud-diff-line').some((el) => el.textContent.includes('+export const added = 1;')));

const v2JsonTab = shadow.querySelectorAll('.hud-diff-seg-btn').find((b) => b.textContent === 'V2 JSON');
assert.ok(v2JsonTab, 'V2 JSON segment button present');
v2JsonTab.click();
assert.equal(hud.getState().itemDiffViewMode, 'json');
assert.equal(hud.getState().batchDiffViewMode, 'json');
assert.equal(hud.getState().checkDiffViewMode, 'diff');
const jsonPre = shadow.querySelector('.hud-diff-json-pre');
assert.ok(jsonPre && jsonPre.textContent.includes('"commitMessage": "feat: add module"'));

const copyV2Btn = shadow.querySelectorAll('.hud-diff-tool-btn').find((b) => b.textContent === 'Copy V2');
assert.ok(copyV2Btn);
copyV2Btn.click();
await new Promise((r) => setTimeout(r, 10));
assert.equal(copiedTexts.length, 1);
assert.equal(JSON.parse(copiedTexts[0]).patches[0].path, 'src/added.ts');

const exportQueueBtn = shadow.querySelector('.hud-export-queue-btn');
assert.ok(exportQueueBtn && !exportQueueBtn.disabled);
exportQueueBtn.click();
const batchCard = shadow.querySelector('.hud-diff-batch-card');
assert.ok(batchCard, 'Consolidated V2 batch export panel opens in queue');
const batchJson = JSON.parse(batchCard.querySelector('.hud-diff-json-pre').textContent);
assert.equal(batchJson.patches.length, 2);

const batchDiffTab = batchCard.querySelectorAll('.hud-diff-seg-btn').find((b) => b.textContent === 'Diff');
assert.ok(batchDiffTab);
batchDiffTab.click();
assert.equal(hud.getState().batchDiffViewMode, 'diff');
assert.equal(hud.getState().itemDiffViewMode, 'json', 'Switching batch tab does not affect itemDiffViewMode');
assert.equal(hud.getState().checkDiffViewMode, 'diff', 'Switching batch tab does not affect checkDiffViewMode');

const checkAllBtn = shadow.querySelectorAll('button').find((b) => b.textContent.startsWith('🔍 Check All'));
assert.ok(checkAllBtn);
await checkAllBtn.onclick();

const statusBox = shadow.querySelector('.hud-status-box');
assert.ok(statusBox.textContent.includes('Changed Files Differences'));
assert.ok(statusBox.textContent.includes('worker'), 'Check Results diff shows authoritative worker source');
assert.equal(statusBox.querySelectorAll('.hud-diff-file-block').length, 3, 'Check Results opens directly in diff mode');

const statusJsonTab = statusBox.querySelectorAll('.hud-diff-seg-btn').find((b) => b.textContent === 'V2 JSON');
statusJsonTab.click();
assert.equal(hud.getState().checkDiffViewMode, 'json');
assert.equal(hud.getState().batchDiffViewMode, 'diff', 'Switching Check Results tab does not affect batchDiffViewMode');
assert.equal(hud.getState().itemDiffViewMode, 'json', 'Switching Check Results tab does not affect itemDiffViewMode');

const statusDiffTab = statusBox.querySelectorAll('.hud-diff-seg-btn').find((b) => b.textContent === 'Diff');
statusDiffTab.click();
assert.equal(hud.getState().checkDiffViewMode, 'diff');
assert.ok(statusBox.querySelectorAll('.hud-diff-file-block').length === 3);

const inlineApplyBtn = statusBox.querySelectorAll('.hud-diff-tool-btn').find((b) => b.textContent.includes('Apply'));
assert.ok(inlineApplyBtn, 'Inline Apply control renders in Check Results');
await inlineApplyBtn.onclick();
await new Promise((r) => setTimeout(r, 20));
assert.equal(hud.getState().status, 'COMMITTED');
assert.equal(hud.getState().harvestedPatches.length, 0);

/* ------------------ 3. EOL-only, Truncated & Partial PREFLIGHT_FAILED HUD Rendering ------------------ */

hud.addHarvestedPatch({
  id: 'eol-local-patch',
  mode: 'v2_json',
  commitMessage: 'chore: add trailing newline',
  payload: {
    commitMessage: 'chore: add trailing newline',
    patches: [
      {
        path: 'src/eol.ts',
        action: 'modify',
        blocks: [{ search: 'export const x = 1;', replace: 'export const x = 1;\n' }],
      },
    ],
  },
  timestamp: '10:05:00',
});

const eolDiffBtn = shadow.querySelectorAll('button').find((b) => b.textContent === 'Diff');
assert.ok(eolDiffBtn, 'Diff button present for EOL-only queued patch');
eolDiffBtn.click();
assert.equal(hud.getState().itemDiffViewMode, 'json', 'Item drawer preserves independent itemDiffViewMode');
const eolItemDiffTab = shadow.querySelector('.hud-diff-drawer').querySelectorAll('.hud-diff-seg-btn').find((b) => b.textContent === 'Diff');
assert.ok(eolItemDiffTab, 'Item drawer Diff segment button present');
eolItemDiffTab.click();
assert.equal(hud.getState().itemDiffViewMode, 'diff');
assert.ok(
  shadow.querySelectorAll('.hud-diff-meta-tag').some((el) => el.classList.contains('eol') && el.textContent === 'EOL only'),
  'EOL-only badge renders in local diff inspector',
);
assert.ok(
  shadow
    .querySelectorAll('.hud-diff-line')
    .some((el) => el.classList.contains('eol') && el.textContent.includes('\\ Line endings / trailing newline changed')),
  'EOL-only meta line renders distinctly in local diff inspector',
);

// Worker dry-run returning both an EOL-only diff and a truncated diff
setNextDryRunResponse({
  status: 'VALIDATED',
  diffSummary: [
    {
      path: 'src/eol.ts',
      action: 'modify',
      additions: 0,
      deletions: 0,
      unifiedDiff: '\\ Line endings / trailing newline changed',
    },
    {
      path: 'src/huge.ts',
      action: 'modify',
      additions: 400,
      deletions: 0,
      truncated: true,
      unifiedDiff: '@@ -1,1 +1,2 @@\n const a = 1;\n+const b = 2;\n... [diff truncated]',
    },
  ],
});
const checkEolTruncBtn = shadow.querySelectorAll('button').find((b) => b.textContent.startsWith('🔍 Check All'));
assert.ok(checkEolTruncBtn);
await checkEolTruncBtn.onclick();
assert.ok(
  statusBox.querySelectorAll('.hud-diff-meta-tag').some((el) => el.classList.contains('eol')),
  'Check Results shows EOL-only badge',
);
assert.ok(
  statusBox.querySelectorAll('.hud-diff-meta-tag').some((el) => el.classList.contains('truncated')),
  'Check Results shows truncated badge',
);
assert.ok(
  statusBox.querySelectorAll('.hud-diff-line').some((el) => el.classList.contains('truncated') && el.textContent.includes('truncated')),
  'Check Results highlights truncated meta line',
);

// Partial PREFLIGHT_FAILED dry-run (1 valid file diff + 1 failed file)
hud.updateState({ harvestedPatches: [], expandedDiffKey: null });
hud.addHarvestedPatch({
  id: 'partial-batch-patch',
  mode: 'v2_json',
  commitMessage: 'partial failure',
  payload: {
    commitMessage: 'partial failure',
    patches: [
      { path: 'src/added2.ts', action: 'create', fullContent: 'export const validPart = true;\n' },
      { path: 'src/broken.ts', action: 'modify', blocks: [{ search: 'NON_EXISTENT_ANCHOR', replace: 'x' }] },
    ],
  },
  timestamp: '10:06:00',
});

setNextDryRunResponse(dryRunPartialRes);
const checkPartialBtn = shadow.querySelectorAll('button').find((b) => b.textContent.startsWith('🔍 Check All'));
assert.ok(checkPartialBtn);
await checkPartialBtn.onclick();

assert.equal(hud.getState().status, 'PREFLIGHT_FAILED');
assert.equal(hud.getState().lastCheckDiffs?.length, 1);
assert.ok(hud.getState().lastCheckedPayload, 'Canonical payload preserved when partial worker diffs exist');
assert.equal(hud.getState().lastCheckScopeLabel, 'batch');
assert.equal(hud.getState().checkDiffExpanded, false);

const partialToggle = statusBox.querySelector('.hud-diff-collapse-toggle');
assert.ok(partialToggle && partialToggle.textContent.includes('Changed Files Differences (Partial)'));
partialToggle.click();
const partialFileBlocks = statusBox.querySelectorAll('.hud-diff-file-block');
assert.equal(partialFileBlocks.length, 1, 'Partial preflight diff displays only validated worker file diffs');
assert.ok(partialFileBlocks[0].textContent.includes('src/added2.ts'));
const disabledApplyBtn = statusBox.querySelectorAll('.hud-diff-tool-btn').find((b) => b.textContent.includes('Apply'));
assert.ok(disabledApplyBtn && disabledApplyBtn.disabled === true, 'Inline Apply stays disabled on PREFLIGHT_FAILED');

// Non-dryRun Apply All returning PREFLIGHT_FAILED with partial diffSummary also preserves payload + scope
setNextApplyResponse(dryRunPartialRes);
const applyPartialBtn = shadow.querySelectorAll('button').find((b) => b.textContent.startsWith('⚡ Apply All'));
assert.ok(applyPartialBtn);
await applyPartialBtn.onclick();
assert.equal(hud.getState().status, 'PREFLIGHT_FAILED');
assert.equal(hud.getState().lastCheckDiffs?.length, 1);
assert.ok(hud.getState().lastCheckedPayload, 'Apply PREFLIGHT_FAILED preserves payload when partial worker diffs exist');
assert.ok(statusBox.querySelector('.hud-diff-collapse-toggle'), 'Check Results partial diff section stays available after Apply failure');

// PREFLIGHT_FAILED with zero valid worker diffs hides Check Results diff section and clears stale payload/scope
setNextDryRunResponse({
  status: 'PREFLIGHT_FAILED',
  errors: [{ stage: 'patch', file: 'src/broken.ts', message: 'Anchor not found' }],
  diffSummary: [],
});
const checkAllFailBtn = shadow.querySelectorAll('button').find((b) => b.textContent.startsWith('🔍 Check All'));
await checkAllFailBtn.onclick();
assert.equal(hud.getState().status, 'PREFLIGHT_FAILED');
assert.equal(hud.getState().lastCheckedPayload, null);
assert.equal(hud.getState().lastCheckScopeLabel, undefined);
assert.equal(statusBox.querySelector('.hud-diff-collapse-toggle'), null, 'No diff section rendered when PREFLIGHT_FAILED has zero valid diffs');

/* ------------------ 4. NO_CHANGES_NEEDED Hiding & Check-Diff State Invalidations ------------------ */

const assertCheckDiffCleared = (reason) => {
  const st = hud.getState();
  assert.equal(st.lastCheckDiffs?.length ?? 0, 0, `${reason}: lastCheckDiffs cleared`);
  assert.equal(st.lastCheckedPayload, null, `${reason}: lastCheckedPayload cleared`);
  assert.equal(st.lastCheckScopeLabel, undefined, `${reason}: lastCheckScopeLabel cleared`);
  assert.equal(st.lastCheckFocusedPatchId, undefined, `${reason}: lastCheckFocusedPatchId cleared`);
  assert.equal(st.checkDiffExpanded, false, `${reason}: checkDiffExpanded cleared`);
  assert.equal(statusBox.querySelector('.hud-diff-collapse-toggle'), null, `${reason}: Check Results diff hidden`);
};

const runValidatedCheck = async () => {
  setNextDryRunResponse(dryRunValidRes);
  const btn = shadow.querySelectorAll('button').find((b) => b.textContent.startsWith('🔍 Check All'));
  assert.ok(btn);
  await btn.onclick();
  assert.ok(statusBox.querySelector('.hud-diff-collapse-toggle'), 'Check Results diff populated before transition');
};

hud.updateState({ harvestedPatches: [], expandedDiffKey: null });
const invPatch = {
  id: 'inv-patch-1',
  mode: 'v2_json',
  commitMessage: 'chore: invariant test patch',
  payload: {
    commitMessage: 'chore: invariant test patch',
    patches: [{ path: 'src/inv.ts', action: 'create', fullContent: 'export const inv = 1;\n' }],
  },
  timestamp: '10:10:00',
};
hud.addHarvestedPatch(invPatch);

// 4a. Dry-run NO_CHANGES_NEEDED hides Check Results diff section completely
await runValidatedCheck();
setNextDryRunResponse({ status: 'NO_CHANGES_NEEDED', diffSummary: [], newHeadOid: OID_MAIN });
await shadow.querySelectorAll('button').find((b) => b.textContent.startsWith('🔍 Check All')).onclick();
assertCheckDiffCleared('Dry-run NO_CHANGES_NEEDED');

// 4b. Single-apply NO_CHANGES_NEEDED hides Check Results diff section completely
await runValidatedCheck();
setNextApplyResponse({ status: 'NO_CHANGES_NEEDED', diffSummary: [], newHeadOid: OID_MAIN, targetBranch: 'main' });
await hud.handleApplyPatch(invPatch);
assertCheckDiffCleared('Single-apply NO_CHANGES_NEEDED');

// 4c. Revise & Restore invalidate stale check diffs
hud.addHarvestedPatch(invPatch);
await runValidatedCheck();
const reviseBtn = shadow.querySelectorAll('button').find((b) => b.textContent === 'Revise');
assert.ok(reviseBtn);
reviseBtn.click();
assertCheckDiffCleared('Revise');

// Re-populate check state before Restore (e.g. focused check on parked item)
hud.updateState({
  lastCheckDiffs: dryRunValidRes.diffSummary,
  lastCheckedPayload: invPatch.payload,
  lastCheckScopeLabel: 'focused',
  lastCheckFocusedPatchId: invPatch.id,
  checkDiffExpanded: true,
});
const restoreBtn = shadow.querySelectorAll('button').find((b) => b.textContent === 'Restore');
assert.ok(restoreBtn);
restoreBtn.click();
assertCheckDiffCleared('Restore');

// 4d. New harvest (addHarvestedPatch) invalidates check diffs
await runValidatedCheck();
hud.addHarvestedPatch({
  id: 'inv-patch-2',
  mode: 'v2_json',
  commitMessage: 'chore: second harvested patch',
  payload: {
    commitMessage: 'chore: second harvested patch',
    patches: [{ path: 'src/inv2.ts', action: 'create', fullContent: 'export const inv2 = 2;\n' }],
  },
  timestamp: '10:11:00',
});
assertCheckDiffCleared('New harvest');

// 4e. targetBranch edit (resetTargetOidAndCiState) invalidates check diffs
const targetBranchInput = shadow.querySelector('.hud-target-branch-combo').querySelector('input');
assert.ok(targetBranchInput);
await runValidatedCheck();
targetBranchInput.value = 'feature/diff-test';
targetBranchInput.onchange();
assertCheckDiffCleared('targetBranch change');

// 4f. targetBranch Clear (executeTargetBranchClear) invalidates check diffs
await runValidatedCheck();
const clearTargetBtn = shadow.querySelector('.hud-target-clear-btn');
assert.ok(clearTargetBtn);
clearTargetBtn.click();
assertCheckDiffCleared('targetBranch Clear');

// 4g. targetBranch Adopt (executeTargetBranchAdopt) invalidates check diffs
targetBranchInput.value = 'feature/adopt-test';
targetBranchInput.onchange();
await runValidatedCheck();
const adoptTargetBtn = shadow.querySelector('.hud-target-adopt-btn');
assert.ok(adoptTargetBtn && !adoptTargetBtn.disabled);
adoptTargetBtn.click();
assertCheckDiffCleared('targetBranch Adopt');

// 4h. MERGED invalidates check diffs
hud.updateState({ headOid: OID_MAIN });
targetBranchInput.value = 'feature/merge-test';
targetBranchInput.onchange();
await runValidatedCheck();
const mergeBtn = shadow.querySelector('.hud-merge-btn');
assert.ok(mergeBtn && !mergeBtn.disabled);
mergeBtn.click();
const confirmMergeBtn = shadow
  .querySelector('.hud-merge-confirm-bar')
  .querySelectorAll('button')
  .find((b) => b.textContent.includes('Confirm Merge'));
assert.ok(confirmMergeBtn);
await confirmMergeBtn.onclick();
assert.equal(hud.getState().status, 'COMMITTED');
assertCheckDiffCleared('MERGED');

console.log('ALL HUD DIFF & V2 EXPORT REGRESSION CHECKS PASSED');
process.exit(0);

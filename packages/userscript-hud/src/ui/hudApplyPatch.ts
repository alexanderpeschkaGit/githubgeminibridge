import type { HarvestedPatch, HudConfig, HudState } from '../types';
import { requestWorkerPatch } from '../services/workerClient';
import { buildWorkerPatchRequest, patchSnapshotRequiredMessage } from '../services/patchOidState';
import { applyPatchResponseOids } from '../services/patchOidStore';
import { removeHarvestedPatch } from '../services/patchQueue';
import { resolvePatchPaths } from '../services/patchPaths';
import { buildCanonicalV2Payload } from '../services/v2PatchDiff';
import { formatLiveHeadMoveHint, handleConflictOrError, handlePreflightFailure } from './hudPatchStatus';
import { capturePreApplyBranchOid, recordCommittedApplyInHistory } from './hudHistoryAction';
import { createClearedCheckDiffState } from './hudDiffView';
import { ensureSourceHeadOid, recordSuccessfulPatchConfig } from './hudHolisticPatch';

export { runHolisticQueuePatch, type HolisticQueuePatchDeps } from './hudHolisticPatch';

export interface HudApplyPatchDeps {
  config: HudConfig;
  state: HudState;
  openPanel: () => void;
  updateState: (partial: Partial<HudState>) => void;
  onApplyPatchCustom?: (patch: HarvestedPatch) => Promise<boolean>;
  onConversationRepoBound?: () => void;
  onPatchCommitted?: (info: { branch: string; newHeadOid?: string }) => void;
}

/** Applies one harvested patch through the worker, including OID recovery and manual repair metadata. */
export async function applyHudPatch(
  patch: HarvestedPatch,
  {
    config,
    state,
    openPanel,
    updateState,
    onApplyPatchCustom,
    onConversationRepoBound,
    onPatchCommitted,
  }: HudApplyPatchDeps,
): Promise<boolean> {
  if (onApplyPatchCustom) return onApplyPatchCustom(patch);

  openPanel();

  // A patch without a detected path can never succeed. Ask once, keep the answer in
  // the queue entry so a retry/self-healing round does not prompt again.
  const resolvedPaths = resolvePatchPaths(patch.payload, (index, total) => {
    if (typeof window === 'undefined' || typeof window.prompt !== 'function') return null;
    return window.prompt(`File path for patch ${index}/${total} (repo-relative, e.g. src/App.tsx):`, '');
  });
  if (resolvedPaths.cancelled) {
    updateState({
      status: 'ERROR',
      statusMessage: `❌ ${resolvedPaths.reason}`,
    });
    return false;
  }
  const effectivePayload = resolvedPaths.payload;
  state.harvestedPatches = state.harvestedPatches.map((entry) =>
    entry.id === patch.id ? { ...entry, payload: effectivePayload } : entry,
  );

  updateState({
    status: 'PATCHING',
    statusMessage: `⏳ Applying patch: "${patch.commitMessage}"...`,
  });

  try {
    await ensureSourceHeadOid(config, state, updateState, patch.commitMessage);

    if (state.headOid) {
      const preApplyOid = capturePreApplyBranchOid(config, state);
      const patchReq = buildWorkerPatchRequest(config, state, effectivePayload);

      const res = await requestWorkerPatch(config, patchReq);
      if (res.status === 'COMMITTED') {
        recordSuccessfulPatchConfig(config, onConversationRepoBound);
        recordCommittedApplyInHistory(
          config,
          res,
          preApplyOid,
          effectivePayload.commitMessage || patch.commitMessage,
          effectivePayload.patches.length,
        );
        state.harvestedPatches = removeHarvestedPatch(state.harvestedPatches, patch.id);
        applyPatchResponseOids(config, state, res);
        const branchLabel = res.targetBranch || config.branch;
        const prMsg = res.pullRequestUrl ? ` | 🔗 PR: ${res.pullRequestUrl}` : '';
        updateState({
          status: 'COMMITTED',
          statusMessage: `✅ Committed to ${branchLabel}: ${res.newHeadOid ? res.newHeadOid.slice(0, 7) : 'OK'} (${patch.commitMessage})${prMsg}`,
          retryCount: 0,
          lastErrors: [],
          lastFileContexts: [],
          lastRepairMeta: undefined,
          lastCheckDiffs: [],
          lastCheckedPayload: null,
          lastCheckScopeLabel: undefined,
          lastCheckFocusedPatchId: undefined,
          expandedDiffKey: null,
          checkDiffExpanded: false,
          repairPromptInserted: false,
          nextBatchPromptInserted: false,
        });
        onPatchCommitted?.({ branch: branchLabel, newHeadOid: res.newHeadOid });
        return true;
      }

      if (res.status === 'PREFLIGHT_FAILED') {
        const patchTargetFiles = Array.from(new Set(effectivePayload.patches.map((p) => p.path).filter(Boolean)));
        return handlePreflightFailure(
          res,
          config,
          state,
          updateState,
          'Preflight failed.',
          patchTargetFiles,
          effectivePayload.commitMessage || patch.commitMessage,
          effectivePayload.patches,
          {
            checkedPayload: buildCanonicalV2Payload({ ...patch, payload: effectivePayload }),
            scopeLabel: 'focused',
            focusedPatchId: patch.id,
          },
        );
      }

      if (res.status === 'GIT_CONFLICT' || res.status === 'ERROR' || res.status === 'LOCAL_HEAD_MISMATCH') {
        return handleConflictOrError(res, config, state, updateState);
      }

      if (res.status === 'VALIDATED') {
        applyPatchResponseOids(config, state, res);
        updateState({
          status: 'IDLE',
          statusMessage: `✅ Patch passed preflight & syntax validation (dry-run): ${patch.commitMessage}${formatLiveHeadMoveHint(res, config)}`,
          lastErrors: [],
          lastFileContexts: [],
          lastRepairMeta: undefined,
          lastCheckDiffs: res.diffSummary || [],
          lastCheckedPayload: buildCanonicalV2Payload({ ...patch, payload: effectivePayload }),
          lastCheckScopeLabel: 'focused',
          lastCheckFocusedPatchId: patch.id,
          checkDiffExpanded: true,
          retryCount: 0,
          repairPromptInserted: false,
          nextBatchPromptInserted: false,
        });
        return true;
      }

      if (res.status === 'NO_CHANGES_NEEDED') {
        recordSuccessfulPatchConfig(config, onConversationRepoBound);
        state.harvestedPatches = removeHarvestedPatch(state.harvestedPatches, patch.id);
        applyPatchResponseOids(config, state, res);
        updateState({
          status: 'IDLE',
          statusMessage: `ℹ️ No changes needed (idempotent patch).`,
          lastErrors: [],
          lastFileContexts: [],
          lastRepairMeta: undefined,
          ...createClearedCheckDiffState(),
          expandedDiffKey: null,
          repairPromptInserted: false,
          nextBatchPromptInserted: false,
        });
        return true;
      }

      throw new Error(`Unexpected worker response status: "${res.status}"`);
    }

    // Without a mix snapshot there is no expectedHeadOid to validate against.
    // A silent V1 /push fallback would commit against an unknown revision.
    throw new Error(patchSnapshotRequiredMessage(config, patch.commitMessage));
  } catch (err: any) {
    updateState({
      status: 'ERROR',
      statusMessage: `❌ Patch error: ${err.message || String(err)}`,
    });
    return false;
  }
}

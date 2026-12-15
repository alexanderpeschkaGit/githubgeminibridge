import type { HarvestedPatch, HudConfig, HudState } from '../types';
import type { HudDomElements } from './hudStylesAndDom';
import { activeQueue, enqueueHarvestedPatch, findDuplicatePatchId, runPatchQueue } from '../services/patchQueue';
import {
  buildHudReviewScope,
  buildReviewScopeKey,
  getPendingForScope,
  isRevisionPending,
  pathsOverlap,
  restoreRevisionPending,
} from '../services/patchReviewStore';
import { applyHudPatch, runHolisticQueuePatch } from './hudApplyPatch';
import { createClearedCheckDiffState } from './hudDiffView';
import { executeHudHistoryStep } from './hudHistoryAction';

export interface HudQueueActionsDeps {
  dom: HudDomElements;
  config: HudConfig;
  state: HudState;
  openPanel: () => void;
  updateState: (partial: Partial<HudState>) => void;
  renderState: () => void;
  onApplyPatchCustom?: (patch: HarvestedPatch) => Promise<boolean>;
  onConversationRepoBound?: () => void;
  onPatchCommitted?: (info: { branch: string; newHeadOid?: string }) => void;
}

export interface HudQueueActionsController {
  handleApplyPatch: (patch: HarvestedPatch) => Promise<boolean>;
  handleCheckPatch: (patch: HarvestedPatch) => Promise<boolean>;
  addHarvestedPatch: (patch: HarvestedPatch) => void;
  markQueueSuperseded: (ids: string[]) => void;
  clearSupersededPatches: () => void;
}

export function bindHudQueueActions(deps: HudQueueActionsDeps): HudQueueActionsController {
  const {
    dom,
    config,
    state,
    openPanel,
    updateState,
    renderState,
    onApplyPatchCustom,
    onConversationRepoBound,
    onPatchCommitted,
  } = deps;
  let supersededPatchIds = new Set<string>();

  const handleApplyPatch = (patch: HarvestedPatch): Promise<boolean> =>
    applyHudPatch(patch, {
      config,
      state,
      openPanel,
      updateState: (partial) => updateState(partial),
      onApplyPatchCustom,
      onConversationRepoBound,
      onPatchCommitted,
    });

  const handleCheckPatch = async (patch: HarvestedPatch): Promise<boolean> => {
    openPanel();
    // Focused dry-run: the real state is passed so a failed check can park the
    // actual queued patch as revision-pending without touching batch supersede state.
    return runHolisticQueuePatch({
      config,
      state,
      openPanel,
      updateState: (partial: Partial<HudState>) => updateState(partial),
      dryRun: true,
      isFocused: true,
      focusedPatchId: patch.id,
      focusedPatch: patch,
    });
  };

  dom.clearQueueBtn.onclick = () => {
    state.harvestedPatches = [];
    state.expandedDiffKey = null;
    state.lastCheckDiffs = [];
    state.lastCheckedPayload = null;
    state.lastCheckScopeLabel = undefined;
    state.lastCheckFocusedPatchId = undefined;
    state.checkDiffExpanded = false;
    supersededPatchIds.clear();
    renderState();
  };

  if (dom.exportQueueBtn) {
    dom.exportQueueBtn.onclick = () => {
      if (activeQueue(state.harvestedPatches).length === 0) return;
      const nextKey = state.expandedDiffKey === 'queue-batch' ? null : 'queue-batch';
      updateState({
        expandedDiffKey: nextKey,
        ...(nextKey && !state.batchDiffViewMode ? { batchDiffViewMode: 'json' } : {}),
      });
    };
  }

  dom.checkAllBtn.onclick = async () => {
    if (state.harvestedPatches.length === 0 || state.status === 'PATCHING' || state.status === 'MIXING') return;
    await runHolisticQueuePatch({
      config,
      state,
      openPanel,
      updateState: (partial) => updateState(partial),
      dryRun: true,
      isFocused: false,
    });
  };

  dom.applyAllBtn.onclick = async () => {
    if (state.harvestedPatches.length === 0 || state.status === 'PATCHING' || state.status === 'MIXING') return;

    if (onApplyPatchCustom) {
      const { applied, total } = await runPatchQueue(
        state.harvestedPatches,
        handleApplyPatch,
        (patch, index, totalCount) => {
          updateState({
            status: 'PATCHING',
            statusMessage: `⏳ [${index + 1}/${totalCount}] Applying patch: "${patch.commitMessage}"...`,
          });
        },
      );
      if (applied === total) {
        updateState({
          status: 'COMMITTED',
          statusMessage: `🎉 All ${applied} patches successfully applied and committed!`,
        });
      }
      return;
    }

    await runHolisticQueuePatch({
      config,
      state,
      openPanel,
      updateState: (partial) => updateState(partial),
      dryRun: false,
      isFocused: false,
      onConversationRepoBound,
      onPatchCommitted,
    });
  };

  dom.undoApplyBtn.onclick = async () => {
    await executeHudHistoryStep('undo', {
      config,
      state,
      openPanel,
      updateState: (partial) => updateState(partial),
    });
  };

  dom.redoApplyBtn.onclick = async () => {
    await executeHudHistoryStep('redo', {
      config,
      state,
      openPanel,
      updateState: (partial) => updateState(partial),
    });
  };

  const addHarvestedPatch = (patch: HarvestedPatch): void => {
    const duplicateId = findDuplicatePatchId(state.harvestedPatches, patch);
    if (duplicateId !== null) {
      supersededPatchIds.delete(duplicateId);
      return;
    }
    const scope = buildHudReviewScope(config);
    // Reload-safe parked patches: keep them visible and restorable in the queue
    // while activeQueue excludes reviewStatus === 'revision-pending' from checks/commits.
    if (isRevisionPending(patch.id, scope)) {
      const parkedPatch: HarvestedPatch = {
        ...patch,
        reviewStatus: 'revision-pending',
      };
      const nextParked = enqueueHarvestedPatch(state.harvestedPatches, parkedPatch);
      if (nextParked === state.harvestedPatches) return;
      state.harvestedPatches = nextParked;
      Object.assign(state, createClearedCheckDiffState());
      renderState();
      return;
    }
    if (supersededPatchIds.size > 0) {
      state.harvestedPatches = state.harvestedPatches.filter((p) => !supersededPatchIds.has(p.id));
      supersededPatchIds.clear();
    }
    // Check for overlap replacement across other pending entries for this scope.
    try {
      const pendingList = getPendingForScope(buildReviewScopeKey(scope));
      const thisPaths = (patch.payload?.patches || [])
        .map((op) => op.path)
        .filter((path): path is string => Boolean(path));
      for (const pending of pendingList) {
        if (!pathsOverlap(thisPaths, pending.paths)) continue;
        if (pending.patchId === patch.id) continue;
        // remove predecessor if present
        if (pending.patchId) {
          state.harvestedPatches = state.harvestedPatches.filter((p) => p.id !== pending.patchId);
        }
        restoreRevisionPending(pending.patchId, scope);
      }
    } catch {}
    const next = enqueueHarvestedPatch(state.harvestedPatches, patch);
    if (next === state.harvestedPatches) return;
    state.harvestedPatches = next;
    Object.assign(state, createClearedCheckDiffState());
    renderState();
  };

  return {
    handleApplyPatch,
    handleCheckPatch,
    addHarvestedPatch,
    markQueueSuperseded: (ids: string[]) => {
      supersededPatchIds = new Set(ids);
    },
    clearSupersededPatches: () => {
      supersededPatchIds.clear();
    },
  };
}

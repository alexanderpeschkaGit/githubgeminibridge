import type {
  HudConfig,
  HudState,
  WorkerHistoryDirection,
  WorkerHistoryMode,
  WorkerPatchResponse,
} from '../types';
import {
  buildConfigHistoryScopeKey,
  commitRedoTransition,
  commitUndoTransition,
  getApplyHistorySummary,
  normalizeHistoryBranchName,
  recordAppliedCommit,
  resolveEffectiveTargetBranch,
} from '../services/applyHistoryStore';
import { setSourceHeadOid } from '../services/patchOidStore';
import { formatFullRepoName, setStoredValue } from '../services/storage';
import { requestHistoryStep } from '../services/workerClient';
import type { HudDomElements } from './hudStylesAndDom';

const OID_REGEX = /^[0-9a-f]{40}$/i;

export interface HudHistoryActionDeps {
  config: HudConfig;
  state: HudState;
  openPanel: () => void;
  updateState: (partial: Partial<HudState>) => void;
  requestStep?: typeof requestHistoryStep;
}

/** Resolves the best-known pre-apply OID for the effective target branch before sending /api/patch. */
export function capturePreApplyBranchOid(config: HudConfig, state: HudState): string {
  const sourceBranch = normalizeHistoryBranchName(config.branch);
  const targetBranch = resolveEffectiveTargetBranch(config);
  if (
    targetBranch &&
    targetBranch !== sourceBranch &&
    state.targetHeadOid &&
    normalizeHistoryBranchName(state.targetHeadBranch) === targetBranch
  ) {
    return state.targetHeadOid;
  }
  return state.headOid || '';
}

/** Records a committed patch/batch into the scoped undo history store. */
export function recordCommittedApplyInHistory(
  config: HudConfig,
  res: WorkerPatchResponse,
  fallbackBeforeOid: string,
  commitMessage: string,
  filesChanged?: number,
): void {
  if (res.status !== 'COMMITTED' || !res.newHeadOid || !OID_REGEX.test(res.newHeadOid)) {
    return;
  }
  const beforeOid =
    res.previousHeadOid && OID_REGEX.test(res.previousHeadOid) ? res.previousHeadOid : fallbackBeforeOid;
  if (!beforeOid || !OID_REGEX.test(beforeOid)) {
    return;
  }
  const effectiveBranch = resolveEffectiveTargetBranch(config, res.targetBranch);
  const scopeKey = buildConfigHistoryScopeKey(config, effectiveBranch);
  if (!scopeKey) return;
  try {
    recordAppliedCommit(scopeKey, {
      beforeOid,
      afterOid: res.newHeadOid,
      commitMessage,
      filesChanged,
    });
  } catch {
    // History recording must never break a committed patch flow.
  }
}

function applyHistoryOidToHud(config: HudConfig, state: HudState, branch: string, newHeadOid: string): void {
  const cleanSource = normalizeHistoryBranchName(config.branch);
  const cleanTarget = normalizeHistoryBranchName(branch);
  if (!cleanTarget || cleanTarget === cleanSource) {
    setSourceHeadOid(config, state, newHeadOid);
    return;
  }
  state.targetHeadOid = newHeadOid;
  state.targetHeadBranch = cleanTarget;
  setStoredValue('target_head_oid', newHeadOid);
  setStoredValue('target_head_branch', cleanTarget);
}

function resolveUndoMode(config: HudConfig): WorkerHistoryMode {
  return config.undoMode === 'revert_commit' ? 'revert_commit' : 'ref_move';
}

/** Syncs the compact Undo (↩) and Redo (↪) buttons and quiet counter with the active repo/branch scope. */
export function syncHistoryButtons(dom: Partial<HudDomElements>, config: HudConfig, state: HudState): void {
  const isBusy = state.status === 'MIXING' || state.status === 'PATCHING';
  const branch = resolveEffectiveTargetBranch(config);
  const fullRepo = formatFullRepoName(config.repo, config.owner);
  const scopeLabel = fullRepo && branch ? `${fullRepo}@${branch}` : branch || 'current branch';
  const scopeKey = buildConfigHistoryScopeKey(config, branch);
  const summary = getApplyHistorySummary(scopeKey);
  const undoMode = resolveUndoMode(config);
  const undoModeLabel = undoMode === 'revert_commit' ? 'revert commit' : 'ref reset';

  if (dom.undoModeBtn) {
    const isRevert = undoMode === 'revert_commit';
    dom.undoModeBtn.disabled = isBusy;
    dom.undoModeBtn.setAttribute('aria-pressed', isRevert ? 'true' : 'false');
    dom.undoModeBtn.classList?.toggle('revert-commit', isRevert);
    dom.undoModeBtn.title = isBusy
      ? 'Busy — wait for current operation to finish'
      : isRevert
        ? 'Undo Mode: Safe Revert Commit (non-destructive forward commit — click to switch to Fast Ref Reset)'
        : 'Undo Mode: Fast Ref Reset (force-moves ref — click to switch to Safe Revert Commit)';
  }

  if (dom.undoApplyBtn) {
    const entry = summary.nextUndo;
    const canUndo = Boolean(!isBusy && entry && summary.headOid);
    dom.undoApplyBtn.disabled = !canUndo;
    const tip = entry
      ? `Undo via ${undoModeLabel}: "${entry.commitMessage}" on ${branch} (${summary.headOid.slice(0, 7)} → ${entry.beforeOid.slice(0, 7)})`
      : `Nothing to undo for ${scopeLabel} (mode: ${undoModeLabel})`;
    dom.undoApplyBtn.title = isBusy ? 'Busy — wait for current operation to finish' : tip;
    dom.undoApplyBtn.setAttribute('aria-label', entry ? `Undo last apply: ${entry.commitMessage}` : 'Undo last apply');
  }

  if (dom.redoApplyBtn) {
    const entry = summary.nextRedo;
    const canRedo = Boolean(!isBusy && entry && summary.headOid);
    dom.redoApplyBtn.disabled = !canRedo;
    const tip = entry
      ? `Redo "${entry.commitMessage}" on ${branch} (${summary.headOid.slice(0, 7)} → ${entry.afterOid.slice(0, 7)})`
      : `Nothing to redo for ${scopeLabel}`;
    dom.redoApplyBtn.title = isBusy ? 'Busy — wait for current operation to finish' : tip;
    dom.redoApplyBtn.setAttribute('aria-label', entry ? `Redo apply: ${entry.commitMessage}` : 'Redo apply');
  }

  if (dom.queueHistoryMeta) {
    const parts: string[] = [];
    if (summary.undoCount > 0) parts.push(`↩ ${summary.undoCount}`);
    if (summary.redoCount > 0) parts.push(`↪ ${summary.redoCount}`);
    dom.queueHistoryMeta.textContent = parts.join(' · ');
    dom.queueHistoryMeta.style.display = parts.length > 0 ? 'inline' : 'none';
    dom.queueHistoryMeta.title =
      parts.length > 0 ? `Apply history on ${scopeLabel}: ${summary.undoCount} undo, ${summary.redoCount} redo` : '';
  }
}

/** Executes one Undo or Redo transition against POST /api/history and updates stack + OIDs. */
export async function executeHudHistoryStep(
  direction: WorkerHistoryDirection,
  { config, state, openPanel, updateState, requestStep = requestHistoryStep }: HudHistoryActionDeps,
): Promise<boolean> {
  if (state.status === 'MIXING' || state.status === 'PATCHING') {
    return false;
  }

  const branch = resolveEffectiveTargetBranch(config);
  const fullRepo = formatFullRepoName(config.repo, config.owner);
  const scopeKey = buildConfigHistoryScopeKey(config, branch);
  const summary = getApplyHistorySummary(scopeKey);
  const entry = direction === 'undo' ? summary.nextUndo : summary.nextRedo;

  if (!branch || !fullRepo || !entry || !summary.headOid) {
    return false;
  }

  openPanel();

  const targetOid = direction === 'undo' ? entry.beforeOid : entry.afterOid;
  const verb = direction === 'undo' ? 'Undoing' : 'Redoing';
  updateState({
    status: 'PATCHING',
    statusMessage: `⏳ ${verb} "${entry.commitMessage}" on ${branch} (${summary.headOid.slice(0, 7)} → ${targetOid.slice(0, 7)})...`,
    lastErrors: [],
  });

  try {
    const res = await requestStep(config, {
      repo: fullRepo,
      branch,
      direction,
      expectedHeadOid: summary.headOid,
      targetOid,
      commitMessage: entry.commitMessage,
      preferredMode: resolveUndoMode(config),
    });

    if (res.status === 'UPDATED' && res.newHeadOid) {
      if (direction === 'undo') {
        commitUndoTransition(scopeKey, entry.id, res.newHeadOid);
      } else {
        commitRedoTransition(scopeKey, entry.id, res.newHeadOid);
      }
      applyHistoryOidToHud(config, state, res.branch || branch, res.newHeadOid);
      const shortNew = res.newHeadOid.slice(0, 7);
      const modeDetail =
        res.mode === 'revert_commit'
          ? direction === 'undo'
            ? `via revert commit ${shortNew}`
            : `via reapply commit ${shortNew}`
          : `moved ref to ${shortNew}`;
      const icon = direction === 'undo' ? '↩' : '↪';
      const pastTense = direction === 'undo' ? 'Undid' : 'Redid';
      updateState({
        status: 'COMMITTED',
        headOid: state.headOid,
        targetHeadOid: state.targetHeadOid,
        targetHeadBranch: state.targetHeadBranch,
        retryCount: 0,
        lastErrors: [],
        lastFileContexts: [],
        lastRepairMeta: undefined,
        statusMessage: `${icon} ${pastTense} "${entry.commitMessage}" on ${res.branch || branch} (${modeDetail}).`,
      });
      return true;
    }

    if (res.status === 'NO_CHANGES_NEEDED') {
      updateState({
        status: 'IDLE',
        statusMessage: `ℹ️ Branch "${branch}" is already at ${targetOid.slice(0, 7)}.`,
      });
      return true;
    }

    if (res.status === 'GIT_CONFLICT') {
      updateState({
        status: 'GIT_CONFLICT',
        statusMessage: `⚠️ ${res.errorMessage || `Branch "${branch}" moved externally; ${direction} aborted.`}`,
      });
      return false;
    }

    updateState({
      status: 'ERROR',
      statusMessage: `❌ ${direction === 'undo' ? 'Undo' : 'Redo'} failed: ${res.errorMessage || 'Unknown worker error.'}`,
    });
    return false;
  } catch (err: any) {
    updateState({
      status: 'ERROR',
      statusMessage: `❌ ${direction === 'undo' ? 'Undo' : 'Redo'} error: ${err?.message || String(err)}`,
    });
    return false;
  }
}

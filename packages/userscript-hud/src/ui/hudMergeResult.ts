import type { HudConfig, HudState, MergeBumpKind, WorkerMergeResponse } from '../types';
import { clearPatchOidState, clearTargetOidState, setSourceHeadOid } from '../services/patchOidStore';
import { formatFullRepoName, saveHudConfig } from '../services/storage';
import { recordFromConfig } from '../services/repoHistory';
import { recordConversationRepo } from '../services/chatRepoContext';
import { buildHistoryScopeKey, clearHistoryScope } from '../services/applyHistoryStore';
import { refreshRepoHistorySelectNow } from './hudConfigBindings';
import type { HudDomElements } from './hudStylesAndDom';
import { createClearedCheckDiffState } from './hudDiffView';
import { normalizeBranchForMergeUi } from './hudMergeConfirm';

export const FULL_OID_REGEX = /^[0-9a-f]{40}$/i;

export interface HudMergeSuccessInfo {
  repo: string;
  baseBranch: string;
  targetBranch: string;
  mergeCommitOid?: string;
  mergeMethod?: 'pr_squash' | 'direct_squash';
  bump?: MergeBumpKind;
  branchDeleted?: boolean;
}

export function formatSafeGithubPrSuffix(rawUrl: string | undefined): string {
  if (!rawUrl || typeof rawUrl !== 'string') return '';
  try {
    const parsed = new URL(rawUrl.trim());
    if (parsed.protocol === 'https:' && parsed.hostname === 'github.com') {
      return ` | 🔗 PR: ${parsed.toString()}`;
    }
  } catch {
    // Ignore malformed or non-GitHub URLs
  }
  return '';
}

/** Builds an honest MERGED status line reflecting whether GitHub actually deleted the target branch. */
export function formatMergedStatusMessage(params: {
  mergeMethod?: 'pr_squash' | 'direct_squash';
  targetBranch: string;
  baseBranch: string;
  shortOid: string;
  pullRequestNumber?: number;
  requestedDeleteBranch: boolean;
  branchDeleted?: boolean;
}): string {
  const { mergeMethod, targetBranch, baseBranch, shortOid, pullRequestNumber, requestedDeleteBranch, branchDeleted } =
    params;
  const prLabel = pullRequestNumber ? `PR #${pullRequestNumber}` : 'PR';
  const branchOutcome =
    branchDeleted === false
      ? requestedDeleteBranch
        ? `Target Branch "${targetBranch}" could not be deleted (kept on GitHub)`
        : `Target Branch "${targetBranch}" kept on GitHub`
      : `Target Branch "${targetBranch}" deleted on GitHub`;

  if (mergeMethod === 'direct_squash') {
    return `✅ Direct-squashed "${targetBranch}" into ${baseBranch} (@${shortOid}) — ${branchOutcome} (CI release triggered)`;
  }
  return `✅ Squash-merged ${prLabel} into ${baseBranch} (@${shortOid}) — ${branchOutcome} — CI release triggered (click ⟳ once Actions finish)`;
}

export interface ApplyMergeWorkerResponseParams {
  res: WorkerMergeResponse;
  dom: HudDomElements;
  config: HudConfig;
  state: HudState;
  fullRepo: string;
  baseBranch: string;
  targetBranch: string;
  selectedBump: MergeBumpKind | undefined;
  deleteBranch: boolean;
  updateState: (partial: Partial<HudState>) => void;
  onMergeSucceeded?: (info: HudMergeSuccessInfo) => void;
  onConversationRepoBound?: () => void;
}

export function applyMergeWorkerResponse({
  res,
  dom,
  config,
  state,
  fullRepo,
  baseBranch,
  targetBranch,
  selectedBump,
  deleteBranch,
  updateState,
  onMergeSucceeded,
  onConversationRepoBound,
}: ApplyMergeWorkerResponseParams): void {
  if (res.status === 'MERGED') {
    if (res.mergeCommitOid) {
      setSourceHeadOid(config, state, res.mergeCommitOid);
    }
    clearTargetOidState(state);
    try {
      if (res.branchDeleted !== false) {
        clearHistoryScope(buildHistoryScopeKey(fullRepo, targetBranch, config.owner));
      }
    } catch {
      // Non-fatal history cleanup after merge
    }
    config.targetBranch = '';
    if (dom.targetBranchInput) {
      dom.targetBranchInput.value = '';
    }
    if (dom.mergeBumpSelect) {
      dom.mergeBumpSelect.value = 'auto';
    }
    try {
      saveHudConfig({ targetBranch: '' });
    } catch {
      // Ignore storage failures after remote merge succeeded
    }
    try {
      recordFromConfig(config);
      recordConversationRepo(fullRepo, config.owner);
      onConversationRepoBound?.();
      refreshRepoHistorySelectNow();
    } catch {
      // Ignore history persistence errors
    }

    const shortOid = (res.mergeCommitOid || state.headOid || '').slice(0, 7) || 'OK';
    const mergeStatusMessage = formatMergedStatusMessage({
      mergeMethod: res.mergeMethod,
      targetBranch,
      baseBranch,
      shortOid,
      pullRequestNumber: res.pullRequestNumber,
      requestedDeleteBranch: deleteBranch,
      branchDeleted: res.branchDeleted,
    });
    updateState({
      status: 'COMMITTED',
      headOid: state.headOid,
      targetHeadOid: '',
      targetHeadBranch: '',
      retryCount: 0,
      lastErrors: [],
      lastFileContexts: [],
      lastRepairMeta: undefined,
      ...createClearedCheckDiffState(),
      statusMessage: mergeStatusMessage,
    });
    onMergeSucceeded?.({
      repo: fullRepo,
      baseBranch,
      targetBranch,
      mergeCommitOid: res.mergeCommitOid,
      mergeMethod: res.mergeMethod,
      bump: selectedBump,
      branchDeleted: res.branchDeleted,
    });
    return;
  }

  if (res.status === 'PREFLIGHT_FAILED') {
    const blocked =
      res.forbiddenFiles && res.forbiddenFiles.length > 0
        ? res.forbiddenFiles.join(', ')
        : res.errorMessage || 'forbidden files detected';
    updateState({
      status: 'PREFLIGHT_FAILED',
      lastErrors: [],
      statusMessage: `🚫 Merge blocked (preflight): forbidden file(s) in "${targetBranch}": ${blocked}`,
    });
    return;
  }

  if (res.status === 'MERGE_PENDING') {
    const prSuffix = formatSafeGithubPrSuffix(res.pullRequestUrl);
    const fallbackPending = `GitHub is still processing the PR for "${targetBranch}" into "${baseBranch}" — wait a few seconds and click 🔀 again.`;
    updateState({
      status: 'MERGE_PENDING',
      lastErrors: [],
      statusMessage: `⏳ ${res.errorMessage || fallbackPending}${prSuffix}`,
    });
    return;
  }

  if (res.status === 'GIT_CONFLICT') {
    const prSuffix = formatSafeGithubPrSuffix(res.pullRequestUrl);
    updateState({
      status: 'GIT_CONFLICT',
      lastErrors: [],
      statusMessage: `⚠️ Merge conflict merging "${targetBranch}" into "${baseBranch}": ${res.errorMessage || 'Resolve conflicts on GitHub and retry.'}${prSuffix}`,
    });
    return;
  }

  if (res.status === 'NO_CHANGES_NEEDED') {
    updateState({
      status: 'IDLE',
      lastErrors: [],
      statusMessage: `ℹ️ No changes between "${baseBranch}" and "${targetBranch}" — nothing to merge.`,
    });
    return;
  }

  if (res.status === 'VALIDATED') {
    updateState({
      status: 'IDLE',
      lastErrors: [],
      statusMessage: `✅ Merge dry-run passed (${res.changedFileCount ?? 0} changed file(s) ready to merge into "${baseBranch}").`,
    });
    return;
  }

  updateState({
    status: 'ERROR',
    lastErrors: [],
    statusMessage: `❌ Merge error: ${res.errorMessage || 'Unknown merge error'}`,
  });
}

export interface TargetBranchMutationParams {
  dom: HudDomElements;
  config: HudConfig;
  state: HudState;
  dismissConfirm: () => void;
  onStopCiPolling?: () => void;
  syncMergeBtnFromInputs: () => void;
  updateState: (partial: Partial<HudState>) => void;
}

export function executeTargetBranchClear({
  dom,
  config,
  state,
  dismissConfirm,
  onStopCiPolling,
  syncMergeBtnFromInputs,
  updateState,
}: TargetBranchMutationParams): void {
  dismissConfirm();
  onStopCiPolling?.();
  config.targetBranch = '';
  if (dom.targetBranchInput) {
    dom.targetBranchInput.value = '';
  }
  clearTargetOidState(state);
  try {
    saveHudConfig({ targetBranch: '' });
  } catch {
    // Non-fatal storage error
  }
  syncMergeBtnFromInputs();
  const activeBase = normalizeBranchForMergeUi(dom.branchInput?.value ?? config.branch) || 'main';
  updateState({
    status: 'IDLE',
    lastErrors: [],
    ...createClearedCheckDiffState(),
    targetHeadOid: '',
    targetHeadBranch: '',
    statusMessage: `🧹 Target Branch cleared — commits now target "${activeBase}".`,
  });
}

export function executeTargetBranchAdopt({
  dom,
  config,
  state,
  dismissConfirm,
  onStopCiPolling,
  syncMergeBtnFromInputs,
  updateState,
}: TargetBranchMutationParams): void {
  const target = normalizeBranchForMergeUi(dom.targetBranchInput?.value ?? config.targetBranch);
  const currentBase = normalizeBranchForMergeUi(dom.branchInput?.value ?? config.branch);
  if (!target || target === currentBase) {
    syncMergeBtnFromInputs();
    return;
  }

  dismissConfirm();
  onStopCiPolling?.();

  const trackedTarget = normalizeBranchForMergeUi(state.targetHeadBranch);
  const candidateTargetOid = (state.targetHeadOid || '').trim();
  const matchingTargetOid =
    trackedTarget === target && FULL_OID_REGEX.test(candidateTargetOid) ? candidateTargetOid : '';

  config.branch = target;
  config.targetBranch = target;
  if (dom.branchInput) {
    dom.branchInput.value = target;
  }
  if (dom.targetBranchInput) {
    dom.targetBranchInput.value = target;
  }
  try {
    saveHudConfig({ branch: target, targetBranch: target });
  } catch {
    // Non-fatal storage error
  }

  if (matchingTargetOid) {
    setSourceHeadOid(config, state, matchingTargetOid);
    clearTargetOidState(state);
  } else {
    clearPatchOidState(state);
  }

  if (dom.trigger) {
    const full = formatFullRepoName(dom.repoInput?.value || config.repo, dom.ownerInput?.value || config.owner);
    const baseTitle = full ? `Gemini Edge HUD (${full} @ ${target})` : 'Gemini Edge HUD';
    const waiting = dom.trigger.getAttribute?.('data-update-version')?.trim() || '';
    dom.trigger.title = waiting ? `${baseTitle} — ⬆ Update v${waiting} available` : baseTitle;
  }
  try {
    refreshRepoHistorySelectNow();
  } catch {
    // Non-fatal dropdown refresh error
  }

  const adoptMsg = matchingTargetOid
    ? `⬅️ Adopted Target Branch "${target}" as Branch (HEAD @${matchingTargetOid.slice(0, 7)} preserved). Target Branch matches Branch — Merge disabled until changed.`
    : `⬅️ Adopted Target Branch "${target}" as Branch (Snapshot OID reset — click "Load Repo Mix" if needed). Target Branch matches Branch — Merge disabled until changed.`;

  updateState({
    status: 'IDLE',
    headOid: state.headOid,
    targetHeadOid: '',
    targetHeadBranch: '',
    retryCount: 0,
    lastErrors: [],
    lastFileContexts: [],
    lastRepairMeta: undefined,
    ...createClearedCheckDiffState(),
    repairPromptInserted: false,
    nextBatchPromptInserted: false,
    continuationQueue: [],
    statusMessage: adoptMsg,
  });
  syncMergeBtnFromInputs();
}

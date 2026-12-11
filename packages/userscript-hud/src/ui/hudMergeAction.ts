import type { HudConfig, HudState, MergeBumpKind } from '../types';
import { requestBranchMerge } from '../services/workerClient';
import { clearPatchOidState, clearTargetOidState, setSourceHeadOid } from '../services/patchOidStore';
import { formatFullRepoName, saveHudConfig } from '../services/storage';
import { recordFromConfig } from '../services/repoHistory';
import { recordConversationRepo } from '../services/chatRepoContext';
import { buildHistoryScopeKey, clearHistoryScope } from '../services/applyHistoryStore';
import { refreshRepoHistorySelectNow } from './hudConfigBindings';
import type { HudDomElements } from './hudStylesAndDom';
import {
  buildAdoptTargetTooltip,
  buildMergeButtonTooltip,
  createHudMergeConfirmController,
  isAdoptTargetButtonEnabled,
  isMergeButtonEnabled,
  normalizeBranchForMergeUi,
  normalizeMergeBumpSelection,
  type MergeConfirmPayload,
} from './hudMergeConfirm';

export { isAdoptTargetButtonEnabled, isMergeButtonEnabled, normalizeMergeBumpSelection };

export interface HudMergeSuccessInfo {
  repo: string;
  baseBranch: string;
  targetBranch: string;
  mergeCommitOid?: string;
  mergeMethod?: 'pr_squash' | 'direct_squash';
  bump?: MergeBumpKind;
  branchDeleted?: boolean;
}

export interface HudMergeActionDeps {
  dom: HudDomElements;
  config: HudConfig;
  state: HudState;
  updateState: (partial: Partial<HudState>) => void;
  onMergeSucceeded?: (info: HudMergeSuccessInfo) => void;
  onConversationRepoBound?: () => void;
  onStopCiPolling?: () => void;
}

export interface HudMergeActionHandle {
  dismissConfirm: () => void;
}

const FULL_OID_REGEX = /^[0-9a-f]{40}$/i;

function formatSafeGithubPrSuffix(rawUrl: string | undefined): string {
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

/** Wires the inline 🔀 Merge button, bump selector, ← Target Adopt button, × Clear button, and inline confirm bar. */
export function bindMergeAction({
  dom,
  config,
  state,
  updateState,
  onMergeSucceeded,
  onConversationRepoBound,
  onStopCiPolling,
}: HudMergeActionDeps): HudMergeActionHandle {
  if (!dom.mergeBranchBtn) {
    return { dismissConfirm: () => {} };
  }

  let isMerging = false;

  const syncMergeBtnFromInputs = () => {
    const base = normalizeBranchForMergeUi(dom.branchInput?.value ?? config.branch);
    const target = normalizeBranchForMergeUi(dom.targetBranchInput?.value ?? config.targetBranch);
    const isBusy = isMerging || state.status === 'MIXING' || state.status === 'PATCHING';
    const selectedBump = dom.mergeBumpSelect ? normalizeMergeBumpSelection(dom.mergeBumpSelect.value) : 'auto';
    const canMerge = !isMerging && isMergeButtonEnabled({ branch: base, targetBranch: target }, state.status);
    const canAdopt = !isMerging && isAdoptTargetButtonEnabled({ branch: base, targetBranch: target }, state.status);

    dom.mergeBranchBtn.disabled = !canMerge;
    dom.mergeBranchBtn.title = buildMergeButtonTooltip({
      baseBranch: base,
      targetBranch: target,
      bump: selectedBump,
      isBusy,
    });
    if (dom.mergeBumpSelect) {
      dom.mergeBumpSelect.disabled = !canMerge;
    }
    if (dom.targetBranchAdoptBtn) {
      dom.targetBranchAdoptBtn.disabled = !canAdopt;
      dom.targetBranchAdoptBtn.title = buildAdoptTargetTooltip({
        baseBranch: base,
        targetBranch: target,
        isBusy,
      });
    }
    if (dom.targetBranchClearBtn) {
      dom.targetBranchClearBtn.style.display = target ? 'inline-flex' : 'none';
      dom.targetBranchClearBtn.disabled = isBusy;
    }
  };

  const executeConfirmedMerge = async ({
    repo: fullRepo,
    baseBranch,
    targetBranch,
    bump: selectedBump,
    deleteBranch,
  }: MergeConfirmPayload) => {
    if (isMerging || state.status === 'MIXING' || state.status === 'PATCHING') return;
    if (!isMergeButtonEnabled({ branch: baseBranch, targetBranch }, state.status)) {
      syncMergeBtnFromInputs();
      return;
    }

    isMerging = true;
    syncMergeBtnFromInputs();

    try {
      const bumpLabel =
        selectedBump && selectedBump !== 'auto' ? ` [${selectedBump === 'none' ? 'no-bump' : selectedBump}]` : '';
      updateState({
        status: 'PATCHING',
        lastErrors: [],
        statusMessage: `⏳ Preflight, checking PR readiness & squash-merging "${targetBranch}" into "${baseBranch}"${bumpLabel}...`,
      });

      const res = await requestBranchMerge(config, {
        repo: fullRepo,
        baseBranch,
        targetBranch,
        deleteBranch,
        ...(selectedBump !== undefined ? { bump: selectedBump } : {}),
      });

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
    } catch (err: any) {
      updateState({
        status: 'ERROR',
        lastErrors: [],
        statusMessage: `❌ Merge error: ${err?.message || String(err)}`,
      });
    } finally {
      isMerging = false;
      syncMergeBtnFromInputs();
    }
  };

  const confirmController = createHudMergeConfirmController({
    dom,
    onConfirm: executeConfirmedMerge,
  });

  const handleBranchOrTargetMutation = () => {
    confirmController.dismiss();
    syncMergeBtnFromInputs();
  };

  dom.repoInput?.addEventListener?.('input', () => confirmController.dismiss());
  dom.repoInput?.addEventListener?.('change', () => confirmController.dismiss());
  dom.ownerInput?.addEventListener?.('input', () => confirmController.dismiss());
  dom.ownerInput?.addEventListener?.('change', () => confirmController.dismiss());
  dom.branchInput?.addEventListener?.('input', handleBranchOrTargetMutation);
  dom.branchInput?.addEventListener?.('change', handleBranchOrTargetMutation);
  dom.targetBranchInput?.addEventListener?.('input', handleBranchOrTargetMutation);
  dom.targetBranchInput?.addEventListener?.('change', handleBranchOrTargetMutation);
  dom.mergeBumpSelect?.addEventListener?.('change', () => {
    if (dom.mergeBumpSelect) {
      confirmController.updateBump(normalizeMergeBumpSelection(dom.mergeBumpSelect.value));
    }
    syncMergeBtnFromInputs();
  });

  if (dom.targetBranchClearBtn) {
    dom.targetBranchClearBtn.onclick = () => {
      if (isMerging || state.status === 'MIXING' || state.status === 'PATCHING') return;
      confirmController.dismiss();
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
        targetHeadOid: '',
        targetHeadBranch: '',
        statusMessage: `🧹 Target Branch cleared — commits now target "${activeBase}".`,
      });
    };
  }

  if (dom.targetBranchAdoptBtn) {
    dom.targetBranchAdoptBtn.onclick = () => {
      if (isMerging || state.status === 'MIXING' || state.status === 'PATCHING') return;
      const target = normalizeBranchForMergeUi(dom.targetBranchInput?.value ?? config.targetBranch);
      const currentBase = normalizeBranchForMergeUi(dom.branchInput?.value ?? config.branch);
      if (!target || target === currentBase) {
        syncMergeBtnFromInputs();
        return;
      }

      confirmController.dismiss();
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
        repairPromptInserted: false,
        nextBatchPromptInserted: false,
        continuationQueue: [],
        statusMessage: adoptMsg,
      });
      syncMergeBtnFromInputs();
    };
  }

  dom.mergeBranchBtn.onclick = async () => {
    if (isMerging || state.status === 'MIXING' || state.status === 'PATCHING') return;

    const baseBranch = normalizeBranchForMergeUi(dom.branchInput?.value ?? config.branch);
    const targetBranch = normalizeBranchForMergeUi(dom.targetBranchInput?.value ?? config.targetBranch);
    if (!isMergeButtonEnabled({ branch: baseBranch, targetBranch }, state.status)) {
      confirmController.dismiss();
      syncMergeBtnFromInputs();
      return;
    }

    const selectedBump = dom.mergeBumpSelect ? normalizeMergeBumpSelection(dom.mergeBumpSelect.value) : 'auto';
    const fullRepo = formatFullRepoName(dom.repoInput?.value || config.repo, dom.ownerInput?.value || config.owner);

    if (dom.mergeConfirmBar && dom.mergeConfirmExecBtn) {
      if (confirmController.isOpen()) {
        confirmController.dismiss();
      } else {
        confirmController.open({ repo: fullRepo, baseBranch, targetBranch, bump: selectedBump });
      }
      return;
    }

    await executeConfirmedMerge({
      repo: fullRepo,
      baseBranch,
      targetBranch,
      bump: selectedBump,
      deleteBranch: true,
    });
  };

  syncMergeBtnFromInputs();

  return {
    dismissConfirm: () => confirmController.dismiss(),
  };
}

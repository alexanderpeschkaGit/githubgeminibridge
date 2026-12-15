import type { HudConfig, HudState } from '../types';
import { requestBranchMerge } from '../services/workerClient';
import { formatFullRepoName } from '../services/storage';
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
import {
  applyMergeWorkerResponse,
  executeTargetBranchAdopt,
  executeTargetBranchClear,
  formatMergedStatusMessage,
  type HudMergeSuccessInfo,
} from './hudMergeResult';

export { isAdoptTargetButtonEnabled, isMergeButtonEnabled, normalizeMergeBumpSelection };
export { formatMergedStatusMessage, type HudMergeSuccessInfo };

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

      applyMergeWorkerResponse({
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
      executeTargetBranchClear({
        dom,
        config,
        state,
        dismissConfirm: () => confirmController.dismiss(),
        onStopCiPolling,
        syncMergeBtnFromInputs,
        updateState,
      });
    };
  }

  if (dom.targetBranchAdoptBtn) {
    dom.targetBranchAdoptBtn.onclick = () => {
      if (isMerging || state.status === 'MIXING' || state.status === 'PATCHING') return;
      executeTargetBranchAdopt({
        dom,
        config,
        state,
        dismissConfirm: () => confirmController.dismiss(),
        onStopCiPolling,
        syncMergeBtnFromInputs,
        updateState,
      });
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


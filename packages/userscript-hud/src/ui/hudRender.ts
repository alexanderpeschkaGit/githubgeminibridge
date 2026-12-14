import type { HarvestedPatch, HudConfig, HudState, LinterError } from '../types';
import { injectPromptText } from '../dom/injector';
import { buildNextBatchPrompt, NEXT_BATCH_PROMPT_PREFIX } from '../services/batchFormula';
import { getActivePlatformLimits } from '../services/platform';
import { analyzeWrongRepoOrBranchFailure, formatWrongRepoWarning } from '../services/preflightDiagnostics';
import { formatFullRepoName } from '../services/storage';
import { injectManualRepairPrompt } from '../services/selfHealing';
import { createHudElement, type HudDomElements } from './hudStylesAndDom';
import { syncRepoOwnerVisibility } from './hudDomTypes';
import {
  buildHudReviewScope,
  buildReviewScopeKey,
  markRevisionPending,
  restoreRevisionPending,
} from '../services/patchReviewStore';
import { activeQueue } from '../services/patchQueue';
import {
  buildAdoptTargetTooltip,
  buildMergeButtonTooltip,
  buildMergeConfirmScopeKey,
  dismissMergeConfirmBarDom,
  isAdoptTargetButtonEnabled,
  isMergeButtonEnabled,
  normalizeBranchForMergeUi,
  normalizeMergeBumpSelection,
} from './hudMergeConfirm';
import { syncHistoryButtons } from './hudHistoryAction';

function formatCompactErrorText(err: LinterError): string {
  const loc = err.line ? (err.column ? `:${err.line}:${err.column}` : `:${err.line}`) : '';
  const blockLabel =
    typeof err.blockIndex === 'number'
      ? ` (Block ${err.blockIndex}${typeof err.blockCount === 'number' ? `/${err.blockCount}` : ''})`
      : '';
  const cleanMessage = (err.message || '')
    .replace(/\s*Target snippet:(?:\r?\n| )[\s\S]*?(?=\s*\(Note: target branch\b|$)/i, '')
    .trim();
  const hintSuffix = err.matchHint ? ` — ${err.matchHint}` : '';
  return `[${err.stage}] ${err.file}${loc}${blockLabel}: ${cleanMessage}${hintSuffix}`;
}

export interface HudRenderDeps {
  dom: HudDomElements;
  state: HudState;
  config: HudConfig;
  updateState: (partial: Partial<HudState>) => void;
  onApplyPatch: (patch: HarvestedPatch) => void;
  onCheckPatch?: (patch: HarvestedPatch) => void;
  onMarkQueueSuperseded?: (ids: string[]) => void;
}

/** Renders the HUD status, linter errors and patch queue from the current state. */
export function renderHudState({
  dom,
  state,
  config,
  updateState,
  onApplyPatch,
  onCheckPatch,
  onMarkQueueSuperseded,
}: HudRenderDeps): void {
  dom.triggerBadge.className = `hud-trigger-badge ${state.status.toLowerCase()}`;
  dom.triggerBadge.textContent = state.status;
  if (dom.triggerDot) {
    dom.triggerDot.className = `hud-trigger-dot ${state.status.toLowerCase()}`;
  }
  dom.trigger.classList?.toggle('active-state', state.status !== 'IDLE');

  syncRepoOwnerVisibility(dom.repoOwnerGrid, dom.ownerRow, dom.repoInput?.value ?? config.repo);
  const fullRepo = formatFullRepoName(dom.repoInput?.value || config.repo, dom.ownerInput?.value || config.owner);
  const repoTip = fullRepo ? `Repository: ${fullRepo}` : 'GitHub Repository (owner/repo)';
  if (dom.repoInput) {
    dom.repoInput.title = repoTip;
  }
  if (dom.inputCombo) {
    dom.inputCombo.title = repoTip;
  }
  const baseTriggerTitle = fullRepo
    ? `Gemini Edge HUD (${fullRepo}${config.branch ? ` @ ${config.branch}` : ''})`
    : 'Gemini Edge HUD';
  const waitingUpdateVersion =
    typeof dom.trigger.getAttribute === 'function'
      ? (dom.trigger.getAttribute('data-update-version') || '').trim()
      : '';
  dom.trigger.title = waitingUpdateVersion
    ? `${baseTriggerTitle} — ⬆ Update v${waitingUpdateVersion} available`
    : baseTriggerTitle;

  if (state.headOid) {
    dom.oidBadge.textContent = state.headOid;
    dom.oidBadge.style.color = '#6ee7b7';
  } else {
    dom.oidBadge.textContent = '(Not mixed yet)';
    dom.oidBadge.style.color = '#94a3b8';
  }

  if (state.retryCount > 0) {
    dom.retryIndicator.style.display = 'inline-block';
    dom.retryIndicator.textContent = `Repair #${state.retryCount}`;
    dom.retryIndicator.title = `Manual repair prompts sent: ${state.retryCount}`;
  } else {
    dom.retryIndicator.style.display = 'none';
    dom.retryIndicator.textContent = '';
    dom.retryIndicator.title = '';
  }

  const statusClasses: Record<string, string> = {
    ERROR: 'error',
    PREFLIGHT_FAILED: 'error',
    GIT_CONFLICT: 'error',
    MERGE_PENDING: 'warn',
    COMMITTED: 'success',
    MIXING: 'info',
    PATCHING: 'info',
  };
  dom.statusBox.className = `hud-status-box ${statusClasses[state.status] || 'idle'}`;

  // Render status and any linter errors cleanly without innerHTML
  dom.statusBox.textContent = '';
  const mainMsg = createHudElement('div', undefined, state.statusMessage);
  dom.statusBox.appendChild(mainMsg);

  const isBusy = state.status === 'PATCHING' || state.status === 'MIXING';

  if (state.status === 'COMMITTED') {
    const nextBatchPrompt = buildNextBatchPrompt(config, state);
    const nextBatchBtn = createHudElement(
      'button',
      'hud-btn hud-btn-secondary hud-next-batch-btn',
      state.nextBatchPromptInserted ? '✅ Next Batch Inserted' : '▶ Next Batch',
    );
    nextBatchBtn.title = `Insert "${nextBatchPrompt}" into chat composer`;
    nextBatchBtn.disabled = isBusy;
    nextBatchBtn.onclick = () => {
      if (isBusy) return;
      const prompt = buildNextBatchPrompt(config, state);
      const ok = injectPromptText(prompt, false, {
        replacePrefix: NEXT_BATCH_PROMPT_PREFIX,
      });
      if (ok === false) {
        updateState({
          statusMessage: `${state.statusMessage} (⚠️ Could not insert Next Batch prompt — focus chat input and try again.)`,
        });
        return;
      }
      updateState({ nextBatchPromptInserted: true });
    };
    dom.statusBox.appendChild(nextBatchBtn);
  }

  if (state.lastErrors && state.lastErrors.length > 0) {
    const errList = createHudElement('ul');
    errList.style.cssText = 'margin: 6px 0 0 16px; padding: 0; font-size: 11px;';
    state.lastErrors.forEach((err) => {
      const li = createHudElement('li', undefined, formatCompactErrorText(err));
      errList.appendChild(li);
    });
    dom.statusBox.appendChild(errList);

    const fallbackAnalysis = state.lastRepairMeta ? undefined : analyzeWrongRepoOrBranchFailure(state.lastErrors);
    const isWrongRepo =
      Boolean(state.lastRepairMeta?.likelyWrongRepoOrBranch) || Boolean(fallbackAnalysis?.isLikelyWrongRepo);

    if (isWrongRepo) {
      const missingCount =
        state.lastRepairMeta?.missingModifyCount || fallbackAnalysis?.missingFileCount || state.lastErrors.length;
      const warnBox = createHudElement(
        'div',
        'hud-wrong-repo-warning',
        formatWrongRepoWarning(config, state.lastRepairMeta, missingCount),
      );
      dom.statusBox.appendChild(warnBox);
    }

    const alreadyInserted = Boolean(state.repairPromptInserted);
    const healLabel = alreadyInserted
      ? '✅ Inserted'
      : isWrongRepo
        ? '🔧 Send Repair Prompt Anyway'
        : '🔧 Send Repair Prompt to Chat';
    const healClass = isWrongRepo ? 'hud-btn hud-btn-secondary hud-repair-btn-caution' : 'hud-btn hud-btn-secondary';
    const healBtn = createHudElement('button', healClass, healLabel);
    healBtn.title = 'Insert ground-truth repair prompt into chat composer (manual review & Send required)';
    healBtn.style.cssText = isWrongRepo
      ? 'margin-top: 8px; width: 100%; font-size: 11px; padding: 5px 8px; border-color: #d97706; color: #fde68a;'
      : 'margin-top: 8px; width: 100%; font-size: 11px; padding: 5px 8px; border-color: #38bdf8; color: #38bdf8;';
    healBtn.disabled = isBusy || alreadyInserted;
    healBtn.onclick = () => {
      if (isBusy || alreadyInserted) return;
      const queueTargetFiles: string[] = [];
      for (const p of state.harvestedPatches) {
        for (const op of p.payload?.patches || []) {
          if (op.path && !queueTargetFiles.includes(op.path)) queueTargetFiles.push(op.path);
        }
      }
      const targetFiles =
        state.lastRepairMeta?.targetFiles && state.lastRepairMeta.targetFiles.length > 0
          ? state.lastRepairMeta.targetFiles
          : queueTargetFiles;
      const result = injectManualRepairPrompt(state.lastErrors, config, state, {
        targetFiles,
      });
      if (!result.injected) {
        updateState({
          statusMessage: `⚠️ Could not insert repair prompt (${result.reason}): open/focus the chat input and click "🔧 Send Repair Prompt to Chat" again.`,
        });
        return;
      }
      const supersedeIds = state.harvestedPatches.filter((p) => p.reviewStatus !== 'revision-pending').map((p) => p.id);
      if (supersedeIds.length > 0) {
        onMarkQueueSuperseded?.(supersedeIds);
      }
      updateState({
        retryCount: result.nextRepairCount,
        repairPromptInserted: true,
        statusMessage: `🔧 Repair prompt #${result.nextRepairCount} inserted into chat — review & press Send to confirm.`,
      });
    };
    dom.statusBox.appendChild(healBtn);
  }

  const activeCount = activeQueue(state.harvestedPatches).length;
  const patchCount = state.harvestedPatches.length;

  // Add queue hint
  if (dom.checkAllBtn && dom.applyAllBtn) {
    // Check if hint exists
    let hintEl = dom.patchQueueEl.parentElement?.querySelector('.hud-queue-hint') as HTMLElement | null;
    if (!hintEl) {
      hintEl = document.createElement('div');
      hintEl.className = 'hud-queue-hint';
      hintEl.style.cssText = 'color: #94a3b8; font-size: 10px; margin-top: 4px; margin-bottom: 4px;';
      const queueHeader = dom.patchQueueEl.previousElementSibling;
      if (queueHeader && queueHeader.parentElement) {
        queueHeader.parentElement.insertBefore(hintEl, dom.patchQueueEl);
      }
    }
    hintEl.textContent = 'Check = this patch only; Check All = complete queue including dependencies.';
  }

  if (state.continuationQueue && state.continuationQueue.length > 0) {
    const limits = getActivePlatformLimits();
    const nextBatch = state.continuationQueue.slice(0, limits.maxParts);
    const first = nextBatch[0]?.partIndex ?? limits.maxParts + 1;
    const last = nextBatch[nextBatch.length - 1]?.partIndex ?? first;
    const fileCount = nextBatch.reduce((sum, p) => sum + (p.stats?.fileCount ?? 0), 0);
    const totalRemaining = state.continuationQueue.length;

    dom.continueMixBtn.style.display = 'inline-flex';
    dom.continueMixBtn.disabled = isBusy;
    dom.continueMixBtn.textContent = `⏭️ Parts ${first}–${last}`;
    dom.continueMixBtn.title = `Inject Parts ${first}–${last} (${fileCount} files, ${totalRemaining} part(s) remaining in queue)`;
  } else {
    dom.continueMixBtn.style.display = 'none';
  }

  if (dom.mergeBranchBtn) {
    const baseLabel = normalizeBranchForMergeUi(dom.branchInput?.value || config.branch);
    const targetLabel = normalizeBranchForMergeUi(dom.targetBranchInput?.value || config.targetBranch);
    const selectedBump = dom.mergeBumpSelect ? normalizeMergeBumpSelection(dom.mergeBumpSelect.value) : 'auto';
    const canMerge = isMergeButtonEnabled({ branch: baseLabel, targetBranch: targetLabel }, state.status);
    const canAdopt = isAdoptTargetButtonEnabled({ branch: baseLabel, targetBranch: targetLabel }, state.status);

    dom.mergeBranchBtn.disabled = !canMerge;
    dom.mergeBranchBtn.title = buildMergeButtonTooltip({
      baseBranch: baseLabel,
      targetBranch: targetLabel,
      bump: selectedBump,
      isBusy,
    });
    if (dom.mergeBumpSelect) {
      dom.mergeBumpSelect.disabled = !canMerge;
    }
    if (dom.targetBranchAdoptBtn) {
      dom.targetBranchAdoptBtn.disabled = !canAdopt;
      dom.targetBranchAdoptBtn.title = buildAdoptTargetTooltip({
        baseBranch: baseLabel,
        targetBranch: targetLabel,
        isBusy,
      });
    }
    if (dom.targetBranchClearBtn) {
      dom.targetBranchClearBtn.style.display = targetLabel ? 'inline-flex' : 'none';
      dom.targetBranchClearBtn.disabled = isBusy;
    }
    if (dom.mergeConfirmBar && dom.mergeConfirmBar.style.display !== 'none') {
      const currentScope = buildMergeConfirmScopeKey(fullRepo, baseLabel, targetLabel);
      const confirmScope = dom.mergeConfirmBar.getAttribute?.('data-confirm-scope') || '';
      if (isBusy || !canMerge || (confirmScope && confirmScope !== currentScope)) {
        dismissMergeConfirmBarDom(dom);
      }
    }
  }

  dom.checkAllBtn.disabled = activeCount === 0 || isBusy;
  dom.checkAllBtn.textContent = activeCount > 0 ? `🔍 Check All (${activeCount})` : '🔍 Check All';
  dom.checkAllBtn.title = 'Check = this patch only (dry-run). Check All = complete queue including dependencies.';
  dom.applyAllBtn.disabled = activeCount === 0 || isBusy;
  dom.applyAllBtn.textContent = activeCount > 0 ? `⚡ Apply All (${activeCount})` : '⚡ Apply All';
  syncHistoryButtons(dom, config, state);
  dom.clearQueueBtn.disabled = patchCount === 0 || isBusy;

  // Render Patch Queue
  dom.patchQueueEl.textContent = '';
  if (state.harvestedPatches.length === 0) {
    dom.patchQueueEl.appendChild(dom.emptyQueueMsg);
  } else {
    state.harvestedPatches.forEach((patch) => {
      const item = createHudElement('div', 'hud-patch-item');
      if (patch.reviewStatus === 'revision-pending') {
        item.classList.add('hud-patch-item-pending');
      }
      const meta = createHudElement('div', 'hud-patch-item-meta');
      const paths = (patch.payload.patches || []).map((p) => p.path);
      const pathLabel = paths.length > 0 ? paths.join(', ') : patch.commitMessage;
      const itemTitle = createHudElement(
        'div',
        'hud-patch-item-title',
        `${patch.mode === 'v2_json' ? '⚡' : '📝'} ${pathLabel}`,
      );
      itemTitle.title = pathLabel;
      const itemSub = createHudElement('div', 'hud-patch-item-sub', patch.commitMessage);
      itemSub.title = patch.commitMessage;
      meta.appendChild(itemTitle);
      meta.appendChild(itemSub);

      if (patch.reviewStatus === 'revision-pending') {
        const pendingNote = createHudElement(
          'div',
          'hud-patch-item-pending-note',
          '⏸️ Revision pending — ignored after reload until restored or replaced',
        );
        pendingNote.style.cssText = 'color: #fbbf24; font-size: 10px; margin-top: 2px;';
        meta.appendChild(pendingNote);
      }

      const actions = createHudElement('div', 'hud-patch-item-actions');
      actions.style.cssText = 'display: flex; gap: 4px; flex-wrap: wrap;';

      if (patch.reviewStatus === 'revision-pending') {
        const restoreBtn = createHudElement('button', 'hud-btn hud-btn-secondary', 'Restore');
        restoreBtn.style.cssText = 'padding: 3px 6px; font-size: 10px;';
        restoreBtn.disabled = isBusy;
        restoreBtn.onclick = () => {
          try {
            const scopeKey = buildReviewScopeKey(buildHudReviewScope(config));
            restoreRevisionPending(patch.id, scopeKey);
          } catch {}
          patch.reviewStatus = 'active';
          updateState({});
        };
        actions.appendChild(restoreBtn);
      } else {
        const checkBtn = createHudElement('button', 'hud-btn hud-btn-secondary', 'Check');
        checkBtn.style.cssText = 'padding: 3px 6px; font-size: 10px;';
        checkBtn.title = 'Check this patch only (dry-run)';
        checkBtn.disabled = isBusy;
        checkBtn.onclick = () => {
          onCheckPatch?.(patch);
        };

        const applyBtn = createHudElement('button', 'hud-btn hud-btn-primary', 'Apply');
        applyBtn.style.cssText = 'padding: 3px 6px; font-size: 10px;';
        applyBtn.disabled = isBusy;
        applyBtn.onclick = () => {
          onApplyPatch(patch);
        };

        const reviseBtn = createHudElement('button', 'hud-btn hud-btn-secondary', 'Revise');
        reviseBtn.style.cssText = 'padding: 3px 6px; font-size: 10px;';
        reviseBtn.disabled = isBusy;
        reviseBtn.onclick = () => {
          try {
            const scopeKey = buildReviewScopeKey(buildHudReviewScope(config));
            markRevisionPending(patch.id, scopeKey, paths.filter(Boolean));
          } catch {}
          patch.reviewStatus = 'revision-pending';
          updateState({});
        };

        actions.appendChild(checkBtn);
        actions.appendChild(applyBtn);
        actions.appendChild(reviseBtn);
      }

      item.appendChild(meta);
      item.appendChild(actions);
      dom.patchQueueEl.appendChild(item);
    });
  }
}

import type { HarvestedPatch, HudConfig, HudState } from '../types';
import {
  buildHudReviewScope,
  buildReviewScopeKey,
  markRevisionPending,
  restoreRevisionPending,
} from '../services/patchReviewStore';
import { buildCanonicalV2Payload } from '../services/v2PatchDiff';
import { createHudElement, type HudDomElements } from './hudStylesAndDom';
import {
  buildInteractiveDiffPanel,
  createClearedCheckDiffState,
  createItemDiffDeltaElement,
} from './hudDiffView';

export interface HudQueueRenderDeps {
  dom: HudDomElements;
  state: HudState;
  config: HudConfig;
  activeItems: HarvestedPatch[];
  fullRepo: string;
  targetBranchLabel: string;
  isBusy: boolean;
  updateState: (partial: Partial<HudState>) => void;
  onApplyPatch: (patch: HarvestedPatch) => void;
  onCheckPatch?: (patch: HarvestedPatch) => void;
}

/** Renders the harvested patch queue, consolidated V2 batch card, and per-item diff drawers. */
export function renderPatchQueue({
  dom,
  state,
  config,
  activeItems,
  fullRepo,
  targetBranchLabel,
  isBusy,
  updateState,
  onApplyPatch,
  onCheckPatch,
}: HudQueueRenderDeps): void {
  const activeCount = activeItems.length;

  dom.patchQueueEl.classList?.toggle('has-expanded-diff', Boolean(state.expandedDiffKey));
  dom.patchQueueEl.textContent = '';

  if (state.harvestedPatches.length === 0) {
    dom.patchQueueEl.appendChild(dom.emptyQueueMsg);
    return;
  }

  if (state.expandedDiffKey === 'queue-batch' && activeCount > 0) {
    const batchDiffs = state.lastCheckScopeLabel === 'batch' ? state.lastCheckDiffs : undefined;
    const batchPayload = buildCanonicalV2Payload(activeItems, { dryRunDiffs: batchDiffs });
    dom.patchQueueEl.appendChild(
      buildInteractiveDiffPanel({
        payload: batchPayload,
        workerDiffs: batchDiffs,
        viewMode: state.batchDiffViewMode || 'json',
        repo: fullRepo,
        branch: targetBranchLabel,
        isBusy,
        containerClass: 'hud-diff-batch-card',
        headerNote: `Consolidated V2 batch (${activeCount} active item${activeCount === 1 ? '' : 's'})`,
        onChangeViewMode: (mode) => updateState({ batchDiffViewMode: mode }),
        onCheck: () => dom.checkAllBtn.click(),
        checkLabel: 'Check All',
        onApply: () => dom.applyAllBtn.click(),
        applyLabel: '⚡ Apply All',
        onClose: () => updateState({ expandedDiffKey: null }),
      }),
    );
  }

  state.harvestedPatches.forEach((patch) => {
    const isExpanded = state.expandedDiffKey === patch.id;
    const workerDiffsForPatch =
      state.lastCheckFocusedPatchId === patch.id && state.lastCheckDiffs?.length ? state.lastCheckDiffs : undefined;
    const canonicalPayload = buildCanonicalV2Payload(patch, { dryRunDiffs: workerDiffsForPatch });

    const item = createHudElement('div', 'hud-patch-item');
    if (patch.reviewStatus === 'revision-pending') {
      item.classList.add('hud-patch-item-pending');
    }
    const itemRow = createHudElement('div', 'hud-patch-item-row');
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

    const deltaLine = createItemDiffDeltaElement(canonicalPayload, workerDiffsForPatch);
    if (deltaLine) {
      meta.appendChild(deltaLine);
    }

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
    const diffBtn = createHudElement(
      'button',
      `hud-btn hud-btn-secondary hud-item-mini-btn${isExpanded ? ' active' : ''}`,
      'Diff',
    );
    diffBtn.type = 'button';
    diffBtn.title = 'Inspect changed files difference & export V2 JSON';
    diffBtn.setAttribute('aria-expanded', isExpanded ? 'true' : 'false');
    diffBtn.onclick = () => {
      updateState({
        expandedDiffKey: isExpanded ? null : patch.id,
        ...(!isExpanded && !state.itemDiffViewMode ? { itemDiffViewMode: 'diff' } : {}),
      });
    };
    actions.appendChild(diffBtn);

    if (patch.reviewStatus === 'revision-pending') {
      const restoreBtn = createHudElement('button', 'hud-btn hud-btn-secondary hud-item-mini-btn', 'Restore');
      restoreBtn.type = 'button';
      restoreBtn.disabled = isBusy;
      restoreBtn.onclick = () => {
        try {
          const scopeKey = buildReviewScopeKey(buildHudReviewScope(config));
          restoreRevisionPending(patch.id, scopeKey);
        } catch {}
        patch.reviewStatus = 'active';
        updateState(createClearedCheckDiffState());
      };
      actions.appendChild(restoreBtn);
    } else {
      const checkBtn = createHudElement('button', 'hud-btn hud-btn-secondary hud-item-mini-btn', 'Check');
      checkBtn.type = 'button';
      checkBtn.title = 'Check this patch only (dry-run)';
      checkBtn.disabled = isBusy;
      checkBtn.onclick = () => {
        onCheckPatch?.(patch);
      };

      const applyBtn = createHudElement('button', 'hud-btn hud-btn-primary hud-item-mini-btn', 'Apply');
      applyBtn.type = 'button';
      applyBtn.disabled = isBusy;
      applyBtn.onclick = () => {
        onApplyPatch(patch);
      };

      const reviseBtn = createHudElement('button', 'hud-btn hud-btn-secondary hud-item-mini-btn', 'Revise');
      reviseBtn.type = 'button';
      reviseBtn.disabled = isBusy;
      reviseBtn.onclick = () => {
        try {
          const scopeKey = buildReviewScopeKey(buildHudReviewScope(config));
          markRevisionPending(patch.id, scopeKey, paths.filter(Boolean));
        } catch {}
        patch.reviewStatus = 'revision-pending';
        updateState(createClearedCheckDiffState());
      };

      actions.appendChild(checkBtn);
      actions.appendChild(applyBtn);
      actions.appendChild(reviseBtn);
    }

    itemRow.appendChild(meta);
    itemRow.appendChild(actions);
    item.appendChild(itemRow);

    if (isExpanded) {
      item.appendChild(
        buildInteractiveDiffPanel({
          payload: canonicalPayload,
          workerDiffs: workerDiffsForPatch,
          viewMode: state.itemDiffViewMode || 'diff',
          repo: fullRepo,
          branch: targetBranchLabel,
          isBusy,
          onChangeViewMode: (mode) => updateState({ itemDiffViewMode: mode }),
          onCheck: patch.reviewStatus === 'revision-pending' ? undefined : () => onCheckPatch?.(patch),
          checkLabel: 'Check',
          onApply: patch.reviewStatus === 'revision-pending' ? undefined : () => onApplyPatch(patch),
          applyLabel: 'Apply',
          onClose: () => updateState({ expandedDiffKey: null }),
        }),
      );
    }

    dom.patchQueueEl.appendChild(item);
  });
}

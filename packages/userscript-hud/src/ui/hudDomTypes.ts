/**
 * Shared Shadow-DOM element references interface for the HUD UI.
 * Zero runtime imports to prevent circular initialization with `hudStylesAndDom.ts`.
 */

export interface HudDomElements {
  host: HTMLDivElement;
  shadowRoot: ShadowRoot;
  trigger: HTMLDivElement;
  triggerDot: HTMLSpanElement;
  triggerUpdateGlyph: HTMLSpanElement;
  triggerBadge: HTMLSpanElement;
  panel: HTMLDivElement;
  header: HTMLDivElement;
  title: HTMLDivElement;
  closeBtn: HTMLButtonElement;
  updateCheckBtn: HTMLButtonElement;
  updateBanner: HTMLDivElement;
  updateBannerText: HTMLSpanElement;
  updateBannerBtn: HTMLButtonElement;
  deployMonitorSlot?: HTMLDivElement;
  ciChecksSlot?: HTMLDivElement;
  repoOwnerGrid?: HTMLDivElement;
  ownerRow?: HTMLDivElement;
  inputCombo: HTMLDivElement;
  repoInput: HTMLInputElement;
  repoHistoryBtn: HTMLButtonElement;
  repoHistoryMenu: HTMLDivElement;
  ownerInput: HTMLInputElement;
  branchInput: HTMLInputElement;
  targetBranchInput: HTMLInputElement;
  targetBranchClearBtn?: HTMLButtonElement;
  targetBranchAdoptBtn?: HTMLButtonElement;
  mergeBranchBtn: HTMLButtonElement;
  mergeBumpSelect?: HTMLSelectElement;
  mergeConfirmBar?: HTMLDivElement;
  mergeConfirmSummary?: HTMLDivElement;
  mergeDeleteBranchCheck?: HTMLInputElement;
  mergeConfirmWarning?: HTMLDivElement;
  mergeConfirmExecBtn?: HTMLButtonElement;
  mergeConfirmCancelBtn?: HTMLButtonElement;
  workerUrlInput: HTMLInputElement;
  secretInput: HTMLInputElement;
  includePathsInput: HTMLInputElement;
  onlyIncludePathsCheck: HTMLInputElement;
  onlyIncludePathsLabel: HTMLLabelElement;
  includeFilesInput: HTMLInputElement;
  onlyIncludeFilesCheck: HTMLInputElement;
  onlyIncludeFilesLabel: HTMLLabelElement;
  includeFilesRelatedCheck?: HTMLInputElement;
  includeFilesRelatedLabel?: HTMLLabelElement;
  maxChunkCharsInput: HTMLInputElement;
  maxTotalCharsInput?: HTMLInputElement;
  maxTotalCharsLabel?: HTMLSpanElement;
  oidBadge: HTMLDivElement;
  mixBtn: HTMLButtonElement;
  batchFormulaBtn: HTMLButtonElement;
  continueMixBtn: HTMLButtonElement;
  recentCommitsCheck: HTMLInputElement;
  onlyLastCommitsCheck: HTMLInputElement;
  lastCommitsCountInput: HTMLInputElement;
  includeDiffsCheck: HTMLInputElement;
  includeDiffsLabel: HTMLLabelElement;
  includeRelatedFilesCheck: HTMLInputElement;
  includeRelatedFilesLabel: HTMLLabelElement;
  disableRepomixIgnoreCheck: HTMLInputElement;
  disableRepomixIgnoreLabel: HTMLLabelElement;
  disableRepomixIgnoreCfCheck: HTMLInputElement;
  disableRepomixIgnoreCfLabel: HTMLLabelElement;
  retryIndicator: HTMLSpanElement;
  queueHistoryMeta: HTMLSpanElement;
  exportQueueBtn?: HTMLButtonElement;
  checkAllBtn: HTMLButtonElement;
  applyAllBtn: HTMLButtonElement;
  undoApplyBtn: HTMLButtonElement;
  redoApplyBtn: HTMLButtonElement;
  undoModeBtn?: HTMLButtonElement;
  clearQueueBtn: HTMLButtonElement;
  patchQueueEl: HTMLDivElement;
  emptyQueueMsg: HTMLDivElement;
  statusBox: HTMLDivElement;
}

export function shouldShowOwnerField(repoValue: string | undefined): boolean {
  return !(repoValue || '').trim().includes('/');
}

export function syncRepoOwnerVisibility(
  repoOwnerGrid: HTMLDivElement | undefined,
  ownerRow: HTMLDivElement | undefined,
  repoValue: string | undefined,
): boolean {
  const showOwner = shouldShowOwnerField(repoValue);
  if (ownerRow) {
    ownerRow.style.display = showOwner ? '' : 'none';
  }
  if (repoOwnerGrid) {
    if (repoOwnerGrid.classList && typeof repoOwnerGrid.classList.toggle === 'function') {
      repoOwnerGrid.classList.toggle('single-col', !showOwner);
    } else {
      const tokens = (repoOwnerGrid.className || '').split(/\s+/).filter(Boolean);
      const hasSingle = tokens.includes('single-col');
      if (!showOwner && !hasSingle) {
        tokens.push('single-col');
      } else if (showOwner && hasSingle) {
        tokens.splice(tokens.indexOf('single-col'), 1);
      }
      repoOwnerGrid.className = tokens.join(' ');
    }
  }
  return showOwner;
}

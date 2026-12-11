/**
 * Isolated CSS, Trusted-Types-safe DOM builder, and controller for the compact
 * Branch / Target Branch row and non-blocking Shadow-DOM Inline Merge Confirm Bar.
 *
 * Keeps ZERO runtime imports from `hudStylesAndDom.ts` to avoid circular
 * initialization with `HUD_STYLES`, zero `innerHTML`, and zero `window.confirm`.
 */

import type { HudConfig, HudStatus, MergeBumpKind } from '../types';
import type { HudDomElements } from './hudStylesAndDom';

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  textContent?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (textContent !== undefined) el.textContent = textContent;
  return el;
}

export const HUD_BRANCH_AND_MERGE_STYLES = `
  .hud-branch-grid {
    display: grid; grid-template-columns: minmax(0, 0.62fr) minmax(0, 1.38fr); gap: 10px; align-items: start;
  }
  .hud-target-branch-combo {
    display: flex; align-items: stretch; gap: 4px; width: 100%; min-width: 0;
  }
  .hud-target-branch-combo .hud-input { flex: 1; min-width: 0; padding: 7px 8px; }
  .hud-target-clear-btn,
  .hud-target-adopt-btn {
    flex: 0 0 auto; padding: 0; font-size: 13px; line-height: 1; font-weight: 700;
    border-radius: 6px; color: #94a3b8; background: #1e293b; border: 1px solid #334155;
    cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
    transition: background 0.18s, color 0.18s, border-color 0.18s, opacity 0.18s;
  }
  .hud-target-clear-btn { width: 22px; }
  .hud-target-adopt-btn { width: 24px; color: #cbd5e1; }
  .hud-target-clear-btn:hover:not(:disabled),
  .hud-target-adopt-btn:hover:not(:disabled) {
    background: #334155; color: #ffffff; border-color: #475569;
  }
  .hud-target-clear-btn:disabled,
  .hud-target-adopt-btn:disabled { opacity: 0.4; cursor: not-allowed; }
  .hud-merge-btn {
    flex: 0 0 auto; width: 28px; min-width: 28px; padding: 0; font-size: 13px; line-height: 1;
    white-space: nowrap; background: rgba(2, 132, 199, 0.24); color: #7dd3fc;
    border: 1px solid rgba(56, 189, 248, 0.55); border-radius: 7px;
  }
  .hud-merge-btn:hover:not(:disabled) {
    background: #0284c7; color: #ffffff; border-color: #38bdf8;
    box-shadow: 0 2px 10px rgba(56, 189, 248, 0.35);
  }
  .hud-merge-btn.confirm-open:not(:disabled) {
    background: #0284c7; color: #ffffff; border-color: #7dd3fc;
    box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.28);
  }
  .hud-merge-btn:disabled {
    background: #1e293b; color: #64748b; border-color: #334155; opacity: 0.45; box-shadow: none;
  }
  .hud-merge-bump-select {
    flex: 0 0 auto; width: 58px; max-width: 62px; min-width: 0; padding: 5px 2px;
    font-size: 10.5px; font-weight: 600; border-radius: 7px; background: #1e293b;
    color: #cbd5e1; border: 1px solid #334155; cursor: pointer; outline: none;
    transition: border-color 0.2s, opacity 0.2s;
  }
  .hud-merge-bump-select:focus {
    border-color: #38bdf8; box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.2);
  }
  .hud-merge-bump-select:disabled { opacity: 0.45; cursor: not-allowed; }
  .hud-merge-confirm-bar {
    display: none; flex-direction: column; gap: 6px; padding: 8px 10px;
    border-radius: 8px; background: #172033; border: 1px solid rgba(245, 158, 11, 0.55);
    color: #e2e8f0; font-size: 11px; line-height: 1.35;
  }
  .hud-merge-confirm-bar.open { display: flex; }
  .hud-merge-confirm-summary {
    font-weight: 700; color: #f8fafc; word-break: break-word;
  }
  .hud-merge-confirm-option {
    display: inline-flex; align-items: center; gap: 6px; cursor: pointer;
    font-size: 11px; font-weight: 600; color: #cbd5e1; user-select: none;
  }
  .hud-merge-confirm-option input { margin: 0; cursor: pointer; }
  .hud-merge-confirm-warn {
    font-size: 10.5px; color: #fcd34d; background: rgba(120, 53, 15, 0.55);
    border: 1px solid rgba(217, 119, 6, 0.55); border-radius: 6px; padding: 5px 8px;
  }
  .hud-merge-confirm-warn.safe {
    color: #7dd3fc; background: rgba(12, 74, 110, 0.45);
    border-color: rgba(2, 132, 199, 0.55);
  }
  .hud-merge-confirm-actions {
    display: flex; align-items: center; justify-content: flex-end; gap: 6px;
  }
  .hud-merge-confirm-exec-btn,
  .hud-merge-confirm-cancel-btn {
    padding: 4px 10px; font-size: 11px;
  }
`;

const VALID_BUMP_VALUES: readonly MergeBumpKind[] = ['auto', 'patch', 'minor', 'major', 'none'];

const BUMP_LABELS: Record<MergeBumpKind, string> = {
  auto: 'Auto',
  patch: 'Patch',
  minor: 'Minor',
  major: 'Major',
  none: 'No Bump',
};

export function normalizeBranchForMergeUi(value: string | undefined): string {
  return (value || '')
    .trim()
    .replace(/^refs\/heads\//, '')
    .trim();
}

export function normalizeMergeBumpSelection(value: unknown): MergeBumpKind {
  const normalized = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return (VALID_BUMP_VALUES as readonly string[]).includes(normalized) ? (normalized as MergeBumpKind) : 'auto';
}

export function formatMergeBumpLabel(bump: MergeBumpKind | undefined): string {
  return BUMP_LABELS[normalizeMergeBumpSelection(bump)];
}

/** Pure predicate controlling when the inline 🔀 Merge button is actionable. */
export function isMergeButtonEnabled(config: Pick<HudConfig, 'branch' | 'targetBranch'>, status: HudStatus): boolean {
  if (status === 'MIXING' || status === 'PATCHING') {
    return false;
  }
  const base = normalizeBranchForMergeUi(config.branch);
  const target = normalizeBranchForMergeUi(config.targetBranch);
  return Boolean(base && target && target !== base);
}

/** Pure predicate controlling when the neutral ← Adopt Target Branch button is actionable. */
export function isAdoptTargetButtonEnabled(
  config: Pick<HudConfig, 'branch' | 'targetBranch'>,
  status: HudStatus,
): boolean {
  if (status === 'MIXING' || status === 'PATCHING') {
    return false;
  }
  const base = normalizeBranchForMergeUi(config.branch);
  const target = normalizeBranchForMergeUi(config.targetBranch);
  return Boolean(target && target !== base);
}

export function buildMergeButtonTooltip(params: {
  baseBranch: string;
  targetBranch: string;
  bump?: MergeBumpKind;
  isBusy: boolean;
}): string {
  const { baseBranch, targetBranch, bump, isBusy } = params;
  if (isBusy) {
    return 'Busy — wait for current operation to finish';
  }
  if (!targetBranch) {
    return 'Set a Target Branch different from Branch to Squash & Merge';
  }
  if (!baseBranch) {
    return 'Set a Base Branch different from Target Branch to Squash & Merge';
  }
  if (targetBranch === baseBranch) {
    return `Target Branch "${targetBranch}" matches Branch "${baseBranch}" — set a different Target Branch to Squash & Merge`;
  }
  const bumpLabel = formatMergeBumpLabel(bump);
  return `Squash & Merge "${targetBranch}" → "${baseBranch}" (${bumpLabel}) — opens confirmation (deletes Target Branch on GitHub by default)`;
}

export function buildAdoptTargetTooltip(params: {
  baseBranch: string;
  targetBranch: string;
  isBusy: boolean;
}): string {
  const { baseBranch, targetBranch, isBusy } = params;
  if (isBusy) {
    return 'Busy — wait for current operation to finish';
  }
  if (!targetBranch) {
    return 'Set a Target Branch first to adopt it as active Branch';
  }
  if (targetBranch === baseBranch) {
    return `Branch is already "${baseBranch}"`;
  }
  return `Adopt Target Branch "${targetBranch}" as active Branch${baseBranch ? ` (replaces "${baseBranch}")` : ''}`;
}

export function buildMergeConfirmSummaryText(targetBranch: string, baseBranch: string, bump?: MergeBumpKind): string {
  return `🔀 Squash & Merge "${targetBranch}" → "${baseBranch}" · Bump: ${formatMergeBumpLabel(bump)}`;
}

export function buildMergeConfirmWarningText(targetBranch: string, deleteBranch: boolean): string {
  return deleteBranch
    ? `⚠️ Target Branch "${targetBranch}" will be deleted on GitHub after merge.`
    : `ℹ️ Target Branch "${targetBranch}" will be kept on GitHub after merge.`;
}

export function buildMergeConfirmScopeKey(repo: string, baseBranch: string, targetBranch: string): string {
  return `${repo.trim().toLowerCase()}|${normalizeBranchForMergeUi(baseBranch)}|${normalizeBranchForMergeUi(targetBranch)}`;
}

export interface HudMergeConfirmElements {
  mergeConfirmBar: HTMLDivElement;
  mergeConfirmSummary: HTMLDivElement;
  mergeDeleteBranchCheck: HTMLInputElement;
  mergeConfirmWarning: HTMLDivElement;
  mergeConfirmExecBtn: HTMLButtonElement;
  mergeConfirmCancelBtn: HTMLButtonElement;
}

export function buildHudMergeConfirmBar(): HudMergeConfirmElements {
  const mergeConfirmBar = createEl('div', 'hud-merge-confirm-bar');
  mergeConfirmBar.setAttribute('role', 'region');
  mergeConfirmBar.setAttribute('aria-label', 'Confirm Squash and Merge');
  mergeConfirmBar.style.display = 'none';

  const mergeConfirmSummary = createEl('div', 'hud-merge-confirm-summary', '');

  const optionLabel = createEl('label', 'hud-merge-confirm-option');
  const mergeDeleteBranchCheck = createEl('input');
  mergeDeleteBranchCheck.type = 'checkbox';
  mergeDeleteBranchCheck.checked = true;
  optionLabel.appendChild(mergeDeleteBranchCheck);
  optionLabel.appendChild(createEl('span', undefined, 'Delete Target Branch after merge'));

  const mergeConfirmWarning = createEl('div', 'hud-merge-confirm-warn', '');

  const actionsRow = createEl('div', 'hud-merge-confirm-actions');
  const mergeConfirmCancelBtn = createEl('button', 'hud-btn hud-btn-secondary hud-merge-confirm-cancel-btn', 'Cancel');
  mergeConfirmCancelBtn.type = 'button';
  mergeConfirmCancelBtn.title = 'Cancel merge confirmation (Esc)';

  const mergeConfirmExecBtn = createEl(
    'button',
    'hud-btn hud-btn-primary hud-merge-confirm-exec-btn',
    '🔀 Confirm Merge',
  );
  mergeConfirmExecBtn.type = 'button';
  mergeConfirmExecBtn.title = 'Execute Squash & Merge via Edge Worker';

  actionsRow.appendChild(mergeConfirmCancelBtn);
  actionsRow.appendChild(mergeConfirmExecBtn);

  mergeConfirmBar.appendChild(mergeConfirmSummary);
  mergeConfirmBar.appendChild(optionLabel);
  mergeConfirmBar.appendChild(mergeConfirmWarning);
  mergeConfirmBar.appendChild(actionsRow);

  return {
    mergeConfirmBar,
    mergeConfirmSummary,
    mergeDeleteBranchCheck,
    mergeConfirmWarning,
    mergeConfirmExecBtn,
    mergeConfirmCancelBtn,
  };
}

export interface MergeConfirmPayload {
  repo: string;
  baseBranch: string;
  targetBranch: string;
  bump: MergeBumpKind;
  deleteBranch: boolean;
}

export interface HudMergeConfirmController {
  isOpen: () => boolean;
  open: (params: { repo: string; baseBranch: string; targetBranch: string; bump: MergeBumpKind }) => void;
  dismiss: () => void;
  updateBump: (bump: MergeBumpKind) => void;
}

let activeDocumentConfirmEscapeHandler: ((event: Event) => void) | null = null;

/** Dismisses the inline confirm bar DOM directly (also safe from renderHudState). */
export function dismissMergeConfirmBarDom(dom: Partial<HudDomElements>): void {
  const bar = dom.mergeConfirmBar;
  if (!bar) return;
  bar.style.display = 'none';
  bar.classList?.remove('open');
  bar.removeAttribute?.('data-confirm-scope');
  dom.mergeBranchBtn?.classList?.remove('confirm-open');
  dom.mergeBranchBtn?.setAttribute?.('aria-expanded', 'false');
}

export function createHudMergeConfirmController(deps: {
  dom: HudDomElements;
  onConfirm: (payload: MergeConfirmPayload) => Promise<void> | void;
}): HudMergeConfirmController {
  const { dom, onConfirm } = deps;
  let pending: { repo: string; baseBranch: string; targetBranch: string; bump: MergeBumpKind } | null = null;

  const isOpen = (): boolean => Boolean(pending && dom.mergeConfirmBar && dom.mergeConfirmBar.style.display !== 'none');

  const syncWarningUi = () => {
    if (!pending || !dom.mergeConfirmWarning || !dom.mergeDeleteBranchCheck) return;
    const willDelete = dom.mergeDeleteBranchCheck.checked !== false;
    dom.mergeConfirmWarning.textContent = buildMergeConfirmWarningText(pending.targetBranch, willDelete);
    dom.mergeConfirmWarning.className = willDelete ? 'hud-merge-confirm-warn' : 'hud-merge-confirm-warn safe';
  };

  const dismiss = () => {
    pending = null;
    dismissMergeConfirmBarDom(dom);
  };

  const open = (params: { repo: string; baseBranch: string; targetBranch: string; bump: MergeBumpKind }) => {
    if (!dom.mergeConfirmBar) return;
    pending = { ...params };
    if (dom.mergeDeleteBranchCheck) {
      dom.mergeDeleteBranchCheck.checked = true;
    }
    if (dom.mergeConfirmSummary) {
      dom.mergeConfirmSummary.textContent = buildMergeConfirmSummaryText(
        params.targetBranch,
        params.baseBranch,
        params.bump,
      );
    }
    syncWarningUi();
    dom.mergeConfirmBar.setAttribute?.(
      'data-confirm-scope',
      buildMergeConfirmScopeKey(params.repo, params.baseBranch, params.targetBranch),
    );
    dom.mergeConfirmBar.classList?.add('open');
    dom.mergeConfirmBar.style.display = 'flex';
    dom.mergeBranchBtn?.classList?.add('confirm-open');
    dom.mergeBranchBtn?.setAttribute?.('aria-expanded', 'true');
  };

  const updateBump = (bump: MergeBumpKind) => {
    if (!pending || !isOpen()) return;
    pending.bump = bump;
    if (dom.mergeConfirmSummary) {
      dom.mergeConfirmSummary.textContent = buildMergeConfirmSummaryText(
        pending.targetBranch,
        pending.baseBranch,
        bump,
      );
    }
  };

  if (dom.mergeDeleteBranchCheck) {
    const onCheckChange = () => syncWarningUi();
    dom.mergeDeleteBranchCheck.onchange = onCheckChange;
    dom.mergeDeleteBranchCheck.addEventListener?.('change', onCheckChange);
  }

  if (dom.mergeConfirmCancelBtn) {
    dom.mergeConfirmCancelBtn.onclick = () => {
      dismiss();
    };
  }

  if (dom.mergeConfirmExecBtn) {
    dom.mergeConfirmExecBtn.onclick = async () => {
      if (!isOpen() || !pending) return;
      const snapshot = {
        ...pending,
        deleteBranch: dom.mergeDeleteBranchCheck ? dom.mergeDeleteBranchCheck.checked !== false : true,
      };
      dismiss();
      await onConfirm(snapshot);
    };
  }

  if (activeDocumentConfirmEscapeHandler && typeof document !== 'undefined' && document.removeEventListener) {
    document.removeEventListener('keydown', activeDocumentConfirmEscapeHandler);
    activeDocumentConfirmEscapeHandler = null;
  }

  const handleEscape = (event: Event) => {
    if ((event as KeyboardEvent).key !== 'Escape') return;
    if (!isOpen()) return;
    event.stopPropagation?.();
    dismiss();
  };

  dom.shadowRoot?.addEventListener?.('keydown', handleEscape);
  if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
    activeDocumentConfirmEscapeHandler = handleEscape;
    document.addEventListener('keydown', handleEscape);
  }

  return {
    isOpen,
    open,
    dismiss,
    updateBump,
  };
}

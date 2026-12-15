import type { GeminiPatchPayload, PatchFileDiffSummary } from '../../../../shared/types';
import type { HarvestedPatch, HudState } from '../types';
import {
  buildExportFilename,
  buildPatchDiffViews,
  formatV2PayloadJson,
  summarizePatchDiffs,
  type PatchDiffFileView,
} from '../services/v2PatchDiff';
import {
  appendMetaSummaryBadges,
  copyTextSafely,
  createItemDiffDeltaElement,
  downloadJsonFile,
  isEolOnlyDiffView,
  makeEl,
  renderFileDiffBlock,
} from './hudDiffElements';

export { copyTextSafely, createItemDiffDeltaElement, downloadJsonFile, isEolOnlyDiffView };

export function createClearedCheckDiffState(): Pick<
  HudState,
  'lastCheckDiffs' | 'lastCheckedPayload' | 'lastCheckScopeLabel' | 'lastCheckFocusedPatchId' | 'checkDiffExpanded'
> {
  return {
    lastCheckDiffs: [],
    lastCheckedPayload: null,
    lastCheckScopeLabel: undefined,
    lastCheckFocusedPatchId: undefined,
    checkDiffExpanded: false,
  };
}

export interface InteractiveDiffPanelOptions {
  payload: GeminiPatchPayload;
  workerDiffs?: PatchFileDiffSummary[];
  viewMode: 'diff' | 'json';
  repo: string;
  branch: string;
  isBusy: boolean;
  onChangeViewMode: (mode: 'diff' | 'json') => void;
  onCheck?: () => void;
  checkLabel?: string;
  onApply?: () => void;
  applyLabel?: string;
  applyDisabled?: boolean;
  onClose?: () => void;
  headerNote?: string;
  containerClass?: string;
  partialWorkerOnly?: boolean;
}

function resolveDiffViews(
  payload: GeminiPatchPayload,
  workerDiffs?: PatchFileDiffSummary[],
  partialWorkerOnly = false,
): PatchDiffFileView[] {
  if (partialWorkerOnly && workerDiffs && workerDiffs.length > 0) {
    return buildPatchDiffViews({ commitMessage: payload.commitMessage, patches: [] }, workerDiffs);
  }
  return buildPatchDiffViews(payload, workerDiffs);
}

export function buildInteractiveDiffPanel(opts: InteractiveDiffPanelOptions): HTMLElement {
  const drawer = makeEl('div', opts.containerClass || 'hud-diff-drawer');
  const fileViews = resolveDiffViews(opts.payload, opts.workerDiffs, opts.partialWorkerOnly);
  const summary = summarizePatchDiffs(fileViews);
  const canonicalJson = formatV2PayloadJson(opts.payload);
  const filename = buildExportFilename(opts.repo, opts.branch, opts.payload);

  const toolbar = makeEl('div', 'hud-diff-toolbar');
  const segGroup = makeEl('div', 'hud-diff-seg-group');
  const diffTabBtn = makeEl('button', `hud-diff-seg-btn${opts.viewMode === 'diff' ? ' active' : ''}`, 'Diff');
  diffTabBtn.type = 'button';
  diffTabBtn.onclick = () => {
    if (opts.viewMode !== 'diff') opts.onChangeViewMode('diff');
  };
  const jsonTabBtn = makeEl('button', `hud-diff-seg-btn${opts.viewMode === 'json' ? ' active' : ''}`, 'V2 JSON');
  jsonTabBtn.type = 'button';
  jsonTabBtn.onclick = () => {
    if (opts.viewMode !== 'json') opts.onChangeViewMode('json');
  };
  segGroup.appendChild(diffTabBtn);
  segGroup.appendChild(jsonTabBtn);
  toolbar.appendChild(segGroup);

  const toolActions = makeEl('div', 'hud-diff-tool-actions');
  const copyBtn = makeEl('button', 'hud-btn hud-btn-secondary hud-diff-tool-btn', 'Copy V2');
  copyBtn.type = 'button';
  copyBtn.title = 'Copy canonical V2 GeminiPatchPayload JSON to clipboard';
  copyBtn.onclick = () => {
    void copyTextSafely(canonicalJson).then((ok) => {
      copyBtn.textContent = ok ? '✓ Copied' : 'Copy Failed';
      setTimeout(() => {
        copyBtn.textContent = 'Copy V2';
      }, 1500);
    });
  };
  toolActions.appendChild(copyBtn);

  const downloadBtn = makeEl('button', 'hud-btn hud-btn-secondary hud-diff-tool-btn', 'Download');
  downloadBtn.type = 'button';
  downloadBtn.title = `Download ${filename}`;
  downloadBtn.onclick = () => {
    const ok = downloadJsonFile(filename, canonicalJson);
    downloadBtn.textContent = ok ? '✓ Saved' : 'Unavailable';
    setTimeout(() => {
      downloadBtn.textContent = 'Download';
    }, 1500);
  };
  toolActions.appendChild(downloadBtn);

  if (opts.onCheck) {
    const checkBtn = makeEl('button', 'hud-btn hud-btn-secondary hud-diff-tool-btn', opts.checkLabel || 'Check');
    checkBtn.type = 'button';
    checkBtn.disabled = opts.isBusy;
    checkBtn.onclick = opts.onCheck;
    toolActions.appendChild(checkBtn);
  }
  if (opts.onApply) {
    const applyBtn = makeEl('button', 'hud-btn hud-btn-primary hud-diff-tool-btn', opts.applyLabel || 'Apply');
    applyBtn.type = 'button';
    applyBtn.disabled = opts.isBusy || Boolean(opts.applyDisabled);
    applyBtn.onclick = opts.onApply;
    toolActions.appendChild(applyBtn);
  }
  if (opts.onClose) {
    const closeBtn = makeEl('button', 'hud-btn hud-btn-secondary hud-diff-tool-btn', '✕');
    closeBtn.type = 'button';
    closeBtn.title = 'Close preview';
    closeBtn.setAttribute('aria-label', 'Close V2 diff preview');
    closeBtn.onclick = opts.onClose;
    toolActions.appendChild(closeBtn);
  }

  toolbar.appendChild(toolActions);
  drawer.appendChild(toolbar);

  const summaryLine = makeEl('div', 'hud-diff-summary-line');
  const leftSummary = makeEl('span', undefined, opts.headerNote || `${summary.fileCount} file(s) changed`);
  const rightSummary = makeEl('span');
  rightSummary.appendChild(makeEl('span', 'hud-delta-add', `+${summary.additions}`));
  rightSummary.appendChild(makeEl('span', undefined, ' '));
  rightSummary.appendChild(makeEl('span', 'hud-delta-del', `-${summary.deletions}`));
  appendMetaSummaryBadges(rightSummary, fileViews);
  summaryLine.appendChild(leftSummary);
  summaryLine.appendChild(rightSummary);
  drawer.appendChild(summaryLine);

  if (opts.viewMode === 'json') {
    drawer.appendChild(makeEl('pre', 'hud-diff-json-pre', canonicalJson.trimEnd()));
  } else {
    const list = makeEl('div', 'hud-diff-files-list');
    if (fileViews.length === 0) {
      list.appendChild(makeEl('div', 'hud-diff-line meta', '\\ No file changes in this payload.'));
    } else {
      fileViews.forEach((fv, idx) => {
        list.appendChild(renderFileDiffBlock(fv, fileViews.length <= 3 || idx === 0));
      });
    }
    drawer.appendChild(list);
  }

  return drawer;
}

export interface CheckResultsDiffSectionOptions {
  payload: GeminiPatchPayload;
  workerDiffs?: PatchFileDiffSummary[];
  expanded: boolean;
  viewMode: 'diff' | 'json';
  repo: string;
  branch: string;
  isBusy: boolean;
  canApply: boolean;
  isFocused: boolean;
  isPartial?: boolean;
  onToggleExpand: () => void;
  onChangeViewMode: (mode: 'diff' | 'json') => void;
  onCheck?: () => void;
  onApply?: () => void;
}

export function appendCheckResultsDiffSection(
  container: HTMLElement,
  opts: CheckResultsDiffSectionOptions,
): void {
  const files = resolveDiffViews(opts.payload, opts.workerDiffs, Boolean(opts.isPartial));
  const summary = summarizePatchDiffs(files);
  const hasWorker = files.some((f) => f.source === 'worker');

  const wrap = makeEl('div', 'hud-check-diff-wrap');
  const bar = makeEl('div', 'hud-check-diff-bar');

  const toggleBtn = makeEl(
    'button',
    'hud-diff-collapse-toggle',
    `${opts.expanded ? '▾' : '▸'} Changed Files Differences${opts.isPartial ? ' (Partial)' : ''}`,
  );
  toggleBtn.type = 'button';
  toggleBtn.setAttribute('aria-expanded', opts.expanded ? 'true' : 'false');
  toggleBtn.onclick = opts.onToggleExpand;

  const meta = makeEl('span', 'hud-diff-collapse-meta');
  meta.appendChild(makeEl('span', undefined, `${summary.fileCount} file${summary.fileCount === 1 ? '' : 's'} · `));
  meta.appendChild(makeEl('span', 'hud-delta-add', `+${summary.additions}`));
  meta.appendChild(makeEl('span', undefined, ' '));
  meta.appendChild(makeEl('span', 'hud-delta-del', `-${summary.deletions}`));
  if (hasWorker) meta.appendChild(makeEl('span', undefined, ' · worker'));
  appendMetaSummaryBadges(meta, files);

  bar.appendChild(toggleBtn);
  bar.appendChild(meta);
  wrap.appendChild(bar);

  if (opts.expanded) {
    const scopeText = opts.isFocused ? 'Focused patch' : 'Batch check';
    const headerNote = opts.isPartial
      ? `${scopeText} (partial — preflight failed) · ${summary.fileCount} valid file(s)`
      : `${scopeText} · ${summary.fileCount} file(s)`;
    wrap.appendChild(
      buildInteractiveDiffPanel({
        payload: opts.payload,
        workerDiffs: opts.workerDiffs,
        viewMode: opts.viewMode,
        repo: opts.repo,
        branch: opts.branch,
        isBusy: opts.isBusy,
        partialWorkerOnly: Boolean(opts.isPartial),
        onChangeViewMode: opts.onChangeViewMode,
        onCheck: opts.onCheck,
        checkLabel: opts.isFocused ? 'Check' : 'Check All',
        onApply: opts.onApply,
        applyLabel: opts.isFocused ? 'Apply' : '⚡ Apply All',
        applyDisabled: !opts.canApply,
        headerNote,
      }),
    );
  }

  container.appendChild(wrap);
}

export function renderCheckResultsDiffFromState(
  statusBox: HTMLElement,
  opts: {
    state: HudState;
    activeCount: number;
    fullRepo: string;
    branch: string;
    isBusy: boolean;
    updateState: (partial: Partial<HudState>) => void;
    onApplyPatch: (patch: HarvestedPatch) => void;
    onCheckPatch?: (patch: HarvestedPatch) => void;
    onCheckAll: () => void;
    onApplyAll: () => void;
  },
): void {
  const { state, activeCount, fullRepo, branch, isBusy, updateState } = opts;
  const isPreflightFailed = state.status === 'PREFLIGHT_FAILED';
  const hasWorkerDiffs = Boolean(state.lastCheckDiffs && state.lastCheckDiffs.length > 0);
  if (isPreflightFailed && !hasWorkerDiffs) return;

  const payload =
    state.lastCheckedPayload ??
    (isPreflightFailed && hasWorkerDiffs
      ? { commitMessage: state.lastRepairMeta?.commitMessage || 'Partial preflight diff', patches: [] }
      : null);
  if (!payload || (payload.patches.length === 0 && !hasWorkerDiffs)) return;

  const isFocused = state.lastCheckScopeLabel === 'focused';
  const focusedMatch =
    isFocused && state.lastCheckFocusedPatchId
      ? state.harvestedPatches.find((p) => p.id === state.lastCheckFocusedPatchId)
      : undefined;
  const canApply = !isPreflightFailed && (isFocused ? Boolean(focusedMatch) : activeCount > 0);
  appendCheckResultsDiffSection(statusBox, {
    payload,
    workerDiffs: state.lastCheckDiffs,
    expanded: Boolean(state.checkDiffExpanded),
    viewMode: state.checkDiffViewMode || 'diff',
    repo: fullRepo,
    branch,
    isBusy,
    canApply,
    isFocused,
    isPartial: isPreflightFailed,
    onToggleExpand: () => updateState({ checkDiffExpanded: !state.checkDiffExpanded }),
    onChangeViewMode: (mode) => updateState({ checkDiffViewMode: mode }),
    onCheck:
      isFocused && focusedMatch
        ? () => opts.onCheckPatch?.(focusedMatch)
        : !isFocused && activeCount > 0
          ? opts.onCheckAll
          : undefined,
    onApply:
      isFocused && focusedMatch
        ? () => opts.onApplyPatch(focusedMatch)
        : !isFocused && activeCount > 0
          ? opts.onApplyAll
          : undefined,
  });
}

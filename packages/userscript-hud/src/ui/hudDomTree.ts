import type { HudConfig, HudState } from '../types';
import { MIN_LAST_COMMITS_COUNT, MAX_LAST_COMMITS_COUNT } from '../../../../shared/mixLimits';
import { createHudElement, type HudDomElements } from './hudStylesAndDom';
import { buildHudHostShellSection, buildHudRepoFormSection } from './hudDomSections';

export function buildHudMixTogglesAndQueueSection(body: HTMLElement, config: HudConfig, state: HudState) {
  // Action Buttons Row: Mix Repo
  const actionRow = createHudElement('div');
  actionRow.style.cssText = 'display: flex; gap: 8px;';
  const mixBtn = createHudElement('button', 'hud-btn hud-btn-primary', '📦 Load Repo Mix (/api/mix)');
  mixBtn.style.flex = '1';
  actionRow.appendChild(mixBtn);

  const continueMixBtn = createHudElement('button', 'hud-btn hud-btn-secondary', '⏭️ Next Parts');
  continueMixBtn.type = 'button';
  continueMixBtn.style.display = 'none';
  actionRow.appendChild(continueMixBtn);

  const batchFormulaBtn = createHudElement('button', 'hud-btn hud-btn-secondary', '🧩 Batch Formula');
  batchFormulaBtn.title = 'Insert optimal V2 integratable batch prompt formula into chat';
  actionRow.appendChild(batchFormulaBtn);

  body.appendChild(actionRow);

  // Toggles Row: Recent Commits (left) & Manual Repair Counter Pill (right)
  const togglesRow = createHudElement('div', 'hud-toggles-row');
  const togglesCluster = createHudElement('div', 'hud-toggle-cluster');

  const recentCommitsLabel = createHudElement('label', 'hud-toggle-label');
  recentCommitsLabel.title = 'Include volatile files & last commits in RepoMix';
  const recentCommitsCheck = createHudElement('input');
  recentCommitsCheck.type = 'checkbox';
  recentCommitsCheck.checked = config.includeRecentCommits === true;
  const recentCommitsText = createHudElement('span', undefined, '🕒 Last Commits');
  recentCommitsLabel.appendChild(recentCommitsCheck);
  recentCommitsLabel.appendChild(recentCommitsText);

  const onlyLastCommitsLabel = createHudElement('label', 'hud-toggle-label');
  onlyLastCommitsLabel.title = 'Include only files changed by the last N commits in RepoMix';
  const onlyLastCommitsCheck = createHudElement('input');
  onlyLastCommitsCheck.type = 'checkbox';
  onlyLastCommitsCheck.checked = config.onlyLastCommits === true;
  const onlyLastCommitsText = createHudElement('span', undefined, '🕒 Only Last Commits');
  onlyLastCommitsLabel.appendChild(onlyLastCommitsCheck);
  onlyLastCommitsLabel.appendChild(onlyLastCommitsText);

  const lastCommitsCountInput = createHudElement('input', 'hud-input hud-commits-count');
  lastCommitsCountInput.type = 'number';
  lastCommitsCountInput.min = String(MIN_LAST_COMMITS_COUNT);
  lastCommitsCountInput.max = String(MAX_LAST_COMMITS_COUNT);
  lastCommitsCountInput.value = String(config.lastCommitsCount);
  lastCommitsCountInput.disabled = config.onlyLastCommits !== true;

  togglesCluster.appendChild(recentCommitsLabel);
  togglesCluster.appendChild(onlyLastCommitsLabel);
  togglesCluster.appendChild(lastCommitsCountInput);

  const retryIndicator = createHudElement(
    'span',
    'hud-retry-pill',
    state.retryCount > 0 ? `Repair #${state.retryCount}` : '',
  );
  retryIndicator.style.display = state.retryCount > 0 ? 'inline-block' : 'none';

  togglesRow.appendChild(togglesCluster);
  togglesRow.appendChild(retryIndicator);
  body.appendChild(togglesRow);

  // Only-Last-Commits Sub-Options Row
  const onlyDisabled = config.onlyLastCommits !== true;
  const onlyOptionsRow = createHudElement('div', 'hud-only-options-row');
  const onlyLabelClass = onlyDisabled ? 'hud-toggle-label disabled' : 'hud-toggle-label';

  const includeDiffsLabel = createHudElement('label', onlyLabelClass);
  includeDiffsLabel.title = 'Include capped commit diff in Part 1 (Only Last Commits mode)';
  const includeDiffsCheck = createHudElement('input');
  includeDiffsCheck.type = 'checkbox';
  includeDiffsCheck.checked = config.includeDiffs !== false;
  includeDiffsCheck.disabled = onlyDisabled;
  includeDiffsLabel.appendChild(includeDiffsCheck);
  includeDiffsLabel.appendChild(createHudElement('span', undefined, '📄 Commit Diff'));

  const includeRelatedFilesLabel = createHudElement('label', onlyLabelClass);
  includeRelatedFilesLabel.title = 'Also include co-located tests & package manifests (Only Last Commits mode)';
  const includeRelatedFilesCheck = createHudElement('input');
  includeRelatedFilesCheck.type = 'checkbox';
  includeRelatedFilesCheck.checked = config.includeRelatedFiles === true;
  includeRelatedFilesCheck.disabled = onlyDisabled;
  includeRelatedFilesLabel.appendChild(includeRelatedFilesCheck);
  includeRelatedFilesLabel.appendChild(createHudElement('span', undefined, '🔗 Related Files'));

  onlyOptionsRow.appendChild(includeDiffsLabel);
  onlyOptionsRow.appendChild(includeRelatedFilesLabel);
  body.appendChild(onlyOptionsRow);

  // Ignore-Rule Override Toggles Row
  const ignoreTogglesRow = createHudElement('div', 'hud-ignore-toggles-row');

  const disableRepomixIgnoreLabel = createHudElement('label', 'hud-toggle-label');
  disableRepomixIgnoreLabel.title = config.onlyLastCommits
    ? 'Auto-enabled in Only Last Commits mode: skips .repomixignore so changed files are not hidden (uncheck to re-apply)'
    : 'Disable .repomixignore rules when loading Repo Mix';
  const disableRepomixIgnoreCheck = createHudElement('input');
  disableRepomixIgnoreCheck.type = 'checkbox';
  disableRepomixIgnoreCheck.checked = config.disableRepomixIgnore === true;
  const disableRepomixIgnoreText = createHudElement('span', undefined, '🚫 .repomixignore');
  disableRepomixIgnoreLabel.appendChild(disableRepomixIgnoreCheck);
  disableRepomixIgnoreLabel.appendChild(disableRepomixIgnoreText);

  const disableRepomixIgnoreCfLabel = createHudElement('label', 'hud-toggle-label');
  disableRepomixIgnoreCfLabel.title = config.onlyLastCommits
    ? 'Auto-enabled in Only Last Commits mode: skips .repomixignore.cf so changed files are not hidden (uncheck to re-apply; generated bundles stay blocked)'
    : 'Disable .repomixignore.cf rules when loading Repo Mix';
  const disableRepomixIgnoreCfCheck = createHudElement('input');
  disableRepomixIgnoreCfCheck.type = 'checkbox';
  disableRepomixIgnoreCfCheck.checked = config.disableRepomixIgnoreCf === true;
  const disableRepomixIgnoreCfText = createHudElement('span', undefined, '🚫 .repomixignore.cf');
  disableRepomixIgnoreCfLabel.appendChild(disableRepomixIgnoreCfCheck);
  disableRepomixIgnoreCfLabel.appendChild(disableRepomixIgnoreCfText);

  ignoreTogglesRow.appendChild(disableRepomixIgnoreLabel);
  ignoreTogglesRow.appendChild(disableRepomixIgnoreCfLabel);
  body.appendChild(ignoreTogglesRow);

  // Patch Queue Header Row (title + quiet history counter above single-line action toolbar)
  const queueHeaderRow = createHudElement('div', 'hud-queue-header-wrap');
  const queueTitleRow = createHudElement('div', 'hud-queue-title-row');
  const queueTitleLeft = createHudElement('div', 'hud-queue-title-left');
  const queueLabel = createHudElement('span', 'hud-label', 'Harvested Patches');
  const queueHistoryMeta = createHudElement('span', 'hud-queue-history-meta', '');
  queueHistoryMeta.style.display = 'none';
  queueTitleLeft.appendChild(queueLabel);
  queueTitleLeft.appendChild(queueHistoryMeta);

  const exportQueueBtn = createHudElement('button', 'hud-btn hud-btn-secondary hud-export-queue-btn', '📦 Export V2');
  exportQueueBtn.type = 'button';
  exportQueueBtn.disabled = true;
  exportQueueBtn.title = 'Inspect or export consolidated active queue as canonical V2 Patch JSON';
  exportQueueBtn.setAttribute('aria-label', 'Export consolidated V2 Patch JSON');
  exportQueueBtn.setAttribute('aria-expanded', 'false');

  queueTitleRow.appendChild(queueTitleLeft);
  queueTitleRow.appendChild(exportQueueBtn);

  const queueActions = createHudElement('div', 'hud-queue-actions-row');

  const checkAllBtn = createHudElement('button', 'hud-btn hud-btn-secondary', '🔍 Check All');
  checkAllBtn.type = 'button';
  checkAllBtn.style.cssText = 'padding: 3px 8px; font-size: 11px; white-space: nowrap;';
  checkAllBtn.title = 'Run holistic preflight check on all queued snippets (dry-run)';
  checkAllBtn.setAttribute('aria-label', 'Check All (holistic dry-run)');

  const applyAllBtn = createHudElement('button', 'hud-btn hud-btn-primary', '⚡ Apply All');
  applyAllBtn.type = 'button';
  applyAllBtn.style.cssText = 'padding: 3px 8px; font-size: 11px; white-space: nowrap;';
  applyAllBtn.title = 'Validate and apply all queued patches as a batch';
  applyAllBtn.setAttribute('aria-label', 'Apply All');

  const undoApplyBtn = createHudElement('button', 'hud-btn hud-btn-secondary hud-btn-icon-sm', '↩');
  undoApplyBtn.type = 'button';
  undoApplyBtn.disabled = true;
  undoApplyBtn.title = 'Nothing to undo';
  undoApplyBtn.setAttribute('aria-label', 'Undo last apply');

  const redoApplyBtn = createHudElement('button', 'hud-btn hud-btn-secondary hud-btn-icon-sm', '↪');
  redoApplyBtn.type = 'button';
  redoApplyBtn.disabled = true;
  redoApplyBtn.title = 'Nothing to redo';
  redoApplyBtn.setAttribute('aria-label', 'Redo apply');

  const isRevertMode = config.undoMode === 'revert_commit';
  const undoModeBtn = createHudElement(
    'button',
    isRevertMode
      ? 'hud-btn hud-btn-secondary hud-btn-icon-sm hud-undo-mode-btn revert-commit'
      : 'hud-btn hud-btn-secondary hud-btn-icon-sm hud-undo-mode-btn',
    '🛡️',
  );
  undoModeBtn.type = 'button';
  undoModeBtn.setAttribute('aria-pressed', isRevertMode ? 'true' : 'false');
  undoModeBtn.setAttribute('aria-label', 'Toggle Undo Mode');
  undoModeBtn.title = isRevertMode
    ? 'Undo Mode: Safe Revert Commit (non-destructive forward commit — click to switch to Fast Ref Reset)'
    : 'Undo Mode: Fast Ref Reset (force-moves ref — click to switch to Safe Revert Commit)';

  const clearQueueBtn = createHudElement('button', 'hud-btn hud-btn-secondary', '🗑️ Clear');
  clearQueueBtn.type = 'button';
  clearQueueBtn.style.cssText = 'padding: 3px 8px; font-size: 11px; white-space: nowrap; margin-left: auto;';
  clearQueueBtn.title = 'Clear all harvested patches from queue';
  clearQueueBtn.setAttribute('aria-label', 'Clear Queue');

  queueActions.appendChild(checkAllBtn);
  queueActions.appendChild(applyAllBtn);
  queueActions.appendChild(undoApplyBtn);
  queueActions.appendChild(redoApplyBtn);
  queueActions.appendChild(undoModeBtn);
  queueActions.appendChild(clearQueueBtn);
  queueHeaderRow.appendChild(queueTitleRow);
  queueHeaderRow.appendChild(queueActions);
  body.appendChild(queueHeaderRow);

  const patchQueueEl = createHudElement('div', 'hud-patch-queue');
  const emptyQueueMsg = createHudElement('div', undefined, 'No patches harvested from chat yet.');
  emptyQueueMsg.style.cssText = 'color: #64748b; font-size: 11px; text-align: center; padding: 6px;';
  patchQueueEl.appendChild(emptyQueueMsg);
  body.appendChild(patchQueueEl);

  const statusBox = createHudElement('div', 'hud-status-box idle', state.statusMessage);
  body.appendChild(statusBox);

  return {
    mixBtn,
    batchFormulaBtn,
    continueMixBtn,
    recentCommitsCheck,
    onlyLastCommitsCheck,
    lastCommitsCountInput,
    includeDiffsCheck,
    includeDiffsLabel,
    includeRelatedFilesCheck,
    includeRelatedFilesLabel,
    disableRepomixIgnoreCheck,
    disableRepomixIgnoreLabel,
    disableRepomixIgnoreCfCheck,
    disableRepomixIgnoreCfLabel,
    retryIndicator,
    queueHistoryMeta,
    exportQueueBtn,
    checkAllBtn,
    applyAllBtn,
    undoApplyBtn,
    redoApplyBtn,
    undoModeBtn,
    clearQueueBtn,
    patchQueueEl,
    emptyQueueMsg,
    statusBox,
  };
}

export function buildHudDomTree(config: HudConfig, state: HudState): HudDomElements {
  const shell = buildHudHostShellSection(config);
  const form = buildHudRepoFormSection(shell.body, config, state, shell.initialFullRepo);
  const controls = buildHudMixTogglesAndQueueSection(shell.body, config, state);

  shell.panel.appendChild(shell.body);
  shell.shadowRoot.appendChild(shell.panel);

  return {
    host: shell.host,
    shadowRoot: shell.shadowRoot,
    trigger: shell.trigger,
    triggerDot: shell.triggerDot,
    triggerUpdateGlyph: shell.triggerUpdateGlyph,
    triggerBadge: shell.triggerBadge,
    panel: shell.panel,
    header: shell.header,
    title: shell.title,
    updateCheckBtn: shell.updateCheckBtn,
    updateBanner: shell.updateBanner,
    updateBannerText: shell.updateBannerText,
    updateBannerBtn: shell.updateBannerBtn,
    deployMonitorSlot: shell.deployMonitorSlot,
    ciChecksSlot: shell.ciChecksSlot,
    closeBtn: shell.closeBtn,
    ...form,
    ...controls,
  };
}

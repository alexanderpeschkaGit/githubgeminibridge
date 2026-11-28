import type { HudConfig, HudState } from '../types';
import { MIN_LAST_COMMITS_COUNT, MAX_LAST_COMMITS_COUNT } from '../../../../shared/mixLimits';
import { getActivePlatformLimits } from '../services/platform';
import { formatFullRepoName } from '../services/storage';
import { findDocumentStyleNonce, resolveHudMountParent } from '../dom/spaMountGuard';
import { HUD_HOST_CSS_TEXT, HUD_STYLES, createHudElement, type HudDomElements } from './hudStylesAndDom';

export function buildHudDomTree(config: HudConfig, state: HudState): HudDomElements {
  const existing = document.getElementById('gemini-edge-hud-root');
  if (existing) {
    existing.remove();
  }

  const mountParent = resolveHudMountParent();
  if (!mountParent) {
    throw new Error('buildHudDomTree requires documentElement or body to mount HUD host');
  }

  const host = createHudElement('div');
  host.id = 'gemini-edge-hud-root';
  host.style.cssText = HUD_HOST_CSS_TEXT;
  mountParent.appendChild(host);

  const shadowRoot = host.attachShadow({ mode: 'open' });

  const styleEl = createHudElement('style');
  const cspNonce = findDocumentStyleNonce();
  if (cspNonce) {
    (styleEl as HTMLStyleElement & { nonce?: string }).nonce = cspNonce;
    styleEl.setAttribute('nonce', cspNonce);
  }
  styleEl.textContent = HUD_STYLES;
  shadowRoot.appendChild(styleEl);

  try {
    const adoptedTarget = shadowRoot as ShadowRoot & { adoptedStyleSheets?: CSSStyleSheet[] };
    if (typeof CSSStyleSheet === 'function' && Array.isArray(adoptedTarget.adoptedStyleSheets)) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(HUD_STYLES);
      adoptedTarget.adoptedStyleSheets = [sheet];
    }
  } catch {
    // Fallback to inline <style> element if constructable stylesheets are unavailable.
  }

  // Trigger button
  const trigger = createHudElement('div', 'hud-trigger');
  trigger.tabIndex = 0;
  trigger.setAttribute('role', 'button');
  trigger.setAttribute('aria-label', 'Toggle Gemini Edge HUD');
  const initialFullRepo = formatFullRepoName(config.repo, config.owner);
  trigger.title = initialFullRepo
    ? `Gemini Edge HUD (${initialFullRepo}${config.branch ? ` @ ${config.branch}` : ''})`
    : 'Gemini Edge HUD';
  const triggerIcon = createHudElement('span', undefined, '⚡');
  const triggerDot = createHudElement('span', 'hud-trigger-dot idle');
  const triggerExpand = createHudElement('span', 'hud-trigger-expand');
  const triggerLabel = createHudElement('span', undefined, 'Gemini Edge HUD');
  const triggerBadge = createHudElement('span', 'hud-trigger-badge idle', 'IDLE');
  triggerExpand.appendChild(triggerLabel);
  triggerExpand.appendChild(triggerBadge);
  trigger.appendChild(triggerIcon);
  trigger.appendChild(triggerDot);
  trigger.appendChild(triggerExpand);
  shadowRoot.appendChild(trigger);

  // Drawer Panel
  const panel = createHudElement('div', 'hud-panel');
  const header = createHudElement('div', 'hud-header');
  header.title = 'Drag to move panel (double-click or Alt+Click to re-dock)';
  const title = createHudElement('div', 'hud-title', '⚡ Cloudflare Edge HUD');
  const updateCheckBtn = createHudElement('button', 'hud-header-icon', '⟳');
  updateCheckBtn.title = 'Check published userscript version';
  const closeBtn = createHudElement('button', 'hud-close-btn', '×');
  closeBtn.title = 'Close Panel';
  header.appendChild(title);
  header.appendChild(updateCheckBtn);
  header.appendChild(closeBtn);
  panel.appendChild(header);

  // Body
  const body = createHudElement('div', 'hud-body');

  // Self-update banner (hidden until a newer published @version is detected)
  const updateBanner = createHudElement('div', 'hud-update-banner');
  const updateBannerText = createHudElement('span', undefined, '');
  const updateBannerBtn = createHudElement('button', 'hud-btn hud-btn-primary', '⬆ Update');
  updateBanner.appendChild(updateBannerText);
  updateBanner.appendChild(updateBannerBtn);
  body.appendChild(updateBanner);

  // Repo & Owner Grid (Row 1: Repo + History Dropdown | Owner)
  const repoOwnerGrid = createHudElement('div', 'hud-repo-owner-grid');

  // Left: Repo Combo (Input + Dropdown Trigger + Menu)
  const repoComboWrap = createHudElement('div', 'hud-repo-combo-wrap');
  const repoLabel = createHudElement('span', 'hud-label', 'GitHub Repository');
  repoLabel.title = 'GitHub Repository (owner/repo)';

  const inputCombo = createHudElement('div', 'hud-input-combo');
  const repoInput = createHudElement('input', 'hud-input');
  repoInput.value = config.repo;
  const repoTooltip = initialFullRepo ? `Repository: ${initialFullRepo}` : 'GitHub Repository (owner/repo)';
  repoInput.title = repoTooltip;
  inputCombo.title = repoTooltip;

  const repoHistoryBtn = createHudElement('button', 'hud-combo-arrow', '▾');
  repoHistoryBtn.type = 'button';
  repoHistoryBtn.title = 'Recent Repositories';

  inputCombo.appendChild(repoInput);
  inputCombo.appendChild(repoHistoryBtn);

  const repoHistoryMenu = createHudElement('div', 'hud-repo-menu');
  repoHistoryMenu.style.display = 'none';

  repoComboWrap.appendChild(repoLabel);
  repoComboWrap.appendChild(inputCombo);
  repoComboWrap.appendChild(repoHistoryMenu);
  repoOwnerGrid.appendChild(repoComboWrap);

  // Right: Owner
  const ownerRow = createHudElement('div', 'hud-form-row');
  const ownerLabel = createHudElement('span', 'hud-label', 'GitHub Owner');
  ownerLabel.title = 'GitHub Owner (active account)';
  const ownerInput = createHudElement('input', 'hud-input');
  ownerInput.value = config.owner;
  ownerRow.appendChild(ownerLabel);
  ownerRow.appendChild(ownerInput);
  repoOwnerGrid.appendChild(ownerRow);

  body.appendChild(repoOwnerGrid);

  // Owner-Classification Hint (hidden unless repo belongs to another/foreign owner)
  const ownerHintEl = createHudElement('div', 'hud-account-hint');
  ownerHintEl.style.display = 'none';
  body.appendChild(ownerHintEl);

  // Compact grid: Branch | Target Branch
  const branchGrid = createHudElement('div', 'hud-form-grid');
  const branchRow = createHudElement('div', 'hud-form-row');
  const branchLabel = createHudElement('span', 'hud-label', 'Branch');
  const branchInput = createHudElement('input', 'hud-input');
  branchInput.value = config.branch;
  branchRow.appendChild(branchLabel);
  branchRow.appendChild(branchInput);

  // Target Branch Row (Optional, for writing to a different or new branch)
  const targetBranchRow = createHudElement('div', 'hud-form-row');
  const targetBranchLabel = createHudElement('span', 'hud-label', 'Target Branch (optional)');
  const targetBranchInput = createHudElement('input', 'hud-input');
  targetBranchInput.placeholder = 'Same as mix branch (or e.g. preview, feature/...)';
  targetBranchInput.value = config.targetBranch || '';
  targetBranchRow.appendChild(targetBranchLabel);
  targetBranchRow.appendChild(targetBranchInput);
  branchGrid.appendChild(branchRow);
  branchGrid.appendChild(targetBranchRow);
  body.appendChild(branchGrid);

  // Compact grid: Include Paths | Max Chunk Chars
  const scopeGrid = createHudElement('div', 'hud-form-grid');
  const pathsRow = createHudElement('div', 'hud-form-row');
  const pathsLabel = createHudElement('span', 'hud-label', 'Include Paths (comma-separated, optional)');
  const includePathsInput = createHudElement('input', 'hud-input');
  includePathsInput.placeholder = 'e.g. src/, packages/edge-worker/';
  includePathsInput.value = (config.includePaths || []).join(', ');
  pathsRow.appendChild(pathsLabel);
  pathsRow.appendChild(includePathsInput);

  const limits = getActivePlatformLimits();
  const maxChunkRow = createHudElement('div', 'hud-form-row');
  const maxChunkLabel = createHudElement(
    'span',
    'hud-label',
    `Max Chunk Chars (${limits.label}: ${limits.defaultChars.toLocaleString()}, Max ${limits.maxParts} Parts)`
  );
  const maxChunkCharsInput = createHudElement('input', 'hud-input');
  maxChunkCharsInput.type = 'number';
  maxChunkCharsInput.min = '10000';
  maxChunkCharsInput.max = String(limits.hardLimit);
  maxChunkCharsInput.value = String(config.maxChunkChars || limits.defaultChars);
  maxChunkRow.appendChild(maxChunkLabel);
  maxChunkRow.appendChild(maxChunkCharsInput);
  scopeGrid.appendChild(pathsRow);
  scopeGrid.appendChild(maxChunkRow);
  body.appendChild(scopeGrid);

  // Full-width row: Additional Files (exact repo-relative paths)
  const includeFilesRow = createHudElement('div', 'hud-form-row');
  const includeFilesLabel = createHudElement('span', 'hud-label', 'Additional Files (comma-separated, exact paths)');
  const includeFilesInput = createHudElement('input', 'hud-input');
  includeFilesInput.placeholder = 'e.g. README.md, shared/types.ts';
  includeFilesInput.value = (config.includeFiles || []).join(', ');
  includeFilesRow.appendChild(includeFilesLabel);
  includeFilesRow.appendChild(includeFilesInput);
  body.appendChild(includeFilesRow);

  // Compact grid: Account | Worker URL
  const accountWorkerGrid = createHudElement('div', 'hud-account-worker-grid');

  const accountCol = createHudElement('div', 'hud-form-row');
  const accountLabel = createHudElement('span', 'hud-label', 'Account');
  accountLabel.title = 'GitHub Account Profile (active)';
  const accountBtnGroup = createHudElement('div', 'hud-account-btns');
  const accountBtn1 = createHudElement('button', 'hud-btn hud-btn-secondary', '👤 Acc 1');
  accountBtn1.type = 'button';
  accountBtn1.title = 'Switch to GitHub Account Profile 1';
  const accountBtn2 = createHudElement('button', 'hud-btn hud-btn-secondary', '👤 Acc 2');
  accountBtn2.type = 'button';
  accountBtn2.title = 'Switch to GitHub Account Profile 2';
  accountBtnGroup.appendChild(accountBtn1);
  accountBtnGroup.appendChild(accountBtn2);
  accountCol.appendChild(accountLabel);
  accountCol.appendChild(accountBtnGroup);

  const workerUrlCol = createHudElement('div', 'hud-form-row');
  const workerUrlLabel = createHudElement('span', 'hud-label', 'Worker URL');
  workerUrlLabel.title = 'Worker URL (Edge Worker Endpoint)';
  const workerUrlInput = createHudElement('input', 'hud-input');
  workerUrlInput.type = 'url';
  workerUrlInput.placeholder = 'https://<your-worker>.workers.dev';
  workerUrlInput.value = config.workerUrl;
  workerUrlInput.style.minWidth = '0';
  workerUrlCol.appendChild(workerUrlLabel);
  workerUrlCol.appendChild(workerUrlInput);

  accountWorkerGrid.appendChild(accountCol);
  accountWorkerGrid.appendChild(workerUrlCol);
  body.appendChild(accountWorkerGrid);

  // Compact grid: Worker Secret | Head OID
  const secretGrid = createHudElement('div', 'hud-form-grid');
  const secretRow = createHudElement('div', 'hud-form-row');
  const secretLabel = createHudElement('span', 'hud-label', 'Worker Secret (WORKER_SECRET)');
  const secretInput = createHudElement('input', 'hud-input');
  secretInput.type = 'password';
  secretInput.value = config.workerSecret;
  secretRow.appendChild(secretLabel);
  secretRow.appendChild(secretInput);

  const oidRow = createHudElement('div', 'hud-form-row');
  const oidLabel = createHudElement('span', 'hud-label', 'Head OID (Optimistic Concurrency)');
  const oidBadge = createHudElement('div', 'hud-badge-oid', state.headOid || '(Not mixed yet)');
  oidRow.appendChild(oidLabel);
  oidRow.appendChild(oidBadge);
  secretGrid.appendChild(secretRow);
  secretGrid.appendChild(oidRow);
  body.appendChild(secretGrid);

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
    state.retryCount > 0 ? `Repair #${state.retryCount}` : ''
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

  // Patch Queue Header Row
  const queueHeaderRow = createHudElement('div');
  queueHeaderRow.style.cssText = 'display: flex; align-items: center; justify-content: space-between; margin-top: 4px;';
  const queueLabel = createHudElement('span', 'hud-label', 'Harvested Patches');

  const queueActions = createHudElement('div');
  queueActions.style.cssText = 'display: flex; gap: 6px;';

  const checkAllBtn = createHudElement('button', 'hud-btn hud-btn-secondary', '🔍 Check All');
  checkAllBtn.style.cssText = 'padding: 3px 8px; font-size: 11px;';
  checkAllBtn.title = 'Run holistic preflight check on all queued snippets (dry-run)';
  checkAllBtn.setAttribute('aria-label', 'Check All (holistic dry-run)');

  const applyAllBtn = createHudElement('button', 'hud-btn hud-btn-primary', '⚡ Apply All');
  applyAllBtn.style.cssText = 'padding: 3px 8px; font-size: 11px;';
  applyAllBtn.title = 'Validate and apply all queued patches as a batch';
  applyAllBtn.setAttribute('aria-label', 'Apply All');

  const clearQueueBtn = createHudElement('button', 'hud-btn hud-btn-secondary', '🗑️ Clear Queue');
  clearQueueBtn.style.cssText = 'padding: 3px 8px; font-size: 11px;';
  clearQueueBtn.title = 'Clear all harvested patches from queue';

  queueActions.appendChild(checkAllBtn);
  queueActions.appendChild(applyAllBtn);
  queueActions.appendChild(clearQueueBtn);
  queueHeaderRow.appendChild(queueLabel);
  queueHeaderRow.appendChild(queueActions);
  body.appendChild(queueHeaderRow);

  const patchQueueEl = createHudElement('div', 'hud-patch-queue');
  const emptyQueueMsg = createHudElement('div', undefined, 'No patches harvested from chat yet.');
  emptyQueueMsg.style.cssText = 'color: #64748b; font-size: 11px; text-align: center; padding: 6px;';
  patchQueueEl.appendChild(emptyQueueMsg);
  body.appendChild(patchQueueEl);

  // Status & Error Box
  const statusBox = createHudElement('div', 'hud-status-box idle', state.statusMessage);
  body.appendChild(statusBox);

  panel.appendChild(body);
  shadowRoot.appendChild(panel);

  return {
    host,
    shadowRoot,
    trigger,
    triggerDot,
    triggerBadge,
    panel,
    header,
    title,
    updateCheckBtn,
    updateBanner,
    updateBannerText,
    updateBannerBtn,
    closeBtn,
    inputCombo,
    repoInput,
    repoHistoryBtn,
    repoHistoryMenu,
    ownerInput,
    ownerHintEl,
    branchInput,
    targetBranchInput,
    workerUrlInput,
    accountBtn1,
    accountBtn2,
    secretInput,
    includePathsInput,
    includeFilesInput,
    maxChunkCharsInput,
    oidBadge,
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
    checkAllBtn,
    applyAllBtn,
    clearQueueBtn,
    patchQueueEl,
    emptyQueueMsg,
    statusBox
  };
}

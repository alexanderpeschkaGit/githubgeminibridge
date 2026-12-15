import { clampPlatformTotalChars, type HudConfig, type HudState } from '../types';
import { formatAiStudioTotalBudgetLabel } from '../services/aiStudioContextGuard';
import { getActivePlatformLimits } from '../services/platform';
import { formatFullRepoName } from '../services/storage';
import { findDocumentStyleNonce, resolveHudMountParent } from '../dom/spaMountGuard';
import { HUD_HOST_CSS_TEXT, HUD_STYLES, createHudElement } from './hudStylesAndDom';
import {
  buildAdoptTargetTooltip,
  buildHudMergeConfirmBar,
  buildMergeButtonTooltip,
  isAdoptTargetButtonEnabled,
  isMergeButtonEnabled,
  normalizeBranchForMergeUi,
} from './hudMergeConfirm';
import { buildHudMixTogglesAndQueueSection } from './hudDomTree';
import { shouldShowOwnerField, syncRepoOwnerVisibility } from './hudDomTypes';

export { buildHudMixTogglesAndQueueSection, shouldShowOwnerField, syncRepoOwnerVisibility };

export function buildHudHostShellSection(config: HudConfig) {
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
    const adoptedTarget = shadowRoot as ShadowRoot & {
      adoptedStyleSheets?: CSSStyleSheet[];
    };
    if (typeof CSSStyleSheet === 'function' && Array.isArray(adoptedTarget.adoptedStyleSheets)) {
      const sheet = new CSSStyleSheet();
      sheet.replaceSync(HUD_STYLES);
      adoptedTarget.adoptedStyleSheets = [sheet];
    }
  } catch {
    // Fallback to inline <style> element if constructable stylesheets are unavailable.
  }

  const trigger = createHudElement('div', 'hud-trigger');
  trigger.tabIndex = 0;
  trigger.setAttribute('role', 'button');
  trigger.setAttribute('aria-label', 'Toggle Gemini Edge HUD');
  trigger.setAttribute('aria-expanded', 'false');
  const initialFullRepo = formatFullRepoName(config.repo, config.owner);
  trigger.title = initialFullRepo
    ? `Gemini Edge HUD (${initialFullRepo}${config.branch ? ` @ ${config.branch}` : ''})`
    : 'Gemini Edge HUD';
  const triggerIcon = createHudElement('span', undefined, '⚡');
  const triggerDot = createHudElement('span', 'hud-trigger-dot idle');
  const triggerUpdateGlyph = createHudElement('span', 'hud-trigger-update-glyph', '⬆');
  triggerUpdateGlyph.setAttribute('aria-hidden', 'true');
  const triggerExpand = createHudElement('span', 'hud-trigger-expand');
  const triggerLabel = createHudElement('span', undefined, 'Gemini Edge HUD');
  const triggerBadge = createHudElement('span', 'hud-trigger-badge idle', 'IDLE');
  triggerExpand.appendChild(triggerLabel);
  triggerExpand.appendChild(triggerBadge);
  trigger.appendChild(triggerIcon);
  trigger.appendChild(triggerDot);
  trigger.appendChild(triggerUpdateGlyph);
  trigger.appendChild(triggerExpand);
  shadowRoot.appendChild(trigger);

  const panel = createHudElement('div', 'hud-panel');
  const header = createHudElement('div', 'hud-header');
  header.title = 'Click to minimize panel, drag to move (Alt+Click to re-dock)';
  const title = createHudElement('div', 'hud-title', '⚡ Cloudflare Edge HUD');
  const updateCheckBtn = createHudElement('button', 'hud-header-icon', '⟳');
  updateCheckBtn.type = 'button';
  updateCheckBtn.title = 'Check published userscript version';
  updateCheckBtn.setAttribute('aria-label', 'Check published userscript version');
  const closeBtn = createHudElement('button', 'hud-close-btn', '×');
  closeBtn.type = 'button';
  closeBtn.title = 'Close Panel';
  closeBtn.setAttribute('aria-label', 'Close Panel');
  header.appendChild(title);
  header.appendChild(updateCheckBtn);
  header.appendChild(closeBtn);
  panel.appendChild(header);

  const body = createHudElement('div', 'hud-body');

  const updateBanner = createHudElement('div', 'hud-update-banner');
  const updateBannerText = createHudElement('span', undefined, '');
  const updateBannerBtn = createHudElement('button', 'hud-btn hud-btn-primary', '⬆ Update');
  updateBanner.appendChild(updateBannerText);
  updateBanner.appendChild(updateBannerBtn);
  body.appendChild(updateBanner);

  const deployMonitorSlot = createHudElement('div', 'hud-deploy-slot');
  deployMonitorSlot.style.display = 'none';
  body.appendChild(deployMonitorSlot);

  const ciChecksSlot = createHudElement('div', 'hud-ci-checks-slot');
  body.appendChild(ciChecksSlot);

  return {
    host,
    shadowRoot,
    trigger,
    triggerDot,
    triggerUpdateGlyph,
    triggerBadge,
    panel,
    header,
    title,
    updateCheckBtn,
    updateBanner,
    updateBannerText,
    updateBannerBtn,
    deployMonitorSlot,
    ciChecksSlot,
    closeBtn,
    body,
    initialFullRepo,
  };
}

export function buildHudRepoFormSection(
  body: HTMLElement,
  config: HudConfig,
  state: HudState,
  initialFullRepo: string,
) {
  const repoOwnerGrid = createHudElement('div', 'hud-repo-owner-grid');

  const repoComboWrap = createHudElement('div', 'hud-repo-combo-wrap');
  const repoLabel = createHudElement('span', 'hud-label', 'GitHub Repository');
  repoLabel.title = 'GitHub Repository (owner/repo or repo name)';

  const inputCombo = createHudElement('div', 'hud-input-combo');
  const repoInput = createHudElement('input', 'hud-input');
  repoInput.value = config.repo;
  repoInput.placeholder = 'owner/repo or repo name';
  const repoTooltip = initialFullRepo
    ? `Repository: ${initialFullRepo}`
    : 'GitHub Repository (owner/repo or repo name)';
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

  const ownerRow = createHudElement('div', 'hud-form-row');
  const ownerLabel = createHudElement('span', 'hud-label', 'GitHub Owner');
  ownerLabel.title = 'GitHub Owner (default for bare repo names)';
  const ownerInput = createHudElement('input', 'hud-input');
  ownerInput.value = config.owner;
  ownerRow.appendChild(ownerLabel);
  ownerRow.appendChild(ownerInput);
  repoOwnerGrid.appendChild(ownerRow);
  syncRepoOwnerVisibility(repoOwnerGrid, ownerRow, config.repo);

  body.appendChild(repoOwnerGrid);

  const branchGrid = createHudElement('div', 'hud-branch-grid');
  const branchRow = createHudElement('div', 'hud-form-row');
  const branchLabel = createHudElement('span', 'hud-label', 'Branch');
  const branchInput = createHudElement('input', 'hud-input');
  branchInput.value = config.branch;
  branchRow.appendChild(branchLabel);
  branchRow.appendChild(branchInput);

  const targetBranchRow = createHudElement('div', 'hud-form-row');
  const targetBranchLabel = createHudElement('span', 'hud-label', 'Target Branch (optional)');
  const targetBranchCombo = createHudElement('div', 'hud-target-branch-combo');
  const targetBranchInput = createHudElement('input', 'hud-input');
  targetBranchInput.placeholder = 'Same as mix branch (or e.g. preview, feature/...)';
  targetBranchInput.value = config.targetBranch || '';
  const initialBase = normalizeBranchForMergeUi(config.branch);
  const initialTarget = normalizeBranchForMergeUi(config.targetBranch);
  const initialBusy = state.status === 'MIXING' || state.status === 'PATCHING';
  const targetBranchClearBtn = createHudElement('button', 'hud-target-clear-btn', '×');
  targetBranchClearBtn.type = 'button';
  targetBranchClearBtn.title = 'Clear Target Branch (reset to base branch)';
  targetBranchClearBtn.setAttribute('aria-label', 'Clear Target Branch');
  targetBranchClearBtn.style.display = initialTarget ? 'inline-flex' : 'none';
  targetBranchClearBtn.disabled = initialBusy;

  const initialCanAdopt = isAdoptTargetButtonEnabled(
    { branch: initialBase, targetBranch: initialTarget },
    state.status,
  );
  const targetBranchAdoptBtn = createHudElement('button', 'hud-target-adopt-btn', '←');
  targetBranchAdoptBtn.type = 'button';
  targetBranchAdoptBtn.setAttribute('aria-label', 'Adopt Target Branch as active Branch');
  targetBranchAdoptBtn.disabled = !initialCanAdopt;
  targetBranchAdoptBtn.title = buildAdoptTargetTooltip({
    baseBranch: initialBase,
    targetBranch: initialTarget,
    isBusy: initialBusy,
  });

  const initialCanMerge = isMergeButtonEnabled({ branch: initialBase, targetBranch: initialTarget }, state.status);
  const mergeBumpSelect = createHudElement('select', 'hud-merge-bump-select');
  mergeBumpSelect.setAttribute('aria-label', 'Release version bump for Squash and Merge');
  mergeBumpSelect.title = 'Release bump tag: Auto (CI default), Minor, Major, Patch, or No Bump';
  const bumpOptions: Array<{ value: string; label: string }> = [
    { value: 'auto', label: 'Auto' },
    { value: 'minor', label: 'Minor' },
    { value: 'major', label: 'Major' },
    { value: 'patch', label: 'Patch' },
    { value: 'none', label: 'No Bump' },
  ];
  for (const opt of bumpOptions) {
    const optEl = createHudElement('option', undefined, opt.label);
    optEl.value = opt.value;
    mergeBumpSelect.appendChild(optEl);
  }
  mergeBumpSelect.value = 'auto';
  mergeBumpSelect.disabled = !initialCanMerge;

  const mergeBranchBtn = createHudElement('button', 'hud-btn hud-merge-btn', '🔀');
  mergeBranchBtn.type = 'button';
  mergeBranchBtn.setAttribute('aria-label', 'Squash and merge target branch into base branch');
  mergeBranchBtn.setAttribute('aria-expanded', 'false');
  mergeBranchBtn.disabled = !initialCanMerge;
  mergeBranchBtn.title = buildMergeButtonTooltip({
    baseBranch: initialBase,
    targetBranch: initialTarget,
    bump: 'auto',
    isBusy: initialBusy,
  });

  targetBranchCombo.appendChild(targetBranchInput);
  targetBranchCombo.appendChild(targetBranchClearBtn);
  targetBranchCombo.appendChild(targetBranchAdoptBtn);
  targetBranchCombo.appendChild(mergeBumpSelect);
  targetBranchCombo.appendChild(mergeBranchBtn);
  targetBranchRow.appendChild(targetBranchLabel);
  targetBranchRow.appendChild(targetBranchCombo);
  branchGrid.appendChild(branchRow);
  branchGrid.appendChild(targetBranchRow);
  body.appendChild(branchGrid);

  const mergeConfirm = buildHudMergeConfirmBar();
  body.appendChild(mergeConfirm.mergeConfirmBar);

  const scopeGrid = createHudElement('div', 'hud-scope-grid');
  const pathsRow = createHudElement('div', 'hud-form-row');
  const pathsHeader = createHudElement('div', 'hud-label-row');
  const pathsLabel = createHudElement('span', 'hud-label', 'Include Paths');
  pathsLabel.title = 'Include Paths (comma-separated, optional; prefix with ! to exclude)';
  const onlyIncludePathsLabel = createHudElement('label', 'hud-inline-check');
  const onlyIncludePathsCheck = createHudElement('input');
  onlyIncludePathsCheck.type = 'checkbox';
  onlyIncludePathsCheck.checked = config.onlyIncludePaths !== false;
  onlyIncludePathsLabel.title = onlyIncludePathsCheck.checked
    ? 'Exclusive folder filter: mix only files inside Include Paths (intersects Only Last Commits)'
    : 'Additive folders: add positive Include Paths on top of repo / Only Last Commits';
  onlyIncludePathsLabel.appendChild(onlyIncludePathsCheck);
  onlyIncludePathsLabel.appendChild(createHudElement('span', undefined, 'Only these folders'));
  pathsHeader.appendChild(pathsLabel);
  pathsHeader.appendChild(onlyIncludePathsLabel);
  const includePathsInput = createHudElement('input', 'hud-input');
  includePathsInput.placeholder = 'e.g. src/, packages/edge-worker/';
  includePathsInput.value = (config.includePaths || []).join(', ');
  pathsRow.appendChild(pathsHeader);
  pathsRow.appendChild(includePathsInput);

  const limits = getActivePlatformLimits();
  const maxChunkRow = createHudElement('div', 'hud-form-row');
  const maxChunkLabel = createHudElement(
    'span',
    'hud-label',
    `Max Chunk Chars (${limits.label}: ${limits.defaultChars.toLocaleString()}, Max ${limits.maxParts} Parts)`,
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

  let maxTotalCharsLabel: HTMLSpanElement | undefined;
  let maxTotalCharsInput: HTMLInputElement | undefined;
  if (limits.defaultTotalChars !== undefined) {
    const effectiveTotal =
      clampPlatformTotalChars(config.maxTotalChars ?? limits.defaultTotalChars, limits.platform) ??
      limits.defaultTotalChars;
    const maxTotalRow = createHudElement('div', 'hud-form-row');
    maxTotalCharsLabel = createHudElement('span', 'hud-label', formatAiStudioTotalBudgetLabel(effectiveTotal));
    maxTotalCharsLabel.title =
      'Cumulative AI Studio context budget across all primary RepoMix parts (~3.2 chars/token; recommended <= 2,800,000 chars / ~875k tok for 1M-window chats)';
    maxTotalCharsInput = createHudElement('input', 'hud-input');
    maxTotalCharsInput.type = 'number';
    maxTotalCharsInput.min = String(limits.minTotalChars ?? 200_000);
    maxTotalCharsInput.max = String(limits.maxTotalCharsLimit ?? 6_400_000);
    maxTotalCharsInput.step = '100000';
    maxTotalCharsInput.value = String(effectiveTotal);
    maxTotalRow.appendChild(maxTotalCharsLabel);
    maxTotalRow.appendChild(maxTotalCharsInput);
    body.appendChild(maxTotalRow);
  }

  const includeFilesRow = createHudElement('div', 'hud-form-row');
  const includeFilesHeader = createHudElement('div', 'hud-label-row');
  const includeFilesLabel = createHudElement('span', 'hud-label', 'Additional Files (comma-separated, exact paths)');
  includeFilesLabel.title = 'Additional Files (comma-separated, exact paths)';
  const initialEmptyFilesWarning =
    config.onlyIncludeFiles === true && (!config.includeFiles || config.includeFiles.length === 0);
  const onlyIncludeFilesLabel = createHudElement(
    'label',
    initialEmptyFilesWarning ? 'hud-inline-check warning' : 'hud-inline-check',
  );
  const onlyIncludeFilesCheck = createHudElement('input');
  onlyIncludeFilesCheck.type = 'checkbox';
  onlyIncludeFilesCheck.checked = config.onlyIncludeFiles === true;
  onlyIncludeFilesLabel.title = initialEmptyFilesWarning
    ? '⚠️ Additional Files is empty — "Only these files" has no effect until you enter at least one exact file path'
    : onlyIncludeFilesCheck.checked
      ? 'Mix only Additional Files (or union with Include Paths if "Only these folders" is also checked)'
      : 'Additive files: force-include Additional Files alongside the rest of the mix (bypasses .repomixignore)';
  onlyIncludeFilesLabel.appendChild(onlyIncludeFilesCheck);
  onlyIncludeFilesLabel.appendChild(createHudElement('span', undefined, 'Only these files'));

  const includeFilesChecksGroup = createHudElement('div', 'hud-inline-checks-group');
  const includeFilesRelatedDisabled = !onlyIncludeFilesCheck.checked;
  const includeFilesRelatedLabel = createHudElement(
    'label',
    includeFilesRelatedDisabled ? 'hud-inline-check disabled' : 'hud-inline-check',
  );
  const includeFilesRelatedCheck = createHudElement('input');
  includeFilesRelatedCheck.type = 'checkbox';
  includeFilesRelatedCheck.checked = config.includeFilesRelated === true;
  includeFilesRelatedCheck.disabled = includeFilesRelatedDisabled;
  includeFilesRelatedLabel.title = includeFilesRelatedDisabled
    ? 'Enable "Only these files" first to also include co-located tests & package manifests for Additional Files'
    : initialEmptyFilesWarning
      ? '⚠️ Additional Files is empty — enter at least one exact file path so related tests & manifests can be resolved'
      : includeFilesRelatedCheck.checked
        ? 'Also includes co-located tests, conventional tests & ancestor manifests related to Additional Files'
        : 'Include co-located tests, conventional tests & ancestor manifests related to Additional Files';
  includeFilesRelatedLabel.appendChild(includeFilesRelatedCheck);
  includeFilesRelatedLabel.appendChild(createHudElement('span', undefined, '+ Related files'));

  includeFilesChecksGroup.appendChild(onlyIncludeFilesLabel);
  includeFilesChecksGroup.appendChild(includeFilesRelatedLabel);
  includeFilesHeader.appendChild(includeFilesLabel);
  includeFilesHeader.appendChild(includeFilesChecksGroup);
  const includeFilesInput = createHudElement('input', 'hud-input');
  includeFilesInput.placeholder = 'e.g. README.md, shared/types.ts';
  includeFilesInput.value = (config.includeFiles || []).join(', ');
  includeFilesRow.appendChild(includeFilesHeader);
  includeFilesRow.appendChild(includeFilesInput);
  body.appendChild(includeFilesRow);

  const workerUrlRow = createHudElement('div', 'hud-form-row');
  const workerUrlLabel = createHudElement('span', 'hud-label', 'Worker URL');
  workerUrlLabel.title = 'Worker URL (Edge Worker Endpoint)';
  const workerUrlInput = createHudElement('input', 'hud-input');
  workerUrlInput.type = 'url';
  workerUrlInput.placeholder = 'https://<your-worker>.workers.dev';
  workerUrlInput.value = config.workerUrl;
  workerUrlInput.style.minWidth = '0';
  workerUrlRow.appendChild(workerUrlLabel);
  workerUrlRow.appendChild(workerUrlInput);
  body.appendChild(workerUrlRow);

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

  return {
    repoOwnerGrid,
    ownerRow,
    inputCombo,
    repoInput,
    repoHistoryBtn,
    repoHistoryMenu,
    ownerInput,
    branchInput,
    targetBranchInput,
    targetBranchClearBtn,
    targetBranchAdoptBtn,
    mergeBranchBtn,
    mergeBumpSelect,
    ...mergeConfirm,
    includePathsInput,
    onlyIncludePathsCheck,
    onlyIncludePathsLabel,
    includeFilesInput,
    onlyIncludeFilesCheck,
    onlyIncludeFilesLabel,
    includeFilesRelatedCheck,
    includeFilesRelatedLabel,
    maxChunkCharsInput,
    ...(maxTotalCharsInput ? { maxTotalCharsInput, maxTotalCharsLabel } : {}),
    workerUrlInput,
    secretInput,
    oidBadge,
  };
}

import type { HudConfig, HudState } from '../types';
import { getActivePlatformLimits } from '../services/platform';
import { formatFullRepoName } from '../services/storage';
import { findDocumentStyleNonce, resolveHudMountParent } from '../dom/spaMountGuard';
import { HUD_HOST_CSS_TEXT, HUD_STYLES, createHudElement } from './hudStylesAndDom';
import { buildHudMixTogglesAndQueueSection } from './hudDomTree';

export { buildHudMixTogglesAndQueueSection };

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
    const adoptedTarget = shadowRoot as ShadowRoot & { adoptedStyleSheets?: CSSStyleSheet[] };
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

  const body = createHudElement('div', 'hud-body');

  const updateBanner = createHudElement('div', 'hud-update-banner');
  const updateBannerText = createHudElement('span', undefined, '');
  const updateBannerBtn = createHudElement('button', 'hud-btn hud-btn-primary', '⬆ Update');
  updateBanner.appendChild(updateBannerText);
  updateBanner.appendChild(updateBannerBtn);
  body.appendChild(updateBanner);

  return {
    host, shadowRoot, trigger, triggerDot, triggerBadge, panel, header, title,
    updateCheckBtn, updateBanner, updateBannerText, updateBannerBtn, closeBtn, body, initialFullRepo,
  };
}

export function buildHudRepoAndAccountFormSection(
  body: HTMLElement,
  config: HudConfig,
  state: HudState,
  initialFullRepo: string
) {
  const repoOwnerGrid = createHudElement('div', 'hud-repo-owner-grid');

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

  const ownerRow = createHudElement('div', 'hud-form-row');
  const ownerLabel = createHudElement('span', 'hud-label', 'GitHub Owner');
  ownerLabel.title = 'GitHub Owner (active account)';
  const ownerInput = createHudElement('input', 'hud-input');
  ownerInput.value = config.owner;
  ownerRow.appendChild(ownerLabel);
  ownerRow.appendChild(ownerInput);
  repoOwnerGrid.appendChild(ownerRow);

  body.appendChild(repoOwnerGrid);

  const ownerHintEl = createHudElement('div', 'hud-account-hint');
  ownerHintEl.style.display = 'none';
  body.appendChild(ownerHintEl);

  const branchGrid = createHudElement('div', 'hud-form-grid');
  const branchRow = createHudElement('div', 'hud-form-row');
  const branchLabel = createHudElement('span', 'hud-label', 'Branch');
  const branchInput = createHudElement('input', 'hud-input');
  branchInput.value = config.branch;
  branchRow.appendChild(branchLabel);
  branchRow.appendChild(branchInput);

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

  const includeFilesRow = createHudElement('div', 'hud-form-row');
  const includeFilesLabel = createHudElement('span', 'hud-label', 'Additional Files (comma-separated, exact paths)');
  const includeFilesInput = createHudElement('input', 'hud-input');
  includeFilesInput.placeholder = 'e.g. README.md, shared/types.ts';
  includeFilesInput.value = (config.includeFiles || []).join(', ');
  includeFilesRow.appendChild(includeFilesLabel);
  includeFilesRow.appendChild(includeFilesInput);
  body.appendChild(includeFilesRow);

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
    inputCombo, repoInput, repoHistoryBtn, repoHistoryMenu, ownerInput, ownerHintEl,
    branchInput, targetBranchInput, includePathsInput, includeFilesInput, maxChunkCharsInput,
    accountBtn1, accountBtn2, workerUrlInput, secretInput, oidBadge,
  };
}

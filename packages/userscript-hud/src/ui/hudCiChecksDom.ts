/**
 * Isolated CSS and Trusted-Types-safe DOM builder for the HUD CI Checks panel.
 * Keeps ZERO runtime imports from `hudStylesAndDom.ts` to avoid circular initialization
 * with `HUD_STYLES`.
 */

import type { CiCheckSelection, CiPrettierMode, HudConfig, HudState, WorkflowRunSummary } from '../types';
import type { CiCheckMonitorPhase } from '../services/ciChecksMonitor';
import { isSafeGithubRunUrl } from '../services/deployMonitor';
import { buildHistoryScopeKey, syncExternalCommitInHistory } from '../services/applyHistoryStore';
import { setSourceHeadOid, setTargetHeadOid } from '../services/patchOidStore';
import { formatFullRepoName, saveHudConfig } from '../services/storage';
import { syncHistoryButtons } from './hudHistoryAction';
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

export const HUD_CI_CHECKS_STYLES = `
  .hud-ci-checks-slot { display: block; }
  .hud-ci-title-cluster { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
  .hud-ci-toggle-btn {
    background: transparent; border: none; color: #94a3b8; font-size: 11px; line-height: 1;
    cursor: pointer; padding: 2px 4px; border-radius: 4px;
  }
  .hud-ci-toggle-btn:hover { color: #ffffff; background: rgba(255, 255, 255, 0.1); }
  .hud-ci-checks-body { display: flex; flex-direction: column; gap: 4px; }
  .hud-ci-checks-body.collapsed { display: none; }
  .hud-ci-secondary-actions {
    display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap;
  }
  .hud-ci-secondary-right { display: inline-flex; align-items: center; gap: 4px; flex: 0 0 auto; }
  .hud-ci-checks-toggles { display: flex; align-items: center; gap: 6px 8px; flex-wrap: wrap; }
  .hud-ci-more-btn {
    padding: 1px 6px; font-size: 10px; line-height: 1.3; min-height: 18px; border-radius: 5px;
    white-space: nowrap;
  }
  .hud-ci-more-row {
    display: flex; align-items: center; gap: 8px; flex-wrap: wrap; padding-left: 2px;
  }
  .hud-ci-more-row.collapsed { display: none; }
  .hud-ci-prettier-select {
    padding: 2px 5px; font-size: 10px; font-weight: 600; border-radius: 5px;
    background: #1e293b; color: #cbd5e1; border: 1px solid #334155; cursor: pointer; outline: none;
  }
  .hud-ci-repair-btn {
    padding: 4px 8px; font-size: 10.5px; align-self: flex-start;
  }
  .hud-deploy-monitor.warn { border-color: #d97706; background: #362009; }
  .hud-deploy-monitor.warn .hud-deploy-title { color: #fcd34d; }
  .hud-ci-workflow-highlight {
    background: rgba(217, 119, 6, 0.24); color: #fcd34d; border-color: #f59e0b;
    box-shadow: 0 0 10px rgba(245, 158, 11, 0.35);
  }
  .hud-ci-workflow-highlight:hover {
    background: rgba(217, 119, 6, 0.42); color: #fef3c7; border-color: #fbbf24;
  }
`;

export const DEFAULT_CI_MSG = 'Select checks (check / test / build / audit / prettier) and click ▶️ Run.';

export function setCiStatusTooltip(ciPill: HTMLSpanElement, summary: string): void {
  ciPill.title = summary ? `CI status — ${summary}` : 'CI status';
}

export function setCiMessage(refs: { msgEl: HTMLDivElement }, text: string): void {
  const nextText = text || DEFAULT_CI_MSG;
  const isIdle = !text || nextText === DEFAULT_CI_MSG;
  refs.msgEl.textContent = nextText;
  refs.msgEl.className = isIdle ? 'hud-deploy-msg is-idle' : 'hud-deploy-msg';
  refs.msgEl.style.display = isIdle ? 'none' : 'block';
}

const WORKFLOW_BTN_BASE_CLASS = 'hud-btn hud-btn-secondary hud-deploy-mini-btn';

export function buildHudCiChecksDom(slot: HTMLDivElement, config: HudConfig) {
  const card = createEl('div', 'hud-deploy-monitor idle');
  const topRow = createEl('div', 'hud-deploy-header');
  const titleCluster = createEl('div', 'hud-ci-title-cluster');
  const titleEl = createEl('span', 'hud-deploy-title', '🧪 CI');
  titleEl.title = 'GitHub Actions Quality Checks: dispatch or inspect CI workflows for the active branch';
  const controls = createEl('div', 'hud-deploy-controls');
  const ciPill = createEl('span', 'hud-deploy-pill idle', 'CI: idle');
  setCiStatusTooltip(ciPill, DEFAULT_CI_MSG);

  const makeActionBtn = (className: string, label: string, title: string, ariaLabel?: string) => {
    const btn = createEl('button', className, label);
    btn.type = 'button';
    btn.title = title;
    if (ariaLabel) btn.setAttribute('aria-label', ariaLabel);
    return btn;
  };

  const toggleBtn = makeActionBtn(
    'hud-ci-toggle-btn',
    '▸',
    'Expand or collapse CI checks options',
    'Toggle CI checks details',
  );
  const runBtn = makeActionBtn(
    'hud-btn hud-btn-primary hud-deploy-mini-btn',
    '▶️ Run',
    'Trigger selected GitHub Actions checks (workflow_dispatch)',
    'Run selected GitHub Actions checks',
  );
  const checkBtn = makeActionBtn(
    WORKFLOW_BTN_BASE_CLASS,
    '↻',
    'Refresh latest GitHub Actions check status',
    'Refresh GitHub Actions status',
  );
  const openRunBtn = makeActionBtn(WORKFLOW_BTN_BASE_CLASS, 'Logs ↗', 'Open GitHub Actions workflow run in browser');
  openRunBtn.style.display = 'none';
  const templateBtn = makeActionBtn(
    WORKFLOW_BTN_BASE_CLASS,
    '📋 +Workflow',
    'Queue .github/workflows/bridge-checks.yml patch for this repository',
    'Add bridge-checks workflow template to patch queue',
  );

  const infoBtn = makeActionBtn('hud-info-sign', 'i', DEFAULT_CI_MSG, DEFAULT_CI_MSG);

  titleCluster.append(toggleBtn, titleEl, infoBtn);
  controls.append(ciPill, runBtn, checkBtn);
  topRow.append(titleCluster, controls);

  const togglesRow = createEl('div', 'hud-ci-checks-toggles');
  const makeCheckboxToggle = (labelText: string, tooltip: string, initial: boolean) => {
    const label = createEl('label', 'hud-inline-check');
    label.title = tooltip;
    const input = createEl('input');
    input.type = 'checkbox';
    input.checked = initial;
    input.setAttribute('aria-label', labelText);
    label.append(input, createEl('span', undefined, labelText));
    return { label, input };
  };

  const { label: checkLabel, input: runCheckInput } = makeCheckboxToggle(
    'check',
    'Run static checks / typecheck / lint (Node, Python, Go, Rust)',
    config.ciRunCheck !== false,
  );
  const { label: testLabel, input: runTestInput } = makeCheckboxToggle(
    'test',
    'Run unit / regression tests (Node, Python, Go, Rust)',
    config.ciRunTest !== false,
  );
  const { label: buildLabel, input: runBuildInput } = makeCheckboxToggle(
    'build',
    'Run optional build / compile check (Node, Python, Go, Rust)',
    config.ciRunBuild === true,
  );
  const { label: auditLabel, input: runAuditInput } = makeCheckboxToggle(
    'audit',
    'Run optional secret scan and dependency audit',
    config.ciRunAudit === true,
  );
  const { label: pluginsLabel, input: prettierPluginsInput } = makeCheckboxToggle(
    '+plugins',
    'Enable optional Prettier plugins (Shell/PHP/XML/Java) when matching files exist',
    config.ciPrettierPlugins === true,
  );
  const { label: autoLabel, input: autoTriggerInput } = makeCheckboxToggle(
    'Auto on Apply',
    'Automatically trigger selected checks after Apply / Apply All commits',
    config.ciAutoTriggerOnCommit === true,
  );

  const prettierSelect = createEl('select', 'hud-ci-prettier-select');
  prettierSelect.title = 'Prettier mode: Off, Check (--check), or Write & Auto-Commit (--write)';
  prettierSelect.setAttribute('aria-label', 'Prettier check mode');
  const prettierOptions: Array<{ value: CiPrettierMode; label: string }> = [
    { value: 'off', label: 'Prettier: Off' },
    { value: 'check', label: 'Prettier: Check' },
    { value: 'write', label: 'Prettier: Write' },
  ];
  for (const opt of prettierOptions) {
    const optEl = createEl('option', undefined, opt.label);
    optEl.value = opt.value;
    prettierSelect.appendChild(optEl);
  }
  prettierSelect.value =
    config.ciPrettierMode === 'check' || config.ciPrettierMode === 'write' ? config.ciPrettierMode : 'off';

  const moreBtn = makeActionBtn(
    'hud-btn hud-btn-secondary hud-ci-more-btn',
    'More ▸',
    'Show or hide optional build & audit checks',
    'Toggle optional build and audit checks',
  );
  moreBtn.setAttribute('aria-expanded', 'false');

  togglesRow.append(checkLabel, testLabel, prettierSelect, pluginsLabel, moreBtn);

  const moreRow = createEl('div', 'hud-ci-more-row collapsed');
  moreRow.style.display = 'none';
  moreRow.append(buildLabel, auditLabel);

  let moreOpen = false;
  const syncControlVisibility = () => {
    const prettierActive = prettierSelect.value === 'check' || prettierSelect.value === 'write';
    pluginsLabel.style.display = prettierActive ? 'inline-flex' : 'none';
    const activeMoreCount = (runBuildInput.checked ? 1 : 0) + (runAuditInput.checked ? 1 : 0);
    const arrow = moreOpen ? '▾' : '▸';
    moreBtn.textContent = activeMoreCount > 0 ? `More (${activeMoreCount}) ${arrow}` : `More ${arrow}`;
    moreBtn.setAttribute('aria-expanded', String(moreOpen));
    moreRow.className = moreOpen ? 'hud-ci-more-row' : 'hud-ci-more-row collapsed';
    moreRow.style.display = moreOpen ? 'flex' : 'none';
  };
  moreBtn.onclick = () => {
    moreOpen = !moreOpen;
    syncControlVisibility();
  };
  syncControlVisibility();

  const secondaryRow = createEl('div', 'hud-ci-secondary-actions');
  const secondaryRight = createEl('div', 'hud-ci-secondary-right');
  secondaryRight.append(openRunBtn, templateBtn);
  secondaryRow.append(autoLabel, secondaryRight);

  const msgEl = createEl('div', 'hud-deploy-msg is-idle', DEFAULT_CI_MSG);
  msgEl.style.display = 'none';
  const repairBtn = makeActionBtn(
    'hud-btn hud-btn-primary hud-ci-repair-btn',
    '🔧 Send CI Failure to Chat',
    'Insert #solve CI failure repair prompt into chat composer (manual send)',
  );
  repairBtn.style.display = 'none';

  const bodyEl = createEl('div', 'hud-ci-checks-body collapsed');
  bodyEl.append(togglesRow, moreRow, secondaryRow, msgEl, repairBtn);
  card.append(topRow, bodyEl);
  slot.textContent = '';
  slot.appendChild(card);

  return {
    card,
    titleEl,
    infoBtn,
    ciPill,
    toggleBtn,
    runBtn,
    checkBtn,
    openRunBtn,
    templateBtn,
    moreBtn,
    moreRow,
    pluginsLabel,
    syncControlVisibility,
    runCheckInput,
    runTestInput,
    runBuildInput,
    runAuditInput,
    prettierPluginsInput,
    autoTriggerInput,
    prettierSelect,
    msgEl,
    repairBtn,
    bodyEl,
  };
}

export type HudCiChecksDomRefs = ReturnType<typeof buildHudCiChecksDom>;

export function bindCiCheckConfigInputs(refs: HudCiChecksDomRefs, config: HudConfig): void {
  refs.runCheckInput.onchange = () => {
    config.ciRunCheck = saveHudConfig({ ciRunCheck: refs.runCheckInput.checked }).ciRunCheck;
  };
  refs.runTestInput.onchange = () => {
    config.ciRunTest = saveHudConfig({ ciRunTest: refs.runTestInput.checked }).ciRunTest;
  };
  refs.runBuildInput.onchange = () => {
    config.ciRunBuild = saveHudConfig({ ciRunBuild: refs.runBuildInput.checked }).ciRunBuild;
    refs.syncControlVisibility();
  };
  refs.runAuditInput.onchange = () => {
    config.ciRunAudit = saveHudConfig({ ciRunAudit: refs.runAuditInput.checked }).ciRunAudit;
    refs.syncControlVisibility();
  };
  refs.prettierSelect.onchange = () => {
    const val =
      refs.prettierSelect.value === 'check' || refs.prettierSelect.value === 'write'
        ? refs.prettierSelect.value
        : 'off';
    config.ciPrettierMode = saveHudConfig({ ciPrettierMode: val }).ciPrettierMode;
    refs.syncControlVisibility();
  };
  refs.prettierPluginsInput.onchange = () => {
    config.ciPrettierPlugins = saveHudConfig({
      ciPrettierPlugins: refs.prettierPluginsInput.checked,
    }).ciPrettierPlugins;
  };
  refs.autoTriggerInput.onchange = () => {
    config.ciAutoTriggerOnCommit = saveHudConfig({
      ciAutoTriggerOnCommit: refs.autoTriggerInput.checked,
    }).ciAutoTriggerOnCommit;
  };
}

export function resolveCiBranchPair(
  dom: HudDomElements,
  config: HudConfig,
): { baseBranch: string; targetBranch: string } {
  return {
    baseBranch: ((dom.branchInput?.value ?? config.branch) || 'main').trim().replace(/^refs\/heads\//, '') || 'main',
    targetBranch: ((dom.targetBranchInput?.value ?? config.targetBranch) || '').trim().replace(/^refs\/heads\//, ''),
  };
}

export function resolveCiActiveBranch(dom: HudDomElements, config: HudConfig): string {
  const { baseBranch, targetBranch } = resolveCiBranchPair(dom, config);
  return targetBranch || baseBranch;
}

export function resolveCiKnownBranchOid(
  dom: HudDomElements,
  config: HudConfig,
  state: HudState,
  branch: string,
): string {
  const { baseBranch, targetBranch } = resolveCiBranchPair(dom, config);
  if (targetBranch && branch === targetBranch && targetBranch !== baseBranch) {
    return state.targetHeadBranch === targetBranch ? state.targetHeadOid : '';
  }
  return branch === baseBranch ? state.headOid || '' : '';
}

export function resolveCiActiveRepo(dom: HudDomElements, config: HudConfig): string {
  return formatFullRepoName(dom.repoInput?.value || config.repo, dom.ownerInput?.value || config.owner);
}

export function setCiWorkflowHighlight(templateBtn: HTMLButtonElement, highlighted: boolean): void {
  templateBtn.className = highlighted
    ? `${WORKFLOW_BTN_BASE_CLASS} hud-ci-workflow-highlight`
    : WORKFLOW_BTN_BASE_CLASS;
}

export function setCiRunLinkButton(openRunBtn: HTMLButtonElement, run: WorkflowRunSummary | null): string {
  const safeUrl = run?.htmlUrl && isSafeGithubRunUrl(run.htmlUrl) ? run.htmlUrl : '';
  openRunBtn.style.display = safeUrl ? 'inline-flex' : 'none';
  return safeUrl;
}

export function applyCiCardPhaseStyle(
  card: HTMLDivElement,
  titleEl: HTMLSpanElement,
  phase: CiCheckMonitorPhase,
  polling: boolean,
  pollCount: number,
  maxPolls: number,
): void {
  const mapped =
    phase === 'running'
      ? 'watching'
      : phase === 'passed'
        ? 'ready'
        : phase === 'failed'
          ? 'failed'
          : phase === 'warn'
            ? 'warn'
            : 'idle';
  card.className = `hud-deploy-monitor ${mapped}`;
  titleEl.textContent = polling ? `🧪 CI (${pollCount}/${maxPolls})` : '🧪 CI';
}

export function applyCiExpandedState(bodyEl: HTMLDivElement, toggleBtn: HTMLButtonElement, expanded: boolean): void {
  bodyEl.className = expanded ? 'hud-ci-checks-body' : 'hud-ci-checks-body collapsed';
  toggleBtn.textContent = expanded ? '▾' : '▸';
  toggleBtn.setAttribute('aria-expanded', String(expanded));
}

export function buildCiDispatchChecks(config: HudConfig): CiCheckSelection {
  return {
    runCheck: config.ciRunCheck !== false,
    runTest: config.ciRunTest !== false,
    prettierMode: config.ciPrettierMode ?? 'off',
    runBuild: config.ciRunBuild === true,
    runAudit: config.ciRunAudit === true,
    prettierPlugins: config.ciPrettierPlugins === true,
  };
}

export function syncCiBranchOidIfMoved(
  dom: HudDomElements,
  config: HudConfig,
  state: HudState,
  updateState: (partial: Partial<HudState>) => void,
  branch: string,
  newOid: string,
  previousOid?: string,
  commitMessage?: string,
): void {
  const { baseBranch, targetBranch } = resolveCiBranchPair(dom, config);
  if (targetBranch && branch === targetBranch && targetBranch !== baseBranch) {
    setTargetHeadOid(config, state, targetBranch, newOid);
  } else if (branch === baseBranch) {
    setSourceHeadOid(config, state, newOid);
    if (dom.oidBadge) dom.oidBadge.textContent = newOid;
  }
  const effectiveMessage =
    commitMessage ?? (config.ciPrettierMode === 'write' ? 'style: prettier auto-format (CI)' : undefined);
  if (effectiveMessage) {
    const scopeKey = buildHistoryScopeKey(resolveCiActiveRepo(dom, config), branch);
    syncExternalCommitInHistory(scopeKey, {
      previousOid,
      newOid,
      commitMessage: effectiveMessage,
    });
  }
  syncHistoryButtons(dom, config, state);
  updateState({});
}

export function resetCiIdleUi(refs: HudCiChecksDomRefs, maxPolls: number, reason?: string): void {
  refs.openRunBtn.style.display = 'none';
  refs.repairBtn.style.display = 'none';
  setCiWorkflowHighlight(refs.templateBtn, false);
  refs.runBtn.disabled = false;
  refs.checkBtn.disabled = false;
  refs.ciPill.className = 'hud-deploy-pill idle';
  refs.ciPill.textContent = 'CI: idle';
  const nextMsg = reason || DEFAULT_CI_MSG;
  setCiMessage(refs, nextMsg);
  setCiStatusTooltip(refs.ciPill, nextMsg);
  applyCiCardPhaseStyle(refs.card, refs.titleEl, 'idle', false, 0, maxPolls);
}

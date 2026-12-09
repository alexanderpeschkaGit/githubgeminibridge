/**
 * Shadow-DOM UI controller for Configurable Post-Update GitHub Actions Quality Checks.
 * Works across ALL repositories connected to the bridge:
 * - Selectable check toggles (`check`, `test`, `Prettier: Off | Check | Write`, `Auto on Apply`)
 * - 1-click workflow template injection (`📋 +Workflow`) into the HUD patch queue
 * - Live workflow polling with monotonic `cycleToken` race guard
 * - Automatic branch HEAD-OID sync (`headOid` / `targetHeadOid`) when `prettier --write`
 *   pushes an auto-format commit
 * - 1-click `#solve` CI failure repair prompt injection (`autoSubmit = false`)
 *
 * Built strictly with safe DOM APIs (zero innerHTML) for Trusted-Types compliance.
 */

import type { CiPrettierMode, GeminiPatchPayload, HudConfig, HudState, WorkflowRunSummary } from '../types';
import { injectPromptText } from '../dom/injector';
import { isSafeGithubRunUrl } from '../services/deployMonitor';
import { setSourceHeadOid, setTargetHeadOid } from '../services/patchOidStore';
import { formatFullRepoName, saveHudConfig } from '../services/storage';
import { requestCiChecks } from '../services/workerClient';
import {
  CI_CHECKS_INITIAL_DELAY_MS,
  CI_CHECKS_MAX_POLLS,
  CI_CHECKS_POLL_INTERVAL_MS,
  CI_FAILURE_PROMPT_HEADER_PREFIX,
  buildBridgeChecksWorkflowPatchPayload,
  buildCiFailureRepairPrompt,
  evaluateCiCheckRun,
  type CiCheckMonitorPhase,
} from '../services/ciChecksMonitor';
import { createHudElement, type HudDomElements } from './hudStylesAndDom';

export interface HudCiChecksDeps {
  dom: HudDomElements;
  config: HudConfig;
  state: HudState;
  updateState: (partial: Partial<HudState>) => void;
  onQueueWorkflowPatch?: (payload: GeminiPatchPayload) => void;
  /** Optional overrides for deterministic Node regression tests. */
  fetchCiChecks?: typeof requestCiChecks;
  injectPrompt?: typeof injectPromptText;
  pollIntervalMs?: number;
  initialDelayMs?: number;
  maxPolls?: number;
}

export interface HudCiChecksController {
  dispatchChecksNow: () => Promise<void>;
  checkStatusNow: () => Promise<void>;
  notifyCommitLanded: (info: { branch: string; newHeadOid?: string }) => void;
  stopPolling: (reason?: string) => void;
  isPolling: () => boolean;
}

export function initHudCiChecks(deps: HudCiChecksDeps): HudCiChecksController {
  const { dom, config, state, updateState } = deps;
  const fetchCi = deps.fetchCiChecks ?? requestCiChecks;
  const injectFn = deps.injectPrompt ?? injectPromptText;
  const pollIntervalMs = deps.pollIntervalMs ?? CI_CHECKS_POLL_INTERVAL_MS;
  const initialDelayMs = deps.initialDelayMs ?? CI_CHECKS_INITIAL_DELAY_MS;
  const maxPolls = deps.maxPolls ?? CI_CHECKS_MAX_POLLS;

  const slot = dom.ciChecksSlot;
  if (!slot) {
    return {
      dispatchChecksNow: async () => {},
      checkStatusNow: async () => {},
      notifyCommitLanded: () => {},
      stopPolling: () => {},
      isPolling: () => false,
    };
  }

  const card = createHudElement('div', 'hud-deploy-monitor idle');
  const topRow = createHudElement('div', 'hud-deploy-header');
  const titleEl = createHudElement('span', 'hud-deploy-title', '🧪 GitHub Actions Checks');
  const controls = createHudElement('div', 'hud-deploy-controls');
  const ciPill = createHudElement('span', 'hud-deploy-pill idle', 'CI: idle');

  const makeActionBtn = (className: string, label: string, title: string, ariaLabel?: string) => {
    const btn = createHudElement('button', className, label);
    btn.type = 'button';
    btn.title = title;
    if (ariaLabel) btn.setAttribute('aria-label', ariaLabel);
    return btn;
  };

  const runBtn = makeActionBtn('hud-btn hud-btn-primary hud-deploy-mini-btn', '▶️ Run', 'Trigger selected GitHub Actions checks (workflow_dispatch)', 'Run selected GitHub Actions checks');
  const checkBtn = makeActionBtn('hud-btn hud-btn-secondary hud-deploy-mini-btn', '↻', 'Refresh latest GitHub Actions check status', 'Refresh GitHub Actions status');
  const openRunBtn = makeActionBtn('hud-btn hud-btn-secondary hud-deploy-mini-btn', 'Logs ↗', 'Open GitHub Actions workflow run in browser');
  openRunBtn.style.display = 'none';
  const templateBtn = makeActionBtn('hud-btn hud-btn-secondary hud-deploy-mini-btn', '📋 +Workflow', 'Queue .github/workflows/bridge-checks.yml patch for this repository', 'Add bridge-checks workflow template to patch queue');

  controls.append(ciPill, runBtn, checkBtn, openRunBtn, templateBtn);
  topRow.append(titleEl, controls);

  const togglesRow = createHudElement('div', 'hud-ci-checks-toggles');
  const makeCheckboxToggle = (labelText: string, tooltip: string, initial: boolean) => {
    const label = createHudElement('label', 'hud-inline-check');
    label.title = tooltip;
    const input = createHudElement('input');
    input.type = 'checkbox';
    input.checked = initial;
    label.append(input, createHudElement('span', undefined, labelText));
    return { label, input };
  };

  const { label: checkLabel, input: runCheckInput } = makeCheckboxToggle('check', 'Run npm run check / typecheck / lint', config.ciRunCheck !== false);
  const { label: testLabel, input: runTestInput } = makeCheckboxToggle('test', 'Run npm test', config.ciRunTest !== false);
  const { label: autoLabel, input: autoTriggerInput } = makeCheckboxToggle('Auto on Apply', 'Automatically trigger selected checks after Apply / Apply All commits', config.ciAutoTriggerOnCommit === true);

  const prettierSelect = createHudElement('select', 'hud-ci-prettier-select');
  prettierSelect.title = 'Prettier mode: Off, Check (--check), or Write & Auto-Commit (--write)';
  prettierSelect.setAttribute('aria-label', 'Prettier check mode');
  const prettierOptions: Array<{ value: CiPrettierMode; label: string }> = [
    { value: 'off', label: 'Prettier: Off' },
    { value: 'check', label: 'Prettier: Check' },
    { value: 'write', label: 'Prettier: Write' },
  ];
  for (const opt of prettierOptions) {
    const optEl = createHudElement('option', undefined, opt.label);
    optEl.value = opt.value;
    prettierSelect.appendChild(optEl);
  }
  prettierSelect.value = config.ciPrettierMode === 'check' || config.ciPrettierMode === 'write' ? config.ciPrettierMode : 'off';

  togglesRow.append(checkLabel, testLabel, prettierSelect, autoLabel);

  const msgEl = createHudElement('div', 'hud-deploy-msg', 'Select checks (check / test / prettier) and click ▶️ Run.');
  const repairBtn = makeActionBtn('hud-btn hud-btn-primary hud-ci-repair-btn', '🔧 Send CI Failure to Chat', 'Insert #solve CI failure repair prompt into chat composer (manual send)');
  repairBtn.style.display = 'none';

  card.append(topRow, togglesRow, msgEl, repairBtn);
  slot.textContent = '';
  slot.appendChild(card);

  let polling = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let pollCount = 0;
  let inFlight = false;
  let cycleToken = 0;
  let activeRunUrl = '';
  let baselineBranchHeadOid = '';
  let trackedBranch = '';
  let lastFailedStepName = '';
  let lastFailureLogExcerpt = '';
  let lastFailedHeadSha = '';

  const clearTimer = () => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  const resolveBranchPair = (): { baseBranch: string; targetBranch: string } => ({
    baseBranch: ((dom.branchInput?.value ?? config.branch) || 'main').trim().replace(/^refs\/heads\//, '') || 'main',
    targetBranch: ((dom.targetBranchInput?.value ?? config.targetBranch) || '').trim().replace(/^refs\/heads\//, ''),
  });

  const resolveActiveBranch = (): string => {
    const { baseBranch, targetBranch } = resolveBranchPair();
    return targetBranch || baseBranch;
  };

  const resolveKnownBranchOid = (branch: string): string => {
    const { baseBranch, targetBranch } = resolveBranchPair();
    if (targetBranch && branch === targetBranch && targetBranch !== baseBranch) {
      return state.targetHeadBranch === targetBranch ? state.targetHeadOid : '';
    }
    return branch === baseBranch ? state.headOid || '' : '';
  };

  const resolveActiveRepo = (): string =>
    formatFullRepoName(dom.repoInput?.value || config.repo, dom.ownerInput?.value || config.owner);

  const applyPhaseStyle = (phase: CiCheckMonitorPhase) => {
    const mapped = phase === 'running' ? 'watching' : phase === 'passed' ? 'ready' : phase === 'failed' ? 'failed' : 'idle';
    card.className = `hud-deploy-monitor ${mapped}`;
    titleEl.textContent = polling ? `🧪 GitHub Actions (${pollCount}/${maxPolls})` : '🧪 GitHub Actions Checks';
  };

  const setRunLink = (run: WorkflowRunSummary | null) => {
    const safeUrl = run?.htmlUrl && isSafeGithubRunUrl(run.htmlUrl) ? run.htmlUrl : '';
    activeRunUrl = safeUrl;
    openRunBtn.style.display = safeUrl ? 'inline-flex' : 'none';
  };

  openRunBtn.onclick = () => {
    if (!activeRunUrl || !isSafeGithubRunUrl(activeRunUrl)) return;
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(activeRunUrl, '_blank', 'noopener,noreferrer');
    }
  };

  runCheckInput.onchange = () => { config.ciRunCheck = saveHudConfig({ ciRunCheck: runCheckInput.checked }).ciRunCheck; };
  runTestInput.onchange = () => { config.ciRunTest = saveHudConfig({ ciRunTest: runTestInput.checked }).ciRunTest; };
  prettierSelect.onchange = () => {
    const val = prettierSelect.value === 'check' || prettierSelect.value === 'write' ? prettierSelect.value : 'off';
    config.ciPrettierMode = saveHudConfig({ ciPrettierMode: val }).ciPrettierMode;
  };
  autoTriggerInput.onchange = () => {
    config.ciAutoTriggerOnCommit = saveHudConfig({ ciAutoTriggerOnCommit: autoTriggerInput.checked }).ciAutoTriggerOnCommit;
  };

  const syncBranchOidIfMoved = (branch: string, newOid: string) => {
    const { baseBranch, targetBranch } = resolveBranchPair();
    if (targetBranch && branch === targetBranch && targetBranch !== baseBranch) {
      setTargetHeadOid(config, state, targetBranch, newOid);
    } else if (branch === baseBranch) {
      setSourceHeadOid(config, state, newOid);
      if (dom.oidBadge) dom.oidBadge.textContent = newOid;
    }
    baselineBranchHeadOid = newOid;
  };

  const stopPolling = (reason?: string) => {
    clearTimer();
    cycleToken += 1;
    polling = false;
    inFlight = false;
    baselineBranchHeadOid = '';
    trackedBranch = '';
    runBtn.disabled = false;
    checkBtn.disabled = false;
    if (reason) msgEl.textContent = reason;
    applyPhaseStyle('idle');
  };

  dom.targetBranchInput?.addEventListener?.('input', () => stopPolling());
  dom.targetBranchInput?.addEventListener?.('change', () => stopPolling());
  dom.targetBranchClearBtn?.addEventListener?.('click', () => stopPolling());

  const scheduleNextPoll = (delayMs: number) => {
    clearTimer();
    if (!polling) return;
    pollTimer = setTimeout(() => {
      if (!polling) return;
      pollCount += 1;
      applyPhaseStyle('running');
      void runStatusCycle(true);
    }, delayMs);
  };

  const runStatusCycle = async (fromPoll: boolean): Promise<void> => {
    if (inFlight || !config.workerSecret) return;
    const token = cycleToken;
    inFlight = true;
    checkBtn.disabled = true;

    try {
      const branch = resolveActiveBranch();
      if (trackedBranch && trackedBranch !== branch) baselineBranchHeadOid = '';
      trackedBranch = branch;

      const res = await fetchCi(config, {
        action: 'status',
        repo: resolveActiveRepo(),
        branch,
        includeFailureLogs: true,
        ...(polling && baselineBranchHeadOid ? { headSha: baselineBranchHeadOid } : {}),
      });
      if (token !== cycleToken) return;

      const run = res.status === 'OK' ? (res.run ?? null) : null;
      setRunLink(run);
      const comparisonBaseOid = baselineBranchHeadOid || resolveKnownBranchOid(branch);

      const evalResult = evaluateCiCheckRun({
        run,
        actionsAccess: res.actionsAccess,
        errorMessage: res.errorMessage,
        branch,
        baselineBranchHeadOid: comparisonBaseOid,
        latestBranchHeadOid: res.latestBranchHeadOid,
        failedStepName: res.failedStepName,
        failureLogExcerpt: res.failureLogExcerpt,
        polling,
        prettierMode: config.ciPrettierMode,
      });

      if (evalResult.headMoved && evalResult.newBranchHeadOid) {
        syncBranchOidIfMoved(branch, evalResult.newBranchHeadOid);
      } else if (!baselineBranchHeadOid && res.latestBranchHeadOid) {
        baselineBranchHeadOid = res.latestBranchHeadOid;
      }

      ciPill.className = `hud-deploy-pill ${evalResult.badgeTone}`;
      ciPill.textContent = evalResult.badgeText;
      msgEl.textContent = evalResult.summaryMessage;

      if (evalResult.canInjectRepair) {
        lastFailedStepName = res.failedStepName || run?.failedStepName || 'Quality Checks';
        lastFailureLogExcerpt = res.failureLogExcerpt || '';
        lastFailedHeadSha = run?.headSha || res.latestBranchHeadOid || '';
        repairBtn.textContent = '🔧 Send CI Failure to Chat';
        repairBtn.style.display = 'inline-flex';
      } else {
        repairBtn.style.display = 'none';
      }

      if (polling) {
        if (evalResult.shouldStopPolling) {
          clearTimer();
          polling = false;
          applyPhaseStyle(evalResult.phase);
        } else if (fromPoll && pollCount >= maxPolls) {
          clearTimer();
          polling = false;
          applyPhaseStyle('idle');
          msgEl.textContent = `⏱️ CI check polling timed out after ${maxPolls} polls — click ↻ to refresh.`;
        } else {
          applyPhaseStyle('running');
          scheduleNextPoll(pollIntervalMs);
        }
      } else {
        applyPhaseStyle(evalResult.phase);
      }
    } catch (err: any) {
      if (token !== cycleToken) return;
      msgEl.textContent = `⚠️ CI check error: ${err?.message || String(err)}`;
      if (polling && pollCount < maxPolls) {
        scheduleNextPoll(pollIntervalMs);
      } else {
        polling = false;
        applyPhaseStyle('idle');
      }
    } finally {
      if (token === cycleToken) {
        inFlight = false;
        checkBtn.disabled = false;
        runBtn.disabled = false;
      }
    }
  };

  const dispatchChecksNow = async (): Promise<void> => {
    if (!config.workerSecret) {
      msgEl.textContent = '⚠️ Set your Worker Secret before triggering GitHub Actions checks.';
      return;
    }
    clearTimer();
    cycleToken += 1;
    const token = cycleToken;
    inFlight = true;
    runBtn.disabled = true;
    checkBtn.disabled = true;
    repairBtn.style.display = 'none';

    const branch = resolveActiveBranch();
    ciPill.className = 'hud-deploy-pill info';
    ciPill.textContent = 'CI: dispatching';
    msgEl.textContent = `⏳ Triggering GitHub Actions checks on ${branch}…`;

    try {
      const res = await fetchCi(config, {
        action: 'dispatch',
        repo: resolveActiveRepo(),
        branch,
        checks: {
          runCheck: config.ciRunCheck !== false,
          runTest: config.ciRunTest !== false,
          prettierMode: config.ciPrettierMode ?? 'off',
        },
      });
      if (token !== cycleToken) return;

      if (res.status !== 'DISPATCHED') {
        ciPill.className = 'hud-deploy-pill warn';
        ciPill.textContent = 'CI: error';
        msgEl.textContent = `❌ ${res.errorMessage || 'Could not dispatch GitHub Actions checks.'}`;
        applyPhaseStyle('idle');
        return;
      }

      trackedBranch = branch;
      baselineBranchHeadOid = res.latestBranchHeadOid || resolveKnownBranchOid(branch);
      polling = true;
      pollCount = 0;
      ciPill.className = 'hud-deploy-pill info';
      ciPill.textContent = 'CI: queued';
      msgEl.textContent = `🚀 Dispatched checks on ${branch} — watching GitHub Actions…`;
      applyPhaseStyle('running');
      scheduleNextPoll(initialDelayMs);
    } catch (err: any) {
      if (token !== cycleToken) return;
      ciPill.className = 'hud-deploy-pill error';
      ciPill.textContent = 'CI: error';
      msgEl.textContent = `❌ Dispatch error: ${err?.message || String(err)}`;
      applyPhaseStyle('idle');
    } finally {
      if (token === cycleToken) {
        inFlight = false;
        runBtn.disabled = false;
        checkBtn.disabled = false;
      }
    }
  };

  runBtn.onclick = () => { void dispatchChecksNow(); };
  checkBtn.onclick = () => { void runStatusCycle(false); };
  templateBtn.onclick = () => {
    deps.onQueueWorkflowPatch?.(buildBridgeChecksWorkflowPatchPayload());
    msgEl.textContent = '📋 Added .github/workflows/bridge-checks.yml to Harvested Patches — click "⚡ Apply All" to commit.';
  };
  repairBtn.onclick = () => {
    const prompt = buildCiFailureRepairPrompt({
      repo: resolveActiveRepo(),
      branch: resolveActiveBranch(),
      headSha: lastFailedHeadSha,
      failedStepName: lastFailedStepName,
      failureLogExcerpt: lastFailureLogExcerpt,
      runUrl: activeRunUrl || undefined,
    });
    if (injectFn(prompt, false, { replacePrefix: CI_FAILURE_PROMPT_HEADER_PREFIX }) === false) {
      updateState({ statusMessage: '⚠️ Could not locate chat prompt input to insert CI repair prompt.' });
      return;
    }
    repairBtn.textContent = '✅ CI Repair Prompt Inserted';
    msgEl.textContent = '🔧 Inserted #solve CI repair prompt into chat composer (review & send).';
  };

  const notifyCommitLanded = (info: { branch: string; newHeadOid?: string }) => {
    if (info.branch) trackedBranch = info.branch.replace(/^refs\/heads\//, '').trim();
    if (info.newHeadOid) baselineBranchHeadOid = info.newHeadOid;
    if (config.ciAutoTriggerOnCommit) void dispatchChecksNow();
  };

  return { dispatchChecksNow, checkStatusNow: () => runStatusCycle(false), notifyCommitLanded, stopPolling, isPolling: () => polling };
}

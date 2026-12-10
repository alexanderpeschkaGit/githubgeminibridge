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

import type { GeminiPatchPayload, HudConfig, HudState, WorkflowRunSummary } from '../types';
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
import { DEFAULT_CI_MSG, buildHudCiChecksDom } from './hudCiChecksDom';
import type { HudDomElements } from './hudStylesAndDom';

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

  const {
    card,
    titleEl,
    ciPill,
    toggleBtn,
    runBtn,
    checkBtn,
    openRunBtn,
    templateBtn,
    runCheckInput,
    runTestInput,
    autoTriggerInput,
    prettierSelect,
    msgEl,
    repairBtn,
    bodyEl,
  } = buildHudCiChecksDom(slot, config);

  let isExpanded = config.ciChecksExpanded === true;
  const applyExpandedUi = (expanded: boolean) => {
    isExpanded = expanded;
    bodyEl.className = expanded ? 'hud-ci-checks-body' : 'hud-ci-checks-body collapsed';
    toggleBtn.textContent = expanded ? '▾' : '▸';
    toggleBtn.setAttribute('aria-expanded', String(expanded));
  };
  applyExpandedUi(isExpanded);
  toggleBtn.onclick = () => {
    const next = !isExpanded;
    applyExpandedUi(next);
    config.ciChecksExpanded = saveHudConfig({
      ciChecksExpanded: next,
    }).ciChecksExpanded;
  };

  let polling = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let pollCount = 0;
  let inFlight = false;
  let cycleToken = 0;
  let activeRunUrl = '';
  let baselineBranchHeadOid = '';
  let dispatchedHeadSha = '';
  let baselineRunId: number | undefined;
  let dispatchedAt = '';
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
  const clearDispatchState = () => {
    dispatchedHeadSha = '';
    baselineRunId = undefined;
    dispatchedAt = '';
  };

  const resolveBranchPair = (): {
    baseBranch: string;
    targetBranch: string;
  } => ({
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
    const mapped =
      phase === 'running' ? 'watching' : phase === 'passed' ? 'ready' : phase === 'failed' ? 'failed' : 'idle';
    card.className = `hud-deploy-monitor ${mapped}`;
    titleEl.textContent = polling ? `🧪 CI (${pollCount}/${maxPolls})` : '🧪 CI';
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

  runCheckInput.onchange = () => {
    config.ciRunCheck = saveHudConfig({
      ciRunCheck: runCheckInput.checked,
    }).ciRunCheck;
  };
  runTestInput.onchange = () => {
    config.ciRunTest = saveHudConfig({
      ciRunTest: runTestInput.checked,
    }).ciRunTest;
  };
  prettierSelect.onchange = () => {
    const val = prettierSelect.value === 'check' || prettierSelect.value === 'write' ? prettierSelect.value : 'off';
    config.ciPrettierMode = saveHudConfig({
      ciPrettierMode: val,
    }).ciPrettierMode;
  };
  autoTriggerInput.onchange = () => {
    config.ciAutoTriggerOnCommit = saveHudConfig({
      ciAutoTriggerOnCommit: autoTriggerInput.checked,
    }).ciAutoTriggerOnCommit;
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
    updateState({});
  };

  const stopPolling = (reason?: string) => {
    clearTimer();
    cycleToken += 1;
    polling = false;
    inFlight = false;
    activeRunUrl = '';
    openRunBtn.style.display = 'none';
    repairBtn.style.display = 'none';
    lastFailedStepName = '';
    lastFailureLogExcerpt = '';
    lastFailedHeadSha = '';
    baselineBranchHeadOid = '';
    clearDispatchState();
    trackedBranch = '';
    runBtn.disabled = false;
    checkBtn.disabled = false;
    ciPill.className = 'hud-deploy-pill idle';
    ciPill.textContent = 'CI: idle';
    msgEl.textContent = reason || DEFAULT_CI_MSG;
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
    if (inFlight) return;
    if (!config.workerSecret) {
      if (!fromPoll) {
        msgEl.textContent = '⚠️ Set your Worker Secret before checking GitHub Actions status.';
        applyExpandedUi(true);
      }
      return;
    }
    const token = cycleToken;
    inFlight = true;
    checkBtn.disabled = true;

    try {
      const branch = resolveActiveBranch();
      if (trackedBranch && trackedBranch !== branch) {
        baselineBranchHeadOid = '';
        clearDispatchState();
      }
      trackedBranch = branch;

      const pollHeadSha = dispatchedHeadSha || baselineBranchHeadOid;
      const res = await fetchCi(config, {
        action: 'status',
        repo: resolveActiveRepo(),
        branch,
        includeFailureLogs: true,
        ...(polling && pollHeadSha ? { headSha: pollHeadSha } : {}),
        ...(polling && baselineRunId !== undefined ? { afterRunId: baselineRunId } : {}),
        ...(polling && dispatchedAt ? { minCreatedAt: dispatchedAt } : {}),
      });
      if (token !== cycleToken) return;

      const run = res.status === 'OK' ? (res.run ?? null) : null;
      setRunLink(run);
      const latestOid = (res.latestBranchHeadOid || '').trim();
      const currentOid = baselineBranchHeadOid || resolveKnownBranchOid(branch);
      const comparisonBaseOid = (polling && dispatchedHeadSha) || currentOid;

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

      const isFullSha = (v: string) => /^[0-9a-f]{40}$/i.test(v);
      const midRunMoved = Boolean(
        polling &&
          !evalResult.shouldStopPolling &&
          isFullSha(latestOid) &&
          isFullSha(currentOid) &&
          latestOid.toLowerCase() !== currentOid.toLowerCase(),
      );
      if (evalResult.headMoved && evalResult.newBranchHeadOid) {
        if (evalResult.newBranchHeadOid.toLowerCase() !== currentOid.toLowerCase())
          syncBranchOidIfMoved(branch, evalResult.newBranchHeadOid);
      } else if (midRunMoved) {
        syncBranchOidIfMoved(branch, latestOid);
      } else if (!baselineBranchHeadOid && latestOid) {
        baselineBranchHeadOid = latestOid;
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
        applyExpandedUi(true);
      } else {
        repairBtn.style.display = 'none';
        if (res.actionsAccess === 'unavailable' && res.errorMessage) applyExpandedUi(true);
      }

      if (polling) {
        if (evalResult.shouldStopPolling) {
          clearTimer();
          polling = false;
          clearDispatchState();
          applyPhaseStyle(evalResult.phase);
        } else if (fromPoll && pollCount >= maxPolls) {
          clearTimer();
          polling = false;
          clearDispatchState();
          applyPhaseStyle('idle');
          msgEl.textContent = `⏱️ CI check polling timed out after ${maxPolls} polls — click ↻ to refresh.`;
          applyExpandedUi(true);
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
      applyExpandedUi(true);
      if (polling && pollCount < maxPolls) {
        scheduleNextPoll(pollIntervalMs);
      } else {
        polling = false;
        clearDispatchState();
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
      applyExpandedUi(true);
      return;
    }
    clearTimer();
    polling = false;
    clearDispatchState();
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
        applyExpandedUi(true);
        return;
      }

      trackedBranch = branch;
      baselineBranchHeadOid = res.latestBranchHeadOid || resolveKnownBranchOid(branch);
      dispatchedHeadSha = baselineBranchHeadOid;
      baselineRunId = typeof res.baselineRunId === 'number' ? res.baselineRunId : undefined;
      dispatchedAt = typeof res.dispatchedAt === 'string' ? res.dispatchedAt : '';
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
      applyExpandedUi(true);
    } finally {
      if (token === cycleToken) {
        inFlight = false;
        runBtn.disabled = false;
        checkBtn.disabled = false;
      }
    }
  };

  runBtn.onclick = () => {
    void dispatchChecksNow();
  };
  checkBtn.onclick = () => {
    void runStatusCycle(false);
  };
  templateBtn.onclick = () => {
    deps.onQueueWorkflowPatch?.(buildBridgeChecksWorkflowPatchPayload());
    msgEl.textContent =
      '📋 Added .github/workflows/bridge-checks.yml to Harvested Patches — click "⚡ Apply All" to commit.';
    applyExpandedUi(true);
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
    if (
      injectFn(prompt, false, {
        replacePrefix: CI_FAILURE_PROMPT_HEADER_PREFIX,
      }) === false
    ) {
      updateState({
        statusMessage: '⚠️ Could not locate chat prompt input to insert CI repair prompt.',
      });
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

  return {
    dispatchChecksNow,
    checkStatusNow: () => runStatusCycle(false),
    notifyCommitLanded,
    stopPolling,
    isPolling: () => polling,
  };
}

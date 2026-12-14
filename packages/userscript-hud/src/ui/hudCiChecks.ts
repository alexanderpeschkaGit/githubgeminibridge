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

import type { GeminiPatchPayload, HudConfig, HudState } from '../types';
import { injectPromptText } from '../dom/injector';
import { computePollBackoffDelayMs, isSafeGithubRunUrl } from '../services/deployMonitor';
import { saveHudConfig } from '../services/storage';
import { requestCiChecks } from '../services/workerClient';
import {
  CI_CHECKS_INITIAL_DELAY_MS,
  CI_CHECKS_MAX_POLLS,
  CI_CHECKS_POLL_INTERVAL_MS,
  evaluateCiCheckRun,
  type CiCheckMonitorPhase,
} from '../services/ciChecksMonitor';
import {
  DEFAULT_CI_MSG,
  applyCiCardPhaseStyle,
  applyCiExpandedState,
  bindCiCheckConfigInputs,
  buildHudCiChecksDom,
  resolveCiActiveBranch,
  resolveCiActiveRepo,
  resolveCiKnownBranchOid,
  resetCiIdleUi,
  setCiMessage,
  setCiRunLinkButton,
  setCiStatusTooltip,
  setCiWorkflowHighlight,
  syncCiBranchOidIfMoved,
} from './hudCiChecksDom';
import {
  clearCiDispatchState,
  clearCiPollTimer,
  clearCiRunCache,
  createInitialCiPollState,
  executeCiDispatchCycle,
  handleCiRepairPromptClick,
  handleCiTemplateQueueClick,
} from './hudCiChecksDispatch';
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

  const domRefs = buildHudCiChecksDom(slot, config);
  const {
    card,
    titleEl,
    infoBtn,
    ciPill,
    toggleBtn,
    runBtn,
    checkBtn,
    openRunBtn,
    templateBtn,
    msgEl,
    repairBtn,
    bodyEl,
  } = domRefs;

  const pollState = createInitialCiPollState();
  let isExpanded = config.ciChecksExpanded === true;
  const applyExpandedUi = (expanded: boolean) => {
    isExpanded = expanded;
    applyCiExpandedState(bodyEl, toggleBtn, expanded);
  };
  applyExpandedUi(isExpanded);
  const maybeAutoExpand = (eventKey: string) => {
    pollState.currentAutoExpandKey = eventKey;
    if (eventKey && pollState.suppressedAutoExpandKey === eventKey) return;
    applyExpandedUi(true);
  };
  toggleBtn.onclick = () => {
    const next = !isExpanded;
    applyExpandedUi(next);
    if (!next && pollState.currentAutoExpandKey) {
      pollState.suppressedAutoExpandKey = pollState.currentAutoExpandKey;
    } else if (next) {
      pollState.suppressedAutoExpandKey = '';
    }
    config.ciChecksExpanded = saveHudConfig({ ciChecksExpanded: next }).ciChecksExpanded;
  };
  infoBtn.onclick = () => {
    if (msgEl.textContent === DEFAULT_CI_MSG) {
      const currentlyHidden = msgEl.style.display === 'none';
      if (currentlyHidden) {
        if (!isExpanded) applyExpandedUi(true);
        msgEl.className = 'hud-deploy-msg';
        msgEl.style.display = 'block';
      } else {
        msgEl.className = 'hud-deploy-msg is-idle';
        msgEl.style.display = 'none';
      }
    } else if (!isExpanded) {
      applyExpandedUi(true);
    }
  };
  bindCiCheckConfigInputs(domRefs, config);

  const applyPhaseStyle = (phase: CiCheckMonitorPhase) =>
    applyCiCardPhaseStyle(card, titleEl, phase, pollState.polling, pollState.pollCount, maxPolls);

  openRunBtn.onclick = () => {
    if (!pollState.activeRunUrl || !isSafeGithubRunUrl(pollState.activeRunUrl)) return;
    if (typeof window !== 'undefined' && typeof window.open === 'function') {
      window.open(pollState.activeRunUrl, '_blank', 'noopener,noreferrer');
    }
  };

  const syncBranchOidIfMoved = (branch: string, newOid: string, previousOid?: string) => {
    const reason = config.ciPrettierMode === 'write' ? 'style: prettier auto-format (CI)' : undefined;
    syncCiBranchOidIfMoved(dom, config, state, updateState, branch, newOid, previousOid, reason);
    pollState.baselineBranchHeadOid = newOid;
  };

  const stopPolling = (reason?: string) => {
    clearCiPollTimer(pollState);
    pollState.cycleToken += 1;
    pollState.polling = false;
    pollState.inFlight = false;
    pollState.suppressedAutoExpandKey = '';
    pollState.currentAutoExpandKey = '';
    pollState.activeRunUrl =
      pollState.lastFailedStepName =
      pollState.lastFailureLogExcerpt =
      pollState.lastFailedHeadSha =
      pollState.baselineBranchHeadOid =
        '';
    pollState.trackedBranch = pollState.trackedRepo = '';
    clearCiDispatchState(pollState);
    clearCiRunCache(pollState);
    resetCiIdleUi(domRefs, maxPolls, reason);
  };

  dom.targetBranchInput?.addEventListener?.('input', () => stopPolling());
  dom.targetBranchInput?.addEventListener?.('change', () => stopPolling());
  dom.targetBranchClearBtn?.addEventListener?.('click', () => stopPolling());
  dom.targetBranchAdoptBtn?.addEventListener?.('click', () => stopPolling());

  const scheduleNextPoll = (delayMs: number) => {
    clearCiPollTimer(pollState);
    if (!pollState.polling) return;
    pollState.pollTimer = setTimeout(() => {
      if (!pollState.polling) return;
      pollState.pollCount += 1;
      applyPhaseStyle('running');
      void runStatusCycle(true);
    }, delayMs);
  };

  const runStatusCycle = async (fromPoll: boolean): Promise<void> => {
    if (pollState.inFlight) return;
    if (!config.workerSecret) {
      if (!fromPoll) {
        const warnMsg = '⚠️ Set your Worker Secret before checking GitHub Actions status.';
        setCiMessage(domRefs, warnMsg);
        setCiStatusTooltip(ciPill, warnMsg);
        maybeAutoExpand('no-secret');
      }
      return;
    }
    const token = pollState.cycleToken;
    pollState.inFlight = true;
    checkBtn.disabled = true;

    try {
      const repo = resolveCiActiveRepo(dom, config);
      const branch = resolveCiActiveBranch(dom, config);
      if (
        (pollState.trackedBranch && pollState.trackedBranch !== branch) ||
        (pollState.trackedRepo && pollState.trackedRepo !== repo)
      ) {
        pollState.baselineBranchHeadOid = '';
        clearCiDispatchState(pollState);
        clearCiRunCache(pollState);
      }
      pollState.trackedBranch = branch;
      pollState.trackedRepo = repo;

      const pollHeadSha = pollState.dispatchedHeadSha || pollState.baselineBranchHeadOid;
      const res = await fetchCi(config, {
        action: 'status',
        repo,
        branch,
        includeFailureLogs: true,
        includeJobSummary: true,
        ...(pollState.lastRunsEtag ? { etag: pollState.lastRunsEtag } : {}),
        ...(pollState.polling && pollHeadSha ? { headSha: pollHeadSha } : {}),
        ...(pollState.polling && pollState.baselineRunId !== undefined ? { afterRunId: pollState.baselineRunId } : {}),
        ...(pollState.polling && pollState.dispatchedAt ? { minCreatedAt: pollState.dispatchedAt } : {}),
      });
      if (token !== pollState.cycleToken) return;

      if (res.status === 'OK') {
        if (typeof res.etag === 'string' && res.etag.trim()) pollState.lastRunsEtag = res.etag.trim();
        if (res.notModified !== true) pollState.lastRun = res.run ?? null;
      }
      const run = res.status === 'OK' ? (res.notModified === true ? pollState.lastRun : (res.run ?? null)) : null;
      pollState.activeRunUrl = setCiRunLinkButton(openRunBtn, run);
      const latestOid = (res.latestBranchHeadOid || '').trim();
      const currentOid = pollState.baselineBranchHeadOid || resolveCiKnownBranchOid(dom, config, state, branch);
      const comparisonBaseOid = (pollState.polling && pollState.dispatchedHeadSha) || currentOid;

      const evalResult = evaluateCiCheckRun({
        run,
        actionsAccess: res.actionsAccess,
        errorMessage: res.errorMessage,
        branch,
        baselineBranchHeadOid: comparisonBaseOid,
        latestBranchHeadOid: res.latestBranchHeadOid,
        failedStepName: res.failedStepName,
        failureLogExcerpt: res.failureLogExcerpt,
        polling: pollState.polling,
        prettierMode: config.ciPrettierMode,
        workflowMissing: res.workflowMissing,
        fallbackToRepoRuns: res.fallbackToRepoRuns,
        checksOutcome: res.checksOutcome,
        coverageWarning: res.coverageWarning,
      });

      const isFullSha = (v: string) => /^[0-9a-f]{40}$/i.test(v);
      const midRunMoved =
        pollState.polling &&
        !evalResult.shouldStopPolling &&
        isFullSha(latestOid) &&
        isFullSha(currentOid) &&
        latestOid.toLowerCase() !== currentOid.toLowerCase();
      if (evalResult.headMoved && evalResult.newBranchHeadOid) {
        if (evalResult.newBranchHeadOid.toLowerCase() !== currentOid.toLowerCase())
          syncBranchOidIfMoved(branch, evalResult.newBranchHeadOid, currentOid);
      } else if (midRunMoved) {
        syncBranchOidIfMoved(branch, latestOid, currentOid);
      } else if (!pollState.baselineBranchHeadOid && latestOid) {
        pollState.baselineBranchHeadOid = latestOid;
      }

      ciPill.className = `hud-deploy-pill ${evalResult.badgeTone}`;
      ciPill.textContent = evalResult.badgeText;
      setCiMessage(domRefs, evalResult.summaryMessage);
      setCiStatusTooltip(ciPill, evalResult.summaryMessage);
      setCiWorkflowHighlight(templateBtn, Boolean(evalResult.highlightWorkflowButton));

      const eventKey =
        evalResult.phase === 'failed'
          ? `failed:${run?.id || branch}`
          : pollState.activeRunKey
            ? pollState.activeRunKey
            : run?.id
              ? `run:${run.id}`
              : evalResult.phase === 'warn'
                ? `warn:${evalResult.badgeText}:${branch}`
                : evalResult.phase !== 'idle'
                  ? `ci:${evalResult.phase}:${branch}`
                  : '';
      if (eventKey) pollState.currentAutoExpandKey = eventKey;

      if (evalResult.canInjectRepair) {
        pollState.lastFailedStepName = res.failedStepName || run?.failedStepName || 'Quality Checks';
        pollState.lastFailureLogExcerpt = res.failureLogExcerpt || '';
        pollState.lastFailedHeadSha = run?.headSha || res.latestBranchHeadOid || '';
        repairBtn.textContent = '🔧 Send CI Failure to Chat';
        repairBtn.style.display = 'inline-flex';
        maybeAutoExpand(eventKey || 'ci-failed');
      } else {
        repairBtn.style.display = 'none';
        if (evalResult.shouldAutoExpand || (res.actionsAccess === 'unavailable' && res.errorMessage)) {
          maybeAutoExpand(eventKey || 'ci-status');
        }
      }

      if (pollState.polling) {
        const hasBackoff = typeof res.retryAfterMs === 'number' && res.retryAfterMs > 0;
        const nextDelay = computePollBackoffDelayMs(pollIntervalMs, res.retryAfterMs);
        if (evalResult.shouldStopPolling && !hasBackoff) {
          clearCiPollTimer(pollState);
          pollState.polling = false;
          clearCiDispatchState(pollState);
          applyPhaseStyle(evalResult.phase);
        } else if (fromPoll && pollState.pollCount >= maxPolls) {
          clearCiPollTimer(pollState);
          pollState.polling = false;
          clearCiDispatchState(pollState);
          applyPhaseStyle('idle');
          const timeoutMsg = `⏱️ CI check polling timed out after ${maxPolls} polls — click ↻ to refresh.`;
          setCiMessage(domRefs, timeoutMsg);
          setCiStatusTooltip(ciPill, timeoutMsg);
          maybeAutoExpand('timeout');
        } else {
          if (hasBackoff) {
            const backoffMsg = `⏳ GitHub Actions rate-limited — backing off ${Math.ceil(nextDelay / 1000)}s before next poll…`;
            setCiMessage(domRefs, backoffMsg);
            setCiStatusTooltip(ciPill, backoffMsg);
          }
          applyPhaseStyle('running');
          scheduleNextPoll(nextDelay);
        }
      } else {
        applyPhaseStyle(evalResult.phase);
      }
    } catch (err: any) {
      if (token !== pollState.cycleToken) return;
      const errMsg = `⚠️ CI check error: ${err?.message || String(err)}`;
      setCiMessage(domRefs, errMsg);
      setCiStatusTooltip(ciPill, errMsg);
      maybeAutoExpand('error');
      if (pollState.polling && pollState.pollCount < maxPolls) {
        scheduleNextPoll(pollIntervalMs);
      } else {
        pollState.polling = false;
        clearCiDispatchState(pollState);
        applyPhaseStyle('idle');
      }
    } finally {
      if (token === pollState.cycleToken) {
        pollState.inFlight = false;
        checkBtn.disabled = false;
        runBtn.disabled = false;
      }
    }
  };

  const dispatchChecksNow = (): Promise<void> =>
    executeCiDispatchCycle({
      dom,
      config,
      state,
      domRefs,
      pollState,
      fetchCi,
      initialDelayMs,
      maybeAutoExpand,
      applyPhaseStyle,
      scheduleNextPoll,
    });

  runBtn.onclick = () => void dispatchChecksNow();
  checkBtn.onclick = () => void runStatusCycle(false);
  templateBtn.onclick = () =>
    handleCiTemplateQueueClick(domRefs, pollState, deps.onQueueWorkflowPatch, maybeAutoExpand);
  repairBtn.onclick = () => handleCiRepairPromptClick({ dom, config, domRefs, pollState, injectFn, updateState });

  const notifyCommitLanded = (info: { branch: string; newHeadOid?: string }) => {
    if (info.branch) pollState.trackedBranch = info.branch.replace(/^refs\/heads\//, '').trim();
    if (info.newHeadOid) pollState.baselineBranchHeadOid = info.newHeadOid;
    if (config.ciAutoTriggerOnCommit) {
      pollState.suppressedAutoExpandKey = '';
      void dispatchChecksNow();
    }
  };

  return {
    dispatchChecksNow,
    checkStatusNow: () => runStatusCycle(false),
    notifyCommitLanded,
    stopPolling,
    isPolling: () => pollState.polling,
  };
}

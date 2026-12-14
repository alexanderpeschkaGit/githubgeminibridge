/**
 * Shadow-DOM UI controller for the Self-Hosting Deploy Monitor.
 * Auto-mounts inside `dom.deployMonitorSlot` ONLY when the active repository is
 * `alexanderpeschkaGit/githubgeminibridge`. Built strictly with safe DOM APIs
 * for Gemini/AI Studio Trusted-Types compliance.
 */

import type { HudConfig, MergeBumpKind, WorkflowRunSummary } from '../types';
import { getRunningScriptVersion } from '../services/runtimeInfo';
import { formatFullRepoName, saveHudConfig } from '../services/storage';
import { checkWorkerHealth, requestReleaseStatus } from '../services/workerClient';
import { fetchLatestScriptVersion, compareVersions, type WorkerSkewStatus } from '../services/updateChecker';
import {
  DEPLOY_INITIAL_DELAY_MS,
  DEPLOY_MAX_POLLS,
  DEPLOY_POLL_INTERVAL_MS,
  clearDeployTrackingSession,
  computePollBackoffDelayMs,
  evaluateDeployProgress,
  isSelfBridgeRepo,
  loadDeployTrackingSession,
  saveDeployTrackingSession,
  type DeployMonitorPhase,
  type DeployProgressEvaluation,
} from '../services/deployMonitor';
import type { HudDomElements } from './hudStylesAndDom';
import {
  DEFAULT_DEPLOY_MSG,
  applyDeployCardAppearance,
  applyDeployCycleSnapshot,
  applyDeployEvalPills,
  applyDeployExpandedState,
  buildHudDeployMonitorDom,
  createDeployMonitorState,
  initDeployTrackingState,
  openDeployRunUrl,
  resetDeployTrackingFields,
  resolveImplicitBaselineScript,
  setDeployMessage,
  setDeploySummaryTooltip,
  shouldWaitForWorkerDeploy,
  updateDeployRunLink,
} from './hudDeployMonitorDom';

export interface HudDeployMonitorDeps {
  dom: HudDomElements;
  config: HudConfig;
  onScriptUpdateDetected?: (publishedVersion: string, commitSha?: string, workerStatus?: WorkerSkewStatus) => void;
  /** Optional overrides for deterministic Node regression tests. */
  fetchReleaseStatus?: typeof requestReleaseStatus;
  fetchWorkerHealth?: typeof checkWorkerHealth;
  fetchScriptVersion?: typeof fetchLatestScriptVersion;
  getRunningVersion?: typeof getRunningScriptVersion;
  pollIntervalMs?: number;
  initialDelayMs?: number;
  maxPolls?: number;
}

export interface HudDeployMonitorController {
  syncVisibility: () => boolean;
  startTracking: (options?: { mergeCommitOid?: string; expectedBump?: MergeBumpKind }) => void;
  stopPolling: (reason?: string) => void;
  checkNow: () => Promise<void>;
  isPolling: () => boolean;
}

export function initHudDeployMonitor(deps: HudDeployMonitorDeps): HudDeployMonitorController {
  const { dom, config } = deps;
  const fetchRelease = deps.fetchReleaseStatus ?? requestReleaseStatus;
  const fetchHealth = deps.fetchWorkerHealth ?? checkWorkerHealth;
  const fetchScript = deps.fetchScriptVersion ?? fetchLatestScriptVersion;
  const getRunning = deps.getRunningVersion ?? getRunningScriptVersion;
  const pollIntervalMs = deps.pollIntervalMs ?? DEPLOY_POLL_INTERVAL_MS;
  const initialDelayMs = deps.initialDelayMs ?? DEPLOY_INITIAL_DELAY_MS;
  const maxPolls = deps.maxPolls ?? DEPLOY_MAX_POLLS;

  const slot = dom.deployMonitorSlot;
  if (!slot) {
    return {
      syncVisibility: () => false,
      startTracking: () => {},
      stopPolling: () => {},
      checkNow: async () => {},
      isPolling: () => false,
    };
  }

  const refs = buildHudDeployMonitorDom(slot);
  const st = createDeployMonitorState();

  let isExpanded = config.deployMonitorExpanded === true;
  const applyExpandedUi = (expanded: boolean) => {
    isExpanded = expanded;
    applyDeployExpandedState(refs.bodyEl, refs.toggleBtn, expanded);
  };
  applyExpandedUi(isExpanded);

  const maybeAutoExpand = (eventKey: string) => {
    st.currentAutoExpandKey = eventKey;
    if (eventKey && st.suppressedAutoExpandKey === eventKey) return;
    applyExpandedUi(true);
  };

  refs.toggleBtn.onclick = () => {
    const next = !isExpanded;
    applyExpandedUi(next);
    if (!next && st.currentAutoExpandKey) {
      st.suppressedAutoExpandKey = st.currentAutoExpandKey;
    } else if (next) {
      st.suppressedAutoExpandKey = '';
    }
    config.deployMonitorExpanded = saveHudConfig({ deployMonitorExpanded: next }).deployMonitorExpanded;
  };
  refs.infoBtn.onclick = () => {
    if (refs.msgEl.textContent === DEFAULT_DEPLOY_MSG) {
      const currentlyHidden = refs.msgEl.style.display === 'none';
      if (currentlyHidden) {
        if (!isExpanded) applyExpandedUi(true);
        refs.msgEl.className = 'hud-deploy-msg';
        refs.msgEl.style.display = 'block';
      } else {
        refs.msgEl.className = 'hud-deploy-msg is-idle';
        refs.msgEl.style.display = 'none';
      }
    } else if (!isExpanded) {
      applyExpandedUi(true);
    }
  };

  const clearTimer = () => {
    if (st.pollTimer !== null) {
      clearTimeout(st.pollTimer);
      st.pollTimer = null;
    }
  };

  const applyCardAppearance = (phase: DeployMonitorPhase) => {
    st.lastPhase = phase;
    applyDeployCardAppearance(refs, phase, st.polling, st.pollCount, maxPolls);
  };

  const setRunLink = (run: WorkflowRunSummary | null) => {
    st.activeRunUrl = updateDeployRunLink(refs, run);
  };

  refs.openRunBtn.onclick = () => openDeployRunUrl(st.activeRunUrl);

  const finishPollingSession = (phase: DeployMonitorPhase, message?: string) => {
    clearTimer();
    clearDeployTrackingSession();
    resetDeployTrackingFields(st);
    st.polling = false;
    if (message) setDeployMessage(refs, message);
    if (phase === 'timeout') {
      refs.summaryPill.className = 'hud-deploy-pill warn';
      refs.summaryPill.textContent = 'Deploy: timeout';
      setDeploySummaryTooltip(refs.summaryPill, message || 'Deploy check timed out.');
    }
    applyCardAppearance(phase);
  };

  const stopPolling = (reason?: string, options?: { preserveSession?: boolean }) => {
    clearTimer();
    if (!options?.preserveSession) clearDeployTrackingSession();
    resetDeployTrackingFields(st);
    st.cycleToken += 1;
    st.polling = false;
    st.inFlight = false;
    st.suppressedAutoExpandKey = '';
    st.currentAutoExpandKey = '';
    refs.checkBtn.disabled = false;
    const nextPhase = st.lastPhase === 'watching' ? 'idle' : st.lastPhase;
    if (reason) {
      setDeployMessage(refs, reason);
    }
    if (nextPhase === 'idle') {
      refs.summaryPill.className = 'hud-deploy-pill idle';
      refs.summaryPill.textContent = 'Deploy: idle';
      setDeploySummaryTooltip(refs.summaryPill, reason || DEFAULT_DEPLOY_MSG);
    }
    applyCardAppearance(nextPhase);
  };

  const getActiveFullRepo = () =>
    formatFullRepoName(dom.repoInput?.value || config.repo, dom.ownerInput?.value || config.owner);

  const scheduleNextPoll = (delayMs: number) => {
    clearTimer();
    if (!st.polling) return;
    st.pollTimer = setTimeout(() => {
      if (!st.polling) return;
      st.pollCount += 1;
      applyCardAppearance('watching');
      void runCheckCycle(true);
    }, delayMs);
  };

  const resumePersistedTrackingIfActive = (): boolean => {
    if (st.polling) return true;
    const persisted = loadDeployTrackingSession();
    if (!persisted) return false;
    const runningVer = (getRunning() || '').trim();
    const baseWorker = persisted.baselineWorkerVersion || runningVer;
    st.suppressedAutoExpandKey = '';
    initDeployTrackingState(st, refs, {
      mergeCommitOid: persisted.mergeCommitOid,
      expectedBump: persisted.expectedBump,
      baselineWorkerVersion: baseWorker,
      baselineScriptVersion: persisted.baselineScriptVersion || runningVer,
      ciText: 'CI: checking',
      workerText: baseWorker ? `Worker: v${baseWorker} ⏳` : 'Worker: checking',
      hudText: runningVer ? `HUD: v${runningVer}` : 'HUD: checking',
      message: '⏳ Resuming self-deploy monitor after reload…',
    });
    maybeAutoExpand(persisted.mergeCommitOid ? `merge:${persisted.mergeCommitOid}` : 'tracking');
    applyCardAppearance('watching');
    scheduleNextPoll(initialDelayMs);
    return true;
  };

  const syncVisibility = (): boolean => {
    const visible = isSelfBridgeRepo(dom.repoInput?.value || config.repo, dom.ownerInput?.value || config.owner);
    slot.style.display = visible ? 'block' : 'none';
    if (!visible) {
      if (st.polling) {
        stopPolling(undefined, { preserveSession: true });
      } else if (st.inFlight) {
        st.cycleToken += 1;
        st.inFlight = false;
        refs.checkBtn.disabled = false;
      }
      st.lastRunsEtag = '';
      st.lastRun = null;
    } else if (!st.polling) {
      resumePersistedTrackingIfActive();
    }
    return visible;
  };

  const resolveEventKey = (
    evalResult: DeployProgressEvaluation,
    ciRun: WorkflowRunSummary | null,
    liveVer: string,
    pubVer: string,
  ): string => {
    if (evalResult.phase === 'failed') return `failed:${ciRun?.id || st.mergeCommitOid || 'run'}`;
    if (evalResult.hasNewPublishedScript && pubVer) return `update:${pubVer}`;
    if (st.mergeCommitOid) return `merge:${st.mergeCommitOid}`;
    if (ciRun?.id) return `run:${ciRun.id}`;
    if (liveVer && pubVer && compareVersions(liveVer, pubVer) !== 0) return `skew:${liveVer}:${pubVer}`;
    if (evalResult.compactBadgeText === 'Deploy: CI n/a') return 'actions-unavailable';
    return st.polling || evalResult.phase === 'watching' ? 'tracking' : 'idle';
  };

  const runCheckCycle = async (fromPoll: boolean): Promise<void> => {
    if (!syncVisibility() || st.inFlight) return;
    const token = st.cycleToken;
    st.inFlight = true;
    refs.checkBtn.disabled = true;

    try {
      const fullRepo = getActiveFullRepo();
      const runningVer = (getRunning() || '').trim();

      const [releaseRes, healthRes, scriptRes] = await Promise.allSettled([
        config.workerSecret
          ? fetchRelease(config, {
              repo: fullRepo,
              branch: 'main',
              workflowFile: 'release-and-deploy.yml',
              includePublishedScript: true,
              ...(st.mergeCommitOid ? { headSha: st.mergeCommitOid } : {}),
              ...(st.lastRunsEtag ? { etag: st.lastRunsEtag } : {}),
            })
          : Promise.resolve(null),
        fetchHealth(config, { bustCache: true }),
        fetchScript(),
      ]);

      if (token !== st.cycleToken || !syncVisibility()) return;

      const releaseData = releaseRes.status === 'fulfilled' ? releaseRes.value : null;
      const healthData = healthRes.status === 'fulfilled' ? healthRes.value : null;
      const snapshot = applyDeployCycleSnapshot(st, releaseData, healthData, scriptRes, runningVer);
      const { publishedScriptVersion, publishedScriptCommitSha, liveWorkerVersion, ciRun } = snapshot;
      setRunLink(ciRun);

      const currentPostCiStablePolls = snapshot.ciSucceededForMerge ? st.postCiStablePolls : 0;
      if (snapshot.ciSucceededForMerge) {
        if (fromPoll) st.postCiStablePolls += 1;
      } else {
        st.postCiStablePolls = 0;
      }

      const evalResult = evaluateDeployProgress({
        ciRun,
        actionsAccess: releaseData?.actionsAccess,
        actionsError: releaseData?.errorMessage,
        liveWorkerVersion,
        publishedScriptVersion,
        runningScriptVersion: runningVer,
        baselineWorkerVersion: st.baselineWorkerVersion,
        baselineScriptVersion: snapshot.effectiveBaseScript,
        mergeCommitOid: st.mergeCommitOid,
        watching: st.polling,
        expectedBump: st.expectedBump,
        postCiStablePolls: currentPostCiStablePolls,
      });

      applyDeployEvalPills(refs, evalResult);
      const eventKey = resolveEventKey(evalResult, ciRun, liveWorkerVersion, publishedScriptVersion);
      st.currentAutoExpandKey = eventKey;
      if (evalResult.shouldAutoExpand) {
        maybeAutoExpand(eventKey);
      }

      const waitForWorker = shouldWaitForWorkerDeploy(
        st.polling,
        evalResult.phase,
        ciRun,
        liveWorkerVersion,
        publishedScriptVersion,
      );
      if (evalResult.hasNewPublishedScript && publishedScriptVersion && !waitForWorker) {
        deps.onScriptUpdateDetected?.(publishedScriptVersion, publishedScriptCommitSha || undefined, {
          liveWorkerVersion: liveWorkerVersion || undefined,
          workerReachable: healthRes.status === 'fulfilled' && Boolean(healthRes.value),
        });
      }

      const hasBackoff = typeof releaseData?.retryAfterMs === 'number' && releaseData.retryAfterMs > 0;
      const nextDelay = computePollBackoffDelayMs(pollIntervalMs, releaseData?.retryAfterMs);
      const continueWatching = () => {
        if (hasBackoff) {
          const backoffMsg = `⏳ GitHub Actions rate-limited — backing off ${Math.ceil(nextDelay / 1000)}s before next poll…`;
          setDeployMessage(refs, backoffMsg);
          setDeploySummaryTooltip(refs.summaryPill, backoffMsg);
        }
        applyCardAppearance('watching');
        scheduleNextPoll(nextDelay);
      };

      if (st.polling) {
        if (evalResult.shouldStopPolling) {
          finishPollingSession(evalResult.phase);
        } else if (fromPoll && st.pollCount >= maxPolls) {
          finishPollingSession(
            'timeout',
            `⏱️ Deploy check timed out after ${maxPolls} polls — click ↻ to re-check or open Logs.`,
          );
          maybeAutoExpand('timeout');
        } else {
          continueWatching();
        }
      } else if (evalResult.phase === 'watching' && !evalResult.shouldStopPolling) {
        st.polling = true;
        st.pollCount = 0;
        if (!st.baselineWorkerVersion && liveWorkerVersion) st.baselineWorkerVersion = liveWorkerVersion;
        if (!st.baselineScriptVersion) {
          st.baselineScriptVersion = resolveImplicitBaselineScript(
            liveWorkerVersion,
            publishedScriptVersion,
            runningVer,
          );
        }
        maybeAutoExpand(eventKey);
        continueWatching();
      } else {
        applyCardAppearance(evalResult.phase);
      }
    } catch (err: any) {
      if (token !== st.cycleToken || !syncVisibility()) return;
      const errMsg = `⚠️ Deploy check error: ${err?.message || String(err)}`;
      setDeployMessage(refs, errMsg);
      refs.summaryPill.className = 'hud-deploy-pill error';
      refs.summaryPill.textContent = 'Deploy: error';
      setDeploySummaryTooltip(refs.summaryPill, errMsg);
      maybeAutoExpand('error');
      if (st.polling && st.pollCount < maxPolls) {
        scheduleNextPoll(pollIntervalMs);
      } else {
        stopPolling();
      }
    } finally {
      if (token === st.cycleToken) {
        st.inFlight = false;
        refs.checkBtn.disabled = false;
      }
    }
  };

  const startTracking = (options?: { mergeCommitOid?: string; expectedBump?: MergeBumpKind }) => {
    if (!syncVisibility()) return;
    clearTimer();
    st.cycleToken += 1;
    st.inFlight = false;
    st.suppressedAutoExpandKey = '';
    refs.checkBtn.disabled = false;
    const runningVer = (getRunning() || '').trim();
    const baseScript = st.lastPublishedScriptVersion || runningVer;
    const baseWorker = st.lastLiveWorkerVersion || runningVer;
    st.lastRunsEtag = '';
    st.lastRun = null;
    setRunLink(null);
    const mergeOid = (options?.mergeCommitOid || '').trim();
    initDeployTrackingState(st, refs, {
      mergeCommitOid: mergeOid,
      expectedBump: options?.expectedBump,
      baselineWorkerVersion: baseWorker,
      baselineScriptVersion: baseScript,
      ciText: 'CI: waiting',
      workerText: baseWorker ? `Worker: v${baseWorker}` : 'Worker: checking',
      hudText: baseScript ? `HUD: v${baseScript}` : 'HUD: checking',
      message: '⏳ Merge landed — watching GitHub Actions, Worker /health & userscript…',
    });
    saveDeployTrackingSession({
      mergeCommitOid: st.mergeCommitOid,
      baselineWorkerVersion: st.baselineWorkerVersion,
      baselineScriptVersion: st.baselineScriptVersion,
      ...(st.expectedBump ? { expectedBump: st.expectedBump } : {}),
      startedAt: Date.now(),
    });
    maybeAutoExpand(mergeOid ? `merge:${mergeOid}` : 'tracking');
    applyCardAppearance('watching');
    scheduleNextPoll(initialDelayMs);
  };

  refs.checkBtn.onclick = () => void runCheckCycle(false);
  refs.stopBtn.onclick = () => stopPolling('⏹️ Deploy polling paused — click ↻ anytime to re-check.');

  syncVisibility();

  return {
    syncVisibility,
    startTracking,
    stopPolling: (reason?: string) => stopPolling(reason),
    checkNow: () => runCheckCycle(false),
    isPolling: () => st.polling,
  };
}

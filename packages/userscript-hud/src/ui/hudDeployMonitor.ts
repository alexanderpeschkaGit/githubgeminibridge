/**
 * Shadow-DOM UI controller for the Self-Hosting Deploy Monitor.
 * Auto-mounts inside `dom.deployMonitorSlot` ONLY when the active repository is
 * `alexanderpeschkaGit/githubgeminibridge`. Built strictly with safe DOM APIs
 * (zero innerHTML) for Gemini/AI Studio Trusted-Types compliance.
 */

import type { HudConfig, WorkflowRunSummary } from '../types';
import { getRunningScriptVersion } from '../services/runtimeInfo';
import { formatFullRepoName } from '../services/storage';
import { checkWorkerHealth, requestReleaseStatus } from '../services/workerClient';
import { fetchLatestScriptVersion } from '../services/updateChecker';
import {
  DEPLOY_INITIAL_DELAY_MS,
  DEPLOY_MAX_POLLS,
  DEPLOY_POLL_INTERVAL_MS,
  evaluateDeployProgress,
  isSafeGithubRunUrl,
  isSelfBridgeRepo,
  type DeployMonitorPhase,
} from '../services/deployMonitor';
import { createHudElement, type HudDomElements } from './hudStylesAndDom';

export interface HudDeployMonitorDeps {
  dom: HudDomElements;
  config: HudConfig;
  onScriptUpdateDetected?: (publishedVersion: string) => void;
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
  startTracking: (options?: { mergeCommitOid?: string }) => void;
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

  const card = createHudElement('div', 'hud-deploy-monitor idle');
  const topRow = createHudElement('div', 'hud-deploy-header');
  const titleEl = createHudElement('span', 'hud-deploy-title', '🛰️ Self-Deploy Monitor');
  const controls = createHudElement('div', 'hud-deploy-controls');

  const openRunBtn = createHudElement('button', 'hud-btn hud-btn-secondary hud-deploy-mini-btn', 'Logs ↗');
  openRunBtn.type = 'button';
  openRunBtn.style.display = 'none';
  openRunBtn.title = 'Open GitHub Actions workflow run';

  const checkBtn = createHudElement('button', 'hud-btn hud-btn-secondary hud-deploy-mini-btn', '↻');
  checkBtn.type = 'button';
  checkBtn.title = 'Check GitHub Actions, live Worker /health, and published userscript';
  checkBtn.setAttribute('aria-label', 'Check deploy status now');

  const stopBtn = createHudElement('button', 'hud-btn hud-btn-secondary hud-deploy-mini-btn', '■');
  stopBtn.type = 'button';
  stopBtn.style.display = 'none';
  stopBtn.title = 'Stop auto-polling deploy status';
  stopBtn.setAttribute('aria-label', 'Stop deploy polling');

  controls.appendChild(openRunBtn);
  controls.appendChild(checkBtn);
  controls.appendChild(stopBtn);
  topRow.appendChild(titleEl);
  topRow.appendChild(controls);

  const pillsRow = createHudElement('div', 'hud-deploy-pills');
  const ciPill = createHudElement('span', 'hud-deploy-pill idle', 'CI: idle');
  const workerPill = createHudElement('span', 'hud-deploy-pill idle', 'Worker: —');
  const hudPill = createHudElement('span', 'hud-deploy-pill idle', 'HUD: —');
  pillsRow.appendChild(ciPill);
  pillsRow.appendChild(workerPill);
  pillsRow.appendChild(hudPill);

  const msgEl = createHudElement(
    'div',
    'hud-deploy-msg',
    'Self-dev monitor active (auto-tracks after Merge into main).'
  );

  card.appendChild(topRow);
  card.appendChild(pillsRow);
  card.appendChild(msgEl);
  slot.textContent = '';
  slot.appendChild(card);

  let polling = false;
  let pollTimer: ReturnType<typeof setTimeout> | null = null;
  let pollCount = 0;
  let inFlight = false;
  let activeRunUrl = '';
  let mergeCommitOid = '';
  let baselineWorkerVersion = '';
  let baselineScriptVersion = '';
  let lastLiveWorkerVersion = '';
  let lastPhase: DeployMonitorPhase = 'idle';

  const clearTimer = () => {
    if (pollTimer !== null) {
      clearTimeout(pollTimer);
      pollTimer = null;
    }
  };

  const applyCardAppearance = (phase: DeployMonitorPhase) => {
    lastPhase = phase;
    card.className = `hud-deploy-monitor ${phase}`;
    stopBtn.style.display = polling ? 'inline-flex' : 'none';
    titleEl.textContent = polling
      ? `🛰️ Self-Deploy (${pollCount}/${maxPolls})`
      : '🛰️ Self-Deploy Monitor';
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

  const stopPolling = (reason?: string) => {
    clearTimer();
    polling = false;
    if (reason) {
      msgEl.textContent = reason;
    }
    applyCardAppearance(lastPhase === 'watching' ? 'idle' : lastPhase);
  };

  const getActiveFullRepo = () =>
    formatFullRepoName(dom.repoInput?.value || config.repo, dom.ownerInput?.value || config.owner);

  const syncVisibility = (): boolean => {
    const visible = isSelfBridgeRepo(
      dom.repoInput?.value || config.repo,
      dom.ownerInput?.value || config.owner
    );
    slot.style.display = visible ? 'block' : 'none';
    if (!visible && polling) {
      stopPolling();
    }
    return visible;
  };

  const runCheckCycle = async (fromPoll: boolean): Promise<void> => {
    if (!syncVisibility() || inFlight) return;
    inFlight = true;
    checkBtn.disabled = true;

    try {
      const fullRepo = getActiveFullRepo();
      const runningVer = (getRunning() || '').trim();

      const [releaseRes, healthRes, scriptRes] = await Promise.allSettled([
        config.workerSecret
          ? fetchRelease(config, {
              repo: fullRepo,
              branch: 'main',
              workflowFile: 'release-and-deploy.yml',
              ...(mergeCommitOid ? { headSha: mergeCommitOid } : {}),
            })
          : Promise.resolve(null),
        fetchHealth(config, { bustCache: true }),
        fetchScript(),
      ]);

      const releaseData = releaseRes.status === 'fulfilled' ? releaseRes.value : null;
      const healthData = healthRes.status === 'fulfilled' ? healthRes.value : null;
      const publishedScriptVersion =
        scriptRes.status === 'fulfilled' && typeof scriptRes.value === 'string'
          ? scriptRes.value.trim()
          : '';

      const liveWorkerVersion = (
        healthData?.version ||
        releaseData?.workerVersion ||
        ''
      ).trim();

      if (liveWorkerVersion) {
        lastLiveWorkerVersion = liveWorkerVersion;
      }

      const ciRun = releaseData?.status === 'OK' ? (releaseData.run ?? null) : null;
      setRunLink(ciRun);

      const evalResult = evaluateDeployProgress({
        ciRun,
        actionsAccess: releaseData?.actionsAccess,
        actionsError: releaseData?.errorMessage,
        liveWorkerVersion,
        publishedScriptVersion,
        runningScriptVersion: runningVer,
        baselineWorkerVersion,
        baselineScriptVersion: baselineScriptVersion || runningVer,
        mergeCommitOid,
        watching: polling,
      });

      ciPill.className = `hud-deploy-pill ${evalResult.ciBadgeTone}`;
      ciPill.textContent = evalResult.ciBadgeText;
      workerPill.className = `hud-deploy-pill ${evalResult.workerBadgeTone}`;
      workerPill.textContent = evalResult.workerBadgeText;
      hudPill.className = `hud-deploy-pill ${evalResult.hudBadgeTone}`;
      hudPill.textContent = evalResult.hudBadgeText;
      msgEl.textContent = evalResult.summaryMessage;

      if (evalResult.hasNewPublishedScript && publishedScriptVersion) {
        deps.onScriptUpdateDetected?.(publishedScriptVersion);
      }

      if (polling) {
        if (evalResult.shouldStopPolling) {
          clearTimer();
          polling = false;
          applyCardAppearance(evalResult.phase);
        } else if (fromPoll && pollCount >= maxPolls) {
          clearTimer();
          polling = false;
          applyCardAppearance('timeout');
          msgEl.textContent = `⏱️ Deploy check timed out after ${maxPolls} polls — click ↻ to re-check or open Logs.`;
        } else {
          applyCardAppearance('watching');
          scheduleNextPoll(pollIntervalMs);
        }
      } else {
        applyCardAppearance(evalResult.phase);
      }
    } catch (err: any) {
      msgEl.textContent = `⚠️ Deploy check error: ${err?.message || String(err)}`;
      if (polling && pollCount < maxPolls) {
        scheduleNextPoll(pollIntervalMs);
      } else {
        stopPolling();
      }
    } finally {
      inFlight = false;
      checkBtn.disabled = false;
    }
  };

  const scheduleNextPoll = (delayMs: number) => {
    clearTimer();
    if (!polling) return;
    pollTimer = setTimeout(() => {
      if (!polling) return;
      pollCount += 1;
      applyCardAppearance('watching');
      void runCheckCycle(true);
    }, delayMs);
  };

  const startTracking = (options?: { mergeCommitOid?: string }) => {
    if (!syncVisibility()) return;
    clearTimer();
    const runningVer = (getRunning() || '').trim();
    mergeCommitOid = (options?.mergeCommitOid || '').trim();
    baselineScriptVersion = runningVer;
    baselineWorkerVersion = lastLiveWorkerVersion || runningVer;
    pollCount = 0;
    polling = true;
    setRunLink(null);

    ciPill.className = 'hud-deploy-pill info';
    ciPill.textContent = 'CI: waiting';
    workerPill.className = 'hud-deploy-pill info';
    workerPill.textContent = baselineWorkerVersion ? `Worker: v${baselineWorkerVersion}` : 'Worker: checking';
    hudPill.className = 'hud-deploy-pill info';
    hudPill.textContent = runningVer ? `HUD: v${runningVer}` : 'HUD: checking';
    msgEl.textContent = '⏳ Merge landed — watching GitHub Actions, Worker /health & userscript…';
    applyCardAppearance('watching');

    scheduleNextPoll(initialDelayMs);
  };

  checkBtn.onclick = () => {
    void runCheckCycle(false);
  };

  stopBtn.onclick = () => {
    stopPolling('⏹️ Deploy polling paused — click ↻ anytime to re-check.');
  };

  syncVisibility();

  return {
    syncVisibility,
    startTracking,
    stopPolling,
    checkNow: () => runCheckCycle(false),
    isPolling: () => polling,
  };
}

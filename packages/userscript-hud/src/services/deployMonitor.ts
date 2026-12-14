/**
 * Self-hosting deploy monitor logic for `alexanderpeschkaGit/githubgeminibridge`.
 * Pure state-evaluation & scoping helpers kept separate from Shadow-DOM wiring
 * so the rollout state machine is deterministically testable in Node.
 */

import type { MergeBumpKind, WorkflowRunSummary } from '../types';
import { formatFullRepoName, getStoredValue, setStoredValue } from './storage';
import { compareVersions } from './updateChecker';

export const SELF_BRIDGE_REPO_SLUG = 'alexanderpeschkaGit/githubgeminibridge';
export const DEPLOY_POLL_INTERVAL_MS = 8_000;
export const DEPLOY_INITIAL_DELAY_MS = 2_500;
export const DEPLOY_MAX_POLLS = 45; // ~6 minutes ceiling for CI, Worker deploy, and GitHub Release asset propagation
export const POST_CI_NO_BUMP_GRACE_POLLS = 2;
export const DEPLOY_CI_HANG_WARN_MS = 5 * 60 * 1000;
export const DEPLOY_TRACKING_STATE_KEY = 'self_deploy_tracking_state';
export const DEPLOY_TRACKING_TTL_MS = 10 * 60 * 1000;
export const MAX_POLL_BACKOFF_MS = 120_000;

export function computePollBackoffDelayMs(pollIntervalMs: number, retryAfterMs?: number): number {
  if (typeof retryAfterMs !== 'number' || !Number.isFinite(retryAfterMs) || retryAfterMs <= 0) {
    return pollIntervalMs;
  }
  return Math.max(pollIntervalMs, Math.min(Math.ceil(retryAfterMs), MAX_POLL_BACKOFF_MS));
}

export type DeployMonitorPhase = 'idle' | 'watching' | 'ready' | 'failed' | 'timeout';

export interface PersistedDeployTrackingSession {
  mergeCommitOid: string;
  baselineWorkerVersion: string;
  baselineScriptVersion: string;
  expectedBump?: MergeBumpKind;
  startedAt: number;
}

let fallbackTrackingStateRaw = '';

export function saveDeployTrackingSession(session: PersistedDeployTrackingSession): void {
  const serialized = JSON.stringify(session);
  fallbackTrackingStateRaw = serialized;
  try {
    setStoredValue(DEPLOY_TRACKING_STATE_KEY, serialized);
  } catch {
    // Ignore storage write errors in non-browser harnesses
  }
}

export function clearDeployTrackingSession(): void {
  fallbackTrackingStateRaw = '';
  try {
    setStoredValue(DEPLOY_TRACKING_STATE_KEY, '');
  } catch {
    // Ignore storage write errors in non-browser harnesses
  }
}

export function loadDeployTrackingSession(nowMs = Date.now()): PersistedDeployTrackingSession | null {
  try {
    const hasPersistentStorage = typeof GM_getValue === 'function' || typeof localStorage !== 'undefined';
    const raw = (
      getStoredValue(DEPLOY_TRACKING_STATE_KEY, '') || (!hasPersistentStorage ? fallbackTrackingStateRaw : '')
    ).trim();
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<PersistedDeployTrackingSession> | null;
    if (!parsed || typeof parsed !== 'object') return null;
    const startedAt = typeof parsed.startedAt === 'number' && Number.isFinite(parsed.startedAt) ? parsed.startedAt : 0;
    if (startedAt <= 0 || nowMs - startedAt > DEPLOY_TRACKING_TTL_MS) {
      clearDeployTrackingSession();
      return null;
    }
    const validBump =
      parsed.expectedBump === 'auto' ||
      parsed.expectedBump === 'patch' ||
      parsed.expectedBump === 'minor' ||
      parsed.expectedBump === 'major' ||
      parsed.expectedBump === 'none'
        ? parsed.expectedBump
        : undefined;
    return {
      mergeCommitOid: typeof parsed.mergeCommitOid === 'string' ? parsed.mergeCommitOid.trim() : '',
      baselineWorkerVersion:
        typeof parsed.baselineWorkerVersion === 'string' ? parsed.baselineWorkerVersion.trim() : '',
      baselineScriptVersion:
        typeof parsed.baselineScriptVersion === 'string' ? parsed.baselineScriptVersion.trim() : '',
      ...(validBump ? { expectedBump: validBump } : {}),
      startedAt,
    };
  } catch {
    return null;
  }
}

export interface DeployProgressInput {
  ciRun: WorkflowRunSummary | null;
  actionsAccess?: 'ok' | 'unavailable';
  actionsError?: string;
  liveWorkerVersion: string;
  publishedScriptVersion: string;
  runningScriptVersion: string;
  baselineWorkerVersion: string;
  baselineScriptVersion: string;
  mergeCommitOid: string;
  watching: boolean;
  expectedBump?: MergeBumpKind;
  postCiStablePolls?: number;
  nowMs?: number;
}

export interface DeployProgressEvaluation {
  phase: DeployMonitorPhase;
  compactBadgeText: string;
  compactBadgeTone: 'idle' | 'info' | 'success' | 'warn' | 'error';
  ciBadgeText: string;
  ciBadgeTone: 'idle' | 'info' | 'success' | 'warn' | 'error';
  workerBadgeText: string;
  workerBadgeTone: 'idle' | 'info' | 'success' | 'warn' | 'error';
  hudBadgeText: string;
  hudBadgeTone: 'idle' | 'info' | 'success' | 'warn' | 'error';
  summaryMessage: string;
  shouldStopPolling: boolean;
  hasNewPublishedScript: boolean;
  shouldAutoExpand: boolean;
}

/** True only when the active HUD repository is this bridge repo itself. */
export function isSelfBridgeRepo(repo: string | undefined, owner?: string): boolean {
  const full = formatFullRepoName(repo || '', owner || '')
    .trim()
    .toLowerCase();
  return full === SELF_BRIDGE_REPO_SLUG.toLowerCase();
}

/** Strictly restricts external CI links to https://github.com/ URLs. */
export function isSafeGithubRunUrl(rawUrl: string | undefined): boolean {
  if (!rawUrl || typeof rawUrl !== 'string') return false;
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'https:' && parsed.hostname === 'github.com';
  } catch {
    return false;
  }
}

function isCiFailure(conclusion: string | null | undefined): boolean {
  return conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'cancelled';
}

function isVersionHigher(candidate: string, baseline: string): boolean {
  const a = (candidate || '').trim();
  const b = (baseline || '').trim();
  if (!a || !b) return false;
  return compareVersions(a, b) > 0;
}

/**
 * Computes the tri-signal rollout status (CI, Live Edge Worker, Published HUD)
 * and decides whether active post-merge polling can conclude.
 */
export function evaluateDeployProgress(input: DeployProgressInput): DeployProgressEvaluation {
  const {
    ciRun,
    actionsAccess,
    actionsError,
    liveWorkerVersion,
    publishedScriptVersion,
    runningScriptVersion,
    baselineWorkerVersion,
    baselineScriptVersion,
    mergeCommitOid,
    watching,
    expectedBump,
    postCiStablePolls,
    nowMs,
  } = input;

  const liveVer = (liveWorkerVersion || '').trim();
  const pubVer = (publishedScriptVersion || '').trim();
  const runVer = (runningScriptVersion || '').trim();
  const baseWorkerVer = (baselineWorkerVersion || '').trim();
  const baseScriptVer = (baselineScriptVersion || runVer).trim();

  const workerAdvanced = isVersionHigher(liveVer, baseWorkerVer);
  const scriptAdvanced = isVersionHigher(pubVer, baseScriptVer);
  const hasNewPublishedScript = isVersionHigher(pubVer, runVer);
  const scriptCaughtUpToWorker = Boolean(pubVer && liveVer && compareVersions(pubVer, liveVer) >= 0);
  const workerAheadOfPublished = Boolean(liveVer && pubVer && compareVersions(liveVer, pubVer) > 0);
  const scriptAheadOfWorker = Boolean(liveVer && pubVer && compareVersions(pubVer, liveVer) > 0);

  const runMatchesMerge = Boolean(
    mergeCommitOid &&
      ciRun?.headSha &&
      ciRun.headSha.toLowerCase().startsWith(mergeCommitOid.slice(0, 7).toLowerCase()),
  );
  const ciCompleted = ciRun?.status === 'completed';
  const ciSucceeded = ciCompleted && ciRun?.conclusion === 'success';
  const ciFailed = ciCompleted && isCiFailure(ciRun?.conclusion);
  const ciRunning = Boolean(ciRun && !ciCompleted);

  const effectiveNowMs = typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now();
  const ciCreatedMs = ciRun?.createdAt ? Date.parse(ciRun.createdAt) : NaN;
  const ciElapsedMs =
    ciRunning && Number.isFinite(ciCreatedMs) && effectiveNowMs > ciCreatedMs ? effectiveNowMs - ciCreatedMs : 0;
  const ciStuck = Boolean(ciRunning && ciElapsedMs >= DEPLOY_CI_HANG_WARN_MS);
  const ciElapsedMin = Math.floor(ciElapsedMs / 60000);

  // 1. CI badge
  let ciBadgeText = 'CI: idle';
  let ciBadgeTone: DeployProgressEvaluation['ciBadgeTone'] = 'idle';
  if (actionsAccess === 'unavailable') {
    ciBadgeText = 'CI: n/a';
    ciBadgeTone = 'warn';
  } else if (ciFailed) {
    ciBadgeText = `CI: ${ciRun?.conclusion || 'failed'}`;
    ciBadgeTone = 'error';
  } else if (ciRunning) {
    if (ciStuck) {
      ciBadgeText = `CI: ${ciElapsedMin}m ⏳`;
      ciBadgeTone = 'warn';
    } else {
      ciBadgeText = ciRun?.status === 'queued' ? 'CI: queued' : 'CI: running';
      ciBadgeTone = 'info';
    }
  } else if (ciSucceeded) {
    ciBadgeText = 'CI: passed';
    ciBadgeTone = 'success';
  } else if (watching) {
    ciBadgeText = 'CI: waiting';
    ciBadgeTone = 'info';
  }

  // 2. Live Worker badge
  let workerBadgeText = liveVer ? `Worker: v${liveVer}` : 'Worker: ?';
  let workerBadgeTone: DeployProgressEvaluation['workerBadgeTone'] = liveVer ? 'idle' : 'warn';
  if (workerAdvanced && !scriptAheadOfWorker) {
    workerBadgeText = `Worker: v${liveVer} ✓`;
    workerBadgeTone = 'success';
  } else if (scriptAheadOfWorker) {
    workerBadgeText = watching || ciRunning ? `Worker: v${liveVer} ⏳` : `Worker: v${liveVer} (behind)`;
    workerBadgeTone = watching || ciRunning ? 'info' : 'warn';
  } else if ((watching || ciRunning) && liveVer) {
    workerBadgeTone = 'info';
  } else if (!watching && !ciRunning && liveVer && pubVer && compareVersions(liveVer, pubVer) === 0) {
    workerBadgeText = `Worker: v${liveVer} ✓`;
    workerBadgeTone = 'success';
  } else if (!watching && workerAheadOfPublished) {
    workerBadgeText = `Worker: v${liveVer} ✓`;
    workerBadgeTone = 'success';
  }

  // 3. Published Userscript badge
  let hudBadgeText = pubVer ? `HUD: v${pubVer}` : 'HUD: ?';
  let hudBadgeTone: DeployProgressEvaluation['hudBadgeTone'] = pubVer ? 'idle' : 'warn';
  if (hasNewPublishedScript) {
    hudBadgeText = `HUD: ⬆ v${pubVer}`;
    hudBadgeTone = 'warn';
  } else if (workerAheadOfPublished) {
    hudBadgeText = watching ? `HUD: v${pubVer} ⏳` : `HUD: v${pubVer} (behind)`;
    hudBadgeTone = watching ? 'info' : 'warn';
  } else if (pubVer && runVer && compareVersions(pubVer, runVer) === 0) {
    hudBadgeText = `HUD: v${pubVer} ✓`;
    hudBadgeTone = 'success';
  }

  const actionsUnavailable = actionsAccess === 'unavailable' && Boolean(actionsError);
  const hasAttentionState = Boolean(
    hasNewPublishedScript || ciStuck || actionsUnavailable || scriptAheadOfWorker || workerAheadOfPublished,
  );
  let compactBadgeText = 'Deploy: idle';
  let compactBadgeTone: DeployProgressEvaluation['compactBadgeTone'] = 'idle';
  if (hasNewPublishedScript && pubVer) {
    compactBadgeText = `Deploy: ⬆ v${pubVer}`;
    compactBadgeTone = 'warn';
  } else if (ciStuck) {
    compactBadgeText = `Deploy: CI ${ciElapsedMin}m ⏳`;
    compactBadgeTone = 'warn';
  } else if (watching || ciRunning) {
    compactBadgeText = actionsUnavailable ? 'Deploy: CI n/a' : 'Deploy: watching';
    compactBadgeTone = actionsUnavailable ? 'warn' : 'info';
  } else if (workerAheadOfPublished || scriptAheadOfWorker) {
    compactBadgeText = 'Deploy: skew ⚠';
    compactBadgeTone = 'warn';
  } else if (actionsUnavailable) {
    compactBadgeText = 'Deploy: CI n/a';
    compactBadgeTone = 'warn';
  } else if (
    liveVer &&
    runVer &&
    compareVersions(liveVer, runVer) === 0 &&
    (!pubVer || compareVersions(pubVer, liveVer) === 0)
  ) {
    compactBadgeText = 'Deploy: sync ✓';
    compactBadgeTone = 'success';
  }
  const baseEval = {
    compactBadgeText,
    compactBadgeTone,
    ciBadgeText,
    ciBadgeTone,
    workerBadgeText,
    workerBadgeTone,
    hudBadgeText,
    hudBadgeTone,
    hasNewPublishedScript,
  };

  // 4. Overall phase & summary
  if (ciFailed && (!watching || runMatchesMerge || !mergeCommitOid)) {
    const stepSuffix = ciRun?.failedStepName ? ` at "${ciRun.failedStepName}"` : '';
    return {
      ...baseEval,
      phase: 'failed',
      compactBadgeText: 'Deploy: failed',
      compactBadgeTone: 'error',
      summaryMessage: `❌ Release workflow failed${stepSuffix}. Open Actions log to inspect.`,
      shouldStopPolling: true,
      shouldAutoExpand: true,
    };
  }

  if (watching) {
    if (!ciRunning && workerAdvanced && scriptAdvanced && scriptCaughtUpToWorker) {
      return {
        ...baseEval,
        phase: 'ready',
        compactBadgeText: hasNewPublishedScript && pubVer ? `Deploy: ⬆ v${pubVer}` : 'Deploy: sync ✓',
        compactBadgeTone: hasNewPublishedScript && pubVer ? 'warn' : 'success',
        summaryMessage: hasNewPublishedScript
          ? `✅ Worker v${liveVer} is live & HUD v${pubVer} is ready to install!`
          : `✅ Self-deploy complete — Worker & HUD v${liveVer} are live and in sync!`,
        shouldStopPolling: true,
        shouldAutoExpand: true,
      };
    }

    if (workerAdvanced && (!scriptAdvanced || !scriptCaughtUpToWorker)) {
      return {
        ...baseEval,
        phase: 'watching',
        summaryMessage: `✅ Worker v${liveVer} live · ⏳ waiting for GitHub Release asset…`,
        shouldStopPolling: false,
        shouldAutoExpand: hasAttentionState,
      };
    }

    if (ciSucceeded && runMatchesMerge && liveVer && (!pubVer || compareVersions(pubVer, liveVer) <= 0)) {
      const canConcludeNoBump =
        expectedBump === 'none' ||
        ((!expectedBump || expectedBump === 'auto') && (postCiStablePolls ?? 0) >= POST_CI_NO_BUMP_GRACE_POLLS);
      if (canConcludeNoBump) {
        return {
          ...baseEval,
          phase: 'ready',
          compactBadgeText: 'Deploy: sync ✓',
          compactBadgeTone: 'success',
          workerBadgeText: `Worker: v${liveVer} ✓`,
          workerBadgeTone: 'success',
          summaryMessage: `✅ CI deploy finished — Worker v${liveVer} live (no version bump).`,
          shouldStopPolling: true,
          shouldAutoExpand: true,
        };
      }
      return {
        ...baseEval,
        phase: 'watching',
        summaryMessage: `⚙️ CI finished — waiting for Worker v${liveVer} & userscript CDN propagation…`,
        shouldStopPolling: false,
        shouldAutoExpand: hasAttentionState,
      };
    }

    const detail = ciStuck
      ? `⚠️ GitHub Actions has been running for ${ciElapsedMin}m (Worker deploy may be stuck) — open Logs ↗.`
      : ciRunning && scriptAheadOfWorker
        ? `⚙️ HUD v${pubVer} published — waiting for Worker v${liveVer} → v${pubVer} deploy…`
        : ciRunning
          ? '⚙️ GitHub Actions building bundle & deploying Edge Worker…'
          : ciSucceeded && scriptAheadOfWorker
            ? `⏳ Userscript v${pubVer} published — waiting for Worker v${liveVer} → v${pubVer}…`
            : actionsUnavailable
              ? `⏳ Watching Worker /health & userscript (CI API unavailable)…`
              : '⏳ Waiting for GitHub Actions release-and-deploy…';

    return {
      ...baseEval,
      phase: 'watching',
      summaryMessage: detail,
      shouldStopPolling: false,
      shouldAutoExpand: hasAttentionState,
    };
  }

  // Non-polling (manual / idle snapshot)
  if (ciRunning) {
    const runningSummary = ciStuck
      ? `⚠️ GitHub Actions has been running for ${ciElapsedMin}m (Worker deploy may be stuck) — open Logs ↗.`
      : scriptAheadOfWorker
        ? `⚙️ HUD v${pubVer} published — waiting for Worker v${liveVer} → v${pubVer} deploy…`
        : workerAheadOfPublished
          ? `⚙️ Worker v${liveVer} is live while CI finishes building/publishing HUD (currently v${pubVer})…`
          : '⚙️ GitHub Actions release-and-deploy is currently running…';
    return {
      ...baseEval,
      phase: 'watching',
      summaryMessage: runningSummary,
      shouldStopPolling: false,
      shouldAutoExpand: hasAttentionState,
    };
  }

  let idleSummary = 'Self-dev monitor active (auto-tracks after Merge into main).';
  if (hasNewPublishedScript && liveVer && pubVer && compareVersions(liveVer, pubVer) === 0) {
    idleSummary = `✅ Worker v${liveVer} is live — HUD v${pubVer} ready to install.`;
  } else if (hasNewPublishedScript && pubVer) {
    idleSummary = `⬆ HUD v${pubVer} is ready to install${liveVer ? ` (Worker: v${liveVer})` : ''}.`;
  } else if (workerAheadOfPublished) {
    idleSummary = `⏳ Worker v${liveVer} is live, but published HUD is still v${pubVer} (CDN cache lag or release bundle missing — click ↻).`;
  } else if (scriptAheadOfWorker) {
    idleSummary = `⚠️ Userscript v${pubVer} is ahead of live Worker v${liveVer} (deploy still running or skipped).`;
  } else if (
    liveVer &&
    runVer &&
    compareVersions(liveVer, runVer) === 0 &&
    (!pubVer || compareVersions(pubVer, liveVer) === 0)
  ) {
    const shortSha = ciRun?.headSha ? ciRun.headSha.trim().slice(0, 7) : '';
    idleSummary = shortSha
      ? `✅ Self-deploy in sync (Worker & HUD v${liveVer} · CI @${shortSha}).`
      : `✅ Self-deploy in sync (Worker & HUD v${liveVer}).`;
  } else if (actionsUnavailable) {
    idleSummary = actionsError!;
  }

  const readyNow = Boolean(hasNewPublishedScript && liveVer && pubVer && compareVersions(liveVer, pubVer) === 0);
  return {
    ...baseEval,
    phase: readyNow ? 'ready' : 'idle',
    summaryMessage: idleSummary,
    shouldStopPolling: true,
    shouldAutoExpand: readyNow || hasAttentionState,
  };
}

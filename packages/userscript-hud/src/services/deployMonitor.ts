/**
 * Self-hosting deploy monitor logic for `alexanderpeschkaGit/githubgeminibridge`.
 * Pure state-evaluation & scoping helpers kept separate from Shadow-DOM wiring
 * so the rollout state machine is deterministically testable in Node.
 */

import type { MergeBumpKind, WorkflowRunSummary } from '../types';
import { formatFullRepoName } from './storage';
import { compareVersions } from './updateChecker';

export const SELF_BRIDGE_REPO_SLUG = 'alexanderpeschkaGit/githubgeminibridge';
export const DEPLOY_POLL_INTERVAL_MS = 8_000;
export const DEPLOY_INITIAL_DELAY_MS = 2_500;
export const DEPLOY_MAX_POLLS = 45; // ~6 minutes ceiling (exceeds 5m raw.githubusercontent.com branch cache)
export const POST_CI_NO_BUMP_GRACE_POLLS = 2;

export type DeployMonitorPhase = 'idle' | 'watching' | 'ready' | 'failed' | 'timeout';

export interface DeployProgressInput {
  ciRun: WorkflowRunSummary | null;
  actionsAccess?: 'ok' | 'public_fallback' | 'unavailable';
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
}

export interface DeployProgressEvaluation {
  phase: DeployMonitorPhase;
  ciBadgeText: string;
  ciBadgeTone: 'idle' | 'info' | 'success' | 'warn' | 'error';
  workerBadgeText: string;
  workerBadgeTone: 'idle' | 'info' | 'success' | 'warn' | 'error';
  hudBadgeText: string;
  hudBadgeTone: 'idle' | 'info' | 'success' | 'warn' | 'error';
  summaryMessage: string;
  shouldStopPolling: boolean;
  hasNewPublishedScript: boolean;
}

/** True only when the active HUD repository is this bridge repo itself. */
export function isSelfBridgeRepo(repo: string | undefined, owner?: string): boolean {
  const full = formatFullRepoName(repo || '', owner || '').trim().toLowerCase();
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
  } = input;

  const liveVer = (liveWorkerVersion || '').trim();
  const pubVer = (publishedScriptVersion || '').trim();
  const runVer = (runningScriptVersion || '').trim();
  const baseWorkerVer = (baselineWorkerVersion || '').trim();
  const baseScriptVer = (baselineScriptVersion || runVer).trim();

  const workerAdvanced = isVersionHigher(liveVer, baseWorkerVer);
  const scriptAdvanced = isVersionHigher(pubVer, baseScriptVer);
  const hasNewPublishedScript = isVersionHigher(pubVer, runVer);
  const scriptCaughtUpToWorker = Boolean(
    pubVer && liveVer && compareVersions(pubVer, liveVer) >= 0
  );

  const runMatchesMerge = Boolean(
    mergeCommitOid &&
      ciRun?.headSha &&
      ciRun.headSha.toLowerCase().startsWith(mergeCommitOid.slice(0, 7).toLowerCase())
  );
  const ciCompleted = ciRun?.status === 'completed';
  const ciSucceeded = ciCompleted && ciRun?.conclusion === 'success';
  const ciFailed = ciCompleted && isCiFailure(ciRun?.conclusion);
  const ciRunning = Boolean(ciRun && !ciCompleted);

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
    ciBadgeText = ciRun?.status === 'queued' ? 'CI: queued' : 'CI: running';
    ciBadgeTone = 'info';
  } else if (ciSucceeded) {
    ciBadgeText = 'CI: passed';
    ciBadgeTone = 'success';
  } else if (watching) {
    ciBadgeText = 'CI: waiting';
    ciBadgeTone = 'info';
  }

  const workerAheadOfPublished = Boolean(
    liveVer && pubVer && compareVersions(liveVer, pubVer) > 0
  );

  // 2. Live Worker badge
  let workerBadgeText = liveVer ? `Worker: v${liveVer}` : 'Worker: ?';
  let workerBadgeTone: DeployProgressEvaluation['workerBadgeTone'] = liveVer ? 'idle' : 'warn';
  if (workerAdvanced) {
    workerBadgeText = `Worker: v${liveVer} ✓`;
    workerBadgeTone = 'success';
  } else if (watching && liveVer) {
    workerBadgeTone = 'info';
  } else if (!watching && liveVer && pubVer && compareVersions(liveVer, pubVer) === 0) {
    workerBadgeTone = 'success';
  } else if (!watching && workerAheadOfPublished) {
    workerBadgeText = `Worker: v${liveVer} ✓`;
    workerBadgeTone = 'success';
  } else if (!watching && liveVer && pubVer && compareVersions(pubVer, liveVer) > 0) {
    workerBadgeTone = 'warn';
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

  // 4. Overall phase & summary
  if (ciFailed && (!watching || runMatchesMerge || !mergeCommitOid)) {
    const stepSuffix = ciRun?.failedStepName ? ` at "${ciRun.failedStepName}"` : '';
    return {
      phase: 'failed',
      ciBadgeText,
      ciBadgeTone,
      workerBadgeText,
      workerBadgeTone,
      hudBadgeText,
      hudBadgeTone,
      summaryMessage: `❌ Release workflow failed${stepSuffix}. Open Actions log to inspect.`,
      shouldStopPolling: true,
      hasNewPublishedScript,
    };
  }

  if (watching) {
    if (!ciRunning && workerAdvanced && scriptAdvanced && scriptCaughtUpToWorker) {
      return {
        phase: 'ready',
        ciBadgeText,
        ciBadgeTone,
        workerBadgeText,
        workerBadgeTone,
        hudBadgeText,
        hudBadgeTone,
        summaryMessage: `✅ Worker v${liveVer} is live & HUD v${pubVer} is ready to install!`,
        shouldStopPolling: true,
        hasNewPublishedScript,
      };
    }

    if (workerAdvanced && (!scriptAdvanced || !scriptCaughtUpToWorker)) {
      return {
        phase: 'watching',
        ciBadgeText,
        ciBadgeTone,
        workerBadgeText,
        workerBadgeTone,
        hudBadgeText,
        hudBadgeTone,
        summaryMessage: `✅ Worker v${liveVer} live · ⏳ waiting for raw.githubusercontent.com userscript CDN…`,
        shouldStopPolling: false,
        hasNewPublishedScript,
      };
    }

    if (ciSucceeded && runMatchesMerge && liveVer && (!pubVer || compareVersions(pubVer, liveVer) <= 0)) {
      const canConcludeNoBump =
        expectedBump === 'none' ||
        ((!expectedBump || expectedBump === 'auto') &&
          (postCiStablePolls ?? 0) >= POST_CI_NO_BUMP_GRACE_POLLS);
      if (canConcludeNoBump) {
        return {
          phase: 'ready',
          ciBadgeText,
          ciBadgeTone,
          workerBadgeText: `Worker: v${liveVer} ✓`,
          workerBadgeTone: 'success',
          hudBadgeText,
          hudBadgeTone,
          summaryMessage: `✅ CI deploy finished — Worker v${liveVer} live (no version bump).`,
          shouldStopPolling: true,
          hasNewPublishedScript,
        };
      }
      return {
        phase: 'watching',
        ciBadgeText,
        ciBadgeTone,
        workerBadgeText,
        workerBadgeTone,
        hudBadgeText,
        hudBadgeTone,
        summaryMessage: `⚙️ CI finished — waiting for Worker v${liveVer} & userscript CDN propagation…`,
        shouldStopPolling: false,
        hasNewPublishedScript,
      };
    }

    const detail = ciRunning
      ? '⚙️ GitHub Actions building bundle & deploying Edge Worker…'
      : ciSucceeded && pubVer && liveVer && compareVersions(pubVer, liveVer) > 0
        ? `⏳ Userscript v${pubVer} published — waiting for Worker v${liveVer} → v${pubVer}…`
        : actionsAccess === 'unavailable' && actionsError
          ? `⏳ Watching Worker /health & userscript (CI API unavailable)…`
          : '⏳ Waiting for GitHub Actions release-and-deploy…';

    return {
      phase: 'watching',
      ciBadgeText,
      ciBadgeTone,
      workerBadgeText,
      workerBadgeTone,
      hudBadgeText,
      hudBadgeTone,
      summaryMessage: detail,
      shouldStopPolling: false,
      hasNewPublishedScript,
    };
  }

  // Non-polling (manual / idle snapshot)
  let idleSummary = 'Self-dev monitor active (auto-tracks after Merge into main).';
  if (ciRunning) {
    idleSummary = workerAheadOfPublished
      ? `⚙️ Worker v${liveVer} is live while CI finishes building/publishing HUD (currently v${pubVer})…`
      : '⚙️ GitHub Actions release-and-deploy is currently running…';
  } else if (hasNewPublishedScript && liveVer && pubVer && compareVersions(liveVer, pubVer) === 0) {
    idleSummary = `✅ Worker v${liveVer} is live — HUD v${pubVer} ready to install.`;
  } else if (hasNewPublishedScript && pubVer) {
    idleSummary = `⬆ HUD v${pubVer} is ready to install${liveVer ? ` (Worker: v${liveVer})` : ''}.`;
  } else if (workerAheadOfPublished) {
    idleSummary = `⏳ Worker v${liveVer} is live, but published HUD is still v${pubVer} (CDN cache lag or release bundle missing — click ↻).`;
  } else if (liveVer && pubVer && compareVersions(pubVer, liveVer) > 0) {
    idleSummary = `⚠️ Userscript v${pubVer} is ahead of live Worker v${liveVer} (deploy still running or skipped).`;
  } else if (
    liveVer &&
    runVer &&
    compareVersions(liveVer, runVer) === 0 &&
    (!pubVer || compareVersions(pubVer, liveVer) === 0)
  ) {
    idleSummary = `✅ Self-deploy in sync (Worker & HUD v${liveVer}).`;
  } else if (actionsAccess === 'unavailable' && actionsError) {
    idleSummary = actionsError;
  }

  return {
    phase: hasNewPublishedScript && liveVer && pubVer && compareVersions(liveVer, pubVer) === 0 ? 'ready' : 'idle',
    ciBadgeText,
    ciBadgeTone,
    workerBadgeText,
    workerBadgeTone,
    hudBadgeText,
    hudBadgeTone,
    summaryMessage: idleSummary,
    shouldStopPolling: true,
    hasNewPublishedScript,
  };
}

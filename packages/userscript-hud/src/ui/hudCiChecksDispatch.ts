/**
 * Dispatch cycle, mutable poll state bag, workflow template queueing, and CI repair prompt
 * helpers extracted from `hudCiChecks.ts`.
 * Zero runtime imports from `hudStylesAndDom.ts` and zero `innerHTML`.
 */

import type { GeminiPatchPayload, HudConfig, HudState, WorkflowRunSummary } from '../types';
import { injectPromptText } from '../dom/injector';
import { requestCiChecks } from '../services/workerClient';
import {
  CI_FAILURE_PROMPT_HEADER_PREFIX,
  buildBridgeChecksWorkflowPatchPayload,
  buildCiFailureRepairPrompt,
  type CiCheckMonitorPhase,
} from '../services/ciChecksMonitor';
import {
  buildCiDispatchChecks,
  resolveCiActiveBranch,
  resolveCiActiveRepo,
  resolveCiKnownBranchOid,
  setCiMessage,
  setCiStatusTooltip,
  setCiWorkflowHighlight,
  type HudCiChecksDomRefs,
} from './hudCiChecksDom';
import type { HudDomElements } from './hudDomTypes';

export interface HudCiPollState {
  polling: boolean;
  pollTimer: ReturnType<typeof setTimeout> | null;
  pollCount: number;
  inFlight: boolean;
  cycleToken: number;
  activeRunUrl: string;
  baselineBranchHeadOid: string;
  dispatchedHeadSha: string;
  baselineRunId: number | undefined;
  dispatchedAt: string;
  trackedBranch: string;
  trackedRepo: string;
  lastRunsEtag: string;
  lastRun: WorkflowRunSummary | null;
  lastFailedStepName: string;
  lastFailureLogExcerpt: string;
  lastFailedHeadSha: string;
  activeRunKey: string;
  runSeq: number;
  currentAutoExpandKey: string;
  suppressedAutoExpandKey: string;
}

export function createInitialCiPollState(): HudCiPollState {
  return {
    polling: false,
    pollTimer: null,
    pollCount: 0,
    inFlight: false,
    cycleToken: 0,
    activeRunUrl: '',
    baselineBranchHeadOid: '',
    dispatchedHeadSha: '',
    baselineRunId: undefined,
    dispatchedAt: '',
    trackedBranch: '',
    trackedRepo: '',
    lastRunsEtag: '',
    lastRun: null,
    lastFailedStepName: '',
    lastFailureLogExcerpt: '',
    lastFailedHeadSha: '',
    activeRunKey: '',
    runSeq: 0,
    currentAutoExpandKey: '',
    suppressedAutoExpandKey: '',
  };
}

export function clearCiPollTimer(pollState: HudCiPollState): void {
  if (pollState.pollTimer !== null) {
    clearTimeout(pollState.pollTimer);
    pollState.pollTimer = null;
  }
}

export function clearCiDispatchState(pollState: HudCiPollState): void {
  pollState.dispatchedHeadSha = '';
  pollState.baselineRunId = undefined;
  pollState.dispatchedAt = '';
  pollState.activeRunKey = '';
}

export function clearCiRunCache(pollState: HudCiPollState): void {
  pollState.lastRunsEtag = '';
  pollState.lastRun = null;
}

export interface ExecuteCiDispatchContext {
  dom: HudDomElements;
  config: HudConfig;
  state: HudState;
  domRefs: HudCiChecksDomRefs;
  pollState: HudCiPollState;
  fetchCi: typeof requestCiChecks;
  initialDelayMs: number;
  maybeAutoExpand: (eventKey: string) => void;
  applyPhaseStyle: (phase: CiCheckMonitorPhase) => void;
  scheduleNextPoll: (delayMs: number) => void;
}

export async function executeCiDispatchCycle(ctx: ExecuteCiDispatchContext): Promise<void> {
  const { dom, config, state, domRefs, pollState, fetchCi, initialDelayMs } = ctx;
  const { ciPill, runBtn, checkBtn, templateBtn, repairBtn } = domRefs;

  if (!config.workerSecret) {
    const warnMsg = '⚠️ Set your Worker Secret before triggering GitHub Actions checks.';
    setCiMessage(domRefs, warnMsg);
    setCiStatusTooltip(ciPill, warnMsg);
    ctx.maybeAutoExpand('no-secret');
    return;
  }

  clearCiPollTimer(pollState);
  pollState.polling = false;
  clearCiDispatchState(pollState);
  clearCiRunCache(pollState);
  pollState.cycleToken += 1;
  const token = pollState.cycleToken;
  pollState.inFlight = true;
  runBtn.disabled = true;
  checkBtn.disabled = true;
  repairBtn.style.display = 'none';
  setCiWorkflowHighlight(templateBtn, false);

  const repo = resolveCiActiveRepo(dom, config);
  const branch = resolveCiActiveBranch(dom, config);
  pollState.runSeq += 1;
  const runKey = `dispatch:${repo}:${branch}:${pollState.runSeq}`;
  pollState.activeRunKey = runKey;
  pollState.suppressedAutoExpandKey = '';
  ctx.maybeAutoExpand(runKey);

  ciPill.className = 'hud-deploy-pill info';
  ciPill.textContent = 'CI: dispatching';
  const dispatchingMsg = `⏳ Triggering GitHub Actions checks on ${branch}…`;
  setCiMessage(domRefs, dispatchingMsg);
  setCiStatusTooltip(ciPill, dispatchingMsg);

  try {
    const res = await fetchCi(config, {
      action: 'dispatch',
      repo,
      branch,
      checks: buildCiDispatchChecks(config),
    });
    if (token !== pollState.cycleToken) return;

    if (res.status !== 'DISPATCHED') {
      pollState.activeRunKey = '';
      ciPill.className = 'hud-deploy-pill warn';
      ciPill.textContent = res.workflowMissing ? 'CI: no workflow' : 'CI: error';
      const errMsg = `❌ ${res.errorMessage || 'Could not dispatch GitHub Actions checks.'}`;
      setCiMessage(domRefs, errMsg);
      setCiStatusTooltip(ciPill, errMsg);
      setCiWorkflowHighlight(templateBtn, Boolean(res.workflowMissing));
      ctx.applyPhaseStyle(res.workflowMissing ? 'warn' : 'idle');
      ctx.maybeAutoExpand(res.workflowMissing ? `missing-wf:${branch}` : `dispatch-err:${branch}`);
      return;
    }

    pollState.trackedRepo = repo;
    pollState.trackedBranch = branch;
    pollState.baselineBranchHeadOid = res.latestBranchHeadOid || resolveCiKnownBranchOid(dom, config, state, branch);
    pollState.dispatchedHeadSha = pollState.baselineBranchHeadOid;
    pollState.baselineRunId = typeof res.baselineRunId === 'number' ? res.baselineRunId : undefined;
    pollState.dispatchedAt = typeof res.dispatchedAt === 'string' ? res.dispatchedAt : '';
    pollState.polling = true;
    pollState.pollCount = 0;
    ciPill.className = 'hud-deploy-pill info';
    ciPill.textContent = 'CI: queued';
    const queuedMsg = res.coverageWarning
      ? `🚀 Dispatched legacy checks on ${branch} — ⚠️ ${res.coverageWarning}`
      : `🚀 Dispatched checks on ${branch} — watching GitHub Actions…`;
    setCiMessage(domRefs, queuedMsg);
    if (res.coverageWarning) {
      setCiWorkflowHighlight(templateBtn, true);
    }
    setCiStatusTooltip(ciPill, queuedMsg);
    ctx.maybeAutoExpand(runKey);
    ctx.applyPhaseStyle('running');
    ctx.scheduleNextPoll(initialDelayMs);
  } catch (err: any) {
    if (token !== pollState.cycleToken) return;
    pollState.activeRunKey = '';
    ciPill.className = 'hud-deploy-pill error';
    ciPill.textContent = 'CI: error';
    const errMsg = `❌ Dispatch error: ${err?.message || String(err)}`;
    setCiMessage(domRefs, errMsg);
    setCiStatusTooltip(ciPill, errMsg);
    ctx.applyPhaseStyle('idle');
    ctx.maybeAutoExpand(`dispatch-err:${branch}`);
  } finally {
    if (token === pollState.cycleToken) {
      pollState.inFlight = false;
      runBtn.disabled = false;
      checkBtn.disabled = false;
    }
  }
}

export function handleCiTemplateQueueClick(
  domRefs: HudCiChecksDomRefs,
  pollState: HudCiPollState,
  onQueueWorkflowPatch: ((payload: GeminiPatchPayload) => void) | undefined,
  maybeAutoExpand: (eventKey: string) => void,
): void {
  onQueueWorkflowPatch?.(buildBridgeChecksWorkflowPatchPayload());
  setCiWorkflowHighlight(domRefs.templateBtn, false);
  const queuedMsg =
    '📋 Added .github/workflows/bridge-checks.yml to Harvested Patches — click "⚡ Apply All" to commit.';
  setCiMessage(domRefs, queuedMsg);
  setCiStatusTooltip(domRefs.ciPill, queuedMsg);
  pollState.suppressedAutoExpandKey = '';
  maybeAutoExpand('workflow-template');
}

export interface CiRepairClickContext {
  dom: HudDomElements;
  config: HudConfig;
  domRefs: HudCiChecksDomRefs;
  pollState: HudCiPollState;
  injectFn: typeof injectPromptText;
  updateState: (partial: Partial<HudState>) => void;
}

export function handleCiRepairPromptClick(ctx: CiRepairClickContext): void {
  const prompt = buildCiFailureRepairPrompt({
    repo: resolveCiActiveRepo(ctx.dom, ctx.config),
    branch: resolveCiActiveBranch(ctx.dom, ctx.config),
    headSha: ctx.pollState.lastFailedHeadSha,
    failedStepName: ctx.pollState.lastFailedStepName,
    failureLogExcerpt: ctx.pollState.lastFailureLogExcerpt,
    runUrl: ctx.pollState.activeRunUrl || undefined,
  });
  if (ctx.injectFn(prompt, false, { replacePrefix: CI_FAILURE_PROMPT_HEADER_PREFIX }) === false) {
    ctx.updateState({
      statusMessage: '⚠️ Could not locate chat prompt input to insert CI repair prompt.',
    });
    return;
  }
  ctx.domRefs.repairBtn.textContent = '✅ CI Repair Prompt Inserted';
  setCiMessage(ctx.domRefs, '🔧 Inserted #solve CI repair prompt into chat composer (review & send).');
}

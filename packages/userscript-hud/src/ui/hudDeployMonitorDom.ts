/**
 * Shadow-DOM builders and pure display/version helpers for the Self-Hosting Deploy Monitor.
 * Built strictly with safe DOM APIs (createHudElement / textContent) for Trusted-Types compliance.
 */

import type { MergeBumpKind, WorkflowRunSummary, WorkerReleaseStatusResponse } from '../types';
import { compareVersions } from '../services/updateChecker';
import {
  isSafeGithubRunUrl,
  type DeployMonitorPhase,
  type DeployProgressEvaluation,
} from '../services/deployMonitor';
import { createHudElement } from './hudStylesAndDom';

export interface HudDeployMonitorDomRefs {
  card: HTMLDivElement;
  toggleBtn: HTMLButtonElement;
  titleEl: HTMLSpanElement;
  infoBtn: HTMLButtonElement;
  summaryPill: HTMLSpanElement;
  openRunBtn: HTMLButtonElement;
  checkBtn: HTMLButtonElement;
  stopBtn: HTMLButtonElement;
  ciPill: HTMLSpanElement;
  workerPill: HTMLSpanElement;
  hudPill: HTMLSpanElement;
  msgEl: HTMLDivElement;
  bodyEl: HTMLDivElement;
}

export interface DeployMonitorState {
  polling: boolean;
  pollTimer: ReturnType<typeof setTimeout> | null;
  pollCount: number;
  inFlight: boolean;
  cycleToken: number;
  activeRunUrl: string;
  mergeCommitOid: string;
  expectedBump: MergeBumpKind | undefined;
  postCiStablePolls: number;
  baselineWorkerVersion: string;
  baselineScriptVersion: string;
  lastLiveWorkerVersion: string;
  lastPublishedScriptVersion: string;
  lastRunsEtag: string;
  lastRun: WorkflowRunSummary | null;
  lastPhase: DeployMonitorPhase;
  currentAutoExpandKey: string;
  suppressedAutoExpandKey: string;
}

export function createDeployMonitorState(): DeployMonitorState {
  return {
    polling: false,
    pollTimer: null,
    pollCount: 0,
    inFlight: false,
    cycleToken: 0,
    activeRunUrl: '',
    mergeCommitOid: '',
    expectedBump: undefined,
    postCiStablePolls: 0,
    baselineWorkerVersion: '',
    baselineScriptVersion: '',
    lastLiveWorkerVersion: '',
    lastPublishedScriptVersion: '',
    lastRunsEtag: '',
    lastRun: null,
    lastPhase: 'idle',
    currentAutoExpandKey: '',
    suppressedAutoExpandKey: '',
  };
}

export function resetDeployTrackingFields(st: DeployMonitorState): void {
  st.mergeCommitOid = '';
  st.expectedBump = undefined;
  st.postCiStablePolls = 0;
  st.baselineWorkerVersion = '';
  st.baselineScriptVersion = '';
  st.lastRunsEtag = '';
  st.lastRun = null;
}

export const DEFAULT_DEPLOY_MSG = 'Self-dev monitor active (auto-tracks after Merge into main).';

export function setDeploySummaryTooltip(summaryPill: HTMLSpanElement, summary: string): void {
  summaryPill.title = summary ? `Self-Deploy status — ${summary}` : 'Self-Deploy status';
}

export function setDeployMessage(refs: Pick<HudDeployMonitorDomRefs, 'msgEl'>, text: string): void {
  const nextText = text || DEFAULT_DEPLOY_MSG;
  const isIdle = !text || nextText === DEFAULT_DEPLOY_MSG;
  refs.msgEl.textContent = nextText;
  refs.msgEl.className = isIdle ? 'hud-deploy-msg is-idle' : 'hud-deploy-msg';
  refs.msgEl.style.display = isIdle ? 'none' : 'block';
}

export function applyDeployExpandedState(
  bodyEl: HTMLDivElement,
  toggleBtn: HTMLButtonElement,
  expanded: boolean,
): void {
  bodyEl.className = expanded ? 'hud-deploy-body' : 'hud-deploy-body collapsed';
  toggleBtn.textContent = expanded ? '▾' : '▸';
  toggleBtn.setAttribute('aria-expanded', String(expanded));
}

export function buildHudDeployMonitorDom(slot: HTMLElement): HudDeployMonitorDomRefs {
  const card = createHudElement('div', 'hud-deploy-monitor idle');
  const topRow = createHudElement('div', 'hud-deploy-header');
  const titleCluster = createHudElement('div', 'hud-deploy-title-cluster');

  const toggleBtn = createHudElement('button', 'hud-deploy-toggle-btn', '▸');
  toggleBtn.type = 'button';
  toggleBtn.title = 'Expand or collapse Self-Deploy monitor details';
  toggleBtn.setAttribute('aria-label', 'Toggle Self-Deploy monitor details');
  toggleBtn.setAttribute('aria-expanded', 'false');

  const titleEl = createHudElement('span', 'hud-deploy-title', '🛰️ Self-Deploy');
  titleEl.title = 'Self-Deploy Monitor: tracks GitHub Actions release, live Edge Worker /health, and published userscript';

  const infoBtn = createHudElement('button', 'hud-info-sign', 'i');
  infoBtn.type = 'button';
  infoBtn.title = DEFAULT_DEPLOY_MSG;
  infoBtn.setAttribute('aria-label', DEFAULT_DEPLOY_MSG);

  const controls = createHudElement('div', 'hud-deploy-controls');
  const summaryPill = createHudElement('span', 'hud-deploy-pill idle', 'Deploy: idle');
  setDeploySummaryTooltip(summaryPill, DEFAULT_DEPLOY_MSG);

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

  titleCluster.appendChild(toggleBtn);
  titleCluster.appendChild(titleEl);
  titleCluster.appendChild(infoBtn);
  controls.appendChild(summaryPill);
  controls.appendChild(checkBtn);
  controls.appendChild(stopBtn);
  topRow.appendChild(titleCluster);
  topRow.appendChild(controls);

  const pillsRowContainer = createHudElement('div', 'hud-deploy-pills-row');
  const pillsRow = createHudElement('div', 'hud-deploy-pills');
  const ciPill = createHudElement('span', 'hud-deploy-pill idle', 'CI: idle');
  ciPill.title = 'GitHub Actions release-and-deploy workflow status';
  const workerPill = createHudElement('span', 'hud-deploy-pill idle', 'Worker: —');
  workerPill.title = 'Live Cloudflare Edge Worker /health version';
  const hudPill = createHudElement('span', 'hud-deploy-pill idle', 'HUD: —');
  hudPill.title = 'Published GitHub Release userscript version vs running version';
  pillsRow.appendChild(ciPill);
  pillsRow.appendChild(workerPill);
  pillsRow.appendChild(hudPill);
  pillsRowContainer.appendChild(pillsRow);
  pillsRowContainer.appendChild(openRunBtn);

  const msgEl = createHudElement('div', 'hud-deploy-msg is-idle', DEFAULT_DEPLOY_MSG);
  msgEl.style.display = 'none';
  const bodyEl = createHudElement('div', 'hud-deploy-body collapsed');
  bodyEl.appendChild(pillsRowContainer);
  bodyEl.appendChild(msgEl);

  card.appendChild(topRow);
  card.appendChild(bodyEl);
  slot.textContent = '';
  slot.appendChild(card);

  return {
    card,
    toggleBtn,
    titleEl,
    infoBtn,
    summaryPill,
    openRunBtn,
    checkBtn,
    stopBtn,
    ciPill,
    workerPill,
    hudPill,
    msgEl,
    bodyEl,
  };
}

export function applyDeployCardAppearance(
  refs: HudDeployMonitorDomRefs,
  phase: DeployMonitorPhase,
  polling: boolean,
  pollCount: number,
  maxPolls: number,
): void {
  refs.card.className = `hud-deploy-monitor ${phase}`;
  refs.stopBtn.style.display = polling ? 'inline-flex' : 'none';
  refs.titleEl.textContent = polling ? `🛰️ Self-Deploy (${pollCount}/${maxPolls})` : '🛰️ Self-Deploy';
}

export function applyDeployEvalPills(refs: HudDeployMonitorDomRefs, evalResult: DeployProgressEvaluation): void {
  refs.summaryPill.className = `hud-deploy-pill ${evalResult.compactBadgeTone}`;
  refs.summaryPill.textContent = evalResult.compactBadgeText;
  setDeploySummaryTooltip(refs.summaryPill, evalResult.summaryMessage);
  refs.ciPill.className = `hud-deploy-pill ${evalResult.ciBadgeTone}`;
  refs.ciPill.textContent = evalResult.ciBadgeText;
  refs.workerPill.className = `hud-deploy-pill ${evalResult.workerBadgeTone}`;
  refs.workerPill.textContent = evalResult.workerBadgeText;
  refs.hudPill.className = `hud-deploy-pill ${evalResult.hudBadgeTone}`;
  refs.hudPill.textContent = evalResult.hudBadgeText;
  setDeployMessage(refs, evalResult.summaryMessage);
}

export function applyDeployStartingPills(
  refs: HudDeployMonitorDomRefs,
  options: { ciText: string; workerText: string; hudText: string; message: string; compactText?: string },
): void {
  refs.summaryPill.className = 'hud-deploy-pill info';
  refs.summaryPill.textContent = options.compactText || 'Deploy: watching';
  setDeploySummaryTooltip(refs.summaryPill, options.message);
  refs.ciPill.className = 'hud-deploy-pill info';
  refs.ciPill.textContent = options.ciText;
  refs.workerPill.className = 'hud-deploy-pill info';
  refs.workerPill.textContent = options.workerText;
  refs.hudPill.className = 'hud-deploy-pill info';
  refs.hudPill.textContent = options.hudText;
  setDeployMessage(refs, options.message);
}

export function initDeployTrackingState(
  st: DeployMonitorState,
  refs: HudDeployMonitorDomRefs,
  params: {
    mergeCommitOid: string;
    expectedBump: MergeBumpKind | undefined;
    baselineWorkerVersion: string;
    baselineScriptVersion: string;
    ciText: string;
    workerText: string;
    hudText: string;
    message: string;
  },
): void {
  st.mergeCommitOid = params.mergeCommitOid;
  st.expectedBump = params.expectedBump;
  st.postCiStablePolls = 0;
  st.baselineWorkerVersion = params.baselineWorkerVersion;
  st.baselineScriptVersion = params.baselineScriptVersion;
  st.pollCount = 0;
  st.polling = true;
  applyDeployStartingPills(refs, params);
}

export function updateDeployRunLink(refs: HudDeployMonitorDomRefs, run: WorkflowRunSummary | null): string {
  const safeUrl = run?.htmlUrl && isSafeGithubRunUrl(run.htmlUrl) ? run.htmlUrl : '';
  refs.openRunBtn.style.display = safeUrl ? 'inline-flex' : 'none';
  return safeUrl;
}

export function openDeployRunUrl(url: string): void {
  if (!url || !isSafeGithubRunUrl(url)) return;
  if (typeof window !== 'undefined' && typeof window.open === 'function') {
    window.open(url, '_blank', 'noopener,noreferrer');
  }
}

export function resolvePublishedScriptVersions(
  scriptRes: PromiseSettledResult<unknown>,
  releaseData: WorkerReleaseStatusResponse | null,
): { publishedScriptVersion: string; publishedScriptCommitSha: string } {
  const cdnScriptVersion =
    scriptRes.status === 'fulfilled' && typeof scriptRes.value === 'string' ? scriptRes.value.trim() : '';
  const apiScriptVersion = (releaseData?.publishedScriptVersion || '').trim();
  const apiScriptCommitSha = (releaseData?.publishedScriptCommitSha || '').trim();
  const useApiScript = Boolean(
    apiScriptVersion && (!cdnScriptVersion || compareVersions(apiScriptVersion, cdnScriptVersion) > 0),
  );
  const publishedScriptVersion = useApiScript ? apiScriptVersion : cdnScriptVersion;
  const publishedScriptCommitSha =
    apiScriptVersion &&
    apiScriptCommitSha &&
    (!publishedScriptVersion || compareVersions(apiScriptVersion, publishedScriptVersion) >= 0)
      ? apiScriptCommitSha
      : '';
  return { publishedScriptVersion, publishedScriptCommitSha };
}

export interface DeployCycleSnapshot {
  publishedScriptVersion: string;
  publishedScriptCommitSha: string;
  liveWorkerVersion: string;
  ciRun: WorkflowRunSummary | null;
  effectiveBaseScript: string;
  ciSucceededForMerge: boolean;
}

export function applyDeployCycleSnapshot(
  st: DeployMonitorState,
  releaseData: WorkerReleaseStatusResponse | null,
  healthData: { version?: string } | null,
  scriptRes: PromiseSettledResult<unknown>,
  runningVer: string,
): DeployCycleSnapshot {
  const { publishedScriptVersion, publishedScriptCommitSha } = resolvePublishedScriptVersions(scriptRes, releaseData);
  const liveWorkerVersion = (healthData?.version || releaseData?.workerVersion || '').trim();

  if (liveWorkerVersion) st.lastLiveWorkerVersion = liveWorkerVersion;
  if (publishedScriptVersion) st.lastPublishedScriptVersion = publishedScriptVersion;
  if (releaseData?.status === 'OK') {
    if (typeof releaseData.etag === 'string' && releaseData.etag.trim()) st.lastRunsEtag = releaseData.etag.trim();
    if (releaseData.notModified !== true) st.lastRun = releaseData.run ?? null;
  }
  const ciRun =
    releaseData?.status === 'OK' ? (releaseData.notModified === true ? st.lastRun : (releaseData.run ?? null)) : null;

  const effectiveBaseScript = st.baselineScriptVersion || runningVer;
  const liveAdvanced = Boolean(
    liveWorkerVersion && st.baselineWorkerVersion && compareVersions(liveWorkerVersion, st.baselineWorkerVersion) > 0,
  );
  const scriptAdvanced = Boolean(
    publishedScriptVersion &&
      effectiveBaseScript &&
      compareVersions(publishedScriptVersion, effectiveBaseScript) > 0,
  );
  const ciSucceededForMerge = Boolean(
    st.polling &&
      ciRun?.status === 'completed' &&
      ciRun?.conclusion === 'success' &&
      st.mergeCommitOid &&
      ciRun.headSha &&
      ciRun.headSha.toLowerCase().startsWith(st.mergeCommitOid.slice(0, 7).toLowerCase()) &&
      !liveAdvanced &&
      !scriptAdvanced,
  );

  return {
    publishedScriptVersion,
    publishedScriptCommitSha,
    liveWorkerVersion,
    ciRun,
    effectiveBaseScript,
    ciSucceededForMerge,
  };
}

export function shouldWaitForWorkerDeploy(
  polling: boolean,
  phase: DeployMonitorPhase,
  ciRun: WorkflowRunSummary | null,
  liveWorkerVersion: string,
  publishedScriptVersion: string,
): boolean {
  return Boolean(
    (polling || phase === 'watching') &&
      ciRun &&
      ciRun.status !== 'completed' &&
      liveWorkerVersion &&
      publishedScriptVersion &&
      compareVersions(publishedScriptVersion, liveWorkerVersion) > 0,
  );
}

export function resolveImplicitBaselineScript(
  liveWorkerVersion: string,
  publishedScriptVersion: string,
  runningVer: string,
): string {
  const scriptAheadDuringCi = Boolean(
    liveWorkerVersion && publishedScriptVersion && compareVersions(publishedScriptVersion, liveWorkerVersion) > 0,
  );
  return scriptAheadDuringCi ? liveWorkerVersion : publishedScriptVersion || runningVer;
}

/**
 * Module: ciChecks.ts
 * Implements POST /api/ci-checks:
 * - action === 'dispatch': triggers configurable GitHub Actions workflow_dispatch
 *   (`run_check`, `run_test`, `prettier_mode`: 'off' | 'check' | 'write') with zero
 *   shell-injection risk (strict boolean/enum allowlist).
 * - action === 'status': inspects the latest workflow run on the active branch,
 *   resolves `latestBranchHeadOid` (so the HUD can auto-sync its concurrency OID
 *   when `prettier --write` pushes a formatting commit), and extracts an
 *   ANSI-stripped, token-redacted `failureLogExcerpt` when `includeFailureLogs`
 *   is requested on a failed run.
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import type { CiPrettierMode, WorkerCiChecksRequest, WorkerCiChecksResponse, WorkflowRunSummary } from '../types';
import { parseRepoOwner } from '../utils/github';
import { isRateLimitBody } from '../utils/githubError';
import {
  SAFE_REPO_SEGMENT_PATTERN,
  normalizeBranchName,
  isValidBranchName,
  encodeBranchPath,
  buildGithubRestHeaders,
  extractGithubApiMessage,
} from '../utils/githubRest';
import { selectRelevantRun } from './releaseStatus';

const SAFE_WORKFLOW_FILE_PATTERN = /^[a-zA-Z0-9._-]+\.ya?ml$/;
const SAFE_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const DEFAULT_BRANCH = 'main';
const RATE_LIMIT_MSG = 'GitHub Actions API rate limit reached — wait 30-60 seconds and retry.';
export const DEFAULT_CI_WORKFLOW_FILE = 'bridge-checks.yml';
export const MAX_FAILURE_LOG_CHARS = 4_000;

interface RawWorkflowRun {
  id?: unknown;
  status?: unknown;
  conclusion?: unknown;
  head_sha?: unknown;
  html_url?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
}

interface RawWorkflowJob {
  id?: unknown;
  name?: unknown;
  conclusion?: unknown;
  steps?: Array<{ name?: unknown; conclusion?: unknown }>;
}

function sanitizeGithubHtmlUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const parsed = new URL(rawUrl.trim());
    return parsed.protocol === 'https:' && parsed.hostname === 'github.com' ? parsed.toString() : '';
  } catch {
    return '';
  }
}

function isFailureConclusion(conclusion: string | null | undefined): boolean {
  return conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'cancelled';
}

function isRateLimitedResponse(res: Response, bodyText: string): boolean {
  const rateRemaining = res.headers?.get?.('x-ratelimit-remaining');
  const detail = extractGithubApiMessage(bodyText);
  return rateRemaining === '0' || isRateLimitBody(detail) || isRateLimitBody(bodyText);
}

export function normalizePrettierMode(mode: unknown): CiPrettierMode {
  return mode === 'check' || mode === 'write' ? mode : 'off';
}

/**
 * Strips ANSI escape sequences, leading ISO timestamps, and sensitive credentials
 * from raw GitHub Actions job logs, returning a bounded tail excerpt aligned on
 * line boundaries.
 */
export function sanitizeCiLogExcerpt(rawLog: unknown, maxChars = MAX_FAILURE_LOG_CHARS): string {
  if (typeof rawLog !== 'string' || !rawLog.trim()) return '';
  const cleaned = rawLog
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1B\][^\x07]*\x07/g, '')
    .replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?/gm, '')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GITHUB_PAT]')
    .replace(/\bAIza[0-9A-Za-z_-]{25,}\b/g, '[REDACTED_API_KEY]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED_TOKEN]')
    .trim();

  if (!cleaned) return '';
  const cap = Number.isFinite(maxChars) && maxChars > 200 ? Math.floor(maxChars) : MAX_FAILURE_LOG_CHARS;
  if (cleaned.length <= cap) return cleaned;

  const tail = cleaned.slice(cleaned.length - cap);
  const firstNewline = tail.indexOf('\n');
  const aligned = firstNewline >= 0 && firstNewline < 240 ? tail.slice(firstNewline + 1) : tail;
  return `...[truncated earlier CI log lines]\n${aligned}`;
}

async function fetchLatestBranchHeadOid(
  repoApiBase: string,
  branch: string,
  githubToken: string
): Promise<string | undefined> {
  const refUrl = `${repoApiBase}/git/ref/heads/${encodeBranchPath(branch)}`;
  try {
    let refRes = await fetch(refUrl, { method: 'GET', headers: buildGithubRestHeaders(githubToken) });
    if (refRes.status === 403 && githubToken) {
      const body = await refRes.text().catch(() => '');
      if (!isRateLimitedResponse(refRes, body)) {
        const publicRes = await fetch(refUrl, { method: 'GET', headers: buildGithubRestHeaders() });
        if (publicRes.ok) refRes = publicRes;
      }
    }
    if (!refRes.ok) return undefined;
    const data = (await refRes.json().catch(() => null)) as { object?: { sha?: unknown } } | null;
    const sha = typeof data?.object?.sha === 'string' ? data.object.sha.trim() : '';
    return FULL_SHA_PATTERN.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

async function fetchFailedJobDetails(
  repoApiBase: string,
  runId: number,
  headers: Record<string, string>,
  includeLogs: boolean
): Promise<{ failedStepName?: string; failureLogExcerpt?: string }> {
  try {
    const res = await fetch(`${repoApiBase}/actions/runs/${runId}/jobs?per_page=10`, { method: 'GET', headers });
    if (!res.ok) return {};
    const data = (await res.json().catch(() => null)) as { jobs?: RawWorkflowJob[] } | null;
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    let failedStepName: string | undefined;
    let failedJobId: number | undefined;

    for (const job of jobs) {
      const jobId = typeof job?.id === 'number' && Number.isInteger(job.id) && job.id > 0 ? job.id : undefined;
      const steps = Array.isArray(job?.steps) ? job.steps : [];
      const failedStep = steps.find(
        (s) => typeof s?.conclusion === 'string' && isFailureConclusion(s.conclusion) && typeof s?.name === 'string' && s.name.trim()
      );
      if (failedStep && typeof failedStep.name === 'string') {
        failedStepName = failedStep.name.trim().slice(0, 120);
        failedJobId = jobId;
        break;
      }
      if (typeof job?.conclusion === 'string' && isFailureConclusion(job.conclusion) && typeof job?.name === 'string' && job.name.trim()) {
        failedStepName = job.name.trim().slice(0, 120);
        failedJobId = jobId;
        break;
      }
    }

    let failureLogExcerpt: string | undefined;
    if (includeLogs && failedJobId) {
      try {
        const logRes = await fetch(`${repoApiBase}/actions/jobs/${failedJobId}/logs`, {
          method: 'GET',
          headers,
          redirect: 'follow',
        });
        if (logRes.ok) {
          const rawLog = await logRes.text().catch(() => '');
          const sanitized = sanitizeCiLogExcerpt(rawLog, MAX_FAILURE_LOG_CHARS);
          if (sanitized) failureLogExcerpt = sanitized;
        }
      } catch {
        // Best-effort log fetch
      }
    }

    return {
      ...(failedStepName ? { failedStepName } : {}),
      ...(failureLogExcerpt ? { failureLogExcerpt } : {}),
    };
  } catch {
    return {};
  }
}

function toWorkflowRunSummary(raw: RawWorkflowRun, failedStepName?: string): WorkflowRunSummary | null {
  if (typeof raw?.id !== 'number' || !Number.isInteger(raw.id) || raw.id <= 0) return null;
  const status = typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim() : 'unknown';
  const conclusion = typeof raw.conclusion === 'string' && raw.conclusion.trim() ? raw.conclusion.trim() : null;
  const headSha = typeof raw.head_sha === 'string' ? raw.head_sha.trim() : '';
  const htmlUrl = sanitizeGithubHtmlUrl(raw.html_url);

  return {
    id: raw.id,
    status,
    conclusion,
    headSha,
    htmlUrl,
    ...(typeof raw.created_at === 'string' ? { createdAt: raw.created_at } : {}),
    ...(typeof raw.updated_at === 'string' ? { updatedAt: raw.updated_at } : {}),
    ...(failedStepName ? { failedStepName } : {}),
  };
}

function buildStatusError(
  workflowFile: string,
  branch: string,
  latestBranchHeadOid: string | undefined,
  errorMessage: string
): WorkerCiChecksResponse {
  return {
    status: 'OK',
    actionsAccess: 'unavailable',
    workflowFile,
    branch,
    run: null,
    ...(latestBranchHeadOid ? { latestBranchHeadOid } : {}),
    errorMessage,
  };
}

export async function handleCiChecksRequest(
  req: WorkerCiChecksRequest,
  githubToken: string
): Promise<WorkerCiChecksResponse> {
  if (!req || typeof req !== 'object') return { status: 'ERROR', errorMessage: 'Missing ci-checks request body.' };
  const action = req.action;
  if (action !== 'status' && action !== 'dispatch') {
    return { status: 'ERROR', errorMessage: 'Invalid action. Expected "status" or "dispatch".' };
  }

  const rawRepo = typeof req.repo === 'string' ? req.repo.trim() : '';
  if (!rawRepo) return { status: 'ERROR', errorMessage: 'Missing required field: "repo".' };

  let owner = '';
  let repo = '';
  try {
    ({ owner, repo } = parseRepoOwner(rawRepo));
  } catch (err: any) {
    return { status: 'ERROR', errorMessage: err?.message || 'Invalid repository format.' };
  }
  if (!SAFE_REPO_SEGMENT_PATTERN.test(owner) || !SAFE_REPO_SEGMENT_PATTERN.test(repo)) {
    return { status: 'ERROR', errorMessage: `Invalid repository format "${rawRepo}". Expected "owner/repo".` };
  }

  const branch = typeof req.branch === 'string' && req.branch.trim() ? normalizeBranchName(req.branch) : DEFAULT_BRANCH;
  if (!isValidBranchName(branch)) return { status: 'ERROR', errorMessage: 'Invalid branch name.' };

  const rawWorkflow =
    typeof req.workflowFile === 'string' && req.workflowFile.trim() ? req.workflowFile.trim() : DEFAULT_CI_WORKFLOW_FILE;
  const isAutoWorkflow = action === 'status' && rawWorkflow.toLowerCase() === 'auto';
  if (!isAutoWorkflow && !SAFE_WORKFLOW_FILE_PATTERN.test(rawWorkflow)) {
    return { status: 'ERROR', errorMessage: 'Invalid workflowFile name.' };
  }

  const headSha = typeof req.headSha === 'string' && req.headSha.trim() ? req.headSha.trim() : undefined;
  if (headSha && !SAFE_SHA_PATTERN.test(headSha)) return { status: 'ERROR', errorMessage: 'Invalid headSha format.' };

  const repoApiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  if (action === 'dispatch') {
    const runCheck = req.checks?.runCheck !== false;
    const runTest = req.checks?.runTest !== false;
    const prettierMode = normalizePrettierMode(req.checks?.prettierMode);

    if (!runCheck && !runTest && prettierMode === 'off') {
      return { status: 'ERROR', errorMessage: 'Select at least one check (check, test, or prettier) before running.' };
    }

    const dispatchUrl = `${repoApiBase}/actions/workflows/${encodeURIComponent(rawWorkflow)}/dispatches`;
    try {
      const [dispatchRes, latestBranchHeadOid] = await Promise.all([
        fetch(dispatchUrl, {
          method: 'POST',
          headers: { ...buildGithubRestHeaders(githubToken), 'Content-Type': 'application/json' },
          body: JSON.stringify({
            ref: branch,
            inputs: { run_check: String(runCheck), run_test: String(runTest), prettier_mode: prettierMode },
          }),
        }),
        fetchLatestBranchHeadOid(repoApiBase, branch, githubToken),
      ]);

      if (dispatchRes.status === 204 || dispatchRes.ok) {
        return {
          status: 'DISPATCHED',
          actionsAccess: 'ok',
          dispatched: true,
          workflowFile: rawWorkflow,
          branch,
          ...(latestBranchHeadOid ? { latestBranchHeadOid } : {}),
        };
      }

      const errBody = await dispatchRes.text().catch(() => '');
      const detail = extractGithubApiMessage(errBody);
      if (dispatchRes.status === 403 && isRateLimitedResponse(dispatchRes, errBody)) {
        return { status: 'ERROR', actionsAccess: 'unavailable', errorMessage: RATE_LIMIT_MSG };
      }
      if (dispatchRes.status === 401 || dispatchRes.status === 403) {
        return {
          status: 'ERROR',
          actionsAccess: 'unavailable',
          errorMessage:
            'GitHub Actions workflow dispatch refused (grant "Actions: Read and write" on GITHUB_PAT to trigger checks from the HUD).',
        };
      }
      if (dispatchRes.status === 404) {
        return {
          status: 'ERROR',
          actionsAccess: 'unavailable',
          errorMessage: `Workflow "${rawWorkflow}" not found on ${owner}/${repo}@${branch}. Click "📋 +Workflow" in the HUD to add .github/workflows/${rawWorkflow}.`,
        };
      }
      return {
        status: 'ERROR',
        errorMessage: `GitHub Actions dispatch failed (HTTP ${dispatchRes.status})${detail ? `: ${detail}` : ''}`,
      };
    } catch (err: any) {
      return {
        status: 'ERROR',
        errorMessage: `Failed to dispatch GitHub Actions workflow: ${err?.message || 'Network error'}`,
      };
    }
  }

  // action === 'status'
  const workflowRunsUrl = isAutoWorkflow
    ? `${repoApiBase}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=8`
    : `${repoApiBase}/actions/workflows/${encodeURIComponent(rawWorkflow)}/runs?branch=${encodeURIComponent(branch)}&per_page=8`;
  const fallbackRunsUrl = `${repoApiBase}/actions/runs?branch=${encodeURIComponent(branch)}&per_page=8`;
  const branchHeadPromise = fetchLatestBranchHeadOid(repoApiBase, branch, githubToken);

  try {
    let activeHeaders = buildGithubRestHeaders(githubToken);
    let actionsAccess: 'ok' | 'public_fallback' | 'unavailable' = 'ok';
    let res = await fetch(workflowRunsUrl, { method: 'GET', headers: activeHeaders });

    if (res.status === 403) {
      const errBody = await res.text().catch(() => '');
      if (isRateLimitedResponse(res, errBody)) {
        return buildStatusError(rawWorkflow, branch, await branchHeadPromise, RATE_LIMIT_MSG);
      }

      if (githubToken) {
        const publicHeaders = buildGithubRestHeaders();
        const publicRes = await fetch(workflowRunsUrl, { method: 'GET', headers: publicHeaders });
        if (publicRes.ok || publicRes.status === 404) {
          res = publicRes;
          activeHeaders = publicHeaders;
          actionsAccess = 'public_fallback';
        } else if (publicRes.status === 403) {
          const publicErrBody = await publicRes.text().catch(() => '');
          if (isRateLimitedResponse(publicRes, publicErrBody)) {
            return buildStatusError(rawWorkflow, branch, await branchHeadPromise, RATE_LIMIT_MSG);
          }
        }
      }
    }

    if (res.status === 404 && !isAutoWorkflow) {
      const fallbackRes = await fetch(fallbackRunsUrl, { method: 'GET', headers: activeHeaders });
      if (fallbackRes.ok) res = fallbackRes;
    }

    if (!res.ok) {
      const errorMessage =
        res.status === 401 || res.status === 403
          ? 'GitHub Actions status unavailable (grant "Actions: Read" on GITHUB_PAT to track workflow runs).'
          : res.status === 404
            ? `Workflow "${rawWorkflow}" not found in ${owner}/${repo}.`
            : `GitHub Actions API returned HTTP ${res.status}.`;
      return buildStatusError(rawWorkflow, branch, await branchHeadPromise, errorMessage);
    }

    const payload = (await res.json().catch(() => null)) as { workflow_runs?: RawWorkflowRun[] } | null;
    const runs = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : [];
    const selected = selectRelevantRun(runs, headSha) || runs[0] || null;
    if (!selected) {
      const latestBranchHeadOid = await branchHeadPromise;
      return {
        status: 'OK',
        actionsAccess,
        workflowFile: rawWorkflow,
        branch,
        run: null,
        ...(latestBranchHeadOid ? { latestBranchHeadOid } : {}),
      };
    }

    const conclusion = typeof selected.conclusion === 'string' && selected.conclusion.trim() ? selected.conclusion.trim() : null;
    const shouldInspectFailure =
      selected.status === 'completed' && isFailureConclusion(conclusion) && typeof selected.id === 'number' && selected.id > 0;

    const [failureDetails, latestBranchHeadOid] = await Promise.all([
      shouldInspectFailure
        ? fetchFailedJobDetails(repoApiBase, selected.id as number, activeHeaders, req.includeFailureLogs === true)
        : Promise.resolve<{ failedStepName?: string; failureLogExcerpt?: string }>({}),
      branchHeadPromise,
    ]);

    return {
      status: 'OK',
      actionsAccess,
      workflowFile: rawWorkflow,
      branch,
      run: toWorkflowRunSummary(selected, failureDetails.failedStepName),
      ...(latestBranchHeadOid ? { latestBranchHeadOid } : {}),
      ...(failureDetails.failedStepName ? { failedStepName: failureDetails.failedStepName } : {}),
      ...(failureDetails.failureLogExcerpt ? { failureLogExcerpt: failureDetails.failureLogExcerpt } : {}),
    };
  } catch (err: any) {
    const latestBranchHeadOid = await branchHeadPromise.catch(() => undefined);
    return buildStatusError(
      rawWorkflow,
      branch,
      latestBranchHeadOid,
      `Failed to query GitHub Actions: ${err?.message || 'Network error'}`
    );
  }
}

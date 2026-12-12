/**
 * Module: ciChecks.ts
 * Implements POST /api/ci-checks:
 * - action === 'dispatch': delegated to `ciChecksDispatch.ts` (`run_check`, `run_test`,
 *   `prettier_mode`, optional `run_build`, `run_audit`, `prettier_plugins` with strict
 *   zero-eval allowlist, HTTP 422 legacy fallback, and explicit `workflowMissing` on 404).
 * - action === 'status': inspects the latest workflow run on the active branch,
 *   marks `workflowMissing` / `fallbackToRepoRuns` on 404 fallback (preserving
 *   private-repo 403 guidance), resolves `latestBranchHeadOid`, extracts redacted
 *   failure logs, and evaluates `checksOutcome` / `coverageWarning` via `fetchJobSummary`.
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import type { CiChecksOutcome, WorkerCiChecksRequest, WorkerCiChecksResponse, WorkflowRunSummary } from '../types';
import { parseRepoOwner } from '../utils/github';
import {
  SAFE_REPO_SEGMENT_PATTERN,
  normalizeBranchName,
  isValidBranchName,
  buildGithubRestHeaders,
} from '../utils/githubRest';
import { selectRelevantRun } from './releaseStatus';
import {
  MAX_FAILURE_LOG_CHARS,
  isFailureConclusion,
  sanitizeCiLogExcerpt,
  readResponseTailText,
  fetchFailedJobDetails,
  fetchJobSummary,
} from './ciChecksLogs';
import {
  RATE_LIMIT_MSG,
  isRateLimitedResponse,
  normalizePrettierMode,
  fetchLatestBranchHeadOid,
  handleCiChecksDispatch,
} from './ciChecksDispatch';

export { MAX_FAILURE_LOG_CHARS, sanitizeCiLogExcerpt, readResponseTailText, normalizePrettierMode, fetchJobSummary };

const SAFE_WORKFLOW_FILE_PATTERN = /^[a-zA-Z0-9._-]+\.ya?ml$/;
const SAFE_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const DEFAULT_BRANCH = 'main';
export const DEFAULT_CI_WORKFLOW_FILE = 'bridge-checks.yml';

interface RawWorkflowRun {
  id?: unknown;
  status?: unknown;
  conclusion?: unknown;
  head_sha?: unknown;
  html_url?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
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
  errorMessage: string,
  flags?: { workflowMissing?: boolean },
): WorkerCiChecksResponse {
  return {
    status: 'OK',
    actionsAccess: 'unavailable',
    workflowFile,
    branch,
    run: null,
    ...(latestBranchHeadOid ? { latestBranchHeadOid } : {}),
    ...(flags?.workflowMissing ? { workflowMissing: true } : {}),
    errorMessage,
  };
}

export async function handleCiChecksRequest(
  req: WorkerCiChecksRequest,
  githubToken: string,
): Promise<WorkerCiChecksResponse> {
  if (!req || typeof req !== 'object') return { status: 'ERROR', errorMessage: 'Missing ci-checks request body.' };
  const action = req.action;
  if (action !== 'status' && action !== 'dispatch') {
    return {
      status: 'ERROR',
      errorMessage: 'Invalid action. Expected "status" or "dispatch".',
    };
  }

  const rawRepo = typeof req.repo === 'string' ? req.repo.trim() : '';
  if (!rawRepo) return { status: 'ERROR', errorMessage: 'Missing required field: "repo".' };

  let owner = '';
  let repo = '';
  try {
    ({ owner, repo } = parseRepoOwner(rawRepo));
  } catch (err: any) {
    return {
      status: 'ERROR',
      errorMessage: err?.message || 'Invalid repository format.',
    };
  }
  if (!SAFE_REPO_SEGMENT_PATTERN.test(owner) || !SAFE_REPO_SEGMENT_PATTERN.test(repo)) {
    return {
      status: 'ERROR',
      errorMessage: `Invalid repository format "${rawRepo}". Expected "owner/repo".`,
    };
  }

  const branch = typeof req.branch === 'string' && req.branch.trim() ? normalizeBranchName(req.branch) : DEFAULT_BRANCH;
  if (!isValidBranchName(branch)) return { status: 'ERROR', errorMessage: 'Invalid branch name.' };

  const rawWorkflow =
    typeof req.workflowFile === 'string' && req.workflowFile.trim()
      ? req.workflowFile.trim()
      : DEFAULT_CI_WORKFLOW_FILE;
  const isAutoWorkflow = action === 'status' && rawWorkflow.toLowerCase() === 'auto';
  if (!isAutoWorkflow && !SAFE_WORKFLOW_FILE_PATTERN.test(rawWorkflow)) {
    return { status: 'ERROR', errorMessage: 'Invalid workflowFile name.' };
  }

  const headSha = typeof req.headSha === 'string' && req.headSha.trim() ? req.headSha.trim() : undefined;
  if (headSha && !SAFE_SHA_PATTERN.test(headSha)) return { status: 'ERROR', errorMessage: 'Invalid headSha format.' };

  const afterRunId = req.afterRunId;
  if (
    afterRunId !== undefined &&
    (typeof afterRunId !== 'number' || !Number.isSafeInteger(afterRunId) || afterRunId < 0)
  ) {
    return { status: 'ERROR', errorMessage: 'Invalid afterRunId.' };
  }
  let minCreatedAtMs: number | undefined;
  if (req.minCreatedAt !== undefined && req.minCreatedAt !== '') {
    if (typeof req.minCreatedAt !== 'string') return { status: 'ERROR', errorMessage: 'Invalid minCreatedAt format.' };
    const parsed = req.minCreatedAt.trim() ? Date.parse(req.minCreatedAt.trim()) : NaN;
    if (req.minCreatedAt.trim() && !Number.isFinite(parsed))
      return { status: 'ERROR', errorMessage: 'Invalid minCreatedAt format.' };
    if (Number.isFinite(parsed)) minCreatedAtMs = parsed;
  }

  const repoApiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;

  if (action === 'dispatch') {
    return handleCiChecksDispatch({
      owner,
      repo,
      branch,
      workflowFile: rawWorkflow,
      repoApiBase,
      githubToken,
      checks: req.checks,
    });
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
    let workflowMissing = false;
    let fallbackToRepoRuns = false;
    let res = await fetch(workflowRunsUrl, {
      method: 'GET',
      headers: activeHeaders,
    });

    if (res.status === 403) {
      const errBody = await res.text().catch(() => '');
      if (isRateLimitedResponse(res, errBody)) {
        return buildStatusError(rawWorkflow, branch, await branchHeadPromise, RATE_LIMIT_MSG);
      }

      if (githubToken) {
        const publicHeaders = buildGithubRestHeaders();
        const publicRes = await fetch(workflowRunsUrl, {
          method: 'GET',
          headers: publicHeaders,
        });
        if (publicRes.ok) {
          res = publicRes;
          activeHeaders = publicHeaders;
          actionsAccess = 'public_fallback';
        } else if (publicRes.status === 404 && !isAutoWorkflow) {
          const publicFallbackRes = await fetch(fallbackRunsUrl, {
            method: 'GET',
            headers: publicHeaders,
          });
          if (publicFallbackRes.ok) {
            res = publicFallbackRes;
            activeHeaders = publicHeaders;
            actionsAccess = 'public_fallback';
            workflowMissing = true;
            fallbackToRepoRuns = true;
          }
        } else if (publicRes.status === 403) {
          const publicErrBody = await publicRes.text().catch(() => '');
          if (isRateLimitedResponse(publicRes, publicErrBody)) {
            return buildStatusError(rawWorkflow, branch, await branchHeadPromise, RATE_LIMIT_MSG);
          }
        }
      }
    }

    if (res.status === 404 && !isAutoWorkflow) {
      workflowMissing = true;
      const fallbackRes = await fetch(fallbackRunsUrl, {
        method: 'GET',
        headers: activeHeaders,
      });
      if (fallbackRes.ok) {
        res = fallbackRes;
        fallbackToRepoRuns = true;
      }
    }

    if (!res.ok) {
      const errorMessage =
        res.status === 401 || res.status === 403
          ? 'GitHub Actions status unavailable (grant "Actions: Read" on GITHUB_PAT to track workflow runs).'
          : res.status === 404
            ? `Workflow "${rawWorkflow}" not found in ${owner}/${repo}.`
            : `GitHub Actions API returned HTTP ${res.status}.`;
      return buildStatusError(rawWorkflow, branch, await branchHeadPromise, errorMessage, {
        workflowMissing,
      });
    }

    const payload = (await res.json().catch(() => null)) as {
      workflow_runs?: RawWorkflowRun[];
    } | null;
    const runs = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : [];
    const filteredRuns =
      afterRunId !== undefined
        ? runs.filter((r) => typeof r?.id === 'number' && Number.isInteger(r.id) && r.id > afterRunId)
        : minCreatedAtMs !== undefined
          ? runs.filter((r) => typeof r?.created_at === 'string' && Date.parse(r.created_at) >= minCreatedAtMs - 5_000)
          : runs;
    const hasPostDispatchFilter = afterRunId !== undefined || minCreatedAtMs !== undefined;
    const selected =
      selectRelevantRun(filteredRuns, headSha) ?? (hasPostDispatchFilter ? (filteredRuns[0] ?? null) : null);
    if (!selected) {
      const latestBranchHeadOid = await branchHeadPromise;
      return {
        status: 'OK',
        actionsAccess,
        workflowFile: rawWorkflow,
        branch,
        run: null,
        ...(latestBranchHeadOid ? { latestBranchHeadOid } : {}),
        ...(workflowMissing ? { workflowMissing: true } : {}),
        ...(fallbackToRepoRuns ? { fallbackToRepoRuns: true } : {}),
      };
    }

    const conclusion =
      typeof selected.conclusion === 'string' && selected.conclusion.trim() ? selected.conclusion.trim() : null;
    const isCompleted = selected.status === 'completed';
    const validRunId = typeof selected.id === 'number' && selected.id > 0;
    const isFailed = isCompleted && isFailureConclusion(conclusion);
    const isSuccess = isCompleted && conclusion === 'success';
    const shouldInspectFailure = isFailed && validRunId;
    const isBridgeChecksWorkflow = !isAutoWorkflow && !fallbackToRepoRuns && rawWorkflow === DEFAULT_CI_WORKFLOW_FILE;
    const shouldInspectJobSummary =
      isSuccess &&
      validRunId &&
      (req.includeJobSummary === true || (req.includeJobSummary !== false && isBridgeChecksWorkflow));

    const [failureDetails, jobSummary, latestBranchHeadOid] = await Promise.all([
      shouldInspectFailure
        ? fetchFailedJobDetails(repoApiBase, selected.id as number, activeHeaders, req.includeFailureLogs === true)
        : Promise.resolve<{
            failedStepName?: string;
            failureLogExcerpt?: string;
          }>({}),
      shouldInspectJobSummary
        ? fetchJobSummary(repoApiBase, selected.id as number, activeHeaders)
        : Promise.resolve<{ noChecksExecuted: boolean; coverageWarning?: string }>({ noChecksExecuted: false }),
      branchHeadPromise,
    ]);

    let checksOutcome: CiChecksOutcome | undefined;
    let coverageWarning: string | undefined;
    if (isFailed) {
      checksOutcome = 'failed';
    } else if (isSuccess) {
      if (jobSummary.noChecksExecuted) {
        checksOutcome = 'no_checks';
        coverageWarning = jobSummary.coverageWarning;
      } else {
        checksOutcome = 'passed';
      }
    }

    return {
      status: 'OK',
      actionsAccess,
      workflowFile: rawWorkflow,
      branch,
      run: toWorkflowRunSummary(selected, failureDetails.failedStepName),
      ...(latestBranchHeadOid ? { latestBranchHeadOid } : {}),
      ...(failureDetails.failedStepName ? { failedStepName: failureDetails.failedStepName } : {}),
      ...(failureDetails.failureLogExcerpt ? { failureLogExcerpt: failureDetails.failureLogExcerpt } : {}),
      ...(workflowMissing ? { workflowMissing: true } : {}),
      ...(fallbackToRepoRuns ? { fallbackToRepoRuns: true } : {}),
      ...(checksOutcome ? { checksOutcome } : {}),
      ...(coverageWarning ? { coverageWarning } : {}),
    };
  } catch (err: any) {
    const latestBranchHeadOid = await branchHeadPromise.catch(() => undefined);
    return buildStatusError(
      rawWorkflow,
      branch,
      latestBranchHeadOid,
      `Failed to query GitHub Actions: ${err?.message || 'Network error'}`,
    );
  }
}

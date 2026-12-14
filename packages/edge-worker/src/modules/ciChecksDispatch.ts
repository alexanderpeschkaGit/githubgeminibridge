/**
 * Module: ciChecksDispatch.ts
 * Subroutines for POST /api/ci-checks (`action === 'dispatch'`) and shared
 * GitHub Actions REST helpers (rate-limit detection, branch HEAD lookup,
 * strict zero-eval input normalization, and HTTP 422 legacy workflow fallback).
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import type { CiPrettierMode, WorkerCiChecksRequest, WorkerCiChecksResponse } from '../types';
import { githubRestFetch, type GitHubRestFetchResult } from '../utils/githubClient';
import { encodeBranchPath, extractGithubApiMessage } from '../utils/githubRest';

const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;
export const RATE_LIMIT_MSG = 'GitHub Actions API rate limit reached — wait 30-60 seconds and retry.';

export interface CiChecksDispatchContext {
  owner: string;
  repo: string;
  branch: string;
  workflowFile: string;
  repoApiBase: string;
  githubToken: string;
  checks?: WorkerCiChecksRequest['checks'];
}

export interface NormalizedDispatchSelection {
  runCheck: boolean;
  runTest: boolean;
  prettierMode: CiPrettierMode;
  runBuild: boolean;
  runAudit: boolean;
  prettierPlugins: boolean;
  hasAnyCheck: boolean;
  hasLegacyCheck: boolean;
  hasExtendedInputs: boolean;
  legacyInputs: Record<string, string>;
  inputs: Record<string, string>;
}

export function formatCiRateLimitMessage(retryAfterMs?: number): string {
  const waitSec =
    typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.ceil(retryAfterMs / 1000)
      : undefined;
  return waitSec ? `GitHub Actions API rate limit reached — wait ${waitSec}s and retry.` : RATE_LIMIT_MSG;
}

export function normalizePrettierMode(mode: unknown): CiPrettierMode {
  return mode === 'check' || mode === 'write' ? mode : 'off';
}

export function normalizeDispatchSelection(checks?: WorkerCiChecksRequest['checks']): NormalizedDispatchSelection {
  const runCheck = checks?.runCheck !== false;
  const runTest = checks?.runTest !== false;
  const prettierMode = normalizePrettierMode(checks?.prettierMode);
  const runBuild = checks?.runBuild === true;
  const runAudit = checks?.runAudit === true;
  const prettierPlugins = checks?.prettierPlugins === true;

  const hasLegacyCheck = runCheck || runTest || prettierMode !== 'off';
  const hasAnyCheck = hasLegacyCheck || runBuild || runAudit;
  const hasExtendedInputs = runBuild || runAudit || prettierPlugins;

  const legacyInputs: Record<string, string> = {
    run_check: String(runCheck),
    run_test: String(runTest),
    prettier_mode: prettierMode,
  };

  const inputs: Record<string, string> = {
    ...legacyInputs,
    ...(runBuild ? { run_build: 'true' } : {}),
    ...(runAudit ? { run_audit: 'true' } : {}),
    ...(prettierPlugins ? { prettier_plugins: 'true' } : {}),
  };

  return {
    runCheck,
    runTest,
    prettierMode,
    runBuild,
    runAudit,
    prettierPlugins,
    hasAnyCheck,
    hasLegacyCheck,
    hasExtendedInputs,
    legacyInputs,
    inputs,
  };
}

export async function fetchLatestBranchHeadOid(
  repoApiBase: string,
  branch: string,
  githubToken: string,
): Promise<string | undefined> {
  const refUrl = `${repoApiBase}/git/ref/heads/${encodeBranchPath(branch)}`;
  try {
    const result = await githubRestFetch(refUrl, { token: githubToken });
    if (!result.ok) return undefined;
    const data = (await result.response.json().catch(() => null)) as {
      object?: { sha?: unknown };
    } | null;
    const sha = typeof data?.object?.sha === 'string' ? data.object.sha.trim() : '';
    return FULL_SHA_PATTERN.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

async function fetchBaselineRunId(
  repoApiBase: string,
  workflowFile: string,
  branch: string,
  githubToken: string,
): Promise<number | undefined> {
  const url = `${repoApiBase}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?branch=${encodeURIComponent(branch)}&per_page=1`;
  try {
    const result = await githubRestFetch(url, { token: githubToken });
    if (!result.ok) return undefined;
    const data = (await result.response.json().catch(() => null)) as {
      workflow_runs?: Array<{ id?: unknown }>;
    } | null;
    const runs = Array.isArray(data?.workflow_runs) ? data.workflow_runs : [];
    const id = runs[0]?.id;
    return runs.length === 0 ? 0 : typeof id === 'number' && Number.isInteger(id) && id > 0 ? id : 0;
  } catch {
    return undefined;
  }
}

async function postWorkflowDispatch(
  dispatchUrl: string,
  branch: string,
  inputs: Record<string, string>,
  githubToken: string,
): Promise<GitHubRestFetchResult> {
  return githubRestFetch(dispatchUrl, {
    token: githubToken,
    method: 'POST',
    body: JSON.stringify({ ref: branch, inputs }),
  });
}

export async function handleCiChecksDispatch(ctx: CiChecksDispatchContext): Promise<WorkerCiChecksResponse> {
  const { owner, repo, branch, workflowFile, repoApiBase, githubToken, checks } = ctx;
  const selection = normalizeDispatchSelection(checks);

  if (!selection.hasAnyCheck) {
    return {
      status: 'ERROR',
      errorMessage: 'Select at least one check (check, test, build, audit, or prettier) before running.',
    };
  }

  const dispatchUrl = `${repoApiBase}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`;
  try {
    const [baselineRunId, latestBranchHeadOid] = await Promise.all([
      fetchBaselineRunId(repoApiBase, workflowFile, branch, githubToken),
      fetchLatestBranchHeadOid(repoApiBase, branch, githubToken),
    ]);
    const dispatchedAt = new Date().toISOString();
    const dispatchResult = await postWorkflowDispatch(dispatchUrl, branch, selection.inputs, githubToken);

    if (dispatchResult.status === 204 || dispatchResult.ok) {
      return {
        status: 'DISPATCHED',
        actionsAccess: 'ok',
        dispatched: true,
        ...(baselineRunId !== undefined ? { baselineRunId } : {}),
        dispatchedAt,
        workflowFile,
        branch,
        ...(latestBranchHeadOid ? { latestBranchHeadOid } : {}),
      };
    }

    let activeResult = dispatchResult;
    let errBody = activeResult.errorBody ?? (await activeResult.response.text().catch(() => ''));
    let detail = extractGithubApiMessage(errBody);

    if (activeResult.status === 422 && selection.hasExtendedInputs && /unexpected input/i.test(detail || errBody)) {
      if (selection.hasLegacyCheck) {
        const legacyResult = await postWorkflowDispatch(dispatchUrl, branch, selection.legacyInputs, githubToken);
        if (legacyResult.status === 204 || legacyResult.ok) {
          return {
            status: 'DISPATCHED',
            actionsAccess: 'ok',
            dispatched: true,
            ...(baselineRunId !== undefined ? { baselineRunId } : {}),
            dispatchedAt,
            workflowFile,
            branch,
            ...(latestBranchHeadOid ? { latestBranchHeadOid } : {}),
            coverageWarning: `Workflow "${workflowFile}" does not support extended inputs (run_build/run_audit/prettier_plugins) yet; dispatched legacy checks only. Click "📋 +Workflow" to update.`,
          };
        }
        activeResult = legacyResult;
        errBody = activeResult.errorBody ?? (await activeResult.response.text().catch(() => ''));
        detail = extractGithubApiMessage(errBody);
      } else {
        return {
          status: 'ERROR',
          workflowFile,
          branch,
          ...(latestBranchHeadOid ? { latestBranchHeadOid } : {}),
          errorMessage: `Workflow "${workflowFile}" on ${owner}/${repo}@${branch} does not support extended inputs (run_build/run_audit/prettier_plugins) yet. Click "📋 +Workflow" in the HUD to update .github/workflows/${workflowFile}.`,
        };
      }
    }

    if (activeResult.rateLimit.isRateLimited) {
      return {
        status: 'ERROR',
        actionsAccess: 'unavailable',
        ...(activeResult.rateLimit.retryAfterMs !== undefined
          ? { retryAfterMs: activeResult.rateLimit.retryAfterMs }
          : {}),
        ...(activeResult.rateLimit.rateLimitResetAt
          ? { rateLimitResetAt: activeResult.rateLimit.rateLimitResetAt }
          : {}),
        errorMessage: formatCiRateLimitMessage(activeResult.rateLimit.retryAfterMs),
      };
    }
    if (activeResult.status === 401 || activeResult.status === 403) {
      return {
        status: 'ERROR',
        actionsAccess: 'unavailable',
        errorMessage:
          'GitHub Actions workflow dispatch refused (grant "Actions: Read and write" on GITHUB_PAT to trigger checks from the HUD).',
      };
    }
    if (activeResult.status === 404) {
      return {
        status: 'ERROR',
        actionsAccess: 'unavailable',
        workflowMissing: true,
        workflowFile,
        branch,
        ...(latestBranchHeadOid ? { latestBranchHeadOid } : {}),
        errorMessage: `Workflow "${workflowFile}" not found on ${owner}/${repo}@${branch}. Click "📋 +Workflow" in the HUD to add .github/workflows/${workflowFile}.`,
      };
    }
    return {
      status: 'ERROR',
      errorMessage: `GitHub Actions dispatch failed (HTTP ${activeResult.status})${detail ? `: ${detail}` : ''}`,
    };
  } catch (err: any) {
    return {
      status: 'ERROR',
      errorMessage: `Failed to dispatch GitHub Actions workflow: ${err?.message || 'Network error'}`,
    };
  }
}

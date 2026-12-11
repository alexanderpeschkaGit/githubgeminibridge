/**
 * Module: ciChecksDispatch.ts
 * Subroutines for POST /api/ci-checks (`action === 'dispatch'`) and shared
 * GitHub Actions REST helpers (rate-limit detection, branch HEAD lookup,
 * strict zero-eval input normalization, and HTTP 422 legacy workflow fallback).
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import type { CiPrettierMode, WorkerCiChecksRequest, WorkerCiChecksResponse } from '../types';
import { isRateLimitBody } from '../utils/githubError';
import { encodeBranchPath, buildGithubRestHeaders, extractGithubApiMessage } from '../utils/githubRest';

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

export function isRateLimitedResponse(res: Response, bodyText: string): boolean {
  const rateRemaining = res.headers?.get?.('x-ratelimit-remaining');
  const detail = extractGithubApiMessage(bodyText);
  return rateRemaining === '0' || isRateLimitBody(detail) || isRateLimitBody(bodyText);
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
    let refRes = await fetch(refUrl, {
      method: 'GET',
      headers: buildGithubRestHeaders(githubToken),
    });
    if (refRes.status === 403 && githubToken) {
      const body = await refRes.text().catch(() => '');
      if (!isRateLimitedResponse(refRes, body)) {
        const publicRes = await fetch(refUrl, {
          method: 'GET',
          headers: buildGithubRestHeaders(),
        });
        if (publicRes.ok) refRes = publicRes;
      }
    }
    if (!refRes.ok) return undefined;
    const data = (await refRes.json().catch(() => null)) as {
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
    const res = await fetch(url, {
      method: 'GET',
      headers: buildGithubRestHeaders(githubToken),
    });
    if (!res.ok) return undefined;
    const data = (await res.json().catch(() => null)) as {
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
): Promise<Response> {
  return fetch(dispatchUrl, {
    method: 'POST',
    headers: {
      ...buildGithubRestHeaders(githubToken),
      'Content-Type': 'application/json',
    },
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
    const dispatchRes = await postWorkflowDispatch(dispatchUrl, branch, selection.inputs, githubToken);

    if (dispatchRes.status === 204 || dispatchRes.ok) {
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

    const errBody = await dispatchRes.text().catch(() => '');
    const detail = extractGithubApiMessage(errBody);

    if (dispatchRes.status === 422 && selection.hasExtendedInputs && /unexpected input/i.test(detail || errBody)) {
      if (selection.hasLegacyCheck) {
        const legacyRes = await postWorkflowDispatch(dispatchUrl, branch, selection.legacyInputs, githubToken);
        if (legacyRes.status === 204 || legacyRes.ok) {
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

    if (dispatchRes.status === 403 && isRateLimitedResponse(dispatchRes, errBody)) {
      return {
        status: 'ERROR',
        actionsAccess: 'unavailable',
        errorMessage: RATE_LIMIT_MSG,
      };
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
        workflowMissing: true,
        workflowFile,
        branch,
        ...(latestBranchHeadOid ? { latestBranchHeadOid } : {}),
        errorMessage: `Workflow "${workflowFile}" not found on ${owner}/${repo}@${branch}. Click "📋 +Workflow" in the HUD to add .github/workflows/${workflowFile}.`,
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

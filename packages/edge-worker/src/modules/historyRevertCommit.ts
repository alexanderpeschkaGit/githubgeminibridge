/**
 * Module: historyRevertCommit.ts
 * Ref-lookup, fallback classification, commit-message formatting, and forward
 * tree-snapshot revert/reapply commit execution (`force: false`) for POST /api/history.
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import type { WorkerHistoryDirection, WorkerHistoryResponse } from '../types';
import { classifyGitHubError } from '../utils/github';
import { isRateLimitBody, isAuthFailureBody, isWorkflowAuthFailure } from '../utils/githubError';
import { encodeBranchPath, extractGithubApiMessage } from '../utils/githubRest';

export const OID_REGEX = /^[0-9a-f]{40}$/i;

export function isAuthOrRateLimitDetail(status: number, detail: string): boolean {
  if (status === 401) return true;
  return isRateLimitBody(detail) || isAuthFailureBody(detail) || isWorkflowAuthFailure(detail);
}

export function shouldFallbackToForwardCommit(status: number, detail: string): boolean {
  if (status === 422) return true;
  if (status === 403 && !isAuthOrRateLimitDetail(status, detail)) return true;
  return false;
}

export function buildFallbackCommitMessage(
  direction: WorkerHistoryDirection,
  expectedHeadOid: string,
  targetOid: string,
  rawMessage?: string,
  explicitRevertMode = false,
): string {
  const singleLine = (rawMessage || '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const clipped = singleLine.length > 72 ? `${singleLine.slice(0, 69)}...` : singleLine;
  const headline =
    direction === 'undo'
      ? clipped
        ? `Revert "${clipped}"`
        : `Revert ${expectedHeadOid.slice(0, 7)} to ${targetOid.slice(0, 7)}`
      : clipped
        ? `Redo "${clipped}"`
        : `Redo ${targetOid.slice(0, 7)}`;
  const modeLabel = explicitRevertMode ? `${direction} revert commit` : `${direction} fallback`;
  const body = `Restored tree from ${targetOid} via gemini-git-bridge (${modeLabel}).`;
  return `${headline}\n\n${body}`;
}

export async function fetchLiveBranchRefOid(
  repoApiBase: string,
  branch: string,
  headers: Record<string, string>,
): Promise<{ ok: true; oid: string } | { ok: false; status: number; detail: string }> {
  const refUrl = `${repoApiBase}/git/ref/heads/${encodeBranchPath(branch)}`;
  const res = await fetch(refUrl, { method: 'GET', headers });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    return {
      ok: false,
      status: res.status,
      detail: extractGithubApiMessage(bodyText) || res.statusText,
    };
  }
  const data = (await res.json().catch(() => null)) as {
    object?: { sha?: unknown };
  } | null;
  const oid = typeof data?.object?.sha === 'string' ? data.object.sha.trim() : '';
  if (!OID_REGEX.test(oid)) {
    return {
      ok: false,
      status: 502,
      detail: 'GitHub ref response did not contain a valid 40-char commit SHA.',
    };
  }
  return { ok: true, oid };
}

export interface ForwardRevertCommitParams {
  repoApiBase: string;
  repoSlug: string;
  branch: string;
  direction: WorkerHistoryDirection;
  expectedHeadOid: string;
  targetOid: string;
  rawCommitMessage?: string;
  explicitRevertMode: boolean;
  refUpdateUrl: string;
  readHeaders: Record<string, string>;
  writeHeaders: Record<string, string>;
}

/**
 * Step 3 of POST /api/history: reads the target commit's Git tree SHA, creates a
 * forward tree-snapshot commit on top of `expectedHeadOid`, and advances the branch
 * ref strictly via `force: false`.
 */
export async function executeForwardRevertCommit(
  params: ForwardRevertCommitParams,
): Promise<WorkerHistoryResponse> {
  const {
    repoApiBase,
    repoSlug,
    branch,
    direction,
    expectedHeadOid,
    targetOid,
    rawCommitMessage,
    explicitRevertMode,
    refUpdateUrl,
    readHeaders,
    writeHeaders,
  } = params;

  const targetCommitRes = await fetch(`${repoApiBase}/git/commits/${encodeURIComponent(targetOid)}`, {
    method: 'GET',
    headers: readHeaders,
  });
  if (!targetCommitRes.ok) {
    const errBody = await targetCommitRes.text().catch(() => '');
    const detail = extractGithubApiMessage(errBody) || targetCommitRes.statusText;
    return {
      status: 'ERROR',
      branch,
      errorCode: targetCommitRes.status === 404 ? 'VALIDATION_FAILED' : 'UPSTREAM_ERROR',
      retryable: targetCommitRes.status >= 500,
      errorMessage: `Unable to read target commit ${targetOid.slice(0, 7)} for fallback commit: ${detail}`,
    };
  }

  const targetCommitData = (await targetCommitRes.json().catch(() => null)) as {
    tree?: { sha?: unknown };
  } | null;
  const targetTreeSha = typeof targetCommitData?.tree?.sha === 'string' ? targetCommitData.tree.sha.trim() : '';
  if (!OID_REGEX.test(targetTreeSha)) {
    return {
      status: 'ERROR',
      branch,
      errorCode: 'UPSTREAM_ERROR',
      retryable: false,
      errorMessage: `Target commit ${targetOid.slice(0, 7)} did not return a valid Git tree SHA.`,
    };
  }

  const commitMessage = buildFallbackCommitMessage(
    direction,
    expectedHeadOid,
    targetOid,
    rawCommitMessage,
    explicitRevertMode,
  );

  const createCommitRes = await fetch(`${repoApiBase}/git/commits`, {
    method: 'POST',
    headers: writeHeaders,
    body: JSON.stringify({
      message: commitMessage,
      tree: targetTreeSha,
      parents: [expectedHeadOid],
    }),
  });

  if (!createCommitRes.ok) {
    const errBody = await createCommitRes.text().catch(() => '');
    const detail = extractGithubApiMessage(errBody) || createCommitRes.statusText;
    const classified = classifyGitHubError(
      new Error(`GitHub REST create commit HTTP error ${createCommitRes.status}: ${detail}`),
      { repo: repoSlug, branch },
    );
    return {
      status: 'ERROR',
      branch,
      errorCode: classified.code,
      retryable: classified.retryable,
      errorMessage: classified.message,
    };
  }

  const createdCommit = (await createCommitRes.json().catch(() => null)) as {
    sha?: unknown;
    html_url?: unknown;
  } | null;
  const newCommitOid = typeof createdCommit?.sha === 'string' ? createdCommit.sha.trim().toLowerCase() : '';
  if (!OID_REGEX.test(newCommitOid)) {
    return {
      status: 'ERROR',
      branch,
      errorCode: 'UPSTREAM_ERROR',
      retryable: false,
      errorMessage: 'GitHub commit creation did not return a valid 40-char commit SHA.',
    };
  }

  // Strict fast-forward update to the newly created fallback commit
  const ffRes = await fetch(refUpdateUrl, {
    method: 'PATCH',
    headers: writeHeaders,
    body: JSON.stringify({
      sha: newCommitOid,
      force: false,
    }),
  });

  if (ffRes.ok) {
    const commitUrl =
      typeof createdCommit?.html_url === 'string' && createdCommit.html_url.trim()
        ? createdCommit.html_url.trim()
        : `https://github.com/${repoSlug}/commit/${newCommitOid}`;
    return {
      status: 'UPDATED',
      mode: 'revert_commit',
      branch,
      previousHeadOid: expectedHeadOid,
      newHeadOid: newCommitOid,
      commitUrl,
    };
  }

  const ffErrBody = await ffRes.text().catch(() => '');
  const ffDetail = extractGithubApiMessage(ffErrBody) || ffRes.statusText;

  if (ffRes.status === 422 && /not a fast forward/i.test(ffDetail)) {
    const latestCheck = await fetchLiveBranchRefOid(repoApiBase, branch, readHeaders);
    const conflictHead = latestCheck.ok ? latestCheck.oid.toLowerCase() : undefined;
    return {
      status: 'GIT_CONFLICT',
      branch,
      errorCode: 'GIT_CONFLICT',
      retryable: false,
      previousHeadOid: expectedHeadOid,
      ...(conflictHead ? { newHeadOid: conflictHead } : {}),
      errorMessage: `Branch "${branch}" moved concurrently while creating the ${direction} commit.`,
    };
  }

  if (
    (ffRes.status === 403 && !isAuthOrRateLimitDetail(ffRes.status, ffDetail)) ||
    (ffRes.status === 422 && /protect|rule|pull request|required status/i.test(ffDetail))
  ) {
    return {
      status: 'ERROR',
      branch,
      errorCode: 'BRANCH_PROTECTED',
      retryable: false,
      errorMessage: `Direct commits and force-pushes are blocked by branch protection on "${branch}" (${ffDetail}).`,
    };
  }

  const classified = classifyGitHubError(
    new Error(`GitHub REST fast-forward ref HTTP error ${ffRes.status}: ${ffDetail}`),
    { repo: repoSlug, branch },
  );
  return {
    status: 'ERROR',
    branch,
    errorCode: classified.code,
    retryable: classified.retryable,
    errorMessage: classified.message,
  };
}

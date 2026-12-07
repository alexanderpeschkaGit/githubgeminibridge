/**
 * Module: history.ts
 * Implements POST /api/history for HUD Apply Undo & Redo using a hybrid Git strategy:
 * 1. Verifies live branch HEAD matches `expectedHeadOid` (optimistic concurrency guard).
 * 2. Primary: moves the branch ref directly (`force: true` on undo, fast-forward on redo).
 * 3. Fallback: if GitHub rejects the ref move due to branch protection or non-fast-forward
 *    constraints (403/422), reads the target commit's tree SHA, creates a forward
 *    tree-snapshot commit on top of `expectedHeadOid`, and fast-forwards the ref.
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import type {
  WorkerHistoryDirection,
  WorkerHistoryRequest,
  WorkerHistoryResponse,
} from '../types';
import { parseRepoOwner, classifyGitHubError } from '../utils/github';
import {
  isRateLimitBody,
  isAuthFailureBody,
  isWorkflowAuthFailure,
} from '../utils/githubError';

const OID_REGEX = /^[0-9a-f]{40}$/i;
const INVALID_BRANCH_PATTERN = /(?:^\/|\/$|\/\/|\.\.|[\s~^:?*[\]\\]|\u0000)/;
const SAFE_REPO_SEGMENT_PATTERN = /^[a-zA-Z0-9._-]+$/;

export function normalizeHistoryBranch(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^refs\/heads\//, '').trim();
}

function isValidBranchName(branch: string): boolean {
  if (!branch || branch.length > 255) return false;
  if (INVALID_BRANCH_PATTERN.test(branch)) return false;
  for (let i = 0; i < branch.length; i++) {
    if (branch.charCodeAt(i) < 32 || branch.charCodeAt(i) === 127) return false;
  }
  return true;
}

function encodeBranchPath(branch: string): string {
  return branch
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function buildGithubHeaders(githubToken: string, includeJsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': 'Cloudflare-Worker-gemini-git-bridge',
    'Authorization': `Bearer ${githubToken}`,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (includeJsonBody) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

function extractApiMessage(bodyText: string): string {
  if (!bodyText) return '';
  try {
    const parsed = JSON.parse(bodyText) as {
      message?: unknown;
      errors?: Array<{ message?: unknown }>;
    };
    const main = typeof parsed?.message === 'string' ? parsed.message.trim() : '';
    const extra = Array.isArray(parsed?.errors)
      ? parsed.errors
          .map((e) => (typeof e?.message === 'string' ? e.message.trim() : ''))
          .filter(Boolean)
          .join('; ')
      : '';
    if (main && extra) return `${main} (${extra})`;
    if (main) return main;
  } catch {
    // Plain-text fallback
  }
  return bodyText.slice(0, 240).trim();
}

function isAuthOrRateLimitDetail(status: number, detail: string): boolean {
  const lower = detail.toLowerCase();
  if (status === 401) return true;
  if (isRateLimitBody(detail) || isAuthFailureBody(detail) || isWorkflowAuthFailure(detail)) {
    return true;
  }
  if (lower.includes('resource not accessible by integration')) {
    return true;
  }
  return false;
}

function shouldFallbackToForwardCommit(status: number, detail: string): boolean {
  if (status === 422) return true;
  if (status === 403 && !isAuthOrRateLimitDetail(status, detail)) return true;
  return false;
}

function buildFallbackCommitMessage(
  direction: WorkerHistoryDirection,
  expectedHeadOid: string,
  targetOid: string,
  rawMessage?: string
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
  const body = `Restored tree from ${targetOid} via gemini-git-bridge (${direction} fallback).`;
  return `${headline}\n\n${body}`;
}

async function fetchLiveBranchRefOid(
  repoApiBase: string,
  branch: string,
  headers: Record<string, string>
): Promise<{ ok: true; oid: string } | { ok: false; status: number; detail: string }> {
  const refUrl = `${repoApiBase}/git/ref/heads/${encodeBranchPath(branch)}`;
  const res = await fetch(refUrl, { method: 'GET', headers });
  if (!res.ok) {
    const bodyText = await res.text().catch(() => '');
    return {
      ok: false,
      status: res.status,
      detail: extractApiMessage(bodyText) || res.statusText,
    };
  }
  const data = (await res.json().catch(() => null)) as { object?: { sha?: unknown } } | null;
  const oid = typeof data?.object?.sha === 'string' ? data.object.sha.trim() : '';
  if (!OID_REGEX.test(oid)) {
    return { ok: false, status: 502, detail: 'GitHub ref response did not contain a valid 40-char commit SHA.' };
  }
  return { ok: true, oid };
}

export async function handleHistoryRequest(
  req: WorkerHistoryRequest,
  githubToken: string
): Promise<WorkerHistoryResponse> {
  if (!req || typeof req !== 'object') {
    return { status: 'ERROR', errorCode: 'VALIDATION_FAILED', errorMessage: 'Missing history request body.' };
  }

  const rawRepo = typeof req.repo === 'string' ? req.repo.trim() : '';
  if (!rawRepo) {
    return { status: 'ERROR', errorCode: 'VALIDATION_FAILED', errorMessage: 'Missing required field: "repo".' };
  }

  let owner = '';
  let repo = '';
  try {
    ({ owner, repo } = parseRepoOwner(rawRepo));
  } catch (err: any) {
    return {
      status: 'ERROR',
      errorCode: 'VALIDATION_FAILED',
      errorMessage: err?.message || 'Invalid repository format.',
    };
  }

  if (!SAFE_REPO_SEGMENT_PATTERN.test(owner) || !SAFE_REPO_SEGMENT_PATTERN.test(repo)) {
    return {
      status: 'ERROR',
      errorCode: 'VALIDATION_FAILED',
      errorMessage: `Invalid repository format "${rawRepo}". Expected "owner/repo".`,
    };
  }

  const branch = normalizeHistoryBranch(req.branch);
  if (!branch || !isValidBranchName(branch)) {
    return {
      status: 'ERROR',
      errorCode: 'VALIDATION_FAILED',
      errorMessage: 'Missing or invalid required field: "branch".',
    };
  }

  const direction = req.direction;
  if (direction !== 'undo' && direction !== 'redo') {
    return {
      status: 'ERROR',
      errorCode: 'VALIDATION_FAILED',
      errorMessage: 'Invalid "direction": expected "undo" or "redo".',
    };
  }

  const expectedHeadOid = typeof req.expectedHeadOid === 'string' ? req.expectedHeadOid.trim().toLowerCase() : '';
  const targetOid = typeof req.targetOid === 'string' ? req.targetOid.trim().toLowerCase() : '';
  if (!OID_REGEX.test(expectedHeadOid) || !OID_REGEX.test(targetOid)) {
    return {
      status: 'ERROR',
      errorCode: 'VALIDATION_FAILED',
      errorMessage: 'Both "expectedHeadOid" and "targetOid" must be 40-character hexadecimal Git commit SHAs.',
    };
  }

  if (expectedHeadOid === targetOid) {
    return {
      status: 'NO_CHANGES_NEEDED',
      branch,
      previousHeadOid: expectedHeadOid,
      newHeadOid: targetOid,
    };
  }

  const repoSlug = `${owner}/${repo}`;
  const repoApiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const readHeaders = buildGithubHeaders(githubToken, false);
  const writeHeaders = buildGithubHeaders(githubToken, true);
  const refUpdateUrl = `${repoApiBase}/git/refs/heads/${encodeBranchPath(branch)}`;

  try {
    // 1. Optimistic concurrency check against live branch HEAD
    const liveRef = await fetchLiveBranchRefOid(repoApiBase, branch, readHeaders);
    if (!liveRef.ok) {
      if (liveRef.status === 404) {
        return {
          status: 'ERROR',
          branch,
          errorCode: 'BRANCH_NOT_FOUND',
          retryable: false,
          errorMessage: `Branch "${branch}" was not found in ${repoSlug}.`,
        };
      }
      const classified = classifyGitHubError(
        new Error(`GitHub REST ref lookup HTTP error ${liveRef.status}: ${liveRef.detail}`),
        { repo: repoSlug, branch }
      );
      return {
        status: 'ERROR',
        branch,
        errorCode: classified.code,
        retryable: classified.retryable,
        errorMessage: classified.message,
      };
    }

    const liveHeadOid = liveRef.oid.toLowerCase();
    if (liveHeadOid !== expectedHeadOid) {
      return {
        status: 'GIT_CONFLICT',
        branch,
        errorCode: 'GIT_CONFLICT',
        retryable: false,
        previousHeadOid: expectedHeadOid,
        newHeadOid: liveHeadOid,
        errorMessage: `Branch "${branch}" moved externally (expected ${expectedHeadOid.slice(0, 7)}, live HEAD is ${liveHeadOid.slice(0, 7)}). Refusing to overwrite external commits.`,
      };
    }

    // 2. Primary strategy: clean ref pointer move (force only on undo; fast-forward on redo)
    const primaryRes = await fetch(refUpdateUrl, {
      method: 'PATCH',
      headers: writeHeaders,
      body: JSON.stringify({
        sha: targetOid,
        force: direction === 'undo',
      }),
    });

    if (primaryRes.ok) {
      return {
        status: 'UPDATED',
        mode: 'ref_move',
        branch,
        previousHeadOid: expectedHeadOid,
        newHeadOid: targetOid,
        commitUrl: `https://github.com/${repoSlug}/commit/${targetOid}`,
      };
    }

    const primaryErrBody = await primaryRes.text().catch(() => '');
    const primaryDetail = extractApiMessage(primaryErrBody) || primaryRes.statusText;

    if (!shouldFallbackToForwardCommit(primaryRes.status, primaryDetail)) {
      const classified = classifyGitHubError(
        new Error(`GitHub REST ref update HTTP error ${primaryRes.status}: ${primaryDetail}`),
        { repo: repoSlug, branch }
      );
      return {
        status: 'ERROR',
        branch,
        errorCode: classified.code,
        retryable: classified.retryable,
        errorMessage: classified.message,
      };
    }

    // 3. Fallback strategy: create a forward tree-snapshot commit on top of expectedHeadOid
    const targetCommitRes = await fetch(`${repoApiBase}/git/commits/${encodeURIComponent(targetOid)}`, {
      method: 'GET',
      headers: readHeaders,
    });
    if (!targetCommitRes.ok) {
      const errBody = await targetCommitRes.text().catch(() => '');
      const detail = extractApiMessage(errBody) || targetCommitRes.statusText;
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
    const targetTreeSha =
      typeof targetCommitData?.tree?.sha === 'string' ? targetCommitData.tree.sha.trim() : '';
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
      req.commitMessage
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
      const detail = extractApiMessage(errBody) || createCommitRes.statusText;
      const classified = classifyGitHubError(
        new Error(`GitHub REST create commit HTTP error ${createCommitRes.status}: ${detail}`),
        { repo: repoSlug, branch }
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
    const newCommitOid =
      typeof createdCommit?.sha === 'string' ? createdCommit.sha.trim().toLowerCase() : '';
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
    const ffDetail = extractApiMessage(ffErrBody) || ffRes.statusText;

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
      (ffRes.status === 403 &&
        !isRateLimitBody(ffDetail) &&
        !isAuthFailureBody(ffDetail) &&
        !isWorkflowAuthFailure(ffDetail)) ||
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
      { repo: repoSlug, branch }
    );
    return {
      status: 'ERROR',
      branch,
      errorCode: classified.code,
      retryable: classified.retryable,
      errorMessage: classified.message,
    };
  } catch (err: any) {
    const classified = classifyGitHubError(err, { repo: repoSlug, branch });
    return {
      status: 'ERROR',
      branch,
      errorCode: classified.code,
      retryable: classified.retryable,
      errorMessage: classified.message || `Unexpected error during ${direction}.`,
    };
  }
}

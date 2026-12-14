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

import type { WorkerHistoryMode, WorkerHistoryRequest, WorkerHistoryResponse } from '../types';
import { parseRepoOwner, classifyGitHubError } from '../utils/github';
import {
  SAFE_REPO_SEGMENT_PATTERN,
  normalizeBranchName,
  isValidBranchName,
  encodeBranchPath,
  buildGithubRestHeaders,
  extractGithubApiMessage,
} from '../utils/githubRest';
import {
  OID_REGEX,
  shouldFallbackToForwardCommit,
  fetchLiveBranchRefOid,
  executeForwardRevertCommit,
} from './historyRevertCommit';

export const normalizeHistoryBranch = normalizeBranchName;

export async function handleHistoryRequest(
  req: WorkerHistoryRequest,
  githubToken: string,
): Promise<WorkerHistoryResponse> {
  if (!req || typeof req !== 'object') {
    return {
      status: 'ERROR',
      errorCode: 'VALIDATION_FAILED',
      errorMessage: 'Missing history request body.',
    };
  }

  const rawRepo = typeof req.repo === 'string' ? req.repo.trim() : '';
  if (!rawRepo) {
    return {
      status: 'ERROR',
      errorCode: 'VALIDATION_FAILED',
      errorMessage: 'Missing required field: "repo".',
    };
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

  let preferredMode: WorkerHistoryMode = 'ref_move';
  if (req.preferredMode !== undefined) {
    if (req.preferredMode !== 'ref_move' && req.preferredMode !== 'revert_commit') {
      return {
        status: 'ERROR',
        errorCode: 'VALIDATION_FAILED',
        errorMessage: 'Invalid "preferredMode": expected "ref_move" or "revert_commit".',
      };
    }
    preferredMode = req.preferredMode;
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
  const readHeaders = buildGithubRestHeaders(githubToken, false);
  const writeHeaders = buildGithubRestHeaders(githubToken, true);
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

    // 2. Primary strategy: clean ref pointer move (skipped when preferredMode === 'revert_commit')
    if (preferredMode !== 'revert_commit') {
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
      const primaryDetail = extractGithubApiMessage(primaryErrBody) || primaryRes.statusText;

      if (!shouldFallbackToForwardCommit(primaryRes.status, primaryDetail)) {
        const classified = classifyGitHubError(
          new Error(`GitHub REST ref update HTTP error ${primaryRes.status}: ${primaryDetail}`),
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
    }

    // 3. Forward tree-snapshot revert/reapply commit on top of expectedHeadOid
    return await executeForwardRevertCommit({
      repoApiBase,
      repoSlug,
      branch,
      direction,
      expectedHeadOid,
      targetOid,
      rawCommitMessage: req.commitMessage,
      explicitRevertMode: preferredMode === 'revert_commit',
      refUpdateUrl,
      readHeaders,
      writeHeaders,
    });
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

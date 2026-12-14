/**
 * Read-only POST /api/branch-head handler (replaces removed open POST /graphql proxy).
 * Pure Web APIs only — zero Node.js imports.
 */

import type { WorkerBranchHeadRequest, WorkerBranchHeadResponse } from '../types';
import { parseRepoOwner, getBranchHeadOid, classifyGitHubError } from '../utils/github';
import { SAFE_REPO_SEGMENT_PATTERN, normalizeBranchName, isValidBranchName } from '../utils/githubRest';

const OID_REGEX = /^[0-9a-f]{40}$/i;

function validationError(errorMessage: string): WorkerBranchHeadResponse {
  return {
    status: 'ERROR',
    errorCode: 'VALIDATION_FAILED',
    retryable: false,
    errorMessage,
  };
}

export async function handleBranchHeadRequest(
  req: WorkerBranchHeadRequest,
  githubToken: string,
): Promise<WorkerBranchHeadResponse> {
  if (!req || typeof req !== 'object') {
    return validationError('Missing branch-head request body.');
  }

  const rawRepo = typeof req.repo === 'string' ? req.repo.trim() : '';
  if (!rawRepo) {
    return validationError('Missing required field: "repo".');
  }

  let owner = '';
  let repo = '';
  try {
    ({ owner, repo } = parseRepoOwner(rawRepo));
  } catch (err: any) {
    return validationError(err?.message || 'Invalid repository format.');
  }

  if (!SAFE_REPO_SEGMENT_PATTERN.test(owner) || !SAFE_REPO_SEGMENT_PATTERN.test(repo)) {
    return validationError(`Invalid repository format "${rawRepo}". Expected "owner/repo".`);
  }

  const branch = normalizeBranchName(req.branch);
  if (!branch || !isValidBranchName(branch)) {
    return validationError('Missing or invalid required field: "branch".');
  }

  const repoSlug = `${owner}/${repo}`;
  try {
    const { headOid, resolvedBranch } = await getBranchHeadOid(owner, repo, branch, githubToken);
    if (!headOid || !OID_REGEX.test(headOid)) {
      return {
        status: 'ERROR',
        errorCode: 'UPSTREAM_ERROR',
        retryable: true,
        errorMessage: `GitHub did not return a valid 40-char HEAD OID for ${repoSlug}@${branch}.`,
      };
    }

    return {
      status: 'OK',
      headOid: headOid.toLowerCase(),
      resolvedBranch: resolvedBranch || branch,
    };
  } catch (err: unknown) {
    const classified = classifyGitHubError(err, { repo: repoSlug, branch });
    return {
      status: 'ERROR',
      errorCode: classified.code,
      retryable: classified.retryable,
      errorMessage: classified.message || `Failed to resolve branch head for ${repoSlug}@${branch}.`,
    };
  }
}

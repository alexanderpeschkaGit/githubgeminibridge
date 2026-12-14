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

const MAX_LEGACY_GRAPHQL_QUERY_CHARS = 512;
const LEGACY_BRANCH_HEAD_QUERY_RE =
  /^query\s+(?:Get)?BranchHead\(\$owner:String![, ]\$repo:String![, ]\$branch:String!\)\{repository\(owner:\$owner[, ]name:\$repo\)\{ref\(qualifiedName:\$branch\)\{(?:name )?target\{oid\}\}\}\}$/;
const ALLOWED_TOP_LEVEL_KEYS = new Set(['query', 'variables', 'operationName']);
const ALLOWED_VARIABLE_KEYS = new Set(['owner', 'repo', 'branch']);

function normalizeGraphqlShape(raw: string): string {
  return raw
    .trim()
    .replace(/\s+/g, ' ')
    .replace(/\s*([(){}:,!])\s*/g, '$1');
}

export interface LegacyBranchHeadGraphqlShimResult {
  status: number;
  body: Record<string, unknown>;
}

/**
 * Strictly validates the bounded legacy HUD `BranchHead` GraphQL payload.
 * Returns `null` for any other query, mutation, extra field, or malformed variables
 * so the caller rejects them with HTTP 404 and zero upstream GitHub calls.
 */
export function parseLegacyBranchHeadGraphqlRequest(rawBody: unknown): WorkerBranchHeadRequest | null {
  if (!rawBody || typeof rawBody !== 'object' || Array.isArray(rawBody)) {
    return null;
  }
  const payload = rawBody as Record<string, unknown>;
  for (const key of Object.keys(payload)) {
    if (!ALLOWED_TOP_LEVEL_KEYS.has(key)) {
      return null;
    }
  }

  if (
    payload.operationName !== undefined &&
    payload.operationName !== null &&
    payload.operationName !== 'BranchHead' &&
    payload.operationName !== 'GetBranchHead'
  ) {
    return null;
  }

  if (typeof payload.query !== 'string' || payload.query.length === 0 || payload.query.length > MAX_LEGACY_GRAPHQL_QUERY_CHARS) {
    return null;
  }
  if (!LEGACY_BRANCH_HEAD_QUERY_RE.test(normalizeGraphqlShape(payload.query))) {
    return null;
  }

  const vars = payload.variables;
  if (!vars || typeof vars !== 'object' || Array.isArray(vars)) {
    return null;
  }
  const varObj = vars as Record<string, unknown>;
  const varKeys = Object.keys(varObj);
  if (varKeys.length !== 3 || varKeys.some((key) => !ALLOWED_VARIABLE_KEYS.has(key))) {
    return null;
  }

  const owner = typeof varObj.owner === 'string' ? varObj.owner.trim() : '';
  const repo = typeof varObj.repo === 'string' ? varObj.repo.trim() : '';
  const rawBranch = typeof varObj.branch === 'string' ? varObj.branch.trim() : '';

  if (!SAFE_REPO_SEGMENT_PATTERN.test(owner) || !SAFE_REPO_SEGMENT_PATTERN.test(repo)) {
    return null;
  }
  const branch = normalizeBranchName(rawBranch);
  if (!branch || !isValidBranchName(branch)) {
    return null;
  }

  return {
    repo: `${owner}/${repo}`,
    branch,
  };
}

/**
 * Temporary 1-release compatibility shim for legacy HUD `POST /graphql` BranchHead
 * lookups. Delegates exclusively to `handleBranchHeadRequest` and returns `null` for
 * any non-BranchHead request so `index.ts` returns HTTP 404 with zero upstream calls.
 */
export async function handleLegacyBranchHeadGraphqlRequest(
  rawBody: unknown,
  githubToken: string,
): Promise<LegacyBranchHeadGraphqlShimResult | null> {
  const branchHeadReq = parseLegacyBranchHeadGraphqlRequest(rawBody);
  if (!branchHeadReq) {
    return null;
  }

  const headResult = await handleBranchHeadRequest(branchHeadReq, githubToken);
  if (headResult.status === 'OK' && headResult.headOid) {
    return {
      status: 200,
      body: {
        data: {
          repository: {
            ref: {
              target: {
                oid: headResult.headOid,
              },
            },
          },
        },
      },
    };
  }

  if (headResult.errorCode === 'BRANCH_NOT_FOUND') {
    return {
      status: 200,
      body: {
        data: {
          repository: {
            ref: null,
          },
        },
      },
    };
  }

  const message = headResult.errorMessage || 'Failed to resolve branch head.';
  return {
    status: 400,
    body: {
      error: message,
      errors: [{ message }],
    },
  };
}

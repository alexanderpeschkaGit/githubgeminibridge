/**
 * Module: mergerPreflight.ts
 * Request validation, compare-payload metadata parsing, and opt-in forbidden-file
 * preflight auditing for POST /api/merge.
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import type { MergeBumpKind, WorkerMergeRequest, WorkerMergeResponse } from '../types';
import { parseRepoOwner } from '../utils/github';
import { SAFE_REPO_SEGMENT_PATTERN, normalizeBranchName, isValidBranchName } from '../utils/githubRest';
import { compileBridgePathPatterns, matchesCompiledBridgePathPatterns } from '../utils/repoConfig';
import type { DirectSquashCompareMeta } from './mergerDirectSquash';
import { validateMergeBump } from './mergerTitle';

export const BRIDGE_SELF_FORBIDDEN_MERGE_PATTERNS: readonly RegExp[] = [
  /(^|\/)server\.mjs$/,
  /^package\.json$/,
  /(^|\/)dist\//,
  /^gemini-bridge\.user\.js$/,
  /^public\/assets\/aistudio\//,
  /^scripts\/dev-server/,
  /^scripts\/hud-preview-entry\.mjs$/,
];

/** @deprecated Pass explicit patterns via `.bridge.json` (`forbiddenMergePaths`); never applied implicitly. */
export const FORBIDDEN_MERGE_PATTERNS: readonly RegExp[] = BRIDGE_SELF_FORBIDDEN_MERGE_PATTERNS;

export interface CompareFileEntry {
  filename?: unknown;
  previous_filename?: unknown;
}

export interface RawCompareResponse {
  status?: unknown;
  behind_by?: unknown;
  ahead_by?: unknown;
  base_commit?: { sha?: unknown };
  commits?: Array<{ sha?: unknown; commit?: { tree?: { sha?: unknown } } }>;
  files?: CompareFileEntry[];
}

export interface ValidatedMergeRequest {
  owner: string;
  repo: string;
  baseBranch: string;
  targetBranch: string;
  bump: MergeBumpKind;
}

export const normalizeMergeBranch = normalizeBranchName;

export function normalizeAuditPath(rawPath: string): string {
  return rawPath
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
}

/**
 * Checks all changed file entries (including `previous_filename` for renames)
 * against opt-in forbidden merge patterns (ReDoS-safe globs or RegExps) and returns
 * deduplicated matching paths. Returns `[]` when no patterns are configured.
 */
export function findForbiddenMergeFiles(
  files: ReadonlyArray<CompareFileEntry | null | undefined>,
  forbiddenPatterns?: readonly (string | RegExp)[],
): string[] {
  if (!forbiddenPatterns || forbiddenPatterns.length === 0) {
    return [];
  }
  const stringPatterns: string[] = [];
  const regexPatterns: RegExp[] = [];
  for (const pattern of forbiddenPatterns) {
    if (typeof pattern === 'string') {
      stringPatterns.push(pattern);
    } else {
      regexPatterns.push(pattern);
    }
  }
  const compiledGlobs = stringPatterns.length > 0 ? compileBridgePathPatterns(stringPatterns) : [];
  const seen = new Set<string>();
  const forbidden: string[] = [];

  for (const entry of files) {
    if (!entry) continue;
    const candidates = [entry.filename, entry.previous_filename];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || !candidate.trim()) continue;
      const normalized = normalizeAuditPath(candidate.trim());
      if (!normalized || seen.has(normalized)) continue;
      const isBlocked =
        (compiledGlobs.length > 0 && matchesCompiledBridgePathPatterns(normalized, compiledGlobs)) ||
        regexPatterns.some((pattern) => pattern.test(normalized));
      if (isBlocked) {
        seen.add(normalized);
        forbidden.push(normalized);
      }
    }
  }

  return forbidden;
}

export function validateMergeRequest(
  req: WorkerMergeRequest,
): { ok: true; value: ValidatedMergeRequest } | { ok: false; response: WorkerMergeResponse } {
  if (!req || typeof req !== 'object') {
    return { ok: false, response: { status: 'ERROR', errorMessage: 'Missing merge request body.' } };
  }

  const rawRepo = typeof req.repo === 'string' ? req.repo.trim() : '';
  if (!rawRepo) {
    return { ok: false, response: { status: 'ERROR', errorMessage: 'Missing required field: "repo".' } };
  }

  let owner = '';
  let repo = '';
  try {
    const parsed = parseRepoOwner(rawRepo);
    owner = parsed.owner;
    repo = parsed.repo;
  } catch (err: any) {
    return {
      ok: false,
      response: {
        status: 'ERROR',
        errorMessage: err?.message || 'Invalid repository format.',
      },
    };
  }

  if (!SAFE_REPO_SEGMENT_PATTERN.test(owner) || !SAFE_REPO_SEGMENT_PATTERN.test(repo)) {
    return {
      ok: false,
      response: {
        status: 'ERROR',
        errorMessage: `Invalid repository format "${rawRepo}". Expected "owner/repo".`,
      },
    };
  }

  const baseBranch = normalizeMergeBranch(req.baseBranch);
  const targetBranch = normalizeMergeBranch(req.targetBranch);

  if (!baseBranch) {
    return {
      ok: false,
      response: {
        status: 'ERROR',
        errorMessage: 'Missing required field: "baseBranch".',
      },
    };
  }
  if (!targetBranch) {
    return {
      ok: false,
      response: {
        status: 'ERROR',
        errorMessage: 'Missing required field: "targetBranch".',
      },
    };
  }
  if (!isValidBranchName(baseBranch) || !isValidBranchName(targetBranch)) {
    return {
      ok: false,
      response: {
        status: 'ERROR',
        errorMessage: 'Invalid branch name provided for baseBranch or targetBranch.',
      },
    };
  }
  if (baseBranch === targetBranch) {
    return {
      ok: false,
      response: {
        status: 'ERROR',
        errorMessage: `baseBranch and targetBranch must be different (both are "${baseBranch}").`,
      },
    };
  }
  const bumpCheck = validateMergeBump(req.bump);
  if (!bumpCheck.ok) {
    return { ok: false, response: { status: 'ERROR', errorMessage: bumpCheck.errorMessage } };
  }

  return {
    ok: true,
    value: {
      owner,
      repo,
      baseBranch,
      targetBranch,
      bump: bumpCheck.bump,
    },
  };
}

export function extractCompareMeta(compareData: RawCompareResponse | null): {
  files: CompareFileEntry[];
  changedFileCount: number;
  compareMeta: DirectSquashCompareMeta;
} {
  const files = Array.isArray(compareData?.files) ? compareData.files : [];
  const changedFileCount = files.length;

  const compareCommits = Array.isArray(compareData?.commits) ? compareData.commits : [];
  const aheadBy = typeof compareData?.ahead_by === 'number' ? compareData.ahead_by : undefined;
  const hasExactTipCommit = compareCommits.length > 0 && aheadBy !== undefined && compareCommits.length === aheadBy;
  const tipCommit = hasExactTipCommit ? compareCommits[compareCommits.length - 1] : undefined;
  const compareMeta: DirectSquashCompareMeta = {
    status: typeof compareData?.status === 'string' ? compareData.status : undefined,
    behindBy: typeof compareData?.behind_by === 'number' ? compareData.behind_by : undefined,
    aheadBy,
    baseHeadOid: typeof compareData?.base_commit?.sha === 'string' ? compareData.base_commit.sha.trim() : undefined,
    targetHeadOid: typeof tipCommit?.sha === 'string' ? tipCommit.sha.trim() : undefined,
    targetTreeSha: typeof tipCommit?.commit?.tree?.sha === 'string' ? tipCommit.commit.tree.sha.trim() : undefined,
  };

  return { files, changedFileCount, compareMeta };
}

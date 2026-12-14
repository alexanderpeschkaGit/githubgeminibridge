/**
 * Module: merger.ts
 * Implements POST /api/merge: compares baseBranch...targetBranch via GitHub REST API,
 * enforces forbidden-file preflight rules before touching PRs, supports dry-run validation,
 * finds or creates an open PR, performs Squash & Merge, and optionally deletes the feature branch.
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import type { WorkerMergeRequest, WorkerMergeResponse } from '../types';
import { classifyGitHubError } from '../utils/github';
import { encodeBranchPath, buildGithubRestHeaders, extractGithubApiMessage } from '../utils/githubRest';
import { executeDirectSquashFallback } from './mergerDirectSquash';
import { resolveMergeCommitTitle } from './mergerTitle';
import { executePrSquashMergeWithRetry, type MergeRetryOptions } from './mergerPrReady';
import { fetchRepoBridgeConfig, clearRepoBridgeConfigCache } from '../utils/repoConfig';
import {
  findForbiddenMergeFiles,
  validateMergeRequest,
  extractCompareMeta,
  type RawCompareResponse,
} from './mergerPreflight';
import { deleteBranchRef, findOrCreatePullRequest } from './mergerPullRequest';

export { clearRepoBridgeConfigCache };
export {
  BRIDGE_SELF_FORBIDDEN_MERGE_PATTERNS,
  FORBIDDEN_MERGE_PATTERNS,
  type CompareFileEntry,
  normalizeMergeBranch,
  findForbiddenMergeFiles,
} from './mergerPreflight';

export async function handleMergeRequest(
  req: WorkerMergeRequest,
  githubToken: string,
  options?: MergeRetryOptions,
): Promise<WorkerMergeResponse> {
  const validated = validateMergeRequest(req);
  if (!validated.ok) {
    return validated.response;
  }
  const { owner, repo, baseBranch, targetBranch, bump } = validated.value;

  const repoSlug = `${owner}/${repo}`;
  const repoApiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const readHeaders = buildGithubRestHeaders(githubToken, false);
  const writeHeaders = buildGithubRestHeaders(githubToken, true);

  try {
    // 1. Compare baseBranch...targetBranch and load optional base-branch .bridge.json in parallel
    const compareUrl = `${repoApiBase}/compare/${encodeBranchPath(baseBranch)}...${encodeBranchPath(targetBranch)}?per_page=300`;
    const [compareRes, repoConfigResult] = await Promise.all([
      fetch(compareUrl, {
        method: 'GET',
        headers: readHeaders,
      }),
      fetchRepoBridgeConfig(owner, repo, baseBranch, githubToken),
    ]);
    if (!compareRes.ok) {
      const errBody = await compareRes.text().catch(() => '');
      if (compareRes.status === 404) {
        return {
          status: 'ERROR',
          errorMessage: `Could not compare "${baseBranch}...${targetBranch}" in ${repoSlug} (branch or repository not found).`,
        };
      }
      const detail = extractGithubApiMessage(errBody) || compareRes.statusText;
      const classified = classifyGitHubError(
        new Error(`GitHub REST compare HTTP error ${compareRes.status}: ${detail}`),
        { repo: repoSlug, branch: targetBranch },
      );
      return { status: 'ERROR', errorMessage: classified.message };
    }

    const compareData = (await compareRes.json().catch(() => null)) as RawCompareResponse | null;
    const { files, changedFileCount, compareMeta } = extractCompareMeta(compareData);

    if (changedFileCount === 0) {
      return {
        status: 'NO_CHANGES_NEEDED',
        changedFileCount: 0,
      };
    }

    // 2. Opt-in forbidden-file preflight audit from .bridge.json (strictly before creating/modifying any PR)
    if (repoConfigResult.found && repoConfigResult.parseError) {
      return {
        status: 'PREFLIGHT_FAILED',
        changedFileCount,
        errorMessage: `Invalid .bridge.json on base branch "${baseBranch}": ${repoConfigResult.parseError}`,
      };
    }
    if (repoConfigResult.fetchError) {
      return {
        status: 'ERROR',
        changedFileCount,
        errorMessage: `Could not load .bridge.json on base branch "${baseBranch}": ${repoConfigResult.fetchError} Aborting merge to avoid bypassing repository merge guards.`,
      };
    }
    const forbiddenFiles = findForbiddenMergeFiles(files, repoConfigResult.config.forbiddenMergePaths);
    if (forbiddenFiles.length > 0) {
      return {
        status: 'PREFLIGHT_FAILED',
        forbiddenFiles,
        changedFileCount,
        errorMessage: `Blocked forbidden file(s) from merging into "${baseBranch}": ${forbiddenFiles.join(', ')}`,
      };
    }

    // 3. Dry-run exit
    if (req.dryRun === true) {
      return {
        status: 'VALIDATED',
        changedFileCount,
      };
    }

    // 4. Find existing open PR or create a new one (fall back to direct squash on PR 403)
    const { effectiveTitle, commitTitle } = resolveMergeCommitTitle(baseBranch, targetBranch, req.title, bump);
    const shouldDeleteBranch = req.deleteBranch !== false;

    const prResult = await findOrCreatePullRequest({
      repoApiBase,
      owner,
      repo,
      repoSlug,
      baseBranch,
      targetBranch,
      effectiveTitle,
      changedFileCount,
      readHeaders,
      writeHeaders,
    });
    if (!prResult.ok) {
      if (prResult.permissionFallback) {
        return executeDirectSquashFallback({
          repoApiBase,
          repoSlug,
          baseBranch,
          targetBranch,
          effectiveTitle,
          changedFileCount,
          deleteBranch: shouldDeleteBranch,
          readHeaders,
          writeHeaders,
          compareMeta,
          prErrorMessage: prResult.prErrorMessage,
          deleteBranchRef,
        });
      }
      return prResult.response;
    }

    const pr = prResult.pr;
    const pullRequestUrl = pr.url || `https://github.com/${owner}/${repo}/pull/${pr.number}`;

    // 5. Execute Squash & Merge (with bounded PR mergeability wait/retry on transient 405/409)
    const mergeExec = await executePrSquashMergeWithRetry({
      repoApiBase,
      repoSlug,
      baseBranch,
      prNumber: pr.number,
      pullRequestUrl,
      changedFileCount,
      commitTitle,
      readHeaders,
      writeHeaders,
      options,
    });
    if (!mergeExec.ok) {
      return mergeExec.response;
    }
    const mergeCommitOid = mergeExec.mergeCommitOid;

    // 6. Delete feature branch ref unless explicitly disabled
    const branchDeleted = shouldDeleteBranch ? await deleteBranchRef(repoApiBase, targetBranch, readHeaders) : false;

    return {
      status: 'MERGED',
      mergeMethod: 'pr_squash',
      mergeCommitOid,
      pullRequestNumber: pr.number,
      pullRequestUrl,
      changedFileCount,
      branchDeleted,
      ...(mergeExec.waitAttempts > 0 ? { waitAttempts: mergeExec.waitAttempts } : {}),
    };
  } catch (err: any) {
    const classified = classifyGitHubError(err, {
      repo: repoSlug,
      branch: targetBranch,
    });
    return {
      status: 'ERROR',
      errorMessage: classified.message || 'Unexpected error during branch merge.',
    };
  }
}

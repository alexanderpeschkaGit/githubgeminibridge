import type { GitHubCommitResult, GitHubErrorCode } from "../types";
import {
  BranchNotFoundError,
  getBranchHeadOid,
  fetchMultipleFilesViaGraphQL,
  createCommitOnBranch,
} from "../utils/github";
import { classifyGitHubError } from "../utils/githubError";
import {
  resolveOrCreateTarget,
  normalizeBranch,
  type BranchHeadInfo,
} from "./branchResolver";

export interface GitPipelineApplyContext {
  existingFiles: Record<string, string | null>;
  sourceInfo: BranchHeadInfo;
  targetInfo: BranchHeadInfo;
  commitBranch: string;
  commitExpectedHeadOid: string;
  createdBranch: boolean;
  isDistinctTarget: boolean;
  headMoved: boolean;
  headMovedBranch?: string;
  previousHeadOid?: string;
  targetBranchPendingCreate?: boolean;
}

export type GitPipelineApplyDecision<TEarly> =
  | { kind: "EARLY_RETURN"; response: TEarly }
  | {
      kind: "COMMIT";
      additions: { path: string; contents: string }[];
      deletions: { path: string }[];
      commitMessage: string;
    };

export interface GitPipelineParams<TEarly> {
  owner: string;
  repo: string;
  baseBranch: string;
  effectiveTargetBranch: string;
  expectedHeadOid?: string;
  expectedTargetHeadOid?: string;
  createBranchIfNeeded?: boolean;
  dryRun?: boolean;
  pathsToFetch: string[];
  githubToken: string;
  onApply: (
    ctx: GitPipelineApplyContext,
  ) => Promise<GitPipelineApplyDecision<TEarly>>;
}

export type GitPipelineOutcome<TEarly> =
  | { kind: "EARLY_RETURN"; response: TEarly }
  | {
      kind: "COMMITTED";
      commit: GitHubCommitResult;
      previousHeadOid: string;
      newHeadOid: string;
      commitUrl: string;
      sourceBranch: string;
      targetBranch: string;
      createdBranch: boolean;
      isDistinctTarget: boolean;
      pullRequestUrl?: string;
      filesChanged: number;
    }
  | {
      kind: "GIT_CONFLICT";
      errorCode: "GIT_CONFLICT";
      retryable: true;
      newHeadOid?: string;
      targetBranch?: string;
      errorMessage: string;
    }
  | {
      kind: "BRANCH_NOT_FOUND_DISALLOWED";
      errorMessage: string;
    }
  | {
      kind: "UPSTREAM_ERROR";
      httpStatus: number;
      errorCode: GitHubErrorCode;
      retryable: boolean;
      targetBranch?: string;
      errorMessage: string;
      rawMessage: string;
    };

function toUpstreamError(
  err: unknown,
  repoSlug: string,
  branch: string,
  messagePrefix: string,
  options?: {
    operation?: string;
    paths?: readonly string[];
    includeTargetBranch?: boolean;
    preservePrefixInRaw?: boolean;
  },
): Extract<GitPipelineOutcome<never>, { kind: "UPSTREAM_ERROR" }> {
  const classified = classifyGitHubError(err, {
    repo: repoSlug,
    branch,
    ...(options?.operation ? { operation: options.operation } : {}),
    ...(options?.paths ? { paths: options.paths } : {}),
  });
  const prefixedMessage = `${messagePrefix}${classified.message}`;
  return {
    kind: "UPSTREAM_ERROR",
    httpStatus: classified.httpStatus,
    errorCode: classified.code,
    retryable: classified.retryable,
    ...(options?.includeTargetBranch ? { targetBranch: branch } : {}),
    errorMessage: prefixedMessage,
    rawMessage: options?.preservePrefixInRaw
      ? prefixedMessage
      : classified.message,
  };
}

/**
 * Shared GitHub patch & commit orchestrator for both V2 (/api/patch) and V1 (/push, /commit).
 * Handles source HEAD freshness, same-branch parallel blob prefetching, target branch
 * resolution/creation, snapshot blob reads, and atomic commits with conflict recovery.
 */
export async function executeGitPatchPipeline<TEarly>(
  params: GitPipelineParams<TEarly>,
): Promise<GitPipelineOutcome<TEarly>> {
  const { owner, repo, baseBranch, effectiveTargetBranch, githubToken } =
    params;
  const repoSlug = `${owner}/${repo}`;
  const isDistinctTarget =
    normalizeBranch(effectiveTargetBranch) !== normalizeBranch(baseBranch);
  const allTargetPaths = params.pathsToFetch;

  // Same-branch patches need no separate target resolution, so the source HEAD
  // check and the blob read are dispatched together. The HEAD result still gates
  // every mutation: a stale OID returns before onApply runs.
  const canPrefetchSameBranch =
    !isDistinctTarget &&
    Boolean(params.expectedHeadOid) &&
    allTargetPaths.length > 0;
  const headPromise = getBranchHeadOid(owner, repo, baseBranch, githubToken);
  const filesPromise = canPrefetchSameBranch
    ? fetchMultipleFilesViaGraphQL(
        owner,
        repo,
        params.expectedHeadOid!,
        allTargetPaths,
        githubToken,
      )
    : undefined;
  filesPromise?.catch(() => undefined);

  let sourceInfo: BranchHeadInfo;
  try {
    sourceInfo = await headPromise;
  } catch (err: any) {
    return toUpstreamError(
      err,
      repoSlug,
      baseBranch,
      `Failed to resolve branch "${baseBranch}": `,
    );
  }

  let headMoved = false;
  let headMovedBranch: string | undefined;
  let previousHeadOid: string | undefined;
  let sourceHeadStale = false;
  if (params.expectedHeadOid && sourceInfo.headOid !== params.expectedHeadOid) {
    if (!params.dryRun) {
      return {
        kind: "GIT_CONFLICT",
        errorCode: "GIT_CONFLICT",
        retryable: true,
        newHeadOid: sourceInfo.headOid,
        errorMessage: `Expected HEAD "${params.expectedHeadOid}" but branch "${sourceInfo.resolvedBranch}" is at "${sourceInfo.headOid}". Branch moved since your last snapshot; retry against the latest HEAD or reload Repo Mix if the same files changed.`,
      };
    }
    headMoved = true;
    headMovedBranch = sourceInfo.resolvedBranch;
    previousHeadOid = params.expectedHeadOid;
    sourceHeadStale = true;
  }

  let prefetchedFiles: Record<string, string | null> | undefined;
  if (filesPromise && !sourceHeadStale) {
    try {
      prefetchedFiles = await filesPromise;
    } catch (err: any) {
      return toUpstreamError(
        err,
        repoSlug,
        baseBranch,
        "Batch fetch failed for target files: ",
      );
    }
  }

  let targetInfo = sourceInfo;
  let createdBranch = false;
  let targetBranchPendingCreate = false;
  if (isDistinctTarget) {
    try {
      const resolved = await resolveOrCreateTarget({
        owner,
        repo,
        baseBranch,
        effectiveTargetBranch,
        sourceInfo,
        expectedTargetHeadOid: params.expectedTargetHeadOid,
        createBranchIfNeeded: params.createBranchIfNeeded,
        dryRun: params.dryRun,
        githubToken,
        baseOidForCreate: params.dryRun
          ? sourceInfo.headOid
          : params.expectedHeadOid || sourceInfo.headOid,
      });
      targetInfo = resolved.targetInfo;
      createdBranch = resolved.createdBranch;
      targetBranchPendingCreate = Boolean(resolved.simulatedMissingTarget);
    } catch (err: any) {
      if (!(err instanceof BranchNotFoundError)) {
        return toUpstreamError(
          err,
          repoSlug,
          effectiveTargetBranch,
          `Failed to resolve target branch "${effectiveTargetBranch}": `,
        );
      }
      if (params.expectedTargetHeadOid) {
        return {
          kind: "GIT_CONFLICT",
          errorCode: "GIT_CONFLICT",
          retryable: true,
          targetBranch: normalizeBranch(effectiveTargetBranch),
          errorMessage: `Target branch "${effectiveTargetBranch}" no longer exists at expected HEAD "${params.expectedTargetHeadOid}".`,
        };
      }
      if (params.createBranchIfNeeded === false) {
        return {
          kind: "BRANCH_NOT_FOUND_DISALLOWED",
          errorMessage: `Target branch "${effectiveTargetBranch}" does not exist and createBranchIfNeeded is false.`,
        };
      }
      return toUpstreamError(
        err,
        repoSlug,
        effectiveTargetBranch,
        `Target branch "${effectiveTargetBranch}" does not exist and could not be created: `,
      );
    }

    if (
      params.expectedTargetHeadOid &&
      targetInfo.headOid !== params.expectedTargetHeadOid
    ) {
      if (!params.dryRun) {
        return {
          kind: "GIT_CONFLICT",
          errorCode: "GIT_CONFLICT",
          retryable: true,
          newHeadOid: targetInfo.headOid,
          targetBranch: targetInfo.resolvedBranch,
          errorMessage: `Expected target HEAD "${params.expectedTargetHeadOid}" but branch "${targetInfo.resolvedBranch}" is at "${targetInfo.headOid}".`,
        };
      }
      headMoved = true;
      headMovedBranch = targetInfo.resolvedBranch;
      previousHeadOid = params.expectedTargetHeadOid;
    }
  }

  const commitBranch = targetInfo.resolvedBranch;
  const commitExpectedHeadOid = targetInfo.headOid;

  let existingFiles: Record<string, string | null>;
  if (prefetchedFiles !== undefined) {
    existingFiles = prefetchedFiles;
  } else if (allTargetPaths.length === 0) {
    existingFiles = {};
  } else {
    try {
      existingFiles = await fetchMultipleFilesViaGraphQL(
        owner,
        repo,
        commitExpectedHeadOid,
        allTargetPaths,
        githubToken,
      );
    } catch (err: any) {
      return toUpstreamError(
        err,
        repoSlug,
        commitBranch,
        "Batch fetch failed for target files: ",
      );
    }
  }

  const decision = await params.onApply({
    existingFiles,
    sourceInfo,
    targetInfo,
    commitBranch,
    commitExpectedHeadOid,
    createdBranch,
    isDistinctTarget,
    headMoved,
    headMovedBranch,
    previousHeadOid,
    targetBranchPendingCreate,
  });

  if (decision.kind === "EARLY_RETURN") {
    return { kind: "EARLY_RETURN", response: decision.response };
  }

  try {
    const commitResult = await createCommitOnBranch(
      owner,
      repo,
      commitBranch,
      commitExpectedHeadOid,
      decision.commitMessage,
      decision.additions,
      decision.deletions,
      githubToken,
    );
    const compareUrl = `https://github.com/${repoSlug}/compare/${sourceInfo.resolvedBranch}...${commitBranch}?expand=1`;
    return {
      kind: "COMMITTED",
      commit: commitResult,
      previousHeadOid: commitExpectedHeadOid,
      newHeadOid: commitResult.oid,
      commitUrl: commitResult.url,
      sourceBranch: sourceInfo.resolvedBranch,
      targetBranch: commitBranch,
      createdBranch,
      isDistinctTarget,
      pullRequestUrl: isDistinctTarget ? compareUrl : undefined,
      filesChanged: decision.additions.length + decision.deletions.length,
    };
  } catch (err: any) {
    const touchedPaths = [
      ...decision.additions.map((a) => a.path),
      ...decision.deletions.map((d) => d.path),
    ];
    const classified = classifyGitHubError(err, {
      repo: repoSlug,
      branch: commitBranch,
      operation: "commit",
      paths: touchedPaths,
    });
    if (classified.code === "GIT_CONFLICT") {
      const latestHead = classified.actualHeadOid
        ? { headOid: classified.actualHeadOid }
        : await getBranchHeadOid(owner, repo, commitBranch, githubToken).catch(
            () => ({
              headOid: commitExpectedHeadOid,
            }),
          );
      return {
        kind: "GIT_CONFLICT",
        errorCode: "GIT_CONFLICT",
        retryable: true,
        newHeadOid: latestHead.headOid,
        ...(isDistinctTarget ? { targetBranch: commitBranch } : {}),
        errorMessage: classified.message,
      };
    }
    return toUpstreamError(
      err,
      repoSlug,
      commitBranch,
      "Commit execution failed: ",
      {
        operation: "commit",
        paths: touchedPaths,
        includeTargetBranch: isDistinctTarget,
        preservePrefixInRaw: true,
      },
    );
  }
}

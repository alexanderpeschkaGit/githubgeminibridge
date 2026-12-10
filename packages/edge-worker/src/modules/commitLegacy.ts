import type { CommitRequest, FileChangeInput } from "../types";
import {
  normalizeRepoPath,
  findRepoPathIssue,
} from "../../../../shared/repoPaths";
import { parseRepoOwner } from "../utils/github";
import {
  ClientValidationError,
  UpstreamRequestError,
} from "../utils/githubError";
import { executeGitPatchPipeline } from "./gitOrchestrator";
import {
  fileChangeNeedsExistingContent,
  resolveFileContent,
  applyV1ChangesInMemory,
} from "./v1PatchAdapter";

export { ClientValidationError, UpstreamRequestError, resolveFileContent };

export interface LegacyCommitHttpResult {
  httpStatus: number;
  body: Record<string, any>;
}

/**
 * Unified V1 commit handler (/push, /commit, /api/commit, /).
 * Validates legacy payloads and delegates Git orchestration to executeGitPatchPipeline
 * and sequential workingFiles transformation to v1PatchAdapter.
 */
export async function handleCommitRequest(
  body: CommitRequest,
  githubToken: string,
): Promise<LegacyCommitHttpResult> {
  let owner = "";
  let repo = "";
  try {
    const parsed = parseRepoOwner(body.repo || "", body.owner);
    owner = parsed.owner;
    repo = parsed.repo;
  } catch {
    throw new ClientValidationError(
      'Missing required fields: Repository must be specified as "owner/repo" or separate "owner" and "repo".',
    );
  }

  const commitMessage = (body.commitMessage || body.message || "").trim();
  if (!commitMessage) {
    throw new ClientValidationError(
      'Missing required field: "commitMessage" (or "message") must be specified.',
    );
  }

  const fileChanges = body.changes || body.files || [];
  const deletions = body.deletions || [];
  if (fileChanges.length === 0 && deletions.length === 0) {
    throw new ClientValidationError(
      'Commit must include at least one entry in "changes" or "files" or "deletions".',
    );
  }

  if (
    body.expectedTargetHeadOid !== undefined &&
    (typeof body.expectedTargetHeadOid !== "string" ||
      !/^[0-9a-f]{40}$/i.test(body.expectedTargetHeadOid))
  ) {
    throw new ClientValidationError(
      "expectedTargetHeadOid must be a 40-character Git commit OID.",
    );
  }

  const normalizedChanges: FileChangeInput[] = fileChanges.map((fileInput) => {
    const pathIssue = findRepoPathIssue(fileInput.path);
    if (pathIssue) throw new ClientValidationError(pathIssue);
    return { ...fileInput, path: normalizeRepoPath(fileInput.path) };
  });

  const formattedDeletions: { path: string }[] = deletions.map((del) => {
    const rawPath = typeof del === "string" ? del : del.path;
    const pathIssue = findRepoPathIssue(rawPath);
    if (pathIssue) throw new ClientValidationError(pathIssue);
    return { path: normalizeRepoPath(rawPath) };
  });

  const effectiveTargetBranch = (
    body.targetBranch ||
    body.branch ||
    "main"
  ).trim();
  const baseBranch = (
    body.baseBranch ||
    body.branch ||
    effectiveTargetBranch
  ).trim();
  const pathsToFetch = Array.from(
    new Set(
      normalizedChanges
        .filter(fileChangeNeedsExistingContent)
        .map((c) => c.path),
    ),
  );

  const outcome = await executeGitPatchPipeline<never>({
    owner,
    repo,
    baseBranch,
    effectiveTargetBranch,
    expectedHeadOid: body.expectedHeadOid,
    expectedTargetHeadOid: body.expectedTargetHeadOid,
    createBranchIfNeeded: body.createBranchIfNeeded,
    dryRun: false,
    pathsToFetch,
    githubToken,
    onApply: async (ctx) => {
      const { additions, deletions: resolvedDeletions } =
        await applyV1ChangesInMemory({
          normalizedChanges,
          formattedDeletions,
          existingFiles: ctx.existingFiles,
          commitBranch: ctx.commitBranch,
          commitExpectedHeadOid: ctx.commitExpectedHeadOid,
        });
      return {
        kind: "COMMIT",
        additions,
        deletions: resolvedDeletions,
        commitMessage,
      };
    },
  });

  switch (outcome.kind) {
    case "COMMITTED":
      return {
        httpStatus: 200,
        body: {
          success: true,
          status: "COMMITTED",
          commit: outcome.commit,
          newHeadOid: outcome.newHeadOid,
          commitUrl: outcome.commitUrl,
          branch: outcome.targetBranch,
          targetBranch: outcome.targetBranch,
          createdBranch: outcome.createdBranch,
          ...(outcome.pullRequestUrl
            ? { pullRequestUrl: outcome.pullRequestUrl }
            : {}),
          repository: `${owner}/${repo}`,
          filesChanged: outcome.filesChanged,
        },
      };
    case "GIT_CONFLICT":
      return {
        httpStatus: 409,
        body: {
          success: false,
          error: outcome.errorMessage,
          status: "GIT_CONFLICT",
          errorCode: "GIT_CONFLICT",
          retryable: true,
          ...(outcome.newHeadOid ? { newHeadOid: outcome.newHeadOid } : {}),
          ...(outcome.targetBranch
            ? { targetBranch: outcome.targetBranch }
            : {}),
          errorMessage: outcome.errorMessage,
        },
      };
    case "BRANCH_NOT_FOUND_DISALLOWED":
      throw new ClientValidationError(outcome.errorMessage);
    case "UPSTREAM_ERROR":
      throw new UpstreamRequestError(
        outcome.rawMessage,
        outcome.httpStatus,
        outcome.errorCode,
        outcome.retryable,
      );
    case "EARLY_RETURN":
      throw new UpstreamRequestError(
        "Unexpected early return in V1 commit pipeline",
      );
  }
}

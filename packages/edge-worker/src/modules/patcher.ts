import type {
  FilePatchOperation,
  GeminiPatchPayload,
  WorkerPatchRequest,
  LinterError,
  WorkerPatchResponse,
} from '../types';
import { utf8ToBase64 } from '../utils/encoding';
import { normalizeRepoPath, findRepoPathIssue } from '../../../../shared/repoPaths';
import { parseRepoOwner } from '../utils/github';
import { normalizeBranch } from './branchResolver';
import { executeGitPatchPipeline, type GitPipelineOutcome } from './gitOrchestrator';
import { runPreflightLinter } from './linter';
import { buildFailedFileContexts } from './patchDiagnostics';
import { buildDryRunDiffSummary } from './patchDiffSummary';
import {
  type PreflightLinterHook as PreflightLinterHookType,
  applyPatchesInMemory as applyPatchesInMemoryImpl,
} from './patchInMemory';

export {
  AmbiguousSearchMatchError,
  LLM_PLACEHOLDER_PATTERNS,
  validateNoPlaceholders,
  checkPlaceholderErrors,
  parseSearchReplaceBlocks,
  applySearchReplace,
} from './searchReplace';
export {
  isUnifiedDiff,
  parseUnifiedDiffHunks,
  extractUnifiedDiffAddedLines,
  applyUnifiedDiff,
  type UnifiedDiffHunk,
} from './unifiedDiff';
export { ClientValidationError, UpstreamRequestError } from '../utils/githubError';
export { resolveFileContent, handleCommitRequest, type LegacyCommitHttpResult } from './commitLegacy';
export { buildDryRunDiffSummary, buildUnifiedDiffFromContents } from './patchDiffSummary';

/**
 * Stage 4 Linter Hook type: enables modules/linter.ts to inject AST/syntax checks
 * into the patch preflight pipeline without modifying patcher.ts.
 */
export type PreflightLinterHook = PreflightLinterHookType;

/**
 * Pure in-memory patch processor.
 * Applies patches, validates placeholders, checks idempotency and executes preflight rules.
 */
export async function applyPatchesInMemory(
  patches: FilePatchOperation[],
  existingFiles: Record<string, string | null>,
  preflight?: GeminiPatchPayload['preflight'],
  preflightHook: PreflightLinterHook = runPreflightLinter,
): Promise<{
  additions: { path: string; content: string }[];
  deletions: { path: string }[];
  errors: LinterError[];
  hasEffectiveChanges: boolean;
  resultingFiles: Record<string, string>;
}> {
  return applyPatchesInMemoryImpl(patches, existingFiles, preflight, preflightHook);
}

function mapPipelineOutcome(outcome: GitPipelineOutcome<WorkerPatchResponse>): WorkerPatchResponse {
  switch (outcome.kind) {
    case 'EARLY_RETURN':
      return outcome.response;
    case 'COMMITTED':
      return {
        status: 'COMMITTED',
        previousHeadOid: outcome.previousHeadOid,
        newHeadOid: outcome.newHeadOid,
        commitUrl: outcome.commitUrl,
        targetBranch: outcome.targetBranch,
        createdBranch: outcome.createdBranch,
        pullRequestUrl: outcome.pullRequestUrl,
      };
    case 'GIT_CONFLICT':
      return {
        status: 'GIT_CONFLICT',
        errorCode: 'GIT_CONFLICT',
        retryable: true,
        ...(outcome.newHeadOid ? { newHeadOid: outcome.newHeadOid } : {}),
        ...(outcome.targetBranch ? { targetBranch: outcome.targetBranch } : {}),
        errorMessage: outcome.errorMessage,
      };
    case 'BRANCH_NOT_FOUND_DISALLOWED':
      return {
        status: 'ERROR',
        errorCode: 'BRANCH_NOT_FOUND',
        retryable: false,
        errorMessage: outcome.errorMessage,
      };
    case 'UPSTREAM_ERROR':
      return {
        status: 'ERROR',
        errorCode: outcome.errorCode,
        retryable: outcome.retryable,
        ...(outcome.targetBranch ? { targetBranch: outcome.targetBranch } : {}),
        errorMessage: outcome.errorMessage,
      };
  }
}

/**
 * Handles POST /api/patch requests (Stage 2 & Stage 4).
 * Validates request invariants and delegates Git orchestration to executeGitPatchPipeline.
 */
export async function handlePatchRequest(
  req: WorkerPatchRequest,
  githubToken: string,
  preflightHook: PreflightLinterHook = runPreflightLinter,
): Promise<WorkerPatchResponse> {
  if (!req.repo || !req.branch || !req.expectedHeadOid || !req.payload?.patches) {
    return {
      status: 'ERROR',
      errorMessage:
        'Missing required fields: "repo", "branch", "expectedHeadOid", and "payload.patches" must be specified.',
    };
  }

  let owner = '';
  let repo = '';
  try {
    ({ owner, repo } = parseRepoOwner(req.repo));
  } catch (err: any) {
    return {
      status: 'ERROR',
      errorMessage: err.message || 'Invalid repository format',
    };
  }

  const baseBranch = req.branch.trim();
  const effectiveTargetBranch = (req.targetBranch || req.branch).trim();
  if (
    req.expectedTargetHeadOid !== undefined &&
    (typeof req.expectedTargetHeadOid !== 'string' || !/^[0-9a-f]{40}$/i.test(req.expectedTargetHeadOid))
  ) {
    return {
      status: 'ERROR',
      errorMessage: 'expectedTargetHeadOid must be a 40-character Git commit OID.',
    };
  }

  // Normalize LLM-supplied paths before any branch creation or GraphQL lookup runs.
  const patches: FilePatchOperation[] = [];
  const pathErrors: LinterError[] = [];
  for (const patch of req.payload.patches) {
    const issue = findRepoPathIssue(patch.path);
    if (issue) {
      pathErrors.push({
        file: patch.path || '(missing path)',
        stage: 'SEARCH_REPLACE',
        message: issue,
      });
      continue;
    }
    patches.push({ ...patch, path: normalizeRepoPath(patch.path) });
  }
  if (pathErrors.length > 0) {
    return { status: 'PREFLIGHT_FAILED', errors: pathErrors };
  }

  if (req.localHeadOid && typeof req.localHeadOid === 'string') {
    const local = req.localHeadOid.trim().toLowerCase();
    const expected = req.expectedHeadOid.trim().toLowerCase();
    if (/^[0-9a-f]{40}$/.test(local) && local !== expected) {
      const isDistinctTarget = normalizeBranch(effectiveTargetBranch) !== normalizeBranch(baseBranch);
      return {
        status: 'LOCAL_HEAD_MISMATCH',
        errorCode: 'GIT_CONFLICT',
        retryable: true,
        localHeadOid: req.localHeadOid.trim(),
        expectedHeadOid: req.expectedHeadOid,
        targetBranch: isDistinctTarget ? effectiveTargetBranch : undefined,
        errorMessage: `Local HEAD "${req.localHeadOid.trim()}" does not match expected HEAD "${req.expectedHeadOid}" for branch "${req.branch}".`,
        suggestions: [
          `Fetch latest: git fetch origin ${req.branch}`,
          `Reset to remote: git checkout -B ${req.branch} origin/${req.branch}`,
          `Or stash local changes: git stash push -u -m "wip-before-bridge"`,
          `Then generate a new RepoMix from the updated branch.`,
        ],
      };
    }
  }

  const outcome = await executeGitPatchPipeline<WorkerPatchResponse>({
    owner,
    repo,
    baseBranch,
    effectiveTargetBranch,
    expectedHeadOid: req.expectedHeadOid,
    expectedTargetHeadOid: req.expectedTargetHeadOid,
    createBranchIfNeeded: req.createBranchIfNeeded,
    dryRun: req.dryRun,
    pathsToFetch: Array.from(new Set(patches.map((p) => p.path))),
    githubToken,
    onApply: async (ctx) => {
      const dryRunMeta = req.dryRun
        ? {
            resolvedSourceHeadOid: ctx.sourceInfo.headOid,
            ...(ctx.headMoved
              ? {
                  headMoved: true,
                  ...(ctx.headMovedBranch ? { headMovedBranch: ctx.headMovedBranch } : {}),
                  previousHeadOid: ctx.previousHeadOid,
                }
              : {}),
            ...(ctx.targetBranchPendingCreate ? { targetBranchPendingCreate: true } : {}),
          }
        : {};
      const patchResult = await applyPatchesInMemory(patches, ctx.existingFiles, req.payload.preflight, preflightHook);
      if (patchResult.errors.length > 0) {
        const effectiveSourceHead = ctx.sourceInfo.headOid;
        const targetDiverged =
          ctx.isDistinctTarget && !ctx.createdBranch && ctx.commitExpectedHeadOid !== effectiveSourceHead;
        const errors = targetDiverged
          ? patchResult.errors.map((err) =>
              err.stage === 'SEARCH_REPLACE'
                ? {
                    ...err,
                    message: `${err.message} (Note: target branch "${ctx.commitBranch}" is at ${ctx.commitExpectedHeadOid.slice(0, 7)} while source "${baseBranch}" is at ${effectiveSourceHead.slice(0, 7)}; "${ctx.commitBranch}" may be stale relative to "${baseBranch}".)`,
                  }
                : err,
            )
          : patchResult.errors;
        const fileContexts = buildFailedFileContexts(errors, ctx.existingFiles, patchResult.resultingFiles);
        const diffSummary = req.dryRun
          ? buildDryRunDiffSummary(patches, ctx.existingFiles, patchResult.resultingFiles, patchResult.deletions)
          : undefined;
        return {
          kind: 'EARLY_RETURN',
          response: {
            status: 'PREFLIGHT_FAILED',
            errors,
            evaluatedBranch: ctx.commitBranch,
            evaluatedHeadOid: ctx.commitExpectedHeadOid,
            ...(ctx.isDistinctTarget ? { targetBranch: ctx.commitBranch } : {}),
            ...dryRunMeta,
            fileContexts,
            ...(diffSummary && diffSummary.length > 0 ? { diffSummary } : {}),
          },
        };
      }
      if (!patchResult.hasEffectiveChanges) {
        return {
          kind: 'EARLY_RETURN',
          response: {
            status: 'NO_CHANGES_NEEDED',
            newHeadOid: ctx.commitExpectedHeadOid,
            targetBranch: ctx.commitBranch,
            createdBranch: req.dryRun ? false : ctx.createdBranch,
            ...(req.dryRun
              ? {
                  evaluatedBranch: ctx.commitBranch,
                  evaluatedHeadOid: ctx.commitExpectedHeadOid,
                  diffSummary: [],
                }
              : {}),
            ...dryRunMeta,
          },
        };
      }
      if (req.dryRun) {
        const diffSummary = buildDryRunDiffSummary(
          patches,
          ctx.existingFiles,
          patchResult.resultingFiles,
          patchResult.deletions,
        );
        return {
          kind: 'EARLY_RETURN',
          response: {
            status: 'VALIDATED',
            newHeadOid: ctx.commitExpectedHeadOid,
            targetBranch: ctx.commitBranch,
            createdBranch: false,
            evaluatedBranch: ctx.commitBranch,
            evaluatedHeadOid: ctx.commitExpectedHeadOid,
            ...dryRunMeta,
            diffSummary,
          },
        };
      }
      return {
        kind: 'COMMIT',
        additions: patchResult.additions.map((a) => ({
          path: a.path,
          contents: utf8ToBase64(a.content),
        })),
        deletions: patchResult.deletions,
        commitMessage: req.payload.commitMessage || 'chore: apply patches via gemini-git-bridge',
      };
    },
  });

  return mapPipelineOutcome(outcome);
}

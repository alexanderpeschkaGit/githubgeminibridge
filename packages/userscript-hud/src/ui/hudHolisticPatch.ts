import type { HarvestedPatch, HudConfig, HudState, LinterError, WorkerPatchResponse } from '../types';
import { requestBranchHead, requestWorkerPatch } from '../services/workerClient';
import {
  buildWorkerPatchRequest,
  isPatchSnapshotReady,
  patchSnapshotRequiredMessage,
  resolveConflictOidReset,
} from '../services/patchOidState';
import { applyPatchResponseOids, setSourceHeadOid } from '../services/patchOidStore';
import { partitionQueueForHolisticCheck, removeHarvestedPatch } from '../services/patchQueue';
import { formatWrongRepoWarning } from '../services/preflightDiagnostics';
import { recordFromConfig } from '../services/repoHistory';
import { recordConversationRepo } from '../services/chatRepoContext';
import { refreshRepoHistorySelectNow } from './hudConfigBindings';
import { buildHudReviewScope, markRevisionPending, restoreRevisionPending } from '../services/patchReviewStore';
import {
  buildRepairMeta,
  formatDryRunPassedMessage,
  formatLiveHeadMoveHint,
  formatPreflightScopeHint,
  handleConflictOrError,
  handlePreflightFailure,
} from './hudPatchStatus';
import { capturePreApplyBranchOid, recordCommittedApplyInHistory } from './hudHistoryAction';
import type { HudApplyPatchDeps } from './hudApplyPatch';

export async function ensureSourceHeadOid(
  config: HudConfig,
  state: HudState,
  updateState: (partial: Partial<HudState>) => void,
  commitLabel?: string,
): Promise<void> {
  if (isPatchSnapshotReady(state)) return;
  updateState({
    status: 'PATCHING',
    statusMessage: `🔄 No snapshot OID — resolving current HEAD of ${config.repo}@${config.branch}...`,
  });
  try {
    const resolvedOid = await requestBranchHead(config, config.repo, config.branch);
    setSourceHeadOid(config, state, resolvedOid);
    updateState({
      status: 'PATCHING',
      statusMessage: `🔄 Using current ${config.branch} HEAD ${resolvedOid.slice(0, 7)} as concurrency token (no repo mix snapshot).`,
    });
  } catch (resolveErr: any) {
    if (!commitLabel) throw resolveErr;
    throw new Error(
      `${patchSnapshotRequiredMessage(config, commitLabel)} (HEAD lookup failed: ${resolveErr.message || String(resolveErr)})`,
    );
  }
}

export function recordSuccessfulPatchConfig(config: HudConfig, onConversationRepoBound?: () => void): void {
  try {
    recordFromConfig(config);
    recordConversationRepo(config.repo, config.owner);
    onConversationRepoBound?.();
    refreshRepoHistorySelectNow();
  } catch {}
}

export interface HolisticQueuePatchDeps extends HudApplyPatchDeps {
  dryRun: boolean;
  isFocused?: boolean; // true if checking/applying a single selected patch
  focusedPatchId?: string; // id of the single patch to check in focused mode
  focusedPatch?: HarvestedPatch;
}

/**
 * Runs a holistic validation across all snippets in the queue:
 * combines missing-path and syntax/linter errors non-fail-fast without prompt popups.
 */
export async function runHolisticQueuePatch(deps: HolisticQueuePatchDeps): Promise<boolean> {
  deps.openPanel();

  const focusedPatch =
    deps.focusedPatch ??
    (deps.isFocused && deps.focusedPatchId
      ? (deps.state.harvestedPatches.find((entry) => entry.id === deps.focusedPatchId) ?? null)
      : null);
  const queue = focusedPatch ? [focusedPatch] : deps.state.harvestedPatches;
  if (queue.length === 0) return false;

  const partition = partitionQueueForHolisticCheck(
    queue,
    deps.isFocused ? { includeRevisionPending: true } : undefined,
  );
  const totalSnippets = partition.totalSnippets;
  const targetFiles = partition.targetFiles;

  deps.updateState({
    status: 'PATCHING',
    statusMessage: deps.dryRun
      ? `⏳ Checking ${totalSnippets} snippet(s) across ${targetFiles.length} file(s) (Dry-Run)...`
      : `⏳ Validating and applying ${totalSnippets} snippet(s) across ${targetFiles.length} file(s)...`,
  });

  try {
    if (partition.totalSnippets === 0) {
      deps.updateState({
        status: 'IDLE',
        statusMessage: 'ℹ️ No active snippets to check (all queued items are revision-pending).',
        lastErrors: [],
        retryCount: deps.state.retryCount,
      });
      return false;
    }

    let workerRes: WorkerPatchResponse | undefined;
    let preApplyBatchOid = '';
    if (partition.validBatch) {
      await ensureSourceHeadOid(deps.config, deps.state, deps.updateState);
      preApplyBatchOid = capturePreApplyBranchOid(deps.config, deps.state);

      const effectiveDryRun = deps.dryRun || partition.localErrors.length > 0;
      const patchReq = buildWorkerPatchRequest(deps.config, deps.state, partition.validBatch.payload, effectiveDryRun);
      workerRes = await requestWorkerPatch(deps.config, patchReq);

      // Compatibility fallback for older worker deployments that still reject dry-runs on stale source HEAD.
      if (
        deps.dryRun &&
        workerRes.status === 'GIT_CONFLICT' &&
        resolveConflictOidReset(workerRes, deps.config) === 'source'
      ) {
        const previousOid = deps.state.headOid;
        const liveOid =
          workerRes.newHeadOid && /^[0-9a-f]{40}$/i.test(workerRes.newHeadOid)
            ? workerRes.newHeadOid
            : await requestBranchHead(deps.config, deps.config.repo, deps.config.branch);
        const retryReq = buildWorkerPatchRequest(
          deps.config,
          { ...deps.state, headOid: liveOid },
          partition.validBatch.payload,
          effectiveDryRun,
        );
        workerRes = await requestWorkerPatch(deps.config, retryReq);
        if (
          workerRes.status !== 'GIT_CONFLICT' &&
          workerRes.status !== 'ERROR' &&
          workerRes.status !== 'LOCAL_HEAD_MISMATCH'
        ) {
          workerRes = {
            ...workerRes,
            headMoved: true,
            previousHeadOid: previousOid,
            resolvedSourceHeadOid: workerRes.resolvedSourceHeadOid || liveOid,
          };
        }
      }

      if (
        workerRes.status === 'GIT_CONFLICT' ||
        workerRes.status === 'ERROR' ||
        workerRes.status === 'LOCAL_HEAD_MISMATCH'
      ) {
        return handleConflictOrError(workerRes, deps.config, deps.state, deps.updateState);
      }
    }

    const allErrors: LinterError[] = [...partition.localErrors, ...(workerRes?.errors || [])];

    if (allErrors.length > 0) {
      const batchCommitMessage = partition.validBatch?.commitMessage || queue[0]?.commitMessage;
      const batchOps = partition.validBatch?.payload.patches;

      if (deps.dryRun) {
        if (focusedPatch) {
          focusedPatch.reviewStatus = 'revision-pending';
          try {
            const paths = Array.from(new Set(targetFiles.filter(Boolean)));
            markRevisionPending(focusedPatch.id, buildHudReviewScope(deps.config), paths);
          } catch {}
        }
        const moveHint = formatLiveHeadMoveHint(workerRes, deps.config, true);
        const scopeHint = formatPreflightScopeHint(workerRes, deps.config, deps.state);
        const repairMeta = buildRepairMeta(
          workerRes,
          deps.config,
          deps.state,
          targetFiles,
          batchCommitMessage,
          allErrors,
          batchOps,
        );
        const defaultMsg = focusedPatch
          ? `⚠️ Check failed for this patch (${allErrors.length} error(s))${moveHint}.${scopeHint} No commit was made; review errors below or click "🔧 Send Repair Prompt to Chat".`
          : `⚠️ Holistic check failed (${allErrors.length} error(s) across ${totalSnippets} snippet(s))${moveHint}.${scopeHint} Review errors below and click "🔧 Send Repair Prompt to Chat" to insert the repair prompt (you confirm before sending).`;
        deps.updateState({
          status: 'PREFLIGHT_FAILED',
          statusMessage: repairMeta?.likelyWrongRepoOrBranch
            ? formatWrongRepoWarning(deps.config, repairMeta, repairMeta.missingModifyCount || 0)
            : defaultMsg,
          retryCount: deps.state.retryCount,
          lastErrors: allErrors,
          lastFileContexts: workerRes?.fileContexts || [],
          lastRepairMeta: repairMeta,
          repairPromptInserted: false,
          nextBatchPromptInserted: false,
        });
        return false;
      }

      const moveHint = formatLiveHeadMoveHint(workerRes, deps.config, true);
      return handlePreflightFailure(
        {
          status: 'PREFLIGHT_FAILED',
          errors: allErrors,
          fileContexts: workerRes?.fileContexts,
          evaluatedBranch: workerRes?.evaluatedBranch,
          evaluatedHeadOid: workerRes?.evaluatedHeadOid,
          targetBranch: workerRes?.targetBranch,
          resolvedSourceHeadOid: workerRes?.resolvedSourceHeadOid,
          headMoved: workerRes?.headMoved,
          headMovedBranch: workerRes?.headMovedBranch,
          previousHeadOid: workerRes?.previousHeadOid,
        },
        deps.config,
        deps.state,
        deps.updateState,
        `Holistic validation failed (${allErrors.length} error(s) across ${totalSnippets} snippet(s))${moveHint}.`,
        targetFiles,
        batchCommitMessage,
        batchOps,
      );
    }

    if (deps.dryRun) {
      if (workerRes?.status === 'VALIDATED' || workerRes?.status === 'NO_CHANGES_NEEDED') {
        applyPatchResponseOids(deps.config, deps.state, workerRes);
        deps.updateState({
          status: 'IDLE',
          statusMessage: formatDryRunPassedMessage(workerRes, deps.config, {
            focused: Boolean(focusedPatch),
            totalSnippets,
            fileCount: targetFiles.length,
          }),
          lastErrors: [],
          lastFileContexts: [],
          lastRepairMeta: undefined,
          retryCount: 0,
          repairPromptInserted: false,
          nextBatchPromptInserted: false,
        });
        return true;
      }

      deps.updateState({
        status: 'ERROR',
        statusMessage: workerRes
          ? `❌ Dry-run could not be validated: Unexpected worker response status: "${workerRes.status}"`
          : `❌ Dry-run could not be validated: ${patchSnapshotRequiredMessage(deps.config, 'batch queue')}`,
      });
      return false;
    }

    if (workerRes?.status === 'COMMITTED' || workerRes?.status === 'NO_CHANGES_NEEDED') {
      recordSuccessfulPatchConfig(deps.config, deps.onConversationRepoBound);
      if (workerRes.status === 'COMMITTED') {
        recordCommittedApplyInHistory(
          deps.config,
          workerRes,
          preApplyBatchOid,
          partition.validBatch?.commitMessage || queue[0]?.commitMessage || `Apply ${totalSnippets} snippet(s)`,
          targetFiles.length,
        );
      }
      if (focusedPatch) {
        deps.state.harvestedPatches = removeHarvestedPatch(deps.state.harvestedPatches, focusedPatch.id);
        try {
          restoreRevisionPending(focusedPatch.id, buildHudReviewScope(deps.config));
        } catch {}
      } else {
        deps.state.harvestedPatches = deps.state.harvestedPatches.filter((p) => p.reviewStatus === 'revision-pending');
      }
      applyPatchResponseOids(deps.config, deps.state, workerRes);
      const branchLabel = workerRes.targetBranch || deps.config.targetBranch?.trim() || deps.config.branch;
      const prMsg = workerRes.pullRequestUrl ? ` | 🔗 PR: ${workerRes.pullRequestUrl}` : '';
      const commitMsg =
        workerRes.status === 'NO_CHANGES_NEEDED'
          ? 'ℹ️ All snippets already up-to-date (no changes needed).'
          : `✅ Committed ${totalSnippets} snippet(s) across ${targetFiles.length} file(s) to ${branchLabel}: ${workerRes.newHeadOid ? workerRes.newHeadOid.slice(0, 7) : 'OK'}${prMsg}`;

      deps.updateState({
        status: workerRes.status === 'NO_CHANGES_NEEDED' ? 'IDLE' : 'COMMITTED',
        statusMessage: commitMsg,
        lastErrors: [],
        lastFileContexts: [],
        lastRepairMeta: undefined,
        retryCount: 0,
        repairPromptInserted: false,
        nextBatchPromptInserted: false,
      });
      if (workerRes.status === 'COMMITTED') {
        deps.onPatchCommitted?.({
          branch: branchLabel,
          newHeadOid: workerRes.newHeadOid,
        });
      }
      return true;
    }

    deps.updateState({
      status: 'ERROR',
      statusMessage: workerRes
        ? `❌ Holistic validation could not complete: Unexpected worker response status: "${workerRes.status}"`
        : `❌ Holistic validation could not complete: ${patchSnapshotRequiredMessage(deps.config, 'batch queue')}`,
    });
    return false;
  } catch (err: any) {
    deps.updateState({
      status: 'ERROR',
      statusMessage: `❌ Holistic queue error: ${err.message || String(err)}`,
    });
    return false;
  }
}

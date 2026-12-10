import type {
  HarvestedPatch,
  HudConfig,
  HudState,
  LinterError,
  WorkerPatchResponse,
} from "../types";
import {
  requestBranchHead,
  requestWorkerPatch,
} from "../services/workerClient";
import {
  buildWorkerPatchRequest,
  isPatchSnapshotReady,
  patchSnapshotRequiredMessage,
  resolveConflictOidReset,
} from "../services/patchOidState";
import {
  applyPatchResponseOids,
  setSourceHeadOid,
} from "../services/patchOidStore";
import {
  removeHarvestedPatch,
  partitionQueueForHolisticCheck,
} from "../services/patchQueue";
import { resolvePatchPaths } from "../services/patchPaths";
import { formatWrongRepoWarning } from "../services/preflightDiagnostics";
import { recordFromConfig } from "../services/repoHistory";
import { recordConversationRepo } from "../services/chatRepoContext";
import { refreshRepoHistorySelectNow } from "./hudConfigBindings";
import {
  buildHudReviewScope,
  markRevisionPending,
} from "../services/patchReviewStore";
import {
  buildRepairMeta,
  formatDryRunPassedMessage,
  formatLiveHeadMoveHint,
  formatPreflightScopeHint,
  handleConflictOrError,
  handlePreflightFailure,
} from "./hudPatchStatus";
import {
  capturePreApplyBranchOid,
  recordCommittedApplyInHistory,
} from "./hudHistoryAction";

export interface HudApplyPatchDeps {
  config: HudConfig;
  state: HudState;
  openPanel: () => void;
  updateState: (partial: Partial<HudState>) => void;
  onApplyPatchCustom?: (patch: HarvestedPatch) => Promise<boolean>;
  onConversationRepoBound?: () => void;
  onPatchCommitted?: (info: { branch: string; newHeadOid?: string }) => void;
}

async function ensureSourceHeadOid(
  config: HudConfig,
  state: HudState,
  updateState: (partial: Partial<HudState>) => void,
  commitLabel?: string,
): Promise<void> {
  if (isPatchSnapshotReady(state)) return;
  updateState({
    status: "PATCHING",
    statusMessage: `🔄 No snapshot OID — resolving current HEAD of ${config.repo}@${config.branch}...`,
  });
  try {
    const resolvedOid = await requestBranchHead(
      config,
      config.repo,
      config.branch,
    );
    setSourceHeadOid(config, state, resolvedOid);
    updateState({
      status: "PATCHING",
      statusMessage: `🔄 Using current ${config.branch} HEAD ${resolvedOid.slice(0, 7)} as concurrency token (no repo mix snapshot).`,
    });
  } catch (resolveErr: any) {
    if (!commitLabel) throw resolveErr;
    throw new Error(
      `${patchSnapshotRequiredMessage(config, commitLabel)} (HEAD lookup failed: ${resolveErr.message || String(resolveErr)})`,
    );
  }
}

/** Applies one harvested patch through the worker, including OID recovery and self-healing. */
export async function applyHudPatch(
  patch: HarvestedPatch,
  {
    config,
    state,
    openPanel,
    updateState,
    onApplyPatchCustom,
    onConversationRepoBound,
    onPatchCommitted,
  }: HudApplyPatchDeps,
): Promise<boolean> {
  if (onApplyPatchCustom) return onApplyPatchCustom(patch);

  openPanel();

  // A patch without a detected path can never succeed. Ask once, keep the answer in
  // the queue entry so a retry/self-healing round does not prompt again.
  const resolvedPaths = resolvePatchPaths(patch.payload, (index, total) => {
    if (typeof window === "undefined" || typeof window.prompt !== "function")
      return null;
    return window.prompt(
      `File path for patch ${index}/${total} (repo-relative, e.g. src/App.tsx):`,
      "",
    );
  });
  if (resolvedPaths.cancelled) {
    updateState({
      status: "ERROR",
      statusMessage: `❌ ${resolvedPaths.reason}`,
    });
    return false;
  }
  const effectivePayload = resolvedPaths.payload;
  state.harvestedPatches = state.harvestedPatches.map((entry) =>
    entry.id === patch.id ? { ...entry, payload: effectivePayload } : entry,
  );

  updateState({
    status: "PATCHING",
    statusMessage: `⏳ Applying patch: "${patch.commitMessage}"...`,
  });

  try {
    await ensureSourceHeadOid(config, state, updateState, patch.commitMessage);

    if (state.headOid) {
      const preApplyOid = capturePreApplyBranchOid(config, state);
      const patchReq = buildWorkerPatchRequest(config, state, effectivePayload);

      const res = await requestWorkerPatch(config, patchReq);
      if (res.status === "COMMITTED") {
        try {
          recordFromConfig(config);
          recordConversationRepo(config.repo, config.owner);
          onConversationRepoBound?.();
          refreshRepoHistorySelectNow();
        } catch {}
        recordCommittedApplyInHistory(
          config,
          res,
          preApplyOid,
          effectivePayload.commitMessage || patch.commitMessage,
          effectivePayload.patches.length,
        );
        state.harvestedPatches = removeHarvestedPatch(
          state.harvestedPatches,
          patch.id,
        );
        applyPatchResponseOids(config, state, res);
        const branchLabel = res.targetBranch || config.branch;
        const prMsg = res.pullRequestUrl
          ? ` | 🔗 PR: ${res.pullRequestUrl}`
          : "";
        updateState({
          status: "COMMITTED",
          statusMessage: `✅ Committed to ${branchLabel}: ${res.newHeadOid ? res.newHeadOid.slice(0, 7) : "OK"} (${patch.commitMessage})${prMsg}`,
          retryCount: 0,
          lastErrors: [],
          lastFileContexts: [],
          lastRepairMeta: undefined,
          repairPromptInserted: false,
          nextBatchPromptInserted: false,
        });
        onPatchCommitted?.({ branch: branchLabel, newHeadOid: res.newHeadOid });
        return true;
      }

      if (res.status === "PREFLIGHT_FAILED") {
        const patchTargetFiles = Array.from(
          new Set(effectivePayload.patches.map((p) => p.path).filter(Boolean)),
        );
        return handlePreflightFailure(
          res,
          config,
          state,
          updateState,
          "Preflight failed.",
          patchTargetFiles,
          effectivePayload.commitMessage || patch.commitMessage,
          effectivePayload.patches,
        );
      }

      if (
        res.status === "GIT_CONFLICT" ||
        res.status === "ERROR" ||
        res.status === "LOCAL_HEAD_MISMATCH"
      ) {
        return handleConflictOrError(res, config, state, updateState);
      }

      if (res.status === "VALIDATED") {
        applyPatchResponseOids(config, state, res);
        updateState({
          status: "IDLE",
          statusMessage: `✅ Patch passed preflight & syntax validation (dry-run): ${patch.commitMessage}${formatLiveHeadMoveHint(res, config)}`,
          lastErrors: [],
          lastFileContexts: [],
          lastRepairMeta: undefined,
          retryCount: 0,
          repairPromptInserted: false,
          nextBatchPromptInserted: false,
        });
        return true;
      }

      if (res.status === "NO_CHANGES_NEEDED") {
        try {
          recordFromConfig(config);
          recordConversationRepo(config.repo, config.owner);
          onConversationRepoBound?.();
          refreshRepoHistorySelectNow();
        } catch {}
        state.harvestedPatches = removeHarvestedPatch(
          state.harvestedPatches,
          patch.id,
        );
        applyPatchResponseOids(config, state, res);
        updateState({
          status: "IDLE",
          statusMessage: `ℹ️ No changes needed (idempotent patch).`,
          lastErrors: [],
          lastFileContexts: [],
          lastRepairMeta: undefined,
          repairPromptInserted: false,
          nextBatchPromptInserted: false,
        });
        return true;
      }

      throw new Error(`Unexpected worker response status: "${res.status}"`);
    }

    // Without a mix snapshot there is no expectedHeadOid to validate against.
    // A silent V1 /push fallback would commit against an unknown revision.
    throw new Error(patchSnapshotRequiredMessage(config, patch.commitMessage));
  } catch (err: any) {
    updateState({
      status: "ERROR",
      statusMessage: `❌ Patch error: ${err.message || String(err)}`,
    });
    return false;
  }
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
export async function runHolisticQueuePatch(
  deps: HolisticQueuePatchDeps,
): Promise<boolean> {
  deps.openPanel();

  const focusedPatch =
    deps.focusedPatch ??
    (deps.isFocused && deps.focusedPatchId
      ? (deps.state.harvestedPatches.find(
          (entry) => entry.id === deps.focusedPatchId,
        ) ?? null)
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
    status: "PATCHING",
    statusMessage: deps.dryRun
      ? `⏳ Checking ${totalSnippets} snippet(s) across ${targetFiles.length} file(s) (Dry-Run)...`
      : `⏳ Validating and applying ${totalSnippets} snippet(s) across ${targetFiles.length} file(s)...`,
  });

  try {
    if (partition.totalSnippets === 0) {
      deps.updateState({
        status: "IDLE",
        statusMessage:
          "ℹ️ No active snippets to check (all queued items are revision-pending).",
        lastErrors: [],
        retryCount: deps.state.retryCount,
      });
      return false;
    }

    let workerRes: WorkerPatchResponse | undefined;
    let preApplyBatchOid = "";
    if (partition.validBatch) {
      await ensureSourceHeadOid(deps.config, deps.state, deps.updateState);
      preApplyBatchOid = capturePreApplyBranchOid(deps.config, deps.state);

      const effectiveDryRun = deps.dryRun || partition.localErrors.length > 0;
      const patchReq = buildWorkerPatchRequest(
        deps.config,
        deps.state,
        partition.validBatch.payload,
        effectiveDryRun,
      );
      workerRes = await requestWorkerPatch(deps.config, patchReq);

      // Compatibility fallback for older worker deployments that still reject dry-runs on stale source HEAD.
      if (
        deps.dryRun &&
        workerRes.status === "GIT_CONFLICT" &&
        resolveConflictOidReset(workerRes, deps.config) === "source"
      ) {
        const previousOid = deps.state.headOid;
        const liveOid =
          workerRes.newHeadOid && /^[0-9a-f]{40}$/i.test(workerRes.newHeadOid)
            ? workerRes.newHeadOid
            : await requestBranchHead(
                deps.config,
                deps.config.repo,
                deps.config.branch,
              );
        const retryReq = buildWorkerPatchRequest(
          deps.config,
          { ...deps.state, headOid: liveOid },
          partition.validBatch.payload,
          effectiveDryRun,
        );
        workerRes = await requestWorkerPatch(deps.config, retryReq);
        if (
          workerRes.status !== "GIT_CONFLICT" &&
          workerRes.status !== "ERROR" &&
          workerRes.status !== "LOCAL_HEAD_MISMATCH"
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
        workerRes.status === "GIT_CONFLICT" ||
        workerRes.status === "ERROR" ||
        workerRes.status === "LOCAL_HEAD_MISMATCH"
      ) {
        return handleConflictOrError(
          workerRes,
          deps.config,
          deps.state,
          deps.updateState,
        );
      }
    }

    const allErrors: LinterError[] = [
      ...partition.localErrors,
      ...(workerRes?.errors || []),
    ];

    if (allErrors.length > 0) {
      const batchCommitMessage =
        partition.validBatch?.commitMessage || queue[0]?.commitMessage;
      const batchOps = partition.validBatch?.payload.patches;

      if (deps.dryRun) {
        if (focusedPatch) {
          focusedPatch.reviewStatus = "revision-pending";
          try {
            const paths = Array.from(new Set(targetFiles.filter(Boolean)));
            markRevisionPending(
              focusedPatch.id,
              buildHudReviewScope(deps.config),
              paths,
            );
          } catch {}
        }
        const moveHint = formatLiveHeadMoveHint(workerRes, deps.config, true);
        const scopeHint = formatPreflightScopeHint(
          workerRes,
          deps.config,
          deps.state,
        );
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
          status: "PREFLIGHT_FAILED",
          statusMessage: repairMeta?.likelyWrongRepoOrBranch
            ? formatWrongRepoWarning(
                deps.config,
                repairMeta,
                repairMeta.missingModifyCount || 0,
              )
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
          status: "PREFLIGHT_FAILED",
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
      if (
        workerRes?.status === "VALIDATED" ||
        workerRes?.status === "NO_CHANGES_NEEDED"
      ) {
        applyPatchResponseOids(deps.config, deps.state, workerRes);
        deps.updateState({
          status: "IDLE",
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
        status: "ERROR",
        statusMessage: workerRes
          ? `❌ Dry-run could not be validated: Unexpected worker response status: "${workerRes.status}"`
          : `❌ Dry-run could not be validated: ${patchSnapshotRequiredMessage(deps.config, "batch queue")}`,
      });
      return false;
    }

    if (
      workerRes?.status === "COMMITTED" ||
      workerRes?.status === "NO_CHANGES_NEEDED"
    ) {
      try {
        recordFromConfig(deps.config);
        recordConversationRepo(deps.config.repo, deps.config.owner);
        deps.onConversationRepoBound?.();
        refreshRepoHistorySelectNow();
      } catch {}
      if (workerRes.status === "COMMITTED") {
        recordCommittedApplyInHistory(
          deps.config,
          workerRes,
          preApplyBatchOid,
          partition.validBatch?.commitMessage ||
            queue[0]?.commitMessage ||
            `Apply ${totalSnippets} snippet(s)`,
          targetFiles.length,
        );
      }
      deps.state.harvestedPatches = deps.state.harvestedPatches.filter(
        (p) => p.reviewStatus === "revision-pending",
      );
      applyPatchResponseOids(deps.config, deps.state, workerRes);
      const branchLabel =
        workerRes.targetBranch ||
        deps.config.targetBranch?.trim() ||
        deps.config.branch;
      const prMsg = workerRes.pullRequestUrl
        ? ` | 🔗 PR: ${workerRes.pullRequestUrl}`
        : "";
      const commitMsg =
        workerRes.status === "NO_CHANGES_NEEDED"
          ? "ℹ️ All snippets already up-to-date (no changes needed)."
          : `✅ Committed ${totalSnippets} snippet(s) across ${targetFiles.length} file(s) to ${branchLabel}: ${workerRes.newHeadOid ? workerRes.newHeadOid.slice(0, 7) : "OK"}${prMsg}`;

      deps.updateState({
        status: workerRes.status === "NO_CHANGES_NEEDED" ? "IDLE" : "COMMITTED",
        statusMessage: commitMsg,
        lastErrors: [],
        lastFileContexts: [],
        lastRepairMeta: undefined,
        retryCount: 0,
        repairPromptInserted: false,
        nextBatchPromptInserted: false,
      });
      if (workerRes.status === "COMMITTED") {
        deps.onPatchCommitted?.({
          branch: branchLabel,
          newHeadOid: workerRes.newHeadOid,
        });
      }
      return true;
    }

    deps.updateState({
      status: "ERROR",
      statusMessage: workerRes
        ? `❌ Holistic validation could not complete: Unexpected worker response status: "${workerRes.status}"`
        : `❌ Holistic validation could not complete: ${patchSnapshotRequiredMessage(deps.config, "batch queue")}`,
    });
    return false;
  } catch (err: any) {
    deps.updateState({
      status: "ERROR",
      statusMessage: `❌ Holistic queue error: ${err.message || String(err)}`,
    });
    return false;
  }
}

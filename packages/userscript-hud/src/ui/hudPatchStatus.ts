import type { FilePatchOperation, GeminiPatchPayload, HudConfig, HudState, LinterError, WorkerPatchResponse } from '../types';
import { resolveConflictOidReset } from '../services/patchOidState';
import { clearPatchOidState, clearTargetOidState } from '../services/patchOidStore';
import { analyzeWrongRepoOrBranchFailure, formatWrongRepoWarning } from '../services/preflightDiagnostics';
import { formatFullRepoName } from '../services/storage';

export function handleConflictOrError(
  res: WorkerPatchResponse,
  config: HudConfig,
  state: HudState,
  updateState: (partial: Partial<HudState>) => void,
): false {
  const scopeHint = res.status === 'GIT_CONFLICT' ? ` [validated ${config.repo}@${config.branch}]` : '';
  const resetScope = resolveConflictOidReset(res, config);
  const prevShort = state.headOid ? state.headOid.slice(0, 7) : '';
  const liveShort = res.newHeadOid ? res.newHeadOid.slice(0, 7) : '';
  if (resetScope === 'source') clearPatchOidState(state);
  else if (resetScope === 'target') clearTargetOidState(state);
  const sourceMoveHint = prevShort && liveShort ? ` (${prevShort} → ${liveShort})` : '';
  const targetHeadHint = resetScope === 'target' && liveShort ? ` (latest HEAD ${liveShort})` : '';
  const recoveryHint =
    resetScope === 'source'
      ? ` Stale snapshot OID${sourceMoveHint} discarded — click Apply/Check again to use the current HEAD automatically (reload "Load Repo Mix" only if the same files changed).`
      : resetScope === 'target'
        ? ` Target OID${targetHeadHint} discarded — retry to commit on the current "${res.targetBranch || config.targetBranch}" HEAD.`
        : '';
  const mismatchHint =
    res.status === 'LOCAL_HEAD_MISMATCH' && (res.localHeadOid || res.expectedHeadOid)
      ? ` [local=${(res.localHeadOid || '?').slice(0, 7)}, expected=${(res.expectedHeadOid || '?').slice(0, 7)}]`
      : '';
  const codeBadge = res.errorCode && res.errorCode !== res.status ? ` [${res.errorCode}]` : '';
  const fallbackMsg =
    res.status === 'LOCAL_HEAD_MISMATCH'
      ? 'Local HEAD does not match expected snapshot HEAD'
      : 'Preflight / Concurrency check failed';
  updateState({
    status: res.status === 'GIT_CONFLICT' ? 'GIT_CONFLICT' : 'ERROR',
    statusMessage: `❌ ${res.status}${codeBadge}: ${res.errorMessage || fallbackMsg}${mismatchHint}${scopeHint}${recoveryHint}`,
    lastErrors: res.errors || [],
    lastCheckDiffs: [],
    lastCheckedPayload: null,
    lastCheckScopeLabel: undefined,
    lastCheckFocusedPatchId: undefined,
    checkDiffExpanded: false,
    repairPromptInserted: false,
    nextBatchPromptInserted: false,
  });
  return false;
}

export function buildRepairMeta(
  res: WorkerPatchResponse | undefined,
  config: HudConfig,
  state: HudState,
  targetFiles?: string[],
  commitMessage?: string,
  errors?: LinterError[],
  operations?: Pick<FilePatchOperation, 'path' | 'action'>[],
): HudState['lastRepairMeta'] {
  const evaluatedBranch =
    res?.evaluatedBranch?.trim() || res?.targetBranch?.trim() || config.targetBranch?.trim() || config.branch;
  const fallbackOid =
    state.targetHeadOid && state.targetHeadBranch === evaluatedBranch
      ? state.targetHeadOid
      : evaluatedBranch === config.branch
        ? state.headOid
        : undefined;
  const evaluatedHeadOid = res?.evaluatedHeadOid?.trim() || fallbackOid || undefined;
  const cleanFiles = targetFiles?.filter(Boolean);
  const analysis = analyzeWrongRepoOrBranchFailure(errors ?? res?.errors ?? [], operations);
  return {
    commitMessage: commitMessage?.trim() || undefined,
    targetFiles: cleanFiles && cleanFiles.length > 0 ? cleanFiles : undefined,
    evaluatedBranch,
    evaluatedHeadOid,
    ...(analysis.isLikelyWrongRepo
      ? {
          likelyWrongRepoOrBranch: true,
          missingModifyCount: analysis.missingFileCount,
        }
      : {}),
  };
}

export function formatPreflightScopeHint(
  res: WorkerPatchResponse | undefined,
  config: HudConfig,
  state: HudState,
): string {
  const meta = buildRepairMeta(res, config, state);
  const fullRepo = formatFullRepoName(config.repo, config.owner) || config.repo;
  const branch = meta?.evaluatedBranch || config.targetBranch?.trim() || config.branch;
  if (!fullRepo || !branch) return '';
  const oidSuffix = meta?.evaluatedHeadOid ? ` @ ${meta.evaluatedHeadOid.slice(0, 7)}` : '';
  return ` [${fullRepo}@${branch}${oidSuffix}]`;
}

export interface PreflightFailureDiffContext {
  checkedPayload?: GeminiPatchPayload | null;
  scopeLabel?: 'focused' | 'batch';
  focusedPatchId?: string;
  customStatusMessage?: (scopeHint: string) => string;
}

export function handlePreflightFailure(
  res: WorkerPatchResponse,
  config: HudConfig,
  state: HudState,
  updateState: (partial: Partial<HudState>) => void,
  prefixLabel: string,
  targetFiles?: string[],
  commitMessage?: string,
  operations?: Pick<FilePatchOperation, 'path' | 'action'>[],
  diffContext?: PreflightFailureDiffContext,
): false {
  const partialDiffs = Array.isArray(res.diffSummary) ? res.diffSummary : [];
  const hasPartialDiffs = partialDiffs.length > 0;
  const scopeHint = formatPreflightScopeHint(res, config, state);
  const meta = buildRepairMeta(res, config, state, targetFiles, commitMessage, res.errors, operations);
  const defaultMsg = diffContext?.customStatusMessage
    ? diffContext.customStatusMessage(scopeHint)
    : `⚠️ ${prefixLabel}${scopeHint} Review errors below and click "🔧 Send Repair Prompt to Chat" to insert the repair prompt (you confirm before sending).`;
  updateState({
    status: 'PREFLIGHT_FAILED',
    statusMessage: meta?.likelyWrongRepoOrBranch
      ? formatWrongRepoWarning(config, meta, meta.missingModifyCount || 0)
      : defaultMsg,
    retryCount: state.retryCount,
    lastErrors: res.errors || [],
    lastFileContexts: res.fileContexts || [],
    lastRepairMeta: meta,
    lastCheckDiffs: partialDiffs,
    lastCheckedPayload: hasPartialDiffs ? (diffContext?.checkedPayload ?? null) : null,
    lastCheckScopeLabel: hasPartialDiffs ? diffContext?.scopeLabel : undefined,
    lastCheckFocusedPatchId: hasPartialDiffs ? diffContext?.focusedPatchId : undefined,
    checkDiffExpanded: false,
    repairPromptInserted: false,
    nextBatchPromptInserted: false,
  });
  return false;
}

export function formatLiveHeadMoveHint(
  res: WorkerPatchResponse | undefined,
  config: HudConfig,
  forFailure = false,
): string {
  if (!res?.headMoved) return '';
  const evalBranch = res.evaluatedBranch || res.targetBranch || config.branch;
  const branch = res.headMovedBranch || evalBranch;
  const isSourceOnlyMove = Boolean(res.headMovedBranch && res.headMovedBranch !== evalBranch);
  const liveOid = isSourceOnlyMove
    ? res.resolvedSourceHeadOid
    : res.evaluatedHeadOid || res.newHeadOid || res.resolvedSourceHeadOid;
  const liveShort = (liveOid || '').slice(0, 7);
  const prevShort = (res.previousHeadOid || '').slice(0, 7);
  const move = prevShort && liveShort ? `${prevShort} → ${liveShort}` : liveShort || 'live HEAD';
  return forFailure
    ? ` (${branch} moved: ${move} — reload Repo Mix if Search/Replace missed)`
    : ` — checked against live ${branch} HEAD (${move}), snapshot synced.`;
}

export function formatDryRunPassedMessage(
  res: WorkerPatchResponse,
  config: HudConfig,
  opts: { focused: boolean; totalSnippets: number; fileCount: number },
): string {
  const moveHint = formatLiveHeadMoveHint(res, config, false);
  if (res.status === 'NO_CHANGES_NEEDED') {
    const base = opts.focused
      ? `ℹ️ No changes needed for this patch (already up-to-date, dry-run)`
      : `ℹ️ All ${opts.totalSnippets} snippet(s) across ${opts.fileCount} file(s) are already up-to-date (no changes needed, dry-run)`;
    return `${base}${moveHint || '.'}`;
  }
  const base = opts.focused
    ? `✅ This patch passed preflight & syntax validation (dry-run)`
    : `✅ All ${opts.totalSnippets} snippet(s) across ${opts.fileCount} file(s) passed preflight & syntax validation`;
  return moveHint
    ? `${base}${moveHint} Click "${opts.focused ? 'Apply' : '⚡ Apply All'}" to commit.`
    : opts.focused
      ? `${base}.`
      : `${base}! Click "⚡ Apply All" to commit.`;
}

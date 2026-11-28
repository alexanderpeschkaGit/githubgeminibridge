import type { HudConfig, HudState, WorkerPatchResponse } from '../types';
import { resolveConflictOidReset } from '../services/patchOidState';
import { clearPatchOidState, clearTargetOidState } from '../services/patchOidStore';
import { classifyRepoOwner, ownerOfRepo } from '../services/accountProfiles';

export function checkForeignOwnerBlocked(
  config: HudConfig,
  updateState: (partial: Partial<HudState>) => void
): boolean {
  if (classifyRepoOwner(config) !== 'foreign') return false;
  updateState({
    status: 'ERROR',
    statusMessage: `❌ Patch blockiert: "${ownerOfRepo(config.repo, config.owner)}" ist keiner der registrierten GitHub-Accounts. Öffentliche Repos können weiterhin gemischt werden, aber Commits brauchen einen PAT für diesen Owner.`,
  });
  return true;
}

export function handleConflictOrError(
  res: WorkerPatchResponse,
  config: HudConfig,
  state: HudState,
  updateState: (partial: Partial<HudState>) => void
): false {
  const scopeHint = res.status === 'GIT_CONFLICT' ? ` [validated ${config.repo}@${config.branch}]` : '';
  const resetScope = resolveConflictOidReset(res, config);
  const prevShort = state.headOid ? state.headOid.slice(0, 7) : '';
  const liveShort = res.newHeadOid ? res.newHeadOid.slice(0, 7) : '';
  if (resetScope === 'source') {
    clearPatchOidState(state);
  } else if (resetScope === 'target') {
    clearTargetOidState(state);
  }
  const sourceMoveHint = prevShort && liveShort ? ` (${prevShort} → ${liveShort})` : '';
  const targetHeadHint =
    resetScope === 'target' && liveShort ? ` (latest HEAD ${liveShort})` : '';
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
  });
  return false;
}

export function buildRepairMeta(
  res: WorkerPatchResponse | undefined,
  config: HudConfig,
  state: HudState,
  targetFiles?: string[],
  commitMessage?: string
): HudState['lastRepairMeta'] {
  const evaluatedBranch =
    res?.evaluatedBranch?.trim() ||
    res?.targetBranch?.trim() ||
    config.targetBranch?.trim() ||
    config.branch;
  const evaluatedHeadOid =
    res?.evaluatedHeadOid?.trim() ||
    (state.targetHeadOid && state.targetHeadBranch === evaluatedBranch
      ? state.targetHeadOid
      : state.headOid) ||
    undefined;
  const cleanFiles = targetFiles?.filter(Boolean);
  return {
    commitMessage: commitMessage?.trim() || undefined,
    targetFiles: cleanFiles && cleanFiles.length > 0 ? cleanFiles : undefined,
    evaluatedBranch,
    evaluatedHeadOid,
  };
}

export function handlePreflightFailure(
  res: WorkerPatchResponse,
  config: HudConfig,
  state: HudState,
  updateState: (partial: Partial<HudState>) => void,
  prefixLabel: string,
  targetFiles?: string[],
  commitMessage?: string
): false {
  const errors = res.errors || [];
  updateState({
    status: 'PREFLIGHT_FAILED',
    statusMessage: `⚠️ ${prefixLabel} Review errors below and click "🔧 Send Repair Prompt to Chat" to insert the repair prompt (you confirm before sending).`,
    retryCount: state.retryCount,
    lastErrors: errors,
    lastFileContexts: res.fileContexts || [],
    lastRepairMeta: buildRepairMeta(res, config, state, targetFiles, commitMessage),
  });
  return false;
}

export function formatLiveHeadMoveHint(
  res: WorkerPatchResponse | undefined,
  config: HudConfig,
  forFailure = false
): string {
  if (!res?.headMoved) return '';
  const evalBranch = res.evaluatedBranch || res.targetBranch || config.branch;
  const branch = res.headMovedBranch || evalBranch;
  const isSourceOnlyMove = Boolean(res.headMovedBranch && res.headMovedBranch !== evalBranch);
  const liveOid = isSourceOnlyMove ? res.resolvedSourceHeadOid : (res.evaluatedHeadOid || res.newHeadOid || res.resolvedSourceHeadOid);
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
  opts: { focused: boolean; totalSnippets: number; fileCount: number }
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

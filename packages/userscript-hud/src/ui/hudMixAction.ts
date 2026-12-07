import { injectPromptText, injectRepoMixFile, injectRepoMixParts } from '../dom/injector';
import { buildBatchFormulaPrompt } from '../services/batchFormula';
import { getActivePlatformLimits } from '../services/platform';

import type { HudConfig, HudState, HudStatus } from '../types';
import { findPromptInputElement } from '../dom/injector';
import { requestBranchMerge, requestRepoMix } from '../services/workerClient';
import { clearTargetOidState, setSourceHeadOid } from '../services/patchOidStore';
import { formatFullRepoName, saveHudConfig } from '../services/storage';
import { recordFromConfig } from '../services/repoHistory';
import { buildHistoryScopeKey, clearHistoryScope } from '../services/applyHistoryStore';
import { refreshRepoHistorySelectNow } from './hudConfigBindings';
import type { HudDomElements } from './hudStylesAndDom';

export interface HudMixActionDeps {
  dom: HudDomElements;
  config: HudConfig;
  state: HudState;
  updateState: (partial: Partial<HudState>) => void;
}

/** Wires the "Load Repo Mix" button: stream the mix, persist the HEAD OID and inject the parts. */
export function bindMixAction({ dom, config, state, updateState }: HudMixActionDeps): void {
  dom.mixBtn.onclick = async () => {
    try {
      dom.mixBtn.disabled = true;
      dom.mixBtn.style.opacity = '0.6';
      updateState({
        status: 'MIXING',
        statusMessage: `⏳ Streaming repo mix for ${config.repo} (${config.branch})...`,
        continuationQueue: [],
      });

      const res = await requestRepoMix(config);
      const missingIncludes = res.missingIncludePaths || [];
      const missingIncludeFiles = res.missingIncludeFiles || [];
      const missingIncludesNotice = missingIncludes.length > 0
        ? ` | ⚠️ Include path(s) not found: ${missingIncludes.join(', ')} — check the Include Paths field`
        : '';
      const missingIncludeFilesNotice = missingIncludeFiles.length > 0
        ? ` | ⚠️ Additional file(s) not included: ${missingIncludeFiles.slice(0, 3).join(', ')}${missingIncludeFiles.length > 3 ? `, ... (+${missingIncludeFiles.length - 3} more)` : ''}`
        : '';
      const includedFileCount = res.parts && res.parts.length > 0
        ? res.parts.reduce((total, part) => total + (part.stats?.fileCount ?? 0), 0)
        : (res.stats?.fileCount ?? 0);
      const hasInjectablePayload =
        (res.parts?.length ?? 0) > 0 || (res.xmlContent || '').trim().length > 0;

      if (res.status === 'OK' && includedFileCount > 0 && hasInjectablePayload) {
        setSourceHeadOid(config, state, res.headOid);
        clearTargetOidState(state);
        try {
          recordFromConfig(config);
          refreshRepoHistorySelectNow();
        } catch {
          // ignore history persistence errors
        }
        state.lastMixStats = res.stats;

        let injected = false;
        const changedFilesCapNotice = res.stats.changedFilesCapped === true
          ? ' (⚠️ GitHub compare capped at 300 files; some changed files may be missing — reduce the commit count or narrow includePaths)'
          : '';
        const relatedSuffix = (res.stats.relatedFileCount ?? 0) > 0
          ? `, +${res.stats.relatedFileCount} related`
          : '';
        const diffSuffix = (res.stats.diffFileCount ?? 0) > 0
          ? `, diff: ${res.stats.diffFileCount} files`
          : '';
        const diffTruncatedNotice = res.stats.diffTruncated === true
          ? ' (⚠️ diff truncated)'
          : '';
        const metaCommits = (res.stats.changedFileCount !== undefined
          ? ` (only last ${res.stats.recentCommitsCount ?? config.lastCommitsCount} commits: ${res.stats.changedFileCount} changed files${relatedSuffix}${diffSuffix})${diffTruncatedNotice}`
          : res.stats.recentCommitsCount
            ? ` (incl. ${res.stats.recentCommitsCount} recent commits, ${res.stats.volatileFilesCount ?? 0} volatile files)`
            : '') + changedFilesCapNotice;

        const skipped = res.skippedFiles || [];
        const skippedNotice = skipped.length > 0
          ? ` | Skipped ${skipped.length} file(s)${skipped.length <= 3 ? ': ' + skipped.slice(0, 3).map(s => s.path.split('/').pop()).join(', ') + (skipped.length > 3 ? '...' : '') : ''} — see details (add to .repomixignore.cf or narrow includePaths)`
          : '';

        const limits = getActivePlatformLimits();
        const truncation = res.truncation;
        const nextContinuation = res.continuationParts ? [...res.continuationParts] : [];
        const firstContPart = nextContinuation[0]?.partIndex ?? (limits.maxParts + 1);
        const lastContPart =
          nextContinuation[Math.min(limits.maxParts, nextContinuation.length) - 1]?.partIndex ??
          (firstContPart + Math.min(limits.maxParts, nextContinuation.length) - 1);
        const continuationNoticeHint = nextContinuation.length > 0
          ? ` — click "⏭️ Parts ${firstContPart}–${lastContPart}" in Prompt 2`
          : '';
        const truncationNotice = truncation
          ? ` | ⚠️ Truncated: ${truncation.includedFiles}/${truncation.totalFiles} files (${truncation.omittedFiles.length} omitted${truncation.omittedFiles.length <= 3 ? ': ' + truncation.omittedFiles.slice(0, 3).map((entry) => entry.path.split('/').pop()).join(', ') : ''})${continuationNoticeHint} — add to .repomixignore.cf or narrow includePaths`
          : '';
        const slotNotice = res.parts && res.parts.length >= Math.max(1, limits.maxParts - 1)
          ? ` | ⚠️ Using ${res.parts.length}/${limits.maxParts} ${limits.label} attachment slots; existing prompt attachments may trigger the ${limits.maxParts}-file warning`
          : '';

        if (res.parts && res.parts.length > 1) {
          const partBreakdown = res.parts
            .map((p) => `P${p.partIndex}: ${(p.stats.charCount ?? p.xmlContent.length).toLocaleString()} chars`)
            .join(', ');
          injected = await injectRepoMixParts(
            res.parts.map((p) => ({ fileName: p.fileName, xmlContent: p.xmlContent }))
          );
          updateState({
            status: 'IDLE',
            headOid: state.headOid,
            continuationQueue: nextContinuation,
            statusMessage: `✅ Loaded ${res.parts.length} parts (${res.stats.fileCount} files${metaCommits}, ~${res.stats.estimatedTokens} tokens) [${partBreakdown}]. Head: ${res.headOid.slice(0, 7)}${injected ? ' (Injected into chat prompt)' : ' (⚠️ Chat prompt input not found — focus input and retry)'}${skippedNotice}${truncationNotice}${slotNotice}${missingIncludesNotice}${missingIncludeFilesNotice}`,
          });
        } else {
          injected = await injectRepoMixFile(res.xmlContent);
          const charLen = res.stats.charCount ?? res.xmlContent.length;
          updateState({
            status: 'IDLE',
            headOid: state.headOid,
            continuationQueue: nextContinuation,
            statusMessage: `✅ Loaded ${res.stats.fileCount} files${metaCommits} (${charLen.toLocaleString()} chars, ~${res.stats.estimatedTokens} tokens). Head: ${res.headOid.slice(0, 7)}${injected ? ' (Injected into chat prompt)' : ' (⚠️ Chat prompt input not found — focus input and retry)'}${skippedNotice}${truncationNotice}${slotNotice}${missingIncludesNotice}${missingIncludeFilesNotice}`,
          });
        }
      } else if (res.status === 'OK') {
        const skipped = res.skippedFiles || [];
        const skippedNotice = skipped.length > 0
          ? ` | Skipped ${skipped.length} file(s) (add to .repomixignore.cf or narrow includePaths)`
          : '';
        updateState({
          status: 'ERROR',
          statusMessage: `⚠️ RepoMix produced 0 files — nothing was injected.${missingIncludesNotice}${missingIncludeFilesNotice}${skippedNotice} Check Include Paths, .repomixignore and the branch.`,
        });
      } else {
        const skipped = res.skippedFiles || [];
        const skippedNotice = skipped.length > 0
          ? ` | Skipped ${skipped.length} file(s) (add to .repomixignore.cf or narrow includePaths)`
          : '';
        updateState({
          status: 'ERROR',
          statusMessage: `❌ Mix error: ${res.errorMessage || 'Unknown error'}${skippedNotice}${missingIncludesNotice}${missingIncludeFilesNotice}`,
        });
      }
    } catch (err: any) {
      updateState({
        status: 'ERROR',
        statusMessage: `❌ Mix error: ${err.message || String(err)}`,
      });
    } finally {
      dom.mixBtn.disabled = false;
      dom.mixBtn.style.opacity = '1';
    }
  };

  let isContinuing = false;

  dom.continueMixBtn.onclick = async () => {
    if (isContinuing || state.status === 'MIXING' || state.status === 'PATCHING') return;
    if (!state.continuationQueue || state.continuationQueue.length === 0) return;

    const queueSnapshot = state.continuationQueue;
    const limits = getActivePlatformLimits();
    const batch = queueSnapshot.slice(0, limits.maxParts);
    if (batch.length === 0) return;

    const first = batch[0].partIndex;
    const last = batch[batch.length - 1].partIndex;

    const promptEl = findPromptInputElement();
    if (!promptEl) {
      updateState({
        status: 'ERROR',
        statusMessage: '❌ Cannot inject continuation parts: chat prompt input element not found in DOM.',
      });
      return;
    }

    isContinuing = true;
    dom.continueMixBtn.disabled = true;
    if (dom.continueMixBtn.style) {
      dom.continueMixBtn.style.opacity = '0.6';
    }

    try {
      updateState({
        status: 'MIXING',
        statusMessage: `⏳ Injecting continuation Parts ${first}–${last} for ${config.repo} (${config.branch})...`,
      });

      const promptText =
        ('value' in promptEl ? (promptEl as HTMLTextAreaElement).value : promptEl.textContent) || '';
      if (promptText.trim().length === 0) {
        injectPromptText(
          `[RepoMix Continuation: Parts ${first}–${last} for ${config.repo} (${config.branch})]`,
          false
        );
      }

      const injected = await injectRepoMixParts(
        batch.map((p) => ({ fileName: p.fileName, xmlContent: p.xmlContent }))
      );

      if (state.continuationQueue !== queueSnapshot) {
        return;
      }

      if (injected) {
        const remainingQueue = queueSnapshot.slice(batch.length);
        state.continuationQueue = remainingQueue;
        const remainingNotice = remainingQueue.length > 0
          ? ` (${remainingQueue.length} continuation part(s) remaining)`
          : '';
        updateState({
          status: 'IDLE',
          continuationQueue: remainingQueue,
          statusMessage: `✅ Injected continuation Parts ${first}–${last} into chat prompt${remainingNotice}.`,
        });
      } else {
        updateState({
          status: 'IDLE',
          statusMessage: `❌ Failed to inject continuation Parts ${first}–${last} into chat prompt. Focus prompt input and try again.`,
        });
      }
    } catch (err: any) {
      if (state.continuationQueue !== queueSnapshot) {
        return;
      }
      updateState({
        status: 'ERROR',
        statusMessage: `❌ Continuation error: ${err?.message || String(err)}`,
      });
    } finally {
      isContinuing = false;
      const currentStatus = state.status as HudStatus;
      const isBusy = currentStatus === 'MIXING' || currentStatus === 'PATCHING';
      dom.continueMixBtn.disabled = isBusy;
      if (dom.continueMixBtn.style) {
        dom.continueMixBtn.style.opacity = isBusy ? '0.6' : '1';
      }
    }
  };

  dom.batchFormulaBtn.onclick = () => {
    const injected = injectPromptText(buildBatchFormulaPrompt(config, state), false);
    updateState({
      statusMessage: injected
        ? '📋 Injected optimal V2 Batch Formula into chat prompt.'
        : '❌ Could not find the chat prompt input to inject the Batch Formula.',
    });
  };

  bindMergeAction({ dom, config, state, updateState });
}

function normalizeBranchForMergeUi(value: string | undefined): string {
  return (value || '').trim().replace(/^refs\/heads\//, '').trim();
}

/** Pure predicate controlling when the inline 🔀 Merge button is actionable. */
export function isMergeButtonEnabled(
  config: Pick<HudConfig, 'branch' | 'targetBranch'>,
  status: HudStatus
): boolean {
  if (status === 'MIXING' || status === 'PATCHING') {
    return false;
  }
  const base = normalizeBranchForMergeUi(config.branch);
  const target = normalizeBranchForMergeUi(config.targetBranch);
  return Boolean(base && target && target !== base);
}

/** Wires the inline 🔀 Merge button beside Target Branch for Squash & Merge with preflight audit. */
export function bindMergeAction({ dom, config, state, updateState }: HudMixActionDeps): void {
  if (!dom.mergeBranchBtn) return;

  const syncMergeBtnFromInputs = () => {
    const base = normalizeBranchForMergeUi(dom.branchInput?.value ?? config.branch);
    const target = normalizeBranchForMergeUi(dom.targetBranchInput?.value ?? config.targetBranch);
    const enabled = isMergeButtonEnabled({ branch: base, targetBranch: target }, state.status);
    dom.mergeBranchBtn.disabled = !enabled;
    dom.mergeBranchBtn.title = enabled
      ? `Squash & Merge "${target}" into "${base}"`
      : 'Set a Target Branch different from Branch to Squash & Merge';
  };

  dom.branchInput?.addEventListener?.('input', syncMergeBtnFromInputs);
  dom.targetBranchInput?.addEventListener?.('input', syncMergeBtnFromInputs);

  let isMerging = false;

  dom.mergeBranchBtn.onclick = async () => {
    if (isMerging || state.status === 'MIXING' || state.status === 'PATCHING') return;

    const baseBranch = normalizeBranchForMergeUi(dom.branchInput?.value ?? config.branch);
    const targetBranch = normalizeBranchForMergeUi(dom.targetBranchInput?.value ?? config.targetBranch);
    if (!isMergeButtonEnabled({ branch: baseBranch, targetBranch }, state.status)) {
      syncMergeBtnFromInputs();
      return;
    }

    isMerging = true;
    dom.mergeBranchBtn.disabled = true;

    try {
      const fullRepo = formatFullRepoName(dom.repoInput?.value || config.repo, dom.ownerInput?.value || config.owner);
      updateState({
        status: 'PATCHING',
        lastErrors: [],
        statusMessage: `⏳ Preflight & Squash-merging "${targetBranch}" into "${baseBranch}"...`,
      });

      const res = await requestBranchMerge(config, {
        repo: fullRepo,
        baseBranch,
        targetBranch,
      });

      if (res.status === 'MERGED') {
        if (res.mergeCommitOid) {
          setSourceHeadOid(config, state, res.mergeCommitOid);
        }
        clearTargetOidState(state);
        try {
          if (res.branchDeleted !== false) {
            clearHistoryScope(buildHistoryScopeKey(fullRepo, targetBranch, config.owner));
          }
        } catch {
          // Non-fatal history cleanup after merge
        }
        config.targetBranch = '';
        if (dom.targetBranchInput) {
          dom.targetBranchInput.value = '';
        }
        try {
          saveHudConfig({ targetBranch: '' });
        } catch {
          // Ignore storage failures after remote merge succeeded
        }
        try {
          recordFromConfig(config);
          refreshRepoHistorySelectNow();
        } catch {
          // Ignore history persistence errors
        }

        const shortOid = (res.mergeCommitOid || state.headOid || '').slice(0, 7) || 'OK';
        const prLabel = res.pullRequestNumber ? `PR #${res.pullRequestNumber}` : 'PR';
        updateState({
          status: 'COMMITTED',
          headOid: state.headOid,
          targetHeadOid: '',
          targetHeadBranch: '',
          retryCount: 0,
          lastErrors: [],
          lastFileContexts: [],
          lastRepairMeta: undefined,
          statusMessage: `✅ Squash-merged ${prLabel} into ${baseBranch} (@${shortOid}) — CI release triggered (click ⟳ once Actions finish)`,
        });
        return;
      }

      if (res.status === 'PREFLIGHT_FAILED') {
        const blocked =
          res.forbiddenFiles && res.forbiddenFiles.length > 0
            ? res.forbiddenFiles.join(', ')
            : res.errorMessage || 'forbidden files detected';
        updateState({
          status: 'PREFLIGHT_FAILED',
          lastErrors: [],
          statusMessage: `🚫 Merge blocked (preflight): forbidden file(s) in "${targetBranch}": ${blocked}`,
        });
        return;
      }

      if (res.status === 'GIT_CONFLICT') {
        const prSuffix = res.pullRequestUrl ? ` | 🔗 PR: ${res.pullRequestUrl}` : '';
        updateState({
          status: 'GIT_CONFLICT',
          lastErrors: [],
          statusMessage: `⚠️ Merge conflict merging "${targetBranch}" into "${baseBranch}": ${res.errorMessage || 'Resolve conflicts on GitHub and retry.'}${prSuffix}`,
        });
        return;
      }

      if (res.status === 'NO_CHANGES_NEEDED') {
        updateState({
          status: 'IDLE',
          lastErrors: [],
          statusMessage: `ℹ️ No changes between "${baseBranch}" and "${targetBranch}" — nothing to merge.`,
        });
        return;
      }

      if (res.status === 'VALIDATED') {
        updateState({
          status: 'IDLE',
          lastErrors: [],
          statusMessage: `✅ Merge dry-run passed (${res.changedFileCount ?? 0} changed file(s) ready to merge into "${baseBranch}").`,
        });
        return;
      }

      updateState({
        status: 'ERROR',
        lastErrors: [],
        statusMessage: `❌ Merge error: ${res.errorMessage || 'Unknown merge error'}`,
      });
    } catch (err: any) {
      updateState({
        status: 'ERROR',
        lastErrors: [],
        statusMessage: `❌ Merge error: ${err?.message || String(err)}`,
      });
    } finally {
      isMerging = false;
      syncMergeBtnFromInputs();
    }
  };
}
import { injectPromptText, injectRepoMixFile, injectRepoMixParts } from '../dom/injector';
import { buildBatchFormulaPrompt } from '../services/batchFormula';
import {
  getAiStudioSessionMixUsage,
  inspectAiStudioChatHistory,
  recordAiStudioMixInjection,
  selectContinuationBatch,
} from '../services/aiStudioContextGuard';
import { getActivePlatformLimits } from '../services/platform';

import { estimateMixTokens, type HudConfig, type HudState, type HudStatus } from '../types';
import { findPromptInputElement } from '../dom/injector';
import { requestRepoMix } from '../services/workerClient';
import { clearTargetOidState, setSourceHeadOid } from '../services/patchOidStore';
import { recordFromConfig } from '../services/repoHistory';
import { recordConversationRepo } from '../services/chatRepoContext';
import { refreshRepoHistorySelectNow } from './hudConfigBindings';
import {
  buildAiStudioContextNotices,
  buildContinuationAiStudioNotice,
  formatAiStudioContextCapNotice,
  isAiStudioContextBudgetTruncation,
} from './hudMixStatus';
import type { HudDomElements } from './hudStylesAndDom';
import {
  bindMergeAction,
  isAdoptTargetButtonEnabled,
  isMergeButtonEnabled,
  type HudMergeActionHandle,
  type HudMergeSuccessInfo,
} from './hudMergeAction';

export {
  bindMergeAction,
  isAdoptTargetButtonEnabled,
  isMergeButtonEnabled,
  type HudMergeActionHandle,
  type HudMergeSuccessInfo,
};

export interface HudMixActionDeps {
  dom: HudDomElements;
  config: HudConfig;
  state: HudState;
  updateState: (partial: Partial<HudState>) => void;
  onMergeSucceeded?: (info: HudMergeSuccessInfo) => void;
  onConversationRepoBound?: () => void;
  onStopCiPolling?: () => void;
}

export interface HudMixActionHandle {
  dismissMergeConfirm: () => void;
}

/** Wires the "Load Repo Mix" button: stream the mix, persist the HEAD OID and inject the parts. */
export function bindMixAction({
  dom,
  config,
  state,
  updateState,
  onMergeSucceeded,
  onConversationRepoBound,
  onStopCiPolling,
}: HudMixActionDeps): HudMixActionHandle {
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
      const missingIncludesNotice =
        missingIncludes.length > 0
          ? ` | ⚠️ Include path(s) not found: ${missingIncludes.join(', ')} — check the Include Paths field`
          : '';
      const missingIncludeFilesNotice =
        missingIncludeFiles.length > 0
          ? ` | ⚠️ Additional file(s) not included: ${missingIncludeFiles.slice(0, 3).join(', ')}${missingIncludeFiles.length > 3 ? `, ... (+${missingIncludeFiles.length - 3} more)` : ''}`
          : '';
      const includedFileCount =
        res.parts && res.parts.length > 0
          ? res.parts.reduce((total, part) => total + (part.stats?.fileCount ?? 0), 0)
          : (res.stats?.fileCount ?? 0);
      const hasInjectablePayload = (res.parts?.length ?? 0) > 0 || (res.xmlContent || '').trim().length > 0;

      if (res.status === 'OK' && includedFileCount > 0 && hasInjectablePayload) {
        setSourceHeadOid(config, state, res.headOid);
        clearTargetOidState(state);
        try {
          recordFromConfig(config);
          recordConversationRepo(config.repo, config.owner);
          onConversationRepoBound?.();
          refreshRepoHistorySelectNow();
        } catch {
          // ignore history persistence errors
        }
        state.lastMixStats = res.stats;

        let injected = false;
        const changedFilesCapNotice =
          res.stats.changedFilesCapped === true
            ? ' (⚠️ GitHub compare capped at 300 files; some changed files may be missing — reduce the commit count or narrow includePaths)'
            : '';
        const relatedSuffix = (res.stats.relatedFileCount ?? 0) > 0 ? `, +${res.stats.relatedFileCount} related` : '';
        const filesRelatedNotice =
          res.stats.changedFileCount === undefined && (res.stats.relatedFileCount ?? 0) > 0
            ? ` (+${res.stats.relatedFileCount} related)`
            : '';
        const diffSuffix = (res.stats.diffFileCount ?? 0) > 0 ? `, diff: ${res.stats.diffFileCount} files` : '';
        const diffTruncatedNotice = res.stats.diffTruncated === true ? ' (⚠️ diff truncated)' : '';
        const metaCommits =
          (res.stats.changedFileCount !== undefined
            ? ` (only last ${res.stats.recentCommitsCount ?? config.lastCommitsCount} commits: ${res.stats.changedFileCount} changed files${relatedSuffix}${diffSuffix})${diffTruncatedNotice}`
            : res.stats.recentCommitsCount
              ? `${filesRelatedNotice} (incl. ${res.stats.recentCommitsCount} recent commits, ${res.stats.volatileFilesCount ?? 0} volatile files)`
              : filesRelatedNotice) + changedFilesCapNotice;

        const skipped = res.skippedFiles || [];
        const skippedNotice =
          skipped.length > 0
            ? ` | Skipped ${skipped.length} file(s)${
                skipped.length <= 3
                  ? ': ' +
                    skipped
                      .slice(0, 3)
                      .map((s) => s.path.split('/').pop())
                      .join(', ') +
                    (skipped.length > 3 ? '...' : '')
                  : ''
              } — see details (add to .repomixignore.cf or narrow includePaths)`
            : '';

        const limits = getActivePlatformLimits();
        const truncation = res.truncation;
        const nextContinuation = res.continuationParts ? [...res.continuationParts] : [];
        const nextBatch = selectContinuationBatch(nextContinuation, limits, config.maxTotalChars);
        const firstContPart = nextBatch[0]?.partIndex ?? limits.maxParts + 1;
        const lastContPart = nextBatch[nextBatch.length - 1]?.partIndex ?? firstContPart;
        const continuationNoticeHint =
          nextBatch.length > 0 ? ` — click "⏭️ Parts ${firstContPart}–${lastContPart}" in Prompt 2` : '';
        const omittedPreview =
          truncation && truncation.omittedFiles.length > 0 && truncation.omittedFiles.length <= 3
            ? ': ' +
              truncation.omittedFiles
                .slice(0, 3)
                .map((entry) => entry.path.split('/').pop())
                .join(', ')
            : '';
        const truncationNotice = truncation
          ? isAiStudioContextBudgetTruncation(truncation, limits)
            ? formatAiStudioContextCapNotice(truncation, res, limits, omittedPreview, continuationNoticeHint)
            : ` | ⚠️ Truncated: ${truncation.includedFiles}/${truncation.totalFiles} files (${truncation.omittedFiles.length} omitted${omittedPreview})${continuationNoticeHint} — add to .repomixignore.cf or narrow includePaths`
          : '';
        const slotNotice =
          res.parts && res.parts.length >= Math.max(1, limits.maxParts - 1)
            ? ` | ⚠️ Using ${res.parts.length}/${limits.maxParts} ${limits.label} attachment slots; existing prompt attachments may trigger the ${limits.maxParts}-file warning`
            : '';

        const history = inspectAiStudioChatHistory();
        const priorSessionUsage = getAiStudioSessionMixUsage();
        const injectedChars =
          res.stats.charCount ??
          (res.parts && res.parts.length > 0
            ? res.parts.reduce((sum, part) => sum + (part.stats?.charCount ?? part.xmlContent.length), 0)
            : res.xmlContent.length);
        const injectedTokens = res.stats.estimatedTokens ?? estimateMixTokens(injectedChars, limits.platform);
        const aiStudioNotices = buildAiStudioContextNotices({
          res,
          limits,
          config,
          injectedChars,
          injectedTokens,
          history,
          priorSessionUsage,
        });

        if (res.parts && res.parts.length > 1) {
          const partBreakdown = res.parts
            .map((p) => `P${p.partIndex}: ${(p.stats.charCount ?? p.xmlContent.length).toLocaleString()} chars`)
            .join(', ');
          injected = await injectRepoMixParts(
            res.parts.map((p) => ({
              fileName: p.fileName,
              xmlContent: p.xmlContent,
            })),
          );
          if (injected && limits.defaultTotalChars !== undefined) {
            recordAiStudioMixInjection(injectedChars);
          }
          updateState({
            status: 'IDLE',
            headOid: state.headOid,
            continuationQueue: nextContinuation,
            statusMessage: `✅ Loaded ${res.parts.length} parts (${res.stats.fileCount} files${metaCommits}, ~${res.stats.estimatedTokens} tokens) [${partBreakdown}]. Head: ${res.headOid.slice(0, 7)}${injected ? ' (Injected into chat prompt)' : ' (⚠️ Chat prompt input not found — focus input and retry)'}${skippedNotice}${truncationNotice}${slotNotice}${aiStudioNotices}${missingIncludesNotice}${missingIncludeFilesNotice}`,
          });
        } else {
          injected = await injectRepoMixFile(res.xmlContent);
          if (injected && limits.defaultTotalChars !== undefined) {
            recordAiStudioMixInjection(injectedChars);
          }
          const charLen = res.stats.charCount ?? res.xmlContent.length;
          updateState({
            status: 'IDLE',
            headOid: state.headOid,
            continuationQueue: nextContinuation,
            statusMessage: `✅ Loaded ${res.stats.fileCount} files${metaCommits} (${charLen.toLocaleString()} chars, ~${res.stats.estimatedTokens} tokens). Head: ${res.headOid.slice(0, 7)}${injected ? ' (Injected into chat prompt)' : ' (⚠️ Chat prompt input not found — focus input and retry)'}${skippedNotice}${truncationNotice}${slotNotice}${aiStudioNotices}${missingIncludesNotice}${missingIncludeFilesNotice}`,
          });
        }
      } else if (res.status === 'OK') {
        const skipped = res.skippedFiles || [];
        const skippedNotice =
          skipped.length > 0
            ? ` | Skipped ${skipped.length} file(s) (add to .repomixignore.cf or narrow includePaths)`
            : '';
        updateState({
          status: 'ERROR',
          statusMessage: `⚠️ RepoMix produced 0 files — nothing was injected.${missingIncludesNotice}${missingIncludeFilesNotice}${skippedNotice} Check Include Paths, .repomixignore and the branch.`,
        });
      } else {
        const skipped = res.skippedFiles || [];
        const skippedNotice =
          skipped.length > 0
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
    const batch = selectContinuationBatch(queueSnapshot, limits, config.maxTotalChars);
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

      const promptText = ('value' in promptEl ? (promptEl as HTMLTextAreaElement).value : promptEl.textContent) || '';
      if (promptText.trim().length === 0) {
        injectPromptText(`[RepoMix Continuation: Parts ${first}–${last} for ${config.repo} (${config.branch})]`, false);
      }

      const injected = await injectRepoMixParts(batch.map((p) => ({ fileName: p.fileName, xmlContent: p.xmlContent })));

      if (state.continuationQueue !== queueSnapshot) {
        return;
      }

      if (injected) {
        const remainingQueue = queueSnapshot.slice(batch.length);
        state.continuationQueue = remainingQueue;
        if (limits.defaultTotalChars !== undefined) {
          const batchChars = batch.reduce((sum, part) => sum + (part.stats?.charCount ?? part.xmlContent.length), 0);
          recordAiStudioMixInjection(batchChars);
        }
        const remainingNotice =
          remainingQueue.length > 0 ? ` (${remainingQueue.length} continuation part(s) remaining)` : '';
        const continuationWarn = buildContinuationAiStudioNotice(batch, limits);
        updateState({
          status: 'IDLE',
          continuationQueue: remainingQueue,
          statusMessage: `✅ Injected continuation Parts ${first}–${last} into chat prompt${remainingNotice}.${continuationWarn}`,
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
    if (injected) {
      try {
        recordConversationRepo(config.repo, config.owner);
        onConversationRepoBound?.();
      } catch {
        // ignore conversation binding persistence errors
      }
    }
    updateState({
      statusMessage: injected
        ? '📋 Injected optimal V2 Batch Formula into chat prompt.'
        : '❌ Could not find the chat prompt input to inject the Batch Formula.',
    });
  };

  const mergeHandle = bindMergeAction({
    dom,
    config,
    state,
    updateState,
    onMergeSucceeded,
    onConversationRepoBound,
    onStopCiPolling,
  });

  return {
    dismissMergeConfirm: () => mergeHandle.dismissConfirm(),
  };
}

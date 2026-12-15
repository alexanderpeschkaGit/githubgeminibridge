import {
  clampPlatformTotalChars,
  estimateMixTokens,
  type HudConfig,
  type MixPart,
  type MixResponse,
  type MixTopSizeDrivers,
  type MixTruncation,
  type PlatformMixLimits,
} from '../types';
import type { AiStudioChatHistoryInfo, AiStudioSessionMixUsage } from '../services/aiStudioContextGuard';

const DOM_OVERFLOW_WARN_TOKENS = 950_000;

export interface AiStudioContextNoticeInput {
  res: MixResponse;
  limits: PlatformMixLimits;
  config: Pick<HudConfig, 'maxTotalChars'>;
  injectedChars: number;
  injectedTokens: number;
  history?: AiStudioChatHistoryInfo;
  priorSessionUsage?: AiStudioSessionMixUsage;
}

/** Formats character counts compactly (e.g., 1.4M, 890k, 420k). */
export function formatCompactChars(chars: number): string {
  const safe = Number.isFinite(chars) ? Math.max(0, chars) : 0;
  if (safe >= 1_000_000) {
    return `${(safe / 1_000_000).toFixed(1).replace(/\.0$/, '')}M`;
  }
  if (safe >= 1_000) {
    return `${Math.round(safe / 1_000)}k`;
  }
  return String(Math.floor(safe));
}

/** Formats top folder and file size drivers into a concise HUD status suffix. */
export function formatTopSizeDriversNotice(drivers?: MixTopSizeDrivers): string {
  if (!drivers) return '';
  const folderList = (drivers.folders || [])
    .slice(0, 3)
    .map((d) => `${d.path} (${formatCompactChars(d.chars)})`)
    .join(', ');
  const fileList = (drivers.files || [])
    .slice(0, 2)
    .map((d) => `${d.path} (${formatCompactChars(d.chars)})`)
    .join(', ');

  const segments: string[] = [];
  if (folderList) segments.push(`Top drivers: ${folderList}`);
  if (fileList) segments.push(`Largest: ${fileList}`);
  return segments.length > 0 ? ` | ${segments.join(' | ')}` : '';
}

/**
 * Returns true when an AI Studio mix was truncated due to the platform/user context budget,
 * including `mixed` truncations that contain at least one `context_budget_exceeded` omission.
 * Always returns false on Gemini Web (`limits.defaultTotalChars === undefined`).
 */
export function isAiStudioContextBudgetTruncation(
  truncation: MixTruncation | undefined,
  limits: PlatformMixLimits,
): boolean {
  if (!truncation || limits.defaultTotalChars === undefined) {
    return false;
  }
  return (
    truncation.reason === 'context_budget_exceeded' ||
    (truncation.reason === 'mixed' &&
      truncation.omittedFiles.some((entry) => entry.reason === 'context_budget_exceeded'))
  );
}

/** Formats the AI Studio `context_budget_exceeded` truncation status suffix. */
export function formatAiStudioContextCapNotice(
  truncation: MixTruncation,
  res: MixResponse,
  limits: PlatformMixLimits,
  omittedPreview: string,
  continuationNoticeHint: string,
): string {
  const budgetChars = truncation.contextBudgetChars ?? res.stats.contextBudgetChars ?? limits.defaultTotalChars ?? 0;
  const budgetTokK = Math.max(1, Math.round(estimateMixTokens(budgetChars, 'aistudio') / 1_000));
  return ` | ⚠️ Context-capped for AI Studio (~${budgetTokK}k tok budget): ${truncation.includedFiles}/${truncation.totalFiles} files (${truncation.omittedFiles.length} omitted${omittedPreview})${continuationNoticeHint} — add to .repomixignore.cf, narrow includePaths, or adjust Max Total Chars`;
}

/**
 * Formats AI Studio-only context notices (top size drivers, high-budget risk, chat history / repeat upload).
 * Strictly returns `''` on Gemini Web (`limits.defaultTotalChars === undefined`).
 */
export function buildAiStudioContextNotices(input: AiStudioContextNoticeInput): string {
  const { res, limits, config, injectedChars, injectedTokens, history, priorSessionUsage } = input;
  if (limits.defaultTotalChars === undefined) {
    return '';
  }

  const extraNotices: string[] = [];
  const truncation = res.truncation;
  const effectiveBudget =
    res.stats.contextBudgetChars ??
    clampPlatformTotalChars(config.maxTotalChars ?? limits.defaultTotalChars, limits.platform) ??
    limits.defaultTotalChars;

  const drivers = res.stats.topSizeDrivers ?? truncation?.topSizeDrivers;
  if (drivers && (truncation || injectedChars >= Math.floor(effectiveBudget * 0.75))) {
    const driverText = formatTopSizeDriversNotice(drivers);
    if (driverText) extraNotices.push(driverText);
  }

  if (
    limits.safeContextWarnChars !== undefined &&
    effectiveBudget > limits.safeContextWarnChars &&
    injectedChars > limits.safeContextWarnChars
  ) {
    const safeTokK = Math.round(estimateMixTokens(limits.safeContextWarnChars, 'aistudio') / 1_000);
    const injectedTokK = Math.max(1, Math.round(injectedTokens / 1_000));
    extraNotices.push(
      ` | ⚠️ High AI Studio budget (~${injectedTokK}k tok > ~${safeTokK}k safe target) — risk of exceeding 1M window`,
    );
  }

  const historyReasons: string[] = [];
  if ((history?.existingTurnCount ?? 0) > 0) {
    historyReasons.push(`${history!.existingTurnCount} existing turn(s)`);
  }
  if ((priorSessionUsage?.mixCount ?? 0) > 0) {
    historyReasons.push(`${priorSessionUsage!.mixCount} prior mix(es) in this chat`);
  }
  if (history?.domUsedTokens !== undefined && history.domUsedTokens + injectedTokens > DOM_OVERFLOW_WARN_TOKENS) {
    const usedK = Math.round(history.domUsedTokens / 1_000);
    const addK = Math.max(1, Math.round(injectedTokens / 1_000));
    historyReasons.push(`DOM ~${usedK}k + ~${addK}k new tok`);
  }
  if (historyReasons.length > 0) {
    extraNotices.push(
      ` | ⚠️ Active AI Studio chat history (${historyReasons.join('; ')}) — cumulative context may exceed 1M tokens; consider a fresh chat or narrower Include Paths`,
    );
  }

  return extraNotices.join('');
}

/**
 * Formats the non-blocking AI Studio continuation warning appended on `continueMixBtn.onclick`.
 * Strictly returns `''` on Gemini Web.
 */
export function buildContinuationAiStudioNotice(batch: MixPart[], limits: PlatformMixLimits): string {
  if (limits.defaultTotalChars === undefined || batch.length === 0) {
    return '';
  }
  const batchChars = batch.reduce((sum, part) => sum + (part.stats?.charCount ?? part.xmlContent.length), 0);
  const batchTokK = Math.max(1, Math.round(estimateMixTokens(batchChars, 'aistudio') / 1_000));
  return ` | ⚠️ Continuation adds ~${batchTokK}k tok to this AI Studio chat — if Turn 1 already filled most of the 1M window, paste in a fresh chat or narrow Include Paths`;
}

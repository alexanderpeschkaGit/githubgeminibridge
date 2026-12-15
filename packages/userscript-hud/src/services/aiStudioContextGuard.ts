import {
  clampPlatformTotalChars,
  estimateMixTokens,
  type ClientPlatform,
  type MixPart,
  type PlatformMixLimits,
} from '../types';
import { extractStableConversationKey } from './chatRepoContext';
import { detectClientPlatform } from './platform';

const HUD_ROOT_ID = 'gemini-edge-hud-root';
const FALLBACK_AISTUDIO_SESSION_KEY = 'aistudio:session:active';
const TURN_SELECTORS = 'ms-chat-turn, .chat-turn-container, [data-turn-role]';
const TOKEN_CANDIDATE_SELECTORS =
  'ms-token-count, [class*="token-count" i], [class*="tokenCount"], [aria-label*="token" i], .token-count, header span, header div, aside span, aside div, span, div';
const TOKEN_READOUT_REGEX =
  /(\d[\d,\s._]*(?:\.\d+)?)\s*([kKmM])?\s*\/\s*(\d[\d,\s._]*(?:\.\d+)?)\s*([kKmM])?\s*tokens?\b/i;
const MAX_TOKEN_SCAN_NODES = 400;
const MAX_TOKEN_NODE_TEXT_CHARS = 160;

export interface AiStudioChatHistoryInfo {
  existingTurnCount: number;
  domTokenText?: string;
  domUsedTokens?: number;
  domLimitTokens?: number;
}

export interface AiStudioSessionMixUsage {
  mixCount: number;
  injectedChars: number;
  injectedTokens: number;
}

const sessionMixUsageByConversation = new Map<string, AiStudioSessionMixUsage>();

function resolvePlatformForHref(href?: string, platform?: ClientPlatform): ClientPlatform {
  if (platform) return platform;
  if (href) {
    try {
      return detectClientPlatform(new URL(href).hostname);
    } catch {
      // Fall back to active location hostname if href is not a full URL.
    }
  }
  return detectClientPlatform();
}

function resolveSessionKey(href?: string, platform?: ClientPlatform): string | null {
  if (resolvePlatformForHref(href, platform) !== 'aistudio') {
    return null;
  }
  const stable = extractStableConversationKey(href).trim();
  return stable || FALLBACK_AISTUDIO_SESSION_KEY;
}

function isInsideHudRoot(node: unknown): boolean {
  let cur = node as { id?: string; parentNode?: unknown; host?: unknown } | null;
  while (cur) {
    if (cur.id === HUD_ROOT_ID) return true;
    cur = (cur.parentNode ?? cur.host ?? null) as { id?: string; parentNode?: unknown; host?: unknown } | null;
  }
  return false;
}

function hasAncestorInSet(node: unknown, set: Set<unknown>): boolean {
  let cur = (node as { parentNode?: unknown } | null)?.parentNode ?? null;
  while (cur) {
    if (set.has(cur)) return true;
    cur = (cur as { parentNode?: unknown } | null)?.parentNode ?? null;
  }
  return false;
}

function parseTokenMagnitude(rawNumber: string, suffix?: string): number | undefined {
  const cleaned = rawNumber.replace(/[,\s_]+/g, '');
  const base = Number(cleaned);
  if (!Number.isFinite(base) || base < 0) return undefined;
  const mult = suffix?.toLowerCase() === 'm' ? 1_000_000 : suffix?.toLowerCase() === 'k' ? 1_000 : 1;
  return Math.round(base * mult);
}

/** Formats the AI Studio Max Total Chars HUD label with live ~Xk token estimate. */
export function formatAiStudioTotalBudgetLabel(chars: number): string {
  const estTokK = Math.max(1, Math.round(estimateMixTokens(chars, 'aistudio') / 1_000));
  return `Max Total Chars (AI Studio · ~${estTokK}k tok)`;
}

/**
 * Pure, read-only, Trusted-Types-safe AI Studio DOM inspection.
 * Strictly returns `{ existingTurnCount: 0 }` on Gemini Web.
 */
export function inspectAiStudioChatHistory(
  root?: ParentNode | null,
  href?: string,
  platform?: ClientPlatform,
): AiStudioChatHistoryInfo {
  if (resolvePlatformForHref(href, platform) !== 'aistudio') {
    return { existingTurnCount: 0 };
  }

  const searchRoot = root !== undefined ? root : typeof document !== 'undefined' ? document : null;
  if (!searchRoot || typeof searchRoot.querySelectorAll !== 'function') {
    return { existingTurnCount: 0 };
  }

  let rawTurns: ArrayLike<Element> = [];
  try {
    rawTurns = searchRoot.querySelectorAll(TURN_SELECTORS);
  } catch {
    rawTurns = [];
  }

  const outsideHudTurns: Element[] = [];
  const turnSet = new Set<unknown>();
  for (let i = 0; i < rawTurns.length; i += 1) {
    const el = rawTurns[i];
    if (!el || isInsideHudRoot(el)) continue;
    outsideHudTurns.push(el);
    turnSet.add(el);
  }

  let existingTurnCount = 0;
  for (const el of outsideHudTurns) {
    if (!hasAncestorInSet(el, turnSet)) {
      existingTurnCount += 1;
    }
  }

  let domTokenText: string | undefined;
  let domUsedTokens: number | undefined;
  let domLimitTokens: number | undefined;

  try {
    const tokenNodes = searchRoot.querySelectorAll(TOKEN_CANDIDATE_SELECTORS);
    const limit = Math.min(tokenNodes.length, MAX_TOKEN_SCAN_NODES);
    for (let i = 0; i < limit; i += 1) {
      const node = tokenNodes[i];
      if (!node || isInsideHudRoot(node)) continue;
      const aria = typeof node.getAttribute === 'function' ? node.getAttribute('aria-label') || '' : '';
      const rawText = `${aria} ${node.textContent || ''}`.trim();
      if (!rawText || rawText.length > MAX_TOKEN_NODE_TEXT_CHARS) continue;
      const match = TOKEN_READOUT_REGEX.exec(rawText);
      if (!match) continue;
      const used = parseTokenMagnitude(match[1], match[2]);
      const cap = parseTokenMagnitude(match[3], match[4]);
      if (used !== undefined && cap !== undefined && cap > 0) {
        domTokenText = match[0].replace(/\s+/g, ' ').trim();
        domUsedTokens = used;
        domLimitTokens = cap;
        break;
      }
    }
  } catch {
    // Opportunistic token readout is strictly best-effort.
  }

  return {
    existingTurnCount,
    ...(domTokenText !== undefined ? { domTokenText } : {}),
    ...(domUsedTokens !== undefined ? { domUsedTokens } : {}),
    ...(domLimitTokens !== undefined ? { domLimitTokens } : {}),
  };
}

/** Records a successful RepoMix injection in memory for the active AI Studio conversation. */
export function recordAiStudioMixInjection(
  injectedChars: number,
  href?: string,
  platform?: ClientPlatform,
): AiStudioSessionMixUsage {
  const key = resolveSessionKey(href, platform);
  if (!key) {
    return { mixCount: 0, injectedChars: 0, injectedTokens: 0 };
  }
  const safeChars = Number.isFinite(injectedChars) ? Math.max(0, Math.floor(injectedChars)) : 0;
  const prev = sessionMixUsageByConversation.get(key) ?? { mixCount: 0, injectedChars: 0, injectedTokens: 0 };
  const nextChars = prev.injectedChars + safeChars;
  const next: AiStudioSessionMixUsage = {
    mixCount: prev.mixCount + 1,
    injectedChars: nextChars,
    injectedTokens: estimateMixTokens(nextChars, 'aistudio'),
  };
  sessionMixUsageByConversation.set(key, next);
  return { ...next };
}

/** Returns cumulative in-memory mix usage for the active AI Studio conversation (zeros on Gemini). */
export function getAiStudioSessionMixUsage(href?: string, platform?: ClientPlatform): AiStudioSessionMixUsage {
  const key = resolveSessionKey(href, platform);
  if (!key) {
    return { mixCount: 0, injectedChars: 0, injectedTokens: 0 };
  }
  const current = sessionMixUsageByConversation.get(key);
  return current ? { ...current } : { mixCount: 0, injectedChars: 0, injectedTokens: 0 };
}

/** Clears the in-memory AI Studio session tracker (used in unit tests). */
export function resetAiStudioSessionMixUsage(): void {
  sessionMixUsageByConversation.clear();
}

/**
 * Selects the next continuation batch from `queue`.
 * - Gemini Web: preserves exact `queue.slice(0, limits.maxParts)`.
 * - AI Studio: caps batch by BOTH `limits.maxParts` and cumulative `maxTotalChars`
 *   (always including at least 1 part so continuation never deadlocks).
 */
export function selectContinuationBatch(
  queue: MixPart[],
  limits: PlatformMixLimits,
  maxTotalChars?: number,
): MixPart[] {
  if (!queue || queue.length === 0) return [];
  if (limits.defaultTotalChars === undefined) {
    return queue.slice(0, limits.maxParts);
  }
  const budget =
    clampPlatformTotalChars(maxTotalChars ?? limits.defaultTotalChars, limits.platform) ?? limits.defaultTotalChars;
  const maxCount = Math.min(queue.length, limits.maxParts);
  const batch: MixPart[] = [];
  let accumulatedChars = 0;

  for (let i = 0; i < maxCount; i += 1) {
    const part = queue[i];
    const partChars = part.stats?.charCount ?? part.xmlContent.length;
    if (batch.length > 0 && accumulatedChars + partChars > budget) {
      break;
    }
    batch.push(part);
    accumulatedChars += partChars;
  }
  return batch;
}

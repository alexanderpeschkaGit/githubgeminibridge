export type ClientPlatform = 'gemini' | 'aistudio';

export interface PlatformMixLimits {
  platform: ClientPlatform;
  label: string;
  defaultChars: number;
  escalateChars: number;
  hardLimit: number;
  maxParts: number;
  maxContinuationParts: number;
  maxTreeChars: number;
  maxDiffChars: number;
  maxDiffFileChars: number;
  maxDiffHeadroomChars?: number;
  maxDiffFileHeadroomChars?: number;
  charsPerToken: number;
  defaultTotalChars?: number;
  minTotalChars?: number;
  maxTotalCharsLimit?: number;
  safeContextWarnChars?: number;
}

export const PLATFORM_MIX_LIMITS: Record<ClientPlatform, PlatformMixLimits> = {
  gemini: {
    platform: 'gemini',
    label: 'Gemini',
    defaultChars: 85_000,
    escalateChars: 95_000,
    hardLimit: 100_000,
    maxParts: 10,
    maxContinuationParts: 40,
    maxTreeChars: 14_000,
    maxDiffChars: 24_000,
    maxDiffFileChars: 6_000,
    maxDiffHeadroomChars: 48_000,
    charsPerToken: 4,
  },
  aistudio: {
    platform: 'aistudio',
    label: 'AI Studio',
    defaultChars: 950_000,
    escalateChars: 980_000,
    hardLimit: 1_000_000,
    maxParts: 50,
    maxContinuationParts: 100,
    maxTreeChars: 40_000,
    maxDiffChars: 80_000,
    maxDiffFileChars: 20_000,
    maxDiffHeadroomChars: 320_000,
    maxDiffFileHeadroomChars: 40_000,
    charsPerToken: 3.2,
    defaultTotalChars: 2_400_000,
    minTotalChars: 200_000,
    maxTotalCharsLimit: 6_400_000,
    safeContextWarnChars: 2_800_000,
  },
};

/** Resolves platform-specific RepoMix limits, defaulting omitted or unknown values to Gemini. */
export function getPlatformMixLimits(platform?: ClientPlatform): PlatformMixLimits {
  return platform === 'aistudio' ? PLATFORM_MIX_LIMITS.aistudio : PLATFORM_MIX_LIMITS.gemini;
}

/** Estimates token count from character count using the active platform's chars-per-token ratio. */
export function estimateMixTokens(chars: number, platform?: ClientPlatform): number {
  const safeChars = Number.isFinite(chars) ? Math.max(0, chars) : 0;
  return Math.ceil(safeChars / getPlatformMixLimits(platform).charsPerToken);
}

/**
 * Clamps a cumulative total-character budget for platforms that enforce a total context cap (AI Studio).
 * Always returns `undefined` for platforms without a total cap (Gemini Web).
 */
export function clampPlatformTotalChars(value: unknown, platform?: ClientPlatform): number | undefined {
  const limits = getPlatformMixLimits(platform);
  if (limits.defaultTotalChars === undefined) {
    return undefined;
  }
  const min = limits.minTotalChars ?? 200_000;
  const max = limits.maxTotalCharsLimit ?? limits.defaultTotalChars;
  const parsed =
    typeof value === 'number'
      ? value
      : typeof value === 'string' && value.trim().length > 0
        ? Number(value.trim())
        : Number.NaN;
  if (!Number.isFinite(parsed)) {
    return limits.defaultTotalChars;
  }
  return Math.min(max, Math.max(min, Math.floor(parsed)));
}


export type ClientPlatform = "gemini" | "aistudio";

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
}

export const PLATFORM_MIX_LIMITS: Record<ClientPlatform, PlatformMixLimits> = {
  gemini: {
    platform: "gemini",
    label: "Gemini",
    defaultChars: 85_000,
    escalateChars: 95_000,
    hardLimit: 100_000,
    maxParts: 10,
    maxContinuationParts: 40,
    maxTreeChars: 14_000,
    maxDiffChars: 24_000,
    maxDiffFileChars: 6_000,
    maxDiffHeadroomChars: 48_000,
  },
  aistudio: {
    platform: "aistudio",
    label: "AI Studio",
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
  },
};

/** Resolves platform-specific RepoMix limits, defaulting omitted or unknown values to Gemini. */
export function getPlatformMixLimits(
  platform?: ClientPlatform,
): PlatformMixLimits {
  return platform === "aistudio"
    ? PLATFORM_MIX_LIMITS.aistudio
    : PLATFORM_MIX_LIMITS.gemini;
}

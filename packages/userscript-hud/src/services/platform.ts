import { getPlatformMixLimits, type ClientPlatform, type PlatformMixLimits } from '../types';

/** Detects the active host platform from the browser hostname (defaults to Gemini). */
export function detectClientPlatform(hostname?: string): ClientPlatform {
  const host = (hostname ?? (typeof location !== 'undefined' ? location.hostname : '')).trim().toLowerCase();
  return host === 'aistudio.google.com' ? 'aistudio' : 'gemini';
}

/** Returns the platform-specific RepoMix limits for the active (or specified) host. */
export function getActivePlatformLimits(hostname?: string): PlatformMixLimits {
  return getPlatformMixLimits(detectClientPlatform(hostname));
}

/** Returns the platform-scoped GM/localStorage key for maxChunkChars. */
export function getMaxChunkCharsStorageKey(platform?: ClientPlatform): string {
  const active = platform ?? detectClientPlatform();
  return active === 'aistudio' ? 'aistudio_max_chunk_chars' : 'max_chunk_chars';
}

/** Returns the platform-scoped GM/localStorage key for maxTotalChars, or null when unsupported (Gemini). */
export function getMaxTotalCharsStorageKey(platform?: ClientPlatform): string | null {
  const active = platform ?? detectClientPlatform();
  return active === 'aistudio' ? 'aistudio_max_total_chars' : null;
}

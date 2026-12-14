/**
 * Module: repoConfig.ts
 * Optional per-repository `.bridge.json` schema parser, ReDoS-safe glob matcher,
 * and isolate-cached GitHub Contents API loader.
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import { githubRestFetch } from './githubClient';
import { isValidBranchName, normalizeBranchName } from './githubRest';

export const MAX_BRIDGE_CONFIG_BYTES = 16_384;
export const MAX_BRIDGE_PATTERN_COUNT = 50;
export const MAX_BRIDGE_PATTERN_LENGTH = 200;
export const SAFE_WORKFLOW_FILE_PATTERN = /^[a-zA-Z0-9._-]+\.ya?ml$/;

const DEFAULT_CACHE_TTL_MS = 60_000;
const MAX_CACHE_ENTRIES = 64;

export interface BridgeRepoConfig {
  defaultBranch?: string;
  releaseWorkflow?: string;
  ciWorkflow?: string;
  forbiddenMergePaths?: string[];
  ignoreGlobs?: string[];
}

export type ParseBridgeRepoConfigResult =
  | { ok: true; config: BridgeRepoConfig }
  | { ok: false; error: string };

export interface RepoBridgeConfigFetchResult {
  found: boolean;
  config: BridgeRepoConfig;
  parseError?: string;
  fetchError?: string;
}

export interface FetchRepoBridgeConfigOptions {
  ttlMs?: number;
  nowMs?: number;
  bypassCache?: boolean;
}

interface CacheEntry {
  expiresAtMs: number;
  result: RepoBridgeConfigFetchResult;
}

const repoConfigCache = new Map<string, CacheEntry>();

export function clearRepoBridgeConfigCache(): void {
  repoConfigCache.clear();
}

function hasControlChars(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code < 32 || code === 127) {
      return true;
    }
  }
  return false;
}

function validatePatternArray(
  raw: unknown,
  fieldName: string,
): { ok: true; patterns: string[] } | { ok: false; error: string } {
  if (!Array.isArray(raw)) {
    return { ok: false, error: `"${fieldName}" must be an array of strings.` };
  }
  if (raw.length > MAX_BRIDGE_PATTERN_COUNT) {
    return {
      ok: false,
      error: `"${fieldName}" exceeds maximum of ${MAX_BRIDGE_PATTERN_COUNT} entries.`,
    };
  }

  const patterns: string[] = [];
  for (let i = 0; i < raw.length; i++) {
    const item = raw[i];
    if (typeof item !== 'string') {
      return { ok: false, error: `"${fieldName}[${i}]" must be a non-empty string.` };
    }
    const trimmed = item.trim();
    if (!trimmed) {
      return { ok: false, error: `"${fieldName}[${i}]" must not be empty.` };
    }
    if (trimmed.length > MAX_BRIDGE_PATTERN_LENGTH) {
      return {
        ok: false,
        error: `"${fieldName}[${i}]" exceeds maximum length of ${MAX_BRIDGE_PATTERN_LENGTH} characters.`,
      };
    }
    if (hasControlChars(trimmed)) {
      return { ok: false, error: `"${fieldName}[${i}]" contains invalid control characters.` };
    }
    patterns.push(trimmed);
  }
  return { ok: true, patterns };
}

/**
 * Strictly validates and parses a `.bridge.json` string with hard size and count bounds.
 */
export function parseBridgeRepoConfig(rawJson: string): ParseBridgeRepoConfigResult {
  if (typeof rawJson !== 'string') {
    return { ok: false, error: 'Config payload must be a string.' };
  }
  const byteLength = new TextEncoder().encode(rawJson).byteLength;
  if (byteLength > MAX_BRIDGE_CONFIG_BYTES) {
    return {
      ok: false,
      error: `.bridge.json exceeds maximum size of ${MAX_BRIDGE_CONFIG_BYTES} bytes.`,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err: any) {
    return { ok: false, error: `Invalid JSON syntax: ${err?.message || 'parse error'}` };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, error: '.bridge.json root must be a JSON object.' };
  }

  const obj = parsed as Record<string, unknown>;
  const config: BridgeRepoConfig = {};

  if (obj.defaultBranch !== undefined) {
    if (typeof obj.defaultBranch !== 'string') {
      return { ok: false, error: '"defaultBranch" must be a string.' };
    }
    const normalizedBranch = normalizeBranchName(obj.defaultBranch);
    if (!isValidBranchName(normalizedBranch)) {
      return { ok: false, error: `Invalid "defaultBranch" value "${obj.defaultBranch}".` };
    }
    config.defaultBranch = normalizedBranch;
  }

  if (obj.releaseWorkflow !== undefined) {
    if (typeof obj.releaseWorkflow !== 'string' || !SAFE_WORKFLOW_FILE_PATTERN.test(obj.releaseWorkflow.trim())) {
      return { ok: false, error: 'Invalid "releaseWorkflow" filename (expected *.yml or *.yaml).' };
    }
    config.releaseWorkflow = obj.releaseWorkflow.trim();
  }

  if (obj.ciWorkflow !== undefined) {
    if (typeof obj.ciWorkflow !== 'string' || !SAFE_WORKFLOW_FILE_PATTERN.test(obj.ciWorkflow.trim())) {
      return { ok: false, error: 'Invalid "ciWorkflow" filename (expected *.yml or *.yaml).' };
    }
    config.ciWorkflow = obj.ciWorkflow.trim();
  }

  if (obj.forbiddenMergePaths !== undefined) {
    const validated = validatePatternArray(obj.forbiddenMergePaths, 'forbiddenMergePaths');
    if (!validated.ok) return validated;
    config.forbiddenMergePaths = validated.patterns;
  }

  if (obj.ignoreGlobs !== undefined) {
    const validated = validatePatternArray(obj.ignoreGlobs, 'ignoreGlobs');
    if (!validated.ok) return validated;
    config.ignoreGlobs = validated.patterns;
  }

  return { ok: true, config };
}

function matchSegmentGlob(text: string, pattern: string): boolean {
  let ti = 0;
  let pi = 0;
  let starIdx = -1;
  let matchIdx = 0;

  while (ti < text.length) {
    if (pi < pattern.length && (pattern[pi] === '?' || pattern[pi] === text[ti])) {
      ti++;
      pi++;
    } else if (pi < pattern.length && pattern[pi] === '*') {
      starIdx = pi;
      matchIdx = ti;
      pi++;
    } else if (starIdx !== -1) {
      pi = starIdx + 1;
      matchIdx++;
      ti = matchIdx;
    } else {
      return false;
    }
  }

  while (pi < pattern.length && pattern[pi] === '*') {
    pi++;
  }
  return pi === pattern.length;
}

function matchPathSegments(pathSegs: readonly string[], patSegs: readonly string[]): boolean {
  let ti = 0;
  let pi = 0;
  let starPi = -1;
  let matchTi = 0;

  while (ti < pathSegs.length) {
    if (pi < patSegs.length && patSegs[pi] === '**') {
      starPi = pi;
      matchTi = ti;
      pi++;
    } else if (pi < patSegs.length && matchSegmentGlob(pathSegs[ti], patSegs[pi])) {
      ti++;
      pi++;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      matchTi++;
      ti = matchTi;
    } else {
      return false;
    }
  }

  while (pi < patSegs.length && patSegs[pi] === '**') {
    pi++;
  }
  return pi === patSegs.length;
}

function normalizeMatchPath(rawPath: string): string {
  return rawPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
}

/**
 * ReDoS-safe segment/glob matcher for `.bridge.json` path patterns.
 * Supports leading `/` (root anchor), trailing `/` (directory prefix), `**`, `*`, and `?`.
 */
export function matchesBridgePathPattern(normalizedPath: string, pattern: string): boolean {
  const path = normalizeMatchPath(normalizedPath);
  if (!path || typeof pattern !== 'string') return false;

  let pat = pattern.trim().replace(/\\/g, '/');
  if (!pat || pat.startsWith('#')) return false;

  const isAnchored = pat.startsWith('/');
  if (isAnchored) {
    pat = pat.replace(/^\/+/, '');
  }
  if (pat.startsWith('./')) {
    pat = pat.replace(/^(?:\.\/)+/, '');
  }

  const isDirPrefix = pat.endsWith('/');
  if (isDirPrefix) {
    pat = pat.replace(/\/+$/, '');
  }
  if (!pat) return false;

  const pathSegs = path.split('/').filter(Boolean);
  if (pathSegs.length === 0) return false;

  const rawPatSegs = pat.split('/').filter(Boolean);
  if (rawPatSegs.length === 0) return false;

  // Expand trailing `/**` or trailing `/` so directory globs match entries inside the directory
  const patSegs: string[] = [];
  for (let i = 0; i < rawPatSegs.length; i++) {
    const seg = rawPatSegs[i];
    if (seg === '**' && patSegs[patSegs.length - 1] === '**') {
      continue;
    }
    patSegs.push(seg);
  }

  const expanded: string[] =
    isDirPrefix
      ? [...patSegs, '*', '**']
      : patSegs.length >= 2 && patSegs[patSegs.length - 1] === '**'
        ? [...patSegs.slice(0, -1), '*', '**']
        : patSegs;

  if (isAnchored) {
    return matchPathSegments(pathSegs, expanded);
  }

  const hasSlash = pat.includes('/');
  if (!hasSlash || isDirPrefix) {
    const unanchored = expanded[0] === '**' ? expanded : ['**', ...expanded];
    return matchPathSegments(pathSegs, unanchored);
  }

  return matchPathSegments(pathSegs, expanded);
}

function setCachedConfig(key: string, result: RepoBridgeConfigFetchResult, nowMs: number, ttlMs: number): void {
  if (repoConfigCache.has(key)) {
    repoConfigCache.delete(key);
  } else if (repoConfigCache.size >= MAX_CACHE_ENTRIES) {
    const oldestKey = repoConfigCache.keys().next().value;
    if (oldestKey !== undefined) {
      repoConfigCache.delete(oldestKey);
    }
  }
  repoConfigCache.set(key, {
    expiresAtMs: nowMs + ttlMs,
    result,
  });
}

/**
 * Loads optional `.bridge.json` from GitHub Contents API with a bounded isolate TTL cache.
 */
export async function fetchRepoBridgeConfig(
  owner: string,
  repo: string,
  ref: string | undefined,
  githubToken: string,
  options?: FetchRepoBridgeConfigOptions,
): Promise<RepoBridgeConfigFetchResult> {
  const normalizedRef = typeof ref === 'string' && ref.trim() ? ref.trim() : '';
  const nowMs = options?.nowMs ?? Date.now();
  const ttlMs = options?.ttlMs ?? DEFAULT_CACHE_TTL_MS;
  const cacheKey = `${owner.toLowerCase()}/${repo.toLowerCase()}@${normalizedRef || 'HEAD'}`;

  if (options?.bypassCache !== true) {
    const cached = repoConfigCache.get(cacheKey);
    if (cached && cached.expiresAtMs > nowMs) {
      return cached.result;
    }
    if (cached) {
      repoConfigCache.delete(cacheKey);
    }
  }

  const refQuery = normalizedRef ? `?ref=${encodeURIComponent(normalizedRef)}` : '';
  const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/contents/.bridge.json${refQuery}`;

  try {
    const res = await githubRestFetch(url, {
      token: githubToken,
      accept: 'application/vnd.github.raw+json',
      nowMs,
    });

    if (res.status === 404) {
      const missing: RepoBridgeConfigFetchResult = { found: false, config: {} };
      setCachedConfig(cacheKey, missing, nowMs, ttlMs);
      return missing;
    }

    if (!res.ok) {
      return {
        found: false,
        config: {},
        fetchError: `GitHub Contents API returned HTTP ${res.status} while loading .bridge.json.`,
      };
    }

    const contentLengthHeader = res.response.headers?.get?.('content-length');
    if (contentLengthHeader && /^\d+$/.test(contentLengthHeader)) {
      const declaredBytes = Number.parseInt(contentLengthHeader, 10);
      if (declaredBytes > MAX_BRIDGE_CONFIG_BYTES) {
        const oversized: RepoBridgeConfigFetchResult = {
          found: true,
          config: {},
          parseError: `.bridge.json exceeds maximum size of ${MAX_BRIDGE_CONFIG_BYTES} bytes.`,
        };
        setCachedConfig(cacheKey, oversized, nowMs, ttlMs);
        return oversized;
      }
    }

    const rawText = await res.response.text();
    const parsed = parseBridgeRepoConfig(rawText);
    const result: RepoBridgeConfigFetchResult = parsed.ok
      ? { found: true, config: parsed.config }
      : { found: true, config: {}, parseError: parsed.error };
    setCachedConfig(cacheKey, result, nowMs, ttlMs);
    return result;
  } catch (err: any) {
    return {
      found: false,
      config: {},
      fetchError: err?.message || 'Network error while loading .bridge.json.',
    };
  }
}

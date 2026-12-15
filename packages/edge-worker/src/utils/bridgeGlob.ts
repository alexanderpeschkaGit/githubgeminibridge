/**
 * Module: bridgeGlob.ts
 * ReDoS-safe linear segment/glob compiler and matcher for `.bridge.json` path patterns.
 * Supports leading `/` (root anchor), trailing `/` (directory prefix), `**`, `*`, and `?`
 * with zero dynamic RegExp construction.
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

export interface CompiledBridgePathPattern {
  readonly segments: readonly string[];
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

/**
 * Normalizes a repository path and splits it into non-empty path segments once
 * for reuse across multiple compiled glob patterns.
 */
export function splitBridgeMatchPath(rawPath: string): string[] {
  if (typeof rawPath !== 'string' || !rawPath) return [];
  const normalized = rawPath
    .trim()
    .replace(/\\/g, '/')
    .replace(/^(?:\.\/)+/, '')
    .replace(/^\/+/, '');
  if (!normalized) return [];
  return normalized.split('/').filter(Boolean);
}

/**
 * Precompiles a single `.bridge.json` glob pattern into normalized linear segments.
 * Returns `null` for empty or `#`-comment patterns.
 */
export function compileBridgePathPattern(pattern: string): CompiledBridgePathPattern | null {
  if (typeof pattern !== 'string') return null;

  let pat = pattern.trim().replace(/\\/g, '/');
  if (!pat || pat.startsWith('#')) return null;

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
  if (!pat) return null;

  const rawPatSegs = pat.split('/').filter(Boolean);
  if (rawPatSegs.length === 0) return null;

  const patSegs: string[] = [];
  for (let i = 0; i < rawPatSegs.length; i++) {
    const seg = rawPatSegs[i];
    if (seg === '**' && patSegs[patSegs.length - 1] === '**') {
      continue;
    }
    patSegs.push(seg);
  }

  // Expand trailing `/**` or trailing `/` so directory globs match entries inside the directory
  const expanded: string[] = isDirPrefix
    ? [...patSegs, '*', '**']
    : patSegs.length >= 2 && patSegs[patSegs.length - 1] === '**'
      ? [...patSegs.slice(0, -1), '*', '**']
      : patSegs;

  if (isAnchored) {
    return { segments: expanded };
  }

  const hasSlash = pat.includes('/');
  if (!hasSlash || isDirPrefix) {
    const unanchored = expanded[0] === '**' ? expanded : ['**', ...expanded];
    return { segments: unanchored };
  }

  return { segments: expanded };
}

/**
 * Precompiles a list of `.bridge.json` glob patterns once for hot-path matching.
 */
export function compileBridgePathPatterns(patterns: readonly string[]): CompiledBridgePathPattern[] {
  const compiled: CompiledBridgePathPattern[] = [];
  for (let i = 0; i < patterns.length; i++) {
    const item = compileBridgePathPattern(patterns[i]);
    if (item) {
      compiled.push(item);
    }
  }
  return compiled;
}

/**
 * Matches pre-split path segments against a single compiled glob pattern.
 */
export function matchesCompiledBridgePathPattern(
  pathSegs: readonly string[],
  compiled: CompiledBridgePathPattern,
): boolean {
  if (pathSegs.length === 0) return false;
  return matchPathSegments(pathSegs, compiled.segments);
}

/**
 * Splits `rawPath` once and checks it against any number of precompiled glob patterns.
 */
export function matchesCompiledBridgePathPatterns(
  rawPath: string,
  compiledPatterns: readonly CompiledBridgePathPattern[],
): boolean {
  if (compiledPatterns.length === 0) return false;
  const pathSegs = splitBridgeMatchPath(rawPath);
  if (pathSegs.length === 0) return false;
  for (let i = 0; i < compiledPatterns.length; i++) {
    if (matchPathSegments(pathSegs, compiledPatterns[i].segments)) {
      return true;
    }
  }
  return false;
}

/**
 * ReDoS-safe segment/glob matcher for `.bridge.json` path patterns.
 * Supports leading `/` (root anchor), trailing `/` (directory prefix), `**`, `*`, and `?`.
 */
export function matchesBridgePathPattern(normalizedPath: string, pattern: string): boolean {
  const compiled = compileBridgePathPattern(pattern);
  if (!compiled) return false;
  const pathSegs = splitBridgeMatchPath(normalizedPath);
  if (pathSegs.length === 0) return false;
  return matchPathSegments(pathSegs, compiled.segments);
}

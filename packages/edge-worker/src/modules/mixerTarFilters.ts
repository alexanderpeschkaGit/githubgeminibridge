import {
  matchesIgnorePattern,
  partitionIncludeExcludePaths,
  DEFAULT_IGNORED_DIR_NAMES,
  DEFAULT_IGNORED_FILES,
  DEFAULT_IGNORED_EXTENSIONS,
} from '../utils/tarUtils';
import { hasRepoPathIgnoreCase, normalizeRepoPath } from '../../../../shared/repoPaths';

export interface TarScanOptions {
  disableRepomixIgnore?: boolean;
  disableRepomixIgnoreCf?: boolean;
  onlyPaths?: ReadonlySet<string>;
  includeFiles?: ReadonlySet<string>;
  onlyIncludePaths?: boolean;
  onlyIncludeFiles?: boolean;
  matchRelatedTest?: (normalizedPath: string) => number;
  relatedFiles?: ReadonlySet<string>;
  matchFilesRelatedTest?: (normalizedPath: string) => number;
}

export interface TarScanResult {
  headOid: string | null;
  fileTreeEntries: string[];
  files: { path: string; content: string }[];
  skippedFiles?: Array<{
    path: string;
    reason: 'too_large' | 'stream_cap';
    bytes?: number;
    chars?: number;
  }>;
  missingIncludePaths?: string[];
  ignorePatterns?: string[];
  bridgeIgnoreGlobs?: string[];
  matchedRelatedTestPaths?: string[];
}

/**
 * Returns true when strict Files-Only scope is active:
 * - Case (b): onlyIncludePaths === false && onlyIncludeFiles === true && non-empty includeFiles
 * - Case (a) fallback: onlyIncludePaths === true && onlyIncludeFiles === true && non-empty includeFiles && empty positive includePaths
 */
export function isFilesOnlyScopeActive(
  includePaths?: string[],
  includeFiles?: ReadonlySet<string>,
  options?: { onlyIncludePaths?: boolean; onlyIncludeFiles?: boolean },
): boolean {
  if (options?.onlyIncludeFiles !== true || !includeFiles || includeFiles.size === 0) {
    return false;
  }
  const onlyIncludePaths = options?.onlyIncludePaths !== false;
  if (!onlyIncludePaths) {
    return true;
  }
  const { positiveIncludes } = partitionIncludeExcludePaths(includePaths);
  return positiveIncludes.length === 0;
}

/**
 * Carries the partially resolved HEAD OID alongside a stream error so callers can
 * preserve exactly the same error response shape as before the extraction.
 */
export class TarScanError extends Error {
  readonly headOid: string | null;

  constructor(message: string, headOid: string | null) {
    super(message);
    this.name = 'TarScanError';
    this.headOid = headOid;
  }
}

/**
 * Escapes any occurrences of "]]>" inside file content as "]]]]><![CDATA[>"
 * to ensure that XML CDATA sections are never prematurely closed.
 */
export function escapeCdata(content: string): string {
  return content.replace(/\]\]>/g, ']]]]><![CDATA[>');
}

const MINIFIED_ASSET_PATTERN = /\.min\.(?:js|mjs|cjs|css|json)$/i;
export const MAX_TOTAL_TAR_BYTES = 24 * 1024 * 1024; // 24 MB cumulative stream cap

/**
 * Checks whether a normalized repo-relative path matches built-in noise/ignored directories,
 * lockfiles, generated bundles, minified assets, or binary/media extensions.
 */
export function isDefaultIgnoredPath(normalizedPath: string): boolean {
  const normalized = normalizedPath.replace(/^\.?\/+/, '');
  if (!normalized) {
    return false;
  }

  if (normalized.startsWith('public/assets/aistudio/')) {
    return true;
  }

  const segments = normalized.split('/');
  const filename = segments[segments.length - 1];

  // 3. Ignored directory paths (e.g. .venv, node_modules, dist, .git via DEFAULT_IGNORED_DIR_NAMES)
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (DEFAULT_IGNORED_DIR_NAMES.has(seg) || seg.startsWith('repomix_')) {
      return true;
    }
  }

  // 4. Ignored lockfiles, bundle outputs and temporary artifacts
  if (
    DEFAULT_IGNORED_FILES.has(filename) ||
    filename === 'session-changes.diff' ||
    filename.endsWith('.bundle') ||
    filename.startsWith('repomix-output') ||
    /^repo-mix(?:\.part\d+)?(?:_[0-9a-f]+)?\.(?:txt|xml)$/i.test(filename) ||
    /.*-bundle.*\.txt$/i.test(filename) ||
    MINIFIED_ASSET_PATTERN.test(filename)
  ) {
    return true;
  }

  // 5. Ignored binary, media and archive extensions
  const extMatch = filename.match(/\.[a-zA-Z0-9]+$/);
  if (extMatch && DEFAULT_IGNORED_EXTENSIONS.has(extMatch[0].toLowerCase())) {
    return true;
  }

  return false;
}

/**
 * Checks whether a normalized repo-relative path points to `.repomixignore` or `.repomixignore.cf`.
 */
export function isIgnoreConfigPath(normalizedPath: string): boolean {
  const canonical = normalizeRepoPath(normalizedPath);
  return canonical === '.repomixignore' || canonical === '.repomixignore.cf';
}

/**
 * Checks whether a path would be selected under the caller's `includePaths`,
 * `onlyPaths`, `includeFiles`, and `onlyIncludePaths`/`onlyIncludeFiles` filters
 * (used to keep active ignore files parse-only unless explicitly selected).
 */
export function matchesSelectionFilters(
  normalizedPath: string,
  includePaths?: string[],
  onlyPaths?: ReadonlySet<string>,
  includeFiles?: ReadonlySet<string>,
  options?: {
    onlyIncludePaths?: boolean;
    onlyIncludeFiles?: boolean;
  },
): boolean {
  const canonical = normalizeRepoPath(normalizedPath);
  if (!canonical) {
    return false;
  }
  if (hasRepoPathIgnoreCase(includeFiles, canonical)) {
    return true;
  }
  if (isFilesOnlyScopeActive(includePaths, includeFiles, options)) {
    return false;
  }
  const onlyIncludePaths = options?.onlyIncludePaths !== false;
  const { positiveIncludes, negativeExcludes } = partitionIncludeExcludePaths(includePaths);
  if (negativeExcludes.length > 0 && matchesIgnorePattern(canonical, negativeExcludes)) {
    return false;
  }
  const hasPositiveIncludes = positiveIncludes.length > 0;
  const matchesPositive = hasPositiveIncludes && positiveIncludes.some((prefix) => canonical.startsWith(prefix));
  const hasOnlyPaths = Boolean(onlyPaths && onlyPaths.size > 0);
  const matchesOnly = hasOnlyPaths && onlyPaths!.has(canonical);

  if (onlyIncludePaths) {
    if (hasPositiveIncludes && !matchesPositive) {
      return false;
    }
    if (hasOnlyPaths && !matchesOnly) {
      return false;
    }
  } else if (hasOnlyPaths && !matchesOnly && !matchesPositive) {
    return false;
  }
  return true;
}

/**
 * Filter decision helper to avoid allocating buffer or string memory for ignored entries.
 * Evaluates TAR entry metadata at the 512-byte header level.
 */
export function shouldSkipTarEntry(
  relPath: string,
  size: number,
  typeflag: string,
  includePaths?: string[],
  onlyPaths?: ReadonlySet<string>,
  includeFiles?: ReadonlySet<string>,
  options?: {
    disableRepomixIgnore?: boolean;
    disableRepomixIgnoreCf?: boolean;
    onlyIncludePaths?: boolean;
    onlyIncludeFiles?: boolean;
    matchRelatedTest?: (normalizedPath: string) => number;
    relatedFiles?: ReadonlySet<string>;
    matchFilesRelatedTest?: (normalizedPath: string) => number;
  },
): {
  skip: boolean;
  reason?: 'DIR_OR_NON_FILE' | 'IGNORED_PATH' | 'OVERSIZED' | 'NOT_INCLUDED' | 'GENERATED_BUNDLE';
  relatedTestScore?: number;
} {
  // 1. Directories, extended headers or non-regular files
  // In POSIX/USTAR tar: '0', '', '\0' are regular files. '5' is directory, 'g' PAX global, 'x' PAX extended.
  if (
    typeflag === '5' ||
    typeflag === 'g' ||
    typeflag === 'x' ||
    relPath.endsWith('/') ||
    (typeflag !== '0' && typeflag !== '' && typeflag !== '\0')
  ) {
    return { skip: true, reason: 'DIR_OR_NON_FILE' };
  }

  // 2. Normalize relPath (strip leading / or ./)
  const normalized = relPath.replace(/^\.?\/+/, '');
  if (!normalized) {
    return { skip: true, reason: 'DIR_OR_NON_FILE' };
  }

  const canonicalPath = normalizeRepoPath(normalized);
  const explicitlyIncluded = hasRepoPathIgnoreCase(includeFiles, canonicalPath);
  const isActiveIgnoreConfig =
    (canonicalPath === '.repomixignore' && options?.disableRepomixIgnore !== true) ||
    (canonicalPath === '.repomixignore.cf' && options?.disableRepomixIgnoreCf !== true);
  const isBridgeConfig = canonicalPath === '.bridge.json';

  const segments = normalized.split('/');
  const filename = segments[segments.length - 1];

  // Skip generated bundle artifacts explicitly
  if (filename === 'gemini-bridge.user.js') {
    return { skip: true, reason: 'GENERATED_BUNDLE' };
  }

  let relatedTestScore = 0;

  if (!explicitlyIncluded) {
    const filesOnlyActive = isFilesOnlyScopeActive(includePaths, includeFiles, options);
    const hasFilesRelated = Boolean(
      (options?.relatedFiles && options.relatedFiles.size > 0) || options?.matchFilesRelatedTest,
    );

    // Files-Only mode (Case b, or Case a fallback when positive includePaths is empty):
    // strictly keep only explicitly listed includeFiles (bypasses includePaths, onlyPaths, and .repomixignore*)
    // unless opt-in related-files expansion is active for includeFiles.
    if (filesOnlyActive && !hasFilesRelated) {
      return { skip: true, reason: 'NOT_INCLUDED' };
    }

    if (isDefaultIgnoredPath(normalized)) {
      return { skip: true, reason: 'IGNORED_PATH' };
    }

    const matchesFilesRelated = Boolean(
      options?.relatedFiles && (options.relatedFiles.has(normalized) || options.relatedFiles.has(canonicalPath)),
    );

    if (filesOnlyActive) {
      if (!isActiveIgnoreConfig && !isBridgeConfig && !matchesFilesRelated) {
        const score = options?.matchFilesRelatedTest ? options.matchFilesRelatedTest(normalized) : 0;
        if (score > 0) {
          relatedTestScore = score;
        } else {
          return { skip: true, reason: 'NOT_INCLUDED' };
        }
      }
    } else if (!isActiveIgnoreConfig && !isBridgeConfig) {
      // 6. Whitelist / Negation includePaths & onlyPaths 2x2 filter matrix
      const onlyIncludePaths = options?.onlyIncludePaths !== false;
      const { positiveIncludes, negativeExcludes } = partitionIncludeExcludePaths(includePaths);
      if (negativeExcludes.length > 0 && matchesIgnorePattern(normalized, negativeExcludes)) {
        return { skip: true, reason: 'IGNORED_PATH' };
      }

      if (!matchesFilesRelated) {
        const hasPositiveIncludes = positiveIncludes.length > 0;
        const matchesPositive = hasPositiveIncludes && positiveIncludes.some((prefix) => normalized.startsWith(prefix));
        const hasOnlyPaths = Boolean(onlyPaths && onlyPaths.size > 0);
        const matchesDirectOnlyPath = Boolean(
          hasOnlyPaths && (onlyPaths!.has(normalized) || onlyPaths!.has(canonicalPath)),
        );
        const commitRelatedTestScore =
          hasOnlyPaths && !matchesDirectOnlyPath && options?.matchRelatedTest
            ? options.matchRelatedTest(normalized)
            : 0;
        const matchesOnly = matchesDirectOnlyPath || commitRelatedTestScore > 0;

        const passesNormalScope = onlyIncludePaths
          ? (!hasPositiveIncludes || matchesPositive) && (!hasOnlyPaths || matchesOnly)
          : !hasOnlyPaths || matchesOnly || matchesPositive;

        if (!passesNormalScope) {
          const filesScore = options?.matchFilesRelatedTest ? options.matchFilesRelatedTest(normalized) : 0;
          if (filesScore > 0) {
            relatedTestScore = filesScore;
          } else {
            return { skip: true, reason: 'NOT_INCLUDED' };
          }
        } else {
          const includedByAdditiveFolder = !onlyIncludePaths && matchesPositive;
          if (commitRelatedTestScore > 0 && !includedByAdditiveFolder) {
            relatedTestScore = commitRelatedTestScore;
          }
        }
      }
    }
  }

  // 7. Maximum file size guardrail (512 KB)
  if (size > 524288) {
    return { skip: true, reason: 'OVERSIZED' };
  }

  return relatedTestScore > 0 ? { skip: false, relatedTestScore } : { skip: false };
}

/**
 * Extracts a 40-character lowercase hexadecimal SHA from a PAX header payload or comment field.
 */
export function extractHeadOidFromPaxHeader(paxText: string): string | null {
  const match =
    paxText.match(/(?:^|\n)(?:\d+\s+)?comment=([0-9a-fA-F]{40})(?:\r?\n|$)/) || paxText.match(/\b([0-9a-fA-F]{40})\b/);
  return match ? match[1].toLowerCase() : null;
}

import { getPlatformMixLimits, PLATFORM_MIX_LIMITS, type ClientPlatform } from '../../../../shared/platformLimits';
import { hasRepoPathIgnoreCase, normalizeRepoPath } from '../../../../shared/repoPaths';
import { matchesIgnorePattern, partitionIncludeExcludePaths } from '../utils/tarUtils';
import { escapeCdata } from './mixerTarScan';

export interface ChangedFileDiff {
  path: string;
  status: string;
  previousPath?: string;
  patch?: string;
}

export const MAX_DIFF_CHARS = PLATFORM_MIX_LIMITS.gemini.maxDiffChars;
export const MAX_DIFF_FILE_CHARS = PLATFORM_MIX_LIMITS.gemini.maxDiffFileChars;

export const DIFF_REVIEW_INSTRUCTION =
  'CHANGED-FILE DIFF: When a changed_files_diff section is present, it shows the exact commit changes; use it to focus the review. It never replaces the authoritative file contents below.';

const DIFF_PATCH_TRUNCATION_MARKER = '\n... [diff truncated]';
const MIN_EFFECTIVE_DIFF_CHARS = 400;
const MIN_REMAINING_FOR_DIFF = 1_000;

export interface RawChangedFileInput {
  filename?: unknown;
  previous_filename?: unknown;
  status?: unknown;
  patch?: unknown;
}

export interface DiffFormatOptions {
  baseOid: string;
  headOid: string;
  commitCount: number;
  capped: boolean;
  includesRootCommit?: boolean;
  maxChars: number;
  maxFileChars: number;
  includePaths?: string[];
  includeFiles?: ReadonlySet<string>;
  ignorePatterns?: string[];
  isDefaultIgnored?: (normalizedPath: string) => boolean;
}

/**
 * Escapes characters for XML attribute and text compatibility.
 */
export function escapeXml(str: string): string {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

/**
 * Inserts non-empty instruction lines immediately before the closing `</instructions>` tag.
 */
export function appendMixInstructions(baseInstructionsXml: string, extraLines?: readonly string[]): string {
  if (!extraLines || extraLines.length === 0) {
    return baseInstructionsXml;
  }
  const filtered = extraLines.map((line) => line.trim()).filter((line) => line.length > 0);
  if (filtered.length === 0) {
    return baseInstructionsXml;
  }
  const extraBlock = filtered.join('\n');
  const closingTag = '</instructions>';
  const closingIdx = baseInstructionsXml.lastIndexOf(closingTag);
  if (closingIdx === -1) {
    return baseInstructionsXml ? `${baseInstructionsXml}\n${extraBlock}` : extraBlock;
  }
  const before = baseInstructionsXml.slice(0, closingIdx);
  const after = baseInstructionsXml.slice(closingIdx);
  const separator = before.length === 0 || before.endsWith('\n') ? '' : '\n';
  return `${before}${separator}${extraBlock}\n${after}`;
}

/**
 * Computes the effective Part-1 diff budget from platform limits and remaining pack budget.
 */
export function computeEffectiveDiffBudget(params: {
  platformMaxDiffChars: number;
  platformMaxFileChars: number;
  platformMaxDiffHeadroomChars?: number;
  platformMaxDiffFileHeadroomChars?: number;
  maxPackBudget: number;
  baseOverheadEstimate: number;
  filesTotalChars?: number;
}): { maxChars: number; maxFileChars: number } {
  const remaining = params.maxPackBudget - params.baseOverheadEstimate;
  if (remaining < MIN_REMAINING_FOR_DIFF) {
    return { maxChars: 0, maxFileChars: 0 };
  }
  const baseMaxChars = Math.min(params.platformMaxDiffChars, Math.floor(remaining * 0.4));
  let maxChars = baseMaxChars;
  if (typeof params.filesTotalChars === 'number' && params.filesTotalChars >= 0) {
    const remainingAfterFiles = remaining - params.filesTotalChars;
    if (remainingAfterFiles > params.platformMaxDiffChars) {
      const headroomCap = Math.max(
        params.platformMaxDiffChars,
        params.platformMaxDiffHeadroomChars ?? params.platformMaxDiffChars * 2
      );
      const expandedMaxChars = Math.min(
        Math.floor(remainingAfterFiles * 0.6),
        headroomCap,
        Math.floor(remaining * 0.4)
      );
      maxChars = Math.max(baseMaxChars, expandedMaxChars);
    }
  }
  if (maxChars < MIN_EFFECTIVE_DIFF_CHARS) {
    return { maxChars: 0, maxFileChars: 0 };
  }
  const maxFileCap =
    maxChars > params.platformMaxDiffChars
      ? (params.platformMaxDiffFileHeadroomChars ?? params.platformMaxFileChars)
      : params.platformMaxFileChars;
  const maxFileChars = Math.min(maxFileCap, Math.max(500, Math.floor(maxChars * 0.5)));
  return { maxChars, maxFileChars };
}

function cleanRepoPath(rawPath: unknown): string {
  if (typeof rawPath !== 'string') {
    return '';
  }
  const normalized = normalizeRepoPath(rawPath);
  if (!normalized) {
    return '';
  }
  return normalized
    .split('/')
    .filter((segment) => segment !== '' && segment !== '.' && segment !== '..')
    .join('/');
}

/**
 * Normalizes and deduplicates changed file entries from GitHub compare/commit payloads,
 * preserving status, rename previousPath, and the first non-empty patch per path.
 */
export function collectChangedFilesFromFiles(
  files: ReadonlyArray<RawChangedFileInput | null | undefined> | null | undefined
): ChangedFileDiff[] {
  const byPath = new Map<string, ChangedFileDiff>();
  if (!Array.isArray(files)) {
    return [];
  }

  for (const file of files) {
    if (!file) {
      continue;
    }
    const path = cleanRepoPath(file.filename);
    if (!path) {
      continue;
    }
    const previousPath = cleanRepoPath(file.previous_filename);
    const rawStatus = typeof file.status === 'string' ? file.status.trim() : '';
    const status = rawStatus || 'modified';
    const rawPatch = typeof file.patch === 'string' && file.patch.length > 0 ? file.patch : undefined;

    const existing = byPath.get(path);
    if (!existing) {
      byPath.set(path, {
        path,
        status,
        ...(previousPath ? { previousPath } : {}),
        ...(rawPatch ? { patch: rawPatch } : {}),
      });
    } else {
      if (!existing.previousPath && previousPath) {
        existing.previousPath = previousPath;
      }
      if (!existing.patch && rawPatch) {
        existing.patch = rawPatch;
      }
    }
  }

  return Array.from(byPath.values());
}

/**
 * Caps a single file diff patch at a line boundary within `maxChars`.
 */
export function capDiffPatch(
  patch: string,
  maxChars: number = MAX_DIFF_FILE_CHARS
): { text: string; truncated: boolean } {
  if (patch.length <= maxChars) {
    return { text: patch, truncated: false };
  }
  const limit = Math.max(0, Math.floor(maxChars));
  if (limit === 0) {
    return { text: '', truncated: patch.length > 0 };
  }
  const sliceBudget = limit - DIFF_PATCH_TRUNCATION_MARKER.length;
  if (sliceBudget <= 0) {
    return { text: DIFF_PATCH_TRUNCATION_MARKER.trimStart().slice(0, limit), truncated: true };
  }
  const head = patch.slice(0, sliceBudget);
  const lastNewline = head.lastIndexOf('\n');
  const kept = lastNewline > 0 ? head.slice(0, lastNewline) : head;
  return {
    text: `${kept}${DIFF_PATCH_TRUNCATION_MARKER}`,
    truncated: true,
  };
}

function isGeneratedBundlePath(normalizedPath: string): boolean {
  const slashIdx = normalizedPath.lastIndexOf('/');
  const filename = slashIdx === -1 ? normalizedPath : normalizedPath.slice(slashIdx + 1);
  return filename === 'gemini-bridge.user.js';
}

function formatDiffFileLine(
  entry: ChangedFileDiff,
  maxFileChars: number
): { line: string; patchTruncated: boolean } {
  const status = entry.status || 'modified';
  const prevAttr = entry.previousPath ? ` previousPath="${escapeXml(entry.previousPath)}"` : '';
  const baseAttrs = `path="${escapeXml(entry.path)}" status="${escapeXml(status)}"${prevAttr}`;
  if (!entry.patch) {
    return {
      line: `  <file ${baseAttrs} diff="unavailable" />`,
      patchTruncated: false,
    };
  }
  const capped = capDiffPatch(entry.patch, maxFileChars);
  return {
    line: `  <file ${baseAttrs}><![CDATA[${escapeCdata(capped.text)}]]></file>`,
    patchTruncated: capped.truncated,
  };
}

function buildDiffOmittedLine(omittedPaths: readonly string[], maxLineChars: number): string {
  if (omittedPaths.length === 0 || maxLineChars <= 0) {
    return '';
  }
  const maxPreview = Math.min(10, omittedPaths.length);
  for (let previewCount = maxPreview; previewCount >= 1; previewCount--) {
    const shown = omittedPaths.slice(0, previewCount);
    const remaining = omittedPaths.length - previewCount;
    const pathsAttr = remaining > 0 ? `${shown.join(', ')}, +${remaining} more` : shown.join(', ');
    const line = `  <diff_omitted count="${omittedPaths.length}" paths="${escapeXml(pathsAttr)}" reason="diff_char_budget" />`;
    if (line.length <= maxLineChars) {
      return line;
    }
  }
  const fallback = `  <diff_omitted count="${omittedPaths.length}" paths="+${omittedPaths.length} more" reason="diff_char_budget" />`;
  return fallback.length <= maxLineChars ? fallback : '';
}

function buildDiffOpenTag(options: DiffFormatOptions, truncated: boolean): string {
  const rootAttr = options.includesRootCommit ? ' includesRootCommit="true"' : '';
  return (
    `<changed_files_diff base="${escapeXml(options.baseOid)}" head="${escapeXml(options.headOid)}" ` +
    `commitCount="${Math.max(0, Math.floor(options.commitCount))}" truncated="${truncated ? 'true' : 'false'}" ` +
    `capped="${options.capped ? 'true' : 'false'}"${rootAttr}>`
  );
}

const DIFF_DOC_EXT_RE = /\.(?:md|mdx|txt|info)$/i;
const DIFF_TEST_FILE_RE = /(?:^|\/)(?:test-[^/]+|worker-smoke\.mjs|run-regressions\.mjs|worker-baseline\.json)$|\.(?:test|spec)\.[^/]+$/i;
const DIFF_TEST_DIR_RE = /(?:^|\/)(?:__tests__|tests?|patches_and_tests)\//i;

/**
 * Ranks changed file diffs so source/config changes survive tight diff budgets
 * ahead of tests (tier 1) and documentation/agent rules/plans (tier 2).
 */
export function diffPriorityTier(filePath: string): number {
  const normalized = filePath.replace(/^\.?\/+/, '');
  if (
    normalized.startsWith('.agents/') ||
    normalized.startsWith('plans/') ||
    normalized.startsWith('docs/') ||
    DIFF_DOC_EXT_RE.test(normalized)
  ) {
    return 2;
  }
  if (DIFF_TEST_DIR_RE.test(normalized) || DIFF_TEST_FILE_RE.test(normalized)) {
    return 1;
  }
  return 0;
}

/**
 * Serializes scope-filtered, budget-bounded commit diffs into a `<changed_files_diff>` XML block.
 */
export function formatChangedFilesDiffXml(
  files: ReadonlyArray<ChangedFileDiff>,
  options: DiffFormatOptions
): { xml: string; fileCount: number; truncated: boolean } {
  const { positiveIncludes, negativeExcludes } = partitionIncludeExcludePaths(options.includePaths);
  const scoped: ChangedFileDiff[] = [];

  for (const rawEntry of files) {
    const path = cleanRepoPath(rawEntry.path);
    if (!path || isGeneratedBundlePath(path)) {
      continue;
    }
    const explicitlyIncluded = hasRepoPathIgnoreCase(options.includeFiles, path);
    if (!explicitlyIncluded) {
      if (options.isDefaultIgnored?.(path)) {
        continue;
      }
      if (negativeExcludes.length > 0 && matchesIgnorePattern(path, negativeExcludes)) {
        continue;
      }
      if (positiveIncludes.length > 0 && !positiveIncludes.some((prefix) => path.startsWith(prefix))) {
        continue;
      }
      if (options.ignorePatterns && options.ignorePatterns.length > 0 && matchesIgnorePattern(path, options.ignorePatterns)) {
        continue;
      }
    }
    const previousPath = rawEntry.previousPath ? cleanRepoPath(rawEntry.previousPath) : '';
    scoped.push({
      path,
      status: rawEntry.status || 'modified',
      ...(previousPath ? { previousPath } : {}),
      ...(rawEntry.patch ? { patch: rawEntry.patch } : {}),
    });
  }

  if (scoped.length === 0) {
    return { xml: '', fileCount: 0, truncated: false };
  }

  if (options.maxChars < MIN_EFFECTIVE_DIFF_CHARS) {
    return { xml: '', fileCount: 0, truncated: true };
  }

  scoped.sort(
    (a, b) =>
      diffPriorityTier(a.path) - diffPriorityTier(b.path) ||
      (a.path < b.path ? -1 : a.path > b.path ? 1 : 0)
  );

  const formatted = scoped.map((entry) => ({
    path: entry.path,
    ...formatDiffFileLine(entry, options.maxFileChars),
  }));

  const anyPatchTruncated = formatted.some((item) => item.patchTruncated);
  const closeTag = '</changed_files_diff>';

  const fullOpenTag = buildDiffOpenTag(options, anyPatchTruncated);
  const fullXml = [fullOpenTag, ...formatted.map((item) => item.line), closeTag].join('\n');
  if (fullXml.length <= options.maxChars) {
    return { xml: fullXml, fileCount: formatted.length, truncated: anyPatchTruncated };
  }

  const truncatedOpenTag = buildDiffOpenTag(options, true);
  const wrapperOverhead = truncatedOpenTag.length + closeTag.length + 2; // two newlines around inner lines
  const minOmittedReserve = `  <diff_omitted count="${formatted.length}" paths="+${formatted.length} more" reason="diff_char_budget" />`.length;
  const maxBodyWithOmitted = options.maxChars - wrapperOverhead - minOmittedReserve - 1;

  const includedIndices: number[] = [];
  let bodyLen = 0;
  for (let i = 0; i < formatted.length; i++) {
    const lineLen = formatted[i].line.length;
    const nextBodyLen = bodyLen + (includedIndices.length > 0 ? 1 : 0) + lineLen;
    if (nextBodyLen <= maxBodyWithOmitted) {
      includedIndices.push(i);
      bodyLen = nextBodyLen;
    }
  }

  while (true) {
    const includedSet = new Set(includedIndices);
    const includedLines = includedIndices.map((idx) => formatted[idx].line);
    const omittedPaths = formatted.filter((_, idx) => !includedSet.has(idx)).map((item) => item.path);

    const innerBodyLen = includedLines.length > 0 ? includedLines.join('\n').length : 0;
    const omittedBudget =
      options.maxChars - wrapperOverhead - innerBodyLen - (includedLines.length > 0 ? 1 : 0);
    const omittedLine = buildDiffOmittedLine(omittedPaths, omittedBudget);

    if (omittedLine) {
      const innerParts = includedLines.length > 0 ? [...includedLines, omittedLine] : [omittedLine];
      const xml = [truncatedOpenTag, ...innerParts, closeTag].join('\n');
      if (xml.length <= options.maxChars) {
        return { xml, fileCount: includedLines.length, truncated: true };
      }
    }

    if (includedIndices.length === 0) {
      return { xml: '', fileCount: 0, truncated: true };
    }
    includedIndices.pop();
  }
}

export interface ScopedDiffForMixParams {
  changedFiles: ReadonlyArray<ChangedFileDiff>;
  request: {
    clientPlatform?: ClientPlatform;
    maxChunkChars?: number;
    maxChunkBytes?: number;
    maxChunkTokens?: number;
    includePaths?: string[];
  };
  fileTreeEntries: string[];
  recentCommitsLength: number;
  defaultInstructionsLength: number;
  maxRecentCommitsChars: number;
  capFileTree: (entries: string[], maxChars: number) => string;
  baseOid: string;
  headOid: string;
  commitCount: number;
  capped: boolean;
  includesRootCommit?: boolean;
  includeFiles?: ReadonlySet<string>;
  ignorePatterns?: string[];
  isDefaultIgnored?: (normalizedPath: string) => boolean;
  filesTotalChars?: number;
}

/**
 * Computes the platform-adaptive Part-1 diff budget for a mix request and
 * serializes the scoped `<changed_files_diff>` XML block.
 */
export function buildScopedDiffXmlForMix(params: ScopedDiffForMixParams): {
  xml: string;
  fileCount: number;
  truncated: boolean;
} {
  const { request } = params;
  const limits = getPlatformMixLimits(request.clientPlatform);
  const requestedMaxChars = request.maxChunkChars ?? limits.defaultChars;
  const requestedMaxBytes = request.maxChunkBytes ?? limits.hardLimit;
  const requestedMaxTokens = request.maxChunkTokens ?? Math.ceil(limits.hardLimit / 4);
  const canEscalateBudget =
    (request.maxChunkChars === undefined || request.maxChunkChars === limits.defaultChars) &&
    request.maxChunkBytes === undefined &&
    request.maxChunkTokens === undefined;
  const effectiveMaxChars = Math.min(
    requestedMaxChars,
    requestedMaxBytes,
    requestedMaxTokens * 4,
    limits.hardLimit
  );
  const maxPackBudget = canEscalateBudget ? limits.hardLimit : effectiveMaxChars;
  const maxTreeChars = Math.min(Math.floor(effectiveMaxChars * 0.45), limits.maxTreeChars);
  const cappedTreeLen = params.capFileTree(params.fileTreeEntries, maxTreeChars).length;
  const baseOverheadEstimate =
    params.defaultInstructionsLength +
    DIFF_REVIEW_INSTRUCTION.length +
    Math.min(params.maxRecentCommitsChars, params.recentCommitsLength) +
    cappedTreeLen +
    600;
  const diffBudget = computeEffectiveDiffBudget({
    platformMaxDiffChars: limits.maxDiffChars,
    platformMaxFileChars: limits.maxDiffFileChars,
    platformMaxDiffHeadroomChars: limits.maxDiffHeadroomChars,
    platformMaxDiffFileHeadroomChars: limits.maxDiffFileHeadroomChars,
    maxPackBudget,
    baseOverheadEstimate,
    filesTotalChars: params.filesTotalChars,
  });
  return formatChangedFilesDiffXml(params.changedFiles, {
    baseOid: params.baseOid,
    headOid: params.headOid,
    commitCount: params.commitCount,
    capped: params.capped,
    includesRootCommit: params.includesRootCommit,
    maxChars: diffBudget.maxChars,
    maxFileChars: diffBudget.maxFileChars,
    includePaths: request.includePaths,
    includeFiles: params.includeFiles,
    ignorePatterns: params.ignorePatterns,
    isDefaultIgnored: params.isDefaultIgnored,
  });
}

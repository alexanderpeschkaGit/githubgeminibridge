import { PLATFORM_MIX_LIMITS } from '../../../../shared/platformLimits';
import { hasRepoPathIgnoreCase, normalizeRepoPath } from '../../../../shared/repoPaths';
import { matchesIgnorePattern, partitionIncludeExcludePaths } from '../utils/tarUtils';
import { compileBridgePathPatterns, matchesCompiledBridgePathPatterns } from '../utils/repoConfig';
import { escapeCdata } from './mixerTarScan';

export interface ChangedFileDiff {
  path: string;
  status: string;
  previousPath?: string;
  patch?: string;
}

export const MAX_DIFF_CHARS = PLATFORM_MIX_LIMITS.gemini.maxDiffChars;
export const MAX_DIFF_FILE_CHARS = PLATFORM_MIX_LIMITS.gemini.maxDiffFileChars;

const DIFF_PATCH_TRUNCATION_MARKER = '\n... [diff truncated]';
const MIN_EFFECTIVE_DIFF_CHARS = 400;
const MIN_REMAINING_FOR_DIFF = 1_000;

const DIFF_DOC_EXT_RE = /\.(?:md|mdx|txt|info)$/i;
const DIFF_TEST_FILE_RE =
  /(?:^|\/)(?:test-[^/]+|worker-smoke\.mjs|run-regressions\.mjs|worker-baseline\.json)$|\.(?:test|spec)\.[^/]+$/i;
const DIFF_TEST_DIR_RE = /(?:^|\/)(?:__tests__|tests?|patches_and_tests)\//i;

export interface DiffFormatOptions {
  baseOid: string;
  headOid: string;
  commitCount: number;
  capped: boolean;
  includesRootCommit?: boolean;
  maxChars: number;
  maxFileChars: number;
  includePaths?: string[];
  onlyIncludePaths?: boolean;
  includeFiles?: ReadonlySet<string>;
  ignorePatterns?: string[];
  bridgeIgnoreGlobs?: string[];
  isDefaultIgnored?: (normalizedPath: string) => boolean;
}

/**
 * Escapes characters for XML attribute and text compatibility.
 */
export function escapeXmlValue(str: string): string {
  if (!str) return '';
  return str
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function cleanDiffRepoPath(rawPath: unknown): string {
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
        params.platformMaxDiffHeadroomChars ?? params.platformMaxDiffChars * 2,
      );
      const expandedMaxChars = Math.min(
        Math.floor(remainingAfterFiles * 0.6),
        headroomCap,
        Math.floor(remaining * 0.4),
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

/**
 * Caps a single file diff patch at a line boundary within `maxChars`.
 */
export function capDiffPatch(
  patch: string,
  maxChars: number = MAX_DIFF_FILE_CHARS,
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
    return {
      text: DIFF_PATCH_TRUNCATION_MARKER.trimStart().slice(0, limit),
      truncated: true,
    };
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

function formatDiffFileLine(entry: ChangedFileDiff, maxFileChars: number): { line: string; patchTruncated: boolean } {
  const status = entry.status || 'modified';
  const prevAttr = entry.previousPath ? ` previousPath="${escapeXmlValue(entry.previousPath)}"` : '';
  const baseAttrs = `path="${escapeXmlValue(entry.path)}" status="${escapeXmlValue(status)}"${prevAttr}`;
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
    const line = `  <diff_omitted count="${omittedPaths.length}" paths="${escapeXmlValue(pathsAttr)}" reason="diff_char_budget" />`;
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
    `<changed_files_diff base="${escapeXmlValue(options.baseOid)}" head="${escapeXmlValue(options.headOid)}" ` +
    `commitCount="${Math.max(0, Math.floor(options.commitCount))}" truncated="${truncated ? 'true' : 'false'}" ` +
    `capped="${options.capped ? 'true' : 'false'}"${rootAttr}>`
  );
}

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
 * Filters changed file entries against include/exclude/ignore scope and sorts by priority tier.
 */
export function filterAndSortDiffEntries(
  files: ReadonlyArray<ChangedFileDiff>,
  options: DiffFormatOptions,
): ChangedFileDiff[] {
  const { positiveIncludes, negativeExcludes } = partitionIncludeExcludePaths(options.includePaths);
  const compiledBridgeGlobs =
    options.bridgeIgnoreGlobs && options.bridgeIgnoreGlobs.length > 0
      ? compileBridgePathPatterns(options.bridgeIgnoreGlobs)
      : [];
  const scoped: ChangedFileDiff[] = [];

  for (const rawEntry of files) {
    const path = cleanDiffRepoPath(rawEntry.path);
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
      if (
        options.onlyIncludePaths !== false &&
        positiveIncludes.length > 0 &&
        !positiveIncludes.some((prefix) => path.startsWith(prefix))
      ) {
        continue;
      }
      if (
        options.ignorePatterns &&
        options.ignorePatterns.length > 0 &&
        matchesIgnorePattern(path, options.ignorePatterns)
      ) {
        continue;
      }
      if (compiledBridgeGlobs.length > 0 && matchesCompiledBridgePathPatterns(path, compiledBridgeGlobs)) {
        continue;
      }
    }
    const previousPath = rawEntry.previousPath ? cleanDiffRepoPath(rawEntry.previousPath) : '';
    scoped.push({
      path,
      status: rawEntry.status || 'modified',
      ...(previousPath ? { previousPath } : {}),
      ...(rawEntry.patch ? { patch: rawEntry.patch } : {}),
    });
  }

  scoped.sort(
    (a, b) => diffPriorityTier(a.path) - diffPriorityTier(b.path) || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
  );

  return scoped;
}

/**
 * Packs prioritized diff entries into `<changed_files_diff>` within `options.maxChars`.
 */
export function packDiffEntriesXml(
  scoped: ReadonlyArray<ChangedFileDiff>,
  options: DiffFormatOptions,
): { xml: string; fileCount: number; truncated: boolean } {
  if (scoped.length === 0) {
    return { xml: '', fileCount: 0, truncated: false };
  }
  if (options.maxChars < MIN_EFFECTIVE_DIFF_CHARS) {
    return { xml: '', fileCount: 0, truncated: true };
  }

  const formatted = scoped.map((entry) => ({
    path: entry.path,
    ...formatDiffFileLine(entry, options.maxFileChars),
  }));

  const anyPatchTruncated = formatted.some((item) => item.patchTruncated);
  const closeTag = '</changed_files_diff>';

  const fullOpenTag = buildDiffOpenTag(options, anyPatchTruncated);
  const fullXml = [fullOpenTag, ...formatted.map((item) => item.line), closeTag].join('\n');
  if (fullXml.length <= options.maxChars) {
    return {
      xml: fullXml,
      fileCount: formatted.length,
      truncated: anyPatchTruncated,
    };
  }

  const truncatedOpenTag = buildDiffOpenTag(options, true);
  const wrapperOverhead = truncatedOpenTag.length + closeTag.length + 2; // two newlines around inner lines
  const minOmittedReserve =
    `  <diff_omitted count="${formatted.length}" paths="+${formatted.length} more" reason="diff_char_budget" />`.length;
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
    const omittedBudget = options.maxChars - wrapperOverhead - innerBodyLen - (includedLines.length > 0 ? 1 : 0);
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

import {
  getPlatformMixLimits,
  type ClientPlatform,
} from "../../../../shared/platformLimits";
import {
  capDiffPatch,
  cleanDiffRepoPath,
  computeEffectiveDiffBudget,
  diffPriorityTier,
  escapeXmlValue,
  filterAndSortDiffEntries,
  MAX_DIFF_CHARS,
  MAX_DIFF_FILE_CHARS,
  packDiffEntriesXml,
  type ChangedFileDiff,
  type DiffFormatOptions,
} from "./mixDiffFormat";

export {
  capDiffPatch,
  computeEffectiveDiffBudget,
  diffPriorityTier,
  MAX_DIFF_CHARS,
  MAX_DIFF_FILE_CHARS,
  type ChangedFileDiff,
  type DiffFormatOptions,
};

export const DIFF_REVIEW_INSTRUCTION =
  "CHANGED-FILE DIFF: When a changed_files_diff section is present, it shows the exact commit changes; use it to focus the review. It never replaces the authoritative file contents below.";

export interface RawChangedFileInput {
  filename?: unknown;
  previous_filename?: unknown;
  status?: unknown;
  patch?: unknown;
}

/**
 * Escapes characters for XML attribute and text compatibility.
 */
export function escapeXml(str: string): string {
  return escapeXmlValue(str);
}

/**
 * Inserts non-empty instruction lines immediately before the closing `</instructions>` tag.
 */
export function appendMixInstructions(
  baseInstructionsXml: string,
  extraLines?: readonly string[],
): string {
  if (!extraLines || extraLines.length === 0) {
    return baseInstructionsXml;
  }
  const filtered = extraLines
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  if (filtered.length === 0) {
    return baseInstructionsXml;
  }
  const extraBlock = filtered.join("\n");
  const closingTag = "</instructions>";
  const closingIdx = baseInstructionsXml.lastIndexOf(closingTag);
  if (closingIdx === -1) {
    return baseInstructionsXml
      ? `${baseInstructionsXml}\n${extraBlock}`
      : extraBlock;
  }
  const before = baseInstructionsXml.slice(0, closingIdx);
  const after = baseInstructionsXml.slice(closingIdx);
  const separator = before.length === 0 || before.endsWith("\n") ? "" : "\n";
  return `${before}${separator}${extraBlock}\n${after}`;
}

/**
 * Normalizes and deduplicates changed file entries from GitHub compare/commit payloads,
 * preserving status, rename previousPath, and the first non-empty patch per path.
 */
export function collectChangedFilesFromFiles(
  files:
    | ReadonlyArray<RawChangedFileInput | null | undefined>
    | null
    | undefined,
): ChangedFileDiff[] {
  const byPath = new Map<string, ChangedFileDiff>();
  if (!Array.isArray(files)) {
    return [];
  }

  for (const file of files) {
    if (!file) {
      continue;
    }
    const path = cleanDiffRepoPath(file.filename);
    if (!path) {
      continue;
    }
    const previousPath = cleanDiffRepoPath(file.previous_filename);
    const rawStatus = typeof file.status === "string" ? file.status.trim() : "";
    const status = rawStatus || "modified";
    const rawPatch =
      typeof file.patch === "string" && file.patch.length > 0
        ? file.patch
        : undefined;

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
 * Serializes scope-filtered, budget-bounded commit diffs into a `<changed_files_diff>` XML block.
 */
export function formatChangedFilesDiffXml(
  files: ReadonlyArray<ChangedFileDiff>,
  options: DiffFormatOptions,
): { xml: string; fileCount: number; truncated: boolean } {
  const scoped = filterAndSortDiffEntries(files, options);
  return packDiffEntriesXml(scoped, options);
}

export interface ScopedDiffForMixParams {
  changedFiles: ReadonlyArray<ChangedFileDiff>;
  request: {
    clientPlatform?: ClientPlatform;
    maxChunkChars?: number;
    maxChunkBytes?: number;
    maxChunkTokens?: number;
    includePaths?: string[];
    onlyIncludePaths?: boolean;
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
  const requestedMaxTokens =
    request.maxChunkTokens ?? Math.ceil(limits.hardLimit / 4);
  const canEscalateBudget =
    (request.maxChunkChars === undefined ||
      request.maxChunkChars === limits.defaultChars) &&
    request.maxChunkBytes === undefined &&
    request.maxChunkTokens === undefined;
  const effectiveMaxChars = Math.min(
    requestedMaxChars,
    requestedMaxBytes,
    requestedMaxTokens * 4,
    limits.hardLimit,
  );
  const maxPackBudget = canEscalateBudget
    ? limits.hardLimit
    : effectiveMaxChars;
  const maxTreeChars = Math.min(
    Math.floor(effectiveMaxChars * 0.45),
    limits.maxTreeChars,
  );
  const cappedTreeLen = params.capFileTree(
    params.fileTreeEntries,
    maxTreeChars,
  ).length;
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
    onlyIncludePaths: request.onlyIncludePaths,
    includeFiles: params.includeFiles,
    ignorePatterns: params.ignorePatterns,
    isDefaultIgnored: params.isDefaultIgnored,
  });
}

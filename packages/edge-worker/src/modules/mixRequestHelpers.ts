import type { MixResponse, SkippedFile } from "../types";
import {
  hasRepoPathIgnoreCase,
  normalizeIncludeFileList,
  normalizeRepoPath,
} from "../../../../shared/repoPaths";
import type { ChunkMixResult } from "./mixChunker";

const FULL_SHA_RE = /^[0-9a-fA-F]{40}$/;

export function isFullHexOid(value?: string | null): value is string {
  return typeof value === "string" && FULL_SHA_RE.test(value);
}

/**
 * Strips any `refs/heads/` prefix from a branch input and falls back to `'main'`.
 */
export function normalizeMixBranch(branch?: string): string {
  return (branch || "").trim().replace(/^refs\/heads\//, "") || "main";
}

/**
 * Normalizes explicit `includeFiles` entries and builds a case-insensitive lookup set.
 */
export function buildIncludeFileScope(includeFiles?: string[]): {
  requestedIncludeFiles: string[];
  includeFileSet: ReadonlySet<string> | undefined;
} {
  const requestedIncludeFiles = normalizeIncludeFileList(includeFiles);
  const includeFileSet =
    requestedIncludeFiles.length > 0
      ? new Set(requestedIncludeFiles.map((p) => p.toLowerCase()))
      : undefined;
  return { requestedIncludeFiles, includeFileSet };
}

/**
 * Pins the tarball ref to the exact 40-char commit SHA in only-last-commits mode when available.
 */
export function resolveTarballRef(
  onlyLastCommits: boolean,
  diffNewestOid: string,
  resolvedBranch: string,
): string {
  return onlyLastCommits && isFullHexOid(diffNewestOid)
    ? diffNewestOid
    : resolvedBranch;
}

/**
 * Returns true if a file counts as an includable source/data file (excluding `.repomixignore*`
 * unless explicitly requested via `includeFiles`).
 */
export function isIncludableMixFile(
  filePath: string,
  includeFileSet?: ReadonlySet<string>,
): boolean {
  const canonical = normalizeRepoPath(filePath);
  return (
    (canonical !== ".repomixignore" && canonical !== ".repomixignore.cf") ||
    hasRepoPathIgnoreCase(includeFileSet, canonical)
  );
}

/**
 * Computes requested `includeFiles` that were neither included in `files` nor recorded in `skippedFiles`.
 */
export function computeMissingIncludeFiles(
  requestedIncludeFiles: readonly string[],
  files: ReadonlyArray<{ path: string }>,
  skippedFiles?: ReadonlyArray<{ path: string }>,
): string[] {
  if (requestedIncludeFiles.length === 0) {
    return [];
  }
  const includedPaths = new Set(
    files.map((f) => normalizeRepoPath(f.path).toLowerCase()),
  );
  const skippedPaths = new Set(
    (skippedFiles || []).map((s) => normalizeRepoPath(s.path).toLowerCase()),
  );
  return requestedIncludeFiles.filter((p) => {
    const lower = p.toLowerCase();
    return !includedPaths.has(lower) && !skippedPaths.has(lower);
  });
}

export function countSurvivingChangedFiles(
  files: ReadonlyArray<{ path: string }>,
  changedSet: ReadonlySet<string>,
  includeFileSet?: ReadonlySet<string>,
  additiveIncludePrefixes?: readonly string[],
): number {
  return files.filter((file) => {
    if (!isIncludableMixFile(file.path, includeFileSet)) return false;
    const canonical = normalizeRepoPath(file.path);
    return (
      changedSet.has(canonical) ||
      hasRepoPathIgnoreCase(includeFileSet, canonical) ||
      Boolean(
        additiveIncludePrefixes &&
          additiveIncludePrefixes.length > 0 &&
          additiveIncludePrefixes.some((prefix) =>
            canonical.startsWith(prefix),
          ),
      )
    );
  }).length;
}

export function countSurvivingRelatedFiles(
  includableFiles: ReadonlyArray<{ path: string }>,
  relatedSet?: ReadonlySet<string>,
  changedSet?: ReadonlySet<string>,
): number {
  if (!relatedSet || !changedSet) {
    return 0;
  }
  return includableFiles.filter((file) => {
    const canonical = normalizeRepoPath(file.path);
    return relatedSet.has(canonical) && !changedSet.has(canonical);
  }).length;
}

export function estimateFilesTotalChars(
  files: ReadonlyArray<{ path: string; content: string }>,
): number {
  return files.reduce(
    (sum, f) => sum + f.content.length + f.path.length + 32,
    0,
  );
}

export interface MixErrorResponseExtras {
  headOid?: string;
  missingIncludePaths?: string[];
  missingIncludeFiles?: string[];
  skippedFiles?: SkippedFile[];
}

export function buildMixErrorResponse(
  errorMessage: string,
  extras?: MixErrorResponseExtras,
): MixResponse {
  return {
    status: "ERROR",
    headOid: extras?.headOid ?? "",
    xmlContent: "",
    stats: { fileCount: 0, estimatedTokens: 0 },
    errorMessage,
    ...(extras?.missingIncludePaths && extras.missingIncludePaths.length > 0
      ? { missingIncludePaths: extras.missingIncludePaths }
      : {}),
    ...(extras?.missingIncludeFiles && extras.missingIncludeFiles.length > 0
      ? { missingIncludeFiles: extras.missingIncludeFiles }
      : {}),
    ...(extras?.skippedFiles && extras.skippedFiles.length > 0
      ? { skippedFiles: extras.skippedFiles }
      : {}),
  };
}

export function buildZeroFilesErrorResponse(params: {
  owner: string;
  repo: string;
  resolvedBranch: string;
  headOid: string;
  missingIncludePaths?: string[];
  missingIncludeFiles: string[];
  skippedFiles?: SkippedFile[];
}): MixResponse {
  const {
    owner,
    repo,
    resolvedBranch,
    headOid,
    missingIncludePaths,
    missingIncludeFiles,
    skippedFiles,
  } = params;
  const missingIncludesClause =
    missingIncludePaths && missingIncludePaths.length > 0
      ? ` Include path(s) not found in ${owner}/${repo}@${resolvedBranch}: ${missingIncludePaths.join(", ")}.`
      : "";
  const missingFilesClause =
    missingIncludeFiles.length > 0
      ? ` Additional file(s) not included: ${missingIncludeFiles.join(", ")}.`
      : "";
  return buildMixErrorResponse(
    `RepoMix produced 0 includable files for ${owner}/${repo}@${resolvedBranch}.${missingIncludesClause}${missingFilesClause} The repository may be empty, or all matching files are filtered out by built-in noise rules, .repomixignore, the 512 KB/file limit, or binary detection. Adjust Include Paths, .repomixignore, or choose another branch.`,
    {
      headOid,
      missingIncludePaths,
      missingIncludeFiles,
      skippedFiles,
    },
  );
}

export interface BuildMixBaseResponseParams {
  mixResult: ChunkMixResult;
  recentCommitsCount: number;
  volatileFilesCount: number;
  onlyLastCommits: boolean;
  changedSet?: ReadonlySet<string>;
  changedFilesCapped: boolean;
  includeRelatedFiles: boolean;
  relatedFileCount: number;
  includeDiffs: boolean;
  diffResult: { xml: string; fileCount: number; truncated: boolean };
  missingIncludePaths?: string[];
  missingIncludeFiles: string[];
  skippedFiles?: SkippedFile[];
}

/**
 * Assembles the shared MixResponse payload (XML, parts, truncation, stats, and diagnostics)
 * used by both OK and persistence-failure returns.
 */
export function buildMixBaseResponse(params: BuildMixBaseResponseParams) {
  const {
    mixResult,
    recentCommitsCount,
    volatileFilesCount,
    onlyLastCommits,
    changedSet,
    changedFilesCapped,
    includeRelatedFiles,
    relatedFileCount,
    includeDiffs,
    diffResult,
    missingIncludePaths,
    missingIncludeFiles,
    skippedFiles,
  } = params;

  const onlyModeStats =
    onlyLastCommits && changedSet
      ? {
          changedFileCount: changedSet.size,
          ...(changedFilesCapped ? { changedFilesCapped: true } : {}),
          ...(includeRelatedFiles ? { relatedFileCount } : {}),
          ...(includeDiffs
            ? {
                diffFileCount: mixResult.diffDropped ? 0 : diffResult.fileCount,
                diffChars: mixResult.diffDropped ? 0 : diffResult.xml.length,
                diffTruncated: mixResult.diffDropped
                  ? true
                  : diffResult.truncated,
              }
            : {}),
        }
      : {};

  const nonEmptySkippedFiles =
    skippedFiles && skippedFiles.length > 0 ? skippedFiles : undefined;

  return {
    xmlContent: mixResult.xmlContent,
    parts: mixResult.parts,
    ...(mixResult.continuationParts?.length
      ? { continuationParts: mixResult.continuationParts }
      : {}),
    isChunked: mixResult.isChunked,
    ...(mixResult.truncation ? { truncation: mixResult.truncation } : {}),
    stats: {
      ...mixResult.stats,
      ...(recentCommitsCount > 0
        ? { recentCommitsCount, volatileFilesCount }
        : {}),
      ...onlyModeStats,
    },
    ...(missingIncludePaths && missingIncludePaths.length > 0
      ? { missingIncludePaths }
      : {}),
    ...(missingIncludeFiles.length > 0 ? { missingIncludeFiles } : {}),
    ...(nonEmptySkippedFiles ? { skippedFiles: nonEmptySkippedFiles } : {}),
  };
}

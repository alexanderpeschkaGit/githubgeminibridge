import type { ClientPlatform } from './platformLimits';

// ==========================================
// 2. UNTERTOOL A: MIXER (/api/mix)
// ==========================================
export interface MixPart {
  partIndex: number; // 1-basierter Index (z.B. 1, 2, 3)
  totalParts: number; // Gesamtanzahl der Chunks
  fileName: string; // z.B. "repo-mix.part1.txt"
  xmlContent: string; // Vollständiges, valides XML für diesen Part
  stats: {
    fileCount: number;
    estimatedTokens: number;
    charCount: number;
  };
}

export type MixOmissionReason = 'file_over_hard_limit' | 'part_limit_exceeded' | 'context_budget_exceeded';

export interface MixSizeDriver {
  path: string;
  chars: number;
  fileCount: number;
  kind: 'folder' | 'file';
}

export interface MixTopSizeDrivers {
  folders: MixSizeDriver[];
  files: MixSizeDriver[];
}

export interface MixOmittedFile {
  path: string;
  reason: MixOmissionReason;
  chars?: number;
}

export type MixTruncationReason = MixOmissionReason | 'mixed';

export interface MixTruncation {
  reason: MixTruncationReason;
  requiredParts: number;
  availableParts: number;
  includedFiles: number;
  totalFiles: number;
  omittedFiles: MixOmittedFile[];
  omittedChars: number;
  continuationPartsCount?: number;
  continuationFilesCount?: number;
  unrecoverableFilesCount?: number;
  maxTotalChars?: number;
  contextBudgetChars?: number;
  topSizeDrivers?: MixTopSizeDrivers;
}

export interface MixRequest {
  repo: string; // Format: "owner/repository"
  branch: string; // z.B. "main"
  targetBranch?: string; // Optionaler Zielbranch für den Commit (Standard: wie branch)
  includePaths?: string[]; // Optionaler Subpfad-Filter (z.B. ["src/", "shared/"])
  onlyIncludePaths?: boolean; // Default true: exclusive folder filter (intersects onlyLastCommits); false: additive folders (unions with onlyLastCommits)
  includeFiles?: string[]; // Exact repo-relative paths force-included despite includePaths/onlyLastCommits/.repomixignore (hard guards still apply)
  onlyIncludeFiles?: boolean; // Default false: when true, restrict mix strictly to includeFiles (or union with positive includePaths if onlyIncludePaths is true)
  includeFilesRelated?: boolean; // Opt-in (default: false): when onlyIncludeFiles is true and includeFiles is non-empty, also include co-located tests, conventional tests & ancestor manifests related to includeFiles
  persistToGitHub?: boolean; // Speichert Mix optional nach /_context/repo-mix.xml
  clientPlatform?: ClientPlatform; // Ziel-Client ('gemini' Standard, 'aistudio' für AI Studio Limits)
  maxChunkChars?: number; // Maximale Zeichenanzahl pro Part (Standard: plattformabhängig — Gemini 85_000 / AI Studio 950_000)
  maxTotalChars?: number; // Optional cumulative character budget across all primary parts (AI Studio only; ignored on Gemini)
  maxChunkBytes?: number; // Maximale Byte-Größe pro Part (optionales Ceiling; Standard: plattformabhängiges hardLimit)
  maxChunkTokens?: number; // Maximale geschätzte Tokens pro Part (optionales Ceiling; Standard: hardLimit / 4)
  splitOutput?: boolean; // Ob Chunking aktiviert werden soll (Standard: true wenn Budget überschritten)
  includeRecentCommits?: boolean; // Opt-in (default: false): fetch & include recent commit metadata and volatile file summaries
  recentCommitsCount?: number; // Number of recent commits to analyze (default: 3, max: 5 normal mode, max: 50 onlyLastCommits mode)
  onlyLastCommits?: boolean; // Opt-in (default: false): include only files changed by the last N commits, without volatile files
  includeDiffs?: boolean; // Opt-in on worker API (HUD defaults on in only-mode): embed platform-capped commit diffs in Part 1
  includeRelatedFiles?: boolean; // Opt-in (default: false): expand only-mode allowlist with co-located tests & package manifests
  enableContinuation?: boolean; // Opt-in (default: false): pre-pack continuation parts (Gemini 11..50, AI Studio 51..150) for omitted files
  disableRepomixIgnore?: boolean; // Opt-in (default: false): skip loading .repomixignore rules
  disableRepomixIgnoreCf?: boolean; // Opt-in (default: false): skip loading .repomixignore.cf rules
}

// Tarball-level skips only; chunker omissions are reported via MixOmittedFile in MixTruncation.
export interface SkippedFile {
  path: string;
  reason: 'too_large' | 'stream_cap' | 'minified_or_generated';
  bytes?: number;
  chars?: number;
}

export interface MixResponse {
  status: 'OK' | 'ERROR';
  headOid: string; // Voller 40-stelliger Commit-SHA als Basis für Folgebefehle
  xmlContent: string; // Strukturierter XML-Kontext (Part 1 oder Gesamtmix für Abwärtskompatibilität)
  parts?: MixPart[]; // Aufgeteilte Parts für Multi-File Ingestion bei großen Repos
  continuationParts?: MixPart[]; // Vorgepackte Continuation-Parts (Gemini 11..50, AI Studio 51..150) für Folgeturns
  isChunked?: boolean; // Zeigt an, ob der Output in mehrere Parts gesplittet wurde
  truncation?: MixTruncation; // Set when whole files were omitted to satisfy platform limits
  stats: {
    fileCount: number;
    totalFileCount?: number;
    estimatedTokens: number;
    charCount?: number;
    maxTotalChars?: number;
    contextBudgetChars?: number;
    topSizeDrivers?: MixTopSizeDrivers;
    recentCommitsCount?: number;
    volatileFilesCount?: number;
    changedFileCount?: number;
    changedFilesCapped?: boolean;
    relatedFileCount?: number;
    diffFileCount?: number;
    diffChars?: number;
    diffTruncated?: boolean;
  };
  persistedCommitOid?: string; // Falls persistToGitHub === true ausgeführt wurde
  errorMessage?: string; // Fehlerbeschreibung bei status === "ERROR"
  skippedFiles?: SkippedFile[];
  missingIncludePaths?: string[];
  missingIncludeFiles?: string[]; // Requested explicit files neither collected nor reported in skippedFiles
}

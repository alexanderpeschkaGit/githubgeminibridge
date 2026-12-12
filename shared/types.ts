import type { ClientPlatform } from './platformLimits';

export type { ClientPlatform, PlatformMixLimits } from './platformLimits';
export { PLATFORM_MIX_LIMITS, getPlatformMixLimits } from './platformLimits';

// ==========================================
// 1. WORKER ENVIRONMENT & AUTH (V2 + V1 Compatible)
// ==========================================
export interface WorkerEnv {
  GITHUB_PAT: string; // Hinterlegt via `wrangler secret put GITHUB_PAT`
  GITHUB_TOKEN: string; // V1 Legacy Alias für GITHUB_PAT
  WORKER_SECRET: string; // Shared Bearer Secret zwischen Userscript und Worker
  BRIDGE_SECRET: string; // V1 Legacy Alias für WORKER_SECRET
}

export type Env = WorkerEnv;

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

export type MixOmissionReason = 'file_over_hard_limit' | 'part_limit_exceeded';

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
}

export interface MixRequest {
  repo: string; // Format: "owner/repository"
  branch: string; // z.B. "main"
  targetBranch?: string; // Optionaler Zielbranch für den Commit (Standard: wie branch)
  includePaths?: string[]; // Optionaler Subpfad-Filter (z.B. ["src/", "shared/"])
  onlyIncludePaths?: boolean; // Default true: exclusive folder filter (intersects onlyLastCommits); false: additive folders (unions with onlyLastCommits)
  includeFiles?: string[]; // Exact repo-relative paths force-included despite includePaths/onlyLastCommits/.repomixignore (hard guards still apply)
  onlyIncludeFiles?: boolean; // Default false: when true, restrict mix strictly to includeFiles (or union with positive includePaths if onlyIncludePaths is true)
  persistToGitHub?: boolean; // Speichert Mix optional nach /_context/repo-mix.xml
  clientPlatform?: ClientPlatform; // Ziel-Client ('gemini' Standard, 'aistudio' für AI Studio Limits)
  maxChunkChars?: number; // Maximale Zeichenanzahl pro Part (Standard: plattformabhängig — Gemini 85_000 / AI Studio 950_000)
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
  reason: 'too_large' | 'stream_cap';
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
  truncation?: MixTruncation; // Set when whole files were omitted to satisfy Gemini limits
  stats: {
    fileCount: number;
    totalFileCount?: number;
    estimatedTokens: number;
    charCount?: number;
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

// ==========================================
// 3. UNTERTOOL B & C: PATCHER & LINTER (/api/patch)
// ==========================================
export interface PatchBlock {
  search: string;
  replace: string;
}

export interface FilePatchOperation {
  path: string;
  action: 'modify' | 'create' | 'delete';
  blocks?: PatchBlock[]; // Pflicht bei action === "modify"
  fullContent?: string; // Pflicht bei action === "create" (optional bei "modify")
}

export interface GeminiPatchPayload {
  commitMessage: string;
  preflight?: {
    forbidPatterns?: string[]; // RegExp-Strings, z.B. ["console\\.log", ": any"]
    requireExports?: Record<string, string[]>; // z.B. { "src/auth.ts": ["useAuth"] }
  };
  patches: FilePatchOperation[];
}

export interface WorkerPatchRequest {
  repo: string;
  branch: string;
  expectedHeadOid: string; // 40-stelliger Git-SHA für Optimistic Concurrency Control
  payload: GeminiPatchPayload;
  targetBranch?: string; // Optional: abweichender Zielbranch (z.B. "feature/xyz" oder "gemini/patch-1")
  expectedTargetHeadOid?: string; // Optionaler, vom Source-OID getrennter Target-Branch Concurrency-Token
  createBranchIfNeeded?: boolean; // Default true: legt targetBranch an, falls nicht vorhanden
  dryRun?: boolean; // Optional: prüft Search/Replace & AST/Linter komplett ohne GitHub-Commit
  localHeadOid?: string; // Optional: lokaler HEAD des Clients zum Abgleich mit expectedHeadOid
}

export interface LinterError {
  file: string;
  stage: 'SEARCH_REPLACE' | 'OXC_SYNTAX' | 'CUSTOM_RULE';
  line?: number;
  column?: number;
  message: string;
  codeSnippet?: string;
  blockIndex?: number;
  blockCount?: number;
  matchHint?: string;
  actualLineStart?: number;
  actualLineEnd?: number;
}

export interface PatchFileContext {
  path: string;
  content: string;
  truncated: boolean;
  totalLines: number;
  lineStart?: number;
  lineEnd?: number;
  source?: 'live' | 'post_patch';
}

export interface WorkerPatchResponse {
  status:
    | 'COMMITTED'
    | 'VALIDATED'
    | 'PREFLIGHT_FAILED'
    | 'GIT_CONFLICT'
    | 'NO_CHANGES_NEEDED'
    | 'ERROR'
    | 'LOCAL_HEAD_MISMATCH';
  newHeadOid?: string; // Effektiver Branch-HEAD nach Commit/No-op; Fehler-OIDs dienen nur Diagnose
  commitUrl?: string;
  errors?: LinterError[]; // Aggregierte Fehlerliste für Auto-Retry in Gemini
  errorMessage?: string;
  targetBranch?: string; // Der tatsächlich verwendete Zielbranch
  createdBranch?: boolean; // True, falls der Branch frisch erzeugt wurde
  pullRequestUrl?: string; // GitHub Compare/PR-Link (z.B. https://github.com/owner/repo/compare/base...target?expand=1)
  errorCode?: GitHubErrorCode; // Normalized machine-readable GitHub / Worker error category
  retryable?: boolean; // True when refreshing snapshot OID or retrying after backoff can recover
  localHeadOid?: string;
  expectedHeadOid?: string;
  suggestions?: string[];
  evaluatedBranch?: string;
  evaluatedHeadOid?: string;
  headMoved?: boolean;
  headMovedBranch?: string;
  previousHeadOid?: string;
  resolvedSourceHeadOid?: string;
  targetBranchPendingCreate?: boolean;
  fileContexts?: PatchFileContext[];
}

export type GitHubErrorCode =
  | 'GIT_CONFLICT'
  | 'BRANCH_PROTECTED'
  | 'REPO_NOT_FOUND'
  | 'BRANCH_NOT_FOUND'
  | 'AUTH_FORBIDDEN'
  | 'RATE_LIMITED'
  | 'VALIDATION_FAILED'
  | 'UPSTREAM_ERROR';

// ==========================================
// 3b. BRANCH MERGER (/api/merge)
// ==========================================
export type MergeBumpKind = 'auto' | 'patch' | 'minor' | 'major' | 'none';

export interface WorkerMergeRequest {
  repo: string;
  baseBranch: string;
  targetBranch: string;
  title?: string;
  bump?: MergeBumpKind;
  dryRun?: boolean;
  deleteBranch?: boolean;
}

export interface WorkerMergeResponse {
  status:
    | 'MERGED'
    | 'VALIDATED'
    | 'PREFLIGHT_FAILED'
    | 'GIT_CONFLICT'
    | 'MERGE_PENDING'
    | 'NO_CHANGES_NEEDED'
    | 'ERROR';
  mergeMethod?: 'pr_squash' | 'direct_squash';
  mergeCommitOid?: string;
  pullRequestNumber?: number;
  pullRequestUrl?: string;
  forbiddenFiles?: string[];
  changedFileCount?: number;
  branchDeleted?: boolean;
  retryable?: boolean;
  mergeableState?: string;
  retryAfterMs?: number;
  waitAttempts?: number;
  errorMessage?: string;
}

// ==========================================
// 3d. RELEASE & DEPLOY STATUS (/api/release-status)
// ==========================================
export interface WorkerReleaseStatusRequest {
  repo: string;
  branch?: string; // Default: 'main'
  workflowFile?: string; // Default: 'release-and-deploy.yml'
  headSha?: string; // Optional 40-char commit SHA to match the triggered run
  includePublishedScript?: boolean; // Optional: also resolve uncached branch HEAD & gemini-bridge.user.js @version
}

export interface WorkflowRunSummary {
  id: number;
  status: string;
  conclusion: string | null;
  headSha: string;
  htmlUrl: string;
  createdAt?: string;
  updatedAt?: string;
  failedStepName?: string;
}

export interface WorkerReleaseStatusResponse {
  status: 'OK' | 'ERROR';
  workerVersion: string;
  actionsAccess?: 'ok' | 'public_fallback' | 'unavailable';
  run?: WorkflowRunSummary | null;
  publishedScriptVersion?: string;
  publishedScriptCommitSha?: string;
  errorMessage?: string;
}

// ==========================================
// 3e. CONFIGURABLE CI CHECKS (/api/ci-checks)
// ==========================================
export type CiPrettierMode = 'off' | 'check' | 'write';

export type CiChecksOutcome = 'passed' | 'no_checks' | 'failed';

export interface CiCheckSelection {
  runCheck: boolean;
  runTest: boolean;
  prettierMode: CiPrettierMode;
  runBuild?: boolean;
  runAudit?: boolean;
  prettierPlugins?: boolean;
}

export interface WorkerCiChecksRequest {
  action: 'status' | 'dispatch';
  repo: string;
  branch?: string; // Default: 'main'
  workflowFile?: string; // Default: 'bridge-checks.yml' (or 'auto' on status)
  headSha?: string; // Optional 7..40-char commit SHA to correlate run
  afterRunId?: number; // Optional baseline run ID; only correlate runs with id > afterRunId
  minCreatedAt?: string; // Optional ISO timestamp; only correlate runs created >= minCreatedAt - 5s
  checks?: Partial<CiCheckSelection>;
  includeFailureLogs?: boolean; // When true on failed run, extracts sanitized log tail
  includeJobSummary?: boolean; // When true on completed success run, inspects steps for coverage warnings
}

export interface WorkerCiChecksResponse {
  status: 'OK' | 'DISPATCHED' | 'ERROR';
  actionsAccess?: 'ok' | 'public_fallback' | 'unavailable';
  dispatched?: boolean;
  baselineRunId?: number;
  dispatchedAt?: string;
  workflowFile?: string;
  branch?: string;
  latestBranchHeadOid?: string;
  run?: WorkflowRunSummary | null;
  failedStepName?: string;
  failureLogExcerpt?: string;
  workflowMissing?: boolean;
  fallbackToRepoRuns?: boolean;
  checksOutcome?: CiChecksOutcome;
  coverageWarning?: string;
  errorMessage?: string;
}

// ==========================================
// 3c. APPLY HISTORY UNDO / REDO (/api/history)
// ==========================================
export type WorkerHistoryDirection = 'undo' | 'redo';
export type WorkerHistoryMode = 'ref_move' | 'revert_commit';

export interface WorkerHistoryRequest {
  repo: string;
  branch: string;
  direction: WorkerHistoryDirection;
  expectedHeadOid: string;
  targetOid: string;
  commitMessage?: string;
}

export interface WorkerHistoryResponse {
  status: 'UPDATED' | 'GIT_CONFLICT' | 'NO_CHANGES_NEEDED' | 'ERROR';
  mode?: WorkerHistoryMode;
  branch?: string;
  previousHeadOid?: string;
  newHeadOid?: string;
  commitUrl?: string;
  errorCode?: GitHubErrorCode;
  retryable?: boolean;
  errorMessage?: string;
}

// ==========================================
// 4. V1 LEGACY COMPATIBILITY INTERFACES (/push, /commit)
// ==========================================
export type PatchItem = PatchBlock;

export interface FileChangeInput {
  path: string;
  content?: string;
  search?: string;
  replace?: string;
  patches?: PatchItem[];
  diff?: string;
}

export interface FileDeletionInput {
  path: string;
}

export interface CommitRequest {
  owner?: string;
  repo: string; // e.g. "alexanderpeschkaGit/Portfolio_VJ_Brave_V2_0" or "Portfolio_VJ_Brave_V2_0"
  branch?: string;
  baseBranch?: string;
  targetBranch?: string;
  message?: string;
  commitMessage?: string;
  files?: FileChangeInput[];
  changes?: FileChangeInput[];
  deletions?: (string | FileDeletionInput)[];
  expectedHeadOid?: string;
  expectedTargetHeadOid?: string;
  createBranchIfNeeded?: boolean;
}

export interface GitHubCommitResult {
  oid: string;
  url: string;
  messageHeadline: string;
}

// ==========================================
// 5. HYBRID ROUTING & WEBHOOK (Stage 5)
// ==========================================
export * from './hybridTypes';

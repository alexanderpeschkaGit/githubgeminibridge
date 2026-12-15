import type { GitHubErrorCode } from './workflowTypes';

export type { ClientPlatform, PlatformMixLimits } from './platformLimits';
export { PLATFORM_MIX_LIMITS, getPlatformMixLimits } from './platformLimits';
export * from './mixTypes';
export * from './workflowTypes';

// ==========================================
// 1. WORKER ENVIRONMENT & AUTH (V2 + V1 Compatible)
// ==========================================
export interface WorkerEnv {
  GITHUB_PAT: string; // Hinterlegt via `wrangler secret put GITHUB_PAT`
  GITHUB_TOKEN: string; // V1 Legacy Alias für GITHUB_PAT
  WORKER_SECRET: string; // Shared Bearer Secret zwischen Userscript und Worker
  BRIDGE_SECRET: string; // V1 Legacy Alias für WORKER_SECRET
  ALLOWED_ORIGINS?: string; // Optional comma-separated extra CORS origins
}

export type Env = WorkerEnv;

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
  blocks?: PatchBlock[]; // Standard bei action === "modify"
  unifiedDiff?: string; // Optional unified diff (@@ -a,b +c,d @@) bei action === "modify"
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

export interface PatchFileDiffSummary {
  path: string;
  action: 'create' | 'modify' | 'delete';
  additions: number;
  deletions: number;
  unifiedDiff: string;
  truncated?: boolean;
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
  diffSummary?: PatchFileDiffSummary[];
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

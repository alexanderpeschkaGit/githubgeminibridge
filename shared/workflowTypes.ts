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
  etag?: string; // Optional ETag from previous poll for GitHub If-None-Match (304 Not Modified)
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
  actionsAccess?: 'ok' | 'unavailable';
  run?: WorkflowRunSummary | null;
  etag?: string;
  notModified?: boolean;
  retryAfterMs?: number;
  rateLimitResetAt?: string;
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
  etag?: string; // Optional ETag from previous status poll for GitHub If-None-Match (304 Not Modified)
}

export interface WorkerCiChecksResponse {
  status: 'OK' | 'DISPATCHED' | 'ERROR';
  actionsAccess?: 'ok' | 'unavailable';
  dispatched?: boolean;
  baselineRunId?: number;
  dispatchedAt?: string;
  workflowFile?: string;
  branch?: string;
  latestBranchHeadOid?: string;
  run?: WorkflowRunSummary | null;
  etag?: string;
  notModified?: boolean;
  retryAfterMs?: number;
  rateLimitResetAt?: string;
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
  preferredMode?: WorkerHistoryMode;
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
// 3f. BRANCH HEAD LOOKUP (/api/branch-head)
// ==========================================
export interface WorkerBranchHeadRequest {
  repo: string;
  branch: string;
}

export interface WorkerBranchHeadResponse {
  status: 'OK' | 'ERROR';
  headOid?: string;
  resolvedBranch?: string;
  errorCode?: GitHubErrorCode;
  retryable?: boolean;
  errorMessage?: string;
}

import type { GitHubErrorCode } from '../types';
import { isRateLimitBody, parseGitHubRateLimit, type HeaderLike } from './githubClient';

export { isRateLimitBody };

export interface NormalizedGitHubError {
  code: GitHubErrorCode;
  httpStatus: number;
  patchStatus: 'GIT_CONFLICT' | 'ERROR';
  message: string;
  actualHeadOid?: string;
  retryable: boolean;
  retryAfterMs?: number;
  rateLimitResetAt?: string;
}

export class ClientValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ClientValidationError';
  }
}

export class UpstreamRequestError extends Error {
  readonly httpStatus: number;
  readonly errorCode: GitHubErrorCode;
  readonly retryable: boolean;

  constructor(message: string, httpStatus = 502, errorCode: GitHubErrorCode = 'UPSTREAM_ERROR', retryable = false) {
    super(message);
    this.name = 'UpstreamRequestError';
    this.httpStatus = httpStatus;
    this.errorCode = errorCode;
    this.retryable = retryable;
  }
}

export class GitHubApiError extends Error {
  readonly code: GitHubErrorCode;
  readonly httpStatus: number;
  readonly graphqlTypes: string[];
  readonly actualHeadOid?: string;
  readonly retryable: boolean;
  readonly retryAfterMs?: number;
  readonly rateLimitResetAt?: string;

  constructor(params: {
    message: string;
    code: GitHubErrorCode;
    httpStatus: number;
    graphqlTypes?: string[];
    actualHeadOid?: string;
    retryable: boolean;
    retryAfterMs?: number;
    rateLimitResetAt?: string;
  }) {
    super(params.message);
    this.name = 'GitHubApiError';
    this.code = params.code;
    this.httpStatus = params.httpStatus;
    this.graphqlTypes = params.graphqlTypes || [];
    this.actualHeadOid = params.actualHeadOid;
    this.retryable = params.retryable;
    this.retryAfterMs = params.retryAfterMs;
    this.rateLimitResetAt = params.rateLimitResetAt;
  }
}

/**
 * Extracts a 40-character commit OID when GitHub reports the actual branch tip
 * inside a stale-ref error message (e.g. 'Expected branch to point to "..." but it points to "<oid>"').
 */
export function extractConflictingHeadOid(message: string): string | undefined {
  if (!message) return undefined;
  const match =
    message.match(/but it points to ["']?([0-9a-fA-F]{40})["']?/i) ||
    message.match(/branch [^\n]*? is at ["']?([0-9a-fA-F]{40})["']?/i) ||
    message.match(/was at ["']?([0-9a-fA-F]{40})["']? but expected/i);
  return match ? match[1].toLowerCase() : undefined;
}

const BRANCH_PROTECTION_PATTERN =
  /protected branch|repository rule violations|Changes must be made through a pull request|Required status check|GH006|GH013|push declined due to repository rule|ruleset/i;

const GIT_CONFLICT_PATTERN =
  /expectedHeadOid|Expected branch to point to|but it points to|fast[- ]forward|Head sha|reference update failed|cannot lock ref|was at [0-9a-f]{7,40} but expected|stale (?:ref|head|branch|commit)|merge conflict/i;

const AUTH_FORBIDDEN_PATTERN =
  /Bad credentials|Resource not accessible by (?:personal access token|integration)|INSUFFICIENT_SCOPES|requires one of the following scopes|must have push access|write access to repository not granted|without [`'"]?workflow[`'"]? scope|refusing to allow[^\n]*workflow|workflows?:?\s*read and write|HTTP error 401|HTTP error 403/i;

const WORKFLOW_PATH_PATTERN = /(?:^|\/)\.github\/workflows\//i;

const WORKFLOW_PERMISSION_ERROR_PATTERN =
  /without [`'"]?workflow[`'"]? scope|refusing to allow[^\n]*workflow|workflows?:?\s*read and write|requires[^\n]*[`'"]workflow[`'"]/i;

const NOT_FOUND_404_PATTERN = /HTTP error 404|\b404\b[^\n]*not found|resource not found/i;

export function hasWorkflowFilePath(paths?: readonly string[]): boolean {
  return Array.isArray(paths) && paths.some((p) => typeof p === 'string' && WORKFLOW_PATH_PATTERN.test(p));
}

export function isWorkflowAuthFailure(body: string, paths?: readonly string[]): boolean {
  const touchesWorkflow = hasWorkflowFilePath(paths) || WORKFLOW_PATH_PATTERN.test(body);
  return (
    WORKFLOW_PERMISSION_ERROR_PATTERN.test(body) ||
    ((isAuthFailureBody(body) || NOT_FOUND_404_PATTERN.test(body) || REPO_NOT_FOUND_PATTERN.test(body)) &&
      touchesWorkflow)
  );
}

export function isAuthFailureBody(body: string): boolean {
  return AUTH_FORBIDDEN_PATTERN.test(body);
}

export function buildAuthFixHint(repo?: string): string {
  const repoLabel = repo ? ` for "${repo}"` : '';
  return ` [Actionable Fix: Verify that the Worker's GITHUB_PAT / GITHUB_TOKEN has "Contents: Read and write" permission and repository access${repoLabel}.]`;
}

export function buildWorkflowAuthFixHint(repo?: string): string {
  const repoLabel = repo ? ` for "${repo}"` : '';
  return ` [Actionable Fix: Modifying ".github/workflows/*" is intentionally blocked under the standard least-privilege GITHUB_PAT setup${repoLabel}. Edit workflow files locally or via GitHub's web editor / Pull Request instead of granting Workflows write access to the Worker PAT.]`;
}

export function buildPullRequestAuthFixHint(repo?: string): string {
  const repoLabel = repo ? ` for "${repo}"` : '';
  return ` [Actionable Fix: Creating or merging Pull Requests requires "Pull requests: Read and write" permission (Fine-grained PAT) or the "repo" scope (Classic PAT) on the Worker's GITHUB_PAT / GITHUB_TOKEN${repoLabel}.]`;
}

export function buildRateLimitHint(repo?: string, retryAfterMs?: number): string {
  const repoLabel = repo ? ` for "${repo}"` : '';
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0) {
    const waitSeconds = Math.max(1, Math.ceil(retryAfterMs / 1000));
    return ` [Actionable Fix: GitHub API rate limit reached${repoLabel}. Wait ~${waitSeconds}s and retry.]`;
  }
  return ` [Actionable Fix: GitHub API rate limit reached${repoLabel}. Wait 30-60 seconds and retry.]`;
}

export function buildForbiddenFixHint(repo?: string): string {
  const repoLabel = repo ? ` for "${repo}"` : '';
  return ` [Actionable Fix: Verify that the Worker's GITHUB_PAT / GITHUB_TOKEN has "Contents: Read and write" permission${repoLabel}, that SSO is authorized for the organization, that the token can access the repository, and that the GitHub rate limit is not exhausted.]`;
}

const REPO_NOT_FOUND_PATTERN =
  /Could not resolve to a Repository|Repository .* was not found|not accessible with the provided token/i;

const BRANCH_NOT_FOUND_PATTERN = /Branch .* was not found|Reference does not exist|ref .* not found/i;

/**
 * Classifies any GitHub GraphQL, REST, or internal error into an actionable status and code.
 */
export function classifyGitHubError(
  err: unknown,
  context?: {
    repo?: string;
    branch?: string;
    operation?: string;
    paths?: readonly string[];
  },
): NormalizedGitHubError {
  const rawMessage = err instanceof Error ? err.message : String(err || 'Unknown GitHub error');
  const errName = err instanceof Error ? err.name : '';
  const graphqlTypes = err instanceof GitHubApiError ? err.graphqlTypes.map((t) => t.toUpperCase()) : [];
  const actualHeadOid =
    (err instanceof GitHubApiError ? err.actualHeadOid : undefined) || extractConflictingHeadOid(rawMessage);
  const retryAfterMs = err instanceof GitHubApiError ? err.retryAfterMs : undefined;
  const rateLimitResetAt = err instanceof GitHubApiError ? err.rateLimitResetAt : undefined;

  // 1. Branch protection / Repository rulesets (must precede generic conflict/forbidden checks)
  if (BRANCH_PROTECTION_PATTERN.test(rawMessage)) {
    const branchLabel = context?.branch ? `"${context.branch}"` : 'the target branch';
    const hint = ` [Actionable Fix: Branch ${branchLabel} is protected by GitHub branch protection or rulesets. Set a separate "Target Branch" (e.g. "feature/patch") in the HUD to commit to a new branch and open a Pull Request.]`;
    return {
      code: 'BRANCH_PROTECTED',
      httpStatus: 403,
      patchStatus: 'ERROR',
      message: rawMessage.includes('Actionable Fix:') ? rawMessage : `${rawMessage}${hint}`,
      retryable: false,
    };
  }

  // 2. Branch Not Found
  if (errName === 'BranchNotFoundError' || BRANCH_NOT_FOUND_PATTERN.test(rawMessage)) {
    return {
      code: 'BRANCH_NOT_FOUND',
      httpStatus: 404,
      patchStatus: 'ERROR',
      message: rawMessage,
      retryable: false,
    };
  }

  // 3. Rate Limits
  if (
    (err instanceof GitHubApiError && err.code === 'RATE_LIMITED') ||
    graphqlTypes.includes('RATE_LIMITED') ||
    isRateLimitBody(rawMessage)
  ) {
    const hint = buildRateLimitHint(context?.repo, retryAfterMs);
    const hasExistingHint = rawMessage.includes('Actionable Fix:');
    const canUpgradeRepoHint =
      Boolean(context?.repo) &&
      hasExistingHint &&
      !rawMessage.includes(`for "${context?.repo}"`) &&
      (retryAfterMs !== undefined || !/Wait ~\d+s/.test(rawMessage));
    const message = canUpgradeRepoHint
      ? `${rawMessage.replace(/\s*\[Actionable Fix:[^\]]*\]/g, '')}${hint}`
      : hasExistingHint
        ? rawMessage
        : `${rawMessage}${hint}`;
    return {
      code: 'RATE_LIMITED',
      httpStatus: 429,
      patchStatus: 'ERROR',
      message,
      retryable: true,
      ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
      ...(rateLimitResetAt ? { rateLimitResetAt } : {}),
    };
  }

  const touchesWorkflowPath = hasWorkflowFilePath(context?.paths) || WORKFLOW_PATH_PATTERN.test(rawMessage);
  const isWorkflowMessage = WORKFLOW_PERMISSION_ERROR_PATTERN.test(rawMessage);
  const isAuthForbidden =
    graphqlTypes.includes('INSUFFICIENT_SCOPES') ||
    graphqlTypes.includes('FORBIDDEN') ||
    AUTH_FORBIDDEN_PATTERN.test(rawMessage) ||
    (err instanceof GitHubApiError && (err.httpStatus === 401 || err.httpStatus === 403));
  const isNotFoundStatus =
    graphqlTypes.includes('NOT_FOUND') ||
    REPO_NOT_FOUND_PATTERN.test(rawMessage) ||
    NOT_FOUND_404_PATTERN.test(rawMessage) ||
    (err instanceof GitHubApiError && err.httpStatus === 404);

  // 4. Workflow-scope PAT refusal (message-based or 403/404 when touching .github/workflows/*)
  if (isWorkflowMessage || (touchesWorkflowPath && (isAuthForbidden || isNotFoundStatus))) {
    const hint = buildWorkflowAuthFixHint(context?.repo);
    const cleanedMessage = rawMessage.replace(/\s*\[Actionable Fix:[^\]]*\]/g, '');
    return {
      code: 'AUTH_FORBIDDEN',
      httpStatus: /HTTP error 401|Bad credentials/i.test(rawMessage) ? 401 : 403,
      patchStatus: 'ERROR',
      message: `${cleanedMessage}${hint}`,
      retryable: false,
    };
  }

  // 5. Repository Not Found or Token Cannot See Private Repo
  if (graphqlTypes.includes('NOT_FOUND') || REPO_NOT_FOUND_PATTERN.test(rawMessage)) {
    return {
      code: 'REPO_NOT_FOUND',
      httpStatus: 404,
      patchStatus: 'ERROR',
      message: rawMessage,
      retryable: false,
    };
  }

  // 6. Authentication / Fine-Grained PAT Permission Scope
  if (isAuthForbidden) {
    const isPullRequestOp =
      context?.operation === 'pull_request' ||
      /GitHub REST (?:create PR|merge PR|list pulls) HTTP error (?:401|403)/i.test(rawMessage);
    const hint = isPullRequestOp ? buildPullRequestAuthFixHint(context?.repo) : buildAuthFixHint(context?.repo);
    return {
      code: 'AUTH_FORBIDDEN',
      httpStatus: /HTTP error 401|Bad credentials/i.test(rawMessage) ? 401 : 403,
      patchStatus: 'ERROR',
      message: rawMessage.includes('Actionable Fix:') ? rawMessage : `${rawMessage}${hint}`,
      retryable: false,
    };
  }

  // 7. Optimistic Concurrency / Stale HEAD / Non-Fast-Forward Conflict
  if ((err instanceof GitHubApiError && err.code === 'GIT_CONFLICT') || GIT_CONFLICT_PATTERN.test(rawMessage)) {
    return {
      code: 'GIT_CONFLICT',
      httpStatus: 409,
      patchStatus: 'GIT_CONFLICT',
      message: rawMessage,
      actualHeadOid,
      retryable: true,
    };
  }

  // 8. Validation / Unprocessable Entity
  if (graphqlTypes.includes('UNPROCESSABLE') || /HTTP error 422|UNPROCESSABLE/i.test(rawMessage)) {
    return {
      code: 'VALIDATION_FAILED',
      httpStatus: 422,
      patchStatus: 'ERROR',
      message: rawMessage,
      retryable: false,
    };
  }

  return {
    code: 'UPSTREAM_ERROR',
    httpStatus: err instanceof GitHubApiError ? err.httpStatus : 502,
    patchStatus: 'ERROR',
    message: rawMessage,
    retryable: true,
  };
}

export function createGitHubHttpError(
  status: number,
  statusText: string,
  bodyText: string,
  headers?: HeaderLike,
): GitHubApiError {
  const rateLimit = parseGitHubRateLimit(headers, status, bodyText);
  const baseMessage = `GitHub GraphQL HTTP error ${status} (${statusText}): ${bodyText}`;
  const message =
    rateLimit.isRateLimited && !baseMessage.includes('Actionable Fix:')
      ? `${baseMessage}${buildRateLimitHint(undefined, rateLimit.retryAfterMs)}`
      : baseMessage;
  const classified = classifyGitHubError(new Error(baseMessage));
  const code: GitHubErrorCode = rateLimit.isRateLimited ? 'RATE_LIMITED' : classified.code;
  return new GitHubApiError({
    message,
    code,
    httpStatus: status >= 400 ? status : classified.httpStatus,
    actualHeadOid: classified.actualHeadOid,
    retryable: rateLimit.isRateLimited || status === 429 || status >= 500 || classified.retryable,
    ...(rateLimit.isRateLimited && rateLimit.retryAfterMs !== undefined
      ? { retryAfterMs: rateLimit.retryAfterMs }
      : {}),
    ...(rateLimit.isRateLimited && rateLimit.rateLimitResetAt ? { rateLimitResetAt: rateLimit.rateLimitResetAt } : {}),
  });
}

export function createGitHubGraphQLError(errors: Array<{ message?: string; type?: string }>): GitHubApiError {
  const msg = errors.map((e) => e?.message || 'Unknown GraphQL error').join(' | ');
  const graphqlTypes = errors.map((e) => (typeof e?.type === 'string' ? e.type.trim() : '')).filter(Boolean);
  const message = `GitHub GraphQL error: ${msg}`;
  const probe = new GitHubApiError({
    message,
    code: 'UPSTREAM_ERROR',
    httpStatus: 502,
    graphqlTypes,
    actualHeadOid: extractConflictingHeadOid(msg),
    retryable: false,
  });
  const classified = classifyGitHubError(probe);
  return new GitHubApiError({
    message,
    code: classified.code,
    httpStatus: classified.httpStatus,
    graphqlTypes,
    actualHeadOid: classified.actualHeadOid,
    retryable: classified.retryable,
  });
}

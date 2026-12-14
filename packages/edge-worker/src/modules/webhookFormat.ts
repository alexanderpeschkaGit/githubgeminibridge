import type { GitHubWebhookPayload, WorkerPatchResponse } from '../types';
import { parseRepoOwner } from '../utils/githubRepo';
import { githubRestFetch } from '../utils/githubClient';
import {
  SAFE_REPO_SEGMENT_PATTERN,
  isValidBranchName,
  normalizeBranchName,
  extractGithubApiMessage,
} from '../utils/githubRest';

const GITHUB_COMMENTS_PATH_RE = /^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+\/comments$/;

/**
 * Validates that a GitHub comments URL targets https://api.github.com and
 * matches /repos/<owner>/<repo>/issues/<number>/comments with no embedded credentials or query/hash.
 */
export function isSafeGithubCommentsUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.origin === 'https://api.github.com' &&
      parsed.username === '' &&
      parsed.password === '' &&
      GITHUB_COMMENTS_PATH_RE.test(parsed.pathname) &&
      parsed.search === '' &&
      parsed.hash === ''
    );
  } catch {
    return false;
  }
}

/**
 * Resolves and validates the webhook comments_url against https://api.github.com and repoFullName.
 */
export function resolveSafeGithubCommentsUrl(payload: GitHubWebhookPayload, repoFullName: string): string | null {
  const candidate = payload.issue?.comments_url || payload.pull_request?.comments_url;
  if (!candidate || !isSafeGithubCommentsUrl(candidate)) {
    return null;
  }
  const parts = repoFullName.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return null;
  }
  const parsed = new URL(candidate);
  const expectedPrefix = `/repos/${parts[0].toLowerCase()}/${parts[1].toLowerCase()}/issues/`;
  if (!parsed.pathname.toLowerCase().startsWith(expectedPrefix)) {
    return null;
  }
  return parsed.toString();
}

/**
 * Sanitizes and caps upstream error messages before posting them to public GitHub comments.
 */
export function sanitizePublicErrorMessage(raw: unknown, maxChars = 240): string {
  const text = typeof raw === 'string' ? raw : raw instanceof Error ? raw.message : String(raw ?? '');
  const collapsed = text
    .replace(/[\u0000-\u001f\u007f]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  const redacted = collapsed
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, '[REDACTED]')
    .replace(/\b(?:gh[pous]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g, '[REDACTED]')
    .replace(/([?&]key=)[^&\s"']+/gi, '$1[REDACTED]');
  if (!redacted) {
    return 'Unknown error';
  }
  const limit = Math.max(1, Math.floor(maxChars));
  if (redacted.length <= limit) {
    return redacted;
  }
  return `${redacted.slice(0, Math.max(0, limit - 1)).trimEnd()}…`;
}

/**
 * Formats an error feedback comment with a sanitized public error summary.
 */
export function formatWebhookErrorComment(prefix: string, rawError: unknown): string {
  return `${prefix}${sanitizePublicErrorMessage(rawError)}`;
}

/**
 * Formats a GitHub Issue/PR feedback comment for a WorkerPatchResponse.
 */
export function formatWebhookPatchResultComment(
  patchResponse: Pick<WorkerPatchResponse, 'status' | 'newHeadOid' | 'errors' | 'errorMessage'>,
  commitMessage: string,
): string {
  if (patchResponse.status === 'COMMITTED') {
    return `✅ **Gemini Bridge applied patch successfully!**\n\n- Commit: \`${patchResponse.newHeadOid}\`\n- Headline: ${commitMessage}`;
  }
  if (patchResponse.status === 'PREFLIGHT_FAILED') {
    const errorList = (patchResponse.errors || [])
      .map((e) => `- [${e.stage}] \`${e.file}:${e.line || 1}\` ${e.message}`)
      .join('\n');
    return `❌ **Gemini Bridge Preflight Linter Failed:**\n\n${errorList}`;
  }
  const safeDetail =
    patchResponse.errorMessage && patchResponse.errorMessage.trim().length > 0
      ? `\n${sanitizePublicErrorMessage(patchResponse.errorMessage)}`
      : '';
  return `⚠️ **Gemini Bridge Patch Result:** ${patchResponse.status}${safeDetail}`;
}

export type WebhookBranchResolution = { ok: true; branch: string } | { ok: false; errorMessage: string };

function isForkPullRequest(
  head: { repo?: { full_name?: unknown } | null } | undefined,
  repoFullName: string,
): boolean {
  if (!head) return false;
  if (head.repo === null) return true;
  const headRepoName = head.repo?.full_name;
  return (
    typeof headRepoName === 'string' &&
    headRepoName.trim().length > 0 &&
    headRepoName.trim().toLowerCase() !== repoFullName.trim().toLowerCase()
  );
}

/**
 * Resolves the target commit branch for a webhook event.
 * For PR `issue_comment` events, fetches PR metadata from a strictly constructed
 * GitHub API URL (never `payload.issue.pull_request.url`) and rejects closed or fork PRs.
 */
export async function resolveWebhookTargetBranch(
  payload: GitHubWebhookPayload,
  repo: string,
  githubToken: string,
): Promise<WebhookBranchResolution> {
  if (payload.pull_request?.head?.ref) {
    if (payload.pull_request.state && payload.pull_request.state !== 'open') {
      return {
        ok: false,
        errorMessage: `PR #${payload.pull_request.number || '?'} is not open (${payload.pull_request.state}); refusing to commit.`,
      };
    }
    if (isForkPullRequest(payload.pull_request.head, repo)) {
      return { ok: false, errorMessage: 'Fork PRs are not supported for direct webhook commits.' };
    }
    const prBranch = normalizeBranchName(payload.pull_request.head.ref);
    if (!isValidBranchName(prBranch)) {
      return { ok: false, errorMessage: 'Invalid pull request head branch name.' };
    }
    return { ok: true, branch: prBranch };
  }

  if (payload.issue?.pull_request) {
    const prNumber = payload.issue.number;
    if (!Number.isInteger(prNumber) || prNumber <= 0) {
      return { ok: false, errorMessage: 'Invalid pull request number in webhook payload; refusing to commit.' };
    }
    let owner = '';
    let repoName = '';
    try {
      const parsed = parseRepoOwner(repo);
      owner = parsed.owner;
      repoName = parsed.repo;
    } catch {
      return { ok: false, errorMessage: 'Invalid repository identifier in webhook payload.' };
    }
    if (!SAFE_REPO_SEGMENT_PATTERN.test(owner) || !SAFE_REPO_SEGMENT_PATTERN.test(repoName)) {
      return { ok: false, errorMessage: 'Invalid repository identifier in webhook payload.' };
    }
    const prUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repoName)}/pulls/${prNumber}`;
    let res;
    try {
      res = await githubRestFetch(prUrl, { token: githubToken });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      return { ok: false, errorMessage: `Failed to look up PR #${prNumber}: ${msg}` };
    }
    if (!res.ok) {
      const errBody = res.errorBody ?? (await res.response.text().catch(() => ''));
      const detail = extractGithubApiMessage(errBody) || res.response.statusText || 'unknown error';
      return { ok: false, errorMessage: `Failed to look up PR #${prNumber} (HTTP ${res.status}): ${detail}` };
    }
    let prData: { state?: unknown; head?: { ref?: unknown; repo?: { full_name?: unknown } | null } };
    try {
      prData = (await res.response.json()) as typeof prData;
    } catch {
      return { ok: false, errorMessage: `Invalid response while looking up PR #${prNumber}.` };
    }
    if (typeof prData?.state === 'string' && prData.state !== 'open') {
      return {
        ok: false,
        errorMessage: `PR #${prNumber} is not open (${prData.state}); refusing to commit.`,
      };
    }
    if (isForkPullRequest(prData?.head, repo)) {
      return { ok: false, errorMessage: 'Fork PRs are not supported for direct webhook commits.' };
    }
    const prBranch = normalizeBranchName(prData?.head?.ref);
    if (!isValidBranchName(prBranch)) {
      return { ok: false, errorMessage: `PR #${prNumber} has a missing or invalid head branch.` };
    }
    return { ok: true, branch: prBranch };
  }

  const defaultBranch = normalizeBranchName(payload.repository?.default_branch) || 'main';
  if (!isValidBranchName(defaultBranch)) {
    return { ok: false, errorMessage: 'Invalid repository default branch name.' };
  }
  return { ok: true, branch: defaultBranch };
}

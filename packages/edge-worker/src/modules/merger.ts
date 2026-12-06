/**
 * Module: merger.ts
 * Implements POST /api/merge: compares baseBranch...targetBranch via GitHub REST API,
 * enforces forbidden-file preflight rules before touching PRs, supports dry-run validation,
 * finds or creates an open PR, performs Squash & Merge, and optionally deletes the feature branch.
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import type { WorkerMergeRequest, WorkerMergeResponse } from '../types';
import { parseRepoOwner, classifyGitHubError } from '../utils/github';

export const FORBIDDEN_MERGE_PATTERNS: readonly RegExp[] = [
  /(^|\/)server\.mjs$/,
  /^package\.json$/,
  /(^|\/)dist\//,
  /^gemini-bridge\.user\.js$/,
  /^public\/assets\/aistudio\//,
  /^scripts\/dev-server/,
  /^scripts\/hud-preview-entry\.mjs$/,
];

export interface CompareFileEntry {
  filename?: unknown;
  previous_filename?: unknown;
}

interface GitHubPullSummary {
  number?: unknown;
  html_url?: unknown;
}

const INVALID_BRANCH_PATTERN = /(?:^\/|\/$|\/\/|\.\.|[\s~^:?*[\]\\]|\u0000)/;
const SAFE_REPO_SEGMENT_PATTERN = /^[a-zA-Z0-9._-]+$/;

export function normalizeMergeBranch(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  return raw.trim().replace(/^refs\/heads\//, '').trim();
}

function isValidBranchName(branch: string): boolean {
  if (!branch || branch.length > 255) return false;
  if (INVALID_BRANCH_PATTERN.test(branch)) return false;
  for (let i = 0; i < branch.length; i++) {
    if (branch.charCodeAt(i) < 32 || branch.charCodeAt(i) === 127) return false;
  }
  return true;
}

function encodeBranchPath(branch: string): string {
  return branch
    .split('/')
    .map((segment) => encodeURIComponent(segment))
    .join('/');
}

function normalizeAuditPath(rawPath: string): string {
  return rawPath.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '').replace(/^\/+/, '');
}

/**
 * Checks all changed file entries (including `previous_filename` for renames)
 * against forbidden merge patterns and returns deduplicated matching paths.
 */
export function findForbiddenMergeFiles(
  files: ReadonlyArray<CompareFileEntry | null | undefined>
): string[] {
  const seen = new Set<string>();
  const forbidden: string[] = [];

  for (const entry of files) {
    if (!entry) continue;
    const candidates = [entry.filename, entry.previous_filename];
    for (const candidate of candidates) {
      if (typeof candidate !== 'string' || !candidate.trim()) continue;
      const normalized = normalizeAuditPath(candidate.trim());
      if (!normalized || seen.has(normalized)) continue;
      if (FORBIDDEN_MERGE_PATTERNS.some((rx) => rx.test(normalized))) {
        seen.add(normalized);
        forbidden.push(normalized);
      }
    }
  }

  return forbidden;
}

function buildGithubHeaders(githubToken: string, includeJsonBody = false): Record<string, string> {
  const headers: Record<string, string> = {
    'User-Agent': 'Cloudflare-Worker-gemini-git-bridge',
    'Authorization': `Bearer ${githubToken}`,
    'Accept': 'application/vnd.github+json',
    'X-GitHub-Api-Version': '2022-11-28',
  };
  if (includeJsonBody) {
    headers['Content-Type'] = 'application/json';
  }
  return headers;
}

function extractApiMessage(bodyText: string): string {
  if (!bodyText) return '';
  try {
    const parsed = JSON.parse(bodyText) as { message?: unknown; errors?: Array<{ message?: unknown }> };
    const main = typeof parsed?.message === 'string' ? parsed.message.trim() : '';
    const extra = Array.isArray(parsed?.errors)
      ? parsed.errors
          .map((e) => (typeof e?.message === 'string' ? e.message.trim() : ''))
          .filter(Boolean)
          .join('; ')
      : '';
    if (main && extra) return `${main} (${extra})`;
    if (main) return main;
  } catch {
    // Plain text body fallback
  }
  return bodyText.slice(0, 240).trim();
}

async function findOpenPullRequest(
  repoApiBase: string,
  owner: string,
  baseBranch: string,
  targetBranch: string,
  headers: Record<string, string>
): Promise<{ number: number; url: string } | null> {
  const listUrl =
    `${repoApiBase}/pulls?state=open&head=${encodeURIComponent(`${owner}:${targetBranch}`)}` +
    `&base=${encodeURIComponent(baseBranch)}&per_page=10`;
  const res = await fetch(listUrl, { method: 'GET', headers });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new Error(`GitHub REST list pulls HTTP error ${res.status}: ${extractApiMessage(text) || res.statusText}`);
  }
  const data = (await res.json().catch(() => null)) as unknown;
  if (!Array.isArray(data)) return null;

  for (const item of data as GitHubPullSummary[]) {
    if (typeof item?.number === 'number' && Number.isInteger(item.number) && item.number > 0) {
      const url = typeof item.html_url === 'string' ? item.html_url : '';
      return { number: item.number, url };
    }
  }
  return null;
}

export async function handleMergeRequest(
  req: WorkerMergeRequest,
  githubToken: string
): Promise<WorkerMergeResponse> {
  if (!req || typeof req !== 'object') {
    return { status: 'ERROR', errorMessage: 'Missing merge request body.' };
  }

  const rawRepo = typeof req.repo === 'string' ? req.repo.trim() : '';
  if (!rawRepo) {
    return { status: 'ERROR', errorMessage: 'Missing required field: "repo".' };
  }

  let owner = '';
  let repo = '';
  try {
    const parsed = parseRepoOwner(rawRepo);
    owner = parsed.owner;
    repo = parsed.repo;
  } catch (err: any) {
    return { status: 'ERROR', errorMessage: err?.message || 'Invalid repository format.' };
  }

  if (!SAFE_REPO_SEGMENT_PATTERN.test(owner) || !SAFE_REPO_SEGMENT_PATTERN.test(repo)) {
    return {
      status: 'ERROR',
      errorMessage: `Invalid repository format "${rawRepo}". Expected "owner/repo".`,
    };
  }

  const baseBranch = normalizeMergeBranch(req.baseBranch);
  const targetBranch = normalizeMergeBranch(req.targetBranch);

  if (!baseBranch) {
    return { status: 'ERROR', errorMessage: 'Missing required field: "baseBranch".' };
  }
  if (!targetBranch) {
    return { status: 'ERROR', errorMessage: 'Missing required field: "targetBranch".' };
  }
  if (!isValidBranchName(baseBranch) || !isValidBranchName(targetBranch)) {
    return { status: 'ERROR', errorMessage: 'Invalid branch name provided for baseBranch or targetBranch.' };
  }
  if (baseBranch === targetBranch) {
    return {
      status: 'ERROR',
      errorMessage: `baseBranch and targetBranch must be different (both are "${baseBranch}").`,
    };
  }

  const repoSlug = `${owner}/${repo}`;
  const repoApiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const readHeaders = buildGithubHeaders(githubToken, false);
  const writeHeaders = buildGithubHeaders(githubToken, true);

  try {
    // 1. Compare baseBranch...targetBranch
    const compareUrl =
      `${repoApiBase}/compare/${encodeBranchPath(baseBranch)}...${encodeBranchPath(targetBranch)}?per_page=300`;
    const compareRes = await fetch(compareUrl, { method: 'GET', headers: readHeaders });
    if (!compareRes.ok) {
      const errBody = await compareRes.text().catch(() => '');
      if (compareRes.status === 404) {
        return {
          status: 'ERROR',
          errorMessage: `Could not compare "${baseBranch}...${targetBranch}" in ${repoSlug} (branch or repository not found).`,
        };
      }
      const detail = extractApiMessage(errBody) || compareRes.statusText;
      const classified = classifyGitHubError(
        new Error(`GitHub REST compare HTTP error ${compareRes.status}: ${detail}`),
        { repo: repoSlug, branch: targetBranch }
      );
      return { status: 'ERROR', errorMessage: classified.message };
    }

    const compareData = (await compareRes.json().catch(() => null)) as {
      files?: CompareFileEntry[];
    } | null;
    const files = Array.isArray(compareData?.files) ? compareData.files : [];
    const changedFileCount = files.length;

    if (changedFileCount === 0) {
      return {
        status: 'NO_CHANGES_NEEDED',
        changedFileCount: 0,
      };
    }

    // 2. Forbidden-file preflight audit (strictly before creating/modifying any PR)
    const forbiddenFiles = findForbiddenMergeFiles(files);
    if (forbiddenFiles.length > 0) {
      return {
        status: 'PREFLIGHT_FAILED',
        forbiddenFiles,
        changedFileCount,
        errorMessage: `Blocked forbidden file(s) from merging into "${baseBranch}": ${forbiddenFiles.join(', ')}`,
      };
    }

    // 3. Dry-run exit
    if (req.dryRun === true) {
      return {
        status: 'VALIDATED',
        changedFileCount,
      };
    }

    // 4. Find existing open PR or create a new one
    const customTitle = typeof req.title === 'string' ? req.title.trim() : '';
    const effectiveTitle = customTitle || `Merge ${targetBranch} into ${baseBranch}`;

    let pr = await findOpenPullRequest(repoApiBase, owner, baseBranch, targetBranch, readHeaders);
    if (!pr) {
      const createRes = await fetch(`${repoApiBase}/pulls`, {
        method: 'POST',
        headers: writeHeaders,
        body: JSON.stringify({
          title: effectiveTitle,
          head: targetBranch,
          base: baseBranch,
          body: 'Automated Squash & Merge via Cloudflare Edge Bridge.',
        }),
      });

      if (createRes.ok) {
        const created = (await createRes.json().catch(() => null)) as GitHubPullSummary | null;
        if (typeof created?.number === 'number' && created.number > 0) {
          pr = {
            number: created.number,
            url:
              typeof created.html_url === 'string'
                ? created.html_url
                : `https://github.com/${owner}/${repo}/pull/${created.number}`,
          };
        }
      } else if (createRes.status === 422) {
        // Recover if a PR was created concurrently between list and create
        pr = await findOpenPullRequest(repoApiBase, owner, baseBranch, targetBranch, readHeaders);
        if (!pr) {
          const errBody = await createRes.text().catch(() => '');
          return {
            status: 'ERROR',
            changedFileCount,
            errorMessage: `Failed to create Pull Request for "${targetBranch}" -> "${baseBranch}": ${extractApiMessage(errBody) || createRes.statusText}`,
          };
        }
      } else {
        const errBody = await createRes.text().catch(() => '');
        const detail = extractApiMessage(errBody) || createRes.statusText;
        const classified = classifyGitHubError(
          new Error(`GitHub REST create PR HTTP error ${createRes.status}: ${detail}`),
          { repo: repoSlug, branch: baseBranch }
        );
        return {
          status: 'ERROR',
          changedFileCount,
          errorMessage: classified.message,
        };
      }
    }

    if (!pr) {
      return {
        status: 'ERROR',
        changedFileCount,
        errorMessage: `Unable to resolve Pull Request number for "${targetBranch}" -> "${baseBranch}".`,
      };
    }

    const pullRequestUrl = pr.url || `https://github.com/${owner}/${repo}/pull/${pr.number}`;

    // 5. Execute Squash & Merge
    const mergePayload: Record<string, string> = { merge_method: 'squash' };
    if (customTitle) {
      mergePayload.commit_title = customTitle;
    }

    const mergeRes = await fetch(`${repoApiBase}/pulls/${pr.number}/merge`, {
      method: 'PUT',
      headers: writeHeaders,
      body: JSON.stringify(mergePayload),
    });

    if (mergeRes.status === 405 || mergeRes.status === 409) {
      const errBody = await mergeRes.text().catch(() => '');
      const detail = extractApiMessage(errBody) || 'Pull Request is not mergeable or has conflicts.';
      return {
        status: 'GIT_CONFLICT',
        pullRequestNumber: pr.number,
        pullRequestUrl,
        changedFileCount,
        errorMessage: `Merge conflict on PR #${pr.number}: ${detail}`,
      };
    }

    if (!mergeRes.ok) {
      const errBody = await mergeRes.text().catch(() => '');
      const detail = extractApiMessage(errBody) || mergeRes.statusText;
      const classified = classifyGitHubError(
        new Error(`GitHub REST merge PR HTTP error ${mergeRes.status}: ${detail}`),
        { repo: repoSlug, branch: baseBranch }
      );
      return {
        status: 'ERROR',
        pullRequestNumber: pr.number,
        pullRequestUrl,
        changedFileCount,
        errorMessage: classified.message,
      };
    }

    const mergeData = (await mergeRes.json().catch(() => null)) as { sha?: unknown } | null;
    const mergeCommitOid =
      typeof mergeData?.sha === 'string' && mergeData.sha.trim() ? mergeData.sha.trim() : undefined;

    // 6. Delete feature branch ref unless explicitly disabled
    let branchDeleted = false;
    if (req.deleteBranch !== false) {
      try {
        const delUrl = `${repoApiBase}/git/refs/heads/${encodeBranchPath(targetBranch)}`;
        const delRes = await fetch(delUrl, { method: 'DELETE', headers: readHeaders });
        if (delRes.ok || delRes.status === 404 || delRes.status === 422) {
          branchDeleted = true;
        }
      } catch {
        // Non-fatal: the PR is already merged on GitHub.
        branchDeleted = false;
      }
    }

    return {
      status: 'MERGED',
      mergeCommitOid,
      pullRequestNumber: pr.number,
      pullRequestUrl,
      changedFileCount,
      branchDeleted,
    };
  } catch (err: any) {
    const classified = classifyGitHubError(err, { repo: repoSlug, branch: targetBranch });
    return {
      status: 'ERROR',
      errorMessage: classified.message || 'Unexpected error during branch merge.',
    };
  }
}

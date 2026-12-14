/**
 * Module: mergerPullRequest.ts
 * GitHub Pull Request lookup/creation (with 422 concurrent recovery and PR permission
 * fallback detection) plus feature-branch ref deletion for POST /api/merge.
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import type { WorkerMergeResponse } from '../types';
import { classifyGitHubError } from '../utils/github';
import { encodeBranchPath, extractGithubApiMessage } from '../utils/githubRest';
import { isPullRequestPermissionError } from './mergerDirectSquash';

export interface GitHubPullSummary {
  number?: unknown;
  html_url?: unknown;
}

export class PullRequestApiError extends Error {
  readonly status: number;
  readonly detail: string;
  constructor(status: number, detail: string, operationLabel: string) {
    super(`GitHub REST ${operationLabel} HTTP error ${status}: ${detail}`);
    this.name = 'PullRequestApiError';
    this.status = status;
    this.detail = detail;
  }
}

export async function deleteBranchRef(
  repoApiBase: string,
  targetBranch: string,
  readHeaders: Record<string, string>,
): Promise<boolean> {
  try {
    const delUrl = `${repoApiBase}/git/refs/heads/${encodeBranchPath(targetBranch)}`;
    const delRes = await fetch(delUrl, {
      method: 'DELETE',
      headers: readHeaders,
    });
    if (delRes.ok || delRes.status === 404 || delRes.status === 422) {
      return true;
    }
  } catch {
    // Non-fatal: the merge already succeeded on GitHub.
  }
  return false;
}

export async function findOpenPullRequest(
  repoApiBase: string,
  owner: string,
  baseBranch: string,
  targetBranch: string,
  headers: Record<string, string>,
): Promise<{ number: number; url: string } | null> {
  const listUrl =
    `${repoApiBase}/pulls?state=open&head=${encodeURIComponent(`${owner}:${targetBranch}`)}` +
    `&base=${encodeURIComponent(baseBranch)}&per_page=10`;
  const res = await fetch(listUrl, { method: 'GET', headers });
  if (!res.ok) {
    const text = await res.text().catch(() => '');
    throw new PullRequestApiError(res.status, extractGithubApiMessage(text) || res.statusText, 'list pulls');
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

export interface FindOrCreatePrParams {
  repoApiBase: string;
  owner: string;
  repo: string;
  repoSlug: string;
  baseBranch: string;
  targetBranch: string;
  effectiveTitle: string;
  changedFileCount: number;
  readHeaders: Record<string, string>;
  writeHeaders: Record<string, string>;
}

export type FindOrCreatePrResult =
  | { ok: true; pr: { number: number; url: string } }
  | { ok: false; permissionFallback: true; prErrorMessage: string }
  | { ok: false; permissionFallback: false; response: WorkerMergeResponse };

export async function findOrCreatePullRequest(params: FindOrCreatePrParams): Promise<FindOrCreatePrResult> {
  const {
    repoApiBase,
    owner,
    repo,
    repoSlug,
    baseBranch,
    targetBranch,
    effectiveTitle,
    changedFileCount,
    readHeaders,
    writeHeaders,
  } = params;

  let pr: { number: number; url: string } | null = null;
  try {
    pr = await findOpenPullRequest(repoApiBase, owner, baseBranch, targetBranch, readHeaders);
  } catch (listErr: any) {
    if (listErr instanceof PullRequestApiError && isPullRequestPermissionError(listErr.status, listErr.detail)) {
      const classified = classifyGitHubError(listErr, {
        repo: repoSlug,
        branch: baseBranch,
        operation: 'pull_request',
      });
      return { ok: false, permissionFallback: true, prErrorMessage: classified.message };
    }
    throw listErr;
  }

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
          ok: false,
          permissionFallback: false,
          response: {
            status: 'ERROR',
            changedFileCount,
            errorMessage: `Failed to create Pull Request for "${targetBranch}" -> "${baseBranch}": ${extractGithubApiMessage(errBody) || createRes.statusText}`,
          },
        };
      }
    } else {
      const errBody = await createRes.text().catch(() => '');
      const detail = extractGithubApiMessage(errBody) || createRes.statusText;
      const classified = classifyGitHubError(
        new Error(`GitHub REST create PR HTTP error ${createRes.status}: ${detail}`),
        { repo: repoSlug, branch: baseBranch, operation: 'pull_request' },
      );
      if (isPullRequestPermissionError(createRes.status, detail)) {
        return { ok: false, permissionFallback: true, prErrorMessage: classified.message };
      }
      return {
        ok: false,
        permissionFallback: false,
        response: {
          status: 'ERROR',
          changedFileCount,
          errorMessage: classified.message,
        },
      };
    }
  }

  if (!pr) {
    return {
      ok: false,
      permissionFallback: false,
      response: {
        status: 'ERROR',
        changedFileCount,
        errorMessage: `Unable to resolve Pull Request number for "${targetBranch}" -> "${baseBranch}".`,
      },
    };
  }

  return { ok: true, pr };
}

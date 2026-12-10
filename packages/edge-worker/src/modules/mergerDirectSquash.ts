/**
 * Module: mergerDirectSquash.ts
 * Contents-only direct squash fallback for POST /api/merge when the Worker's PAT
 * lacks "Pull requests: Read and write" (HTTP 403) and targetBranch is strictly
 * ahead of baseBranch (behind_by === 0).
 *
 * Uses GitHub Git Data API (POST /git/commits + non-forced PATCH /git/refs/heads)
 * so concurrent commits on baseBranch are never overwritten.
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import type { WorkerMergeResponse } from "../types";
import { classifyGitHubError } from "../utils/github";
import {
  isRateLimitBody,
  isAuthFailureBody,
  isWorkflowAuthFailure,
} from "../utils/githubError";
import { encodeBranchPath, extractGithubApiMessage } from "../utils/githubRest";

const OID_REGEX = /^[0-9a-f]{40}$/i;

export interface DirectSquashCompareMeta {
  status?: string;
  behindBy?: number;
  aheadBy?: number;
  baseHeadOid?: string;
  targetHeadOid?: string;
  targetTreeSha?: string;
}

export interface DirectSquashParams {
  repoApiBase: string;
  repoSlug: string;
  baseBranch: string;
  targetBranch: string;
  effectiveTitle: string;
  changedFileCount: number;
  deleteBranch: boolean;
  readHeaders: Record<string, string>;
  writeHeaders: Record<string, string>;
  compareMeta: DirectSquashCompareMeta;
  prErrorMessage: string;
  deleteBranchRef: (
    repoApiBase: string,
    targetBranch: string,
    readHeaders: Record<string, string>,
  ) => Promise<boolean>;
}

/**
 * Returns true when a Pull Request REST call failed specifically due to missing
 * PAT/integration Pull Request permissions (not rate limits or branch rules).
 */
export function isPullRequestPermissionError(
  status: number,
  detail: string,
): boolean {
  if (status !== 403) return false;
  const lower = (detail || "").toLowerCase();
  if (lower.includes("rate limit") || lower.includes("abuse detection"))
    return false;
  if (lower.includes("protected branch") || lower.includes("repository rule"))
    return false;
  return (
    lower.includes("resource not accessible by personal access token") ||
    lower.includes("resource not accessible by integration") ||
    lower.includes("insufficient_scopes") ||
    lower.includes("must have") ||
    lower.includes("forbidden") ||
    lower.length === 0
  );
}

async function fetchBranchRefOid(
  repoApiBase: string,
  branch: string,
  headers: Record<string, string>,
): Promise<
  { ok: true; oid: string } | { ok: false; status: number; detail: string }
> {
  const res = await fetch(
    `${repoApiBase}/git/ref/heads/${encodeBranchPath(branch)}`,
    {
      method: "GET",
      headers,
    },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return {
      ok: false,
      status: res.status,
      detail: extractGithubApiMessage(body) || res.statusText,
    };
  }
  const data = (await res.json().catch(() => null)) as {
    object?: { sha?: unknown };
  } | null;
  const oid =
    typeof data?.object?.sha === "string"
      ? data.object.sha.trim().toLowerCase()
      : "";
  if (!OID_REGEX.test(oid)) {
    return {
      ok: false,
      status: 502,
      detail: "GitHub ref response did not contain a valid 40-char commit SHA.",
    };
  }
  return { ok: true, oid };
}

async function fetchCommitTreeSha(
  repoApiBase: string,
  commitOid: string,
  headers: Record<string, string>,
): Promise<
  { ok: true; treeSha: string } | { ok: false; status: number; detail: string }
> {
  const res = await fetch(
    `${repoApiBase}/git/commits/${encodeURIComponent(commitOid)}`,
    {
      method: "GET",
      headers,
    },
  );
  if (!res.ok) {
    const body = await res.text().catch(() => "");
    return {
      ok: false,
      status: res.status,
      detail: extractGithubApiMessage(body) || res.statusText,
    };
  }
  const data = (await res.json().catch(() => null)) as {
    tree?: { sha?: unknown };
  } | null;
  const treeSha =
    typeof data?.tree?.sha === "string"
      ? data.tree.sha.trim().toLowerCase()
      : "";
  if (!OID_REGEX.test(treeSha)) {
    return {
      ok: false,
      status: 502,
      detail: "GitHub commit response did not contain a valid tree SHA.",
    };
  }
  return { ok: true, treeSha };
}

/**
 * Safely squashes `targetBranch` onto `baseBranch` using only `Contents: Read and write`
 * when `targetBranch` is strictly ahead of `baseBranch` (behind_by === 0).
 */
export async function executeDirectSquashFallback(
  params: DirectSquashParams,
): Promise<WorkerMergeResponse> {
  const {
    repoApiBase,
    repoSlug,
    baseBranch,
    targetBranch,
    effectiveTitle,
    changedFileCount,
    deleteBranch,
    readHeaders,
    writeHeaders,
    compareMeta,
    prErrorMessage,
    deleteBranchRef,
  } = params;

  const isStrictlyAhead =
    compareMeta.status === "ahead" &&
    typeof compareMeta.behindBy === "number" &&
    compareMeta.behindBy === 0;

  if (!isStrictlyAhead) {
    const behindCount =
      typeof compareMeta.behindBy === "number" && compareMeta.behindBy > 0
        ? ` (${baseBranch} is ahead by ${compareMeta.behindBy} commit(s))`
        : "";
    return {
      status: "GIT_CONFLICT",
      changedFileCount,
      errorMessage:
        `PR creation was denied by token permissions and Contents-only direct squash cannot fast-forward safely because "${targetBranch}" is not strictly ahead of "${baseBranch}"${behindCount}. ` +
        `Grant "Pull requests: Read and write" on GITHUB_PAT or merge on GitHub.`,
    };
  }

  // 1. Confirm live baseBranch HEAD still matches compare base_commit
  const liveBase = await fetchBranchRefOid(
    repoApiBase,
    baseBranch,
    readHeaders,
  );
  if (!liveBase.ok) {
    return {
      status: "ERROR",
      changedFileCount,
      errorMessage: `${prErrorMessage} (Direct squash fallback failed reading "${baseBranch}" ref: ${liveBase.detail})`,
    };
  }

  const baseHeadOid = liveBase.oid;
  if (
    compareMeta.baseHeadOid &&
    compareMeta.baseHeadOid.toLowerCase() !== baseHeadOid
  ) {
    return {
      status: "GIT_CONFLICT",
      changedFileCount,
      errorMessage: `Branch "${baseBranch}" moved concurrently during direct squash fallback (expected ${compareMeta.baseHeadOid.slice(0, 7)}, live HEAD is ${baseHeadOid.slice(0, 7)}). Retry Merge.`,
    };
  }

  // 2. Resolve targetBranch tip tree SHA (prefer live target ref if compare did not supply tip tree)
  let targetTreeSha =
    compareMeta.targetTreeSha && OID_REGEX.test(compareMeta.targetTreeSha)
      ? compareMeta.targetTreeSha.toLowerCase()
      : "";

  if (!targetTreeSha) {
    let targetHeadOid =
      compareMeta.targetHeadOid && OID_REGEX.test(compareMeta.targetHeadOid)
        ? compareMeta.targetHeadOid.toLowerCase()
        : "";
    if (!targetHeadOid) {
      const liveTarget = await fetchBranchRefOid(
        repoApiBase,
        targetBranch,
        readHeaders,
      );
      if (!liveTarget.ok) {
        return {
          status: "ERROR",
          changedFileCount,
          errorMessage: `${prErrorMessage} (Direct squash fallback failed reading "${targetBranch}" ref: ${liveTarget.detail})`,
        };
      }
      targetHeadOid = liveTarget.oid;
    }

    const commitInfo = await fetchCommitTreeSha(
      repoApiBase,
      targetHeadOid,
      readHeaders,
    );
    if (!commitInfo.ok) {
      return {
        status: "ERROR",
        changedFileCount,
        errorMessage: `${prErrorMessage} (Direct squash fallback failed reading commit tree: ${commitInfo.detail})`,
      };
    }
    targetTreeSha = commitInfo.treeSha;
  }

  // 3. Create single squashed commit on top of baseHeadOid
  const commitMessage = `${effectiveTitle}\n\nSquashed "${targetBranch}" into "${baseBranch}" via Cloudflare Edge Bridge (Contents-only direct squash).`;
  const createCommitRes = await fetch(`${repoApiBase}/git/commits`, {
    method: "POST",
    headers: writeHeaders,
    body: JSON.stringify({
      message: commitMessage,
      tree: targetTreeSha,
      parents: [baseHeadOid],
    }),
  });

  if (!createCommitRes.ok) {
    const errBody = await createCommitRes.text().catch(() => "");
    const detail =
      extractGithubApiMessage(errBody) || createCommitRes.statusText;
    const classified = classifyGitHubError(
      new Error(
        `GitHub REST create commit HTTP error ${createCommitRes.status}: ${detail}`,
      ),
      { repo: repoSlug, branch: baseBranch },
    );
    return {
      status: "ERROR",
      changedFileCount,
      errorMessage: `${prErrorMessage} (Direct squash fallback failed: ${classified.message})`,
    };
  }

  const createdCommit = (await createCommitRes.json().catch(() => null)) as {
    sha?: unknown;
  } | null;
  const newCommitOid =
    typeof createdCommit?.sha === "string"
      ? createdCommit.sha.trim().toLowerCase()
      : "";
  if (!OID_REGEX.test(newCommitOid)) {
    return {
      status: "ERROR",
      changedFileCount,
      errorMessage:
        "Direct squash commit did not return a valid 40-char commit SHA.",
    };
  }

  // 4. Strictly fast-forward baseBranch ref (force: false)
  const refUpdateRes = await fetch(
    `${repoApiBase}/git/refs/heads/${encodeBranchPath(baseBranch)}`,
    {
      method: "PATCH",
      headers: writeHeaders,
      body: JSON.stringify({
        sha: newCommitOid,
        force: false,
      }),
    },
  );

  if (!refUpdateRes.ok) {
    const errBody = await refUpdateRes.text().catch(() => "");
    const detail = extractGithubApiMessage(errBody) || refUpdateRes.statusText;
    if (refUpdateRes.status === 422 && /not a fast forward/i.test(detail)) {
      return {
        status: "GIT_CONFLICT",
        changedFileCount,
        errorMessage: `Branch "${baseBranch}" moved concurrently while fast-forwarding the direct squash commit. Retry Merge.`,
      };
    }
    if (
      (refUpdateRes.status === 403 &&
        !isRateLimitBody(detail) &&
        !isAuthFailureBody(detail) &&
        !isWorkflowAuthFailure(detail)) ||
      (refUpdateRes.status === 422 &&
        /protect|rule|pull request|required status/i.test(detail))
    ) {
      return {
        status: "ERROR",
        changedFileCount,
        errorMessage: `Direct squash onto "${baseBranch}" was blocked by branch protection (${detail}), and PR creation failed because the Worker's GITHUB_PAT lacks "Pull requests: Read and write" permission for "${repoSlug}".`,
      };
    }
    const classified = classifyGitHubError(
      new Error(
        `GitHub REST fast-forward ref HTTP error ${refUpdateRes.status}: ${detail}`,
      ),
      { repo: repoSlug, branch: baseBranch },
    );
    return {
      status: "ERROR",
      changedFileCount,
      errorMessage: classified.message,
    };
  }

  // 5. Clean up feature branch ref unless explicitly disabled
  const branchDeleted = deleteBranch
    ? await deleteBranchRef(repoApiBase, targetBranch, readHeaders)
    : false;

  return {
    status: "MERGED",
    mergeMethod: "direct_squash",
    mergeCommitOid: newCommitOid,
    changedFileCount,
    branchDeleted,
  };
}

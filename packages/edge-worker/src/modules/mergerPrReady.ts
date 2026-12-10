/**
 * Module: mergerPrReady.ts
 * Executes PR Squash & Merge with bounded readiness polling for GitHub's
 * asynchronous mergeability computation (`mergeable === null` / `unknown`),
 * distinguishing genuine conflicts (`dirty` / `mergeable === false`) from
 * transient processing or pending required checks (`MERGE_PENDING`).
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import type { WorkerMergeResponse } from "../types";
import { classifyGitHubError } from "../utils/github";
import { extractGithubApiMessage } from "../utils/githubRest";

/** Escalating backoff delays (~7.2s total) keeping well within Worker limits. */
export const DEFAULT_MERGE_RETRY_DELAYS_MS: readonly number[] = [
  1_200, 1_500, 2_000, 2_500,
];
export const DEFAULT_MERGE_RETRY_AFTER_MS = 4_000;
export const BLOCKED_MERGE_RETRY_AFTER_MS = 5_000;

export interface MergeRetryOptions {
  retryDelaysMs?: readonly number[];
  sleep?: (ms: number) => Promise<void>;
}

export interface ExecutePrMergeParams {
  repoApiBase: string;
  repoSlug: string;
  baseBranch: string;
  prNumber: number;
  pullRequestUrl: string;
  changedFileCount: number;
  commitTitle?: string;
  readHeaders: Record<string, string>;
  writeHeaders: Record<string, string>;
  options?: MergeRetryOptions;
}

export type ExecutePrMergeResult =
  | {
      ok: true;
      mergeCommitOid?: string;
      waitAttempts: number;
    }
  | {
      ok: false;
      response: WorkerMergeResponse;
    };

interface GitHubPrReadinessPayload {
  mergeable?: unknown;
  mergeable_state?: unknown;
  draft?: unknown;
}

const TRANSIENT_BRANCH_MODIFIED_RX =
  /head branch was modified|base branch was modified|mergeability|not mergeable yet|try the merge again/i;

const REQUIRED_CHECK_OR_PROTECTION_RX =
  /required status check|status check|branch protection|review is required|reviews? required/i;

function defaultSleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function isTransientMergeRetryDetail(detail: string): boolean {
  return TRANSIENT_BRANCH_MODIFIED_RX.test(detail || "");
}

async function attemptPrSquashMerge(
  repoApiBase: string,
  prNumber: number,
  writeHeaders: Record<string, string>,
  mergePayload: Record<string, string>,
): Promise<Response> {
  return fetch(`${repoApiBase}/pulls/${prNumber}/merge`, {
    method: "PUT",
    headers: writeHeaders,
    body: JSON.stringify(mergePayload),
  });
}

async function fetchPrReadiness(
  repoApiBase: string,
  prNumber: number,
  readHeaders: Record<string, string>,
): Promise<
  | {
      ok: true;
      mergeable: boolean | null;
      mergeableState: string;
      isDraft: boolean;
    }
  | { ok: false }
> {
  try {
    const res = await fetch(`${repoApiBase}/pulls/${prNumber}`, {
      method: "GET",
      headers: readHeaders,
    });
    if (!res.ok) return { ok: false };
    const data = (await res
      .json()
      .catch(() => null)) as GitHubPrReadinessPayload | null;
    if (!data || typeof data !== "object") return { ok: false };
    const mergeable =
      typeof data.mergeable === "boolean" ? data.mergeable : null;
    const mergeableState =
      typeof data.mergeable_state === "string"
        ? data.mergeable_state.trim().toLowerCase()
        : "";
    const isDraft = data.draft === true || mergeableState === "draft";
    return { ok: true, mergeable, mergeableState, isDraft };
  } catch {
    return { ok: false };
  }
}

function buildErrorResponse(
  res: Response,
  errBody: string,
  params: ExecutePrMergeParams,
): WorkerMergeResponse {
  const detail = extractGithubApiMessage(errBody) || res.statusText;
  const classified = classifyGitHubError(
    new Error(`GitHub REST merge PR HTTP error ${res.status}: ${detail}`),
    {
      repo: params.repoSlug,
      branch: params.baseBranch,
      operation: "pull_request",
    },
  );
  return {
    status: "ERROR",
    pullRequestNumber: params.prNumber,
    pullRequestUrl: params.pullRequestUrl,
    changedFileCount: params.changedFileCount,
    errorMessage: classified.message,
  };
}

function buildConflictResponse(
  params: ExecutePrMergeParams,
  detail: string,
  waitAttempts: number,
  mergeableState?: string,
): WorkerMergeResponse {
  return {
    status: "GIT_CONFLICT",
    pullRequestNumber: params.prNumber,
    pullRequestUrl: params.pullRequestUrl,
    changedFileCount: params.changedFileCount,
    retryable: false,
    ...(mergeableState ? { mergeableState } : {}),
    ...(waitAttempts > 0 ? { waitAttempts } : {}),
    errorMessage: `Merge conflict on PR #${params.prNumber}: ${detail}`,
  };
}

function buildPendingStateResponse(
  params: ExecutePrMergeParams,
  mergeableState: string,
  detail: string,
  waitAttempts: number,
): WorkerMergeResponse {
  let errorMessage: string;
  let retryable = true;
  let retryAfterMs: number | undefined = DEFAULT_MERGE_RETRY_AFTER_MS;

  if (mergeableState === "draft") {
    errorMessage = `PR #${params.prNumber} is still a draft on GitHub — mark it ready for review before merging.`;
    retryable = false;
    retryAfterMs = undefined;
  } else if (mergeableState === "blocked") {
    errorMessage = `PR #${params.prNumber} is waiting on required GitHub checks or branch protection (${detail}). Wait for checks to finish and click Merge again.`;
    retryAfterMs = BLOCKED_MERGE_RETRY_AFTER_MS;
  } else if (mergeableState === "behind") {
    errorMessage = `PR #${params.prNumber} is behind "${params.baseBranch}" and requires an update before merging (${detail}).`;
    retryAfterMs = undefined;
  } else {
    errorMessage = `GitHub is still processing PR #${params.prNumber} (computing mergeability). Wait a few seconds and click Merge again.`;
  }

  return {
    status: "MERGE_PENDING",
    pullRequestNumber: params.prNumber,
    pullRequestUrl: params.pullRequestUrl,
    changedFileCount: params.changedFileCount,
    mergeableState,
    retryable,
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(waitAttempts > 0 ? { waitAttempts } : {}),
    errorMessage,
  };
}

/**
 * Attempts PR Squash & Merge on the fast path first. Only if GitHub responds
 * with HTTP 405/409 does it inspect `GET /pulls/{n}` and wait across a bounded
 * backoff schedule when GitHub is still computing mergeability.
 */
export async function executePrSquashMergeWithRetry(
  params: ExecutePrMergeParams,
): Promise<ExecutePrMergeResult> {
  const retryDelaysMs =
    params.options?.retryDelaysMs ?? DEFAULT_MERGE_RETRY_DELAYS_MS;
  const sleep = params.options?.sleep ?? defaultSleep;

  const mergePayload: Record<string, string> = { merge_method: "squash" };
  if (params.commitTitle) {
    mergePayload.commit_title = params.commitTitle;
  }

  const parseSuccessOid = async (
    res: Response,
  ): Promise<string | undefined> => {
    const mergeData = (await res.json().catch(() => null)) as {
      sha?: unknown;
    } | null;
    return typeof mergeData?.sha === "string" && mergeData.sha.trim()
      ? mergeData.sha.trim()
      : undefined;
  };

  // Fast path: attempt merge immediately with zero extra subrequests.
  const initialRes = await attemptPrSquashMerge(
    params.repoApiBase,
    params.prNumber,
    params.writeHeaders,
    mergePayload,
  );

  if (initialRes.ok) {
    return {
      ok: true,
      mergeCommitOid: await parseSuccessOid(initialRes),
      waitAttempts: 0,
    };
  }

  if (initialRes.status !== 405 && initialRes.status !== 409) {
    const errBody = await initialRes.text().catch(() => "");
    return {
      ok: false,
      response: buildErrorResponse(initialRes, errBody, params),
    };
  }

  const initialErrBody = await initialRes.text().catch(() => "");
  let lastDetail =
    extractGithubApiMessage(initialErrBody) ||
    "Pull Request is not mergeable or has conflicts.";
  let waitAttempts = 0;

  for (let pollIndex = 0; pollIndex <= retryDelaysMs.length; pollIndex++) {
    const readiness = await fetchPrReadiness(
      params.repoApiBase,
      params.prNumber,
      params.readHeaders,
    );

    if (!readiness.ok) {
      if (
        isTransientMergeRetryDetail(lastDetail) &&
        pollIndex < retryDelaysMs.length
      ) {
        await sleep(retryDelaysMs[pollIndex]);
        waitAttempts += 1;
        const retryRes = await attemptPrSquashMerge(
          params.repoApiBase,
          params.prNumber,
          params.writeHeaders,
          mergePayload,
        );
        if (retryRes.ok) {
          return {
            ok: true,
            mergeCommitOid: await parseSuccessOid(retryRes),
            waitAttempts,
          };
        }
        if (retryRes.status !== 405 && retryRes.status !== 409) {
          const errBody = await retryRes.text().catch(() => "");
          return {
            ok: false,
            response: buildErrorResponse(retryRes, errBody, params),
          };
        }
        const retryErrBody = await retryRes.text().catch(() => "");
        lastDetail = extractGithubApiMessage(retryErrBody) || lastDetail;
        continue;
      }

      if (isTransientMergeRetryDetail(lastDetail)) {
        return {
          ok: false,
          response: buildPendingStateResponse(
            params,
            "unknown",
            lastDetail,
            waitAttempts,
          ),
        };
      }
      return {
        ok: false,
        response: buildConflictResponse(params, lastDetail, waitAttempts),
      };
    }

    // Confirmed conflict: fail fast without wasting retries.
    if (readiness.mergeable === false || readiness.mergeableState === "dirty") {
      return {
        ok: false,
        response: buildConflictResponse(
          params,
          lastDetail,
          waitAttempts,
          readiness.mergeableState || "dirty",
        ),
      };
    }

    // Non-transient PR gate (draft / required checks / branch behind): surface actionable pending warning immediately.
    if (
      readiness.isDraft ||
      readiness.mergeableState === "blocked" ||
      readiness.mergeableState === "behind"
    ) {
      const stateKey = readiness.isDraft ? "draft" : readiness.mergeableState;
      return {
        ok: false,
        response: buildPendingStateResponse(
          params,
          stateKey,
          lastDetail,
          waitAttempts,
        ),
      };
    }

    // GitHub reports mergeable === true: re-attempt Squash & Merge now.
    if (readiness.mergeable === true) {
      const retryRes = await attemptPrSquashMerge(
        params.repoApiBase,
        params.prNumber,
        params.writeHeaders,
        mergePayload,
      );
      if (retryRes.ok) {
        return {
          ok: true,
          mergeCommitOid: await parseSuccessOid(retryRes),
          waitAttempts,
        };
      }
      if (retryRes.status !== 405 && retryRes.status !== 409) {
        const errBody = await retryRes.text().catch(() => "");
        return {
          ok: false,
          response: buildErrorResponse(retryRes, errBody, params),
        };
      }

      const retryErrBody = await retryRes.text().catch(() => "");
      lastDetail = extractGithubApiMessage(retryErrBody) || lastDetail;

      if (
        isTransientMergeRetryDetail(lastDetail) &&
        pollIndex < retryDelaysMs.length
      ) {
        await sleep(retryDelaysMs[pollIndex]);
        waitAttempts += 1;
        continue;
      }
      if (isTransientMergeRetryDetail(lastDetail)) {
        return {
          ok: false,
          response: buildPendingStateResponse(
            params,
            readiness.mergeableState || "unknown",
            lastDetail,
            waitAttempts,
          ),
        };
      }
      if (REQUIRED_CHECK_OR_PROTECTION_RX.test(lastDetail)) {
        return {
          ok: false,
          response: buildPendingStateResponse(
            params,
            "blocked",
            lastDetail,
            waitAttempts,
          ),
        };
      }
      return {
        ok: false,
        response: buildConflictResponse(
          params,
          lastDetail,
          waitAttempts,
          readiness.mergeableState || undefined,
        ),
      };
    }

    // mergeable === null / mergeable_state === 'unknown': GitHub is still computing mergeability.
    if (pollIndex < retryDelaysMs.length) {
      await sleep(retryDelaysMs[pollIndex]);
      waitAttempts += 1;
      continue;
    }

    return {
      ok: false,
      response: buildPendingStateResponse(
        params,
        readiness.mergeableState || "unknown",
        lastDetail,
        waitAttempts,
      ),
    };
  }

  return {
    ok: false,
    response: buildPendingStateResponse(
      params,
      "unknown",
      lastDetail,
      waitAttempts,
    ),
  };
}

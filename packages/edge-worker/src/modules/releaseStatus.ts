/**
 * Module: releaseStatus.ts
 * Implements POST /api/release-status: inspects the latest GitHub Actions
 * release-and-deploy workflow run and returns it alongside the live Edge Worker
 * version so the self-hosting HUD can monitor post-merge deployment progress.
 *
 * Security:
 * - Strictly validates repo owner/name, branch, workflow filename, and commit SHA.
 * - Keeps GITHUB_PAT strictly server-side; falls back to unauthenticated read on
 *   public repos if a Fine-grained PAT lacks Actions: Read, and degrades cleanly
 *   while still returning `workerVersion`.
 * - Validates returned workflow HTML URLs to the https://github.com/ origin.
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import type {
  WorkerReleaseStatusRequest,
  WorkerReleaseStatusResponse,
  WorkflowRunSummary,
} from "../types";
import { parseRepoOwner } from "../utils/github";
import { isRateLimitBody } from "../utils/githubError";
import {
  SAFE_REPO_SEGMENT_PATTERN,
  normalizeBranchName,
  isValidBranchName,
  encodeBranchPath,
  buildGithubRestHeaders,
  extractGithubApiMessage,
} from "../utils/githubRest";

const SAFE_WORKFLOW_FILE_PATTERN = /^[a-zA-Z0-9._-]+\.ya?ml$/;
const SAFE_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const DEFAULT_BRANCH = "main";
const DEFAULT_WORKFLOW_FILE = "release-and-deploy.yml";
const PUBLISHED_USERSCRIPT_PATH = "gemini-bridge.user.js";

interface RawWorkflowRun {
  id?: unknown;
  status?: unknown;
  conclusion?: unknown;
  head_sha?: unknown;
  html_url?: unknown;
  created_at?: unknown;
  updated_at?: unknown;
}

interface RawWorkflowJobStep {
  name?: unknown;
  conclusion?: unknown;
}

interface RawWorkflowJob {
  name?: unknown;
  conclusion?: unknown;
  steps?: RawWorkflowJobStep[];
}

function sanitizeGithubHtmlUrl(rawUrl: unknown): string {
  if (typeof rawUrl !== "string") return "";
  const trimmed = rawUrl.trim();
  if (!trimmed) return "";
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === "https:" && parsed.hostname === "github.com") {
      return parsed.toString();
    }
  } catch {
    // Reject malformed URLs
  }
  return "";
}

function isFailureConclusion(conclusion: string | null): boolean {
  return (
    conclusion === "failure" ||
    conclusion === "timed_out" ||
    conclusion === "cancelled"
  );
}

export function selectRelevantRun(
  runs: RawWorkflowRun[],
  headSha?: string,
): RawWorkflowRun | null {
  if (!Array.isArray(runs) || runs.length === 0) return null;
  if (headSha) {
    const normalized = headSha.toLowerCase();
    const exactMatch = runs.find(
      (r) =>
        typeof r?.head_sha === "string" &&
        r.head_sha.toLowerCase().startsWith(normalized),
    );
    return exactMatch || null;
  }
  return runs[0] || null;
}

async function fetchFailedStepName(
  repoApiBase: string,
  runId: number,
  headers: Record<string, string>,
): Promise<string | undefined> {
  try {
    const res = await fetch(
      `${repoApiBase}/actions/runs/${runId}/jobs?per_page=10`,
      {
        method: "GET",
        headers,
      },
    );
    if (!res.ok) return undefined;
    const data = (await res.json().catch(() => null)) as {
      jobs?: RawWorkflowJob[];
    } | null;
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    for (const job of jobs) {
      const steps = Array.isArray(job?.steps) ? job.steps : [];
      const failedStep = steps.find(
        (s) =>
          typeof s?.conclusion === "string" &&
          isFailureConclusion(s.conclusion) &&
          typeof s?.name === "string" &&
          s.name.trim(),
      );
      if (failedStep && typeof failedStep.name === "string") {
        return failedStep.name.trim().slice(0, 120);
      }
      if (
        typeof job?.conclusion === "string" &&
        isFailureConclusion(job.conclusion) &&
        typeof job?.name === "string" &&
        job.name.trim()
      ) {
        return job.name.trim().slice(0, 120);
      }
    }
  } catch {
    // Non-fatal: failure step detail is best-effort
  }
  return undefined;
}

function toWorkflowRunSummary(
  raw: RawWorkflowRun,
  failedStepName?: string,
): WorkflowRunSummary | null {
  if (typeof raw?.id !== "number" || !Number.isInteger(raw.id) || raw.id <= 0) {
    return null;
  }
  const status =
    typeof raw.status === "string" && raw.status.trim()
      ? raw.status.trim()
      : "unknown";
  const conclusion =
    typeof raw.conclusion === "string" && raw.conclusion.trim()
      ? raw.conclusion.trim()
      : null;
  const headSha = typeof raw.head_sha === "string" ? raw.head_sha.trim() : "";
  const htmlUrl = sanitizeGithubHtmlUrl(raw.html_url);

  return {
    id: raw.id,
    status,
    conclusion,
    headSha,
    htmlUrl,
    ...(typeof raw.created_at === "string"
      ? { createdAt: raw.created_at }
      : {}),
    ...(typeof raw.updated_at === "string"
      ? { updatedAt: raw.updated_at }
      : {}),
    ...(failedStepName ? { failedStepName } : {}),
  };
}

function parseUserscriptHeaderVersion(source: string): string {
  const head = (source || "").slice(0, 8192);
  const block = head.match(
    /\/\/\s*==UserScript==\r?\n([\s\S]*?)\/\/\s*==\/UserScript==/,
  );
  if (!block) return "";
  const version = block[1].match(/^\/\/\s*@version\s+(\S+)\s*$/m);
  return version ? version[1].trim() : "";
}

interface PublishedScriptInfo {
  publishedScriptVersion?: string;
  publishedScriptCommitSha?: string;
}

async function fetchPublishedScriptInfo(
  owner: string,
  repo: string,
  branch: string,
  githubToken: string,
): Promise<PublishedScriptInfo> {
  const repoApiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const refUrl = `${repoApiBase}/git/ref/heads/${encodeBranchPath(branch)}`;
  try {
    let refRes = await fetch(refUrl, {
      method: "GET",
      headers: buildGithubRestHeaders(githubToken),
    });
    if (refRes.status === 403 && githubToken) {
      const rateRemaining = refRes.headers?.get?.("x-ratelimit-remaining");
      const body = await refRes.text().catch(() => "");
      const detail = extractGithubApiMessage(body);
      if (
        rateRemaining !== "0" &&
        !isRateLimitBody(detail) &&
        !isRateLimitBody(body)
      ) {
        const publicRefRes = await fetch(refUrl, {
          method: "GET",
          headers: buildGithubRestHeaders(),
        });
        if (publicRefRes.ok) {
          refRes = publicRefRes;
        }
      }
    }
    if (!refRes.ok) return {};
    const refData = (await refRes.json().catch(() => null)) as {
      object?: { sha?: unknown };
    } | null;
    const sha =
      typeof refData?.object?.sha === "string" ? refData.object.sha.trim() : "";
    if (!FULL_SHA_PATTERN.test(sha)) return {};

    // Fetch by immutable commit SHA so raw.githubusercontent.com never serves the 5-minute branch cache.
    const rawShaUrl = `https://raw.githubusercontent.com/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/${sha}/${PUBLISHED_USERSCRIPT_PATH}`;
    let scriptRes = await fetch(rawShaUrl, { method: "GET" });
    if (!scriptRes.ok && githubToken) {
      const contentsUrl = `${repoApiBase}/contents/${PUBLISHED_USERSCRIPT_PATH}?ref=${encodeURIComponent(sha)}`;
      scriptRes = await fetch(contentsUrl, {
        method: "GET",
        headers: {
          ...buildGithubRestHeaders(githubToken),
          Accept: "application/vnd.github.v3.raw",
        },
      });
    }
    if (!scriptRes.ok) {
      return { publishedScriptCommitSha: sha };
    }
    const source = await scriptRes.text().catch(() => "");
    const version = parseUserscriptHeaderVersion(source);
    return {
      publishedScriptCommitSha: sha,
      ...(version ? { publishedScriptVersion: version } : {}),
    };
  } catch {
    return {};
  }
}

export async function handleReleaseStatusRequest(
  req: WorkerReleaseStatusRequest,
  githubToken: string,
  workerVersion: string,
): Promise<WorkerReleaseStatusResponse> {
  if (!req || typeof req !== "object") {
    return {
      status: "ERROR",
      workerVersion,
      errorMessage: "Missing release-status request body.",
    };
  }

  const rawRepo = typeof req.repo === "string" ? req.repo.trim() : "";
  if (!rawRepo) {
    return {
      status: "ERROR",
      workerVersion,
      errorMessage: 'Missing required field: "repo".',
    };
  }

  let owner = "";
  let repo = "";
  try {
    ({ owner, repo } = parseRepoOwner(rawRepo));
  } catch (err: any) {
    return {
      status: "ERROR",
      workerVersion,
      errorMessage: err?.message || "Invalid repository format.",
    };
  }

  if (
    !SAFE_REPO_SEGMENT_PATTERN.test(owner) ||
    !SAFE_REPO_SEGMENT_PATTERN.test(repo)
  ) {
    return {
      status: "ERROR",
      workerVersion,
      errorMessage: `Invalid repository format "${rawRepo}". Expected "owner/repo".`,
    };
  }

  const branch =
    typeof req.branch === "string" && req.branch.trim()
      ? normalizeBranchName(req.branch)
      : DEFAULT_BRANCH;
  if (!isValidBranchName(branch)) {
    return {
      status: "ERROR",
      workerVersion,
      errorMessage: "Invalid branch name.",
    };
  }

  const workflowFile =
    typeof req.workflowFile === "string" && req.workflowFile.trim()
      ? req.workflowFile.trim()
      : DEFAULT_WORKFLOW_FILE;
  if (!SAFE_WORKFLOW_FILE_PATTERN.test(workflowFile)) {
    return {
      status: "ERROR",
      workerVersion,
      errorMessage: "Invalid workflowFile name.",
    };
  }

  const headSha =
    typeof req.headSha === "string" && req.headSha.trim()
      ? req.headSha.trim()
      : undefined;
  if (headSha && !SAFE_SHA_PATTERN.test(headSha)) {
    return {
      status: "ERROR",
      workerVersion,
      errorMessage: "Invalid headSha format.",
    };
  }

  const repoApiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const runsUrl =
    `${repoApiBase}/actions/workflows/${encodeURIComponent(workflowFile)}/runs` +
    `?branch=${encodeURIComponent(branch)}&per_page=8`;

  const includePublishedScript = req.includePublishedScript === true;
  const publishedScriptPromise = includePublishedScript
    ? fetchPublishedScriptInfo(owner, repo, branch, githubToken)
    : Promise.resolve<PublishedScriptInfo>({});

  try {
    let activeHeaders = buildGithubRestHeaders(githubToken);
    let actionsAccess: "ok" | "public_fallback" | "unavailable" = "ok";

    let res = await fetch(runsUrl, { method: "GET", headers: activeHeaders });
    if (res.status === 403) {
      const rateLimitRemaining = res.headers?.get?.("x-ratelimit-remaining");
      const errBody = await res.text().catch(() => "");
      const detail = extractGithubApiMessage(errBody);
      if (
        rateLimitRemaining === "0" ||
        isRateLimitBody(detail) ||
        isRateLimitBody(errBody)
      ) {
        const scriptInfo = await publishedScriptPromise;
        return {
          status: "OK",
          workerVersion,
          actionsAccess: "unavailable",
          run: null,
          ...scriptInfo,
          errorMessage:
            "GitHub Actions API rate limit reached — wait 30-60 seconds and retry.",
        };
      }

      if (githubToken) {
        // Fine-grained PAT without Actions: Read — retry unauthenticated for public repos
        const publicHeaders = buildGithubRestHeaders();
        const publicRes = await fetch(runsUrl, {
          method: "GET",
          headers: publicHeaders,
        });
        if (publicRes.ok) {
          res = publicRes;
          activeHeaders = publicHeaders;
          actionsAccess = "public_fallback";
        } else if (publicRes.status === 403) {
          const publicRemaining = publicRes.headers?.get?.(
            "x-ratelimit-remaining",
          );
          const publicErrBody = await publicRes.text().catch(() => "");
          const publicDetail = extractGithubApiMessage(publicErrBody);
          if (
            publicRemaining === "0" ||
            isRateLimitBody(publicDetail) ||
            isRateLimitBody(publicErrBody)
          ) {
            const scriptInfo = await publishedScriptPromise;
            return {
              status: "OK",
              workerVersion,
              actionsAccess: "unavailable",
              run: null,
              ...scriptInfo,
              errorMessage:
                "GitHub Actions API rate limit reached — wait 30-60 seconds and retry.",
            };
          }
        }
      }
    }

    if (res.status === 401 || res.status === 403) {
      const scriptInfo = await publishedScriptPromise;
      return {
        status: "OK",
        workerVersion,
        actionsAccess: "unavailable",
        run: null,
        ...scriptInfo,
        errorMessage:
          'GitHub Actions status unavailable (grant "Actions: Read" on GITHUB_PAT to track workflow steps).',
      };
    }

    if (res.status === 404) {
      const scriptInfo = await publishedScriptPromise;
      return {
        status: "OK",
        workerVersion,
        actionsAccess: "unavailable",
        run: null,
        ...scriptInfo,
        errorMessage: `Workflow "${workflowFile}" not found in ${owner}/${repo}.`,
      };
    }

    if (!res.ok) {
      const scriptInfo = await publishedScriptPromise;
      return {
        status: "OK",
        workerVersion,
        actionsAccess: "unavailable",
        run: null,
        ...scriptInfo,
        errorMessage: `GitHub Actions API returned HTTP ${res.status}.`,
      };
    }

    const payload = (await res.json().catch(() => null)) as {
      workflow_runs?: RawWorkflowRun[];
    } | null;
    const runs = Array.isArray(payload?.workflow_runs)
      ? payload.workflow_runs
      : [];
    const selected = selectRelevantRun(runs, headSha);
    if (!selected) {
      const scriptInfo = await publishedScriptPromise;
      return {
        status: "OK",
        workerVersion,
        actionsAccess,
        run: null,
        ...scriptInfo,
      };
    }

    const conclusion =
      typeof selected.conclusion === "string" && selected.conclusion.trim()
        ? selected.conclusion.trim()
        : null;
    const [failedStepName, scriptInfo] = await Promise.all([
      selected.status === "completed" &&
      isFailureConclusion(conclusion) &&
      typeof selected.id === "number" &&
      selected.id > 0
        ? fetchFailedStepName(repoApiBase, selected.id, activeHeaders)
        : Promise.resolve(undefined),
      publishedScriptPromise,
    ]);

    return {
      status: "OK",
      workerVersion,
      actionsAccess,
      run: toWorkflowRunSummary(selected, failedStepName),
      ...scriptInfo,
    };
  } catch (err: any) {
    const scriptInfo = await publishedScriptPromise.catch(() => ({}));
    return {
      status: "OK",
      workerVersion,
      actionsAccess: "unavailable",
      run: null,
      ...scriptInfo,
      errorMessage: `Failed to query GitHub Actions: ${err?.message || "Network error"}`,
    };
  }
}

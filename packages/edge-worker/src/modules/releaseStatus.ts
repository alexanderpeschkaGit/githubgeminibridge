/**
 * Module: releaseStatus.ts
 * Implements POST /api/release-status: inspects the latest GitHub Actions
 * release-and-deploy workflow run and returns it alongside the live Edge Worker
 * version so the self-hosting HUD can monitor post-merge deployment progress.
 *
 * Security:
 * - Strictly validates repo owner/name, branch, workflow filename, and commit SHA.
 * - Keeps GITHUB_PAT strictly server-side; fails closed on 403 (zero unauthenticated
 *   public retries), supports conditional If-None-Match / 304 polling, and surfaces
 *   structured rate-limit backoff while still returning `workerVersion`.
 * - Validates returned workflow HTML URLs to the https://github.com/ origin.
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import type { WorkerReleaseStatusRequest, WorkerReleaseStatusResponse, WorkflowRunSummary } from '../types';
import { parseRepoOwner } from '../utils/github';
import { githubRestFetch } from '../utils/githubClient';
import { SAFE_REPO_SEGMENT_PATTERN, normalizeBranchName, isValidBranchName } from '../utils/githubRest';
import {
  clearRepoBridgeConfigCache,
  fetchRepoBridgeConfig,
  SAFE_WORKFLOW_FILE_PATTERN,
  type BridgeRepoConfig,
} from '../utils/repoConfig';

export { clearRepoBridgeConfigCache };

const SAFE_SHA_PATTERN = /^[0-9a-f]{7,40}$/i;
const FULL_SHA_PATTERN = /^[0-9a-f]{40}$/i;
const RELEASE_VERSION_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DEFAULT_BRANCH = 'main';
const DEFAULT_WORKFLOW_FILE = 'release-and-deploy.yml';
const PUBLISHED_USERSCRIPT_ASSET_NAME = 'gemini-bridge.user.js';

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
  if (typeof rawUrl !== 'string') return '';
  const trimmed = rawUrl.trim();
  if (!trimmed) return '';
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' && parsed.hostname === 'github.com') {
      return parsed.toString();
    }
  } catch {
    // Reject malformed URLs
  }
  return '';
}

function isFailureConclusion(conclusion: string | null): boolean {
  return conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'cancelled';
}

export function selectRelevantRun(runs: RawWorkflowRun[], headSha?: string): RawWorkflowRun | null {
  if (!Array.isArray(runs) || runs.length === 0) return null;
  if (headSha) {
    const normalized = headSha.toLowerCase();
    const exactMatch = runs.find(
      (r) => typeof r?.head_sha === 'string' && r.head_sha.toLowerCase().startsWith(normalized),
    );
    return exactMatch || null;
  }
  return runs[0] || null;
}

function formatRateLimitMessage(retryAfterMs?: number): string {
  const waitSec =
    typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.ceil(retryAfterMs / 1000)
      : undefined;
  return waitSec
    ? `GitHub Actions API rate limit reached — wait ${waitSec}s and retry.`
    : 'GitHub Actions API rate limit reached — wait 30-60 seconds and retry.';
}

async function fetchFailedStepName(
  repoApiBase: string,
  runId: number,
  githubToken: string,
): Promise<string | undefined> {
  try {
    const result = await githubRestFetch(`${repoApiBase}/actions/runs/${runId}/jobs?per_page=10`, {
      token: githubToken,
    });
    if (!result.ok) return undefined;
    const data = (await result.response.json().catch(() => null)) as {
      jobs?: RawWorkflowJob[];
    } | null;
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    for (const job of jobs) {
      const steps = Array.isArray(job?.steps) ? job.steps : [];
      const failedStep = steps.find(
        (s) =>
          typeof s?.conclusion === 'string' &&
          isFailureConclusion(s.conclusion) &&
          typeof s?.name === 'string' &&
          s.name.trim(),
      );
      if (failedStep && typeof failedStep.name === 'string') {
        return failedStep.name.trim().slice(0, 120);
      }
      if (
        typeof job?.conclusion === 'string' &&
        isFailureConclusion(job.conclusion) &&
        typeof job?.name === 'string' &&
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

function toWorkflowRunSummary(raw: RawWorkflowRun, failedStepName?: string): WorkflowRunSummary | null {
  if (typeof raw?.id !== 'number' || !Number.isInteger(raw.id) || raw.id <= 0) {
    return null;
  }
  const status = typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim() : 'unknown';
  const conclusion = typeof raw.conclusion === 'string' && raw.conclusion.trim() ? raw.conclusion.trim() : null;
  const headSha = typeof raw.head_sha === 'string' ? raw.head_sha.trim() : '';
  const htmlUrl = sanitizeGithubHtmlUrl(raw.html_url);

  return {
    id: raw.id,
    status,
    conclusion,
    headSha,
    htmlUrl,
    ...(typeof raw.created_at === 'string' ? { createdAt: raw.created_at } : {}),
    ...(typeof raw.updated_at === 'string' ? { updatedAt: raw.updated_at } : {}),
    ...(failedStepName ? { failedStepName } : {}),
  };
}

interface RawGitHubReleaseAsset {
  name?: unknown;
  state?: unknown;
}

interface RawGitHubRelease {
  tag_name?: unknown;
  target_commitish?: unknown;
  draft?: unknown;
  assets?: RawGitHubReleaseAsset[];
}

interface PublishedScriptInfo {
  publishedScriptVersion?: string;
  publishedScriptCommitSha?: string;
}

async function fetchPublishedScriptInfo(
  owner: string,
  repo: string,
  githubToken: string,
): Promise<PublishedScriptInfo> {
  const repoApiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const releaseUrl = `${repoApiBase}/releases/latest`;
  try {
    const releaseResult = await githubRestFetch(releaseUrl, { token: githubToken });
    if (!releaseResult.ok) return {};
    const releaseData = (await releaseResult.response.json().catch(() => null)) as RawGitHubRelease | null;
    if (!releaseData || releaseData.draft === true) return {};

    const assets = Array.isArray(releaseData.assets) ? releaseData.assets : [];
    const hasUserscriptAsset = assets.some(
      (asset) =>
        typeof asset?.name === 'string' &&
        asset.name.trim() === PUBLISHED_USERSCRIPT_ASSET_NAME &&
        (asset.state === undefined || asset.state === 'uploaded'),
    );
    if (!hasUserscriptAsset) return {};

    const rawTag = typeof releaseData.tag_name === 'string' ? releaseData.tag_name.trim() : '';
    const version = rawTag.replace(/^v/i, '').trim();
    const targetCommitish =
      typeof releaseData.target_commitish === 'string' ? releaseData.target_commitish.trim() : '';

    return {
      ...(version && RELEASE_VERSION_PATTERN.test(version) ? { publishedScriptVersion: version } : {}),
      ...(FULL_SHA_PATTERN.test(targetCommitish) ? { publishedScriptCommitSha: targetCommitish } : {}),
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
  if (!req || typeof req !== 'object') {
    return {
      status: 'ERROR',
      workerVersion,
      errorMessage: 'Missing release-status request body.',
    };
  }

  const rawRepo = typeof req.repo === 'string' ? req.repo.trim() : '';
  if (!rawRepo) {
    return {
      status: 'ERROR',
      workerVersion,
      errorMessage: 'Missing required field: "repo".',
    };
  }

  let owner = '';
  let repo = '';
  try {
    ({ owner, repo } = parseRepoOwner(rawRepo));
  } catch (err: any) {
    return {
      status: 'ERROR',
      workerVersion,
      errorMessage: err?.message || 'Invalid repository format.',
    };
  }

  if (!SAFE_REPO_SEGMENT_PATTERN.test(owner) || !SAFE_REPO_SEGMENT_PATTERN.test(repo)) {
    return {
      status: 'ERROR',
      workerVersion,
      errorMessage: `Invalid repository format "${rawRepo}". Expected "owner/repo".`,
    };
  }

  const explicitBranch = typeof req.branch === 'string' && req.branch.trim() ? normalizeBranchName(req.branch) : '';
  if (explicitBranch && !isValidBranchName(explicitBranch)) {
    return {
      status: 'ERROR',
      workerVersion,
      errorMessage: 'Invalid branch name.',
    };
  }

  const explicitWorkflowFile =
    typeof req.workflowFile === 'string' && req.workflowFile.trim() ? req.workflowFile.trim() : '';
  if (explicitWorkflowFile && !SAFE_WORKFLOW_FILE_PATTERN.test(explicitWorkflowFile)) {
    return {
      status: 'ERROR',
      workerVersion,
      errorMessage: 'Invalid workflowFile name.',
    };
  }

  const headSha = typeof req.headSha === 'string' && req.headSha.trim() ? req.headSha.trim() : undefined;
  if (headSha && !SAFE_SHA_PATTERN.test(headSha)) {
    return {
      status: 'ERROR',
      workerVersion,
      errorMessage: 'Invalid headSha format.',
    };
  }

  let repoConfig: BridgeRepoConfig = {};
  if (!explicitBranch || !explicitWorkflowFile) {
    const cfgRes = await fetchRepoBridgeConfig(owner, repo, explicitBranch || undefined, githubToken);
    repoConfig = cfgRes.config;
  }

  const branch = explicitBranch || repoConfig.defaultBranch || DEFAULT_BRANCH;
  const workflowFile = explicitWorkflowFile || repoConfig.releaseWorkflow || DEFAULT_WORKFLOW_FILE;

  const repoApiBase = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}`;
  const runsUrl =
    `${repoApiBase}/actions/workflows/${encodeURIComponent(workflowFile)}/runs` +
    `?branch=${encodeURIComponent(branch)}&per_page=8`;

  const includePublishedScript = req.includePublishedScript === true;
  const publishedScriptPromise = includePublishedScript
    ? fetchPublishedScriptInfo(owner, repo, githubToken)
    : Promise.resolve<PublishedScriptInfo>({});

  const reqEtag = typeof req.etag === 'string' && req.etag.trim() ? req.etag.trim() : undefined;

  try {
    const result = await githubRestFetch(runsUrl, { token: githubToken, etag: reqEtag });

    if (result.notModified) {
      const scriptInfo = await publishedScriptPromise;
      const effectiveEtag = result.etag || reqEtag;
      return {
        status: 'OK',
        workerVersion,
        actionsAccess: 'ok',
        notModified: true,
        ...(effectiveEtag ? { etag: effectiveEtag } : {}),
        ...scriptInfo,
      };
    }

    if (result.rateLimit.isRateLimited) {
      const scriptInfo = await publishedScriptPromise;
      return {
        status: 'OK',
        workerVersion,
        actionsAccess: 'unavailable',
        run: null,
        ...(result.rateLimit.retryAfterMs !== undefined ? { retryAfterMs: result.rateLimit.retryAfterMs } : {}),
        ...(result.rateLimit.rateLimitResetAt ? { rateLimitResetAt: result.rateLimit.rateLimitResetAt } : {}),
        ...scriptInfo,
        errorMessage: formatRateLimitMessage(result.rateLimit.retryAfterMs),
      };
    }

    if (result.status === 401 || result.status === 403) {
      const scriptInfo = await publishedScriptPromise;
      return {
        status: 'OK',
        workerVersion,
        actionsAccess: 'unavailable',
        run: null,
        ...scriptInfo,
        errorMessage:
          'GitHub Actions status unavailable (grant "Actions: Read" on GITHUB_PAT to track workflow steps).',
      };
    }

    if (result.status === 404) {
      const scriptInfo = await publishedScriptPromise;
      return {
        status: 'OK',
        workerVersion,
        actionsAccess: 'unavailable',
        run: null,
        ...scriptInfo,
        errorMessage: `Workflow "${workflowFile}" not found in ${owner}/${repo}.`,
      };
    }

    if (!result.ok) {
      const scriptInfo = await publishedScriptPromise;
      return {
        status: 'OK',
        workerVersion,
        actionsAccess: 'unavailable',
        run: null,
        ...scriptInfo,
        errorMessage: `GitHub Actions API returned HTTP ${result.status}.`,
      };
    }

    const payload = (await result.response.json().catch(() => null)) as {
      workflow_runs?: RawWorkflowRun[];
    } | null;
    const runs = Array.isArray(payload?.workflow_runs) ? payload.workflow_runs : [];
    const selected = selectRelevantRun(runs, headSha);
    if (!selected) {
      const scriptInfo = await publishedScriptPromise;
      return {
        status: 'OK',
        workerVersion,
        actionsAccess: 'ok',
        run: null,
        ...(result.etag ? { etag: result.etag } : {}),
        ...scriptInfo,
      };
    }

    const conclusion =
      typeof selected.conclusion === 'string' && selected.conclusion.trim() ? selected.conclusion.trim() : null;
    const [failedStepName, scriptInfo] = await Promise.all([
      selected.status === 'completed' &&
      isFailureConclusion(conclusion) &&
      typeof selected.id === 'number' &&
      selected.id > 0
        ? fetchFailedStepName(repoApiBase, selected.id, githubToken)
        : Promise.resolve(undefined),
      publishedScriptPromise,
    ]);

    return {
      status: 'OK',
      workerVersion,
      actionsAccess: 'ok',
      run: toWorkflowRunSummary(selected, failedStepName),
      ...(result.etag ? { etag: result.etag } : {}),
      ...scriptInfo,
    };
  } catch (err: any) {
    const scriptInfo = await publishedScriptPromise.catch(() => ({}));
    return {
      status: 'OK',
      workerVersion,
      actionsAccess: 'unavailable',
      run: null,
      ...scriptInfo,
      errorMessage: `Failed to query GitHub Actions: ${err?.message || 'Network error'}`,
    };
  }
}

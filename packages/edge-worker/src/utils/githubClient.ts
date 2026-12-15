/**
 * Centralized GitHub REST client with conditional requests (If-None-Match / 304),
 * structured rate-limit backoff parsing (Retry-After & x-ratelimit-reset),
 * and fail-closed authenticated requests (zero unauthenticated 403 retry).
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */
import { buildGithubRestHeaders } from './githubRest';

export type HeaderLike = Pick<Headers, 'get'> | null | undefined;

export interface GitHubRateLimitInfo {
  isRateLimited: boolean;
  remaining?: number;
  resetAtMs?: number;
  rateLimitResetAt?: string;
  retryAfterMs?: number;
}

export interface GitHubRestFetchOptions {
  token?: string;
  method?: string;
  body?: string;
  etag?: string;
  accept?: string;
  headers?: Record<string, string>;
  nowMs?: number;
}

export interface GitHubRestFetchResult {
  response: Response;
  status: number;
  ok: boolean;
  notModified: boolean;
  etag?: string;
  rateLimit: GitHubRateLimitInfo;
  errorBody?: string;
}

const RATE_LIMIT_BODY_PATTERN = /rate limit|secondary rate limit|abuse detection|HTTP error 429/i;
const MIN_RETRY_AFTER_MS = 5_000;
const MAX_RETRY_AFTER_MS = 300_000;
const DEFAULT_RATE_LIMIT_RETRY_MS = 60_000;
const RESET_JITTER_FLOOR_MS = 1_000;

export const ACTIONS_RATE_LIMIT_DEFAULT_MSG =
  'GitHub Actions API rate limit reached — wait 30-60 seconds and retry.';

export function isRateLimitBody(body: string): boolean {
  return RATE_LIMIT_BODY_PATTERN.test(body);
}

/**
 * Formats a consistent user-facing rate-limit message for GitHub Actions endpoints
 * from a structured `retryAfterMs` duration.
 */
export function formatActionsRateLimitMessage(retryAfterMs?: number): string {
  const waitSec =
    typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs > 0
      ? Math.ceil(retryAfterMs / 1000)
      : undefined;
  return waitSec
    ? `GitHub Actions API rate limit reached — wait ${waitSec}s and retry.`
    : ACTIONS_RATE_LIMIT_DEFAULT_MSG;
}

function readHeader(headers: HeaderLike, name: string): string | null {
  if (!headers || typeof headers.get !== 'function') return null;
  const raw = headers.get(name);
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  return trimmed ? trimmed : null;
}

function clampRetryAfterMs(rawMs: number): number {
  if (!Number.isFinite(rawMs)) return DEFAULT_RATE_LIMIT_RETRY_MS;
  return Math.min(MAX_RETRY_AFTER_MS, Math.max(MIN_RETRY_AFTER_MS, Math.ceil(rawMs)));
}

function parseRetryAfterHeader(raw: string | null, nowMs: number): number | undefined {
  if (!raw) return undefined;
  if (/^\d+(?:\.\d+)?$/.test(raw)) {
    const seconds = Number(raw);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.round(seconds * 1000);
    }
    return undefined;
  }
  const parsedDateMs = Date.parse(raw);
  if (Number.isFinite(parsedDateMs)) {
    return Math.max(0, parsedDateMs - nowMs);
  }
  return undefined;
}

/**
 * Parses GitHub primary and secondary rate-limit headers and response bodies
 * into structured backoff timing clamped to [5_000, 300_000] ms when rate-limited.
 */
export function parseGitHubRateLimit(
  headers: HeaderLike,
  status: number,
  bodyText = '',
  nowMs: number = Date.now(),
): GitHubRateLimitInfo {
  const remainingRaw = readHeader(headers, 'x-ratelimit-remaining');
  const remaining = remainingRaw !== null && /^\d+$/.test(remainingRaw) ? Number.parseInt(remainingRaw, 10) : undefined;

  const resetRaw = readHeader(headers, 'x-ratelimit-reset');
  const resetSec = resetRaw !== null && /^\d+$/.test(resetRaw) ? Number.parseInt(resetRaw, 10) : undefined;
  const rawResetAtMs =
    resetSec !== undefined && Number.isFinite(resetSec) && resetSec > 0 ? resetSec * 1000 : undefined;
  const resetDate =
    rawResetAtMs !== undefined && Number.isFinite(rawResetAtMs) ? new Date(rawResetAtMs) : undefined;
  const resetAtMs = resetDate && Number.isFinite(resetDate.getTime()) ? rawResetAtMs : undefined;
  const rateLimitResetAt = resetDate && resetAtMs !== undefined ? resetDate.toISOString() : undefined;

  const retryAfterRaw = readHeader(headers, 'retry-after');
  const parsedRetryAfterMs = parseRetryAfterHeader(retryAfterRaw, nowMs);
  const bodyIndicatesRateLimit = Boolean(bodyText && isRateLimitBody(bodyText));

  const isRateLimited =
    status === 429 ||
    (status === 403 && remaining === 0) ||
    (status === 403 && parsedRetryAfterMs !== undefined) ||
    (status >= 400 && bodyIndicatesRateLimit);

  let retryAfterMs: number | undefined;
  if (isRateLimited) {
    if (parsedRetryAfterMs !== undefined) {
      retryAfterMs = clampRetryAfterMs(parsedRetryAfterMs);
    } else if (resetAtMs !== undefined) {
      retryAfterMs = clampRetryAfterMs(resetAtMs - nowMs + RESET_JITTER_FLOOR_MS);
    } else {
      retryAfterMs = DEFAULT_RATE_LIMIT_RETRY_MS;
    }
  }

  return {
    isRateLimited,
    ...(remaining !== undefined ? { remaining } : {}),
    ...(resetAtMs !== undefined ? { resetAtMs } : {}),
    ...(rateLimitResetAt ? { rateLimitResetAt } : {}),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
  };
}

/**
 * Executes a single authenticated GitHub REST request with optional If-None-Match
 * conditional caching (GET only). Never retries unauthenticated on HTTP 403.
 */
export async function githubRestFetch(
  url: string,
  options: GitHubRestFetchOptions = {},
): Promise<GitHubRestFetchResult> {
  const method = (options.method || 'GET').toUpperCase();
  const includeJsonBody = options.body !== undefined;
  const headers: Record<string, string> = buildGithubRestHeaders(options.token, includeJsonBody);

  if (options.accept) {
    headers['Accept'] = options.accept;
  }
  if (options.headers) {
    for (const [key, value] of Object.entries(options.headers)) {
      headers[key] = value;
    }
  }

  const normalizedEtag = typeof options.etag === 'string' ? options.etag.trim() : '';
  if (method === 'GET' && normalizedEtag) {
    headers['If-None-Match'] = normalizedEtag;
  }

  const init: RequestInit = { method, headers };
  if (options.body !== undefined) {
    init.body = options.body;
  }

  const response = await fetch(url, init);
  const status = response.status;
  const notModified = status === 304;
  const etag = readHeader(response.headers, 'etag') || undefined;

  let errorBody: string | undefined;
  if (status === 403 || status === 429) {
    try {
      const bodySource = typeof response.clone === 'function' ? response.clone() : response;
      errorBody = await bodySource.text();
    } catch {
      errorBody = '';
    }
  }

  const rateLimit = parseGitHubRateLimit(response.headers, status, errorBody || '', options.nowMs);

  return {
    response,
    status,
    ok: response.ok,
    notModified,
    ...(etag ? { etag } : {}),
    rateLimit,
    ...(errorBody !== undefined ? { errorBody } : {}),
  };
}

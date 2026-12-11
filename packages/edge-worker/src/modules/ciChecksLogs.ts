/**
 * Module: ciChecksLogs.ts
 * Subroutines for inspecting failed GitHub Actions workflow jobs and
 * extracting bounded, ANSI-stripped, credential-redacted failure log excerpts.
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

export const MAX_FAILURE_LOG_CHARS = 4_000;
export const NO_CHECKS_WARNING_STEP_NAME = 'No Checks Executed Warning';
export const NO_CHECKS_COVERAGE_WARNING =
  'Workflow completed with 0 checks executed in this repository. Verify detected language/scripts or selected CI checks.';

export interface CiJobSummaryResult {
  noChecksExecuted: boolean;
  coverageWarning?: string;
}

interface RawWorkflowJob {
  id?: unknown;
  name?: unknown;
  conclusion?: unknown;
  steps?: Array<{ name?: unknown; conclusion?: unknown }>;
}

export function isFailureConclusion(conclusion: string | null | undefined): boolean {
  return conclusion === 'failure' || conclusion === 'timed_out' || conclusion === 'cancelled';
}

/**
 * Strips ANSI escape sequences, leading ISO timestamps, and sensitive credentials
 * from raw GitHub Actions job logs, returning a bounded tail excerpt aligned on
 * line boundaries.
 */
export function sanitizeCiLogExcerpt(rawLog: unknown, maxChars = MAX_FAILURE_LOG_CHARS): string {
  if (typeof rawLog !== 'string' || !rawLog.trim()) return '';
  const cleaned = rawLog
    .replace(/\r\n/g, '\n')
    .replace(/\r/g, '\n')
    .replace(/\x1B\[[0-?]*[ -/]*[@-~]/g, '')
    .replace(/\x1B\][^\x07]*\x07/g, '')
    .replace(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d+)?Z\s?/gm, '')
    .replace(/\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_]{16,}\b/g, '[REDACTED_GITHUB_TOKEN]')
    .replace(/\bgithub_pat_[A-Za-z0-9_]{20,}\b/g, '[REDACTED_GITHUB_PAT]')
    .replace(/\bAIza[0-9A-Za-z_-]{25,}\b/g, '[REDACTED_API_KEY]')
    .replace(/(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/gi, '$1[REDACTED_TOKEN]')
    .trim();

  if (!cleaned) return '';
  const cap = Number.isFinite(maxChars) && maxChars > 200 ? Math.floor(maxChars) : MAX_FAILURE_LOG_CHARS;
  if (cleaned.length <= cap) return cleaned;

  const tail = cleaned.slice(cleaned.length - cap);
  const firstNewline = tail.indexOf('\n');
  const aligned = firstNewline >= 0 && firstNewline < 240 ? tail.slice(firstNewline + 1) : tail;
  return `...[truncated earlier CI log lines]\n${aligned}`;
}

export async function readResponseTailText(
  res: Response,
  maxTailBytes = 65_536,
  maxReadBytes = 10 * 1024 * 1024,
): Promise<string> {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const text = await res.text().catch(() => '');
    return text.length > maxTailBytes ? text.slice(text.length - maxTailBytes) : text;
  }
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let buffered = 0;
  let totalRead = 0;
  try {
    while (totalRead < maxReadBytes) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value?.byteLength) continue;
      const slice = value.byteLength > maxReadBytes - totalRead ? value.subarray(0, maxReadBytes - totalRead) : value;
      totalRead += slice.byteLength;
      if (slice.byteLength >= maxTailBytes) {
        chunks.splice(0, chunks.length, slice.subarray(slice.byteLength - maxTailBytes));
        buffered = maxTailBytes;
      } else {
        chunks.push(slice);
        buffered += slice.byteLength;
        while (buffered > maxTailBytes && chunks.length > 0) {
          const excess = buffered - maxTailBytes;
          if (chunks[0].byteLength <= excess) {
            buffered -= chunks[0].byteLength;
            chunks.shift();
          } else {
            chunks[0] = chunks[0].subarray(excess);
            buffered = maxTailBytes;
          }
        }
      }
      if (totalRead >= maxReadBytes) {
        await reader.cancel().catch(() => {});
        break;
      }
    }
  } finally {
    try {
      reader.releaseLock();
    } catch {
      /* ignore */
    }
  }
  if (buffered === 0) return '';
  const merged = new Uint8Array(buffered);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false, ignoreBOM: false }).decode(merged);
}

export async function fetchFailedJobDetails(
  repoApiBase: string,
  runId: number,
  headers: Record<string, string>,
  includeLogs: boolean,
): Promise<{ failedStepName?: string; failureLogExcerpt?: string }> {
  try {
    const res = await fetch(`${repoApiBase}/actions/runs/${runId}/jobs?per_page=10`, { method: 'GET', headers });
    if (!res.ok) return {};
    const data = (await res.json().catch(() => null)) as {
      jobs?: RawWorkflowJob[];
    } | null;
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    let failedStepName: string | undefined;
    let failedJobId: number | undefined;

    for (const job of jobs) {
      const jobId = typeof job?.id === 'number' && Number.isInteger(job.id) && job.id > 0 ? job.id : undefined;
      const steps = Array.isArray(job?.steps) ? job.steps : [];
      const failedStep = steps.find(
        (s) =>
          typeof s?.conclusion === 'string' &&
          isFailureConclusion(s.conclusion) &&
          typeof s?.name === 'string' &&
          s.name.trim(),
      );
      if (failedStep && typeof failedStep.name === 'string') {
        failedStepName = failedStep.name.trim().slice(0, 120);
        failedJobId = jobId;
        break;
      }
      if (
        typeof job?.conclusion === 'string' &&
        isFailureConclusion(job.conclusion) &&
        typeof job?.name === 'string' &&
        job.name.trim()
      ) {
        failedStepName = job.name.trim().slice(0, 120);
        failedJobId = jobId;
        break;
      }
    }

    let failureLogExcerpt: string | undefined;
    if (includeLogs && failedJobId) {
      try {
        const logRes = await fetch(`${repoApiBase}/actions/jobs/${failedJobId}/logs`, {
          method: 'GET',
          headers,
          redirect: 'follow',
        });
        if (logRes.ok) {
          const rawLog = await readResponseTailText(logRes).catch(() => '');
          const sanitized = sanitizeCiLogExcerpt(rawLog, MAX_FAILURE_LOG_CHARS);
          if (sanitized) failureLogExcerpt = sanitized;
        }
      } catch {
        // Best-effort log fetch
      }
    }

    return {
      ...(failedStepName ? { failedStepName } : {}),
      ...(failureLogExcerpt ? { failureLogExcerpt } : {}),
    };
  } catch {
    return {};
  }
}

/**
 * Inspects jobs/steps of a completed successful run to detect whether the
 * `No Checks Executed Warning` step ran (`conclusion === 'success'`, not `'skipped'`),
 * preventing false-green reporting when 0 checks actually executed.
 */
export async function fetchJobSummary(
  repoApiBase: string,
  runId: number,
  headers: Record<string, string>,
): Promise<CiJobSummaryResult> {
  try {
    const res = await fetch(`${repoApiBase}/actions/runs/${runId}/jobs?per_page=10`, { method: 'GET', headers });
    if (!res.ok) return { noChecksExecuted: false };
    const data = (await res.json().catch(() => null)) as {
      jobs?: RawWorkflowJob[];
    } | null;
    const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
    const targetStepName = NO_CHECKS_WARNING_STEP_NAME.toLowerCase();

    for (const job of jobs) {
      const steps = Array.isArray(job?.steps) ? job.steps : [];
      const warningStep = steps.find(
        (s) =>
          typeof s?.name === 'string' &&
          s.name.trim().toLowerCase() === targetStepName &&
          typeof s?.conclusion === 'string' &&
          s.conclusion.trim().toLowerCase() === 'success',
      );
      if (warningStep) {
        return {
          noChecksExecuted: true,
          coverageWarning: NO_CHECKS_COVERAGE_WARNING,
        };
      }
    }

    return { noChecksExecuted: false };
  } catch {
    return { noChecksExecuted: false };
  }
}

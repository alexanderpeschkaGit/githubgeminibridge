import type { GitHubWebhookPayload, WorkerPatchResponse } from "../types";

const GITHUB_COMMENTS_PATH_RE =
  /^\/repos\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d+\/comments$/;

/**
 * Validates that a GitHub comments URL targets https://api.github.com and
 * matches /repos/<owner>/<repo>/issues/<number>/comments with no embedded credentials or query/hash.
 */
export function isSafeGithubCommentsUrl(rawUrl: string): boolean {
  if (typeof rawUrl !== "string" || !rawUrl.trim()) {
    return false;
  }
  try {
    const parsed = new URL(rawUrl);
    return (
      parsed.origin === "https://api.github.com" &&
      parsed.username === "" &&
      parsed.password === "" &&
      GITHUB_COMMENTS_PATH_RE.test(parsed.pathname) &&
      parsed.search === "" &&
      parsed.hash === ""
    );
  } catch {
    return false;
  }
}

/**
 * Resolves and validates the webhook comments_url against https://api.github.com and repoFullName.
 */
export function resolveSafeGithubCommentsUrl(
  payload: GitHubWebhookPayload,
  repoFullName: string,
): string | null {
  const candidate =
    payload.issue?.comments_url || payload.pull_request?.comments_url;
  if (!candidate || !isSafeGithubCommentsUrl(candidate)) {
    return null;
  }
  const parts = repoFullName.split("/");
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
export function sanitizePublicErrorMessage(
  raw: unknown,
  maxChars = 240,
): string {
  const text =
    typeof raw === "string"
      ? raw
      : raw instanceof Error
        ? raw.message
        : String(raw ?? "");
  const collapsed = text
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const redacted = collapsed
    .replace(/\bBearer\s+[A-Za-z0-9._~+/=-]+/gi, "Bearer [REDACTED]")
    .replace(/\bAIza[0-9A-Za-z_-]{10,}\b/g, "[REDACTED]")
    .replace(
      /\b(?:gh[pous]_[A-Za-z0-9_]{8,}|github_pat_[A-Za-z0-9_]{8,})\b/g,
      "[REDACTED]",
    )
    .replace(/([?&]key=)[^&\s"']+/gi, "$1[REDACTED]");
  if (!redacted) {
    return "Unknown error";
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
export function formatWebhookErrorComment(
  prefix: string,
  rawError: unknown,
): string {
  return `${prefix}${sanitizePublicErrorMessage(rawError)}`;
}

/**
 * Formats a GitHub Issue/PR feedback comment for a WorkerPatchResponse.
 */
export function formatWebhookPatchResultComment(
  patchResponse: Pick<
    WorkerPatchResponse,
    "status" | "newHeadOid" | "errors" | "errorMessage"
  >,
  commitMessage: string,
): string {
  if (patchResponse.status === "COMMITTED") {
    return `✅ **Gemini Bridge applied patch successfully!**\n\n- Commit: \`${patchResponse.newHeadOid}\`\n- Headline: ${commitMessage}`;
  }
  if (patchResponse.status === "PREFLIGHT_FAILED") {
    const errorList = (patchResponse.errors || [])
      .map((e) => `- [${e.stage}] \`${e.file}:${e.line || 1}\` ${e.message}`)
      .join("\n");
    return `❌ **Gemini Bridge Preflight Linter Failed:**\n\n${errorList}`;
  }
  const safeDetail =
    patchResponse.errorMessage && patchResponse.errorMessage.trim().length > 0
      ? `\n${sanitizePublicErrorMessage(patchResponse.errorMessage)}`
      : "";
  return `⚠️ **Gemini Bridge Patch Result:** ${patchResponse.status}${safeDetail}`;
}

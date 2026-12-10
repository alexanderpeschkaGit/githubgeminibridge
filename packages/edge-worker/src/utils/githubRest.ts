/**
 * Shared GitHub REST helpers for branch validation, path encoding, API headers,
 * and error-body extraction across merger.ts, history.ts, and releaseStatus.ts.
 *
 * Pure Web APIs only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

export const SAFE_REPO_SEGMENT_PATTERN = /^[a-zA-Z0-9._-]+$/;
export const INVALID_BRANCH_PATTERN =
  /(?:^\/|\/$|\/\/|\.\.|[\s~^:?*[\]\\]|\u0000)/;

export function normalizeBranchName(raw: unknown): string {
  if (typeof raw !== "string") return "";
  return raw
    .trim()
    .replace(/^refs\/heads\//, "")
    .trim();
}

export function isValidBranchName(branch: string): boolean {
  if (!branch || branch.length > 255) return false;
  if (INVALID_BRANCH_PATTERN.test(branch)) return false;
  for (let i = 0; i < branch.length; i++) {
    if (branch.charCodeAt(i) < 32 || branch.charCodeAt(i) === 127) return false;
  }
  return true;
}

export function encodeBranchPath(branch: string): string {
  return branch
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");
}

export function buildGithubRestHeaders(
  githubToken?: string,
  includeJsonBody = false,
): Record<string, string> {
  const headers: Record<string, string> = {
    "User-Agent": "Cloudflare-Worker-gemini-git-bridge",
    Accept: "application/vnd.github+json",
    "X-GitHub-Api-Version": "2022-11-28",
  };
  if (githubToken) {
    headers["Authorization"] = `Bearer ${githubToken}`;
  }
  if (includeJsonBody) {
    headers["Content-Type"] = "application/json";
  }
  return headers;
}

export function extractGithubApiMessage(bodyText: string): string {
  if (!bodyText) return "";
  try {
    const parsed = JSON.parse(bodyText) as {
      message?: unknown;
      errors?: Array<string | { message?: unknown }>;
    };
    const main =
      typeof parsed?.message === "string" ? parsed.message.trim() : "";
    const extra = Array.isArray(parsed?.errors)
      ? parsed.errors
          .map((e) => {
            if (typeof e === "string") return e.trim();
            if (e && typeof e === "object" && typeof e.message === "string") {
              return e.message.trim();
            }
            return "";
          })
          .filter(Boolean)
          .join("; ")
      : "";
    if (main && extra) return `${main} (${extra})`;
    if (main) return main;
    if (extra) return extra;
  } catch {
    // Plain-text fallback
  }
  return bodyText.slice(0, 240).trim();
}

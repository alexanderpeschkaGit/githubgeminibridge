import { getBranchHeadOid, BranchNotFoundError } from "../utils/github";
import {
  buildAuthFixHint,
  buildForbiddenFixHint,
  buildRateLimitHint,
  isAuthFailureBody,
  isRateLimitBody,
} from "../utils/githubError";

/**
 * A tarball 404 is ambiguous: GitHub returns the same status for a missing branch
 * and for a private/inaccessible repository. Verify the ref through GraphQL (only on
 * error) so the HUD can name the fix instead of repeating the raw 404.
 */
export async function describeTarballNotFound(
  owner: string,
  repo: string,
  branch: string,
  token: string,
): Promise<string> {
  try {
    const branchInfo = await getBranchHeadOid(owner, repo, branch, token);
    return ` The branch exists (HEAD ${branchInfo.headOid.slice(0, 7)}), so GitHub's tarball endpoint failed unexpectedly; verify the deployed worker and retry.`;
  } catch (err: any) {
    const message = err?.message || String(err);
    if (
      /Could not resolve to a Repository|not accessible|Repository .* not found/i.test(
        message,
      )
    ) {
      return ` Repository "${owner}/${repo}" was not found or is not accessible with this worker's GITHUB_PAT. Check the Repo field and verify repository access for the Worker's GITHUB_PAT.`;
    }
    if (
      err instanceof BranchNotFoundError ||
      /Branch .* was not found/i.test(message)
    ) {
      let defaultBranch =
        err instanceof BranchNotFoundError && err.defaultBranch
          ? err.defaultBranch
          : "";
      if (!defaultBranch && !(err instanceof BranchNotFoundError)) {
        try {
          const fallback = await getBranchHeadOid(owner, repo, "", token);
          defaultBranch = fallback.resolvedBranch || "";
        } catch {
          // Empty repository or no default branch: keep the generic branch hint.
        }
      }
      const suggestion = defaultBranch
        ? ` The repository's default branch is "${defaultBranch}".`
        : "";
      return ` Branch "${branch}" does not exist in "${owner}/${repo}".${suggestion} Update the Branch field in the HUD and retry.`;
    }
    return ` Could not verify "${owner}/${repo}@${branch}": ${message}`;
  }
}

/**
 * GitHub's tarball endpoint may expose credential or scope failures in its response
 * body. Keep the body out of the HUD for every 401/403 while giving users a
 * safe recovery path.
 */
export function describeTarballAuthFailure(
  status: number,
  errorBody: string,
  owner: string,
  repo: string,
): string {
  if (status !== 401 && status !== 403) return "";
  const repoLabel = `${owner}/${repo}`;
  if (status === 401 || isAuthFailureBody(errorBody)) {
    return buildAuthFixHint(repoLabel);
  }
  if (isRateLimitBody(errorBody)) {
    return buildRateLimitHint(repoLabel);
  }
  return buildForbiddenFixHint(repoLabel);
}

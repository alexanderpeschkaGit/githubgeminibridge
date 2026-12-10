import {
  DEFAULT_LAST_COMMITS_COUNT,
  clampLastCommitsCount,
} from "../../../../shared/mixLimits";
import { collectChangedFilesFromFiles, escapeXml } from "./mixDiff";

import {
  formatRecentCommitsXmlImpl,
  extractPathsFromChangedFiles,
  mapCommitListItem,
  aggregateVolatileFiles,
  MAX_COMPARE_FILE_ENTRIES,
  type CommitFileChange,
  type RecentCommitInfo,
  type VolatileFileInfo,
  type RecentCommitsResult,
  type OnlyLastCommitsResult,
  type CompareFilePayload,
  type ComparePagePayload,
  type GitHubCommitListItem,
} from "./recentCommitsUtils";

export { escapeXml };

export {
  MAX_COMPARE_FILE_ENTRIES,
  type CommitFileChange,
  type RecentCommitInfo,
  type VolatileFileInfo,
  type RecentCommitsResult,
  type OnlyLastCommitsResult,
};

/**
 * Formats recent commits and volatile files into a structured XML block.
 */
export function formatRecentCommitsXml(
  commits: RecentCommitInfo[],
  volatileFiles: VolatileFileInfo[],
): string {
  return formatRecentCommitsXmlImpl(commits, volatileFiles);
}

/**
 * Normalizes and deduplicates changed file paths from GitHub compare file entries,
 * including both `filename` and `previous_filename` (for renames).
 */
export function collectChangedFilePathsFromFiles(
  files:
    | ReadonlyArray<CompareFilePayload | null | undefined>
    | null
    | undefined,
): string[] {
  return extractPathsFromChangedFiles(collectChangedFilesFromFiles(files));
}

async function fetchCommitChangedFiles(
  owner: string,
  repo: string,
  sha: string,
  headers: Record<string, string>,
): Promise<CompareFilePayload[] | null> {
  try {
    const url = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}`;
    const res = await fetch(url, { headers });
    if (!res.ok) {
      return null;
    }
    const data = (await res.json()) as unknown;
    if (!data || typeof data !== "object") {
      return null;
    }
    const files = (data as ComparePagePayload).files;
    return Array.isArray(files) ? files : [];
  } catch {
    return null;
  }
}

/**
 * Fetches the last N commits and resolves all changed paths with at most
 * 1 commit list + 1 compare + 1 root-detail request, avoiding per-commit
 * detail fan-out under Cloudflare's 50-subrequest limit.
 *
 * GitHub returns compare `files` only on the first page and caps a comparison at
 * 300 files, so pagination is not followed. When the oldest listed commit is the
 * root commit, its own delta is fetched once via the commit detail endpoint and
 * unioned with the compare paths, so small repositories keep scaffold files.
 * When `base === newest` (single root commit), the compare call is skipped.
 * `changedFilesCapped` flags a comparison that may be truncated at 300 files.
 */
export async function fetchOnlyLastCommits(
  owner: string,
  repo: string,
  branch: string,
  token: string,
  count = DEFAULT_LAST_COMMITS_COUNT,
): Promise<OnlyLastCommitsResult> {
  const clampedCount = clampLastCommitsCount(count);
  const failure: OnlyLastCommitsResult = {
    commits: [],
    changedPaths: [],
    changedFiles: [],
    xmlContent: "",
    failed: true,
    changedFilesCapped: false,
    baseOid: "",
    newestOid: "",
    includesRootCommit: false,
  };
  const empty: OnlyLastCommitsResult = {
    commits: [],
    changedPaths: [],
    changedFiles: [],
    xmlContent: "",
    failed: false,
    changedFilesCapped: false,
    baseOid: "",
    newestOid: "",
    includesRootCommit: false,
  };

  const headers = {
    "User-Agent": "Cloudflare-Worker-gemini-git-bridge",
    Authorization: `Bearer ${token}`,
    Accept: "application/vnd.github+json",
  };

  try {
    const listUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?sha=${encodeURIComponent(branch)}&per_page=${clampedCount}`;
    const listRes = await fetch(listUrl, { headers });
    if (!listRes.ok) {
      return failure;
    }

    const listData = (await listRes.json()) as unknown;
    if (!Array.isArray(listData)) {
      return failure;
    }
    if (listData.length === 0) {
      return empty;
    }

    const listed = listData.slice(0, clampedCount) as GitHubCommitListItem[];
    const commits = listed.map(mapCommitListItem);

    const newestItem = listed[0];
    const oldestItem = listed[listed.length - 1];
    const newest = typeof newestItem?.sha === "string" ? newestItem.sha : "";
    const oldest = typeof oldestItem?.sha === "string" ? oldestItem.sha : "";
    if (!newest || !oldest) {
      return failure;
    }

    const firstParent =
      typeof oldestItem?.parents?.[0]?.sha === "string"
        ? oldestItem.parents[0].sha
        : "";
    const rootIsOldest = !firstParent;
    const base = firstParent || oldest;
    const compareBaseIsHead = base === newest;

    const compareFiles: CompareFilePayload[] = [];
    if (!compareBaseIsHead) {
      const compareUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/compare/${encodeURIComponent(base)}...${encodeURIComponent(newest)}?per_page=${MAX_COMPARE_FILE_ENTRIES}`;
      const compareRes = await fetch(compareUrl, { headers });
      if (!compareRes.ok) {
        return failure;
      }
      const compareData = (await compareRes.json()) as unknown;
      if (!compareData || typeof compareData !== "object") {
        return failure;
      }
      const files = (compareData as ComparePagePayload).files;
      if (Array.isArray(files)) {
        compareFiles.push(...files);
      }
    }

    let rootFiles: CompareFilePayload[] = [];
    if (rootIsOldest) {
      const fetchedRootFiles = await fetchCommitChangedFiles(
        owner,
        repo,
        oldest,
        headers,
      );
      if (fetchedRootFiles === null) {
        return failure;
      }
      rootFiles = fetchedRootFiles;
    }

    const changedFilesCapped =
      compareFiles.length >= MAX_COMPARE_FILE_ENTRIES ||
      rootFiles.length >= MAX_COMPARE_FILE_ENTRIES;

    const changedFiles = collectChangedFilesFromFiles([
      ...compareFiles,
      ...rootFiles,
    ]);
    const changedPaths = extractPathsFromChangedFiles(changedFiles);
    const xmlContent = formatRecentCommitsXml(commits, []);

    return {
      commits,
      changedPaths,
      changedFiles,
      xmlContent,
      failed: false,
      changedFilesCapped,
      baseOid: base,
      newestOid: newest,
      includesRootCommit: rootIsOldest,
    };
  } catch {
    return failure;
  }
}

/**
 * Fetches recent commit metadata and file changes from GitHub REST API in parallel.
 * Aggregates touch frequencies to discover volatile files.
 * Always catches errors gracefully and never throws.
 */
export async function fetchRecentCommitsAndVolatileFiles(
  owner: string,
  repo: string,
  branch: string,
  token: string,
  count = 3,
  options?: { maxCount?: number },
): Promise<RecentCommitsResult> {
  const maxAllowed = Math.max(1, options?.maxCount ?? 5);
  const safeCount = Math.min(maxAllowed, Math.max(1, count));
  const failure: RecentCommitsResult = {
    commits: [],
    volatileFiles: [],
    xmlContent: "",
    failed: true,
  };
  const empty: RecentCommitsResult = {
    commits: [],
    volatileFiles: [],
    xmlContent: "",
    failed: false,
  };

  try {
    const listUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits?sha=${encodeURIComponent(branch)}&per_page=${safeCount}`;
    const listRes = await fetch(listUrl, {
      headers: {
        "User-Agent": "Cloudflare-Worker-gemini-git-bridge",
        Authorization: `Bearer ${token}`,
        Accept: "application/vnd.github.v3+json",
      },
    });

    if (!listRes.ok) {
      return failure;
    }

    const listData: any = await listRes.json();
    if (!Array.isArray(listData) || listData.length === 0) {
      return empty;
    }

    const detailPromises = listData
      .slice(0, safeCount)
      .map(async (c: any): Promise<RecentCommitInfo> => {
        const sha: string = c.sha || "";
        const rawMsg: string = c.commit?.message || "";
        const title = rawMsg.split("\n")[0] || "";
        const author: string =
          c.commit?.author?.name || c.author?.login || "unknown";
        const date: string =
          c.commit?.author?.date || c.commit?.committer?.date || "";

        try {
          const detailUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/commits/${encodeURIComponent(sha)}`;
          const detailRes = await fetch(detailUrl, {
            headers: {
              "User-Agent": "Cloudflare-Worker-gemini-git-bridge",
              Authorization: `Bearer ${token}`,
              Accept: "application/vnd.github.v3+json",
            },
          });

          if (detailRes.ok) {
            const detailData: any = await detailRes.json();
            const detailMsg: string = detailData.commit?.message || rawMsg;
            const detailTitle = detailMsg.split("\n")[0] || title;
            const detailAuthor: string =
              detailData.commit?.author?.name ||
              detailData.author?.login ||
              author;
            const detailDate: string =
              detailData.commit?.author?.date ||
              detailData.commit?.committer?.date ||
              date;
            const files: CommitFileChange[] = Array.isArray(detailData.files)
              ? detailData.files
                  .map((f: any) => ({
                    path: String(f.filename || ""),
                    status: String(f.status || "modified"),
                  }))
                  .filter((f: CommitFileChange) => f.path.length > 0)
              : [];

            return {
              hash: sha,
              date: detailDate,
              author: detailAuthor,
              title: detailTitle,
              files,
            };
          }
        } catch {
          // Fall back to commit list metadata
        }

        return {
          hash: sha,
          date,
          author,
          title,
          files: [],
        };
      });

    const commits = await Promise.all(detailPromises);

    const volatileFiles = aggregateVolatileFiles(commits);
    const xmlContent = formatRecentCommitsXml(commits, volatileFiles);

    return {
      commits,
      volatileFiles,
      xmlContent,
      failed: false,
    };
  } catch {
    return failure;
  }
}

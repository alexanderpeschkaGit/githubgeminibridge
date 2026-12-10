/**
 * Module: recentCommitsUtils.ts
 * Pure types, XML formatter, path extractors, and commit mappers for recentCommits.ts.
 */

import { escapeXml, type ChangedFileDiff } from "./mixDiff";

export const MAX_COMPARE_FILE_ENTRIES = 300;

export interface CommitFileChange {
  path: string;
  status: "modified" | "added" | "removed" | "renamed" | string;
}

export interface RecentCommitInfo {
  hash: string;
  date: string;
  author: string;
  title: string;
  files: CommitFileChange[];
}

export interface VolatileFileInfo {
  path: string;
  touchCount: number;
  latestStatus: string;
}

export interface RecentCommitsResult {
  commits: RecentCommitInfo[];
  volatileFiles: VolatileFileInfo[];
  xmlContent: string;
  failed: boolean;
}

export interface OnlyLastCommitsResult {
  commits: RecentCommitInfo[];
  changedPaths: string[];
  changedFiles: ChangedFileDiff[];
  xmlContent: string;
  failed: boolean;
  changedFilesCapped: boolean;
  baseOid: string;
  newestOid: string;
  includesRootCommit: boolean;
}

export interface CompareFilePayload {
  filename?: unknown;
  previous_filename?: unknown;
  status?: unknown;
  patch?: unknown;
}

export interface ComparePagePayload {
  files?: CompareFilePayload[];
}

export interface GitHubCommitListItem {
  sha?: unknown;
  commit?: {
    message?: unknown;
    author?: { name?: unknown; date?: unknown };
    committer?: { date?: unknown };
  };
  parents?: Array<{ sha?: unknown }>;
}

/**
 * Formats recent commits and volatile files into a structured XML block.
 */
export function formatRecentCommitsXmlImpl(
  commits: RecentCommitInfo[],
  volatileFiles: VolatileFileInfo[],
): string {
  if (!commits || commits.length === 0) {
    return "";
  }

  const sections: string[] = ["<recent_commits>"];
  for (const c of commits) {
    const authorAttr = escapeXml(c.author);
    const dateAttr = escapeXml(c.date);
    const hashAttr = escapeXml(c.hash);
    const titleText = escapeXml(c.title);

    sections.push(
      `  <commit hash="${hashAttr}" date="${dateAttr}" author="${authorAttr}">`,
    );
    sections.push(`    <title>${titleText}</title>`);
    if (c.files.length > 0) {
      sections.push("    <files>");
      for (const f of c.files) {
        sections.push(
          `      <file path="${escapeXml(f.path)}" status="${escapeXml(f.status)}" />`,
        );
      }
      sections.push("    </files>");
    }
    sections.push("  </commit>");
  }
  sections.push("</recent_commits>");

  if (volatileFiles && volatileFiles.length > 0) {
    sections.push("<volatile_files>");
    for (const v of volatileFiles) {
      sections.push(
        `  <file path="${escapeXml(v.path)}" touchCount="${v.touchCount}" latestStatus="${escapeXml(v.latestStatus)}" />`,
      );
    }
    sections.push("</volatile_files>");
  }

  return sections.join("\n");
}

export function extractPathsFromChangedFiles(
  entries: readonly ChangedFileDiff[],
): string[] {
  const seen = new Set<string>();
  const paths: string[] = [];
  for (const entry of entries) {
    if (entry.path && !seen.has(entry.path)) {
      seen.add(entry.path);
      paths.push(entry.path);
    }
    if (entry.previousPath && !seen.has(entry.previousPath)) {
      seen.add(entry.previousPath);
      paths.push(entry.previousPath);
    }
  }
  return paths;
}

export function mapCommitListItem(
  item: GitHubCommitListItem,
): RecentCommitInfo {
  const rawMsg =
    typeof item?.commit?.message === "string" ? item.commit.message : "";
  const title = rawMsg.split(/\r?\n/)[0] || "";
  const rawDate = item?.commit?.author?.date ?? item?.commit?.committer?.date;
  const rawAuthor = item?.commit?.author?.name;
  return {
    hash: typeof item?.sha === "string" ? item.sha : "",
    date: typeof rawDate === "string" ? rawDate : "",
    author: typeof rawAuthor === "string" ? rawAuthor : "",
    title,
    files: [],
  };
}

export function aggregateVolatileFiles(
  commits: RecentCommitInfo[],
): VolatileFileInfo[] {
  const fileMap = new Map<
    string,
    {
      path: string;
      touchCount: number;
      latestStatus: string;
      latestCommitIndex: number;
    }
  >();
  for (let cIdx = 0; cIdx < commits.length; cIdx++) {
    const commit = commits[cIdx];
    for (const f of commit.files) {
      if (!f.path) continue;
      const existing = fileMap.get(f.path);
      if (!existing) {
        fileMap.set(f.path, {
          path: f.path,
          touchCount: 1,
          latestStatus: f.status,
          latestCommitIndex: cIdx,
        });
      } else {
        existing.touchCount++;
      }
    }
  }

  return Array.from(fileMap.values())
    .sort((a, b) => {
      if (b.touchCount !== a.touchCount) {
        return b.touchCount - a.touchCount;
      }
      return a.latestCommitIndex - b.latestCommitIndex;
    })
    .map(({ path, touchCount, latestStatus }) => ({
      path,
      touchCount,
      latestStatus,
    }));
}

import { getPlatformMixLimits, type MixRequest, type MixResponse } from '../types';
import { clampLastCommitsCount } from '../../../../shared/mixLimits';
import { normalizeIncludeFileList, normalizeRepoPath } from '../../../../shared/repoPaths';
import { parseRepoOwner, getBranchHeadOid, commitSingleFileViaGraphQL, BranchNotFoundError } from '../utils/github';
import {
  buildChunkedMixXml,
  DEFAULT_MIX_INSTRUCTIONS,
  MAX_RECENT_COMMITS_CHARS,
  ONLY_LAST_COMMITS_METADATA_CHARS,
} from './mixChunker';
import {
  computeEffectiveDiffBudget,
  DIFF_REVIEW_INSTRUCTION,
  formatChangedFilesDiffXml,
  type ChangedFileDiff,
} from './mixDiff';
import { expandRelatedPaths } from './mixRelated';
import { capFileTree } from './mixSelection';
import { fetchOnlyLastCommits, fetchRecentCommitsAndVolatileFiles } from './recentCommits';
import { isDefaultIgnoredPath, scanTarGzipStream, TarScanError, type TarScanResult } from './mixerTarScan';

// Preserve the historical module surface for existing importers.
export { escapeCdata, shouldSkipTarEntry, extractHeadOidFromPaxHeader } from './mixerTarScan';

/**
 * A tarball 404 is ambiguous: GitHub returns the same status for a missing branch
 * and for a private/inaccessible repository. Verify the ref through GraphQL (only on
 * error) so the HUD can name the fix instead of repeating the raw 404.
 */
async function describeTarballNotFound(
  owner: string,
  repo: string,
  branch: string,
  token: string
): Promise<string> {
  try {
    const branchInfo = await getBranchHeadOid(owner, repo, branch, token);
    return ` The branch exists (HEAD ${branchInfo.headOid.slice(0, 7)}), so GitHub's tarball endpoint failed unexpectedly; verify the deployed worker and retry.`;
  } catch (err: any) {
    const message = err?.message || String(err);
    if (/Could not resolve to a Repository|not accessible|Repository .* not found/i.test(message)) {
      return ` Repository "${owner}/${repo}" was not found or is not accessible with this worker's GitHub token. Check the Repo field and the active account/worker.`;
    }
    if (err instanceof BranchNotFoundError || /Branch .* was not found/i.test(message)) {
      let defaultBranch = err instanceof BranchNotFoundError && err.defaultBranch ? err.defaultBranch : '';
      if (!defaultBranch && !(err instanceof BranchNotFoundError)) {
        try {
          const fallback = await getBranchHeadOid(owner, repo, '', token);
          defaultBranch = fallback.resolvedBranch || '';
        } catch {
          // Empty repository or no default branch: keep the generic branch hint.
        }
      }
      const suggestion = defaultBranch ? ` The repository's default branch is "${defaultBranch}".` : '';
      return ` Branch "${branch}" does not exist in "${owner}/${repo}".${suggestion} Update the Branch field in the HUD and retry.`;
    }
    return ` Could not verify "${owner}/${repo}@${branch}": ${message}`;
  }
}

/**
 * Handles POST /api/mix requests.
 * Fetches the repository tarball in a single HTTP subrequest, decompresses it on the fly,
 * filters files in Worker RAM without exceeding 128 MB, and outputs structured XML.
 */
export async function handleMixRequest(
  req: MixRequest,
  githubToken: string
): Promise<MixResponse> {
  let owner = '';
  let repo = '';
  try {
    const parsed = parseRepoOwner(req.repo);
    owner = parsed.owner;
    repo = parsed.repo;
  } catch (err: any) {
    return {
      status: 'ERROR',
      headOid: '',
      xmlContent: '',
      stats: { fileCount: 0, estimatedTokens: 0 },
      errorMessage: err.message || 'Invalid repository format'
    };
  }

  // The HUD field may contain a fully qualified ref; GitHub's tarball route expects
  // the plain branch name, and an empty/whitespace field falls back to the default.
  const resolvedBranch =
    (req.branch || '').trim().replace(/^refs\/heads\//, '') || 'main';
  const tarUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tarball/${encodeURIComponent(resolvedBranch)}`;
  const requestedIncludeFiles = normalizeIncludeFileList(req.includeFiles);
  const includeFileSet = requestedIncludeFiles.length > 0 ? new Set(requestedIncludeFiles) : undefined;
  const onlyLastCommits = req.onlyLastCommits === true;
  const includeDiffs = req.includeDiffs === true && onlyLastCommits;
  const includeRelatedFiles = req.includeRelatedFiles === true && onlyLastCommits;
  const requestedOnlyCount = clampLastCommitsCount(req.recentCommitsCount);
  const onlyCommitsPromise = onlyLastCommits
    ? fetchOnlyLastCommits(owner, repo, resolvedBranch, githubToken, requestedOnlyCount)
    : undefined;

  const res = await fetch(tarUrl, {
    headers: {
      Authorization: `Bearer ${githubToken}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Cloudflare-Worker-gemini-git-bridge'
    }
  });

  if (!res.ok) {
    const errorBody = await res.text().catch(() => '');
    const diagnosis = res.status === 404
      ? await describeTarballNotFound(owner, repo, resolvedBranch, githubToken)
      : '';
    return {
      status: 'ERROR',
      headOid: '',
      xmlContent: '',
      stats: { fileCount: 0, estimatedTokens: 0 },
      errorMessage: `GitHub tarball fetch failed with HTTP ${res.status} (${res.statusText}) for ${owner}/${repo}@${resolvedBranch}: ${errorBody}${diagnosis}`
    };
  }

  if (!res.body) {
    return {
      status: 'ERROR',
      headOid: '',
      xmlContent: '',
      stats: { fileCount: 0, estimatedTokens: 0 },
      errorMessage: 'GitHub tarball response body is empty'
    };
  }

  let onlyPaths: ReadonlySet<string> | undefined;
  let changedSet: ReadonlySet<string> | undefined;
  let relatedSet: ReadonlySet<string> | undefined;
  let onlyCommitsText = '';
  let onlyCommitsCount = 0;
  let changedFilesCapped = false;
  let changedFilesForDiff: ChangedFileDiff[] = [];
  let diffBaseOid = '';
  let diffNewestOid = '';
  let diffIncludesRootCommit = false;
  if (onlyLastCommits && onlyCommitsPromise) {
    const commitsResult = await onlyCommitsPromise;
    if (commitsResult.failed) {
      return {
        status: 'ERROR',
        headOid: '',
        xmlContent: '',
        stats: { fileCount: 0, estimatedTokens: 0 },
        errorMessage: `Only Last Commits mode could not load the commit history for ${owner}/${repo}@${resolvedBranch}. Verify the branch and the worker's GitHub token permissions, then retry.`
      };
    }
    if (commitsResult.commits.length === 0) {
      return {
        status: 'ERROR',
        headOid: '',
        xmlContent: '',
        stats: { fileCount: 0, estimatedTokens: 0 },
        errorMessage: `Only Last Commits mode found no commits on ${owner}/${repo}@${resolvedBranch}. Choose a branch with commit history or disable "Only Last Commits".`
      };
    }
    changedFilesCapped = commitsResult.changedFilesCapped === true;
    const changedPaths = commitsResult.changedPaths;
    if (changedPaths.length === 0) {
      return {
        status: 'ERROR',
        headOid: '',
        xmlContent: '',
        stats: { fileCount: 0, estimatedTokens: 0 },
        errorMessage: `Only Last Commits mode found no changed file paths in the last ${requestedOnlyCount} commit(s) of ${owner}/${repo}@${resolvedBranch}. The selected window may contain only an empty root commit; choose another branch, increase the commit count, or disable "Only Last Commits".`
      };
    }
    changedSet = new Set(changedPaths);
    relatedSet = includeRelatedFiles ? new Set(expandRelatedPaths(changedPaths)) : new Set<string>();
    onlyPaths = relatedSet.size > 0 ? new Set([...changedPaths, ...relatedSet]) : changedSet;
    onlyCommitsText = commitsResult.xmlContent;
    onlyCommitsCount = commitsResult.commits.length;
    changedFilesForDiff = commitsResult.changedFiles;
    diffBaseOid = commitsResult.baseOid;
    diffNewestOid = commitsResult.newestOid;
    diffIncludesRootCommit = commitsResult.includesRootCommit;
  }

  let scan: TarScanResult;
  try {
    scan = await scanTarGzipStream(res.body, req.includePaths, {
      disableRepomixIgnore: req.disableRepomixIgnore === true,
      disableRepomixIgnoreCf: req.disableRepomixIgnoreCf === true,
      onlyPaths,
      includeFiles: includeFileSet,
    });
  } catch (err: any) {
    if (err instanceof TarScanError) {
      return {
        status: 'ERROR',
        headOid: err.headOid || '',
        xmlContent: '',
        stats: { fileCount: 0, estimatedTokens: 0 },
        errorMessage: err.message
      };
    }
    throw err;
  }

  let headOid = scan.headOid;
  const fileTreeEntries = scan.fileTreeEntries;
  const files = scan.files;
  const missingIncludePaths = scan.missingIncludePaths;
  const includedPaths = new Set(files.map((f) => normalizeRepoPath(f.path)));
  const skippedPaths = new Set((scan.skippedFiles || []).map((s) => normalizeRepoPath(s.path)));
  const missingIncludeFiles = requestedIncludeFiles.filter(
    (p) => !includedPaths.has(p) && !skippedPaths.has(p)
  );
  const isIncludableFile = (filePath: string): boolean => {
    const canonical = normalizeRepoPath(filePath);
    return (
      (canonical !== '.repomixignore' && canonical !== '.repomixignore.cf') ||
      includeFileSet?.has(canonical) === true
    );
  };

  // Guarantee 40-character headOid
  if (!headOid || !/^[0-9a-fA-F]{40}$/.test(headOid)) {
    try {
      const branchInfo = await getBranchHeadOid(owner, repo, resolvedBranch, githubToken);
      headOid = branchInfo.headOid;
    } catch (err: any) {
      return {
        status: 'ERROR',
        headOid: '',
        xmlContent: '',
        stats: { fileCount: 0, estimatedTokens: 0 },
        errorMessage: `Failed to resolve 40-character HEAD commit OID: ${err.message}`
      };
    }
  }

  // Only-mode inclusion guard: require at least one surviving changed (or explicitly included) file.
  if (onlyLastCommits && onlyPaths && changedSet) {
    const survivingChangedCount = files.filter((file) => {
      if (!isIncludableFile(file.path)) return false;
      const canonical = normalizeRepoPath(file.path);
      return changedSet!.has(canonical) || includeFileSet?.has(canonical) === true;
    }).length;
    if (survivingChangedCount === 0) {
      const emptyScanSkippedFiles =
        scan.skippedFiles && scan.skippedFiles.length > 0 ? scan.skippedFiles : undefined;
      return {
        status: 'ERROR',
        headOid,
        xmlContent: '',
        stats: { fileCount: 0, estimatedTokens: 0 },
        errorMessage: `Only Last Commits mode matched ${changedSet.size} changed path(s) in the last ${requestedOnlyCount} commit(s) of ${owner}/${repo}@${resolvedBranch}, but none are included in the mix. The changed files may have been deleted, exceed the 512 KB skip limit, or be filtered out by includePaths/.repomixignore. Adjust the filters, increase the commit count, or disable "Only Last Commits".`,
        ...(missingIncludeFiles.length > 0 ? { missingIncludeFiles } : {}),
        ...(emptyScanSkippedFiles ? { skippedFiles: emptyScanSkippedFiles } : {})
      };
    }
  }

  // Normal-mode inclusion guard: a scan that keeps zero includable files is never a usable mix.
  const includableFiles = files.filter((file) => isIncludableFile(file.path));
  if (includableFiles.length === 0) {
    const missingIncludesClause =
      missingIncludePaths && missingIncludePaths.length > 0
        ? ` Include path(s) not found in ${owner}/${repo}@${resolvedBranch}: ${missingIncludePaths.join(', ')}.`
        : '';
    const missingFilesClause =
      missingIncludeFiles.length > 0
        ? ` Additional file(s) not included: ${missingIncludeFiles.join(', ')}.`
        : '';
    return {
      status: 'ERROR',
      headOid,
      xmlContent: '',
      stats: { fileCount: 0, estimatedTokens: 0 },
      errorMessage: `RepoMix produced 0 includable files for ${owner}/${repo}@${resolvedBranch}.${missingIncludesClause}${missingFilesClause} The repository may be empty, or all matching files are filtered out by built-in noise rules, .repomixignore, the 512 KB/file limit, or binary detection. Adjust Include Paths, .repomixignore, or choose another branch.`,
      ...(missingIncludePaths && missingIncludePaths.length > 0 ? { missingIncludePaths } : {}),
      ...(missingIncludeFiles.length > 0 ? { missingIncludeFiles } : {}),
      ...(scan.skippedFiles && scan.skippedFiles.length > 0 ? { skippedFiles: scan.skippedFiles } : {})
    };
  }

  // Fetch recent commits & volatile files only on explicit opt-in (default: false)
  let recentCommitsText = onlyCommitsText;
  let recentCommitsCount = onlyCommitsCount;
  let volatileFilesCount = 0;
  if (req.includeRecentCommits === true) {
    if (!onlyLastCommits) {
      try {
        const commitsResult = await fetchRecentCommitsAndVolatileFiles(
          owner,
          repo,
          resolvedBranch,
          githubToken,
          req.recentCommitsCount || 3
        );
        recentCommitsText = commitsResult.xmlContent;
        recentCommitsCount = commitsResult.commits.length;
        volatileFilesCount = commitsResult.volatileFiles.length;
      } catch {
        // Graceful fallback
      }
    }
  }

  const diffResult = includeDiffs
    ? (() => {
        const limits = getPlatformMixLimits(req.clientPlatform);
        const requestedMaxChars = req.maxChunkChars ?? limits.defaultChars;
        const requestedMaxBytes = req.maxChunkBytes ?? limits.hardLimit;
        const requestedMaxTokens = req.maxChunkTokens ?? Math.ceil(limits.hardLimit / 4);
        const canEscalateBudget =
          (req.maxChunkChars === undefined || req.maxChunkChars === limits.defaultChars) &&
          req.maxChunkBytes === undefined &&
          req.maxChunkTokens === undefined;
        const effectiveMaxChars = Math.min(
          requestedMaxChars,
          requestedMaxBytes,
          requestedMaxTokens * 4,
          limits.hardLimit
        );
        const maxPackBudget = canEscalateBudget ? limits.hardLimit : effectiveMaxChars;
        const maxTreeChars = Math.min(Math.floor(effectiveMaxChars * 0.45), limits.maxTreeChars);
        const cappedTreeLen = capFileTree(fileTreeEntries, maxTreeChars).length;
        const baseOverheadEstimate =
          DEFAULT_MIX_INSTRUCTIONS.length +
          DIFF_REVIEW_INSTRUCTION.length +
          Math.min(MAX_RECENT_COMMITS_CHARS, recentCommitsText.length) +
          cappedTreeLen +
          600;
        const diffBudget = computeEffectiveDiffBudget({
          platformMaxDiffChars: limits.maxDiffChars,
          platformMaxFileChars: limits.maxDiffFileChars,
          maxPackBudget,
          baseOverheadEstimate,
        });
        return formatChangedFilesDiffXml(changedFilesForDiff, {
          baseOid: diffBaseOid,
          headOid: diffNewestOid || headOid,
          commitCount: onlyCommitsCount,
          capped: changedFilesCapped,
          includesRootCommit: diffIncludesRootCommit,
          maxChars: diffBudget.maxChars,
          maxFileChars: diffBudget.maxFileChars,
          includePaths: req.includePaths,
          includeFiles: includeFileSet,
          ignorePatterns: scan.ignorePatterns,
          isDefaultIgnored: isDefaultIgnoredPath,
        });
      })()
    : { xml: '', fileCount: 0, truncated: false };

  // Partition files and build structured XML representation(s)
  let mixResult;
  try {
    mixResult = buildChunkedMixXml({
      owner,
      repo,
      branch: resolvedBranch,
      headOid,
      fileTreeEntries,
      files,
      priorityPaths: includeFileSet,
      recentCommitsText,
      recentCommitsMaxChars:
        includeDiffs && diffResult.xml
          ? MAX_RECENT_COMMITS_CHARS
          : onlyLastCommits
            ? ONLY_LAST_COMMITS_METADATA_CHARS
            : undefined,
      diffText: diffResult.xml || undefined,
      extraInstructions: diffResult.xml ? [DIFF_REVIEW_INSTRUCTION] : undefined,
      clientPlatform: req.clientPlatform,
      maxChunkChars: req.maxChunkChars,
      maxChunkBytes: req.maxChunkBytes,
      maxChunkTokens: req.maxChunkTokens,
      splitOutput: req.splitOutput,
      enableContinuation: req.enableContinuation === true,
    });
  } catch (err: any) {
    return {
      status: 'ERROR',
      headOid,
      xmlContent: '',
      stats: { fileCount: 0, estimatedTokens: 0 },
      errorMessage: err.message || 'Failed to build chunked mix XML',
      ...(missingIncludePaths && missingIncludePaths.length > 0 ? { missingIncludePaths } : {}),
      ...(missingIncludeFiles.length > 0 ? { missingIncludeFiles } : {}),
      ...(scan.skippedFiles && scan.skippedFiles.length > 0 ? { skippedFiles: scan.skippedFiles } : {})
    };
  }

  const relatedFileCount =
    includeRelatedFiles && relatedSet && changedSet
      ? includableFiles.filter((file) => {
          const canonical = normalizeRepoPath(file.path);
          return relatedSet!.has(canonical) && !changedSet!.has(canonical);
        }).length
      : 0;
  const onlyModeStats =
    onlyLastCommits && changedSet
      ? {
          changedFileCount: changedSet.size,
          ...(changedFilesCapped ? { changedFilesCapped: true } : {}),
          ...(includeRelatedFiles ? { relatedFileCount } : {}),
          ...(includeDiffs
            ? {
                diffFileCount: diffResult.fileCount,
                diffChars: diffResult.xml.length,
                diffTruncated: diffResult.truncated,
              }
            : {}),
        }
      : {};

  let persistedCommitOid: string | undefined;

  // Persist to GitHub if requested
  if (req.persistToGitHub === true) {
    try {
      const commitRes = await commitSingleFileViaGraphQL({
        repo: `${owner}/${repo}`,
        branch: resolvedBranch,
        expectedHeadOid: headOid,
        path: '_context/repo-mix.xml',
        content: mixResult.xmlContent,
        commitMessage: 'chore(context): update repo-mix.xml snapshot',
        token: githubToken
      });
      persistedCommitOid = commitRes.oid;
      headOid = commitRes.oid;
    } catch (err: any) {
      const skippedFiles = scan.skippedFiles && scan.skippedFiles.length > 0 ? scan.skippedFiles : undefined;
      return {
        status: 'ERROR',
        headOid,
        xmlContent: mixResult.xmlContent,
        parts: mixResult.parts,
        ...(mixResult.continuationParts?.length ? { continuationParts: mixResult.continuationParts } : {}),
        isChunked: mixResult.isChunked,
        ...(mixResult.truncation ? { truncation: mixResult.truncation } : {}),
        stats: {
          ...mixResult.stats,
          ...(recentCommitsCount > 0 ? { recentCommitsCount, volatileFilesCount } : {}),
          ...onlyModeStats
        },
        errorMessage: `Failed to persist repo-mix.xml snapshot to GitHub: ${err.message}`,
        ...(missingIncludePaths && missingIncludePaths.length > 0 ? { missingIncludePaths } : {}),
        ...(missingIncludeFiles.length > 0 ? { missingIncludeFiles } : {}),
        ...(skippedFiles ? { skippedFiles } : {})
      };
    }
  }

  const skippedFiles = scan.skippedFiles && scan.skippedFiles.length > 0 ? scan.skippedFiles : undefined;

  return {
    status: 'OK',
    headOid,
    xmlContent: mixResult.xmlContent,
    parts: mixResult.parts,
    ...(mixResult.continuationParts?.length ? { continuationParts: mixResult.continuationParts } : {}),
    isChunked: mixResult.isChunked,
    ...(mixResult.truncation ? { truncation: mixResult.truncation } : {}),
    stats: {
      ...mixResult.stats,
      ...(recentCommitsCount > 0 ? { recentCommitsCount, volatileFilesCount } : {}),
      ...onlyModeStats
    },
    ...(persistedCommitOid ? { persistedCommitOid } : {}),
    ...(missingIncludePaths && missingIncludePaths.length > 0 ? { missingIncludePaths } : {}),
    ...(missingIncludeFiles.length > 0 ? { missingIncludeFiles } : {}),
    ...(skippedFiles ? { skippedFiles } : {})
  };
}

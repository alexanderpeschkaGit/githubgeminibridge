import type { MixRequest, MixResponse } from '../types';
import { clampLastCommitsCount } from '../../../../shared/mixLimits';
import { normalizeRepoPath } from '../../../../shared/repoPaths';
import { parseRepoOwner, getBranchHeadOid, commitSingleFileViaGraphQL } from '../utils/github';
import {
  buildChunkedMixXml,
  DEFAULT_MIX_INSTRUCTIONS,
  MAX_RECENT_COMMITS_CHARS,
  ONLY_LAST_COMMITS_METADATA_CHARS,
} from './mixChunker';
import { buildScopedDiffXmlForMix, DIFF_REVIEW_INSTRUCTION, type ChangedFileDiff } from './mixDiff';
import { createRelatedTestMatcher, expandRelatedPaths } from './mixRelated';
import {
  buildIncludeFileScope,
  buildMixBaseResponse,
  buildMixErrorResponse,
  buildZeroFilesErrorResponse,
  computeMissingIncludeFiles,
  countSurvivingChangedFiles,
  countSurvivingRelatedFiles,
  estimateFilesTotalChars,
  isFullHexOid,
  isIncludableMixFile,
  normalizeMixBranch,
  resolveTarballRef,
} from './mixRequestHelpers';
import { capFileTree } from './mixSelection';
import { fetchOnlyLastCommits, fetchRecentCommitsAndVolatileFiles } from './recentCommits';
import { describeTarballAuthFailure, describeTarballNotFound } from './mixerTarErrors';
import {
  isDefaultIgnoredPath,
  isFilesOnlyScopeActive,
  scanTarGzipStream,
  TarScanError,
  type TarScanResult,
} from './mixerTarScan';
import { partitionIncludeExcludePaths } from '../utils/tarUtils';

// Preserve the historical module surface for existing importers.
export { escapeCdata, shouldSkipTarEntry, extractHeadOidFromPaxHeader } from './mixerTarScan';

/**
 * Handles POST /api/mix requests.
 * Fetches the repository tarball in a single HTTP subrequest, decompresses it on the fly,
 * filters files in Worker RAM without exceeding 128 MB, and outputs structured XML.
 */
export async function handleMixRequest(req: MixRequest, githubToken: string): Promise<MixResponse> {
  let owner = '';
  let repo = '';
  try {
    const parsed = parseRepoOwner(req.repo);
    owner = parsed.owner;
    repo = parsed.repo;
  } catch (err: any) {
    return buildMixErrorResponse(err.message || 'Invalid repository format');
  }

  // The HUD field may contain a fully qualified ref; GitHub's tarball route expects
  // the plain branch name, and an empty/whitespace field falls back to the default.
  const resolvedBranch = normalizeMixBranch(req.branch);
  const { requestedIncludeFiles, includeFileSet } = buildIncludeFileScope(req.includeFiles);
  const onlyIncludePaths = req.onlyIncludePaths !== false;
  const onlyIncludeFiles = req.onlyIncludeFiles === true;
  const filesOnlyActive = isFilesOnlyScopeActive(req.includePaths, includeFileSet, {
    onlyIncludePaths,
    onlyIncludeFiles,
  });
  const onlyLastCommits = req.onlyLastCommits === true && !filesOnlyActive;
  const includeDiffs = req.includeDiffs === true && onlyLastCommits;
  const includeRelatedFiles = req.includeRelatedFiles === true && onlyLastCommits;
  const includeFilesRelatedActive =
    onlyIncludeFiles && requestedIncludeFiles.length > 0 && req.includeFilesRelated === true;
  const filesRelatedSet = includeFilesRelatedActive
    ? new Set(expandRelatedPaths(requestedIncludeFiles))
    : undefined;
  const filesRelatedTestMatcher = includeFilesRelatedActive
    ? createRelatedTestMatcher(requestedIncludeFiles)
    : undefined;
  const requestedOnlyCount = clampLastCommitsCount(req.recentCommitsCount);

  let onlyPaths: ReadonlySet<string> | undefined;
  let changedSet: ReadonlySet<string> | undefined;
  let relatedSet: Set<string> | undefined;
  let relatedTestMatcher: ((normalizedPath: string) => number) | undefined;
  let onlyCommitsText = '';
  let onlyCommitsCount = 0;
  let changedFilesCapped = false;
  let changedFilesForDiff: ChangedFileDiff[] = [];
  let diffBaseOid = '';
  let diffNewestOid = '';
  let diffIncludesRootCommit = false;
  if (onlyLastCommits) {
    const commitsResult = await fetchOnlyLastCommits(owner, repo, resolvedBranch, githubToken, requestedOnlyCount);
    if (commitsResult.failed) {
      return buildMixErrorResponse(
        `Only Last Commits mode could not load the commit history for ${owner}/${repo}@${resolvedBranch}. Verify the branch and the worker's GitHub token permissions, then retry.`,
      );
    }
    if (commitsResult.commits.length === 0) {
      return buildMixErrorResponse(
        `Only Last Commits mode found no commits on ${owner}/${repo}@${resolvedBranch}. Choose a branch with commit history or disable "Only Last Commits".`,
      );
    }
    changedFilesCapped = commitsResult.changedFilesCapped === true;
    const changedPaths = commitsResult.changedPaths;
    if (changedPaths.length === 0) {
      return buildMixErrorResponse(
        `Only Last Commits mode found no changed file paths in the last ${requestedOnlyCount} commit(s) of ${owner}/${repo}@${resolvedBranch}. The selected window may contain only an empty root commit; choose another branch, increase the commit count, or disable "Only Last Commits".`,
      );
    }
    changedSet = new Set(changedPaths);
    relatedSet = includeRelatedFiles ? new Set(expandRelatedPaths(changedPaths)) : new Set<string>();
    relatedTestMatcher = includeRelatedFiles ? createRelatedTestMatcher(changedPaths) : undefined;
    onlyPaths = relatedSet.size > 0 ? new Set([...changedPaths, ...relatedSet]) : changedSet;
    onlyCommitsText = commitsResult.xmlContent;
    onlyCommitsCount = commitsResult.commits.length;
    changedFilesForDiff = commitsResult.changedFiles;
    diffBaseOid = commitsResult.baseOid;
    diffNewestOid = commitsResult.newestOid;
    diffIncludesRootCommit = commitsResult.includesRootCommit;
  }

  const tarRef = resolveTarballRef(onlyLastCommits, diffNewestOid, resolvedBranch);
  const tarUrl = `https://api.github.com/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}/tarball/${encodeURIComponent(tarRef)}`;

  const res = await fetch(tarUrl, {
    headers: {
      Authorization: `Bearer ${githubToken}`,
      Accept: 'application/vnd.github+json',
      'User-Agent': 'Cloudflare-Worker-gemini-git-bridge',
    },
  });

  if (!res.ok) {
    const errorBody = await res.text().catch(() => '');
    const isAuthStatus = res.status === 401 || res.status === 403;
    const authDiagnosis = describeTarballAuthFailure(res.status, errorBody, owner, repo);
    const diagnosis =
      authDiagnosis ||
      (res.status === 404 ? await describeTarballNotFound(owner, repo, resolvedBranch, githubToken) : '');
    const safeErrorBody = isAuthStatus ? '' : errorBody;
    return buildMixErrorResponse(
      `GitHub tarball fetch failed with HTTP ${res.status} (${res.statusText}) for ${owner}/${repo}@${resolvedBranch}: ${safeErrorBody}${diagnosis}`,
    );
  }

  if (!res.body) {
    return buildMixErrorResponse('GitHub tarball response body is empty');
  }

  let scan: TarScanResult;
  try {
    scan = await scanTarGzipStream(res.body, req.includePaths, {
      disableRepomixIgnore: req.disableRepomixIgnore === true,
      disableRepomixIgnoreCf: req.disableRepomixIgnoreCf === true,
      onlyPaths,
      includeFiles: includeFileSet,
      onlyIncludePaths,
      onlyIncludeFiles,
      matchRelatedTest: relatedTestMatcher,
      relatedFiles: filesRelatedSet,
      matchFilesRelatedTest: filesRelatedTestMatcher,
    });
  } catch (err: any) {
    if (err instanceof TarScanError) {
      return buildMixErrorResponse(err.message, { headOid: err.headOid || '' });
    }
    throw err;
  }

  const effectiveRelatedSet =
    relatedSet || filesRelatedSet || scan.matchedRelatedTestPaths?.length
      ? new Set<string>([
          ...(relatedSet ?? []),
          ...(filesRelatedSet ?? []),
          ...(scan.matchedRelatedTestPaths?.map((matchedPath) => normalizeRepoPath(matchedPath)) ?? []),
        ])
      : undefined;

  let headOid = scan.headOid;
  const fileTreeEntries = scan.fileTreeEntries;
  const files = scan.files;
  const missingIncludePaths = scan.missingIncludePaths;
  const missingIncludeFiles = computeMissingIncludeFiles(requestedIncludeFiles, files, scan.skippedFiles);

  // Guarantee 40-character headOid (reuse already-pinned diffNewestOid in onlyLastCommits mode before hitting GraphQL)
  if (!isFullHexOid(headOid) && onlyLastCommits && isFullHexOid(diffNewestOid)) {
    headOid = diffNewestOid.toLowerCase();
  }
  if (!isFullHexOid(headOid)) {
    try {
      const branchInfo = await getBranchHeadOid(owner, repo, resolvedBranch, githubToken);
      headOid = branchInfo.headOid;
    } catch (err: any) {
      return buildMixErrorResponse(`Failed to resolve 40-character HEAD commit OID: ${err.message}`);
    }
  }

  // Only-mode inclusion guard: require at least one surviving changed, additive-folder, or explicitly included file.
  if (onlyLastCommits && onlyPaths && changedSet) {
    const additiveIncludePrefixes = !onlyIncludePaths
      ? partitionIncludeExcludePaths(req.includePaths).positiveIncludes
      : undefined;
    const survivingChangedCount = countSurvivingChangedFiles(
      files,
      changedSet,
      includeFileSet,
      additiveIncludePrefixes,
    );
    if (survivingChangedCount === 0) {
      return buildMixErrorResponse(
        `Only Last Commits mode matched ${changedSet.size} changed path(s) in the last ${requestedOnlyCount} commit(s) of ${owner}/${repo}@${resolvedBranch}, but none are included in the mix. The changed files may have been deleted, exceed the 512 KB skip limit, or be filtered out by includePaths/.repomixignore. Adjust the filters, increase the commit count, or disable "Only Last Commits".`,
        { headOid, missingIncludeFiles, skippedFiles: scan.skippedFiles },
      );
    }
  }

  // Normal-mode inclusion guard: a scan that keeps zero includable files is never a usable mix.
  const includableFiles = files.filter((file) => isIncludableMixFile(file.path, includeFileSet));
  if (includableFiles.length === 0) {
    return buildZeroFilesErrorResponse({
      owner,
      repo,
      resolvedBranch,
      headOid,
      missingIncludePaths,
      missingIncludeFiles,
      skippedFiles: scan.skippedFiles,
    });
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
          req.recentCommitsCount || 3,
        );
        recentCommitsText = commitsResult.xmlContent;
        recentCommitsCount = commitsResult.commits.length;
        volatileFilesCount = commitsResult.volatileFiles.length;
      } catch {
        // Graceful fallback
      }
    }
  }

  const filesTotalChars = estimateFilesTotalChars(files);
  const diffResult = includeDiffs
    ? buildScopedDiffXmlForMix({
        changedFiles: changedFilesForDiff,
        request: req,
        fileTreeEntries,
        recentCommitsLength: recentCommitsText.length,
        defaultInstructionsLength: DEFAULT_MIX_INSTRUCTIONS.length,
        maxRecentCommitsChars: MAX_RECENT_COMMITS_CHARS,
        capFileTree,
        baseOid: diffBaseOid,
        headOid: diffNewestOid || headOid,
        commitCount: onlyCommitsCount,
        capped: changedFilesCapped,
        includesRootCommit: diffIncludesRootCommit,
        includeFiles: includeFileSet,
        ignorePatterns: scan.ignorePatterns,
        bridgeIgnoreGlobs: scan.bridgeIgnoreGlobs,
        isDefaultIgnored: isDefaultIgnoredPath,
        filesTotalChars,
      })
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
      maxTotalChars: req.maxTotalChars,
      maxChunkBytes: req.maxChunkBytes,
      maxChunkTokens: req.maxChunkTokens,
      splitOutput: req.splitOutput,
      enableContinuation: req.enableContinuation === true,
    });
  } catch (err: any) {
    return buildMixErrorResponse(err.message || 'Failed to build chunked mix XML', {
      headOid,
      missingIncludePaths,
      missingIncludeFiles,
      skippedFiles: scan.skippedFiles,
    });
  }

  const relatedFileCount =
    includeRelatedFiles || includeFilesRelatedActive
      ? countSurvivingRelatedFiles(includableFiles, effectiveRelatedSet, changedSet, includeFileSet)
      : 0;
  const baseResponse = buildMixBaseResponse({
    mixResult,
    recentCommitsCount,
    volatileFilesCount,
    onlyLastCommits,
    changedSet,
    changedFilesCapped,
    includeRelatedFiles: includeRelatedFiles || includeFilesRelatedActive,
    relatedFileCount,
    includeDiffs,
    diffResult,
    missingIncludePaths,
    missingIncludeFiles,
    skippedFiles: scan.skippedFiles,
  });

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
        token: githubToken,
      });
      persistedCommitOid = commitRes.oid;
      headOid = commitRes.oid;
    } catch (err: any) {
      return {
        status: 'ERROR',
        headOid,
        ...baseResponse,
        errorMessage: `Failed to persist repo-mix.xml snapshot to GitHub: ${err.message}`,
      };
    }
  }

  return {
    status: 'OK',
    headOid,
    ...baseResponse,
    ...(persistedCommitOid ? { persistedCommitOid } : {}),
  };
}

import type { FileChangeInput } from '../types';
import { normalizeRepoPath } from '../../../../shared/repoPaths';
import { utf8ToBase64 } from '../utils/encoding';
import { ClientValidationError, UpstreamRequestError } from '../utils/githubError';
import {
  validateNoPlaceholders,
  parseSearchReplaceBlocks,
  applySearchReplace,
  normalizePatchedLineEndings,
} from './searchReplace';
import { isUnifiedDiff, applyUnifiedDiff, extractUnifiedDiffAddedLines } from './unifiedDiff';

export function fileChangeNeedsExistingContent(fileInput: FileChangeInput): boolean {
  if (typeof fileInput.search === 'string' && typeof fileInput.replace === 'string') return true;
  if (Array.isArray(fileInput.patches) && fileInput.patches.length > 0) return true;
  const diffToCheck = fileInput.diff || fileInput.content || '';
  return diffToCheck.includes('<<<<<<<') || diffToCheck.includes('=====') || isUnifiedDiff(diffToCheck);
}

/**
 * Resolves a FileChangeInput into full updated file content.
 * Kept for 100% backward compatibility with V1 routes (/push, /commit).
 */
export async function resolveFileContent(
  fileInput: FileChangeInput,
  existingContentFetcher: (path: string) => Promise<string>,
): Promise<string> {
  const patchesToApply: { search: string; replace: string }[] = [];

  if (typeof fileInput.search === 'string' && typeof fileInput.replace === 'string') {
    patchesToApply.push({
      search: fileInput.search,
      replace: fileInput.replace,
    });
  }

  if (Array.isArray(fileInput.patches)) {
    for (const p of fileInput.patches) {
      if (typeof p.search === 'string' && typeof p.replace === 'string') {
        patchesToApply.push(p);
      }
    }
  }

  const diffToCheck = fileInput.diff || fileInput.content || '';
  const hasSearchReplaceMarkers = diffToCheck.includes('<<<<<<<') || diffToCheck.includes('=====');
  if (hasSearchReplaceMarkers) {
    const parsed = parseSearchReplaceBlocks(diffToCheck);
    patchesToApply.push(...parsed);
  }

  const hasUnifiedDiff = !hasSearchReplaceMarkers && isUnifiedDiff(diffToCheck);

  if (patchesToApply.length === 0 && !hasUnifiedDiff) {
    if (typeof fileInput.content === 'string') {
      const normalizedContent = normalizePatchedLineEndings(fileInput.content, fileInput.path, true);
      validateNoPlaceholders(normalizedContent, fileInput.path);
      return normalizedContent;
    }
    throw new Error(
      `File change for "${fileInput.path}" must provide either "content", search/replace patches, or a unified diff.`,
    );
  }

  for (const patch of patchesToApply) {
    validateNoPlaceholders(patch.replace, fileInput.path);
  }
  if (hasUnifiedDiff) {
    validateNoPlaceholders(extractUnifiedDiffAddedLines(diffToCheck), fileInput.path);
  }

  const existingContent = await existingContentFetcher(fileInput.path);
  let resolved = existingContent;

  for (const patch of patchesToApply) {
    resolved = applySearchReplace(resolved, patch.search, patch.replace, fileInput.path);
  }
  if (hasUnifiedDiff) {
    resolved = applyUnifiedDiff(resolved, diffToCheck, fileInput.path);
  }

  resolved = normalizePatchedLineEndings(resolved, fileInput.path, false);
  validateNoPlaceholders(resolved, fileInput.path);
  return resolved;
}

/**
 * Applies sequential V1 FileChangeInput items against a mutable workingFiles snapshot
 * and prunes any paths targeted for deletion before committing.
 */
export async function applyV1ChangesInMemory(params: {
  normalizedChanges: FileChangeInput[];
  formattedDeletions: { path: string }[];
  existingFiles: Record<string, string | null>;
  commitBranch: string;
  commitExpectedHeadOid: string;
}): Promise<{
  additions: { path: string; contents: string }[];
  deletions: { path: string }[];
}> {
  const workingFiles: Record<string, string | null> = {
    ...params.existingFiles,
  };
  const additionsMap = new Map<string, string>();

  for (const fileInput of params.normalizedChanges) {
    const contentFetcher = async (requestedPath: string): Promise<string> => {
      const norm = normalizeRepoPath(requestedPath);
      const current = workingFiles[norm];
      if (typeof current === 'string') return current;
      throw new ClientValidationError(
        `Target file "${norm}" does not exist on branch "${params.commitBranch}" at revision ${params.commitExpectedHeadOid.slice(0, 7)}.`,
      );
    };

    let resolvedText: string;
    try {
      resolvedText = await resolveFileContent(fileInput, contentFetcher);
    } catch (err: any) {
      if (err instanceof ClientValidationError || err instanceof UpstreamRequestError) throw err;
      throw new ClientValidationError(err?.message || 'Invalid file change payload');
    }
    workingFiles[fileInput.path] = resolvedText;
    additionsMap.set(fileInput.path, utf8ToBase64(resolvedText));
  }

  for (const del of params.formattedDeletions) {
    additionsMap.delete(del.path);
  }

  const additions = Array.from(additionsMap, ([path, contents]) => ({
    path,
    contents,
  }));
  return { additions, deletions: params.formattedDeletions };
}

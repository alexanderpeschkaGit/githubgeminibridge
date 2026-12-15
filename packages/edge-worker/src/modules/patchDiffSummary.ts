import type { FilePatchOperation, PatchFileDiffSummary } from '../types';
import {
  EOL_ONLY_DIFF_META_LINE,
  buildCreateUnifiedDiff,
  buildDeleteUnifiedDiff,
  buildUnifiedDiffFromContents,
  splitLinesForDiff,
} from '../../../../shared/lineDiff';

export const MAX_FILE_DIFF_CHARS = 24_000;
export const MAX_TOTAL_DIFF_CHARS = 80_000;

export {
  EOL_ONLY_DIFF_META_LINE,
  buildCreateUnifiedDiff,
  buildDeleteUnifiedDiff,
  buildUnifiedDiffFromContents,
  splitLinesForDiff,
};

function capUnifiedDiffText(
  text: string,
  budgetChars: number,
): { unifiedDiff: string; truncated: boolean } {
  if (budgetChars <= 0) {
    return { unifiedDiff: '', truncated: text.length > 0 };
  }
  if (text.length <= budgetChars) {
    return { unifiedDiff: text, truncated: false };
  }
  const notice = '\n... [diff truncated]';
  if (budgetChars < notice.length) {
    return { unifiedDiff: '', truncated: true };
  }
  const sliceLimit = budgetChars - notice.length;
  const sliced = text.slice(0, sliceLimit);
  const lastNewline = sliced.lastIndexOf('\n');
  const cleanHead = lastNewline > 0 ? sliced.slice(0, lastNewline) : sliced;
  return {
    unifiedDiff: `${cleanHead}${notice}`,
    truncated: true,
  };
}

export function buildDryRunDiffSummary(
  patches: FilePatchOperation[],
  existingFiles: Record<string, string | null>,
  resultingFiles: Record<string, string>,
  deletions: { path: string }[],
): PatchFileDiffSummary[] {
  const deletedSet = new Set(deletions.map((entry) => entry.path));
  const orderedPaths: string[] = [];
  const seen = new Set<string>();

  for (const op of patches) {
    if (!seen.has(op.path)) {
      seen.add(op.path);
      orderedPaths.push(op.path);
    }
  }
  for (const path of Object.keys(resultingFiles)) {
    if (!seen.has(path)) {
      seen.add(path);
      orderedPaths.push(path);
    }
  }
  for (const entry of deletions) {
    if (!seen.has(entry.path)) {
      seen.add(entry.path);
      orderedPaths.push(entry.path);
    }
  }

  const summaries: PatchFileDiffSummary[] = [];
  let remainingTotalChars = MAX_TOTAL_DIFF_CHARS;

  for (const path of orderedPaths) {
    const baseContent = Object.prototype.hasOwnProperty.call(existingFiles, path) ? existingFiles[path] : null;
    const isDeleted = deletedSet.has(path);
    const hasResulting = Object.prototype.hasOwnProperty.call(resultingFiles, path);

    let action: 'create' | 'modify' | 'delete' | null = null;
    let rawStats: { additions: number; deletions: number; unifiedDiff: string } | null = null;

    if (isDeleted && baseContent !== null && baseContent !== undefined) {
      action = 'delete';
      rawStats = buildDeleteUnifiedDiff(baseContent);
    } else if (hasResulting) {
      const nextContent = resultingFiles[path];
      if (baseContent === null || baseContent === undefined) {
        action = 'create';
        rawStats = buildCreateUnifiedDiff(nextContent);
      } else if (nextContent !== baseContent) {
        action = 'modify';
        rawStats = buildUnifiedDiffFromContents(baseContent, nextContent);
      }
    }

    if (!action || !rawStats) {
      continue;
    }

    const fileBudget = Math.min(MAX_FILE_DIFF_CHARS, remainingTotalChars);
    const capped = capUnifiedDiffText(rawStats.unifiedDiff, fileBudget);
    remainingTotalChars = Math.max(0, remainingTotalChars - capped.unifiedDiff.length);

    summaries.push({
      path,
      action,
      additions: rawStats.additions,
      deletions: rawStats.deletions,
      unifiedDiff: capped.unifiedDiff,
      ...(capped.truncated ? { truncated: true } : {}),
    });
  }

  return summaries;
}

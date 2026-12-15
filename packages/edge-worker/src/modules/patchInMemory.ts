import type { FilePatchOperation, GeminiPatchPayload, LinterError, PatchBlock } from '../types';
import {
  AmbiguousSearchMatchError,
  LLM_PLACEHOLDER_PATTERNS,
  applySearchReplace,
  checkPlaceholderErrors,
  normalizePatchedLineEndings,
} from './searchReplace';
import { applyUnifiedDiff, extractUnifiedDiffAddedLines, UnifiedDiffHunkError } from './unifiedDiff';
import { runPreflightLinter } from './linter';
import { compactSnippetPreview, findClosestSearchMatch, stripTargetSnippetTail } from './patchDiagnostics';
import { runBuiltinPreflightRules } from './preflightRules';

/**
 * Stage 4 Linter Hook type: enables modules/linter.ts to inject AST/syntax checks
 * into the patch preflight pipeline without modifying patcher.ts.
 */
export type PreflightLinterHook = (
  files: { path: string; content: string }[],
  preflight?: GeminiPatchPayload['preflight'],
) => Promise<LinterError[]> | LinterError[];

/**
 * Non-throwing helper that checks LLM_PLACEHOLDER_PATTERNS and returns
 * aggregated LinterError items for Stage 2 & 4 non-fail-fast error reporting.
 */
export { AmbiguousSearchMatchError, checkPlaceholderErrors, runBuiltinPreflightRules };

/**
 * Detects an already-applied insert-style block ("add lines around an anchor"):
 * when `replace` contains `search`, the anchor still matches after the commit,
 * so applySearchReplace would re-insert the added lines and duplicate them.
 * Presence of the full replacement is therefore the applied-state marker.
 */
export function isInsertStyleBlockApplied(currentContent: string, block: PatchBlock): boolean {
  if (block.search.length === 0 || block.replace.length === 0) {
    return false;
  }
  const normContent = currentContent.replace(/\r\n/g, '\n');
  const normSearch = block.search.replace(/\r\n/g, '\n');
  const normReplace = block.replace.replace(/\r\n/g, '\n');
  return normReplace.includes(normSearch) && normContent.includes(normReplace);
}

/**
 * Minimum number of non-whitespace characters a replace-style replacement needs
 * before it counts as proof of an earlier application. Without this floor a generic
 * fragment ("x", "}", "return") that happens to exist anywhere in the file silently
 * turned a failed search into `NO_CHANGES_NEEDED`; a specific replacement keeps the
 * legitimate replay idempotent.
 */
export const MIN_ALREADY_APPLIED_REPLACE_CHARS = 8;

/**
 * Guards the replace-style idempotency shortcut used when a search block no longer
 * resolves: only a specific replacement text proves the block was committed before.
 */
export function isAlreadyAppliedReplacement(currentContent: string, replace: string): boolean {
  if (replace.replace(/\s+/g, '').length < MIN_ALREADY_APPLIED_REPLACE_CHARS) {
    return false;
  }
  return currentContent.replace(/\r\n/g, '\n').includes(replace.replace(/\r\n/g, '\n'));
}

/**
 * Pure in-memory patch processor.
 * Applies patches, validates placeholders, checks idempotency and executes preflight rules.
 */
export async function applyPatchesInMemory(
  patches: FilePatchOperation[],
  existingFiles: Record<string, string | null>,
  preflight?: GeminiPatchPayload['preflight'],
  preflightHook: PreflightLinterHook = runPreflightLinter,
): Promise<{
  additions: { path: string; content: string }[];
  deletions: { path: string }[];
  errors: LinterError[];
  hasEffectiveChanges: boolean;
  resultingFiles: Record<string, string>;
}> {
  const additions: { path: string; content: string }[] = [];
  const deletions: { path: string }[] = [];
  const errors: LinterError[] = [];
  const workingFiles: Record<string, string | null> = { ...existingFiles };
  const resultingFiles = new Map<string, string>();

  for (const op of patches) {
    if (op.action === 'delete') {
      const current = Object.prototype.hasOwnProperty.call(workingFiles, op.path) ? workingFiles[op.path] : null;
      if (current !== null) {
        workingFiles[op.path] = null;
      }
      resultingFiles.delete(op.path);
      continue;
    }

    if (op.action === 'create') {
      if (typeof op.fullContent !== 'string') {
        errors.push({
          file: op.path,
          stage: 'SEARCH_REPLACE',
          message: 'Operation "create" requires "fullContent" string.',
        });
        continue;
      }

      const normalizedContent = normalizePatchedLineEndings(op.fullContent, op.path, true);
      const phErrors = checkPlaceholderErrors(normalizedContent, op.path);
      if (phErrors.length > 0) {
        errors.push(...phErrors);
      }

      workingFiles[op.path] = normalizedContent;
      resultingFiles.set(op.path, normalizedContent);
      continue;
    }

    if (op.action === 'modify') {
      const hasBlocks = Array.isArray(op.blocks) && op.blocks.length > 0;
      const hasUnifiedDiff = typeof op.unifiedDiff === 'string' && op.unifiedDiff.trim().length > 0;

      // Full content overwrite without search/replace blocks or unifiedDiff
      if (typeof op.fullContent === 'string' && !hasBlocks && !hasUnifiedDiff) {
        const currentBaseline = Object.prototype.hasOwnProperty.call(workingFiles, op.path) ? workingFiles[op.path] : null;
        const normalizedContent = normalizePatchedLineEndings(
          op.fullContent,
          op.path,
          op.fullContent !== currentBaseline,
        );
        const phErrors = checkPlaceholderErrors(normalizedContent, op.path);
        if (phErrors.length > 0) {
          errors.push(...phErrors);
        }

        workingFiles[op.path] = normalizedContent;
        resultingFiles.set(op.path, normalizedContent);
        continue;
      }

      // Search/replace or unified-diff modification: read the current working buffer so
      // multi-operation payloads chain sequentially instead of overwriting.
      const existing = Object.prototype.hasOwnProperty.call(workingFiles, op.path) ? workingFiles[op.path] : null;
      if (existing === null || existing === undefined) {
        errors.push({
          file: op.path,
          stage: 'SEARCH_REPLACE',
          message:
            'Target file does not exist at the patch base revision. Verify the path is repo-relative (no leading "/", "./" or backslashes) or use action "create" with "fullContent" for a new file.',
        });
        continue;
      }

      if (!hasBlocks && !hasUnifiedDiff) {
        errors.push({
          file: op.path,
          stage: 'SEARCH_REPLACE',
          message: 'Operation "modify" requires non-empty "blocks", "unifiedDiff", or "fullContent".',
        });
        continue;
      }

      const rawCommittedBaseline = Object.prototype.hasOwnProperty.call(existingFiles, op.path)
        ? existingFiles[op.path]
        : null;
      const baselineContent =
        typeof rawCommittedBaseline === 'string' && rawCommittedBaseline.length > 0 ? rawCommittedBaseline : existing;
      let currentContent = existing;
      let hasError = false;

      if (hasBlocks) {
        const blocks = op.blocks!;
        for (let blockIdx = 0; blockIdx < blocks.length; blockIdx++) {
          const block = blocks[blockIdx];
          const blockIndex = blockIdx + 1;
          const blockCount = blocks.length;
          if (typeof block.search !== 'string' || block.search.trim().length === 0) {
            errors.push({
              file: op.path,
              stage: 'SEARCH_REPLACE',
              blockIndex,
              blockCount,
              message: 'Patch block "search" must be a non-empty string.',
            });
            hasError = true;
            continue;
          }
          if (typeof block.replace !== 'string') {
            errors.push({
              file: op.path,
              stage: 'SEARCH_REPLACE',
              blockIndex,
              blockCount,
              message: 'Patch block "replace" must be a string.',
            });
            hasError = true;
            continue;
          }

          const phErrors = checkPlaceholderErrors(block.replace, op.path);
          if (phErrors.length > 0) {
            errors.push(...phErrors);
            hasError = true;
          }

          if (isInsertStyleBlockApplied(currentContent, block)) {
            continue;
          }

          try {
            currentContent = applySearchReplace(currentContent, block.search, block.replace, op.path);
          } catch (err: any) {
            // Ambiguous match must NEVER fall into the idempotency shortcut (NO_CHANGES_NEEDED).
            if (err instanceof AmbiguousSearchMatchError) {
              errors.push({
                file: op.path,
                stage: 'SEARCH_REPLACE',
                line: err.matchLines[0],
                actualLineStart: err.matchLines[0],
                message: err.message,
                codeSnippet: compactSnippetPreview(block.search),
                blockIndex,
                blockCount,
              });
              hasError = true;
              continue;
            }
            // Idempotency: a replacement that is already present means this block was
            // applied by an earlier commit, so re-applying yields NO_CHANGES_NEEDED
            // instead of a SEARCH_REPLACE failure. Only a specific replacement counts
            // as proof (see isAlreadyAppliedReplacement).
            if (isAlreadyAppliedReplacement(currentContent, block.replace)) {
              continue;
            }
            const closest = findClosestSearchMatch(baselineContent, block.search);
            errors.push({
              file: op.path,
              stage: 'SEARCH_REPLACE',
              ...(closest.overlapPct >= 35 && closest.actualLineStart !== undefined
                ? { line: closest.actualLineStart }
                : {}),
              message: stripTargetSnippetTail(
                err?.message || `Search block could not be resolved for file "${op.path}".`,
              ),
              codeSnippet: compactSnippetPreview(block.search),
              blockIndex,
              blockCount,
              ...(closest.matchHint ? { matchHint: closest.matchHint } : {}),
              ...(closest.actualLineStart !== undefined ? { actualLineStart: closest.actualLineStart } : {}),
              ...(closest.actualLineEnd !== undefined ? { actualLineEnd: closest.actualLineEnd } : {}),
            });
            hasError = true;
          }
        }
      }

      if (hasUnifiedDiff) {
        const diffText = op.unifiedDiff!;
        try {
          currentContent = applyUnifiedDiff(currentContent, diffText, op.path);
        } catch (err: any) {
          const addedPhErrors = checkPlaceholderErrors(extractUnifiedDiffAddedLines(diffText), op.path);
          if (addedPhErrors.length > 0) {
            errors.push(...addedPhErrors);
          }
          if (err instanceof AmbiguousSearchMatchError) {
            errors.push({
              file: op.path,
              stage: 'SEARCH_REPLACE',
              line: err.matchLines[0],
              actualLineStart: err.matchLines[0],
              message: err.message,
              codeSnippet: compactSnippetPreview(diffText),
            });
          } else if (err instanceof UnifiedDiffHunkError) {
            errors.push({
              file: op.path,
              stage: 'SEARCH_REPLACE',
              line: err.hunkLine,
              actualLineStart: err.hunkLine,
              message: stripTargetSnippetTail(err.message),
              codeSnippet: compactSnippetPreview(diffText),
            });
          } else {
            errors.push({
              file: op.path,
              stage: 'SEARCH_REPLACE',
              message: stripTargetSnippetTail(
                err?.message || `Unified diff could not be applied to file "${op.path}".`,
              ),
              codeSnippet: compactSnippetPreview(diffText),
            });
          }
          hasError = true;
        }
      }

      const finalPhErrors = checkPlaceholderErrors(currentContent, op.path);
      if (finalPhErrors.length > 0) {
        errors.push(...finalPhErrors);
        hasError = true;
      }

      if (!hasError) {
        currentContent = normalizePatchedLineEndings(currentContent, op.path, false);
        workingFiles[op.path] = currentContent;
        resultingFiles.set(op.path, currentContent);
      }
    }
  }

  for (const [path, content] of Object.entries(workingFiles)) {
    const baseContent = Object.prototype.hasOwnProperty.call(existingFiles, path) ? existingFiles[path] : null;
    if (content === null) {
      if (baseContent !== null) {
        deletions.push({ path });
      }
    } else if (content !== baseContent) {
      additions.push({ path, content });
    }
  }
  const hasEffectiveChanges = additions.length > 0 || deletions.length > 0;
  const resultingFileList = Array.from(resultingFiles, ([path, content]) => ({
    path,
    content,
  }));

  // Stage 4 preflight linter hook (oxc-parser / AST syntax checks + custom rules)
  const effectiveHook = preflightHook ?? runPreflightLinter;
  if (effectiveHook) {
    try {
      const hookErrors = await effectiveHook(resultingFileList, preflight);
      if (Array.isArray(hookErrors) && hookErrors.length > 0) {
        errors.push(...hookErrors);
      }
    } catch (err: any) {
      errors.push({
        file: 'preflightHook',
        stage: 'CUSTOM_RULE',
        message: `Preflight linter hook threw an error: ${err.message}`,
      });
    }
  }

  // Deduplicate errors across stages and rules
  const seenErrors = new Set<string>();
  const uniqueErrors: LinterError[] = [];
  for (const err of errors) {
    const key = `${err.file}:${err.stage}:${err.blockIndex ?? 0}:${err.line ?? 0}:${err.column ?? 0}:${err.message}`;
    if (!seenErrors.has(key)) {
      seenErrors.add(key);
      uniqueErrors.push(err);
    }
  }

  return {
    additions,
    deletions,
    errors: uniqueErrors,
    hasEffectiveChanges,
    resultingFiles: Object.fromEntries(resultingFiles),
  };
}

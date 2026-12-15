import type { LinterError, PatchItem } from '../types';
import { isCrlfFilePath } from '../../../../shared/lineDiff';

export { isCrlfFilePath };

/**
 * Hard Guardrail: Patterns indicating AI placeholder text that would truncate code.
 */
export const LLM_PLACEHOLDER_PATTERNS = [
  /\/\/\s*\.{3,}\s*(?:existing|rest of|remaining|other)?\s*code\s*\.{0,3}/i,
  /#\s*\.{3,}\s*(?:existing|rest of|remaining|other)?\s*code\s*\.{0,3}/i,
  /\/\*\s*\.{3,}\s*(?:existing|rest of|remaining|other)?\s*code\s*\.{0,3}\s*\*\//i,
  /<!--\s*\.{3,}\s*(?:existing|rest of|remaining|other)?\s*code\s*\.{0,3}\s*-->/i,
  /\.{3,}\s*(?:existing|rest of)\s*code\s*\.{3,}/i,
  /\/\/\s*\.{3,}\s*$/m,
];

/**
 * Validates that file content does NOT contain LLM placeholder comments.
 * Throws an error immediately if detected (used by V1 Legacy endpoints).
 */
export function validateNoPlaceholders(content: string, filePath: string): void {
  const examplePlaceholder = '// ..' + '. existing code ...';
  for (const pattern of LLM_PLACEHOLDER_PATTERNS) {
    if (pattern.test(content)) {
      throw new Error(
        `Hard Guardrail Rejection: File "${filePath}" contains forbidden LLM placeholder text (e.g. "${examplePlaceholder}"). Commit rejected to prevent accidental code truncation.`,
      );
    }
  }
}

/**
 * Non-throwing helper that checks LLM_PLACEHOLDER_PATTERNS and returns
 * aggregated LinterError items for Stage 2 & 4 non-fail-fast error reporting.
 */
export function checkPlaceholderErrors(content: string, filePath: string): LinterError[] {
  const errors: LinterError[] = [];
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const unquotedLine = line.replace(/(["'`])(?:(?!\1)[^\\]|\\.)*\1/g, '');
    for (const pattern of LLM_PLACEHOLDER_PATTERNS) {
      if (pattern.test(unquotedLine)) {
        errors.push({
          file: filePath,
          stage: 'CUSTOM_RULE',
          line: i + 1,
          message: `Forbidden LLM placeholder pattern detected: "${line.trim()}"`,
          codeSnippet: line.trim(),
        });
        break;
      }
    }
  }
  return errors;
}

/**
 * Extracts <<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE blocks from text.
 */
export function parseSearchReplaceBlocks(text: string): PatchItem[] {
  const blocks: PatchItem[] = [];
  const regex =
    /<{5,9}\s*(?:SEARCH|ORIGINAL|HEAD)?\r?\n([\s\S]*?)\r?\n={5,9}\r?\n([\s\S]*?)\r?\n>{5,9}\s*(?:REPLACE|MODIFIED|UPDATED)?/g;
  let match: RegExpExecArray | null;

  while ((match = regex.exec(text)) !== null) {
    blocks.push({
      search: match[1],
      replace: match[2],
    });
  }

  return blocks;
}

/**
 * Typed error raised when a SEARCH/REPLACE block or unified-diff hunk matches
 * multiple locations in a file. Carries 1-based match line numbers so callers
 * can surface exact disambiguation diagnostics and bypass idempotency shortcuts.
 */
export class AmbiguousSearchMatchError extends Error {
  readonly matchCount: number;
  readonly matchLines: number[];

  constructor(filePath: string, matchLines: number[], detail?: string) {
    const previewLines = matchLines.slice(0, 10).join(', ') + (matchLines.length > 10 ? ', ...' : '');
    const target = filePath ? ` in "${filePath}"` : '';
    const message =
      detail ||
      `Ambiguous search block${target}: matched ${matchLines.length} times (lines ${previewLines}). Include more surrounding context lines to make the match unique.`;
    super(message);
    this.name = 'AmbiguousSearchMatchError';
    this.matchCount = matchLines.length;
    this.matchLines = [...matchLines];
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Finds all occurrences (including overlapping matches) of `needle` in `haystack`
 * and returns their 1-based starting line numbers.
 */
function findAllSubstringLines(haystack: string, needle: string): number[] {
  if (!needle) return [];
  const lines: number[] = [];
  let pos = 0;
  let currentLine = 1;
  let countedUpTo = 0;

  while (pos <= haystack.length - needle.length) {
    const idx = haystack.indexOf(needle, pos);
    if (idx === -1) break;
    for (let i = countedUpTo; i < idx; i++) {
      if (haystack.charCodeAt(i) === 10) {
        currentLine++;
      }
    }
    countedUpTo = idx;
    lines.push(currentLine);
    pos = idx + 1;
  }

  return lines;
}

/**
 * Normalizes line endings for patched/created file output:
 * - For `*.bat` / `*.cmd`, emits CRLF (`\r\n`).
 * - For all other paths, enforces Linux LF (`\n`).
 * Collapses trailing blank newlines to a single newline when present, and optionally
 * guarantees a single trailing newline when `ensureTrailingNewline` is true and non-empty.
 */
export function normalizePatchedLineEndings(
  content: string,
  filePath: string = '',
  ensureTrailingNewline: boolean = false,
): string {
  if (!content) return '';
  let normalized = content.replace(/\r\n?/g, '\n');
  if (ensureTrailingNewline) {
    normalized = normalized.replace(/\n*$/, '\n');
  } else if (normalized.endsWith('\n')) {
    normalized = normalized.replace(/\n+$/, '\n');
  }
  return isCrlfFilePath(filePath) ? normalized.replace(/\n/g, '\r\n') : normalized;
}

/**
 * Applies a single search & replace transformation to a file content string.
 * Handles exact matches, CRLF vs LF differences, and trimmed line matches,
 * while rejecting ambiguous blocks that match more than once in any tier.
 * Output line endings always follow `filePath` (LF by default, CRLF only for `*.bat`/`*.cmd`).
 */
export function applySearchReplace(original: string, search: string, replace: string, filePath: string = ''): string {
  if (!search) {
    throw new Error(`Search block could not be resolved for file "${filePath}". Target snippet:\n`);
  }

  // 1. Direct match
  const exactLines = findAllSubstringLines(original, search);
  if (exactLines.length > 1) {
    throw new AmbiguousSearchMatchError(filePath, exactLines);
  }
  if (exactLines.length === 1) {
    return normalizePatchedLineEndings(original.replace(search, () => replace), filePath);
  }

  // 2. Normalized newline match (CRLF -> LF)
  const normOriginal = original.replace(/\r\n/g, '\n');
  const normSearch = search.replace(/\r\n/g, '\n');
  const normReplace = replace.replace(/\r\n/g, '\n');

  const normLines = findAllSubstringLines(normOriginal, normSearch);
  if (normLines.length > 1) {
    throw new AmbiguousSearchMatchError(filePath, normLines);
  }
  if (normLines.length === 1) {
    const updated = normOriginal.replace(normSearch, () => normReplace);
    return normalizePatchedLineEndings(updated, filePath);
  }

  // 3. Relaxed line-by-line trimmed match (scan entire file to detect ambiguity)
  const origLines = normOriginal.split('\n');
  const searchLines = normSearch.split('\n');
  const trimmedOrig = origLines.map((line) => line.trim());
  const trimmedSearch = searchLines.map((line) => line.trim());

  const matchStarts: number[] = [];
  for (let i = 0; i <= trimmedOrig.length - trimmedSearch.length; i++) {
    let matches = true;
    for (let j = 0; j < trimmedSearch.length; j++) {
      if (trimmedOrig[i + j] !== trimmedSearch[j]) {
        matches = false;
        break;
      }
    }
    if (matches) {
      matchStarts.push(i);
    }
  }

  if (matchStarts.length > 1) {
    throw new AmbiguousSearchMatchError(
      filePath,
      matchStarts.map((idx) => idx + 1),
    );
  }

  if (matchStarts.length === 1) {
    const matchStart = matchStarts[0];
    const updated = [
      ...origLines.slice(0, matchStart),
      ...normReplace.split('\n'),
      ...origLines.slice(matchStart + searchLines.length),
    ].join('\n');
    return normalizePatchedLineEndings(updated, filePath);
  }

  const snippet = search.length > 200 ? `${search.slice(0, 200)}...` : search;
  throw new Error(`Search block could not be resolved for file "${filePath}". Target snippet:\n${snippet}`);
}

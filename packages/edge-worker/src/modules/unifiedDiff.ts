import { AmbiguousSearchMatchError, isCrlfFilePath } from './searchReplace';

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s.*)?$/;
const FILE_HEADER_RE = /^(?:diff --git |index |old mode |new mode |new file mode |deleted file mode |similarity index |rename from |rename to |--- |\+\+\+ )/;
const BOUNDED_OFFSET_WINDOW = 50;

export interface UnifiedDiffHunk {
  oldStart: number;
  oldCount: number;
  newStart: number;
  newCount: number;
  header: string;
  lines: string[];
  noNewlineAfterOld: boolean;
  noNewlineAfterNew: boolean;
}

export class UnifiedDiffHunkError extends Error {
  readonly hunkNumber: number;
  readonly hunkLine: number;

  constructor(hunkNumber: number, hunkLine: number, message: string) {
    super(message);
    this.name = 'UnifiedDiffHunkError';
    this.hunkNumber = hunkNumber;
    this.hunkLine = Math.max(1, hunkLine);
    Object.setPrototypeOf(this, new.target.prototype);
  }
}

/**
 * Returns true when `text` contains at least one standard unified-diff hunk header
 * (`@@ -a(,b)? +c(,d)? @@`) followed by at least one context/deletion/addition line.
 */
export function isUnifiedDiff(text: string): boolean {
  if (!text || !text.includes('@@ ')) return false;
  const lines = text.replace(/\r\n/g, '\n').split('\n');
  let inHunk = false;
  for (const line of lines) {
    if (HUNK_HEADER_RE.test(line)) {
      inHunk = true;
      continue;
    }
    if (!inHunk) continue;
    if (line.startsWith('diff --git ') || line.startsWith('--- a/') || line.startsWith('+++ b/')) {
      inHunk = false;
      continue;
    }
    if (line.startsWith(' ') || line.startsWith('+') || line.startsWith('-')) {
      return true;
    }
  }
  return false;
}

/**
 * Parses standard git/GNU unified diff hunks, stripping optional file headers
 * and tracking `\ No newline at end of file` markers.
 */
export function parseUnifiedDiffHunks(diffText: string): UnifiedDiffHunk[] {
  const normalized = diffText.replace(/\r\n/g, '\n');
  const rawLines = normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n');

  const hunks: UnifiedDiffHunk[] = [];
  let i = 0;

  while (i < rawLines.length) {
    const headerMatch = rawLines[i].match(HUNK_HEADER_RE);
    if (!headerMatch) {
      i++;
      continue;
    }

    const header = rawLines[i];
    const oldStart = parseInt(headerMatch[1], 10);
    const oldCount = headerMatch[2] !== undefined ? parseInt(headerMatch[2], 10) : 1;
    const newStart = parseInt(headerMatch[3], 10);
    const newCount = headerMatch[4] !== undefined ? parseInt(headerMatch[4], 10) : 1;
    i++;

    const lines: string[] = [];
    let oldSeen = 0;
    let newSeen = 0;
    let lastKind: ' ' | '-' | '+' | '' = '';
    let noNewlineAfterOld = false;
    let noNewlineAfterNew = false;

    while (i < rawLines.length) {
      const line = rawLines[i];
      if (HUNK_HEADER_RE.test(line)) break;
      if (line.startsWith('diff --git ')) break;
      if (oldSeen >= oldCount && newSeen >= newCount && FILE_HEADER_RE.test(line)) break;

      if (line.startsWith('\\')) {
        if (lastKind === '-') noNewlineAfterOld = true;
        else if (lastKind === '+' || lastKind === ' ') noNewlineAfterNew = true;
        i++;
        continue;
      }

      if (line.startsWith(' ')) {
        lines.push(line);
        oldSeen++;
        newSeen++;
        lastKind = ' ';
        i++;
        continue;
      }
      if (line.startsWith('-')) {
        lines.push(line);
        oldSeen++;
        lastKind = '-';
        i++;
        continue;
      }
      if (line.startsWith('+')) {
        lines.push(line);
        newSeen++;
        lastKind = '+';
        i++;
        continue;
      }
      if (line === '') {
        if (oldSeen < oldCount || newSeen < newCount) {
          // Many formatters strip the single space on blank unified-diff context lines.
          lines.push(' ');
          oldSeen++;
          newSeen++;
          lastKind = ' ';
          i++;
          continue;
        }
        break;
      }

      if (oldSeen >= oldCount && newSeen >= newCount) {
        break;
      }
      throw new Error(`Malformed unified diff line inside hunk "${header}": "${line.slice(0, 80)}"`);
    }

    if (lines.length === 0) {
      throw new Error(`Unified diff hunk "${header}" contains no body lines.`);
    }

    hunks.push({
      oldStart,
      oldCount,
      newStart,
      newCount,
      header,
      lines,
      noNewlineAfterOld,
      noNewlineAfterNew,
    });
  }

  if (hunks.length === 0) {
    throw new Error('Unified diff does not contain any valid "@@ -a,b +c,d @@" hunks.');
  }

  return hunks;
}

/**
 * Extracts all added (`+`) line bodies from a unified diff for placeholder validation.
 */
export function extractUnifiedDiffAddedLines(diffText: string): string {
  try {
    const hunks = parseUnifiedDiffHunks(diffText);
    const added: string[] = [];
    for (const hunk of hunks) {
      for (const line of hunk.lines) {
        if (line.startsWith('+')) {
          added.push(line.slice(1));
        }
      }
    }
    return added.join('\n');
  } catch {
    return diffText
      .replace(/\r\n/g, '\n')
      .split('\n')
      .filter((line) => line.startsWith('+') && !line.startsWith('+++ '))
      .map((line) => line.slice(1))
      .join('\n');
  }
}

function matchesAt(lines: readonly string[], startIdx: number, expected: readonly string[]): boolean {
  if (startIdx < 0 || startIdx + expected.length > lines.length) return false;
  for (let j = 0; j < expected.length; j++) {
    if (lines[startIdx + j] !== expected[j]) return false;
  }
  return true;
}

function findAllMatches(
  lines: readonly string[],
  expected: readonly string[],
  minIdx: number,
  maxIdx: number,
  hits: number[] = [],
): number[] {
  const start = Math.max(0, minIdx);
  const end = Math.min(lines.length - expected.length, maxIdx);
  for (let idx = start; idx <= end; idx++) {
    if (matchesAt(lines, idx, expected)) {
      hits.push(idx);
    }
  }
  return hits;
}

function resolveHunkIndex(
  fileLines: readonly string[],
  getTrimmedFileLines: () => readonly string[],
  expectedOld: readonly string[],
  targetIdx: number,
  hunk: UnifiedDiffHunk,
  hunkNumber: number,
  filePath: string,
): number {
  if (expectedOld.length === 0) {
    return Math.max(0, Math.min(fileLines.length, targetIdx));
  }

  // 1. Stated oldStart (shifted by prior hunks) exact match
  if (matchesAt(fileLines, targetIdx, expectedOld)) {
    return targetIdx;
  }

  // 2. Bounded offset window exact search (reject > 1 candidate)
  const winStart = targetIdx - BOUNDED_OFFSET_WINDOW;
  const winEnd = targetIdx + BOUNDED_OFFSET_WINDOW;
  const windowExact = findAllMatches(fileLines, expectedOld, winStart, winEnd);
  if (windowExact.length === 1) return windowExact[0];
  if (windowExact.length > 1) {
    const matchLines = windowExact.map((idx) => idx + 1);
    throw new AmbiguousSearchMatchError(
      filePath,
      matchLines,
      `Ambiguous unified diff hunk #${hunkNumber} (${hunk.header}) in "${filePath}": matched ${matchLines.length} times (lines ${matchLines.join(', ')}). Include more surrounding context lines to make the hunk unique.`,
    );
  }

  // 3. Full-file exact fallback skipping already-checked [winStart, winEnd] window
  const fullExact: number[] = [];
  if (winStart > 0) {
    findAllMatches(fileLines, expectedOld, 0, winStart - 1, fullExact);
  }
  if (winEnd + 1 <= fileLines.length - expectedOld.length) {
    findAllMatches(fileLines, expectedOld, winEnd + 1, fileLines.length, fullExact);
  }
  if (fullExact.length === 1) return fullExact[0];
  if (fullExact.length > 1) {
    const matchLines = fullExact.map((idx) => idx + 1);
    throw new AmbiguousSearchMatchError(
      filePath,
      matchLines,
      `Ambiguous unified diff hunk #${hunkNumber} (${hunk.header}) in "${filePath}": matched ${matchLines.length} times (lines ${matchLines.join(', ')}). Include more surrounding context lines to make the hunk unique.`,
    );
  }

  // 4. Relaxed pre-trimmed line fallback (scan entire file to preserve exact ambiguity counts)
  const trimmedExpected = expectedOld.map((line) => line.trim());
  const fullTrimmed = findAllMatches(getTrimmedFileLines(), trimmedExpected, 0, fileLines.length);
  if (fullTrimmed.length === 1) return fullTrimmed[0];
  if (fullTrimmed.length > 1) {
    const matchLines = fullTrimmed.map((idx) => idx + 1);
    throw new AmbiguousSearchMatchError(
      filePath,
      matchLines,
      `Ambiguous unified diff hunk #${hunkNumber} (${hunk.header}) in "${filePath}": matched ${matchLines.length} times (lines ${matchLines.join(', ')}). Include more surrounding context lines to make the hunk unique.`,
    );
  }

  throw new UnifiedDiffHunkError(
    hunkNumber,
    hunk.oldStart,
    `Unified diff hunk #${hunkNumber} (${hunk.header}) could not be applied to "${filePath}" near line ${hunk.oldStart}: context/deletion lines did not match.`,
  );
}

/**
 * Applies a unified diff (`@@ -a,b +c,d @@` hunks) to `original`, enforcing
 * Linux LF (`\n`) for all files except `*.bat`/`*.cmd` (which emit CRLF `\r\n`),
 * validating context/deletion lines, and rejecting ambiguous hunk matches.
 */
export function applyUnifiedDiff(original: string, diffText: string, filePath: string = ''): string {
  const hunks = parseUnifiedDiffHunks(diffText);
  const usesCrlf = isCrlfFilePath(filePath);
  const normOriginal = original.replace(/\r\n?/g, '\n');
  let trailingNewline = normOriginal.endsWith('\n');

  const fileLines =
    normOriginal.length === 0 ? [] : (trailingNewline ? normOriginal.slice(0, -1) : normOriginal).split('\n');
  const trimmedCache: { lines: string[] | null } = { lines: null };
  const getTrimmedFileLines = (): readonly string[] => {
    if (trimmedCache.lines === null) {
      trimmedCache.lines = fileLines.map((line) => line.trim());
    }
    return trimmedCache.lines;
  };

  let lineOffset = 0;

  for (let hIdx = 0; hIdx < hunks.length; hIdx++) {
    const hunk = hunks[hIdx];
    const expectedOld: string[] = [];
    const replacementNew: string[] = [];

    for (const line of hunk.lines) {
      const prefix = line[0];
      const body = line.slice(1);
      if (prefix === ' ') {
        expectedOld.push(body);
        replacementNew.push(body);
      } else if (prefix === '-') {
        expectedOld.push(body);
      } else if (prefix === '+') {
        replacementNew.push(body);
      }
    }

    const baseIdx = expectedOld.length === 0 ? hunk.oldStart : Math.max(0, hunk.oldStart - 1);
    const targetIdx = baseIdx + lineOffset;
    const resolvedIdx = resolveHunkIndex(
      fileLines,
      getTrimmedFileLines,
      expectedOld,
      targetIdx,
      hunk,
      hIdx + 1,
      filePath,
    );

    const wasEmptyFile = fileLines.length === 0;
    const touchesEndOfFile = resolvedIdx + expectedOld.length === fileLines.length;
    fileLines.splice(resolvedIdx, expectedOld.length, ...replacementNew);
    if (trimmedCache.lines !== null) {
      trimmedCache.lines.splice(resolvedIdx, expectedOld.length, ...replacementNew.map((line) => line.trim()));
    }

    if (touchesEndOfFile) {
      if (hunk.noNewlineAfterNew) {
        trailingNewline = false;
      } else if (hunk.noNewlineAfterOld || (wasEmptyFile && replacementNew.length > 0)) {
        trailingNewline = true;
      }
    }

    lineOffset = resolvedIdx - baseIdx + (replacementNew.length - expectedOld.length);
  }

  if (fileLines.length === 0) return '';
  const eol = usesCrlf ? '\r\n' : '\n';
  return fileLines.join(eol) + (trailingNewline ? eol : '');
}

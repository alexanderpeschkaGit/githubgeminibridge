/**
 * Pure Web-API line-diff engine shared across Edge Worker, Userscript HUD and Local CLI.
 *
 * Implements prefix/suffix trimming, Myers O(ND) shortest edit script with a bounded
 * edit-distance safety cap, unified hunk formatting (3 context lines by default),
 * and the canonical CRLF path predicate for Windows batch scripts.
 */

export const DEFAULT_DIFF_CONTEXT_LINES = 3;
export const DEFAULT_MAX_MYERS_EDIT_DISTANCE = 1_200;
export const EOL_ONLY_DIFF_META_LINE = '\\ Line endings / trailing newline changed';

export interface LineDiffOp {
  type: ' ' | '-' | '+';
  oldIndex: number; // 0-based index in oldLines (or -1 for '+')
  newIndex: number; // 0-based index in newLines (or -1 for '-')
  text: string;
}

export interface UnifiedDiffResult {
  additions: number;
  deletions: number;
  unifiedDiff: string;
}

export interface LineDiffOptions {
  contextLines?: number;
  maxEditDistance?: number;
}

/** Returns true only for Windows batch scripts requiring CRLF (`\r\n`); all other paths use LF. */
export function isCrlfFilePath(filePath: string = ''): boolean {
  return /\.(?:bat|cmd)$/i.test(filePath.trim());
}

/** Splits text into logical lines, normalizing CRLF/CR to LF and stripping one trailing newline. */
export function splitLinesForDiff(text: string): string[] {
  if (!text) return [];
  const normalized = text.replace(/\r\n?/g, '\n');
  const trimmed = normalized.endsWith('\n') ? normalized.slice(0, -1) : normalized;
  if (trimmed.length === 0 && !normalized.includes('\n')) return [];
  return trimmed.split('\n');
}

export function buildUnifiedHunkHeader(oldStart: number, oldCount: number, newStart: number, newCount: number): string {
  return `@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`;
}

function buildFallbackReplaceOps(oldMid: string[], newMid: string[], oldOffset: number, newOffset: number): LineDiffOp[] {
  const ops: LineDiffOp[] = [];
  for (let i = 0; i < oldMid.length; i += 1) {
    ops.push({ type: '-', oldIndex: oldOffset + i, newIndex: -1, text: oldMid[i] });
  }
  for (let j = 0; j < newMid.length; j += 1) {
    ops.push({ type: '+', oldIndex: -1, newIndex: newOffset + j, text: newMid[j] });
  }
  return ops;
}

function readParityTrace(snapshot: Int32Array, stepD: number, diagK: number): number {
  return snapshot[(diagK + stepD) >> 1];
}

function computeMyersMiddleOps(
  oldMid: string[],
  newMid: string[],
  oldOffset: number,
  newOffset: number,
  maxEditDistance: number,
): LineDiffOp[] {
  const n = oldMid.length;
  const m = newMid.length;
  if (n === 0 && m === 0) return [];
  if (n === 0) return newMid.map((text, idx) => ({ type: '+', oldIndex: -1, newIndex: newOffset + idx, text }));
  if (m === 0) return oldMid.map((text, idx) => ({ type: '-', oldIndex: oldOffset + idx, newIndex: -1, text }));

  const limitD = Math.min(n + m, Math.max(0, Math.floor(maxEditDistance)));
  const offset = limitD + 1;
  const v = new Int32Array(2 * limitD + 3);
  const trace: Int32Array[] = [];
  let foundD = -1;

  for (let d = 0; d <= limitD; d += 1) {
    const snapshot = new Int32Array(d + 1);
    for (let k = -d; k <= d; k += 2) {
      let x =
        d === 0
          ? 0
          : k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])
            ? v[offset + k + 1]
            : v[offset + k - 1] + 1;
      let y = x - k;
      while (x < n && y < m && oldMid[x] === newMid[y]) {
        x += 1;
        y += 1;
      }
      v[offset + k] = x;
      snapshot[(k + d) >> 1] = x;
      if (x === n && y === m) {
        foundD = d;
        break;
      }
    }
    trace.push(snapshot);
    if (foundD !== -1) break;
  }

  if (foundD === -1) return buildFallbackReplaceOps(oldMid, newMid, oldOffset, newOffset);

  const reversedOps: LineDiffOp[] = [];
  let x = n;
  let y = m;
  for (let d = foundD; d > 0; d -= 1) {
    const prev = trace[d - 1];
    const k = x - y;
    const prevK =
      k === -d || (k !== d && readParityTrace(prev, d - 1, k - 1) < readParityTrace(prev, d - 1, k + 1)) ? k + 1 : k - 1;
    const prevX = readParityTrace(prev, d - 1, prevK);
    const prevY = prevX - prevK;
    while (x > prevX && y > prevY) {
      reversedOps.push({ type: ' ', oldIndex: oldOffset + x - 1, newIndex: newOffset + y - 1, text: oldMid[x - 1] });
      x -= 1;
      y -= 1;
    }
    reversedOps.push(
      x === prevX
        ? { type: '+', oldIndex: -1, newIndex: newOffset + prevY, text: newMid[prevY] }
        : { type: '-', oldIndex: oldOffset + prevX, newIndex: -1, text: oldMid[prevX] },
    );
    x = prevX;
    y = prevY;
  }
  while (x > 0 && y > 0) {
    reversedOps.push({ type: ' ', oldIndex: oldOffset + x - 1, newIndex: newOffset + y - 1, text: oldMid[x - 1] });
    x -= 1;
    y -= 1;
  }
  return reversedOps.reverse();
}

/** Computes line-level diff operations via prefix/suffix trim + Myers O(ND) on the middle slice. */
export function computeLineDiffOps(
  oldLines: string[],
  newLines: string[],
  options?: { maxEditDistance?: number },
): LineDiffOp[] {
  let prefixLen = 0;
  while (prefixLen < oldLines.length && prefixLen < newLines.length && oldLines[prefixLen] === newLines[prefixLen]) {
    prefixLen += 1;
  }

  let oldEnd = oldLines.length - 1;
  let newEnd = newLines.length - 1;
  while (oldEnd >= prefixLen && newEnd >= prefixLen && oldLines[oldEnd] === newLines[newEnd]) {
    oldEnd -= 1;
    newEnd -= 1;
  }

  const oldMid = oldLines.slice(prefixLen, oldEnd + 1);
  const newMid = newLines.slice(prefixLen, newEnd + 1);
  const maxEditDistance = options?.maxEditDistance ?? DEFAULT_MAX_MYERS_EDIT_DISTANCE;
  const midOps = computeMyersMiddleOps(oldMid, newMid, prefixLen, prefixLen, maxEditDistance);

  const fullOps: LineDiffOp[] = [];
  for (let idx = 0; idx < prefixLen; idx += 1) {
    fullOps.push({ type: ' ', oldIndex: idx, newIndex: idx, text: oldLines[idx] });
  }
  fullOps.push(...midOps);

  const suffixStartOld = oldEnd + 1;
  const suffixStartNew = newEnd + 1;
  for (let k = 0; k < oldLines.length - suffixStartOld; k += 1) {
    const oIdx = suffixStartOld + k;
    fullOps.push({ type: ' ', oldIndex: oIdx, newIndex: suffixStartNew + k, text: oldLines[oIdx] });
  }

  return fullOps;
}

/** Formats diff ops into standard unified diff hunks with `contextLines` surrounding context (default: 3). */
export function buildUnifiedHunksFromOps(
  fullOps: LineDiffOp[],
  contextLines: number = DEFAULT_DIFF_CONTEXT_LINES,
): UnifiedDiffResult {
  const ctx = Math.max(0, Math.floor(contextLines));
  let additions = 0;
  let deletions = 0;
  const changeIndices: number[] = [];

  for (let idx = 0; idx < fullOps.length; idx += 1) {
    const type = fullOps[idx].type;
    if (type === '+') {
      additions += 1;
      changeIndices.push(idx);
    } else if (type === '-') {
      deletions += 1;
      changeIndices.push(idx);
    }
  }

  if (changeIndices.length === 0) {
    return { additions: 0, deletions: 0, unifiedDiff: '' };
  }

  const hunkRanges: { start: number; end: number }[] = [];
  for (const changeIdx of changeIndices) {
    const start = Math.max(0, changeIdx - ctx);
    const end = Math.min(fullOps.length - 1, changeIdx + ctx);
    const prev = hunkRanges[hunkRanges.length - 1];
    if (prev && start <= prev.end + 1) {
      prev.end = Math.max(prev.end, end);
    } else {
      hunkRanges.push({ start, end });
    }
  }

  const hunkBlocks: string[] = [];
  let cursor = 0;
  let oldSeenBefore = 0;
  let newSeenBefore = 0;

  for (const range of hunkRanges) {
    while (cursor < range.start) {
      if (fullOps[cursor].type !== '+') oldSeenBefore += 1;
      if (fullOps[cursor].type !== '-') newSeenBefore += 1;
      cursor += 1;
    }

    let oldCount = 0;
    let newCount = 0;
    let firstOld = -1;
    let firstNew = -1;
    const bodyLines: string[] = [];

    for (let idx = range.start; idx <= range.end; idx += 1) {
      const op = fullOps[idx];
      if (op.type === ' ') {
        if (firstOld === -1) firstOld = op.oldIndex + 1;
        if (firstNew === -1) firstNew = op.newIndex + 1;
        oldCount += 1;
        newCount += 1;
        bodyLines.push(` ${op.text}`);
      } else if (op.type === '-') {
        if (firstOld === -1) firstOld = op.oldIndex + 1;
        oldCount += 1;
        bodyLines.push(`-${op.text}`);
      } else {
        if (firstNew === -1) firstNew = op.newIndex + 1;
        newCount += 1;
        bodyLines.push(`+${op.text}`);
      }
    }

    const oldStart = oldCount === 0 ? oldSeenBefore : firstOld === -1 ? oldSeenBefore + 1 : firstOld;
    const newStart = newCount === 0 ? newSeenBefore : firstNew === -1 ? newSeenBefore + 1 : firstNew;
    hunkBlocks.push(buildUnifiedHunkHeader(oldStart, oldCount, newStart, newCount), ...bodyLines);
  }

  return { additions, deletions, unifiedDiff: hunkBlocks.join('\n') };
}

/** Generates a unified diff; emits an explicit meta line on pure line-ending / trailing-newline changes. */
export function buildUnifiedDiffFromContents(
  oldContent: string,
  newContent: string,
  options?: LineDiffOptions,
): UnifiedDiffResult {
  const ops = computeLineDiffOps(splitLinesForDiff(oldContent), splitLinesForDiff(newContent), options);
  const result = buildUnifiedHunksFromOps(ops, options?.contextLines ?? DEFAULT_DIFF_CONTEXT_LINES);
  if (result.additions === 0 && result.deletions === 0 && oldContent !== newContent) {
    return { additions: 0, deletions: 0, unifiedDiff: EOL_ONLY_DIFF_META_LINE };
  }
  return result;
}

export function buildCreateUnifiedDiff(content: string): UnifiedDiffResult {
  const lines = splitLinesForDiff(content);
  if (lines.length === 0) return { additions: 0, deletions: 0, unifiedDiff: '@@ -0,0 +0,0 @@' };
  return {
    additions: lines.length,
    deletions: 0,
    unifiedDiff: [buildUnifiedHunkHeader(0, 0, 1, lines.length), ...lines.map((line) => `+${line}`)].join('\n'),
  };
}

export function buildDeleteUnifiedDiff(oldContent: string): UnifiedDiffResult {
  const lines = splitLinesForDiff(oldContent);
  if (lines.length === 0) return { additions: 0, deletions: 0, unifiedDiff: '@@ -0,0 +0,0 @@' };
  return {
    additions: 0,
    deletions: lines.length,
    unifiedDiff: [buildUnifiedHunkHeader(1, lines.length, 0, 0), ...lines.map((line) => `-${line}`)].join('\n'),
  };
}

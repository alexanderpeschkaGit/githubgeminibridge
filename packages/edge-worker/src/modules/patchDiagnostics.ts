import type { LinterError, PatchFileContext } from '../types';

export const FULL_FILE_MAX_LINES = 140;
export const FULL_FILE_MAX_CHARS = 4_500;
export const MAX_FILE_CONTEXT_CHARS = 4_800;
export const MAX_TOTAL_CONTEXT_CHARS = 16_000;
export const CONTEXT_PADDING_LINES = 8;
const FALLBACK_HEAD_LINES = 60;
const MAX_CANDIDATE_STARTS = 320;

export interface ClosestSearchMatch {
  actualLineStart?: number;
  actualLineEnd?: number;
  overlapPct: number;
  matchHint?: string;
}

/** Removes legacy "Target snippet:" tails while preserving "could not be resolved". */
export function stripTargetSnippetTail(message: string): string {
  return message.replace(/\s*Target snippet:\r?\n[\s\S]*?(?=\s*\(Note: target branch\b|$)/i, '').trim();
}

/** Formats a concise 1-to-2-line preview for LinterError.codeSnippet. */
export function compactSnippetPreview(text: string, maxChars = 140): string {
  const normalized = text.replace(/\r\n/g, '\n');
  const nonEmpty = normalized.split('\n').map((l) => l.trim()).filter(Boolean);
  const preview = (nonEmpty.length > 0 ? nonEmpty.slice(0, 2) : [normalized.trim()]).join('\n');
  if (preview.length <= maxChars) return preview;
  return maxChars <= 3 ? preview.slice(0, maxChars) : `${preview.slice(0, maxChars - 3)}...`;
}

const normLine = (line: string): string => line.trim().replace(/\s+/g, ' ');
const tokenize = (text: string): string[] => text.match(/[A-Za-z0-9_$]+/g) ?? [];

function jaccardSimilarity(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const item of setA) if (setB.has(item)) intersection++;
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}

function collectCandidateStarts(
  normFileLines: string[],
  fileLineTokens: string[][],
  normSearchLines: string[],
  searchTokens: string[],
  windowLen: number
): number[] {
  const maxStart = Math.max(0, normFileLines.length - windowLen);
  if (maxStart <= MAX_CANDIDATE_STARTS) return Array.from({ length: maxStart + 1 }, (_, i) => i);

  const lineIndex = new Map<string, number[]>();
  for (let i = 0; i < normFileLines.length; i++) {
    const key = normFileLines[i];
    if (key) {
      const list = lineIndex.get(key);
      if (list) list.push(i);
      else lineIndex.set(key, [i]);
    }
  }
  const candidates = new Set<number>();
  for (let j = 0; j < normSearchLines.length && candidates.size < MAX_CANDIDATE_STARTS; j++) {
    for (const hit of lineIndex.get(normSearchLines[j]) ?? []) {
      candidates.add(Math.max(0, Math.min(maxStart, hit - j)));
      if (candidates.size >= MAX_CANDIDATE_STARTS) break;
    }
  }
  if (candidates.size < 24 && searchTokens.length > 0) {
    const searchSet = new Set(searchTokens.filter((t) => t.length >= 3));
    const half = Math.floor(windowLen / 2);
    for (let i = 0; i < fileLineTokens.length && candidates.size < MAX_CANDIDATE_STARTS; i++) {
      if (fileLineTokens[i].some((t) => searchSet.has(t))) candidates.add(Math.max(0, Math.min(maxStart, i - half)));
    }
  }
  if (candidates.size === 0) {
    const step = Math.max(1, Math.floor(maxStart / MAX_CANDIDATE_STARTS));
    for (let i = 0; i <= maxStart; i += step) candidates.add(i);
  }
  return Array.from(candidates);
}

/** Bounded sliding-window matcher returning 1-based line bounds and first-diff hint. */
export function findClosestSearchMatch(fileContent: string, search: string): ClosestSearchMatch {
  const normFile = fileContent.replace(/\r\n/g, '\n');
  const normSearch = search.replace(/\r\n/g, '\n');
  const searchLines = normSearch.split('\n');
  const normSearchLines = searchLines.map(normLine);
  const searchTokens = tokenize(normSearch);
  if (!normFile || (searchTokens.length === 0 && normSearchLines.every((l) => !l))) {
    return { overlapPct: 0 };
  }

  const fileLines = normFile.split('\n');
  const normFileLines = fileLines.map(normLine);
  const fileLineTokens = fileLines.map(tokenize);
  const windowLen = Math.min(searchLines.length, fileLines.length);
  const searchLineTokens = searchLines.map(tokenize);
  const starts = collectCandidateStarts(normFileLines, fileLineTokens, normSearchLines, searchTokens, windowLen);

  let bestStart = 0;
  let bestScore = -1;
  for (const start of starts) {
    let lineSum = 0;
    const windowTokens: string[] = [];
    for (let j = 0; j < windowLen; j++) {
      const fTokens = fileLineTokens[start + j];
      windowTokens.push(...fTokens);
      lineSum += normFileLines[start + j] === normSearchLines[j]
        ? (normSearchLines[j] ? 1 : 0.4)
        : jaccardSimilarity(searchLineTokens[j], fTokens) * 0.85;
    }
    const score = 0.65 * (windowLen > 0 ? lineSum / windowLen : 0) + 0.35 * jaccardSimilarity(searchTokens, windowTokens);
    if (score > bestScore) { bestScore = score; bestStart = start; }
  }

  const overlapPct = Math.max(0, Math.min(100, Math.round(bestScore * 100)));
  if (overlapPct === 0) return { overlapPct: 0, matchHint: 'No similar block found in current file.' };

  const actualLineStart = bestStart + 1;
  const actualLineEnd = bestStart + windowLen;
  let diffDetail = '';
  for (let j = 0; j < windowLen; j++) {
    if (normFileLines[bestStart + j] !== normSearchLines[j]) {
      const exp = compactSnippetPreview(searchLines[j] || '(blank)', 45);
      const act = compactSnippetPreview(fileLines[bestStart + j] || '(blank)', 45);
      diffDetail = `; first diff at line ${bestStart + j + 1}: expected "${exp}" vs actual "${act}"`;
      break;
    }
  }
  return {
    actualLineStart,
    actualLineEnd,
    overlapPct,
    matchHint: `Closest match at lines ${actualLineStart}-${actualLineEnd} (${overlapPct}% overlap)${diffDetail}`
  };
}

interface LineWindow { start: number; end: number; }

function mergeLineWindows(windows: LineWindow[], totalLines: number): LineWindow[] {
  if (windows.length === 0) return [{ start: 1, end: Math.min(FALLBACK_HEAD_LINES, totalLines) }];
  const clamped = windows
    .map((w) => ({ start: Math.max(1, w.start), end: Math.min(totalLines, w.end) }))
    .filter((w) => w.start <= w.end)
    .sort((a, b) => a.start - b.start || a.end - b.end);
  const merged: LineWindow[] = [];
  for (const w of clamped) {
    const prev = merged[merged.length - 1];
    if (prev && w.start <= prev.end + 2) prev.end = Math.max(prev.end, w.end);
    else merged.push({ ...w });
  }
  return merged;
}

function renderBoundedWindows(lines: string[], windows: LineWindow[], maxChars: number) {
  const totalLines = lines.length;
  const chunks: string[] = [];
  let usedChars = 0;
  const lineStart = windows[0]?.start ?? 1;
  let lineEnd = lineStart;

  for (const win of windows) {
    const prefix = chunks.length > 0 ? '\n\n' : '';
    const block = `${prefix}--- [lines ${win.start}-${win.end} of ${totalLines}] ---\n${lines.slice(win.start - 1, win.end).join('\n')}`;
    if (usedChars + block.length <= maxChars) {
      chunks.push(block);
      usedChars += block.length;
      lineEnd = win.end;
      continue;
    }
    const available = maxChars - usedChars - prefix.length;
    if (available <= 48) break;
    const fitted: string[] = [];
    let endLine = win.start - 1;
    let bodyChars = 0;
    for (let ln = win.start; ln <= win.end; ln++) {
      const lineText = lines[ln - 1];
      const sep = fitted.length > 0 ? 1 : 0;
      const hdrLen = `--- [lines ${win.start}-${ln} of ${totalLines}] ---\n`.length;
      if (hdrLen + bodyChars + sep + lineText.length > available) break;
      fitted.push(lineText);
      bodyChars += sep + lineText.length;
      endLine = ln;
    }
    if (fitted.length > 0) {
      chunks.push(`${prefix}--- [lines ${win.start}-${endLine} of ${totalLines}] ---\n${fitted.join('\n')}`);
      lineEnd = endLine;
    } else if (chunks.length === 0) {
      const hdr = `--- [lines ${win.start}-${win.start} of ${totalLines}] ---\n`;
      if (available > hdr.length) {
        chunks.push(`${hdr}${lines[win.start - 1].slice(0, available - hdr.length)}`);
        lineEnd = win.start;
      }
    }
    break;
  }
  return { content: chunks.join('').slice(0, maxChars), lineStart, lineEnd };
}

/** Builds deduplicated, budget-capped verbatim file contexts per failing file (0 extra GitHub calls). */
export function buildFailedFileContexts(
  errors: LinterError[],
  existingFiles: Record<string, string | null | undefined>,
  resultingFiles?: Record<string, string | null | undefined>,
  _branch?: string,
  _revision?: string
): PatchFileContext[] {
  const errorsByFile = new Map<string, LinterError[]>();
  for (const err of errors) {
    if (!err.file) continue;
    const list = errorsByFile.get(err.file);
    if (list) list.push(err);
    else errorsByFile.set(err.file, [err]);
  }
  const entries = Array.from(errorsByFile, ([path, fileErrors]) => {
    const hasSearch = fileErrors.some((e) => e.stage === 'SEARCH_REPLACE');
    const raw = hasSearch ? existingFiles[path] ?? resultingFiles?.[path] : resultingFiles?.[path] ?? existingFiles[path];
    return typeof raw === 'string' && raw.length > 0 ? { path, content: raw.replace(/\r\n/g, '\n'), fileErrors } : null;
  }).filter((e): e is NonNullable<typeof e> => e !== null);

  const contexts: PatchFileContext[] = [];
  let totalUsed = 0;
  for (let idx = 0; idx < entries.length; idx++) {
    const remainingTotal = MAX_TOTAL_CONTEXT_CHARS - totalUsed;
    if (remainingTotal < 80) break;
    const fairBudget = Math.max(1_200, Math.floor(remainingTotal / (entries.length - idx)));
    const fileBudget = Math.min(MAX_FILE_CONTEXT_CHARS, remainingTotal, fairBudget);
    const { path, content, fileErrors } = entries[idx];
    const lines = content.split('\n');
    const totalLines = lines.length;
    if (totalLines <= FULL_FILE_MAX_LINES && content.length <= FULL_FILE_MAX_CHARS && content.length <= fileBudget) {
      contexts.push({ path, content, truncated: false, totalLines, lineStart: 1, lineEnd: totalLines });
      totalUsed += content.length;
      continue;
    }
    const rawWindows: LineWindow[] = [];
    for (const err of fileErrors) {
      if (typeof err.actualLineStart === 'number' && typeof err.actualLineEnd === 'number') {
        rawWindows.push({ start: err.actualLineStart - CONTEXT_PADDING_LINES, end: err.actualLineEnd + CONTEXT_PADDING_LINES });
      } else if (typeof err.line === 'number' && err.line > 0) {
        rawWindows.push({ start: err.line - CONTEXT_PADDING_LINES, end: err.line + CONTEXT_PADDING_LINES });
      }
    }
    const windows = mergeLineWindows(rawWindows, totalLines);
    const rendered = renderBoundedWindows(lines, windows, fileBudget);
    if (!rendered.content) continue;
    const coversAll = rendered.lineStart === 1 && rendered.lineEnd === totalLines && windows.length === 1;
    contexts.push({ path, content: rendered.content, truncated: !coversAll, totalLines, lineStart: rendered.lineStart, lineEnd: rendered.lineEnd });
    totalUsed += rendered.content.length;
  }
  return contexts;
}

import type {
  FilePatchOperation,
  GeminiPatchPayload,
  PatchBlock,
  PatchFileDiffSummary,
} from '../../../../shared/types';
import { normalizeRepoPath } from '../../../../shared/repoPaths';
import {
  EOL_ONLY_DIFF_META_LINE,
  buildUnifiedDiffFromContents,
  splitLinesForDiff,
} from '../../../../shared/lineDiff';

export { EOL_ONLY_DIFF_META_LINE };
export {
  buildCanonicalV2Payload,
  buildExportFilename,
  formatV2PayloadJson,
  isCrlfFilePath,
  normalizeTextForRepoPath,
} from './v2PatchCanonical';

export interface ParsedDiffLine {
  type: 'hunk' | 'context' | 'add' | 'del' | 'meta';
  text: string;
  oldLineNumber?: number;
  newLineNumber?: number;
}

export interface PatchDiffFileView {
  path: string;
  action: 'create' | 'modify' | 'delete';
  additions: number;
  deletions: number;
  unifiedDiff: string;
  truncated?: boolean;
  source: 'worker' | 'local';
}

const MAX_LOCAL_PREVIEW_LINES = 300;
const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(?:\d+|\?))? \+(\d+)(?:,(?:\d+|\?))? @@/;

const localDiffViewsCache = new WeakMap<GeminiPatchPayload, PatchDiffFileView[]>();
const workerDiffViewsCache = new WeakMap<
  GeminiPatchPayload,
  WeakMap<PatchFileDiffSummary[], PatchDiffFileView[]>
>();

function toWorkerDiffView(filePath: string, entry: PatchFileDiffSummary): PatchDiffFileView {
  return {
    path: filePath,
    action: entry.action,
    additions: entry.additions,
    deletions: entry.deletions,
    unifiedDiff: entry.unifiedDiff,
    ...(entry.truncated ? { truncated: true } : {}),
    source: 'worker',
  };
}

function capPreviewLines(
  lines: string[],
  suffix: string,
): { lines: string[]; truncated: boolean } {
  const truncated = lines.length > MAX_LOCAL_PREVIEW_LINES;
  const shown = truncated ? lines.slice(0, MAX_LOCAL_PREVIEW_LINES) : lines;
  if (truncated) shown.push(`... [${lines.length - MAX_LOCAL_PREVIEW_LINES} ${suffix}]`);
  return { lines: shown, truncated };
}

function synthesizeLocalOperationDiff(op: FilePatchOperation): {
  additions: number;
  deletions: number;
  unifiedDiff: string;
  truncated?: boolean;
} {
  if (op.action === 'delete') {
    return { additions: 0, deletions: 1, unifiedDiff: `@@ -1,1 +0,0 @@\n-[delete file: ${op.path}]` };
  }

  if (op.action === 'create') {
    const lines = splitLinesForDiff(op.fullContent || '');
    const header = lines.length === 0 ? '@@ -0,0 +0,0 @@' : `@@ -0,0 +1,${lines.length} @@`;
    const capped = capPreviewLines(lines.map((line) => `+${line}`), 'more lines truncated');
    return {
      additions: lines.length,
      deletions: 0,
      unifiedDiff: [header, ...capped.lines].join('\n'),
      ...(capped.truncated ? { truncated: true } : {}),
    };
  }

  if (typeof op.unifiedDiff === 'string' && op.unifiedDiff.trim().length > 0) {
    const rawLines = op.unifiedDiff.replace(/\r\n?/g, '\n').split('\n');
    let additions = 0;
    let deletions = 0;
    for (const line of rawLines) {
      if (line.startsWith('+') && !line.startsWith('+++')) additions += 1;
      else if (line.startsWith('-') && !line.startsWith('---')) deletions += 1;
    }
    return { additions, deletions, unifiedDiff: rawLines.join('\n').trimEnd() };
  }

  if (Array.isArray(op.blocks) && op.blocks.length > 0) {
    let additions = 0;
    let deletions = 0;
    const allLines: string[] = [];
    for (const block of op.blocks as PatchBlock[]) {
      const diff = buildUnifiedDiffFromContents(block.search || '', block.replace || '');
      additions += diff.additions;
      deletions += diff.deletions;
      if (diff.unifiedDiff) allLines.push(...diff.unifiedDiff.split('\n'));
    }
    const capped = capPreviewLines(allLines, 'more diff lines truncated');
    return {
      additions,
      deletions,
      unifiedDiff: capped.lines.join('\n'),
      ...(capped.truncated ? { truncated: true } : {}),
    };
  }

  if (typeof op.fullContent === 'string') {
    const lines = splitLinesForDiff(op.fullContent);
    const capped = capPreviewLines(lines.map((line) => `+${line}`), 'more lines truncated');
    const header = lines.length === 0 ? '@@ -0,0 +0,0 @@' : `@@ -1,? +1,${lines.length} @@`;
    const body = [
      '\\ Full-content overwrite (run Check for line-by-line diff against repo baseline)',
      header,
      ...capped.lines,
    ];
    return {
      additions: lines.length,
      deletions: 0,
      unifiedDiff: body.join('\n'),
      ...(capped.truncated ? { truncated: true } : {}),
    };
  }

  return { additions: 0, deletions: 0, unifiedDiff: '\\ No diff preview available for this operation' };
}

function computeLocalPatchDiffViews(payload: GeminiPatchPayload): PatchDiffFileView[] {
  const cached = localDiffViewsCache.get(payload);
  if (cached) return cached;

  const orderedPaths: string[] = [];
  const opsByPath = new Map<string, FilePatchOperation[]>();
  for (const op of payload.patches ?? []) {
    const norm = normalizeRepoPath(op.path) || op.path.trim();
    if (!opsByPath.has(norm)) {
      orderedPaths.push(norm);
      opsByPath.set(norm, []);
    }
    opsByPath.get(norm)!.push({ ...op, path: norm });
  }

  const views: PatchDiffFileView[] = [];
  for (const filePath of orderedPaths) {
    const fileOps = opsByPath.get(filePath) ?? [];
    if (fileOps.length === 0) continue;
    if (fileOps.length === 1) {
      const part = synthesizeLocalOperationDiff(fileOps[0]);
      views.push({
        path: filePath,
        action: fileOps[0].action,
        additions: part.additions,
        deletions: part.deletions,
        unifiedDiff: part.unifiedDiff,
        ...(part.truncated ? { truncated: true } : {}),
        source: 'local',
      });
      continue;
    }

    let additions = 0;
    let deletions = 0;
    let truncated = false;
    const chunks: string[] = [];
    for (const op of fileOps) {
      const part = synthesizeLocalOperationDiff(op);
      additions += part.additions;
      deletions += part.deletions;
      if (part.truncated) truncated = true;
      if (part.unifiedDiff) chunks.push(part.unifiedDiff);
    }
    views.push({
      path: filePath,
      action: fileOps[fileOps.length - 1].action,
      additions,
      deletions,
      unifiedDiff: chunks.join('\n'),
      ...(truncated ? { truncated: true } : {}),
      source: 'local',
    });
  }

  localDiffViewsCache.set(payload, views);
  return views;
}

export function buildPatchDiffViews(
  payload: GeminiPatchPayload,
  workerDiffs?: PatchFileDiffSummary[],
): PatchDiffFileView[] {
  if (!workerDiffs || workerDiffs.length === 0) {
    return computeLocalPatchDiffViews(payload);
  }

  let byWorker = workerDiffViewsCache.get(payload);
  const cachedWorkerViews = byWorker?.get(workerDiffs);
  if (cachedWorkerViews) return cachedWorkerViews;

  const workerMap = new Map<string, PatchFileDiffSummary>();
  for (const item of workerDiffs) {
    const norm = normalizeRepoPath(item.path) || item.path;
    if (!workerMap.has(norm)) workerMap.set(norm, { ...item, path: norm });
  }

  const orderedPaths: string[] = [];
  const seenPaths = new Set<string>();
  const opsByPath = new Map<string, FilePatchOperation[]>();
  for (const op of payload.patches ?? []) {
    const norm = normalizeRepoPath(op.path) || op.path.trim();
    if (!seenPaths.has(norm)) {
      seenPaths.add(norm);
      orderedPaths.push(norm);
    }
    if (!workerMap.has(norm)) {
      if (!opsByPath.has(norm)) opsByPath.set(norm, []);
      opsByPath.get(norm)!.push({ ...op, path: norm });
    }
  }

  const cachedLocal = localDiffViewsCache.get(payload);
  const cachedLocalByPath = cachedLocal ? new Map(cachedLocal.map((view) => [view.path, view])) : null;

  const views: PatchDiffFileView[] = [];
  for (const filePath of orderedPaths) {
    const workerEntry = workerMap.get(filePath);
    if (workerEntry) {
      views.push(toWorkerDiffView(filePath, workerEntry));
      continue;
    }

    const existingLocal = cachedLocalByPath?.get(filePath);
    if (existingLocal) {
      views.push(existingLocal);
      continue;
    }

    const fileOps = opsByPath.get(filePath) ?? [];
    if (fileOps.length === 0) continue;
    if (fileOps.length === 1) {
      const part = synthesizeLocalOperationDiff(fileOps[0]);
      views.push({
        path: filePath,
        action: fileOps[0].action,
        additions: part.additions,
        deletions: part.deletions,
        unifiedDiff: part.unifiedDiff,
        ...(part.truncated ? { truncated: true } : {}),
        source: 'local',
      });
      continue;
    }

    let additions = 0;
    let deletions = 0;
    let truncated = false;
    const chunks: string[] = [];
    for (const op of fileOps) {
      const part = synthesizeLocalOperationDiff(op);
      additions += part.additions;
      deletions += part.deletions;
      if (part.truncated) truncated = true;
      if (part.unifiedDiff) chunks.push(part.unifiedDiff);
    }
    views.push({
      path: filePath,
      action: fileOps[fileOps.length - 1].action,
      additions,
      deletions,
      unifiedDiff: chunks.join('\n'),
      ...(truncated ? { truncated: true } : {}),
      source: 'local',
    });
  }

  for (const [filePath, workerEntry] of workerMap.entries()) {
    if (!seenPaths.has(filePath)) views.push(toWorkerDiffView(filePath, workerEntry));
  }

  if (!byWorker) {
    byWorker = new WeakMap<PatchFileDiffSummary[], PatchDiffFileView[]>();
    workerDiffViewsCache.set(payload, byWorker);
  }
  byWorker.set(workerDiffs, views);
  return views;
}

export function parseUnifiedDiffLines(unifiedDiff: string): ParsedDiffLine[] {
  if (!unifiedDiff) return [];
  const rawLines = unifiedDiff.replace(/\r\n?/g, '\n').split('\n');
  const parsed: ParsedDiffLine[] = [];
  let oldLine = 0;
  let newLine = 0;
  let inHunk = false;

  for (const line of rawLines) {
    if (line.length === 0 && parsed.length === rawLines.length - 1) continue;
    const hunkMatch = line.match(HUNK_HEADER_RE);
    if (hunkMatch) {
      oldLine = parseInt(hunkMatch[1], 10);
      newLine = parseInt(hunkMatch[2], 10);
      inHunk = true;
      parsed.push({ type: 'hunk', text: line });
      continue;
    }
    if (
      line.startsWith('diff --git ') ||
      line.startsWith('--- ') ||
      line.startsWith('+++ ') ||
      line.startsWith('\\') ||
      line.startsWith('... [')
    ) {
      parsed.push({ type: 'meta', text: line });
      continue;
    }
    if (inHunk && line.startsWith('+')) {
      parsed.push({ type: 'add', text: line, newLineNumber: newLine });
      newLine += 1;
      continue;
    }
    if (inHunk && line.startsWith('-')) {
      parsed.push({ type: 'del', text: line, oldLineNumber: oldLine });
      oldLine += 1;
      continue;
    }
    if (inHunk && line.startsWith(' ')) {
      parsed.push({ type: 'context', text: line, oldLineNumber: oldLine, newLineNumber: newLine });
      oldLine += 1;
      newLine += 1;
      continue;
    }
    if (line.startsWith('+')) {
      parsed.push({ type: 'add', text: line });
      continue;
    }
    if (line.startsWith('-')) {
      parsed.push({ type: 'del', text: line });
      continue;
    }
    parsed.push({ type: 'meta', text: line });
  }

  return parsed;
}

export function summarizePatchDiffs(files: PatchDiffFileView[]): {
  fileCount: number;
  additions: number;
  deletions: number;
} {
  let additions = 0;
  let deletions = 0;
  for (const file of files) {
    additions += file.additions;
    deletions += file.deletions;
  }
  return { fileCount: files.length, additions, deletions };
}

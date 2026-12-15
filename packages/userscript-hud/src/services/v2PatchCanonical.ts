import type {
  FilePatchOperation,
  GeminiPatchPayload,
  PatchFileDiffSummary,
} from '../../../../shared/types';
import { normalizeRepoPath } from '../../../../shared/repoPaths';
import { EOL_ONLY_DIFF_META_LINE, isCrlfFilePath } from '../../../../shared/lineDiff';
import type { HarvestedPatch } from '../types';
import { partitionQueueForHolisticCheck } from './patchQueue';

export { isCrlfFilePath };

const HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s.*)?$/;
const FILE_HEADER_RE = /^(?:diff --git |index |--- |\+\+\+ )/;
const TRUNCATED_LINE_RE = /^\.\.\.\s*\[.*truncated.*\]$/i;

export function normalizeTextForRepoPath(text: string, filePath: string): string {
  const lf = text.replace(/\r\n?/g, '\n');
  return isCrlfFilePath(filePath) ? lf.replace(/\n/g, '\r\n') : lf;
}

/**
 * Verifies that a worker diff summary contains complete, executable unified diff hunks
 * (not truncated, not meta/EOL-only, and with exact per-hunk old/new line counts).
 */
export function isExportableUnifiedDiff(workerDiff?: PatchFileDiffSummary): boolean {
  if (!workerDiff || workerDiff.action !== 'modify' || workerDiff.truncated) {
    return false;
  }
  if (typeof workerDiff.unifiedDiff !== 'string') {
    return false;
  }
  if (workerDiff.additions + workerDiff.deletions <= 0) {
    return false;
  }
  const normalized = workerDiff.unifiedDiff.replace(/\r\n?/g, '\n').trimEnd();
  if (!normalized || normalized === EOL_ONLY_DIFF_META_LINE) {
    return false;
  }

  const lines = normalized.split('\n');
  let hunkCount = 0;
  let inHunk = false;
  let expectedOld = 0;
  let expectedNew = 0;
  let seenOld = 0;
  let seenNew = 0;
  let hasChangeLine = false;

  for (const line of lines) {
    if (TRUNCATED_LINE_RE.test(line) || line === EOL_ONLY_DIFF_META_LINE) {
      return false;
    }
    const headerMatch = line.match(HUNK_HEADER_RE);
    if (headerMatch) {
      if (inHunk && (seenOld !== expectedOld || seenNew !== expectedNew)) {
        return false;
      }
      hunkCount += 1;
      inHunk = true;
      expectedOld = headerMatch[2] !== undefined ? parseInt(headerMatch[2], 10) : 1;
      expectedNew = headerMatch[4] !== undefined ? parseInt(headerMatch[4], 10) : 1;
      seenOld = 0;
      seenNew = 0;
      continue;
    }
    if (!inHunk) {
      if (line.length === 0 || FILE_HEADER_RE.test(line)) {
        continue;
      }
      return false;
    }
    if (line.startsWith('\\')) {
      continue;
    }
    if (line.startsWith(' ')) {
      seenOld += 1;
      seenNew += 1;
      continue;
    }
    if (line.startsWith('-')) {
      seenOld += 1;
      hasChangeLine = true;
      continue;
    }
    if (line.startsWith('+')) {
      seenNew += 1;
      hasChangeLine = true;
      continue;
    }
    if (seenOld === expectedOld && seenNew === expectedNew && FILE_HEADER_RE.test(line)) {
      inHunk = false;
      continue;
    }
    return false;
  }

  if (inHunk && (seenOld !== expectedOld || seenNew !== expectedNew)) {
    return false;
  }
  return hunkCount > 0 && hasChangeLine;
}

function cleanOperationForV2(
  op: FilePatchOperation,
  workerDiff?: PatchFileDiffSummary,
  preferUnifiedDiff = false,
): FilePatchOperation {
  const normPath = normalizeRepoPath(op.path) || op.path.trim();
  if (op.action === 'delete') {
    return { path: normPath, action: 'delete' };
  }
  if (op.action === 'create') {
    return {
      path: normPath,
      action: 'create',
      fullContent: normalizeTextForRepoPath(typeof op.fullContent === 'string' ? op.fullContent : '', normPath),
    };
  }

  if (preferUnifiedDiff && isExportableUnifiedDiff(workerDiff)) {
    return {
      path: normPath,
      action: 'modify',
      unifiedDiff: normalizeTextForRepoPath(workerDiff!.unifiedDiff, normPath),
    };
  }

  const out: FilePatchOperation = {
    path: normPath,
    action: 'modify',
  };
  if (Array.isArray(op.blocks) && op.blocks.length > 0) {
    out.blocks = op.blocks.map((block) => ({
      search: normalizeTextForRepoPath(block.search, normPath),
      replace: normalizeTextForRepoPath(block.replace, normPath),
    }));
  }
  if (typeof op.unifiedDiff === 'string' && op.unifiedDiff.trim().length > 0) {
    out.unifiedDiff = normalizeTextForRepoPath(op.unifiedDiff, normPath);
  }
  if (typeof op.fullContent === 'string' && !out.blocks && !out.unifiedDiff) {
    out.fullContent = normalizeTextForRepoPath(op.fullContent, normPath);
  }
  return out;
}

function cleanOperationsList(
  ops: FilePatchOperation[],
  diffByPath: Map<string, PatchFileDiffSummary>,
  preferUnifiedDiff: boolean,
): FilePatchOperation[] {
  const pathCounts = new Map<string, number>();
  for (const op of ops) {
    const norm = normalizeRepoPath(op.path) || op.path.trim();
    pathCounts.set(norm, (pathCounts.get(norm) ?? 0) + 1);
  }
  return ops.map((op) => {
    const norm = normalizeRepoPath(op.path) || op.path.trim();
    const candidateDiff = pathCounts.get(norm) === 1 ? diffByPath.get(norm) : undefined;
    return cleanOperationForV2(op, candidateDiff, preferUnifiedDiff);
  });
}

function clonePreflight(
  preflight?: GeminiPatchPayload['preflight'],
): GeminiPatchPayload['preflight'] | undefined {
  if (!preflight) return undefined;
  const forbidPatterns = Array.isArray(preflight.forbidPatterns)
    ? preflight.forbidPatterns.filter((p) => typeof p === 'string' && p.length > 0)
    : [];
  const requireExportsEntries = Object.entries(preflight.requireExports ?? {}).filter(
    ([filePath, symbols]) => filePath.trim().length > 0 && Array.isArray(symbols) && symbols.length > 0,
  );
  if (forbidPatterns.length === 0 && requireExportsEntries.length === 0) {
    return undefined;
  }
  const out: NonNullable<GeminiPatchPayload['preflight']> = {};
  if (forbidPatterns.length > 0) out.forbidPatterns = [...forbidPatterns];
  if (requireExportsEntries.length > 0) {
    out.requireExports = Object.fromEntries(
      requireExportsEntries.map(([filePath, symbols]) => [normalizeRepoPath(filePath) || filePath, [...symbols]]),
    );
  }
  return out;
}

/**
 * Normalizes a single HarvestedPatch (V1 or V2) or an array of HarvestedPatch items
 * into a standalone, worker-ready canonical V2 GeminiPatchPayload.
 */
export function buildCanonicalV2Payload(
  input: HarvestedPatch | HarvestedPatch[],
  options?: {
    dryRunDiffs?: PatchFileDiffSummary[];
    preferUnifiedDiff?: boolean;
  },
): GeminiPatchPayload {
  const diffByPath = new Map<string, PatchFileDiffSummary>();
  for (const item of options?.dryRunDiffs ?? []) {
    const norm = normalizeRepoPath(item.path) || item.path;
    if (!diffByPath.has(norm)) {
      diffByPath.set(norm, item);
    }
  }
  const preferUnifiedDiff = options?.preferUnifiedDiff === true;

  if (!Array.isArray(input)) {
    const preflight = clonePreflight(input.payload?.preflight);
    const patches = cleanOperationsList(input.payload?.patches ?? [], diffByPath, preferUnifiedDiff);
    return {
      commitMessage: (input.payload?.commitMessage || input.commitMessage || 'chore: apply patch').trim(),
      ...(preflight ? { preflight } : {}),
      patches,
    };
  }

  const activeInput = input.filter((item) => item.reviewStatus !== 'revision-pending');
  if (activeInput.length === 0) {
    return {
      commitMessage: 'chore: empty patch batch',
      patches: [],
    };
  }

  if (activeInput.length === 1) {
    return buildCanonicalV2Payload(activeInput[0], options);
  }

  const partitioned = partitionQueueForHolisticCheck(activeInput, { includeRevisionPending: false });
  if (partitioned.validBatch) {
    const batchPayload = partitioned.validBatch.payload;
    const preflight = clonePreflight(batchPayload.preflight);
    const patches = cleanOperationsList(batchPayload.patches, diffByPath, preferUnifiedDiff);
    return {
      commitMessage: batchPayload.commitMessage,
      ...(preflight ? { preflight } : {}),
      patches,
    };
  }

  const rawFallbackOps: FilePatchOperation[] = [];
  const messages: string[] = [];
  for (const item of [...activeInput].reverse()) {
    if (item.commitMessage) messages.push(item.commitMessage);
    for (const op of item.payload?.patches ?? []) {
      rawFallbackOps.push(op);
    }
  }
  return {
    commitMessage: messages.join(' | ').trim() || `batch: ${activeInput.length} patches`,
    patches: cleanOperationsList(rawFallbackOps, diffByPath, preferUnifiedDiff),
  };
}

export function formatV2PayloadJson(payload: GeminiPatchPayload): string {
  return `${JSON.stringify(payload, null, 2).replace(/\r\n?/g, '\n')}\n`;
}

function slugifySegment(value: string, maxLen: number): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, maxLen);
}

export function buildExportFilename(repo: string, branch: string, payload: GeminiPatchPayload): string {
  const repoTail = (repo || 'repo').split('/').filter(Boolean).pop() || 'repo';
  const repoSlug = slugifySegment(repoTail, 24) || 'repo';
  const branchSlug = slugifySegment(branch || 'main', 20) || 'main';
  const msgSlug = slugifySegment(payload.commitMessage || 'patch', 32) || 'patch';
  return `${repoSlug}-${branchSlug}-${msgSlug}.patch.json`;
}

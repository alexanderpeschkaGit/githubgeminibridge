import type { HarvestedPatch } from "../types";
import {
  findRepoPathIssue,
  normalizeRepoPath,
} from "../../../../shared/repoPaths";
import { createStablePatchId, computePatchSignature } from "./patchIdentity";
import type {
  GeminiPatchPayload,
  FilePatchOperation,
  LinterError,
} from "../../../../shared/types";

export const MAX_QUEUED_PATCHES = 20;

/**
 * Returns the id of an existing queued patch matching by id or canonical payload signature.
 */
export function findDuplicatePatchId(
  queue: HarvestedPatch[],
  candidate: HarvestedPatch,
): string | null {
  const signature = computePatchSignature(candidate.mode, candidate.payload);
  const found = queue.find(
    (existing) =>
      existing.id === candidate.id ||
      computePatchSignature(existing.mode, existing.payload) === signature,
  );
  return found ? found.id : null;
}

/**
 * A patch is a duplicate when it was already harvested by id or carries an identical payload.
 */
export function isDuplicatePatch(
  queue: HarvestedPatch[],
  candidate: HarvestedPatch,
): boolean {
  return findDuplicatePatchId(queue, candidate) !== null;
}

export function enqueueHarvestedPatch(
  queue: HarvestedPatch[],
  patch: HarvestedPatch,
): HarvestedPatch[] {
  if (isDuplicatePatch(queue, patch)) return queue;
  return [patch, ...queue].slice(0, MAX_QUEUED_PATCHES);
}

export function removeHarvestedPatch(
  queue: HarvestedPatch[],
  patchId: string,
): HarvestedPatch[] {
  return queue.filter((entry) => entry.id !== patchId);
}

/** FIFO order: the oldest harvest is applied first. */
export function fifoQueue(queue: HarvestedPatch[]): HarvestedPatch[] {
  return [...queue].reverse();
}

/**
 * Revision-pending patches are explicitly parked by the user and must never be
 * checked or committed until restored.
 */
export function activeQueue(queue: HarvestedPatch[]): HarvestedPatch[] {
  return queue.filter((entry) => entry.reviewStatus !== "revision-pending");
}

/**
 * Normalizes and deduplicates batch commit messages so retried batches never stack `batch: batch: `.
 */
export function formatBatchCommitMessage(
  commitMessages: string[],
  fallbackCount: number,
): string {
  const seen = new Set<string>();
  const cleaned: string[] = [];
  for (const raw of commitMessages) {
    const normalized = (raw || "")
      .trim()
      .replace(/^(?:batch:\s*)+/i, "")
      .trim();
    if (!normalized || seen.has(normalized)) continue;
    seen.add(normalized);
    cleaned.push(normalized);
  }
  return `batch: ${cleaned.join(" | ") || `${fallbackCount} harvested patches`}`;
}

/**
 * @deprecated Production `⚡ Apply All` runs via `partitionQueueForHolisticCheck`
 * (which also merges same-file `modify` block arrays and aggregates missing paths
 * non-fail-fast). Export preserved for unit-test compatibility.
 *
 * Coalesces a multi-entry queue into one atomic V2 payload in FIFO order.
 * Returns null when fewer than two entries exist or any patch lacks a resolved
 * repo-relative path, so the caller can fall back to the sequential prompt flow.
 */
export function coalescePatchesIntoBatch(
  queue: HarvestedPatch[],
): HarvestedPatch | null {
  const ordered = fifoQueue(activeQueue(queue));
  if (ordered.length < 2) return null;

  const patches: FilePatchOperation[] = [];
  const forbidPatterns: string[] = [];
  const requireExports: Record<string, string[]> = {};
  const commitMessages: string[] = [];

  for (const entry of ordered) {
    const operations = entry.payload?.patches ?? [];
    if (operations.length === 0) return null;

    for (const operation of operations) {
      if (findRepoPathIssue(operation.path) !== null) return null;
      patches.push({
        ...operation,
        path: normalizeRepoPath(operation.path),
      });
    }

    for (const pattern of entry.payload.preflight?.forbidPatterns ?? []) {
      if (!forbidPatterns.includes(pattern)) forbidPatterns.push(pattern);
    }

    for (const [filePath, symbols] of Object.entries(
      entry.payload.preflight?.requireExports ?? {},
    )) {
      const normExportPath = normalizeRepoPath(filePath) || filePath;
      const merged = requireExports[normExportPath] ?? [];
      for (const symbol of symbols) {
        if (!merged.includes(symbol)) merged.push(symbol);
      }
      requireExports[normExportPath] = merged;
    }

    if (entry.commitMessage) commitMessages.push(entry.commitMessage);
  }

  if (patches.length === 0) return null;

  const payload: GeminiPatchPayload = {
    commitMessage: formatBatchCommitMessage(commitMessages, ordered.length),
    patches,
  };

  if (forbidPatterns.length > 0 || Object.keys(requireExports).length > 0) {
    payload.preflight = {};
    if (forbidPatterns.length > 0)
      payload.preflight.forbidPatterns = forbidPatterns;
    if (Object.keys(requireExports).length > 0)
      payload.preflight.requireExports = requireExports;
  }

  return {
    id: createStablePatchId("v2_json", payload),
    mode: "v2_json",
    commitMessage: payload.commitMessage,
    payload,
    timestamp: new Date().toISOString(),
  };
}

/**
 * Applies the queue sequentially and stops at the first failure (fail-fast).
 * `total` equals the queue length at start; `applied < total` means the run was aborted.
 */
export async function runPatchQueue(
  queue: HarvestedPatch[],
  apply: (patch: HarvestedPatch) => Promise<boolean>,
  onProgress: (patch: HarvestedPatch, index: number, total: number) => void,
): Promise<{ applied: number; total: number }> {
  const ordered = fifoQueue(activeQueue(queue));
  const total = ordered.length;
  let applied = 0;

  for (let index = 0; index < total; index++) {
    const patch = ordered[index];
    onProgress(patch, index, total);
    if (!(await apply(patch))) return { applied, total };
    applied++;
  }

  return { applied, total };
}

export interface HolisticQueuePartition {
  validBatch: HarvestedPatch | null;
  localErrors: LinterError[];
  targetFiles: string[];
  totalSnippets: number;
  patchIdsByPath: Record<string, string[]>;
  localErrorPatchIds: string[];
  attribution: Record<string, "exact" | "file-match" | "batch">;
}

/**
 * Aggregates all harvested snippets into a consolidated batch and collects missing-path
 * errors across all snippets non-fail-fast so the self-healing loop can repair them holistically.
 */
export function partitionQueueForHolisticCheck(
  queue: HarvestedPatch[],
  options?: { includeRevisionPending?: boolean },
): HolisticQueuePartition {
  const sourceQueue = options?.includeRevisionPending
    ? queue
    : activeQueue(queue);
  const ordered = fifoQueue(sourceQueue);
  const totalSnippets = ordered.length;
  const localErrors: LinterError[] = [];
  const targetFiles: string[] = [];
  const validOperations: FilePatchOperation[] = [];
  const forbidPatterns: string[] = [];
  const requireExports: Record<string, string[]> = {};
  const commitMessages: string[] = [];
  const patchIdsByPath: Record<string, string[]> = {};
  const localErrorPatchIdsSet = new Set<string>();
  const attribution: Record<string, "exact" | "file-match" | "batch"> = {}; // keyed by error index or synthetic

  for (let snippetIndex = 0; snippetIndex < ordered.length; snippetIndex++) {
    const entry = ordered[snippetIndex];
    const operations = entry.payload?.patches ?? [];
    if (operations.length === 0) {
      localErrors.push({
        file: `(empty snippet #${snippetIndex + 1})`,
        stage: "SEARCH_REPLACE",
        message: "Code snippet contains no valid patch operations.",
      });
      localErrorPatchIdsSet.add(entry.id);
      attribution[localErrors.length - 1] = "exact";
    }

    for (const op of operations) {
      const issue = findRepoPathIssue(op.path);
      if (issue !== null) {
        const preview = (
          op.blocks?.[0]?.search ||
          op.fullContent ||
          entry.commitMessage ||
          ""
        ).slice(0, 120);
        localErrors.push({
          file:
            op.path?.trim() || `(missing path in snippet #${snippetIndex + 1})`,
          stage: "SEARCH_REPLACE",
          message: `${issue} Provide a repo-relative path (e.g. "src/App.tsx") in the consolidated patch.`,
          codeSnippet: preview || undefined,
        });
        localErrorPatchIdsSet.add(entry.id);
        attribution[localErrors.length - 1] = "exact";
        continue;
      }

      const normPath = normalizeRepoPath(op.path);
      if (!targetFiles.includes(normPath)) {
        targetFiles.push(normPath);
      }
      if (!patchIdsByPath[normPath]) patchIdsByPath[normPath] = [];
      if (!patchIdsByPath[normPath].includes(entry.id)) {
        patchIdsByPath[normPath].push(entry.id);
      }

      const clonedOp: FilePatchOperation = {
        ...op,
        path: normPath,
        ...(op.blocks ? { blocks: op.blocks.map((b) => ({ ...b })) } : {}),
      };

      let lastIdx = -1;
      for (let i = validOperations.length - 1; i >= 0; i--) {
        if (validOperations[i].path === normPath) {
          lastIdx = i;
          break;
        }
      }
      const existingOp = lastIdx >= 0 ? validOperations[lastIdx] : undefined;

      if (
        existingOp &&
        existingOp.action === "modify" &&
        clonedOp.action === "modify" &&
        existingOp.blocks &&
        clonedOp.blocks &&
        typeof existingOp.fullContent !== "string" &&
        typeof clonedOp.fullContent !== "string"
      ) {
        existingOp.blocks.push(...clonedOp.blocks);
      } else {
        // Keep sequential operations (e.g. create -> modify, modify(fullContent) -> modify(blocks), modify -> delete)
        // so applyPatchesInMemory chains them in workingFiles without dropping earlier operations.
        validOperations.push(clonedOp);
      }
    }

    for (const pattern of entry.payload?.preflight?.forbidPatterns ?? []) {
      if (!forbidPatterns.includes(pattern)) forbidPatterns.push(pattern);
    }

    for (const [filePath, symbols] of Object.entries(
      entry.payload?.preflight?.requireExports ?? {},
    )) {
      const normExportPath = normalizeRepoPath(filePath) || filePath;
      const merged = requireExports[normExportPath] ?? [];
      for (const symbol of symbols) {
        if (!merged.includes(symbol)) merged.push(symbol);
      }
      requireExports[normExportPath] = merged;
    }

    if (entry.commitMessage) {
      commitMessages.push(entry.commitMessage);
    }
  }

  let validBatch: HarvestedPatch | null = null;
  if (validOperations.length > 0) {
    const payload: GeminiPatchPayload = {
      commitMessage: formatBatchCommitMessage(commitMessages, ordered.length),
      patches: validOperations,
    };

    if (forbidPatterns.length > 0 || Object.keys(requireExports).length > 0) {
      payload.preflight = {};
      if (forbidPatterns.length > 0)
        payload.preflight.forbidPatterns = forbidPatterns;
      if (Object.keys(requireExports).length > 0)
        payload.preflight.requireExports = requireExports;
    }

    validBatch = {
      id: createStablePatchId("v2_json", payload),
      mode: "v2_json",
      commitMessage: payload.commitMessage,
      payload,
      timestamp: new Date().toISOString(),
    };
  }

  return {
    validBatch,
    localErrors,
    targetFiles,
    totalSnippets,
    patchIdsByPath,
    localErrorPatchIds: Array.from(localErrorPatchIdsSet),
    attribution,
  };
}

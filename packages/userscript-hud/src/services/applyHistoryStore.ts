/**
 * Persisted per-repo/branch Apply Undo & Redo history store.
 *
 * Each scope (`owner/repo#branch`) tracks:
 * - `headOid`: the latest known 40-char commit SHA on that branch after the last HUD
 *   apply, undo, or redo (used as `expectedHeadOid` on the next undo/redo request).
 * - `undoStack`: ordered list of applied commits (newest at the end).
 * - `redoStack`: ordered list of undone commits (most recently undone at the end).
 *
 * Keeping `headOid` separate from each entry's immutable `beforeOid`/`afterOid`
 * allows multi-step undo/redo to work identically across clean ref-pointer moves
 * AND protected-branch forward revert commits.
 */
import type { HudConfig } from '../types';
import { formatFullRepoName, getStoredValue, setStoredValue } from './storage';

export const APPLY_HISTORY_STORAGE_KEY = 'apply_history_v1';
export const MAX_HISTORY_DEPTH_PER_SCOPE = 10;
export const MAX_HISTORY_SCOPES = 15;

const OID_REGEX = /^[0-9a-f]{40}$/i;

export interface ApplyHistoryEntry {
  id: string;
  beforeOid: string;
  afterOid: string;
  commitMessage: string;
  filesChanged?: number;
  timestamp: number;
}

export interface ScopedApplyHistory {
  headOid: string;
  undoStack: ApplyHistoryEntry[];
  redoStack: ApplyHistoryEntry[];
  updatedAt: number;
}

type ApplyHistoryMap = Record<string, ScopedApplyHistory>;

export interface ApplyHistorySummary {
  scopeKey: string;
  headOid: string;
  undoCount: number;
  redoCount: number;
  nextUndo: ApplyHistoryEntry | null;
  nextRedo: ApplyHistoryEntry | null;
}

export function normalizeHistoryBranchName(branch: string | undefined): string {
  return (branch || '')
    .trim()
    .replace(/^refs\/heads\//, '')
    .trim();
}

export function resolveEffectiveTargetBranch(
  config: Pick<HudConfig, 'branch' | 'targetBranch'>,
  explicitBranch?: string,
): string {
  const explicit = normalizeHistoryBranchName(explicitBranch);
  if (explicit) return explicit;
  const target = normalizeHistoryBranchName(config.targetBranch);
  if (target) return target;
  return normalizeHistoryBranchName(config.branch);
}

export function buildHistoryScopeKey(repo: string, branch: string, owner?: string): string {
  const fullRepo = formatFullRepoName(repo, owner).trim().toLowerCase();
  const cleanBranch = normalizeHistoryBranchName(branch).toLowerCase();
  if (!fullRepo || !cleanBranch) return '';
  return `${fullRepo}#${cleanBranch}`;
}

export function buildConfigHistoryScopeKey(
  config: Pick<HudConfig, 'repo' | 'owner' | 'branch' | 'targetBranch'>,
  explicitBranch?: string,
): string {
  const effectiveBranch = resolveEffectiveTargetBranch(config, explicitBranch);
  return buildHistoryScopeKey(config.repo, effectiveBranch, config.owner);
}

function isValidOid(value: unknown): value is string {
  return typeof value === 'string' && OID_REGEX.test(value.trim());
}

function sanitizeEntry(raw: unknown): ApplyHistoryEntry | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  if (!isValidOid(candidate.beforeOid) || !isValidOid(candidate.afterOid)) return null;
  const beforeOid = candidate.beforeOid.trim().toLowerCase();
  const afterOid = candidate.afterOid.trim().toLowerCase();
  if (beforeOid === afterOid) return null;
  const id =
    typeof candidate.id === 'string' && candidate.id.trim()
      ? candidate.id.trim()
      : `${beforeOid.slice(0, 7)}-${afterOid.slice(0, 7)}`;
  const commitMessage = typeof candidate.commitMessage === 'string' ? candidate.commitMessage.trim() : '';
  const timestamp =
    typeof candidate.timestamp === 'number' && Number.isFinite(candidate.timestamp) ? candidate.timestamp : 0;
  const filesChanged =
    typeof candidate.filesChanged === 'number' && Number.isFinite(candidate.filesChanged) && candidate.filesChanged >= 0
      ? Math.floor(candidate.filesChanged)
      : undefined;
  return {
    id,
    beforeOid,
    afterOid,
    commitMessage,
    ...(filesChanged !== undefined ? { filesChanged } : {}),
    timestamp,
  };
}

function sanitizeScope(raw: unknown): ScopedApplyHistory | null {
  if (!raw || typeof raw !== 'object') return null;
  const candidate = raw as Record<string, unknown>;
  const headOid = isValidOid(candidate.headOid) ? candidate.headOid.trim().toLowerCase() : '';
  const undoStack = Array.isArray(candidate.undoStack)
    ? candidate.undoStack
        .map(sanitizeEntry)
        .filter((item): item is ApplyHistoryEntry => item !== null)
        .slice(-MAX_HISTORY_DEPTH_PER_SCOPE)
    : [];
  const redoStack = Array.isArray(candidate.redoStack)
    ? candidate.redoStack
        .map(sanitizeEntry)
        .filter((item): item is ApplyHistoryEntry => item !== null)
        .slice(-MAX_HISTORY_DEPTH_PER_SCOPE)
    : [];
  if (!headOid || (undoStack.length === 0 && redoStack.length === 0)) {
    return null;
  }
  const updatedAt =
    typeof candidate.updatedAt === 'number' && Number.isFinite(candidate.updatedAt) ? candidate.updatedAt : 0;
  return { headOid, undoStack, redoStack, updatedAt };
}

function loadHistoryMap(): ApplyHistoryMap {
  try {
    const raw = getStoredValue(APPLY_HISTORY_STORAGE_KEY, '');
    if (!raw) return {};
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const result: ApplyHistoryMap = {};
    for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
      const cleanKey = key.trim().toLowerCase();
      if (!cleanKey) continue;
      const sanitized = sanitizeScope(value);
      if (sanitized) {
        result[cleanKey] = sanitized;
      }
    }
    return result;
  } catch {
    return {};
  }
}

function saveHistoryMap(map: ApplyHistoryMap): void {
  const entries = Object.entries(map)
    .filter(([, scope]) => scope.undoStack.length > 0 || scope.redoStack.length > 0)
    .sort((a, b) => b[1].updatedAt - a[1].updatedAt)
    .slice(0, MAX_HISTORY_SCOPES);

  const trimmed: ApplyHistoryMap = {};
  for (const [key, value] of entries) {
    trimmed[key] = value;
  }

  try {
    setStoredValue(APPLY_HISTORY_STORAGE_KEY, JSON.stringify(trimmed));
  } catch {
    // Ignore storage write quota errors gracefully.
  }
}

function emptyScope(): ScopedApplyHistory {
  return { headOid: '', undoStack: [], redoStack: [], updatedAt: 0 };
}

export function loadScopedApplyHistory(scopeKey: string): ScopedApplyHistory {
  const normalized = (scopeKey || '').trim().toLowerCase();
  if (!normalized) return emptyScope();
  const map = loadHistoryMap();
  return map[normalized] || emptyScope();
}

export function getApplyHistorySummary(scopeKey: string): ApplyHistorySummary {
  const normalized = (scopeKey || '').trim().toLowerCase();
  const scope = loadScopedApplyHistory(normalized);
  return {
    scopeKey: normalized,
    headOid: scope.headOid,
    undoCount: scope.undoStack.length,
    redoCount: scope.redoStack.length,
    nextUndo: scope.undoStack.length > 0 ? scope.undoStack[scope.undoStack.length - 1] : null,
    nextRedo: scope.redoStack.length > 0 ? scope.redoStack[scope.redoStack.length - 1] : null,
  };
}

export function recordAppliedCommit(
  scopeKey: string,
  input: {
    beforeOid: string;
    afterOid: string;
    commitMessage: string;
    filesChanged?: number;
    nowMs?: number;
  },
): ScopedApplyHistory | null {
  const normalized = (scopeKey || '').trim().toLowerCase();
  if (!normalized || !isValidOid(input.beforeOid) || !isValidOid(input.afterOid)) {
    return null;
  }
  const beforeOid = input.beforeOid.trim().toLowerCase();
  const afterOid = input.afterOid.trim().toLowerCase();
  if (beforeOid === afterOid) return null;

  const now = input.nowMs ?? Date.now();
  const map = loadHistoryMap();
  const existing = map[normalized] || emptyScope();
  const entry: ApplyHistoryEntry = {
    id: `${now.toString(36)}-${afterOid.slice(0, 7)}`,
    beforeOid,
    afterOid,
    commitMessage: (input.commitMessage || '').trim() || `Commit ${afterOid.slice(0, 7)}`,
    ...(input.filesChanged !== undefined ? { filesChanged: input.filesChanged } : {}),
    timestamp: now,
  };

  const nextScope: ScopedApplyHistory = {
    headOid: afterOid,
    undoStack: [...existing.undoStack, entry].slice(-MAX_HISTORY_DEPTH_PER_SCOPE),
    redoStack: [],
    updatedAt: now,
  };

  map[normalized] = nextScope;
  saveHistoryMap(map);
  return nextScope;
}

export function commitUndoTransition(
  scopeKey: string,
  entryId: string,
  newHeadOid: string,
  nowMs: number = Date.now(),
): ScopedApplyHistory | null {
  const normalized = (scopeKey || '').trim().toLowerCase();
  if (!normalized || !isValidOid(newHeadOid)) return null;

  const map = loadHistoryMap();
  const existing = map[normalized];
  if (!existing || existing.undoStack.length === 0) return null;

  const top = existing.undoStack[existing.undoStack.length - 1];
  if (top.id !== entryId) return null;

  const nextScope: ScopedApplyHistory = {
    headOid: newHeadOid.trim().toLowerCase(),
    undoStack: existing.undoStack.slice(0, -1),
    redoStack: [...existing.redoStack, top].slice(-MAX_HISTORY_DEPTH_PER_SCOPE),
    updatedAt: nowMs,
  };

  map[normalized] = nextScope;
  saveHistoryMap(map);
  return nextScope;
}

export function commitRedoTransition(
  scopeKey: string,
  entryId: string,
  newHeadOid: string,
  nowMs: number = Date.now(),
): ScopedApplyHistory | null {
  const normalized = (scopeKey || '').trim().toLowerCase();
  if (!normalized || !isValidOid(newHeadOid)) return null;

  const map = loadHistoryMap();
  const existing = map[normalized];
  if (!existing || existing.redoStack.length === 0) return null;

  const top = existing.redoStack[existing.redoStack.length - 1];
  if (top.id !== entryId) return null;

  const nextScope: ScopedApplyHistory = {
    headOid: newHeadOid.trim().toLowerCase(),
    undoStack: [...existing.undoStack, top].slice(-MAX_HISTORY_DEPTH_PER_SCOPE),
    redoStack: existing.redoStack.slice(0, -1),
    updatedAt: nowMs,
  };

  map[normalized] = nextScope;
  saveHistoryMap(map);
  return nextScope;
}

export function syncExternalCommitInHistory(
  scopeKey: string,
  input: {
    previousOid?: string;
    newOid: string;
    commitMessage?: string;
    nowMs?: number;
  },
): ScopedApplyHistory | null {
  const normalized = (scopeKey || '').trim().toLowerCase();
  if (!normalized || !isValidOid(input.newOid)) return null;
  const newOid = input.newOid.trim().toLowerCase();

  const map = loadHistoryMap();
  const existing = map[normalized];
  if (!existing || !existing.headOid || existing.headOid === newOid) {
    return null;
  }

  if (!isValidOid(input.previousOid)) {
    return null;
  }
  const previousOid = input.previousOid.trim().toLowerCase();
  if (previousOid !== existing.headOid) {
    return null;
  }

  const now = input.nowMs ?? Date.now();
  const entry: ApplyHistoryEntry = {
    id: `${now.toString(36)}-${newOid.slice(0, 7)}`,
    beforeOid: existing.headOid,
    afterOid: newOid,
    commitMessage: (input.commitMessage || '').trim() || 'style: prettier auto-format (CI)',
    timestamp: now,
  };

  const nextScope: ScopedApplyHistory = {
    headOid: newOid,
    undoStack: [...existing.undoStack, entry].slice(-MAX_HISTORY_DEPTH_PER_SCOPE),
    redoStack: [],
    updatedAt: now,
  };

  map[normalized] = nextScope;
  saveHistoryMap(map);
  return nextScope;
}

export function clearHistoryScope(scopeKey: string): void {
  const normalized = (scopeKey || '').trim().toLowerCase();
  if (!normalized) return;
  const map = loadHistoryMap();
  if (!(normalized in map)) return;
  delete map[normalized];
  saveHistoryMap(map);
}

/** Shared bounds and clamping helper for RepoMix "Only Last Commits" depth. */
export const MIN_LAST_COMMITS_COUNT = 1;
export const DEFAULT_LAST_COMMITS_COUNT = 30;
export const MAX_LAST_COMMITS_COUNT = 50;

/** Parses and clamps the requested "Only Last Commits" commit depth to 1..50 (default 30). */
export function clampLastCommitsCount(value: unknown): number {
  const parsed =
    typeof value === "number" ? value : parseInt(String(value ?? ""), 10);
  if (!Number.isFinite(parsed)) return DEFAULT_LAST_COMMITS_COUNT;
  return Math.min(
    MAX_LAST_COMMITS_COUNT,
    Math.max(MIN_LAST_COMMITS_COUNT, Math.trunc(parsed)),
  );
}

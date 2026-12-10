/**
 * Repo-relative path canonicalization shared by the Edge Worker, the userscript
 * HUD and the local CLI.
 *
 * GitHub resolves `object(expression: "<oid>:<path>")` strictly: `./src/a.ts`,
 * `/src/a.ts` and `src\a.ts` are all distinct strings and every non-canonical
 * variant resolves to `null`. That null is indistinguishable from a genuinely
 * missing file and surfaces as a misleading "Target file does not exist on branch".
 */
export function normalizeRepoPath(input: string | null | undefined): string {
  return (input || "")
    .trim()
    .replace(/\\/g, "/")
    .replace(/^(?:\.\/|\/)+/, "")
    .replace(/\/{2,}/g, "/")
    .replace(/\/+$/, "");
}

/**
 * Returns a human-readable problem description, or `null` when the path is usable.
 * Callers aggregate the string into a `LinterError` so the HUD can show an
 * actionable message instead of a bogus "file does not exist".
 */
export function findRepoPathIssue(
  input: string | null | undefined,
): string | null {
  const raw = (input || "").trim();
  if (!raw) {
    return 'Patch has no file path. Add a "// filepath: <repo/relative/path>" hint above the code block.';
  }

  const normalized = normalizeRepoPath(raw);
  if (!normalized) {
    return `Patch path "${raw}" does not point to a file inside the repository.`;
  }
  if (/^[a-zA-Z]:\//.test(normalized)) {
    return `Patch path "${raw}" must be repo-relative (absolute drive paths are not allowed).`;
  }
  if (
    normalized.split("/").some((segment) => segment === ".." || segment === ".")
  ) {
    return `Patch path "${raw}" must be repo-relative and must not contain "." or ".." segments.`;
  }
  return null;
}

/**
 * Normalizes an array or comma-separated string of additional file paths,
 * filtering out invalid entries (absolute drive paths, `.` or `..` segments, empty strings)
 * and deduplicating case-insensitively while preserving insertion order and first casing.
 */
export function normalizeIncludeFileList(input: unknown): string[] {
  let rawList: string[] = [];
  if (Array.isArray(input)) {
    rawList = input.map((item) => String(item ?? ""));
  } else if (typeof input === "string") {
    rawList = input.split(",");
  }

  const results: string[] = [];
  const seenLower = new Set<string>();

  for (const raw of rawList) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (findRepoPathIssue(trimmed) !== null) continue;
    const canonical = normalizeRepoPath(trimmed);
    if (!canonical) continue;
    const lower = canonical.toLowerCase();
    if (!seenLower.has(lower)) {
      seenLower.add(lower);
      results.push(canonical);
    }
  }

  return results;
}

/**
 * Checks whether `targetPath` matches any entry in `paths` case-insensitively
 * after repo-relative canonicalization. Fast-paths exact and pre-lowercased sets.
 */
export function hasRepoPathIgnoreCase(
  paths: ReadonlySet<string> | undefined,
  targetPath: string | null | undefined,
): boolean {
  if (!paths || paths.size === 0) return false;
  const canonical = normalizeRepoPath(targetPath);
  if (!canonical) return false;
  if (paths.has(canonical)) return true;
  const lower = canonical.toLowerCase();
  if (paths.has(lower)) return true;
  for (const candidate of paths) {
    if (normalizeRepoPath(candidate).toLowerCase() === lower) {
      return true;
    }
  }
  return false;
}

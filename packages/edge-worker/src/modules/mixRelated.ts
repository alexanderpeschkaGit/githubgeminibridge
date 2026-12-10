import { normalizeRepoPath } from "../../../../shared/repoPaths";

const JS_TS_FILE_RE = /\.(?:[cm]?[jt]sx?)$/i;
const TEST_OR_SPEC_RE = /\.(?:test|spec)\.[^/]+$/i;
const TESTS_DIR_RE = /(?:^|\/)__tests__\//i;
const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/i;
const TS_EXT_RE = /\.[cm]?tsx?$/i;

export const MAX_RELATED_TEST_FILES = 8;
export const MAX_RELATED_TEST_SCAN_CANDIDATES = 24;

const CONVENTIONAL_TEST_DIR_RE =
  /^(?:scripts\/patches_and_tests|tests?|__tests__)\//i;
const TEST_BASENAME_RE = /^test[-_.]/i;
const EXCLUDED_TEST_BASENAMES = new Set([
  "run-regressions.mjs",
  "worker-smoke.mjs",
  "worker-baseline.json",
  "harvester-modules.mjs",
]);
const GENERIC_NOISE_TOKENS = new Set([
  "index",
  "types",
  "type",
  "utils",
  "util",
  "src",
  "hud",
  "mix",
  "test",
  "spec",
  "handler",
  "helper",
  "helpers",
  "common",
  "shared",
  "config",
  "module",
  "modules",
  "service",
  "services",
]);

function stripTestOrFileExtension(filename: string): string {
  if (TEST_OR_SPEC_RE.test(filename)) {
    return filename.replace(TEST_OR_SPEC_RE, "");
  }
  const dotIdx = filename.lastIndexOf(".");
  return dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
}

function tokenizeStem(stem: string): Set<string> {
  const parts = stem
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/([A-Z]+)([A-Z][a-z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/);
  const tokens = new Set<string>();
  for (const part of parts) {
    if (part.length >= 2 && !GENERIC_NOISE_TOKENS.has(part)) {
      tokens.add(part);
    }
  }
  return tokens;
}

/**
 * Builds a deterministic scorer for non-co-located conventional test files
 * (e.g. `scripts/patches_and_tests/test-*.mjs`, `tests/`, `test/`, `__tests__/`)
 * derived from changed non-test source files in `changedPaths`.
 */
export function createRelatedTestMatcher(
  changedPaths: readonly string[],
): (candidatePath: string) => number {
  const changedSet = new Set<string>();
  for (const rawPath of changedPaths) {
    const normalized = normalizeRepoPath(rawPath);
    if (normalized) {
      changedSet.add(normalized);
    }
  }

  const sourceEntries: Array<{ exactStem: string; tokens: Set<string> }> = [];
  for (const p of changedSet) {
    const lastSlash = p.lastIndexOf("/");
    const filename = lastSlash === -1 ? p : p.slice(lastSlash + 1);
    const isTestFile =
      CONVENTIONAL_TEST_DIR_RE.test(p) ||
      TESTS_DIR_RE.test(p) ||
      TEST_OR_SPEC_RE.test(p) ||
      TEST_BASENAME_RE.test(filename);
    if (isTestFile) {
      continue;
    }

    const dotIdx = filename.lastIndexOf(".");
    const stem = dotIdx > 0 ? filename.slice(0, dotIdx) : filename;
    const normalizedStem = stem.toLowerCase().replace(/[^a-z0-9]/g, "");
    const exactStem =
      normalizedStem.length >= 5 && !GENERIC_NOISE_TOKENS.has(normalizedStem)
        ? normalizedStem
        : "";
    const tokens = tokenizeStem(stem);
    if (exactStem || tokens.size > 0) {
      sourceEntries.push({ exactStem, tokens });
    }
  }

  if (sourceEntries.length === 0) {
    return () => 0;
  }

  return (candidatePath: string): number => {
    const normalized = normalizeRepoPath(candidatePath);
    if (!normalized || changedSet.has(normalized)) {
      return 0;
    }
    if (!CONVENTIONAL_TEST_DIR_RE.test(normalized)) {
      return 0;
    }

    const lastSlash = normalized.lastIndexOf("/");
    const filename =
      lastSlash === -1 ? normalized : normalized.slice(lastSlash + 1);
    if (EXCLUDED_TEST_BASENAMES.has(filename.toLowerCase())) {
      return 0;
    }
    if (!TEST_BASENAME_RE.test(filename) && !TEST_OR_SPEC_RE.test(filename)) {
      return 0;
    }

    const candidateStem = stripTestOrFileExtension(filename);
    const candidateStemAlnum = candidateStem
      .toLowerCase()
      .replace(/[^a-z0-9]/g, "");
    const candidateTokens = tokenizeStem(candidateStem);

    let bestScore = 0;
    for (const src of sourceEntries) {
      if (src.exactStem && candidateStemAlnum.includes(src.exactStem)) {
        if (bestScore < 100) {
          bestScore = 100;
        }
        continue;
      }

      let matchedCount = 0;
      let matchedChars = 0;
      let hasLongToken = false;
      for (const tok of src.tokens) {
        if (candidateTokens.has(tok)) {
          matchedCount++;
          matchedChars += tok.length;
          if (tok.length >= 5) {
            hasLongToken = true;
          }
        }
      }

      if (matchedCount >= 2 || hasLongToken) {
        const score = matchedCount * 10 + matchedChars;
        if (score > bestScore) {
          bestScore = score;
        }
      }
    }

    return bestScore;
  };
}

/**
 * Expands changed repository paths into opt-in related file candidates
 * (co-located tests/declarations and ancestor package/workspace manifests),
 * excluding paths already present in `changedPaths`.
 */
export function expandRelatedPaths(changedPaths: readonly string[]): string[] {
  const changedSet = new Set<string>();
  for (const rawPath of changedPaths) {
    const normalized = normalizeRepoPath(rawPath);
    if (normalized) {
      changedSet.add(normalized);
    }
  }

  const related = new Set<string>();
  const addCandidate = (candidate: string): void => {
    const normalized = normalizeRepoPath(candidate);
    if (normalized && !changedSet.has(normalized)) {
      related.add(normalized);
    }
  };

  for (const p of changedSet) {
    const lastSlash = p.lastIndexOf("/");
    const dir = lastSlash === -1 ? "" : p.slice(0, lastSlash);
    const filename = lastSlash === -1 ? p : p.slice(lastSlash + 1);

    if (
      JS_TS_FILE_RE.test(p) &&
      !TEST_OR_SPEC_RE.test(p) &&
      !TESTS_DIR_RE.test(p) &&
      !DECLARATION_FILE_RE.test(p)
    ) {
      const extMatch = filename.match(/(\.[cm]?[jt]sx?)$/i);
      if (extMatch) {
        const ext = extMatch[1];
        const name = filename.slice(0, filename.length - ext.length);
        const dirPrefix = dir ? `${dir}/` : "";
        const base = `${dirPrefix}${name}`;

        addCandidate(`${base}.test${ext}`);
        addCandidate(`${base}.spec${ext}`);
        addCandidate(`${dirPrefix}__tests__/${name}.test${ext}`);
        addCandidate(`${dirPrefix}__tests__/${name}.spec${ext}`);
        if (TS_EXT_RE.test(ext)) {
          addCandidate(`${base}.d.ts`);
        }
      }
    }

    let currentDir = dir;
    while (true) {
      const prefix = currentDir ? `${currentDir}/` : "";
      addCandidate(`${prefix}package.json`);
      addCandidate(`${prefix}tsconfig.json`);
      addCandidate(`${prefix}wrangler.jsonc`);
      if (!currentDir) {
        break;
      }
      const parentSlash = currentDir.lastIndexOf("/");
      currentDir = parentSlash === -1 ? "" : currentDir.slice(0, parentSlash);
    }
  }

  return Array.from(related).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

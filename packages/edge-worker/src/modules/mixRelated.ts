import { normalizeRepoPath } from '../../../../shared/repoPaths';

const JS_TS_FILE_RE = /\.(?:[cm]?[jt]sx?)$/i;
const TEST_OR_SPEC_RE = /\.(?:test|spec)\.[^/]+$/i;
const TESTS_DIR_RE = /(?:^|\/)__tests__\//i;
const DECLARATION_FILE_RE = /\.d\.[cm]?ts$/i;
const TS_EXT_RE = /\.[cm]?tsx?$/i;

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
    const lastSlash = p.lastIndexOf('/');
    const dir = lastSlash === -1 ? '' : p.slice(0, lastSlash);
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
        const dirPrefix = dir ? `${dir}/` : '';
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
      const prefix = currentDir ? `${currentDir}/` : '';
      addCandidate(`${prefix}package.json`);
      addCandidate(`${prefix}tsconfig.json`);
      addCandidate(`${prefix}wrangler.jsonc`);
      if (!currentDir) {
        break;
      }
      const parentSlash = currentDir.lastIndexOf('/');
      currentDir = parentSlash === -1 ? '' : currentDir.slice(0, parentSlash);
    }
  }

  return Array.from(related).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

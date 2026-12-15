/**
 * Low-level TAR byte-stream parsing utilities.
 */

/**
 * Helper to concat two Uint8Arrays.
 */
export function concatBuffers(a: Uint8Array, b: Uint8Array): Uint8Array {
  const result = new Uint8Array(a.length + b.length);
  result.set(a, 0);
  result.set(b, a.length);
  return result;
}

/**
 * Parses a null-terminated ASCII string from a Uint8Array slice.
 */
export function parseAsciiString(buffer: Uint8Array, start: number, length: number): string {
  let end = start;
  const limit = start + length;
  while (end < limit && buffer[end] !== 0) {
    end++;
  }
  let str = '';
  for (let i = start; i < end; i++) {
    str += String.fromCharCode(buffer[i]);
  }
  return str.trim();
}

/**
 * Parses an octal integer from a TAR header field.
 */
export function parseOctal(buffer: Uint8Array, start: number, length: number): number {
  const raw = parseAsciiString(buffer, start, length);
  if (!raw) return 0;
  const parsed = parseInt(raw, 8);
  return Number.isNaN(parsed) ? 0 : parsed;
}

/**
 * Splits and parses lines from .repomixignore / .repomixignore.cf / .gitignore.
 * Strips comments starting with '#' and ignores whitespace-only lines.
 */
export function parseIgnoreLines(content: string): string[] {
  if (!content) return [];
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'));
}

/**
 * Checks whether a repository-relative path matches any ignore pattern.
 */
export function matchesIgnorePattern(relPath: string, patterns: string[]): boolean {
  if (!relPath || !patterns || patterns.length === 0) return false;
  const normalized = relPath.replace(/^\/+/, '');
  const segments = normalized.split('/');
  const fileName = segments[segments.length - 1];

  for (const rawPattern of patterns) {
    let pat = rawPattern.trim();
    if (!pat || pat.startsWith('#')) continue;

    const isDirOnly = pat.endsWith('/');
    if (isDirOnly) {
      pat = pat.slice(0, -1);
    }

    const isAnchored = pat.startsWith('/');
    if (isAnchored) {
      pat = pat.slice(1);
    }

    // Wildcard matching (*.csv, test_*, etc.)
    if (pat.includes('*') || pat.includes('?')) {
      const regexStr = pat
        .replace(/[.+^${}()|[\]\\]/g, '\\$&')
        .replace(/\*/g, '.*')
        .replace(/\?/g, '.');
      const regex = new RegExp(isAnchored ? `^${regexStr}$` : `(^|/)${regexStr}$`);
      if (regex.test(normalized) || (!pat.includes('/') && regex.test(fileName))) {
        return true;
      }
      continue;
    }

    // Directory match
    if (isDirOnly) {
      if (isAnchored) {
        if (normalized === pat || normalized.startsWith(pat + '/')) return true;
      } else {
        if (segments.includes(pat) || normalized.startsWith(pat + '/') || normalized.includes('/' + pat + '/')) {
          return true;
        }
      }
      continue;
    }

    // Exact or prefix match
    if (isAnchored) {
      if (normalized === pat || normalized.startsWith(pat + '/')) return true;
    } else {
      if (fileName === pat || normalized === pat || normalized.startsWith(pat + '/') || segments.includes(pat)) {
        return true;
      }
    }
  }

  return false;
}

/**
 * Splits `includePaths` into positive whitelist prefixes and `!`-prefixed negative exclude patterns.
 */
export function partitionIncludeExcludePaths(includePaths?: string[]): {
  positiveIncludes: string[];
  negativeExcludes: string[];
} {
  const positiveIncludes: string[] = [];
  const negativeExcludes: string[] = [];
  if (!includePaths || includePaths.length === 0) {
    return { positiveIncludes, negativeExcludes };
  }

  for (const raw of includePaths) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('!')) {
      const pattern = trimmed.slice(1).trim().replace(/^\.\//, '');
      if (pattern) {
        negativeExcludes.push(pattern);
      }
    } else {
      const normalized = trimmed.replace(/^\.?\/+/, '');
      if (normalized) {
        positiveIncludes.push(normalized);
      }
    }
  }

  return { positiveIncludes, negativeExcludes };
}

export const DEFAULT_IGNORED_DIR_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.wrangler',
  '.turbo',
  '.next',
  'coverage',
  '_v1_backup',
  'backup_unused',
  '.venv',
  'venv',
  'env',
  '__pycache__',
  '.pytest_cache',
  '.mypy_cache',
  '.ruff_cache',
  '.ipynb_checkpoints',
  '.tmp',
  'out',
  '.output',
  '.nuxt',
  '.svelte-kit',
  '.astro',
  '.vercel',
  '.netlify',
  '.cache',
  '.parcel-cache',
  'storybook-static',
  'playwright-report',
  'test-results',
  '__snapshots__',
  '.nx',
  '.angular',
  '.expo',
  '.vite',
  '.rollup.cache',
  '.docusaurus',
  'htmlcov',
  '.tox',
  '.terraform',
  '.serverless',
  'Pods',
  '.dart_tool',
]);

export const DEFAULT_IGNORED_FILES = new Set([
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lockb',
  'bun.lock',
  'Cargo.lock',
  'poetry.lock',
  'uv.lock',
  'composer.lock',
  'Gemfile.lock',
  'npm-shrinkwrap.json',
  'Pipfile.lock',
  'flake.lock',
  'Podfile.lock',
  'pubspec.lock',
  'packages.lock.json',
  'go.sum',
  '.DS_Store',
  'Thumbs.db',
  'CHANGELOG.md',
  'LICENSE',
  'LICENSE.md',
  'LICENSE.txt',
]);

export const DEFAULT_IGNORED_EXTENSIONS = new Set([
  '.png',
  '.jpg',
  '.jpeg',
  '.gif',
  '.webp',
  '.avif',
  '.ico',
  '.svg',
  '.mp4',
  '.webm',
  '.mov',
  '.mp3',
  '.wav',
  '.ogg',
  '.woff',
  '.woff2',
  '.ttf',
  '.eot',
  '.pdf',
  '.zip',
  '.tar',
  '.gz',
  '.7z',
  '.wasm',
  '.exe',
  '.dll',
  '.so',
  '.dylib',
  '.pyc',
  '.map',
  '.tsbuildinfo',
  '.snap',
  '.icns',
  '.sqlite',
  '.db',
  '.log',
  '.parquet',
  '.arrow',
  '.har',
  '.bak',
  '.iso',
  '.dmg',
  '.apk',
  '.ipa',
  '.jar',
  '.war',
  '.class',
  '.xlsx',
  '.xls',
  '.docx',
  '.pptx',
  '.psd',
  '.sketch',
  '.fig',
  '.blend',
  '.fbx',
  '.stl',
  '.glb',
  '.gltf',
]);

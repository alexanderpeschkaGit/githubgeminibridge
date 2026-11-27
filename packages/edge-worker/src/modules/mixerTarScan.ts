import {
  parseAsciiString,
  parseOctal,
  parseIgnoreLines,
  matchesIgnorePattern,
  partitionIncludeExcludePaths,
  DEFAULT_IGNORED_DIR_NAMES,
  DEFAULT_IGNORED_FILES,
  DEFAULT_IGNORED_EXTENSIONS,
} from '../utils/tarUtils';
import { normalizeRepoPath } from '../../../../shared/repoPaths';

export interface TarScanOptions {
  disableRepomixIgnore?: boolean;
  disableRepomixIgnoreCf?: boolean;
  onlyPaths?: ReadonlySet<string>;
  includeFiles?: ReadonlySet<string>;
}

export interface TarScanResult {
  headOid: string | null;
  fileTreeEntries: string[];
  files: { path: string; content: string }[];
  skippedFiles?: Array<{ path: string; reason: 'too_large' | 'stream_cap'; bytes?: number; chars?: number }>;
  missingIncludePaths?: string[];
  ignorePatterns?: string[];
}

/**
 * Carries the partially resolved HEAD OID alongside a stream error so callers can
 * preserve exactly the same error response shape as before the extraction.
 */
export class TarScanError extends Error {
  readonly headOid: string | null;

  constructor(message: string, headOid: string | null) {
    super(message);
    this.name = 'TarScanError';
    this.headOid = headOid;
  }
}

/**
 * Escapes any occurrences of "]]>" inside file content as "]]]]><![CDATA[>"
 * to ensure that XML CDATA sections are never prematurely closed.
 */
export function escapeCdata(content: string): string {
  return content.replace(/\]\]>/g, ']]]]><![CDATA[>');
}

const MINIFIED_ASSET_PATTERN = /\.min\.(?:js|mjs|cjs|css|json)$/i;
export const MAX_TOTAL_TAR_BYTES = 24 * 1024 * 1024; // 24 MB cumulative stream cap

/**
 * Checks whether a normalized repo-relative path matches built-in noise/ignored directories,
 * lockfiles, generated bundles, minified assets, or binary/media extensions.
 */
export function isDefaultIgnoredPath(normalizedPath: string): boolean {
  const normalized = normalizedPath.replace(/^\.?\/+/, '');
  if (!normalized) {
    return false;
  }

  const segments = normalized.split('/');
  const filename = segments[segments.length - 1];

  // 3. Ignored directory paths (e.g. .venv, node_modules, dist, .git via DEFAULT_IGNORED_DIR_NAMES)
  for (let i = 0; i < segments.length - 1; i++) {
    const seg = segments[i];
    if (DEFAULT_IGNORED_DIR_NAMES.has(seg) || seg.startsWith('repomix_')) {
      return true;
    }
  }

  // 4. Ignored lockfiles, bundle outputs and temporary artifacts
  if (
    DEFAULT_IGNORED_FILES.has(filename) ||
    filename.endsWith('.bundle') ||
    filename.startsWith('repomix-output') ||
    /.*-bundle.*\.txt$/i.test(filename) ||
    MINIFIED_ASSET_PATTERN.test(filename)
  ) {
    return true;
  }

  // 5. Ignored binary, media and archive extensions
  const extMatch = filename.match(/\.[a-zA-Z0-9]+$/);
  if (extMatch && DEFAULT_IGNORED_EXTENSIONS.has(extMatch[0].toLowerCase())) {
    return true;
  }

  return false;
}

/**
 * Filter decision helper to avoid allocating buffer or string memory for ignored entries.
 * Evaluates TAR entry metadata at the 512-byte header level.
 */
export function shouldSkipTarEntry(
  relPath: string,
  size: number,
  typeflag: string,
  includePaths?: string[],
  onlyPaths?: ReadonlySet<string>,
  includeFiles?: ReadonlySet<string>
): { skip: boolean; reason?: 'DIR_OR_NON_FILE' | 'IGNORED_PATH' | 'OVERSIZED' | 'NOT_INCLUDED' | 'GENERATED_BUNDLE' } {
  // 1. Directories, extended headers or non-regular files
  // In POSIX/USTAR tar: '0', '', '\0' are regular files. '5' is directory, 'g' PAX global, 'x' PAX extended.
  if (
    typeflag === '5' ||
    typeflag === 'g' ||
    typeflag === 'x' ||
    relPath.endsWith('/') ||
    (typeflag !== '0' && typeflag !== '' && typeflag !== '\0')
  ) {
    return { skip: true, reason: 'DIR_OR_NON_FILE' };
  }

  // 2. Normalize relPath (strip leading / or ./)
  const normalized = relPath.replace(/^\.?\/+/, '');
  if (!normalized) {
    return { skip: true, reason: 'DIR_OR_NON_FILE' };
  }

  const canonicalPath = normalizeRepoPath(normalized);
  const explicitlyIncluded = includeFiles?.has(canonicalPath) === true;

  const segments = normalized.split('/');
  const filename = segments[segments.length - 1];

  // Skip generated bundle artifacts explicitly
  if (filename === 'gemini-bridge.user.js') {
    return { skip: true, reason: 'GENERATED_BUNDLE' };
  }

  if (!explicitlyIncluded) {
    if (isDefaultIgnoredPath(normalized)) {
      return { skip: true, reason: 'IGNORED_PATH' };
    }

    // 6. Whitelist / Negation includePaths filter
    if (includePaths && includePaths.length > 0) {
      if (normalized !== '.repomixignore.cf' && normalized !== '.repomixignore') {
        const { positiveIncludes, negativeExcludes } = partitionIncludeExcludePaths(includePaths);
        if (negativeExcludes.length > 0 && matchesIgnorePattern(normalized, negativeExcludes)) {
          return { skip: true, reason: 'IGNORED_PATH' };
        }
        if (positiveIncludes.length > 0) {
          const isIncluded = positiveIncludes.some((prefix) => normalized.startsWith(prefix));
          if (!isIncluded) {
            return { skip: true, reason: 'NOT_INCLUDED' };
          }
        }
      }
    }

    if (onlyPaths && onlyPaths.size > 0) {
      if (normalized !== '.repomixignore.cf' && normalized !== '.repomixignore') {
        if (!onlyPaths.has(normalized)) {
          return { skip: true, reason: 'NOT_INCLUDED' };
        }
      }
    }
  }

  // 7. Maximum file size guardrail (512 KB)
  if (size > 524288) {
    return { skip: true, reason: 'OVERSIZED' };
  }

  return { skip: false };
}

/**
 * Extracts a 40-character lowercase hexadecimal SHA from a PAX header payload or comment field.
 */
export function extractHeadOidFromPaxHeader(paxText: string): string | null {
  const match = paxText.match(/(?:^|\n)(?:\d+\s+)?comment=([0-9a-fA-F]{40})(?:\r?\n|$)/) || paxText.match(/\b([0-9a-fA-F]{40})\b/);
  return match ? match[1].toLowerCase() : null;
}

/**
 * Streams and decompresses a GitHub gzip tarball, filtering entries at the 512-byte
 * header level so ignored or oversized files never allocate buffer/string memory.
 */
export async function scanTarGzipStream(
  stream: ReadableStream<Uint8Array>,
  includePaths?: string[],
  options?: TarScanOptions
): Promise<TarScanResult> {
  const isActiveIgnoreConfig = (path: string): boolean =>
    (path === '.repomixignore' && options?.disableRepomixIgnore !== true) ||
    (path === '.repomixignore.cf' && options?.disableRepomixIgnoreCf !== true);
  const isExplicitlyIncluded = (path: string): boolean =>
    options?.includeFiles?.has(normalizeRepoPath(path)) === true;
  const decompressedStream = stream.pipeThrough(new DecompressionStream('gzip'));
  const reader = decompressedStream.getReader();

  const chunks: Uint8Array[] = [];
  let headIdx = 0, headOffset = 0, queuedBytes = 0, eof = false, consecutiveZeroBlocks = 0;

  let headOid: string | null = null;
  let nextPaxPath: string | null = null;

  const fileTreeEntries: string[] = [];
  const files: { path: string; content: string; bytes?: number }[] = [];
  const dynamicIgnorePatterns: string[] = [];
  const textDecoder = new TextDecoder();
  const skippedFiles: Array<{ path: string; reason: 'too_large' | 'stream_cap'; bytes?: number; chars?: number }> = [];
  let totalCollectedBytes = 0;
  const { positiveIncludes } = partitionIncludeExcludePaths(includePaths);
  const pendingIncludes = new Set(positiveIncludes);

  function compactQueue(): void {
    if (headIdx > 0 && headIdx >= chunks.length) { chunks.length = 0; headIdx = 0; }
    else if (headIdx >= 32) { chunks.splice(0, headIdx); headIdx = 0; }
  }

  async function fillTo(count: number): Promise<boolean> {
    while (queuedBytes < count) {
      if (eof) return false;
      const { value, done } = await reader.read();
      if (done || !value) { eof = true; return false; }
      if (value.length > 0) { chunks.push(value); queuedBytes += value.length; }
    }
    return true;
  }

  function takeBytes(count: number): Uint8Array {
    const actual = Math.min(count, queuedBytes);
    if (actual <= 0) return new Uint8Array(0);
    const first = chunks[headIdx];
    if (first.length - headOffset >= actual) {
      const slice = first.subarray(headOffset, headOffset + actual);
      headOffset += actual; queuedBytes -= actual;
      if (headOffset >= first.length) { headIdx++; headOffset = 0; compactQueue(); }
      return slice;
    }
    const out = new Uint8Array(actual);
    let written = 0;
    while (written < actual) {
      const chunk = chunks[headIdx];
      const toCopy = Math.min(chunk.length - headOffset, actual - written);
      out.set(chunk.subarray(headOffset, headOffset + toCopy), written);
      written += toCopy; headOffset += toCopy; queuedBytes -= toCopy;
      if (headOffset >= chunk.length) { headIdx++; headOffset = 0; }
    }
    compactQueue();
    return out;
  }

  async function discardBytes(count: number): Promise<void> {
    let remaining = count;
    while (remaining > 0 && queuedBytes > 0) {
      const avail = chunks[headIdx].length - headOffset;
      if (avail <= remaining) { remaining -= avail; queuedBytes -= avail; headIdx++; headOffset = 0; }
      else { headOffset += remaining; queuedBytes -= remaining; remaining = 0; }
    }
    compactQueue();
    while (remaining > 0 && !eof) {
      const { value, done } = await reader.read();
      if (done || !value) { eof = true; return; }
      if (value.length <= remaining) { remaining -= value.length; }
      else { chunks.push(value); headOffset = remaining; queuedBytes = value.length - remaining; remaining = 0; }
    }
  }

  async function readEntryBytes(size: number, paddedSize: number): Promise<Uint8Array> {
    await fillTo(size);
    const data = takeBytes(size);
    if (paddedSize > size) await discardBytes(paddedSize - size);
    return data;
  }

  try {
    while (!eof) {
      const hasHeader = await fillTo(512);
      if (!hasHeader && queuedBytes < 512) {
        break;
      }

      const header = takeBytes(512);

      // Check for zero block (tar termination)
      let isZero = true;
      for (let i = 0; i < 512; i++) {
        if (header[i] !== 0) {
          isZero = false;
          break;
        }
      }

      if (isZero) {
        consecutiveZeroBlocks++;
        if (consecutiveZeroBlocks >= 2) {
          // TAR EOF reached
          break;
        }
        continue;
      }
      consecutiveZeroBlocks = 0;

      // Parse TAR Header
      const name = parseAsciiString(header, 0, 100);
      const size = parseOctal(header, 124, 12);
      const typeflagRaw = header[156];
      const typeflag = typeflagRaw === 0 || typeflagRaw === 32 ? '0' : String.fromCharCode(typeflagRaw);
      const prefix = parseAsciiString(header, 345, 155);

      const paddedSize = Math.ceil(size / 512) * 512;

      // 1. PAX Global Extended Header (contains head commit SHA in comment=...)
      if (typeflag === 'g') {
        const payloadBytes = await readEntryBytes(size, paddedSize);
        const paxText = textDecoder.decode(payloadBytes);
        const extracted = extractHeadOidFromPaxHeader(paxText);
        if (extracted) {
          headOid = extracted;
        }
        continue;
      }

      // 2. PAX Extended Header (overrides path for the next entry)
      if (typeflag === 'x') {
        const payloadBytes = await readEntryBytes(size, paddedSize);
        const paxText = textDecoder.decode(payloadBytes);
        const match = paxText.match(/(?:^|\n)\d+\s+path=(.+?)(?:\r?\n|$)/);
        if (match) {
          nextPaxPath = match[1].trim();
        }
        continue;
      }

      // Reconstruct entry path
      const rawEntryPath = nextPaxPath || (prefix ? `${prefix}/${name}` : name);
      nextPaxPath = null;

      // Strip top-level repository prefix directory created by GitHub (e.g. "owner-repo-<sha>/")
      const slashIndex = rawEntryPath.indexOf('/');
      if (slashIndex === -1) {
        // Root directory entry or top-level file
        await discardBytes(paddedSize);
        continue;
      }

      const rootPrefix = rawEntryPath.slice(0, slashIndex);
      const relPath = rawEntryPath.slice(slashIndex + 1);

      // Check if rootPrefix ends with 40-character hex SHA
      if (!headOid) {
        const rootMatch = rootPrefix.match(/-([0-9a-fA-F]{40})$/);
        if (rootMatch) {
          headOid = rootMatch[1].toLowerCase();
        }
      }

      if (!relPath || relPath.endsWith('/')) {
        // Directory entry
        await discardBytes(paddedSize);
        continue;
      }

      // Existence check for positive include prefixes before any ignore/size/binary filter.
      if (pendingIncludes.size > 0) {
        const normalizedEntryPath = relPath.replace(/^\.?\/+/, '');
        for (const includePrefix of pendingIncludes) {
          if (normalizedEntryPath.startsWith(includePrefix)) {
            pendingIncludes.delete(includePrefix);
          }
        }
      }

      // Early skip if dynamic ignore patterns already matched
      if (
        dynamicIgnorePatterns.length > 0 &&
        !isActiveIgnoreConfig(relPath) &&
        !isExplicitlyIncluded(relPath) &&
        matchesIgnorePattern(relPath, dynamicIgnorePatterns)
      ) {
        await discardBytes(paddedSize);
        continue;
      }

      // Filter check at header level
      const filterDecision = shouldSkipTarEntry(
        relPath,
        size,
        typeflag,
        includePaths,
        options?.onlyPaths,
        options?.includeFiles
      );

      if (filterDecision.skip) {
        if (filterDecision.reason === 'OVERSIZED') {
          fileTreeEntries.push(`${relPath} [SKIPPED: >512KB]`);
          skippedFiles.push({ path: relPath, reason: 'too_large', bytes: size });
        } else if (filterDecision.reason === 'GENERATED_BUNDLE') {
          console.log(`[RepoMix] Skipped file: path=${relPath}, filename=gemini-bridge.user.js`);
        }
        await discardBytes(paddedSize);
        continue;
      }

      const isIgnoreConfig = isActiveIgnoreConfig(relPath);
        if (!isIgnoreConfig && totalCollectedBytes + size > MAX_TOTAL_TAR_BYTES) {
          fileTreeEntries.push(`${relPath} [SKIPPED: total mix >24MB]`);
          skippedFiles.push({ path: relPath, reason: 'stream_cap', bytes: size });
          await discardBytes(paddedSize);
          continue;
        }

      // Read file content
      const fileBytes = await readEntryBytes(size, paddedSize);

      const content = textDecoder.decode(fileBytes).replace(/\r\n/g, '\n');

      // Skip binary files if null bytes are present
      if (content.includes('\0')) {
        continue;
      }

      // Dynamically load ignore rules from .repomixignore.cf or .repomixignore
      if (isActiveIgnoreConfig(relPath)) {
        const newPatterns = parseIgnoreLines(content);
        if (newPatterns.length > 0) {
          dynamicIgnorePatterns.push(...newPatterns);
          for (let i = files.length - 1; i >= 0; i--) {
            if (!isExplicitlyIncluded(files[i].path) && matchesIgnorePattern(files[i].path, dynamicIgnorePatterns)) {
              totalCollectedBytes = Math.max(0, totalCollectedBytes - (files[i].bytes ?? new TextEncoder().encode(files[i].content).length));
              files.splice(i, 1);
            }
          }
          for (let i = fileTreeEntries.length - 1; i >= 0; i--) {
            const entryPath = fileTreeEntries[i].replace(/\s+\[SKIPPED:.*\]$/, '');
            if (!isExplicitlyIncluded(entryPath) && matchesIgnorePattern(entryPath, dynamicIgnorePatterns)) {
              fileTreeEntries.splice(i, 1);
            }
          }
        }
      }

      if (
        dynamicIgnorePatterns.length > 0 &&
        !isExplicitlyIncluded(relPath) &&
        matchesIgnorePattern(relPath, dynamicIgnorePatterns)
      ) {
        continue;
      }

      totalCollectedBytes += size;
      fileTreeEntries.push(relPath);
      files.push({ path: relPath, content, bytes: size });
    }
  } catch (err: any) {
    throw new TarScanError(`Error processing tarball stream: ${err.message}`, headOid);
  } finally {
    try {
      reader.releaseLock();
    } catch {
      // Ignored
    }
  }

  return {
    headOid,
    fileTreeEntries,
    files,
    skippedFiles: skippedFiles.length > 0 ? skippedFiles : undefined,
    ...(pendingIncludes.size > 0 ? { missingIncludePaths: [...pendingIncludes] } : {}),
    ...(dynamicIgnorePatterns.length > 0 ? { ignorePatterns: dynamicIgnorePatterns } : {}),
  };
}

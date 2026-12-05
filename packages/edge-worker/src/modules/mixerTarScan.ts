import {
  parseAsciiString,
  parseOctal,
  parseIgnoreLines,
  matchesIgnorePattern,
  partitionIncludeExcludePaths,
} from '../utils/tarUtils';
import { hasRepoPathIgnoreCase, normalizeRepoPath } from '../../../../shared/repoPaths';
import { MAX_RELATED_TEST_FILES, MAX_RELATED_TEST_SCAN_CANDIDATES } from './mixRelated';
import {
  type TarScanOptions,
  type TarScanResult,
  TarScanError,
  MAX_TOTAL_TAR_BYTES,
  matchesSelectionFilters,
  shouldSkipTarEntry,
  extractHeadOidFromPaxHeader,
} from './mixerTarFilters';

export * from './mixerTarFilters';

/**
 * Streams and decompresses a GitHub gzip tarball, filtering entries at the 512-byte
 * header level so ignored or oversized files never allocate buffer/string memory.
 */
export async function scanTarGzipStream(
  stream: ReadableStream<Uint8Array>,
  includePaths?: string[],
  options?: TarScanOptions
): Promise<TarScanResult> {
  const isActiveIgnoreConfig = (path: string): boolean => {
    const canonical = normalizeRepoPath(path);
    return (
      (canonical === '.repomixignore' && options?.disableRepomixIgnore !== true) ||
      (canonical === '.repomixignore.cf' && options?.disableRepomixIgnoreCf !== true)
    );
  };
  const isExplicitlyIncluded = (path: string): boolean =>
    hasRepoPathIgnoreCase(options?.includeFiles, path);
  const decompressedStream = stream.pipeThrough(new DecompressionStream('gzip'));
  const reader = decompressedStream.getReader();

  const chunks: Uint8Array[] = [];
  let headIdx = 0, headOffset = 0, queuedBytes = 0, eof = false, consecutiveZeroBlocks = 0;

  let headOid: string | null = null;
  let nextPaxPath: string | null = null;

  const fileTreeEntries: string[] = [];
  const files: { path: string; content: string; bytes?: number }[] = [];
  const dynamicIgnorePatterns: string[] = [];
  const relatedTestCandidates: Array<{ path: string; score: number; bytes: number }> = [];
  const textDecoder = new TextDecoder();
  const skippedFiles: Array<{ path: string; reason: 'too_large' | 'stream_cap'; bytes?: number; chars?: number }> = [];
  let totalCollectedBytes = 0;
  const { positiveIncludes } = partitionIncludeExcludePaths(includePaths);
  const pendingIncludes = new Set(positiveIncludes);

  function findLowestRelatedCandidateIndex(): number {
    let lowestIdx = 0;
    for (let i = 1; i < relatedTestCandidates.length; i++) {
      const cur = relatedTestCandidates[i];
      const low = relatedTestCandidates[lowestIdx];
      if (cur.score < low.score || (cur.score === low.score && cur.path > low.path)) {
        lowestIdx = i;
      }
    }
    return lowestIdx;
  }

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
        options?.includeFiles,
        {
          disableRepomixIgnore: options?.disableRepomixIgnore,
          disableRepomixIgnoreCf: options?.disableRepomixIgnoreCf,
          matchRelatedTest: options?.matchRelatedTest,
        }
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
      const canonicalPath = normalizeRepoPath(relPath);
      const relatedTestScore =
        !isIgnoreConfig &&
        !isExplicitlyIncluded(relPath) &&
        options?.onlyPaths &&
        options.onlyPaths.size > 0 &&
        !options.onlyPaths.has(canonicalPath) &&
        options.matchRelatedTest
          ? options.matchRelatedTest(canonicalPath)
          : 0;

      let evictRelatedIdx = -1;
      let evictRelatedBytes = 0;
      if (relatedTestScore > 0 && relatedTestCandidates.length >= MAX_RELATED_TEST_SCAN_CANDIDATES) {
        const lowestIdx = findLowestRelatedCandidateIndex();
        if (relatedTestScore <= relatedTestCandidates[lowestIdx].score) {
          await discardBytes(paddedSize);
          continue;
        }
        evictRelatedIdx = lowestIdx;
        evictRelatedBytes = relatedTestCandidates[lowestIdx].bytes;
      }

      if (!isIgnoreConfig && totalCollectedBytes - evictRelatedBytes + size > MAX_TOTAL_TAR_BYTES) {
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
      if (isIgnoreConfig) {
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
          for (let i = relatedTestCandidates.length - 1; i >= 0; i--) {
            if (matchesIgnorePattern(relatedTestCandidates[i].path, dynamicIgnorePatterns)) {
              relatedTestCandidates.splice(i, 1);
            }
          }
        }
        if (!matchesSelectionFilters(relPath, includePaths, options?.onlyPaths, options?.includeFiles)) {
          continue;
        }
      }

      if (
        dynamicIgnorePatterns.length > 0 &&
        !isExplicitlyIncluded(relPath) &&
        matchesIgnorePattern(relPath, dynamicIgnorePatterns)
      ) {
        continue;
      }

      if (relatedTestScore > 0) {
        if (evictRelatedIdx !== -1 && evictRelatedIdx < relatedTestCandidates.length) {
          const evicted = relatedTestCandidates[evictRelatedIdx];
          relatedTestCandidates[evictRelatedIdx] = { path: relPath, score: relatedTestScore, bytes: size };
          const evictedCanon = normalizeRepoPath(evicted.path);
          for (let i = files.length - 1; i >= 0; i--) {
            if (normalizeRepoPath(files[i].path) === evictedCanon) {
              totalCollectedBytes = Math.max(0, totalCollectedBytes - (files[i].bytes ?? evicted.bytes));
              files.splice(i, 1);
              break;
            }
          }
          for (let i = fileTreeEntries.length - 1; i >= 0; i--) {
            if (normalizeRepoPath(fileTreeEntries[i]) === evictedCanon) {
              fileTreeEntries.splice(i, 1);
              break;
            }
          }
        } else {
          relatedTestCandidates.push({ path: relPath, score: relatedTestScore, bytes: size });
        }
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

  let matchedRelatedTestPaths: string[] | undefined;
  if (relatedTestCandidates.length > 0) {
    const survivingFilePaths = new Set(files.map((f) => normalizeRepoPath(f.path)));
    const survivingCandidates = relatedTestCandidates
      .filter((c) => survivingFilePaths.has(normalizeRepoPath(c.path)))
      .sort((a, b) => b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

    const kept = survivingCandidates.slice(0, MAX_RELATED_TEST_FILES);
    const prunedSet = new Set(
      survivingCandidates.slice(MAX_RELATED_TEST_FILES).map((c) => normalizeRepoPath(c.path))
    );

    if (prunedSet.size > 0) {
      for (let i = files.length - 1; i >= 0; i--) {
        if (prunedSet.has(normalizeRepoPath(files[i].path))) {
          files.splice(i, 1);
        }
      }
      for (let i = fileTreeEntries.length - 1; i >= 0; i--) {
        const entryPath = fileTreeEntries[i].replace(/\s+\[SKIPPED:.*\]$/, '');
        if (prunedSet.has(normalizeRepoPath(entryPath))) {
          fileTreeEntries.splice(i, 1);
        }
      }
    }

    if (kept.length > 0) {
      matchedRelatedTestPaths = kept.map((c) => normalizeRepoPath(c.path));
    }
  }

  return {
    headOid,
    fileTreeEntries,
    files,
    skippedFiles: skippedFiles.length > 0 ? skippedFiles : undefined,
    ...(pendingIncludes.size > 0 ? { missingIncludePaths: [...pendingIncludes] } : {}),
    ...(dynamicIgnorePatterns.length > 0 ? { ignorePatterns: dynamicIgnorePatterns } : {}),
    ...(matchedRelatedTestPaths ? { matchedRelatedTestPaths } : {}),
  };
}

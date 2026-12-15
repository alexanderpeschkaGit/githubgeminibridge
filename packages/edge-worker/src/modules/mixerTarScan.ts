import { parseIgnoreLines, matchesIgnorePattern, partitionIncludeExcludePaths } from '../utils/tarUtils';
import {
  compileBridgePathPatterns,
  matchesCompiledBridgePathPatterns,
  parseBridgeRepoConfig,
  type CompiledBridgePathPattern,
} from '../utils/repoConfig';
import { hasRepoPathIgnoreCase, normalizeRepoPath } from '../../../../shared/repoPaths';
import { MAX_RELATED_TEST_SCAN_CANDIDATES } from './mixRelated';
import {
  type TarScanOptions,
  type TarScanResult,
  TarScanError,
  MAX_TOTAL_TAR_BYTES,
  isFilesOnlyScopeActive,
  isLikelyMinifiedGeneratedBlob,
  matchesSelectionFilters,
  shouldSkipTarEntry,
  extractHeadOidFromPaxHeader,
} from './mixerTarFilters';
import {
  createTarStreamReader,
  isZeroTarBlock,
  parseTarHeader,
  findLowestRelatedCandidateIndex,
  pruneRelatedTestCandidates,
  type RelatedTestCandidate,
} from './mixerTarStreamReader';

export * from './mixerTarFilters';

/**
 * Streams and decompresses a GitHub gzip tarball, filtering entries at the 512-byte
 * header level so ignored or oversized files never allocate buffer/string memory.
 */
export async function scanTarGzipStream(
  stream: ReadableStream<Uint8Array>,
  includePaths?: string[],
  options?: TarScanOptions,
): Promise<TarScanResult> {
  const isActiveIgnoreConfig = (path: string): boolean => {
    const canonical = normalizeRepoPath(path);
    return (
      (canonical === '.repomixignore' && options?.disableRepomixIgnore !== true) ||
      (canonical === '.repomixignore.cf' && options?.disableRepomixIgnoreCf !== true)
    );
  };
  const isBridgeConfigPath = (path: string): boolean => normalizeRepoPath(path) === '.bridge.json';
  const isExplicitlyIncluded = (path: string): boolean => hasRepoPathIgnoreCase(options?.includeFiles, path);
  const decompressedStream = stream.pipeThrough(new DecompressionStream('gzip'));
  const reader = decompressedStream.getReader();
  const tarReader = createTarStreamReader(reader);

  let consecutiveZeroBlocks = 0;
  let headOid: string | null = null;
  let nextPaxPath: string | null = null;

  const fileTreeEntries: string[] = [];
  const files: { path: string; content: string; bytes?: number }[] = [];
  const dynamicIgnorePatterns: string[] = [];
  const bridgeIgnoreGlobs: string[] = [];
  const compiledBridgeIgnoreGlobs: CompiledBridgePathPattern[] = [];
  const relatedTestCandidates: RelatedTestCandidate[] = [];
  const matchesDynamicIgnores = (path: string): boolean =>
    (dynamicIgnorePatterns.length > 0 && matchesIgnorePattern(path, dynamicIgnorePatterns)) ||
    (compiledBridgeIgnoreGlobs.length > 0 && matchesCompiledBridgePathPatterns(path, compiledBridgeIgnoreGlobs));
  const pruneCollectedByDynamicIgnores = (): void => {
    for (let i = files.length - 1; i >= 0; i--) {
      if (!isExplicitlyIncluded(files[i].path) && matchesDynamicIgnores(files[i].path)) {
        totalCollectedBytes = Math.max(
          0,
          totalCollectedBytes - (files[i].bytes ?? new TextEncoder().encode(files[i].content).length),
        );
        files.splice(i, 1);
      }
    }
    for (let i = fileTreeEntries.length - 1; i >= 0; i--) {
      const entryPath = fileTreeEntries[i].replace(/\s+\[SKIPPED:.*\]$/, '');
      if (!isExplicitlyIncluded(entryPath) && matchesDynamicIgnores(entryPath)) {
        fileTreeEntries.splice(i, 1);
      }
    }
    for (let i = relatedTestCandidates.length - 1; i >= 0; i--) {
      if (matchesDynamicIgnores(relatedTestCandidates[i].path)) {
        relatedTestCandidates.splice(i, 1);
      }
    }
  };
  const textDecoder = new TextDecoder();
  const skippedFiles: Array<{
    path: string;
    reason: 'too_large' | 'stream_cap' | 'minified_or_generated';
    bytes?: number;
    chars?: number;
  }> = [];
  let totalCollectedBytes = 0;
  const { positiveIncludes } = partitionIncludeExcludePaths(includePaths);
  const filesOnlyActive = isFilesOnlyScopeActive(includePaths, options?.includeFiles, {
    onlyIncludePaths: options?.onlyIncludePaths,
    onlyIncludeFiles: options?.onlyIncludeFiles,
  });
  const pendingIncludes = new Set(filesOnlyActive ? [] : positiveIncludes);

  try {
    while (!tarReader.eof) {
      const hasHeader = await tarReader.fillTo(512);
      if (!hasHeader && tarReader.queuedBytes < 512) {
        break;
      }

      const header = tarReader.takeBytes(512);

      if (isZeroTarBlock(header)) {
        consecutiveZeroBlocks++;
        if (consecutiveZeroBlocks >= 2) {
          break;
        }
        continue;
      }
      consecutiveZeroBlocks = 0;

      const { name, size, typeflag, prefix, paddedSize } = parseTarHeader(header);

      // 1. PAX Global Extended Header (contains head commit SHA in comment=...)
      if (typeflag === 'g') {
        const payloadBytes = await tarReader.readEntryBytes(size, paddedSize);
        const paxText = textDecoder.decode(payloadBytes);
        const extracted = extractHeadOidFromPaxHeader(paxText);
        if (extracted) {
          headOid = extracted;
        }
        continue;
      }

      // 2. PAX Extended Header (overrides path for the next entry)
      if (typeflag === 'x') {
        const payloadBytes = await tarReader.readEntryBytes(size, paddedSize);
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
        await tarReader.discardBytes(paddedSize);
        continue;
      }

      const rootPrefix = rawEntryPath.slice(0, slashIndex);
      const relPath = rawEntryPath.slice(slashIndex + 1);

      if (!headOid) {
        const rootMatch = rootPrefix.match(/-([0-9a-fA-F]{40})$/);
        if (rootMatch) {
          headOid = rootMatch[1].toLowerCase();
        }
      }

      if (!relPath || relPath.endsWith('/')) {
        await tarReader.discardBytes(paddedSize);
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

      const isIgnoreConfig = isActiveIgnoreConfig(relPath);
      const isBridgeConfig = isBridgeConfigPath(relPath);
      const isConfigFile = isIgnoreConfig || isBridgeConfig;

      // Early skip if dynamic ignore patterns or .bridge.json ignoreGlobs already matched
      if (
        (dynamicIgnorePatterns.length > 0 || compiledBridgeIgnoreGlobs.length > 0) &&
        !isConfigFile &&
        !isExplicitlyIncluded(relPath) &&
        matchesDynamicIgnores(relPath)
      ) {
        await tarReader.discardBytes(paddedSize);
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
          onlyIncludePaths: options?.onlyIncludePaths,
          onlyIncludeFiles: options?.onlyIncludeFiles,
          matchRelatedTest: options?.matchRelatedTest,
          relatedFiles: options?.relatedFiles,
          matchFilesRelatedTest: options?.matchFilesRelatedTest,
        },
      );

      if (filterDecision.skip) {
        if (filterDecision.reason === 'OVERSIZED') {
          fileTreeEntries.push(`${relPath} [SKIPPED: >512KB]`);
          skippedFiles.push({
            path: relPath,
            reason: 'too_large',
            bytes: size,
          });
        } else if (filterDecision.reason === 'GENERATED_BUNDLE') {
          console.log(`[RepoMix] Skipped file: path=${relPath}, filename=gemini-bridge.user.js`);
        }
        await tarReader.discardBytes(paddedSize);
        continue;
      }

      const relatedTestScore =
        !isConfigFile && !isExplicitlyIncluded(relPath) ? (filterDecision.relatedTestScore ?? 0) : 0;

      let evictRelatedIdx = -1;
      let evictRelatedBytes = 0;
      if (relatedTestScore > 0 && relatedTestCandidates.length >= MAX_RELATED_TEST_SCAN_CANDIDATES) {
        const lowestIdx = findLowestRelatedCandidateIndex(relatedTestCandidates);
        if (relatedTestScore <= relatedTestCandidates[lowestIdx].score) {
          await tarReader.discardBytes(paddedSize);
          continue;
        }
        evictRelatedIdx = lowestIdx;
        evictRelatedBytes = relatedTestCandidates[lowestIdx].bytes;
      }

      if (!isConfigFile && totalCollectedBytes - evictRelatedBytes + size > MAX_TOTAL_TAR_BYTES) {
        fileTreeEntries.push(`${relPath} [SKIPPED: total mix >24MB]`);
        skippedFiles.push({ path: relPath, reason: 'stream_cap', bytes: size });
        await tarReader.discardBytes(paddedSize);
        continue;
      }

      // Read file content
      const fileBytes = await tarReader.readEntryBytes(size, paddedSize);
      const content = textDecoder.decode(fileBytes).replace(/\r\n/g, '\n');

      // Skip binary files if null bytes are present
      if (content.includes('\0')) {
        continue;
      }

      // Skip un-suffixed minified/generated JS/CSS/JSON blobs unless explicitly force-included
      if (!isConfigFile && !isExplicitlyIncluded(relPath) && isLikelyMinifiedGeneratedBlob(relPath, content)) {
        fileTreeEntries.push(`${relPath} [SKIPPED: minified/generated]`);
        skippedFiles.push({
          path: relPath,
          reason: 'minified_or_generated',
          bytes: size,
          chars: content.length,
        });
        continue;
      }

      // Dynamically load ignore rules from .repomixignore.cf / .repomixignore or .bridge.json
      if (isIgnoreConfig) {
        const newPatterns = parseIgnoreLines(content);
        if (newPatterns.length > 0) {
          dynamicIgnorePatterns.push(...newPatterns);
          pruneCollectedByDynamicIgnores();
        }
      } else if (isBridgeConfig) {
        const parsedBridge = parseBridgeRepoConfig(content);
        if (parsedBridge.ok && parsedBridge.config.ignoreGlobs && parsedBridge.config.ignoreGlobs.length > 0) {
          bridgeIgnoreGlobs.push(...parsedBridge.config.ignoreGlobs);
          compiledBridgeIgnoreGlobs.push(...compileBridgePathPatterns(parsedBridge.config.ignoreGlobs));
          pruneCollectedByDynamicIgnores();
        }
      }

      if (
        isConfigFile &&
        !matchesSelectionFilters(relPath, includePaths, options?.onlyPaths, options?.includeFiles, {
          onlyIncludePaths: options?.onlyIncludePaths,
          onlyIncludeFiles: options?.onlyIncludeFiles,
        })
      ) {
        continue;
      }

      if (
        isConfigFile &&
        (dynamicIgnorePatterns.length > 0 || compiledBridgeIgnoreGlobs.length > 0) &&
        !isExplicitlyIncluded(relPath) &&
        matchesDynamicIgnores(relPath)
      ) {
        continue;
      }

      if (relatedTestScore > 0) {
        if (evictRelatedIdx !== -1 && evictRelatedIdx < relatedTestCandidates.length) {
          const evicted = relatedTestCandidates[evictRelatedIdx];
          relatedTestCandidates[evictRelatedIdx] = {
            path: relPath,
            score: relatedTestScore,
            bytes: size,
          };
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
          relatedTestCandidates.push({
            path: relPath,
            score: relatedTestScore,
            bytes: size,
          });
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

  const matchedRelatedTestPaths = pruneRelatedTestCandidates(relatedTestCandidates, files, fileTreeEntries);

  return {
    headOid,
    fileTreeEntries,
    files,
    skippedFiles: skippedFiles.length > 0 ? skippedFiles : undefined,
    ...(pendingIncludes.size > 0 ? { missingIncludePaths: [...pendingIncludes] } : {}),
    ...(dynamicIgnorePatterns.length > 0 ? { ignorePatterns: dynamicIgnorePatterns } : {}),
    ...(bridgeIgnoreGlobs.length > 0 ? { bridgeIgnoreGlobs } : {}),
    ...(matchedRelatedTestPaths ? { matchedRelatedTestPaths } : {}),
  };
}

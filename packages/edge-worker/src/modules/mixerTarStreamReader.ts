import { parseAsciiString, parseOctal } from "../utils/tarUtils";
import { normalizeRepoPath } from "../../../../shared/repoPaths";
import { MAX_RELATED_TEST_FILES } from "./mixRelated";

export interface TarStreamReader {
  eof: boolean;
  queuedBytes: number;
  compactQueue(): void;
  fillTo(count: number): Promise<boolean>;
  takeBytes(count: number): Uint8Array;
  discardBytes(count: number): Promise<void>;
  readEntryBytes(size: number, paddedSize: number): Promise<Uint8Array>;
}

export function createTarStreamReader(
  reader: ReadableStreamDefaultReader<Uint8Array>,
): TarStreamReader {
  const chunks: Uint8Array[] = [];
  let headIdx = 0;
  let headOffset = 0;
  let queuedBytes = 0;
  let eof = false;

  function compactQueue(): void {
    if (headIdx > 0 && headIdx >= chunks.length) {
      chunks.length = 0;
      headIdx = 0;
    } else if (headIdx >= 32) {
      chunks.splice(0, headIdx);
      headIdx = 0;
    }
  }

  async function fillTo(count: number): Promise<boolean> {
    while (queuedBytes < count) {
      if (eof) return false;
      const { value, done } = await reader.read();
      if (done || !value) {
        eof = true;
        return false;
      }
      if (value.length > 0) {
        chunks.push(value);
        queuedBytes += value.length;
      }
    }
    return true;
  }

  function takeBytes(count: number): Uint8Array {
    const actual = Math.min(count, queuedBytes);
    if (actual <= 0) return new Uint8Array(0);
    const first = chunks[headIdx];
    if (first.length - headOffset >= actual) {
      const slice = first.subarray(headOffset, headOffset + actual);
      headOffset += actual;
      queuedBytes -= actual;
      if (headOffset >= first.length) {
        headIdx++;
        headOffset = 0;
        compactQueue();
      }
      return slice;
    }
    const out = new Uint8Array(actual);
    let written = 0;
    while (written < actual) {
      const chunk = chunks[headIdx];
      const toCopy = Math.min(chunk.length - headOffset, actual - written);
      out.set(chunk.subarray(headOffset, headOffset + toCopy), written);
      written += toCopy;
      headOffset += toCopy;
      queuedBytes -= toCopy;
      if (headOffset >= chunk.length) {
        headIdx++;
        headOffset = 0;
      }
    }
    compactQueue();
    return out;
  }

  async function discardBytes(count: number): Promise<void> {
    let remaining = count;
    while (remaining > 0 && queuedBytes > 0) {
      const avail = chunks[headIdx].length - headOffset;
      if (avail <= remaining) {
        remaining -= avail;
        queuedBytes -= avail;
        headIdx++;
        headOffset = 0;
      } else {
        headOffset += remaining;
        queuedBytes -= remaining;
        remaining = 0;
      }
    }
    compactQueue();
    while (remaining > 0 && !eof) {
      const { value, done } = await reader.read();
      if (done || !value) {
        eof = true;
        return;
      }
      if (value.length <= remaining) {
        remaining -= value.length;
      } else {
        chunks.push(value);
        headOffset = remaining;
        queuedBytes = value.length - remaining;
        remaining = 0;
      }
    }
  }

  async function readEntryBytes(
    size: number,
    paddedSize: number,
  ): Promise<Uint8Array> {
    await fillTo(size);
    const data = takeBytes(size);
    if (paddedSize > size) await discardBytes(paddedSize - size);
    return data;
  }

  return {
    get eof() {
      return eof;
    },
    get queuedBytes() {
      return queuedBytes;
    },
    compactQueue,
    fillTo,
    takeBytes,
    discardBytes,
    readEntryBytes,
  };
}

export function isZeroTarBlock(header: Uint8Array): boolean {
  for (let i = 0; i < 512; i++) {
    if (header[i] !== 0) {
      return false;
    }
  }
  return true;
}

export interface ParsedTarHeader {
  name: string;
  size: number;
  typeflag: string;
  prefix: string;
  paddedSize: number;
}

export function parseTarHeader(header: Uint8Array): ParsedTarHeader {
  const name = parseAsciiString(header, 0, 100);
  const size = parseOctal(header, 124, 12);
  const typeflagRaw = header[156];
  const typeflag =
    typeflagRaw === 0 || typeflagRaw === 32
      ? "0"
      : String.fromCharCode(typeflagRaw);
  const prefix = parseAsciiString(header, 345, 155);
  const paddedSize = Math.ceil(size / 512) * 512;
  return { name, size, typeflag, prefix, paddedSize };
}

export interface RelatedTestCandidate {
  path: string;
  score: number;
  bytes: number;
}

export function findLowestRelatedCandidateIndex(
  candidates: readonly RelatedTestCandidate[],
): number {
  let lowestIdx = 0;
  for (let i = 1; i < candidates.length; i++) {
    const cur = candidates[i];
    const low = candidates[lowestIdx];
    if (
      cur.score < low.score ||
      (cur.score === low.score && cur.path > low.path)
    ) {
      lowestIdx = i;
    }
  }
  return lowestIdx;
}

export function pruneRelatedTestCandidates(
  relatedTestCandidates: readonly RelatedTestCandidate[],
  files: Array<{ path: string; content: string; bytes?: number }>,
  fileTreeEntries: string[],
): string[] | undefined {
  if (relatedTestCandidates.length === 0) return undefined;
  const survivingFilePaths = new Set(
    files.map((f) => normalizeRepoPath(f.path)),
  );
  const survivingCandidates = [...relatedTestCandidates]
    .filter((c) => survivingFilePaths.has(normalizeRepoPath(c.path)))
    .sort(
      (a, b) =>
        b.score - a.score || (a.path < b.path ? -1 : a.path > b.path ? 1 : 0),
    );

  const kept = survivingCandidates.slice(0, MAX_RELATED_TEST_FILES);
  const prunedSet = new Set(
    survivingCandidates
      .slice(MAX_RELATED_TEST_FILES)
      .map((c) => normalizeRepoPath(c.path)),
  );

  if (prunedSet.size > 0) {
    for (let i = files.length - 1; i >= 0; i--) {
      if (prunedSet.has(normalizeRepoPath(files[i].path))) {
        files.splice(i, 1);
      }
    }
    for (let i = fileTreeEntries.length - 1; i >= 0; i--) {
      const entryPath = fileTreeEntries[i].replace(/\s+\[SKIPPED:.*\]$/, "");
      if (prunedSet.has(normalizeRepoPath(entryPath))) {
        fileTreeEntries.splice(i, 1);
      }
    }
  }

  if (kept.length > 0) {
    return kept.map((c) => normalizeRepoPath(c.path));
  }
  return undefined;
}

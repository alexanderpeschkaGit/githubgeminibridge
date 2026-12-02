import { getPlatformMixLimits, PLATFORM_MIX_LIMITS, type ClientPlatform } from '../types';
import type { MixOmittedFile, MixPart, MixTruncation } from '../types';
import {
  buildMixTruncation, buildOmittedManifest, buildTruncationNotice,
  capFileTree, rankFilesForOmission, selectFilesWithinPartLimit,
} from './mixSelection';
import {
  buildPartXml, canFileFitContinuationPart, CONTINUATION_MIX_INSTRUCTIONS,
  fitPartXml, formatFileXml, packFilesIntoBuckets,
} from './mixSerializer';
import { buildContinuationParts } from './mixContinuation';
import { appendMixInstructions } from './mixDiff';

export { CONTINUATION_MIX_INSTRUCTIONS };

export const DEFAULT_MAX_CHUNK_CHARS = PLATFORM_MIX_LIMITS.gemini.defaultChars; // 85000 (15% buffer below Gemini's 100k cutoff)
export const HARD_GEMINI_CHAR_LIMIT = PLATFORM_MIX_LIMITS.gemini.hardLimit;     // Hard 100k character cutoff in Gemini Web UI
export const MAX_GEMINI_PARTS = PLATFORM_MIX_LIMITS.gemini.maxParts;            // Legacy Gemini guardrail (MAX_GEMINI_PARTS = 10)
export const DEFAULT_MAX_CHUNK_BYTES = 512 * 1024; // Legacy byte ceiling
export const DEFAULT_MAX_CHUNK_TOKENS = 125_000;   // Legacy token ceiling
export const MAX_RECENT_COMMITS_CHARS = 8_000;     // Metadata cap before partitioning (Part 1 only)
export const ONLY_LAST_COMMITS_METADATA_CHARS = 24_000;
export const RECENT_COMMITS_TRUNCATION_MARKER = '... [recent_commits truncated to preserve character budget]';

/**
 * Deterministically caps recent-commit metadata so it can never inflate a part.
 * Keeps complete leading lines and appends a visible truncation marker.
 */
export function capRecentCommitsText(text?: string, maxChars: number = MAX_RECENT_COMMITS_CHARS): string {
  if (!text || text.trim().length === 0) return '';
  const limit = Math.max(0, Math.floor(maxChars));
  if (text.length <= limit) return text;
  const sliceBudget = limit - RECENT_COMMITS_TRUNCATION_MARKER.length - 1;
  if (sliceBudget <= 0) return RECENT_COMMITS_TRUNCATION_MARKER.slice(0, limit);
  const head = text.slice(0, sliceBudget);
  const lastNewline = head.lastIndexOf('\n');
  const kept = lastNewline > 0 ? head.slice(0, lastNewline) : head;
  return `${kept}\n${RECENT_COMMITS_TRUNCATION_MARKER}`;
}

/**
 * Universal instructions embedded directly into the RepoMix snapshot.
 * Grounding the AI on codebase structure, distinguishing read-only vs modification tasks,
 * and enforcing bridge-compatible patch formatting without placeholders.
 */
export const DEFAULT_MIX_INSTRUCTIONS = [
  '<instructions>',
  '# REPOSITORY CONTEXT AND PROTOCOL',
  '1. CONTEXT: The files below represent the authoritative codebase snapshot at commit headOid.',
  '2. MULTI-PART: If split across parts, all parts form the complete repository (Part 1 contains the master file_tree).',
  '3. READ-ONLY TASKS: If the user asks questions, explains logic, or reviews code: Answer naturally in the requested language. Do NOT emit patches.',
  '4. MODIFICATION TASKS: If and only if the user explicitly requests code changes, bugfixes, or new files:',
  '   - Never rewrite whole existing files.',
  '   - Never use placeholders (e.g. "// ... existing code ...", "/* rest unchanged */").',
  '   - Search snippets must match existing code verbatim (including whitespace/indentation).',
  '   - Prefer the V2 GeminiPatchPayload JSON format below. It is a payload only; worker request fields are supplied separately.',
  '     ```json',
  '     {',
  '       "commitMessage": "feat: describe the change",',
  '       "patches": [',
  '         { "path": "src/example.ts", "action": "modify", "blocks": [{ "search": "export const oldValue = 1;", "replace": "export const newValue = 2;" }] },',
  '         { "path": "src/new-file.ts", "action": "create", "fullContent": "export const helper = () => true;\\n" },',
  '         { "path": "src/obsolete.ts", "action": "delete" }',
  '       ]',
  '     }',
  '     ```',
  '   - For V2 modify operations, use blocks with exact search and replace strings; create operations use fullContent; delete operations need no content fields.',
  '   - Keep the classic V1 Search/Replace block format as a separate fallback, not as a V2 JSON variant.',
  '     V1 BLOCK LAYOUT: the "// filepath: relative/path.ext" line must be the FIRST line INSIDE the code block, above the SEARCH marker.',
  '     V1 PATH PLACEMENT: never put the filename outside the code block. No markdown heading, no numbered list item such as "3. src/file.ts", and no path backticks above the block.',
  '     V1 GRANULARITY: exactly one code block per file. A multi-file change needs one block per file, each carrying its own filepath header.',
  '     V1 MARKERS: use the established SEARCH, separator, and REPLACE markers, each one alone on its own line.',
  '   - TRUNCATION GUARD: If a file targeted for modification is listed in the <truncation_notice> at the bottom of the file tree, you MUST actively read the file from disk or request its full contents before attempting to patch it.',
  '</instructions>',
].join('\n');

export interface ChunkMixInput {
  owner: string;
  repo: string;
  branch: string;
  headOid: string;
  fileTreeEntries: string[];
  files: Array<{ path: string; content: string }>;
  priorityPaths?: ReadonlySet<string>;
  recentCommitsText?: string;
  recentCommitsMaxChars?: number;
  diffText?: string;
  extraInstructions?: string[];
  clientPlatform?: ClientPlatform;
  maxChunkChars?: number;
  maxChunkBytes?: number;
  maxChunkTokens?: number;
  splitOutput?: boolean;
  enableContinuation?: boolean;
}

export interface ChunkMixResult {
  xmlContent: string;
  parts?: MixPart[];
  continuationParts?: MixPart[];
  isChunked: boolean;
  diffDropped?: boolean;
  truncation?: MixTruncation;
  stats: {
    fileCount: number;
    totalFileCount?: number;
    estimatedTokens: number;
    charCount: number;
  };
}

/**
 * Builds structured XML representation(s) of a repository.
 * Atomically partitions files across multiple sequentially numbered MixParts
 * without splitting individual files, keeping each chunk strictly within platform character budgets (Gemini: <= 100k; AI Studio: <= 1M).
 */
export function buildChunkedMixXml(input: ChunkMixInput): ChunkMixResult {
  const limits = getPlatformMixLimits(input.clientPlatform);
  const part1Instructions = appendMixInstructions(DEFAULT_MIX_INSTRUCTIONS, input.extraInstructions);
  let part1DiffText = input.diffText || undefined;
  let prePackDiffDropped = false;
  const {
    owner, repo, branch, headOid, fileTreeEntries, files,
    maxChunkChars = limits.defaultChars,
    maxChunkBytes = limits.hardLimit,
    maxChunkTokens = Math.ceil(limits.hardLimit / 4),
    splitOutput,
  } = input;

  const canEscalateBudget =
    (input.maxChunkChars === undefined || input.maxChunkChars === limits.defaultChars) &&
    input.maxChunkBytes === undefined &&
    input.maxChunkTokens === undefined;

  const effectiveMaxChars = Math.min(maxChunkChars, maxChunkBytes, maxChunkTokens * 4, limits.hardLimit);
  // Absolute ceiling: a user budget may tighten but never raise the platform hard limit.
  const maxPackBudget = canEscalateBudget ? limits.hardLimit : effectiveMaxChars;

  // 1. Serialize every file. Files that cannot fit one part on their own are
  // omitted explicitly and reported; they never block an otherwise usable mix.
  const treeEntries = [...fileTreeEntries];
  const validFiles: Array<{ path: string; content: string; fileXml: string }> = [];
  const omitted: MixOmittedFile[] = [];

  for (const f of files) {
    const fileXml = formatFileXml(f);
    const fits = canFileFitContinuationPart({
      owner, repo, branch, headOid, maxParts: limits.maxParts,
      file: { path: f.path, content: f.content, fileXml }, maxPartChars: maxPackBudget,
    });
    if (!fits) {
      omitted.push({ path: f.path, reason: 'file_over_hard_limit', chars: f.content.length });
      continue;
    }
    validFiles.push({ path: f.path, content: f.content, fileXml });
  }

  if (validFiles.length === 0 && files.length > 0) {
    const sample = omitted.slice(0, 5).map((entry) => entry.path).join(', ');
    const suffix = omitted.length > 5 ? ` and ${omitted.length - 5} more` : '';
    throw new Error(
      `RepoMix cannot include any file: all ${files.length} file(s) exceed the ${maxPackBudget}-character limit (${sample}${suffix}).`
    );
  }

  // 2. Full Tree with budget cap (<= limits.maxTreeChars)
  const maxTreeChars = Math.min(Math.floor(effectiveMaxChars * 0.45), limits.maxTreeChars);
  let fullTreeXml = capFileTree(treeEntries, maxTreeChars);

  // 2b. Cap metadata before partitioning: instructions + tree + metadata must stay inside Part 1.
  const measurePart1Overhead = (diff?: string, tree = fullTreeXml): number =>
    buildPartXml({
      owner, repo, branch, headOid, partNum: 1, totalParts: limits.maxParts,
      instructionsText: part1Instructions, diffText: diff, treeText: tree, fileXmlList: [],
    }).length;
  const rawFilesChars = validFiles.reduce((sum, f) => sum + f.fileXml.length + 1, 0);
  let part1OverheadChars = measurePart1Overhead(part1DiffText);
  if (
    part1DiffText &&
    (splitOutput === true || omitted.length > 0 || (splitOutput !== false && validFiles.length > 1 && part1OverheadChars + rawFilesChars > effectiveMaxChars)) &&
    part1OverheadChars > Math.floor(maxPackBudget * 0.65)
  ) {
    part1DiffText = undefined;
    prePackDiffDropped = true;
    part1OverheadChars = measurePart1Overhead(undefined);
  }
  const metadataBudget = Math.max(0, Math.min(input.recentCommitsMaxChars ?? MAX_RECENT_COMMITS_CHARS, maxPackBudget - part1OverheadChars));
  const cappedRecentCommitsText = capRecentCommitsText(input.recentCommitsText, metadataBudget);

  // 2c. Builds a part and measures the final serialized size against the absolute ceiling.
  function fitPart(params: {
    partNum?: number; totalParts?: number; instructionsText: string; truncationNoticeText?: string;
    metadata: string; diffText?: string; treeText: string; omittedManifestText?: string;
    fileEntries: Array<{ path: string; content: string; fileXml: string }>;
  }): { xml: string; entries: Array<{ path: string; content: string; fileXml: string }>; metadata: string; diffDropped: boolean } {
    return fitPartXml({
      owner, repo, branch, headOid,
      partNum: params.partNum, totalParts: params.totalParts,
      instructionsText: params.instructionsText, truncationNoticeText: params.truncationNoticeText,
      metadata: params.metadata, diffText: params.diffText, treeText: params.treeText,
      omittedManifestText: params.omittedManifestText, fileEntries: params.fileEntries,
      hardLimit: Math.min(maxPackBudget, limits.hardLimit), capMetadataFn: capRecentCommitsText,
    });
  }

  // 3. Single-part fast path
  if (splitOutput !== true && omitted.length === 0 && part1OverheadChars + rawFilesChars <= limits.hardLimit) {
    const singleRawXml = buildPartXml({
      owner, repo, branch, headOid, instructionsText: part1Instructions,
      recentCommitsText: cappedRecentCommitsText || undefined, diffText: part1DiffText,
      treeText: fullTreeXml, fileXmlList: validFiles.map((f) => f.fileXml),
    });

    const single = fitPart({
      instructionsText: part1Instructions, metadata: cappedRecentCommitsText,
      diffText: part1DiffText, treeText: fullTreeXml, fileEntries: validFiles,
    });

    const shouldSplit =
      (limits.platform === 'gemini' ? single.xml.length > HARD_GEMINI_CHAR_LIMIT : single.xml.length > limits.hardLimit) ||
      single.xml.length > maxPackBudget ||
      (splitOutput !== false && validFiles.length > 1 && singleRawXml.length > effectiveMaxChars);

    if (!shouldSplit) {
      return {
        xmlContent: single.xml,
        isChunked: false,
        ...(single.diffDropped ? { diffDropped: true } : {}),
        stats: {
          fileCount: single.entries.length,
          totalFileCount: files.length,
          estimatedTokens: Math.ceil(single.xml.length / 4),
          charCount: single.xml.length,
        },
      };
    }
  }

  // 4. Partition by complete serialized size, including each part's tree and XML envelope.
  type FsEntry = { path: string; content: string; fileXml: string };
  let part1Extras: { notice: string; manifest: string } = { notice: '', manifest: '' };

  function partitionFiles(budgetChars: number, source: FsEntry[] = validFiles, part1ReserveChars = 0) {
    const partBudget = Math.min(budgetChars, maxPackBudget, limits.hardLimit);
    return packFilesIntoBuckets({
      owner, repo, branch, headOid, maxParts: limits.maxParts, partBudget,
      part1Instructions, part1Notice: part1Extras.notice || undefined,
      part1RecentCommits: cappedRecentCommitsText || undefined, part1Diff: part1DiffText,
      part1TreeText: fullTreeXml, part1Manifest: part1Extras.manifest || undefined,
      part1ReserveChars, files: source,
    });
  }

  const dropPart1DiffForPacking = () => {
    part1DiffText = undefined;
    prePackDiffDropped = true;
    part1OverheadChars = measurePart1Overhead(undefined);
  };

  let initialPack = partitionFiles(maxPackBudget, validFiles);
  if (part1DiffText && (!initialPack.allWithinBudget || part1OverheadChars > Math.floor(maxPackBudget * 0.65))) {
    dropPart1DiffForPacking();
    initialPack = partitionFiles(maxPackBudget, validFiles);
  }
  const requiredParts = initialPack.buckets.length;

  let keptFiles = validFiles;
  let continuationParts: MixPart[] = [];
  let continuationCoveredPaths: string[] = [];
  let continuationFilesCount = 0;
  let continuationPartsCount = 0;
  let manifestMaxChars = 0;
  let part1ReserveChars = 0;

  if (!initialPack.allWithinBudget || requiredParts > limits.maxParts || omitted.length > 0) {
    const runPartLimitSelection = () => {
      const part1WithMetaChars = part1OverheadChars + (cappedRecentCommitsText ? cappedRecentCommitsText.length + 1 : 0);
      manifestMaxChars = Math.max(0, Math.min(8_000, Math.floor((maxPackBudget - part1WithMetaChars - 1_500) * 0.5)));
      const expectsUnrecoverable =
        input.enableContinuation !== true || omitted.length > 0 || requiredParts > limits.maxParts + limits.maxContinuationParts;
      part1ReserveChars = expectsUnrecoverable ? manifestMaxChars + 1_200 : 1_200;
      return selectFilesWithinPartLimit(
        validFiles,
        (subset) => {
          const res = partitionFiles(maxPackBudget, subset, part1ReserveChars);
          return res.allWithinBudget ? res.buckets.length : limits.maxParts + 1;
        },
        limits.maxParts,
        input.priorityPaths
      );
    };

    let selection = runPartLimitSelection();
    if (part1DiffText && selection.kept.length < validFiles.length) {
      dropPart1DiffForPacking();
      selection = runPartLimitSelection();
    }
    keptFiles = selection.kept;
    omitted.push(...selection.omitted);
    if (keptFiles.length === 0) {
      throw new Error(`RepoMix cannot include any file within ${limits.maxParts} parts and the ${maxPackBudget}-character limit.`);
    }
    const keptPaths = new Set(keptFiles.map((file) => file.path));
    fullTreeXml = capFileTree(treeEntries.filter((entry) => keptPaths.has(entry)), maxTreeChars);
  }

  // Budget ladder: defaultChars first, then escalateChars, then hardLimit.
  const budgetLadder = canEscalateBudget
    ? [effectiveMaxChars, Math.min(limits.escalateChars, limits.hardLimit), limits.hardLimit]
        .filter((step, idx, arr) => step >= effectiveMaxChars && arr.indexOf(step) === idx)
    : [effectiveMaxChars];
  const triedBudgets: number[] = [];
  let chunkBuckets: FsEntry[][] = [];
  for (const budget of budgetLadder) {
    if (triedBudgets.includes(budget)) continue;
    const packed = partitionFiles(budget, keptFiles, part1ReserveChars);
    chunkBuckets = packed.buckets;
    triedBudgets.push(budget);
    if (packed.allWithinBudget && chunkBuckets.length <= limits.maxParts) break;
  }
  if (chunkBuckets.length > limits.maxParts) {
    throw new Error(`RepoMix truncation invariant failed: ${chunkBuckets.length} parts after selecting within ${limits.maxParts}.`);
  }

  if (omitted.length > 0) {
    const keptPaths = new Set(keptFiles.map((file) => file.path));
    if (input.enableContinuation === true) {
      const partLimitOmittedEntries = rankFilesForOmission(validFiles.filter((file) => !keptPaths.has(file.path)), input.priorityPaths);
      if (partLimitOmittedEntries.length > 0) {
        const contRes = buildContinuationParts({
          owner, repo, branch, headOid,
          basePartCount: chunkBuckets.length, omittedEntries: partLimitOmittedEntries,
          effectiveMaxChars, maxPackBudget, canEscalateBudget,
          hardLimit: limits.hardLimit,
          maxContinuationParts: limits.maxContinuationParts,
          escalateChars: limits.escalateChars,
        });
        continuationParts = contRes.continuationParts;
        continuationCoveredPaths = contRes.coveredPaths;
        continuationFilesCount = contRes.coveredFilesCount;
        continuationPartsCount = continuationParts.length;
      }
    }

    const coveredPaths =
      input.enableContinuation === true && continuationCoveredPaths.length > 0
        ? new Set(continuationCoveredPaths)
        : undefined;
    const unrecoverableOmitted = coveredPaths
      ? omitted.filter((entry) => !coveredPaths.has(entry.path))
      : omitted;
    const notice = buildTruncationNotice({
      includedFiles: keptFiles.length, totalFiles: files.length, omittedFiles: omitted,
      requiredParts, availableParts: limits.maxParts,
      firstContinuationPart: chunkBuckets.length + 1, platformLabel: limits.label,
      ...(input.enableContinuation === true ? { continuationPartsCount, continuationFilesCount } : {}),
    });
    let manifestBudget = manifestMaxChars;
    if (unrecoverableOmitted.length > 0 && part1ReserveChars < manifestMaxChars + 1_200) {
      const baseLen = fitPart({
        partNum: 1, totalParts: chunkBuckets.length, instructionsText: part1Instructions,
        truncationNoticeText: notice, metadata: cappedRecentCommitsText, diffText: part1DiffText,
        treeText: fullTreeXml, fileEntries: chunkBuckets[0] ?? [],
      }).xml.length;
      manifestBudget = Math.max(0, Math.min(manifestMaxChars, maxPackBudget - baseLen - 1));
    }
    part1Extras = {
      notice,
      manifest: manifestBudget >= 120 || part1ReserveChars >= manifestMaxChars + 1_200
        ? buildOmittedManifest(unrecoverableOmitted, manifestBudget)
        : '',
    };
  }

  const totalParts = chunkBuckets.length;
  const parts: MixPart[] = [];
  let totalChars = 0;
  let emittedFileCount = 0;
  let part1DiffDropped = false;

  for (let i = 0; i < totalParts; i++) {
    const bucket = chunkBuckets[i];
    const partNum = i + 1;
    const partTreeText = i === 0 ? fullTreeXml : '';
    const partInstructions = partNum === 1 ? part1Instructions : CONTINUATION_MIX_INSTRUCTIONS(partNum, totalParts);

    const fitted = fitPart({
      partNum, totalParts, instructionsText: partInstructions,
      truncationNoticeText: partNum === 1 ? part1Extras.notice || undefined : undefined,
      metadata: partNum === 1 ? cappedRecentCommitsText : '',
      diffText: partNum === 1 ? part1DiffText : undefined,
      treeText: partTreeText,
      omittedManifestText: partNum === 1 ? part1Extras.manifest || undefined : undefined,
      fileEntries: bucket,
    });
    if (partNum === 1) {
      part1DiffDropped = prePackDiffDropped || fitted.diffDropped;
    }

    const partXml = fitted.xml;
    if (limits.platform === 'gemini' && partXml.length > HARD_GEMINI_CHAR_LIMIT) {
      throw new Error(`RepoMix part ${partNum} serialized to ${partXml.length} characters, exceeding the ${HARD_GEMINI_CHAR_LIMIT}-character limit.`);
    }
    if (partXml.length > limits.hardLimit) {
      throw new Error(`RepoMix part ${partNum} serialized to ${partXml.length} characters, exceeding the ${limits.hardLimit}-character limit.`);
    }
    if (partXml.length > maxPackBudget) {
      throw new Error(`RepoMix part ${partNum} serialized to ${partXml.length} characters, exceeding the ${maxPackBudget}-character budget.`);
    }
    totalChars += partXml.length;
    emittedFileCount += fitted.entries.length;

    parts.push({
      partIndex: partNum,
      totalParts,
      fileName: totalParts === 1 ? 'repo-mix.txt' : `repo-mix.part${partNum}.txt`,
      xmlContent: partXml,
      stats: {
        fileCount: fitted.entries.length,
        estimatedTokens: Math.ceil(partXml.length / 4),
        charCount: partXml.length,
      },
    });
  }

  if (parts.length > limits.maxParts || emittedFileCount + omitted.length !== files.length) {
    throw new Error(`RepoMix output could not preserve the file accounting within ${limits.maxParts} conforming parts.`);
  }

  const truncation = buildMixTruncation({
    omitted, requiredParts, maxParts: limits.maxParts,
    includedFiles: emittedFileCount, totalFiles: files.length,
    enableContinuation: input.enableContinuation,
    continuationPartsCount, continuationFilesCount,
  });

  return {
    xmlContent: parts[0]?.xmlContent ?? '',
    parts,
    ...(continuationParts.length > 0 ? { continuationParts } : {}),
    isChunked: true,
    ...(part1DiffDropped ? { diffDropped: true } : {}),
    ...(truncation ? { truncation } : {}),
    stats: {
      fileCount: emittedFileCount,
      totalFileCount: files.length,
      estimatedTokens: Math.ceil(totalChars / 4),
      charCount: totalChars,
    },
  };
}

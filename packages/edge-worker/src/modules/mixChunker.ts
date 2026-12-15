import { getPlatformMixLimits, PLATFORM_MIX_LIMITS, type ClientPlatform } from '../types';
import type { MixOmissionReason, MixPart, MixTopSizeDrivers, MixTruncation } from '../types';
import { clampPlatformTotalChars, estimateMixTokens } from '../../../../shared/platformLimits';
import { buildDefaultMixInstructions } from '../../../../shared/promptContracts';
import { buildTruncationNotice, capFileTree, rankFilesForOmission, selectFilesWithinPartLimit } from './mixSelection';
import { buildPartXml, CONTINUATION_MIX_INSTRUCTIONS, fitPartXml, packFilesIntoBuckets } from './mixSerializer';
import { appendMixInstructions } from './mixDiff';
import { computeTopSizeDrivers } from './mixSizeDrivers';
import {
  type FitPartInput,
  type FitPartOutput,
  type SerializedMixFile,
  assembleChunkedMixResult,
  buildContinuationOutcome,
  createPackTotalCharsMeasurer,
  filterFilesWithinPartBudget,
  packBucketsWithBudgetLadder,
  resolvePart1OmittedManifest,
  resolvePart1OverheadAndMetadata,
  tryBuildSinglePartResult,
} from './mixChunkerHelpers';

export { CONTINUATION_MIX_INSTRUCTIONS };

export const DEFAULT_MAX_CHUNK_CHARS = PLATFORM_MIX_LIMITS.gemini.defaultChars; // 85000 (15% buffer below Gemini's 100k cutoff)
export const HARD_GEMINI_CHAR_LIMIT = PLATFORM_MIX_LIMITS.gemini.hardLimit; // Hard 100k character cutoff in Gemini Web UI
export const MAX_GEMINI_PARTS = PLATFORM_MIX_LIMITS.gemini.maxParts; // Legacy Gemini guardrail (MAX_GEMINI_PARTS = 10)
export const DEFAULT_MAX_CHUNK_BYTES = 512 * 1024; // Legacy byte ceiling
export const DEFAULT_MAX_CHUNK_TOKENS = 125_000; // Legacy token ceiling
export const MAX_RECENT_COMMITS_CHARS = 8_000; // Metadata cap before partitioning (Part 1 only)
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
export const DEFAULT_MIX_INSTRUCTIONS = buildDefaultMixInstructions();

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
  maxTotalChars?: number;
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
    contextBudgetChars?: number;
    topSizeDrivers?: MixTopSizeDrivers;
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
  const {
    owner,
    repo,
    branch,
    headOid,
    fileTreeEntries,
    files,
    maxChunkChars = limits.defaultChars,
    maxChunkBytes = limits.hardLimit,
    maxChunkTokens = Math.ceil(limits.hardLimit / 4),
    splitOutput,
  } = input;

  const effectiveMaxTotalChars =
    limits.defaultTotalChars !== undefined
      ? input.maxTotalChars !== undefined
        ? clampPlatformTotalChars(input.maxTotalChars, input.clientPlatform)
        : limits.defaultTotalChars
      : undefined;

  const canEscalateBudget =
    (input.maxChunkChars === undefined || input.maxChunkChars === limits.defaultChars) &&
    input.maxChunkBytes === undefined &&
    input.maxChunkTokens === undefined;

  const baseEffectiveMaxChars = Math.min(maxChunkChars, maxChunkBytes, maxChunkTokens * 4, limits.hardLimit);
  const effectiveMaxChars =
    effectiveMaxTotalChars !== undefined
      ? Math.min(baseEffectiveMaxChars, effectiveMaxTotalChars)
      : baseEffectiveMaxChars;
  // Absolute ceiling: a user budget may tighten but never raise the platform hard limit or total context budget.
  const baseMaxPackBudget = canEscalateBudget ? limits.hardLimit : effectiveMaxChars;
  const maxPackBudget =
    effectiveMaxTotalChars !== undefined ? Math.min(baseMaxPackBudget, effectiveMaxTotalChars) : baseMaxPackBudget;

  // 1. Serialize every file. Files that cannot fit one part on their own are
  // omitted explicitly and reported; they never block an otherwise usable mix.
  const treeEntries = [...fileTreeEntries];
  const { validFiles, omitted } = filterFilesWithinPartBudget({
    owner,
    repo,
    branch,
    headOid,
    maxParts: limits.maxParts,
    maxPackBudget,
    files,
  });

  // 2. Full Tree with budget cap (<= limits.maxTreeChars)
  const maxTreeChars = Math.min(Math.floor(effectiveMaxChars * 0.45), limits.maxTreeChars);
  let fullTreeXml = capFileTree(treeEntries, maxTreeChars);

  // 2b. Cap metadata before partitioning: instructions + tree + metadata must stay inside Part 1.
  const measurePart1Overhead = (diff?: string, tree = fullTreeXml): number =>
    buildPartXml({
      owner,
      repo,
      branch,
      headOid,
      partNum: 1,
      totalParts: limits.maxParts,
      instructionsText: part1Instructions,
      diffText: diff,
      treeText: tree,
      fileXmlList: [],
    }).length;
  const rawFilesChars = validFiles.reduce((sum, f) => sum + f.fileXml.length + 1, 0);
  let { part1DiffText, prePackDiffDropped, part1OverheadChars, metadataBudget } = resolvePart1OverheadAndMetadata({
    measurePart1Overhead,
    diffText: input.diffText,
    splitOutput,
    omittedCount: omitted.length,
    validFilesCount: validFiles.length,
    rawFilesChars,
    effectiveMaxChars,
    maxPackBudget,
    recentCommitsMaxChars: input.recentCommitsMaxChars ?? MAX_RECENT_COMMITS_CHARS,
  });
  const cappedRecentCommitsText = capRecentCommitsText(input.recentCommitsText, metadataBudget);

  // 2c. Builds a part and measures the final serialized size against the absolute ceiling.
  function fitPart(params: FitPartInput): FitPartOutput {
    return fitPartXml({
      owner,
      repo,
      branch,
      headOid,
      ...params,
      hardLimit: Math.min(maxPackBudget, limits.hardLimit),
      capMetadataFn: capRecentCommitsText,
    });
  }

  // 3. Single-part fast path
  if (splitOutput !== true && omitted.length === 0 && part1OverheadChars + rawFilesChars <= limits.hardLimit) {
    const singleResult = tryBuildSinglePartResult({
      owner,
      repo,
      branch,
      headOid,
      limits,
      effectiveMaxChars,
      maxPackBudget,
      effectiveMaxTotalChars,
      splitOutput,
      part1Instructions,
      cappedRecentCommitsText,
      part1DiffText,
      prePackDiffDropped,
      fullTreeXml,
      validFiles,
      allFiles: files,
      totalFileCount: files.length,
      fitPart,
    });
    if (singleResult) return singleResult;
  }

  // 4. Partition by complete serialized size, including each part's tree and XML envelope.
  let part1Extras: { notice: string; manifest: string } = { notice: '', manifest: '' };

  function partitionFiles(budgetChars: number, source: SerializedMixFile[] = validFiles, part1ReserveChars = 0) {
    const partBudget = Math.min(budgetChars, maxPackBudget, limits.hardLimit);
    return packFilesIntoBuckets({
      owner,
      repo,
      branch,
      headOid,
      maxParts: limits.maxParts,
      partBudget,
      part1Instructions,
      part1Notice: part1Extras.notice || undefined,
      part1RecentCommits: cappedRecentCommitsText || undefined,
      part1Diff: part1DiffText,
      part1TreeText: fullTreeXml,
      part1Manifest: part1Extras.manifest || undefined,
      part1ReserveChars,
      files: source,
    });
  }

  const dropPart1DiffForPacking = () => {
    part1DiffText = undefined;
    prePackDiffDropped = true;
    part1OverheadChars = measurePart1Overhead(undefined);
  };

  const measurePackTotalChars = createPackTotalCharsMeasurer({
    owner,
    repo,
    branch,
    headOid,
    maxParts: limits.maxParts,
  });
  const getPart1BaseEmptyLen = () =>
    part1OverheadChars + (cappedRecentCommitsText ? cappedRecentCommitsText.length + 1 : 0);

  let initialPack = partitionFiles(maxPackBudget, validFiles);
  if (part1DiffText && (!initialPack.allWithinBudget || part1OverheadChars > Math.floor(maxPackBudget * 0.65))) {
    dropPart1DiffForPacking();
    initialPack = partitionFiles(maxPackBudget, validFiles);
  }
  const requiredParts = initialPack.buckets.length;
  const initialPackTotalChars =
    effectiveMaxTotalChars !== undefined
      ? measurePackTotalChars(initialPack.buckets, getPart1BaseEmptyLen(), 0)
      : 0;
  const exceedsTotalBudget = effectiveMaxTotalChars !== undefined && initialPackTotalChars > effectiveMaxTotalChars;

  let keptFiles = validFiles;
  let continuationParts: MixPart[] = [];
  let continuationCoveredPaths: string[] = [];
  let continuationFilesCount = 0;
  let continuationPartsCount = 0;
  let manifestMaxChars = 0;
  let part1ReserveChars = 0;

  if (!initialPack.allWithinBudget || requiredParts > limits.maxParts || exceedsTotalBudget || omitted.length > 0) {
    const noticeReserve = effectiveMaxTotalChars !== undefined ? 1_800 : 1_200;
    const runPartLimitSelection = () => {
      const part1WithMetaChars = getPart1BaseEmptyLen();
      manifestMaxChars = Math.max(
        0,
        Math.min(8_000, Math.floor((maxPackBudget - part1WithMetaChars - noticeReserve) * 0.5)),
      );
      const expectsUnrecoverable =
        input.enableContinuation !== true ||
        omitted.length > 0 ||
        requiredParts > limits.maxParts + limits.maxContinuationParts;
      part1ReserveChars = expectsUnrecoverable ? manifestMaxChars + noticeReserve : noticeReserve;
      const selectionOptions =
        effectiveMaxTotalChars !== undefined
          ? {
              fitsSubset: (subset: SerializedMixFile[]) => {
                const res = partitionFiles(maxPackBudget, subset, part1ReserveChars);
                if (!res.allWithinBudget || res.buckets.length > limits.maxParts) return false;
                return (
                  measurePackTotalChars(res.buckets, part1WithMetaChars, part1ReserveChars) <= effectiveMaxTotalChars
                );
              },
              omissionReason: 'context_budget_exceeded' as MixOmissionReason,
            }
          : undefined;
      return selectFilesWithinPartLimit(
        validFiles,
        (subset) => {
          const res = partitionFiles(maxPackBudget, subset, part1ReserveChars);
          return res.allWithinBudget ? res.buckets.length : limits.maxParts + 1;
        },
        limits.maxParts,
        input.priorityPaths,
        selectionOptions,
      );
    };

    let selection = runPartLimitSelection();
    if (part1DiffText && selection.kept.length < validFiles.length) {
      dropPart1DiffForPacking();
      selection = runPartLimitSelection();
    }
    if (effectiveMaxTotalChars !== undefined && selection.omitted.length > 0) {
      const keptPack = partitionFiles(maxPackBudget, selection.kept, part1ReserveChars);
      const smallestOmittedChars = Math.min(...selection.omitted.map((entry) => entry.chars ?? 0));
      const keptTotal = measurePackTotalChars(keptPack.buckets, getPart1BaseEmptyLen(), part1ReserveChars);
      if (
        keptPack.buckets.length >= limits.maxParts &&
        keptTotal + smallestOmittedChars + 64 <= effectiveMaxTotalChars
      ) {
        for (const entry of selection.omitted) {
          entry.reason = 'part_limit_exceeded';
        }
      }
    }
    keptFiles = selection.kept;
    omitted.push(...selection.omitted);
    if (keptFiles.length === 0) {
      throw new Error(
        `RepoMix cannot include any file within ${limits.maxParts} parts and the ${maxPackBudget}-character limit.`,
      );
    }
    const keptPaths = new Set(keptFiles.map((file) => file.path));
    fullTreeXml = capFileTree(
      treeEntries.filter((entry) => keptPaths.has(entry)),
      maxTreeChars,
    );
    part1OverheadChars = measurePart1Overhead(part1DiffText, fullTreeXml);
  }

  // Budget ladder: defaultChars first, then escalateChars, then hardLimit (capped by maxPackBudget).
  const { chunkBuckets } = packBucketsWithBudgetLadder({
    effectiveMaxChars,
    escalateChars: limits.escalateChars,
    hardLimit: Math.min(limits.hardLimit, maxPackBudget),
    maxParts: limits.maxParts,
    canEscalateBudget,
    fitsPack:
      effectiveMaxTotalChars !== undefined
        ? (buckets) =>
            measurePackTotalChars(buckets, getPart1BaseEmptyLen(), part1ReserveChars) <= effectiveMaxTotalChars
        : undefined,
    partition: (budget) => partitionFiles(budget, keptFiles, part1ReserveChars),
  });

  const topSizeDrivers =
    omitted.length > 0 || effectiveMaxTotalChars !== undefined ? computeTopSizeDrivers(files) : undefined;

  if (omitted.length > 0) {
    const keptPaths = new Set(keptFiles.map((file) => file.path));
    if (input.enableContinuation === true) {
      const partLimitOmittedEntries = rankFilesForOmission(
        validFiles.filter((file) => !keptPaths.has(file.path)),
        input.priorityPaths,
      );
      if (partLimitOmittedEntries.length > 0) {
        const contRes = buildContinuationOutcome({
          owner,
          repo,
          branch,
          headOid,
          basePartCount: chunkBuckets.length,
          omittedEntries: partLimitOmittedEntries,
          effectiveMaxChars,
          maxPackBudget,
          canEscalateBudget,
          hardLimit: limits.hardLimit,
          maxContinuationParts: limits.maxContinuationParts,
          escalateChars: limits.escalateChars,
          clientPlatform: limits.platform,
        });
        continuationParts = contRes.continuationParts;
        continuationCoveredPaths = contRes.continuationCoveredPaths;
        continuationFilesCount = contRes.continuationFilesCount;
        continuationPartsCount = contRes.continuationPartsCount;
      }
    }

    const coveredPaths =
      input.enableContinuation === true && continuationCoveredPaths.length > 0
        ? new Set(continuationCoveredPaths)
        : undefined;
    const unrecoverableOmitted = coveredPaths ? omitted.filter((entry) => !coveredPaths.has(entry.path)) : omitted;
    const notice = buildTruncationNotice({
      includedFiles: keptFiles.length,
      totalFiles: files.length,
      omittedFiles: omitted,
      requiredParts,
      availableParts: limits.maxParts,
      firstContinuationPart: chunkBuckets.length + 1,
      platformLabel: limits.label,
      contextBudgetChars: effectiveMaxTotalChars,
      contextBudgetTokens:
        effectiveMaxTotalChars !== undefined ? estimateMixTokens(effectiveMaxTotalChars, limits.platform) : undefined,
      topSizeDrivers,
      ...(input.enableContinuation === true ? { continuationPartsCount, continuationFilesCount } : {}),
    });
    const measureBasePart1Length = () =>
      fitPart({
        partNum: 1,
        totalParts: chunkBuckets.length,
        instructionsText: part1Instructions,
        truncationNoticeText: notice,
        metadata: cappedRecentCommitsText,
        diffText: part1DiffText,
        treeText: fullTreeXml,
        fileEntries: chunkBuckets[0] ?? [],
      }).xml.length;
    const bucket0FilesChars = (chunkBuckets[0] ?? []).reduce((sum, f) => sum + f.fileXml.length + 1, 0);
    const otherPartsChars =
      chunkBuckets.length > 1 ? Math.max(0, measurePackTotalChars(chunkBuckets, 0, 0) - bucket0FilesChars) : 0;
    const remainingTotalChars =
      effectiveMaxTotalChars !== undefined && unrecoverableOmitted.length > 0
        ? effectiveMaxTotalChars - (measureBasePart1Length() + otherPartsChars) - 1
        : undefined;
    const manifest = resolvePart1OmittedManifest({
      unrecoverableOmitted,
      manifestMaxChars,
      part1ReserveChars,
      maxPackBudget,
      remainingTotalChars,
      measureBasePart1Length,
    });
    part1Extras = { notice, manifest };
  }

  return assembleChunkedMixResult({
    chunkBuckets,
    totalFileCount: files.length,
    omitted,
    requiredParts,
    limits,
    maxPackBudget,
    effectiveMaxTotalChars,
    topSizeDrivers,
    part1Instructions,
    part1Extras,
    cappedRecentCommitsText,
    part1DiffText,
    prePackDiffDropped,
    fullTreeXml,
    fitPart,
    enableContinuation: input.enableContinuation,
    continuationParts,
    continuationPartsCount,
    continuationFilesCount,
  });
}

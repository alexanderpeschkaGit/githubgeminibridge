import type {
  ClientPlatform,
  MixOmittedFile,
  MixPart,
  MixTopSizeDrivers,
  MixTruncation,
  PlatformMixLimits,
} from '../types';
import { estimateMixTokens, PLATFORM_MIX_LIMITS } from '../../../../shared/platformLimits';
import { buildMixTruncation, buildOmittedManifest, rankFilesForOmission } from './mixSelection';
import {
  buildPartXml,
  canFileFitContinuationPart,
  CONTINUATION_MIX_INSTRUCTIONS,
  formatFileXml,
} from './mixSerializer';
import { buildContinuationParts } from './mixContinuation';
import { computeTopSizeDrivers } from './mixSizeDrivers';

const HARD_GEMINI_CHAR_LIMIT = PLATFORM_MIX_LIMITS.gemini.hardLimit;

export type SerializedMixFile = {
  path: string;
  content: string;
  fileXml: string;
};

export type FitPartInput = {
  partNum?: number;
  totalParts?: number;
  instructionsText: string;
  truncationNoticeText?: string;
  metadata: string;
  diffText?: string;
  treeText: string;
  omittedManifestText?: string;
  fileEntries: SerializedMixFile[];
};

export type FitPartOutput = {
  xml: string;
  entries: SerializedMixFile[];
  metadata: string;
  diffDropped: boolean;
};

export function filterFilesWithinPartBudget(params: {
  owner: string;
  repo: string;
  branch: string;
  headOid: string;
  maxParts: number;
  maxPackBudget: number;
  files: Array<{ path: string; content: string }>;
}): { validFiles: SerializedMixFile[]; omitted: MixOmittedFile[] } {
  const { owner, repo, branch, headOid, maxParts, maxPackBudget, files } = params;
  const validFiles: SerializedMixFile[] = [];
  const omitted: MixOmittedFile[] = [];

  for (const f of files) {
    const fileXml = formatFileXml(f);
    const fits = canFileFitContinuationPart({
      owner,
      repo,
      branch,
      headOid,
      maxParts,
      file: { path: f.path, content: f.content, fileXml },
      maxPartChars: maxPackBudget,
    });
    if (!fits) {
      omitted.push({
        path: f.path,
        reason: 'file_over_hard_limit',
        chars: f.content.length,
      });
      continue;
    }
    validFiles.push({ path: f.path, content: f.content, fileXml });
  }

  if (validFiles.length === 0 && files.length > 0) {
    const sample = omitted
      .slice(0, 5)
      .map((entry) => entry.path)
      .join(', ');
    const suffix = omitted.length > 5 ? ` and ${omitted.length - 5} more` : '';
    throw new Error(
      `RepoMix cannot include any file: all ${files.length} file(s) exceed the ${maxPackBudget}-character limit (${sample}${suffix}).`,
    );
  }

  return { validFiles, omitted };
}

export function createPackTotalCharsMeasurer(params: {
  owner: string;
  repo: string;
  branch: string;
  headOid: string;
  maxParts: number;
}) {
  const contBaseCache = new Map<number, number>();
  const getContBaseLen = (partNum: number): number => {
    const cached = contBaseCache.get(partNum);
    if (cached !== undefined) return cached;
    const len = buildPartXml({
      owner: params.owner,
      repo: params.repo,
      branch: params.branch,
      headOid: params.headOid,
      partNum,
      totalParts: params.maxParts,
      instructionsText: CONTINUATION_MIX_INSTRUCTIONS(partNum, params.maxParts),
      treeText: '',
      fileXmlList: [],
    }).length;
    contBaseCache.set(partNum, len);
    return len;
  };

  return (buckets: SerializedMixFile[][], part1BaseEmptyLen: number, part1ReserveChars = 0): number => {
    let total = 0;
    for (let i = 0; i < buckets.length; i++) {
      const bucket = buckets[i];
      const baseLen = i === 0 ? part1BaseEmptyLen + part1ReserveChars : getContBaseLen(i + 1);
      let filesLen = 0;
      for (const f of bucket) {
        filesLen += f.fileXml.length + 1;
      }
      total += baseLen + filesLen;
    }
    return total;
  };
}

export function packBucketsWithBudgetLadder(params: {
  effectiveMaxChars: number;
  escalateChars: number;
  hardLimit: number;
  maxParts: number;
  canEscalateBudget: boolean;
  fitsPack?: (buckets: SerializedMixFile[][]) => boolean;
  partition: (budget: number) => {
    buckets: SerializedMixFile[][];
    allWithinBudget: boolean;
  };
}): { chunkBuckets: SerializedMixFile[][]; budgetUsed: number } {
  const { effectiveMaxChars, escalateChars, hardLimit, canEscalateBudget, fitsPack, partition } = params;
  const budgetLadder = canEscalateBudget
    ? [effectiveMaxChars, Math.min(escalateChars, hardLimit), hardLimit].filter(
        (step, idx, arr) => step >= effectiveMaxChars && arr.indexOf(step) === idx,
      )
    : [effectiveMaxChars];
  const triedBudgets: number[] = [];
  let chunkBuckets: SerializedMixFile[][] = [];
  for (const budget of budgetLadder) {
    if (triedBudgets.includes(budget)) continue;
    const packed = partition(budget);
    chunkBuckets = packed.buckets;
    triedBudgets.push(budget);
    if (packed.allWithinBudget && chunkBuckets.length <= params.maxParts && (!fitsPack || fitsPack(chunkBuckets))) {
      break;
    }
  }
  if (chunkBuckets.length > params.maxParts) {
    throw new Error(
      `RepoMix truncation invariant failed: ${chunkBuckets.length} parts after selecting within ${params.maxParts}.`,
    );
  }
  return {
    chunkBuckets,
    budgetUsed: triedBudgets[triedBudgets.length - 1] ?? effectiveMaxChars,
  };
}

export function buildContinuationOutcome(params: {
  owner: string;
  repo: string;
  branch: string;
  headOid: string;
  basePartCount: number;
  omittedEntries: ReturnType<typeof rankFilesForOmission>;
  effectiveMaxChars: number;
  maxPackBudget: number;
  canEscalateBudget: boolean;
  hardLimit: number;
  maxContinuationParts: number;
  escalateChars: number;
  clientPlatform?: ClientPlatform;
}) {
  const contRes = buildContinuationParts(params);
  return {
    continuationParts: contRes.continuationParts,
    continuationCoveredPaths: contRes.coveredPaths,
    continuationFilesCount: contRes.coveredFilesCount,
    continuationPartsCount: contRes.continuationParts.length,
  };
}

export function resolvePart1OmittedManifest(params: {
  unrecoverableOmitted: MixOmittedFile[];
  manifestMaxChars: number;
  part1ReserveChars: number;
  maxPackBudget: number;
  remainingTotalChars?: number;
  measureBasePart1Length: () => number;
}): string {
  const { unrecoverableOmitted, manifestMaxChars, part1ReserveChars, maxPackBudget, measureBasePart1Length } = params;
  if (unrecoverableOmitted.length === 0) return '';
  let manifestBudget = manifestMaxChars;
  if (part1ReserveChars < manifestMaxChars + 1_200) {
    const baseLen = measureBasePart1Length();
    manifestBudget = Math.max(0, Math.min(manifestMaxChars, maxPackBudget - baseLen - 1));
  }
  if (params.remainingTotalChars !== undefined) {
    manifestBudget = Math.max(0, Math.min(manifestBudget, params.remainingTotalChars));
    return manifestBudget >= 120 ? buildOmittedManifest(unrecoverableOmitted, manifestBudget) : '';
  }
  return manifestBudget >= 120 || part1ReserveChars >= manifestMaxChars + 1_200
    ? buildOmittedManifest(unrecoverableOmitted, manifestBudget)
    : '';
}

export function resolvePart1OverheadAndMetadata(params: {
  measurePart1Overhead: (diff?: string) => number;
  diffText?: string;
  splitOutput?: boolean;
  omittedCount: number;
  validFilesCount: number;
  rawFilesChars: number;
  effectiveMaxChars: number;
  maxPackBudget: number;
  recentCommitsMaxChars: number;
}): {
  part1DiffText?: string;
  prePackDiffDropped: boolean;
  part1OverheadChars: number;
  metadataBudget: number;
} {
  let part1DiffText = params.diffText || undefined;
  let prePackDiffDropped = false;
  let part1OverheadChars = params.measurePart1Overhead(part1DiffText);
  if (
    part1DiffText &&
    (params.splitOutput === true ||
      params.omittedCount > 0 ||
      (params.splitOutput !== false &&
        params.validFilesCount > 1 &&
        part1OverheadChars + params.rawFilesChars > params.effectiveMaxChars)) &&
    part1OverheadChars > Math.floor(params.maxPackBudget * 0.65)
  ) {
    part1DiffText = undefined;
    prePackDiffDropped = true;
    part1OverheadChars = params.measurePart1Overhead(undefined);
  }
  const metadataBudget = Math.max(0, Math.min(params.recentCommitsMaxChars, params.maxPackBudget - part1OverheadChars));
  return { part1DiffText, prePackDiffDropped, part1OverheadChars, metadataBudget };
}

export function tryBuildSinglePartResult(params: {
  owner: string;
  repo: string;
  branch: string;
  headOid: string;
  limits: PlatformMixLimits;
  effectiveMaxChars: number;
  maxPackBudget: number;
  effectiveMaxTotalChars?: number;
  splitOutput?: boolean;
  part1Instructions: string;
  cappedRecentCommitsText: string;
  part1DiffText?: string;
  prePackDiffDropped: boolean;
  fullTreeXml: string;
  validFiles: SerializedMixFile[];
  allFiles?: ReadonlyArray<{ path: string; content: string }>;
  totalFileCount: number;
  fitPart: (input: FitPartInput) => FitPartOutput;
}) {
  const singleRawXml = buildPartXml({
    owner: params.owner,
    repo: params.repo,
    branch: params.branch,
    headOid: params.headOid,
    instructionsText: params.part1Instructions,
    recentCommitsText: params.cappedRecentCommitsText || undefined,
    diffText: params.part1DiffText,
    treeText: params.fullTreeXml,
    fileXmlList: params.validFiles.map((f) => f.fileXml),
  });
  const single = params.fitPart({
    instructionsText: params.part1Instructions,
    metadata: params.cappedRecentCommitsText,
    diffText: params.part1DiffText,
    treeText: params.fullTreeXml,
    fileEntries: params.validFiles,
  });
  const shouldSplit =
    (params.limits.platform === 'gemini'
      ? single.xml.length > HARD_GEMINI_CHAR_LIMIT
      : single.xml.length > params.limits.hardLimit) ||
    single.xml.length > params.maxPackBudget ||
    (params.effectiveMaxTotalChars !== undefined && single.xml.length > params.effectiveMaxTotalChars) ||
    (params.splitOutput !== false && params.validFiles.length > 1 && singleRawXml.length > params.effectiveMaxChars);
  if (shouldSplit) return null;
  const shouldAttachDrivers =
    params.effectiveMaxTotalChars !== undefined &&
    single.xml.length >= Math.floor(params.effectiveMaxTotalChars * 0.75) &&
    Boolean(params.allFiles && params.allFiles.length > 0);
  return {
    xmlContent: single.xml,
    isChunked: false,
    ...(params.prePackDiffDropped || single.diffDropped ? { diffDropped: true } : {}),
    stats: {
      fileCount: single.entries.length,
      totalFileCount: params.totalFileCount,
      estimatedTokens: estimateMixTokens(single.xml.length, params.limits.platform),
      charCount: single.xml.length,
      ...(params.effectiveMaxTotalChars !== undefined ? { contextBudgetChars: params.effectiveMaxTotalChars } : {}),
      ...(shouldAttachDrivers && params.allFiles ? { topSizeDrivers: computeTopSizeDrivers(params.allFiles) } : {}),
    },
  };
}

export function assembleChunkedMixResult(params: {
  chunkBuckets: SerializedMixFile[][];
  totalFileCount: number;
  omitted: MixOmittedFile[];
  requiredParts: number;
  limits: PlatformMixLimits;
  maxPackBudget: number;
  effectiveMaxTotalChars?: number;
  topSizeDrivers?: MixTopSizeDrivers;
  part1Instructions: string;
  part1Extras: { notice: string; manifest: string };
  cappedRecentCommitsText: string;
  part1DiffText?: string;
  prePackDiffDropped: boolean;
  fullTreeXml: string;
  fitPart: (input: FitPartInput) => FitPartOutput;
  enableContinuation?: boolean;
  continuationParts: MixPart[];
  continuationPartsCount: number;
  continuationFilesCount: number;
}): {
  xmlContent: string;
  parts: MixPart[];
  continuationParts?: MixPart[];
  isChunked: boolean;
  diffDropped?: boolean;
  truncation?: MixTruncation;
  stats: {
    fileCount: number;
    totalFileCount: number;
    estimatedTokens: number;
    charCount: number;
    contextBudgetChars?: number;
    topSizeDrivers?: MixTopSizeDrivers;
  };
} {
  const { chunkBuckets, limits, maxPackBudget } = params;
  const totalParts = chunkBuckets.length;
  const parts: MixPart[] = [];
  let totalChars = 0;
  let emittedFileCount = 0;
  let part1DiffDropped = false;

  for (let i = 0; i < totalParts; i++) {
    const partNum = i + 1;
    const fitted = params.fitPart({
      partNum,
      totalParts,
      instructionsText: partNum === 1 ? params.part1Instructions : CONTINUATION_MIX_INSTRUCTIONS(partNum, totalParts),
      truncationNoticeText: partNum === 1 ? params.part1Extras.notice || undefined : undefined,
      metadata: partNum === 1 ? params.cappedRecentCommitsText : '',
      diffText: partNum === 1 ? params.part1DiffText : undefined,
      treeText: i === 0 ? params.fullTreeXml : '',
      omittedManifestText: partNum === 1 ? params.part1Extras.manifest || undefined : undefined,
      fileEntries: chunkBuckets[i],
    });
    if (partNum === 1) part1DiffDropped = params.prePackDiffDropped || fitted.diffDropped;

    const partXml = fitted.xml;
    if (limits.platform === 'gemini' && partXml.length > HARD_GEMINI_CHAR_LIMIT) {
      throw new Error(
        `RepoMix part ${partNum} serialized to ${partXml.length} characters, exceeding the ${HARD_GEMINI_CHAR_LIMIT}-character limit.`,
      );
    }
    if (partXml.length > limits.hardLimit) {
      throw new Error(
        `RepoMix part ${partNum} serialized to ${partXml.length} characters, exceeding the ${limits.hardLimit}-character limit.`,
      );
    }
    if (partXml.length > maxPackBudget) {
      throw new Error(
        `RepoMix part ${partNum} serialized to ${partXml.length} characters, exceeding the ${maxPackBudget}-character budget.`,
      );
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
        estimatedTokens: estimateMixTokens(partXml.length, limits.platform),
        charCount: partXml.length,
      },
    });
  }

  if (params.effectiveMaxTotalChars !== undefined && totalChars > params.effectiveMaxTotalChars) {
    throw new Error(
      `RepoMix serialized to ${totalChars} total characters, exceeding the ${params.effectiveMaxTotalChars}-character context budget.`,
    );
  }

  if (parts.length > limits.maxParts || emittedFileCount + params.omitted.length !== params.totalFileCount) {
    throw new Error(
      `RepoMix output could not preserve the file accounting within ${limits.maxParts} conforming parts.`,
    );
  }

  const shouldAttachDrivers = Boolean(
    params.topSizeDrivers &&
      (params.omitted.length > 0 ||
        (params.effectiveMaxTotalChars !== undefined &&
          totalChars >= Math.floor(params.effectiveMaxTotalChars * 0.75))),
  );

  const truncation = buildMixTruncation({
    omitted: params.omitted,
    requiredParts: params.requiredParts,
    maxParts: limits.maxParts,
    includedFiles: emittedFileCount,
    totalFiles: params.totalFileCount,
    enableContinuation: params.enableContinuation,
    continuationPartsCount: params.continuationPartsCount,
    continuationFilesCount: params.continuationFilesCount,
    contextBudgetChars: params.effectiveMaxTotalChars,
    topSizeDrivers: shouldAttachDrivers ? params.topSizeDrivers : undefined,
  });

  return {
    xmlContent: parts[0]?.xmlContent ?? '',
    parts,
    ...(params.continuationParts.length > 0 ? { continuationParts: params.continuationParts } : {}),
    isChunked: true,
    ...(part1DiffDropped ? { diffDropped: true } : {}),
    ...(truncation ? { truncation } : {}),
    stats: {
      fileCount: emittedFileCount,
      totalFileCount: params.totalFileCount,
      estimatedTokens: estimateMixTokens(totalChars, limits.platform),
      charCount: totalChars,
      ...(params.effectiveMaxTotalChars !== undefined ? { contextBudgetChars: params.effectiveMaxTotalChars } : {}),
      ...(shouldAttachDrivers && params.topSizeDrivers ? { topSizeDrivers: params.topSizeDrivers } : {}),
    },
  };
}

import type { MixOmittedFile } from "../types";
import { buildOmittedManifest, rankFilesForOmission } from "./mixSelection";
import { canFileFitContinuationPart, formatFileXml } from "./mixSerializer";
import { buildContinuationParts } from "./mixContinuation";

export type SerializedMixFile = {
  path: string;
  content: string;
  fileXml: string;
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
  const { owner, repo, branch, headOid, maxParts, maxPackBudget, files } =
    params;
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
        reason: "file_over_hard_limit",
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
      .join(", ");
    const suffix = omitted.length > 5 ? ` and ${omitted.length - 5} more` : "";
    throw new Error(
      `RepoMix cannot include any file: all ${files.length} file(s) exceed the ${maxPackBudget}-character limit (${sample}${suffix}).`,
    );
  }

  return { validFiles, omitted };
}

export function packBucketsWithBudgetLadder(params: {
  effectiveMaxChars: number;
  escalateChars: number;
  hardLimit: number;
  maxParts: number;
  canEscalateBudget: boolean;
  partition: (budget: number) => {
    buckets: SerializedMixFile[][];
    allWithinBudget: boolean;
  };
}): { chunkBuckets: SerializedMixFile[][]; budgetUsed: number } {
  const {
    effectiveMaxChars,
    escalateChars,
    hardLimit,
    canEscalateBudget,
    partition,
  } = params;
  const budgetLadder = canEscalateBudget
    ? [effectiveMaxChars, Math.min(escalateChars, hardLimit), hardLimit].filter(
        (step, idx, arr) =>
          step >= effectiveMaxChars && arr.indexOf(step) === idx,
      )
    : [effectiveMaxChars];
  const triedBudgets: number[] = [];
  let chunkBuckets: SerializedMixFile[][] = [];
  for (const budget of budgetLadder) {
    if (triedBudgets.includes(budget)) continue;
    const packed = partition(budget);
    chunkBuckets = packed.buckets;
    triedBudgets.push(budget);
    if (packed.allWithinBudget && chunkBuckets.length <= params.maxParts) break;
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
}) {
  const {
    owner,
    repo,
    branch,
    headOid,
    basePartCount,
    omittedEntries,
    effectiveMaxChars,
    maxPackBudget,
    canEscalateBudget,
    hardLimit,
    maxContinuationParts,
    escalateChars,
  } = params;
  const contRes = buildContinuationParts({
    owner,
    repo,
    branch,
    headOid,
    basePartCount,
    omittedEntries,
    effectiveMaxChars,
    maxPackBudget,
    canEscalateBudget,
    hardLimit,
    maxContinuationParts,
    escalateChars,
  });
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
  measureBasePart1Length: () => number;
}): string {
  const {
    unrecoverableOmitted,
    manifestMaxChars,
    part1ReserveChars,
    maxPackBudget,
    measureBasePart1Length,
  } = params;
  if (unrecoverableOmitted.length === 0) return "";
  let manifestBudget = manifestMaxChars;
  if (part1ReserveChars < manifestMaxChars + 1_200) {
    const baseLen = measureBasePart1Length();
    manifestBudget = Math.max(
      0,
      Math.min(manifestMaxChars, maxPackBudget - baseLen - 1),
    );
  }
  return manifestBudget >= 120 || part1ReserveChars >= manifestMaxChars + 1_200
    ? buildOmittedManifest(unrecoverableOmitted, manifestBudget)
    : "";
}

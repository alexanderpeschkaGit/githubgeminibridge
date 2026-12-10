import type {
  FilePatchOperation,
  HudConfig,
  HudState,
  LinterError,
} from "../types";
import { normalizeRepoPath } from "../../../../shared/repoPaths";
import { formatFullRepoName } from "./storage";

const MISSING_TARGET_FILE_PATTERN = /target file does not exist/i;

function normalizePathKey(filePath?: string): string {
  return normalizeRepoPath(filePath || "") || (filePath || "").trim();
}

/**
 * Returns true when a preflight error indicates a modify target file was absent on the evaluated branch.
 */
export function isMissingTargetFileError(err: LinterError): boolean {
  return (
    err.stage === "SEARCH_REPLACE" &&
    MISSING_TARGET_FILE_PATTERN.test(err.message || "")
  );
}

export interface WrongRepoAnalysis {
  isLikelyWrongRepo: boolean;
  missingFileCount: number;
  totalModifyFileCount: number;
}

/**
 * Detects when 100% of modified files (>= 2) fail with "Target file does not exist",
 * strongly indicating the HUD is pointed at the wrong repository or branch.
 */
export function analyzeWrongRepoOrBranchFailure(
  errors: LinterError[],
  operations?: Pick<FilePatchOperation, "path" | "action">[],
): WrongRepoAnalysis {
  const missingFiles = new Set<string>();
  for (const err of errors) {
    if (isMissingTargetFileError(err)) {
      const key = normalizePathKey(err.file);
      if (key) missingFiles.add(key);
    }
  }

  if (operations && operations.length > 0) {
    const modifyFiles = new Set<string>();
    for (const op of operations) {
      if (op.action === "modify") {
        const key = normalizePathKey(op.path);
        if (key) modifyFiles.add(key);
      }
    }

    const allModifyMissing = Array.from(modifyFiles).every((pathKey) =>
      missingFiles.has(pathKey),
    );
    const hasNonMissingModifyError = errors.some((err) => {
      const key = normalizePathKey(err.file);
      return Boolean(
        key && modifyFiles.has(key) && !isMissingTargetFileError(err),
      );
    });

    const isLikelyWrongRepo =
      modifyFiles.size >= 2 &&
      missingFiles.size === modifyFiles.size &&
      allModifyMissing &&
      !hasNonMissingModifyError;

    return {
      isLikelyWrongRepo,
      missingFileCount: missingFiles.size,
      totalModifyFileCount: modifyFiles.size,
    };
  }

  const isLikelyWrongRepo =
    errors.length >= 2 &&
    missingFiles.size >= 2 &&
    errors.every(isMissingTargetFileError);

  return {
    isLikelyWrongRepo,
    missingFileCount: missingFiles.size,
    totalModifyFileCount: missingFiles.size,
  };
}

/**
 * Formats the amber HUD warning shown when a preflight failure looks like a wrong repo/branch selection.
 */
export function formatWrongRepoWarning(
  config: Pick<HudConfig, "repo" | "owner" | "branch" | "targetBranch">,
  meta: HudState["lastRepairMeta"],
  missingCount: number,
): string {
  const repoLabel =
    formatFullRepoName(config.repo, config.owner) ||
    config.repo ||
    "(unknown repo)";
  const branchLabel =
    meta?.evaluatedBranch?.trim() ||
    config.targetBranch?.trim() ||
    config.branch ||
    "main";
  const oidSuffix = meta?.evaluatedHeadOid?.trim()
    ? ` @ ${meta.evaluatedHeadOid.trim().slice(0, 7)}`
    : "";

  return `⚠️ Wrong repo/branch selected in HUD? All ${missingCount} modified file(s) do not exist on ${repoLabel}@${branchLabel}${oidSuffix} — verify Repository & Branch in the HUD before asking the LLM to repair.`;
}

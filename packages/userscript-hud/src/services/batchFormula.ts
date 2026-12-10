import type { HudConfig, HudState } from "../types";
import { formatFullRepoName } from "./storage";
import {
  PLACEHOLDER_BAN_RULE_STRICT,
  PRESERVE_API_NO_UNION_REORDER_RULE,
  V2_ACTION_SHAPE_LINES,
  VERBATIM_ANCHOR_RULE,
} from "../../../../shared/promptContracts";

export const NEXT_BATCH_PROMPT_PREFIX = "Next batch — targeting ";

type BatchTargetConfig = Pick<HudConfig, "repo" | "branch" | "targetBranch"> &
  Partial<Pick<HudConfig, "owner">>;
type BatchTargetState = Pick<HudState, "headOid"> &
  Partial<Pick<HudState, "targetHeadOid" | "targetHeadBranch">>;

function normalizeBranch(branch?: string): string {
  return (branch || "").trim().replace(/^refs\/heads\//i, "");
}

function resolveBatchTargetMeta(
  config: BatchTargetConfig,
  state: BatchTargetState,
): { repoLabel: string; branchLabel: string; activeHeadOid: string } {
  const branchLabel =
    normalizeBranch(config.targetBranch) ||
    normalizeBranch(config.branch) ||
    "main";
  const targetHeadOid = (state.targetHeadOid || "").trim();
  const targetHeadBranch = normalizeBranch(state.targetHeadBranch);
  const activeHeadOid =
    targetHeadOid && targetHeadBranch === branchLabel
      ? targetHeadOid
      : (state.headOid || "").trim();
  const repoLabel =
    formatFullRepoName(config.repo, config.owner || "") || config.repo;
  return { repoLabel, branchLabel, activeHeadOid };
}

/**
 * Builds the prompt that makes Gemini emit one integratable V2 batch payload:
 * one JSON block, one patches[] entry per file, and search anchors grounded in
 * the active RepoMix snapshot (or live target branch HEAD when targeting a branch).
 */
export function buildBatchFormulaPrompt(
  config: Pick<HudConfig, "repo" | "branch" | "targetBranch" | "includePaths"> &
    Partial<Pick<HudConfig, "owner" | "includeFiles">>,
  state: BatchTargetState,
): string {
  const { repoLabel, branchLabel, activeHeadOid } = resolveBatchTargetMeta(
    config,
    state,
  );
  const headLabel = activeHeadOid
    ? ` (base headOid: ${activeHeadOid.slice(0, 7)})`
    : "";
  const scopeLabel = config.includePaths?.length
    ? `\n- Active path scope: ${config.includePaths.join(", ")}`
    : "";
  const includeFilesLabel = config.includeFiles?.length
    ? `\n- Additional files (always include): ${config.includeFiles.join(", ")}`
    : "";

  return [
    `Output all code changes for this batch as a SINGLE atomic V2 GeminiPatchPayload JSON code block targeting ${repoLabel}@${branchLabel}${headLabel}.${scopeLabel}${includeFilesLabel}`,
    "Batch Integration Rules:",
    '1. Emit exactly ONE ```json block with top-level keys "commitMessage" and "patches" (do NOT include worker request fields like branch or expectedHeadOid).',
    '2. Consolidate edits so each file path appears at most ONCE in "patches":',
    ...V2_ACTION_SHAPE_LINES,
    `3. ${VERBATIM_ANCHOR_RULE}`,
    `4. ${PLACEHOLDER_BAN_RULE_STRICT}`,
    `5. ${PRESERVE_API_NO_UNION_REORDER_RULE}`,
  ].join("\n");
}

/**
 * Builds the 1-click post-COMMITTED handoff line grounded in the live target branch & HEAD OID.
 */
export function buildNextBatchPrompt(
  config: BatchTargetConfig,
  state: BatchTargetState,
): string {
  const { repoLabel, branchLabel, activeHeadOid } = resolveBatchTargetMeta(
    config,
    state,
  );
  const headLabel = activeHeadOid
    ? ` (base headOid: ${activeHeadOid.slice(0, 7)})`
    : "";
  return `${NEXT_BATCH_PROMPT_PREFIX}${repoLabel}@${branchLabel}${headLabel}`;
}

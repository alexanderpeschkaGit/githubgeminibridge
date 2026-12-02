import type { HudConfig, HudState } from '../types';
import {
  PLACEHOLDER_BAN_RULE_STRICT,
  PRESERVE_API_NO_UNION_REORDER_RULE,
  V2_ACTION_SHAPE_LINES,
  VERBATIM_ANCHOR_RULE,
} from '../../../../shared/promptContracts';

/**
 * Builds the prompt that makes Gemini emit one integratable V2 batch payload:
 * one JSON block, one patches[] entry per file, and search anchors grounded in
 * the active RepoMix snapshot.
 */
export function buildBatchFormulaPrompt(
  config: Pick<HudConfig, 'repo' | 'branch' | 'targetBranch' | 'includePaths'> & Partial<Pick<HudConfig, 'includeFiles'>>,
  state: Pick<HudState, 'headOid'>
): string {
  const branchLabel = config.targetBranch?.trim() || config.branch || 'main';
  const headLabel = state.headOid ? ` (base headOid: ${state.headOid.slice(0, 7)})` : '';
  const scopeLabel = config.includePaths?.length
    ? `\n- Active path scope: ${config.includePaths.join(', ')}`
    : '';
  const includeFilesLabel = config.includeFiles?.length
    ? `\n- Additional files (always include): ${config.includeFiles.join(', ')}`
    : '';

  return [
    `Output all code changes for this batch as a SINGLE atomic V2 GeminiPatchPayload JSON code block targeting ${config.repo}@${branchLabel}${headLabel}.${scopeLabel}${includeFilesLabel}`,
    'Batch Integration Rules:',
    '1. Emit exactly ONE ```json block with top-level keys "commitMessage" and "patches" (do NOT include worker request fields like branch or expectedHeadOid).',
    '2. Consolidate edits so each file path appears at most ONCE in "patches":',
    ...V2_ACTION_SHAPE_LINES,
    `3. ${VERBATIM_ANCHOR_RULE}`,
    `4. ${PLACEHOLDER_BAN_RULE_STRICT}`,
    `5. ${PRESERVE_API_NO_UNION_REORDER_RULE}`,
  ].join('\n');
}

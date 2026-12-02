import type { HudConfig, HudState } from '../types';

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
    '   - Existing files: { "path": "repo/relative/path.ts", "action": "modify", "blocks": [{ "search": "...", "replace": "..." }] }',
    '   - New files: { "path": "repo/relative/new.ts", "action": "create", "fullContent": "..." }',
    '   - Deleted files: { "path": "repo/relative/old.ts", "action": "delete" }',
    '3. Every "search" string MUST include 2-4 lines of unique verbatim surrounding context. You must extract this directly from the file system or snapshot using grep/read; never rely on your memory of the file.',
    '4. NEVER use placeholders ("// ... existing code ...", "/* rest unchanged */") or unclosed brackets/JSX tags.',
    '5. Preserve existing API/behavior: do not rename exports, reorder union types, or change function/type signatures unless explicitly required; prefer minimal, localized edits without reordering union types.',
  ].join('\n');
}

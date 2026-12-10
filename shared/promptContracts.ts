import type { GeminiPatchPayload } from "./types";

/**
 * Canonical V2 patch payload example shared across Mix instructions,
 * Self-Healing repair prompts, and documentation parity checks.
 */
export const CANONICAL_V2_PATCH_EXAMPLE: GeminiPatchPayload = {
  commitMessage: "feat: describe the change",
  patches: [
    {
      path: "src/example.ts",
      action: "modify",
      blocks: [
        {
          search: "export const oldValue = 1;",
          replace: "export const newValue = 2;",
        },
      ],
    },
    {
      path: "src/new-file.ts",
      action: "create",
      fullContent: "export const helper = () => true;\n",
    },
    {
      path: "src/obsolete.ts",
      action: "delete",
    },
  ],
};

/**
 * Formats the canonical V2 patch example deterministically.
 * Uses 1-line-per-patch compact mode for Mix Part-1 token efficiency,
 * or pretty-printed JSON for repair prompts and documentation.
 */
export function formatCanonicalV2PatchExampleJson(options?: {
  commitMessage?: string;
  compact?: boolean;
  indent?: number;
}): string {
  const payload: GeminiPatchPayload = {
    commitMessage:
      options?.commitMessage ?? CANONICAL_V2_PATCH_EXAMPLE.commitMessage,
    patches: CANONICAL_V2_PATCH_EXAMPLE.patches,
  };
  if (options?.compact) {
    const patchLines = payload.patches.map(
      (patch) => `    ${JSON.stringify(patch)}`,
    );
    return [
      "{",
      `  "commitMessage": ${JSON.stringify(payload.commitMessage)},`,
      '  "patches": [',
      patchLines.join(",\n"),
      "  ]",
      "}",
    ].join("\n");
  }
  return JSON.stringify(payload, null, options?.indent ?? 2);
}

export const PLACEHOLDER_BAN_EXAMPLES =
  '"// ... existing code ...", "/* rest unchanged */"';

export const PLACEHOLDER_BAN_EXAMPLES_EXTENDED =
  '"// ... existing code ...", "/* remaining code */", or "# ... existing code ..."';

export const PLACEHOLDER_BAN_RULE_SHORT = `Never use placeholders (e.g. ${PLACEHOLDER_BAN_EXAMPLES}).`;

export const PLACEHOLDER_BAN_RULE_STRICT = `NEVER use placeholders (${PLACEHOLDER_BAN_EXAMPLES}) or unclosed brackets/JSX tags.`;

export const VERBATIM_ANCHOR_RULE =
  'Every "search" string MUST include 2-4 lines of unique verbatim surrounding context. You must extract this directly from the file system or snapshot using grep/read; never rely on your memory of the file.';

export const PRESERVE_API_NO_UNION_REORDER_RULE =
  "Preserve existing API/behavior: do not rename exports, reorder union types, or change function/type signatures unless explicitly required; prefer minimal, localized edits without reordering union types.";

export const ANCHOR_CONTEXT_RULE_SELF_HEALING =
  "Anchor Context: Provide 2–4 lines of verbatim surrounding context in each search block copied directly from LIVE FILE GROUND TRUTH below so patches match unambiguously. Never reorder or alter union types in unmodified signature anchors.";

export const TRUNCATION_GUARD_RULE =
  "TRUNCATION GUARD: If a file targeted for modification is listed in the truncation_notice at the bottom of the file tree, you MUST actively read the file from disk or request its full contents before attempting to patch it.";

export const V2_PAYLOAD_ONLY_NOTE =
  "Prefer the V2 GeminiPatchPayload JSON format below. It is a payload only; worker request fields are supplied separately.";

export const V2_ACTIONS_SUMMARY =
  "For V2 modify operations, use blocks with exact search and replace strings; create operations use fullContent; delete operations need no content fields.";

export const V2_ACTION_SHAPE_LINES: readonly string[] = [
  '   - Existing files: { "path": "repo/relative/path.ts", "action": "modify", "blocks": [{ "search": "...", "replace": "..." }] }',
  '   - New files: { "path": "repo/relative/new.ts", "action": "create", "fullContent": "..." }',
  '   - Deleted files: { "path": "repo/relative/old.ts", "action": "delete" }',
];

export const V1_FALLBACK_LINES: readonly string[] = [
  "Keep the classic V1 Search/Replace block format as a separate fallback, not as a V2 JSON variant.",
  'V1 BLOCK LAYOUT: the "// filepath: relative/path.ext" line must be the FIRST line INSIDE the code block, above the SEARCH marker.',
  'V1 PATH PLACEMENT: never put the filename outside the code block. No markdown heading, no numbered list item such as "3. src/file.ts", and no path backticks above the block.',
  "V1 GRANULARITY: exactly one code block per file. A multi-file change needs one block per file, each carrying its own filepath header.",
  "V1 MARKERS: use the established SEARCH, separator, and REPLACE markers, each one alone on its own line.",
];

/**
 * Composes the XML-wrapped default RepoMix instructions without any raw `<`, `&`, or `]]>` inside the body.
 */
export function buildDefaultMixInstructions(): string {
  const compactExampleLines = formatCanonicalV2PatchExampleJson({
    compact: true,
  })
    .split("\n")
    .map((line) => `     ${line}`);
  const v1Lines = V1_FALLBACK_LINES.map((line, index) =>
    index === 0 ? `   - ${line}` : `     ${line}`,
  );

  return [
    "<instructions>",
    "# REPOSITORY CONTEXT AND PROTOCOL",
    "1. CONTEXT: The files below represent the authoritative codebase snapshot at commit headOid.",
    "2. MULTI-PART: If split across parts, all parts form the complete repository (Part 1 contains the master file_tree).",
    "3. READ-ONLY TASKS: If the user asks questions, explains logic, or reviews code: Answer naturally in the requested language. Do NOT emit patches.",
    "4. MODIFICATION TASKS: If and only if the user explicitly requests code changes, bugfixes, or new files:",
    "   - Never rewrite whole existing files.",
    `   - ${PLACEHOLDER_BAN_RULE_SHORT}`,
    `   - ${VERBATIM_ANCHOR_RULE}`,
    `   - ${V2_PAYLOAD_ONLY_NOTE}`,
    "     ```json",
    ...compactExampleLines,
    "     ```",
    `   - ${V2_ACTIONS_SUMMARY}`,
    ...v1Lines,
    `   - ${TRUNCATION_GUARD_RULE}`,
    "</instructions>",
  ].join("\n");
}

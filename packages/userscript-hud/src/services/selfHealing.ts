import type {
  LinterError,
  HudConfig,
  HudState,
  PatchFileContext,
} from "../types";
import { injectPromptText } from "../dom/injector";
import {
  ANCHOR_CONTEXT_RULE_SELF_HEALING,
  PLACEHOLDER_BAN_EXAMPLES_EXTENDED,
} from "../../../../shared/promptContracts";

/** Hard upper character budget for manual repair prompts. */
export const MAX_SELF_HEALING_PROMPT_CHARS = 24_000;

/** Canonical marker prefix for manual repair prompts (shared with composer replace-mode & harvester guards). */
export const REPAIR_PROMPT_HEADER_PREFIX =
  "#solve Linter & Preflight Repair Prompt";

export interface SelfHealingPromptOptions {
  targetFiles?: string[];
  targetBranch?: string;
  originalCommitMessage?: string;
  evaluatedBranch?: string;
  evaluatedHeadOid?: string;
  fileContexts?: PatchFileContext[];
  maxPromptChars?: number;
}

export interface ManualRepairInjectionResult {
  injected: boolean;
  nextRepairCount: number;
  prompt?: string;
  reason: string;
}

function stripTargetSnippetTail(message: string): string {
  return message
    .replace(
      /\s*Target snippet:(?:\r?\n| )[\s\S]*?(?=\s*\(Note: target branch\b|$)/i,
      "",
    )
    .trim();
}

function compactSingleSnippet(snippet?: string, maxChars = 140): string {
  if (!snippet) return "";
  const nonEmpty = snippet
    .replace(/\r\n/g, "\n")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  const preview = (
    nonEmpty.length > 0 ? nonEmpty.slice(0, 2) : [snippet.trim()]
  ).join(" / ");
  if (preview.length <= maxChars) return preview;
  return maxChars <= 3
    ? preview.slice(0, maxChars)
    : `${preview.slice(0, maxChars - 3)}...`;
}

function chooseMarkdownFence(content: string): string {
  let maxRun = 2;
  for (const run of content.match(/`+/g) || []) {
    if (run.length > maxRun) maxRun = run.length;
  }
  return "`".repeat(maxRun + 1);
}

function guessCodeLang(filePath: string): string {
  const ext = filePath.split(".").pop()?.toLowerCase() || "";
  const map: Record<string, string> = {
    ts: "ts",
    tsx: "tsx",
    js: "js",
    jsx: "jsx",
    mjs: "js",
    cjs: "js",
    json: "json",
    md: "md",
    css: "css",
    html: "html",
    yml: "yaml",
    yaml: "yaml",
  };
  return map[ext] || "";
}

function trimContentToBudget(content: string, maxChars: number): string {
  if (content.length <= maxChars) return content;
  const kept: string[] = [];
  let used = 0;
  for (const line of content.split("\n")) {
    const add = (kept.length > 0 ? 1 : 0) + line.length;
    if (used + add > maxChars) break;
    kept.push(line);
    used += add;
  }
  return kept.length > 0 ? kept.join("\n") : content.slice(0, maxChars);
}

function capGroupedErrorText(
  text: string,
  budget: number,
  totalErrors: number,
): string {
  if (text.length <= budget) return text;
  const lines = text.split("\n");
  const kept: string[] = [];
  let used = 0;
  for (const line of lines) {
    const add = (kept.length > 0 ? 1 : 0) + line.length;
    if (used + add > budget) break;
    kept.push(line);
    used += add;
  }
  const countKeptErrors = (list: string[]): number =>
    list.filter((line) => /^ {2}\d+\.\s/.test(line)).length;
  const markerFor = (keptErrors: number): string =>
    `\n... [${Math.max(0, totalErrors - keptErrors)} more error(s) omitted to preserve prompt budget]`;

  if (markerFor(0).length > budget) return "";
  let keptErrors = countKeptErrors(kept);
  while (
    kept.length > 0 &&
    kept.join("\n").length + markerFor(keptErrors).length > budget
  ) {
    kept.pop();
    keptErrors = countKeptErrors(kept);
  }
  return `${kept.join("\n")}${markerFor(keptErrors)}`;
}

const MAX_PATH_LIST_ITEMS = 40;
const MAX_PATH_LIST_CHARS = 1_200;
const MIN_ERROR_BUDGET = 400;

function formatPathList(paths: string[]): string {
  if (paths.length === 0) return "";
  const joined = paths.join(", ");
  if (
    paths.length <= MAX_PATH_LIST_ITEMS &&
    joined.length <= MAX_PATH_LIST_CHARS
  )
    return joined;
  const kept: string[] = [];
  let used = 0;
  for (const item of paths.slice(0, MAX_PATH_LIST_ITEMS)) {
    const add = (kept.length > 0 ? 2 : 0) + item.length;
    if (kept.length > 0 && used + add > MAX_PATH_LIST_CHARS) break;
    kept.push(item);
    used += add;
  }
  const omitted = paths.length - kept.length;
  const suffix = omitted > 0 ? `, ... (+${omitted} more)` : "";
  const joinedKept = kept.join(", ");
  if (joinedKept.length + suffix.length <= MAX_PATH_LIST_CHARS)
    return `${joinedKept}${suffix}`;
  const room = Math.max(0, MAX_PATH_LIST_CHARS - suffix.length - 3);
  return `${joinedKept.slice(0, room)}...${suffix}`;
}

function formatGroupedErrors(errors: LinterError[]): {
  groupedText: string;
  errorsByFile: Map<string, LinterError[]>;
} {
  const errorsByFile = new Map<string, LinterError[]>();
  for (const err of errors) {
    const key = err.file || "(unknown)";
    const list = errorsByFile.get(key);
    if (list) list.push(err);
    else errorsByFile.set(key, [err]);
  }
  if (errorsByFile.size === 0)
    return { groupedText: "(none reported)", errorsByFile };

  const sections: string[] = [];
  for (const [file, fileErrors] of errorsByFile.entries()) {
    const lines = [`- ${file} (${fileErrors.length}):`];
    fileErrors.forEach((err, idx) => {
      const loc = err.line
        ? err.column
          ? `:${err.line}:${err.column}`
          : `:${err.line}`
        : "";
      const blockLabel =
        typeof err.blockIndex === "number"
          ? typeof err.blockCount === "number"
            ? `[Block ${err.blockIndex}/${err.blockCount}] `
            : `[Block ${err.blockIndex}] `
          : "";
      const cleanMessage = stripTargetSnippetTail(err.message || "");
      const hintLine = err.matchHint ? `\n     Hint: ${err.matchHint}` : "";
      const compact = compactSingleSnippet(err.codeSnippet);
      const snippetLine =
        compact && !cleanMessage.includes(compact)
          ? `\n     Snippet: ${compact}`
          : "";
      lines.push(
        `  ${idx + 1}. [${err.stage}] ${blockLabel}${file}${loc} — ${cleanMessage}${hintLine}${snippetLine}`,
      );
    });
    sections.push(lines.join("\n"));
  }
  return { groupedText: sections.join("\n"), errorsByFile };
}

function renderContextList(
  fileContexts: PatchFileContext[],
  header: string,
  remainingBudget: number,
): string {
  if (
    fileContexts.length === 0 ||
    remainingBudget < 160 ||
    header.length >= remainingBudget
  )
    return "";

  const parts: string[] = [header];
  let used = header.length;

  for (const ctx of fileContexts) {
    const scopeLabel = !ctx.truncated
      ? `(full file, ${ctx.totalLines} lines)`
      : `(excerpt lines ${ctx.lineStart ?? 1}-${ctx.lineEnd ?? ctx.totalLines} of ${ctx.totalLines})`;
    const title = `### ${ctx.path} ${scopeLabel}\n`;
    const fence = chooseMarkdownFence(ctx.content);
    const openFence = `${fence}${guessCodeLang(ctx.path)}\n`;
    const closeFence = `\n${fence}\n`;
    const avail =
      remainingBudget -
      used -
      (title.length + openFence.length + closeFence.length);
    if (avail < 80) break;

    const body =
      ctx.content.length <= avail
        ? ctx.content
        : trimContentToBudget(ctx.content, avail);
    if (!body) break;
    const finalTitle =
      body.length < ctx.content.length && !ctx.truncated
        ? `### ${ctx.path} (trimmed to prompt budget, ${ctx.totalLines} total lines)\n`
        : title;
    const block = `${finalTitle}${openFence}${body}${closeFence}`;
    if (used + block.length > remainingBudget) break;
    parts.push(block);
    used += block.length;
  }
  return parts.length > 1 ? parts.join("") : "";
}

function buildGroundTruthSection(
  liveContexts: PatchFileContext[],
  postPatchContexts: PatchFileContext[],
  effectiveBranch: string,
  effectiveHeadOid: string,
  remainingBudget: number,
): string {
  const liveHeader = `\nLIVE FILE GROUND TRUTH (branch "${effectiveBranch}" @ ${effectiveHeadOid}, copy-paste verbatim for "search" anchors):\n`;
  const liveSection = renderContextList(
    liveContexts,
    liveHeader,
    remainingBudget,
  );
  const postHeader = `\nREJECTED POST-PATCH RESULT (uncommitted in-memory output where preflight failed — inspect to fix syntax/rule errors; NEVER copy "search" anchors from this section for existing files):\n`;
  const postSection = renderContextList(
    postPatchContexts,
    postHeader,
    remainingBudget - liveSection.length,
  );
  return `${liveSection}${postSection}`;
}

/** Builds a structured manual #solve repair prompt with live ground truth and batch retention info. */
export function buildSelfHealingPrompt(
  errors: LinterError[],
  repo: string,
  branch: string,
  headOid: string,
  retryAttempt: number,
  options?: SelfHealingPromptOptions,
): string {
  const effectiveBranch =
    options?.evaluatedBranch?.trim() || options?.targetBranch?.trim() || branch;
  const effectiveHeadOid =
    options?.evaluatedHeadOid?.trim() || headOid || "(unknown)";
  const targetFiles = (options?.targetFiles || []).filter(Boolean);
  const targetFilesStr =
    targetFiles.length > 0
      ? formatPathList(targetFiles)
      : "(resolve all affected files from errors below)";

  const { groupedText, errorsByFile } = formatGroupedErrors(errors);
  const errorFiles = Array.from(errorsByFile.keys());
  const errorFileSet = new Set(errorFiles);
  const validFiles = targetFiles.filter((file) => !errorFileSet.has(file));

  const batchBreakdownSection =
    validFiles.length > 0
      ? `\nWhole-Batch Status Breakdown:\n- Files With Errors (${errorFiles.length}): ${formatPathList(errorFiles)}\n- Already Valid Files (keep intact in your single consolidated replacement JSON — nothing was committed) (${validFiles.length}): ${formatPathList(validFiles)}\n`
      : "";

  const contexts = options?.fileContexts || [];
  const liveContexts = contexts.filter((ctx) => ctx.source !== "post_patch");
  const postPatchContexts = contexts.filter(
    (ctx) => ctx.source === "post_patch",
  );
  const fullContextPaths = new Set(
    liveContexts.filter((ctx) => !ctx.truncated).map((ctx) => ctx.path),
  );
  const fullContentEligible = errorFiles.filter((file) => {
    if (!fullContextPaths.has(file)) return false;
    const searchErrCount = (errorsByFile.get(file) || []).filter(
      (e) => e.stage === "SEARCH_REPLACE",
    ).length;
    return searchErrCount >= 3 || retryAttempt >= 2;
  });
  const escalationInstruction =
    fullContentEligible.length > 0
      ? `\n5. Escalation Permitted: For ${fullContentEligible.join(", ")} (full live file provided below), you may use "action": "modify" with complete "fullContent" (100% verbatim file with fixes, zero placeholders) instead of fragile search/replace blocks.`
      : "";
  const hasSyntaxOrPostPatch =
    postPatchContexts.length > 0 ||
    errors.some((e) => e.stage === "OXC_SYNTAX");
  const syntaxInstruction = hasSyntaxOrPostPatch
    ? `\n${fullContentEligible.length > 0 ? "6" : "5"}. Syntax & Ground-Truth Rule: Nothing was committed; "search" anchors for existing files MUST come verbatim from LIVE FILE GROUND TRUTH (never from REJECTED POST-PATCH RESULT). For any "(Opened at line X, col Y)" bracket mismatch, inspect the full opening-to-closing span.`
    : "";

  const commitMessage =
    options?.originalCommitMessage?.trim() ||
    `fix: resolve preflight linter errors (repair #${retryAttempt})`;

  const maxChars =
    options?.maxPromptChars && options.maxPromptChars > 0
      ? options.maxPromptChars
      : MAX_SELF_HEALING_PROMPT_CHARS;

  const renderPromptHeader = (
    scopeStr: string,
    breakdownSection: string,
  ): string => `${REPAIR_PROMPT_HEADER_PREFIX} (Repair #${retryAttempt})

The previous patch for repository "${repo}" on branch "${effectiveBranch}" was rejected during preflight validation.
Evaluated HEAD commit: "${effectiveHeadOid}".
Target Files in Scope: ${scopeStr}
${breakdownSection}
Aggregated Preflight & Snippet Errors (${errors.length}):
`;
  const promptInstructions = `

Fix Instructions:
1. Fix ALL listed syntax, missing-path, and rule errors across all affected files in a single cohesive response, keeping any already-valid files intact in the consolidated batch.
2. Hard Guardrail: NEVER use placeholder comments like ${PLACEHOLDER_BAN_EXAMPLES_EXTENDED}. Always provide complete search/replace blocks or full file content.
3. ${ANCHOR_CONTEXT_RULE_SELF_HEALING}
4. Output Format: Emit exactly ONE directly importable Markdown/JSON patch block (\`\`\`json or \`\`\`md) containing a single valid GeminiPatchPayload JSON object (payload only — do NOT include worker fields like "branch" or "expectedHeadOid"). Every patch in "patches" MUST include an exact repo-relative "path" (e.g. "src/App.tsx") and at most one entry per file ("modify" requires "blocks", "create" requires "fullContent" — never "content", "delete" takes no content fields):
   - Top-level keys: "commitMessage" (use ${JSON.stringify(commitMessage)}) and "patches" (array of file operations).
   - Operations: "action": "modify" with "blocks" of { "search": "...", "replace": "..." }; "action": "create" with "fullContent" (never "content"); "action": "delete" with no content fields.${escalationInstruction}${syntaxInstruction}
`;

  const headerBudget = maxChars - MIN_ERROR_BUDGET;
  const minimalScope =
    targetFiles.length > 0
      ? `${targetFiles.length} files (first: ${targetFiles[0]}, last: ${targetFiles[targetFiles.length - 1]})`
      : "(resolve all affected files from errors below)";
  let promptHeader = renderPromptHeader(targetFilesStr, batchBreakdownSection);
  if (promptHeader.length + promptInstructions.length > headerBudget) {
    promptHeader = renderPromptHeader(targetFilesStr, "");
  }
  if (promptHeader.length + promptInstructions.length > headerBudget) {
    promptHeader = renderPromptHeader(minimalScope, "");
  }

  const errorBudget = Math.max(
    0,
    maxChars - promptHeader.length - promptInstructions.length,
  );
  const budgetedErrors = capGroupedErrorText(
    groupedText,
    errorBudget,
    errors.length,
  );
  const corePrompt = `${promptHeader}${budgetedErrors}${promptInstructions}`;

  const groundTruth = buildGroundTruthSection(
    liveContexts,
    postPatchContexts,
    effectiveBranch,
    effectiveHeadOid,
    maxChars - corePrompt.length,
  );
  const fullPrompt = `${corePrompt}${groundTruth}`;
  if (fullPrompt.length <= maxChars) return fullPrompt;
  const groundTruthBudget = Math.max(0, maxChars - corePrompt.length);
  const capped = `${corePrompt}${groundTruth.slice(0, groundTruthBudget)}`;
  return capped.length <= maxChars ? capped : capped.slice(0, maxChars);
}

/** Builds and inserts a manual-only repair prompt into the chat composer (never auto-submits). */
export function injectManualRepairPrompt(
  errors: LinterError[],
  cfg: HudConfig,
  state: HudState,
  options?: SelfHealingPromptOptions,
): ManualRepairInjectionResult {
  if (!Array.isArray(errors) || errors.length === 0) {
    return {
      injected: false,
      nextRepairCount: state.retryCount || 0,
      reason: "NO_ERRORS_REPORTED",
    };
  }

  const nextRepairCount = (state.retryCount || 0) + 1;
  const prompt = buildSelfHealingPrompt(
    errors,
    cfg.repo,
    cfg.branch,
    state.headOid,
    nextRepairCount,
    {
      targetFiles: options?.targetFiles ?? state.lastRepairMeta?.targetFiles,
      targetBranch:
        options?.targetBranch ?? (cfg.targetBranch?.trim() || undefined),
      originalCommitMessage:
        options?.originalCommitMessage ?? state.lastRepairMeta?.commitMessage,
      evaluatedBranch:
        options?.evaluatedBranch ?? state.lastRepairMeta?.evaluatedBranch,
      evaluatedHeadOid:
        options?.evaluatedHeadOid ?? state.lastRepairMeta?.evaluatedHeadOid,
      fileContexts: options?.fileContexts ?? state.lastFileContexts,
      maxPromptChars: options?.maxPromptChars,
    },
  );

  // Explicit === false check supports void test stubs while failing cleanly when prompt input is missing.
  if (
    injectPromptText(prompt, false, {
      replacePrefix: REPAIR_PROMPT_HEADER_PREFIX,
    }) === false
  ) {
    return {
      injected: false,
      nextRepairCount: state.retryCount || 0,
      prompt,
      reason: "PROMPT_INPUT_NOT_FOUND",
    };
  }
  return {
    injected: true,
    nextRepairCount,
    prompt,
    reason: "MANUAL_REPAIR_INJECTED",
  };
}

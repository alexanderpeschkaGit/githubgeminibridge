import type { GeminiPatchPayload, LinterError } from "../types";

export const MAX_FORBID_PATTERNS = 25;
export const MAX_FORBID_PATTERN_LENGTH = 200;
export const MAX_REQUIRE_EXPORTS_SYMBOLS = 50;
const JS_IDENTIFIER_RE = /^[$A-Z_a-z][$\w]*$/;

function escapeRegexLiteral(input: string): string {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function hasNestedQuantifier(pattern: string): boolean {
  const groupHasQuantifier: boolean[] = [];
  let inCharClass = false;
  let escaped = false;
  let prevWasQuantifier = false;

  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i];
    if (escaped) {
      escaped = false;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === "\\") {
      escaped = true;
      prevWasQuantifier = false;
      continue;
    }
    if (inCharClass) {
      if (ch === "]") inCharClass = false;
      continue;
    }
    if (ch === "[") {
      inCharClass = true;
      prevWasQuantifier = false;
      continue;
    }
    if (ch === "(") {
      groupHasQuantifier.push(false);
      prevWasQuantifier = false;
      continue;
    }
    if (ch === ")") {
      const innerHasQuant = groupHasQuantifier.pop() ?? false;
      const next = pattern[i + 1];
      const groupQuantified =
        next === "+" ||
        next === "*" ||
        (next === "{" && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(i + 1)));
      if (innerHasQuant && groupQuantified) return true;
      if ((innerHasQuant || groupQuantified) && groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      }
      prevWasQuantifier = false;
      continue;
    }
    if (ch === "?" && prevWasQuantifier) continue;
    const isBraceQuant =
      ch === "{" && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(i));
    if (ch === "+" || ch === "*" || isBraceQuant) {
      if (prevWasQuantifier) return true;
      if (groupHasQuantifier.length > 0)
        groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      if (isBraceQuant) {
        const closeIdx = pattern.indexOf("}", i);
        if (closeIdx !== -1) i = closeIdx;
      }
      prevWasQuantifier = true;
      continue;
    }
    prevWasQuantifier = false;
  }
  return false;
}

/**
 * Evaluates custom preflight rules without failing fast.
 * Verifies forbidPatterns and requireExports across all resulting files
 * and emits explicit CUSTOM_RULE diagnostics when rule caps are exceeded.
 */
export function runBuiltinPreflightRules(
  files: { path: string; content: string }[],
  preflight?: GeminiPatchPayload["preflight"],
): LinterError[] {
  const errors: LinterError[] = [];
  if (!preflight) {
    return errors;
  }

  // 1. forbidPatterns
  if (
    Array.isArray(preflight.forbidPatterns) &&
    preflight.forbidPatterns.length > 0
  ) {
    if (preflight.forbidPatterns.length > MAX_FORBID_PATTERNS) {
      errors.push({
        file: "preflight.forbidPatterns",
        stage: "CUSTOM_RULE",
        message: `Too many forbidPatterns (${preflight.forbidPatterns.length}); maximum is ${MAX_FORBID_PATTERNS}. Only the first ${MAX_FORBID_PATTERNS} patterns were evaluated.`,
      });
    }
    const patterns = preflight.forbidPatterns.slice(0, MAX_FORBID_PATTERNS);
    const fileLines = files.map((file) => ({
      path: file.path,
      lines: file.content.split("\n"),
    }));
    for (const pat of patterns) {
      if (typeof pat !== "string" || pat.length === 0) {
        continue;
      }
      if (pat.length > MAX_FORBID_PATTERN_LENGTH) {
        errors.push({
          file: "preflight.forbidPatterns",
          stage: "CUSTOM_RULE",
          message: `Forbidden pattern exceeds maximum length (${MAX_FORBID_PATTERN_LENGTH} chars).`,
        });
        continue;
      }
      if (hasNestedQuantifier(pat)) {
        errors.push({
          file: "preflight.forbidPatterns",
          stage: "CUSTOM_RULE",
          message: `Unsafe forbidden pattern "${pat}" rejected (nested or repeated quantifier).`,
        });
        continue;
      }
      let rx: RegExp;
      try {
        rx = new RegExp(pat);
      } catch {
        errors.push({
          file: "preflight.forbidPatterns",
          stage: "CUSTOM_RULE",
          message: `Invalid forbidden pattern regex "${pat}".`,
        });
        continue;
      }
      for (const file of fileLines) {
        for (let i = 0; i < file.lines.length; i++) {
          const line = file.lines[i];
          if (rx.test(line)) {
            errors.push({
              file: file.path,
              stage: "CUSTOM_RULE",
              line: i + 1,
              message: `Forbidden pattern "${pat}" detected.`,
              codeSnippet: line.trim(),
            });
          }
        }
      }
    }
  }

  // 2. requireExports
  if (
    preflight.requireExports &&
    typeof preflight.requireExports === "object"
  ) {
    for (const [requiredPath, rawSymbols] of Object.entries(
      preflight.requireExports,
    )) {
      if (!Array.isArray(rawSymbols)) {
        continue;
      }
      if (rawSymbols.length > MAX_REQUIRE_EXPORTS_SYMBOLS) {
        errors.push({
          file: requiredPath,
          stage: "CUSTOM_RULE",
          message: `Too many requireExports symbols for "${requiredPath}" (${rawSymbols.length}); maximum is ${MAX_REQUIRE_EXPORTS_SYMBOLS}. Only the first ${MAX_REQUIRE_EXPORTS_SYMBOLS} symbols were evaluated.`,
        });
      }
      const symbols = rawSymbols.slice(0, MAX_REQUIRE_EXPORTS_SYMBOLS);
      const targetFile = files.find((f) => f.path === requiredPath);
      if (!targetFile) {
        for (const symbol of symbols) {
          errors.push({
            file: requiredPath,
            stage: "CUSTOM_RULE",
            message: `Required export "${symbol}" missing because file "${requiredPath}" was not found among modified files.`,
          });
        }
        continue;
      }

      for (const symbol of symbols) {
        if (typeof symbol !== "string" || !JS_IDENTIFIER_RE.test(symbol)) {
          errors.push({
            file: requiredPath,
            stage: "CUSTOM_RULE",
            message: `Invalid export symbol "${String(symbol)}" in requireExports for "${requiredPath}".`,
          });
          continue;
        }
        const safeSymbol = escapeRegexLiteral(symbol);
        let exportRegex: RegExp;
        try {
          exportRegex = new RegExp(
            `(?:export\\s+(?:default\\s+)?(?:const|let|var|function|class|interface|type|enum|async\\s+function)\\s+${safeSymbol}(?![$\\w])|export\\s*\\{[^}]*(?<![$\\w])${safeSymbol}(?![$\\w])[^}]*\\}|export\\s*\\*\\s*as\\s+${safeSymbol}(?![$\\w]))`,
          );
        } catch {
          errors.push({
            file: requiredPath,
            stage: "CUSTOM_RULE",
            message: `Failed to compile export check for symbol "${symbol}" in "${requiredPath}".`,
          });
          continue;
        }
        if (!exportRegex.test(targetFile.content)) {
          errors.push({
            file: requiredPath,
            stage: "CUSTOM_RULE",
            message: `Required export "${symbol}" missing in "${requiredPath}".`,
          });
        }
      }
    }
  }

  return errors;
}

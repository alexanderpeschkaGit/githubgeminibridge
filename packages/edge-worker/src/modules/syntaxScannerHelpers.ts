import type { LinterError } from "../types";

/**
 * Optional pluggable OXC WASM parser interface.
 */
export type OxcWasmParser = (
  filename: string,
  sourceText: string,
) => Promise<{ errors?: any[] } | any> | { errors?: any[] } | any;

export type OxcWasmParserFn = OxcWasmParser;

let registeredOxcParser: OxcWasmParser | null = null;

/**
 * Registers an optional WASM-based oxc-parser hook for high-fidelity AST checks.
 */
export function registerOxcWasmParser(parser: OxcWasmParser | null): void {
  registeredOxcParser = parser;
}

/**
 * Supported file extensions for syntax validation.
 */
export const SUPPORTED_EXTENSIONS = [
  ".ts",
  ".tsx",
  ".js",
  ".jsx",
  ".mjs",
  ".cjs",
  ".json",
];

export const REGEX_PRECEDING_KEYWORDS = new Set([
  "return",
  "throw",
  "case",
  "in",
  "typeof",
  "void",
  "delete",
  "await",
  "yield",
  "else",
  "do",
  "new",
]);

export interface BracketEntry {
  char: "(" | "[" | "{" | "${";
  line: number;
  col: number;
  forHead?: boolean;
}

export type SyntaxLexerState =
  | "CODE"
  | "SINGLE_QUOTE"
  | "DOUBLE_QUOTE"
  | "TEMPLATE"
  | "BLOCK_COMMENT"
  | "LINE_COMMENT"
  | "REGEX";

/**
 * Validates JSON files via JSON.parse.
 */
export function validateJson(
  filePath: string,
  content: string,
  getSnippet: (l: number) => string,
): LinterError[] {
  try {
    JSON.parse(content);
    return [];
  } catch (err: any) {
    const msg = err.message || "Invalid JSON";
    let line = 1;
    let col = 1;
    const posMatch = msg.match(/at position (\d+)/i);
    if (posMatch) {
      const pos = parseInt(posMatch[1], 10);
      const prefixLines = content.slice(0, pos).split("\n");
      line = prefixLines.length;
      col = prefixLines[prefixLines.length - 1].length + 1;
    } else {
      const lcMatch = msg.match(/line (\d+).*?column (\d+)/i);
      if (lcMatch) {
        line = parseInt(lcMatch[1], 10);
        col = parseInt(lcMatch[2], 10);
      }
    }
    return [
      {
        file: filePath,
        stage: "OXC_SYNTAX",
        line,
        column: col,
        message: `JSON SyntaxError: ${msg}`,
        codeSnippet: getSnippet(line),
      },
    ];
  }
}

/**
 * Runs optional OXC WASM parser if registered.
 */
export async function runOxcWasm(
  filePath: string,
  content: string,
  getSnippet: (l: number) => string,
): Promise<LinterError[] | null> {
  if (!registeredOxcParser) return null;
  try {
    const res = await registeredOxcParser(filePath, content);
    if (res && Array.isArray(res.errors) && res.errors.length > 0) {
      return res.errors.map((err: any) => ({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: err.line || 1,
        column: err.column || 1,
        message: `OXC SyntaxError: ${err.message || String(err)}`,
        codeSnippet: err.line ? getSnippet(err.line) : undefined,
      }));
    }
    return [];
  } catch (oxcErr: any) {
    return [
      {
        file: filePath,
        stage: "OXC_SYNTAX",
        line: 1,
        column: 1,
        message: `OXC Parser failure: ${oxcErr.message || String(oxcErr)}`,
        codeSnippet: getSnippet(1),
      },
    ];
  }
}

/**
 * Collects end-of-file unterminated token diagnostics and any unclosed brackets remaining on the stack.
 */
export function collectEofAndBracketDiagnostics(
  filePath: string,
  state: SyntaxLexerState,
  stringStartLine: number,
  stringStartCol: number,
  bracketStack: BracketEntry[],
  getSnippet: (l: number) => string,
  targetErrors?: LinterError[],
): LinterError[] {
  const errors = targetErrors ?? [];
  if (state === "BLOCK_COMMENT") {
    errors.push({
      file: filePath,
      stage: "OXC_SYNTAX",
      line: stringStartLine,
      column: stringStartCol,
      message: 'Unterminated multi-line comment ("/* ... */").',
      codeSnippet: getSnippet(stringStartLine),
    });
  } else if (state === "TEMPLATE") {
    errors.push({
      file: filePath,
      stage: "OXC_SYNTAX",
      line: stringStartLine,
      column: stringStartCol,
      message: 'Unterminated template literal ("`...`").',
      codeSnippet: getSnippet(stringStartLine),
    });
  } else if (state === "SINGLE_QUOTE" || state === "DOUBLE_QUOTE") {
    errors.push({
      file: filePath,
      stage: "OXC_SYNTAX",
      line: stringStartLine,
      column: stringStartCol,
      message: `Unterminated string literal (${state === "SINGLE_QUOTE" ? "'" : '"'}).`,
      codeSnippet: getSnippet(stringStartLine),
    });
  }

  while (bracketStack.length > 0) {
    const unclosed = bracketStack.pop()!;
    const name =
      unclosed.char === "("
        ? "parenthesis '('"
        : unclosed.char === "["
          ? "bracket '['"
          : unclosed.char === "${"
            ? "template expression '${'"
            : "brace '{'";
    errors.push({
      file: filePath,
      stage: "OXC_SYNTAX",
      line: unclosed.line,
      column: unclosed.col,
      message: `Unclosed ${name} opened at line ${unclosed.line}, column ${unclosed.col}.`,
      codeSnippet: getSnippet(unclosed.line),
    });
  }
  return errors;
}

export function handleClosingBracket(
  ch: ")" | "]" | "}",
  filePath: string,
  currentLine: number,
  currentCol: number,
  bracketStack: BracketEntry[],
  forHeadDepth: number,
  state: SyntaxLexerState,
  getSnippet: (l: number) => string,
  errors: LinterError[],
): { forHeadDepth: number; state: SyntaxLexerState } {
  const top = bracketStack.pop();
  if (ch === ")") {
    if (top && top.forHead && forHeadDepth > 0) forHeadDepth--;
    if (!top) {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: "Unexpected closing parenthesis ')' with no matching '('.",
        codeSnippet: getSnippet(currentLine),
      });
    } else if (top.char !== "(") {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: `Mismatched bracket: expected '${top.char === "{" ? "}" : top.char === "[" ? "]" : "}"}' but found ')'. (Opened at line ${top.line}, col ${top.col})`,
        codeSnippet: getSnippet(currentLine),
      });
    }
  } else if (ch === "]") {
    if (!top) {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: "Unexpected closing bracket ']' with no matching '['.",
        codeSnippet: getSnippet(currentLine),
      });
    } else if (top.char !== "[") {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: `Mismatched bracket: expected '${top.char === "{" ? "}" : top.char === "(" ? ")" : "}"}' but found ']'. (Opened at line ${top.line}, col ${top.col})`,
        codeSnippet: getSnippet(currentLine),
      });
    }
  } else {
    if (!top) {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: "Unexpected closing brace '}' with no matching '{'.",
        codeSnippet: getSnippet(currentLine),
      });
    } else if (top.char === "${") {
      state = "TEMPLATE";
    } else if (top.char !== "{") {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: `Mismatched bracket: expected '${top.char === "(" ? ")" : "]"}' but found '}'. (Opened at line ${top.line}, col ${top.col})`,
        codeSnippet: getSnippet(currentLine),
      });
    }
  }
  return { forHeadDepth, state };
}

export const appendEofAndBracketDiagnostics = collectEofAndBracketDiagnostics;

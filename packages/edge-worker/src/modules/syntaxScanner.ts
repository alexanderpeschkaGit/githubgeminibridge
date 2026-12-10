import type { LinterError } from "../types";
import {
  type BracketEntry,
  type SyntaxLexerState,
  SUPPORTED_EXTENSIONS,
  REGEX_PRECEDING_KEYWORDS,
  validateJson,
  runOxcWasm,
  handleClosingBracket,
  collectEofAndBracketDiagnostics,
} from "./syntaxScannerHelpers";

export * from "./syntaxScannerHelpers";

/**
 * Lexical and structural syntax validation running in < 5 ms in Cloudflare Workers and Node.js.
 * Non-Fail-Fast: accumulates all detected syntax errors across the file.
 */
export async function validateSyntaxInWorker(
  filePath: string,
  content: string,
): Promise<LinterError[]> {
  const ext = filePath.includes(".")
    ? filePath.slice(filePath.lastIndexOf(".")).toLowerCase()
    : "";
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    return [];
  }

  const errors: LinterError[] = [];
  const lines = content.split("\n");
  const getSnippet = (lineNum: number) => {
    const idx = lineNum - 1;
    return idx >= 0 && idx < lines.length ? lines[idx].trim() : "";
  };

  // 1. JSON file validation via JSON.parse
  if (ext === ".json") {
    return validateJson(filePath, content, getSnippet);
  }

  // 2. Optional registered OXC WASM Parser Hook
  const oxcErrors = await runOxcWasm(filePath, content, getSnippet);
  if (oxcErrors) {
    return oxcErrors;
  }

  // 3. Fast In-Worker Lexer and Bracket/Conflict-Marker Verifier
  const allowsJsx =
    ext === ".tsx" ||
    ext === ".jsx" ||
    ext === ".js" ||
    ext === ".mjs" ||
    ext === ".cjs";
  let currentLine = 1;
  let currentCol = 1;
  const bracketStack: BracketEntry[] = [];
  let state:
    | "CODE"
    | "SINGLE_QUOTE"
    | "DOUBLE_QUOTE"
    | "TEMPLATE"
    | "BLOCK_COMMENT"
    | "LINE_COMMENT"
    | "REGEX" = "CODE";
  let stringStartLine = 1;
  let stringStartCol = 1;
  let lastNonWhitespaceChar = "";
  let inRegexCharClass = false;
  let lastTokenWasString = false;
  let lastStringLine = 0;
  let lastWord = "";
  let previousWord = "";
  let lastWordPrecededByDot = false;
  let forHeadDepth = 0;
  let inIdentifier = false;
  let lastBangWasPostfix = false;
  let lastWasArrow = false;

  const clearWordAndFlags = (nextChar: string) => {
    lastNonWhitespaceChar = nextChar;
    lastWord = "";
    lastWordPrecededByDot = false;
    inIdentifier = false;
    lastBangWasPostfix = false;
    lastWasArrow = false;
  };

  const len = content.length;
  let i = 0;

  while (i < len) {
    const ch = content[i];
    const nextCh = i + 1 < len ? content[i + 1] : "";

    // Check merge conflict markers at the start of a line
    if (currentCol === 1 && (ch === "<" || ch === "=" || ch === ">")) {
      const restOfLine = content.slice(i, i + 10);
      if (
        restOfLine.startsWith("<<<<<<<") ||
        restOfLine.startsWith("=======") ||
        restOfLine.startsWith(">>>>>>>")
      ) {
        const marker = restOfLine.slice(0, 7);
        errors.push({
          file: filePath,
          stage: "OXC_SYNTAX",
          line: currentLine,
          column: currentCol,
          message: `Git merge conflict marker detected ("${marker}"). Resolve all conflict markers before committing.`,
          codeSnippet: getSnippet(currentLine),
        });
      }
    }

    if (state === "LINE_COMMENT") {
      if (ch === "\n") {
        state = "CODE";
        currentLine++;
        currentCol = 1;
      } else {
        currentCol++;
      }
      i++;
      continue;
    }

    if (state === "BLOCK_COMMENT") {
      if (ch === "*" && nextCh === "/") {
        state = "CODE";
        i += 2;
        currentCol += 2;
        continue;
      }
      if (ch === "\n") {
        currentLine++;
        currentCol = 1;
      } else {
        currentCol++;
      }
      i++;
      continue;
    }

    if (state === "SINGLE_QUOTE" || state === "DOUBLE_QUOTE") {
      const quoteChar = state === "SINGLE_QUOTE" ? "'" : '"';
      if (ch === "\\") {
        i += 2;
        currentCol += 2;
        continue;
      }
      if (ch === quoteChar) {
        state = "CODE";
        clearWordAndFlags(quoteChar);
        lastTokenWasString = true;
        lastStringLine = currentLine;
        i++;
        currentCol++;
        continue;
      }
      if (ch === "\n") {
        errors.push({
          file: filePath,
          stage: "OXC_SYNTAX",
          line: stringStartLine,
          column: stringStartCol,
          message: `Unterminated ${state === "SINGLE_QUOTE" ? "single" : "double"}-quoted string literal.`,
          codeSnippet: getSnippet(stringStartLine),
        });
        state = "CODE";
        inIdentifier = false;
        currentLine++;
        currentCol = 1;
        i++;
        continue;
      }
      currentCol++;
      i++;
      continue;
    }

    if (state === "TEMPLATE") {
      if (ch === "\\") {
        i += 2;
        currentCol += 2;
        continue;
      }
      if (ch === "$" && nextCh === "{") {
        bracketStack.push({ char: "${", line: currentLine, col: currentCol });
        clearWordAndFlags("{");
        state = "CODE";
        i += 2;
        currentCol += 2;
        continue;
      }
      if (ch === "`") {
        state = "CODE";
        clearWordAndFlags("`");
        i++;
        currentCol++;
        continue;
      }
      if (ch === "\n") {
        currentLine++;
        currentCol = 1;
      } else {
        currentCol++;
      }
      i++;
      continue;
    }

    if (state === "REGEX") {
      if (ch === "\\") {
        i += 2;
        currentCol += 2;
        continue;
      }
      if (ch === "[" && !inRegexCharClass) {
        inRegexCharClass = true;
        i++;
        currentCol++;
        continue;
      }
      if (ch === "]" && inRegexCharClass) {
        inRegexCharClass = false;
        i++;
        currentCol++;
        continue;
      }
      if (ch === "/" && !inRegexCharClass) {
        state = "CODE";
        clearWordAndFlags("/");
        i++;
        currentCol++;
        while (i < len && /[a-z]/i.test(content[i])) {
          i++;
          currentCol++;
        }
        continue;
      }
      if (ch === "\n") {
        errors.push({
          file: filePath,
          stage: "OXC_SYNTAX",
          line: stringStartLine,
          column: stringStartCol,
          message: "Unterminated regular expression literal.",
          codeSnippet: getSnippet(stringStartLine),
        });
        state = "CODE";
        inIdentifier = false;
        currentLine++;
        currentCol = 1;
        i++;
        continue;
      }
      currentCol++;
      i++;
      continue;
    }

    // STATE: 'CODE'
    if (ch === "/" && nextCh === "/") {
      state = "LINE_COMMENT";
      inIdentifier = false;
      i += 2;
      currentCol += 2;
      continue;
    }
    if (ch === "/" && nextCh === "*") {
      state = "BLOCK_COMMENT";
      inIdentifier = false;
      stringStartLine = currentLine;
      stringStartCol = currentCol;
      i += 2;
      currentCol += 2;
      continue;
    }

    if (ch === "/") {
      // In JSX the sequence "</tag" closes an element; treating that slash as a
      // regex start made every .tsx/.jsx file report "Unterminated regular expression".
      if (allowsJsx && lastNonWhitespaceChar === "<") {
        clearWordAndFlags(ch);
        lastTokenWasString = false;
        i++;
        currentCol++;
        continue;
      }
      const regexPreceders = "=([{:;,?!&|+-*^~<%";
      const isBangRegex = lastNonWhitespaceChar === "!" && !lastBangWasPostfix;
      const isPrecederRegex =
        lastNonWhitespaceChar !== "" &&
        (lastNonWhitespaceChar === "!"
          ? isBangRegex
          : regexPreceders.includes(lastNonWhitespaceChar));
      const isKeywordRegex =
        /[A-Za-z0-9_$]/.test(lastNonWhitespaceChar) &&
        (REGEX_PRECEDING_KEYWORDS.has(lastWord) ||
          (lastWord === "of" && forHeadDepth > 0)) &&
        !lastWordPrecededByDot;
      const isRegex =
        lastNonWhitespaceChar === "" ||
        isPrecederRegex ||
        lastWasArrow ||
        isKeywordRegex;
      if (isRegex) {
        state = "REGEX";
        inRegexCharClass = false;
        inIdentifier = false;
        stringStartLine = currentLine;
        stringStartCol = currentCol;
        i++;
        currentCol++;
        continue;
      }
    }

    // JSX text may contain contractions ("Don't", "it's") that are not string
    // delimiters; only the letter-quote-letter shape is treated as literal text.
    if (allowsJsx && (ch === "'" || ch === '"')) {
      const prevChar = i > 0 ? content[i - 1] : "";
      if (/[A-Za-z0-9]/.test(prevChar) && /[A-Za-z0-9]/.test(nextCh)) {
        clearWordAndFlags(ch);
        lastTokenWasString = false;
        i++;
        currentCol++;
        continue;
      }
    }

    if (ch === "'" || ch === '"') {
      if (lastTokenWasString && lastStringLine === currentLine) {
        errors.push({
          file: filePath,
          stage: "OXC_SYNTAX",
          line: currentLine,
          column: currentCol,
          message:
            'Unexpected adjacent string literal without operator or separator (missing "|" or ",").',
          codeSnippet: getSnippet(currentLine),
        });
      }
      lastTokenWasString = false;
      inIdentifier = false;
      state = ch === "'" ? "SINGLE_QUOTE" : "DOUBLE_QUOTE";
      stringStartLine = currentLine;
      stringStartCol = currentCol;
      i++;
      currentCol++;
      continue;
    }

    if (ch === "`") {
      lastTokenWasString = false;
      inIdentifier = false;
      state = "TEMPLATE";
      stringStartLine = currentLine;
      stringStartCol = currentCol;
      i++;
      currentCol++;
      continue;
    }

    if (
      (ch === ">" || ch === ")" || ch === "]" || ch === "," || ch === ";") &&
      lastNonWhitespaceChar === "|"
    ) {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: `Unexpected trailing "|" operator before "${ch}".`,
        codeSnippet: getSnippet(currentLine),
      });
    }

    if (ch === "(" || ch === "[" || ch === "{") {
      const isForHead =
        ch === "(" &&
        !lastWordPrecededByDot &&
        (lastWord === "for" ||
          (lastWord === "await" && previousWord === "for"));
      bracketStack.push({
        char: ch,
        line: currentLine,
        col: currentCol,
        forHead: isForHead,
      });
      if (isForHead) forHeadDepth++;
      lastTokenWasString = false;
      clearWordAndFlags(ch);
      i++;
      currentCol++;
      continue;
    }

    if (ch === ")" || ch === "]" || ch === "}") {
      const updated = handleClosingBracket(
        ch,
        filePath,
        currentLine,
        currentCol,
        bracketStack,
        forHeadDepth,
        state,
        getSnippet,
        errors,
      );
      forHeadDepth = updated.forHeadDepth;
      state = updated.state;
      clearWordAndFlags(ch);
      lastTokenWasString = false;
      i++;
      currentCol++;
      continue;
    }

    if (ch === "\n") {
      inIdentifier = false;
      currentLine++;
      currentCol = 1;
      i++;
      continue;
    }
    if (/\s/.test(ch)) {
      inIdentifier = false;
      currentCol++;
      i++;
      continue;
    }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      if (!inIdentifier) {
        previousWord = lastWord;
        lastWordPrecededByDot = lastNonWhitespaceChar === ".";
        lastWord = ch;
        inIdentifier = true;
      } else {
        lastWord += ch;
      }
      lastNonWhitespaceChar = ch;
      lastTokenWasString = false;
      lastBangWasPostfix = false;
      lastWasArrow = false;
      currentCol++;
      i++;
      continue;
    }

    inIdentifier = false;
    if (ch === "!") {
      lastBangWasPostfix =
        /[A-Za-z0-9_$)\]]/.test(lastNonWhitespaceChar) &&
        !(REGEX_PRECEDING_KEYWORDS.has(lastWord) && !lastWordPrecededByDot);
    } else {
      lastBangWasPostfix = false;
    }
    lastWasArrow = ch === ">" && i > 0 && content[i - 1] === "=";
    lastWord = "";
    lastWordPrecededByDot = false;
    lastNonWhitespaceChar = ch;
    lastTokenWasString = false;
    currentCol++;
    i++;
  }

  return collectEofAndBracketDiagnostics(
    filePath,
    state as SyntaxLexerState,
    stringStartLine,
    stringStartCol,
    bracketStack,
    getSnippet,
    errors,
  );
}

// packages/local-cli/src/localRunner.ts
import * as fs from "node:fs";
import * as path from "node:path";
import { execFileSync } from "node:child_process";

// packages/edge-worker/src/modules/searchReplace.ts
var LLM_PLACEHOLDER_PATTERNS = [
  /\/\/\s*\.{3,}\s*(?:existing|rest of|remaining|other)?\s*code\s*\.{0,3}/i,
  /#\s*\.{3,}\s*(?:existing|rest of|remaining|other)?\s*code\s*\.{0,3}/i,
  /\/\*\s*\.{3,}\s*(?:existing|rest of|remaining|other)?\s*code\s*\.{0,3}\s*\*\//i,
  /<!--\s*\.{3,}\s*(?:existing|rest of|remaining|other)?\s*code\s*\.{0,3}\s*-->/i,
  /\.{3,}\s*(?:existing|rest of)\s*code\s*\.{3,}/i,
  /\/\/\s*\.{3,}\s*$/m
];
function checkPlaceholderErrors(content, filePath) {
  const errors = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const unquotedLine = line.replace(/(["'`])(?:(?!\1)[^\\]|\\.)*\1/g, "");
    for (const pattern of LLM_PLACEHOLDER_PATTERNS) {
      if (pattern.test(unquotedLine)) {
        errors.push({
          file: filePath,
          stage: "CUSTOM_RULE",
          line: i + 1,
          message: `Forbidden LLM placeholder pattern detected: "${line.trim()}"`,
          codeSnippet: line.trim()
        });
        break;
      }
    }
  }
  return errors;
}
function applySearchReplace(original, search, replace, filePath = "") {
  if (original.includes(search)) {
    return original.replace(search, () => replace);
  }
  const normOriginal = original.replace(/\r\n/g, "\n");
  const normSearch = search.replace(/\r\n/g, "\n");
  const normReplace = replace.replace(/\r\n/g, "\n");
  if (normOriginal.includes(normSearch)) {
    const updated = normOriginal.replace(normSearch, () => normReplace);
    if (original.includes("\r\n")) {
      return updated.replace(/\n/g, "\r\n");
    }
    return updated;
  }
  const origLines = normOriginal.split("\n");
  const searchLines = normSearch.split("\n");
  let matchStart = -1;
  for (let i = 0; i <= origLines.length - searchLines.length; i++) {
    let matches = true;
    for (let j = 0; j < searchLines.length; j++) {
      if (origLines[i + j].trim() !== searchLines[j].trim()) {
        matches = false;
        break;
      }
    }
    if (matches) {
      matchStart = i;
      break;
    }
  }
  if (matchStart !== -1) {
    const before = origLines.slice(0, matchStart).join("\n");
    const after = origLines.slice(matchStart + searchLines.length).join("\n");
    const updated = (before ? before + "\n" : "") + normReplace + (after ? "\n" + after : "");
    if (original.includes("\r\n")) {
      return updated.replace(/\n/g, "\r\n");
    }
    return updated;
  }
  const snippet = search.length > 200 ? `${search.slice(0, 200)}...` : search;
  throw new Error(`Search block could not be resolved for file "${filePath}". Target snippet:
${snippet}`);
}

// shared/repoPaths.ts
function normalizeRepoPath(input) {
  return (input || "").trim().replace(/\\/g, "/").replace(/^(?:\.\/|\/)+/, "").replace(/\/{2,}/g, "/").replace(/\/+$/, "");
}
function findRepoPathIssue(input) {
  const raw = (input || "").trim();
  if (!raw) {
    return 'Patch has no file path. Add a "// filepath: <repo/relative/path>" hint above the code block.';
  }
  const normalized = normalizeRepoPath(raw);
  if (!normalized) {
    return `Patch path "${raw}" does not point to a file inside the repository.`;
  }
  if (/^[a-zA-Z]:\//.test(normalized)) {
    return `Patch path "${raw}" must be repo-relative (absolute drive paths are not allowed).`;
  }
  if (normalized.split("/").some((segment) => segment === ".." || segment === ".")) {
    return `Patch path "${raw}" must be repo-relative and must not contain "." or ".." segments.`;
  }
  return null;
}

// packages/edge-worker/src/modules/patchDiagnostics.ts
var MAX_DIAGNOSTIC_FILE_CHARS = 2e5;
var MAX_CANDIDATE_STARTS = 320;
function stripTargetSnippetTail(message) {
  return message.replace(/\s*Target snippet:\r?\n[\s\S]*?(?=\s*\(Note: target branch\b|$)/i, "").trim();
}
function compactSnippetPreview(text, maxChars = 140) {
  const normalized = text.replace(/\r\n/g, "\n");
  const nonEmpty = normalized.split("\n").map((l) => l.trim()).filter(Boolean);
  const preview = (nonEmpty.length > 0 ? nonEmpty.slice(0, 2) : [normalized.trim()]).join("\n");
  if (preview.length <= maxChars) return preview;
  return maxChars <= 3 ? preview.slice(0, maxChars) : `${preview.slice(0, maxChars - 3)}...`;
}
var normLine = (line) => line.trim().replace(/\s+/g, " ");
var tokenize = (text) => text.match(/[A-Za-z0-9_$]+/g) ?? [];
function jaccardSimilarity(a, b) {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const item of setA) if (setB.has(item)) intersection++;
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}
function collectCandidateStarts(normFileLines, fileLineTokens, normSearchLines, searchTokens, windowLen) {
  const maxStart = Math.max(0, normFileLines.length - windowLen);
  if (maxStart <= MAX_CANDIDATE_STARTS) return Array.from({ length: maxStart + 1 }, (_, i) => i);
  const lineIndex = /* @__PURE__ */ new Map();
  for (let i = 0; i < normFileLines.length; i++) {
    const key = normFileLines[i];
    if (key) {
      const list = lineIndex.get(key);
      if (list) list.push(i);
      else lineIndex.set(key, [i]);
    }
  }
  const candidates = /* @__PURE__ */ new Set();
  for (let j = 0; j < normSearchLines.length && candidates.size < MAX_CANDIDATE_STARTS; j++) {
    for (const hit of lineIndex.get(normSearchLines[j]) ?? []) {
      candidates.add(Math.max(0, Math.min(maxStart, hit - j)));
      if (candidates.size >= MAX_CANDIDATE_STARTS) break;
    }
  }
  if (candidates.size < 24 && searchTokens.length > 0) {
    const searchSet = new Set(searchTokens.filter((t) => t.length >= 3));
    const half = Math.floor(windowLen / 2);
    for (let i = 0; i < fileLineTokens.length && candidates.size < MAX_CANDIDATE_STARTS; i++) {
      if (fileLineTokens[i].some((t) => searchSet.has(t))) candidates.add(Math.max(0, Math.min(maxStart, i - half)));
    }
  }
  if (candidates.size === 0) {
    const step = Math.max(1, Math.floor(maxStart / MAX_CANDIDATE_STARTS));
    for (let i = 0; i <= maxStart; i += step) candidates.add(i);
  }
  return Array.from(candidates);
}
var preparedFileCache = null;
function findClosestSearchMatch(fileContent, search) {
  const normFile = fileContent.replace(/\r\n/g, "\n");
  const normSearch = search.replace(/\r\n/g, "\n");
  const searchLines = normSearch.split("\n");
  const normSearchLines = searchLines.map(normLine);
  const searchTokens = tokenize(normSearch);
  if (!normFile || searchTokens.length === 0 && normSearchLines.every((l) => !l)) {
    return { overlapPct: 0 };
  }
  if (normFile.length > MAX_DIAGNOSTIC_FILE_CHARS) {
    return {
      overlapPct: 0,
      matchHint: "File exceeds closest-match diagnostic cap (200,000 chars); regenerate the patch from a focused RepoMix excerpt."
    };
  }
  if (!preparedFileCache || preparedFileCache.content !== normFile) {
    const cacheLines = normFile.split("\n");
    preparedFileCache = {
      content: normFile,
      fileLines: cacheLines,
      normFileLines: cacheLines.map(normLine),
      fileLineTokens: cacheLines.map(tokenize)
    };
  }
  const { fileLines, normFileLines, fileLineTokens } = preparedFileCache;
  const windowLen = Math.min(searchLines.length, fileLines.length);
  const searchLineTokens = searchLines.map(tokenize);
  const starts = collectCandidateStarts(normFileLines, fileLineTokens, normSearchLines, searchTokens, windowLen);
  let bestStart = 0;
  let bestScore = -1;
  for (const start of starts) {
    let lineSum = 0;
    const windowTokens = [];
    for (let j = 0; j < windowLen; j++) {
      const fTokens = fileLineTokens[start + j];
      windowTokens.push(...fTokens);
      lineSum += normFileLines[start + j] === normSearchLines[j] ? normSearchLines[j] ? 1 : 0.4 : jaccardSimilarity(searchLineTokens[j], fTokens) * 0.85;
    }
    const score = 0.65 * (windowLen > 0 ? lineSum / windowLen : 0) + 0.35 * jaccardSimilarity(searchTokens, windowTokens);
    if (score > bestScore) {
      bestScore = score;
      bestStart = start;
    }
  }
  const overlapPct = Math.max(0, Math.min(100, Math.round(bestScore * 100)));
  if (overlapPct === 0)
    return {
      overlapPct: 0,
      matchHint: "No similar block found in current file."
    };
  const actualLineStart = bestStart + 1;
  const actualLineEnd = bestStart + windowLen;
  let diffDetail = "";
  for (let j = 0; j < windowLen; j++) {
    if (normFileLines[bestStart + j] !== normSearchLines[j]) {
      const exp = compactSnippetPreview(searchLines[j] || "(blank)", 45);
      const act = compactSnippetPreview(fileLines[bestStart + j] || "(blank)", 45);
      diffDetail = `; first diff at line ${bestStart + j + 1}: expected "${exp}" vs actual "${act}"`;
      break;
    }
  }
  return {
    actualLineStart,
    actualLineEnd,
    overlapPct,
    matchHint: `Closest match at lines ${actualLineStart}-${actualLineEnd} (${overlapPct}% overlap)${diffDetail}`
  };
}

// packages/edge-worker/src/modules/syntaxScannerHelpers.ts
var registeredOxcParser = null;
var SUPPORTED_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".mjs", ".cjs", ".json"];
var REGEX_PRECEDING_KEYWORDS = /* @__PURE__ */ new Set([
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
  "new"
]);
function validateJson(filePath, content, getSnippet) {
  try {
    JSON.parse(content);
    return [];
  } catch (err) {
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
        codeSnippet: getSnippet(line)
      }
    ];
  }
}
async function runOxcWasm(filePath, content, getSnippet) {
  if (!registeredOxcParser) return null;
  try {
    const res = await registeredOxcParser(filePath, content);
    if (res && Array.isArray(res.errors) && res.errors.length > 0) {
      return res.errors.map((err) => ({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: err.line || 1,
        column: err.column || 1,
        message: `OXC SyntaxError: ${err.message || String(err)}`,
        codeSnippet: err.line ? getSnippet(err.line) : void 0
      }));
    }
    return [];
  } catch (oxcErr) {
    return [
      {
        file: filePath,
        stage: "OXC_SYNTAX",
        line: 1,
        column: 1,
        message: `OXC Parser failure: ${oxcErr.message || String(oxcErr)}`,
        codeSnippet: getSnippet(1)
      }
    ];
  }
}
function collectEofAndBracketDiagnostics(filePath, state, stringStartLine, stringStartCol, bracketStack, getSnippet, targetErrors) {
  const errors = targetErrors ?? [];
  if (state === "BLOCK_COMMENT") {
    errors.push({
      file: filePath,
      stage: "OXC_SYNTAX",
      line: stringStartLine,
      column: stringStartCol,
      message: 'Unterminated multi-line comment ("/* ... */").',
      codeSnippet: getSnippet(stringStartLine)
    });
  } else if (state === "TEMPLATE") {
    errors.push({
      file: filePath,
      stage: "OXC_SYNTAX",
      line: stringStartLine,
      column: stringStartCol,
      message: 'Unterminated template literal ("`...`").',
      codeSnippet: getSnippet(stringStartLine)
    });
  } else if (state === "SINGLE_QUOTE" || state === "DOUBLE_QUOTE") {
    errors.push({
      file: filePath,
      stage: "OXC_SYNTAX",
      line: stringStartLine,
      column: stringStartCol,
      message: `Unterminated string literal (${state === "SINGLE_QUOTE" ? "'" : '"'}).`,
      codeSnippet: getSnippet(stringStartLine)
    });
  }
  while (bracketStack.length > 0) {
    const unclosed = bracketStack.pop();
    const name = unclosed.char === "(" ? "parenthesis '('" : unclosed.char === "[" ? "bracket '['" : unclosed.char === "${" ? "template expression '${'" : "brace '{'";
    errors.push({
      file: filePath,
      stage: "OXC_SYNTAX",
      line: unclosed.line,
      column: unclosed.col,
      message: `Unclosed ${name} opened at line ${unclosed.line}, column ${unclosed.col}.`,
      codeSnippet: getSnippet(unclosed.line)
    });
  }
  return errors;
}
function handleClosingBracket(ch, filePath, currentLine, currentCol, bracketStack, forHeadDepth, state, getSnippet, errors) {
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
        codeSnippet: getSnippet(currentLine)
      });
    } else if (top.char !== "(") {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: `Mismatched bracket: expected '${top.char === "{" ? "}" : top.char === "[" ? "]" : "}"}' but found ')'. (Opened at line ${top.line}, col ${top.col})`,
        codeSnippet: getSnippet(currentLine)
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
        codeSnippet: getSnippet(currentLine)
      });
    } else if (top.char !== "[") {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: `Mismatched bracket: expected '${top.char === "{" ? "}" : top.char === "(" ? ")" : "}"}' but found ']'. (Opened at line ${top.line}, col ${top.col})`,
        codeSnippet: getSnippet(currentLine)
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
        codeSnippet: getSnippet(currentLine)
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
        codeSnippet: getSnippet(currentLine)
      });
    }
  }
  return { forHeadDepth, state };
}

// packages/edge-worker/src/modules/syntaxScanner.ts
async function validateSyntaxInWorker(filePath, content) {
  const ext = filePath.includes(".") ? filePath.slice(filePath.lastIndexOf(".")).toLowerCase() : "";
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    return [];
  }
  const errors = [];
  const lines = content.split("\n");
  const getSnippet = (lineNum) => {
    const idx = lineNum - 1;
    return idx >= 0 && idx < lines.length ? lines[idx].trim() : "";
  };
  if (ext === ".json") {
    return validateJson(filePath, content, getSnippet);
  }
  const oxcErrors = await runOxcWasm(filePath, content, getSnippet);
  if (oxcErrors) {
    return oxcErrors;
  }
  const allowsJsx = ext === ".tsx" || ext === ".jsx" || ext === ".js" || ext === ".mjs" || ext === ".cjs";
  let currentLine = 1;
  let currentCol = 1;
  const bracketStack = [];
  let state = "CODE";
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
  const clearWordAndFlags = (nextChar) => {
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
    if (currentCol === 1 && (ch === "<" || ch === "=" || ch === ">")) {
      const restOfLine = content.slice(i, i + 10);
      if (restOfLine.startsWith("<<<<<<<") || restOfLine.startsWith("=======") || restOfLine.startsWith(">>>>>>>")) {
        const marker = restOfLine.slice(0, 7);
        errors.push({
          file: filePath,
          stage: "OXC_SYNTAX",
          line: currentLine,
          column: currentCol,
          message: `Git merge conflict marker detected ("${marker}"). Resolve all conflict markers before committing.`,
          codeSnippet: getSnippet(currentLine)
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
          codeSnippet: getSnippet(stringStartLine)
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
          codeSnippet: getSnippet(stringStartLine)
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
      if (allowsJsx && lastNonWhitespaceChar === "<") {
        clearWordAndFlags(ch);
        lastTokenWasString = false;
        i++;
        currentCol++;
        continue;
      }
      const regexPreceders = "=([{:;,?!&|+-*^~<%";
      const isBangRegex = lastNonWhitespaceChar === "!" && !lastBangWasPostfix;
      const isPrecederRegex = lastNonWhitespaceChar !== "" && (lastNonWhitespaceChar === "!" ? isBangRegex : regexPreceders.includes(lastNonWhitespaceChar));
      const isKeywordRegex = /[A-Za-z0-9_$]/.test(lastNonWhitespaceChar) && (REGEX_PRECEDING_KEYWORDS.has(lastWord) || lastWord === "of" && forHeadDepth > 0) && !lastWordPrecededByDot;
      const isRegex = lastNonWhitespaceChar === "" || isPrecederRegex || lastWasArrow || isKeywordRegex;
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
          message: 'Unexpected adjacent string literal without operator or separator (missing "|" or ",").',
          codeSnippet: getSnippet(currentLine)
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
    if ((ch === ">" || ch === ")" || ch === "]" || ch === "," || ch === ";") && lastNonWhitespaceChar === "|") {
      errors.push({
        file: filePath,
        stage: "OXC_SYNTAX",
        line: currentLine,
        column: currentCol,
        message: `Unexpected trailing "|" operator before "${ch}".`,
        codeSnippet: getSnippet(currentLine)
      });
    }
    if (ch === "(" || ch === "[" || ch === "{") {
      const isForHead = ch === "(" && !lastWordPrecededByDot && (lastWord === "for" || lastWord === "await" && previousWord === "for");
      bracketStack.push({
        char: ch,
        line: currentLine,
        col: currentCol,
        forHead: isForHead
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
        errors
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
      lastBangWasPostfix = /[A-Za-z0-9_$)\]]/.test(lastNonWhitespaceChar) && !(REGEX_PRECEDING_KEYWORDS.has(lastWord) && !lastWordPrecededByDot);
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
    state,
    stringStartLine,
    stringStartCol,
    bracketStack,
    getSnippet,
    errors
  );
}

// packages/edge-worker/src/modules/linter.ts
async function validateSyntaxInWorker2(filePath, content) {
  return validateSyntaxInWorker(filePath, content);
}
function runCustomPreflightRules(files, preflight) {
  const errors = [];
  for (const file of files) {
    const phErrors = checkPlaceholderErrors(file.content, file.path);
    if (phErrors.length > 0) {
      errors.push(...phErrors);
    }
  }
  const builtinErrors = runBuiltinPreflightRules(files, preflight);
  if (builtinErrors.length > 0) {
    errors.push(...builtinErrors);
  }
  return errors;
}
async function runPreflightLinter(files, preflight) {
  const errors = [];
  for (const file of files) {
    const syntaxErrors = await validateSyntaxInWorker2(file.path, file.content);
    if (syntaxErrors.length > 0) {
      errors.push(...syntaxErrors);
    }
  }
  const customErrors = runCustomPreflightRules(files, preflight);
  if (customErrors.length > 0) {
    errors.push(...customErrors);
  }
  const seen = /* @__PURE__ */ new Set();
  const deduplicated = [];
  for (const err of errors) {
    const key = `${err.file}:${err.stage}:${err.line ?? 0}:${err.column ?? 0}:${err.message}`;
    if (!seen.has(key)) {
      seen.add(key);
      deduplicated.push(err);
    }
  }
  return deduplicated;
}

// packages/edge-worker/src/modules/preflightRules.ts
var MAX_FORBID_PATTERNS = 25;
var MAX_FORBID_PATTERN_LENGTH = 200;
var MAX_REQUIRE_EXPORTS_SYMBOLS = 50;
var JS_IDENTIFIER_RE = /^[$A-Z_a-z][$\w]*$/;
function escapeRegexLiteral(input) {
  return input.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}
function hasNestedQuantifier(pattern) {
  const groupHasQuantifier = [];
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
      const groupQuantified = next === "+" || next === "*" || next === "{" && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(i + 1));
      if (innerHasQuant && groupQuantified) return true;
      if ((innerHasQuant || groupQuantified) && groupHasQuantifier.length > 0) {
        groupHasQuantifier[groupHasQuantifier.length - 1] = true;
      }
      prevWasQuantifier = false;
      continue;
    }
    if (ch === "?" && prevWasQuantifier) continue;
    const isBraceQuant = ch === "{" && /^\{\d+(?:,\d*)?\}/.test(pattern.slice(i));
    if (ch === "+" || ch === "*" || isBraceQuant) {
      if (prevWasQuantifier) return true;
      if (groupHasQuantifier.length > 0) groupHasQuantifier[groupHasQuantifier.length - 1] = true;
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
function runBuiltinPreflightRules(files, preflight) {
  const errors = [];
  if (!preflight) {
    return errors;
  }
  if (Array.isArray(preflight.forbidPatterns) && preflight.forbidPatterns.length > 0) {
    if (preflight.forbidPatterns.length > MAX_FORBID_PATTERNS) {
      errors.push({
        file: "preflight.forbidPatterns",
        stage: "CUSTOM_RULE",
        message: `Too many forbidPatterns (${preflight.forbidPatterns.length}); maximum is ${MAX_FORBID_PATTERNS}. Only the first ${MAX_FORBID_PATTERNS} patterns were evaluated.`
      });
    }
    const patterns = preflight.forbidPatterns.slice(0, MAX_FORBID_PATTERNS);
    const fileLines = files.map((file) => ({
      path: file.path,
      lines: file.content.split("\n")
    }));
    for (const pat of patterns) {
      if (typeof pat !== "string" || pat.length === 0) {
        continue;
      }
      if (pat.length > MAX_FORBID_PATTERN_LENGTH) {
        errors.push({
          file: "preflight.forbidPatterns",
          stage: "CUSTOM_RULE",
          message: `Forbidden pattern exceeds maximum length (${MAX_FORBID_PATTERN_LENGTH} chars).`
        });
        continue;
      }
      if (hasNestedQuantifier(pat)) {
        errors.push({
          file: "preflight.forbidPatterns",
          stage: "CUSTOM_RULE",
          message: `Unsafe forbidden pattern "${pat}" rejected (nested or repeated quantifier).`
        });
        continue;
      }
      let rx;
      try {
        rx = new RegExp(pat);
      } catch {
        errors.push({
          file: "preflight.forbidPatterns",
          stage: "CUSTOM_RULE",
          message: `Invalid forbidden pattern regex "${pat}".`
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
              codeSnippet: line.trim()
            });
          }
        }
      }
    }
  }
  if (preflight.requireExports && typeof preflight.requireExports === "object") {
    for (const [requiredPath, rawSymbols] of Object.entries(preflight.requireExports)) {
      if (!Array.isArray(rawSymbols)) {
        continue;
      }
      if (rawSymbols.length > MAX_REQUIRE_EXPORTS_SYMBOLS) {
        errors.push({
          file: requiredPath,
          stage: "CUSTOM_RULE",
          message: `Too many requireExports symbols for "${requiredPath}" (${rawSymbols.length}); maximum is ${MAX_REQUIRE_EXPORTS_SYMBOLS}. Only the first ${MAX_REQUIRE_EXPORTS_SYMBOLS} symbols were evaluated.`
        });
      }
      const symbols = rawSymbols.slice(0, MAX_REQUIRE_EXPORTS_SYMBOLS);
      const targetFile = files.find((f) => f.path === requiredPath);
      if (!targetFile) {
        for (const symbol of symbols) {
          errors.push({
            file: requiredPath,
            stage: "CUSTOM_RULE",
            message: `Required export "${symbol}" missing because file "${requiredPath}" was not found among modified files.`
          });
        }
        continue;
      }
      for (const symbol of symbols) {
        if (typeof symbol !== "string" || !JS_IDENTIFIER_RE.test(symbol)) {
          errors.push({
            file: requiredPath,
            stage: "CUSTOM_RULE",
            message: `Invalid export symbol "${String(symbol)}" in requireExports for "${requiredPath}".`
          });
          continue;
        }
        const safeSymbol = escapeRegexLiteral(symbol);
        let exportRegex;
        try {
          exportRegex = new RegExp(
            `(?:export\\s+(?:default\\s+)?(?:const|let|var|function|class|interface|type|enum|async\\s+function)\\s+${safeSymbol}(?![$\\w])|export\\s*\\{[^}]*(?<![$\\w])${safeSymbol}(?![$\\w])[^}]*\\}|export\\s*\\*\\s*as\\s+${safeSymbol}(?![$\\w]))`
          );
        } catch {
          errors.push({
            file: requiredPath,
            stage: "CUSTOM_RULE",
            message: `Failed to compile export check for symbol "${symbol}" in "${requiredPath}".`
          });
          continue;
        }
        if (!exportRegex.test(targetFile.content)) {
          errors.push({
            file: requiredPath,
            stage: "CUSTOM_RULE",
            message: `Required export "${symbol}" missing in "${requiredPath}".`
          });
        }
      }
    }
  }
  return errors;
}

// packages/edge-worker/src/modules/patchInMemory.ts
function isInsertStyleBlockApplied(currentContent, block) {
  if (block.search.length === 0 || block.replace.length === 0) {
    return false;
  }
  const normContent = currentContent.replace(/\r\n/g, "\n");
  const normSearch = block.search.replace(/\r\n/g, "\n");
  const normReplace = block.replace.replace(/\r\n/g, "\n");
  return normReplace.includes(normSearch) && normContent.includes(normReplace);
}
var MIN_ALREADY_APPLIED_REPLACE_CHARS = 8;
function isAlreadyAppliedReplacement(currentContent, replace) {
  if (replace.replace(/\s+/g, "").length < MIN_ALREADY_APPLIED_REPLACE_CHARS) {
    return false;
  }
  return currentContent.replace(/\r\n/g, "\n").includes(replace.replace(/\r\n/g, "\n"));
}
async function applyPatchesInMemory(patches, existingFiles, preflight, preflightHook = runPreflightLinter) {
  const additions = [];
  const deletions = [];
  const errors = [];
  const workingFiles = { ...existingFiles };
  const resultingFiles = /* @__PURE__ */ new Map();
  for (const op of patches) {
    if (op.action === "delete") {
      const current = Object.prototype.hasOwnProperty.call(workingFiles, op.path) ? workingFiles[op.path] : null;
      if (current !== null) {
        workingFiles[op.path] = null;
      }
      resultingFiles.delete(op.path);
      continue;
    }
    if (op.action === "create") {
      if (typeof op.fullContent !== "string") {
        errors.push({
          file: op.path,
          stage: "SEARCH_REPLACE",
          message: 'Operation "create" requires "fullContent" string.'
        });
        continue;
      }
      const phErrors = checkPlaceholderErrors(op.fullContent, op.path);
      if (phErrors.length > 0) {
        errors.push(...phErrors);
      }
      workingFiles[op.path] = op.fullContent;
      resultingFiles.set(op.path, op.fullContent);
      continue;
    }
    if (op.action === "modify") {
      if (typeof op.fullContent === "string" && (!op.blocks || op.blocks.length === 0)) {
        const phErrors = checkPlaceholderErrors(op.fullContent, op.path);
        if (phErrors.length > 0) {
          errors.push(...phErrors);
        }
        workingFiles[op.path] = op.fullContent;
        resultingFiles.set(op.path, op.fullContent);
        continue;
      }
      const existing = Object.prototype.hasOwnProperty.call(workingFiles, op.path) ? workingFiles[op.path] : null;
      if (existing === null || existing === void 0) {
        errors.push({
          file: op.path,
          stage: "SEARCH_REPLACE",
          message: 'Target file does not exist at the patch base revision. Verify the path is repo-relative (no leading "/", "./" or backslashes) or use action "create" with "fullContent" for a new file.'
        });
        continue;
      }
      if (!op.blocks || op.blocks.length === 0) {
        errors.push({
          file: op.path,
          stage: "SEARCH_REPLACE",
          message: 'Operation "modify" requires non-empty "blocks" or "fullContent".'
        });
        continue;
      }
      const rawCommittedBaseline = Object.prototype.hasOwnProperty.call(existingFiles, op.path) ? existingFiles[op.path] : null;
      const baselineContent = typeof rawCommittedBaseline === "string" && rawCommittedBaseline.length > 0 ? rawCommittedBaseline : existing;
      let currentContent = existing;
      let hasError = false;
      for (let blockIdx = 0; blockIdx < op.blocks.length; blockIdx++) {
        const block = op.blocks[blockIdx];
        const blockIndex = blockIdx + 1;
        const blockCount = op.blocks.length;
        if (typeof block.search !== "string" || block.search.trim().length === 0) {
          errors.push({
            file: op.path,
            stage: "SEARCH_REPLACE",
            blockIndex,
            blockCount,
            message: 'Patch block "search" must be a non-empty string.'
          });
          hasError = true;
          continue;
        }
        if (typeof block.replace !== "string") {
          errors.push({
            file: op.path,
            stage: "SEARCH_REPLACE",
            blockIndex,
            blockCount,
            message: 'Patch block "replace" must be a string.'
          });
          hasError = true;
          continue;
        }
        const phErrors = checkPlaceholderErrors(block.replace, op.path);
        if (phErrors.length > 0) {
          errors.push(...phErrors);
          hasError = true;
        }
        if (isInsertStyleBlockApplied(currentContent, block)) {
          continue;
        }
        try {
          currentContent = applySearchReplace(currentContent, block.search, block.replace, op.path);
        } catch (err) {
          if (isAlreadyAppliedReplacement(currentContent, block.replace)) {
            continue;
          }
          const closest = findClosestSearchMatch(baselineContent, block.search);
          errors.push({
            file: op.path,
            stage: "SEARCH_REPLACE",
            ...closest.overlapPct >= 35 && closest.actualLineStart !== void 0 ? { line: closest.actualLineStart } : {},
            message: stripTargetSnippetTail(
              err?.message || `Search block could not be resolved for file "${op.path}".`
            ),
            codeSnippet: compactSnippetPreview(block.search),
            blockIndex,
            blockCount,
            ...closest.matchHint ? { matchHint: closest.matchHint } : {},
            ...closest.actualLineStart !== void 0 ? { actualLineStart: closest.actualLineStart } : {},
            ...closest.actualLineEnd !== void 0 ? { actualLineEnd: closest.actualLineEnd } : {}
          });
          hasError = true;
        }
      }
      const finalPhErrors = checkPlaceholderErrors(currentContent, op.path);
      if (finalPhErrors.length > 0) {
        errors.push(...finalPhErrors);
        hasError = true;
      }
      if (!hasError) {
        workingFiles[op.path] = currentContent;
        resultingFiles.set(op.path, currentContent);
      }
    }
  }
  for (const [path3, content] of Object.entries(workingFiles)) {
    const baseContent = Object.prototype.hasOwnProperty.call(existingFiles, path3) ? existingFiles[path3] : null;
    if (content === null) {
      if (baseContent !== null) {
        deletions.push({ path: path3 });
      }
    } else if (content !== baseContent) {
      additions.push({ path: path3, content });
    }
  }
  const hasEffectiveChanges = additions.length > 0 || deletions.length > 0;
  const resultingFileList = Array.from(resultingFiles, ([path3, content]) => ({
    path: path3,
    content
  }));
  const effectiveHook = preflightHook ?? runPreflightLinter;
  if (effectiveHook) {
    try {
      const hookErrors = await effectiveHook(resultingFileList, preflight);
      if (Array.isArray(hookErrors) && hookErrors.length > 0) {
        errors.push(...hookErrors);
      }
    } catch (err) {
      errors.push({
        file: "preflightHook",
        stage: "CUSTOM_RULE",
        message: `Preflight linter hook threw an error: ${err.message}`
      });
    }
  }
  const seenErrors = /* @__PURE__ */ new Set();
  const uniqueErrors = [];
  for (const err of errors) {
    const key = `${err.file}:${err.stage}:${err.blockIndex ?? 0}:${err.line ?? 0}:${err.column ?? 0}:${err.message}`;
    if (!seenErrors.has(key)) {
      seenErrors.add(key);
      uniqueErrors.push(err);
    }
  }
  return {
    additions,
    deletions,
    errors: uniqueErrors,
    hasEffectiveChanges,
    resultingFiles: Object.fromEntries(resultingFiles)
  };
}

// shared/patchPayloadParser.ts
function isValidPatchBlock(b) {
  return Boolean(b && typeof b === "object" && typeof b.search === "string" && typeof b.replace === "string");
}
function isValidPatchOperation(p) {
  if (!p || typeof p.path !== "string") return false;
  if (p.action === "modify") {
    const hasValidBlocks = Array.isArray(p.blocks) && p.blocks.length > 0 && p.blocks.every(isValidPatchBlock);
    return hasValidBlocks || typeof p.fullContent === "string";
  }
  if (p.action === "create") {
    return typeof p.fullContent === "string";
  }
  return p.action === "delete";
}
function normalizePatchOperation(p) {
  if (!p || typeof p !== "object" || typeof p.path !== "string") return null;
  if (p.action === "create" && typeof p.fullContent !== "string" && typeof p.content === "string") {
    const { content, ...rest } = p;
    const normalized = { ...rest, fullContent: content };
    return isValidPatchOperation(normalized) ? normalized : null;
  }
  return isValidPatchOperation(p) ? p : null;
}
function extractBalancedJsonObject(text, startIndex) {
  let depth = 0;
  let inString = false;
  let escaped = false;
  for (let i = startIndex; i < text.length; i++) {
    const ch = text[i];
    if (inString) {
      if (escaped) {
        escaped = false;
      } else if (ch === "\\") {
        escaped = true;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }
    if (ch === '"') {
      inString = true;
    } else if (ch === "{") {
      depth++;
    } else if (ch === "}") {
      depth--;
      if (depth === 0) {
        return text.slice(startIndex, i + 1);
      }
    }
  }
  return null;
}
function tryParseGeminiPayload(candidate) {
  const trimmed = candidate.trim();
  let searchFrom = 0;
  while (searchFrom < trimmed.length) {
    const startIdx = trimmed.indexOf("{", searchFrom);
    if (startIdx === -1) break;
    const balanced = extractBalancedJsonObject(trimmed, startIdx);
    if (balanced) {
      try {
        const obj = JSON.parse(balanced);
        if (obj && typeof obj === "object" && typeof obj.commitMessage === "string" && Array.isArray(obj.patches) && obj.patches.length > 0) {
          const normalizedPatches = obj.patches.map(normalizePatchOperation);
          if (normalizedPatches.every((op) => op !== null)) {
            return { ...obj, patches: normalizedPatches };
          }
        }
      } catch {
      }
    }
    searchFrom = startIdx + 1;
  }
  return null;
}
function parseV2PatchPayloadFromCode(codeText) {
  if (!codeText || codeText.trim().length === 0) return null;
  let textToParse = codeText.trim();
  const fenceMatch = textToParse.match(/^```(?:json|md|markdown)?\s*([\s\S]*)\s*```$/i);
  if (fenceMatch) {
    textToParse = fenceMatch[1].trim();
  }
  const direct = tryParseGeminiPayload(textToParse);
  if (direct) return direct;
  const innerFenceOpen = textToParse.match(/```(?:json)?\s*\{/i);
  if (innerFenceOpen && innerFenceOpen.index !== void 0) {
    const fromBrace = textToParse.slice(innerFenceOpen.index + innerFenceOpen[0].length - 1);
    const lastFenceIdx = fromBrace.lastIndexOf("```");
    const innerCandidate = lastFenceIdx !== -1 ? fromBrace.slice(0, lastFenceIdx) : fromBrace;
    const innerParsed = tryParseGeminiPayload(innerCandidate);
    if (innerParsed) return innerParsed;
  }
  return null;
}
function extractJsonFromResponse(raw) {
  const trimmed = (raw || "").trim();
  if (!trimmed) return "";
  const v2Parsed = parseV2PatchPayloadFromCode(trimmed);
  if (v2Parsed) {
    return JSON.stringify(v2Parsed);
  }
  const outerFenceMatch = trimmed.match(/^```(?:json|md|markdown)?\s*([\s\S]*)\s*```$/i);
  const candidate = outerFenceMatch && outerFenceMatch[1] ? outerFenceMatch[1].trim() : trimmed;
  const braceIdx = candidate.indexOf("{");
  if (braceIdx !== -1) {
    const balanced = extractBalancedJsonObject(candidate, braceIdx);
    if (balanced) return balanced.trim();
  }
  return candidate;
}

// shared/promptContracts.ts
var PLACEHOLDER_BAN_EXAMPLES = '"// ... existing code ...", "/* rest unchanged */"';
var PLACEHOLDER_BAN_RULE_SHORT = `Never use placeholders (e.g. ${PLACEHOLDER_BAN_EXAMPLES}).`;
var PLACEHOLDER_BAN_RULE_STRICT = `NEVER use placeholders (${PLACEHOLDER_BAN_EXAMPLES}) or unclosed brackets/JSX tags.`;
var VERBATIM_ANCHOR_RULE = 'Every "search" string MUST include 2-4 lines of unique verbatim surrounding context. You must extract this directly from the file system or snapshot using grep/read; never rely on your memory of the file.';

// packages/local-cli/src/localRunner.ts
function loadEnvFile(cwd) {
  const envPath = path.join(cwd, ".env");
  if (!fs.existsSync(envPath)) return;
  try {
    const raw = fs.readFileSync(envPath, "utf-8");
    const lines = raw.split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const idx = trimmed.indexOf("=");
      if (idx > 0) {
        const key = trimmed.slice(0, idx).trim();
        let val = trimmed.slice(idx + 1).trim();
        if (val.startsWith('"') && val.endsWith('"') || val.startsWith("'") && val.endsWith("'")) {
          val = val.slice(1, -1);
        }
        if (!process.env[key]) {
          process.env[key] = val;
        }
      }
    }
  } catch {
  }
}
async function callGeminiForPatch(prompt, contextFiles, apiKey, model = "gemini-2.0-flash", loadGenAiModule) {
  const safeModel = typeof model === "string" ? model.trim() : "";
  if (!safeModel || !/^[a-zA-Z0-9._-]+$/.test(safeModel)) {
    throw new Error("Invalid Gemini model: expected non-empty name matching /^[a-zA-Z0-9._-]+$/");
  }
  const fileContextString = contextFiles.map((f) => `### File: ${f.path}
\`\`\`
${f.content}
\`\`\``).join("\n\n");
  const systemInstruction = [
    "You are a high-precision code modification agent.",
    "You must respond ONLY with a valid JSON matching the GeminiPatchPayload schema.",
    "Do NOT include explanations outside of the JSON block.",
    PLACEHOLDER_BAN_RULE_SHORT,
    VERBATIM_ANCHOR_RULE,
    "Schema:",
    "{",
    '  "commitMessage": "string",',
    '  "preflight": {',
    '    "forbidPatterns": ["optional regex string"],',
    '    "requireExports": { "path/to/file.ts": ["exportName"] }',
    "  },",
    '  "patches": [',
    "    {",
    '      "path": "string",',
    '      "action": "modify" | "create" | "delete",',
    '      "blocks": [',
    "        {",
    '          "search": "exact string to replace",',
    `          "replace": "new replacement string (never use placeholders like ${PLACEHOLDER_BAN_EXAMPLES.replace(/"/g, "'")})"`,
    "        }",
    "      ],",
    '      "fullContent": "full content for create or full replacement"',
    "    }",
    "  ]",
    "}"
  ].join("\n");
  const userContent = `Task Prompt:
${prompt}

Context Files:
${fileContextString}`;
  const loader = loadGenAiModule || (() => import("@google/genai"));
  let genaiMod = null;
  try {
    genaiMod = await loader();
  } catch {
    genaiMod = null;
  }
  if (genaiMod?.GoogleGenAI) {
    const ai = new genaiMod.GoogleGenAI({ apiKey });
    const response = await ai.models.generateContent({
      model: safeModel,
      contents: `${systemInstruction}

${userContent}`
    });
    const text = response.text || "";
    const parsed2 = parseV2PatchPayloadFromCode(text);
    if (parsed2) return parsed2;
    const jsonStr = extractJsonFromResponse(text);
    return JSON.parse(jsonStr);
  }
  const endpoint = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(safeModel)}:generateContent`;
  const res = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
    body: JSON.stringify({
      contents: [
        {
          role: "user",
          parts: [{ text: `${systemInstruction}

${userContent}` }]
        }
      ]
    })
  });
  if (!res.ok) {
    const errText = await res.text();
    throw new Error(`Gemini API error (${res.status}): ${errText}`);
  }
  const data = await res.json();
  const rawText = data?.candidates?.[0]?.content?.parts?.[0]?.text || "";
  if (!rawText) {
    throw new Error("Gemini API returned empty response");
  }
  const parsed = parseV2PatchPayloadFromCode(rawText);
  if (parsed) return parsed;
  const jsonText = extractJsonFromResponse(rawText);
  return JSON.parse(jsonText);
}
function getLocalHeadOid(cwd) {
  try {
    const branch = execFileSync("git", ["branch", "--show-current"], {
      cwd,
      stdio: "pipe"
    }).toString().trim();
    const oid = execFileSync("git", ["rev-parse", "HEAD"], {
      cwd,
      stdio: "pipe"
    }).toString().trim();
    if (!/^[0-9a-f]{40}$/i.test(oid)) {
      return { error: "Unable to resolve local HEAD OID" };
    }
    return {
      oid: oid.toLowerCase(),
      branch: branch || void 0,
      isDetached: branch === ""
    };
  } catch (err) {
    return {
      error: err.message || "Not a git repository or git not available"
    };
  }
}
async function runLocalHybridTask(input, options = {}) {
  const cwd = options.cwd || process.cwd();
  loadEnvFile(cwd);
  const apiKey = options.apiKey || process.env.GEMINI_API_KEY;
  if (!apiKey) {
    return {
      mode: "local",
      status: "ERROR",
      message: "GEMINI_API_KEY is not set in environment or options."
    };
  }
  const strictHeadCheck = options.strictHeadCheck !== false;
  const expectedHeadOid = options.expectedHeadOid ? options.expectedHeadOid.trim().toLowerCase() : void 0;
  if (strictHeadCheck && expectedHeadOid && /^[0-9a-f]{40}$/.test(expectedHeadOid)) {
    const local = getLocalHeadOid(cwd);
    if (local.oid && local.oid !== expectedHeadOid) {
      if (!options.allowHeadMismatch) {
        return {
          mode: "local",
          status: "LOCAL_HEAD_MISMATCH",
          localHeadOid: local.oid,
          expectedHeadOid,
          message: `Local HEAD "${local.oid}" does not match expected HEAD "${expectedHeadOid}" for branch "${input.branch}".`,
          suggestions: [
            `git fetch origin ${input.branch}`,
            `git checkout -B ${input.branch} origin/${input.branch}`,
            local.isDetached ? `git checkout ${input.branch} (or create/switch to a branch)` : `git stash push -u -m "wip-before-bridge"`,
            `Then generate a new RepoMix from the updated branch.`
          ]
        };
      }
    }
  }
  const targetPaths = input.targetPaths || [];
  const originalFiles = [];
  for (const relPath of targetPaths) {
    const pathIssue = findRepoPathIssue(relPath);
    if (pathIssue) {
      return { mode: "local", status: "ERROR", message: pathIssue };
    }
    const normalizedRelPath = normalizeRepoPath(relPath);
    const absPath = path.resolve(cwd, normalizedRelPath);
    const resolvedCwd = path.resolve(cwd);
    if (!absPath.startsWith(resolvedCwd + path.sep) && absPath !== resolvedCwd) {
      return {
        mode: "local",
        status: "ERROR",
        message: `Path traversal detected: "${relPath}" escapes repository root.`
      };
    }
    if (fs.existsSync(absPath) && fs.statSync(absPath).isFile()) {
      originalFiles.push({
        path: normalizedRelPath,
        content: fs.readFileSync(absPath, "utf-8")
      });
    }
  }
  try {
    const patchPayload = await callGeminiForPatch(input.prompt, originalFiles, apiKey, options.model);
    const existingRecord = {};
    for (const f of originalFiles) {
      existingRecord[f.path] = f.content;
    }
    for (const patch of patchPayload.patches) {
      const pathIssue = findRepoPathIssue(patch.path);
      if (pathIssue) {
        return { mode: "local", status: "ERROR", message: pathIssue };
      }
      const normalizedPatchPath = normalizeRepoPath(patch.path);
      const absPath = path.resolve(cwd, normalizedPatchPath);
      const resolvedCwd = path.resolve(cwd);
      if (!absPath.startsWith(resolvedCwd + path.sep) && absPath !== resolvedCwd) {
        return {
          mode: "local",
          status: "ERROR",
          message: `Path traversal detected: "${patch.path}" escapes repository root.`
        };
      }
      if (!(normalizedPatchPath in existingRecord)) {
        existingRecord[normalizedPatchPath] = fs.existsSync(absPath) ? fs.readFileSync(absPath, "utf-8") : null;
      }
      patch.path = normalizedPatchPath;
    }
    const patchResult = await applyPatchesInMemory(patchPayload.patches, existingRecord, patchPayload.preflight);
    if (patchResult.errors.length > 0) {
      return {
        mode: "local",
        status: "PREFLIGHT_FAILED",
        errors: patchResult.errors,
        message: `Preflight checks failed with ${patchResult.errors.length} error(s).`
      };
    }
    if (!patchResult.hasEffectiveChanges || patchResult.additions.length === 0 && patchResult.deletions.length === 0) {
      return {
        mode: "local",
        status: "SUCCESS",
        message: "No effective file changes needed (idempotent patch; skipped git commit)."
      };
    }
    const modifiedPaths = [];
    for (const item of patchResult.deletions) {
      const pathIssue = findRepoPathIssue(item.path);
      if (pathIssue) {
        return { mode: "local", status: "ERROR", message: pathIssue };
      }
      const normalized = normalizeRepoPath(item.path);
      const absPath = path.resolve(cwd, normalized);
      const resolvedCwd = path.resolve(cwd);
      if (!absPath.startsWith(resolvedCwd + path.sep) && absPath !== resolvedCwd) {
        return {
          mode: "local",
          status: "ERROR",
          message: `Path traversal detected: "${item.path}" escapes repository root.`
        };
      }
      if (fs.existsSync(absPath)) {
        fs.unlinkSync(absPath);
        modifiedPaths.push(normalized);
      }
    }
    for (const item of patchResult.additions) {
      const pathIssue = findRepoPathIssue(item.path);
      if (pathIssue) {
        return { mode: "local", status: "ERROR", message: pathIssue };
      }
      const normalized = normalizeRepoPath(item.path);
      const absPath = path.resolve(cwd, normalized);
      const resolvedCwd = path.resolve(cwd);
      if (!absPath.startsWith(resolvedCwd + path.sep) && absPath !== resolvedCwd) {
        return {
          mode: "local",
          status: "ERROR",
          message: `Path traversal detected: "${item.path}" escapes repository root.`
        };
      }
      fs.mkdirSync(path.dirname(absPath), { recursive: true });
      fs.writeFileSync(absPath, item.content, "utf-8");
      modifiedPaths.push(normalized);
    }
    let commitSha;
    if (!options.skipCommit && modifiedPaths.length > 0) {
      try {
        const commitMsg = patchPayload.commitMessage || `Gemini Bridge local patch for: ${input.prompt.slice(0, 50)}`;
        execFileSync("git", ["add", "--", ...modifiedPaths], {
          cwd,
          stdio: "pipe"
        });
        execFileSync("git", ["commit", "-m", commitMsg], {
          cwd,
          stdio: "pipe"
        });
        commitSha = execFileSync("git", ["rev-parse", "HEAD"], {
          cwd,
          stdio: "pipe"
        }).toString().trim();
      } catch (gitErr) {
        return {
          mode: "local",
          status: "ERROR",
          message: `Files written to disk, but git commit failed: ${gitErr.message}`
        };
      }
    }
    return {
      mode: "local",
      status: "SUCCESS",
      commitSha,
      message: `Successfully applied local patch (${modifiedPaths.length} file(s) modified).`
    };
  } catch (err) {
    return {
      mode: "local",
      status: "ERROR",
      message: err.message || "Unknown error occurred during local execution",
      errors: [err]
    };
  }
}

// packages/local-cli/src/cli.ts
import { fileURLToPath } from "node:url";
import * as path2 from "node:path";
function parseCliArgs(argv) {
  const args = argv.slice(2);
  let prompt = "";
  let repo = "local/repo";
  let branch = "main";
  const targetPaths = [];
  let model;
  let skipCommit = false;
  let help = false;
  let allowHeadMismatch = false;
  let strictHeadCheck = true;
  let expectedHeadOid;
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === "--help" || arg === "-h") {
      help = true;
    } else if (arg === "--prompt" || arg === "-p") {
      prompt = args[++i] || "";
    } else if (arg === "--repo" || arg === "-r") {
      repo = args[++i] || "local/repo";
    } else if (arg === "--branch" || arg === "-b") {
      branch = args[++i] || "main";
    } else if (arg === "--path" || arg === "--target" || arg === "-t") {
      const val = args[++i];
      if (val) targetPaths.push(val);
    } else if (arg === "--model" || arg === "-m") {
      model = args[++i];
    } else if (arg === "--skip-commit") {
      skipCommit = true;
    } else if (arg === "--allow-head-mismatch") {
      allowHeadMismatch = true;
    } else if (arg === "--no-strict-head-check") {
      strictHeadCheck = false;
    } else if (arg === "--expected-head-oid") {
      expectedHeadOid = args[++i];
    } else if (!arg.startsWith("-") && !prompt) {
      prompt = arg;
    }
  }
  return {
    input: {
      prompt,
      repo,
      branch,
      targetPaths: targetPaths.length > 0 ? targetPaths : void 0
    },
    model,
    skipCommit,
    help,
    allowHeadMismatch,
    strictHeadCheck,
    expectedHeadOid
  };
}
function printHelp() {
  console.log(`
Gemini Bridge Local CLI (Stage 5 Hybrid Routing)
Usage:
  gemini-local [options] [prompt]

Options:
  -p, --prompt <prompt>           Task instruction for Gemini
  -t, --path <filepath>           Target file(s) to include in context (repeatable)
  -r, --repo <owner/repo>         Repository name identifier (default: local/repo)
  -b, --branch <branch>           Branch name (default: main)
  -m, --model <model>             Gemini model (default: gemini-2.0-flash)
      --skip-commit               Apply changes to disk without creating a Git commit
      --expected-head-oid <oid>   Expected base HEAD OID to compare against local HEAD
      --allow-head-mismatch       Allow proceeding if local HEAD differs from expected HEAD
      --no-strict-head-check      Disable strict local HEAD check (default: enabled)
  -h, --help                      Display this help message

Environment:
  GEMINI_API_KEY                  Google Gemini API Key (or set in .env)
`);
}
async function runCli(argv = process.argv) {
  const { input, model, skipCommit, help, allowHeadMismatch, strictHeadCheck, expectedHeadOid } = parseCliArgs(argv);
  if (help || !input.prompt) {
    printHelp();
    return help ? 0 : 1;
  }
  console.log(`[gemini-local] Starting local task: "${input.prompt}"`);
  if (input.targetPaths && input.targetPaths.length > 0) {
    console.log(`[gemini-local] Target files: ${input.targetPaths.join(", ")}`);
  }
  const result = await runLocalHybridTask(input, {
    model,
    skipCommit,
    allowHeadMismatch,
    strictHeadCheck,
    expectedHeadOid
  });
  if (result.status === "SUCCESS") {
    console.log(`[gemini-local] Status: SUCCESS`);
    if (result.commitSha) {
      console.log(`[gemini-local] Commit SHA: ${result.commitSha}`);
    }
    if (result.message) {
      console.log(`[gemini-local] ${result.message}`);
    }
    return 0;
  } else if (result.status === "PREFLIGHT_FAILED") {
    console.error(`[gemini-local] Preflight validation failed!`);
    if (result.errors) {
      for (const err of result.errors) {
        console.error(`  - [${err.stage}] ${err.file}:${err.line || 1} - ${err.message}`);
      }
    }
    return 2;
  } else if (result.status === "LOCAL_HEAD_MISMATCH") {
    console.error(`[gemini-local] Local HEAD mismatch!`);
    if (result.message) {
      console.error(result.message);
    }
    if (result.localHeadOid) {
      console.error(`  Local HEAD:      ${result.localHeadOid}`);
    }
    if (result.expectedHeadOid) {
      console.error(`  Expected HEAD:   ${result.expectedHeadOid}`);
    }
    if (result.suggestions && Array.isArray(result.suggestions)) {
      console.error("\nSuggestions:");
      for (const s of result.suggestions) {
        console.error(`  - ${s}`);
      }
    }
    console.error("\nUse --allow-head-mismatch to proceed anyway (not recommended).");
    return 3;
  } else {
    console.error(`[gemini-local] Error: ${result.message}`);
    return 1;
  }
}
try {
  const currentFilePath = fileURLToPath(import.meta.url);
  const entryArg = process.argv[1] ? path2.resolve(process.argv[1]) : "";
  const isDirectRun = entryArg === currentFilePath || entryArg && entryArg.endsWith("gemini-local");
  if (isDirectRun) {
    runCli().then((code) => {
      if (code !== 0) process.exit(code);
    });
  }
} catch {
}
export {
  applyPatchesInMemory,
  extractJsonFromResponse,
  parseCliArgs,
  printHelp,
  runCli,
  runLocalHybridTask
};

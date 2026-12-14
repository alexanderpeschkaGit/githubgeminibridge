import type { LinterError } from '../types';
import {
  SUPPORTED_EXTENSIONS,
  REGEX_PRECEDING_KEYWORDS,
  validateJson,
  runOxcWasm,
  handleClosingBracket,
  collectEofAndBracketDiagnostics,
} from './syntaxScannerHelpers';
import {
  createScannerCursor,
  clearWordAndFlags,
  checkMergeConflictMarker,
  stepLineComment,
  stepBlockComment,
  stepQuotedString,
  stepTemplateLiteral,
  stepRegexLiteral,
  isRegexStartContext,
} from './syntaxScannerStates';

export * from './syntaxScannerHelpers';

/**
 * Lexical and structural syntax validation running in < 5 ms in Cloudflare Workers and Node.js.
 * Non-Fail-Fast: accumulates all detected syntax errors across the file.
 */
export async function validateSyntaxInWorker(filePath: string, content: string): Promise<LinterError[]> {
  const ext = filePath.includes('.') ? filePath.slice(filePath.lastIndexOf('.')).toLowerCase() : '';
  if (!SUPPORTED_EXTENSIONS.includes(ext)) {
    return [];
  }

  const errors: LinterError[] = [];
  const lines = content.split('\n');
  const getSnippet = (lineNum: number) => {
    const idx = lineNum - 1;
    return idx >= 0 && idx < lines.length ? lines[idx].trim() : '';
  };

  // 1. JSON file validation via JSON.parse
  if (ext === '.json') {
    return validateJson(filePath, content, getSnippet);
  }

  // 2. Optional registered OXC WASM Parser Hook
  const oxcErrors = await runOxcWasm(filePath, content, getSnippet);
  if (oxcErrors) {
    return oxcErrors;
  }

  // 3. Fast In-Worker Lexer and Bracket/Conflict-Marker Verifier
  const allowsJsx = ext === '.tsx' || ext === '.jsx' || ext === '.js' || ext === '.mjs' || ext === '.cjs';
  const cur = createScannerCursor();
  const len = content.length;

  while (cur.i < len) {
    const ch = content[cur.i];
    const nextCh = cur.i + 1 < len ? content[cur.i + 1] : '';

    // Check merge conflict markers at the start of a line
    checkMergeConflictMarker(cur, ch, content, filePath, getSnippet, errors);

    if (cur.state === 'LINE_COMMENT') {
      stepLineComment(cur, ch);
      continue;
    }

    if (cur.state === 'BLOCK_COMMENT') {
      stepBlockComment(cur, ch, nextCh);
      continue;
    }

    if (cur.state === 'SINGLE_QUOTE' || cur.state === 'DOUBLE_QUOTE') {
      stepQuotedString(cur, ch, filePath, getSnippet, errors);
      continue;
    }

    if (cur.state === 'TEMPLATE') {
      stepTemplateLiteral(cur, ch, nextCh);
      continue;
    }

    if (cur.state === 'REGEX') {
      stepRegexLiteral(cur, ch, content, len, filePath, getSnippet, errors);
      continue;
    }

    // STATE: 'CODE'
    if (ch === '/' && nextCh === '/') {
      cur.state = 'LINE_COMMENT';
      cur.inIdentifier = false;
      cur.i += 2;
      cur.currentCol += 2;
      continue;
    }
    if (ch === '/' && nextCh === '*') {
      cur.state = 'BLOCK_COMMENT';
      cur.inIdentifier = false;
      cur.stringStartLine = cur.currentLine;
      cur.stringStartCol = cur.currentCol;
      cur.i += 2;
      cur.currentCol += 2;
      continue;
    }

    if (ch === '/') {
      // In JSX the sequence "</tag" closes an element; treating that slash as a
      // regex start made every .tsx/.jsx file report "Unterminated regular expression".
      if (allowsJsx && cur.lastNonWhitespaceChar === '<') {
        clearWordAndFlags(cur, ch);
        cur.lastTokenWasString = false;
        cur.i++;
        cur.currentCol++;
        continue;
      }
      if (isRegexStartContext(cur)) {
        cur.state = 'REGEX';
        cur.inRegexCharClass = false;
        cur.inIdentifier = false;
        cur.stringStartLine = cur.currentLine;
        cur.stringStartCol = cur.currentCol;
        cur.i++;
        cur.currentCol++;
        continue;
      }
    }

    // JSX text may contain contractions ("Don't", "it's") that are not string
    // delimiters; only the letter-quote-letter shape is treated as literal text.
    if (allowsJsx && (ch === "'" || ch === '"')) {
      const prevChar = cur.i > 0 ? content[cur.i - 1] : '';
      if (/[A-Za-z0-9]/.test(prevChar) && /[A-Za-z0-9]/.test(nextCh)) {
        clearWordAndFlags(cur, ch);
        cur.lastTokenWasString = false;
        cur.i++;
        cur.currentCol++;
        continue;
      }
    }

    if (ch === "'" || ch === '"') {
      if (cur.lastTokenWasString && cur.lastStringLine === cur.currentLine) {
        errors.push({
          file: filePath,
          stage: 'OXC_SYNTAX',
          line: cur.currentLine,
          column: cur.currentCol,
          message: 'Unexpected adjacent string literal without operator or separator (missing "|" or ",").',
          codeSnippet: getSnippet(cur.currentLine),
        });
      }
      cur.lastTokenWasString = false;
      cur.inIdentifier = false;
      cur.state = ch === "'" ? 'SINGLE_QUOTE' : 'DOUBLE_QUOTE';
      cur.stringStartLine = cur.currentLine;
      cur.stringStartCol = cur.currentCol;
      cur.i++;
      cur.currentCol++;
      continue;
    }

    if (ch === '`') {
      cur.lastTokenWasString = false;
      cur.inIdentifier = false;
      cur.state = 'TEMPLATE';
      cur.stringStartLine = cur.currentLine;
      cur.stringStartCol = cur.currentCol;
      cur.i++;
      cur.currentCol++;
      continue;
    }

    if ((ch === '>' || ch === ')' || ch === ']' || ch === ',' || ch === ';') && cur.lastNonWhitespaceChar === '|') {
      errors.push({
        file: filePath,
        stage: 'OXC_SYNTAX',
        line: cur.currentLine,
        column: cur.currentCol,
        message: `Unexpected trailing "|" operator before "${ch}".`,
        codeSnippet: getSnippet(cur.currentLine),
      });
    }

    if (ch === '(' || ch === '[' || ch === '{') {
      const isForHead =
        ch === '(' &&
        !cur.lastWordPrecededByDot &&
        (cur.lastWord === 'for' || (cur.lastWord === 'await' && cur.previousWord === 'for'));
      cur.bracketStack.push({
        char: ch,
        line: cur.currentLine,
        col: cur.currentCol,
        forHead: isForHead,
      });
      if (isForHead) cur.forHeadDepth++;
      cur.lastTokenWasString = false;
      clearWordAndFlags(cur, ch);
      cur.i++;
      cur.currentCol++;
      continue;
    }

    if (ch === ')' || ch === ']' || ch === '}') {
      const updated = handleClosingBracket(
        ch,
        filePath,
        cur.currentLine,
        cur.currentCol,
        cur.bracketStack,
        cur.forHeadDepth,
        cur.state,
        getSnippet,
        errors,
      );
      cur.forHeadDepth = updated.forHeadDepth;
      cur.state = updated.state;
      clearWordAndFlags(cur, ch);
      cur.lastTokenWasString = false;
      cur.i++;
      cur.currentCol++;
      continue;
    }

    if (ch === '\n') {
      cur.inIdentifier = false;
      cur.currentLine++;
      cur.currentCol = 1;
      cur.i++;
      continue;
    }
    if (/\s/.test(ch)) {
      cur.inIdentifier = false;
      cur.currentCol++;
      cur.i++;
      continue;
    }

    if (/[A-Za-z0-9_$]/.test(ch)) {
      if (!cur.inIdentifier) {
        cur.previousWord = cur.lastWord;
        cur.lastWordPrecededByDot = cur.lastNonWhitespaceChar === '.';
        cur.lastWord = ch;
        cur.inIdentifier = true;
      } else {
        cur.lastWord += ch;
      }
      cur.lastNonWhitespaceChar = ch;
      cur.lastTokenWasString = false;
      cur.lastBangWasPostfix = false;
      cur.lastWasArrow = false;
      cur.currentCol++;
      cur.i++;
      continue;
    }

    cur.inIdentifier = false;
    if (ch === '!') {
      cur.lastBangWasPostfix =
        /[A-Za-z0-9_$)\]]/.test(cur.lastNonWhitespaceChar) &&
        !(REGEX_PRECEDING_KEYWORDS.has(cur.lastWord) && !cur.lastWordPrecededByDot);
    } else {
      cur.lastBangWasPostfix = false;
    }
    cur.lastWasArrow = ch === '>' && cur.i > 0 && content[cur.i - 1] === '=';
    cur.lastWord = '';
    cur.lastWordPrecededByDot = false;
    cur.lastNonWhitespaceChar = ch;
    cur.lastTokenWasString = false;
    cur.currentCol++;
    cur.i++;
  }

  return collectEofAndBracketDiagnostics(
    filePath,
    cur.state,
    cur.stringStartLine,
    cur.stringStartCol,
    cur.bracketStack,
    getSnippet,
    errors,
  );
}

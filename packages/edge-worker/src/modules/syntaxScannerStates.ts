/**
 * Module: syntaxScannerStates.ts
 * Mutable cursor state and non-CODE state transition handlers for the fast
 * in-worker lexical syntax verifier (`syntaxScanner.ts`).
 *
 * Mutates a single `ScannerCursor` instance in place for zero per-character allocations.
 * Pure Web/JS only — zero Node.js imports (Cloudflare Edge Worker invariant).
 */

import type { LinterError } from '../types';
import { type BracketEntry, type SyntaxLexerState, REGEX_PRECEDING_KEYWORDS } from './syntaxScannerHelpers';

export interface ScannerCursor {
  i: number;
  currentLine: number;
  currentCol: number;
  state: SyntaxLexerState;
  stringStartLine: number;
  stringStartCol: number;
  lastNonWhitespaceChar: string;
  inRegexCharClass: boolean;
  lastTokenWasString: boolean;
  lastStringLine: number;
  lastWord: string;
  previousWord: string;
  lastWordPrecededByDot: boolean;
  forHeadDepth: number;
  inIdentifier: boolean;
  lastBangWasPostfix: boolean;
  lastWasArrow: boolean;
  bracketStack: BracketEntry[];
}

export function createScannerCursor(): ScannerCursor {
  return {
    i: 0,
    currentLine: 1,
    currentCol: 1,
    state: 'CODE',
    stringStartLine: 1,
    stringStartCol: 1,
    lastNonWhitespaceChar: '',
    inRegexCharClass: false,
    lastTokenWasString: false,
    lastStringLine: 0,
    lastWord: '',
    previousWord: '',
    lastWordPrecededByDot: false,
    forHeadDepth: 0,
    inIdentifier: false,
    lastBangWasPostfix: false,
    lastWasArrow: false,
    bracketStack: [],
  };
}

export function clearWordAndFlags(cur: ScannerCursor, nextChar: string): void {
  cur.lastNonWhitespaceChar = nextChar;
  cur.lastWord = '';
  cur.lastWordPrecededByDot = false;
  cur.inIdentifier = false;
  cur.lastBangWasPostfix = false;
  cur.lastWasArrow = false;
}

export function checkMergeConflictMarker(
  cur: ScannerCursor,
  ch: string,
  content: string,
  filePath: string,
  getSnippet: (lineNum: number) => string,
  errors: LinterError[],
): void {
  if (cur.currentCol === 1 && (ch === '<' || ch === '=' || ch === '>')) {
    const restOfLine = content.slice(cur.i, cur.i + 10);
    if (restOfLine.startsWith('<<<<<<<') || restOfLine.startsWith('=======') || restOfLine.startsWith('>>>>>>>')) {
      const marker = restOfLine.slice(0, 7);
      errors.push({
        file: filePath,
        stage: 'OXC_SYNTAX',
        line: cur.currentLine,
        column: cur.currentCol,
        message: `Git merge conflict marker detected ("${marker}"). Resolve all conflict markers before committing.`,
        codeSnippet: getSnippet(cur.currentLine),
      });
    }
  }
}

export function stepLineComment(cur: ScannerCursor, ch: string): void {
  if (ch === '\n') {
    cur.state = 'CODE';
    cur.currentLine++;
    cur.currentCol = 1;
  } else {
    cur.currentCol++;
  }
  cur.i++;
}

export function stepBlockComment(cur: ScannerCursor, ch: string, nextCh: string): void {
  if (ch === '*' && nextCh === '/') {
    cur.state = 'CODE';
    cur.i += 2;
    cur.currentCol += 2;
    return;
  }
  if (ch === '\n') {
    cur.currentLine++;
    cur.currentCol = 1;
  } else {
    cur.currentCol++;
  }
  cur.i++;
}

export function stepQuotedString(
  cur: ScannerCursor,
  ch: string,
  filePath: string,
  getSnippet: (lineNum: number) => string,
  errors: LinterError[],
): void {
  const quoteChar = cur.state === 'SINGLE_QUOTE' ? "'" : '"';
  if (ch === '\\') {
    cur.i += 2;
    cur.currentCol += 2;
    return;
  }
  if (ch === quoteChar) {
    cur.state = 'CODE';
    clearWordAndFlags(cur, quoteChar);
    cur.lastTokenWasString = true;
    cur.lastStringLine = cur.currentLine;
    cur.i++;
    cur.currentCol++;
    return;
  }
  if (ch === '\n') {
    errors.push({
      file: filePath,
      stage: 'OXC_SYNTAX',
      line: cur.stringStartLine,
      column: cur.stringStartCol,
      message: `Unterminated ${cur.state === 'SINGLE_QUOTE' ? 'single' : 'double'}-quoted string literal.`,
      codeSnippet: getSnippet(cur.stringStartLine),
    });
    cur.state = 'CODE';
    cur.inIdentifier = false;
    cur.currentLine++;
    cur.currentCol = 1;
    cur.i++;
    return;
  }
  cur.currentCol++;
  cur.i++;
}

export function stepTemplateLiteral(cur: ScannerCursor, ch: string, nextCh: string): void {
  if (ch === '\\') {
    cur.i += 2;
    cur.currentCol += 2;
    return;
  }
  if (ch === '$' && nextCh === '{') {
    cur.bracketStack.push({ char: '${', line: cur.currentLine, col: cur.currentCol });
    clearWordAndFlags(cur, '{');
    cur.state = 'CODE';
    cur.i += 2;
    cur.currentCol += 2;
    return;
  }
  if (ch === '`') {
    cur.state = 'CODE';
    clearWordAndFlags(cur, '`');
    cur.i++;
    cur.currentCol++;
    return;
  }
  if (ch === '\n') {
    cur.currentLine++;
    cur.currentCol = 1;
  } else {
    cur.currentCol++;
  }
  cur.i++;
}

export function stepRegexLiteral(
  cur: ScannerCursor,
  ch: string,
  content: string,
  len: number,
  filePath: string,
  getSnippet: (lineNum: number) => string,
  errors: LinterError[],
): void {
  if (ch === '\\') {
    cur.i += 2;
    cur.currentCol += 2;
    return;
  }
  if (ch === '[' && !cur.inRegexCharClass) {
    cur.inRegexCharClass = true;
    cur.i++;
    cur.currentCol++;
    return;
  }
  if (ch === ']' && cur.inRegexCharClass) {
    cur.inRegexCharClass = false;
    cur.i++;
    cur.currentCol++;
    return;
  }
  if (ch === '/' && !cur.inRegexCharClass) {
    cur.state = 'CODE';
    clearWordAndFlags(cur, '/');
    cur.i++;
    cur.currentCol++;
    while (cur.i < len && /[a-z]/i.test(content[cur.i])) {
      cur.i++;
      cur.currentCol++;
    }
    return;
  }
  if (ch === '\n') {
    errors.push({
      file: filePath,
      stage: 'OXC_SYNTAX',
      line: cur.stringStartLine,
      column: cur.stringStartCol,
      message: 'Unterminated regular expression literal.',
      codeSnippet: getSnippet(cur.stringStartLine),
    });
    cur.state = 'CODE';
    cur.inIdentifier = false;
    cur.currentLine++;
    cur.currentCol = 1;
    cur.i++;
    return;
  }
  cur.currentCol++;
  cur.i++;
}

const REGEX_PRECEDERS = '=([{:;,?!&|+-*^~<%';

export function isRegexStartContext(cur: ScannerCursor): boolean {
  const isBangRegex = cur.lastNonWhitespaceChar === '!' && !cur.lastBangWasPostfix;
  const isPrecederRegex =
    cur.lastNonWhitespaceChar !== '' &&
    (cur.lastNonWhitespaceChar === '!' ? isBangRegex : REGEX_PRECEDERS.includes(cur.lastNonWhitespaceChar));
  const isKeywordRegex =
    /[A-Za-z0-9_$]/.test(cur.lastNonWhitespaceChar) &&
    (REGEX_PRECEDING_KEYWORDS.has(cur.lastWord) || (cur.lastWord === 'of' && cur.forHeadDepth > 0)) &&
    !cur.lastWordPrecededByDot;
  return cur.lastNonWhitespaceChar === '' || isPrecederRegex || cur.lastWasArrow || isKeywordRegex;
}

import type { GeminiPatchPayload, FilePatchOperation, PatchBlock, CommitRequest } from '../types';
import { normalizeRepoPath } from '../../../../shared/repoPaths';
import { extractBalancedJsonObject, parseV2PatchPayloadFromCode } from '../../../../shared/patchPayloadParser';
import { extractPathFromCode } from './pathHints';

export { extractBalancedJsonObject, parseV2PatchPayloadFromCode };

export function isSearchReplace(text: string): boolean {
  return text.includes('<<<<<<<') && text.includes('=======') && text.includes('>>>>>>>');
}

const UNIFIED_HUNK_HEADER_RE = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@(?:\s.*)?$/;

interface ParsedUnifiedDiffSection {
  path: string;
  unifiedDiff: string;
}

function unwrapDiffFence(text: string): string {
  const trimmed = text.trim();
  const match = trimmed.match(/^```(?:diff|patch|udiff)?\r?\n([\s\S]*?)\r?\n```$/i);
  return match ? match[1] : text;
}

function extractUnifiedHeaderPath(line: string, prefix: '--- ' | '+++ '): string {
  const raw = line.slice(prefix.length).split('\t')[0].trim().replace(/^["']|["']$/g, '');
  if (!raw || raw === '/dev/null') return '';
  const stripped = prefix === '--- ' ? raw.replace(/^a\//, '') : raw.replace(/^b\//, '');
  return normalizeRepoPath(stripped);
}

function extractGitDiffTargetPath(line: string): string {
  const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
  if (!match || !match[2]) return '';
  return normalizeRepoPath(match[2].trim().replace(/^["']|["']$/g, ''));
}

function parseUnifiedDiffSections(
  rawText: string,
  fallbackPath: string,
): { hasUnifiedMarker: boolean; sections: ParsedUnifiedDiffSection[] | null } {
  const unwrapped = unwrapDiffFence(rawText);
  const normalized = unwrapped.replace(/\r\n/g, '\n');
  const lines = normalized.endsWith('\n') ? normalized.slice(0, -1).split('\n') : normalized.split('\n');

  const hasHeaderMarker = lines.some(
    (line) => UNIFIED_HUNK_HEADER_RE.test(line) || line.startsWith('diff --git '),
  );
  if (!hasHeaderMarker) {
    return { hasUnifiedMarker: false, sections: null };
  }

  type RawSection = {
    path: string;
    lines: string[];
    prelude: string[];
    hunkCount: number;
    hasFileHeader: boolean;
  };
  const makeSection = (): RawSection => ({
    path: '',
    lines: [],
    prelude: [],
    hunkCount: 0,
    hasFileHeader: false,
  });

  const completed: RawSection[] = [];
  let current = makeSection();
  let inHunk: { oldCount: number; newCount: number; oldSeen: number; newSeen: number } | null = null;

  const isHunkComplete = (): boolean =>
    !inHunk ||
    (inHunk.oldSeen >= inHunk.oldCount &&
      inHunk.newSeen >= inHunk.newCount &&
      inHunk.oldSeen + inHunk.newSeen > 0);

  const flushCurrent = (): void => {
    if (current.hunkCount > 0 || current.hasFileHeader) {
      completed.push(current);
    }
    current = makeSection();
    inHunk = null;
  };

  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      if (!isHunkComplete()) return { hasUnifiedMarker: true, sections: null };
      if (current.hunkCount > 0 || current.hasFileHeader) flushCurrent();
      current.path = extractGitDiffTargetPath(line);
      current.hasFileHeader = true;
      current.lines.push(line);
      continue;
    }

    if (line.startsWith('--- ') && (!inHunk || isHunkComplete())) {
      if (current.hunkCount > 0) flushCurrent();
      const fromPath = extractUnifiedHeaderPath(line, '--- ');
      if (!current.path && fromPath) current.path = fromPath;
      current.hasFileHeader = true;
      current.lines.push(line);
      inHunk = null;
      continue;
    }

    if (line.startsWith('+++ ') && (!inHunk || isHunkComplete())) {
      const toPath = extractUnifiedHeaderPath(line, '+++ ');
      if (toPath) current.path = toPath;
      current.hasFileHeader = true;
      current.lines.push(line);
      inHunk = null;
      continue;
    }

    const hunkMatch = line.match(UNIFIED_HUNK_HEADER_RE);
    if (hunkMatch) {
      if (!isHunkComplete()) return { hasUnifiedMarker: true, sections: null };
      const oldCount = hunkMatch[2] !== undefined ? parseInt(hunkMatch[2], 10) : 1;
      const newCount = hunkMatch[4] !== undefined ? parseInt(hunkMatch[4], 10) : 1;
      inHunk = { oldCount, newCount, oldSeen: 0, newSeen: 0 };
      current.hunkCount++;
      if (!current.path && current.prelude.length > 0) {
        current.path = extractSectionPath(current.prelude.join('\n'));
      }
      current.lines.push(line);
      continue;
    }

    if (inHunk) {
      if (line.startsWith(' ')) {
        current.lines.push(line);
        inHunk.oldSeen++;
        inHunk.newSeen++;
      } else if (line.startsWith('-')) {
        current.lines.push(line);
        inHunk.oldSeen++;
      } else if (line.startsWith('+')) {
        current.lines.push(line);
        inHunk.newSeen++;
      } else if (line === '') {
        if (inHunk.oldSeen < inHunk.oldCount || inHunk.newSeen < inHunk.newCount) {
          current.lines.push(' ');
          inHunk.oldSeen++;
          inHunk.newSeen++;
        } else {
          current.lines.push(line);
        }
      } else {
        current.lines.push(line);
      }
      continue;
    }

    current.prelude.push(line);
    if (current.hasFileHeader) {
      current.lines.push(line);
    }
  }

  if (!isHunkComplete()) {
    return { hasUnifiedMarker: true, sections: null };
  }
  flushCurrent();

  if (completed.length === 0 || completed.some((sec) => sec.hunkCount === 0)) {
    return { hasUnifiedMarker: true, sections: null };
  }

  const trimEmptyBoundaryLines = (sectionLines: string[]): string[] => {
    let start = 0;
    let end = sectionLines.length;
    while (start < end && sectionLines[start] === '') start += 1;
    while (end > start && sectionLines[end - 1] === '') end -= 1;
    return sectionLines.slice(start, end);
  };

  const sections: ParsedUnifiedDiffSection[] = completed.map((sec) => ({
    path: sec.path || fallbackPath,
    unifiedDiff: trimEmptyBoundaryLines(sec.lines).join('\n'),
  }));

  return { hasUnifiedMarker: true, sections };
}

export function isUnifiedDiffBlock(text: string): boolean {
  if (!text || text.includes('<<<<<<<')) return false;
  const { sections } = parseUnifiedDiffSections(text, '');
  return Boolean(sections && sections.length > 0);
}

export function extractSectionPath(sectionText: string): string {
  if (!sectionText || !sectionText.trim()) return '';

  const lines = sectionText.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmedLine = lines[i].trim();
    if (!trimmedLine) continue;

    const inlineMatch = trimmedLine.match(/(?:\/\/|#|\/\*)\s*(?:filepath|file|path):\s*([^\r\n*]+)/i);
    if (inlineMatch && inlineMatch[1]) {
      return normalizeRepoPath(inlineMatch[1].trim().replace(/^["']|["']$/g, ''));
    }

    const bareComment = trimmedLine.match(/^(?:\/\/|#|\/\*+)\s*([A-Za-z0-9_\-./\\]+\.[A-Za-z0-9]+)\s*\*?\/?$/);
    if (bareComment && bareComment[1]) {
      return normalizeRepoPath(bareComment[1]);
    }

    const headerMatch = trimmedLine.match(/^#{1,6}\s+(.+)$/);
    if (headerMatch && headerMatch[1]) {
      const cleaned = headerMatch[1].replace(/[`*]/g, '').trim();
      const labeled = cleaned.match(/(?:filepath|file|path)\s*[:=]\s*([A-Za-z0-9_\-./\\]+\.[A-Za-z0-9]+)/i);
      if (labeled && labeled[1]) return normalizeRepoPath(labeled[1]);
      const candidate = cleaned.replace(/[:;,]+$/, '').trim();
      if (/^[A-Za-z0-9_\-./\\]+\.[A-Za-z0-9]+$/.test(candidate)) {
        return normalizeRepoPath(candidate);
      }
    }
  }

  const fromCode = extractPathFromCode(sectionText);
  if (fromCode) return normalizeRepoPath(fromCode);
  return '';
}

/**
 * Parses search/replace blocks, unified diffs, or raw file content into both V2 GeminiPatchPayload and V1 CommitRequest.
 */
export function convertLegacyBlocksToV2Payload(
  codeText: string,
  defaultPath?: string,
): { payload: GeminiPatchPayload; legacyPayload: CommitRequest } | null {
  if (!codeText || codeText.trim().length === 0) return null;

  // Never convert an incomplete/streaming V2 JSON payload into a raw file creation
  if (/^\s*(?:```(?:json|md|markdown)?\s*)?\{\s*"(?:commitMessage|patches)"/.test(codeText)) {
    return null;
  }

  // If diff open markers are present, require balanced open/close markers (prevents premature harvest during streaming)
  if (codeText.includes('<<<<<<<')) {
    const openCount = (codeText.match(/^<{7}/gm) || []).length;
    const closeCount = (codeText.match(/^>{7}/gm) || []).length;
    if (openCount === 0 || openCount !== closeCount) {
      return null;
    }
  }

  const detectedPath = normalizeRepoPath(extractPathFromCode(codeText) || defaultPath || '');
  const hasDiffBlocks = isSearchReplace(codeText);
  const describePath = detectedPath || 'no path detected';

  if (hasDiffBlocks) {
    const fileOpsMap = new Map<string, PatchBlock[]>();
    const fileOrder: string[] = [];
    const regex = /<{7}[^\r\n]*\r?\n([\s\S]*?)\r?\n={7}\r?\n([\s\S]*?)\r?\n>{7}[^\r\n]*/g;
    let match: RegExpExecArray | null;
    let lastIndex = 0;
    let currentPath = detectedPath;

    while ((match = regex.exec(codeText)) !== null) {
      const preceding = codeText.substring(lastIndex, match.index);
      const sectionPath = extractSectionPath(preceding);
      if (sectionPath) {
        currentPath = sectionPath;
      }

      const activePath = currentPath;
      if (!fileOpsMap.has(activePath)) {
        fileOpsMap.set(activePath, []);
        fileOrder.push(activePath);
      }
      fileOpsMap.get(activePath)!.push({
        search: match[1],
        replace: match[2],
      });
      lastIndex = regex.lastIndex;
    }

    if (fileOrder.length > 0) {
      const patches: FilePatchOperation[] = fileOrder.map((path) => ({
        path,
        action: 'modify',
        blocks: fileOpsMap.get(path)!,
      }));

      const commitMessage =
        patches.length === 1
          ? `refactor(${patches[0].path || 'no path detected'}): apply search/replace patch`
          : `refactor(multi-file): apply search/replace across ${patches.length} files`;

      const payload: GeminiPatchPayload = {
        commitMessage,
        patches,
      };

      const legacyPayload: CommitRequest = {
        repo: '',
        message: payload.commitMessage,
        files: patches.map((p) => ({
          path: p.path,
          diff: codeText,
          patches: p.blocks || [],
        })),
      };

      return { payload, legacyPayload };
    }
  }

  // Unified diff (@@ -a,b +c,d @@): parse complete hunks or hold off while streaming
  const unifiedResult = parseUnifiedDiffSections(codeText, detectedPath);
  if (unifiedResult.hasUnifiedMarker) {
    if (!unifiedResult.sections || unifiedResult.sections.length === 0) {
      return null;
    }

    const patches: FilePatchOperation[] = unifiedResult.sections.map((sec) => ({
      path: sec.path,
      action: 'modify',
      unifiedDiff: sec.unifiedDiff,
    }));

    const commitMessage =
      patches.length === 1
        ? `refactor(${patches[0].path || 'no path detected'}): apply unified diff patch`
        : `refactor(multi-file): apply unified diff across ${patches.length} files`;

    const payload: GeminiPatchPayload = {
      commitMessage,
      patches,
    };

    const legacyPayload: CommitRequest = {
      repo: '',
      message: payload.commitMessage,
      files: patches.map((p) => ({
        path: p.path,
        diff: p.unifiedDiff,
      })),
    };

    return { payload, legacyPayload };
  }

  // Not search/replace or unified diff: Treat as full file update
  const fileOp: FilePatchOperation = {
    path: detectedPath,
    action: 'create',
    fullContent: codeText,
  };

  const payload: GeminiPatchPayload = {
    commitMessage: `feat(${describePath}): update file via Gemini Git Bridge`,
    patches: [fileOp],
  };

  const legacyPayload: CommitRequest = {
    repo: '',
    message: payload.commitMessage,
    files: [
      {
        path: detectedPath,
        content: codeText,
      },
    ],
  };

  return { payload, legacyPayload };
}

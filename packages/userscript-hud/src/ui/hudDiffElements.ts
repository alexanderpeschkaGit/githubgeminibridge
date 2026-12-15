import type { GeminiPatchPayload, PatchFileDiffSummary } from '../../../../shared/types';
import {
  EOL_ONLY_DIFF_META_LINE,
  buildPatchDiffViews,
  parseUnifiedDiffLines,
  summarizePatchDiffs,
  type PatchDiffFileView,
} from '../services/v2PatchDiff';

const TRUNCATED_META_RE = /^\.\.\.\s*\[.*truncated.*\]$/i;

export function makeEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  textContent?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (textContent !== undefined) el.textContent = textContent;
  return el;
}

export function copyTextSafely(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    return navigator.clipboard
      .writeText(text)
      .then(() => true)
      .catch(() => fallbackCopyText(text));
  }
  return Promise.resolve(fallbackCopyText(text));
}

function fallbackCopyText(text: string): boolean {
  if (typeof document === 'undefined' || typeof document.createElement !== 'function') return false;
  try {
    const textarea = document.createElement('textarea');
    textarea.value = text;
    textarea.style.cssText = 'position:fixed;left:-9999px;top:-9999px;opacity:0;';
    document.body?.appendChild?.(textarea);
    textarea.select?.();
    const ok = typeof document.execCommand === 'function' ? document.execCommand('copy') : false;
    textarea.remove?.();
    return ok;
  } catch {
    return false;
  }
}

export function downloadJsonFile(filename: string, content: string): boolean {
  if (typeof document === 'undefined' || typeof Blob === 'undefined') return false;
  if (typeof URL === 'undefined' || typeof URL.createObjectURL !== 'function') return false;
  try {
    const blob = new Blob([content], { type: 'application/json;charset=utf-8' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    link.download = filename;
    link.style.display = 'none';
    document.body?.appendChild?.(link);
    link.click?.();
    link.remove?.();
    setTimeout(() => {
      try {
        URL.revokeObjectURL?.(url);
      } catch {}
    }, 500);
    return true;
  } catch {
    return false;
  }
}

export function isEolOnlyDiffView(fileView: PatchDiffFileView): boolean {
  return (
    fileView.additions === 0 &&
    fileView.deletions === 0 &&
    fileView.unifiedDiff.includes(EOL_ONLY_DIFF_META_LINE)
  );
}

export function appendMetaSummaryBadges(target: HTMLElement, files: PatchDiffFileView[]): void {
  if (files.some(isEolOnlyDiffView)) {
    target.appendChild(makeEl('span', undefined, ' · '));
    target.appendChild(makeEl('span', 'hud-diff-meta-tag eol', 'EOL only'));
  }
  if (files.some((f) => Boolean(f.truncated))) {
    target.appendChild(makeEl('span', undefined, ' · '));
    target.appendChild(makeEl('span', 'hud-diff-meta-tag truncated', 'truncated'));
  }
}

export function createItemDiffDeltaElement(
  payload: GeminiPatchPayload,
  workerDiffs?: PatchFileDiffSummary[],
): HTMLElement | null {
  const files = buildPatchDiffViews(payload, workerDiffs);
  if (files.length === 0) return null;
  const summary = summarizePatchDiffs(files);
  const el = makeEl('div', 'hud-patch-delta-line');
  el.appendChild(makeEl('span', undefined, `${summary.fileCount} file${summary.fileCount === 1 ? '' : 's'} · `));
  el.appendChild(makeEl('span', 'hud-delta-add', `+${summary.additions}`));
  el.appendChild(makeEl('span', undefined, ' '));
  el.appendChild(makeEl('span', 'hud-delta-del', `-${summary.deletions}`));
  appendMetaSummaryBadges(el, files);
  return el;
}

export function renderFileDiffBlock(fileView: PatchDiffFileView, defaultExpanded: boolean): HTMLElement {
  const block = makeEl('div', 'hud-diff-file-block');
  let expanded = defaultExpanded;
  const eolOnly = isEolOnlyDiffView(fileView);

  const headerBtn = makeEl('button', 'hud-diff-file-header');
  headerBtn.type = 'button';
  headerBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');

  const left = makeEl('span', 'hud-diff-file-left');
  const caret = makeEl('span', undefined, expanded ? '▾' : '▸');
  const actionTag = makeEl('span', `hud-diff-action-tag ${fileView.action}`, fileView.action.toUpperCase());
  const pathEl = makeEl('span', 'hud-diff-file-path', fileView.path);
  pathEl.title = fileView.path;
  left.appendChild(caret);
  left.appendChild(actionTag);
  left.appendChild(pathEl);

  const right = makeEl('span', 'hud-diff-file-right');
  if (eolOnly) {
    const eolTag = makeEl('span', 'hud-diff-meta-tag eol', 'EOL only');
    eolTag.title = 'Only line endings (CRLF/LF) or trailing newline changed';
    right.appendChild(eolTag);
  }
  right.appendChild(makeEl('span', 'hud-delta-add', `+${fileView.additions}`));
  right.appendChild(makeEl('span', 'hud-delta-del', `-${fileView.deletions}`));
  if (fileView.truncated) {
    const truncTag = makeEl('span', 'hud-diff-meta-tag truncated', 'truncated');
    truncTag.title = 'Diff preview truncated due to size budget — switch to V2 JSON for full patch';
    right.appendChild(truncTag);
  }
  right.appendChild(makeEl('span', 'hud-diff-source-tag', fileView.source === 'worker' ? 'worker' : 'local'));

  headerBtn.appendChild(left);
  headerBtn.appendChild(right);
  block.appendChild(headerBtn);

  const codeWrap = makeEl('div', 'hud-diff-code');
  codeWrap.style.display = expanded ? 'block' : 'none';
  const lines = parseUnifiedDiffLines(fileView.unifiedDiff);
  if (lines.length === 0) {
    codeWrap.appendChild(
      makeEl(
        'div',
        fileView.truncated ? 'hud-diff-line meta truncated' : 'hud-diff-line meta',
        fileView.truncated
          ? '\\ Diff truncated (preview budget exceeded — switch to V2 JSON for full patch)'
          : '\\ No diff lines available',
      ),
    );
  } else {
    let hasTruncatedLine = false;
    for (const line of lines) {
      if (line.type === 'meta') {
        const isEolMeta = line.text === EOL_ONLY_DIFF_META_LINE;
        const isTruncMeta = TRUNCATED_META_RE.test(line.text);
        if (isTruncMeta) hasTruncatedLine = true;
        const extraClass = isEolMeta ? ' eol' : isTruncMeta ? ' truncated' : '';
        const row = makeEl('div', `hud-diff-line meta${extraClass}`);
        row.appendChild(makeEl('span', undefined, line.text));
        codeWrap.appendChild(row);
      } else if (line.type === 'hunk') {
        const row = makeEl('div', 'hud-diff-line hunk');
        row.appendChild(makeEl('span', undefined, line.text));
        codeWrap.appendChild(row);
      } else {
        const row = makeEl('div', `hud-diff-line ${line.type}`);
        row.appendChild(makeEl('span', 'hud-diff-ln', line.oldLineNumber ? String(line.oldLineNumber) : ''));
        row.appendChild(makeEl('span', 'hud-diff-ln', line.newLineNumber ? String(line.newLineNumber) : ''));
        row.appendChild(makeEl('span', undefined, line.text));
        codeWrap.appendChild(row);
      }
    }
    if (fileView.truncated && !hasTruncatedLine) {
      codeWrap.appendChild(makeEl('div', 'hud-diff-line meta truncated', '... [diff truncated]'));
    }
  }
  block.appendChild(codeWrap);

  headerBtn.onclick = () => {
    expanded = !expanded;
    headerBtn.setAttribute('aria-expanded', expanded ? 'true' : 'false');
    caret.textContent = expanded ? '▾' : '▸';
    codeWrap.style.display = expanded ? 'block' : 'none';
  };

  return block;
}

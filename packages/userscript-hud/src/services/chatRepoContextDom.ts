/**
 * Host DOM traversal helpers for chat/AI Studio repository context detection.
 * Strictly read-only, Trusted-Types safe (safe DOM text APIs only), and zero circular imports.
 */

export const DEFAULT_MAX_DOM_CHARS = 120_000;

export interface ElementLike {
  id?: string;
  tagName?: string;
  className?: string;
  nodeType?: number;
  nodeValue?: string | null;
  textContent?: string | null;
  parentNode?: ElementLike | null;
  childNodes?: ArrayLike<unknown>;
  children?: ArrayLike<unknown>;
  getAttribute?: (name: string) => string | null;
  querySelectorAll?: (selector: string) => ArrayLike<ElementLike>;
}

const EXCLUDED_TAG_NAMES = new Set([
  'NAV',
  'ASIDE',
  'SCRIPT',
  'STYLE',
  'NOSCRIPT',
  'PRE',
  'CODE-BLOCK',
  'MS-CODE-BLOCK',
  'TEXTAREA',
  'INPUT',
  'SVG',
  'CANVAS',
  'IFRAME',
  'MS-CODE-EDITOR',
  'MS-FILE-VIEWER',
  'MS-DIFF-VIEWER',
  'MS-FILE-TREE',
  'MS-APP-PREVIEW',
  'MS-CONSOLE-PANEL',
]);

const EXCLUDED_CLASS_NAMES = new Set(['monaco-editor', 'cm-editor', 'code-block', 'code-container']);

const SPECIFIC_CONVERSATION_SELECTOR = [
  'chat-window',
  'infinite-scroller',
  'user-query',
  'model-response',
  'message-content',
  '[data-message-author-role]',
  'ms-chat-session',
  'ms-chat-turn',
  'ms-prompt-renderer',
  '.chat-session-content',
  '.turn-content',
  'ms-system-instructions',
].join(', ');

const FALLBACK_CONVERSATION_SELECTOR = 'main';

export function isExcludedElement(node: unknown): boolean {
  if (!node || typeof node !== 'object') return false;
  const el = node as ElementLike;
  if (el.id === 'gemini-edge-hud-root') return true;
  if (typeof el.tagName === 'string' && EXCLUDED_TAG_NAMES.has(el.tagName.toUpperCase())) return true;
  const classStr =
    `${typeof el.className === 'string' ? el.className : ''} ${typeof el.getAttribute === 'function' ? el.getAttribute('class') || '' : ''}`.trim();
  if (classStr && classStr.split(/\s+/).some((cls) => EXCLUDED_CLASS_NAMES.has(cls.toLowerCase()))) return true;
  if (typeof el.getAttribute === 'function') {
    const role = (el.getAttribute('role') || '').trim().toLowerCase();
    if (role === 'navigation' || role === 'code' || role === 'textbox') return true;
    const contentEditable = (el.getAttribute('contenteditable') || '').trim().toLowerCase();
    if (contentEditable === 'true' || contentEditable === 'plaintext-only') return true;
    if ((el.getAttribute('aria-label') || '').toLowerCase().includes('sidebar')) return true;
  }
  return false;
}

function appendText(raw: string, chunks: string[], state: { len: number; max: number }): void {
  if (!raw || state.len >= state.max) return;
  const remaining = state.max - state.len;
  const prefix = chunks.length > 0 ? '\n' : '';
  if (remaining <= prefix.length) {
    state.len = state.max;
    return;
  }
  const slice = raw.slice(0, remaining - prefix.length);
  if (prefix) chunks.push(prefix);
  chunks.push(slice);
  state.len += prefix.length + slice.length;
}

function collectNodeText(node: unknown, chunks: string[], state: { len: number; max: number }): void {
  if (!node || state.len >= state.max) return;
  if (typeof node === 'string') {
    appendText(node, chunks, state);
    return;
  }
  const el = node as ElementLike;
  if (el.nodeType === 3) {
    if (el.nodeValue) appendText(el.nodeValue, chunks, state);
    return;
  }
  if (isExcludedElement(el)) return;
  const kids = el.childNodes?.length ? el.childNodes : el.children?.length ? el.children : null;
  if (kids) {
    if (typeof el.nodeType !== 'number' && el.textContent) appendText(el.textContent, chunks, state);
    for (let i = 0; i < kids.length && state.len < state.max; i++) collectNodeText(kids[i], chunks, state);
    return;
  }
  if (el.textContent) appendText(el.textContent, chunks, state);
}

export function collectConversationTextFromDom(root?: ParentNode | null, maxChars = DEFAULT_MAX_DOM_CHARS): string {
  const safeMax = Number.isFinite(maxChars) && maxChars > 0 ? Math.floor(maxChars) : DEFAULT_MAX_DOM_CHARS;
  const searchRoot = (root ??
    (typeof document !== 'undefined' ? document.body || document.documentElement : null)) as ElementLike | null;
  if (!searchRoot) return '';
  const chunks: string[] = [];
  const state = { len: 0, max: safeMax };

  const filterValid = (nodes: ElementLike[]): ElementLike[] =>
    nodes.filter((el) => {
      for (let cur: ElementLike | null | undefined = el; cur; cur = cur === searchRoot ? null : cur.parentNode) {
        if (isExcludedElement(cur)) return false;
      }
      return true;
    });

  let valid: ElementLike[] = [];
  if (typeof searchRoot.querySelectorAll === 'function') {
    valid = filterValid(Array.from(searchRoot.querySelectorAll(SPECIFIC_CONVERSATION_SELECTOR)));
    if (valid.length === 0) {
      valid = filterValid(Array.from(searchRoot.querySelectorAll(FALLBACK_CONVERSATION_SELECTOR)));
    }
  }

  if (valid.length > 0) {
    const validSet = new Set(valid);
    for (const container of valid) {
      let nested = false;
      for (let cur = container.parentNode; cur; cur = cur.parentNode)
        if (validSet.has(cur)) {
          nested = true;
          break;
        }
      if (!nested && state.len < state.max) collectNodeText(container, chunks, state);
    }
    return chunks.join('');
  }
  collectNodeText(searchRoot, chunks, state);
  return chunks.join('');
}

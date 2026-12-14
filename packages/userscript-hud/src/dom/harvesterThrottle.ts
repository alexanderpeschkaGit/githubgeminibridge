export const DEFAULT_HARVEST_DEBOUNCE_MS = 300;
export const DEFAULT_HARVEST_MAX_WAIT_MS = 1200;
export const MAX_STREAMING_DEFER_POLLS = 20;
export const STREAMING_ATTRIBUTE_FILTER = ['aria-busy', 'data-is-streaming', 'data-streaming', 'class'] as const;

const HUD_ROOT_ID = 'gemini-edge-hud-root';
const CANVAS_SELECTOR =
  'immersive-editor, code-immersive-panel, canvas-panel, [data-canvas-editor], [data-test-id*="canvas"]';
const STREAMING_SELECTOR =
  '[aria-busy="true"], [data-is-streaming="true"], .streaming, .response-streaming, .loading-indicator';
const TURN_TAGS = new Set(['MODEL-RESPONSE', 'MS-CHAT-TURN', 'MESSAGE-CONTENT']);

export const TRANSCRIPT_ROOT_SELECTORS = [
  'chat-window',
  'ms-chat-session',
  'ms-autoscroll-container',
  '.chat-session-content',
  'infinite-scroller',
  'main',
  '[role="main"]',
] as const;

export interface DebouncedScheduler {
  schedule(): void;
  flush(): void;
  cancel(): void;
}

export function isNodeInsideHudRoot(node: Node | null | undefined): boolean {
  let cur: unknown = node;
  while (cur && typeof cur === 'object') {
    const el = cur as {
      id?: string;
      host?: unknown;
      parentElement?: unknown;
      parentNode?: unknown;
      getAttribute?: (k: string) => string | null;
    };
    if (el.id === HUD_ROOT_ID || el.getAttribute?.('id') === HUD_ROOT_ID) return true;
    cur = el.host ?? el.parentElement ?? el.parentNode ?? null;
  }
  return false;
}

/** Returns true when every mutation record originates inside `#gemini-edge-hud-root`. */
export function isHudInternalMutation(records: MutationRecord[] | null | undefined): boolean {
  if (!Array.isArray(records) || records.length === 0) return false;
  return records.every((rec) => {
    if (isNodeInsideHudRoot(rec.target)) return true;
    if (rec.type !== 'childList') return false;
    const added = rec.addedNodes ? Array.from(rec.addedNodes) : [];
    const removed = rec.removedNodes ? Array.from(rec.removedNodes) : [];
    return added.length + removed.length > 0 && added.every(isNodeInsideHudRoot) && removed.every(isNodeInsideHudRoot);
  });
}

/** Selects the narrowest chat transcript/main container holding chat turns (fallback `document.body`). */
export function resolveHarvesterObserveTarget(doc: Document | null | undefined): HTMLElement | null {
  if (!doc) return null;
  if (typeof doc.querySelector === 'function') {
    const canvasEl = doc.querySelector(CANVAS_SELECTOR);
    for (const selector of TRANSCRIPT_ROOT_SELECTORS) {
      const candidate = doc.querySelector(selector) as HTMLElement | null;
      if (!candidate || isNodeInsideHudRoot(candidate)) continue;
      if (canvasEl && typeof candidate.contains === 'function' && !candidate.contains(canvasEl)) continue;
      return candidate;
    }
  }
  return (doc.body as HTMLElement | null) || (doc.documentElement as HTMLElement | null) || null;
}

function hasActiveStopButton(container: HTMLElement): boolean {
  if (typeof container.querySelectorAll !== 'function') return false;
  for (const btn of Array.from(container.querySelectorAll<HTMLButtonElement>('button'))) {
    const cls = btn.className || '';
    if (cls.includes('ggb-inline-btn') || cls.includes('ggb-canvas-btn') || btn.disabled) continue;
    if (typeof btn.closest === 'function' && btn.closest('pre, code-block, ms-code-block')) continue;
    const label = `${btn.getAttribute?.('aria-label') || ''} ${btn.textContent || ''}`.trim().toLowerCase();
    const testId = (btn.getAttribute?.('data-test-id') || '').toLowerCase();
    if (
      label === 'stop' ||
      /\bstop\b.*(?:generat|stream|respons)/.test(label) ||
      cls.includes('stop-button') ||
      testId.includes('stop')
    ) {
      return true;
    }
  }
  return false;
}

/** Returns true if a bounded ancestor response container signals active streaming. */
export function isElementActivelyStreaming(el: HTMLElement | null | undefined): boolean {
  for (let depth = 0, cur = el; depth < 12 && cur; depth += 1, cur = cur.parentElement) {
    const tag = (cur.tagName || '').toUpperCase();
    if (tag === 'BODY' || tag === 'HTML') break;
    if (
      cur.getAttribute?.('aria-busy') === 'true' ||
      cur.getAttribute?.('data-is-streaming') === 'true' ||
      cur.getAttribute?.('data-streaming') === 'true'
    ) {
      return true;
    }
    const classes = String(cur.className || '').split(/\s+/);
    if (classes.some((c) => c === 'streaming' || c === 'response-streaming' || c === 'is-streaming')) return true;
    const isTurn =
      TURN_TAGS.has(tag) ||
      classes.includes('response-container') ||
      classes.includes('model-response') ||
      cur.getAttribute?.('data-turn-role') != null ||
      cur.getAttribute?.('data-message-author-role') != null;
    if (isTurn && (cur.querySelector?.(STREAMING_SELECTOR) || hasActiveStopButton(cur))) return true;
  }
  return false;
}

export function createDebouncedScheduler(
  fn: () => void,
  delayMs = DEFAULT_HARVEST_DEBOUNCE_MS,
  maxWaitMs = DEFAULT_HARVEST_MAX_WAIT_MS,
): DebouncedScheduler {
  const safeDelay = Number.isFinite(delayMs) ? Math.max(0, delayMs) : DEFAULT_HARVEST_DEBOUNCE_MS;
  let isRunning = false;
  if (safeDelay === 0) {
    const runSync = () => {
      if (isRunning) return;
      isRunning = true;
      try {
        fn();
      } finally {
        isRunning = false;
      }
    };
    return { schedule: runSync, flush: runSync, cancel() {} };
  }

  let timerId: ReturnType<typeof setTimeout> | null = null;
  let firstAt: number | null = null;
  const clear = () => {
    if (timerId !== null) {
      clearTimeout(timerId);
      timerId = null;
    }
  };
  const invoke = () => {
    clear();
    firstAt = null;
    fn();
  };

  return {
    schedule() {
      clear();
      const now = Date.now();
      if (firstAt === null) firstAt = now;
      const wait = maxWaitMs > safeDelay ? Math.max(0, Math.min(safeDelay, maxWaitMs - (now - firstAt))) : safeDelay;
      if (wait === 0) return invoke();
      timerId = setTimeout(invoke, wait);
    },
    flush: invoke,
    cancel() {
      clear();
      firstAt = null;
    },
  };
}

/**
 * Watches direct children of `observedRoot.parentElement` (and `doc.body` when distinct)
 * so same-route container swaps or late-mounted sibling Canvas panels trigger re-targeting.
 */
export function attachRootContainerWatcher(
  observedRoot: HTMLElement,
  doc: Document,
  onRootChange: () => void,
): MutationObserver | null {
  if (typeof MutationObserver !== 'function' || !observedRoot || !doc) return null;
  const targets: Node[] = [];
  const parent = observedRoot.parentElement;
  if (parent && parent !== doc.documentElement && !isNodeInsideHudRoot(parent)) {
    targets.push(parent);
  }
  if (doc.body && doc.body !== observedRoot && !targets.includes(doc.body) && !isNodeInsideHudRoot(doc.body)) {
    targets.push(doc.body);
  }
  if (targets.length === 0) return null;

  const watcher = new MutationObserver((records) => {
    if (isHudInternalMutation(records)) return;
    onRootChange();
  });
  for (const target of targets) {
    watcher.observe(target, { childList: true, subtree: false });
  }
  return watcher;
}

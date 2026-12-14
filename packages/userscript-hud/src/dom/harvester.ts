import type { HarvestedPatch } from '../types';
import { processCanvasCards } from './harvesterCanvas';
import {
  attachRootContainerWatcher,
  createDebouncedScheduler,
  DEFAULT_HARVEST_DEBOUNCE_MS,
  isHudInternalMutation,
  resolveHarvesterObserveTarget,
  STREAMING_ATTRIBUTE_FILTER,
} from './harvesterThrottle';
import { createHarvesterBlockProcessor, isElementConnected } from './harvesterBlockProcessor';

export { extractPathFromCode } from './pathHints';
export {
  isSearchReplace,
  isUnifiedDiffBlock,
  parseV2PatchPayloadFromCode,
  convertLegacyBlocksToV2Payload,
} from './patchParser';
export { processCanvasCards } from './harvesterCanvas';
export {
  isCanonicalExamplePatchPayload,
  isInsideRepairPromptContainer,
  isUserAuthoredElement,
} from './harvesterGuards';
export {
  attachRootContainerWatcher,
  DEFAULT_HARVEST_DEBOUNCE_MS,
  isElementActivelyStreaming,
  isHudInternalMutation,
  MAX_STREAMING_DEFER_POLLS,
  resolveHarvesterObserveTarget,
  STREAMING_ATTRIBUTE_FILTER,
} from './harvesterThrottle';

/**
 * Starts the DOM Harvester MutationObserver.
 * Watches for code blocks and Gemini Canvas cards, attaching Trusted-Types-safe buttons.
 */
export type DomHarvesterObserver = MutationObserver & { rescan?: () => void };

export interface DomHarvesterOptions {
  debounceMs?: number;
}

export function startDomHarvester(
  onPatchHarvested: (patch: HarvestedPatch) => void,
  onInlineApply: (patch: HarvestedPatch) => void,
  onInlineCheck?: (patch: HarvestedPatch) => void,
  options?: DomHarvesterOptions,
): DomHarvesterObserver {
  const debounceMs = options?.debounceMs ?? DEFAULT_HARVEST_DEBOUNCE_MS;

  let observedRoot: HTMLElement | null = null;
  let rootWatcher: MutationObserver | null = null;
  let isDisconnected = false;
  let isManualFlush = false;
  const obsOptions: MutationObserverInit = {
    childList: true,
    subtree: true,
    characterData: true,
    attributes: true,
    attributeFilter: [...STREAMING_ATTRIBUTE_FILTER],
  };

  const processor = createHarvesterBlockProcessor({
    debounceMs,
    isManualFlush: () => isManualFlush,
    scheduleScan: () => scheduler.schedule(),
    onPatchHarvested,
    onInlineApply,
    onInlineCheck,
  });

  function scanDOM() {
    if (isDisconnected || typeof document === 'undefined') return;
    ensureObserveTarget();
    const queryRoot = observedRoot || document;
    processor.refreshPendingPathFills();
    processor.reattachMissingInlineButtons(queryRoot);
    const blocks = queryRoot.querySelectorAll<HTMLElement>(
      'code-block:not([data-ggh-processed]), ms-code-block:not([data-ggh-processed]), pre:not([data-ggh-processed])',
    );
    blocks.forEach((el) => {
      if (el.tagName.toLowerCase() === 'pre' && el.closest('code-block, ms-code-block')) {
        processor.markElementProcessed(el);
        return;
      }
      processor.processCodeBlock(el);
    });
    processCanvasCards(onInlineApply);
  }

  const scheduler = createDebouncedScheduler(scanDOM, debounceMs);

  const observer = new MutationObserver((records) => {
    if (isDisconnected || isHudInternalMutation(records)) return;
    ensureObserveTarget();
    scheduler.schedule();
  });

  const rawDisconnect = observer.disconnect.bind(observer);

  function ensureObserveTarget(): void {
    if (isDisconnected || typeof document === 'undefined') return;
    const nextRoot = resolveHarvesterObserveTarget(document);
    if (!nextRoot) return;
    const currentConnected = isElementConnected(observedRoot, document);
    const canRefineRoot =
      observedRoot === document.body ||
      observedRoot === document.documentElement ||
      (typeof nextRoot.contains === 'function' && observedRoot !== null && nextRoot.contains(observedRoot));
    if (!observedRoot || !currentConnected || (observedRoot !== nextRoot && canRefineRoot)) {
      if (observedRoot) rawDisconnect();
      if (rootWatcher) {
        rootWatcher.disconnect();
        rootWatcher = null;
      }
      observedRoot = nextRoot;
      observer.observe(nextRoot, obsOptions);
      if (nextRoot !== document.body && nextRoot !== document.documentElement) {
        rootWatcher = attachRootContainerWatcher(nextRoot, document, () => {
          if (isDisconnected) return;
          ensureObserveTarget();
          scheduler.schedule();
        });
      }
    }
  }

  if (typeof document !== 'undefined') {
    if (document.body || document.documentElement) {
      ensureObserveTarget();
    } else {
      document.addEventListener(
        'DOMContentLoaded',
        () => {
          if (isDisconnected) return;
          ensureObserveTarget();
          scheduler.schedule();
        },
        { once: true },
      );
    }
    isManualFlush = true;
    try {
      scanDOM();
    } finally {
      isManualFlush = false;
    }
  }

  observer.disconnect = () => {
    isDisconnected = true;
    scheduler.cancel();
    if (rootWatcher) {
      rootWatcher.disconnect();
      rootWatcher = null;
    }
    rawDisconnect();
  };

  (observer as DomHarvesterObserver).rescan = () => {
    if (isDisconnected) return;
    isManualFlush = true;
    try {
      scheduler.flush();
    } finally {
      isManualFlush = false;
    }
  };
  return observer as DomHarvesterObserver;
}


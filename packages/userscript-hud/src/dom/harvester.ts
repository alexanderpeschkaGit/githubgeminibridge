import type { HarvestedPatch } from '../types';
import { createStablePatchId } from '../services/patchIdentity';
import {
  canInheritPathFromHeading,
  extractPathFromCode,
  fillMissingPatchPaths,
  refreshPatchPathFromDom,
} from './pathHints';
import {
  isSearchReplace,
  parseV2PatchPayloadFromCode,
  convertLegacyBlocksToV2Payload,
} from './patchParser';
import { processCanvasCards } from './harvesterCanvas';
import {
  hasInlineBtn,
  resolveCodeBlockScope,
  findCopyButton,
  findCodeHeader,
  readCodeBlock,
  buildPatchFromCode,
  createInlineCheckButton,
  createInlineApplyButton,
  attachInlineButtons,
} from './harvesterDomHelpers';

export { extractPathFromCode } from './pathHints';
export {
  isSearchReplace,
  parseV2PatchPayloadFromCode,
  convertLegacyBlocksToV2Payload,
} from './patchParser';
export { processCanvasCards } from './harvesterCanvas';
export {
  hasInlineBtn,
  resolveCodeBlockScope,
  findCopyButton,
  findCodeHeader,
  readCodeBlock,
  buildPatchFromCode,
  createInlineCheckButton,
  createInlineApplyButton,
  attachInlineButtons,
};


  /**
   * Starts the DOM Harvester MutationObserver.
   * Watches for code blocks and Gemini Canvas cards, attaching Trusted-Types-safe buttons.
   */
export type DomHarvesterObserver = MutationObserver & { rescan?: () => void };

export function startDomHarvester(
  onPatchHarvested: (patch: HarvestedPatch) => void,
  onInlineApply: (patch: HarvestedPatch) => void,
  onInlineCheck?: (patch: HarvestedPatch) => void
): DomHarvesterObserver {
  const processedSet = new WeakSet<Element>();
  const pendingPathFills: Array<{
    element: HTMLElement;
    codeText: string;
    patch: HarvestedPatch;
  }> = [];

  /** Streaming can render the heading after the block; retry pending paths on every scan. */
  function refreshPendingPathFills(): void {
    for (let index = pendingPathFills.length - 1; index >= 0; index -= 1) {
      const pending = pendingPathFills[index];
      if (!canInheritPathFromHeading(pending.patch) || pending.element.isConnected === false) {
        pendingPathFills.splice(index, 1);
        continue;
      }
      if (fillMissingPatchPaths(pending.patch, extractPathFromCode(pending.codeText, pending.element))) {
        pendingPathFills.splice(index, 1);
      }
    }
  }

  function processCodeBlock(pre: HTMLElement) {
    if (processedSet.has(pre) || pre.getAttribute('data-ggh-processed') === 'true') {
      return;
    }

    // Button/header lookups stay inside this code block so a sibling header is never claimed.
    const scope = resolveCodeBlockScope(pre);
    const searchRootsEarly: Array<Element | DocumentFragment | null | undefined> = [
      pre.shadowRoot,
      scope.shadowRoot,
      scope,
      pre,
    ];
    const hasApplyBtn = searchRootsEarly.some(
      (root) => root && typeof root.querySelector === 'function' && root.querySelector('.ggb-inline-btn:not(.ggb-inline-check-btn)')
    );
    const hasCheckBtn = searchRootsEarly.some(
      (root) => root && typeof root.querySelector === 'function' && root.querySelector('.ggb-inline-check-btn')
    );
    if (hasApplyBtn && hasCheckBtn) {
      processedSet.add(pre);
      pre.setAttribute('data-ggh-processed', 'true');
      return;
    }
    if (hasApplyBtn && !hasCheckBtn) {
      // Try to add missing check button without reprocessing full harvest
      const { codeEl: retrofitCodeEl, codeText: retrofitCodeText } = readCodeBlock(pre);
      const retrofitPatch = buildPatchFromCode(pre, retrofitCodeText);
      const bindRetrofitCheck = (checkBtn: HTMLButtonElement) => {
        checkBtn.onclick = (e) => {
          e.preventDefault();
          e.stopPropagation();
          if (!retrofitPatch) return;
          refreshPatchPathFromDom(retrofitPatch, retrofitCodeText, pre);
          if (typeof onInlineCheck === 'function') {
            onInlineCheck(retrofitPatch);
          }
        };
      };
      const copyBtn = findCopyButton(searchRootsEarly);
      if (copyBtn && copyBtn.parentElement && !copyBtn.parentElement.querySelector('.ggb-inline-check-btn')) {
        const checkBtn = createInlineCheckButton();
        bindRetrofitCheck(checkBtn);
        copyBtn.parentElement.insertBefore(checkBtn, copyBtn);
        processedSet.add(pre);
        pre.setAttribute('data-ggh-processed', 'true');
        return;
      }
      const codeHeader = findCodeHeader(searchRootsEarly, pre, retrofitCodeEl);
      if (codeHeader && !codeHeader.querySelector('.ggb-inline-check-btn')) {
        const checkBtn = createInlineCheckButton();
        bindRetrofitCheck(checkBtn);
        codeHeader.appendChild(checkBtn);
        processedSet.add(pre);
        pre.setAttribute('data-ggh-processed', 'true');
        return;
      }
      processedSet.add(pre);
      pre.setAttribute('data-ggh-processed', 'true');
      return;
    }

    const { codeEl, codeText } = readCodeBlock(pre);
    if (codeText.length < 15) return;

    const harvested = buildPatchFromCode(pre, codeText);

    if (!harvested) return;

    // Only mark as processed AFTER a successful harvest.
    // If the JSON is incomplete or streaming, leave the element unflagged so subsequent observer ticks re-try automatically as tokens arrive.
    processedSet.add(pre);
    pre.setAttribute('data-ggh-processed', 'true');
    const innerPre = (pre.shadowRoot || pre).querySelector('pre');
    if (innerPre) {
      processedSet.add(innerPre);
      innerPre.setAttribute('data-ggh-processed', 'true');
    }

    const currentPatch = harvested;

    // Create Trusted-Types-safe inline action button
    const btn = document.createElement('button');
    btn.className = 'ggb-inline-btn';
    btn.style.cssText = `
      display: inline-flex !important;
      align-items: center !important;
      gap: 6px !important;
      padding: 5px 12px !important;
      background: linear-gradient(135deg, #0284c7, #0369a1) !important;
      color: #ffffff !important;
      border: 1px solid #38bdf8 !important;
      border-radius: 8px !important;
      font-family: ui-sans-serif, system-ui, sans-serif !important;
      font-size: 12px !important;
      font-weight: 600 !important;
      cursor: pointer !important;
      box-shadow: 0 2px 8px rgba(0,0,0,0.35) !important;
      margin: 6px !important;
      z-index: 2147483647 !important;
      user-select: none !important;
      transition: all 0.2s ease !important;
    `;
    btn.textContent =
      harvested.mode === 'v2_json' ? '⚡ Push Patch (/api/patch)' : '🚀 Push via Bridge';

    btn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      // The full answer (and with it the filename heading) is guaranteed to be
      // rendered by the time the user clicks, so resolve a missing path now.
      refreshPatchPathFromDom(currentPatch, codeText, pre);
      onInlineApply(currentPatch);
    };

    const checkBtn = createInlineCheckButton();
    checkBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      refreshPatchPathFromDom(currentPatch, codeText, pre);
      if (typeof onInlineCheck === 'function') {
        onInlineCheck(currentPatch);
      }
    };

    const searchRoots: Array<Element | DocumentFragment | null | undefined> = [
      pre.shadowRoot,
      scope.shadowRoot,
      scope,
      pre,
    ];

    const copyBtn = findCopyButton(searchRoots);
    let attached = false;

    if (copyBtn && copyBtn.parentElement) {
      const parent = copyBtn.parentElement;
      if (!hasInlineBtn(parent)) {
        parent.insertBefore(btn, copyBtn);
        parent.insertBefore(checkBtn, btn);
        attached = true;
      } else {
        // If buttons exist, try to append check if missing
        if (!parent.querySelector('.ggb-inline-check-btn')) {
          parent.appendChild(checkBtn);
        }
        attached = true;
      }
    }

    if (!attached) {
      const codeHeader = findCodeHeader(searchRoots, pre, codeEl);
      if (codeHeader) {
        if (!hasInlineBtn(codeHeader)) {
          codeHeader.appendChild(btn);
          if (!codeHeader.querySelector('.ggb-inline-check-btn')) {
            codeHeader.appendChild(checkBtn);
          }
          attached = true;
        } else {
          attached = true;
        }
      }
    }

    if (!attached) {
      pre.style.position = 'relative';
      btn.style.position = 'absolute';
      btn.style.top = '8px';
      btn.style.right = '190px';
      checkBtn.style.position = 'absolute';
      checkBtn.style.top = '8px';
      checkBtn.style.right = '8px';
      pre.appendChild(btn);
      pre.appendChild(checkBtn);
    }

    if (canInheritPathFromHeading(currentPatch)) {
      pendingPathFills.push({ element: pre, codeText, patch: currentPatch });
    }

    onPatchHarvested(currentPatch);
  }

  function scanDOM() {
    refreshPendingPathFills();
    const blocks = document.querySelectorAll<HTMLElement>(
      'code-block:not([data-ggh-processed]), ms-code-block:not([data-ggh-processed]), pre:not([data-ggh-processed])'
    );
    blocks.forEach((el) => {
      if (el.tagName.toLowerCase() === 'pre' && el.closest('code-block, ms-code-block')) {
        processedSet.add(el);
        el.setAttribute('data-ggh-processed', 'true');
        return;
      }
      processCodeBlock(el);
    });
    processCanvasCards(onInlineApply);
  }

  let scanScheduled = false;
  function scheduleScan() {
    if (scanScheduled) return;
    scanScheduled = true;
    const schedule = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : (fn: () => void) => setTimeout(fn, 50);
    schedule(() => {
      scanScheduled = false;
      scanDOM();
    });
  }

  const observer = new MutationObserver(() => {
    scheduleScan();
  });

  if (typeof document !== 'undefined') {
    const obsOptions: MutationObserverInit = { childList: true, subtree: true, characterData: true };
    if (document.documentElement || document.body) {
      observer.observe((document.documentElement || document.body)!, obsOptions);
    } else {
      document.addEventListener('DOMContentLoaded', () => {
        scheduleScan();
        if (document.documentElement || document.body) {
          observer.observe((document.documentElement || document.body)!, obsOptions);
        }
      });
    }
    scanDOM();
  }

  (observer as DomHarvesterObserver).rescan = scheduleScan;
  return observer as DomHarvesterObserver;
}

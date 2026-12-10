import type { HarvestedPatch } from "../types";
import { createStablePatchId } from "../services/patchIdentity";
import {
  canInheritPathFromHeading,
  extractPathFromCode,
  fillMissingPatchPaths,
  refreshPatchPathFromDom,
} from "./pathHints";
import {
  isSearchReplace,
  parseV2PatchPayloadFromCode,
  convertLegacyBlocksToV2Payload,
} from "./patchParser";
import { processCanvasCards } from "./harvesterCanvas";
import {
  attachInlineButtonsToBlock,
  createInlineApplyButton,
  createInlineCheckButton,
  isCanonicalExamplePatchPayload,
  isInsideRepairPromptContainer,
  isUserAuthoredElement,
  queryInlineButtons,
  removeInlineButtonsFromRoots,
  resolveCodeBlockScope,
} from "./harvesterGuards";

export { extractPathFromCode } from "./pathHints";
export {
  isSearchReplace,
  parseV2PatchPayloadFromCode,
  convertLegacyBlocksToV2Payload,
} from "./patchParser";
export { processCanvasCards } from "./harvesterCanvas";
export {
  isCanonicalExamplePatchPayload,
  isInsideRepairPromptContainer,
  isUserAuthoredElement,
} from "./harvesterGuards";

function readCodeBlock(pre: HTMLElement): {
  codeEl: HTMLElement;
  codeText: string;
} {
  const codeEl =
    (pre.shadowRoot || pre).querySelector("code") ||
    pre.querySelector("code") ||
    pre;
  const codeText = (codeEl.textContent || "").trim();
  return { codeEl, codeText };
}

function getSearchRoots(
  pre: HTMLElement,
  scope: HTMLElement,
): Array<Element | DocumentFragment | null | undefined> {
  return [pre.shadowRoot, scope.shadowRoot, scope, pre];
}

/** Parses a code block into a harvested patch without touching the DOM or queue. */
function buildPatchFromCode(
  pre: HTMLElement,
  codeText: string,
): HarvestedPatch | null {
  const v2Payload = parseV2PatchPayloadFromCode(codeText);
  if (v2Payload) {
    if (isCanonicalExamplePatchPayload(v2Payload)) return null;
    return {
      id: createStablePatchId("v2_json", v2Payload),
      mode: "v2_json",
      commitMessage: v2Payload.commitMessage,
      payload: v2Payload,
      timestamp: new Date().toLocaleTimeString(),
    };
  }

  if (!isSearchReplace(codeText)) return null;

  const detectedPath = extractPathFromCode(codeText, pre);
  const converted = convertLegacyBlocksToV2Payload(
    codeText,
    detectedPath || undefined,
  );
  if (!converted) return null;

  return {
    id: createStablePatchId("v1_search_replace", converted.payload),
    mode: "v1_search_replace",
    commitMessage: converted.payload.commitMessage,
    payload: converted.payload,
    legacyPayload: converted.legacyPayload,
    timestamp: new Date().toLocaleTimeString(),
  };
}

/**
 * Starts the DOM Harvester MutationObserver.
 * Watches for code blocks and Gemini Canvas cards, attaching Trusted-Types-safe buttons.
 */
export type DomHarvesterObserver = MutationObserver & { rescan?: () => void };

export function startDomHarvester(
  onPatchHarvested: (patch: HarvestedPatch) => void,
  onInlineApply: (patch: HarvestedPatch) => void,
  onInlineCheck?: (patch: HarvestedPatch) => void,
): DomHarvesterObserver {
  const processedSet = new WeakSet<Element>();
  const harvestedBlocks = new WeakMap<
    HTMLElement,
    { patch: HarvestedPatch; codeText: string }
  >();
  const pendingPathFills: Array<{
    element: HTMLElement;
    codeText: string;
    patch: HarvestedPatch;
  }> = [];

  function markProcessed(pre: HTMLElement): void {
    processedSet.add(pre);
    pre.setAttribute("data-ggh-processed", "true");
    const innerPre = (pre.shadowRoot || pre).querySelector("pre");
    if (innerPre) {
      processedSet.add(innerPre);
      innerPre.setAttribute("data-ggh-processed", "true");
    }
  }

  function buildBoundApplyButton(
    pre: HTMLElement,
    patch: HarvestedPatch,
    codeText: string,
  ): HTMLButtonElement {
    const btn = createInlineApplyButton(patch.mode);
    btn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      // The full answer (and with it the filename heading) is guaranteed to be
      // rendered by the time the user clicks, so resolve a missing path now.
      refreshPatchPathFromDom(patch, codeText, pre);
      onInlineApply(patch);
    };
    return btn;
  }

  function buildBoundCheckButton(
    pre: HTMLElement,
    patch: HarvestedPatch,
    codeText: string,
  ): HTMLButtonElement {
    const checkBtn = createInlineCheckButton();
    checkBtn.onclick = (e) => {
      e.preventDefault();
      e.stopPropagation();
      refreshPatchPathFromDom(patch, codeText, pre);
      if (typeof onInlineCheck === "function") {
        onInlineCheck(patch);
      }
    };
    return checkBtn;
  }

  /** Streaming can render the heading after the block; retry pending paths on every scan. */
  function refreshPendingPathFills(): void {
    for (let index = pendingPathFills.length - 1; index >= 0; index -= 1) {
      const pending = pendingPathFills[index];
      if (
        !canInheritPathFromHeading(pending.patch) ||
        pending.element.isConnected === false
      ) {
        pendingPathFills.splice(index, 1);
        continue;
      }
      if (
        fillMissingPatchPaths(
          pending.patch,
          extractPathFromCode(pending.codeText, pending.element),
        )
      ) {
        pendingPathFills.splice(index, 1);
      }
    }
  }

  /** Re-attaches inline buttons stripped by SPA header re-renders and handles virtualized element reuse. */
  function reattachMissingInlineButtons(): void {
    const processed = document.querySelectorAll<HTMLElement>(
      'code-block[data-ggh-processed="true"], ms-code-block[data-ggh-processed="true"], pre[data-ggh-processed="true"]',
    );
    processed.forEach((el) => {
      if (
        el.tagName.toLowerCase() === "pre" &&
        el.closest("code-block, ms-code-block")
      ) {
        return;
      }
      if (isUserAuthoredElement(el) || isInsideRepairPromptContainer(el)) {
        return;
      }

      const scope = resolveCodeBlockScope(el);
      const searchRoots = getSearchRoots(el, scope);
      const { codeEl, codeText } = readCodeBlock(el);
      const cached = harvestedBlocks.get(el);

      // Case B: virtualized DOM recycled this processed wrapper for different code text
      if (cached && cached.codeText !== codeText) {
        removeInlineButtonsFromRoots(searchRoots);
        if (codeText.length < 15) {
          harvestedBlocks.delete(el);
          return;
        }
        const nextPatch = buildPatchFromCode(el, codeText);
        if (!nextPatch) {
          harvestedBlocks.delete(el);
          return;
        }
        harvestedBlocks.set(el, { patch: nextPatch, codeText });
        attachInlineButtonsToBlock({
          pre: el,
          codeEl,
          searchRoots,
          applyBtn: buildBoundApplyButton(el, nextPatch, codeText),
          checkBtn: buildBoundCheckButton(el, nextPatch, codeText),
        });
        if (canInheritPathFromHeading(nextPatch)) {
          pendingPathFills.push({ element: el, codeText, patch: nextPatch });
        }
        onPatchHarvested(nextPatch);
        return;
      }

      // Case A: header re-rendered on the same code text, dropping apply and/or check button
      const { hasApplyBtn, hasCheckBtn } = queryInlineButtons(searchRoots);
      if (hasApplyBtn && hasCheckBtn) return;
      if (codeText.length < 15) return;

      const patch = cached?.patch ?? buildPatchFromCode(el, codeText);
      if (!patch) return;
      if (!cached) {
        harvestedBlocks.set(el, { patch, codeText });
      }
      attachInlineButtonsToBlock({
        pre: el,
        codeEl,
        searchRoots,
        applyBtn: hasApplyBtn
          ? null
          : buildBoundApplyButton(el, patch, codeText),
        checkBtn: hasCheckBtn
          ? null
          : buildBoundCheckButton(el, patch, codeText),
      });
    });
  }

  function processCodeBlock(pre: HTMLElement) {
    if (
      processedSet.has(pre) ||
      pre.getAttribute("data-ggh-processed") === "true"
    ) {
      return;
    }

    if (isUserAuthoredElement(pre) || isInsideRepairPromptContainer(pre)) {
      markProcessed(pre);
      return;
    }

    // Button/header lookups stay inside this code block so a sibling header is never claimed.
    const scope = resolveCodeBlockScope(pre);
    const searchRoots = getSearchRoots(pre, scope);
    const { hasApplyBtn, hasCheckBtn } = queryInlineButtons(searchRoots);
    if (hasApplyBtn && hasCheckBtn) {
      const { codeText: existingCodeText } = readCodeBlock(pre);
      if (existingCodeText.length >= 15) {
        const existingPatch = buildPatchFromCode(pre, existingCodeText);
        if (existingPatch) {
          harvestedBlocks.set(pre, {
            patch: existingPatch,
            codeText: existingCodeText,
          });
        }
      }
      markProcessed(pre);
      return;
    }
    if (hasApplyBtn && !hasCheckBtn) {
      // Retrofit missing check button without reprocessing full harvest
      const { codeEl: retrofitCodeEl, codeText: retrofitCodeText } =
        readCodeBlock(pre);
      const retrofitPatch = buildPatchFromCode(pre, retrofitCodeText);
      if (retrofitPatch) {
        harvestedBlocks.set(pre, {
          patch: retrofitPatch,
          codeText: retrofitCodeText,
        });
        attachInlineButtonsToBlock({
          pre,
          codeEl: retrofitCodeEl,
          searchRoots,
          applyBtn: null,
          checkBtn: buildBoundCheckButton(pre, retrofitPatch, retrofitCodeText),
          allowAbsoluteFallback: false,
        });
      }
      markProcessed(pre);
      return;
    }

    const { codeEl, codeText } = readCodeBlock(pre);
    if (codeText.length < 15) return;

    const harvested = buildPatchFromCode(pre, codeText);
    if (!harvested) return;

    // Only mark as processed AFTER a successful harvest.
    // If the JSON is incomplete or streaming, leave the element unflagged so subsequent observer ticks re-try automatically as tokens arrive.
    markProcessed(pre);
    harvestedBlocks.set(pre, { patch: harvested, codeText });

    attachInlineButtonsToBlock({
      pre,
      codeEl,
      searchRoots,
      applyBtn: buildBoundApplyButton(pre, harvested, codeText),
      checkBtn: buildBoundCheckButton(pre, harvested, codeText),
    });

    if (canInheritPathFromHeading(harvested)) {
      pendingPathFills.push({ element: pre, codeText, patch: harvested });
    }

    onPatchHarvested(harvested);
  }

  function scanDOM() {
    refreshPendingPathFills();
    reattachMissingInlineButtons();
    const blocks = document.querySelectorAll<HTMLElement>(
      "code-block:not([data-ggh-processed]), ms-code-block:not([data-ggh-processed]), pre:not([data-ggh-processed])",
    );
    blocks.forEach((el) => {
      if (
        el.tagName.toLowerCase() === "pre" &&
        el.closest("code-block, ms-code-block")
      ) {
        processedSet.add(el);
        el.setAttribute("data-ggh-processed", "true");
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
    const schedule =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame
        : (fn: () => void) => setTimeout(fn, 50);
    schedule(() => {
      scanScheduled = false;
      scanDOM();
    });
  }

  const observer = new MutationObserver(() => {
    scheduleScan();
  });

  if (typeof document !== "undefined") {
    const obsOptions: MutationObserverInit = {
      childList: true,
      subtree: true,
      characterData: true,
    };
    if (document.documentElement || document.body) {
      observer.observe(
        (document.documentElement || document.body)!,
        obsOptions,
      );
    } else {
      document.addEventListener("DOMContentLoaded", () => {
        scheduleScan();
        if (document.documentElement || document.body) {
          observer.observe(
            (document.documentElement || document.body)!,
            obsOptions,
          );
        }
      });
    }
    scanDOM();
  }

  (observer as DomHarvesterObserver).rescan = scheduleScan;
  return observer as DomHarvesterObserver;
}

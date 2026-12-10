import type { HarvestedPatch } from "../types";
import { createStablePatchId } from "../services/patchIdentity";
import { extractPathFromCode } from "./pathHints";
import {
  isSearchReplace,
  parseV2PatchPayloadFromCode,
  convertLegacyBlocksToV2Payload,
} from "./patchParser";

/** Strict Canvas-only container roots; never includes generic `div` or `section`. */
export const CANVAS_CONTAINER_SELECTOR =
  'immersive-editor, code-immersive-panel, canvas-panel, [data-canvas-editor], [data-test-id*="canvas"]';

/** Dedicated editor/code surface inside a Canvas container. */
export const CANVAS_CONTENT_SELECTOR =
  '[contenteditable="true"], .cm-content, pre, code, [class*="editor-content"], [class*="canvas-content"]';

const EXPORT_BUTTON_PATTERN = /export(?:ieren)?/i;
const EXCLUDED_EXPORT_PATTERN =
  /export\s+to\s+(?:docs|sheets)|in\s+google\s+(?:docs|tabellen)/i;

function isCanvasCodeExportButton(button: HTMLButtonElement): boolean {
  const cls = button.className || "";
  if (cls.includes("ggb-canvas-btn") || cls.includes("ggb-inline-btn")) {
    return false;
  }
  const combinedLabel =
    `${button.textContent || ""} ${button.getAttribute("aria-label") || ""}`.trim();
  if (!combinedLabel || !EXPORT_BUTTON_PATTERN.test(combinedLabel)) {
    return false;
  }
  if (EXCLUDED_EXPORT_PATTERN.test(combinedLabel)) {
    return false;
  }
  return true;
}

function buildCanvasPatch(cardText: string): HarvestedPatch | null {
  const trimmed = cardText.trim();
  if (!trimmed) return null;

  const v2Payload = parseV2PatchPayloadFromCode(trimmed);
  if (v2Payload) {
    return {
      id: createStablePatchId("v2_json", v2Payload),
      mode: "v2_json",
      commitMessage: v2Payload.commitMessage,
      payload: v2Payload,
      timestamp: new Date().toLocaleTimeString(),
    };
  }

  const detectedPath = extractPathFromCode(trimmed, null);
  const converted = convertLegacyBlocksToV2Payload(trimmed, detectedPath || "");
  if (!converted) return null;

  const mode = isSearchReplace(trimmed) ? "v1_search_replace" : "v2_json";
  return {
    id: createStablePatchId(mode, converted.payload),
    mode,
    commitMessage: converted.payload.commitMessage,
    payload: converted.payload,
    legacyPayload: converted.legacyPayload,
    timestamp: new Date().toLocaleTimeString(),
  };
}

function createCanvasPushButton(): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.className = "ggb-canvas-btn";
  btn.setAttribute("data-ggh-canvas-processed", "true");
  btn.style.cssText = `
    display: inline-flex !important;
    align-items: center !important;
    gap: 6px !important;
    padding: 5px 12px !important;
    background: #0284c7 !important;
    color: #ffffff !important;
    border: 1px solid #38bdf8 !important;
    border-radius: 8px !important;
    font-family: ui-sans-serif, system-ui, sans-serif !important;
    font-size: 12px !important;
    font-weight: 600 !important;
    cursor: pointer !important;
    margin-right: 8px !important;
    z-index: 2147483647 !important;
  `;
  btn.textContent = "🚀 Push Canvas to GitHub";
  return btn;
}

/**
 * Scans only dedicated Gemini Canvas containers and attaches a Trusted-Types-safe
 * push button next to eligible Canvas export buttons. Every inspected button inside
 * a Canvas container is stamped `data-ggh-canvas-processed="true"` on first pass.
 */
export function processCanvasCards(
  onInlineApply: (patch: HarvestedPatch) => void,
): void {
  const containers = Array.from(
    document.querySelectorAll<HTMLElement>(CANVAS_CONTAINER_SELECTOR),
  );
  if (containers.length === 0) return;

  for (const container of containers) {
    const candidateButtons = Array.from(
      container.querySelectorAll<HTMLButtonElement>(
        "button:not([data-ggh-canvas-processed])",
      ),
    );

    for (const button of candidateButtons) {
      // Mark every inspected Canvas button immediately so streaming ticks skip it.
      button.setAttribute("data-ggh-canvas-processed", "true");

      if (!isCanvasCodeExportButton(button)) {
        continue;
      }

      const headerBar = button.parentElement;
      if (!headerBar || headerBar.querySelector(".ggb-canvas-btn")) {
        continue;
      }

      const pushBtn = createCanvasPushButton();
      pushBtn.onclick = (e) => {
        e.preventDefault();
        e.stopPropagation();

        const card =
          button.closest<HTMLElement>(CANVAS_CONTAINER_SELECTOR) || container;
        const contentArea = card.querySelector<HTMLElement>(
          CANVAS_CONTENT_SELECTOR,
        );
        if (!contentArea) return;

        const patch = buildCanvasPatch(contentArea.textContent || "");
        if (patch) {
          onInlineApply(patch);
        }
      };

      headerBar.insertBefore(pushBtn, button);
    }
  }
}

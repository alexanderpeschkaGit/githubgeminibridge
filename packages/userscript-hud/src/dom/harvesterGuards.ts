import type {
  FilePatchOperation,
  GeminiPatchPayload,
} from "../../../../shared/types";
import { CANONICAL_V2_PATCH_EXAMPLE } from "../../../../shared/promptContracts";
import type { HarvestedPatch } from "../types";

export const REPAIR_PROMPT_HEADER_MARKER =
  "#solve Linter & Preflight Repair Prompt";
export const CI_FAILURE_PROMPT_HEADER_MARKER =
  "#solve CI Workflow Failure Repair Prompt";

// Simple/compound comma-separated selectors only (DOM-shim safe: no CSS `i` flags or descendant combinators).
const USER_AUTHORED_SELECTOR = [
  "user-query",
  "user-query-content",
  '[data-message-author-role="user"]',
  ".user-query-bubble-with-background",
  ".query-text",
  ".user-prompt-container",
  '[data-turn-role="user"]',
  '[data-turn-role="User"]',
  ".chat-turn-container.user",
  'ms-prompt-chunk[data-role="user"]',
].join(", ");

const TURN_CONTAINER_SELECTOR = [
  "user-query",
  "ms-chat-turn",
  "model-response",
  "message-content",
  ".chat-turn-container",
  ".user-prompt-container",
  "[data-message-author-role]",
  "[data-turn-role]",
  "article",
].join(", ");

export interface AttachInlineButtonsOptions {
  pre: HTMLElement;
  codeEl: HTMLElement;
  searchRoots: Array<Element | DocumentFragment | null | undefined>;
  applyBtn?: HTMLButtonElement | null;
  checkBtn?: HTMLButtonElement | null;
  allowAbsoluteFallback?: boolean;
}

/** Returns true if the element sits inside a user-authored Gemini or AI Studio turn. */
export function isUserAuthoredElement(el: HTMLElement): boolean {
  if (typeof el.closest === "function" && el.closest(USER_AUTHORED_SELECTOR)) {
    return true;
  }
  let current: HTMLElement | null = el;
  for (let depth = 0; depth < 8 && current; depth += 1) {
    if (typeof current.getAttribute === "function") {
      const turnRole = current.getAttribute("data-turn-role")?.toLowerCase();
      const authorRole = current
        .getAttribute("data-message-author-role")
        ?.toLowerCase();
      if (turnRole === "user" || authorRole === "user") {
        return true;
      }
    }
    current = current.parentElement;
  }
  return false;
}

/**
 * Returns true if the element sits inside a bounded turn/message container
 * (never document.body or document.documentElement) whose text contains the #solve repair header.
 */
export function isInsideRepairPromptContainer(el: HTMLElement): boolean {
  let current: HTMLElement | null = el;
  while (current) {
    const tag = (current.tagName || "").toUpperCase();
    if (tag === "BODY" || tag === "HTML") break;
    if (
      typeof current.matches === "function" &&
      current.matches(TURN_CONTAINER_SELECTOR)
    ) {
      const trimmed = (current.textContent || "").trimStart();
      if (
        trimmed.startsWith(REPAIR_PROMPT_HEADER_MARKER) ||
        trimmed.startsWith(CI_FAILURE_PROMPT_HEADER_MARKER)
      ) {
        return true;
      }
    }
    current = current.parentElement;
  }
  return false;
}

function matchesCanonicalExampleEntry(op: FilePatchOperation): boolean {
  const canonical = CANONICAL_V2_PATCH_EXAMPLE.patches.find(
    (entry) => entry.path === op.path && entry.action === op.action,
  );
  if (!canonical) return false;
  if (op.action === "modify") {
    const canonicalSearch = canonical.blocks?.[0]?.search;
    return Boolean(
      canonicalSearch &&
        Array.isArray(op.blocks) &&
        op.blocks.length > 0 &&
        op.blocks.every((block) => block.search === canonicalSearch),
    );
  }
  if (op.action === "create") {
    return op.fullContent === canonical.fullContent;
  }
  return op.action === "delete";
}

/**
 * Rejects the canonical documentation/example V2 payload while still allowing
 * legitimate real edits to files that happen to share a path like `src/example.ts`.
 */
export function isCanonicalExamplePatchPayload(
  payload: GeminiPatchPayload,
): boolean {
  if (
    !payload ||
    !Array.isArray(payload.patches) ||
    payload.patches.length === 0
  ) {
    return false;
  }
  const canonicalPaths = CANONICAL_V2_PATCH_EXAMPLE.patches.map(
    (entry) => entry.path,
  );
  const payloadPaths = new Set(
    payload.patches.map((entry) => (entry.path || "").trim()),
  );
  if (
    canonicalPaths.every((canonicalPath) => payloadPaths.has(canonicalPath))
  ) {
    return true;
  }
  return payload.patches.every(matchesCanonicalExampleEntry);
}

export function resolveCodeBlockScope(pre: HTMLElement): HTMLElement {
  const closestBlock = pre.closest(
    "code-block, ms-code-block",
  ) as HTMLElement | null;
  if (closestBlock) return closestBlock;
  const parent = pre.parentElement;
  if (parent && typeof parent.querySelectorAll === "function") {
    const codeBlocksInParent = parent.querySelectorAll(
      "pre, code-block, ms-code-block",
    );
    if (codeBlocksInParent.length <= 1) {
      return parent;
    }
  }
  return pre;
}

export function queryInlineButtons(
  roots: Array<Element | DocumentFragment | null | undefined>,
): { hasApplyBtn: boolean; hasCheckBtn: boolean } {
  let hasApplyBtn = false;
  let hasCheckBtn = false;
  for (const root of roots) {
    if (!root || typeof root.querySelector !== "function") continue;
    if (
      !hasApplyBtn &&
      root.querySelector(".ggb-inline-btn:not(.ggb-inline-check-btn)")
    ) {
      hasApplyBtn = true;
    }
    if (!hasCheckBtn && root.querySelector(".ggb-inline-check-btn")) {
      hasCheckBtn = true;
    }
    if (hasApplyBtn && hasCheckBtn) break;
  }
  return { hasApplyBtn, hasCheckBtn };
}

export function removeInlineButtonsFromRoots(
  roots: Array<Element | DocumentFragment | null | undefined>,
): void {
  const seen = new Set<Element>();
  for (const root of roots) {
    if (!root || typeof root.querySelectorAll !== "function") continue;
    const buttons = Array.from(root.querySelectorAll(".ggb-inline-btn"));
    for (const btn of buttons) {
      if (seen.has(btn)) continue;
      seen.add(btn);
      if (typeof btn.remove === "function") {
        btn.remove();
      } else if (
        btn.parentElement &&
        typeof btn.parentElement.removeChild === "function"
      ) {
        btn.parentElement.removeChild(btn);
      } else if (
        btn.parentElement &&
        Array.isArray(
          (btn.parentElement as unknown as { children?: unknown[] }).children,
        )
      ) {
        const list = (btn.parentElement as unknown as { children: unknown[] })
          .children;
        const idx = list.indexOf(btn);
        if (idx !== -1) list.splice(idx, 1);
      }
    }
  }
}

export function findCopyButton(
  roots: Array<Element | DocumentFragment | null | undefined>,
): HTMLElement | null {
  for (const root of roots) {
    if (!root || typeof root.querySelector !== "function") continue;
    const bySelector = root.querySelector<HTMLElement>(
      'button[aria-label*="Copy"], button[aria-label*="copy"], button[aria-label*="Kopieren"], button[aria-label*="kopieren"], button[data-test-id*="copy"], button.copy-button, copy-button',
    );
    if (
      bySelector &&
      !(bySelector.className || "").includes("ggb-inline-btn")
    ) {
      return bySelector;
    }
    const allButtons = Array.from(
      root.querySelectorAll<HTMLButtonElement>("button"),
    );
    for (const btn of allButtons) {
      const cls = btn.className || "";
      if (cls.includes("ggb-inline-btn") || cls.includes("ggb-canvas-btn")) {
        continue;
      }
      const label = (
        btn.getAttribute("aria-label") ||
        btn.textContent ||
        ""
      ).toLowerCase();
      if (label.includes("copy") || label.includes("kopier")) {
        return btn;
      }
    }
  }
  return null;
}

export function findCodeHeader(
  roots: Array<Element | DocumentFragment | null | undefined>,
  pre: HTMLElement,
  codeEl: HTMLElement,
): HTMLElement | null {
  for (const root of roots) {
    if (!root || typeof root.querySelectorAll !== "function") continue;
    const candidates = Array.from(
      root.querySelectorAll<HTMLElement>(
        '.code-block-decoration, .code-header, [class*="header"], header',
      ),
    );
    for (const el of candidates) {
      if (el === pre || el === codeEl || el === codeEl.parentElement) continue;
      if (typeof el.contains === "function" && el.contains(codeEl)) continue;
      return el;
    }
  }
  return null;
}

/** Single source of truth for the Trusted-Types-safe inline check button. */
export function createInlineCheckButton(): HTMLButtonElement {
  const checkBtn = document.createElement("button");
  checkBtn.className = "ggb-inline-btn ggb-inline-check-btn";
  checkBtn.style.cssText = `
    display: inline-flex !important;
    align-items: center !important;
    gap: 6px !important;
    padding: 5px 10px !important;
    background: linear-gradient(135deg, #334155, #1e293b) !important;
    color: #e2e8f0 !important;
    border: 1px solid #475569 !important;
    border-radius: 8px !important;
    font-family: ui-sans-serif, system-ui, sans-serif !important;
    font-size: 12px !important;
    font-weight: 600 !important;
    cursor: pointer !important;
    box-shadow: 0 2px 8px rgba(0,0,0,0.35) !important;
    margin: 6px 0 6px 6px !important;
    z-index: 2147483647 !important;
    user-select: none !important;
    transition: all 0.2s ease !important;
  `;
  checkBtn.textContent = "🔍 Check Patch";
  checkBtn.title =
    "Check this patch only (dry-run, no commit). Does not include other queued changes.";
  return checkBtn;
}

/** Single source of truth for the Trusted-Types-safe inline apply button. */
export function createInlineApplyButton(
  mode: HarvestedPatch["mode"],
): HTMLButtonElement {
  const btn = document.createElement("button");
  btn.className = "ggb-inline-btn";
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
    mode === "v2_json" ? "⚡ Push Patch (/api/patch)" : "🚀 Push via Bridge";
  return btn;
}

/** Attaches missing inline apply/check buttons to a code block's copy toolbar, header, or overlay fallback. */
export function attachInlineButtonsToBlock(
  options: AttachInlineButtonsOptions,
): boolean {
  const {
    pre,
    codeEl,
    searchRoots,
    applyBtn,
    checkBtn,
    allowAbsoluteFallback = true,
  } = options;
  if (!applyBtn && !checkBtn) return false;

  const copyBtn = findCopyButton(searchRoots);
  if (copyBtn && copyBtn.parentElement) {
    const parent = copyBtn.parentElement;
    if (
      applyBtn &&
      !parent.querySelector(".ggb-inline-btn:not(.ggb-inline-check-btn)")
    ) {
      parent.insertBefore(applyBtn, copyBtn);
    }
    if (checkBtn && !parent.querySelector(".ggb-inline-check-btn")) {
      const refNode =
        parent.querySelector(".ggb-inline-btn:not(.ggb-inline-check-btn)") ||
        copyBtn;
      parent.insertBefore(checkBtn, refNode);
    }
    return true;
  }

  const codeHeader = findCodeHeader(searchRoots, pre, codeEl);
  if (codeHeader) {
    if (
      applyBtn &&
      !codeHeader.querySelector(".ggb-inline-btn:not(.ggb-inline-check-btn)")
    ) {
      codeHeader.appendChild(applyBtn);
    }
    if (checkBtn && !codeHeader.querySelector(".ggb-inline-check-btn")) {
      codeHeader.appendChild(checkBtn);
    }
    return true;
  }

  if (!allowAbsoluteFallback) return false;

  pre.style.position = "relative";
  if (applyBtn) {
    applyBtn.style.position = "absolute";
    applyBtn.style.top = "8px";
    applyBtn.style.right = "190px";
    pre.appendChild(applyBtn);
  }
  if (checkBtn) {
    checkBtn.style.position = "absolute";
    checkBtn.style.top = "8px";
    checkBtn.style.right = "8px";
    pre.appendChild(checkBtn);
  }
  return true;
}

import type { HarvestedPatch } from '../types';
import { createStablePatchId } from '../services/patchIdentity';
import { extractPathFromCode } from './pathHints';
import {
  isSearchReplace,
  parseV2PatchPayloadFromCode,
  convertLegacyBlocksToV2Payload,
} from './patchParser';

export function hasInlineBtn(root: Element | DocumentFragment | null | undefined): boolean {
  if (!root || typeof root.querySelector !== 'function') return false;
  return Boolean(root.querySelector('.ggb-inline-btn'));
}

export function resolveCodeBlockScope(pre: HTMLElement): HTMLElement {
  const closestBlock = pre.closest('code-block, ms-code-block') as HTMLElement | null;
  if (closestBlock) return closestBlock;
  const parent = pre.parentElement;
  if (parent && typeof parent.querySelectorAll === 'function') {
    const codeBlocksInParent = parent.querySelectorAll('pre, code-block, ms-code-block');
    if (codeBlocksInParent.length <= 1) {
      return parent;
    }
  }
  return pre;
}

export function findCopyButton(
  roots: Array<Element | DocumentFragment | null | undefined>
): HTMLElement | null {
  for (const root of roots) {
    if (!root || typeof root.querySelector !== 'function') continue;
    const bySelector = root.querySelector<HTMLElement>(
      'button[aria-label*="Copy"], button[aria-label*="copy"], button[aria-label*="Kopieren"], button[aria-label*="kopieren"], button[data-test-id*="copy"], button.copy-button, copy-button'
    );
    if (bySelector && !(bySelector.className || '').includes('ggb-inline-btn')) {
      return bySelector;
    }
    const allButtons = Array.from(root.querySelectorAll<HTMLButtonElement>('button'));
    for (const btn of allButtons) {
      const cls = btn.className || '';
      if (cls.includes('ggb-inline-btn') || cls.includes('ggb-canvas-btn')) {
        continue;
      }
      const label = (btn.getAttribute('aria-label') || btn.textContent || '').toLowerCase();
      if (label.includes('copy') || label.includes('kopier')) {
        return btn;
      }
    }
  }
  return null;
}

export function findCodeHeader(
  roots: Array<Element | DocumentFragment | null | undefined>,
  pre: HTMLElement,
  codeEl: HTMLElement
): HTMLElement | null {
  for (const root of roots) {
    if (!root || typeof root.querySelectorAll !== 'function') continue;
    const candidates = Array.from(
      root.querySelectorAll<HTMLElement>(
        '.code-block-decoration, .code-header, [class*="header"], header'
      )
    );
    for (const el of candidates) {
      if (el === pre || el === codeEl || el === codeEl.parentElement) continue;
      if (typeof el.contains === 'function' && el.contains(codeEl)) continue;
      return el;
    }
  }
  return null;
}

export function readCodeBlock(pre: HTMLElement): { codeEl: HTMLElement; codeText: string } {
  const codeEl =
    (pre.shadowRoot || pre).querySelector('code') ||
    pre.querySelector('code') ||
    pre;
  const codeText = (codeEl.textContent || '').trim();
  return { codeEl, codeText };
}

/** Parses a code block into a harvested patch without touching the DOM or queue. */
export function buildPatchFromCode(pre: HTMLElement, codeText: string): HarvestedPatch | null {
  const v2Payload = parseV2PatchPayloadFromCode(codeText);
  if (v2Payload) {
    return {
      id: createStablePatchId('v2_json', v2Payload),
      mode: 'v2_json',
      commitMessage: v2Payload.commitMessage,
      payload: v2Payload,
      timestamp: new Date().toLocaleTimeString(),
    };
  }

  if (!isSearchReplace(codeText)) return null;

  const detectedPath = extractPathFromCode(codeText, pre);
  const converted = convertLegacyBlocksToV2Payload(codeText, detectedPath || undefined);
  if (!converted) return null;

  return {
    id: createStablePatchId('v1_search_replace', converted.payload),
    mode: 'v1_search_replace',
    commitMessage: converted.payload.commitMessage,
    payload: converted.payload,
    legacyPayload: converted.legacyPayload,
    timestamp: new Date().toLocaleTimeString(),
  };
}

/** Single source of truth for the inline check button styling and label. */
export function createInlineCheckButton(): HTMLButtonElement {
  const checkBtn = document.createElement('button');
  checkBtn.className = 'ggb-inline-btn ggb-inline-check-btn';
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
  checkBtn.textContent = '🔍 Check Patch';
  checkBtn.title = 'Check this patch only (dry-run, no commit). Does not include other queued changes.';
  return checkBtn;
}

export function createInlineApplyButton(mode: HarvestedPatch['mode']): HTMLButtonElement {
  const btn = document.createElement('button');
  btn.className = 'ggb-inline-btn';
  const isV2 = mode === 'v2_json';
  btn.style.cssText = `
    display: inline-flex !important;
    align-items: center !important;
    gap: 6px !important;
    padding: 5px 10px !important;
    background: ${isV2 ? 'linear-gradient(135deg, #10b981, #059669)' : 'linear-gradient(135deg, #6366f1, #4f46e5)'} !important;
    color: #ffffff !important;
    border: 1px solid ${isV2 ? '#34d399' : '#818cf8'} !important;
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
  btn.textContent = isV2 ? '⚡ Apply V2 Patch' : '⚡ Apply Patch';
  btn.title = isV2
    ? 'Apply this V2 structured JSON patch directly via the Edge Worker bridge'
    : 'Apply this Search/Replace patch directly via the Edge Worker bridge';
  return btn;
}

export function attachInlineButtons(
  searchRoots: Array<Element | DocumentFragment | null | undefined>,
  pre: HTMLElement,
  codeEl: HTMLElement,
  btn: HTMLButtonElement,
  checkBtn?: HTMLButtonElement
): void {
  const scope = resolveCodeBlockScope(pre);
  const copyBtn = findCopyButton([scope, ...searchRoots]);
  const codeHeader = findCodeHeader([scope, ...searchRoots], pre, codeEl);

  if (codeHeader) {
    if (checkBtn) codeHeader.appendChild(checkBtn);
    codeHeader.appendChild(btn);
    return;
  }

  if (copyBtn && copyBtn.parentNode) {
    if (checkBtn) copyBtn.parentNode.insertBefore(checkBtn, copyBtn);
    copyBtn.parentNode.insertBefore(btn, copyBtn);
    return;
  }

  const parent = pre.parentElement;
  if (parent) {
    if (checkBtn) parent.insertBefore(checkBtn, pre);
    parent.insertBefore(btn, pre);
    return;
  }

  if (codeEl.parentNode) {
    if (checkBtn) codeEl.parentNode.insertBefore(checkBtn, codeEl);
    codeEl.parentNode.insertBefore(btn, codeEl);
  }
}

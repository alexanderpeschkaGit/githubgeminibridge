/**
 * DOM-Injector for Google Gemini and Google AI Studio
 */

function findFirstVisible(selectors: string[]): HTMLElement | null {
  for (const sel of selectors) {
    if (typeof document.querySelectorAll === "function") {
      const list = document.querySelectorAll<HTMLElement>(sel);
      for (let i = 0; i < list.length; i += 1) {
        const el = list[i];
        if (el && el.offsetParent !== null) {
          return el;
        }
      }
    } else {
      const el = document.querySelector<HTMLElement>(sel);
      if (el && el.offsetParent !== null) {
        return el;
      }
    }
  }
  return null;
}

function isEditablePasteTarget(el: Element | null): el is HTMLElement {
  if (!el) return false;
  if (el === document.body || el === document.documentElement) return false;
  if (
    typeof HTMLTextAreaElement !== "undefined" &&
    el instanceof HTMLTextAreaElement
  ) {
    return true;
  }
  const htmlEl = el as HTMLElement;
  if (htmlEl.isContentEditable) return true;
  const ce =
    typeof htmlEl.getAttribute === "function"
      ? htmlEl.getAttribute("contenteditable")
      : null;
  if (ce !== null && ce !== "false") return true;
  const role =
    typeof htmlEl.getAttribute === "function"
      ? htmlEl.getAttribute("role")
      : null;
  return role === "textbox";
}

export function findPromptInputElement():
  | HTMLElement
  | HTMLTextAreaElement
  | null {
  if (typeof document === "undefined") return null;

  // 1. Gemini Web (gemini.google.com)
  const geminiSelectors = [
    'rich-textarea div[contenteditable="true"]',
    'div.ql-editor[contenteditable="true"]',
    'div[contenteditable="true"][role="textbox"]',
    'div[contenteditable="true"]',
  ];

  const geminiEl = findFirstVisible(geminiSelectors);
  if (geminiEl) {
    return geminiEl;
  }

  // 2. Google AI Studio (aistudio.google.com — Playground, /apps Build start, /apps/<id>)
  const aiStudioSelectors = [
    "ms-autosize-textarea textarea",
    "textarea[msfilecopypaste]",
    'ms-autocomplete-textarea div[role="textbox"]',
    "ms-autocomplete-textarea [contenteditable]",
    'div.prompt-textarea[role="textbox"]',
    'div[contenteditable="plaintext-only"][role="textbox"]',
    'textarea[aria-label*="prompt" i]',
    'textarea[placeholder*="prompt" i]',
    "textarea.prompt-textarea",
    "textarea",
  ];

  const aiStudioEl = findFirstVisible(aiStudioSelectors);
  if (aiStudioEl) {
    return aiStudioEl;
  }

  // 3. Fallback
  return document.querySelector<HTMLElement>(
    'textarea, div[contenteditable="true"], div[contenteditable="plaintext-only"], ms-autocomplete-textarea [role="textbox"]',
  );
}

export interface MixFileItem {
  fileName: string;
  xmlContent: string;
}

export const DEFAULT_PASTE_BATCH_SIZE = 5;

/**
 * Yields between paste batches without stalling in hidden tabs or non-rAF environments.
 */
function yieldToMainThread(fallbackDelayMs = 50): Promise<void> {
  return new Promise((resolve) => {
    let settled = false;
    let timerId: ReturnType<typeof setTimeout> | undefined;
    let rafId: number | undefined;

    const finish = () => {
      if (settled) return;
      settled = true;
      if (timerId !== undefined) {
        clearTimeout(timerId);
        timerId = undefined;
      }
      if (rafId !== undefined && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(rafId);
        rafId = undefined;
      }
      resolve();
    };

    const canUseRaf =
      typeof requestAnimationFrame === "function" &&
      (typeof document === "undefined" || document.hidden !== true);

    timerId = setTimeout(finish, canUseRaf ? fallbackDelayMs : 0);

    if (canUseRaf) {
      rafId = requestAnimationFrame(() => {
        rafId = undefined;
        if (!settled) {
          setTimeout(finish, 0);
        }
      });
    }
  });
}

/**
 * Injects multiple repo-mix parts as a virtual file paste into the chat prompt area.
 */
export async function injectRepoMixParts(
  parts: MixFileItem[],
  batchSize = DEFAULT_PASTE_BATCH_SIZE,
): Promise<boolean> {
  if (typeof window === "undefined" || typeof document === "undefined")
    return false;
  if (!parts || parts.length === 0) return false;

  const safeBatchSize =
    Number.isFinite(batchSize) && batchSize >= 1
      ? Math.floor(batchSize)
      : DEFAULT_PASTE_BATCH_SIZE;

  const resolvePasteTarget = (): EventTarget | null => {
    const promptEl = findPromptInputElement();
    if (promptEl) return promptEl;
    const active =
      typeof document.activeElement !== "undefined"
        ? document.activeElement
        : null;
    return isEditablePasteTarget(active) ? active : null;
  };

  let target = resolvePasteTarget();
  if (!target) return false;

  try {
    for (let i = 0; i < parts.length; i += safeBatchSize) {
      const maybeNode = target as { isConnected?: unknown };
      if (
        typeof maybeNode.isConnected === "boolean" &&
        !maybeNode.isConnected
      ) {
        target = resolvePasteTarget() || target;
      }

      const batch = parts.slice(i, i + safeBatchSize);
      const dataTransfer = new DataTransfer();
      for (const part of batch) {
        const file = new File([part.xmlContent], part.fileName, {
          type: "text/plain",
        });
        dataTransfer.items.add(file);
      }

      const pasteEvent = new ClipboardEvent("paste", {
        clipboardData: dataTransfer,
        bubbles: true,
        cancelable: true,
      });

      target.dispatchEvent(pasteEvent);

      if (i + safeBatchSize < parts.length) {
        await yieldToMainThread();
      }
    }
    return true;
  } catch (err) {
    console.error(
      "[Gemini Bridge Injector] Failed to inject repo mix parts:",
      err,
    );
    return false;
  }
}

/**
 * Injects repo-mix.txt as a virtual file paste into the chat prompt area.
 */
export async function injectRepoMixFile(
  xmlContent: string,
  fileName = "repo-mix.txt",
): Promise<boolean> {
  return injectRepoMixParts([{ fileName, xmlContent }]);
}

export interface InjectPromptOptions {
  replacePrefix?: string;
}

/**
 * Pure helper that replaces an existing prefixed prompt in-place (preserving any user
 * preface above the marker) or computes the standard appended text when absent.
 */
export function replaceOrAppendPromptText(
  existingText: string,
  promptText: string,
  replacePrefix?: string,
): { nextText: string; replaced: boolean } {
  if (replacePrefix && existingText.includes(replacePrefix)) {
    const markerIndex = existingText.indexOf(replacePrefix);
    const before = existingText.slice(0, markerIndex).trimEnd();
    return {
      nextText: before ? `${before}\n\n${promptText}` : promptText,
      replaced: true,
    };
  }
  const needsLeadingNewline =
    existingText.length > 0 && !/\r?\n$/.test(existingText);
  return {
    nextText: needsLeadingNewline ? `\n\n${promptText}` : promptText,
    replaced: false,
  };
}

/**
 * Focuses the prompt input, types promptText (or replaces an existing prefixed block)
 * and optionally clicks the send/run button.
 */
export function injectPromptText(
  promptText: string,
  autoSubmit = false,
  options?: InjectPromptOptions,
): boolean {
  if (typeof document === "undefined") return false;

  const inputEl = findPromptInputElement();
  if (!inputEl) {
    console.warn("[Gemini Bridge Injector] Prompt input element not found");
    return false;
  }

  inputEl.focus();

  const isTextArea =
    (typeof HTMLTextAreaElement !== "undefined" &&
      inputEl instanceof HTMLTextAreaElement) ||
    "value" in inputEl;
  const existingText = isTextArea
    ? (inputEl as HTMLTextAreaElement).value
    : inputEl.textContent || "";

  const { nextText, replaced } = replaceOrAppendPromptText(
    existingText,
    promptText,
    options?.replacePrefix,
  );
  const cleanPromptText = nextText.replace(/\u200B/g, "");

  if (replaced) {
    if (isTextArea) {
      const textarea = inputEl as HTMLTextAreaElement;
      textarea.value = cleanPromptText;
      if (typeof textarea.setSelectionRange === "function") {
        try {
          textarea.setSelectionRange(
            cleanPromptText.length,
            cleanPromptText.length,
          );
        } catch {
          // Ignore selection errors in minimal DOM shims
        }
      } else {
        textarea.selectionStart = cleanPromptText.length;
        textarea.selectionEnd = cleanPromptText.length;
      }
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
      textarea.dispatchEvent(new Event("change", { bubbles: true }));
    } else {
      let replacedViaExec = false;
      try {
        if (typeof document.execCommand === "function") {
          const selected = document.execCommand("selectAll", false);
          if (selected) {
            replacedViaExec = document.execCommand(
              "insertText",
              false,
              cleanPromptText,
            );
          }
        }
      } catch {
        replacedViaExec = false;
      }
      if (!replacedViaExec) {
        inputEl.textContent = cleanPromptText;
        const inputEvent =
          typeof InputEvent !== "undefined"
            ? new InputEvent("input", {
                bubbles: true,
                inputType: "insertReplacementText",
                data: cleanPromptText,
              })
            : new Event("input", { bubbles: true });
        inputEl.dispatchEvent(inputEvent);
      }
    }
  } else {
    let inserted = false;
    try {
      inserted = document.execCommand("insertText", false, cleanPromptText);
    } catch (e) {
      inserted = false;
    }

    if (!inserted) {
      if (isTextArea) {
        const textarea = inputEl as HTMLTextAreaElement;
        const start = textarea.selectionStart ?? textarea.value.length;
        const end = textarea.selectionEnd ?? textarea.value.length;
        textarea.value =
          textarea.value.slice(0, start) +
          cleanPromptText +
          textarea.value.slice(end);
        textarea.dispatchEvent(new Event("input", { bubbles: true }));
        textarea.dispatchEvent(new Event("change", { bubbles: true }));
      } else {
        inputEl.textContent = (inputEl.textContent || "") + cleanPromptText;
        inputEl.dispatchEvent(
          new InputEvent("input", {
            bubbles: true,
            inputType: "insertText",
            data: cleanPromptText,
          }),
        );
      }
    }
  }

  if (autoSubmit) {
    setTimeout(() => {
      const sendButtonSelectors = [
        "button.send-button",
        'button[aria-label*="Send" i]',
        'button[aria-label*="Senden" i]',
        "ms-run-button button",
        "button.run-button",
        'button[aria-label="Run" i]',
      ];

      for (const sel of sendButtonSelectors) {
        const btn = document.querySelector<HTMLButtonElement>(sel);
        if (btn && !btn.disabled) {
          btn.click();
          break;
        }
      }
    }, 300);
  }

  return true;
}

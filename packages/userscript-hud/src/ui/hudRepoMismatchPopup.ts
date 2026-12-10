import type { HudConfig } from "../types";
import type { HudDomElements } from "./hudStylesAndDom";
import {
  evaluateRepoMismatch,
  recordConversationRepo,
  type RepoDetectionSource,
  type RepoMismatchResult,
} from "../services/chatRepoContext";

export const HUD_REPO_MISMATCH_STYLES = `
  .hud-mismatch-popup {
    position: fixed; top: 16px; left: 50%; transform: translateX(-50%);
    z-index: 2147483647; pointer-events: auto;
    width: min(520px, calc(100vw - 32px));
    display: none; flex-direction: column; gap: 10px;
    padding: 14px 16px; border-radius: 12px;
    background: linear-gradient(135deg, #450a0a, #7f1d1d);
    color: #fef2f2; border: 2px solid #f59e0b;
    box-shadow: 0 18px 46px rgba(0, 0, 0, 0.8), 0 0 24px rgba(239, 68, 68, 0.58);
  }
  .hud-mismatch-popup.open { display: flex; }
  .hud-mismatch-header {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
  }
  .hud-mismatch-title {
    font-size: 13px; font-weight: 800; letter-spacing: 0.4px;
    color: #fde047; text-transform: uppercase;
  }
  .hud-mismatch-close {
    background: rgba(255, 255, 255, 0.1); border: 1px solid rgba(254, 242, 242, 0.25);
    color: #fef2f2; font-size: 16px; line-height: 1; cursor: pointer;
    padding: 2px 7px; border-radius: 6px; flex: 0 0 auto;
  }
  .hud-mismatch-close:hover { background: rgba(255, 255, 255, 0.22); }
  .hud-mismatch-grid {
    display: flex; flex-direction: column; gap: 6px;
    background: rgba(15, 23, 42, 0.52); border: 1px solid rgba(245, 158, 11, 0.45);
    border-radius: 8px; padding: 8px 10px;
  }
  .hud-mismatch-row {
    display: flex; align-items: center; justify-content: space-between; gap: 10px;
    font-size: 11px;
  }
  .hud-mismatch-row-label {
    color: #fed7aa; font-weight: 700; text-transform: uppercase; letter-spacing: 0.3px;
    white-space: nowrap;
  }
  .hud-mismatch-repo-chip {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 11.5px; font-weight: 700; padding: 2px 8px; border-radius: 6px;
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 310px;
  }
  .hud-mismatch-repo-chip.detected {
    background: rgba(6, 78, 59, 0.85); color: #6ee7b7; border: 1px solid #10b981;
  }
  .hud-mismatch-repo-chip.selected {
    background: rgba(127, 29, 29, 0.9); color: #fecaca; border: 1px solid #ef4444;
  }
  .hud-mismatch-meta {
    display: flex; flex-direction: column; gap: 2px; font-size: 11px; line-height: 1.35;
    color: #fecaca;
  }
  .hud-mismatch-note { color: #fde68a; font-weight: 600; }
  .hud-mismatch-actions {
    display: flex; align-items: center; gap: 8px; flex-wrap: wrap;
  }
  .hud-mismatch-switch-btn {
    flex: 1 1 auto; background: linear-gradient(135deg, #d97706, #b45309);
    color: #ffffff; border: 1px solid #fde047; border-radius: 8px;
    padding: 7px 12px; font-size: 12px; font-weight: 700; cursor: pointer;
    transition: background 0.15s ease, box-shadow 0.15s ease;
  }
  .hud-mismatch-switch-btn:hover {
    background: #b45309; box-shadow: 0 4px 14px rgba(245, 158, 11, 0.45);
  }
  .hud-mismatch-dismiss-btn {
    flex: 0 0 auto; background: rgba(15, 23, 42, 0.72); color: #e2e8f0;
    border: 1px solid rgba(226, 232, 240, 0.3); border-radius: 8px;
    padding: 7px 11px; font-size: 11.5px; font-weight: 600; cursor: pointer;
  }
  .hud-mismatch-dismiss-btn:hover { background: rgba(30, 41, 59, 0.95); color: #ffffff; }
  .hud-mismatch-bind-btn {
    flex: 0 0 auto; background: rgba(6, 78, 59, 0.82); color: #a7f3d0;
    border: 1px solid rgba(16, 185, 129, 0.55); border-radius: 8px;
    padding: 7px 11px; font-size: 11.5px; font-weight: 600; cursor: pointer;
    transition: background 0.15s ease, color 0.15s ease, border-color 0.15s ease;
  }
  .hud-mismatch-bind-btn:hover {
    background: rgba(5, 150, 105, 0.92); color: #ffffff; border-color: #34d399;
  }
  .hud-mismatch-banner {
    display: none; align-items: center; justify-content: space-between; gap: 8px;
    padding: 8px 10px; border-radius: 8px; font-size: 11px; line-height: 1.35;
    background: #7f1d1d; color: #fef2f2; border: 1px solid #f59e0b;
  }
  .hud-mismatch-banner.open { display: flex; }
  .hud-mismatch-banner-text {
    flex: 1 1 auto; min-width: 0; word-break: break-word; font-weight: 600;
  }
  .hud-mismatch-banner-btn {
    flex: 0 0 auto; padding: 4px 9px; font-size: 11px; font-weight: 700;
    border-radius: 6px; border: 1px solid #fde047; background: #b45309; color: #ffffff;
    cursor: pointer; white-space: nowrap;
  }
  .hud-mismatch-banner-btn:hover { background: #d97706; }
  .hud-trigger.repo-mismatch {
    border-color: #ef4444;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.65), 0 0 16px rgba(239, 68, 68, 0.78);
  }
  .hud-trigger.repo-mismatch .hud-trigger-dot { background: #ef4444; }
  @media (prefers-reduced-motion: no-preference) {
    @keyframes hudMismatchPulse {
      0%, 100% {
        box-shadow: 0 18px 46px rgba(0, 0, 0, 0.8), 0 0 14px rgba(239, 68, 68, 0.5);
        border-color: #f59e0b;
      }
      50% {
        box-shadow: 0 18px 46px rgba(0, 0, 0, 0.8), 0 0 28px rgba(239, 68, 68, 0.92);
        border-color: #ef4444;
      }
    }
    .hud-mismatch-popup.open {
      animation: hudMismatchPulse 1.8s ease-in-out infinite;
    }
    .hud-trigger.repo-mismatch {
      animation: hudMismatchPulse 1.8s ease-in-out infinite;
    }
  }
`;

export interface HudRepoMismatchGuardDeps {
  dom: HudDomElements;
  config: HudConfig;
  onSwitchRepo: (detectedRepo: string) => void;
  evaluateMismatch?: () => RepoMismatchResult;
  hydrationDelaysMs?: number[];
}

export interface HudRepoMismatchGuardHandle {
  checkNow: () => RepoMismatchResult;
  dismissCurrent: () => void;
  destroy: () => void;
}

const DEFAULT_HYDRATION_DELAYS_MS = [800, 2500];

function createEl<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  textContent?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (textContent !== undefined) el.textContent = textContent;
  return el;
}

function formatDetectionSource(source: RepoDetectionSource): string {
  switch (source) {
    case "conversation_binding":
      return "Source: Previously bound to this conversation / app";
    case "bridge_signature":
      return "Source: Bridge prompt / RepoMix signature in this chat";
    case "known_repo_mention":
      return "Source: Known repository mention in this chat";
    case "github_url":
      return "Source: Repeated GitHub repository links in this chat";
  }
}

function buildDismissTupleKey(result: RepoMismatchResult): string {
  const detected = result.detected?.repo?.toLowerCase() || "";
  return `${result.convoKey || "__dom__"}|${detected}|${result.hudRepo.toLowerCase()}`;
}

function resolvePanelBody(panel: HTMLElement): HTMLElement {
  const queried =
    typeof panel.querySelector === "function"
      ? panel.querySelector(".hud-body")
      : null;
  if (queried) return queried as HTMLElement;
  const secondChild = panel.children?.[1] as HTMLElement | undefined;
  return secondChild || panel;
}

export function initHudRepoMismatchGuard(
  deps: HudRepoMismatchGuardDeps,
): HudRepoMismatchGuardHandle {
  const { dom, config, onSwitchRepo } = deps;
  const runEvaluation =
    deps.evaluateMismatch ?? (() => evaluateRepoMismatch(config));
  const hydrationDelays = deps.hydrationDelaysMs ?? DEFAULT_HYDRATION_DELAYS_MS;

  // Floating top-center hazard popup inside Shadow DOM (never blocks host page or HUD actions)
  const popup = createEl("div", "hud-mismatch-popup");
  popup.setAttribute("role", "status");
  popup.setAttribute("aria-live", "polite");

  const header = createEl("div", "hud-mismatch-header");
  const title = createEl(
    "div",
    "hud-mismatch-title",
    "🚨 WRONG REPOSITORY SELECTED!",
  );
  const closeBtn = createEl("button", "hud-mismatch-close", "×");
  closeBtn.type = "button";
  closeBtn.title = "Dismiss popup warning (keeps inline HUD indicator)";
  closeBtn.setAttribute("aria-label", "Dismiss repository mismatch popup");
  header.appendChild(title);
  header.appendChild(closeBtn);

  const grid = createEl("div", "hud-mismatch-grid");
  const chatRow = createEl("div", "hud-mismatch-row");
  chatRow.appendChild(
    createEl("span", "hud-mismatch-row-label", "This Chat / App"),
  );
  const chatRepoChip = createEl("span", "hud-mismatch-repo-chip detected", "");
  chatRow.appendChild(chatRepoChip);

  const hudRow = createEl("div", "hud-mismatch-row");
  hudRow.appendChild(
    createEl("span", "hud-mismatch-row-label", "HUD Selected"),
  );
  const hudRepoChip = createEl("span", "hud-mismatch-repo-chip selected", "");
  hudRow.appendChild(hudRepoChip);
  grid.appendChild(chatRow);
  grid.appendChild(hudRow);

  const meta = createEl("div", "hud-mismatch-meta");
  const sourceHint = createEl("div", "hud-mismatch-source", "");
  const nonBlockingNote = createEl(
    "div",
    "hud-mismatch-note",
    "Warning only — actions are NOT blocked.",
  );
  meta.appendChild(sourceHint);
  meta.appendChild(nonBlockingNote);

  const actions = createEl("div", "hud-mismatch-actions");
  const switchBtn = createEl(
    "button",
    "hud-mismatch-switch-btn",
    "🔄 Switch HUD",
  );
  switchBtn.type = "button";
  const bindBtn = createEl(
    "button",
    "hud-mismatch-bind-btn",
    "📌 Always use here",
  );
  bindBtn.type = "button";
  const dismissBtn = createEl(
    "button",
    "hud-mismatch-dismiss-btn",
    "✓ Keep Current (Dismiss)",
  );
  dismissBtn.type = "button";
  actions.appendChild(switchBtn);
  actions.appendChild(bindBtn);
  actions.appendChild(dismissBtn);

  popup.appendChild(header);
  popup.appendChild(grid);
  popup.appendChild(meta);
  popup.appendChild(actions);
  dom.shadowRoot.appendChild(popup);

  // Compact inline warning strip mounted at the top of the HUD panel body
  const banner = createEl("div", "hud-mismatch-banner");
  const bannerText = createEl("span", "hud-mismatch-banner-text", "");
  const bannerSwitchBtn = createEl(
    "button",
    "hud-mismatch-banner-btn",
    "🔄 Switch",
  );
  bannerSwitchBtn.type = "button";
  banner.appendChild(bannerText);
  banner.appendChild(bannerSwitchBtn);

  const panelBody = resolvePanelBody(dom.panel);
  if (typeof panelBody.insertBefore === "function" && panelBody.firstChild) {
    panelBody.insertBefore(banner, panelBody.firstChild);
  } else {
    panelBody.appendChild(banner);
  }

  let activeResult: RepoMismatchResult | null = null;
  let dismissedTupleKey = "";
  let destroyed = false;
  const pendingTimers: Array<ReturnType<typeof setTimeout>> = [];

  const clearUi = () => {
    popup.classList.remove("open");
    banner.classList.remove("open");
    dom.trigger.classList.remove("repo-mismatch");
    dom.trigger.removeAttribute?.("data-repo-mismatch");
  };

  const applyResult = (result: RepoMismatchResult) => {
    activeResult = result;
    if (!result.hasMismatch || !result.detected) {
      dismissedTupleKey = "";
      clearUi();
      return;
    }

    const detectedRepo = result.detected.repo;
    const hudRepo = result.hudRepo;
    const tupleKey = buildDismissTupleKey(result);

    chatRepoChip.textContent = detectedRepo;
    chatRepoChip.title = detectedRepo;
    hudRepoChip.textContent = hudRepo;
    hudRepoChip.title = hudRepo;
    sourceHint.textContent = formatDetectionSource(result.detected.source);
    switchBtn.textContent = `🔄 Switch HUD to ${detectedRepo}`;
    dismissBtn.textContent = `✓ Keep ${hudRepo} (Dismiss)`;
    if (result.convoKey) {
      bindBtn.style.display = "";
      bindBtn.textContent = `📌 Always use ${hudRepo} here`;
      bindBtn.title = `Bind ${hudRepo} to this conversation/app so this warning clears permanently`;
    } else {
      bindBtn.style.display = "none";
    }

    bannerText.textContent = `⚠️ Repo mismatch: this chat uses ${detectedRepo}, HUD targets ${hudRepo} (non-blocking).`;
    bannerSwitchBtn.textContent = "🔄 Switch";
    bannerSwitchBtn.title = `Switch HUD repository to ${detectedRepo}`;

    banner.classList.add("open");
    dom.trigger.classList.add("repo-mismatch");
    dom.trigger.setAttribute?.("data-repo-mismatch", detectedRepo);

    if (dismissedTupleKey === tupleKey) {
      popup.classList.remove("open");
    } else {
      popup.classList.add("open");
    }
  };

  const checkNow = (): RepoMismatchResult => {
    if (destroyed) {
      return (
        activeResult ?? {
          hasMismatch: false,
          convoKey: "",
          hudRepo: "",
          detected: null,
        }
      );
    }
    const result = runEvaluation();
    applyResult(result);
    return result;
  };

  const dismissCurrent = () => {
    if (activeResult?.hasMismatch && activeResult.detected) {
      dismissedTupleKey = buildDismissTupleKey(activeResult);
    }
    popup.classList.remove("open");
  };

  const triggerSwitch = () => {
    const targetRepo = activeResult?.detected?.repo;
    if (!targetRepo) return;
    dismissedTupleKey = "";
    onSwitchRepo(targetRepo);
    checkNow();
  };

  const bindCurrentRepoHere = () => {
    if (!activeResult?.convoKey) return;
    recordConversationRepo(config.repo, config.owner, activeResult.convoKey);
    dismissedTupleKey = "";
    checkNow();
  };

  switchBtn.onclick = triggerSwitch;
  bannerSwitchBtn.onclick = triggerSwitch;
  bindBtn.onclick = bindCurrentRepoHere;
  dismissBtn.onclick = dismissCurrent;
  closeBtn.onclick = dismissCurrent;

  const destroy = () => {
    destroyed = true;
    while (pendingTimers.length > 0) {
      const id = pendingTimers.pop();
      if (id !== undefined) clearTimeout(id);
    }
    clearUi();
    if (popup.parentNode) popup.parentNode.removeChild(popup);
    if (banner.parentNode) banner.parentNode.removeChild(banner);
  };

  checkNow();
  for (const delayMs of hydrationDelays) {
    if (!Number.isFinite(delayMs) || delayMs < 0) continue;
    const timer = setTimeout(() => {
      if (!destroyed) checkNow();
    }, delayMs);
    (timer as unknown as { unref?: () => void })?.unref?.();
    pendingTimers.push(timer);
  }

  return { checkNow, dismissCurrent, destroy };
}

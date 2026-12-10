/**
 * Isolated CSS and Trusted-Types-safe DOM builder for the HUD CI Checks panel.
 * Keeps ZERO runtime imports from `hudStylesAndDom.ts` to avoid circular initialization
 * with `HUD_STYLES`.
 */

import type { CiPrettierMode, HudConfig } from "../types";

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

export const HUD_CI_CHECKS_STYLES = `
  .hud-ci-checks-slot { display: block; }
  .hud-ci-title-cluster { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
  .hud-ci-toggle-btn {
    background: transparent; border: none; color: #94a3b8; font-size: 11px; line-height: 1;
    cursor: pointer; padding: 2px 4px; border-radius: 4px;
  }
  .hud-ci-toggle-btn:hover { color: #ffffff; background: rgba(255, 255, 255, 0.1); }
  .hud-ci-checks-body { display: flex; flex-direction: column; gap: 6px; }
  .hud-ci-checks-body.collapsed { display: none; }
  .hud-ci-secondary-actions { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
  .hud-ci-checks-toggles { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .hud-ci-prettier-select {
    padding: 2px 5px; font-size: 10px; font-weight: 600; border-radius: 5px;
    background: #1e293b; color: #cbd5e1; border: 1px solid #334155; cursor: pointer; outline: none;
  }
  .hud-ci-repair-btn {
    padding: 4px 8px; font-size: 10.5px; align-self: flex-start;
  }
`;

export const DEFAULT_CI_MSG =
  "Select checks (check / test / prettier) and click ▶️ Run.";

export function buildHudCiChecksDom(slot: HTMLDivElement, config: HudConfig) {
  const card = createEl("div", "hud-deploy-monitor idle");
  const topRow = createEl("div", "hud-deploy-header");
  const titleCluster = createEl("div", "hud-ci-title-cluster");
  const titleEl = createEl("span", "hud-deploy-title", "🧪 CI");
  const controls = createEl("div", "hud-deploy-controls");
  const ciPill = createEl("span", "hud-deploy-pill idle", "CI: idle");

  const makeActionBtn = (
    className: string,
    label: string,
    title: string,
    ariaLabel?: string,
  ) => {
    const btn = createEl("button", className, label);
    btn.type = "button";
    btn.title = title;
    if (ariaLabel) btn.setAttribute("aria-label", ariaLabel);
    return btn;
  };

  const toggleBtn = makeActionBtn(
    "hud-ci-toggle-btn",
    "▸",
    "Expand or collapse CI checks options",
    "Toggle CI checks details",
  );
  const runBtn = makeActionBtn(
    "hud-btn hud-btn-primary hud-deploy-mini-btn",
    "▶️ Run",
    "Trigger selected GitHub Actions checks (workflow_dispatch)",
    "Run selected GitHub Actions checks",
  );
  const checkBtn = makeActionBtn(
    "hud-btn hud-btn-secondary hud-deploy-mini-btn",
    "↻",
    "Refresh latest GitHub Actions check status",
    "Refresh GitHub Actions status",
  );
  const openRunBtn = makeActionBtn(
    "hud-btn hud-btn-secondary hud-deploy-mini-btn",
    "Logs ↗",
    "Open GitHub Actions workflow run in browser",
  );
  openRunBtn.style.display = "none";
  const templateBtn = makeActionBtn(
    "hud-btn hud-btn-secondary hud-deploy-mini-btn",
    "📋 +Workflow",
    "Queue .github/workflows/bridge-checks.yml patch for this repository",
    "Add bridge-checks workflow template to patch queue",
  );

  titleCluster.append(toggleBtn, titleEl);
  controls.append(ciPill, runBtn, checkBtn);
  topRow.append(titleCluster, controls);

  const togglesRow = createEl("div", "hud-ci-checks-toggles");
  const makeCheckboxToggle = (
    labelText: string,
    tooltip: string,
    initial: boolean,
  ) => {
    const label = createEl("label", "hud-inline-check");
    label.title = tooltip;
    const input = createEl("input");
    input.type = "checkbox";
    input.checked = initial;
    label.append(input, createEl("span", undefined, labelText));
    return { label, input };
  };

  const { label: checkLabel, input: runCheckInput } = makeCheckboxToggle(
    "check",
    "Run npm run check / typecheck / lint",
    config.ciRunCheck !== false,
  );
  const { label: testLabel, input: runTestInput } = makeCheckboxToggle(
    "test",
    "Run npm test",
    config.ciRunTest !== false,
  );
  const { label: autoLabel, input: autoTriggerInput } = makeCheckboxToggle(
    "Auto on Apply",
    "Automatically trigger selected checks after Apply / Apply All commits",
    config.ciAutoTriggerOnCommit === true,
  );

  const prettierSelect = createEl("select", "hud-ci-prettier-select");
  prettierSelect.title =
    "Prettier mode: Off, Check (--check), or Write & Auto-Commit (--write)";
  prettierSelect.setAttribute("aria-label", "Prettier check mode");
  const prettierOptions: Array<{ value: CiPrettierMode; label: string }> = [
    { value: "off", label: "Prettier: Off" },
    { value: "check", label: "Prettier: Check" },
    { value: "write", label: "Prettier: Write" },
  ];
  for (const opt of prettierOptions) {
    const optEl = createEl("option", undefined, opt.label);
    optEl.value = opt.value;
    prettierSelect.appendChild(optEl);
  }
  prettierSelect.value =
    config.ciPrettierMode === "check" || config.ciPrettierMode === "write"
      ? config.ciPrettierMode
      : "off";

  togglesRow.append(checkLabel, testLabel, prettierSelect, autoLabel);

  const secondaryRow = createEl("div", "hud-ci-secondary-actions");
  secondaryRow.append(openRunBtn, templateBtn);
  const msgEl = createEl("div", "hud-deploy-msg", DEFAULT_CI_MSG);
  const repairBtn = makeActionBtn(
    "hud-btn hud-btn-primary hud-ci-repair-btn",
    "🔧 Send CI Failure to Chat",
    "Insert #solve CI failure repair prompt into chat composer (manual send)",
  );
  repairBtn.style.display = "none";

  const bodyEl = createEl("div", "hud-ci-checks-body collapsed");
  bodyEl.append(togglesRow, secondaryRow, msgEl, repairBtn);
  card.append(topRow, bodyEl);
  slot.textContent = "";
  slot.appendChild(card);

  return {
    card,
    titleEl,
    ciPill,
    toggleBtn,
    runBtn,
    checkBtn,
    openRunBtn,
    templateBtn,
    runCheckInput,
    runTestInput,
    autoTriggerInput,
    prettierSelect,
    msgEl,
    repairBtn,
    bodyEl,
  };
}

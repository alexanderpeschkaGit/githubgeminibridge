import { HUD_CHROME_STYLES, HUD_DEPLOY_MONITOR_STYLES } from './hudChromeStyles';
import { HUD_CI_CHECKS_STYLES } from './hudCiChecksDom';
import { HUD_BRANCH_AND_MERGE_STYLES } from './hudMergeConfirm';
import { HUD_REPO_MISMATCH_STYLES } from './hudRepoMismatchPopup';

export type { HudDomElements } from './hudDomTypes';

export const HUD_HOST_CSS_TEXT =
  'all: initial !important; position: fixed !important; top: 0 !important; left: 0 !important; width: 0 !important; height: 0 !important; overflow: visible !important; display: block !important; visibility: visible !important; opacity: 1 !important; pointer-events: none !important; z-index: 2147483647 !important;';

export const HUD_STYLES = `
  :host {
    all: initial;
    font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
${HUD_CHROME_STYLES}
  .hud-body {
    padding: 16px; overflow-y: auto; display: flex; flex-direction: column; gap: 12px;
  }
  .hud-form-row { display: flex; flex-direction: column; gap: 4px; min-width: 0; }
  .hud-form-grid {
    display: grid; grid-template-columns: 1fr 1fr; gap: 10px 12px; align-items: start;
  }
  .hud-scope-grid {
    display: grid; grid-template-columns: minmax(0, 1.18fr) minmax(0, 0.82fr); gap: 10px 12px; align-items: end;
  }
  .hud-label-row {
    display: flex; align-items: center; justify-content: space-between; gap: 6px; min-width: 0;
  }
  .hud-label-row .hud-label {
    min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
    font-size: 10px; letter-spacing: 0.2px;
  }
  .hud-inline-checks-group {
    display: inline-flex; align-items: center; gap: 8px; flex: 0 0 auto;
  }
  .hud-inline-check {
    display: inline-flex; align-items: center; gap: 4px; flex: 0 0 auto; cursor: pointer;
    font-size: 10px; font-weight: 600; color: #94a3b8; white-space: nowrap; user-select: none;
  }
  .hud-inline-check input {
    margin: 0; cursor: pointer;
  }
  .hud-inline-check.disabled {
    opacity: 0.45; cursor: not-allowed;
  }
  .hud-inline-check.disabled input {
    cursor: not-allowed;
  }
  .hud-inline-check.warning {
    color: #fbbf24;
  }
  .hud-repo-owner-grid {
    display: grid; grid-template-columns: minmax(0, 1.85fr) minmax(0, 1fr); gap: 10px; align-items: start;
  }
  .hud-repo-owner-grid.single-col {
    grid-template-columns: minmax(0, 1fr);
  }
  .hud-repo-combo-wrap {
    position: relative; display: flex; flex-direction: column; gap: 4px; min-width: 0;
  }
  .hud-input-combo { display: flex; align-items: stretch; width: 100%; }
  .hud-input-combo .hud-input {
    flex: 1; min-width: 0; border-top-right-radius: 0; border-bottom-right-radius: 0;
  }
  .hud-combo-arrow {
    width: 30px; flex: 0 0 30px; display: flex; align-items: center; justify-content: center;
    background: #1e293b; border: 1px solid #334155; border-left: none;
    border-top-right-radius: 8px; border-bottom-right-radius: 8px;
    color: #94a3b8; cursor: pointer; font-size: 11px; line-height: 1; padding: 0;
    transition: background 0.2s, color 0.2s, border-color 0.2s; user-select: none;
  }
  .hud-combo-arrow:hover:not(:disabled) { background: #334155; color: #f8fafc; }
  .hud-combo-arrow:focus { outline: none; border-color: #38bdf8; }
  .hud-combo-arrow:disabled { opacity: 0.45; cursor: not-allowed; }
  .hud-repo-menu {
    position: absolute; top: calc(100% + 4px); left: 0; right: 0;
    max-height: 180px; overflow-y: auto; z-index: 40; background: #0f172a;
    border: 1px solid #38bdf8; border-radius: 8px; box-shadow: 0 10px 25px rgba(0, 0, 0, 0.6);
    display: flex; flex-direction: column; padding: 4px; gap: 2px;
  }
  .hud-repo-menu-item {
    width: 100%; text-align: left; background: transparent; border: none;
    border-radius: 4px; color: #e2e8f0; font-family: monospace; font-size: 11px;
    padding: 6px 8px; cursor: pointer; white-space: nowrap; overflow: hidden;
    text-overflow: ellipsis; transition: background 0.15s, color 0.15s;
  }
  .hud-repo-menu-item:hover { background: #1e293b; color: #38bdf8; }
  .hud-repo-menu-item:focus { outline: none; background: #1e293b; color: #38bdf8; }
  .hud-toggles-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: nowrap; }
  .hud-toggle-cluster { display: inline-flex; align-items: center; gap: 8px; }
  .hud-commits-count {
    width: 56px; min-width: 56px; padding: 4px 6px; font-size: 11px;
  }
  .hud-only-options-row { display: flex; align-items: center; gap: 12px; flex-wrap: wrap; padding-left: 4px; }
  .hud-ignore-toggles-row { display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap; }
  .hud-retry-pill { font-size: 10px; color: #94a3b8; white-space: nowrap; }
  .hud-label {
    font-size: 11px; font-weight: 600; color: #94a3b8; text-transform: uppercase; letter-spacing: 0.5px;
  }
  .hud-input {
    background: #1e293b; border: 1px solid #334155; border-radius: 8px;
    padding: 7px 10px; color: #f8fafc; font-size: 12px; font-family: monospace;
    outline: none; transition: border-color 0.2s;
  }
  .hud-input:focus { border-color: #38bdf8; box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.2); }
  .hud-btn {
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    padding: 8px 14px; border-radius: 8px; font-size: 12px; font-weight: 600;
    cursor: pointer; border: 1px solid transparent; transition: all 0.2s; user-select: none;
  }
  .hud-btn-primary {
    background: linear-gradient(135deg, #0284c7, #0369a1); color: #ffffff; border-color: #38bdf8;
  }
  .hud-btn-primary:hover:not(:disabled) {
    background: #0284c7; box-shadow: 0 4px 14px rgba(2, 132, 199, 0.4);
  }
  .hud-btn:disabled { opacity: 0.45; cursor: not-allowed; box-shadow: none; }
  .hud-btn-primary:disabled { background: #334155; border-color: #475569; color: #94a3b8; }
  .hud-btn-secondary { background: #1e293b; color: #cbd5e1; border-color: #334155; }
  .hud-btn-secondary:hover { background: #334155; color: #ffffff; }
  .hud-badge-oid {
    background: #022c22; border: 1px solid #059669; color: #6ee7b7;
    font-family: monospace; font-size: 11px; padding: 4px 8px; border-radius: 6px;
    word-break: break-all; display: inline-block;
  }
  .hud-status-box {
    padding: 10px 12px; border-radius: 8px; font-size: 12px; line-height: 1.4;
    border: 1px solid transparent; word-break: break-word;
  }
  .hud-status-box.info { background: #0c4a6e; color: #7dd3fc; border-color: #0284c7; }
  .hud-status-box.success { background: #064e3b; color: #6ee7b7; border-color: #059669; }
  .hud-status-box.warn { background: #78350f; color: #fde68a; border-color: #d97706; }
  .hud-status-box.error { background: #7f1d1d; color: #fca5a5; border-color: #dc2626; }
  .hud-status-box.idle { background: #1e293b; color: #94a3b8; border-color: #334155; }
  .hud-next-batch-btn {
    margin-top: 8px; padding: 5px 10px; font-size: 11px; border-color: #10b981; color: #a7f3d0; background: rgba(6, 78, 59, 0.65);
  }
  .hud-next-batch-btn:hover:not(:disabled) { background: #047857; color: #ffffff; }
  .hud-wrong-repo-warning {
    margin-top: 8px; padding: 6px 8px; border-radius: 6px; font-size: 11px; line-height: 1.35;
    background: #78350f; color: #fde68a; border: 1px solid #d97706;
  }
  .hud-repair-btn-caution { border-color: #d97706; color: #fde68a; }
  .hud-toggle-label {
    display: flex; align-items: center; gap: 8px; cursor: pointer;
    font-size: 12px; font-weight: 600; color: #cbd5e1;
  }
  .hud-toggle-label.disabled { opacity: 0.45; cursor: not-allowed; }
  .hud-patch-queue {
    border: 1px solid #334155; border-radius: 8px; background: #182234; padding: 8px;
    min-height: 76px; max-height: 280px; overflow-y: auto; display: flex; flex-direction: column; gap: 6px;
  }
  .hud-patch-item {
    background: #1e293b; border: 1px solid #334155; border-radius: 6px; padding: 6px 10px;
    display: flex; align-items: center; justify-content: space-between; font-size: 11px; gap: 8px;
  }
  .hud-patch-item-title {
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: #e2e8f0; flex: 1; min-width: 0;
  }
  .hud-patch-item-meta {
    display: flex; flex-direction: column; gap: 2px; overflow: hidden; flex: 1; min-width: 0;
  }
  .hud-queue-header-wrap {
    display: flex; flex-direction: column; gap: 6px; margin-top: 4px;
  }
  .hud-queue-title-row {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
  }
  .hud-queue-history-meta {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums; font-size: 10px; color: #94a3b8; white-space: nowrap;
  }
  .hud-queue-actions-row {
    display: flex; align-items: center; gap: 6px; flex-wrap: nowrap;
  }
  .hud-btn-icon-sm {
    padding: 3px 7px; font-size: 12px; line-height: 1.2; min-width: 26px; flex: 0 0 auto;
  }
  .hud-undo-mode-btn.revert-commit {
    background: rgba(16, 185, 129, 0.18); border-color: #10b981; color: #6ee7b7;
  }
  .hud-patch-item-sub {
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10px; color: #94a3b8;
  }
${HUD_DEPLOY_MONITOR_STYLES}
${HUD_BRANCH_AND_MERGE_STYLES}
${HUD_CI_CHECKS_STYLES}
${HUD_REPO_MISMATCH_STYLES}
`;

export const HUD_SHADOW_STYLES = HUD_STYLES;

export function createHudElement<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  textContent?: string,
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (textContent !== undefined) el.textContent = textContent;
  return el;
}

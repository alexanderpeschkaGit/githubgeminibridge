import { HUD_REPO_MISMATCH_STYLES } from './hudRepoMismatchPopup';

export const HUD_HOST_CSS_TEXT =
  'all: initial !important; position: fixed !important; top: 0 !important; left: 0 !important; width: 0 !important; height: 0 !important; overflow: visible !important; display: block !important; visibility: visible !important; opacity: 1 !important; pointer-events: none !important; z-index: 2147483647 !important;';

export const HUD_STYLES = `
  :host {
    all: initial;
    font-family: ui-sans-serif, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif;
  }
  * { box-sizing: border-box; }
  .hud-trigger {
    position: fixed; top: 72px; right: 16px; z-index: 2147483647; pointer-events: auto;
    background: linear-gradient(135deg, #0f172a, #1e293b); color: #38bdf8;
    border: 1px solid rgba(56, 189, 248, 0.5); border-radius: 28px;
    padding: 6px 8px; font-size: 13px; font-weight: 700; cursor: grab;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.6); display: flex; align-items: center; gap: 6px;
    user-select: none; touch-action: none;
    transition: transform 0.2s, box-shadow 0.2s, background 0.2s, padding 0.2s, opacity 0.15s ease, visibility 0.15s ease;
  }
  .hud-trigger.dragging {
    cursor: grabbing; transition: none;
  }
  .hud-trigger:hover,
  .hud-trigger:focus-visible,
  .hud-trigger.active-state {
    padding: 8px 14px; gap: 8px;
  }
  .hud-trigger:hover {
    transform: translateY(-2px); box-shadow: 0 10px 28px rgba(56, 189, 248, 0.4);
    background: #0284c7; color: #ffffff;
  }
  .hud-trigger.expanded {
    opacity: 0; visibility: hidden; pointer-events: none; transform: none; transition: none;
  }
  .hud-trigger.expanded:hover {
    transform: none;
  }
  .hud-trigger.has-update {
    border-color: #f59e0b;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.6), 0 0 14px rgba(245, 158, 11, 0.55);
  }
  .hud-trigger.has-update .hud-trigger-dot.idle {
    background: #f59e0b;
  }
  .hud-trigger-update-glyph {
    display: none; color: #fcd34d; font-size: 11px; font-weight: 800; line-height: 1;
    flex: 0 0 auto;
  }
  .hud-trigger.has-update .hud-trigger-update-glyph {
    display: inline-flex; align-items: center;
  }
  .hud-trigger-dot {
    width: 8px; height: 8px; border-radius: 999px; flex: 0 0 auto; background: #94a3b8;
  }
  .hud-trigger-dot.idle { background: #94a3b8; }
  .hud-trigger-dot.mixing { background: #38bdf8; }
  .hud-trigger-dot.patching,
  .hud-trigger-dot.merge_pending { background: #f59e0b; }
  .hud-trigger-dot.committed { background: #10b981; }
  .hud-trigger-dot.error,
  .hud-trigger-dot.preflight_failed,
  .hud-trigger-dot.git_conflict { background: #ef4444; }
  .hud-trigger-expand {
    max-width: 0; opacity: 0; overflow: hidden; white-space: nowrap;
    display: inline-flex; align-items: center; gap: 8px;
    transition: max-width 0.2s ease, opacity 0.15s ease;
  }
  .hud-trigger:hover .hud-trigger-expand,
  .hud-trigger:focus-visible .hud-trigger-expand,
  .hud-trigger.active-state .hud-trigger-expand {
    max-width: 240px; opacity: 1;
  }
  .hud-trigger-badge {
    padding: 2px 7px; border-radius: 12px; font-size: 10px; font-weight: 800;
    text-transform: uppercase; background: rgba(56, 189, 248, 0.2); color: #38bdf8;
  }
  .hud-trigger-badge.idle { background: #334155; color: #94a3b8; }
  .hud-trigger-badge.mixing { background: #0284c7; color: #ffffff; }
  .hud-trigger-badge.patching,
  .hud-trigger-badge.merge_pending { background: #d97706; color: #ffffff; }
  .hud-trigger-badge.committed { background: #059669; color: #ffffff; }
  .hud-trigger-badge.error { background: #dc2626; color: #ffffff; }

  .hud-panel {
    position: fixed; bottom: 80px; right: 24px; width: 440px; pointer-events: auto;
    max-width: calc(100vw - 48px); max-height: calc(100vh - 120px);
    background: #0f172a; border: 1px solid rgba(56, 189, 248, 0.35); border-radius: 16px;
    box-shadow: 0 20px 48px rgba(0, 0, 0, 0.75); color: #f1f5f9; z-index: 2147483647;
    display: none; flex-direction: column; overflow: hidden; animation: hudFadeIn 0.2s ease-out;
  }
  .hud-panel.open { display: flex; }
  .hud-panel.dragging { transition: none; box-shadow: 0 24px 56px rgba(0, 0, 0, 0.85); }
  @keyframes hudFadeIn {
    from { opacity: 0; transform: scale(0.97); }
    to { opacity: 1; transform: scale(1); }
  }
  .hud-header {
    padding: 14px 18px; background: #1e293b; display: flex;
    align-items: center; justify-content: space-between; border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    cursor: grab; user-select: none; touch-action: none; transition: background 0.15s ease;
  }
  .hud-header:hover { background: #263549; }
  .hud-panel.dragging .hud-header { cursor: grabbing; }
  .hud-title {
    font-size: 14px; font-weight: 700; color: #38bdf8;
    display: flex; align-items: center; gap: 8px;
  }
  .hud-close-btn {
    background: transparent; border: none; color: #94a3b8; font-size: 20px;
    line-height: 1; cursor: pointer; padding: 2px 6px; border-radius: 6px;
  }
  .hud-close-btn:hover { color: #ffffff; background: rgba(255, 255, 255, 0.1); }
  .hud-header-icon {
    background: transparent; border: 1px solid transparent; color: #94a3b8; font-size: 15px;
    line-height: 1; cursor: pointer; padding: 4px 7px; border-radius: 6px;
    transition: background 0.18s, color 0.18s, border-color 0.18s, box-shadow 0.18s;
  }
  .hud-header-icon:hover:not(:disabled) { color: #ffffff; background: rgba(255, 255, 255, 0.1); }
  .hud-header-icon:disabled { opacity: 0.45; cursor: progress; }
  .hud-header-icon.has-update {
    background: rgba(217, 119, 6, 0.24); color: #fcd34d; border-color: #f59e0b;
    box-shadow: 0 0 10px rgba(245, 158, 11, 0.45);
  }
  .hud-header-icon.has-update:hover:not(:disabled) {
    background: rgba(217, 119, 6, 0.42); color: #fef3c7; border-color: #fbbf24;
    box-shadow: 0 0 14px rgba(245, 158, 11, 0.65);
  }
  @media (prefers-reduced-motion: no-preference) {
    @keyframes hudUpdateGlow {
      0%, 100% { box-shadow: 0 0 8px rgba(245, 158, 11, 0.35); }
      50% { box-shadow: 0 0 15px rgba(245, 158, 11, 0.72); }
    }
    .hud-header-icon.has-update {
      animation: hudUpdateGlow 2.4s ease-in-out infinite;
    }
    .hud-trigger.has-update {
      animation: hudUpdateGlow 2.4s ease-in-out infinite;
    }
  }
  .hud-update-banner {
    display: none; align-items: center; justify-content: space-between; gap: 10px;
    padding: 8px 10px; border-radius: 8px; font-size: 11px; line-height: 1.4; border: 1px solid transparent;
  }
  .hud-update-banner.update { background: #422006; color: #fcd34d; border-color: #d97706; }
  .hud-update-banner.ok { background: #064e3b; color: #6ee7b7; border-color: #059669; }
  .hud-update-banner.error { background: #7f1d1d; color: #fca5a5; border-color: #dc2626; }
  .hud-update-banner .hud-btn { flex: 0 0 auto; padding: 4px 10px; font-size: 11px; }
  .hud-update-banner .hud-btn-reload {
    background: #0284c7; color: #ffffff; border-color: #38bdf8;
  }
  .hud-update-banner .hud-btn-reload:hover {
    background: #0369a1; box-shadow: 0 2px 8px rgba(56, 189, 248, 0.4);
  }
  .hud-banner-dismiss-btn {
    background: transparent; border: none; color: #cbd5e1; font-size: 14px;
    line-height: 1; cursor: pointer; padding: 2px 4px; border-radius: 4px; flex: 0 0 auto;
  }
  .hud-banner-dismiss-btn:hover { color: #ffffff; background: rgba(255, 255, 255, 0.15); }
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
  .hud-inline-check {
    display: inline-flex; align-items: center; gap: 4px; flex: 0 0 auto; cursor: pointer;
    font-size: 10px; font-weight: 600; color: #94a3b8; white-space: nowrap; user-select: none;
  }
  .hud-inline-check input {
    margin: 0; cursor: pointer;
  }
  .hud-inline-check.warning {
    color: #fbbf24;
  }
  .hud-branch-grid {
    display: grid; grid-template-columns: minmax(0, 0.72fr) minmax(0, 1.28fr); gap: 10px 12px; align-items: start;
  }
  .hud-target-branch-combo {
    display: flex; align-items: stretch; gap: 6px; width: 100%; min-width: 0;
  }
  .hud-target-branch-combo .hud-input { flex: 1; min-width: 0; }
  .hud-target-clear-btn {
    flex: 0 0 auto; width: 24px; padding: 0; font-size: 13px; line-height: 1;
    border-radius: 6px; color: #94a3b8; background: #1e293b; border: 1px solid #334155;
    cursor: pointer; display: inline-flex; align-items: center; justify-content: center;
  }
  .hud-target-clear-btn:hover:not(:disabled) { background: #334155; color: #ffffff; }
  .hud-target-clear-btn:disabled { opacity: 0.45; cursor: not-allowed; }
  .hud-merge-btn {
    flex: 0 0 auto; padding: 6px 8px; font-size: 11px; white-space: nowrap;
  }
  .hud-merge-bump-select {
    flex: 0 0 auto; max-width: 76px; padding: 5px 4px; font-size: 11px; font-weight: 600;
    border-radius: 8px; background: #1e293b; color: #cbd5e1; border: 1px solid #334155;
    cursor: pointer; outline: none; transition: border-color 0.2s, opacity 0.2s;
  }
  .hud-merge-bump-select:focus {
    border-color: #38bdf8; box-shadow: 0 0 0 2px rgba(56, 189, 248, 0.2);
  }
  .hud-merge-bump-select:disabled { opacity: 0.45; cursor: not-allowed; }
  .hud-repo-owner-grid {
    display: grid; grid-template-columns: minmax(0, 1.85fr) minmax(0, 1fr); gap: 10px; align-items: start;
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
  .hud-patch-item-sub {
    overflow: hidden; text-overflow: ellipsis; white-space: nowrap; font-size: 10px; color: #94a3b8;
  }
  .hud-deploy-slot { display: none; }
  .hud-deploy-monitor {
    background: #111c33; border: 1px solid #334155; border-radius: 8px;
    padding: 8px 10px; display: flex; flex-direction: column; gap: 6px;
  }
  .hud-deploy-monitor.watching { border-color: #0284c7; background: #0c2340; }
  .hud-deploy-monitor.ready { border-color: #059669; background: #052e25; }
  .hud-deploy-monitor.failed { border-color: #dc2626; background: #3f1419; }
  .hud-deploy-monitor.timeout { border-color: #d97706; background: #362009; }
  .hud-deploy-header {
    display: flex; align-items: center; justify-content: space-between; gap: 6px;
  }
  .hud-deploy-title {
    font-size: 11px; font-weight: 700; color: #7dd3fc; letter-spacing: 0.2px;
  }
  .hud-deploy-monitor.ready .hud-deploy-title { color: #6ee7b7; }
  .hud-deploy-monitor.failed .hud-deploy-title { color: #fca5a5; }
  .hud-deploy-controls { display: inline-flex; align-items: center; gap: 4px; }
  .hud-deploy-mini-btn {
    padding: 2px 6px; font-size: 10px; line-height: 1.3; min-height: 20px; border-radius: 5px;
  }
  .hud-deploy-pills { display: flex; flex-wrap: wrap; gap: 5px; }
  .hud-deploy-pill {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums; font-size: 10px; font-weight: 600;
    padding: 2px 6px; border-radius: 5px; border: 1px solid #334155;
    background: #1e293b; color: #cbd5e1; white-space: nowrap;
  }
  .hud-deploy-pill.info { background: #0c4a6e; border-color: #0284c7; color: #bae6fd; }
  .hud-deploy-pill.success { background: #064e3b; border-color: #059669; color: #6ee7b7; }
  .hud-deploy-pill.warn { background: #422006; border-color: #d97706; color: #fcd34d; }
  .hud-deploy-pill.error { background: #7f1d1d; border-color: #dc2626; color: #fca5a5; }
  .hud-deploy-msg { font-size: 10.5px; line-height: 1.35; color: #cbd5e1; word-break: break-word; }
  .hud-ci-checks-slot { display: block; }
  .hud-ci-checks-toggles { display: flex; align-items: center; gap: 10px; flex-wrap: wrap; }
  .hud-ci-prettier-select {
    padding: 2px 5px; font-size: 10px; font-weight: 600; border-radius: 5px;
    background: #1e293b; color: #cbd5e1; border: 1px solid #334155; cursor: pointer; outline: none;
  }
  .hud-ci-repair-btn {
    padding: 4px 8px; font-size: 10.5px; align-self: flex-start;
  }
${HUD_REPO_MISMATCH_STYLES}
`;

export const HUD_SHADOW_STYLES = HUD_STYLES;

export interface HudDomElements {
  host: HTMLDivElement;
  shadowRoot: ShadowRoot;
  trigger: HTMLDivElement;
  triggerDot: HTMLSpanElement;
  triggerUpdateGlyph: HTMLSpanElement;
  triggerBadge: HTMLSpanElement;
  panel: HTMLDivElement;
  header: HTMLDivElement;
  title: HTMLDivElement;
  closeBtn: HTMLButtonElement;
  updateCheckBtn: HTMLButtonElement;
  updateBanner: HTMLDivElement;
  updateBannerText: HTMLSpanElement;
  updateBannerBtn: HTMLButtonElement;
  deployMonitorSlot?: HTMLDivElement;
  ciChecksSlot?: HTMLDivElement;
  inputCombo: HTMLDivElement;
  repoInput: HTMLInputElement;
  repoHistoryBtn: HTMLButtonElement;
  repoHistoryMenu: HTMLDivElement;
  ownerInput: HTMLInputElement;
  branchInput: HTMLInputElement;
  targetBranchInput: HTMLInputElement;
  targetBranchClearBtn?: HTMLButtonElement;
  mergeBranchBtn: HTMLButtonElement;
  mergeBumpSelect?: HTMLSelectElement;
  workerUrlInput: HTMLInputElement;
  secretInput: HTMLInputElement;
  includePathsInput: HTMLInputElement;
  onlyIncludePathsCheck: HTMLInputElement;
  onlyIncludePathsLabel: HTMLLabelElement;
  includeFilesInput: HTMLInputElement;
  onlyIncludeFilesCheck: HTMLInputElement;
  onlyIncludeFilesLabel: HTMLLabelElement;
  maxChunkCharsInput: HTMLInputElement;
  oidBadge: HTMLDivElement;
  mixBtn: HTMLButtonElement;
  batchFormulaBtn: HTMLButtonElement;
  continueMixBtn: HTMLButtonElement;
  recentCommitsCheck: HTMLInputElement;
  onlyLastCommitsCheck: HTMLInputElement;
  lastCommitsCountInput: HTMLInputElement;
  includeDiffsCheck: HTMLInputElement;
  includeDiffsLabel: HTMLLabelElement;
  includeRelatedFilesCheck: HTMLInputElement;
  includeRelatedFilesLabel: HTMLLabelElement;
  disableRepomixIgnoreCheck: HTMLInputElement;
  disableRepomixIgnoreLabel: HTMLLabelElement;
  disableRepomixIgnoreCfCheck: HTMLInputElement;
  disableRepomixIgnoreCfLabel: HTMLLabelElement;
  retryIndicator: HTMLSpanElement;
  queueHistoryMeta: HTMLSpanElement;
  checkAllBtn: HTMLButtonElement;
  applyAllBtn: HTMLButtonElement;
  undoApplyBtn: HTMLButtonElement;
  redoApplyBtn: HTMLButtonElement;
  clearQueueBtn: HTMLButtonElement;
  patchQueueEl: HTMLDivElement;
  emptyQueueMsg: HTMLDivElement;
  statusBox: HTMLDivElement;
}

export function createHudElement<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  className?: string,
  textContent?: string
): HTMLElementTagNameMap[K] {
  const el = document.createElement(tag);
  if (className) el.className = className;
  if (textContent !== undefined) el.textContent = textContent;
  return el;
}

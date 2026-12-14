/**
 * Isolated CSS constants for HUD chrome (trigger, panel, header, update banner)
 * and the Self-Deploy Monitor card. Zero imports to avoid circular initialization.
 */

export const HUD_CHROME_STYLES = `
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
`;

export const HUD_DEPLOY_MONITOR_STYLES = `
  .hud-deploy-slot { display: none; }
  .hud-deploy-monitor {
    background: #111c33; border: 1px solid #334155; border-radius: 8px;
    padding: 6px 9px; display: flex; flex-direction: column; gap: 4px;
  }
  .hud-deploy-monitor.watching { border-color: #0284c7; background: #0c2340; }
  .hud-deploy-monitor.ready { border-color: #059669; background: #052e25; }
  .hud-deploy-monitor.failed { border-color: #dc2626; background: #3f1419; }
  .hud-deploy-monitor.timeout { border-color: #d97706; background: #362009; }
  .hud-deploy-header {
    display: flex; align-items: center; justify-content: space-between; gap: 6px; min-height: 22px;
  }
  .hud-deploy-title-cluster { display: inline-flex; align-items: center; gap: 4px; min-width: 0; }
  .hud-deploy-toggle-btn {
    background: transparent; border: none; color: #94a3b8; font-size: 11px; line-height: 1;
    cursor: pointer; padding: 2px 4px; border-radius: 4px;
  }
  .hud-deploy-toggle-btn:hover { color: #ffffff; background: rgba(255, 255, 255, 0.1); }
  .hud-info-sign {
    display: inline-flex; align-items: center; justify-content: center;
    width: 15px; height: 15px; padding: 0; border-radius: 999px;
    background: transparent; border: 1px solid #475569; color: #94a3b8;
    font-size: 9.5px; font-weight: 700; line-height: 1; cursor: help; flex: 0 0 auto;
    transition: color 0.15s, border-color 0.15s, background 0.15s;
  }
  .hud-info-sign:hover,
  .hud-info-sign:focus-visible {
    color: #e2e8f0; border-color: #38bdf8; background: rgba(56, 189, 248, 0.14); outline: none;
  }
  .hud-deploy-body { display: flex; flex-direction: column; gap: 4px; }
  .hud-deploy-body.collapsed { display: none; }
  .hud-deploy-pills-row {
    display: flex; align-items: center; justify-content: space-between; gap: 4px; flex-wrap: wrap;
  }
  .hud-deploy-title {
    font-size: 11px; font-weight: 700; color: #7dd3fc; letter-spacing: 0.2px; white-space: nowrap;
  }
  .hud-deploy-monitor.ready .hud-deploy-title { color: #6ee7b7; }
  .hud-deploy-monitor.failed .hud-deploy-title { color: #fca5a5; }
  .hud-deploy-controls { display: inline-flex; align-items: center; gap: 4px; flex: 0 0 auto; }
  .hud-deploy-mini-btn {
    padding: 2px 6px; font-size: 10px; line-height: 1.3; min-height: 20px; border-radius: 5px;
    white-space: nowrap;
  }
  .hud-deploy-pills { display: flex; flex-wrap: wrap; gap: 4px; align-items: center; min-width: 0; }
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
  .hud-deploy-msg.is-idle { display: none; }
`;

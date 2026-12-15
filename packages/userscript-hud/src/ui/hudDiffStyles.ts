export const HUD_DIFF_VIEW_STYLES = `
  .hud-queue-title-left {
    display: inline-flex; align-items: center; gap: 8px; min-width: 0;
  }
  .hud-export-queue-btn {
    padding: 2px 8px; font-size: 10px; line-height: 1.3; white-space: nowrap; flex-shrink: 0;
  }
  .hud-export-queue-btn.active {
    border-color: #38bdf8; color: #7dd3fc; background: rgba(14, 116, 144, 0.28);
  }
  .hud-patch-queue.has-expanded-diff {
    max-height: none;
  }
  .hud-patch-item {
    background: #1e293b; border: 1px solid #334155; border-radius: 6px; padding: 6px 10px;
    display: flex; flex-direction: column; align-items: stretch; font-size: 11px; gap: 6px;
  }
  .hud-patch-item-row {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; min-width: 0;
  }
  .hud-patch-item-actions {
    display: flex; align-items: center; gap: 4px; flex-wrap: nowrap; flex-shrink: 0;
  }
  .hud-item-mini-btn {
    padding: 3px 6px; font-size: 10px; white-space: nowrap; flex-shrink: 0;
  }
  .hud-item-mini-btn.active {
    border-color: #38bdf8; color: #7dd3fc; background: rgba(14, 116, 144, 0.28);
  }
  .hud-patch-delta-line {
    display: flex; align-items: center; gap: 4px; font-size: 10px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums; color: #94a3b8; white-space: nowrap; overflow: hidden; text-overflow: ellipsis;
  }
  .hud-delta-add { color: #6ee7b7; }
  .hud-delta-del { color: #fca5a5; }
  .hud-diff-drawer {
    background: #0f172a; border: 1px solid #334155; border-radius: 6px;
    padding: 8px; display: flex; flex-direction: column; gap: 8px;
  }
  .hud-diff-batch-card {
    background: #0f172a; border: 1px solid #38bdf8; border-radius: 6px;
    padding: 8px; display: flex; flex-direction: column; gap: 8px;
  }
  .hud-diff-toolbar {
    display: flex; align-items: center; justify-content: space-between; gap: 6px; flex-wrap: wrap;
  }
  .hud-diff-seg-group {
    display: inline-flex; align-items: center; border: 1px solid #334155; border-radius: 6px;
    background: #182234; padding: 2px; gap: 2px;
  }
  .hud-diff-seg-btn {
    background: transparent; border: none; border-radius: 4px; color: #94a3b8;
    font-size: 10px; font-weight: 600; padding: 3px 8px; cursor: pointer; white-space: nowrap;
  }
  .hud-diff-seg-btn.active {
    background: #0284c7; color: #ffffff;
  }
  .hud-diff-tool-actions {
    display: inline-flex; align-items: center; gap: 4px; flex-wrap: wrap;
  }
  .hud-diff-tool-btn {
    padding: 3px 7px; font-size: 10px; white-space: nowrap;
  }
  .hud-diff-summary-line {
    display: flex; align-items: center; justify-content: space-between; gap: 8px;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums; font-size: 10px; color: #94a3b8;
  }
  .hud-diff-files-list {
    display: flex; flex-direction: column; gap: 6px; max-height: 230px; overflow-y: auto;
  }
  .hud-diff-file-block {
    border: 1px solid #334155; border-radius: 6px; background: #0b1220; overflow: hidden;
  }
  .hud-diff-file-header {
    width: 100%; display: flex; align-items: center; justify-content: space-between; gap: 8px;
    background: #182234; border: none; border-bottom: 1px solid #334155;
    padding: 5px 8px; cursor: pointer; color: #e2e8f0; text-align: left; font-size: 10px;
  }
  .hud-diff-file-header[aria-expanded="false"] {
    border-bottom: none;
  }
  .hud-diff-file-left {
    display: flex; align-items: center; gap: 6px; min-width: 0; flex: 1;
  }
  .hud-diff-action-tag {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 9px; font-weight: 700; letter-spacing: 0.4px; flex-shrink: 0;
  }
  .hud-diff-action-tag.create { color: #6ee7b7; }
  .hud-diff-action-tag.modify { color: #7dd3fc; }
  .hud-diff-action-tag.delete { color: #fca5a5; }
  .hud-diff-file-path {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    color: #e2e8f0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0;
  }
  .hud-diff-file-right {
    display: inline-flex; align-items: center; gap: 6px; flex-shrink: 0;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums; font-size: 10px;
  }
  .hud-diff-source-tag {
    color: #64748b;
  }
  .hud-diff-meta-tag {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 9px; font-weight: 600; padding: 1px 5px; border-radius: 4px;
    border: 1px solid #334155; white-space: nowrap;
  }
  .hud-diff-meta-tag.eol {
    color: #7dd3fc; border-color: rgba(56, 189, 248, 0.45); background: rgba(14, 116, 144, 0.22);
  }
  .hud-diff-meta-tag.truncated {
    color: #fcd34d; border-color: rgba(245, 158, 11, 0.45); background: rgba(180, 83, 9, 0.22);
  }
  .hud-diff-code {
    margin: 0; padding: 4px 0; overflow-x: auto; max-height: 170px; overflow-y: auto;
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums; font-size: 10px; line-height: 1.45;
  }
  .hud-diff-line {
    display: grid; grid-template-columns: 28px 28px minmax(0, 1fr); gap: 6px;
    padding: 0 8px; white-space: pre;
  }
  .hud-diff-line.add { background: rgba(16, 185, 129, 0.14); color: #a7f3d0; }
  .hud-diff-line.del { background: rgba(239, 68, 68, 0.14); color: #fecaca; }
  .hud-diff-line.context { color: #cbd5e1; }
  .hud-diff-line.hunk {
    background: rgba(56, 189, 248, 0.08); color: #7dd3fc;
    grid-template-columns: minmax(0, 1fr); padding: 2px 8px;
  }
  .hud-diff-line.meta {
    color: #94a3b8; grid-template-columns: minmax(0, 1fr); padding: 1px 8px;
  }
  .hud-diff-line.meta.eol {
    background: rgba(14, 116, 144, 0.18); color: #7dd3fc; padding: 2px 8px;
  }
  .hud-diff-line.meta.truncated {
    background: rgba(180, 83, 9, 0.18); color: #fcd34d; padding: 2px 8px;
  }
  .hud-diff-ln {
    color: #64748b; text-align: right; user-select: none;
  }
  .hud-diff-json-pre {
    margin: 0; padding: 8px; border: 1px solid #334155; border-radius: 6px; background: #0b1220;
    color: #e2e8f0; font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-size: 10px; line-height: 1.45; max-height: 220px; overflow: auto; white-space: pre;
  }
  .hud-check-diff-wrap {
    margin-top: 8px; border-top: 1px solid rgba(148, 163, 184, 0.25); padding-top: 8px;
    display: flex; flex-direction: column; gap: 6px;
  }
  .hud-check-diff-bar {
    display: flex; align-items: center; justify-content: space-between; gap: 8px; flex-wrap: wrap;
  }
  .hud-diff-collapse-toggle {
    background: transparent; border: none; padding: 0; color: #e2e8f0; cursor: pointer;
    font-size: 11px; font-weight: 600; display: inline-flex; align-items: center; gap: 6px;
  }
  .hud-diff-collapse-meta {
    font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace;
    font-variant-numeric: tabular-nums; font-size: 10px; color: #cbd5e1;
  }
`;

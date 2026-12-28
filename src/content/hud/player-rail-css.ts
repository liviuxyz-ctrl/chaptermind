// Shadow-DOM-isolated styles for the Fullscreen In-Player Toolbar Pill and its popovers.
// Anchored inside `.html5-video-player` above YouTube's bottom controls / seekbar.
export const PLAYER_RAIL_CSS = `
  :host {
    position: absolute !important;
    right: 24px !important;
    bottom: var(--cm-rail-bottom, 84px) !important;
    z-index: 9998 !important;
    display: block !important;
    pointer-events: none;
    opacity: 1;
    transform: translateY(0);
    transition: opacity 0.2s ease, transform 0.2s ease;
    font-family: "YouTube Sans", "Roboto", system-ui, -apple-system, sans-serif;
    color: #f8fafc;
    user-select: none;
    -webkit-user-select: none;
  }
  :host([data-autohide="true"]) {
    opacity: 0 !important;
    pointer-events: none !important;
    transform: translateY(6px);
  }
  :host([data-autohide="true"]) .cm-rail-root {
    pointer-events: none !important;
  }
  .cm-rail-root {
    position: relative;
    display: inline-flex;
    flex-direction: column;
    align-items: flex-end;
    pointer-events: auto;
  }
  .cm-rail-pill {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    padding: 4px 6px;
    border-radius: 999px;
    background: rgba(15, 17, 23, 0.82);
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 8px 28px rgba(0, 0, 0, 0.48);
    backdrop-filter: blur(14px);
    -webkit-backdrop-filter: blur(14px);
  }
  .cm-rail-btn {
    position: relative;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    height: 30px;
    min-width: 30px;
    padding: 0 8px;
    border-radius: 999px;
    border: 1px solid transparent;
    background: rgba(255, 255, 255, 0.06);
    color: #f1f5f9;
    font: inherit;
    font-size: 11.5px;
    font-weight: 600;
    line-height: 1;
    cursor: pointer;
    white-space: nowrap;
    transition: background 0.14s ease, border-color 0.14s ease, color 0.14s ease;
  }
  .cm-rail-btn:hover {
    background: rgba(255, 255, 255, 0.15);
  }
  .cm-rail-btn:focus-visible {
    outline: 2px solid #3ea6ff;
    outline-offset: 2px;
  }
  .cm-rail-btn--mint {
    color: #6ee7b7;
    background: rgba(16, 185, 129, 0.16);
    border-color: rgba(52, 211, 153, 0.36);
  }
  .cm-rail-btn--mint:hover {
    background: rgba(16, 185, 129, 0.26);
    border-color: rgba(52, 211, 153, 0.56);
  }
  .cm-rail-btn--gold {
    color: #fde68a;
    background: rgba(251, 191, 36, 0.18);
    border-color: rgba(251, 191, 36, 0.46);
  }
  .cm-rail-btn--gold:hover {
    background: rgba(251, 191, 36, 0.28);
    border-color: rgba(251, 191, 36, 0.68);
  }
  .cm-rail-btn--active:not(.cm-rail-btn--mint):not(.cm-rail-btn--gold) {
    background: rgba(255, 255, 255, 0.14);
    border-color: rgba(255, 255, 255, 0.22);
  }
  .cm-rail-btn[aria-expanded="true"] {
    box-shadow: inset 0 0 0 1px rgba(255, 255, 255, 0.35);
  }
  .cm-rail-icon {
    width: 15px;
    height: 15px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    flex-shrink: 0;
  }
  .cm-rail-icon svg {
    width: 15px;
    height: 15px;
    display: block;
  }
  .cm-rail-text {
    font-variant-numeric: tabular-nums;
  }
  .cm-rail-badge {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    min-width: 16px;
    height: 16px;
    padding: 0 5px;
    border-radius: 999px;
    font-size: 10px;
    font-weight: 700;
    line-height: 1;
    background: rgba(255, 255, 255, 0.16);
    color: #f8fafc;
    font-variant-numeric: tabular-nums;
  }
  .cm-rail-btn--mint .cm-rail-badge {
    background: rgba(16, 185, 129, 0.28);
    color: #a7f3d0;
  }
  .cm-rail-popover {
    position: absolute;
    bottom: calc(100% + 10px);
    right: 0;
    z-index: 9999;
    min-width: 252px;
    max-width: 344px;
    max-height: min(360px, calc(var(--cm-player-height, 100vh) - var(--cm-rail-bottom, 84px) - 74px));
    overflow-y: auto;
    display: flex;
    flex-direction: column;
    padding: 6px 0;
    border-radius: 14px;
    background: rgba(18, 20, 26, 0.96);
    color: #f1f5f9;
    border: 1px solid rgba(255, 255, 255, 0.14);
    box-shadow: 0 14px 36px rgba(0, 0, 0, 0.65);
    backdrop-filter: blur(16px);
    -webkit-backdrop-filter: blur(16px);
    scrollbar-width: thin;
  }
  .cm-rail-popover[hidden] {
    display: none;
  }
  .cm-rail-pop-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    padding: 6px 14px 8px;
    border-bottom: 1px solid rgba(255, 255, 255, 0.08);
    margin-bottom: 4px;
    font-size: 11.5px;
    font-weight: 700;
    color: #cbd5e1;
    letter-spacing: 0.02em;
  }
  .cm-rail-pop-meta {
    font-weight: 500;
    color: #94a3b8;
    font-variant-numeric: tabular-nums;
  }
  .cm-rail-pop-empty {
    padding: 10px 14px;
    font-size: 12px;
    line-height: 1.4;
    color: #94a3b8;
  }
  /* Shared menu item styles (compatible with buildSpeedMenuContent) */
  .cm-menu-item {
    background: transparent;
    border: none;
    color: #f1f5f9;
    text-align: left;
    font: inherit;
    font-size: 12.5px;
    padding: 8px 14px 8px 30px;
    cursor: pointer;
    position: relative;
    white-space: nowrap;
    display: flex;
    align-items: center;
    gap: 8px;
  }
  .cm-menu-item:hover,
  .cm-menu-item:focus-visible {
    background: rgba(255, 255, 255, 0.1);
  }
  .cm-menu-item:focus-visible {
    outline: 2px solid #3ea6ff;
    outline-offset: -2px;
  }
  .cm-menu-item[aria-checked="true"]::before {
    content: "✓";
    position: absolute;
    left: 12px;
    color: #6ee7b7;
    font-weight: 700;
  }
  .cm-menu-sep {
    height: 1px;
    margin: 4px 0;
    background: rgba(255, 255, 255, 0.1);
  }
  .cm-menu-note {
    font-size: 11px;
    color: #94a3b8;
    padding: 4px 14px 6px;
    white-space: nowrap;
  }
  /* Chapters popover rows */
  .cm-ch-row {
    background: transparent;
    border: none;
    border-left: 3px solid transparent;
    color: #f1f5f9;
    text-align: left;
    font: inherit;
    font-size: 12.5px;
    padding: 7px 12px 7px 10px;
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    box-sizing: border-box;
  }
  .cm-ch-row:hover,
  .cm-ch-row:focus-visible {
    background: rgba(255, 255, 255, 0.1);
  }
  .cm-ch-row:focus-visible {
    outline: 2px solid #3ea6ff;
    outline-offset: -2px;
  }
  .cm-ch-row.active {
    background: rgba(16, 185, 129, 0.16);
    border-left-color: #34d399;
    color: #ecfdf5;
    font-weight: 600;
  }
  .cm-ch-row.is-skip {
    opacity: 0.68;
  }
  .cm-ch-row.is-skip .cm-ch-title {
    text-decoration: line-through;
  }
  .cm-ch-dot {
    width: 7px;
    height: 7px;
    border-radius: 999px;
    flex-shrink: 0;
  }
  .cm-ch-time {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    color: #94a3b8;
    flex-shrink: 0;
  }
  .cm-ch-row.active .cm-ch-time {
    color: #a7f3d0;
  }
  .cm-ch-title {
    flex: 1 1 auto;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .cm-ch-tag {
    font-size: 10px;
    font-weight: 700;
    padding: 2px 6px;
    border-radius: 999px;
    flex-shrink: 0;
  }
  .cm-ch-tag--priority {
    background: rgba(16, 185, 129, 0.22);
    color: #6ee7b7;
  }
  .cm-ch-tag--skip {
    background: rgba(249, 115, 22, 0.22);
    color: #fdba74;
  }
  /* Skips popover rows */
  .cm-seg-row {
    background: transparent;
    border: none;
    color: #f1f5f9;
    text-align: left;
    font: inherit;
    font-size: 12px;
    padding: 7px 14px;
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 8px;
    width: 100%;
    box-sizing: border-box;
  }
  .cm-seg-row:hover,
  .cm-seg-row:focus-visible {
    background: rgba(255, 255, 255, 0.1);
  }
  .cm-seg-row:focus-visible {
    outline: 2px solid #3ea6ff;
    outline-offset: -2px;
  }
  .cm-seg-row.is-passed {
    opacity: 0.62;
  }
  .cm-seg-dot {
    width: 8px;
    height: 8px;
    border-radius: 999px;
    flex-shrink: 0;
  }
  .cm-seg-main {
    flex: 1 1 auto;
    min-width: 0;
    display: flex;
    flex-direction: column;
    gap: 1px;
  }
  .cm-seg-label {
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-weight: 600;
  }
  .cm-seg-range {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 10.5px;
    color: #94a3b8;
  }
  .cm-seg-action {
    font-size: 10.5px;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 999px;
    background: rgba(251, 191, 36, 0.2);
    color: #fde68a;
    flex-shrink: 0;
  }
  .cm-seg-row.is-passed .cm-seg-action {
    background: rgba(255, 255, 255, 0.1);
    color: #cbd5e1;
  }
`;

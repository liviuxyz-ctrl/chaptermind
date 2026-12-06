// Colours follow YouTube's theme: html[dark] -> :host([data-theme="dark"]) (see syncStripTheme).
export const STRIP_CSS = `
  :host {
    display: block !important;
    position: relative !important;
    z-index: 25 !important;
    opacity: 1 !important;
    visibility: visible !important;
    --cm-bg: #f2f2f2;
    --cm-border: rgba(0, 0, 0, 0.1);
    --cm-fg: #0f0f0f;
    --cm-muted: #606060;
    --cm-btn-bg: rgba(0, 0, 0, 0.06);
    --cm-btn-hover: rgba(0, 0, 0, 0.12);
    --cm-on-fg: #065f46;
    --cm-on-bg: rgba(16, 185, 129, 0.16);
    --cm-on-border: rgba(5, 150, 105, 0.45);
    --cm-peak: #be185d;
    --cm-skip-fg: #9a3412;
    --cm-skip-bg: rgba(249, 115, 22, 0.12);
    --cm-skip-border: rgba(234, 88, 12, 0.45);
    --cm-pill-bg: #ffffff;
    --cm-pill-hover: #e5e5e5;
    --cm-pill-active-bg: #0f0f0f;
    --cm-pill-active-fg: #ffffff;
    --cm-pill-active-muted: #d4d4d4;
    --cm-menu-bg: #ffffff;
    --cm-menu-shadow: 0 6px 20px rgba(0, 0, 0, 0.18);
    --cm-input-bg: #ffffff;
    --cm-focus: #065fd4;
  }
  :host([data-theme="dark"]) {
    --cm-bg: #0f0f0f;
    --cm-border: rgba(255, 255, 255, 0.1);
    --cm-fg: #f1f1f1;
    --cm-muted: #aaaaaa;
    --cm-btn-bg: #272727;
    --cm-btn-hover: #3f3f3f;
    --cm-on-fg: #6ee7b7;
    --cm-on-bg: rgba(16, 185, 129, 0.12);
    --cm-on-border: rgba(16, 185, 129, 0.35);
    --cm-peak: #f472b6;
    --cm-skip-fg: #fdba74;
    --cm-skip-bg: rgba(249, 115, 22, 0.14);
    --cm-skip-border: rgba(249, 115, 22, 0.38);
    --cm-pill-bg: #212121;
    --cm-pill-hover: #2c2c2c;
    --cm-pill-active-bg: #f1f1f1;
    --cm-pill-active-fg: #0f0f0f;
    --cm-pill-active-muted: #52525b;
    --cm-menu-bg: #282828;
    --cm-menu-shadow: 0 6px 20px rgba(0, 0, 0, 0.5);
    --cm-input-bg: #0f0f0f;
    --cm-focus: #3ea6ff;
  }
  .cm-bar {
    font-family: "YouTube Sans", "Roboto", system-ui, -apple-system, sans-serif;
    background: var(--cm-bg);
    border: 1px solid var(--cm-border);
    border-radius: 12px;
    padding: 8px 12px;
    color: var(--cm-fg);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  button:focus-visible, input:focus-visible {
    outline: 2px solid var(--cm-focus);
    outline-offset: 2px;
  }
  .cm-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    flex-wrap: wrap;
  }
  .cm-left {
    display: flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    flex: 1 1 240px;
  }
  .cm-active {
    font-size: 12.5px;
    font-weight: 500;
    color: var(--cm-fg);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    min-width: 0;
    max-width: 440px;
  }
  .cm-actions {
    display: flex;
    align-items: center;
    gap: 6px;
    flex-wrap: wrap;
  }
  .cm-btn {
    background: var(--cm-btn-bg);
    color: var(--cm-fg);
    border: 1px solid transparent;
    border-radius: 999px;
    padding: 4px 10px;
    font-size: 11.5px;
    font-weight: 500;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    gap: 4px;
    white-space: nowrap;
  }
  .cm-btn:hover { background: var(--cm-btn-hover); }
  .cm-btn-icon { padding: 4px 8px; flex-shrink: 0; }
  .cm-btn-highlight { color: var(--cm-peak); }
  .cm-btn-on { color: var(--cm-on-fg); border-color: var(--cm-on-border); background: var(--cm-on-bg); }
  .cm-btn-off { color: var(--cm-muted); }
  .cm-menu-anchor { position: relative; display: inline-flex; }
  .cm-menu {
    position: absolute;
    top: calc(100% + 4px);
    right: 0;
    z-index: 30;
    min-width: 220px;
    display: flex;
    flex-direction: column;
    padding: 6px 0;
    background: var(--cm-menu-bg);
    color: var(--cm-fg);
    border: 1px solid var(--cm-border);
    border-radius: 10px;
    box-shadow: var(--cm-menu-shadow);
  }
  .cm-menu[hidden] { display: none; }
  .cm-menu-item {
    background: transparent;
    border: none;
    color: var(--cm-fg);
    text-align: left;
    font: inherit;
    font-size: 12.5px;
    padding: 7px 14px 7px 30px;
    cursor: pointer;
    position: relative;
    white-space: nowrap;
  }
  .cm-menu-item:hover, .cm-menu-item:focus-visible { background: var(--cm-btn-hover); }
  .cm-menu-item:focus-visible { outline-offset: -2px; }
  .cm-menu-item[aria-checked="true"]::before {
    content: "✓";
    position: absolute;
    left: 12px;
    color: var(--cm-on-fg);
  }
  .cm-menu-sep { height: 1px; margin: 4px 0; background: var(--cm-border); }
  .cm-menu-note { font-size: 11.5px; color: var(--cm-muted); padding: 4px 14px 6px; white-space: nowrap; }
  .cm-filters-row {
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 6px;
    padding: 6px 8px;
    background: var(--cm-btn-bg);
    border: 1px solid var(--cm-border);
    border-radius: 8px;
  }
  .cm-filter-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: var(--cm-skip-bg);
    border: 1px solid var(--cm-skip-border);
    color: var(--cm-skip-fg);
    border-radius: 999px;
    padding: 2px 8px;
    font-size: 11px;
    cursor: pointer;
  }
  .cm-filter-chip:hover { filter: brightness(1.08); }
  .cm-filter-input {
    background: var(--cm-input-bg);
    color: var(--cm-fg);
    border: 1px solid var(--cm-border);
    border-radius: 999px;
    padding: 3px 10px;
    font-size: 11px;
    width: 190px;
  }
  .cm-pills {
    display: flex;
    align-items: center;
    gap: 6px;
    overflow-x: auto;
    padding-bottom: 2px;
    scrollbar-width: thin;
  }
  .cm-pill-wrap {
    flex-shrink: 0;
    display: inline-flex;
    align-items: stretch;
    background: var(--cm-pill-bg);
    border: 1px solid var(--cm-border);
    border-radius: 8px;
    overflow: hidden;
  }
  .cm-pill-wrap:hover { background: var(--cm-pill-hover); }
  .cm-pill-wrap.active {
    background: var(--cm-pill-active-bg);
    border-color: var(--cm-pill-active-bg);
  }
  .cm-pill-wrap.is-care { border-color: var(--cm-on-border); }
  .cm-pill-wrap.is-skip {
    opacity: 0.6;
    border-color: var(--cm-skip-border);
  }
  .cm-pill {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    background: transparent;
    border: none;
    color: var(--cm-fg);
    padding: 5px 7px 5px 9px;
    font-size: 12px;
    cursor: pointer;
    white-space: nowrap;
  }
  .cm-pill-wrap.active .cm-pill {
    color: var(--cm-pill-active-fg);
    font-weight: 600;
  }
  .cm-pill-wrap.is-skip .cm-pill-title { text-decoration: line-through; }
  .cm-pill-wrap.active .cm-pill-time { color: var(--cm-pill-active-muted); }
  .cm-pill-act {
    background: transparent;
    border: none;
    border-left: 1px solid var(--cm-border);
    color: var(--cm-muted);
    padding: 0 7px;
    font-size: 11px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
  }
  .cm-pill-act:hover { color: var(--cm-fg); background: var(--cm-btn-hover); }
  .cm-pill-wrap.active .cm-pill-act {
    border-left-color: var(--cm-border);
    color: var(--cm-pill-active-muted);
  }
  .cm-pill-wrap.is-skip .cm-pill-act { color: var(--cm-skip-fg); }
  .cm-pill-time {
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 11px;
    color: var(--cm-muted);
  }
  .cm-src-dot {
    width: 6px;
    height: 6px;
    border-radius: 999px;
    flex-shrink: 0;
  }
  .cm-empty {
    font-size: 12px;
    color: var(--cm-muted);
  }
`;

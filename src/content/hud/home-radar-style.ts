export const SHELF_CSS = `
:host { all: initial; display: block; container-type: inline-size; width: 100%; }
section {
  --bg: #f3f5fa; --fg: #17192a; --muted: #555b70; --card: white; --link: #4338aa; --line: #dedfed;
  font: 14px/1.4 Roboto, Arial, sans-serif; color: var(--fg); background: var(--bg);
  margin: 18px 24px; padding: 18px 20px 20px; border-radius: 20px;
}
:host-context(html[dark]) section {
  --bg: #1b1b22; --fg: #fafaff; --muted: #bcbccb; --card: #26262f; --link: #b6b0ff; --line: #393945;
}
header, h2, button, .meta, .action { display: flex; align-items: center; gap: 10px; }
header { margin-bottom: 14px; }
.coverage { margin: 0 0 14px; border-inline-start: 3px solid var(--link); padding-inline-start: 10px;
  line-height: 1.5; overflow-wrap: anywhere; }
h2 { font-size: 20px; line-height: 1.2; margin: 0; letter-spacing: -.5px; }
i { display: grid; place-items: center; background: #5744ce; border-radius: 50%; width: 32px; height: 32px; flex: none; }
i:before { content: ''; width: 14px; height: 14px; border-radius: 50%; border: 2px solid white;
  background: radial-gradient(circle, white 2px, transparent 3px), conic-gradient(from 25deg, #a9fbec 70deg, transparent 71deg); }
small, .meta { color: var(--muted); font-size: 13px; }
button { margin-left: auto; font: inherit; color: var(--muted); cursor: pointer; background: transparent;
  border: none; border-radius: 18px; padding: 7px 12px; }
button:hover { background: var(--line); color: var(--fg); }
.cards { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 440px), 1fr)); gap: 14px; }
article { display: grid; grid-template-columns: 30% 1fr; overflow: hidden; border-radius: 14px;
  background: var(--card); border: 1px solid var(--line); min-width: 0; }
article:hover { border-color: var(--link); }
a { color: inherit; text-decoration: none; }
a:hover { text-decoration: underline; }
:focus-visible { outline: 3px solid var(--link); outline-offset: -3px; }
.art { position: relative; display: grid; place-items: center; overflow: hidden;
  background: radial-gradient(ellipse at 10% 110%, #199f9c, transparent 70%), linear-gradient(140deg, #141c46, #6845c6); }
article:nth-child(even) .art { background: radial-gradient(ellipse at 100% 0%, #ff9a42, transparent 79%), linear-gradient(135deg,#852960,#26214f); }
svg { position: absolute; width: 100%; height: 100%; }
.play { position: relative; background: #111328cf; border: 1px solid #ffffff99; width: 42px; height: 42px;
  border-radius: 50%; display: grid; place-items: center; }
.play:before { content: ''; border: 8px solid transparent; border-left: 13px solid white; margin-right: -11px; }
.art:hover .play { background: #111328; }
.body { padding: 15px 16px; overflow-wrap: anywhere; min-width: 0; display: flex; flex-direction: column; gap: 8px; }
h3 { font-size: 17px; line-height: 1.3; margin: 0; display: -webkit-box; -webkit-line-clamp: 3; -webkit-box-orient: vertical; overflow: hidden; }
p { margin: 0; color: var(--muted); }
.action { color: var(--link); font-weight: 600; margin-top: auto; align-items: baseline; }
b { white-space: nowrap; font-variant-numeric: tabular-nums; }
@container (max-width: 680px) {
  small { display: none; }
  section { margin: 12px; padding: 12px; }
  h2 { font-size: 17px; }
  button { padding: 6px; }
}
@container (max-width: 460px) {
  article { grid-template-columns: 1fr; }
  .art { height: 88px; }
  .body { padding: 12px; }
  .action { flex-wrap: wrap; gap: 4px; }
}
`;

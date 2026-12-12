import { createServer } from 'node:http';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import { buildSync } from 'esbuild';

const page = `<!DOCTYPE html>
<html lang="en" data-theme="dark"><head>
<meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>ChapterMind · Morning brief</title><link rel="stylesheet" href="/studio.css">
<link rel="icon" href="data:,"></head>
<body><main class="stage">
<header class="stage-header">
<div class="stage-title-wrap"><h1 class="stage-title">ChapterMind · Morning brief</h1>
<label>Space <select class="btn btn-sm" id="space"><option value="dev">Development</option><option value="finance">Finance</option></select></label></div>
<button class="btn btn-sm" id="theme">Light</button>
</header>
<section class="view-wrap active" id="view-morning" aria-label="Offline morning brief">
<div class="page-scroll"><div class="morning" id="morning-root"></div></div></section>
</main><script src="/morning.js"></script></body></html>`;

export async function preview(port = 0, local = null) {
  const root = fileURLToPath(new URL('../..', import.meta.url));
  const [js] = buildSync({
    stdin: { resolveDir: root, contents: `
      ${local
        ? "import { mountLocalMorning } from './src/studio/local-morning.ts';"
        : "import { mountMorning } from './src/studio/morning.ts';"}
      const root = document.querySelector('#morning-root');
      const space = document.querySelector('#space');
      let dispose;
      space.onchange = () => {
        dispose?.();
        dispose = ${local ? `mountLocalMorning(root, space.value, ${JSON.stringify(local.id)})` : 'mountMorning(root, space.value)'};
      };
      space.onchange();
      document.querySelector('#theme').onclick = event => {
        const html = document.documentElement;
        html.dataset.theme = html.dataset.theme === 'dark' ? 'light' : 'dark';
        event.target.textContent = html.dataset.theme === 'dark' ? 'Light' : 'Dark';
      };
    ` }, bundle: true, write: false,
  }).outputFiles;
  const assets = new Map([
    ['/', ['text/html', page]],
    ['/studio.css', ['text/css', readFileSync(resolve(root, 'src/studio/studio.css'))]],
    ['/morning.js', ['text/javascript', js.contents]],
  ]);
  const server = createServer((req, res) => {
    const asset = assets.get(req.url);
    const valid = ['localhost', '127.0.0.1'].some(host => req.headers.host === host + ':' + server.address().port);
    if (!valid || req.method !== 'GET') return res.writeHead(404).end();
    if (local && req.url.startsWith('/v1/feeds/lab/events?')) return local.serve(req, res);
    if (!asset) return res.writeHead(404).end();
    res.writeHead(200, {
      'Content-Type': asset[0] + '; charset=utf-8',
      'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
      'Content-Security-Policy': `default-src 'none'; script-src 'self'; style-src 'self'; img-src data:; connect-src ${local ? "'self'" : "'none'"}; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`,
    }).end(asset[1]);
  });
  await new Promise((ok, fail) => server.once('error', fail).listen(port, '127.0.0.1', ok));
  return { url: 'http://localhost:' + server.address().port + '/', close: () => new Promise(resolve => server.close(resolve)) };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const app = await preview(8767);
  console.log('Offline Studio sample at', app.url);
}

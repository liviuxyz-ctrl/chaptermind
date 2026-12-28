// Mock tool: the real side panel on sample data, with UI ideas side by side.
//
//   npm run mock                      open the printed address; refresh after an edit
//   npm run mock:shot -- <out-dir>    save screenshots of every variant and exit
//
// Listens on this computer only. Files are built in memory on each request; dist/ is not touched.
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const panelDir = path.join(rootDir, 'src/sidepanel');
const scripts = {
  '/chrome-mock.js': 'mocks/chrome-mock.ts',
  '/sidepanel.js': 'src/sidepanel/main.ts',
  '/mount-idea.js': 'mocks/mount-idea.ts',
  '/gallery.js': 'mocks/gallery.ts',
};

async function bundle(entry) {
  const result = await esbuild.build({
    entryPoints: [path.join(rootDir, entry)],
    bundle: true,
    write: false,
    format: 'iife',
    target: ['chrome120'],
    logLevel: 'silent',
  });
  return result.outputFiles[0].text;
}

function panelHtml() {
  const html = fs.readFileSync(path.join(panelDir, 'sidepanel.html'), 'utf8');
  const tag = /<script[^>]*src="sidepanel\.js"[^>]*><\/script>/;
  if (!tag.test(html)) throw new Error('sidepanel.html no longer loads sidepanel.js; update scripts/mock.mjs.');
  return html.replace(
    tag,
    ['chrome-mock', 'sidepanel', 'mount-idea'].map((name) => `<script src="/${name}.js"></script>`).join('\n')
  );
}

async function respond(pathname) {
  if (pathname === '/') return ['text/html', fs.readFileSync(path.join(rootDir, 'mocks/index.html'), 'utf8')];
  if (pathname === '/panel.html') return ['text/html', panelHtml()];
  if (Object.hasOwn(scripts, pathname)) return ['text/javascript', await bundle(scripts[pathname])];
  const css = fs.readdirSync(panelDir).find((file) => file.endsWith('.css') && pathname === `/${file}`);
  return css ? ['text/css', fs.readFileSync(path.join(panelDir, css), 'utf8')] : null;
}

const server = http.createServer(async (req, res) => {
  try {
    const found = await respond(new URL(req.url, 'http://localhost').pathname);
    res.writeHead(found ? 200 : 404, {
      'content-type': `${found?.[0] ?? 'text/plain'}; charset=utf-8`,
      'cache-control': 'no-store',
    });
    res.end(found?.[1] ?? 'Not found');
  } catch (err) {
    console.error(err.message);
    res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
    res.end(err.message);
  }
});

async function screenshots(origin, outDir) {
  const { chromium } = await import('playwright-core');
  fs.mkdirSync(outDir, { recursive: true });
  const browser = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
  try {
    const gallery = await browser.newPage();
    await gallery.goto(origin);
    const ideas = await gallery.locator('#idea option').evaluateAll((options) => options.map((o) => o.value));
    const shots = [];
    for (const idea of ideas) {
      await gallery.selectOption('#idea', idea);
      const frames = await gallery.locator('iframe').evaluateAll((els) => els.map((el) => el.src));
      for (const src of frames) {
        const variant = new URL(src).searchParams.get('variant');
        for (const theme of ['dark', 'light']) {
          for (const open of variant === 'none' ? ['0'] : ['0', '1']) shots.push({ idea, src, variant, theme, open });
        }
      }
    }
    await gallery.close();
    // A few pages at a time: quick, without flooding a small machine.
    const worker = async () => {
      for (let shot = shots.shift(); shot; shot = shots.shift()) {
        const page = await browser.newPage({ viewport: { width: 400, height: 720 } });
        const errors = [];
        page.on('pageerror', (err) => errors.push(err.message));
        const url = new URL(shot.src);
        url.searchParams.set('theme', shot.theme);
        url.searchParams.set('open', shot.open);
        // Screenshots show the design itself, at the panel's real size.
        url.searchParams.delete('mark');
        url.searchParams.delete('zoom');
        await page.goto(url.href);
        await page.locator('html[data-mock-ready]').waitFor({ timeout: 10_000 });
        const file = `${shot.idea}-${shot.variant}-${shot.theme}${shot.open === '1' ? '-open' : ''}.png`;
        await page.screenshot({ path: path.join(outDir, file) });
        await page.close();
        if (errors.length) throw new Error(`${file}: ${errors.join('; ')}`);
        console.log(file);
      }
    };
    await Promise.all(Array.from({ length: 4 }, worker));
  } finally {
    await browser.close();
  }
}

const shotIndex = process.argv.indexOf('--shot');
server.listen(shotIndex === -1 ? Number(process.env.PORT) || 4173 : 0, '127.0.0.1', async () => {
  const origin = `http://127.0.0.1:${server.address().port}`;
  if (shotIndex === -1) {
    console.log(`Mocks: ${origin}`);
    return;
  }
  try {
    await screenshots(origin, path.resolve(process.argv[shotIndex + 1] ?? 'mock-shots'));
  } catch (err) {
    console.error(err);
    process.exitCode = 1;
  } finally {
    server.close();
    server.closeAllConnections();
  }
});

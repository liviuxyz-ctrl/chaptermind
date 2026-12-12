// Exercise the Chrome source boundary with its own clean installation and build directory.
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createRequire } from 'node:module';

const json = file => JSON.parse(readFileSync(file, 'utf8'));
const excluded = new Set(json('tsconfig.chrome.json').exclude);
const stage = mkdtempSync(join(tmpdir(), 'chaptermind-chrome-'));
const npm = (...args) => execFileSync(process.execPath, [process.env.npm_execpath, ...args], {
  cwd: stage, stdio: 'inherit', env: { ...process.env, npm_config_offline: 'true', NODE_PATH: '' },
});
try {
  for (const file of [
    'manifest.json', 'tsconfig.json', 'tsconfig.chrome.json', 'vitest.config.ts',
    'src', 'tests', 'scripts/build.mjs', 'scripts/discovery', 'docs/specs/discovery/radar.json',
  ]) {
    cpSync(file, join(stage, file), {
      recursive: true,
      filter: path => !excluded.has(path.replaceAll('\\', '/')),
    });
  }

  // Project the existing lock without resolving or updating any versions.
  const pkg = json('package.json');
  const lock = json('package-lock.json');
  const types = '@cloudflare/workers-types';
  delete pkg.devDependencies[types];
  delete lock.packages[''].devDependencies[types];
  delete lock.packages['node_modules/' + types];
  writeFileSync(join(stage, 'package.json'), JSON.stringify(pkg));
  writeFileSync(join(stage, 'package-lock.json'), JSON.stringify(lock));
  npm('ci', '--offline', '--ignore-scripts', '--no-audit', '--no-fund');
  assert(!existsSync(join(stage, 'cloudflare-rag')));
  for (const file of excluded) assert(!existsSync(join(stage, file)), file);
  const local = createRequire(join(stage, 'package.json'));
  assert.throws(() => local.resolve(types + '/package.json'), { code: 'MODULE_NOT_FOUND' });
  npm('run', 'build:chrome');
  npm('test');
} finally {
  rmSync(stage, { recursive: true, force: true });
}

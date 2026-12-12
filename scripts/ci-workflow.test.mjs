import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';

const read = path => readFileSync(new URL('../' + path, import.meta.url), 'utf8');
const ci = read('.github/workflows/ci.yml');
const scripts = JSON.parse(read('package.json')).scripts;
// Inspect the fixed job headings and commands without depending on an installed YAML parser.
const jobs = Object.fromEntries([...ci.matchAll(/^  (\w+):\n((?:    .*\n|\n)*)/gm)]
  .map(([, id, body]) => [id, body]));
const gates = ['build', 'chrome', 'integrated', 'discovery'];

it('runs four independent prerequisites and fails the required check on any non-success', () => {
  expect(jobs.check).toContain('name: Typecheck, unit tests, build');
  expect(jobs.check).toContain('if: always()');
  expect(jobs.check).toContain('needs: [' + gates.join(', ') + ']');
  for (const id of gates) {
    expect(jobs[id]).not.toMatch(/^    (needs|if):/m);
    expect(jobs[id]).toContain('run: npm ci\n');
    expect(jobs.check).toContain(id.toUpperCase() + ': ${{ needs.' + id + '.result }}');
    expect(jobs.check).toContain('test "$' + id.toUpperCase() + '" = success\n');
  }
  expect(ci).not.toContain('continue-on-error');
  expect(jobs.chrome).toContain('run: npm run check:chrome\n');
  expect(jobs.integrated).toContain('run: npm run typecheck:worker\n');
  expect(jobs.integrated).toContain('run: npm test\n');
});

it('hands the single verified extension build to Chromium without waiting on unrelated tests', () => {
  const { build, e2e } = jobs;
  expect(ci.match(/run: (?:node scripts\/build\.mjs|npm run build)\n/g)).toEqual(['run: node scripts/build.mjs\n']);
  expect(build).toMatch(/run: npm run typecheck\n[^]*run: node scripts\/build\.mjs\n[^]*id: fingerprint[^]*upload-artifact@/);
  expect(build).toContain('digest: ${{ steps.fingerprint.outputs.digest }}');
  expect(build).toContain('if-no-files-found: error');
  expect(e2e).toContain('name: E2E (extension in Chromium, no network)');
  expect(e2e).toContain('needs: build\n');
  expect(e2e).toMatch(/download-artifact@[^]*needs\.build\.outputs\.digest[^]*test "\$\{digest%% \*\}" = "\$EXPECTED"[^]*node scripts\/e2e-offline\.mjs/);
  expect(e2e).toMatch(/if: always\(\)[^]*name: e2e-screenshots/);
  for (const job of [build, e2e]) {
    expect(job).toContain('name: dist\n          path: dist\n');
    expect(job).toContain('find dist -type f -print0 | LC_ALL=C sort -z | xargs -0 sha256sum | sha256sum');
  }
});

it('keeps both halves of the local offline suite and the nested recovery rehearsal', () => {
  const commands = [jobs.e2e, jobs.discovery].map(job => {
    expect(job).toContain('npx playwright-core install --with-deps chromium');
    return job.match(/run: xvfb-run -a (.+)/)[1];
  });
  expect(commands.join(' && ')).toBe(scripts['test:e2e:offline']);
  expect(scripts['test:discovery']).toContain('node scripts/discovery/spec-check.mjs &&');
  expect(scripts['test:discovery']).toContain('npm run test:rehearsal');
});

it('keeps PR permissions read-only, pins actions and verifies GitGuardian on the PR head', () => {
  expect(ci).toContain('on:\n  pull_request:\n  workflow_dispatch:\n\npermissions:\n  contents: read');
  expect(ci).not.toMatch(/pull_request_target|:\s*write\b/);
  for (const [, ref] of ci.matchAll(/uses: (\S+)/g)) expect(ref).toMatch(/^actions\/[\w-]+@[0-9a-f]{40}$/);
  expect(jobs.gitguardian).toContain('name: Verify GitGuardian PR result');
  expect(jobs.gitguardian).toContain("if: github.event_name == 'pull_request'");
  expect(jobs.gitguardian).toContain('HEAD_SHA: ${{ github.event.pull_request.head.sha }}');
  expect(jobs.gitguardian).toContain('checks: read');
  expect(jobs.gitguardian).toContain('check.get("conclusion") != "success"');
});

// Local file links and inventory only. No network, Git metadata or installed packages.
import { readFileSync, readdirSync, realpathSync, statSync } from 'node:fs';
import { basename, join, relative, resolve, sep } from 'node:path';

const root = realpathSync(resolve(import.meta.dirname, '../..'));
const dir = join(root, 'docs/specs/discovery');
const read = file => readFileSync(join(dir, file), 'utf8');
const index = read('README.md');
const docs = readdirSync(dir).filter(name => name.endsWith('.md')).sort();
const specs = docs.filter(name => /^CM-\d+\.md$/.test(name));
const pilots = docs.filter(name => name.endsWith('-PILOT.md'));
const indexed = new Set();
const problems = [];
let checked = 0;

for (const name of docs) {
  const body = read(name);
  if (specs.includes(name) && !body.startsWith('# ' + basename(name, '.md') + ' · ')) {
    problems.push(name + ' has a mismatched heading');
  }
  // These documents use inline links with simple filenames. Ignore fenced examples.
  const prose = body.replace(/^```[^\n]*\n[\s\S]*?^```/gm, '');
  for (const [, label, href] of prose.matchAll(/\[([^\]\n]+)\]\(([^)\n]+)\)/g)) {
    const file = href.split(/[?#]/)[0];
    if (!file || /^https?:\/\//i.test(file)) continue;
    try {
      const target = realpathSync(resolve(dir, decodeURIComponent(file)));
      if (!target.startsWith(root + sep) || !statSync(target).isFile()) throw Error();
      const ticket = label.match(/^CM-\d+\b/)?.[0];
      if (ticket && basename(target) !== ticket + '.md') {
        problems.push(name + ' links ' + ticket + ' to ' + href);
      }
      if (name === 'README.md') indexed.add(relative(dir, target));
      checked++;
    } catch {
      problems.push(name + ' has an invalid local file link to ' + href);
    }
  }
}

for (const file of [...specs, ...pilots]) {
  if (!indexed.has(file)) problems.push('Missing index entry for ' + file);
}
const { scripts } = JSON.parse(readFileSync(join(root, 'package.json'), 'utf8'));
for (const [, command] of index.matchAll(/\bnpm run ([\w:-]+)/g)) {
  if (!Object.hasOwn(scripts, command)) problems.push('Unknown npm script ' + command);
}
console.log(specs.length + ' specs, ' + pilots.length + ' pilots, ' + checked + ' resolved local file links');
if (problems.length) {
  console.error(problems.join('\n'));
  process.exitCode = 1;
}

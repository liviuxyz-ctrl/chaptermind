/** Export one bounded, fictional feed for the extension. Never connect to a real library. */
import { readFileSync, writeFileSync } from 'node:fs';
import { createFixture } from './fixture.mjs';

const file = new URL('../../src/shared/discovery/morning.json', import.meta.url);
const fixture = createFixture();
try {
  const page = fixture.page({ feedId: 'lab', bootstrap: true, limit: 50 });
  const expected = new Set(['cmPilot0001', 'cmPilot0002']);
  if (page.items.length !== 4 || new Set(page.items.map(row => row.itemId)).size !== 2 ||
      page.items.some(row => !expected.has(row.itemId) || new URL(row.canonicalUrl).origin !== 'https://example.org')) {
    throw new Error('Expected only the two fictional videos');
  }
  const bytes = JSON.stringify(page, null, 2) + '\n';
  if (process.argv.includes('--write')) writeFileSync(file, bytes);
  else if (readFileSync(file, 'utf8') !== bytes) throw new Error('The saved sample differs from SQLite');
  console.log('Verified four transitions for two fictional videos');
} finally {
  fixture.close();
}

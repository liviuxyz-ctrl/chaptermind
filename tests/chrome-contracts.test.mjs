import { createHash } from 'node:crypto';
import { expect, it } from 'vitest';
import lock from './contracts.lock.json';
import { createFixture } from '../scripts/discovery/fixture.mjs';
import { revisionOf } from '../src/shared/discovery/protocol';
import { j17 } from '../src/shared/discovery/compute';
import * as wire from '../src/shared/discovery/compute-wire';
import { searchSpaceRag } from '../src/shared/rag-client';

// Reproduce the pinned JSON files byte for byte, including the final newline.
function matches(name, value) {
  const bytes = JSON.stringify(value, null, 2) + '\n';
  expect(createHash('sha256').update(bytes).digest('hex')).toBe(lock.sha256[name]);
}

it('reconstructs the feed-page.v1 fixture and checks each browser revision', async () => {
  const fixture = createFixture();
  try {
    const page = fixture.page({ feedId: 'lab', bootstrap: true, limit: 50 });
    matches('feed-page', page);
    for (const event of page.items) expect(await revisionOf(event)).toBe(event.revision);
  } finally {
    fixture.close();
  }
});

it('matches both J17 wire formats including usage', () => {
  const selection = j17();
  const packet = {
    task: 'compareClaims.v1', model: 'fixture-comparison.v1', phase: 'compare',
    question: JSON.stringify({
      prompt: 'p3', schema: wire.schema, generation: wire.generation, question: selection.question,
    }),
    excerpts: selection.evidence.map(({ id, revision, locator, text }) => ({ id, revision, locator, text })),
  };
  matches('compute', ['messages.v2', 'rows.v1'].map(format => {
    const request = wire.encode(format, packet);
    const reply = wire.fixtureReply(request, wire.units(packet));
    expect(wire.decode(format, reply, packet).reply.model).toBe(packet.model);
    return { format, request, reply };
  }));
});

it('sends the pinned Space selection and reads the fixture response without a Worker', async () => {
  const calls = [];
  const hits = await searchSpaceRag('https://worker.invalid', 'fixture', 'memory', {}, ['cmPilot0001'],
    async () => {}, async (url, init) => {
      expect(url).toBe('https://worker.invalid/search/space-v1');
      calls.push(init.method);
      if (init.method === 'GET') return Response.json({ contract: 'space-v1' });
      matches('search', { request: JSON.parse(init.body), reply: lock.spaceReply });
      return Response.json(lock.spaceReply);
    });
  expect(calls).toEqual(['GET', 'POST']);
  expect(hits).toEqual(lock.spaceReply.hits);
});

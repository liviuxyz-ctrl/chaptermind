import { openCollector } from './collector.mjs';

const clip = {
  publisherId: 'lab', kind: 'video', itemId: 'cmPilot0001',
  title: 'Short clip transcription fits on a 12 GB GPU',
  description: 'A short clip finished. Full lecture memory requirements remain unknown.',
  canonicalUrl: 'https://example.org/short-clip', publishedAt: '2026-12-11T05:30:00.000Z',
};
const correction = {
  ...clip, title: 'Correction: short clip transcription memory use is uncertain',
  description: 'The 12 GB GPU measurement excluded setup. Peak memory is uncertain.',
};
const lecture = {
  publisherId: 'lab', kind: 'video', itemId: 'cmPilot0002',
  title: 'Full lecture transcription exceeds 12 GB of GPU memory',
  description: 'A full lecture ran out of memory on the same GPU.',
  canonicalUrl: 'https://example.org/full-lecture', publishedAt: '2026-12-12T05:30:00.000Z',
};

// The scheduled local mode and checked-in export share the same approved publisher snapshots.
export function fixturePolls() {
  return [[clip], [clip], [correction], [clip], [clip, lecture]].map(items => JSON.stringify(items));
}

export function createFixture(path = ':memory:') {
  let clock = Date.parse('2026-12-11T06:00:00.000Z');
  const collector = openCollector(path, { now: () => clock });
  const session = { installationId: 'demo', grantId: 'demo-read' };
  try {
    const polls = fixturePolls();
    const { checkpointVersion, generation } = collector.state();
    if (generation !== 7 || checkpointVersion > polls.length) throw new Error('incompatible_fixture');
    if (!checkpointVersion) collector.grant(session, Date.parse('2027-01-01T00:00:00.000Z'));
    for (let i = checkpointVersion; i < polls.length; i++) {
      clock = Date.parse('2026-12-11T06:00:00.000Z') + i * 6 * 3600000;
      collector.poll({ status: 200, body: polls[i] });
    }
    clock = Date.parse('2026-12-12T07:15:00.000Z');
    return {
      /** @param {import('../../src/shared/discovery/protocol.ts').PageRequest} request */
      page: request => collector.page(session, request),
      close: collector.close,
    };
  } catch (error) {
    collector.close();
    throw error;
  }
}

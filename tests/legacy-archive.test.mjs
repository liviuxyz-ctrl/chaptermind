import { describe, expect, it } from 'vitest';
import { backupFile } from './backup-archive-fixture.mjs';
import { parseBackupIndex, parseBackupVideo, fullBackupHash } from '../src/shared/legacy-import';
import { computeEntryContentHash } from '../src/shared/chunker';
import { maxBackupBytes, openBackupZip } from '../src/shared/legacy-archive';
import { zipBackup } from '../src/sidepanel/backup-import';

const videoId = 'Migrate_001';
const row = { videoId, title: 'Topic boundaries' };
const index = { version: 2, videos: [row] };
const entry = {
  ...row, url: 'https://youtu.be/' + videoId, channelName: 'Offline', channelUrl: '', durationSec: 240,
  savedAt: 123, updatedAt: 124, aiProviderUsed: 'openai', tldr: 'Summary', tags: ['rl'], tagsOrigin: 'analysis',
  keyTakeaways: [{ text: 'Keep', timestampSec: 7, origin: 'analysis' }],
  aiSponsors: [], entities: [], chapters: [{ id: 'a', title: 'A', startTime: 0, endTime: 30, source: 'ai' }],
  cleanedTranscript: [{ startSec: 0, durationSec: 3, text: 'Example' }, { startSec: 3, text: 'A basic introduction.' }],
  knowledgeCards: [{ id: 'c', origin: 'analysis', kind: 't1', title: 'Card', body: 'Body', code: 'code', ts: '0:13' }],
  frameArtifacts: [{ id: 'f', timeSec: 7, kind: 'note', text: 'Read this', summary: 'Note', createdAt: 2 }],
  watchedSec: 87, watchedPercent: 36.25, myTake: 'Personal notes', sponsorBlockCount: 0, sponsorTimeStrippedSec: 0,
};
const archive = (pairs, options) => new Blob([backupFile(pairs, options)]);
const pack = (prefix, options) => archive([
  [prefix + 'index.json', index], [prefix + 'videos/' + videoId + '.json', entry],
  [prefix + 'videos/Migrate_002.json', entry], [prefix + 'notes/summary.md', 'Markdown'],
  [prefix + 'frames/photo.png', 'Do not read'], [prefix + 'settings.json', 'Unrelated settings'],
], options);

describe('Library ZIP reader', () => {
  it.each(['', 'knowledge-base/', 'chaptermind-kb-main/knowledge-base/', 'export/'])(
    'reads only the selected Library at %s with a git comment', async prefix => {
      const source = await zipBackup(pack(prefix));
      expect(source.orphaned).toBe(1);
      expect(source.index.active).toEqual([row]);
      expect(await source.read(videoId)).toEqual(entry);
      await expect(source.read('../settings')).rejects.toThrow('missing');
    });
  it('accepts stored entries and excludes indexed Trash from the orphan count', async () => {
    const source = await zipBackup(archive([['index.json', { ...index, trashedVideos: [
      { videoId: 'Migrate_002', trashedAt: 33 },
    ] }], ['videos/Migrate_002.json', entry]], { stored: true }));
    expect(source.orphaned).toBe(0);
    expect(source.index.trash.size).toBe(1);
  });
  it.each(['../escape.json', 'x/../y', '/index.json', 'videos\\bad', 'C:/docs/a', 'INDEX.JSON', 'index.json'])(
    'refuses duplicate or unsafe paths %s', async path => {
      await expect(openBackupZip(archive([['index.json', index], [path, index]]))).rejects.toThrow('archive');
    });
  it('isolates malformed JSON in a checksum-valid file while treating invalid indexes as fatal', async () => {
    const source = await zipBackup(archive([['index.json', index], ['videos/' + videoId + '.json', '{bad']]));
    await expect(source.read(videoId)).rejects.toThrow('content');
    await expect(zipBackup(archive([['index.json', '{bad']]))).rejects.toThrow('content');
  });
  it('rejects ambiguous or missing Library roots', async () => {
    await expect(openBackupZip(archive([['a/index.json', index], ['b/index.json', index]]))).rejects.toThrow('index');
    await expect(openBackupZip(archive([['foo/bar/file.json', index]]))).rejects.toThrow('index');
  });
  it.each([{ mode: 0xa1ff }, { flags: 1 }, { crc: 32 }, { size: 2 }, { size: 1800001 }])(
    'refuses bad encoding, integrity or type metadata %j', async opt => {
      await expect(zipBackup(pack('', opt))).rejects.toThrow();
    });
  it('rejects inconsistent headers and short or oversize archives before reading content', async () => {
    const bytes = backupFile([['index.json', index]]);
    bytes[30] ^= 1;
    await expect(openBackupZip(new Blob([bytes]))).rejects.toThrow('archive');
    await expect(openBackupZip(new Blob([new Uint8Array(4)]))).rejects.toThrow('archive');
    await expect(openBackupZip({ size: maxBackupBytes + 1 })).rejects.toThrow('size');
  });
});

describe('historical account data', () => {
  it('accepts V1 and V2, preserves valid topics and never imports auto-skip permission', () => {
    expect(parseBackupIndex({ ...index, version: 1, topicsCare: ['AI'], topicsIgnore: ['News'] }).topics)
      .toEqual({ topicsCare: ['AI'], topicsIgnore: ['News'], topicsAllow: [], hideIgnoredChapters: false });
    expect(parseBackupIndex(index).topics).toBeUndefined();
  });
  it.each([
    ['https://youtu.be/' + videoId + '?si=test', 'watch?v='],
    ['https://m.youtube.com/shorts/' + videoId + '?feature=share', 'shorts/'],
    ['https://youtube.com/watch?v=' + videoId + '&t=35', 'watch?v='],
  ])('expands %s after checking the original digest to match server readback', async (url, route) => {
    const original = { ...entry, url };
    const saved = await parseBackupVideo(original, { ...row, backupHash: await fullBackupHash(original) });
    expect(saved.url).toBe('https://www.youtube.com/' + route + videoId);
    expect(original.url).toBe(url);
  });
  it('maps historical markers only after checking both original hashes, retaining every cue and note', async () => {
    const both = { ...row, contentHash: await computeEntryContentHash(entry), backupHash: await fullBackupHash(entry) };
    const original = structuredClone(entry);
    const saved = await parseBackupVideo(entry, both);
    expect(entry).toEqual(original);
    expect(saved).not.toHaveProperty('tagsOrigin');
    expect(saved.keyTakeaways[0]).toEqual({ text: 'Keep', timestampSec: 7, source: 'analysis' });
    expect(saved.knowledgeCards[0]).toEqual({ ...entry.knowledgeCards[0], origin: undefined, source: 'analysis' });
    for (const k of ['chapters', 'cleanedTranscript', 'frameArtifacts', 'myTake', 'watchedSec', 'tags']) {
      expect(saved[k]).toEqual(entry[k]);
    }
    const changed = structuredClone(entry);
    changed.cleanedTranscript[1].text = 'Changed outside the retrieval sample';
    expect(await computeEntryContentHash(changed)).toBe(both.contentHash);
    await expect(parseBackupVideo(changed, both)).rejects.toThrow('hash');
    await expect(parseBackupVideo(entry, { ...row, contentHash: '0'.repeat(64) })).rejects.toThrow('hash');
    expect(await fullBackupHash({ z: [1, { y: 1, x: 2 }], a: 2 }))
      .toBe(await fullBackupHash({ a: 2, z: [1, { x: 2, y: 1 }] }));
  });
  it.each([
    { version: 3 }, { videos: [row, row] }, { trashedVideos: [{ videoId, trashedAt: 1 }] },
    { videos: [{ videoId: 'bad' }] }, { videos: [{ ...row, backupHash: 'bad' }] },
    { settings: {} }, { videos: [{ ...row, token: 'no' }] }, { topicsCare: ['duplicate', 'Duplicate'] },
    { topicsAllow: ['Bearer ' + 'x'.repeat(16)] },
  ])('rejects invalid or ambiguous indexes %#', part => {
    expect(() => parseBackupIndex({ ...index, ...part })).toThrow();
  });
  it.each([
    { videoId: 'Migrate_002' }, { title: 'Mismatch' }, { url: 'https://fake-youtube.com/?v=' + videoId },
    { url: 'https://youtube.com/watch?v=Migrate_002' }, { channelUrl: 'javascript:alert(0)' },
    { apiKey: 'secret' }, { myTake: 'Bearer ' + 'x'.repeat(16) }, { myTake: 'Basic ' + btoa('a:b') },
    { cleanedTranscript: [{ text: 'Data', startSec: 1, extra: true }] }, { tagsOrigin: 'user' },
    { knowledgeCards: [{ origin: 'analysis', source: 'bookmark' }] },
    { keyTakeaways: [{ ...entry.keyTakeaways[0], origin: 'other' }] },
    { tags: [{ token: 'hidden' }] }, { trashedAt: 1 }, { durationSec: -1 }, { updatedAt: 'late' },
  ])('refuses foreign, unsafe or incompatible entry %#', async part => {
    await expect(parseBackupVideo({ ...entry, ...part }, row)).rejects.toThrow();
  });
});

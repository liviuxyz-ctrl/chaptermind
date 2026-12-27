import { describe, expect, it } from 'vitest';
import { backupProblem, describeBackup, parseReceipt } from '../src/sidepanel/repository-controls';

const sample = { head: 'abcdef1', videos: 1, bookmarks: 1, trashed: 0, missingVideos: 0, missingBookmarks: 0 };
const check = { ...sample, status: 'current', review: '0'.repeat(64) };

describe('Private account Library backup', () => {
  it('distinguishes review, confirmed write, and a duplicate snapshot', () => {
    expect(describeBackup(parseReceipt(check, 'review'))).toBe('Up to date · 1 video · 1 bookmark');
    expect(describeBackup(parseReceipt({ ...check, status: 'changes', trashed: 3 }, 'review')))
      .toBe('Ready to back up · 1 video · 1 bookmark · 3 in Trash');
    expect(describeBackup(parseReceipt({ ...sample, status: 'saved' }, 'push'))).toBe('Backed up · 1 video · 1 bookmark');
    expect(describeBackup(parseReceipt({ ...check, videos: 0, bookmarks: 0 }, 'review'))).toMatch(/No account saves/);
    expect(() => parseReceipt({ ...check, status: 'saved' }, 'review')).toThrow();
    expect(() => parseReceipt({ ...check, status: 'changes' }, 'push')).toThrow();
  });

  it('only offers create-only restore for verified missing items', () => {
    const missing = { ...check, status: 'missing', missingVideos: 2, missingBookmarks: 1 };
    expect(describeBackup(parseReceipt(missing, 'review'))).toContain('2 videos and 1 bookmark');
    expect(describeBackup(parseReceipt({ ...missing, status: 'restored' }, 'restore'))).toMatch(/^Restored/);
    expect(() => parseReceipt({ ...check, status: 'missing' }, 'review')).toThrow();
    expect(() => parseReceipt({ ...missing, status: 'changes' }, 'review')).toThrow();
  });

  it('does not trust loose counts, unpinned reports or service text', () => {
    for (const patch of [{ videos: '1' }, { videos: -1 }, { missingVideos: null }, { review: 'not pinned' },
      { head: 'main' }, { status: 'other' }, { bookmarks: 1.5 }, { trashed: Number.NaN }, { bookmarks: 20000 }]) {
      expect(() => parseReceipt({ ...check, ...patch }, 'review')).toThrow();
    }
    const label = describeBackup(parseReceipt({ ...check, message: 'untrusted' }, 'review'));
    expect(label).not.toContain('untrusted');
    expect(label).not.toContain(check.review);
  });

  it('gives actionable advice without displaying repository paths or errors', () => {
    expect(backupProblem(401)).toMatch(/Sign in/);
    expect(backupProblem(403)).toMatch(/Private access/);
    expect(backupProblem(409)).toMatch(/changed/);
    expect(backupProblem(422)).toMatch(/credentials/);
    expect(backupProblem(429)).toMatch(/Wait/);
    expect(backupProblem(500)).toMatch(/confirm/);
  });
});

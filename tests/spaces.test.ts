import { describe, expect, it } from 'vitest';
import {
  DEFAULT_SPACES,
  assignedSpaceId,
  SPACES_STORAGE_KEY,
  createSpace,
  deleteSpace,
  getActiveSpaceId,
  loadSpaces,
  normalizeStance,
  resolveEntrySpaceId,
  sanitizeKnowledgeCard,
  setActiveSpaceId,
  updateSpace,
  type StorageLike,
} from '../src/shared/spaces';

function makeMemoryStorage(): StorageLike {
  const data: Record<string, unknown> = {};
  return {
    async get(keys) {
      const list = Array.isArray(keys) ? keys : [keys];
      const out: Record<string, unknown> = {};
      for (const k of list) out[k] = data[k];
      return out;
    },
    async set(items) {
      Object.assign(data, items);
    },
  };
}

describe('spaces CRUD & defaults', () => {
  it('loads default adaptive spaces when storage is empty', async () => {
    const storage = makeMemoryStorage();
    const spaces = await loadSpaces(storage);
    expect(spaces.map((s) => [s.id, s.mode])).toEqual([
      ['dev', 'full'],
      ['finance', 'simple'],
      ['mindset', 'simple'],
    ]);
    expect(await getActiveSpaceId(storage)).toBe('dev');
  });

  it('creates, updates, switches, and deletes spaces cleanly without removing the last space', async () => {
    const storage = makeMemoryStorage();
    const created = await createSpace(
      {
        name: 'Fishing',
        mode: 'simple',
        color: '#38bdf8',
        allowTopics: ['Bass', 'Knots'],
      },
      storage
    );
    expect(created.space.id).toBe('fishing');
    expect(created.space.mode).toBe('simple');
    expect(created.spaces.length).toBe(DEFAULT_SPACES.length + 1);

    // Duplicate name gets a unique slug
    const dup = await createSpace({ name: 'Fishing', mode: 'full' }, storage);
    expect(dup.space.id).toBe('fishing-2');
    expect(dup.space.mode).toBe('full');

    const upd = await updateSpace('fishing', { name: 'Bass Fishing', allowTopics: ['Jerkbait', 'FG Knot'] }, storage);
    expect(upd.space?.name).toBe('Bass Fishing');
    expect(upd.space?.allowTopics).toEqual(['Jerkbait', 'FG Knot']);

    expect(await setActiveSpaceId('fishing', storage)).toBe('fishing');
    expect(await getActiveSpaceId(storage)).toBe('fishing');

    // Deleting active space falls back activeSpaceId to first remaining space
    const del = await deleteSpace('fishing', storage);
    expect(del.deleted).toBe(true);
    expect(del.activeSpaceId).toBe('dev');
    expect(del.spaces.some((s) => s.id === 'fishing')).toBe(false);
  });

  it('rejects a stale navigation target without changing the saved selection or Space list', async () => {
    const storage = makeMemoryStorage();
    await createSpace({ name: 'Research' }, storage);
    await setActiveSpaceId('finance', storage);
    await deleteSpace('research', storage);
    const before = await storage.get(SPACES_STORAGE_KEY);
    await expect(setActiveSpaceId('research', storage)).rejects.toThrow('no longer available');
    expect(await getActiveSpaceId(storage)).toBe('finance');
    expect(await storage.get(SPACES_STORAGE_KEY)).toEqual(before);
    await storage.set({ [SPACES_STORAGE_KEY]: [] });
    await expect(setActiveSpaceId('dev', storage)).rejects.toThrow('no longer available');
  });

  it('resolves legacy entries without spaceId by category heuristic or defaults to dev', () => {
    expect(resolveEntrySpaceId({ category: 'Finance & Markets' }, DEFAULT_SPACES)).toBe('finance');
    expect(resolveEntrySpaceId({ category: 'Mindset / Communication' }, DEFAULT_SPACES)).toBe('mindset');
    expect(resolveEntrySpaceId({ category: 'AI & Coding' }, DEFAULT_SPACES)).toBe('dev');
    expect(resolveEntrySpaceId({}, DEFAULT_SPACES)).toBe('dev');
    expect(resolveEntrySpaceId({ spaceId: 'finance', category: 'AI & Coding' }, DEFAULT_SPACES)).toBe('finance');
  });

  it('validates stances and knowledge cards', () => {
    expect(normalizeStance('adopt')).toBe('adopt');
    expect(normalizeStance('disagree')).toBe('disagree');
    expect(normalizeStance('exclude')).toBe('exclude');
    expect(normalizeStance('bogus')).toBeUndefined();

    expect(sanitizeKnowledgeCard({ id: 'c1', kind: 't1', title: 'Rule', body: 'Always test' })).toEqual({
      id: 'c1',
      kind: 't1',
      title: 'Rule',
      body: 'Always test',
    });
    expect(sanitizeKnowledgeCard({ id: '', title: 'Missing id' })).toBeNull();
  });
});

it('reserves the global Ask ID even when creating multiple Spaces named All', async () => {
  const storage = makeMemoryStorage();
  expect((await createSpace({ name: 'All' }, storage)).space.id).toBe('all-2');
  expect((await createSpace({ name: 'ALL!' }, storage)).space.id).toBe('all-3');
});

it.each([17, null, {}, ['dev'], 'all', ' dev ', ''])('keeps damaged binding %j visible but outside scoped eligibility', raw => {
  const entry = { spaceId: raw as string, category: 'Stocks' };
  const spaces = [...DEFAULT_SPACES, { ...DEFAULT_SPACES[0]!, id: 'all' }];
  expect(resolveEntrySpaceId(entry, spaces)).toBe(raw === 'all' ? 'all' : raw === ' dev ' ? 'dev' : 'finance');
  expect(assignedSpaceId(entry, spaces)).toBeNull();
});

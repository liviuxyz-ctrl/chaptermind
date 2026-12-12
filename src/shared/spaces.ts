/**
 * Compartmentalized Spaces (Full vs Simple adaptive complexity) and User Stance / Opinion
 * weighting for RAG & Rulebook filtering.
 *
 * Pure helpers + injectable storage so every behavior is unit-testable without chrome.*.
 */

import type { KnowledgeEntry } from './types';
import type { RagSearchHit } from './rag-client';

export type SpaceMode = 'full' | 'simple';
export type KnowledgeCardKind = 't1' | 't2' | 't3' | 't4';
export type VideoStance = 'adopt' | 'caveat' | 'disagree' | 'exclude';

export interface KnowledgeCard {
  /** Absent on legacy cards. Only analysis cards are replaced on reanalysis. */
  origin?: 'viewer' | 'analysis' | 'extraction';
  id: string;
  kind: KnowledgeCardKind;
  title: string;
  body: string;
  code?: string;
  ts?: string;
  createdAt?: number;
}

export interface Space {
  id: string;
  name: string;
  mode: SpaceMode;
  color: string;
  cardsTabName: string;
  exportName: string;
  kindLabels: Partial<Record<KnowledgeCardKind, string>>;
  allowTopics: string[];
  blockTopics: string[];
  customIgnores: string[];
  createdAt?: number;
}

export interface StorageLike {
  get(keys: string | string[]): Promise<Record<string, unknown>>;
  set(items: Record<string, unknown>): Promise<void>;
}

export const DEFAULT_SPACE_ID = 'dev';
export const SPACES_STORAGE_KEY = 'chaptermind_spaces_v1';
export const ACTIVE_SPACE_STORAGE_KEY = 'chaptermind_active_space_v1';

export const DEFAULT_SPACES: readonly Space[] = [
  {
    id: 'dev',
    name: 'Dev, Agents & Infra',
    mode: 'full',
    color: '#10b981',
    cardsTabName: 'Rules & Concepts',
    exportName: 'AGENTS.md / SKILL.md',
    kindLabels: {
      t1: 'DO Rule',
      t2: "DON'T / Gotcha",
      t3: 'Architecture',
      t4: 'Trade-off',
    },
    allowTopics: ['Software Factories', 'Claude Code', 'Coding Agents', 'Cloudflare', 'Odoo', 'Local LLMs', 'Architecture'],
    blockTopics: ['Minecraft', 'GTNH', 'GTA 6', 'Anno 2205', 'Frostpunk', 'Gaming', 'Drama'],
    customIgnores: ['install boilerplate', 'version changelog intro', 'course promo'],
  },
  {
    id: 'finance',
    name: 'Finance & Business',
    mode: 'simple',
    color: '#f59e0b',
    cardsTabName: 'Theses & Numbers',
    exportName: 'Research Notes (.md)',
    kindLabels: {
      t1: 'Thesis',
      t2: 'Risk',
      t3: 'Key Number',
    },
    allowTopics: ['SpaceX', 'Tesla', 'Earnings', 'Macro', 'Founder Economics', 'Supply Chain'],
    blockTopics: ['Minecraft', 'GTA 6', 'Gaming', '100x Crypto', 'Doomsday Clickbait'],
    customIgnores: ['not financial advice speech', 'newsletter sponsor'],
  },
  {
    id: 'mindset',
    name: 'Mindset & Speaking',
    mode: 'simple',
    color: '#a78bfa',
    cardsTabName: 'Principles & Quotes',
    exportName: 'Personal Notes (.md)',
    kindLabels: {
      t1: 'Principle',
      t2: 'Trap to Avoid',
      t3: 'Mental Model',
    },
    allowTopics: ['How to Speak', 'Rhetoric', 'Flow State', 'Focus', 'Burnout', 'Decision Making'],
    blockTopics: ['Minecraft', 'GTA 6', 'Gaming', 'Shorts', 'Comedy Clips'],
    customIgnores: ['book promo intro', 'podcast sponsor'],
  },
];

export const STANCE_META: Record<
  VideoStance,
  { label: string; tone: 'ok' | 'info' | 'danger' | 'warn'; ragHint: string; weight: number }
> = {
  adopt: {
    label: 'Adopt',
    tone: 'ok',
    ragHint: 'High RAG weight · feeds Rules',
    weight: 1.35,
  },
  caveat: {
    label: 'Caveat',
    tone: 'info',
    ragHint: 'Normal RAG weight · includes your caveat',
    weight: 1.0,
  },
  disagree: {
    label: 'Disagree',
    tone: 'danger',
    ragHint: 'Counter-example only · NEVER becomes a DO rule',
    weight: 0.85,
  },
  exclude: {
    label: 'Low Signal',
    tone: 'warn',
    ragHint: 'Muted from RAG (0x weight) · anti-rewatch note',
    weight: 0,
  },
};

export function cloneDefaultSpaces(): Space[] {
  return DEFAULT_SPACES.map((s) => ({
    ...s,
    kindLabels: { ...s.kindLabels },
    allowTopics: [...s.allowTopics],
    blockTopics: [...s.blockTopics],
    customIgnores: [...s.customIgnores],
  }));
}

export function normalizeStance(raw: unknown): VideoStance | undefined {
  if (raw === 'adopt' || raw === 'caveat' || raw === 'disagree' || raw === 'exclude') {
    return raw;
  }
  return undefined;
}

export function normalizeSpaceMode(raw: unknown): SpaceMode {
  return raw === 'full' ? 'full' : 'simple';
}

export function sanitizeStringList(raw: unknown, max = 30): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item !== 'string') continue;
    const clean = item.trim().slice(0, 80);
    if (!clean) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(clean);
    if (out.length >= max) break;
  }
  return out;
}

export function sanitizeSpace(raw: unknown): Space | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' ? r.id.trim().slice(0, 48) : '';
  const name = typeof r.name === 'string' ? r.name.trim().slice(0, 64) : '';
  if (!id || !name) return null;
  const mode = normalizeSpaceMode(r.mode);
  const color = typeof r.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(r.color.trim())
    ? r.color.trim()
    : mode === 'full'
      ? '#10b981'
      : '#38bdf8';
  const rawKinds = (r.kindLabels && typeof r.kindLabels === 'object' ? r.kindLabels : {}) as Record<string, unknown>;
  const kindLabels: Partial<Record<KnowledgeCardKind, string>> = {};
  for (const k of ['t1', 't2', 't3', 't4'] as const) {
    if (typeof rawKinds[k] === 'string' && rawKinds[k].trim()) {
      kindLabels[k] = rawKinds[k].trim().slice(0, 28);
    }
  }
  if (Object.keys(kindLabels).length === 0) {
    if (mode === 'full') {
      kindLabels.t1 = 'DO Rule';
      kindLabels.t2 = "DON'T / Gotcha";
      kindLabels.t3 = 'Concept';
      kindLabels.t4 = 'Trade-off';
    } else {
      kindLabels.t1 = 'Key Note';
      kindLabels.t2 = 'Avoid';
      kindLabels.t3 = 'Reference';
    }
  }
  return {
    id,
    name,
    mode,
    color,
    cardsTabName:
      typeof r.cardsTabName === 'string' && r.cardsTabName.trim()
        ? r.cardsTabName.trim().slice(0, 40)
        : mode === 'full'
          ? 'Rules & Concepts'
          : 'Key Notes',
    exportName:
      typeof r.exportName === 'string' && r.exportName.trim()
        ? r.exportName.trim().slice(0, 40)
        : mode === 'full'
          ? 'AGENTS.md / SKILL.md'
          : `${name} Notes (.md)`,
    kindLabels,
    allowTopics: sanitizeStringList(r.allowTopics),
    blockTopics: sanitizeStringList(r.blockTopics),
    customIgnores: sanitizeStringList(r.customIgnores),
    createdAt: typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : undefined,
  };
}

export function sanitizeKnowledgeCard(raw: unknown): KnowledgeCard | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' && r.id.trim() ? r.id.trim().slice(0, 64) : '';
  const title = typeof r.title === 'string' ? r.title.trim().slice(0, 180) : '';
  const body = typeof r.body === 'string' ? r.body.trim().slice(0, 2000) : '';
  if (!id || (!title && !body)) return null;
  const kind: KnowledgeCardKind =
    r.kind === 't1' || r.kind === 't2' || r.kind === 't3' || r.kind === 't4' ? r.kind : 't1';
  const code = typeof r.code === 'string' && r.code.trim() ? r.code.trim().slice(0, 2000) : undefined;
  const ts = typeof r.ts === 'string' && r.ts.trim() ? r.ts.trim().slice(0, 16) : undefined;
  const createdAt = typeof r.createdAt === 'number' && Number.isFinite(r.createdAt) ? r.createdAt : undefined;
  return { id, kind, title: title || body.slice(0, 80), body, ...(code ? { code } : {}), ...(ts ? { ts } : {}), ...(createdAt ? { createdAt } : {}) };
}

// Keep damaged IndexedDB values out of runtime messages. A missing or
// non-string assignment can be repaired, but cannot match a valid binding.
export function spaceEditPrecondition(entry: Pick<KnowledgeEntry, 'spaceId'>): string | null {
  return typeof entry.spaceId === 'string' ? entry.spaceId : null;
}

/** Resolve an entry's space id cleanly; legacy entries without spaceId default to 'dev'. */
export function resolveEntrySpaceId(entry: Pick<KnowledgeEntry, 'spaceId' | 'category'>, spaces?: readonly Space[]): string {
  const explicit = spaceEditPrecondition(entry)?.trim();
  if (explicit) {
    if (!spaces || spaces.some((s) => s.id === explicit)) return explicit;
  }
  const cat = typeof entry.category === 'string' ? entry.category.toLowerCase() : '';
  if (spaces) {
    if (/(finance|market|stock|invest|business|macro|spacex|tesla)/i.test(cat) && spaces.some((s) => s.id === 'finance')) {
      return 'finance';
    }
    if (/(mindset|speak|comm|psych|personal|habit|flow|health|fitness)/i.test(cat) && spaces.some((s) => s.id === 'mindset')) {
      return 'mindset';
    }
  }
  return spaces?.[0]?.id ?? DEFAULT_SPACE_ID;
}

// Keep the Library fallback available for recovery, but never present it as
// an explicit assignment. Only legacy records may infer their membership.
export function assignedSpaceId(entry: Pick<KnowledgeEntry, 'spaceId' | 'category'>, spaces?: readonly Space[]): string | null {
  const id = entry.spaceId === undefined ? resolveEntrySpaceId(entry, spaces) : spaceEditPrecondition(entry);
  if (!id || id === 'all' || id !== id.trim()) return null;
  return !spaces || spaces.some(s => s.id === id) ? id : null;
}

export function stanceRagMultiplier(stance?: VideoStance): number {
  if (!stance) return 1.0;
  return STANCE_META[stance]?.weight ?? 1.0;
}

export function filterEntriesForSpaceAndStance(
  entries: KnowledgeEntry[],
  options: { spaceId?: string; spaces?: readonly Space[]; includeExcluded?: boolean } = {}
): KnowledgeEntry[] {
  const { spaceId, spaces, includeExcluded = false } = options;
  return entries.filter((entry) => {
    if (entry.trashedAt) return false;
    if (!includeExcluded && entry.stance === 'exclude') return false;
    if (spaceId && spaceId !== 'all') {
      return assignedSpaceId(entry, spaces) === spaceId;
    }
    return true;
  });
}

export function sortEntriesByStancePriority(entries: KnowledgeEntry[]): KnowledgeEntry[] {
  const rank = (s?: VideoStance): number => {
    if (s === 'adopt') return 0;
    if (!s || s === 'caveat') return 1;
    if (s === 'disagree') return 2;
    return 3;
  };
  return [...entries].sort((a, b) => rank(a.stance) - rank(b.stance) || b.updatedAt - a.updatedAt);
}

/**
 * Filter & re-rank remote RAG hits according to the user's Space scope and per-video Stance.
 * - `exclude` videos are dropped completely (0x weight).
 * - Out-of-space videos are dropped when `spaceId` is set (and !== 'all').
 * - `adopt` videos get a 1.35x score boost; `disagree` get 0.85x so adopted rules surface first.
 */
export function filterAndWeightRagHits(
  hits: RagSearchHit[],
  entryMap: ReadonlyMap<string, KnowledgeEntry>,
  options: { spaceId?: string; spaces?: readonly Space[] } = {}
): RagSearchHit[] {
  const { spaceId, spaces } = options;
  const weighted: RagSearchHit[] = [];
  for (const hit of hits) {
    const entry = entryMap.get(hit.chunk.videoId);
    if (entry) {
      if (entry.trashedAt) continue;
      if (entry.stance === 'exclude') continue;
      if (spaceId && spaceId !== 'all' && assignedSpaceId(entry, spaces) !== spaceId) {
        continue;
      }
    } else if (spaceId && spaceId !== 'all') {
      // Unknown video cannot be verified to belong to the isolated Space.
      continue;
    }
    const mult = stanceRagMultiplier(entry?.stance);
    if (mult <= 0) continue;
    weighted.push({ ...hit, score: hit.score * mult });
  }
  weighted.sort((a, b) => b.score - a.score);
  return weighted;
}

function defaultStorage(): StorageLike | null {
  if (typeof chrome !== 'undefined' && chrome.storage?.local) {
    return {
      get: (keys) => chrome.storage.local.get(keys),
      set: (items) => chrome.storage.local.set(items),
    };
  }
  return null;
}

// A read failure, a malformed directory or a removed choice cannot authorize
// a scoped operation. Only installations with no directory use the defaults.
export async function readSpaceDirectory(
  spaceId: string, storage: StorageLike | null = defaultStorage()
): Promise<Space[] | null> {
  if (!storage || !spaceId || spaceId === 'all') return null;
  const raw = (await storage.get(SPACES_STORAGE_KEY))[SPACES_STORAGE_KEY];
  const spaces = raw === undefined ? DEFAULT_SPACES : Array.isArray(raw) ? raw.map(sanitizeSpace) : [];
  if (spaces.some((s, i) => !s || (Array.isArray(raw) && raw[i].id !== s.id)) ||
      new Set(spaces.map(s => s?.id)).size !== spaces.length || !spaces.some(s => s?.id === spaceId)) return null;
  return spaces.filter(s => s !== null);
}

export async function loadSpaces(storage: StorageLike | null = defaultStorage()): Promise<Space[]> {
  if (!storage) return cloneDefaultSpaces();
  try {
    const res = await storage.get(SPACES_STORAGE_KEY);
    const raw = res[SPACES_STORAGE_KEY];
    if (!Array.isArray(raw) || raw.length === 0) return cloneDefaultSpaces();
    const cleaned = raw.map(sanitizeSpace).filter((s): s is Space => s !== null);
    return cleaned.length > 0 ? cleaned : cloneDefaultSpaces();
  } catch {
    return cloneDefaultSpaces();
  }
}

export async function saveSpaces(spaces: Space[], storage: StorageLike | null = defaultStorage()): Promise<Space[]> {
  const cleaned = spaces.map(sanitizeSpace).filter((s): s is Space => s !== null);
  const next = cleaned.length > 0 ? cleaned : cloneDefaultSpaces();
  if (storage) {
    await storage.set({ [SPACES_STORAGE_KEY]: next });
  }
  return next;
}

export async function getActiveSpaceId(storage: StorageLike | null = defaultStorage()): Promise<string> {
  const spaces = await loadSpaces(storage);
  if (!storage) return spaces[0]?.id ?? DEFAULT_SPACE_ID;
  try {
    const res = await storage.get(ACTIVE_SPACE_STORAGE_KEY);
    const raw = typeof res[ACTIVE_SPACE_STORAGE_KEY] === 'string' ? res[ACTIVE_SPACE_STORAGE_KEY].trim() : '';
    if (raw && spaces.some((s) => s.id === raw)) return raw;
  } catch {
    // ignore
  }
  return spaces[0]?.id ?? DEFAULT_SPACE_ID;
}

export async function setActiveSpaceId(spaceId: string, storage: StorageLike | null = defaultStorage()): Promise<string> {
  // Navigation must never overwrite a newer Space list or silently select a fallback.
  if (!storage) throw new Error('Space storage is unavailable.');
  const raw = (await storage.get(SPACES_STORAGE_KEY))[SPACES_STORAGE_KEY];
  const spaces = raw === undefined ? DEFAULT_SPACES : Array.isArray(raw) ? raw.map(sanitizeSpace) : [];
  if (!spaces.some((s) => s?.id === spaceId)) throw new Error('Space is no longer available.');
  await storage.set({ [ACTIVE_SPACE_STORAGE_KEY]: spaceId });
  return spaceId;
}

export interface CreateSpaceInput {
  name: string;
  mode?: SpaceMode;
  color?: string;
  allowTopics?: string[];
  blockTopics?: string[];
  customIgnores?: string[];
  cardsTabName?: string;
  exportName?: string;
  kindLabels?: Partial<Record<KnowledgeCardKind, string>>;
}

export async function createSpace(
  input: CreateSpaceInput,
  storage: StorageLike | null = defaultStorage()
): Promise<{ space: Space; spaces: Space[] }> {
  const existing = await loadSpaces(storage);
  const cleanName = input.name.trim().slice(0, 64) || 'New Space';
  const slugBase =
    cleanName
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '')
      .slice(0, 24) || 'space';
  let id = slugBase;
  let suffix = 2;
  while (id === 'all' || existing.some((s) => s.id === id)) {
    id = `${slugBase}-${suffix++}`;
  }
  const mode: SpaceMode = input.mode === 'full' ? 'full' : 'simple';
  const built = sanitizeSpace({
    id,
    name: cleanName,
    mode,
    color: input.color,
    cardsTabName: input.cardsTabName,
    exportName: input.exportName,
    kindLabels: input.kindLabels,
    allowTopics: input.allowTopics ?? [cleanName],
    blockTopics: input.blockTopics ?? ['Gaming', 'Clickbait'],
    customIgnores: input.customIgnores ?? ['sponsor read'],
    createdAt: Date.now(),
  })!;
  const spaces = await saveSpaces([...existing, built], storage);
  return { space: built, spaces };
}

export async function updateSpace(
  spaceId: string,
  patch: Partial<Omit<Space, 'id'>>,
  storage: StorageLike | null = defaultStorage()
): Promise<{ space: Space | null; spaces: Space[] }> {
  const existing = await loadSpaces(storage);
  let updated: Space | null = null;
  const next = existing.map((s) => {
    if (s.id !== spaceId) return s;
    const merged = sanitizeSpace({ ...s, ...patch, id: s.id });
    if (merged) {
      updated = merged;
      return merged;
    }
    return s;
  });
  const saved = await saveSpaces(next, storage);
  return { space: updated, spaces: saved };
}

export async function deleteSpace(
  spaceId: string,
  storage: StorageLike | null = defaultStorage()
): Promise<{ deleted: boolean; spaces: Space[]; activeSpaceId: string }> {
  const existing = await loadSpaces(storage);
  if (existing.length <= 1) {
    return { deleted: false, spaces: existing, activeSpaceId: existing[0]!.id };
  }
  const filtered = existing.filter((s) => s.id !== spaceId);
  if (filtered.length === existing.length) {
    return { deleted: false, spaces: existing, activeSpaceId: await getActiveSpaceId(storage) };
  }
  const saved = await saveSpaces(filtered, storage);
  const currentActive = await getActiveSpaceId(storage);
  const activeSpaceId = saved.some((s) => s.id === currentActive)
    ? currentActive
    : await setActiveSpaceId(saved[0]!.id, storage);
  return { deleted: true, spaces: saved, activeSpaceId };
}

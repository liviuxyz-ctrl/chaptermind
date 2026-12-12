import { describe, expect, it, vi } from 'vitest';
import { compareInventories, inventoryFixture, inventoryVault, pageReader } from '../scripts/discovery/inventory.mjs';

function trial() {
  let clock = Date.parse('2026-12-12T08:00:00Z');
  const target = { id: 'fixture-vault', visibility: 'private' };
  const vault = inventoryVault(() => target, () => clock);
  const begin = (id = 'export-1', source = inventoryFixture()) => vault.begin(id, pageReader(source));
  const publish = (plan, receipts = plan.batches.map(vault.stage)) =>
    vault.finalize(plan.manifest.exportId, plan.expected, receipts);
  return { vault, target, begin, publish, advance: ms => { clock += ms; } };
}

function changed() {
  const next = inventoryFixture();
  next.watermark++;
  next.rows[0].revision++;
  next.rows[0].title = 'Short clip B';
  return next;
}

describe('CM-112 in-memory Library inventory', () => {
  it('AC1 reports both directions without merging or changing either index', () => {
    const left = inventoryFixture(), right = inventoryFixture();
    left.rows.pop();
    right.rows.shift();
    const before = structuredClone([left, right]);
    const report = compareInventories(left, right);
    expect(report).toEqual({ onlyLeft: ['cmPilot0001'], onlyRight: ['cmPilot0002'],
      conflicting: [], inaccessible: [], profileChanged: false, watermarkChanged: false });
    expect(compareInventories(right, left).onlyRight).toEqual(report.onlyLeft);
    expect([left, right]).toEqual(before);
  });

  it('AC1 distinguishes missing bytes, equal-time edits, profile changes and deletion markers', () => {
    const left = inventoryFixture(), right = inventoryFixture();
    right.rows[0].title = 'Short clip B';
    right.rows[1].deleted = false;
    right.profile.language = 'ro';
    expect(compareInventories(left, right)).toMatchObject({
      conflicting: ['cmPilot0001', 'cmPilot0002'], profileChanged: true,
    });
    right.rows[0].attachment.bytes = null;
    expect(compareInventories(left, right)).toMatchObject({
      conflicting: ['cmPilot0001', 'cmPilot0002'], inaccessible: [{ side: 'right', id: 'cmPilot0001' }],
    });
    right.rows[1] = right.rows[0];
    expect(() => compareInventories(left, right)).toThrow('Duplicate');
  });

  it.each(['title', 'revision', 'profile', 'watermark'])('AC1 catches a changed %s mid-scan', field => {
    const { vault } = trial();
    const source = inventoryFixture(), read = pageReader(source);
    expect(() => vault.begin('export-1', (pass, offset) => {
      if (pass === 1 && offset === 1) {
        if (field === 'title') source.rows[0].title = 'Short clip B';
        if (field === 'revision') source.rows[0].revision++;
        if (field === 'profile') source.profile.language = 'ro';
        if (field === 'watermark') source.watermark++;
      }
      return read(pass, offset);
    })).toThrow('Unstable export');
    expect(vault.inspect()).toBeNull();
  });

  it('AC2 keeps the previous copy on incomplete, forged, reordered or duplicate receipts', () => {
    const { vault, begin, publish } = trial();
    publish(begin());
    const before = vault.inspect();
    const plan = begin('export-2', changed());
    const last = vault.stage(plan.batches[1]);
    expect(vault.inspect('export-2')).toBeNull();
    const forged = { ...last, index: 0, digest: plan.manifest.batches[0].digest };
    for (const receipts of [[], [last], [forged, last], [last, last]]) {
      expect(() => publish(plan, receipts)).toThrow();
      expect(vault.inspect()).toEqual(before);
    }
    const first = vault.stage(plan.batches[0]);
    expect(vault.stage(plan.batches[0])).toEqual(first);
    for (const receipts of [[last, first], [first, first], [first, { ...last, status: 'queued' }],
      [first, { ...last, exportId: 'export-1' }], [first, { ...last, digest: first.digest }]]) {
      expect(() => publish(plan, receipts)).toThrow();
      expect(vault.inspect()).toEqual(before);
    }
    expect(publish(plan, [first, last]).status).toBe('verified');
    expect(vault.inspect('export-1')).toEqual(before);
  });

  it('AC2 binds both batches, profile, deletion marker and object to one idempotent finalization', () => {
    const { begin, vault, publish, advance } = trial();
    const first = begin();
    const receipts = first.batches.map(vault.stage);
    expect(vault.inspect()).toBeNull();
    advance(300);
    const saved = publish(first, receipts);
    expect(saved).toMatchObject({ status: 'verified', elapsedMs: 300, unresolved: [], digest: first.expected });
    expect(vault.inspect().manifest).toMatchObject({
      schema: 'inventory.v1', parent: null, consistency: 'two matching reads', library: { active: 1, deleted: 1 },
      objects: 1, attachments: [{ parent: 'cmPilot0001' }], profile: { count: 1 },
    });
    expect(vault.inspect().rows).toEqual(inventoryFixture().rows);
    advance(1000);
    expect(publish(begin(), receipts)).toEqual(saved);
    expect(() => publish({ ...first, expected: 'different' }, receipts)).toThrow('Manifest conflict');
    expect(() => begin('export-1', changed())).toThrow('Export conflict');
    const next = begin('export-2', changed());
    expect(next.manifest.parent).toBe('export-1');
    const replacement = publish(next);
    expect(publish(first, receipts)).toEqual(saved);
    expect(vault.inspect().receipt).toEqual(replacement);
    expect(vault.inspect('export-1').receipt).toEqual(saved);
  });

  it('AC2 isolates returned copies and fences a late finalizer against a newer verified head', () => {
    const { begin, vault, publish } = trial();
    const late = begin('export-1');
    const second = begin('export-2', changed());
    const receipts = second.batches.map(vault.stage);
    second.manifest.attachments[0].length = 0;
    second.batches[0].row.attachment.bytes.fill(0);
    const result = publish(second, receipts);
    result.excluded.length = 0;
    const verified = vault.inspect();
    expect(verified.receipt.excluded).toContain('discovery');
    expect(verified.rows).toEqual(changed().rows);
    verified.rows.length = 0;
    expect(() => publish(late)).toThrow('Destination advanced');
    expect(vault.inspect().rows).toEqual(changed().rows);
  });

  it('AC2 rejects empty, truncated, absent or malformed reads even if both reads match', () => {
    const { begin, publish, vault } = trial();
    const good = publish(begin());
    for (const mutation of [
      s => { s.rows = []; }, s => s.rows.pop(), s => { s.rows[1] = s.rows[0]; },
      s => { s.profile = null; }, s => { s.rows[1].deleted = 1; }, s => { s.rows[0].revision = 0; },
    ]) {
      const bad = inventoryFixture();
      mutation(bad);
      expect(() => begin('export-2', bad)).toThrow();
    }
    const read = pageReader(inventoryFixture());
    expect(() => vault.begin('export-2', (pass, offset) => pass === 2 && offset === 1 ? null : read(pass, offset)))
      .toThrow('Missing page');
    expect(() => vault.begin('export-2', () => { throw new Error('redacted'); })).toThrow(/^Page unavailable$/);
    expect(vault.inspect().receipt).toEqual(good);
  });

  it('AC3 rechecks the approved private destination before reading, staging, finalization and inspection', () => {
    const { target, begin, publish, vault } = trial();
    const good = publish(begin());
    const next = begin('export-2', changed());
    const receipts = next.batches.map(vault.stage);
    const read = vi.fn();
    target.visibility = 'public';
    expect(() => vault.begin('export-3', read)).toThrow('Destination not approved');
    expect(read).not.toHaveBeenCalled();
    expect(() => vault.stage(next.batches[0])).toThrow('Destination not approved');
    expect(() => publish(next, receipts)).toThrow('Destination not approved');
    expect(() => vault.inspect()).toThrow('Destination not approved');
    target.visibility = 'private';
    target.id = 'elsewhere';
    expect(() => publish(next, receipts)).toThrow('Destination not approved');
    target.id = 'fixture-vault';
    expect(vault.inspect().receipt).toEqual(good);
  });

  it('AC3 refuses unknown credential fields without copying values into diagnostics', () => {
    const { begin, vault } = trial();
    const plan = begin();
    for (const pick of [s => s, s => s.profile, s => s.rows[0], s => s.rows[0].attachment]) {
      const source = inventoryFixture();
      pick(source).credential = 'fictional-sensitive-marker';
      expect(() => begin('export-2', source)).toThrow(/^Unexpected fields$/);
    }
    expect(() => vault.stage({ ...plan.batches[0], token: 'fictional-sensitive-marker' })).toThrow(/^Unexpected fields$/);
    expect(vault.inspect()).toBeNull();
  });

  it('AC3 detects missing, corrupt and rebound attachments and altered batch content', () => {
    const { begin, vault, publish } = trial();
    const saved = publish(begin());
    for (const alter of [
      row => { row.attachment = null; }, row => { row.attachment.bytes = new Uint8Array(); },
      row => { row.attachment.bytes[0] ^= 1; }, row => { row.attachment.length++; },
      row => { row.attachment.parent = 'cmPilot0002'; }, row => { row.attachment.sha256 = '0'.repeat(64); },
      row => { row.attachment.bytes = null; },
    ]) {
      const bad = inventoryFixture();
      alter(bad.rows[0]);
      expect(() => begin('export-2', bad)).toThrow('Missing or corrupt attachment');
    }
    const batch = begin('export-2', changed()).batches[0];
    expect(() => vault.stage({ ...batch, profile: null })).toThrow('Missing profile');
    expect(() => vault.stage({ ...batch, profile: { language: 'ro' } })).toThrow('Batch conflict');
    batch.row.title = 'Short clip A';
    expect(() => vault.stage(batch)).toThrow('Batch conflict');
    batch.row.attachment.bytes.fill(0);
    expect(() => vault.stage(batch)).toThrow('Missing or corrupt attachment');
    expect(vault.inspect().receipt).toEqual(saved);
  });

  it('AC3 rejects array-like rows with hidden extra fields before publication', () => {
    const { begin, publish, vault } = trial();
    const saved = publish(begin());
    const source = inventoryFixture();
    source.rows = { ...source.rows, length: 2, credential: 'fictional-marker' };
    expect(() => publish(begin('export-2', source))).toThrow(/^Unexpected fields$/);
    expect(vault.inspect().receipt).toEqual(saved);
  });

  it('AC3 rejects row ID getters without executing them or leaking diagnostics', () => {
    const { begin, vault } = trial();
    const source = inventoryFixture();
    const get = vi.fn(() => { throw new Error('fictional-marker'); });
    Object.defineProperty(source.rows[0], 'id', { get });
    expect(() => begin('export-1', source)).toThrow(/^Unexpected fields$/);
    expect(get).not.toHaveBeenCalled();
    expect(vault.inspect()).toBeNull();
  });

  it('AC3 checks row, batch, byte and receipt containers before accessing their data', () => {
    const { begin, vault, publish } = trial();
    const plan = begin();
    const receipts = plan.batches.map(vault.stage);
    const get = vi.fn(() => { throw new Error('fictional-marker'); });
    const batch = Object.defineProperty({ ...plan.batches[0] }, 'exportId', { get });
    expect(() => vault.stage(batch)).toThrow(/^Unexpected fields$/);
    const extra = Object.assign([...receipts], { credential: 'fictional-marker' });
    expect(() => publish(plan, extra)).toThrow(/^Unexpected fields$/);
    Object.defineProperty(receipts, '1', { get });
    expect(() => publish(plan, receipts)).toThrow(/^Unexpected fields$/);
    for (const change of [
      rows => Object.defineProperty(rows, '0', { get }),
      rows => Object.defineProperty(rows, Symbol.iterator, { get }),
      rows => Object.defineProperty(rows, 'credential', { value: 'fictional-marker' }),
      rows => Object.defineProperty(rows[0].attachment.bytes, 'length', { get }),
      rows => { rows[0] = new Proxy(rows[0], { get }); },
      rows => { delete rows[1]; },
    ]) {
      const source = inventoryFixture();
      change(source.rows);
      expect(() => begin('export-2', source)).toThrow(/^Unexpected fields$/);
      expect(() => compareInventories(source, inventoryFixture())).toThrow(/^Unexpected fields$/);
    }
    expect(get).not.toHaveBeenCalled();
    expect(vault.inspect()).toBeNull();
  });

  it('AC3 stores only the exact byte range declared in the attachment inventory', () => {
    const { begin, publish, vault } = trial();
    const plan = begin();
    const object = plan.batches[0].row.attachment;
    const padded = new Uint8Array(object.length + 20);
    padded.set(object.bytes, 10);
    object.bytes = padded.subarray(10, 10 + object.length);
    publish(plan);
    expect(vault.inspect().rows[0].attachment.bytes.buffer.byteLength).toBe(object.length);
  });

  it('AC3 withholds expired artifacts', () => {
    const { advance, publish, begin, vault } = trial();
    publish(begin());
    advance(86400000);
    expect(() => vault.inspect()).toThrow('Expired export');
  });
});

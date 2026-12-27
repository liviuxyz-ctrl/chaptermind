// Read only the Library JSON inside a GitHub download. No archive member is
// extracted to disk. Central-directory sizes, actual output and CRC must agree.
export const maxBackupBytes = 32 * 1024 * 1024;
const maxOutput = 24 * 1024 * 1024;
const maxFile = 1_800_000;
const utf8 = new TextDecoder('utf-8', { fatal: true });
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  for (let bit = 0; bit < 8; bit++) i = (i >>> 1) ^ ((i & 1) ? 0xedb88320 : 0);
  return i;
});

function requireZip(ok: unknown, issue = 'archive'): asserts ok {
  if (!ok) throw new Error(issue);
}

type Member = { name: string; start: number; end: number; size: number; crc: number; method: number };

function directory(data: ArrayBuffer) {
  requireZip(data.byteLength <= maxBackupBytes, 'size');
  const bytes = new Uint8Array(data);
  const view = new DataView(data);
  const u16 = (at: number) => view.getUint16(at, true);
  const u32 = (at: number) => view.getUint32(at, true);
  const nameAt = (at: number, length: number) => utf8.decode(bytes.subarray(at, at + length));
  // Git archives append their commit as a comment. Reject multi-volume and ZIP64.
  let end = bytes.length - 22;
  const boundary = Math.max(0, end - 65535);
  while (end >= boundary && (u32(end) !== 0x06054b50 || end + 22 + u16(end + 20) !== bytes.length)) end--;
  requireZip(end >= boundary && !u32(end + 4) && u16(end + 8) === u16(end + 10));
  const count = u16(end + 10);
  requireZip(count > 0 && count <= 12_000, 'size');
  const central = u32(end + 16);
  requireZip(central + u32(end + 12) === end);
  let offset = central;
  const entries = new Map<string, Member>();
  const names = new Set<string>();
  for (let i = 0; i < count; i++) {
    requireZip(offset + 46 <= end && u32(offset) === 0x02014b50);
    const flags = u16(offset + 8);
    const method = u16(offset + 10);
    const crc = u32(offset + 16);
    const compressed = u32(offset + 20);
    const size = u32(offset + 24);
    const length = u16(offset + 28);
    const next = offset + 46 + length + u16(offset + 30) + u16(offset + 32);
    requireZip(next <= end && u16(offset + 34) === 0 && length > 0 && length <= 1024);
    const kind = u32(offset + 38) >>> 28;
    const local = u32(offset + 42);
    const name = nameAt(offset + 46, length);
    const parts = name.replace(/\/$/, '').split('/');
    requireZip(!/[\\:\u0000-\u001f\u007f]/.test(name) && parts.every(p => p && p !== '.' && p !== '..'));
    const key = name.toLowerCase();
    requireZip(!names.has(key));
    names.add(key);
    requireZip((kind === 0 || kind === (name.endsWith('/') ? 4 : 8)) && !(flags & 0x2041));
    requireZip(local + 30 <= central && u32(local) === 0x04034b50 &&
      u16(local + 6) === flags && u16(local + 8) === method && u16(local + 26) === length);
    const start = local + 30 + length + u16(local + 28);
    requireZip(start + compressed <= central && nameAt(local + 30, length) === name);
    if (!(flags & 8)) {
      requireZip(u32(local + 14) === crc && u32(local + 18) === compressed && u32(local + 22) === size);
    }
    entries.set(name, { name, start, end: start + compressed, size, crc, method });
    offset = next;
  }
  requireZip(offset === end);
  return entries;
}

async function json(data: ArrayBuffer, member: Member): Promise<unknown> {
  const { start, end, size, method, crc } = member;
  requireZip(size > 0 && size <= maxFile, 'size');
  requireZip(method === 8 || (method === 0 && end - start === size));
  const compressed = new Blob([data.slice(start, end)]).stream();
  const stream = method === 8 ? compressed.pipeThrough(new DecompressionStream('deflate-raw')) : compressed;
  const reader = stream.getReader();
  const bytes = new Uint8Array(size);
  let position = 0;
  let hash = 0xffffffff;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      requireZip(position + value.length <= size, 'size');
      bytes.set(value, position);
      position += value.length;
      for (const byte of value) hash = crcTable[(hash ^ byte) & 255]! ^ (hash >>> 8);
    }
  } finally {
    await reader.cancel().catch(() => {});
    reader.releaseLock();
  }
  requireZip(position === size && ((hash ^ 0xffffffff) >>> 0) === crc);
  try {
    return JSON.parse(utf8.decode(bytes));
  } catch {
    // Invalid content in a checksum-valid video is an item problem. A bad index is fatal
    // because no import plan can be formed. Transport, CRC and size failures stay fatal.
    throw new Error('content');
  }
}

export async function openBackupZip(file: Blob) {
  requireZip(file.size <= maxBackupBytes, 'size');
  const data = await file.arrayBuffer();
  const entries = directory(data);
  // Accept both a GitHub repo archive and an export of just its Library folder.
  const indexes = [...entries.values()].filter(m => /^(?:[^/]+\/)?(?:knowledge-base\/)?index\.json$/.test(m.name));
  requireZip(indexes.length === 1, 'index');
  const index = indexes[0]!;
  const folder = index.name.slice(0, -'index.json'.length) + 'videos/';
  const videos = new Map<string, Member>();
  let total = index.size;
  for (const member of entries.values()) {
    if (!member.name.startsWith(folder)) continue;
    const match = /^([\w-]{11})\.json$/.exec(member.name.slice(folder.length));
    if (!match) continue;
    total += member.size;
    requireZip(member.size <= maxFile && total <= maxOutput && videos.size < 5000, 'size');
    videos.set(match[1]!, member);
  }
  return {
    index: await json(data, index),
    files: new Set(videos.keys()),
    read: async (id: string) => {
      const member = videos.get(id);
      requireZip(member, 'missing');
      return json(data, member);
    },
  };
}

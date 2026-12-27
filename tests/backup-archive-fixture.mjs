// Produce small ZIP fixtures with real deflate streams and independent zlib CRCs.
import { deflateRawSync, crc32 } from 'node:zlib';

export function backupFile(files, options = {}) {
  const local = [], central = [];
  let length = 0;
  for (const [path, content] of files) {
    const name = Buffer.from(path);
    const raw = Buffer.from(typeof content === 'string' ? content : JSON.stringify(content));
    const data = options.stored ? raw : deflateRawSync(raw);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50);
    header.writeUInt16LE(20, 4);
    header.writeUInt16LE(options.flags || 0, 6);
    header.writeUInt16LE(options.stored ? 0 : 8, 8);
    header.writeUInt32LE(options.crc ?? crc32(raw), 14);
    header.writeUInt32LE(data.length, 18);
    header.writeUInt32LE(options.size ?? raw.length, 22);
    header.writeUInt16LE(name.length, 26);
    local.push(header, name, data);
    const directory = Buffer.alloc(46);
    directory.writeUInt32LE(0x02014b50);
    directory.writeUInt16LE(0x0314, 4);
    header.copy(directory, 6, 4);
    directory.writeUInt16LE(options.mode ?? 0x81a4, 40);
    directory.writeUInt32LE(length, 42);
    central.push(directory, name);
    length += header.length + name.length + data.length;
  }
  const records = Buffer.concat(central);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(records.length, 12);
  end.writeUInt32LE(length, 16);
  const comment = Buffer.from('a'.repeat(40));
  end.writeUInt16LE(comment.length, 20);
  return Buffer.concat([...local, records, end, comment]);
}

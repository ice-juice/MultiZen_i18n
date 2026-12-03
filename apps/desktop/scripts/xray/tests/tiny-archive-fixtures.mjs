/** Tiny deterministic test fixtures, not a general archive-writing API. */
import assert from 'node:assert/strict';
import { deflateRawSync, gzipSync } from 'node:zlib';

function files(entries, unsafeNames = false) {
  assert.ok(entries.length > 0 && entries.length <= 8);
  return entries.map(([name, text, attributes = {}]) => {
    assert.ok(name && (unsafeNames || (!name.startsWith('/') && !name.includes('\\') && !name.split('/').includes('..'))));
    const filename = Buffer.from(name, 'utf8'), data = Buffer.from(text, 'utf8');
    assert.ok(filename.length <= 200 && data.length <= 65536);
    return { name, filename, data, attributes };
  });
}

function crc32(bytes) {
  let crc = 0xffffffff;
  for (const value of bytes) {
    crc ^= value;
    for (let bit = 0; bit < 8; bit++) crc = (crc >>> 1) ^ ((crc & 1) ? 0xedb88320 : 0);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/** Deflated ZIP with UTF-8 names, CRC-32, local headers and central directory. */
export function tinyZip(entries, { unsafeNames = false } = {}) {
  const local = [], central = []; let offset = 0;
  for (const { filename, data, attributes } of files(entries, unsafeNames)) {
    const compressed = deflateRawSync(data, { level: 9 }), checksum = crc32(data);
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x800, 6); header.writeUInt16LE(8, 8); header.writeUInt16LE(0x21, 12);
    header.writeUInt32LE(checksum, 14); header.writeUInt32LE(compressed.length, 18); header.writeUInt32LE(data.length, 22);
    header.writeUInt16LE(filename.length, 26);
    const record = Buffer.alloc(46);
    record.writeUInt32LE(0x02014b50, 0); record.writeUInt16LE(0x0314, 4); record.writeUInt16LE(20, 6);
    record.writeUInt16LE(0x800, 8); record.writeUInt16LE(8, 10); record.writeUInt16LE(0x21, 14);
    record.writeUInt32LE(checksum, 16); record.writeUInt32LE(compressed.length, 20); record.writeUInt32LE(data.length, 24);
    record.writeUInt16LE(filename.length, 28); record.writeUInt32LE(((attributes.mode ?? 0o100644) * 65536) >>> 0, 38); record.writeUInt32LE(offset, 42);
    local.push(header, filename, compressed); central.push(record, filename);
    offset += header.length + filename.length + compressed.length;
  }
  const directory = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}

function tarHeader(name, size, type, link = '') {
  const header = Buffer.alloc(512);
  header.write(name, 0, 100, 'ascii');
  for (const [offset, width, value] of [[100, 8, 0o644], [108, 8, 0], [116, 8, 0], [124, 12, size], [136, 12, 0]]) {
    header.write(value.toString(8).padStart(width - 1, '0') + '\0', offset, width, 'ascii');
  }
  header.fill(0x20, 148, 156); header.write(type, 156, 1, 'ascii');
  header.write(link, 157, 100, 'ascii');
  header.write('ustar\0', 257, 6, 'ascii'); header.write('00', 263, 2, 'ascii');
  const checksum = header.reduce((sum, byte) => sum + byte, 0);
  header.write(checksum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'ascii');
  return header;
}

/** POSIX PAX UTF-8 path records avoid any host locale when writing Unicode. */
export function tinyTarGz(entries, { unsafeNames = false } = {}) {
  const blocks = [];
  for (const [index, { name, data, attributes }] of files(entries, unsafeNames).entries()) {
    const record = 'path=' + name + '\n';
    let length = Buffer.byteLength(record) + 2;
    for (;;) {
      const next = Buffer.byteLength(record) + String(length).length + 1;
      if (next === length) break;
      length = next;
    }
    const pax = Buffer.from(length + ' ' + record, 'utf8');
    assert.equal(pax.length, length);
    blocks.push(tarHeader('PaxHeaders/file-' + index, pax.length, 'x'), pax, Buffer.alloc((512 - pax.length % 512) % 512),
      tarHeader('file-' + index, data.length, attributes.type ?? '0', attributes.link ?? ''), data, Buffer.alloc((512 - data.length % 512) % 512));
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), { level: 9 });
}

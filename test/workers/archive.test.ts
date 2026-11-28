import { describe, expect, it } from 'vitest';
import { createArchiveWriter, readArchive, type ArchiveSink, type ArchiveSource } from '../../server/backup/stream';

const encoder = new TextEncoder();
const key = new Uint8Array(32).fill(21);

class Sink implements ArchiveSink {
  chunks: Uint8Array[] = [];
  async write(bytes: Uint8Array) { this.chunks.push(bytes.slice()); }
  async close() {}
}
class Source implements ArchiveSource {
  offset = 0;
  constructor(private readonly bytes: Uint8Array) {}
  async read(length: number) {
    if (this.offset >= this.bytes.length) return null;
    const end = Math.min(this.offset + length, this.bytes.length);
    const out = this.bytes.slice(this.offset, end);
    this.offset = end;
    return out;
  }
}

async function fixture() {
  const sink = new Sink();
  let nonce = 0;
  const writer = await createArchiveWriter({ archiveId: 'workers-1', key, sink, nonceFactory: () => new Uint8Array(12).fill(++nonce) });
  await writer.writeFrame('manifest', encoder.encode('{"ok":true}'));
  await writer.close();
  const bytes = new Uint8Array(sink.chunks.reduce((total, chunk) => total + chunk.length, 0));
  let offset = 0;
  for (const chunk of sink.chunks) { bytes.set(chunk, offset); offset += chunk.length; }
  return bytes;
}

describe('archive codec inside workerd', () => {
  it('round-trips authenticated frames with WebCrypto', async () => {
    const bytes = await fixture();
    const decoded = await readArchive(new Source(bytes), key);
    expect(decoded.archiveId).toBe('workers-1');
    expect(new TextDecoder().decode(decoded.frames[0]?.data)).toBe('{"ok":true}');
  });

  it('rejects tampering inside workerd', async () => {
    const bytes = await fixture();
    bytes[bytes.length - 1] ^= 0xff;
    await expect(readArchive(new Source(bytes), key)).rejects.toThrow();
  });
});

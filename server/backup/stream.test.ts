import { describe, expect, it } from 'vitest';
import { createArchiveWriter, readArchive, type ArchiveSink, type ArchiveSource } from './stream';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const key = new Uint8Array(32).fill(9);

class MemorySink implements ArchiveSink {
  readonly chunks: Uint8Array[] = [];
  closed = false;

  async write(bytes: Uint8Array): Promise<void> {
    this.chunks.push(bytes.slice());
  }

  async close(): Promise<void> {
    this.closed = true;
  }
}

class MemorySource implements ArchiveSource {
  constructor(private readonly bytes: Uint8Array) {}
  private offset = 0;

  async read(length: number): Promise<Uint8Array | null> {
    if (this.offset >= this.bytes.byteLength) return null;
    const end = Math.min(this.offset + length, this.bytes.byteLength);
    const out = this.bytes.slice(this.offset, end);
    this.offset = end;
    return out;
  }
}

function nonce(index: number): Uint8Array {
  return new Uint8Array(12).fill(index + 1);
}

async function fixture() {
  const sink = new MemorySink();
  let writerIndex = 0;
  const writer = await createArchiveWriter({
    archiveId: 'stream-1',
    key,
    sink,
    nonceFactory: (_index, type) => nonce(type === '__end__' ? 99 : writerIndex++),
  });
  await writer.writeFrame('manifest', encoder.encode('{"a":1}'));
  await writer.writeFrame('records', encoder.encode('{"id":"p1"}\n'));
  const summary = await writer.close();
  const bytes = new Uint8Array(sink.chunks.reduce((total, chunk) => total + chunk.byteLength, 0));
  let offset = 0;
  for (const chunk of sink.chunks) {
    bytes.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return { bytes, summary, sink };
}

describe('streaming archive v2', () => {
  it('writes incrementally and closes the sink', async () => {
    const { sink, summary } = await fixture();

    expect(sink.closed).toBe(true);
    expect(sink.chunks.length).toBeGreaterThan(3);
    expect(summary.frameCount).toBe(3);
    expect(summary.payloadHash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('round-trips ordered frames and summary', async () => {
    const { bytes, summary } = await fixture();
    const decoded = await readArchive(new MemorySource(bytes), key);

    expect(decoded.archiveId).toBe('stream-1');
    expect(decoded.frames.map(({ type, index }) => ({ type, index }))).toEqual([
      { type: 'manifest', index: 0 },
      { type: 'records', index: 1 },
    ]);
    expect(decoder.decode(decoded.frames[0]?.data)).toBe('{"a":1}');
    expect(decoded.summary).toEqual(summary);
  });

  it('encodes deterministically with fixed key and nonces', async () => {
    const first = await fixture();
    const second = await fixture();
    expect(first.bytes).toEqual(second.bytes);
  });

  it('rejects a wrong key', async () => {
    const { bytes } = await fixture();
    await expect(readArchive(new MemorySource(bytes), new Uint8Array(32).fill(8))).rejects.toThrow();
  });

  it('rejects ciphertext tampering', async () => {
    const { bytes } = await fixture();
    bytes[bytes.length - 1] ^= 0xff;
    await expect(readArchive(new MemorySource(bytes), key)).rejects.toThrow();
  });

  it('rejects truncation before the end seal', async () => {
    const { bytes } = await fixture();
    await expect(readArchive(new MemorySource(bytes.slice(0, -5)), key)).rejects.toThrow();
  });

  it('rejects trailing bytes after the end seal', async () => {
    const { bytes } = await fixture();
    const extended = new Uint8Array(bytes.byteLength + 1);
    extended.set(bytes);
    await expect(readArchive(new MemorySource(extended), key)).rejects.toThrow();
  });

  it('rejects frames above the configured limit', async () => {
    const sink = new MemorySink();
    const writer = await createArchiveWriter({
      archiveId: 'too-big',
      key,
      sink,
      nonceFactory: nonce,
      maxFrameBytes: 16,
    });
    await expect(writer.writeFrame('records', new Uint8Array(17))).rejects.toThrow(/frame/i);
  });

  it('rejects nonce reuse while writing', async () => {
    const sink = new MemorySink();
    const writer = await createArchiveWriter({
      archiveId: 'nonce-reuse',
      key,
      sink,
      nonceFactory: () => new Uint8Array(12),
    });
    await writer.writeFrame('records', encoder.encode('a'));
    await expect(writer.writeFrame('records', encoder.encode('b'))).rejects.toThrow(/nonce/i);
  });
});

import { describe, expect, it } from 'vitest';
import { canonicalJson, decodeArchive, encodeArchive } from './archive';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const key = new Uint8Array(32).fill(7);
const otherKey = new Uint8Array(32).fill(8);

function deterministicNonce(index: number): Uint8Array {
  return new Uint8Array(12).fill(index + 1);
}

function fixture() {
  return {
    archiveId: 'archive-123',
    frames: [
      { type: 'manifest', data: encoder.encode(canonicalJson({ b: 2, a: 1 })) },
      { type: 'records', data: encoder.encode('{"id":"p1"}\n') },
    ],
    key,
    nonceFactory: deterministicNonce,
  };
}

describe('archive v1 container', () => {
  it('canonicalizes object keys recursively', () => {
    expect(canonicalJson({ z: { b: 2, a: 1 }, a: [{ d: 4, c: 3 }] })).toBe(
      '{"a":[{"c":3,"d":4}],"z":{"a":1,"b":2}}',
    );
  });

  it('encodes deterministically when key and nonces are fixed', async () => {
    const input = fixture();

    const first = await encodeArchive(input);
    const second = await encodeArchive(input);

    expect(first).toEqual(second);
  });

  it('round-trips archive identity and ordered frames', async () => {
    const input = fixture();
    const container = await encodeArchive(input);

    const decoded = await decodeArchive(container, key);

    expect(decoded.archiveId).toBe('archive-123');
    expect(decoded.frames.map(({ type, index }) => ({ type, index }))).toEqual([
      { type: 'manifest', index: 0 },
      { type: 'records', index: 1 },
    ]);
    expect(decoder.decode(decoded.frames[0]?.data)).toBe('{"a":1,"b":2}');
    expect(decoder.decode(decoded.frames[1]?.data)).toBe('{"id":"p1"}\n');
  });

  it('rejects a wrong key', async () => {
    const container = await encodeArchive(fixture());

    await expect(decodeArchive(container, otherKey)).rejects.toThrow();
  });

  it('rejects ciphertext tampering', async () => {
    const container = await encodeArchive(fixture());
    container[container.length - 1] ^= 0xff;

    await expect(decodeArchive(container, key)).rejects.toThrow();
  });

  it('rejects a truncated container', async () => {
    const container = await encodeArchive(fixture());

    await expect(decodeArchive(container.slice(0, -1), key)).rejects.toThrow();
  });

  it('rejects trailing bytes', async () => {
    const container = await encodeArchive(fixture());
    const extended = new Uint8Array(container.length + 1);
    extended.set(container);
    extended[extended.length - 1] = 0;

    await expect(decodeArchive(extended, key)).rejects.toThrow();
  });

  it('rejects reordered frames', async () => {
    const input = fixture();
    input.frames = [
      { type: 'records', data: encoder.encode('aaaa') },
      { type: 'records', data: encoder.encode('bbbb') },
    ];
    const container = await encodeArchive(input);
    const view = new DataView(container.buffer, container.byteOffset, container.byteLength);
    const headerLength = view.getUint32(5, true);
    const firstFrameOffset = 9 + headerLength;
    const frameBytes = (container.length - firstFrameOffset) / 2;
    const first = container.slice(firstFrameOffset, firstFrameOffset + frameBytes);
    const second = container.slice(firstFrameOffset + frameBytes);
    container.set(second, firstFrameOffset);
    container.set(first, firstFrameOffset + frameBytes);

    await expect(decodeArchive(container, key)).rejects.toThrow();
  });

  it('rejects nonce reuse within one archive', async () => {
    await expect(
      encodeArchive({
        ...fixture(),
        nonceFactory: () => new Uint8Array(12),
      }),
    ).rejects.toThrow(/nonce/i);
  });

  it('rejects frames above the configured plaintext limit', async () => {
    await expect(
      encodeArchive({
        archiveId: 'too-big',
        frames: [{ type: 'records', data: new Uint8Array(17) }],
        key,
        nonceFactory: deterministicNonce,
        maxFrameBytes: 16,
      }),
    ).rejects.toThrow(/frame/i);
  });

  it('rejects non-finite numbers instead of silently coercing them', () => {
    expect(() => canonicalJson({ value: Number.NaN })).toThrow();
    expect(() => canonicalJson({ value: Number.POSITIVE_INFINITY })).toThrow();
  });

  it('rejects bigint values until an explicit lossless tag is supported', () => {
    expect(() => canonicalJson({ value: 1n })).toThrow(/bigint/i);
  });
});

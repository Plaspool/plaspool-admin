import { describe, expect, it } from 'vitest';
import { canonicalJson, decodeArchive, encodeArchive } from './archive';

const encoder = new TextEncoder();
const decoder = new TextDecoder();
const key = new Uint8Array(32).fill(7);
const otherKey = new Uint8Array(32).fill(8);

function deterministicNonce(index: number): Uint8Array {
  return new Uint8Array(12).fill(index + 1);
}

function readU32(bytes: Uint8Array, offset: number): number {
  return new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(offset, true);
}

function headerParts(container: Uint8Array): {
  headerLength: number;
  headerJsonLength: number;
  payloadOffset: number;
  seal: Uint8Array;
} {
  const headerLength = readU32(container, 5);
  const payloadOffset = 9 + headerLength;
  const decoder = new TextDecoder();
  let headerJsonLength = 0;
  for (let length = 1; length <= headerLength; length += 1) {
    try {
      JSON.parse(decoder.decode(container.slice(9, 9 + length)));
      headerJsonLength = length;
      break;
    } catch {
      // Find the canonical JSON prefix; any remaining header-block bytes are the seal.
    }
  }
  if (headerJsonLength === 0) throw new Error('test could not locate archive header JSON');
  return {
    headerLength,
    headerJsonLength,
    payloadOffset,
    seal: container.slice(9 + headerJsonLength, payloadOffset),
  };
}

function frameLength(container: Uint8Array, offset: number): number {
  const view = new DataView(container.buffer, container.byteOffset, container.byteLength);
  const typeLength = view.getUint16(offset, true);
  const ciphertextLength = view.getUint32(offset + 10, true);
  return 14 + typeLength + 12 + ciphertextLength;
}

function u32(value: number): Uint8Array {
  const bytes = new Uint8Array(4);
  new DataView(bytes.buffer).setUint32(0, value, true);
  return bytes;
}

function concat(parts: readonly Uint8Array[]): Uint8Array {
  const output = new Uint8Array(parts.reduce((total, part) => total + part.byteLength, 0));
  let offset = 0;
  for (const part of parts) {
    output.set(part, offset);
    offset += part.byteLength;
  }
  return output;
}

async function sha256(bytes: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, '0')).join('');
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

  it('rejects keyless semantic truncation even when the header hash is rewritten', async () => {
    const container = await encodeArchive(fixture());
    const { headerJsonLength, payloadOffset, seal } = headerParts(container);
    const header = JSON.parse(new TextDecoder().decode(container.slice(9, 9 + headerJsonLength))) as {
      frameCount: number;
      payloadHash: string;
    };
    const firstFrameLength = frameLength(container, payloadOffset);
    const firstFrame = container.slice(payloadOffset, payloadOffset + firstFrameLength);
    const rewrittenHeader = new TextEncoder().encode(
      canonicalJson({ ...header, frameCount: 1, payloadHash: await sha256(firstFrame) }),
    );
    const shortened = concat([
      container.slice(0, 5),
      u32(rewrittenHeader.byteLength + seal.byteLength),
      rewrittenHeader,
      seal,
      firstFrame,
    ]);

    await expect(decodeArchive(shortened, key)).rejects.toThrow();
  });

  it('binds frame AAD to distinct archive identities even with lone surrogates', async () => {
    const input = {
      frames: [{ type: 'records', data: encoder.encode('same') }],
      key,
      nonceFactory: deterministicNonce,
    };
    const first = await encodeArchive({ ...input, archiveId: '\ud800' });
    const second = await encodeArchive({ ...input, archiveId: '\ud801' });
    const firstPayload = first.slice(9 + readU32(first, 5));
    const secondPayload = second.slice(9 + readU32(second, 5));

    expect(firstPayload).not.toEqual(secondPayload);
  });

  it('rejects duplicate nonces during decode', async () => {
    const input = {
      archiveId: 'archive-123',
      frames: [
        { type: 'records', data: encoder.encode('aaaa') },
        { type: 'records', data: encoder.encode('bbbb') },
      ],
      key,
      nonceFactory: deterministicNonce,
    };
    const container = await encodeArchive(input);
    const { payloadOffset } = headerParts(container);
    const firstLength = frameLength(container, payloadOffset);
    const secondOffset = payloadOffset + firstLength;
    const secondLength = frameLength(container, secondOffset);
    const firstNonce = container.slice(payloadOffset + 14 + 7, payloadOffset + 14 + 7 + 12);
    const secondTypeLength = new DataView(container.buffer).getUint16(secondOffset, true);
    const secondNonceOffset = secondOffset + 14 + secondTypeLength;
    const secondCiphertextOffset = secondNonceOffset + 12;
    const secondPlaintext = encoder.encode('bbbb');
    const aad = concat([
      new TextEncoder().encode('PSDB1'),
      u32(1),
      encoder.encode(canonicalJson({ archiveId: input.archiveId, type: 'records', index: 1, plaintextLength: 4 })),
    ]);
    const cryptoKey = await crypto.subtle.importKey('raw', key, 'AES-GCM', false, ['encrypt']);
    const ciphertext = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: 'AES-GCM', iv: firstNonce, additionalData: aad, tagLength: 128 },
        cryptoKey,
        secondPlaintext,
      ),
    );
    container.set(firstNonce, secondNonceOffset);
    container.set(ciphertext, secondCiphertextOffset);
    expect(secondLength).toBe(14 + secondTypeLength + 12 + ciphertext.byteLength);

    await expect(decodeArchive(container, key)).rejects.toThrow(/nonce/i);
  });

  it('rejects sparse arrays instead of silently dropping holes', () => {
    expect(() => canonicalJson(new Array(2))).toThrow(/sparse/i);
  });

  it('rejects circular objects', () => {
    const value: Record<string, unknown> = {};
    value.self = value;
    expect(() => canonicalJson(value)).toThrow(/circular/i);
  });

  it('rejects symbol-keyed properties instead of silently dropping them', () => {
    expect(() => canonicalJson({ [Symbol('hidden')]: 1 })).toThrow(/symbol/i);
  });

  it('enforces canonicalization depth limits', () => {
    expect(() => canonicalJson({ a: { b: 1 } }, { maxDepth: 1 })).toThrow(/depth/i);
  });

  it('rejects invalid archive limits', async () => {
    await expect(encodeArchive({ ...fixture(), maxFrameBytes: Number.NaN })).rejects.toThrow(/maxFrameBytes/);
    await expect(decodeArchive(new Uint8Array(), key, { maxFrames: Number.POSITIVE_INFINITY })).rejects.toThrow(/maxFrames/);
  });
});

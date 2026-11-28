import { describe, expect, it } from 'vitest';
import { decodePassphraseEnvelope, encodePassphraseEnvelope, createPassphraseEnvelope } from './crypto';
import { encodeEnvelopeFilePrefix, readEnvelopeFilePrefix } from './envelope-file';
import type { ArchiveSource } from './stream';

const encoder = new TextEncoder();
class MemorySource implements ArchiveSource {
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

describe('self-contained archive envelope prefix', () => {
  it('stores the wrapped envelope before the encrypted archive and restores it without a database row', async () => {
    const created = await createPassphraseEnvelope('correct horse battery staple', { profile: { N: 1024, r: 8, p: 1, dkLen: 32 } });
    const prefix = encodeEnvelopeFilePrefix(encodePassphraseEnvelope(created.envelope));
    const archive = encoder.encode('encrypted-archive-bytes');
    const combined = new Uint8Array(prefix.length + archive.length);
    combined.set(prefix);
    combined.set(archive, prefix.length);
    const source = new MemorySource(combined);

    const restored = await readEnvelopeFilePrefix(source);
    expect(decodePassphraseEnvelope(restored.envelope).wrappedMasterKey).toEqual(created.envelope.wrappedMasterKey);
    const remaining = new Uint8Array(archive.length);
    let offset = 0;
    while (offset < remaining.length) {
      const chunk = await source.read(remaining.length - offset);
      if (!chunk) throw new Error('truncated');
      remaining.set(chunk, offset);
      offset += chunk.length;
    }
    expect(new TextDecoder().decode(remaining)).toBe('encrypted-archive-bytes');
  });

  it('rejects a missing or truncated prefix', async () => {
    await expect(readEnvelopeFilePrefix(new MemorySource(encoder.encode('wrong')))).rejects.toThrow();
    const created = await createPassphraseEnvelope('correct horse battery staple', { profile: { N: 1024, r: 8, p: 1, dkLen: 32 } });
    const prefix = encodeEnvelopeFilePrefix(encodePassphraseEnvelope(created.envelope));
    await expect(readEnvelopeFilePrefix(new MemorySource(prefix.slice(0, -1)))).rejects.toThrow();
  });
});

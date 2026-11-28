import { describe, expect, it } from 'vitest';
import {
  createPassphraseEnvelope,
  decodePassphraseEnvelope,
  deriveArchiveKey,
  deriveSecretKey,
  encodePassphraseEnvelope,
  unwrapPassphraseEnvelope,
} from './crypto';

const TEST_PROFILE = { N: 1024, r: 8, p: 1, dkLen: 32 } as const;
const PASSPHRASE = 'correct horse battery staple';

describe('passphrase archive envelope', () => {
  it('creates and unwraps a random master key', async () => {
    const created = await createPassphraseEnvelope(PASSPHRASE, { profile: TEST_PROFILE });

    expect(created.masterKey).toHaveLength(32);
    const unwrapped = await unwrapPassphraseEnvelope(PASSPHRASE, created.envelope);
    expect(unwrapped.masterKey).toEqual(created.masterKey);
  });

  it('rejects a wrong passphrase', async () => {
    const created = await createPassphraseEnvelope(PASSPHRASE, { profile: TEST_PROFILE });

    await expect(unwrapPassphraseEnvelope('wrong passphrase entirely', created.envelope)).rejects.toThrow();
  });

  it('rejects a tampered wrapped master key', async () => {
    const created = await createPassphraseEnvelope(PASSPHRASE, { profile: TEST_PROFILE });
    created.envelope.wrappedMasterKey[created.envelope.wrappedMasterKey.length - 1] ^= 0xff;

    await expect(unwrapPassphraseEnvelope(PASSPHRASE, created.envelope)).rejects.toThrow();
  });

  it('derives independent payload and secret keys', async () => {
    const created = await createPassphraseEnvelope(PASSPHRASE, { profile: TEST_PROFILE });
    const payload = await deriveArchiveKey(created.masterKey, 'archive-1');
    const secret = await deriveSecretKey(created.masterKey, 'archive-1');

    expect(payload).not.toEqual(secret);
    expect(payload).toEqual(await deriveArchiveKey(created.masterKey, 'archive-1'));
  });

  it('serializes and restores an envelope without key material leakage', async () => {
    const created = await createPassphraseEnvelope(PASSPHRASE, { profile: TEST_PROFILE });
    const encoded = encodePassphraseEnvelope(created.envelope);
    const decoded = decodePassphraseEnvelope(encoded);

    expect(encoded).not.toContain(PASSPHRASE);
    expect(encoded.wrappedMasterKey).toMatch(/^[0-9a-f]+$/);
    const unwrapped = await unwrapPassphraseEnvelope(PASSPHRASE, decoded);
    expect(unwrapped.masterKey).toEqual(created.masterKey);
  });

  it('rejects weak or blank passphrases', async () => {
    await expect(createPassphraseEnvelope('short', { profile: TEST_PROFILE })).rejects.toThrow(/passphrase/i);
    await expect(createPassphraseEnvelope('              ', { profile: TEST_PROFILE })).rejects.toThrow(/passphrase/i);
  });

  it('rejects unsupported envelope versions and KDF names', async () => {
    const created = await createPassphraseEnvelope(PASSPHRASE, { profile: TEST_PROFILE });
    const encoded = encodePassphraseEnvelope(created.envelope);

    expect(() => decodePassphraseEnvelope({ ...encoded, version: 2 })).toThrow(/version/i);
    expect(() => decodePassphraseEnvelope({ ...encoded, kdf: 'pbkdf2' })).toThrow(/kdf/i);
  });
});

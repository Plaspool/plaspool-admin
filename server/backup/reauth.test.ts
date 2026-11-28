import { describe, expect, it } from 'vitest';
import { createInMemoryReauthStore, verifyReauthChallenge } from './reauth';

const USER = 'owner-1';

describe('backup recent reauthentication', () => {
  it('verifies a code once and creates a bounded grant', async () => {
    const store = createInMemoryReauthStore();
    const challenge = await store.createChallenge(USER, 1_000, 100);

    const grant = await verifyReauthChallenge(store, USER, challenge.code, 1_010);
    expect(grant.userId).toBe(USER);
    expect(grant.expiresAt).toBe(1_510);
    await expect(verifyReauthChallenge(store, USER, challenge.code, 1_011)).rejects.toThrow();
  });

  it('rejects wrong codes and locks after five attempts', async () => {
    const store = createInMemoryReauthStore();
    const challenge = await store.createChallenge(USER, 1_000, 100);

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(verifyReauthChallenge(store, USER, '000000', 1_010 + attempt)).rejects.toThrow();
    }
    await expect(verifyReauthChallenge(store, USER, challenge.code, 1_020)).rejects.toThrow(/attempt/i);
  });

  it('rejects expired challenges', async () => {
    const store = createInMemoryReauthStore();
    const challenge = await store.createChallenge(USER, 1_000, 10);

    await expect(verifyReauthChallenge(store, USER, challenge.code, 1_011)).rejects.toThrow(/expired/i);
  });

  it('never stores the plaintext code', async () => {
    const store = createInMemoryReauthStore();
    const challenge = await store.createChallenge(USER, 1_000, 100);
    const stored = store.snapshot();
    expect(stored).not.toBeNull();
    if (!stored) throw new Error('challenge missing');
    expect(stored.codeHash).not.toBe(challenge.code);
    expect(JSON.stringify(stored)).not.toContain(challenge.code);
  });
});

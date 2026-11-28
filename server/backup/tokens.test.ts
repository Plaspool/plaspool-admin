import { describe, expect, it } from 'vitest';
import { mintDownloadToken, verifyDownloadToken } from './tokens';

const payload = {
  jobId: '11111111-1111-4111-8111-111111111111',
  artifactId: '22222222-2222-4222-8222-222222222222',
  action: 'download' as const,
  expiresAt: 1_000,
};

describe('backup download tokens', () => {
  it('mints opaque tokens and stores only a hash', () => {
    const first = mintDownloadToken(payload);
    const second = mintDownloadToken(payload);

    expect(first.token).not.toBe(second.token);
    expect(first.tokenHash).toMatch(/^[0-9a-f]{64}$/);
    expect(first.tokenHash).not.toContain(first.token);
    expect(verifyDownloadToken(first.token, payload)).toBe(true);
  });

  it('binds the token to job, artifact, action, and expiry', () => {
    const { token } = mintDownloadToken(payload);

    expect(verifyDownloadToken(token, { ...payload, jobId: 'other' })).toBe(false);
    expect(verifyDownloadToken(token, { ...payload, artifactId: 'other' })).toBe(false);
    expect(verifyDownloadToken(token, { ...payload, action: 'resend' as 'download' })).toBe(false);
    expect(verifyDownloadToken(token, { ...payload, expiresAt: 999 })).toBe(false);
  });

  it('rejects malformed tokens', () => {
    expect(verifyDownloadToken('not-a-token', payload)).toBe(false);
    expect(verifyDownloadToken('a.b.c', payload)).toBe(false);
  });
});

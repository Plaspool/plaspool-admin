import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { resendMailer } from './resend';
import { resetEnvCacheForTests } from '../env';

const originalFetch = globalThis.fetch;

beforeEach(() => {
  process.env.RESEND_API_KEY = 're_test';
  process.env.MAIL_FROM = 'PlaSpool <no-reply@plaspool.com>';
  process.env.SESSION_SECRET = 'test-session-secret-at-least-32-characters';
  process.env.APP_ORIGINS = 'http://localhost:5173';
  resetEnvCacheForTests();
});

afterEach(() => {
  globalThis.fetch = originalFetch;
  resetEnvCacheForTests();
});

describe('Resend detailed delivery', () => {
  it('sends an idempotency key and returns the provider message ID', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ id: 'msg-1' }), { status: 200 }));
    globalThis.fetch = fetchMock as typeof fetch;
    const mailer = resendMailer();

    const result = await mailer.sendDetailed!({
      to: 'owner@test.local',
      subject: 'Backup ready',
      text: 'Download',
      html: '<p>Download</p>',
    }, { idempotencyKey: 'delivery-1' });

    expect(result).toEqual({ providerMessageId: 'msg-1', status: 'accepted' });
    const init = (fetchMock.mock.calls[0] as unknown as [unknown, RequestInit])[1];
    const headers = new Headers(init.headers);
    expect(headers.get('idempotency-key')).toBe('delivery-1');
    expect(init.signal).toBeInstanceOf(AbortSignal);
  });

  it('never includes the provider error body in the thrown error', async () => {
    globalThis.fetch = vi.fn(async () => new Response('secret provider response', { status: 500 })) as typeof fetch;
    const mailer = resendMailer();

    await expect(mailer.sendDetailed!({
      to: 'owner@test.local', subject: 'Backup ready', text: 'Download', html: '<p>Download</p>',
    }, { idempotencyKey: 'delivery-2' })).rejects.toThrow('HTTP 500');
  });
});

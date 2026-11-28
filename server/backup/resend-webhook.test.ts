import { describe, expect, it } from 'vitest';
import { Webhook } from 'svix';
import { deliveryStatusForResendEvent, verifyResendWebhook } from './resend-webhook';

const secret = `whsec_${Buffer.from('test-secret-with-enough-bytes').toString('base64')}`;

describe('Resend webhook verification', () => {
  it('verifies a signed event and extracts the provider message ID', () => {
    const webhook = new Webhook(secret);
    const payload = JSON.stringify({ type: 'email.delivered', data: { email_id: 'msg-1' } });
    const id = 'evt_1';
    const timestamp = new Date();
    const signature = webhook.sign(id, timestamp, payload);

    const event = verifyResendWebhook(payload, {
      'svix-id': id,
      'svix-timestamp': String(Math.floor(timestamp.getTime() / 1000)),
      'svix-signature': signature,
    }, secret);

    expect(event).toMatchObject({ type: 'email.delivered', providerMessageId: 'msg-1' });
    expect(deliveryStatusForResendEvent(event.type)).toBe('delivered');
  });

  it('rejects an invalid signature', () => {
    expect(() => verifyResendWebhook('{}', {
      'svix-id': 'evt_1',
      'svix-timestamp': '1',
      'svix-signature': 'invalid',
    }, secret)).toThrow();
  });

  it('maps bounced events and ignores unrelated event types', () => {
    expect(deliveryStatusForResendEvent('email.bounced')).toBe('bounced');
    expect(deliveryStatusForResendEvent('email.sent')).toBeNull();
  });
});

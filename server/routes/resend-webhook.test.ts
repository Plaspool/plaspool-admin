import { describe, expect, it } from 'vitest';
import { Hono } from 'hono';
import { Webhook } from 'svix';
import { createResendWebhookRoutes } from './resend-webhook';
import { createInMemoryDeliveryStore } from '../backup/delivery';
import type { BackupAuditSink } from '../backup/audit';

const secret = `whsec_${Buffer.from('test-secret-with-enough-bytes').toString('base64')}`;

function setup() {
  const deliveries = createInMemoryDeliveryStore();
  const audit: BackupAuditSink = { async record() {} };
  const app = new Hono();
  app.route('/api/webhooks/resend', createResendWebhookRoutes({ deliveryStore: deliveries, audit, secret, clock: () => 100 }));
  return { app, deliveries };
}

describe('Resend webhook route', () => {
  it('marks a signed delivered event without requiring an Origin or session', async () => {
    const { app, deliveries } = await setup();
    const record = await deliveries.createOrGet({ jobId: 'job-1', artifactId: 'artifact-1', idempotencyKey: 'delivery-1', now: 1 });
    await deliveries.mark({ id: record.id, status: 'accepted', providerMessageId: 'msg-1', now: 2 });
    const payload = JSON.stringify({ id: 'evt-1', type: 'email.delivered', data: { email_id: 'msg-1' } });
    const timestamp = new Date();
    const signature = new Webhook(secret).sign('evt-1', timestamp, payload);

    const response = await app.request('/api/webhooks/resend', {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'svix-id': 'evt-1',
        'svix-timestamp': String(Math.floor(timestamp.getTime() / 1000)),
        'svix-signature': signature,
      },
      body: payload,
    });

    expect(response.status).toBe(200);
    expect((await deliveries.get('delivery-1'))?.status).toBe('delivered');
  });

  it('rejects an invalid signature', async () => {
    const { app } = await setup();
    const response = await app.request('/api/webhooks/resend', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'svix-id': 'evt-1', 'svix-timestamp': '1', 'svix-signature': 'bad' },
      body: '{}',
    });
    expect(response.status).toBe(400);
  });
});

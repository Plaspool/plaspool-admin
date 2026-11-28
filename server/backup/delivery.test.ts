import { describe, expect, it } from 'vitest';
import { createInMemoryDeliveryStore, deliverBackupEmail } from './delivery';
import type { Mailer } from '../mail/port';

function mailer(receipt: { providerMessageId: string; status: 'accepted' } | Error): Mailer {
  return {
    async send() {},
    async sendDetailed() {
      if (receipt instanceof Error) throw receipt;
      return receipt;
    },
  };
}

const message = { to: 'owner@test.local', subject: 'Backup ready', text: 'Download', html: '<p>Download</p>' };

describe('backup email delivery state', () => {
  it('persists accepted delivery and provider message id', async () => {
    const store = createInMemoryDeliveryStore();
    const record = await deliverBackupEmail({
      store,
      mailer: mailer({ providerMessageId: 'msg-1', status: 'accepted' }),
      jobId: 'job-1',
      artifactId: 'artifact-1',
      message,
      idempotencyKey: 'delivery-1',
    });

    expect(record).toMatchObject({ status: 'accepted', providerMessageId: 'msg-1', attempts: 1 });
    expect((await store.get('delivery-1'))?.status).toBe('accepted');
  });

  it('does not resend an already accepted idempotent delivery', async () => {
    const store = createInMemoryDeliveryStore();
    let sends = 0;
    const transport: Mailer = {
      async send() {},
      async sendDetailed() { sends += 1; return { providerMessageId: 'msg-1', status: 'accepted' }; },
    };

    await deliverBackupEmail({ store, mailer: transport, jobId: 'job-1', artifactId: 'artifact-1', message, idempotencyKey: 'delivery-1' });
    await deliverBackupEmail({ store, mailer: transport, jobId: 'job-1', artifactId: 'artifact-1', message, idempotencyKey: 'delivery-1' });

    expect(sends).toBe(1);
  });

  it('records transport failure without deleting the artifact job', async () => {
    const store = createInMemoryDeliveryStore();

    await expect(deliverBackupEmail({
      store,
      mailer: mailer(new Error('transport failed')),
      jobId: 'job-1',
      artifactId: 'artifact-1',
      message,
      idempotencyKey: 'delivery-2',
    })).rejects.toThrow('transport failed');

    expect(await store.get('delivery-2')).toMatchObject({ status: 'failed', attempts: 1, lastError: 'mail_delivery_failed' });
  });
});

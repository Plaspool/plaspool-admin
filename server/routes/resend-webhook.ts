import { Hono } from 'hono';
import { getEnv } from '../env';
import type { BackupAuditSink } from '../backup/audit';
import type { DeliveryStore } from '../backup/delivery';
import { deliveryStatusForResendEvent, verifyResendWebhook } from '../backup/resend-webhook';

export interface ResendWebhookDeps {
  deliveryStore: DeliveryStore;
  audit: BackupAuditSink;
  secret?: string;
  clock?: () => number;
}

export function createResendWebhookRoutes(deps: ResendWebhookDeps): Hono {
  const routes = new Hono();
  routes.post('/', async (c) => {
    const secret = deps.secret ?? getEnv().RESEND_WEBHOOK_SECRET;
    if (!secret) return c.json({ error: 'not_implemented', feature: 'resend-webhook' }, 501);
    const payload = await c.req.text();
    const headers: Record<string, string> = {};
    for (const [name, value] of Object.entries(c.req.header())) headers[name.toLowerCase()] = value;
    let event;
    try {
      event = verifyResendWebhook(payload, headers, secret);
    } catch {
      return c.json({ error: 'bad_request', detail: 'webhook_signature' }, 400);
    }
    const status = deliveryStatusForResendEvent(event.type);
    if (!status) return c.json({ ok: true, ignored: true });
    const fresh = await deps.deliveryStore.recordWebhookEvent(event.id, (deps.clock ?? Date.now)());
    if (!fresh) return c.json({ ok: true, duplicate: true });
    const record = await deps.deliveryStore.markByProviderMessageId({
      providerMessageId: event.providerMessageId,
      status,
      now: (deps.clock ?? Date.now)(),
    });
    await deps.audit.record({
      action: 'backup.delivery.webhook',
      jobId: record?.jobId ?? null,
      artifactId: record?.artifactId ?? null,
      metadata: { eventId: event.id, eventType: event.type, status },
    });
    return c.json({ ok: true });
  });
  return routes;
}

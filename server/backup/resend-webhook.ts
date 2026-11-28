import { Webhook } from 'svix';
import type { DeliveryStatus } from './delivery';

export interface ResendWebhookEvent {
  id: string;
  type: string;
  providerMessageId: string;
}

export function verifyResendWebhook(
  payload: string,
  headers: Record<string, string>,
  secret: string,
): ResendWebhookEvent {
  const webhook = new Webhook(secret);
  webhook.verify(payload, headers);
  const event = JSON.parse(payload) as { id?: unknown; type?: unknown; data?: { email_id?: unknown } };
  const id = typeof event.id === 'string' ? event.id : headers['svix-id'];
  const providerMessageId = event.data?.email_id;
  if (!id || typeof event.type !== 'string' || typeof providerMessageId !== 'string') {
    throw new Error('Resend webhook event is incomplete');
  }
  return { id, type: event.type, providerMessageId };
}

export function deliveryStatusForResendEvent(type: string): DeliveryStatus | null {
  if (type === 'email.delivered') return 'delivered';
  if (type === 'email.bounced' || type === 'email.complained') return 'bounced';
  if (type === 'email.failed') return 'failed';
  return null;
}

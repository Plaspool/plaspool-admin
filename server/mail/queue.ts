import { randomUUID } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { z } from 'zod';
import { resendMailer } from './resend';
import {
  EMAIL_ATTEMPT_LIMIT,
  INTENT_COLUMNS as SHOP_INTENT_COLUMNS,
  rowToIntent as rowToShopIntent,
} from '../shop/orders/repo/emails';
import { portMailer } from '../shop/orders/mailer';
import {
  INTENT_COLUMNS as MARKETING_INTENT_COLUMNS,
  rowToIntent as rowToMarketingIntent,
  toMessage as marketingToMessage,
} from '../marketing/notify/mailer';
import { MARKETING_ATTEMPT_LIMIT } from '../marketing/notify/sweep';
import {
  finishBroadcast,
  getBroadcast,
  getPendingRecipient,
  markRecipientFailed,
  markRecipientSent,
  markRecipientSkipped,
} from '../email/repo';
import { renderMessage } from '../email/send';
import { needsBasket as templateNeedsBasket } from '../email/render';
import { basketFor } from '../shop/admin/prospects';
import type { Db } from '../db/client';
import type { EmailQueueJob, Mailer } from './port';

export interface EmailQueueBinding {
  send(body: EmailQueueJob): Promise<void>;
}

export interface EmailQueueMessage {
  readonly id: string;
  readonly body: unknown;
  readonly attempts: number;
  ack(): void;
  retry(): void;
}

export interface EmailMessageBatch {
  readonly queue: string;
  readonly messages: readonly EmailQueueMessage[];
}

const directJobSchema = z.object({
  kind: z.literal('direct'),
  id: z.string().min(1),
  to: z.string().min(1),
  subject: z.string(),
  text: z.string(),
  html: z.string(),
  idempotencyKey: z.string().min(1).optional(),
});

const shopOrderIntentJobSchema = z.object({
  kind: z.literal('shop_order_intent'),
  intentId: z.string().min(1),
});

const marketingIntentJobSchema = z.object({
  kind: z.literal('marketing_intent'),
  intentId: z.string().min(1),
});

const broadcastRecipientJobSchema = z.object({
  kind: z.literal('broadcast_recipient'),
  recipientId: z.string().min(1),
  broadcastId: z.string().min(1),
  origin: z.string().min(1),
});

export const emailQueueJobSchema = z.discriminatedUnion('kind', [
  directJobSchema,
  shopOrderIntentJobSchema,
  marketingIntentJobSchema,
  broadcastRecipientJobSchema,
]);

export function queuedMailer(queue: EmailQueueBinding): Mailer {
  const direct = resendMailer();
  return {
    assertConfigured() {
      direct.assertConfigured?.();
    },

    async send(msg) {
      await queue.send({
        kind: 'direct',
        id: randomUUID(),
        to: msg.to,
        subject: msg.subject,
        text: msg.text,
        html: msg.html,
        ...(msg.idempotencyKey ? { idempotencyKey: msg.idempotencyKey } : {}),
      });
    },

    async enqueue(job) {
      await queue.send(job);
    },
  };
}

function errorDetail(err: unknown, fallback: string): string {
  return (err instanceof Error ? err.message : fallback).slice(0, 500);
}

async function deliverShopOrderIntent(
  db: Db,
  transport: Mailer,
  intentId: string,
): Promise<void> {
  const res = await db.execute(sql`
    SELECT ${SHOP_INTENT_COLUMNS} FROM shop_order_email_intents
     WHERE id = ${intentId} AND sent_at IS NULL AND dismissed_at IS NULL`);
  const row = res.rows[0];
  if (!row) return;

  const intent = rowToShopIntent(row);
  try {
    await portMailer(transport).send({
      to: intent.to,
      subject: intent.subject,
      body: intent.body,
      html: intent.html,
      idempotencyKey: `shop-order-intent:${intent.id}`,
    });
    await db.execute(sql`
      UPDATE shop_order_email_intents
         SET sent_at = ${Date.now()}, last_error = NULL
       WHERE id = ${intent.id} AND sent_at IS NULL`);
  } catch (err: unknown) {
    const detail = errorDetail(err, 'send failed');
    await db.execute(sql`
      UPDATE shop_order_email_intents SET last_error = ${detail} WHERE id = ${intent.id}`);
    throw err;
  }
}

async function deliverMarketingIntent(
  db: Db,
  transport: Mailer,
  intentId: string,
): Promise<void> {
  const res = await db.execute(sql`
    SELECT ${MARKETING_INTENT_COLUMNS} FROM marketing_email_intents
     WHERE id = ${intentId} AND sent_at IS NULL`);
  const row = res.rows[0];
  if (!row) return;

  const intent = rowToMarketingIntent(row);
  try {
    await transport.send({
      ...marketingToMessage(intent),
      idempotencyKey: `marketing-intent:${intent.id}`,
    });
    await db.execute(sql`
      UPDATE marketing_email_intents
         SET sent_at = ${Date.now()}, last_error = NULL
       WHERE id = ${intent.id} AND sent_at IS NULL`);
  } catch (err: unknown) {
    const detail = errorDetail(err, 'send failed');
    await db.execute(sql`
      UPDATE marketing_email_intents SET last_error = ${detail} WHERE id = ${intent.id}`);
    throw err;
  }
}

async function deliverBroadcastRecipient(
  db: Db,
  transport: Mailer,
  recipientId: string,
  broadcastId: string,
  origin: string,
): Promise<void> {
  const broadcast = await getBroadcast(db, broadcastId);
  if (!broadcast) return;

  const candidate = await getPendingRecipient(db, recipientId, broadcastId);
  if (!candidate) return;

  const now = Date.now();
  if (candidate.unsubscribedAt !== null) {
    await markRecipientFailed(db, candidate.id, broadcastId, 'unsubscribed', true);
    await finishBroadcast(db, broadcastId, now);
    return;
  }

  const needsBasket =
    templateNeedsBasket(broadcast.subject) ||
    templateNeedsBasket(broadcast.html) ||
    templateNeedsBasket(broadcast.text);

  let basket = null;
  if (needsBasket) {
    try {
      basket = await basketFor(db, candidate.email);
    } catch (err: unknown) {
      const detail = errorDetail(err, 'basket lookup failed');
      await markRecipientFailed(db, candidate.id, broadcastId, detail, false);
      throw err;
    }
    if (basket === null || basket.lines.length === 0) {
      await markRecipientSkipped(db, candidate.id, broadcastId, 'basket_empty');
      await finishBroadcast(db, broadcastId, now);
      return;
    }
  }

  try {
    await transport.send({
      ...renderMessage(broadcast, candidate, origin, basket),
      idempotencyKey: `broadcast-recipient:${candidate.id}`,
    });
    await markRecipientSent(db, candidate.id, broadcastId, now);
    await finishBroadcast(db, broadcastId, now);
  } catch (err: unknown) {
    const detail = errorDetail(err, 'send failed');
    await markRecipientFailed(db, candidate.id, broadcastId, detail, false);
    throw err;
  }
}

async function handleDlqJob(db: Db, job: EmailQueueJob, attempts: number): Promise<void> {
  if (job.kind === 'shop_order_intent') {
    await db.execute(sql`
      UPDATE shop_order_email_intents
         SET attempts = GREATEST(attempts, ${EMAIL_ATTEMPT_LIMIT}),
             last_error = COALESCE(last_error, 'dlq: delivery exhausted')
       WHERE id = ${job.intentId} AND sent_at IS NULL`);
  } else if (job.kind === 'marketing_intent') {
    await db.execute(sql`
      UPDATE marketing_email_intents
         SET attempts = GREATEST(attempts, ${MARKETING_ATTEMPT_LIMIT}),
             last_error = COALESCE(last_error, 'dlq: delivery exhausted')
       WHERE id = ${job.intentId} AND sent_at IS NULL`);
  } else if (job.kind === 'broadcast_recipient') {
    await markRecipientFailed(
      db,
      job.recipientId,
      job.broadcastId,
      'dlq: delivery exhausted',
      true,
    );
    await finishBroadcast(db, job.broadcastId, Date.now());
  }

  console.error(
    JSON.stringify({
      event: 'email_dlq',
      kind: job.kind,
      ref:
        job.kind === 'direct'
          ? job.id
          : job.kind === 'broadcast_recipient'
            ? job.recipientId
            : job.intentId,
      attempts,
    }),
  );
}

export async function handleEmailQueueBatch(
  batch: EmailMessageBatch,
  db: Db,
  transport: Mailer = resendMailer(),
): Promise<void> {
  const isDlq = batch.queue.endsWith('-dlq');

  for (const message of batch.messages) {
    const parsed = emailQueueJobSchema.safeParse(message.body);
    if (!parsed.success) {
      console.error(
        JSON.stringify({
          event: 'email_queue_invalid',
          queue: batch.queue,
          messageId: message.id,
        }),
      );
      message.ack();
      continue;
    }

    const job = parsed.data;
    if (isDlq) {
      try {
        await handleDlqJob(db, job, message.attempts);
      } catch (err: unknown) {
        console.error(
          JSON.stringify({
            event: 'email_dlq_record_error',
            kind: job.kind,
            messageId: message.id,
            error: errorDetail(err, 'dlq handler failed'),
          }),
        );
      }
      message.ack();
      continue;
    }

    try {
      if (job.kind === 'direct') {
        await transport.send({
          to: job.to,
          subject: job.subject,
          text: job.text,
          html: job.html,
          idempotencyKey: job.idempotencyKey ?? `direct:${job.id}`,
        });
      } else if (job.kind === 'shop_order_intent') {
        await deliverShopOrderIntent(db, transport, job.intentId);
      } else if (job.kind === 'marketing_intent') {
        await deliverMarketingIntent(db, transport, job.intentId);
      } else {
        await deliverBroadcastRecipient(
          db,
          transport,
          job.recipientId,
          job.broadcastId,
          job.origin,
        );
      }
      message.ack();
    } catch (err: unknown) {
      console.error(
        JSON.stringify({
          event: 'email_queue_retry',
          kind: job.kind,
          messageId: message.id,
          attempts: message.attempts,
          error: errorDetail(err, 'send failed'),
        }),
      );
      message.retry();
    }
  }
}

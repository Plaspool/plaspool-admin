import { createApp } from '../server/index';
import { createDb } from '../server/db/client';
import { registerCsvMailer } from '../server/shop/catalog/csv';
import { revalidateChangedSince, runWithWaitUntil } from '../server/shop/catalog/revalidate';
import {
  handleEmailQueueBatch,
  queuedMailer,
  type EmailMessageBatch,
  type EmailQueueBinding,
} from '../server/mail/queue';
import type { Hono } from 'hono';
import type { AppEnv } from '../server/app-env';

interface Hyperdrive {
  connectionString: string;
}

interface WorkerExecutionContext {
  waitUntil(promise: Promise<unknown>): void;
}

export interface WorkerEnv {
  HYPERDRIVE: Hyperdrive;
  ASSETS: { fetch: (request: Request) => Promise<Response> };
  EMAIL_QUEUE?: EmailQueueBinding;
  APP_ORIGINS?: string;
  CRON_SECRET?: string;
  REVALIDATE_SECRET?: string;
}

interface ScheduledEvent {
  cron: string;
  scheduledTime: number;
}

const CRON_PATHS: readonly string[] = [
  '/api/shop/admin/cart/maintenance',
  '/api/shop/admin/sweep',
  '/api/admin/email/drain',
  '/api/marketing/sweep',
];

/** A little over the cron's five minutes, so nothing falls between two runs. */
const CHANGED_WINDOW_MS = 330_000;

function prepareEnv(env: WorkerEnv): void {
  /* workerd populates `process.env` from text bindings only on some runtimes, and
     never from `.dev.vars` secrets, so the bindings are copied here explicitly.
     `server/env.ts` reads `process.env`, and it is the one module every route
     reaches for configuration. */
  for (const key of Object.getOwnPropertyNames(env)) {
    const value = (env as unknown as Record<string, unknown>)[key];
    if (typeof value === 'string') process.env[key] = value;
  }
  if (!process.env.DATABASE_URL) {
    process.env.DATABASE_URL = env.HYPERDRIVE.connectionString;
  }
}

let built: Hono<AppEnv> | null = null;

function getApp(env: WorkerEnv): Hono<AppEnv> {
  if (built) return built;
  const mailer = env.EMAIL_QUEUE ? queuedMailer(env.EMAIL_QUEUE) : undefined;
  if (mailer) registerCsvMailer(mailer);
  return (built = createApp({
    dbFor: (c) => createDb((c.env as unknown as WorkerEnv).HYPERDRIVE.connectionString),
    mailer,
  }));
}

function cronHeaders(env: WorkerEnv): Record<string, string> {
  const secret = env.CRON_SECRET ?? process.env.CRON_SECRET ?? '';
  return secret ? { authorization: `Bearer ${secret}` } : {};
}

export default {
  async fetch(
    request: Request,
    env: WorkerEnv,
    ctx?: WorkerExecutionContext,
  ): Promise<Response> {
    prepareEnv(env);
    const run = () => getApp(env).fetch(request, env, ctx as never);
    return ctx ? runWithWaitUntil((promise) => ctx.waitUntil(promise), run) : run();
  },

  async scheduled(
    event: ScheduledEvent,
    env: WorkerEnv,
    ctx?: WorkerExecutionContext,
  ): Promise<void> {
    prepareEnv(env);
    const app = getApp(env);
    const headers = cronHeaders(env);
    const dispatch = async () => {
      for (const path of CRON_PATHS) {
        const response = await app.fetch(
          new Request(`https://cron.internal${path}`, { headers }),
          env,
          ctx as never,
        );
        await response.body?.cancel().catch(() => {});
        console.log(
          JSON.stringify({
            cron: path,
            expression: event.cron,
            scheduledTime: event.scheduledTime,
            status: response.status,
          }),
        );
      }
      const db = createDb(env.HYPERDRIVE.connectionString);
      await revalidateChangedSince(db, event.scheduledTime - CHANGED_WINDOW_MS, Date.now()).catch((err: unknown) =>
        console.warn(JSON.stringify({ cron: 'revalidate', error: err instanceof Error ? err.name : typeof err })),
      );
    };
    if (ctx) {
      await runWithWaitUntil((promise) => ctx.waitUntil(promise), dispatch);
    } else {
      await dispatch();
    }
  },

  async queue(batch: EmailMessageBatch, env: WorkerEnv): Promise<void> {
    prepareEnv(env);
    const db = createDb(env.HYPERDRIVE.connectionString);
    await handleEmailQueueBatch(batch, db);
  },
};

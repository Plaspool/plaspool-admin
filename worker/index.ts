import { createApp } from '../server/index';
import { createDb } from '../server/db/client';
import type { Hono } from 'hono';
import type { AppEnv } from '../server/app-env';

interface Hyperdrive {
  connectionString: string;
}

export interface WorkerEnv {
  HYPERDRIVE: Hyperdrive;
  ASSETS: { fetch: (request: Request) => Promise<Response> };
  APP_ORIGINS?: string;
  CRON_SECRET?: string;
}

interface ScheduledEvent {
  cron: string;
  scheduledTime: number;
}

const CRON_PATHS: readonly string[] = [
  '/api/shop/admin/cart/maintenance',
  '/api/admin/email/drain',
];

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

function getApp(): Hono<AppEnv> {
  if (built) return built;
  return (built = createApp({
    dbFor: (c) => createDb((c.env as unknown as WorkerEnv).HYPERDRIVE.connectionString),
  }));
}

function cronHeaders(env: WorkerEnv): Record<string, string> {
  const secret = env.CRON_SECRET ?? process.env.CRON_SECRET ?? '';
  return secret ? { authorization: `Bearer ${secret}` } : {};
}

export default {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    prepareEnv(env);
    return getApp().fetch(request, env);
  },

  async scheduled(event: ScheduledEvent, env: WorkerEnv): Promise<void> {
    prepareEnv(env);
    const app = getApp();
    const headers = cronHeaders(env);
    for (const path of CRON_PATHS) {
      const response = await app.fetch(
        new Request(`https://cron.internal${path}`, { headers }),
        env,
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
  },
};

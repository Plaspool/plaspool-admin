import { z } from 'zod';

/**
 * Validated environment, read lazily.
 *
 * `getEnv()` and not `export const env`: a module-scope const evaluates at
 * import time, which breaks any test that sets process.env in a setup file
 * and turns a missing variable into a confusing import-time crash.
 */
const Schema = z
  .object({
    DB_BACKEND: z.enum(['postgres', 'mongo']).default('postgres'),
    DATABASE_URL: z.string().trim().default(''),
    DATABASE_URL_DIRECT: z.string().trim().default(''),
  BACKUP_QUERY_TIMEOUT_MS: z.string().default('300000'),
    MONGODB_URI: z.string().trim().default(''),
    MONGODB_DB: z.string().trim().default(''),
    SESSION_SECRET: z.string().min(32),
  APP_ORIGINS: z.string().min(1), // comma-separated EXACT origins
  R2_ACCOUNT_ID: z.string().default(''),
  R2_BUCKET: z.string().default(''),
  R2_ACCESS_KEY_ID: z.string().default(''),
  R2_SECRET_ACCESS_KEY: z.string().default(''),
  R2_BACKUP_BUCKET: z.string().default(''),
  R2_BACKUP_ACCESS_KEY_ID: z.string().default(''),
  R2_BACKUP_SECRET_ACCESS_KEY: z.string().default(''),
  /*
   * Mail, for the password-reset flow. `.default('')` exactly like the R2 vars
   * above: a deployment with no mailer still boots and still serves everything
   * else — `POST /api/auth/forgot` is the only route that fails, and it fails
   * with a named 501 rather than taking the process down at import time.
   */
  RESEND_API_KEY: z.string().default(''),
  MAIL_FROM: z.string().default(''),
  RESEND_WEBHOOK_SECRET: z.string().default(''),
  /*
   * The storefront identity bridge (customer auth). `.default('')` for the same
   * reason as the mail vars: a deployment without it still boots and still
   * serves everything else — only `POST /api/shop/customer/session/exchange`
   * fails, with a named 501 rather than an import-time crash.
   */
  SHOP_AUTH_BRIDGE_SECRET: z.string().default(''),
  /*
   * Clerk, for the Google-sign-in bridge (admin auth). `.default('')` for the
   * same reason as everything above it: a deployment without Clerk still boots
   * and the password login carries the team — only the Clerk exchange answers
   * 501, and the sign-in screen never offers the button (the client half keys
   * off VITE_CLERK_PUBLISHABLE_KEY at build time).
   */
  CLERK_SECRET_KEY: z.string().default(''),
  /*
   * Web Push (migration 1040). `.default('')` for the reason every optional
   * variable above carries: a deployment without keys still boots and still
   * notifies — the email and the in-app bell are untouched, and only the buzz
   * on a closed phone is missing. `pushConfigured()` is the one place that
   * asks, so nothing else has to remember which of the three is the gate.
   *
   * VAPID_PUBLIC_KEY IS NOT A SECRET and is served to browsers by
   * `GET /api/shop/admin/push/key` — deliberately over the wire rather than as
   * a VITE_ variable, because those bake into the bundle at BUILD time and
   * would mean a redeploy before a newly-set key did anything.
   *
   * VAPID_SUBJECT is a `mailto:` the push services use to reach the sender.
   */
  VAPID_PUBLIC_KEY: z.string().default(''),
  VAPID_PRIVATE_KEY: z.string().default(''),
  VAPID_SUBJECT: z.string().default(''),
  NODE_ENV: z.string().default('development'),
}).superRefine((env, ctx) => {
  if (env.DB_BACKEND === 'mongo' && env.NODE_ENV === 'production') {
    ctx.addIssue({
      code: 'custom',
      path: ['DB_BACKEND'],
      message: 'DB_BACKEND=mongo is not available in production until Mongo repositories are complete',
    });
  }
  if (env.DB_BACKEND === 'postgres' && env.DATABASE_URL.length === 0) {
    ctx.addIssue({
      code: 'custom',
      path: ['DATABASE_URL'],
      message: 'DATABASE_URL is required when DB_BACKEND=postgres',
    });
  }

  if (env.DB_BACKEND === 'mongo') {
    if (env.MONGODB_URI.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['MONGODB_URI'],
        message: 'MONGODB_URI is required when DB_BACKEND=mongo',
      });
    }
    if (env.MONGODB_DB.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['MONGODB_DB'],
        message: 'MONGODB_DB is required when DB_BACKEND=mongo',
      });
    }
  }
});

export type Env = z.infer<typeof Schema>;

let cached: Env | null = null;

/**
 * FOR SUITES ONLY. A test that must run with a variable the worker's earlier
 * imports already cached without (the Clerk suite sets CLERK_SECRET_KEY)
 * clears the memo and lets the next `getEnv()` re-read `process.env`.
 * Production never calls this; the cache exists to keep the parse off the
 * request path, not to freeze configuration.
 */
export function resetEnvCacheForTests(): void {
  cached = null;
}

export function getEnv(): Env {
  if (cached) return cached;
  const parsed = Schema.safeParse(process.env);
  if (!parsed.success) {
    // Names only. The values are secrets and must never reach a log.
    throw new Error(
      `Invalid environment: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`,
    );
  }
  return (cached = parsed.data);
}

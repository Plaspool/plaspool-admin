import { z } from 'zod';

/**
 * Logistics' own environment, read lazily and validated here rather than in
 * server/env.ts, for the reason payments/config.ts gives: getEnv() throws when
 * anything declared is missing and runs on the boot path of the whole app. A
 * deployment with no courier must still serve everything else — it simply
 * reports both couriers as "not configured".
 *
 * Base URLs DEFAULT TO THE SANDBOXES. A forgotten variable can never book a
 * real courier or spend real money.
 */
export const FEZ_SANDBOX_URL = 'https://apisandbox.fezdelivery.co/v1';
export const FEZ_LIVE_URL = 'https://api.fezdelivery.co/v1';
export const TERMINAL_SANDBOX_URL = 'https://sandbox.terminal.africa/v1';
export const TERMINAL_LIVE_URL = 'https://api.terminal.africa/v1';
/**
 * ONE HOST FOR BOTH MODES, which is why Travella is the courier this file cannot
 * classify the way it classifies the other two. `environmentOf` compares a base
 * URL against a known live URL; Travella's test and live keys are both valid
 * against `api.travella.io`, and the sandbox is a property of the KEY, answered
 * as `mode` by `GET /wallet`. Measured 2026-12-17: `testApiKeyPrefix: "567c3f68"`
 * — there is no `test_`/`live_` prefix, so the key string cannot be classified
 * statically either. The adapter therefore learns the mode from the API and
 * `TRAVELLA_BASE_URL` exists only for a future host change.
 */
export const TRAVELLA_BASE_URL = 'https://api.travella.io/v1';
export const GIGL_SANDBOX_URL = 'https://dev-thirdpartynode.theagilitysystems.com';
export const GIGL_LIVE_URL = 'https://thirdpartynode.theagilitysystems.com';

/**
 * TRIMMED, NOT MERELY NON-BLANK, and that is a repair rather than a tidy-up.
 *
 * A credential pushed in from a shell or an env dump arrives with the line's
 * terminator still on it. In a JSON body that is invisible; in an HTTP header
 * value it is fatal — `fetch` rejects with `Invalid header value` before a
 * packet leaves, which the client reports as the provider being unreachable.
 * Measured against the live runtime: a value ending in `\n` never reaches Fez
 * at all, while the identical request with a clean value gets a 401 back.
 * No credential in either courier's API has meaningful surrounding whitespace,
 * so trimming cannot destroy a correct value and does rescue a pasted one.
 */
const blankToUndefined = (v: unknown) => {
  if (typeof v !== 'string') return v;
  const trimmed = v.trim();
  return trimmed === '' ? undefined : trimmed;
};
const opt = () => z.preprocess(blankToUndefined, z.string().min(1).optional());

const Schema = z.object({
  FEZ_USER_ID: opt(),
  FEZ_PASSWORD: opt(),
  FEZ_SECRET_KEY: opt(),
  FEZ_BASE_URL: opt(),
  TERMINAL_SECRET_KEY: opt(),
  TERMINAL_BASE_URL: opt(),
  TRAVELLA_API_KEY: opt(),
  TRAVELLA_WEBHOOK_SECRET: opt(),
  TRAVELLA_BASE_URL: opt(),
  /**
   * May Travella be quoted on the SHOPPER checkout path at all? Defaults OFF.
   *
   * Not a spend budget, because a per-day budget needs state that survives an
   * isolate and this process has none — and Travella charges ₦100 for a
   * SUCCESSFUL quote whether or not anyone books it, which turns a cold-start
   * storm into an invoice. So the gate is a boolean an operator flips once
   * staging has shown what the calls cost, rather than a number nobody can
   * reconcile: `GET /wallet` is the only accurate ledger (their `test-reset`
   * moves the balance without writing a transaction row), so a diff-based budget
   * would be wrong in exactly the direction that matters.
   */
  TRAVELLA_CHECKOUT_QUOTES: opt(),
  GIGL_EMAIL: opt(),
  GIGL_PASSWORD: opt(),
  GIGL_WEBHOOK_SECRET: opt(),
  GIGL_BASE_URL: opt(),
});

export interface FezEnv { userId: string; password: string; secretKey: string | null; baseUrl: string }
export interface TerminalEnv { secretKey: string; baseUrl: string }
export interface TravellaEnv { apiKey: string; webhookSecret: string | null; baseUrl: string; checkoutQuotes: boolean }
export interface GiglEnv { email: string; password: string; webhookSecret: string | null; baseUrl: string }
export interface LogisticsEnv { fez: FezEnv | null; terminal: TerminalEnv | null; travella: TravellaEnv | null; gigl: GiglEnv | null }

let cached: LogisticsEnv | null = null;

const trimSlash = (u: string) => u.replace(/\/+$/, '');

export function logisticsEnv(): LogisticsEnv {
  if (cached) return cached;
  const parsed = Schema.safeParse(process.env);
  if (!parsed.success) {
    /* NAMES ONLY — never the value. */
    throw new Error(`Invalid logistics environment: ${parsed.error.issues.map((i) => i.path.join('.')).join(', ')}`);
  }
  const e = parsed.data;
  cached = {
    fez: e.FEZ_USER_ID && e.FEZ_PASSWORD
      ? { userId: e.FEZ_USER_ID, password: e.FEZ_PASSWORD, secretKey: e.FEZ_SECRET_KEY ?? null, baseUrl: trimSlash(e.FEZ_BASE_URL ?? FEZ_SANDBOX_URL) }
      : null,
    terminal: e.TERMINAL_SECRET_KEY
      ? { secretKey: e.TERMINAL_SECRET_KEY, baseUrl: trimSlash(e.TERMINAL_BASE_URL ?? TERMINAL_SANDBOX_URL) }
      : null,
    /* Only the API key gates it. The webhook secret is optional for the same
       reason Fez's is: an adapter must be buildable so that QUOTING works on a
       deployment where nobody has registered a callback URL yet, and
       `parseWebhook` refuses for itself when the secret is absent — a courier
       cannot be verified with nothing. */
    travella: e.TRAVELLA_API_KEY
      ? {
        apiKey: e.TRAVELLA_API_KEY,
        webhookSecret: e.TRAVELLA_WEBHOOK_SECRET ?? null,
        baseUrl: trimSlash(e.TRAVELLA_BASE_URL ?? TRAVELLA_BASE_URL),
        checkoutQuotes: /^(1|true|yes|on)$/i.test(e.TRAVELLA_CHECKOUT_QUOTES ?? ''),
      }
      : null,
    gigl: e.GIGL_EMAIL && e.GIGL_PASSWORD
      ? { email: e.GIGL_EMAIL, password: e.GIGL_PASSWORD, webhookSecret: e.GIGL_WEBHOOK_SECRET ?? null, baseUrl: trimSlash(e.GIGL_BASE_URL ?? GIGL_SANDBOX_URL) }
      : null,
  };
  return cached;
}

/** Test-only: drop the memoised environment between cases. */
export function resetLogisticsEnv(): void { cached = null; }

export function environmentOf(baseUrl: string, liveUrl: string): 'sandbox' | 'live' {
  return trimSlash(baseUrl) === trimSlash(liveUrl) ? 'live' : 'sandbox';
}

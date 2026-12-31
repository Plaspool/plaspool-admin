import { Hono } from 'hono';
import { sql } from 'drizzle-orm';
import { HeadBucketCommand, S3Client } from '@aws-sdk/client-s3';
import { createDb } from '../db/client';
import { logisticsEnv } from '../shop/logistics/config';
import { resolveLogisticsDeps } from '../shop/logistics/deps';
import type { AppEnv } from '../app-env';
import type { Db } from '../db/client';
import { isOffered, PROVIDER_IDS } from '../shop/logistics/port';
import type { LogisticsProvider, ProviderId } from '../shop/logistics/port';

/**
 * `GET /api/health/services` — every connected service, and two separate facts
 * about each one: whether its credentials EXIST on this deployment, and whether
 * the service ACCEPTS them when asked live.
 *
 * ═══ WHY THOSE TWO ARE NEVER COLLAPSED INTO ONE BOOLEAN ═══
 *
 * They disagree in both directions, and each disagreement is an incident this
 * endpoint exists to catch:
 *
 * - SET, NOT HEALTHY — a rotated Paystack key, a Flutterwave key pasted with the
 *   `FLWPUBK…` PUBLIC value in the secret slot, a `FEZ_PASSWORD` the courier has
 *   since revoked. The variable is there, so every boot check passes, and the
 *   failure only surfaces as a customer who cannot pay.
 * - HEALTHY, NOT SET — common locally: a courier that answers well from
 *   `.dev.vars` and has no secret on the Worker. Reported as `not_configured`
 *   rather than as a pass, because "works when a key happens to be in this
 *   process" is not the claim "configured on this deployment" makes.
 *
 * So each service carries `secrets` (a boolean per variable name) and `healthy`
 * (the verdict of the probe), and the two are read separately.
 *
 * ═══ IT IS PUBLIC, AND WHAT THAT BUYS ═══
 *
 * The reason this is not another admin screen is that the failures it reports are
 * exactly the ones that make the admin unreachable: with `SESSION_SECRET` missing
 * or short the app will not boot at all, with `APP_ORIGINS` wrong every storefront
 * call reads as a network error, and with Hyperdrive misbound nothing loads. A door
 * that needs a session cannot diagnose the deployment that cannot create one, so
 * this route is mounted above the session middleware and answers identically whether
 * or not anybody is signed in.
 *
 * WHAT LEAVES, THEREFORE, IS ONLY WHAT A DEPLOYMENT ALREADY ASSERTS ABOUT ITSELF:
 * variable NAMES, booleans, enum statuses, a probe label, and a short reason. Never
 * a value, never a length, never a prefix, never a hash. `providerKeyPresence` and
 * `getEnv()` made the same choice for the admin cards and the boot error — an error
 * message is the shortest path from a secret to a log, and this endpoint is a
 * message anyone can read.
 *
 * ═══ WHAT IT COSTS, BOUND ═══
 *
 * One live call per service, and a public URL that dials six or seven third parties
 * per hit is an amplifier. So: one probe timeout shared by every check, a short
 * memoised result shared with concurrent callers, and `Cache-Control: no-store` so
 * no intermediary serves a stale verdict. `?fresh=1` steps around the memo when a
 * re-run is wanted.
 */

// ------------------------------------------------------------------ vocabulary

/** `healthy` is the PROBE's verdict; this is why it might not have been runnable. */
export type ServiceStatus =
  | 'healthy'
  | 'unhealthy'
  | 'not_configured'
  | 'partially_configured';

export interface SecretPresence {
  /** The variable exists with a non-empty value. */
  set: boolean;
  /**
   * The value has the shape the subsystem's own schema demands — a
   * `sk_(test|live)_` Paystack secret rather than a `pk_…` publishable key.
   * Absent for a variable that carries no shape rule to check.
   */
  valid?: boolean;
  /** Which world the key is from, since a test key against live traffic authenticates nothing. */
  mode?: 'test' | 'live';
}

export interface ServiceReport {
  name: string;
  /** False for an optional integration: its absence degrades, it does not fail. */
  required: boolean;
  secrets: Record<string, SecretPresence>;
  healthy: boolean;
  status: ServiceStatus;
  /** What was asked of the service, e.g. `GET /transaction`. */
  probe?: string;
  /** One sentence, never a credential: a provider's own words about OUR request. */
  detail?: string;
  /** `sandbox` / `live`, where the base URL says which world was probed. */
  environment?: 'sandbox' | 'live';
  optional?: Record<string, unknown>;
}

/**
 * A service whose absence is a legal deployment rather than an outage.
 *
 * FEZ LEFT THIS LIST (owner's call, 2026-12-17), and not because the shop stops
 * selling without it — it does not. `checkout/courier-rates.ts` catches every
 * courier failure and prices the delivery off the hand-set zone rates instead,
 * which is the right thing to do for a shopper watching a spinner. That same
 * mercy is why this page has to be the unkind one: the fallback is invisible
 * from the storefront, so a courier that stopped answering a month ago reads
 * exactly like a courier whose quotes the shop chose not to use. Its own header
 * says a silent fallback is "indistinguishable from a working courier", and a
 * shop quietly selling deliveries at rates it believes it retired is worth one
 * red line here — the only surface where the two cases are different events.
 * Credentials refusing and the host being unreachable both land as `unhealthy`
 * on the same line, which is the point: either way the quote is not coming.
 */
const OPTIONAL = new Set([
  'flutterwave',
  'terminal',
  'r2',
  'clerk',
  'cron',
  'bridge',
  'push',
  /* TRAVELLA IS OPTIONAL, and deliberately the opposite of Fez's line above.
     Fez carries REAL PARCELS today, so its silence is a finding; Travella carries
     none until staging has run a booking through it, and a courier still being
     tried must not be able to make the whole admin read unhealthy. A required
     probe for an integration that is not load-bearing is how a staging box
     becomes the thing people stop trusting on the page.

     Moving it out of here is the go-live decision, not a detail. */
  'travella',
  'gigl',
]);

interface Ctx {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  env: Record<string, any>;
  get: (key: string) => unknown;
}

interface CheckResult {
  status: ServiceStatus;
  healthy: boolean;
  probe?: string;
  detail?: string;
  environment?: 'sandbox' | 'live';
  optional?: Record<string, unknown>;
}

// ------------------------------------------------------------- reading bindings

/**
 * One variable, from the Worker bindings first and `process.env` second.
 *
 * THE ORDER IS THE BUG THIS AVOIDS. On a Worker a secret binding is exposed as an
 * ASYNC getter, so `env.MY_SECRET` is a promise and `typeof value === 'string'` is
 * false — which is exactly why `worker/index.ts` exists: `server/env.ts` and every
 * lazy subsystem reader look at `process.env`, so something has to copy the bindings
 * onto it. That copy walks `Object.getOwnPropertyNames(env)` and takes only the
 * strings. If the runtime ever stops populating `process.env` on its own, every
 * secret would silently read as unset and this endpoint would report a healthy
 * deployment as having no credentials whatsoever. Reading the binding directly, and
 * awaiting it when it is a promise, means the answer does not depend on which of the
 * two paths the runtime happened to take.
 */
async function secret(c: Ctx, name: string): Promise<string> {
  const bound = c.env?.[name];
  const value =
    bound && typeof (bound as Promise<string>).then === 'function'
      ? await (bound as Promise<string>)
      : bound;
  if (typeof value === 'string' && value.trim() !== '') return value;
  const fromProcess = process.env[name];
  return typeof fromProcess === 'string' ? fromProcess.trim() : '';
}

const blank = (value: string): SecretPresence => ({ set: value !== '' });

/**
 * Two booleans from one string: exists, and matches the shape its schema wants.
 *
 * THE PREFIX IS TESTED AND NEVER REPORTED. `mode` is derived from the prefix rather
 * than echoing it, because "test" is an operational fact an on-call needs while
 * `sk_test_5...` is the first nine characters of a credential.
 */
function shape(value: string, regex: RegExp): SecretPresence {
  if (value === '') return { set: false };
  const valid = regex.test(value);
  const mode = /^sk_live_|^FLWSECK-/.test(value) ? 'live' : /^sk_test_|^FLWSECK_TEST/.test(value) ? 'test' : undefined;
  return mode ? { set: true, valid, mode } : { set: true, valid };
}

// ---------------------------------------------------------------------- probing

/** Long enough for a cold third party, short enough that the page always answers. */
const PROBE_TIMEOUT_MS = 8_000;

interface Probe {
  status: number;
  body: Record<string, unknown> | null;
}

/**
 * A GET against a provider, credential in the header it belongs in.
 *
 * THE BODY IS PARSED LENIENTLY and the raw text is never carried: several of these
 * endpoints answer a 4xx with an HTML error page, and somebody else's markup inside
 * our JSON is noise at best. What survives is the STATUS plus the provider's own
 * one-line verdict about OUR request, which is what separates a revoked key from a
 * network problem.
 */
async function ask(url: string, headers: Record<string, string>): Promise<Probe> {
  const res = await fetch(url, {
    headers: { accept: 'application/json', ...headers },
    signal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
  let body: Record<string, unknown> | null = null;
  try {
    body = (await res.json()) as Record<string, unknown>;
  } catch {
    body = null;
  }
  return { status: res.status, body };
}

const said = (body: Record<string, unknown> | null): string | null => {
  if (!body) return null;
  for (const key of ['message', 'status', 'error', 'description']) {
    const value = body[key];
    if (typeof value === 'string' && value.trim() !== '') return value.trim().slice(0, 200);
  }
  return null;
};

/** A fetch or SDK failure, reduced to a word that is safe to publish. */
function reason(err: unknown): string {
  const e = err as { name?: string; message?: string };
  const name = typeof e?.name === 'string' ? e.name : '';
  if (name === 'TimeoutError' || name === 'AbortError') return 'timed out';
  if (/fetch failed|Failed to fetch|NetworkError|TypeError/i.test(e?.message ?? '')) {
    return 'could not be reached';
  }
  return name || 'unknown error';
}

const accepted = (p: Probe): boolean => p.status >= 200 && p.status < 300;

const refused = (p: Probe): string => said(p.body) ?? `answered ${p.status}`;

// ------------------------------------------------------------------- the checks

/**
 * DATABASE — `SELECT 1` over the same handle every query in the app uses.
 *
 * THE ONE CHECK THAT IS NOT ABOUT A CREDENTIAL. Hyperdrive can be bound to the wrong
 * config, to a paused project, or to a pool whose roles were rotated, and none of
 * that is visible from the presence of `DATABASE_URL` — which on a Worker is not a
 * secret at all but the binding, written by `prepareEnv` from
 * `env.HYPERDRIVE.connectionString`.
 *
 * THE APP'S OWN HANDLE IS USED WHEN THERE IS ONE, and a private `createDb` only as
 * the fallback. Going through `dbFactory` means this probe runs over the same
 * connection path a real request takes, so it cannot report green while every
 * authenticated query is failing.
 */
async function checkDatabase(c: Ctx): Promise<CheckResult> {
  const url = await secret(c, 'DATABASE_URL');
  if (url === '') {
    return { status: 'not_configured', healthy: false, detail: 'no DATABASE_URL and no Hyperdrive binding' };
  }
  let db: Db | null = null;
  try {
    const factory = c.get('dbFactory');
    db = typeof factory === 'function' ? (factory as () => Db)() : null;
  } catch {
    db = null;
  }
  try {
    await (db ?? createDb(url)).execute(sql`select 1`);
    return { status: 'healthy', healthy: true, probe: 'select 1' };
  } catch (err) {
    return { status: 'unhealthy', healthy: false, probe: 'select 1', detail: reason(err) };
  }
}

/**
 * PAYSTACK — `GET /transaction`, its cheapest authenticated read.
 *
 * It lists charges, creates nothing, and answers a wrong key with 401 rather than
 * 404, so the status alone separates "revoked" from "pointed at the wrong host".
 *
 * `PAYSTACK_WEBHOOK_SECRET` IS PRESENCE-ONLY, and the asymmetry is the point of
 * reporting it beside the API key rather than merging the two: it verifies inbound
 * `x-paystack-signature` deliveries, and no read endpoint can tell us whether the
 * stored value is the one the dashboard signs with. A deployment can therefore show
 * `paystack: healthy` with `PAYSTACK_WEBHOOK_SECRET: { set: false }` — payments flow,
 * webhooks 401, orders never complete.
 */
async function checkPaystack(c: Ctx): Promise<CheckResult> {
  const key = await secret(c, 'PAYSTACK_SECRET_KEY');
  if (key === '') return { status: 'not_configured', healthy: false };
  if (!/^sk_(test|live)_/.test(key)) {
    return {
      status: 'unhealthy',
      healthy: false,
      detail: 'PAYSTACK_SECRET_KEY is not a secret key',
    };
  }
  const base = (await secret(c, 'PAYSTACK_BASE_URL')) || 'https://api.paystack.co';
  try {
    const p = await ask(`${base}/transaction?page_size=1`, { authorization: `Bearer ${key}` });
    if (!accepted(p)) return { status: 'unhealthy', healthy: false, probe: 'GET /transaction', detail: refused(p) };
    return { status: 'healthy', healthy: true, probe: 'GET /transaction' };
  } catch (err) {
    return { status: 'unhealthy', healthy: false, probe: 'GET /transaction', detail: reason(err) };
  }
}

/**
 * FLUTTERWAVE — `GET /balances`, which needs the secret key and answers 401 without it.
 *
 * `partially_configured` EXISTS FOR THE SPLIT HERE: the two variables are
 * independent values that rotate independently, and a deployment with the API key but
 * no webhook hash can take a payment and refuse its own confirmation. That is worse
 * than not accepting payments at all, so it is not reported as healthy.
 */
async function checkFlutterwave(c: Ctx): Promise<CheckResult> {
  const key = await secret(c, 'FLUTTERWAVE_SECRET_KEY');
  const hash = await secret(c, 'FLUTTERWAVE_WEBHOOK_HASH');
  if (key === '' && hash === '') return { status: 'not_configured', healthy: false };
  if (key === '') {
    return { status: 'partially_configured', healthy: false, detail: 'FLUTTERWAVE_SECRET_KEY is not set' };
  }
  if (!/^FLWSECK[-_]/.test(key)) {
    return {
      status: 'unhealthy',
      healthy: false,
      detail: 'FLUTTERWAVE_SECRET_KEY is not a secret key',
    };
  }
  if (hash === '') {
    return {
      status: 'partially_configured',
      healthy: false,
      detail: 'FLUTTERWAVE_WEBHOOK_HASH is not set, so webhooks cannot be verified',
    };
  }
  const base = (await secret(c, 'FLUTTERWAVE_BASE_URL')) || 'https://api.flutterwave.com/v3';
  try {
    const p = await ask(`${base}/balances`, { authorization: `Bearer ${key}` });
    if (!accepted(p)) return { status: 'unhealthy', healthy: false, probe: 'GET /balances', detail: refused(p) };
    return { status: 'healthy', healthy: true, probe: 'GET /balances' };
  } catch (err) {
    return { status: 'unhealthy', healthy: false, probe: 'GET /balances', detail: reason(err) };
  }
}

/**
 * A COURIER, through its adapter's own `diagnostics.ping()`.
 *
 * THE ADAPTER IS REUSED RATHER THAN A RAW FETCH WRITTEN HERE because each one already
 * owns its credential plumbing — Fez signs in for a token and needs a `secret-key`
 * header on top of it, which no hand-rolled probe in this file would get right — and
 * because the ping each declares is the cheapest authenticated call its author could
 * find: `POST /order/cost` for Fez, `GET /webhooks` for Terminal.
 *
 * `environment` COMES FROM THE ADAPTER TOO, and it is the finding most likely to be
 * missed: a courier answering perfectly in the sandbox while everyone believes the
 * shop is shipping live is a green check that means the opposite.
 *
 * `providers` IS THE TEST SEAM, and it is threaded rather than reached for so a suite
 * can drive this route with fakes. Absent, the resolution is
 * `resolveLogisticsDeps()` — the same function the sweep and the settings screen use —
 * which is also what keeps a registered fake from being ignored here.
 */
async function checkCourier(
  id: ProviderId,
  label: string,
  probe: string,
  missing: string,
  providers?: (id: ProviderId) => LogisticsProvider | null,
): Promise<CheckResult> {
  const env = logisticsEnv();
  /* BY KEY, NOT BY BRANCH. `LogisticsEnv` carries one field per courier and
     `id` is a `ProviderId`, so this line is what makes the two stay together: a
     courier added to the union without an env half stops compiling HERE instead of
     being judged by somebody else's credential. The version two lines above read
     `id === 'fez' ? Boolean(env.fez) : Boolean(env.terminal)`, which meant a third
     courier was reporting on `TERMINAL_SECRET_KEY` — a green Travella row on a
     deployment with no Travella at all. */
  const configured = Boolean(env[id]);
  if (!configured) return { status: 'not_configured', healthy: false };

  const adapter = providers ? providers(id) : resolveLogisticsDeps().providerFor(id);
  if (!adapter) return { status: 'partially_configured', healthy: false, detail: missing };

  const diagnostics = adapter.diagnostics;
  if (!diagnostics) {
    return { status: 'unhealthy', healthy: false, detail: `${label} exposes no connectivity probe` };
  }
  try {
    const res = await diagnostics.ping();
    return { status: 'healthy', healthy: true, probe, environment: diagnostics.environment, optional: echo(res) };
  } catch (err) {
    /* LOGGED, NEVER RETURNED. `Fez Delivery could not be reached` is the right thing
       to publish and a dead end to stare at: it cannot tell a DNS failure from a TLS
       reset from a request that hung past its timeout, and those have different
       fixes — one is the courier's outage, one is ours. The raw error can hold the
       request URL, and a URL is where a credential ends up when anyone is sloppy, so
       it goes to the log and only the adapter's own sentence goes in the body. */
    console.warn(`[health] ${label} probe failed`, err);
    const e = err as { message?: unknown };
    const message = typeof e?.message === 'string' ? e.message.slice(0, 200) : reason(err);
    return { status: 'unhealthy', healthy: false, probe, environment: diagnostics.environment, detail: message };
  }
}

/** What the courier's own answer said, kept to the keys a screen can show safely. */
function echo(res: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of ['probe', 'environment', 'webhooks', 'amountMinor', 'state', 'weightKg']) {
    const value = res[key];
    if (typeof value === 'string' || typeof value === 'number') out[key] = value;
  }
  return out;
}

/**
 * RESEND — `GET /domains`, a read that proves more than the key parsing.
 *
 * A CRESCENDING SET OF FACTS, because a key that authenticates is not a key that can
 * send as this brand. Resend lets a key be restricted to one domain and a domain be
 * registered but unverified, and both failures surface only at send time — in
 * production, on an order email nobody was watching. So the probe proves the key, and
 * `MAIL_FROM` is then compared against the verified domains the same probe returned.
 *
 * COMPARING THEM IS A BONUS, NEVER THE VERDICT. A restricted key cannot read the domain
 * list at all (see `SEND_ONLY`), and a probe whose cross-check is unavailable still has
 * to answer the question that was asked: is mail configured, and is it working. Ruling
 * otherwise would be the same mistake as reporting a key as dead because the one
 * endpoint it is permitted to skip returned 401.
 *
 * `senderNotVerified` IS A WARNING INSIDE A HEALTHY SERVICE, NOT A FAILURE: the mail
 * provider is reachable and authenticated, which is what `healthy` claims. Flipping
 * the whole service would page about a configuration choice, and the flag is what the
 * operator reads to fix the silent non-delivery.
 */
/* Measured against a key restricted to sending: Resend answers 401 on EVERY read —
   `/api/v1/domains`, `/domains` and `/api/v1/broadcasts` alike — with the body
   `{ statusCode, message, name }`. A revoked key produces the same 401 and the same
   three keys, so the status code cannot separate them and the wording is the only
   evidence available. Matching the whole word "restricted" would be too generous: a
   read-restricted key authenticates but cannot send, which is the outage worth
   reporting. Only "only send" is a grant that covers what this app asks of mail. */
const SEND_ONLY = /restricted to only send/i;

async function checkMail(c: Ctx): Promise<CheckResult> {
  const key = await secret(c, 'RESEND_API_KEY');
  const from = await secret(c, 'MAIL_FROM');
  const senderDomain = /@([\w.-]+\.\w+)/.exec(from)?.[1]?.toLowerCase();
  if (key === '') return { status: 'not_configured', healthy: false };
  try {
    const p = await ask('https://api.resend.com/api/v1/domains', { authorization: `Bearer ${key}` });
    if (p.status === 401 && SEND_ONLY.test(said(p.body) ?? '')) {
      /* HEALTHY, AND THE ABSENCE OF A VERDICT IS NOT A FAILED ONE. The key authenticated
         and Resend says it may send — which is the whole of what `MAIL_FROM` needs. What
         is unreachable here is the domain cross-check below, so `domainsReadable` says
         so in words instead of leaving `verifiedDomains: 0` to be misread as an account
         with nothing verified. */
      const optional: Record<string, unknown> = { scope: 'send-only', domainsReadable: false };
      if (senderDomain) optional.senderDomain = senderDomain;
      return { status: 'healthy', healthy: true, probe: 'GET /domains', optional };
    }
    if (!accepted(p)) return { status: 'unhealthy', healthy: false, probe: 'GET /domains', detail: refused(p) };

    const domains = Array.isArray(p.body?.data) ? (p.body.data as Record<string, unknown>[]) : [];
    const verified = domains
      .filter((d) => d.verified === true && typeof d.name === 'string')
      .map((d) => (d.name as string).toLowerCase());
    const optional: Record<string, unknown> = { verifiedDomains: verified.length };
    if (senderDomain) {
      optional.senderDomain = senderDomain;
      /* The flag is raised only on evidence. A restricted key answers an empty
         domain list even on an account whose domain is verified, so an empty list
         cannot distinguish "nobody verified anything" from "this key cannot see
         the verification" — and `verifiedDomains: 0` already says that much. */
      if (verified.length > 0) optional.senderNotVerified = !verified.includes(senderDomain);
    }
    return { status: 'healthy', healthy: true, probe: 'GET /domains', optional };
  } catch (err) {
    return { status: 'unhealthy', healthy: false, probe: 'GET /domains', detail: reason(err) };
  }
}

/**
 * CLERK — `GET /jwks`, a keyless read that still requires an authenticated key.
 *
 * The right probe because it is the exact document this app consumes: the exchange
 * route verifies a session JWT against these keys, so a 200 here means Google sign-in
 * can be checked, while a 401 means it is about to fail for everyone at once. The key
 * count rides along for free from the same response and is the difference between "the
 * instance is serving keys" and "the instance is serving none, which is also a 200".
 */
async function checkClerk(c: Ctx): Promise<CheckResult> {
  const key = await secret(c, 'CLERK_SECRET_KEY');
  if (key === '') return { status: 'not_configured', healthy: false };
  if (!/^sk_(test|live)_/.test(key)) {
    return { status: 'unhealthy', healthy: false, detail: 'CLERK_SECRET_KEY is not a secret key' };
  }
  try {
    const p = await ask('https://api.clerk.com/v1/jwks', { authorization: `Bearer ${key}` });
    if (!accepted(p)) return { status: 'unhealthy', healthy: false, probe: 'GET /jwks', detail: refused(p) };
    /* TOP-LEVEL `keys`, measured: Clerk serves an RFC 7517 key set, which is
       `{ keys: [...] }` and nothing wrapped inside it. Reaching for `body.jwks.keys`
       is what made this report zero keys permanently on a deployment where sign-in
       worked — a 200 is not an array, so the count only claims what it can see. When
       the shape is not recognised the field is left out rather than published as 0,
       because a reader cannot tell a misleading zero from a real empty key set. */
    const keys = p.body?.keys;
    return {
      status: 'healthy',
      healthy: true,
      probe: 'GET /jwks',
      optional: Array.isArray(keys) ? { keys: keys.length } : undefined,
    };
  } catch (err) {
    return { status: 'unhealthy', healthy: false, probe: 'GET /jwks', detail: reason(err) };
  }
}

interface R2Credentials {
  accountId: string;
  bucket: string;
  accessKeyId: string;
  secretAccessKey: string;
}

/**
 * The bucket HEAD, over the credentials `checkR2` assembled.
 *
 * ITS OWN FUNCTION RATHER THAN A STUBBED `fetch`, and the reason is a runtime
 * difference: the AWS SDK resolves its default request handler per platform, and
 * under Node that is `node:http` — not the global `fetch` every other probe in
 * this file goes through. A suite that stubbed `fetch` would watch the R2 check
 * sail past the stub and dial real storage. Making the call itself the seam keeps
 * the interception honest, and it is the one check here with no fetch to wrap.
 */
async function sendHeadBucket(creds: R2Credentials): Promise<void> {
  const client = new S3Client({
    region: 'auto',
    endpoint: `https://${creds.accountId}.r2.cloudflarestorage.com`,
    // Path style: R2 serves a bucket at /<bucket>, not at <bucket>.<account>.
    forcePathStyle: true,
    credentials: { accessKeyId: creds.accessKeyId, secretAccessKey: creds.secretAccessKey },
  });
  await client.send(new HeadBucketCommand({ Bucket: creds.bucket }), {
    abortSignal: AbortSignal.timeout(PROBE_TIMEOUT_MS),
  });
}

/**
 * R2 — `HeadBucket`, the cheapest call these four credentials can make.
 *
 * THIS PROBE RUNS EVEN THOUGH THE BUCKET LIVES IN A DIFFERENT CLOUDFLARE ACCOUNT THAN
 * THE WORKERS, and that is precisely why it is a live call rather than a CLI query:
 * object access is signed by `R2_ACCESS_KEY_ID`/`R2_SECRET_ACCESS_KEY` and needs no
 * wrangler permission at all, so this is the only place the cross-account setup can be
 * proved from inside the application. A 403 means the keys are wrong or were revoked;
 * a 404 means the bucket is not the name `R2_BUCKET` claims.
 */
async function checkR2(c: Ctx, deps: HealthDeps): Promise<CheckResult> {
  const [accountId, bucketName, accessKeyId, secretAccessKey] = await Promise.all([
    secret(c, 'R2_ACCOUNT_ID'),
    secret(c, 'R2_BUCKET'),
    secret(c, 'R2_ACCESS_KEY_ID'),
    secret(c, 'R2_SECRET_ACCESS_KEY'),
  ]);
  if (!accountId && !bucketName && !accessKeyId && !secretAccessKey) {
    return { status: 'not_configured', healthy: false };
  }
  if (!accountId || !bucketName || !accessKeyId || !secretAccessKey) {
    return { status: 'partially_configured', healthy: false, detail: 'one of the four R2 variables is not set' };
  }
  try {
    await (deps.headBucket ?? sendHeadBucket)({ accountId, bucket: bucketName, accessKeyId, secretAccessKey });
    return { status: 'healthy', healthy: true, probe: 'HeadBucket' };
  } catch (err) {
    const status = (err as { $metadata?: { httpStatusCode?: number } })?.$metadata?.httpStatusCode;
    const detail = status === 403 ? 'the credentials were refused (403)' : status === 404 ? 'no such bucket (404)' : reason(err);
    return { status: 'unhealthy', healthy: false, probe: 'HeadBucket', detail };
  }
}

/**
 * PRESENCE-ONLY SERVICES — local secrets and plain vars, with nothing to call.
 *
 * `SESSION_SECRET` is the signing key of the admin's own cookie and `getEnv()` demands
 * thirty-two characters of it, so a deployment with a short one does not serve a
 * broken login, it serves nothing: this check is the difference between a clear answer
 * here and an unexplained crash loop. `CRON_SECRET` gates the sweep that releases
 * expired holds and `SHOP_AUTH_BRIDGE_SECRET` the customer session exchange — both
 * fail CLOSED when absent, which is safe and completely silent.
 *
 * THE LENGTH IS REPORTED AS A VERDICT AND NEVER AS A NUMBER. "shorter than the 32
 * characters required" tells an operator what to do; "31 characters" would publish the
 * length of a live secret to whoever is reading.
 */
function local(value: string, minimum: number, missing: string): CheckResult {
  if (value === '') return { status: 'not_configured', healthy: false, detail: missing };
  if (value.length < minimum) {
    return { status: 'unhealthy', healthy: false, detail: `shorter than the ${minimum} characters required` };
  }
  return { status: 'healthy', healthy: true, probe: 'presence and length' };
}

async function checkOrigins(c: Ctx): Promise<CheckResult> {
  const raw = await secret(c, 'APP_ORIGINS');
  if (raw === '') return { status: 'not_configured', healthy: false, detail: 'APP_ORIGINS is not set' };
  const list = raw.split(',').map((o) => o.trim()).filter((o) => o.length > 0);
  if (list.length === 0) return { status: 'unhealthy', healthy: false, detail: 'APP_ORIGINS holds no usable origin' };
  return { status: 'healthy', healthy: true, probe: 'presence and count', optional: { origins: list.length } };
}

// ------------------------------------------------------------------ the report

export interface HealthDeps {
  /** Test seam for the couriers, so a suite never dials a real one. */
  providers?: (id: ProviderId) => LogisticsProvider | null;
  /** Test seam for the bucket HEAD — see `sendHeadBucket` for why it is not `fetch`. */
  headBucket?: (creds: R2Credentials) => Promise<void>;
}

/** The variables each service is judged on — names only, published as names. */
const SECRET_NAMES: Record<string, readonly string[]> = {
  database: ['DATABASE_URL'],
  paystack: ['PAYSTACK_SECRET_KEY', 'PAYSTACK_WEBHOOK_SECRET'],
  flutterwave: ['FLUTTERWAVE_SECRET_KEY', 'FLUTTERWAVE_WEBHOOK_HASH'],
  fez: ['FEZ_USER_ID', 'FEZ_PASSWORD', 'FEZ_SECRET_KEY'],
  terminal: ['TERMINAL_SECRET_KEY'],
  travella: ['TRAVELLA_API_KEY', 'TRAVELLA_WEBHOOK_SECRET'],
  gigl: ['GIGL_EMAIL', 'GIGL_PASSWORD'],
  mail: ['RESEND_API_KEY', 'MAIL_FROM'],
  clerk: ['CLERK_SECRET_KEY'],
  r2: ['R2_ACCOUNT_ID', 'R2_BUCKET', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'],
  session: ['SESSION_SECRET'],
  origins: ['APP_ORIGINS'],
  cron: ['CRON_SECRET'],
  bridge: ['SHOP_AUTH_BRIDGE_SECRET'],
  push: ['VAPID_PUBLIC_KEY', 'VAPID_PRIVATE_KEY', 'VAPID_SUBJECT'],
};

/** The vars whose subsystem enforces a prefix, with that prefix as the only test. */
const SHAPE: Record<string, (value: string) => SecretPresence> = {
  PAYSTACK_SECRET_KEY: (v) => shape(v, /^sk_(test|live)_/),
  PAYSTACK_WEBHOOK_SECRET: (v) => shape(v, /^whsec_/),
  FLUTTERWAVE_SECRET_KEY: (v) => shape(v, /^FLWSECK[-_]/),
  FLUTTERWAVE_WEBHOOK_HASH: blank,
  FEZ_SECRET_KEY: blank,
  CLERK_SECRET_KEY: (v) => shape(v, /^sk_(test|live)_/),
  RESEND_API_KEY: (v) => shape(v, /^re_/),
};

type Check = (c: Ctx) => Promise<CheckResult>;

async function build(c: Ctx, deps: HealthDeps): Promise<ServiceReport[]> {
  const checks: [string, Check][] = [
    ['database', checkDatabase],
    ['paystack', checkPaystack],
    ['flutterwave', checkFlutterwave],
    ['fez', () => checkCourier('fez', 'Fez Delivery', 'POST /order/cost', 'FEZ_USER_ID and FEZ_PASSWORD are not both set', deps.providers)],
    ['terminal', () => checkCourier('terminal', 'Terminal Africa', 'GET /webhooks', 'TERMINAL_SECRET_KEY is not set', deps.providers)],
    /* REQUIRED: FALSE — it is in `OPTIONAL` below, so a Travella outage reddens this
       line without turning the whole page red. That is the correct setting for a
       courier nothing has shipped on yet, and it is the lesson the courier incident
       in this file's header records: a probe added as required makes a third
       party's bad afternoon an alarm for the whole admin.

       `GET /wallet` is the probe rather than `GET /profile` because it is free and
       answers `mode`, which is the one thing about a Travella key nobody can learn
       any other way — its base URL is the same in both modes and the key carries no
       prefix. */
    ['travella', () => checkCourier('travella', 'Travella', 'GET /wallet', 'TRAVELLA_API_KEY is not set', deps.providers)],
    ['gigl', () => checkCourier('gigl', 'GIG Logistics', 'GET /companyDetails/get', 'GIGL_EMAIL and GIGL_PASSWORD are not both set', deps.providers)],
    ['mail', checkMail],
    ['clerk', checkClerk],
    ['r2', (x) => checkR2(x, deps)],
    ['session', async (x) => local(await secret(x, 'SESSION_SECRET'), 32, 'SESSION_SECRET is not set')],
    ['origins', checkOrigins],
    ['cron', async (x) => local(await secret(x, 'CRON_SECRET'), 16, 'CRON_SECRET is not set')],
    ['bridge', async (x) => local(await secret(x, 'SHOP_AUTH_BRIDGE_SECRET'), 16, 'SHOP_AUTH_BRIDGE_SECRET is not set')],
    ['push', pushCheck],
  ];

  const services: ServiceReport[] = [];
  for (const [name, check] of checks) {
    if ((PROVIDER_IDS as readonly string[]).includes(name) && !isOffered(name)) continue;
    const secrets: Record<string, SecretPresence> = {};
    for (const key of SECRET_NAMES[name]) {
      secrets[key] = (SHAPE[key] ?? blank)(await secret(c, key));
    }
    const result = await check(c);
    const report: ServiceReport = {
      name,
      required: !OPTIONAL.has(name),
      secrets,
      healthy: result.healthy,
      status: result.status,
    };
    if (result.probe) report.probe = result.probe;
    if (result.detail) report.detail = result.detail;
    if (result.environment) report.environment = result.environment;
    if (result.optional) report.optional = result.optional;
    services.push(report);
  }
  return services;
}

/**
 * WEB PUSH — three variables, and only the private key is a credential.
 *
 * `VAPID_PUBLIC_KEY` is served to browsers over the wire by
 * `GET /api/shop/admin/push/key`, so its presence is public knowledge already; the
 * private key and the subject are checked as a set because a half-configured triple
 * fails at push time with an error that names neither the key nor the deployment.
 */
async function pushCheck(c: Ctx): Promise<CheckResult> {
  const [publicKey, privateKey, subject] = await Promise.all([
    secret(c, 'VAPID_PUBLIC_KEY'),
    secret(c, 'VAPID_PRIVATE_KEY'),
    secret(c, 'VAPID_SUBJECT'),
  ]);
  if (!publicKey && !privateKey) return { status: 'not_configured', healthy: false };
  if (!publicKey || !privateKey || !subject) {
    return { status: 'partially_configured', healthy: false, detail: 'all three VAPID variables are needed for web push' };
  }
  return { status: 'healthy', healthy: true, probe: 'presence' };
}

// ---------------------------------------------------------------------- caching

interface Memo {
  at: number;
  services: ServiceReport[];
  checkedAt: string;
}

/**
 * Thirty seconds, shared with concurrent callers, deliberately short.
 *
 * A health page is opened when something is already wrong, and a memo that outlives a
 * secret rotation would answer "Paystack refused" for ten minutes after the fix. What
 * the memo is for is the other direction: an uptime monitor polling every fifteen
 * seconds should not be entitled to make seven provider calls a second, so it gets a
 * repeated verdict marked `fromCache`.
 *
 * THE MEMO IS PER ISOLATE, AND MEASURED AS SUCH — three requests on one connection
 * reuse a run, three on fresh connections each did their own. Workers scale instances
 * and route by region, so this bounds the cost of a monitor that keeps its connection
 * alive rather than the cost of the endpoint overall. Sharing a run across instances
 * would need KV or a Durable Object, and a stale global verdict is the worse failure:
 * an unread `fromCache` is a lie an operator cannot see, while a repeated probe is only
 * spend. What keeps the repeat affordable is that no target here comes from the request.
 */
const TTL_MS = 30_000;
let memo: Memo | null = null;
let running: Promise<Memo> | null = null;

/** Test-only: a Worker holds one module scope across every request in its isolate. */
export function resetHealthCache(): void {
  memo = null;
  running = null;
}

export interface HealthSummary {
  status: 'ok' | 'degraded';
  ok: boolean;
  checkedAt: string;
  fromCache: boolean;
  counts: { healthy: number; unhealthy: number; notConfigured: number; requiredFailing: number };
  services: ServiceReport[];
}

function summarise(services: ServiceReport[], checkedAt: string, fromCache: boolean): HealthSummary {
  const counts = { healthy: 0, unhealthy: 0, notConfigured: 0, requiredFailing: 0 };
  for (const s of services) {
    if (s.status === 'not_configured' || s.status === 'partially_configured') counts.notConfigured += 1;
    else if (s.healthy) counts.healthy += 1;
    else counts.unhealthy += 1;
    if (s.required && !s.healthy) counts.requiredFailing += 1;
  }
  return {
    status: counts.requiredFailing === 0 ? 'ok' : 'degraded',
    ok: counts.requiredFailing === 0,
    checkedAt,
    fromCache,
    counts,
    services,
  };
}

export function createHealthRoutes(deps: HealthDeps = {}): Hono<AppEnv> {
  const routes = new Hono<AppEnv>();

  routes.get('/health/services', async (c) => {
    const fresh = c.req.query('fresh') !== undefined;
    if (!fresh && memo && Date.now() - memo.at < TTL_MS) {
      return c.json(summarise(memo.services, memo.checkedAt, true), 200, { 'cache-control': 'no-store' });
    }
    /* ONE RUN SHARED BY EVERY CONCURRENT CALLER, and the promise published before it
       is awaited: without this, three monitors polling at the same instant each dial
       every provider, which is the amplification the memo exists to prevent. */
    if (!running) {
      running = (async (): Promise<Memo> => {
        const services = await build(c as unknown as Ctx, deps);
        return { at: Date.now(), services, checkedAt: new Date().toISOString() };
      })().finally(() => {
        running = null;
      });
    }
    const value = await running;
    memo = value;
    const summary = summarise(value.services, value.checkedAt, false);
    /* 503 ONLY FOR A REQUIRED SERVICE. An integration that is simply switched off in
       this environment is a fact rather than an outage, and a monitor that pages on it
       trains everybody to ignore the page. */
    return c.json(summary, summary.ok ? 200 : 503, { 'cache-control': 'no-store' });
  });

  return routes;
}

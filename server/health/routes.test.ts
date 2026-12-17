import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { freshDb } from '../test/harness';
import type { TestCtx } from '../test/harness';
import { httpClient, json } from '../test/http';
import type { HttpClient } from '../test/http';
import { resetHealthCache } from './routes';
import { resetLogisticsEnv } from '../shop/logistics/config';
import { registerLogisticsDeps, resetLogisticsDeps } from '../shop/logistics/deps';
import { LogisticsError } from '../shop/logistics/port';
import type { LogisticsProvider, ProviderId } from '../shop/logistics/port';

/**
 * `GET /api/health/services`, driven through the REAL app.
 *
 * THE CENTRAL CLAIM OF THIS ENDPOINT IS THAT IT REPORTS TWO DIFFERENT THINGS, so
 * most of what is asserted below is the SEAM between them: a secret that is present
 * and refused (`set: true`, `healthy: false`) and a service that is simply absent
 * (`set: false`, `not_configured`) must not collapse into the same answer, because
 * an operator reads those as two different jobs — rotate a key versus configure an
 * integration.
 *
 * NO OUTBOUND CALL IS EVER DIALLED. `fetch` is stubbed per case, and the two couriers
 * are fakes registered through `registerLogisticsDeps`, so what is under test is the
 * route's judgement, not Paystack's availability. The adapters' own wire shapes are
 * pinned in `shop/logistics/fez/adapter.test.ts`.
 *
 * ONE SECRET-LEAK ASSERTION RUNS OVER EVERY CASE (`secrets` must carry no value),
 * because this endpoint is public and its whole safety property is that it publishes
 * names and booleans and nothing else.
 */

let ctx: TestCtx;
let http: HttpClient;

const SERVICES = '/api/health/services';

/** The env this suite boots with: everything set, everything answering 200. */
const COMPLETE: Record<string, string> = {
  PAYSTACK_SECRET_KEY: 'sk_test_abcdefghij0123456789',
  PAYSTACK_WEBHOOK_SECRET: 'whsec_abcdefghij0123456789',
  FLUTTERWAVE_SECRET_KEY: 'FLWSECK_TEST-abcdefghij0123456789',
  FLUTTERWAVE_WEBHOOK_HASH: 'a-hash-value',
  FEZ_USER_ID: 'fez-user',
  FEZ_PASSWORD: 'fez-password',
  FEZ_SECRET_KEY: 'fez-secret',
  TERMINAL_SECRET_KEY: 'terminal-secret',
  RESEND_API_KEY: 're_abcdefghij0123456789',
  MAIL_FROM: 'PlaSpool <hello@plaspool.com>',
  CLERK_SECRET_KEY: 'sk_test_abcdefghij0123456789',
  R2_ACCOUNT_ID: 'f5fe429c000000000000000000000000',
  R2_BUCKET: 'plaspool-media',
  R2_ACCESS_KEY_ID: 'AKIDEXAMPLE',
  R2_SECRET_ACCESS_KEY: 'super-private-r2-key',
  CRON_SECRET: 'a-cron-secret-long-enough',
  SHOP_AUTH_BRIDGE_SECRET: 'a-bridge-secret-long-enough',
  VAPID_PUBLIC_KEY: 'BFpub',
  VAPID_PRIVATE_KEY: 'priv',
  VAPID_SUBJECT: 'mailto:ops@plaspool.com',
};

const names = Object.keys(COMPLETE);

/** URLs the stub was asked for, in order. */
let dialed: string[] = [];

interface Stub {
  /** Throw from here to model a provider that cannot be reached at all. */
  (url: string): { status: number; body?: unknown } | undefined;
}

/**
 * A `fetch` that answers from a per-URL table and defaults to 200.
 *
 * THE DEFAULT MATTERS: a new probe added to the route without a case here gets a 200
 * and passes, rather than hanging on the network or failing on an unmatched mock. The
 * suite is about this file's judgement, so an unexpected call is a coverage gap, not a
 * test failure — and `dialed` is there for the cases that want to assert the call.
 */
function stubFetch(stub: Stub): void {
  dialed = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (input: unknown) => {
      const url = String(input);
      dialed.push(url);
      const hit = stub(url);
      const body = hit?.body;
      return new Response(body === undefined ? '{}' : JSON.stringify(body), {
        status: hit?.status ?? 200,
        headers: { 'content-type': 'application/json' },
      });
    }),
  );
}

function courier(ping: () => Promise<Record<string, unknown>>): LogisticsProvider {
  return { diagnostics: { environment: 'sandbox', ping } } as unknown as LogisticsProvider;
}

function fakeCouriers(options: Partial<Record<ProviderId, LogisticsProvider | null>> = {}): void {
  registerLogisticsDeps({
    providers: {
      fez: 'fez' in options ? options.fez : courier(async () => ({ probe: 'POST /order/cost', amountMinor: 420000 })),
      terminal:
        'terminal' in options
          ? options.terminal
          : courier(async () => ({ probe: 'GET /webhooks', webhooks: 1 })),
    } as Record<ProviderId, LogisticsProvider | null>,
  });
}

type Report = {
  name: string;
  required: boolean;
  healthy: boolean;
  status: string;
  secrets: Record<string, { set: boolean; valid?: boolean; mode?: string }>;
  detail?: string;
  environment?: string;
  optional?: Record<string, unknown>;
};

interface Summary {
  status: 'ok' | 'degraded';
  ok: boolean;
  checkedAt: string;
  fromCache: boolean;
  counts: { healthy: number; unhealthy: number; notConfigured: number; requiredFailing: number };
  services: Report[];
}

/** One run, fully configured and answering. */
async function green(): Promise<Summary> {
  stubFetch(() => ({ status: 200, body: { message: 'If Available' } }));
  fakeCouriers();
  const res = await http.get(`${SERVICES}?fresh=1`);
  return json<Summary>(res);
}

const find = (body: Summary, name: string): Report => {
  const hit = body.services.find((s) => s.name === name);
  if (!hit) throw new Error(`no service named ${name}`);
  return hit;
};

beforeAll(async () => {
  ctx = await freshDb();
});

/**
 * The bucket HEAD, as a recorded call rather than a real one.
 *
 * Not a `fetch` stub: the AWS SDK signs and sends through `node:http` under Node,
 * so a stubbed global would be bypassed and the suite would reach R2. The route
 * takes the call as a seam for exactly this reason.
 */
let heads: Array<Record<string, string>> = [];

function fakeR2(fail?: number): void {
  heads = [];
  http = httpClient(ctx.db, {
    health: {
      headBucket: async (creds) => {
        heads.push({ ...creds });
        if (fail) throw Object.assign(new Error('HeadBucket'), { $metadata: { httpStatusCode: fail } });
      },
    },
  });
  resetHealthCache();
}

beforeEach(() => {
  for (const key of names) process.env[key] = COMPLETE[key];
  resetLogisticsEnv();
  resetHealthCache();
  /* Builds the app, so every case gets the R2 seam along with the fresh cache. */
  fakeR2();
  fakeCouriers();
});

afterEach(() => {
  for (const key of names) delete process.env[key];
  vi.unstubAllGlobals();
  resetLogisticsDeps();
  resetLogisticsEnv();
  resetHealthCache();
});

describe('GET /api/health/services', () => {
  it('answers every configured service as set and healthy', async () => {
    const body = await green();

    expect(find(body, 'paystack').healthy).toBe(true);
    expect(find(body, 'paystack').secrets.PAYSTACK_SECRET_KEY).toMatchObject({ set: true, valid: true, mode: 'test' });
    expect(find(body, 'flutterwave').healthy).toBe(true);
    expect(find(body, 'fez').healthy).toBe(true);
    expect(find(body, 'terminal').healthy).toBe(true);
    expect(find(body, 'mail').healthy).toBe(true);
    expect(find(body, 'clerk').healthy).toBe(true);
    expect(find(body, 'database').healthy).toBe(true);
    expect(body.ok).toBe(true);
    expect(body.status).toBe('ok');
  });

  it('is public, uncacheable, and reports each service once', async () => {
    const body = await green();
    const res = await http.get(`${SERVICES}?fresh=1`);

    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.headers.get('x-request-id')).toBeTruthy();
    expect(new Set(body.services.map((s) => s.name)).size).toBe(body.services.length);
    expect(body.services.map((s) => s.name)).toEqual([
      'database',
      'paystack',
      'flutterwave',
      'fez',
      'terminal',
      'mail',
      'clerk',
      'r2',
      'session',
      'origins',
      'cron',
      'bridge',
      'push',
    ]);
  });

  it('never publishes a credential value', async () => {
    const body = await green();
    const wire = JSON.stringify(body.services);
    for (const value of Object.values(COMPLETE)) {
      expect(wire).not.toContain(value);
    }
    /* A prefix would be a leak too: `sk_live_` says which world a key belongs to
       without the value, and that is the whole of what `mode` is allowed to say. */
    expect(wire).not.toContain('super-private');
    expect(wire).not.toContain('AKIDEXAMPLE');
    /* The credentials reached the probe, so the guard has something to catch. */
    expect(heads[0].secretAccessKey).toBe(COMPLETE.R2_SECRET_ACCESS_KEY);
  });

  it('marks a service whose variable is absent as not set, not unhealthy', async () => {
    delete process.env.PAYSTACK_SECRET_KEY;
    stubFetch(() => ({ status: 200 }));
    const res = await http.get(`${SERVICES}?fresh=1`);
    const body = await json<Summary>(res);

    expect(find(body, 'paystack').secrets.PAYSTACK_SECRET_KEY.set).toBe(false);
    expect(find(body, 'paystack').status).toBe('not_configured');
    expect(find(body, 'paystack').healthy).toBe(false);
    /* It is required, so the deployment is degraded rather than merely off. */
    expect(res.status).toBe(503);
    expect(body.counts.requiredFailing).toBe(1);
    expect(dialed.some((u) => u.includes('paystack'))).toBe(false);
  });

  it('separates a key that is set from a key the provider refuses', async () => {
    stubFetch((url) => (url.includes('api.paystack.co') ? { status: 401, body: { message: 'Invalid API Key' } } : { status: 200 }));
    const res = await http.get(`${SERVICES}?fresh=1`);
    const body = await json<Summary>(res);
    const paystack = find(body, 'paystack');

    expect(paystack.secrets.PAYSTACK_SECRET_KEY).toMatchObject({ set: true, valid: true });
    expect(paystack.healthy).toBe(false);
    expect(paystack.status).toBe('unhealthy');
    expect(paystack.detail).toBe('Invalid API Key');
    expect(res.status).toBe(503);
  });

  it('names a public key pasted into a secret slot before dialling it', async () => {
    process.env.PAYSTACK_SECRET_KEY = 'pk_test_abcdefghij0123456789';
    await green();
    const body = await json<Summary>(await http.get(`${SERVICES}?fresh=1`));
    const paystack = find(body, 'paystack');

    expect(paystack.secrets.PAYSTACK_SECRET_KEY).toMatchObject({ set: true, valid: false });
    expect(paystack.healthy).toBe(false);
    /* The prefix check is the point: no request carrying a publishable key is sent. */
    expect(dialed.some((u) => u.includes('paystack'))).toBe(false);
  });

  it('reports a missing webhook secret beside a healthy gateway', async () => {
    /* The asymmetry this endpoint exists to show: charges work, confirmations 401. */
    delete process.env.PAYSTACK_WEBHOOK_SECRET;
    const body = await green();
    const paystack = find(body, 'paystack');

    expect(paystack.healthy).toBe(true);
    expect(paystack.secrets.PAYSTACK_WEBHOOK_SECRET.set).toBe(false);
  });

  it('calls a gateway with an API key but no webhook hash only partly configured', async () => {
    delete process.env.FLUTTERWAVE_WEBHOOK_HASH;
    const body = await green();
    const flutterwave = find(body, 'flutterwave');

    expect(flutterwave.status).toBe('partially_configured');
    expect(flutterwave.healthy).toBe(false);
    expect(flutterwave.secrets.FLUTTERWAVE_SECRET_KEY.set).toBe(true);
    expect(dialed.some((u) => u.includes('flutterwave'))).toBe(false);
  });

  it('asks a courier through its own ping and carries its environment', async () => {
    let pinged = 0;
    fakeCouriers({
      fez: {
        diagnostics: {
          environment: 'live',
          ping: async () => {
            pinged += 1;
            return { probe: 'POST /order/cost', amountMinor: 420000 };
          },
        },
      } as unknown as LogisticsProvider,
    });
    stubFetch(() => ({ status: 200 }));
    const body = await json<Summary>(await http.get(`${SERVICES}?fresh=1`));
    const fez = find(body, 'fez');

    expect(pinged).toBe(1);
    expect(fez.healthy).toBe(true);
    expect(fez.environment).toBe('live');
    expect(fez.optional).toMatchObject({ amountMinor: 420000 });
  });

  it('reports a courier that refuses as set but unhealthy, in its words not ours', async () => {
    fakeCouriers({
      fez: courier(async () => {
        throw new LogisticsError('provider_rejected', 'Fez Delivery: invalid credentials', { status: 401 });
      }),
    });
    stubFetch(() => ({ status: 200 }));
    const res = await http.get(`${SERVICES}?fresh=1`);
    const body = await json<Summary>(res);
    const fez = find(body, 'fez');

    expect(fez.secrets.FEZ_USER_ID.set).toBe(true);
    expect(fez.healthy).toBe(false);
    expect(fez.status).toBe('unhealthy');
    expect(fez.detail).toBe('Fez Delivery: invalid credentials');
    /* Fez is REQUIRED now. Checkout keeps taking the order on the hand-set zone
       rate, so this report is the only surface where a courier that stopped
       answering is visible at all — see the note on `OPTIONAL`. */
    expect(fez.required).toBe(true);
    expect(body.ok).toBe(false);
    expect(res.status).toBe(503);
  });

  it('treats an absent courier as unconfigured rather than broken', async () => {
    delete process.env.TERMINAL_SECRET_KEY;
    resetLogisticsEnv();
    const body = await green();
    const terminal = find(body, 'terminal');

    expect(terminal.secrets.TERMINAL_SECRET_KEY.set).toBe(false);
    expect(terminal.status).toBe('not_configured');
    expect(body.ok).toBe(true);
  });

  it('flags a sender domain the mail key cannot send from', async () => {
    stubFetch((url) =>
      url.includes('resend.com')
        ? { status: 200, body: { data: [{ name: 'updates.plaspool.com', verified: true }] } }
        : { status: 200 },
    );
    const body = await json<Summary>(await http.get(`${SERVICES}?fresh=1`));
    const mail = find(body, 'mail');

    expect(mail.healthy).toBe(true);
    expect(mail.optional).toMatchObject({ senderDomain: 'plaspool.com', senderNotVerified: true });
  });

  it('says nothing is verified when the key is restricted to no domain', async () => {
    stubFetch((url) => (url.includes('resend.com') ? { status: 200, body: { data: [] } } : { status: 200 }));
    const body = await json<Summary>(await http.get(`${SERVICES}?fresh=1`));

    /* An empty list is not evidence of a mismatch — a restricted key answers one
       even on a verified account — so the flag stays unraised and the count alone
       carries the finding. */
    expect(find(body, 'mail').optional).toEqual({ verifiedDomains: 0, senderDomain: 'plaspool.com' });
  });

  it('names a mail key the provider rejects', async () => {
    stubFetch((url) => (url.includes('resend.com') ? { status: 403, body: { message: 'unauthorized_access' } } : { status: 200 }));
    const body = await json<Summary>(await http.get(`${SERVICES}?fresh=1`));
    const mail = find(body, 'mail');

    expect(mail.status).toBe('unhealthy');
    expect(mail.detail).toBe('unauthorized_access');
  });

  it('reads a send-restricted mail key as working, because sending is all mail asks', async () => {
    /* Measured against the deployed key: 401 carrying this exact sentence, on
       /api/v1/domains, /domains and /api/v1/broadcasts alike. The credential
       authenticates and may send, so the service is up — this refusal was the single
       REQUIRED failure turning a healthy deployment into a 503. */
    stubFetch((url) =>
      url.includes('resend.com')
        ? {
            status: 401,
            body: {
              statusCode: 401,
              message: 'This API key is restricted to only send emails',
              name: 'missing_scope',
            },
          }
        : { status: 200 },
    );
    const body = await json<Summary>(await http.get(`${SERVICES}?fresh=1`));
    const mail = find(body, 'mail');

    expect(mail.healthy).toBe(true);
    expect(mail.status).toBe('healthy');
    expect(mail.detail).toBeUndefined();
    /* No `verifiedDomains`: the cross-check could not run, and a 0 there reads as an
       account with nothing verified rather than a key that is not shown the list. */
    expect(mail.optional).toEqual({
      scope: 'send-only',
      domainsReadable: false,
      senderDomain: 'plaspool.com',
    });
    expect(body.ok).toBe(true);
    expect(body.counts.requiredFailing).toBe(0);
  });

  it('still calls a 401 unhealthy when the provider says the key is simply bad', async () => {
    /* The boundary of the case above. Both answers are 401 with the same three body
       keys, so nothing but the provider's wording separates a key that can send from
       one that is dead — matching any restricted 401, or any 401, would swallow this. */
    stubFetch((url) =>
      url.includes('resend.com')
        ? { status: 401, body: { statusCode: 401, message: 'Invalid API key', name: 'unauthorized' } }
        : { status: 200 },
    );
    const body = await json<Summary>(await http.get(`${SERVICES}?fresh=1`));
    const mail = find(body, 'mail');

    expect(mail.healthy).toBe(false);
    expect(mail.status).toBe('unhealthy');
    expect(mail.detail).toBe('Invalid API key');
    expect(body.ok).toBe(false);
  });

  it('proves the R2 credentials reach the bucket', async () => {
    const body = await green();

    expect(find(body, 'r2').healthy).toBe(true);
    expect(find(body, 'r2').status).toBe('healthy');
    /* Signed against the account host and for the named bucket — the two
       R2-specific details that make or break object access. */
    expect(heads).toEqual([
      {
        accountId: COMPLETE.R2_ACCOUNT_ID,
        bucket: COMPLETE.R2_BUCKET,
        accessKeyId: COMPLETE.R2_ACCESS_KEY_ID,
        secretAccessKey: COMPLETE.R2_SECRET_ACCESS_KEY,
      },
    ]);
    /* The keys are required-by-policy only: media is a legal deployment gap. */
    expect(find(body, 'r2').required).toBe(false);
  });

  it('reads a revoked R2 key as unhealthy rather than unconfigured', async () => {
    fakeR2(403);
    stubFetch(() => ({ status: 200 }));
    const body = await json<Summary>(await http.get(`${SERVICES}?fresh=1`));
    const r2 = find(body, 'r2');

    expect(r2.healthy).toBe(false);
    expect(r2.detail).toBe('the credentials were refused (403)');
    for (const key of ['R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY']) {
      expect(r2.secrets[key].set).toBe(true);
    }
  });

  it('requires a session secret long enough for getEnv to accept', async () => {
    process.env.SESSION_SECRET = 'too-short';
    const body = await green();
    const session = find(body, 'session');

    expect(session.secrets.SESSION_SECRET.set).toBe(true);
    expect(session.healthy).toBe(false);
    expect(session.detail).toContain('32 characters');
    /* The length itself never reaches the wire — only the threshold does. */
    expect(session.detail).not.toContain('9');
    expect(body.ok).toBe(false);
  });

  it('counts an allow-list rather than echoing its hostnames', async () => {
    process.env.APP_ORIGINS = 'https://admin.plaspool.com,https://plaspool.com';
    const body = await green();
    const origins = find(body, 'origins');

    expect(origins.healthy).toBe(true);
    expect(origins.optional).toEqual({ origins: 2 });
    expect(JSON.stringify(origins)).not.toContain('plaspool.com');
  });

  it('reports Clerk as a live or test key from its shape alone', async () => {
    process.env.CLERK_SECRET_KEY = 'sk_live_abcdefghij0123456789';
    const body = await green();
    const clerk = find(body, 'clerk');

    expect(clerk.healthy).toBe(true);
    expect(clerk.secrets.CLERK_SECRET_KEY).toMatchObject({ set: true, valid: true, mode: 'live' });
    expect(dialed.some((u) => u.includes('clerk.com/v1/jwks'))).toBe(true);
  });

  it('counts the keys Clerk serves, which sit at the top level', async () => {
    /* Measured: GET /v1/jwks answers 200 with `{ keys: array(2) }`. Looking inside a
       nested `jwks` object reported 0 forever on a deployment with working sign-in. */
    stubFetch((url) =>
      url.includes('clerk.com') ? { status: 200, body: { keys: [{ kid: 'a' }, { kid: 'b' }] } } : { status: 200 },
    );
    const body = await json<Summary>(await http.get(`${SERVICES}?fresh=1`));

    expect(find(body, 'clerk').optional).toEqual({ keys: 2 });
  });

  it('leaves the Clerk key count out when the answer is not a key set', async () => {
    stubFetch((url) => (url.includes('clerk.com') ? { status: 200, body: {} } : { status: 200 }));
    const body = await json<Summary>(await http.get(`${SERVICES}?fresh=1`));
    const clerk = find(body, 'clerk');

    /* Still healthy on the 200 — the verdict the endpoint owes — but silent about a
       count it could not read, since a published 0 is indistinguishable from an
       instance genuinely serving no keys. */
    expect(clerk.healthy).toBe(true);
    expect(clerk.optional).toBeUndefined();
  });

  it('shares one run between concurrent callers and serves the memo after it', async () => {
    stubFetch(() => ({ status: 200 }));
    const first = await http.get(`${SERVICES}?fresh=1`);
    const again = await http.get(SERVICES);
    const a = await json<Summary>(first);
    const b = await json<Summary>(again);

    expect(b.fromCache).toBe(true);
    expect(b.checkedAt).toBe(a.checkedAt);

    /* `dialed` holds exactly one run's worth of provider calls so far: the memo
       behind it added none. Two simultaneous fresh callers must cost that same
       amount again rather than double it — the count is taken after both settle,
       so a missing shared promise would show up here as twice perRun. */
    const perRun = dialed.length;
    expect(perRun).toBeGreaterThan(0);
    resetHealthCache();
    const before = dialed.length;
    const [one, two] = await Promise.all([
      http.get(`${SERVICES}?fresh=1`),
      http.get(`${SERVICES}?fresh=1`),
    ]);
    await json(one);
    await json(two);
    expect(dialed.length).toBe(before + perRun);
  });

  it('survives a provider it cannot reach without taking the page down', async () => {
    stubFetch((url) => {
      if (url.includes('api.paystack.co')) {
        throw Object.assign(new Error('fetch failed'), { name: 'TypeError' });
      }
      return { status: 200 };
    });
    const body = await json<Summary>(await http.get(`${SERVICES}?fresh=1`));
    const paystack = find(body, 'paystack');

    expect(paystack.status).toBe('unhealthy');
    expect(paystack.detail).toBe('could not be reached');
    /* The rest of the page still answered, which is the point of a per-check boundary. */
    expect(find(body, 'flutterwave').healthy).toBe(true);
    expect(body.services).toHaveLength(13);
  });

  it('reads a Worker binding when process.env has nothing', async () => {
    for (const key of names) delete process.env[key];
    stubFetch(() => ({ status: 200 }));

    /* The Worker shape: a secret binding is an ASYNC getter, and a route that only
       read `process.env` would report every credential missing on a deployment that
       has all of them. */
    const res = await http.app.fetch(
      new Request(`https://studio.test${SERVICES}`),
      { PAYSTACK_SECRET_KEY: Promise.resolve(COMPLETE.PAYSTACK_SECRET_KEY) },
    );
    const body = await json<Summary>(res);
    const paystack = find(body, 'paystack');

    expect(paystack.secrets.PAYSTACK_SECRET_KEY).toMatchObject({ set: true, valid: true });
    expect(paystack.healthy).toBe(true);
  });
});

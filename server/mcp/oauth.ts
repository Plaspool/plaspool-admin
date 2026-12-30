import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { sql } from 'drizzle-orm';
import { Hono } from 'hono';
import { cors } from 'hono/cors';
import { z } from 'zod';
import type { Context } from 'hono';
import { adminOrigin } from '../admin-url';
import { currentDb, currentUser } from '../app-env';
import type { AppEnv } from '../app-env';
import { toEpochMs } from '../db/client';
import type { Db } from '../db/client';
import { getEnv } from '../env';
import { UnauthenticatedError, readJson, str } from '../middleware/errors';
import { clientIp, limit } from '../middleware/ratelimit';
import { requireAdmin, requireAuth } from '../middleware/session';
import { BadRequestError, NotFoundError } from '../repo/errors';
import { rowToAuthUser } from '../repo/users';
import { shopCors, shopPreflight } from '../shop/cart/cors';
import { getCustomer, resolveShopCustomer } from '../shop/cart/identity/customers';
import type { ShopEnv } from '../shop/cart/shop-env';
import { storefrontOrigin } from '../shop/storefront-url';
import type { InternalIdentity } from './identity';
import { getFullWrite, setFullWrite } from './settings';

export type Audience = 'admin' | 'shop';

const CODE_TTL_MS = 5 * 60_000;
const ACCESS_TTL_MS = 60 * 60_000;
const REFRESH_TTL_MS = 60 * 24 * 60 * 60_000;
const REUSE_GRACE_MS = 60_000;

const secret = () => randomBytes(32).toString('base64url');
const hash = (value: string) =>
  createHmac('sha256', getEnv().SESSION_SECRET).update(`mcp:${value}`).digest('hex');

export function audienceOrigin(c: Context<AppEnv>, audience: Audience): string {
  return audience === 'shop' ? storefrontOrigin() : adminOrigin(new URL(c.req.url).origin);
}

export function challenge(c: Context<AppEnv>, audience: Audience): Response {
  const metadata = `${audienceOrigin(c, audience)}/.well-known/oauth-protected-resource/mcp`;
  return c.json({ error: 'invalid_token' }, 401, {
    'www-authenticate': `Bearer error="invalid_token", resource_metadata="${metadata}", scope="${audience}"`,
  });
}

function resourceMetadata(c: Context<AppEnv>, audience: Audience) {
  const origin = audienceOrigin(c, audience);
  return {
    resource: `${origin}/mcp`,
    authorization_servers: [origin],
    scopes_supported: [audience],
    bearer_methods_supported: ['header'],
    resource_name: audience === 'shop' ? 'PlaSpool shop' : 'PlaSpool admin',
  };
}

function serverMetadata(c: Context<AppEnv>, audience: Audience) {
  const origin = audienceOrigin(c, audience);
  const base = audience === 'shop' ? `${origin}/oauth` : `${origin}/api/oauth/admin`;
  return {
    issuer: origin,
    authorization_endpoint: `${base}/authorize`,
    token_endpoint: `${base}/token`,
    registration_endpoint: `${base}/register`,
    revocation_endpoint: `${base}/revoke`,
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256'],
    token_endpoint_auth_methods_supported: ['none'],
    scopes_supported: [audience],
    authorization_response_iss_parameter_supported: true,
  };
}

const LOOPBACK = new Set(['localhost', '127.0.0.1', '[::1]']);
const UNSAFE_SCHEMES = new Set(['javascript:', 'data:', 'vbscript:', 'file:', 'blob:', 'about:', 'ws:', 'wss:', 'ftp:']);

function validRedirect(raw: string): boolean {
  try {
    const url = new URL(raw);
    if (url.hash || url.username || url.password) return false;
    if (url.protocol === 'https:') return true;
    if (url.protocol === 'http:') return LOOPBACK.has(url.hostname);
    return !UNSAFE_SCHEMES.has(url.protocol);
  } catch {
    return false;
  }
}

/* RFC 8252 7.3: a native app picks its loopback port at run time, so the port is not compared. */
function redirectMatches(registered: string, given: string): boolean {
  if (registered === given) return true;
  const a = new URL(registered);
  const b = new URL(given);
  return (
    a.protocol === 'http:' && b.protocol === 'http:' && LOOPBACK.has(a.hostname) &&
    a.hostname === b.hostname && a.pathname === b.pathname && a.search === b.search
  );
}

interface Client {
  id: string;
  name: string;
  redirectUris: string[];
}

async function getClient(db: Db, audience: Audience, id: string): Promise<Client | null> {
  const res = await db.execute(sql`
    SELECT id, name, redirect_uris FROM mcp_clients WHERE id = ${id} AND audience = ${audience}`);
  const row = res.rows[0];
  if (!row) return null;
  const uris = typeof row.redirect_uris === 'string' ? JSON.parse(row.redirect_uris) : row.redirect_uris;
  return { id: String(row.id), name: String(row.name), redirectUris: uris as string[] };
}

const AuthorizeParams = z.object({
  client_id: str().min(1).max(100),
  redirect_uri: str().min(1).max(2000).refine(validRedirect),
  response_type: z.literal('code'),
  code_challenge: str().regex(/^[A-Za-z0-9_-]{43}$/),
  code_challenge_method: z.literal('S256'),
  state: str().max(4000).optional(),
  scope: str().max(500).optional(),
  resource: str().max(500).optional(),
});

async function checkAuthorize(c: Context<AppEnv>, audience: Audience, input: unknown) {
  const parsed = AuthorizeParams.safeParse(input);
  if (!parsed.success) throw new BadRequestError(String(parsed.error.issues[0]?.path[0] ?? 'request'));
  const params = parsed.data;
  const client = await getClient(currentDb(c), audience, params.client_id);
  if (!client) throw new BadRequestError('client_id');
  if (!client.redirectUris.some((uri) => redirectMatches(uri, params.redirect_uri))) {
    throw new BadRequestError('redirect_uri');
  }
  if (params.resource && params.resource.replace(/\/$/, '') !== `${audienceOrigin(c, audience)}/mcp`) {
    throw new BadRequestError('resource');
  }
  return { params, client };
}

async function approve(c: Context<AppEnv>, audience: Audience, subjectId: string) {
  const body = await readJson(c, z.object({ params: z.record(z.string(), z.string()), allow: z.boolean() }).strict());
  const { params } = await checkAuthorize(c, audience, body.params);
  const to = new URL(params.redirect_uri);
  if (params.state !== undefined) to.searchParams.set('state', params.state);
  to.searchParams.set('iss', audienceOrigin(c, audience));
  if (!body.allow) {
    to.searchParams.set('error', 'access_denied');
    return c.json({ redirectTo: to.toString() });
  }
  const code = secret();
  await currentDb(c).execute(sql`
    INSERT INTO mcp_codes (code_hash, client_id, subject_id, redirect_uri, code_challenge, expires_at)
    VALUES (${hash(code)}, ${params.client_id}, ${subjectId}, ${params.redirect_uri},
            ${params.code_challenge}, ${Date.now() + CODE_TTL_MS})`);
  to.searchParams.set('code', code);
  return c.json({ redirectTo: to.toString() });
}

function tokenResponse(c: Context<AppEnv>, audience: Audience, access: string, refresh: string) {
  return c.json(
    {
      access_token: access,
      token_type: 'Bearer',
      expires_in: ACCESS_TTL_MS / 1000,
      refresh_token: refresh,
      scope: audience,
    },
    200,
    { 'cache-control': 'no-store' },
  );
}

const oauthError = (c: Context<AppEnv>, error: string) =>
  c.json({ error }, 400, { 'cache-control': 'no-store' });

async function exchangeCode(c: Context<AppEnv>, audience: Audience, form: Record<string, string>) {
  const db = currentDb(c);
  const now = Date.now();
  /* Single use: the delete is the claim, so two racing exchanges cannot both win. */
  const res = await db.execute(sql`
    DELETE FROM mcp_codes c USING mcp_clients k
     WHERE c.code_hash = ${hash(form.code ?? '')} AND k.id = c.client_id AND k.audience = ${audience}
    RETURNING c.client_id, c.subject_id, c.redirect_uri, c.code_challenge, c.expires_at`);
  const row = res.rows[0];
  if (
    !row || toEpochMs(row.expires_at) <= now ||
    row.client_id !== form.client_id || row.redirect_uri !== form.redirect_uri
  ) return oauthError(c, 'invalid_grant');

  const expected = Buffer.from(String(row.code_challenge));
  const actual = Buffer.from(createHash('sha256').update(form.code_verifier ?? '').digest('base64url'));
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) return oauthError(c, 'invalid_grant');

  const access = secret();
  const refresh = secret();
  await db.execute(sql`
    INSERT INTO mcp_tokens (id, client_id, audience, subject_id, access_hash, access_expires_at,
                            refresh_hash, refresh_expires_at, rotated_at, created_at)
    VALUES (${`mct_${randomBytes(12).toString('hex')}`}, ${String(row.client_id)}, ${audience},
            ${String(row.subject_id)}, ${hash(access)}, ${now + ACCESS_TTL_MS},
            ${hash(refresh)}, ${now + REFRESH_TTL_MS}, ${now}, ${now})`);
  await db.execute(sql`
    WITH codes AS (DELETE FROM mcp_codes WHERE expires_at <= ${now})
    DELETE FROM mcp_tokens WHERE refresh_expires_at <= ${now}`).catch(() => undefined);
  return tokenResponse(c, audience, access, refresh);
}

async function rotate(c: Context<AppEnv>, audience: Audience, form: Record<string, string>) {
  const db = currentDb(c);
  const now = Date.now();
  const given = hash(form.refresh_token ?? '');
  const access = secret();
  const refresh = secret();
  const res = await db.execute(sql`
    UPDATE mcp_tokens
       SET access_hash = ${hash(access)}, access_expires_at = ${now + ACCESS_TTL_MS},
           refresh_hash = ${hash(refresh)}, refresh_expires_at = ${now + REFRESH_TTL_MS},
           previous_refresh_hash = ${given}, rotated_at = ${now}
     WHERE refresh_hash = ${given} AND audience = ${audience}
       AND client_id = ${form.client_id ?? ''} AND refresh_expires_at > ${now}
    RETURNING 1`);
  if (res.rows.length > 0) return tokenResponse(c, audience, access, refresh);
  /* A spent refresh token replayed later means it leaked, so the whole grant ends. */
  await db.execute(sql`
    DELETE FROM mcp_tokens
     WHERE previous_refresh_hash = ${given} AND rotated_at < ${now - REUSE_GRACE_MS}`);
  return oauthError(c, 'invalid_grant');
}

export async function resolveBearer(
  db: Db,
  audience: Audience,
  header: string | undefined,
): Promise<{ tokenId: string; identity: InternalIdentity } | null> {
  const token = /^Bearer ([A-Za-z0-9_-]{20,100})$/i.exec(header ?? '')?.[1];
  if (!token) return null;
  const res = await db.execute(sql`
    SELECT id, subject_id FROM mcp_tokens
     WHERE access_hash = ${hash(token)} AND audience = ${audience} AND access_expires_at > ${Date.now()}`);
  const row = res.rows[0];
  if (!row) return null;
  const tokenId = String(row.id);
  if (audience === 'shop') {
    const customer = await getCustomer(db, String(row.subject_id));
    return customer ? { tokenId, identity: { db, customer } } : null;
  }
  const users = await db.execute(sql`
    SELECT id, email, display_name, role FROM users
     WHERE id = ${String(row.subject_id)}::uuid AND disabled_at IS NULL`);
  return users.rows[0] ? { tokenId, identity: { db, user: rowToAuthUser(users.rows[0]) } } : null;
}

export const mcpCors = cors({
  origin: '*',
  allowMethods: ['GET', 'POST', 'DELETE', 'OPTIONS'],
  exposeHeaders: ['WWW-Authenticate', 'Mcp-Session-Id', 'Mcp-Protocol-Version'],
});

export function createOAuthRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.use('/.well-known/*', mcpCors);
  app.use('/api/oauth/*', mcpCors);

  for (const suffix of ['', '/mcp']) {
    app.get(`/.well-known/oauth-protected-resource${suffix}`, (c) => c.json(resourceMetadata(c, 'admin')));
    app.get(`/.well-known/oauth-authorization-server${suffix}`, (c) => c.json(serverMetadata(c, 'admin')));
  }

  for (const audience of ['admin', 'shop'] as const) {
    const base = `/api/oauth/${audience}`;
    app.get(`${base}/oauth-protected-resource`, (c) => c.json(resourceMetadata(c, audience)));
    app.get(`${base}/oauth-authorization-server`, (c) => c.json(serverMetadata(c, audience)));

    app.post(`${base}/register`, async (c) => {
      await limit(c, `mcp-register:${clientIp(c)}`, 60, 60 * 60_000);
      const parsed = z
        .object({
          client_name: str().trim().max(200).optional(),
          redirect_uris: z.array(str().max(2000).refine(validRedirect)).min(1).max(10),
        })
        .safeParse(await c.req.json().catch(() => null));
      if (!parsed.success) return oauthError(c, 'invalid_client_metadata');
      const id = `mcp_${randomBytes(16).toString('hex')}`;
      const name = parsed.data.client_name || 'An AI assistant';
      await currentDb(c).execute(sql`
        INSERT INTO mcp_clients (id, audience, name, redirect_uris, created_at)
        VALUES (${id}, ${audience}, ${name}, ${JSON.stringify(parsed.data.redirect_uris)}::jsonb, ${Date.now()})`);
      return c.json(
        {
          client_id: id,
          client_name: name,
          redirect_uris: parsed.data.redirect_uris,
          grant_types: ['authorization_code', 'refresh_token'],
          response_types: ['code'],
          token_endpoint_auth_method: 'none',
          scope: audience,
        },
        201,
      );
    });

    app.get(`${base}/authorize`, async (c) => {
      await checkAuthorize(c, audience, c.req.query());
      const query = new URL(c.req.url).search;
      const origin = audienceOrigin(c, audience);
      return c.redirect(audience === 'shop' ? `${origin}/connect${query}` : `${origin}/#/connect${query}`);
    });

    app.get(`${base}/client/:id`, async (c) => {
      const client = await getClient(currentDb(c), audience, c.req.param('id'));
      if (!client) throw new NotFoundError('client');
      return c.json({ name: client.name });
    });

    app.post(`${base}/token`, async (c) => {
      await limit(c, `mcp-token:${clientIp(c)}`, 300, 60_000);
      const form = Object.fromEntries(new URLSearchParams(await c.req.text()));
      if (form.grant_type === 'authorization_code') return exchangeCode(c, audience, form);
      if (form.grant_type === 'refresh_token') return rotate(c, audience, form);
      return oauthError(c, 'unsupported_grant_type');
    });

    app.post(`${base}/revoke`, async (c) => {
      const token = hash(new URLSearchParams(await c.req.text()).get('token') ?? '');
      await currentDb(c).execute(sql`
        DELETE FROM mcp_tokens
         WHERE audience = ${audience} AND (access_hash = ${token} OR refresh_hash = ${token})`);
      return c.body(null, 200);
    });
  }
  return app;
}

async function listConnections(c: Context<AppEnv>, audience: Audience, subjectId: string) {
  const res = await currentDb(c).execute(sql`
    SELECT k.id, k.name, MIN(t.created_at) AS connected_at
      FROM mcp_tokens t JOIN mcp_clients k ON k.id = t.client_id
     WHERE t.audience = ${audience} AND t.subject_id = ${subjectId} AND t.refresh_expires_at > ${Date.now()}
     GROUP BY k.id, k.name ORDER BY connected_at DESC`);
  const connections = res.rows.map((row) => ({
    clientId: String(row.id),
    name: String(row.name),
    connectedAt: Number(row.connected_at),
  }));
  return c.json({ connections });
}

async function disconnect(c: Context<AppEnv>, audience: Audience, subjectId: string) {
  const clientId = c.req.param('clientId') ?? '';
  /* Unspent codes go too, or one could be exchanged just after the disconnect. */
  await currentDb(c).execute(sql`
    WITH codes AS (DELETE FROM mcp_codes WHERE client_id = ${clientId} AND subject_id = ${subjectId})
    DELETE FROM mcp_tokens
     WHERE client_id = ${clientId} AND audience = ${audience} AND subject_id = ${subjectId}`);
  return c.body(null, 204);
}

async function shopperId(c: Context<AppEnv>): Promise<string> {
  const customer = await resolveShopCustomer(c);
  if (!customer) throw new UnauthenticatedError();
  return customer.id;
}

/** Mounted below `originGuard` and the session: consent is a signed-in person on our own page. */
export function createConsentRoutes(): Hono<AppEnv> {
  const app = new Hono<AppEnv>();
  app.post('/mcp-consent/admin', requireAuth(), (c) => approve(c, 'admin', currentUser(c).id));
  app.get('/mcp-settings', requireAuth(), async (c) => c.json({ fullWrite: await getFullWrite(currentDb(c)) }));
  app.put('/mcp-settings', requireAdmin(), async (c) => {
    const { fullWrite } = await readJson(c, z.object({ fullWrite: z.boolean() }).strict());
    await setFullWrite(currentDb(c), fullWrite, currentUser(c).id);
    return c.json({ fullWrite });
  });
  app.get('/mcp-connections/admin', requireAuth(), (c) => listConnections(c, 'admin', currentUser(c).id));
  app.delete('/mcp-connections/admin/:clientId', requireAuth(), (c) => disconnect(c, 'admin', currentUser(c).id));

  for (const path of ['/shop/mcp-consent', '/shop/mcp-connections', '/shop/mcp-connections/:clientId']) {
    app.use(path, shopCors<AppEnv>());
    app.options(path, (c) => shopPreflight(c as unknown as Context<ShopEnv>));
  }
  app.post('/shop/mcp-consent', async (c) => approve(c, 'shop', await shopperId(c)));
  app.get('/shop/mcp-connections', async (c) => listConnections(c, 'shop', await shopperId(c)));
  app.delete('/shop/mcp-connections/:clientId', async (c) => disconnect(c, 'shop', await shopperId(c)));
  return app;
}

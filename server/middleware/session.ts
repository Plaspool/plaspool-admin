import { internalIdentity } from '../mcp/identity';
import type { Context, MiddlewareHandler } from 'hono';
import { deleteCookie, getCookie, setCookie } from 'hono/cookie';
import { resolveSession } from '../repo/users';
import { ForbiddenError, UnauthenticatedError } from './errors';
import { currentDb } from '../app-env';
import type { AppEnv } from '../app-env';

/**
 * Sessions on the wire (spec §6).
 *
 * `__Host-` is not decoration. The prefix is enforced by the browser: a cookie
 * whose name starts with it is rejected unless it is `Secure`, has `Path=/` and
 * carries NO `Domain` attribute. That last one is the point — without it, a
 * subdomain (a preview deployment, a marketing site, anything an attacker gets
 * to host on the registrable domain) can set a cookie that the app then treats
 * as a session, which is session fixation with no XSS required.
 *
 * `SameSite=Lax` rather than `Strict`: `Strict` means a link from an email or
 * from anywhere else lands the writer on a logged-out app, which is how people
 * conclude the login is broken. `Lax` still withholds the cookie on every
 * cross-site POST, and the `Origin` check in `origin.ts` covers the top-level
 * navigation `Lax` does allow.
 */
export const SESSION_COOKIE = '__Host-studio_session';

/**
 * Resolve the cookie into a user, or into `null`. NEVER a 401 by itself.
 *
 * Separating "who is this" from "must there be someone" is what lets
 * `GET /api/auth/me` answer 401 through the same code path that lets
 * `POST /api/auth/logout` succeed for a session that has already expired —
 * a logout that 401s leaves the cookie in the browser, which is the one thing
 * logout exists to prevent.
 */
export function sessionMiddleware(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const internal = internalIdentity(c.req.raw);
    if (internal) {
      c.set('user', internal.user ?? null);
      return next();
    }
    const token = getCookie(c, SESSION_COOKIE);
    /*
     * `currentDb` is only reached when a cookie is present, which is what keeps
     * an anonymous request from building a database client to be told it is
     * anonymous — the difference between a 401 and a 500 on a deployment whose
     * DATABASE_URL is wrong.
     */
    c.set('user', token ? await resolveSession(currentDb(c), token) : null);
    await next();
  };
}

/** 401 unless a session resolved. */
export function requireAuth(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    if (!c.get('user')) throw new UnauthenticatedError();
    await next();
  };
}

/**
 * Owner only — the handful of routes where the singular account is the point:
 * destroying everything, and nothing else since migration 0680 widened the
 * team model. Most former `requireOwner()` sites became `requireAdmin()`.
 *
 * 401 before 403, so an anonymous caller learns nothing about which routes are
 * owner-only that they could not learn from the source anyway, and an
 * authenticated writer gets the accurate answer.
 */
export function requireOwner(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const user = c.get('user');
    if (!user) throw new UnauthenticatedError();
    if (user.role !== 'owner') throw new ForbiddenError();
    await next();
  };
}

/**
 * Owner or developer — the "full access" pair of `shared/roles.ts`
 * (migration 0680). Everything that used to be the owner's alone except the
 * team rules and destroy: refunds, cancels, sweeps, discount writes, the
 * email marketing surface.
 *
 * A ROLE CHECK AND NOT `hasDomain(role, 'danger')`, deliberately: this guard
 * marks routes where the ACTOR must be one of the two trusted tiers, however
 * the domain matrix evolves. Routing it through the matrix would let a future
 * grant quietly widen refunds.
 */
export function requireAdmin(): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const user = c.get('user');
    if (!user) throw new UnauthenticatedError();
    if (user.role !== 'owner' && user.role !== 'developer') throw new ForbiddenError();
    await next();
  };
}

/**
 * `Max-Age` is derived from the session's own expiry rather than fixed at 30
 * days, so a session capped by the 90-day absolute ceiling (spec §6) gets a
 * cookie that dies with it instead of one that outlives it and produces a
 * silent 401 on the next write.
 */
export function setSessionCookie(
  c: Context<AppEnv>,
  token: string,
  expiresAt: number,
): void {
  setCookie(c, SESSION_COOKIE, token, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
    maxAge: Math.max(0, Math.floor((expiresAt - Date.now()) / 1000)),
  });
}

/**
 * The attributes must match the ones the cookie was set with or the browser
 * treats the deletion as a different cookie and keeps the original.
 */
export function clearSessionCookie(c: Context<AppEnv>): void {
  deleteCookie(c, SESSION_COOKIE, {
    httpOnly: true,
    secure: true,
    sameSite: 'Lax',
    path: '/',
  });
}

/** The raw token from the cookie, for logout's session delete. */
export function sessionToken(c: Context<AppEnv>): string | undefined {
  return getCookie(c, SESSION_COOKIE);
}

import type { Context } from 'hono';
import type { Db } from './db/client';
import type { AuthUser } from '../shared/types';
import { UnauthenticatedError } from './middleware/errors';

/**
 * The Hono environment every middleware and every route shares.
 *
 * IN ITS OWN FILE, not in `server/index.ts`, so the middleware modules do not
 * have to import the app they are mounted into. The cycle would be erased at
 * runtime (`AppEnv` is a type and `verbatimModuleSyntax` drops it) but it would
 * still be a cycle in the module graph, and the two helpers below are real
 * values that cannot be.
 */
export type AppEnv = {
  /**
   * What the runtime hands a request, as far as the server is concerned.
   *
   * DECLARED HERE RATHER THAN IMPORTED FROM `worker/index.ts`, because the
   * dependency runs the other way — the Worker builds this app — and a `server/`
   * module that names the entry point it is mounted into is a cycle in the module
   * graph even when the import is type-only. Structural typing is what joins the
   * two: `WorkerEnv` satisfies this by having more.
   *
   * EVERY MEMBER OPTIONAL, AND THE KEY ITSELF TOO. The legacy Vercel function has
   * no asset binding and `app.fetch(request)` with no env at all is a legal call,
   * so anything read from here has to answer for its absence rather than assume
   * the Worker. A required key would also break every `ShopEnv & AppEnv` in the
   * cart routes, which intersect two environments rather than extend this one.
   */
  Bindings?: {
    /** The Worker's own static bundle — see `logistics/routes.ts#brandLogo`. */
    ASSETS?: { fetch: (request: Request) => Promise<Response> };
    /** Workers AI, for the analytics assistant. */
    AI?: { run: (model: string, input: Record<string, unknown>) => Promise<unknown> };
  };
  Variables: {
    /** Null until `sessionMiddleware` runs, and null for an anonymous caller. */
    user: AuthUser | null;
    /**
     * The handle, BEHIND A FUNCTION, and read through `currentDb(c)`.
     *
     * The plan's interface is `const db = c.get('db')` — an eagerly resolved
     * handle set by a middleware. Measured against a booted dev server, that
     * turns three different answers into the same 500: `getDb()` builds the
     * Neon client from `DATABASE_URL` and throws if it cannot, so a request
     * that never touches the database still pays for one. An unrouted
     * `/api/nope` answered 500 instead of 404, an anonymous `/api/auth/me`
     * answered 500 instead of 401, and — the one that matters — a forged
     * cross-origin `POST` answered 500 instead of 403, i.e. the CSRF refusal
     * depended on the database client constructing.
     *
     * Lazy, it is resolved on the first `currentDb(c)` and memoised for the
     * rest of the request, so those three paths never reach it. Named
     * `dbFactory` rather than `db` so nobody can follow the plan's snippet
     * literally and get a function where they expected a handle.
     */
    dbFactory: () => Db;
    requestId: string;
    /**
     * The exact-match allow-list this request was judged against.
     *
     * Shared with the routes rather than re-read, so the invite URL and the
     * CSRF guard cannot disagree about what this deployment's origin is — and
     * so neither is ever built from an attacker-controlled `Host` header.
     */
    origins: readonly string[];
  };
};

/**
 * The session user, or a 401.
 *
 * Every mutating route is already behind `requireAuth()`, so this never throws
 * in practice — which is exactly why it exists rather than a `!`. A route added
 * later and mounted in the wrong place would silently get `null` and take a
 * permission decision against it; here it gets a 401 instead.
 */
export function currentUser(c: Context<AppEnv>): AuthUser {
  const user = c.get('user');
  if (!user) throw new UnauthenticatedError();
  return user;
}

/**
 * The request-scoped database handle, resolved on first use.
 *
 * THE ONLY WAY TO GET ONE. Every route and every middleware goes through here,
 * so "was a database needed for this request" is answered by whether anything
 * called this function rather than by where a middleware happens to sit in the
 * chain.
 */
export function currentDb(c: Context<AppEnv>): Db {
  return c.get('dbFactory')();
}

import { z } from 'zod';
import type { ZodError, ZodType } from 'zod';
import type { Context } from 'hono';
import {
  BadRequestError,
  FeaturedConflictError,
  InvalidDocumentError,
  NotFeaturableError,
  NotFoundError,
  PreconditionFailedError,
  StaleWriteError,
} from '../repo/errors';
import { DuplicateEmailError, UserInputError } from '../repo/users';
import { isDatabaseDown } from '../db/client';
import { MailNotConfiguredError } from '../mail/port';
import { RefundFailedError } from '../shop/payments/refund-failure';

/**
 * The error contract (spec §8), in one place.
 *
 * | Condition                       | Status | Body                                           |
 * | ------------------------------- | ------ | ---------------------------------------------- |
 * | Not authenticated               | 401    | `{ error: 'unauthenticated' }`                  |
 * | Authenticated, not permitted    | 403    | `{ error: 'forbidden' }`, `reason` only when the |
 * |                                 |        | refusal turns on the caller's OWN state          |
 * | Post absent or destroyed        | 404    | `{ error: 'gone' }`                             |
 * | Malformed request               | 400    | `{ error: 'bad_request', detail }`              |
 * | Document fails validation       | 422    | `{ error: 'invalid_document', path }`           |
 * | Post cannot be featured         | 422    | `{ error: 'not_featurable', reason }`           |
 * | Featured rail full or moved     | 409    | `{ error: 'featured_full'\|'featured_stale', limit, items }` |
 * | CAS lost                        | 409    | `{ error: 'stale_write', expected, actual, post }` |
 * | Lifecycle op refused, no race   | 409    | `{ error: 'precondition_failed', operation, post }` |
 * | Rate limited                    | 429    | `{ error: 'rate_limited', retryAfter }`         |
 * | Gateway did not refund          | 422    | `{ error: 'refund_failed', provider, outcome, code }` |
 * | Database not answering          | 503    | `{ error: 'unavailable', retryAfter }`          |
 * | Unhandled                       | 500    | `{ error: 'internal', requestId }`              |
 *
 * TWO RULES DECIDE EVERY LINE BELOW.
 *
 * **A 500 is transient by the client's retry policy** (spec §8): 5xx and
 * network errors are retried five times with backoff, while 401/403/404/409/422
 * stop. So every input that can never be accepted has to be a 4xx — a NUL byte,
 * a cursor from another sort, an unknown body key — or the client spends 30
 * seconds re-asking a question that has one permanent answer. Anything that
 * falls through to 500 here is a bug in this table, not a bug in the client.
 *
 * **Nothing that is not on the table is described to the caller.** A 500 body
 * is exactly `{ error, requestId }`: no message, no stack, no SQLSTATE. The
 * detail goes to the log beside the same `requestId`, which is what makes an
 * incident traceable without making the error surface an information channel.
 */

/** 401. Thrown by `requireAuth()`; there is no session. */
export class UnauthenticatedError extends Error {
  constructor() {
    super('unauthenticated');
    this.name = 'UnauthenticatedError';
  }
}

/**
 * 403. A session exists and is not permitted — a foreign `Origin`, a writer
 * reaching for an owner-only route, a writer editing someone else's post.
 *
 * DELIBERATELY THE SAME ANSWER FOR ALL THREE. A 403 that explained which of
 * them applied would tell an unauthenticated caller whether a post exists and
 * whether they wrote it.
 */
export class ForbiddenError extends Error {
  /**
   * WHY THIS EXISTS AGAINST THE PARAGRAPH ABOVE, AND WHERE THE LINE IS.
   *
   * The rule above is about not describing OTHER PEOPLE'S state to a caller —
   * whether a post exists, whether they wrote it. A `reason` that describes the
   * CALLER'S OWN state tells them nothing they could not already establish
   * about themselves: "you have not bought this" is a fact about their own
   * order history, and "you already reviewed this" about their own review.
   *
   * It is not decoration. Without it the storefront cannot tell "sign in" from
   * "you cannot do this yet" and has to guess, which it will get wrong in the
   * direction that wastes somebody's typing (brief §4). Undefined stays exactly
   * the old body, so every existing thrower is unchanged.
   *
   * DO NOT reach for this to explain a refusal that turns on somebody else's
   * data. That is the case the class comment forbids and it has not moved.
   */
  readonly reason?: string;

  constructor(reason?: string) {
    super('forbidden');
    this.name = 'ForbiddenError';
    this.reason = reason;
  }
}

/** 429, carrying the seconds until the window ends. */
export class RateLimitedError extends Error {
  readonly retryAfter: number;
  constructor(retryAfter: number) {
    super('rate_limited');
    this.name = 'RateLimitedError';
    this.retryAfter = retryAfter;
  }
}

interface Mapped {
  status: number;
  body: Record<string, unknown>;
  headers?: Record<string, string>;
}

function map(err: unknown): Mapped | null {
  if (err instanceof UnauthenticatedError) {
    return { status: 401, body: { error: 'unauthenticated' } };
  }
  if (err instanceof ForbiddenError) {
    /* The key is ABSENT rather than null when there is no reason, so the
       hundreds of existing 403s serialise byte-identically to before. */
    return {
      status: 403,
      body: err.reason === undefined ? { error: 'forbidden' } : { error: 'forbidden', reason: err.reason },
    };
  }
  if (err instanceof NotFoundError) {
    return { status: 404, body: { error: 'gone' } };
  }
  if (err instanceof BadRequestError) {
    return { status: 400, body: { error: 'bad_request', detail: err.detail } };
  }
  if (err instanceof InvalidDocumentError) {
    /*
     * `reason` rides along beside the spec's `path`. The path says WHERE and
     * the reason says WHAT, and a client that cannot tell `too_deep` from
     * `bad_protocol` can only say "this document is invalid" to a writer who
     * has just lost the ability to save.
     */
    return {
      status: 422,
      body: { error: 'invalid_document', path: err.path, reason: err.reason },
    };
  }
  if (err instanceof StaleWriteError) {
    return {
      status: 409,
      body: {
        error: 'stale_write',
        expected: err.expected,
        actual: err.actual,
        // Spec §4.3: the server's current post rides along so the conflict
        // banner's "Load theirs" renders with no second round trip.
        post: err.post,
      },
    };
  }
  if (err instanceof PreconditionFailedError) {
    /*
     * A DIFFERENT 409 FROM `stale_write`, and that is the point (spec §4.2).
     * "The post is already published" is not "someone else got there first";
     * collapsed into one, the refusal arrived with `expected === actual`, which
     * no conflict banner can render and which a client could only tell apart
     * from a real race by comparing two numbers and guessing.
     */
    return {
      status: 409,
      body: {
        error: 'precondition_failed',
        operation: err.operation,
        post: err.post,
      },
    };
  }
  if (err instanceof NotFeaturableError) {
    /*
     * A 422 BESIDE `invalid_document`, not a second 400. The request is
     * well-formed and the caller is permitted; the post's STATE is what refuses,
     * which is the same class of failure "this document is invalid" is. And a
     * 4xx rather than a 5xx for the rule at the top of this file: a draft does
     * not become published in the ~30 seconds the client would spend retrying.
     *
     * `reason` rides along so the admin can say "publish this first" instead of
     * "no" — the same argument `invalid_document` makes for carrying `reason`
     * beside `path`.
     */
    return {
      status: 422,
      body: { error: 'not_featurable', reason: err.reason },
    };
  }
  if (err instanceof FeaturedConflictError) {
    /*
     * A THIRD 409, and it carries a COLLECTION rather than a post.
     *
     * `stale_write` and `precondition_failed` are both about one post's
     * revision and are rendered by the editor's conflict banner. This is about
     * the rail: the storefront's contract requires that a refused fifth feature
     * NAME the current four, so the admin can offer "unfeature one of these"
     * instead of a dead error. `items` is that list, and a stale reorder uses
     * the same body to re-render from the truth.
     */
    return {
      status: 409,
      body: { error: err.reason, limit: err.limit, items: err.items },
    };
  }
  if (err instanceof RateLimitedError) {
    return {
      status: 429,
      body: { error: 'rate_limited', retryAfter: err.retryAfter },
      // The standard header as well as the body: a proxy or a browser devtool
      // reads this one, and it costs nothing to be honest in both places.
      headers: { 'Retry-After': String(err.retryAfter) },
    };
  }

  /*
   * The repo's user-facing errors, which have no row of their own in §8.
   *
   * All three are permanent conditions the caller can act on, so all three are
   * 400 rather than 500 — a 500 would be retried five times for an invite that
   * will never become valid and a password that will never become long enough.
   * `detail` names the FIELD and never the value: `UserInputError` is thrown
   * about a password, and a message echoing one into a response is a password
   * in a log the first time anyone captures traffic.
   */
  if (err instanceof UserInputError) {
    return { status: 400, body: { error: 'bad_request', detail: err.field } };
  }
  /*
   * `InviteError` and `PasswordResetError` had rows here until Clerk became
   * the only auth (2026-09-01). Both were thrown by routes that no longer
   * exist — accept-invite and password reset — and nothing throws either
   * class now, so the classes went with the rows. A refused invite is not
   * silently unmapped: `claimInviteForEmail` answers `null` and the Clerk
   * exchange turns that into its own named 403 `not_invited`, which is a
   * better refusal than the 400 this used to produce.
   */
  if (err instanceof DuplicateEmailError) {
    return { status: 400, body: { error: 'bad_request', detail: 'email' } };
  }
  /*
   * 501, matching the shop's `NotImplementedError` row: the deployment has no
   * mailer wired, which is a permanent condition for this request and a
   * configuration problem rather than a caller problem. `feature` names the
   * capability; the missing VARIABLE names live in the message, which is logged
   * and never sent.
   */
  if (err instanceof MailNotConfiguredError) {
    return { status: 501, body: { error: 'not_implemented', feature: err.feature } };
  }
  /*
   * A REFUND THE GATEWAY DID NOT CARRY OUT (`shop/payments/refund-failure.ts`).
   * It had no row, so Flutterwave refusing a refund in production reached the
   * owner as `internal`. 422 and not a 5xx: the client retries a 5xx, and a
   * retry cannot change the answer. Enumerated fields only — the gateway's own
   * words never leave the adapter.
   */
  if (err instanceof RefundFailedError) {
    return {
      status: 422,
      body: { error: 'refund_failed', provider: err.provider, outcome: err.outcome, code: err.code },
    };
  }

  return null;
}

/**
 * What gets logged for a 500, and what does not.
 *
 * `guardDb` has already discarded the driver error — a `DrizzleQueryError`
 * carries `Failed query: INSERT INTO users …\nparams: alice@example.com,scrypt$…`
 * in its own message AND its stack, so `console.error(err)` on any 500 path
 * writes an account email and an offline-crackable hash into the log. What
 * arrives here is a `DbError` holding SQLSTATE and relation names only.
 *
 * This function is the second half of that guarantee: it logs NAMED FIELDS
 * rather than the error object, so a future error type carrying a `params` or
 * a `query` property cannot re-open the leak by being passed to `console.error`
 * whole. `stack` is included because it is where a 500 is actually diagnosed
 * from, and because a scrubbed `DbError` builds its own stack from
 * `captureStackTrace` rather than inheriting the driver's.
 */
export function logLine(err: unknown, requestId: string): Record<string, unknown> {
  const e = err instanceof Error ? err : null;
  return {
    requestId,
    name: e?.name ?? typeof err,
    message: e?.message ?? '',
    stack: e?.stack ?? '',
  };
}

/**
 * The one place an error becomes a response.
 *
 * Returns a `Response` rather than taking a `Context`, so it is a pure function
 * of `(error, requestId)` and the whole §8 table can be exercised without an
 * HTTP request — which is what lets every row be pinned, including the rows
 * whose routes do not exist yet.
 */
export function toResponse(err: unknown, requestId: string): Response {
  const mapped = map(err);

  if (!mapped) {
    // eslint-disable-next-line no-console -- the 500 log is the only record of what happened
    console.error('[api]', JSON.stringify(logLine(err, requestId)));
  }

  const { status, body, headers } =
    mapped ??
    (isDatabaseDown(err)
      ? { status: 503, body: { error: 'unavailable', retryAfter: 30 }, headers: { 'Retry-After': '30' } }
      : { status: 500, body: { error: 'internal' }, headers: undefined });

  return new Response(JSON.stringify({ ...body, requestId }), {
    status,
    headers: {
      'content-type': 'application/json; charset=UTF-8',
      'x-request-id': requestId,
      ...headers,
    },
  });
}

// ------------------------------------------------------------ request bodies

/**
 * The first issue's PATH, and never its value.
 *
 * Zod's own `message` quotes the offending input for several issue codes, and
 * one of the bodies this parses is `{ email, password }`. A `detail` built from
 * `error.message` would put a password in a 400 response the first time
 * somebody submitted one that failed a rule.
 *
 * `unrecognized_keys` carries the rejected names in `keys` rather than in
 * `path`, so those are appended — a key NAME is a field name, not a value, and
 * "which key did you not expect" is the whole of what makes a `.strict()`
 * rejection actionable.
 */
export function zodDetail(error: ZodError): string {
  const issue = error.issues[0];
  if (!issue) return 'body';
  const path = issue.path.map(String);
  if (issue.code === 'unrecognized_keys') path.push(...issue.keys);
  return path.join('.') || 'body';
}

// ------------------------------------------------------- the string boundary

/**
 * A `text` value Postgres can actually store.
 *
 * U+0000 is the whole of it. Postgres `text` cannot hold one — the driver
 * raises SQLSTATE 22021 — and jsonb cannot either (22P05). Neither has a row in
 * spec §8's table, so untranslated both are a 500 that the client's retry
 * policy re-sends five times over ~30 seconds for input that can never be
 * accepted. Spec §8 names a NUL byte as the example that must be 400.
 *
 * `.regex()` and not `.refine()` DELIBERATELY: a regex is a `ZodString` check,
 * so `str().min(1).max(300)` still type-checks and still reads as a string
 * schema. A `.refine()` returns a wrapper in some Zod versions and every call
 * site would have to be reordered around it.
 *
 * USE THIS INSTEAD OF `z.string()` FOR EVERY CALLER-SUPPLIED FIELD. There is a
 * test — `server/nul-bytes.test.ts` — that walks every registered route and fails if
 * a NUL in a path segment or a string body field produces a 5xx, so a route
 * added later either inherits this or fails that test.
 */
const NUL = String.fromCharCode(0);
const NO_NUL = new RegExp(`^[^${NUL}]*$`, 'u');

export function str(): z.ZodString {
  return z.string().regex(NO_NUL, 'nul');
}

/**
 * A path segment, or a 400.
 *
 * The same boundary as `str()`, for the values Zod never sees: `:id` and
 * `:revId` arrive from the URL, are percent-decoded by the router, and go
 * straight into a bound parameter. `/api/posts/%00` was a 500 at every one of
 * them.
 */
export function pathParam(c: Context, name: string): string {
  const value = c.req.param(name) as string | undefined;
  if (value === undefined || !NO_NUL.test(value)) throw new BadRequestError(name);
  return value;
}

/**
 * A body carrying an own `__proto__` key is a 400, like every other unknown key.
 *
 * `JSON.parse` makes `__proto__` an own data property, but Zod's
 * unrecognized-key check does not see it, so `{"patch":{"__proto__":{}}}` was
 * accepted and silently dropped while a top-level `constructor` was refused.
 * No pollution occurred either way — this is about the contract being one rule
 * rather than two.
 */
function assertNoProtoKey(value: unknown, depth = 0): void {
  if (depth > 100 || value === null || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) assertNoProtoKey(item, depth + 1);
    return;
  }
  if (Object.hasOwn(value, '__proto__')) throw new BadRequestError('__proto__');
  for (const item of Object.values(value)) assertNoProtoKey(item, depth + 1);
}

/**
 * The declared media type, or a 400.
 *
 * A `PATCH` with `text/plain` was parsed as JSON. Not exploitable — a
 * cross-origin simple request still carries an `Origin` and `originGuard`
 * refuses it — but the contract says JSON and every real client sends the
 * header, so accepting anything else is laxer than what is documented.
 */
function assertJsonContentType(c: Context): void {
  const header = c.req.header('content-type') ?? '';
  const type = header.split(';')[0].trim().toLowerCase();
  if (type !== 'application/json' && !type.endsWith('+json')) {
    throw new BadRequestError('content-type');
  }
}

/**
 * Parse a JSON body against a `.strict()` schema, or 400.
 *
 * Both failures are 400 and not 500, for the reason at the top of this file: a
 * body that is not JSON and a body carrying an unknown key are permanent, and a
 * 500 would be retried five times before failing anyway.
 */
export async function readJson<T>(c: Context, schema: ZodType<T>): Promise<T> {
  assertJsonContentType(c);
  let raw: unknown;
  try {
    raw = await c.req.json();
  } catch {
    throw new BadRequestError('body');
  }
  assertNoProtoKey(raw);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new BadRequestError(zodDetail(parsed.error));
  return parsed.data;
}

/**
 * As `readJson`, but an ABSENT body is `{}` rather than a 400.
 *
 * `POST /api/posts` creates an empty draft, so `fetch('/api/posts', { method:
 * 'POST' })` with no body at all is the ordinary call. `c.req.json()` throws on
 * an empty string, which would make the simplest possible request the one that
 * fails.
 */
export async function readJsonOrEmpty<T>(c: Context, schema: ZodType<T>): Promise<T> {
  const text = await c.req.text();
  let raw: unknown = {};
  if (text.trim() !== '') {
    try {
      raw = JSON.parse(text);
    } catch {
      throw new BadRequestError('body');
    }
  }
  assertNoProtoKey(raw);
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new BadRequestError(zodDetail(parsed.error));
  return parsed.data;
}

/** As `readJson`, for query strings. */
export function readQuery<T>(c: Context, schema: ZodType<T>): T {
  const parsed = schema.safeParse(c.req.query());
  if (!parsed.success) throw new BadRequestError(zodDetail(parsed.error));
  return parsed.data;
}

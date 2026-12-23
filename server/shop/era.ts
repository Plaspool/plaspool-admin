import { sql, type SQL } from 'drizzle-orm';
import type { Context } from 'hono';
import {
  asEra,
  eraBounds,
  eraOf,
  ERA_HEADER,
  type Era,
  type EraBounds,
} from '../../shared/commerce/era';

export {
  eraBounds,
  eraOf,
  ERA_HEADER,
  LAUNCH_AT,
  type Era,
  type EraBounds,
} from '../../shared/commerce/era';

/**
 * The era this request reads, defaulting to pre-launch.
 *
 * THE DEFAULT IS THE SAFE ONE AND NOT MERELY THE BACKWARD-COMPATIBLE ONE. Every
 * caller that does not send the header — the storefront, a cron, a script, a
 * test, an old browser tab holding a bundle built before this existed — gets the
 * data that was on screen yesterday. A caller that forgets to send it sees the
 * archive rather than an empty screen, and an operator who is looking at the
 * wrong era can tell, because the switcher in the topbar reads the same
 * preference the header was built from.
 */
export function requestEra(c: Context): Era {
  return asEra(c.req.header(ERA_HEADER));
}

/**
 * The predicate that confines a timestamp column to one era.
 *
 * `column` is a qualified column name written by the CALL SITE
 * (`'o.placed_at'`, `'p.created_at'`), never a value from a request, which is what
 * makes interpolating it into SQL here acceptable. It is a raw fragment because
 * the column differs per query — orders scope on `placed_at`, analytics on
 * `paid_at`, catalog on `created_at` — and one helper that takes the column is the
 * difference between the boundary living in one file and being retyped, with
 * possible drift, in every repo that reads these tables.
 *
 * The bounds are half-open `[from, to)`, so a row stamped exactly at the
 * boundary belongs to launch and to no other era.
 */
export function eraScope(column: string, era: Era, now = Date.now()): SQL {
  const { from, to } = eraBounds(era, now);
  return sql`(${sql.raw(column)} >= ${from} AND ${sql.raw(column)} < ${to})`;
}

/**
 * The bounds of the era a writer is working in, derived from its own clock.
 *
 * The pair to {@link eraScope}: the reader passes the era a request asked for,
 * this passes the era a row about to be written will land in. Slug allocation is
 * the caller that matters — see the note on `eraOf` about why the answer has to
 * be the one the partial unique index gives.
 */
export function writeEraBounds(now = Date.now()): EraBounds {
  return eraBounds(eraOf(now), now);
}

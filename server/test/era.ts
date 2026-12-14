/**
 * Era fixtures shared by the suites that have to write on one side of the launch
 * boundary or the other.
 *
 * ═══ WHY THESE LIVE IN `server/test/` ═══
 *
 * `LAUNCH_AT` is today, so a suite that creates a row at the wall clock gets a
 * LAUNCH row. Every pre-launch assertion therefore needs the clock parked, and
 * the parking is not obvious: faking `Date` globally would move it for vitest's
 * own timers as well, and a test that hangs is worse than a test that fails.
 * Rather than have each suite rediscover `toFake: ['Date']` and the
 * try/finally, it is written once here.
 */
import { sql } from 'drizzle-orm';
import { vi } from 'vitest';
import { LAUNCH_AT } from '../../shared/commerce/era';
import type { Db } from '../db/client';

/**
 * ═══ THE TEST WORLD SITS BEFORE LAUNCH ═══
 *
 * `LAUNCH_AT` is a fixed instant, and it has passed. That quietly rewrites what
 * every existing suite means: a product made by `createProduct` is stamped with
 * `Date.now()`, so the row is a LAUNCH row, while `listProducts` and
 * `getActiveProductBySlug` answer for pre-launch unless told otherwise. The
 * suite does not fail with a wrong row — it fails with NO rows, which reads as
 * "the filter is broken" and sends whoever debugs it into the query.
 *
 * The honest fix is not to teach two hundred existing assertions to name an era.
 * Those suites were written about a shop that predates the boundary, and they are
 * still about that shop. So {@link parkClockBeforeLaunch} moves the whole test
 * world to the side they assume, once, in the harness every server suite boots
 * through. A suite that wants the other side says so out loud — through
 * {@link atClock}, as `server/shop/catalog/era.test.ts` does — and an explicit
 * clock always wins.
 */

/**
 * How far behind the boundary the parked clock sits, and why it is not zero: a
 * row written exactly AT `LAUNCH_AT` is launch, and a suite that straddles the
 * instant in the few milliseconds a test takes to run is a suite with a flake
 * that only appears on a slow machine.
 */
const PARK_GRACE_MS = 7 * 24 * 60 * 60 * 1000;

let parked = false;

/**
 * Shift this process's clock so the wall clock is pre-launch, without freezing
 * it: every reading moves by the same constant, so time still ELAPSES normally
 * inside a suite.
 *
 * That distinction is the whole design. Freezing `Date` (which is what
 * {@link atClock} does, deliberately, for one short write) would give every row
 * in a suite an identical `created_at`, and the `sort: 'newest'` assertions in
 * `query.test.ts` would be decided by whatever Postgres happens to fall back to.
 * A uniform shift also stays self-consistent for the code that measures against
 * the clock rather than storing it — session and export TTLs, `deps.now()` —
 * because the writer and the reader are moved by the same amount.
 *
 * It composes with `vi.useFakeTimers()` rather than fighting it: Sinon records
 * whatever `Date.now` is when it installs, so the parked function is what it
 * hands back on `useRealTimers()`. The one thing that would silently undo this is
 * a suite that read `Date.now()` BEFORE the patch landed, which is why
 * `server/test/harness.ts` calls it at module scope rather than from inside
 * `migratedDb()`.
 */
export function parkClockBeforeLaunch(): void {
  if (parked) return;
  parked = true;
  const real = Date.now();
  /*
   * `min`, not a bare `LAUNCH_AT - grace`: run the suite while the shop is still
   * genuinely pre-launch and the clock stays the real one, so nothing about this
   * file is time-travelling until it actually has to be.
   */
  const shift = real - Math.min(real, LAUNCH_AT - PARK_GRACE_MS);
  if (shift <= 0) return;
  const native = Date.now.bind(Date);
  Date.now = () => native() - shift;
}

/**
 * Runs `fn` with the wall clock parked at `stamp`, so whatever it writes belongs
 * to the era `stamp` names.
 *
 * Only `Date` is faked. Re-stamping a finished row would do the same job for a
 * READ, but a write decides its own slug era from `Date.now()` inside the
 * statement, so the clock has to move for the allocation paths to be exercised.
 */
export async function atClock<T>(stamp: number, fn: () => Promise<T>): Promise<T> {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(stamp);
  try {
    return await fn();
  } finally {
    vi.useRealTimers();
  }
}

/**
 * Move an existing product across the boundary by rewriting its timestamps,
 * rather than by writing it at a parked clock.
 *
 * Needed when the WRITE has to happen at the real clock — because the row came
 * from a helper that stamps itself, or because the test is about what a LATER
 * read does with an old row — and only its era matters. `published_at` follows
 * only if it was already set: a draft must stay a draft, and a draft with a
 * publication timestamp is a row that claims two contradictory things.
 *
 * The `CAST` is not decoration. A bare `SET column = $1` gets its parameter type
 * from the column, but the same parameter inside a `CASE` has no assignment to lean
 * on, arrives as text, and Postgres answers 42804 — "CASE types text and bigint
 * cannot be matched" — for a statement that looked identical a line earlier.
 */
export async function moveProductEra(db: Db, id: string, stamp: number): Promise<void> {
  await db.execute(sql`
    UPDATE shop_products
       SET created_at = ${stamp},
           updated_at = ${stamp},
           published_at = CASE
             WHEN published_at IS NULL THEN NULL
             ELSE CAST(${stamp} AS bigint)
           END
     WHERE id = ${id}`);
}

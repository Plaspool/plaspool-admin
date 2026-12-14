/**
 * The launch era: which rows belong to the shop as it was being built, and which
 * belong to the shop as it opens.
 *
 * ═══ WHY A TIMESTAMP AND NOT A COLUMN ═══
 *
 * Every table this concerns itself with already records when its rows began —
 * `shop_orders.placed_at`, `shop_products.created_at`, both `bigint` epoch
 * milliseconds. An era is therefore a *comparison*, not a fact that needs
 * storing: a row written before `LAUNCH_AT` is pre-launch, a row written at or
 * after it is launch. That means no migration, no backfill, and — the part that
 * matters operationally — nothing to remember. A row inserted by a code path
 * nobody thought about (a CSV import, an event consumer, a manual order) lands
 * in the right era on its own, because its timestamp is written by the same
 * `Date.now()` that has always written it.
 *
 * The cost of the same choice is that the boundary is compiled in rather than
 * configured. That is the right trade while the shop is still pre-launch: moving
 * the date is a one-line edit and a redeploy, and there is no operator who needs
 * to move it from a form. If the shop ever has to reopen this decision after
 * launch, the era becomes a column and this file becomes its documentation.
 *
 * ═══ THE TWO ERAS ARE NOT SYMMETRIC ═══
 *
 * Pre-launch is the archive: everything the shop did while being built, kept
 * readable so the numbers and the order history survive. Launch is the live
 * store, and it starts EMPTY of history by construction — which is the whole
 * point. An operator switching to launch wants to see what the real shop has
 * done since opening, not to have a year of test orders inflate the tile.
 */

export type Era = 'prelaunch' | 'launch';

export const ERAS: readonly Era[] = ['prelaunch', 'launch'] as const;

/**
 * The instant the shop opens, in epoch milliseconds: **2026-12-14 00:00 East
 * Africa Time**, which is 2026-12-13 21:00 UTC.
 *
 * Stated as an explicit UTC offset rather than a local-time constructor because
 * this number is compared against database timestamps by a Worker whose clock
 * is UTC. `new Date(2026, 11, 14)` would resolve against the *runtime's* zone
 * and give a different boundary in Nairobi than in Berlin.
 */
export const LAUNCH_AT = Date.UTC(2026, 11, 14) - 3 * 60 * 60 * 1000;

/**
 * Which era the PUBLIC surfaces serve.
 *
 * SEPARATE FROM THE ADMIN'S VIEW CHOICE ON PURPOSE. The admin toggles freely —
 * that is a person reading history. A shopper has no toggle and must never be
 * shown a mixture: the pre-launch catalogue is an archive, visible to the owner
 * and to nobody else, and this constant is what a shopper is served.
 *
 * SET TO `launch`: the store reads the launch-era catalogue, and every
 * pre-launch product is refused by Catalog rather than merely hidden — it stops
 * being browsable, quotable and buyable. The cost of the flip is that the launch
 * half must be populated BEFORE this is deployed anywhere shoppers can reach,
 * because a launch era with no active products is an empty shop with live URLs.
 *
 * It is a constant and not a setting because a store going live is a deploy: the
 * flip has to be reviewable, and a form that can silently switch every shopper
 * onto an unpriced catalogue is one misclick from an empty shop.
 */
export const PUBLIC_ERA: Era = 'launch';

/** Inclusive lower bound, exclusive upper bound: `[from, to)`. */
export interface EraBounds {
  from: number;
  to: number;
}

/**
 * The half-open window an era owns, given the instant a request is read at.
 *
 * `to` for launch is the largest integer a JS number holds exactly rather than
 * `Date.now()`. Two reasons, both about correctness under load: a row stamped by
 * a writer whose clock is a few milliseconds ahead of this reader's would
 * otherwise fall outside its own era, and an upper bound of "now" makes the
 * result depend on how long the query took to plan.
 */
export function eraBounds(era: Era, _now = Date.now()): EraBounds {
  return era === 'launch'
    ? { from: LAUNCH_AT, to: Number.MAX_SAFE_INTEGER }
    : { from: 0, to: LAUNCH_AT };
}

/** What the switcher calls each era, and what a report header prints. */
export const ERA_LABELS: Record<Era, string> = {
  prelaunch: 'Pre-launch',
  launch: 'Launch',
};

/**
 * Which era a timestamp belongs to — the inverse of {@link eraBounds}.
 *
 * The write side needs this and cannot use the header. An operator's view choice
 * says what they are READING; it says nothing about what a row they create is.
 * A product saved while the switcher shows pre-launch but stamped after
 * `LAUNCH_AT` is a launch product, because the era is a property of the instant
 * and the slug namespace is partitioned by that instant in the database. So
 * every writer derives its era from its own clock rather than from the request,
 * and `uniqueProductSlug` in particular must ask the same question the partial
 * unique index will ask or it will hand out a slug the index then refuses.
 */
export function eraOf(stamp: number): Era {
  return stamp >= LAUNCH_AT ? 'launch' : 'prelaunch';
}

/**
 * Fold any value into an era.
 *
 * Used on anything that arrives from outside the process — a header, a stored
 * preference a user can edit in devtools. An unknown spelling is not an error
 * worth a failed request; it is `prelaunch`, the era that shows what was already
 * being shown before this feature existed.
 */
export function asEra(value: unknown): Era {
  return ERAS.includes(value as Era) ? (value as Era) : 'prelaunch';
}

/**
 * The header an admin request says its era with: `x-plaspool-era`.
 *
 * Declared HERE rather than in `server/shop/era.ts` so the client can send the
 * name it is read under. A constant that only one side can see is a constant the
 * two sides eventually disagree about, and this disagreement is silent — the
 * server sees no header, defaults to pre-launch, and the operator reads the
 * archive while believing they are looking at the live shop.
 *
 * A HEADER rather than a query parameter, because the era is not a filter picked
 * per request — it is the state of the whole screen, and every one of the several
 * calls a page makes has to agree. `src/data/api.ts` sends it from one place, so a
 * page cannot fetch its orders from launch and its totals from pre-launch.
 */
export const ERA_HEADER = 'x-plaspool-era';

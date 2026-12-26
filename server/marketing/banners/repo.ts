import { sql } from 'drizzle-orm';
import { toEpochMs, toEpochMsOrNull } from '../../db/client';
import { BadRequestError, NotFoundError } from '../../repo/errors';
import { normalizeBlobId, publicImageUrl } from '../../repo/public-projection';
import { inAudience } from '../audiences/membership';
import { StaleMarketingWriteError } from '../errors';
import { ID, newId } from '../ids';
import { popupSettings } from '../../../shared/marketing/popups';
import type { BannerPromotion } from '../../../shared/marketing/banners';
import type { PopupSettings } from '../../../shared/marketing/popups';
import type { SQL } from 'drizzle-orm';
import type { Db } from '../../db/client';
import type { AudienceViewer } from '../audiences/membership';

/**
 * Banners — the only rows in this subsystem the public internet reads (spec D8).
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * THE ONE THING THIS FILE EXISTS TO PROTECT: the admin screen's answer to "is
 * this showing?" and the storefront's answer must be the SAME answer.
 *
 * There is no cron to flip a status — both of the deployment's daily slots are
 * spent (spec D6) and a banner told to start at 09:00 has to start at 09:00 —
 * so visibility is decided at READ TIME, in a WHERE clause, every time. That
 * rule therefore exists twice: here as SQL, and in
 * `shared/marketing/banners.ts#deriveBannerStatus` as the pure function the
 * admin list renders its status chip from.
 *
 * Two implementations of one rule is normally a smell. It is unavoidable here —
 * the client cannot run the SQL and Postgres cannot run the TypeScript — so what
 * makes it safe is that the predicate is a BUILDER rather than a query, and
 * `public.test.ts` feeds the same fixture rows to both halves and asserts they
 * agree row for row. When they disagree the failure is the worst kind available:
 * the admin screen says Live, the site shows nothing, and nobody can tell which
 * one is lying.
 *
 * `now` IS ALWAYS AN ARGUMENT AND NEVER `now()` IN THE SQL. A predicate that
 * reads the database's clock cannot be tested at its boundaries at all, and it
 * would be a SECOND clock — the one the storefront's cache and the admin's
 * `deriveBannerStatus` are not reading.
 * ═══════════════════════════════════════════════════════════════════════════
 */

export type BannerPlacement = 'top_bar' | 'popup' | 'section';
/** The STORED intent. The derived status the UI chips render is this crossed
 *  with the clock — `deriveBannerStatus`, not a column. */
export type BannerStatus = 'draft' | 'live' | 'archived';

/** Contract §Types `Banner`, and the frozen wire shape of #21-23. */
export interface Banner {
  id: string;
  title: string;
  body: string;
  ctaText: string | null;
  ctaUrl: string | null;
  placement: BannerPlacement;
  status: BannerStatus;
  /** Epoch ms. Null means "from the moment it is live". */
  startsAt: number | null;
  /** Epoch ms, EXCLUSIVE. Null means "until someone turns it off". */
  endsAt: number | null;
  /** Highest wins within a placement. */
  priority: number;
  audienceId: string | null;
  imageId: string | null;
  promotionId: string | null;
  promotion: BannerPromotion | null;
  popup: PopupSettings;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

/** Contract #22's body. NOTE WHAT IS ABSENT: `status`. Every banner is created
 *  a draft and switched on by #23, so there is no way to publish something to
 *  the storefront in one call from a form that has not been previewed. */
export interface BannerDraft {
  title: string;
  body?: string;
  ctaText?: string | null;
  ctaUrl?: string | null;
  placement: BannerPlacement;
  startsAt?: number | null;
  endsAt?: number | null;
  priority?: number;
  audienceId?: string | null;
  imageId?: string | null;
  promotionId?: string | null;
  popup?: PopupSettings;
}

/**
 * Contract #23's body minus `expectedRevision`.
 *
 * FOUR FIELDS ARE NULLABLE HERE AND OPTIONAL IN THE DRAFT, which is not the
 * same thing said twice: `undefined` means "leave it alone" and `null` means
 * "clear it". Both are ordinary editor operations — removing an end date is how
 * a campaign is extended indefinitely, and removing a CTA is how a banner stops
 * being a button — and a patch that could only ever SET them would leave the
 * only way out of a schedule being a banner nobody can turn off.
 */
export interface BannerPatch {
  title?: string;
  body?: string;
  ctaText?: string | null;
  ctaUrl?: string | null;
  placement?: BannerPlacement;
  status?: BannerStatus;
  startsAt?: number | null;
  endsAt?: number | null;
  priority?: number;
  audienceId?: string | null;
  imageId?: string | null;
  promotionId?: string | null;
  popup?: PopupSettings;
}

/**
 * Contract #29's row — what the storefront gets, and nothing else.
 *
 * NO `status`, NO `revision`, NO WINDOW. Those are the columns the ADMIN
 * decides visibility with, and this answer has already applied them: shipping
 * them would invite the storefront to re-implement the decision and get a
 * third opinion into the argument this file's header is about. What is left is
 * exactly what a page renders.
 */
export interface PublicBanner {
  id: string;
  title: string;
  body: string;
  ctaText: string | null;
  ctaUrl: string | null;
  placement: BannerPlacement;
  priority: number;
  imageUrl: string | null;
  popup: PopupSettings;
  /** When it stops. Only sent when staff chose to show it. */
  endsAt: number | null;
}

export interface WriteOptions {
  /** The signed-in staff member. Recorded as `created_by`. */
  actorId: string;
  /** ONE clock reading per write, passed in rather than taken here, so a row's
   *  `created_at` and `updated_at` cannot differ by a millisecond of scheduling. */
  now: number;
}

/** Bare names, so one list serves a `SELECT` and a `RETURNING`. */
const BANNER_COLUMNS = sql.raw(
  `id, title, body, cta_text, cta_url, placement, status,
   starts_at, ends_at, priority, audience_id, image_id, revision, created_at, updated_at, promotion_id, popup,
   (SELECT jsonb_build_object('id', mp.id, 'name', mp.name, 'status', mp.status,
                              'startsAt', mp.starts_at, 'endsAt', mp.ends_at)
      FROM marketing_promotions mp WHERE mp.id = marketing_banners.promotion_id) AS promotion`,
);

function toPromotion(raw: unknown): BannerPromotion | null {
  if (raw == null) return null;
  return (typeof raw === 'string' ? JSON.parse(raw) : raw) as BannerPromotion;
}

function rowToBanner(row: Record<string, unknown>): Banner {
  return {
    id: String(row.id),
    title: String(row.title),
    body: String(row.body),
    ctaText: row.cta_text == null ? null : String(row.cta_text),
    ctaUrl: row.cta_url == null ? null : String(row.cta_url),
    placement: row.placement as BannerPlacement,
    status: row.status as BannerStatus,
    // `toEpochMsOrNull` and not `Number`: these are `bigint` columns, which the
    // Neon driver hands back as STRINGS and PGlite is configured to imitate. A
    // `"1786600001000" > now` comparison in the client is a string comparison.
    startsAt: toEpochMsOrNull(row.starts_at),
    endsAt: toEpochMsOrNull(row.ends_at),
    // `integer`, which both drivers agree about.
    priority: Number(row.priority),
    audienceId: row.audience_id == null ? null : String(row.audience_id),
    imageId: row.image_id == null ? null : String(row.image_id),
    promotionId: row.promotion_id == null ? null : String(row.promotion_id),
    promotion: toPromotion(row.promotion),
    popup: popupSettings(row.popup),
    revision: Number(row.revision),
    createdAt: toEpochMs(row.created_at),
    updatedAt: toEpochMs(row.updated_at),
  };
}

// ------------------------------------------------------------- the two rules

/** The fields the cross-field rules are about, on a MERGED row. */
interface Coherent {
  ctaText: string | null;
  ctaUrl: string | null;
  startsAt: number | null;
  endsAt: number | null;
  placement: BannerPlacement;
  audienceId: string | null;
  promotionId: string | null;
}

/**
 * The pair rule, the window rule, the audience reference and what a placement can
 * carry, judged on the row as it WILL BE.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * NOT IN THE ZOD SCHEMA, AND THAT IS THE WHOLE REASON THIS FUNCTION EXISTS.
 *
 * Both rules are about two fields, and on a PATCH only one of them is usually
 * in the body: setting `endsAt` on a banner whose `startsAt` has been stored
 * since last week is the ordinary edit, and a schema can only ever see half of
 * it. Written as a `superRefine` on the create body it would be correct for
 * creates and absent for patches — which is where `marketing_banners_window_ck`
 * catches it as SQLSTATE 23514, a 500 the client retries five times for a date
 * that can never be accepted. Written twice it is two implementations of one
 * rule, which is precisely the drift `deriveBannerStatus` exists to prevent.
 *
 * So the schemas check SHAPES (a string, a URL that is not `javascript:`, an
 * integer in range) and this checks the ROW. `settings/repo.ts#refusesZeroRate`
 * reached the same arrangement from the same problem.
 *
 * THE DETAIL NAMES THE FIELD THAT HAS TO CHANGE, not the one that was sent. A
 * URL with no label is `ctaText` — the empty input — and a label with no URL is
 * `ctaUrl`, because the catalogue's `bad_request` treatment focuses the input
 * named in `detail` and focusing the field that is already filled in tells an
 * admin their correct value is wrong.
 * ═══════════════════════════════════════════════════════════════════════════
 */
async function assertCoherent(db: Db, merged: Coherent): Promise<void> {
  if (merged.ctaUrl !== null && merged.ctaText === null) throw new BadRequestError('ctaText');
  if (merged.ctaText !== null && merged.ctaUrl === null) throw new BadRequestError('ctaUrl');

  /*
   * A HALF-OPEN WINDOW, so `endsAt === startsAt` is refused rather than stored
   * as a banner that can never show: the predicate below is `starts_at <= now
   * AND ends_at > now`, which no instant satisfies when the two are equal.
   * `marketing_banners_window_ck` says the same thing in the database.
   */
  if (
    merged.startsAt !== null &&
    merged.endsAt !== null &&
    merged.endsAt <= merged.startsAt
  ) {
    throw new BadRequestError('endsAt');
  }

  if (merged.audienceId !== null) {
    const known = await db.execute(sql`SELECT 1 FROM marketing_audiences WHERE id = ${merged.audienceId} LIMIT 1`);
    if (known.rows.length === 0) throw new BadRequestError('audienceId');
  }

  /*
   * AN AUDIENCE ONLY MEANS SOMETHING TO A POPUP, so a row that carries one on
   * any other placement is a banner NOBODY can ever see. That is not a
   * hypothetical: the public read filters `audience_id IS NULL` (spec D5 — a
   * response a shared cache may store cannot vary by cookie), the storefront's
   * bar is served by that read and nothing else, and `/me/banners` is fetched for
   * the popup placement only. A `section` has no consumer at all yet — spec §1
   * says so — which is the second reason an aim cannot be granted to it: there is
   * no rendering to aim at.
   *
   * Refused rather than stored, because a stored version of this is the worst
   * kind of bug: the operator switches the banner ON, the status chip says
   * `Live`, and the site is silent. `whyNotShowing` can diagnose a window or an
   * outbid placement, and has nothing to say about a banner no read returns.
   *
   * `audienceId` IS THE FIELD NAMED, per the rule above about naming the half
   * that has to change: a bar has no audience slot to grow, so the aim is the
   * thing to drop. Reaching this from the admin is impossible — the picker is
   * drawn for a popup and the aim is cleared on the way out — which leaves a
   * hand-written row as the only way in. Judged on the MERGED row means such a row
   * refuses every write until the aim is dropped, including a status-only
   * archive, and that is what a database CHECK would have done too — the editor
   * gets round it because loading it folds the aim away, so its Save heals the
   * row. If a future campaign wants a targeted top bar, this line is the one to
   * lift, and it lifts together with a storefront consumer for it.
   */
  if (merged.audienceId !== null && merged.placement !== 'popup') {
    throw new BadRequestError('audienceId');
  }

  if (merged.promotionId !== null) {
    const owner = await db.execute(
      sql`SELECT ends_at FROM marketing_promotions WHERE id = ${merged.promotionId}`,
    );
    if (owner.rows.length === 0) throw new BadRequestError('promotionId');
    const last = toEpochMsOrNull(owner.rows[0]?.ends_at);
    if (last !== null && merged.endsAt !== null && merged.endsAt > last) {
      throw new BadRequestError('endsAfterPromotion');
    }
    if (last !== null && merged.startsAt !== null && merged.startsAt >= last) {
      throw new BadRequestError('startsAfterPromotion');
    }
  }
}

/** `undefined` leaves the stored value alone; `null` clears it. */
function merge<T>(patched: T | undefined, current: T): T {
  return patched === undefined ? current : patched;
}

// -------------------------------------------------------------------- reads

/**
 * Contract #21 — every banner, whatever its status, newest first.
 *
 * ALL THREE STATUSES IN ONE ANSWER, and the client derives the chip. The screen
 * groups archived rows under their own heading rather than hiding them (spec
 * §UI Banners: there is no delete anywhere, because a banner that ran is a
 * record of what the shop said in public), so a status filter here would be a
 * second request for the same page.
 *
 * NEWEST FIRST BY CREATION — not `updated_at DESC`, which reshuffles the list
 * under the reader every time somebody saves, and not `priority DESC`, which
 * only means anything WITHIN a placement and would interleave three unrelated
 * ladders into one that reads as noise. Creation order never moves.
 *
 * NOT PAGINATED, matching contract #21's `{ banners }` and unlike the queue's
 * keyset page. A shop runs banners in single figures; a pager over a list that
 * short is a control that never appears and a cursor nothing ever spends.
 */
export async function listBanners(db: Db): Promise<Banner[]> {
  const res = await db.execute(sql`
    SELECT ${BANNER_COLUMNS} FROM marketing_banners
     ORDER BY created_at DESC, id DESC`);
  return res.rows.map(rowToBanner);
}

export async function getBanner(db: Db, id: string): Promise<Banner | null> {
  const res = await db.execute(sql`
    SELECT ${BANNER_COLUMNS} FROM marketing_banners WHERE id = ${id}`);
  return res.rows[0] ? rowToBanner(res.rows[0]) : null;
}

/**
 * THE READ-TIME SCHEDULE, as a fragment (spec D8).
 *
 * A BUILDER RATHER THAN A QUERY, for two reasons that are both about honesty.
 * The public route below is one caller; `public.test.ts` is the other, and it
 * feeds the rows this predicate selects and the rows `deriveBannerStatus` calls
 * `'live'` to the same assertion — which is only possible if the predicate is a
 * value something else can hold.
 *
 * THE BOUNDARIES ARE THE SHARED FUNCTION'S, EXACTLY: `starts_at <= now` (a
 * banner scheduled for 09:00 is showing AT 09:00) and `ends_at > now` (the
 * window is half-open, so a back-to-back pair never both show, and neither
 * shows nothing). `<` for one and `<=` for the other in either half is a
 * one-millisecond disagreement that no manual test will ever see.
 *
 * `status = 'live'` COMES FIRST because it is the whole of the intent half:
 * archived and draft rows are invisible whatever their dates say, which is the
 * same precedence the shared function encodes by testing them before the clock.
 */
export function showingAt(now: number): SQL {
  return sql`status = 'live'
             AND (starts_at IS NULL OR starts_at <= ${now})
             AND (ends_at IS NULL OR ends_at > ${now})
             AND (promotion_id IS NULL OR EXISTS (
                   SELECT 1 FROM marketing_promotions mp
                    WHERE mp.id = marketing_banners.promotion_id
                      AND mp.status = 'active'
                      AND (mp.starts_at IS NULL OR mp.starts_at <= ${now})
                      AND (mp.ends_at IS NULL OR mp.ends_at > ${now})))`;
}

const PUBLIC_COLUMNS = sql.raw(
  `id, title, body, cta_text, cta_url, placement, priority, image_id, audience_id, popup, ends_at,
   (SELECT mp.ends_at FROM marketing_promotions mp
     WHERE mp.id = marketing_banners.promotion_id) AS promotion_ends_at`,
);

function bannerImageUrl(value: unknown): string | null {
  if (value == null) return null;
  const raw = String(value);
  if (raw === '') return null;
  return publicImageUrl(normalizeBlobId(raw));
}

function toPublicBanner(row: Record<string, unknown>): PublicBanner {
  const popup = popupSettings(row.popup);
  const ends = [toEpochMsOrNull(row.ends_at), toEpochMsOrNull(row.promotion_ends_at)].filter(
    (value): value is number => value !== null,
  );
  return {
    id: String(row.id),
    title: String(row.title),
    body: String(row.body),
    ctaText: row.cta_text == null ? null : String(row.cta_text),
    ctaUrl: row.cta_url == null ? null : String(row.cta_url),
    placement: row.placement as BannerPlacement,
    priority: Number(row.priority),
    imageUrl: bannerImageUrl(row.image_id),
    popup,
    endsAt: popup.showEnd && ends.length > 0 ? Math.min(...ends) : null,
  };
}

/**
 * Contract #29 — what the storefront asks for, and the only query in this
 * subsystem an anonymous caller can reach.
 *
 * ORDERED `priority DESC, created_at DESC` per the contract, with the id as a
 * final tie-break: two banners created in the same millisecond at the same
 * priority would otherwise come back in whatever order the scan produced, and a
 * storefront that renders `banners[0]` would flicker between them across cache
 * fills.
 *
 * THE PLACEMENT FILTER IS OPTIONAL, because a page that renders three regions
 * fetches once and sorts them out itself, while a page that renders one asks for
 * one. Both are cached separately at the edge, which is why it is a query
 * parameter rather than something the client does after the fact.
 */
export async function listPublicBanners(
  db: Db,
  opts: { now: number; placement?: BannerPlacement },
): Promise<PublicBanner[]> {
  const placement = opts.placement
    ? sql` AND placement = ${opts.placement}`
    : sql``;

  const res = await db.execute(sql`
    SELECT ${PUBLIC_COLUMNS}
      FROM marketing_banners
     WHERE ${showingAt(opts.now)}
       AND audience_id IS NULL
       ${placement}
     ORDER BY priority DESC, created_at DESC, id DESC`);

  return res.rows.map(toPublicBanner);
}

function seenEnough(row: Record<string, unknown>, now: number): boolean {
  const popup = popupSettings(row.popup);
  if (row.placement !== 'popup' || popup.countBy !== 'account' || row.seen == null) return false;
  const seen = (typeof row.seen === 'string' ? JSON.parse(row.seen) : row.seen) as {
    shown: number;
    clicked: boolean;
    lastAt: number;
  };
  return (
    seen.clicked ||
    (popup.times !== null && seen.shown >= popup.times) ||
    now - seen.lastAt < popup.gapHours * 3_600_000
  );
}

/** One more showing for this customer. A click also ends it for good. */
export async function recordBannerView(
  db: Db,
  input: { bannerId: string; customerId: string; clicked: boolean; now: number },
): Promise<void> {
  await db.execute(sql`
    INSERT INTO marketing_banner_views (banner_id, customer_id, shown, clicked, last_at)
    SELECT id, ${input.customerId}, 1, ${input.clicked}, ${input.now}
      FROM marketing_banners WHERE id = ${input.bannerId} AND placement = 'popup'
    ON CONFLICT (banner_id, customer_id) DO UPDATE
      SET shown = marketing_banner_views.shown + ${input.clicked ? 0 : 1},
          clicked = marketing_banner_views.clicked OR EXCLUDED.clicked,
          last_at = EXCLUDED.last_at`);
}

export async function listBannersForViewer(
  db: Db,
  opts: { now: number; placement?: BannerPlacement; viewer: AudienceViewer | null },
): Promise<PublicBanner[]> {
  const placement = opts.placement
    ? sql` AND placement = ${opts.placement}`
    : sql``;

  const customerId = opts.viewer?.customerId ?? null;
  const views = customerId === null
    ? sql`NULL::jsonb`
    : sql`(SELECT jsonb_build_object('shown', v.shown, 'clicked', v.clicked, 'lastAt', v.last_at)
             FROM marketing_banner_views v
            WHERE v.banner_id = marketing_banners.id AND v.customer_id = ${customerId})`;

  const res = await db.execute(sql`
    SELECT ${PUBLIC_COLUMNS}, ${views} AS seen
      FROM marketing_banners
     WHERE ${showingAt(opts.now)}${placement}
     ORDER BY priority DESC, created_at DESC, id DESC`);

  const seen = new Map<string, boolean>();
  const out: PublicBanner[] = [];
  for (const row of res.rows) {
    if (seenEnough(row, opts.now)) continue;
    const audienceId = row.audience_id == null ? null : String(row.audience_id);
    if (audienceId === null) {
      out.push(toPublicBanner(row));
      continue;
    }
    let member = seen.get(audienceId);
    if (member === undefined) {
      member = await inAudience(db, audienceId, opts.viewer);
      seen.set(audienceId, member);
    }
    if (member) out.push(toPublicBanner(row));
  }
  return out;
}

// ------------------------------------------------------------------- writes

/**
 * Contract #22.
 *
 * `status` AND `revision` ARE ABSENT FROM THE COLUMN LIST ON PURPOSE — each
 * takes its column default. `status` is the sharp one: a create that could name
 * it would let a form publish to the storefront in one call, and the editor's
 * whole shape (write it, preview it, then flip the Switch) assumes it cannot.
 */
export async function createBanner(
  db: Db,
  draft: BannerDraft,
  opts: WriteOptions,
): Promise<Banner> {
  const ctaText = draft.ctaText ?? null;
  const ctaUrl = draft.ctaUrl ?? null;
  const startsAt = draft.startsAt ?? null;
  const endsAt = draft.endsAt ?? null;
  const audienceId = draft.audienceId ?? null;
  const imageId = draft.imageId ?? null;
  const promotionId = draft.promotionId ?? null;
  await assertCoherent(db, {
    ctaText,
    ctaUrl,
    startsAt,
    endsAt,
    placement: draft.placement,
    audienceId,
    promotionId,
  });

  const id = newId(ID.banner);
  const res = await db.execute(sql`
    INSERT INTO marketing_banners
      (id, title, body, cta_text, cta_url, placement, starts_at, ends_at,
       priority, audience_id, image_id, promotion_id, popup, created_at, updated_at, created_by)
    VALUES (${id}, ${draft.title}, ${draft.body ?? ''}, ${ctaText}, ${ctaUrl},
            ${draft.placement}, ${startsAt}, ${endsAt}, ${draft.priority ?? 0},
            ${audienceId}, ${imageId}, ${promotionId},
            ${JSON.stringify(draft.popup ?? {})}::jsonb, ${opts.now}, ${opts.now}, ${opts.actorId}::uuid)
    RETURNING ${BANNER_COLUMNS}`);
  return rowToBanner(res.rows[0]);
}

/**
 * The patchable columns, as a map from wire field to column name.
 *
 * THE COLUMN NAMES COME FROM HERE AND NEVER FROM THE REQUEST. The SET clause is
 * built by walking this table and asking whether the patch carries the key, so
 * the identifier that reaches SQL is a literal written in this file — the rule
 * `emitEvent` states for the one thing that cannot be a bound parameter. Every
 * VALUE still is one.
 *
 * `revision`, `createdAt` and `createdBy` are not in it. There is no way to
 * edit who made a banner or when, and the revision is the CAS token rather than
 * a field.
 */
const PATCHABLE = {
  title: 'title',
  body: 'body',
  ctaText: 'cta_text',
  ctaUrl: 'cta_url',
  placement: 'placement',
  status: 'status',
  startsAt: 'starts_at',
  endsAt: 'ends_at',
  priority: 'priority',
  audienceId: 'audience_id',
  imageId: 'image_id',
  promotionId: 'promotion_id',
  popup: 'popup',
} as const satisfies Record<keyof BannerPatch, string>;

/**
 * Contract #23 — CAS, and the archive action too.
 *
 * ARCHIVING IS `status: 'archived'` THROUGH THIS ROUTE, not a DELETE anywhere.
 * The row is what the shop said in public, and the public predicate above stops
 * selecting it the moment the status moves — so "take it down" and "take it
 * down and keep the record" are the same write.
 *
 * THE `WHERE revision = $expected` IS THE ONLY AUTHORITY ON WHO WON. The read
 * above it exists to answer 404 and to know the stored halves of the two merged
 * rules; it never decides whether the write may proceed, because a precondition
 * judged in TypeScript is judged against a row that has already been read —
 * exactly the stale value a CAS exists to distrust (`programs/repo.ts` and
 * `server/shop/catalog/products.ts` both measured what that costs).
 */
export async function patchBanner(
  db: Db,
  id: string,
  patch: BannerPatch,
  opts: WriteOptions & { expectedRevision: number },
): Promise<Banner> {
  const current = await getBanner(db, id);
  if (!current) throw new NotFoundError(id);

  await assertCoherent(db, {
    ctaText: merge(patch.ctaText, current.ctaText),
    ctaUrl: merge(patch.ctaUrl, current.ctaUrl),
    startsAt: merge(patch.startsAt, current.startsAt),
    endsAt: merge(patch.endsAt, current.endsAt),
    /* MERGED, LIKE THE OTHER FOUR. A patch that moves a live bar into a popup is
       the ordinary edit here, and judging the placement rule on the PATCH would
       read it as "no placement sent, so no placement known" — which is how a
       half of a rule that only fires on one side of a merge gets missed. */
    placement: merge(patch.placement, current.placement),
    audienceId: merge(patch.audienceId, current.audienceId),
    promotionId: merge(patch.promotionId, current.promotionId),
  });

  /*
   * `!== undefined`, NEVER a truthiness test: `null` clears a field, `0` is a
   * legal priority and `''` is a legal body. A filter written as
   * `patch[field] ? …` would silently drop all three — the body it dropped
   * being the one an admin had just emptied on purpose.
   *
   * The revision and the clock are appended rather than conditional, so a PATCH
   * carrying only `expectedRevision` still bumps both. It is a touch rather than
   * a no-op, and treating it as one would hand the caller a 200 that did not
   * invalidate the token it just spent.
   */
  const assignments: SQL[] = (Object.keys(PATCHABLE) as (keyof BannerPatch)[])
    .filter((field) => patch[field] !== undefined)
    .map((field) =>
      field === 'popup'
        ? sql`popup = ${JSON.stringify(patch.popup)}::jsonb`
        : sql`${sql.raw(PATCHABLE[field])} = ${patch[field]}`,
    );
  assignments.push(sql`revision = revision + 1`, sql`updated_at = ${opts.now}`);

  const res = await db.execute(sql`
    UPDATE marketing_banners
       SET ${sql.join(assignments, sql`, `)}
     WHERE id = ${id} AND revision = ${opts.expectedRevision}
    RETURNING ${BANNER_COLUMNS}`);

  /*
   * `rows.length`, never `affectedRows` — measured to be 0 even on a winning
   * CAS (`server/repo/posts.ts`). The row is re-read rather than reported from
   * the copy above, because the whole value of this 409 to the client is that it
   * carries the row that WON: spec D7's conflict notice renders "Load theirs"
   * straight out of the payload instead of spending a second round trip to
   * discover a third state.
   */
  if (res.rows.length === 0) {
    const actual = await getBanner(db, id);
    if (!actual) throw new NotFoundError(id);
    throw new StaleMarketingWriteError(
      opts.expectedRevision,
      actual.revision,
      'banner',
      actual,
    );
  }

  return rowToBanner(res.rows[0]);
}

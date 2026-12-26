import { sql } from 'drizzle-orm';
import { toEpochMs, toEpochMsOrNull, uniqueViolation } from '../../db/client';
import { BadRequestError, NotFoundError } from '../../repo/errors';
import {
  AlreadyGrantedError,
  ApplicationClosedError,
  DuplicateCodeError,
  DuplicatePromotionKeyError,
  GrantNotFoundError,
  InvalidPromotionStatusError,
  OfferAlreadyUsedError,
  StaleMarketingWriteError,
} from '../errors';
import { ID, newId } from '../ids';
import { scopeParam } from '../discounts/repo';
import type { SQL } from 'drizzle-orm';
import type { Db } from '../../db/client';
import type {
  PromotionAttributionMode,
  PromotionJoinMode,
  PromotionPurpose,
  PromotionReapplyPolicy,
  PromotionRewardMode,
  PromotionRewardTrigger,
  PromotionRewardType,
  PromotionStatus,
} from '../schema';

/**
 * Promotions — the MODEL of spec 2026-12-24, in one file.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * WHAT ONE ROW MEANS. A promotion is an offer plus who may hold it plus who gets
 * credit for a sale plus what that credit is worth. It is NOT the discount: the
 * arithmetic stays on `marketing_discount_codes`, which already knows how to price
 * a percentage, a flat amount and a delivery waiver, and already has the redemption
 * ledger and the analytics derivation that go with it. A promotion holds a POINTER
 * to one of those rows (`discount_code_id`) and says "the server applies this on
 * this person's behalf". That single decision is why this feature costs what it
 * costs rather than a second money engine.
 *
 * THE ONE RULE THIS FILE EXISTS TO PROTECT: a grant is a fact about a person and a
 * promotion row is a fact about the business, and the two are never edited in the
 * same breath. `patchPromotion` changes terms for the future; `decideGrant` changes
 * who is covered. The only cross-domain write anywhere here is the educator
 * projection inside `decideGrant`, because a teacher's status has to change at the
 * instant the decision is made and not on a later pass that may never run (D3).
 *
 * WHY EVERY WRITE HERE IS ONE STATEMENT — the Neon HTTP driver throws on
 * `db.transaction` while PGlite supports it, so a transaction would pass every
 * local check and 500 in production. Chained data-modifying CTEs are how this
 * codebase writes an atomic multi-table change, and the promotion CREATE is the
 * case that needs it most: a code inserted and a promotion that failed to
 * reference it would be a live typable discount with nothing gating it.
 *
 * WHAT IS NOT EDITABLE, and it is the discount's own rule inherited rather than a
 * new one: what a published code is WORTH. `PATCH` may move the POINTER and may
 * reprice an offer that has never been redeemed, but the moment a code has one
 * redemption its value is a promise already made to a stranger with a flyer, and
 * `marketing_discount_codes.redeemed_count = 0` becomes a WHERE clause.
 * ════════════════════════════════════════════════════════════════════════════
 */

export type {
  PromotionAttributionMode,
  PromotionJoinMode,
  PromotionPurpose,
  PromotionReapplyPolicy,
  PromotionRewardMode,
  PromotionRewardTrigger,
  PromotionRewardType,
  PromotionStatus,
};

export type PromotionGrantStatus = 'pending' | 'approved' | 'rejected' | 'suspended';
export type PromotionGrantSource = 'customer' | 'admin';

/**
 * One question the admin decides to ask an applicant.
 *
 * JSONB rather than a child table, and that is the whole point (D12: "let the
 * admin set what they want as evidence"). A new kind of proof must not cost a
 * migration, so the shape lives in the row and `routes.ts` validates it.
 * `kind` chooses the storefront control, never the storage: `text` is one line,
 * `textarea` is many, `link` is a URL a reviewer can click, `email` is an address
 * a reviewer can write to directly.
 */
export interface EvidenceField {
  key: string;
  label: string;
  kind: 'text' | 'textarea' | 'link' | 'email';
  required: boolean;
}

/** Contract's promotion row, wire-shaped, plus the three joined figures the list
 *  page needs and cannot compute itself without a second query per row. */
export interface Promotion {
  id: string;
  key: string;
  name: string;
  description: string | null;
  purpose: PromotionPurpose;
  status: PromotionStatus;
  startsAt: number | null;
  endsAt: number | null;
  joinMode: PromotionJoinMode;
  reapplyPolicy: PromotionReapplyPolicy;
  reapplyCooldownDays: number | null;
  attributionMode: PromotionAttributionMode;
  rewardType: PromotionRewardType;
  rewardMode: PromotionRewardMode | null;
  rewardBps: number | null;
  rewardPoints: number | null;
  rewardMinor: number | null;
  rewardCurrency: string | null;
  rewardTrigger: PromotionRewardTrigger;
  rewardDelayDays: number | null;
  discountCodeId: string | null;
  memberCodeTemplateId: string | null;
  /** The saved bucket this programme is AIMED at, or null for "only the people on the
   *  member list". An ADDITION, never a replacement: see `audienceMatch` in
   *  `../audiences/membership.ts` for who counts as inside one. */
  audienceId: string | null;
  /** Migration 1520. Whether the aimed-at audience gets a letter when the programme
   *  goes out, alongside the member list. Opt-IN, because a campaign email to a
   *  bucket is the one marketing write a customer feels. */
  notifyEmail: boolean;
  /** Extra sentence for the letter, or null for the template's own wording. */
  letterNote: string | null;
  /** When the letters were queued, or null for never. Written ONLY by
   *  `queuePromotionLetters` — not patchable, because it is evidence rather than policy. */
  notifiedAt: number | null;
  evidenceFields: EvidenceField[];
  seeded: boolean;
  note: string | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
  /** The literal a holder of this promotion gets applied automatically, for the
   *  list page to show without a second round trip. */
  offerCode: string | null;
  /** Approved grants right now. */
  memberCount: number;
  /** Grants waiting on a decision — the badge on the nav item. */
  pendingCount: number;
}

export interface PromotionGrant {
  promotionId: string;
  promotionKey: string;
  promotionName: string;
  purpose: PromotionPurpose;
  customerEmail: string;
  status: PromotionGrantStatus;
  source: PromotionGrantSource;
  evidence: Record<string, string>;
  decisionNote: string | null;
  decidedAt: number | null;
  decidedBy: string | null;
  boundByEmail: string | null;
  boundAt: number | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

/**
 * Contract's create body, after validation.
 *
 * A DISCRIMINATED UNION on the reward, mirroring the CHECKs rather than
 * restating them: `marketing_promotions_percent_fields_ck` and its two siblings
 * refuse a rate without a mode and a mode with two amounts, and a flat draft with
 * five optional fields would deliver exactly those combinations to the database as
 * SQLSTATE 23514 — a 500 for a body that can never be accepted.
 *
 * `offer` is the same shape one file over in `../discounts/repo.ts`, and it is
 * imported rather than copied because an offer IS a discount code and the pairing
 * rules are already written there.
 */
export type PromotionDraft = {
  key: string;
  name: string;
  description?: string | null;
  purpose: PromotionPurpose;
  status?: PromotionStatus;
  startsAt?: number | null;
  endsAt?: number | null;
  joinMode: PromotionJoinMode;
  reapplyPolicy: PromotionReapplyPolicy;
  reapplyCooldownDays?: number | null;
  attributionMode?: PromotionAttributionMode;
  evidenceFields?: EvidenceField[];
  discountCodeId?: string | null;
  memberCodeTemplateId?: string | null;
  audienceId?: string | null;
  notifyEmail?: boolean;
  letterNote?: string | null;
  note?: string | null;
  /** The automatic offer created WITH the promotion, or absent to attach an
   *  existing code by id, or `null` for a credit-only programme. */
  offer?: PromotionOffer | null;
} & PromotionRewardFields;

/** The three price arms, shared by CREATE and PATCH. */
type OfferArms =
  | { kind: 'percent'; percentBps: number }
  | { kind: 'fixed_amount'; amountMinor: number; currency: string }
  | { kind: 'free_shipping'; shippingCapMinor?: number; currency?: string };

/** The window and cap any kind of offer may carry. */
type OfferWindow = {
  startsAt?: number | null;
  endsAt?: number | null;
  maxRedemptions?: number | null;
};

/**
 * Scope joins the two money arms on CREATE only, which is the discount's own rule
 * inherited rather than a new one: `repriceOffer` moves value columns and nothing
 * else, so the pair lives here and not on `PromotionOfferPatch`.
 */
export type PromotionOffer = OfferWindow & { code: string } & (
  | (Extract<OfferArms, { kind: 'percent' }> & OfferScope)
  | (Extract<OfferArms, { kind: 'fixed_amount' }> & OfferScope)
  | Extract<OfferArms, { kind: 'free_shipping' }>
);

type OfferScope = {
  scopeCategories?: readonly string[];
  scopeTags?: readonly string[];
};

/** The same arms on a PATCH, WITHOUT the literal: `repriceOffer` moves value columns
 *  only, because a code a member may already hold printed on a flyer cannot move. */
export type PromotionOfferPatch = OfferWindow & OfferArms;

export type PromotionRewardFields =
  | { rewardType: 'none' }
  | {
      rewardType: 'points' | 'cash';
      rewardMode: 'percent_of_base';
      rewardBps: number;
      rewardTrigger?: PromotionRewardTrigger;
      rewardDelayDays?: number | null;
    }
  | {
      rewardType: 'points';
      rewardMode: 'fixed_per_order';
      rewardPoints: number;
      rewardTrigger?: PromotionRewardTrigger;
      rewardDelayDays?: number | null;
    }
  | {
      rewardType: 'cash';
      rewardMode: 'fixed_per_order';
      rewardMinor: number;
      rewardCurrency: string;
      rewardTrigger?: PromotionRewardTrigger;
      rewardDelayDays?: number | null;
    };

/**
 * What an editor may change afterwards.
 *
 * NOTABLY ABSENT: `key`, `purpose`, `seeded`, `attributionMode`, and every reward
 * column. A key and a purpose are what a report and a seeded template are
 * identified BY; changing them rewrites history. The reward is a promise made to
 * members who joined because of it — to change the rate you archive this
 * programme and create the next one, and each row then says what members were
 * promised while it ran. `attributionMode` is the same kind of promise one level
 * down.
 *
 * WHAT IS HERE is everything that answers "does this still run, for whom, on what
 * evidence, with what words" — all of it the admin's to adjust, including the
 * advanced pairs the wizard hides by default (D14's "every setting is reachable").
 *
 * `offer` reprices the automatic code, and only while it has never been redeemed.
 */
export interface PromotionPatch {
  name?: string;
  description?: string | null;
  status?: PromotionStatus;
  startsAt?: number | null;
  endsAt?: number | null;
  joinMode?: PromotionJoinMode;
  reapplyPolicy?: PromotionReapplyPolicy;
  reapplyCooldownDays?: number | null;
  evidenceFields?: EvidenceField[];
  discountCodeId?: string | null;
  memberCodeTemplateId?: string | null;
  /* Patchable, unlike the reward: an aim is a targeting decision about the future,
   * not a promise already made to the people who joined. Retargeting a live
   * programme must not require archiving it and minting a new key. */
  audienceId?: string | null;
  /* Both patchable for the same reason as the aim itself: whether to write to the
     bucket is a decision about the campaign's future reach, not a term that any
     member was promised. `notifiedAt` is deliberately absent — see the interface. */
  notifyEmail?: boolean;
  letterNote?: string | null;
  note?: string | null;
  offer?: PromotionOfferPatch | null;
}

export interface WriteOptions {
  actorId: string;
  /** ONE clock reading per write, so `created_at` and `updated_at` cannot differ
   *  by a millisecond of scheduling. */
  now: number;
}

const KEY_UQ = 'marketing_promotions_key_uq';
const CODE_UQ = 'marketing_discount_codes_code_uq';

/** Bare names, so one list serves a `SELECT` and a `RETURNING`. */
const PROMOTION_COLUMNS = sql.raw(
  `id, key, name, description, purpose, status, starts_at, ends_at, join_mode,
   reapply_policy, reapply_cooldown_days, attribution_mode, reward_type, reward_mode,
   reward_bps, reward_points, reward_minor, reward_currency, reward_trigger,
   reward_delay_days, discount_code_id, member_code_template_id, audience_id,
   notify_email, letter_note, notified_at, evidence_fields, seeded, note, revision,
   created_at, updated_at`,
);

/** The list's three joined figures, and the reason they are scalar subselects
 *  rather than a `GROUP BY`: the promotions table is small and the grants table is
 *  indexed by `promotion_id`, so three lookups per row beats a join that has to
 *  aggregate the whole grants table to answer one page. */
const PROMOTION_AGGREGATES = sql.raw(
  `(SELECT count(*) FROM marketing_promotion_grants g
     WHERE g.promotion_id = p.id AND g.status = 'approved')  AS member_count,
   (SELECT count(*) FROM marketing_promotion_grants g
     WHERE g.promotion_id = p.id AND g.status = 'pending')   AS pending_count`,
);

function num(value: unknown): number | null {
  return value == null ? null : Number(value);
}

function rowToPromotion(row: Record<string, unknown>): Promotion {
  const fields = row.evidence_fields;
  return {
    id: String(row.id),
    key: String(row.key),
    name: String(row.name),
    description: row.description == null ? null : String(row.description),
    purpose: row.purpose as PromotionPurpose,
    status: row.status as PromotionStatus,
    /* `bigint` columns, which the Neon driver hands back as STRINGS and PGlite is
       configured to imitate — a raw comparison here is a string comparison, which
       is the trap `discounts/repo.ts` calls out on the same columns. */
    startsAt: toEpochMsOrNull(row.starts_at),
    endsAt: toEpochMsOrNull(row.ends_at),
    joinMode: row.join_mode as PromotionJoinMode,
    reapplyPolicy: row.reapply_policy as PromotionReapplyPolicy,
    reapplyCooldownDays: num(row.reapply_cooldown_days),
    attributionMode: row.attribution_mode as PromotionAttributionMode,
    rewardType: row.reward_type as PromotionRewardType,
    rewardMode: (row.reward_mode ?? null) as PromotionRewardMode | null,
    rewardBps: num(row.reward_bps),
    rewardPoints: num(row.reward_points),
    rewardMinor: num(row.reward_minor),
    rewardCurrency: row.reward_currency == null ? null : String(row.reward_currency),
    rewardTrigger: row.reward_trigger as PromotionRewardTrigger,
    rewardDelayDays: num(row.reward_delay_days),
    discountCodeId: row.discount_code_id == null ? null : String(row.discount_code_id),
    memberCodeTemplateId:
      row.member_code_template_id == null ? null : String(row.member_code_template_id),
    audienceId: row.audience_id == null ? null : String(row.audience_id),
    /* `=== 't'` beside `=== true`, the rule `shop/catalog/mapping.ts` spells out: a
       text "f" coming back from the HTTP driver is truthy, which would switch the
       campaign letters ON for every programme that had them switched off. */
    notifyEmail: row.notify_email === true || row.notify_email === 't',
    letterNote: row.letter_note == null ? null : String(row.letter_note),
    notifiedAt: toEpochMsOrNull(row.notified_at),
    /* A JSONB array that arrived as a string is the driver's business, not this
       mapper's; `Array.isArray` guards the one case that would otherwise hand the
       client a `length` that is a character count. */
    evidenceFields: Array.isArray(fields) ? (fields as EvidenceField[]) : [],
    seeded: Boolean(row.seeded),
    note: row.note == null ? null : String(row.note),
    revision: Number(row.revision),
    createdAt: toEpochMs(row.created_at),
    updatedAt: toEpochMs(row.updated_at),
    offerCode: row.offer_code == null ? null : String(row.offer_code),
    memberCount: Number(row.member_count ?? 0),
    pendingCount: Number(row.pending_count ?? 0),
  };
}

const GRANT_COLUMNS = sql.raw(
  `g.promotion_id, g.customer_email, g.status, g.source, g.evidence, g.decision_note,
   g.decided_at, g.decided_by, g.bound_by_email, g.bound_at, g.revision,
   g.created_at, g.updated_at`,
);

/**
 * The same list without the `g.` prefix, for a `RETURNING` clause.
 *
 * WHY A WRITE READS ITS OWN OUTPUT RATHER THAN RE-SCANNING THE TABLE. A data-modifying
 * statement inside `WITH` runs under the snapshot the parent query reads too, so the
 * parent CANNOT see the row its own sub-statement just wrote: an INSERT leaves nothing
 * to find, and an UPDATE finds the pre-write version. Measured on the live staging
 * database, where both grant writers were doing exactly that and both therefore
 * refused their own success — `applyForGrant` answered `AlreadyGrantedError` after
 * inserting the row, and `decideGrant` answered
 * `StaleMarketingWriteError: based on revision 1, store is at 1` after bumping the row
 * to revision 2. `RETURNING` is the only read in such a statement that can see the
 * write, which is the shape every other writer here already uses (`createDiscount`,
 * `patchPromotion`), and the row it hands back is the row the database agreed to.
 */
const GRANT_RETURN_COLUMNS = sql.raw(
  `promotion_id, customer_email, status, source, evidence, decision_note,
   decided_at, decided_by, bound_by_email, bound_at, revision, created_at, updated_at`,
);

/** Grants are always read beside the promotion they belong to, because a grant on
 *  its own answers "what happened to this person" but not "under which programme",
 *  and every surface that lists them shows both. */
const GRANT_READ = sql`
  SELECT ${GRANT_COLUMNS}, p.key AS promotion_key, p.name AS promotion_name,
         p.purpose AS purpose
    FROM marketing_promotion_grants g
    JOIN marketing_promotions p ON p.id = g.promotion_id`;

function rowToGrant(row: Record<string, unknown>): PromotionGrant {
  const evidence = row.evidence;
  const flat: Record<string, string> = {};
  if (evidence && typeof evidence === 'object') {
    for (const [key, value] of Object.entries(evidence as Record<string, unknown>)) {
      if (typeof value === 'string') flat[key] = value;
      else if (value !== null && value !== undefined) flat[key] = String(value);
    }
  }
  return {
    promotionId: String(row.promotion_id),
    promotionKey: String(row.promotion_key),
    promotionName: String(row.promotion_name),
    purpose: row.purpose as PromotionPurpose,
    customerEmail: String(row.customer_email),
    status: row.status as PromotionGrantStatus,
    source: row.source as PromotionGrantSource,
    evidence: flat,
    decisionNote: row.decision_note == null ? null : String(row.decision_note),
    decidedAt: toEpochMsOrNull(row.decided_at),
    decidedBy: row.decided_by == null ? null : String(row.decided_by),
    boundByEmail: row.bound_by_email == null ? null : String(row.bound_by_email),
    boundAt: toEpochMsOrNull(row.bound_at),
    revision: Number(row.revision),
    createdAt: toEpochMs(row.created_at),
    updatedAt: toEpochMs(row.updated_at),
  };
}

// ------------------------------------------------------------ shared predicates

/**
 * "Somebody may be granted this today", in SQL.
 *
 * IN THE STATEMENT AND NOT ONLY IN TypeScript, for the reason every other guard in
 * this subsystem gives: a precondition judged on a row that has already been read is
 * judged against a value that may have moved. An admin archiving a campaign while a
 * teacher submits an application is the race, and the loser must be the application.
 *
 * The window is HALF-OPEN AT THE END, matching `discounts/port.ts#refuse` and the
 * banner predicate, so the three schedules in this subsystem all mean the same thing
 * by "until".
 *
 * EVERY COLUMN IS QUALIFIED with the promotion's alias, because the queries that use
 * this predicate also join `marketing_discount_codes`, which carries a `status` and a
 * window of its own — an unqualified `status` there is SQLSTATE 42702, not a shortcut.
 */
function openWindow(now: number): SQL {
  return sql`p.status = 'active'
    AND (p.starts_at IS NULL OR p.starts_at <= ${now})
    AND (p.ends_at IS NULL OR p.ends_at > ${now})`;
}

function promotionIsOpen(key: 'id' | 'key', value: string, now: number): SQL {
  const column = key === 'id' ? sql`p.id` : sql`p.key`;
  return sql`${column} = ${value} AND ${openWindow(now)}`;
}

/**
 * The window rule, judged on the row as it WILL BE.
 *
 * NOT IN THE ZOD SCHEMA — `discounts/repo.ts#assertWindow` sets out why at length
 * and the reason is identical here: the rule is about two fields and a patch usually
 * carries one of them. Left to the database it is
 * `marketing_promotions_window_ck`, i.e. SQLSTATE 23514, i.e. a 500 for a date that
 * can never be accepted.
 */
function assertWindow(merged: { startsAt: number | null; endsAt: number | null }): void {
  if (merged.startsAt !== null && merged.endsAt !== null && merged.endsAt <= merged.startsAt) {
    throw new BadRequestError('endsAt');
  }
}

/** `undefined` leaves the stored value alone; `null` clears it. */
function merge<T>(patched: T | undefined, current: T): T {
  return patched === undefined ? current : patched;
}

/** The status graph, as data — so the refusal and the UI's buttons read one list.
 *  `archived` is TERMINAL: an archived programme is a record of what was promised,
 *  and reopening it would make a member's history depend on a later edit. */
const STATUS_TRANSITIONS: Record<PromotionStatus, readonly PromotionStatus[]> = {
  draft: ['active', 'archived'],
  active: ['paused', 'archived'],
  paused: ['active', 'archived'],
  archived: [],
};

/**
 * `marketing_promotions_evidence_join_ck`, before it is a database error.
 *
 * A programme that approves itself has nobody to ask, so an evidence form on an
 * `auto` or `staff` promotion is a field no screen will ever render — the same
 * "every setting has a consumer" rule §2.1 of the spec makes of the pickers.
 */
function assertEvidenceJoin(joinMode: PromotionJoinMode, fields: EvidenceField[]): void {
  if (joinMode !== 'apply' && fields.length > 0) throw new BadRequestError('evidenceFields');
}

/**
 * A programme aimed at a bucket that has since been deleted is a programme aimed at
 * nobody, and `marketing_promotions_audience_id_ck` cannot say so — existence is a
 * two-table question and a CHECK only sees its own row.
 *
 * SAME REFUSAL AND SAME FIELD NAME as `banners/repo.ts#assertCoherent`, because a
 * bucket is picked with one control wherever it is picked and the admin's form should
 * need one message for it. The audience table is the smaller of the two and the id is
 * its primary key, so this is a single indexed lookup on a write a human makes.
 */
async function assertAudience(db: Db, audienceId: string | null): Promise<void> {
  if (audienceId === null) return;
  const known = await db.execute(
    sql`SELECT 1 FROM marketing_audiences WHERE id = ${audienceId} LIMIT 1`,
  );
  if (known.rows.length === 0) throw new BadRequestError('audienceId');
}

// -------------------------------------------------------------------- the offer

/**
 * The `auto` code an offer needs, as a fragment usable inside a CTE.
 *
 * `apply_mode = 'auto'` IS THE SECURITY PROPERTY, and it is the reason a
 * promotion's discount cannot simply be a normal code somebody points at:
 * `discounts/port.ts#validate` refuses an `auto` row as `not_found`, so the literal
 * can never be typed into a checkout box by a person who was not granted it. The
 * only way to the discount is through a grant, and a grant is a row an admin wrote.
 *
 * `promotion_id` is stamped on the same row so the codes list can say which
 * campaign an entry belongs to, and so a stray `auto` code with no promotion —
 * which the CHECK `marketing_discount_codes_auto_link_ck` already refuses — cannot
 * be created through this path either.
 */
function offerValuesFragment(offer: PromotionOfferPatch) {
  const percentBps = offer.kind === 'percent' ? offer.percentBps : null;
  const amountMinor = offer.kind === 'fixed_amount' ? offer.amountMinor : null;
  const shippingCapMinor =
    offer.kind === 'free_shipping' ? (offer.shippingCapMinor ?? null) : null;
  const capCurrency =
    offer.kind === 'free_shipping' && shippingCapMinor !== null
      ? (offer.currency ?? null)
      : null;
  return {
    kind: offer.kind,
    percentBps,
    amountMinor,
    currency: offer.kind === 'fixed_amount' ? offer.currency : capCurrency,
    shippingCapMinor,
    startsAt: offer.startsAt ?? null,
    endsAt: offer.endsAt ?? null,
    maxRedemptions: offer.maxRedemptions ?? null,
  };
}

// ----------------------------------------------------------------------- writes

/**
 * Create a promotion, and its automatic offer, in ONE statement.
 *
 * THE ORDER OF THE CTEs IS THE WHOLE DESIGN. The code is inserted first and the
 * promotion's insert is gated on `(SELECT count(*) FROM ins) = 1`, so a duplicate
 * literal produces no promotion at all; and if the promotion's own `key` collides,
 * the resulting exception aborts the ENTIRE statement, which rolls the code back with
 * it. Either way the database ends holding both rows or neither, without a
 * transaction — and "neither, then a clean 409" is the only acceptable outcome,
 * because an orphan `auto` code is an unpriced discount attached to nothing.
 *
 * `redeemed_count` and `revision` are absent from both column lists: the first is a
 * count of promises kept and the second is the CAS token, and neither is anybody's
 * input.
 */
export async function createPromotion(
  db: Db,
  draft: PromotionDraft,
  opts: WriteOptions,
): Promise<Promotion> {
  const startsAt = draft.startsAt ?? null;
  const endsAt = draft.endsAt ?? null;
  assertWindow({ startsAt, endsAt });

  const evidenceFields = draft.evidenceFields ?? [];
  assertEvidenceJoin(draft.joinMode, evidenceFields);
  await assertAudience(db, draft.audienceId ?? null);

  const status = draft.status ?? 'draft';
  const attributionMode = draft.attributionMode ?? 'code';
  const rewardTrigger = draft.rewardType === 'none' ? 'at_fulfillment' : (draft.rewardTrigger ?? 'at_fulfillment');

  /* The reward columns, read through the discriminant — the same argument
     `createDiscount` makes for its three value columns. There is no expression
     here that could put a naira amount on a points reward. */
  const rewardMode = draft.rewardType === 'none' ? null : draft.rewardMode;
  const rewardBps =
    draft.rewardType !== 'none' && draft.rewardMode === 'percent_of_base' ? draft.rewardBps : null;
  const rewardPoints =
    draft.rewardType === 'points' && draft.rewardMode === 'fixed_per_order'
      ? draft.rewardPoints
      : null;
  const rewardMinor =
    draft.rewardType === 'cash' && draft.rewardMode === 'fixed_per_order' ? draft.rewardMinor : null;
  const rewardCurrency =
    draft.rewardType === 'cash' && draft.rewardMode === 'fixed_per_order' ? draft.rewardCurrency : null;
  const rewardDelayDays =
    draft.rewardType !== 'none' && rewardTrigger === 'at_fulfillment_plus_days'
      ? (draft.rewardDelayDays ?? null)
      : null;

  const id = newId(ID.promotion);
  const offer = draft.offer ?? null;
  const values = offer ? offerValuesFragment(offer) : null;

  /* Same `scopeParam` the typed-code path folds and binds through, so the trim /
     blank-drop / case-folded dedupe AND the array-literal rule are one decision in
     the build. An empty list binds as `{}`, which is what the CHECK
     `marketing_discount_codes_scope_kind_ck` demands of a waiver. */
  const scoped = offer && offer.kind !== 'free_shipping' ? offer : null;
  const scopeCategories = scopeParam(scoped?.scopeCategories);
  const scopeTags = scopeParam(scoped?.scopeTags);

  /* NO OFFER MEANS NO INSERT ANYWHERE IN THE STATEMENT, which is why the first CTE is
     a `SELECT ... WHERE false` rather than an `INSERT ... WHERE false`: Postgres runs a
     data-modifying CTE even when nothing downstream reads it, so an always-present
     INSERT would mint a discount row for a credit-only programme. */
  const insCte =
    offer && values
      ? sql`
        INSERT INTO marketing_discount_codes
          (id, code, kind, percent_bps, amount_minor, currency, shipping_cap_minor,
           scope_categories, scope_tags,
           status, starts_at, ends_at, max_redemptions, redeemed_count, note,
           promotion_id, apply_mode, revision, created_at, updated_at, created_by)
        SELECT ${newId(ID.discount)}, ${offer.code}, ${values.kind}, ${values.percentBps},
               ${values.amountMinor}, ${values.currency}, ${values.shippingCapMinor},
               ${scopeCategories}, ${scopeTags},
               'active', ${values.startsAt}, ${values.endsAt}, ${values.maxRedemptions},
               0, ${`Automatic offer for promotion ${id}. Never typable — apply_mode is 'auto'.`},
               ${id}, 'auto', 1, ${opts.now}, ${opts.now}, ${opts.actorId}::uuid
        ON CONFLICT (code) DO NOTHING
        RETURNING id`
      : sql`SELECT NULL::text AS id WHERE false`;

  try {
    const res = await db.execute(sql`
      WITH ins AS ( ${insCte}
      ), made AS (
        INSERT INTO marketing_promotions
          (id, key, name, description, purpose, status, starts_at, ends_at, join_mode,
           reapply_policy, reapply_cooldown_days, attribution_mode, reward_type,
           reward_mode, reward_bps, reward_points, reward_minor, reward_currency,
           reward_trigger, reward_delay_days, discount_code_id, member_code_template_id,
           audience_id, notify_email, letter_note, evidence_fields, seeded, conditions, note,
           revision, created_at, updated_at, created_by)
        SELECT ${id}, ${draft.key}, ${draft.name}, ${draft.description ?? null},
               ${draft.purpose}, ${status}, ${startsAt}, ${endsAt}, ${draft.joinMode},
               ${draft.reapplyPolicy},
               ${draft.reapplyPolicy === 'cooldown_days' ? (draft.reapplyCooldownDays ?? null) : null},
               ${attributionMode}, ${draft.rewardType}, ${rewardMode}, ${rewardBps},
               ${rewardPoints}, ${rewardMinor}, ${rewardCurrency}, ${rewardTrigger},
               ${rewardDelayDays},
               ${offer ? sql`(SELECT id FROM ins)` : sql`${draft.discountCodeId ?? null}::text`},
               ${draft.memberCodeTemplateId ?? null},
               ${draft.audienceId ?? null},
               ${draft.notifyEmail === true},
               ${draft.letterNote?.trim() || null},
               ${JSON.stringify(evidenceFields)}::jsonb,
               false, '{}'::jsonb, ${draft.note ?? null}, 1,
               ${opts.now}, ${opts.now}, ${opts.actorId}::uuid
        WHERE ${offer ? sql`(SELECT count(*) FROM ins) = 1` : sql`true`}
        RETURNING ${PROMOTION_COLUMNS}
      )
      SELECT ${PROMOTION_COLUMNS},
             (SELECT code FROM marketing_discount_codes
               WHERE id = (SELECT discount_code_id FROM made)) AS offer_code,
             0 AS member_count, 0 AS pending_count
        FROM made`);

    if (res.rows.length === 0) {
      /* Only reachable when an inline offer collided on its literal, and the
         collision is a PERMANENT condition the form can act on — so it is named as
         the code error it is rather than the empty success a bare `rows[0]` read
         would hand back. */
      if (offer) throw new DuplicateCodeError(offer.code);
      throw new DuplicatePromotionKeyError(draft.key);
    }
    return rowToPromotion(res.rows[0]);
  } catch (err: unknown) {
    if (uniqueViolation(err) === KEY_UQ) throw new DuplicatePromotionKeyError(draft.key);
    if (uniqueViolation(err) === CODE_UQ && offer) throw new DuplicateCodeError(offer.code);
    throw err;
  }
}

/** `offer` is absent from the map: it writes the DISCOUNT row, not a column of this
 *  one, and naming it here would read like an assignable column. */
type PatchableField = Exclude<keyof PromotionPatch, 'offer'>;

const PATCHABLE = {
  name: 'name',
  description: 'description',
  status: 'status',
  startsAt: 'starts_at',
  endsAt: 'ends_at',
  joinMode: 'join_mode',
  reapplyPolicy: 'reapply_policy',
  reapplyCooldownDays: 'reapply_cooldown_days',
  evidenceFields: 'evidence_fields',
  discountCodeId: 'discount_code_id',
  memberCodeTemplateId: 'member_code_template_id',
  audienceId: 'audience_id',
  notifyEmail: 'notify_email',
  letterNote: 'letter_note',
  note: 'note',
} as const satisfies Record<PatchableField, string>;

/**
 * Patch a promotion — CAS, and only the fields that answer "does this still run".
 *
 * THE REPRICE IS DELIBERATELY A SECOND STATEMENT, and the ordering is the honest
 * half of a choice this database forces on every atomic pair in the subsystem. The
 * offer's value is guarded by `redeemed_count = 0`; if that guard fails, nothing was
 * written and the promotion is untouched, so the admin gets `offer_already_used` and
 * a row that still says what it said. If the guard passes and the CAS on the
 * promotion then loses, the offer moved and the words around it did not — which is
 * visible on the reload the 409 drives, rather than silent. The reverse order would
 * reprice a campaign whose edit nobody accepted, which is money nobody asked for.
 *
 * THERE IS NO THIRD OPTION that is both correct and available: `db.transaction`
 * throws on the driver production runs on.
 */
export async function patchPromotion(
  db: Db,
  id: string,
  patch: PromotionPatch,
  opts: WriteOptions & { expectedRevision: number },
): Promise<Promotion> {
  const current = await getPromotion(db, id);
  if (!current) throw new NotFoundError(id);

  assertWindow({
    startsAt: merge(patch.startsAt, current.startsAt),
    endsAt: merge(patch.endsAt, current.endsAt),
  });

  if (patch.status !== undefined && patch.status !== current.status) {
    if (!STATUS_TRANSITIONS[current.status].includes(patch.status)) {
      throw new InvalidPromotionStatusError(current.status, patch.status, current);
    }
  }

  const joinMode = merge(patch.joinMode, current.joinMode);
  const evidenceFields = merge(patch.evidenceFields, current.evidenceFields);
  assertEvidenceJoin(joinMode, evidenceFields);
  await assertAudience(db, merge(patch.audienceId, current.audienceId));

  /* The letter note is the one text column whose CHECK insists it is already trimmed
     (`marketing_promotions_letter_note_ck`), and a cleared textarea sends an empty
     string rather than a null — so blank becomes NULL here instead of a 500 for an
     edit the form is allowed to make. */
  const letterNote = merge(patch.letterNote, current.letterNote)?.trim() || null;

  /* The cooldown pair, as the CHECK demands: a number only exists for the policy
     that waits, and switching the policy off has to clear it — otherwise
     `marketing_promotions_reapply_cooldown_ck` answers 500 for a two-field edit
     that the form sends as one PATCH. */
  const reapplyPolicy = merge(patch.reapplyPolicy, current.reapplyPolicy);
  let cooldown = merge(patch.reapplyCooldownDays, current.reapplyCooldownDays);
  if (reapplyPolicy !== 'cooldown_days') cooldown = null;
  else if (cooldown === null) throw new BadRequestError('reapplyCooldownDays');

  /* An offer edit goes first, and only the value columns: the literal is a code a
     person may already be holding, so it is not editable here any more than
     `patchDiscount` allows it, and `offer.code` is silently dropped by the route's
     `.strict()` rather than being a second wall. */
  if (patch.offer && current.discountCodeId) {
    await repriceOffer(db, current.discountCodeId, patch.offer, opts);
  }
  if (patch.offer === null && current.discountCodeId) {
    /* Detaching means switching the code off rather than deleting it: a redemption
       history has to stay attached to something, and an `active` orphan code would
       still be counted by analytics as a live campaign. */
    await db.execute(sql`
      UPDATE marketing_discount_codes
         SET status = 'disabled', promotion_id = NULL,
             revision = revision + 1, updated_at = ${opts.now}
       WHERE id = ${current.discountCodeId}`);
  }

  const assignments: SQL[] = (Object.keys(PATCHABLE) as PatchableField[])
    .filter((field) => patch[field] !== undefined)
    .map((field) => {
      if (field === 'evidenceFields') {
        return sql`evidence_fields = ${JSON.stringify(evidenceFields)}::jsonb`;
      }
      if (field === 'reapplyPolicy') return sql`reapply_policy = ${reapplyPolicy}`;
      if (field === 'reapplyCooldownDays') return sql`reapply_cooldown_days = ${cooldown}`;
      if (field === 'joinMode') return sql`join_mode = ${joinMode}`;
      if (field === 'letterNote') return sql`letter_note = ${letterNote}`;
      return sql`${sql.raw(PATCHABLE[field])} = ${patch[field]}`;
    });
  /* `reapply_cooldown_days` rides along whenever either half of the pair moved, so
     the CHECK cannot be transiently violated by a patch that changed the policy and
     was silent about the number. */
  if (patch.reapplyPolicy !== undefined && patch.reapplyCooldownDays === undefined) {
    assignments.push(sql`reapply_cooldown_days = ${cooldown}`);
  }
  assignments.push(sql`revision = revision + 1`, sql`updated_at = ${opts.now}`);

  /* A null end on anything linked means it stops with the promotion, so moving the
     promotion's end earlier can never leave something running after it. */
  const turningOn = patch.status === 'active' && current.status !== 'active';

  const res = await db.execute(sql`
    WITH saved AS (
      UPDATE marketing_promotions
         SET ${sql.join(assignments, sql`, `)}
       WHERE id = ${id} AND revision = ${opts.expectedRevision}
      RETURNING id, ends_at, discount_code_id
    ), banners AS (
      UPDATE marketing_banners b
         SET status = CASE WHEN ${turningOn} AND b.status = 'draft' THEN 'live' ELSE b.status END,
             ends_at = CASE WHEN b.ends_at > s.ends_at THEN NULL ELSE b.ends_at END,
             starts_at = CASE WHEN b.starts_at >= s.ends_at THEN NULL ELSE b.starts_at END,
             revision = b.revision + 1, updated_at = ${opts.now}
        FROM saved s
       WHERE b.promotion_id = s.id AND b.status <> 'archived'
         AND ((${turningOn} AND b.status = 'draft') OR b.ends_at > s.ends_at OR b.starts_at >= s.ends_at)
      RETURNING b.id
    ), posts AS (
      UPDATE marketing_promotion_posts l SET ends_at = NULL
        FROM saved s
       WHERE l.promotion_id = s.id AND l.ends_at > s.ends_at
      RETURNING l.ref
    ), offer AS (
      UPDATE marketing_discount_codes d
         SET ends_at = CASE WHEN d.ends_at > s.ends_at THEN NULL ELSE d.ends_at END,
             starts_at = CASE WHEN d.starts_at >= s.ends_at THEN NULL ELSE d.starts_at END,
             revision = d.revision + 1, updated_at = ${opts.now}
        FROM saved s
       WHERE d.id = s.discount_code_id AND d.apply_mode = 'auto'
         AND (d.ends_at > s.ends_at OR d.starts_at >= s.ends_at)
      RETURNING d.id
    )
    SELECT id FROM saved`);

  if (res.rows.length === 0) {
    const actual = await getPromotion(db, id);
    if (!actual) throw new NotFoundError(id);
    throw new StaleMarketingWriteError(opts.expectedRevision, actual.revision, 'promotion', actual);
  }

  return getPromotion(db, id) as Promise<Promotion>;
}

/**
 * Reprice an automatic offer, while nobody has used it yet.
 *
 * THE GUARD IS THE WHOLE FUNCTION. `redeemed_count = 0` is in the WHERE clause
 * rather than in an `if` above it, because the read above it is a value that has
 * already been read: the first customer completing an order is exactly the moment
 * the promise becomes a promise, and it can happen while this request is in flight.
 *
 * `revision` moves because it is the code row's CAS token: a Discounts tab left open
 * with the old value must fail its own write rather than quietly undo this one.
 */
async function repriceOffer(
  db: Db,
  codeId: string,
  offer: PromotionOfferPatch,
  opts: WriteOptions,
): Promise<void> {
  const values = offerValuesFragment(offer);
  const res = await db.execute(sql`
    UPDATE marketing_discount_codes
       SET kind = ${values.kind}, percent_bps = ${values.percentBps},
           amount_minor = ${values.amountMinor}, currency = ${values.currency},
           shipping_cap_minor = ${values.shippingCapMinor},
           starts_at = ${values.startsAt}, ends_at = ${values.endsAt},
           max_redemptions = ${values.maxRedemptions},
           revision = revision + 1, updated_at = ${opts.now}
     WHERE id = ${codeId} AND apply_mode = 'auto' AND redeemed_count = 0
    RETURNING id`);
  if (res.rows.length === 0) {
    /* Either somebody has redeemed it, or it is not an `auto` row at all — i.e. the
       admin pointed this promotion at a typable code and the promotion's own edit
       must not rewrite a campaign that is running in the shop. */
    throw new OfferAlreadyUsedError();
  }
}

// ----------------------------------------------------------------------- reads

/**
 * Every promotion, whatever its status, newest first.
 *
 * BOTH STATUSES IN ONE ANSWER — there is no delete here, because a promotion is a
 * record of what was promised to the people who hold grants, so a finished campaign
 * is archived rather than removed, and its grants stay readable. The seeded
 * templates sort with everything else rather than pinned to the top: they are two
 * rows, and a pinned pair would be a list whose order depends on a column an admin
 * can no longer edit.
 */
export async function listPromotions(db: Db): Promise<Promotion[]> {
  const res = await db.execute(sql`
    SELECT p.*, d.code AS offer_code, ${PROMOTION_AGGREGATES}
      FROM marketing_promotions p
      LEFT JOIN marketing_discount_codes d ON d.id = p.discount_code_id
     ORDER BY p.created_at DESC, p.id DESC`);
  return res.rows.map(rowToPromotion);
}

export async function getPromotion(db: Db, id: string): Promise<Promotion | null> {
  const res = await db.execute(sql`
    SELECT p.*, d.code AS offer_code, ${PROMOTION_AGGREGATES}
      FROM marketing_promotions p
      LEFT JOIN marketing_discount_codes d ON d.id = p.discount_code_id
     WHERE p.id = ${id}`);
  return res.rows[0] ? rowToPromotion(res.rows[0]) : null;
}

export async function getPromotionByKey(db: Db, key: string): Promise<Promotion | null> {
  const res = await db.execute(sql`
    SELECT p.*, d.code AS offer_code, ${PROMOTION_AGGREGATES}
      FROM marketing_promotions p
      LEFT JOIN marketing_discount_codes d ON d.id = p.discount_code_id
     WHERE p.key = ${key}`);
  return res.rows[0] ? rowToPromotion(res.rows[0]) : null;
}

/**
 * What a shopper may join right now.
 *
 * `staff` programmes are excluded because the storefront would render an "Apply"
 * button that `applyForGrant` then refuses, and a campaign the customer cannot be
 * added to is not a card, it is a dead end. The window is judged the same way the
 * resolution port judges it, so the list and the checkout cannot disagree.
 */
export async function listJoinablePromotions(db: Db, now: number): Promise<Promotion[]> {
  const res = await db.execute(sql`
    SELECT p.*, d.code AS offer_code, ${PROMOTION_AGGREGATES}
      FROM marketing_promotions p
      LEFT JOIN marketing_discount_codes d ON d.id = p.discount_code_id
     WHERE ${openWindow(now)}
       AND p.join_mode <> 'staff'
     ORDER BY p.purpose ASC, p.key ASC`);
  return res.rows.map(rowToPromotion);
}

/**
 * Contract: one customer's grants, across every programme.
 *
 * INDEXED BY THE EMAIL, not by the promotion, because this is the query the
 * storefront dashboard and the admin's customer drawer both need and neither of them
 * knows a promotion id. `lower()` on both sides is not decoration:
 * `marketing_promotion_grants_email_ck` stores folded, and a caller that typed
 * `Tea@School` would otherwise read as unentitled.
 */
export async function listGrantsForEmail(
  db: Db,
  email: string,
): Promise<PromotionGrant[]> {
  const res = await db.execute(sql`
    ${GRANT_READ}
   WHERE g.customer_email = lower(${email})
   ORDER BY g.created_at DESC, g.promotion_id DESC`);
  return res.rows.map(rowToGrant);
}

export async function listGrants(
  db: Db,
  promotionId: string,
  filter?: PromotionGrantStatus,
): Promise<PromotionGrant[]> {
  const res = await db.execute(sql`
    ${GRANT_READ}
   WHERE g.promotion_id = ${promotionId}
     ${filter ? sql`AND g.status = ${filter}` : sql``}
   ORDER BY g.updated_at DESC, g.customer_email ASC`);
  return res.rows.map(rowToGrant);
}

export async function getGrant(
  db: Db,
  promotionId: string,
  email: string,
): Promise<PromotionGrant | null> {
  const res = await db.execute(sql`
    ${GRANT_READ}
   WHERE g.promotion_id = ${promotionId} AND g.customer_email = lower(${email})`);
  return res.rows[0] ? rowToGrant(res.rows[0]) : null;
}

// ---------------------------------------------------------------------- grants

/**
 * Ask for a grant: a customer applying, or the staff adding somebody directly.
 *
 * ONE STATEMENT, AND THE PROMOTION GATE IS INSIDE IT. The INSERT reads the
 * promotion row through a subselect carrying `promotionIsOpen`, so a campaign
 * archived a moment ago cannot gain a member, and so the check and the write are the
 * same instant. `join_mode = 'staff'` refuses a customer source in the same
 * predicate, because "only the owner may add people to this one" is a rule about the
 * data rather than about which route was called.
 *
 * REAPPLY IS AN UPSERT WITH A POLICY IN ITS `WHERE`, and the policy is D11 in SQL: a
 * rejected applicant may start again under `free`, or after the cooldown under
 * `cooldown_days`, and never under `final_until_reopened`. `pending` and `approved`
 * rows are not overwritten at all, so a double-click is one application rather than
 * a new timestamp on the old one.
 *
 * THE EVENT IS INSERTED FROM THE WRITTEN ROW, so a write that was refused by the
 * policy leaves no history — an audit trail that records a decision the database
 * rejected is worse than no trail.
 *
 * AN APPROVED LANDING CARRIES ITS DECISION, AND THAT IS A CONSTRAINT RATHER THAN A
 * CONVENTION. `marketing_promotion_grants_decision_ck` states
 * `(status IN ('approved','rejected')) = (decided_at IS NOT NULL AND decided_by IS NOT
 * NULL)`, so an `approved` row written with a NULL decider is not a row the database
 * will hold — it is a 23514 and a 500. `status = 'approved'` therefore sets the pair
 * to this write's clock and `opts.actorId`, exactly as `decideGrant` does for a review
 * that reaches the same status later, and no other status writes them.
 *
 * WHO THE DECIDER IS ON AN AUTO JOIN IS THE OTHER HALF, and the honest answer is the
 * shopper. `join_mode = 'auto'` means the promotion decided in advance and the
 * customer's own apply was the act that closed it, so `opts.actorId` is their customer
 * id — the same value the event row records as its actor. A sentinel like `'self'` was
 * rejected: it is a non-null value that no other `decided_by` in this schema can be
 * joined back to an identity, and it would make the audit column unqueryable for the
 * one join mode where it is written most.
 */
export async function applyForGrant(
  db: Db,
  input: {
    promotionKey: string;
    email: string;
    evidence: Record<string, string>;
    source: PromotionGrantSource;
    actorType: 'admin' | 'customer';
    actorId: string | null;
    /** `auto` joins are created approved; `apply` joins wait for a decision. */
    status: 'pending' | 'approved';
  },
  opts: WriteOptions,
): Promise<PromotionGrant> {
  const promotion = await getPromotionByKey(db, input.promotionKey);
  if (!promotion) throw new NotFoundError(input.promotionKey);
  /* `staff` means only the owner adds people, and that is a refusal rather than a
     form the storefront should have hidden. `auto` does NOT refuse: an "Apply"
     button on an instant-join programme means join, and the write below lands
     `approved` because the gate that would have made it `pending` is the one the
     promotion row says does not exist. */
  if (promotion.joinMode === 'staff' && input.source === 'customer') {
    throw new ApplicationClosedError('staff_only');
  }

  const eventId = newId(ID.promotionEvent);
  /* Read once, used in both the VALUES list and the conflict update, so the insert
     and the re-apply cannot disagree about whether a decision happened. */
  const decided = input.status === 'approved';
  const decidedAt = decided ? sql`${opts.now}::bigint` : sql`NULL::bigint`;
  const decidedBy = decided ? sql`${opts.actorId}::text` : sql`NULL::text`;
  const res = await db.execute(sql`
    WITH gate AS (
      SELECT id, join_mode, reapply_policy FROM marketing_promotions p
       WHERE ${promotionIsOpen('key', input.promotionKey, opts.now)}
    ), written AS (
      INSERT INTO marketing_promotion_grants
        (promotion_id, customer_email, status, source, evidence,
         decision_note, decided_at, decided_by, revision, created_at, updated_at)
      SELECT gate.id, lower(${input.email}), ${input.status}, ${input.source},
             ${JSON.stringify(input.evidence)}::jsonb,
             NULL, ${decidedAt}, ${decidedBy}, 1, ${opts.now}, ${opts.now}
        FROM gate
      ON CONFLICT (promotion_id, customer_email) DO UPDATE
        SET status = EXCLUDED.status,
            source = EXCLUDED.source,
            evidence = EXCLUDED.evidence,
            decision_note = NULL, decided_at = ${decidedAt}, decided_by = ${decidedBy},
            revision = marketing_promotion_grants.revision + 1,
            updated_at = ${opts.now}
       WHERE marketing_promotion_grants.status = 'rejected'
         AND EXISTS (
               SELECT 1 FROM marketing_promotions p
                WHERE p.id = marketing_promotion_grants.promotion_id
                  AND p.reapply_policy <> 'final_until_reopened'
                  AND (p.reapply_policy = 'free'
                    OR (p.reapply_policy = 'cooldown_days'
                        AND marketing_promotion_grants.decided_at IS NOT NULL
                        AND marketing_promotion_grants.decided_at
                            + p.reapply_cooldown_days * 86400000::bigint < ${opts.now})))
      RETURNING ${GRANT_RETURN_COLUMNS}
    ), ev AS (
      INSERT INTO marketing_promotion_events
        (id, promotion_id, customer_email, type, actor_type, actor_id, note, data, occurred_at)
      SELECT ${eventId}, written.promotion_id, written.customer_email,
             ${input.status === 'approved' ? 'approved' : 'applied'},
             ${input.actorType}, ${input.actorId}, NULL,
             '{}'::jsonb, ${opts.now}
        FROM written
    )
    /* THE WRITE'S OWN ROW, not a re-scan: see GRANT_RETURN_COLUMNS above. When the gate
       or the re-apply policy refused the write, written is empty, this answers zero
       rows, and the refusal below is reached — which is the behaviour the re-read
       after it exists to name. */
    SELECT ${GRANT_COLUMNS}, p.key AS promotion_key, p.name AS promotion_name,
           p.purpose AS purpose
      FROM written g
      JOIN marketing_promotions p ON p.id = g.promotion_id`);

  if (res.rows.length === 0) {
    /* Nothing was written. Re-read to say WHICH thing stopped it, because the
       caller's form can only act on a specific sentence. */
    const existing = await getGrant(db, promotion.id, input.email);
    if (existing && (existing.status === 'approved' || existing.status === 'pending')) {
      throw new AlreadyGrantedError(existing.status, existing);
    }
    if (existing && existing.status === 'suspended') throw new ApplicationClosedError('suspended');
    if (existing) throw new ApplicationClosedError('cooldown');
    throw new ApplicationClosedError('closed');
  }
  return rowToGrant(res.rows[0]);
}

/**
 * Decide an application — approve, reject, revoke, or reinstate — in ONE statement.
 *
 * THE THREE WRITES ARE ONE FACT. A grant's status, the audit event that names the
 * decision, and the educator projection on `shop_customers` must not be observable
 * apart from each other: a teacher approved whose storefront still says "apply" is
 * the bug D3 was written to prevent, and the reverse (flag set, grant pending) is a
 * discount that was promised by nobody. A CTE chain is the only atomic mechanism
 * available on the driver production runs on.
 *
 * `decision_ck` is why `suspend` writes no `decided_at`: the column pairs a decision
 * instant with `approved` and `rejected` ONLY, so a suspension is recorded by the
 * EVENT (who, when, why) and the grant row keeps its last real decision date.
 *
 * THE TRANSITIONS ARE IN THE `WHERE`, not only in TypeScript: `revision = $expected`
 * makes this a CAS, and an illegal source status answers 409 carrying the row that
 * is actually stored, which is what lets the queue screen re-render rather than
 * guess (D7).
 */
export type GrantDecision = 'approve' | 'reject' | 'revoke' | 'reinstate';

const DECISIONS: Record<
  GrantDecision,
  { to: PromotionGrantStatus; event: 'approved' | 'rejected' | 'revoked'; from: readonly PromotionGrantStatus[] }
> = {
  approve: { to: 'approved', event: 'approved', from: ['pending', 'rejected'] },
  reject: { to: 'rejected', event: 'rejected', from: ['pending'] },
  revoke: { to: 'suspended', event: 'revoked', from: ['approved', 'pending'] },
  reinstate: { to: 'approved', event: 'approved', from: ['suspended'] },
};

export async function decideGrant(
  db: Db,
  input: {
    promotionId: string;
    email: string;
    decision: GrantDecision;
    note: string | null;
    expectedRevision: number;
  },
  opts: WriteOptions,
): Promise<PromotionGrant> {
  const rule = DECISIONS[input.decision];
  const decided = rule.to === 'approved' || rule.to === 'rejected';
  const eventId = newId(ID.promotionEvent);

  const res = await db.execute(sql`
    WITH written AS (
      UPDATE marketing_promotion_grants g
         SET status = ${rule.to},
             decision_note = ${input.note},
             decided_at = ${decided ? sql`${opts.now}::bigint` : sql`NULL::bigint`},
             decided_by = ${decided ? sql`${opts.actorId}::text` : sql`NULL::text`},
             revision = g.revision + 1,
             updated_at = ${opts.now}
       WHERE g.promotion_id = ${input.promotionId}
         AND g.customer_email = lower(${input.email})
         AND g.revision = ${input.expectedRevision}
         AND g.status IN (${sql.raw(rule.from.map((s) => `'${s}'`).join(','))})
      RETURNING ${GRANT_RETURN_COLUMNS}
    ), projected AS (
      /* D3, and the ONLY write to a shop column anywhere in this subsystem.
         Approving turns the flag on, revoking or rejecting turns it off, and only
         for an educator-purpose promotion — an affiliate or a seasonal campaign
         must not touch a flag the storefront audience rules read. */
      UPDATE shop_customers c
         SET is_educator = (w.status = 'approved')
        FROM (SELECT w0.customer_email, w0.status
                FROM written w0
                JOIN marketing_promotions p ON p.id = w0.promotion_id
               WHERE p.purpose = 'educator') w
       WHERE c.email IS NOT NULL AND lower(c.email) = w.customer_email
    ), ev AS (
      INSERT INTO marketing_promotion_events
        (id, promotion_id, customer_email, type, actor_type, actor_id, note, data, occurred_at)
      SELECT ${eventId}, w.promotion_id, w.customer_email, ${rule.event}, 'admin',
             ${opts.actorId}, ${input.note}, '{}'::jsonb, ${opts.now}
        FROM written w
    )
    /* THE UPDATED ROW COMES OUT OF THE UPDATE — see GRANT_RETURN_COLUMNS above for why
       a re-scan of the table cannot answer here: it returns the pre-write version, so
       a decision that WAS applied read back as a stale one. */
    SELECT ${GRANT_COLUMNS}, p.key AS promotion_key, p.name AS promotion_name,
           p.purpose AS purpose
      FROM written g
      JOIN marketing_promotions p ON p.id = g.promotion_id
    UNION ALL
    /* Nothing was updated: the CAS lost, or the transition is illegal from the stored
       status. That row was NOT touched by this statement, so reading it back is both
       visible and the point — the queue screen renders the state the operator's tab
       disagrees with rather than guessing it (D7). Zero rows here too means the grant
       does not exist. */
    SELECT ${GRANT_COLUMNS}, p.key AS promotion_key, p.name AS promotion_name,
           p.purpose AS purpose
      FROM marketing_promotion_grants g
      JOIN marketing_promotions p ON p.id = g.promotion_id
     WHERE NOT EXISTS (SELECT 1 FROM written)
       AND g.promotion_id = ${input.promotionId}
       AND g.customer_email = lower(${input.email})`);

  const row = res.rows[0];
  if (!row) throw new GrantNotFoundError(input.email);
  const grant = rowToGrant(row);
  if (grant.revision !== input.expectedRevision + 1) {
    /* The row exists and was not written, i.e. somebody else moved it first. The
       re-read IS the payload: the queue screen renders the true state out of it
       rather than guessing (D7). */
    throw new StaleMarketingWriteError(
      input.expectedRevision,
      grant.revision,
      'grant',
      grant,
    );
  }
  return grant;
}

/**
 * A note on an application, which changes nothing about it.
 *
 * SEPARATE FROM `decideGrant` because the record an admin adds while they wait for
 * a reply from a school is not a decision, and writing it through the decision path
 * would put `applied`-era timestamps in the audit trail and clear a `decided_at`
 * that was real. The grant row's `updated_at` deliberately does NOT move: a note is
 * about the conversation, and the queue is ordered by the application.
 */
export async function noteGrant(
  db: Db,
  input: { promotionId: string; email: string; note: string },
  opts: WriteOptions,
): Promise<PromotionGrant> {
  const eventId = newId(ID.promotionEvent);
  const res = await db.execute(sql`
    WITH has_row AS (
      SELECT 1 FROM marketing_promotion_grants
       WHERE promotion_id = ${input.promotionId}
         AND customer_email = lower(${input.email})
    ), ev AS (
      INSERT INTO marketing_promotion_events
        (id, promotion_id, customer_email, type, actor_type, actor_id, note, data, occurred_at)
      SELECT ${eventId}, ${input.promotionId}, lower(${input.email}), 'note', 'admin',
             ${opts.actorId}, ${input.note}, '{}'::jsonb, ${opts.now}
        FROM has_row
    )
    SELECT ${GRANT_COLUMNS}, p.key AS promotion_key, p.name AS promotion_name,
           p.purpose AS purpose
      FROM marketing_promotion_grants g
      JOIN marketing_promotions p ON p.id = g.promotion_id
     WHERE g.promotion_id = ${input.promotionId}
       AND g.customer_email = lower(${input.email})`);
  if (res.rows.length === 0) throw new GrantNotFoundError(input.email);
  return rowToGrant(res.rows[0]);
}

/** The history of one person's relationship with one programme, oldest last. */
export async function listPromotionEvents(
  db: Db,
  promotionId: string,
  email?: string,
): Promise<
  {
    id: string;
    type: string;
    actorType: string;
    actorId: string | null;
    note: string | null;
    customerEmail: string | null;
    data: Record<string, unknown>;
    occurredAt: number;
  }[]
> {
  const res = await db.execute(sql`
    SELECT id, type, actor_type, actor_id, note, customer_email, data, occurred_at
      FROM marketing_promotion_events
     WHERE promotion_id = ${promotionId}
       ${email ? sql`AND customer_email = lower(${email})` : sql``}
     ORDER BY occurred_at DESC, id DESC
     LIMIT 200`);
  return res.rows.map((row) => ({
    id: String(row.id),
    type: String(row.type),
    actorType: String(row.actor_type),
    actorId: row.actor_id == null ? null : String(row.actor_id),
    note: row.note == null ? null : String(row.note),
    customerEmail: row.customer_email == null ? null : String(row.customer_email),
    data: (row.data ?? {}) as Record<string, unknown>,
    occurredAt: toEpochMs(row.occurred_at),
  }));
}

import { Hono } from 'hono';
import { z } from 'zod';
import { pathParam, readJson, str } from '../../middleware/errors';
import { BadRequestError } from '../../repo/errors';
import { requireAuth } from '../../middleware/session';
import { currentDb, currentUser } from '../../app-env';
import { foldEmail } from '../ledger/repo';
import { queuePromotionLetters } from '../notify/letters';
/* The same narrow `server/shop/**` read the other marketing route files already make
 * (`banners/routes.ts`, `settings/routes.ts`) for their cache purge: the ORIGIN a
 * customer link is built from is owned by `shop/storefront-url.ts`, and a second
 * hardcoded copy of `https://plaspool.com` here is the exact mistake that file was
 * written to end. The domain module takes the URL as an argument instead. */
import { storefrontOrigin } from '../../shop/storefront-url';
import {
  applyForGrant,
  createPromotion,
  decideGrant,
  getPromotion,
  listGrants,
  listPromotionEvents,
  listPromotions,
  noteGrant,
  patchPromotion,
} from './repo';
import { SHOP_POSTS } from '../../../shared/marketing/launch';
import { assertAuthorized } from '../../authorize';
import { getPost, publishPost } from '../../repo/posts';
import { revalidateBlog, revalidateMarketing } from '../../shop/catalog/revalidate';
import { execCtx } from '../../shop/prints/routes';
import { mailApplicant } from './applicant-mail';
import { linkPost, linkedPosts, promotionLaunch, unlinkPost } from './launch';
import type { AppEnv } from '../../app-env';
import type {
  PromotionDraft,
  PromotionRewardFields,
  PromotionRewardMode,
  PromotionRewardTrigger,
  PromotionRewardType,
} from './repo';

/**
 * Promotions on the wire — the admin half.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * READ BY ANY STAFF, WRITTEN ONLY BY THE OWNER, exactly as discounts are: a
 * promotion decides what a stranger pays and what a member is owed, which is money
 * rather than words on a page. A staff member may work the applications queue —
 * reading an application and deciding it is the daily job — but may not create a
 * programme or move its status, so the grant DECISIONS are `staff` and the promotion
 * WRITES are `auth`-and-owner-gated the way `discounts/routes.ts` gates its own.
 *
 * NO `key`, `seeded`, `conditions`, `reward*` or `attributionMode` ON THE PATCH, and
 * the wall is an absence rather than a rule: `.strict()` answers 400 naming whichever
 * one a body carries, so there is no list of protected fields to forget to extend.
 * A reward is a promise made to the people who joined because of it; to change the
 * rate you archive this programme and create the next one.
 *
 * `str()` AND NOT `z.string()`, throughout: a U+0000 in a `text` bind is
 * SQLSTATE 22021, which has no row in the error table and answers 500 for input that
 * can never be accepted. `server/nul-bytes.test.ts` walks every registered route.
 * ════════════════════════════════════════════════════════════════════════════
 */
export const routes = new Hono<AppEnv>();

const auth = requireAuth();
const staff = requireAuth();

// ------------------------------------------------------------------ primitives

const INT4_MAX = 2_147_483_647;
const MAX_EPOCH_MS = 8_640_000_000_000_000;

/** Chosen once, by an owner, at a form that shows the format as a hint — so it is
 *  REFUSED rather than rewritten, the `programs/routes.ts` argument, and not
 *  uppercased the way a shopper-typed discount code is. */
const KEY = str().regex(/^[a-z0-9][a-z0-9_-]{2,31}$/, 'key');

/** `name <> '' AND name = btrim(name)` in the column; a trimmed non-empty string is
 *  exactly that set, so the CHECK cannot be reached from here. */
const NAME = str().trim().min(1).max(200);

const WHEN = z.number().int().min(0).max(MAX_EPOCH_MS).nullable().optional();

const PERCENT_BPS = z.number().int().min(1).max(10_000);
const AMOUNT_MINOR = z.number().int().min(1).max(INT4_MAX);
const CURRENCY = str().regex(/^[A-Z]{3}$/, 'iso4217');

/** `BETWEEN 1 AND 365` in the column, for both day counts: a cooldown of 400 days is
 *  a rejection wearing a different name, and the owner is better served by an explicit
 *  "final until reopened" policy than by a number nobody will remember. */
const DAYS = z.number().int().min(1).max(365);

/**
 * A saved audience, picked from a list rather than typed, so an empty input means
 * "no bucket" and not "a bucket with an empty name".
 *
 * WHY THE BLANK IS FOLDED TO NULL RATHER THAN REACHED FOR: `marketing_promotions_audience_id_ck`
 * refuses `''`, and a picker whose first option is Everyone submits `''`. Rejecting that
 * would make the default selection an error. Same shape as `blankToNull` one file over in
 * `banners/routes.ts`, and whether the bucket still EXISTS is the repo's question, not the
 * schema's — a schema has no database to ask.
 */
const AUDIENCE_ID = str()
  .trim()
  .max(64)
  .transform((value) => (value === '' ? null : value))
  .nullable()
  .optional();

const OPTIONAL_TEXT = (max: number) =>
  str()
    .trim()
    .max(max)
    .transform((value) => (value === '' ? null : value))
    .nullable()
    .optional();

/**
 * One evidence question, as the admin writes it.
 *
 * VALIDATED IN ZOD RATHER THAN IN A CHECK, because the column is JSONB on purpose
 * (D12): a new kind of proof must not cost a migration, so the only place the shape
 * can be pinned is the boundary. `key` is what the answer is stored under and is
 * therefore the one part a later edit cannot change without orphaning old answers —
 * which is why it is a slug and not the label.
 */
const EVIDENCE_FIELD = z
  .object({
    key: str().regex(/^[a-z][a-z0-9_]{1,39}$/, 'key'),
    label: str().trim().min(1).max(200),
    kind: z.enum(['text', 'textarea', 'link', 'email']),
    required: z.boolean().default(true),
  })
  .strict();

const EVIDENCE_FIELDS = z.array(EVIDENCE_FIELD).max(12).optional();

/** A customer's answers, keyed by the field's `key`. Values are strings because
 *  that is what a form produces; a number a reviewer wants to sort on belongs in a
 *  `kind: 'text'` answer, not in a second JSON type. */
const EVIDENCE_ANSWERS = z
  .record(str().min(1).max(40), str().trim().max(2000))
  .refine((value) => Object.keys(value).length <= 12, 'evidence')
  .optional();

/** An applicant's address. NOT `z.string().email()` — `ledger/repo.ts#foldEmail`
 *  gives the reason at length and the same rule applies here: the repository folds
 *  and the COLUMN (`marketing_promotion_grants_email_ck`) refuses what is left, so a
 *  shape check in zod would be a second answer to one question and would reject
 *  addresses the store already accepts. */
const EMAIL = str().trim().max(320);

const NOTE = OPTIONAL_TEXT(2000);

/** Every window/cap field an offer arm may carry, spelled once. */
const OfferWindowFields = {
  startsAt: WHEN,
  endsAt: WHEN,
  maxRedemptions: z.number().int().min(1).max(INT4_MAX).nullable().optional(),
} as const;

/** `discounts/routes.ts#SCOPE_LIST` and `marketing_discount_codes_scope_*_ck` both
 *  cap at 20. On the two money arms of CREATE only — a waiver reads no basket line,
 *  and a repriced offer's scope is already a promise on a printed flyer. */
const SCOPE_LIST = z.array(z.string().trim().min(1).max(64)).max(20).optional();

const OfferScopeFields = {
  scopeCategories: SCOPE_LIST,
  scopeTags: SCOPE_LIST,
} as const;

// ------------------------------------------------------------------ the offer

/**
 * The automatic code, created with the promotion.
 *
 * THE CODE IS UPPERCASED BEFORE IT IS VALIDATED, the `discounts/routes.ts` choice
 * inherited rather than re-litigated: a member's offer may end up printed on a
 * school newsletter, and `teach10` and `TEACH10` must be one row. A promotion's
 * automatic code is never typed by a shopper, so the normalisation is about the
 * ADMIN'S list staying free of two-entry-only-to-case duplicates.
 */
const OFFER_CODE = str().trim().toUpperCase().regex(/^[A-Z0-9][A-Z0-9_-]{2,31}$/, 'code');

const OfferBody = z
  .discriminatedUnion('kind', [
    z
      .object({
        code: OFFER_CODE,
        kind: z.literal('percent'),
        percentBps: PERCENT_BPS,
        ...OfferWindowFields,
        ...OfferScopeFields,
      })
      .strict(),
    z
      .object({
        code: OFFER_CODE,
        kind: z.literal('fixed_amount'),
        amountMinor: AMOUNT_MINOR,
        currency: CURRENCY,
        ...OfferWindowFields,
        ...OfferScopeFields,
      })
      .strict(),
    z
      .object({
        code: OFFER_CODE,
        kind: z.literal('free_shipping'),
        shippingCapMinor: z.number().int().min(1).max(INT4_MAX).optional(),
        currency: CURRENCY.optional(),
        ...OfferWindowFields,
      })
      .strict(),
  ])
  .refine(
    (offer) =>
      offer.kind !== 'free_shipping' ||
      offer.shippingCapMinor === undefined ||
      offer.currency !== undefined,
    { message: 'currency', path: ['currency'] },
  );

/** The same three arms on the PATCH, where the literal has already been promised
 *  to whoever saw it and so cannot move: `repo.ts#repriceOffer` writes value columns
 *  only, and `.strict()` on each arm means a `code` here is a 400 rather than a
 *  silently ignored field. Discriminated for the same reason as `OfferBody` — a flat
 *  optional bag hands `repo.ts` a `kind` it cannot narrow against the CHECKs. */
const OfferPatch = z
  .discriminatedUnion('kind', [
    z
      .object({
        kind: z.literal('percent'),
        percentBps: PERCENT_BPS,
        ...OfferWindowFields,
      })
      .strict(),
    z
      .object({
        kind: z.literal('fixed_amount'),
        amountMinor: AMOUNT_MINOR,
        currency: CURRENCY,
        ...OfferWindowFields,
      })
      .strict(),
    z
      .object({
        kind: z.literal('free_shipping'),
        shippingCapMinor: z.number().int().min(1).max(INT4_MAX).optional(),
        currency: CURRENCY.optional(),
        ...OfferWindowFields,
      })
      .strict(),
  ])
  .refine(
    (offer) =>
      offer.kind !== 'free_shipping' ||
      offer.shippingCapMinor === undefined ||
      offer.currency !== undefined,
    { message: 'currency', path: ['currency'] },
  )
  .nullable();

// -------------------------------------------------------------------- the body

const RewardFields = {
  rewardType: z.enum(['none', 'points', 'cash']),
  rewardMode: z.enum(['percent_of_base', 'fixed_per_order']).optional(),
  rewardBps: PERCENT_BPS.optional(),
  rewardPoints: z.number().int().min(1).max(INT4_MAX).optional(),
  rewardMinor: AMOUNT_MINOR.optional(),
  rewardCurrency: CURRENCY.optional(),
  rewardTrigger: z.enum(['at_capture', 'at_fulfillment', 'at_fulfillment_plus_days']).optional(),
  rewardDelayDays: DAYS.optional(),
} as const;

const WindowFields = {
  startsAt: WHEN,
  endsAt: WHEN,
} as const;

const PolicyFields = {
  joinMode: z.enum(['auto', 'apply', 'staff']),
  reapplyPolicy: z.enum(['free', 'cooldown_days', 'final_until_reopened']),
  reapplyCooldownDays: DAYS.nullable().optional(),
  evidenceFields: EVIDENCE_FIELDS,
  discountCodeId: str().max(64).nullable().optional(),
  memberCodeTemplateId: str().max(64).nullable().optional(),
  audienceId: AUDIENCE_ID,
  /* Migration 1520, on CREATE and PATCH together — the same reason the aim is on both:
   *  whether to write to the people this programme reaches is a decision about the
   *  campaign, not a term anybody was promised. `500` is
   *  `marketing_promotions_letter_note_ck`'s own ceiling, so the CHECK is unreachable
   *  from here rather than a 500 for a sentence the form accepted. */
  notifyEmail: z.boolean().optional(),
  letterNote: OPTIONAL_TEXT(500),
} as const;

/** CREATE ONLY, and its absence from `PolicyFields` is the point: `.strict()` then
 *  answers 400 on a PATCH that carries it, which is how "attribution is a promise made
 *  to the people who joined" is enforced without a list of protected fields. */
const AttributionField = {
  attributionMode: z.enum(['code', 'binding', 'both']).optional(),
} as const;

/**
 * The reward pairing, as a SHAPE and then as one refinement.
 *
 * The shape makes each arm's own required field impossible to forget; only the
 * `rewardType ↔ rewardMode` tie is cross-arm, and `.strict()` cannot express it, so
 * it is a `refine` — which is the arrangement `discounts/routes.ts` reached for the
 * free-shipping cap and for the same reason. Left to the database the whole set is
 * SQLSTATE 23514, a 500 for a body that can never be accepted.
 *
 * FLAT RATHER THAN A DISCRIMINATED UNION, because eight sibling columns cannot be
 * arms of one discriminant without duplicating the other five in every arm. The
 * union is rebuilt in TypeScript by `rewardFields` below, which is where the CHECKs
 * stop being a database concern and become a type.
 */
type RewardBody = {
  rewardType: PromotionRewardType;
  rewardMode?: PromotionRewardMode;
  rewardBps?: number;
  rewardPoints?: number;
  rewardMinor?: number;
  rewardCurrency?: string;
  rewardTrigger?: PromotionRewardTrigger;
  rewardDelayDays?: number | null;
};

const RewardCoupling = (body: RewardBody) => {
  if (body.rewardType === 'none') {
    return (
      body.rewardMode === undefined &&
      body.rewardBps === undefined &&
      body.rewardPoints === undefined &&
      body.rewardMinor === undefined &&
      body.rewardCurrency === undefined &&
      body.rewardDelayDays === undefined
    );
  }
  if (body.rewardMode === undefined) return false;
  if (body.rewardMode === 'percent_of_base') {
    return body.rewardBps !== undefined && body.rewardPoints === undefined && body.rewardMinor === undefined;
  }
  if (body.rewardType === 'points') {
    return body.rewardPoints !== undefined && body.rewardMinor === undefined && body.rewardBps === undefined;
  }
  return body.rewardMinor !== undefined && body.rewardCurrency !== undefined && body.rewardBps === undefined;
};

/** `at_fulfillment_plus_days` and the number of days are one fact in two columns, so
 *  a patch that changes one must change the other — mirrored here as a refusal rather
 *  than as a surprise 500 from `marketing_promotions_reward_delay_ck`. */
const DelayCoupling = (body: {
  rewardType: PromotionRewardType;
  rewardTrigger?: PromotionRewardTrigger;
  rewardDelayDays?: number | null;
}) => {
  if (body.rewardType === 'none') return body.rewardDelayDays === undefined;
  const wantsDelay = body.rewardTrigger === 'at_fulfillment_plus_days';
  const hasDelay = body.rewardDelayDays !== undefined && body.rewardDelayDays !== null;
  return !wantsDelay || hasDelay;
};

/**
 * The flat reward body, narrowed to the arm `repo.ts` accepts.
 *
 * `RewardCoupling` has already refused every other combination, so each test below is
 * TYPE narrowing rather than a second rule. The branches that cannot be reached answer
 * 400 naming the field instead of handing a half-filled arm to
 * `marketing_promotions_fixed_fields_ck` and getting SQLSTATE 23514.
 */
function rewardFields(body: RewardBody): PromotionRewardFields {
  if (body.rewardType === 'none') return { rewardType: 'none' };
  const { rewardTrigger, rewardDelayDays } = body;
  if (body.rewardMode === 'percent_of_base') {
    if (body.rewardBps === undefined) throw new BadRequestError('rewardBps');
    return {
      rewardType: body.rewardType,
      rewardMode: 'percent_of_base',
      rewardBps: body.rewardBps,
      rewardTrigger,
      rewardDelayDays,
    };
  }
  if (body.rewardMode !== 'fixed_per_order') throw new BadRequestError('rewardMode');
  if (body.rewardType === 'points') {
    if (body.rewardPoints === undefined) throw new BadRequestError('rewardPoints');
    return {
      rewardType: 'points',
      rewardMode: 'fixed_per_order',
      rewardPoints: body.rewardPoints,
      rewardTrigger,
      rewardDelayDays,
    };
  }
  if (body.rewardMinor === undefined || body.rewardCurrency === undefined) {
    throw new BadRequestError('rewardMinor');
  }
  return {
    rewardType: 'cash',
    rewardMode: 'fixed_per_order',
    rewardMinor: body.rewardMinor,
    rewardCurrency: body.rewardCurrency,
    rewardTrigger,
    rewardDelayDays,
  };
};

const CreatePromotionBody = z
  .object({
    key: KEY,
    name: NAME,
    description: OPTIONAL_TEXT(2000),
    purpose: z.enum(['campaign', 'educator', 'affiliate']),
    status: z.enum(['draft', 'active', 'paused', 'archived']).optional(),
    ...WindowFields,
    ...PolicyFields,
    ...AttributionField,
    ...RewardFields,
    offer: OfferBody.nullable().optional(),
    note: NOTE,
  })
  .strict()
  .refine((body) => RewardCoupling(body), { message: 'rewardMode', path: ['rewardMode'] })
  .refine((body) => DelayCoupling(body), { message: 'rewardDelayDays', path: ['rewardDelayDays'] })
  .refine((body) => (body.joinMode === 'apply' ? true : (body.evidenceFields ?? []).length === 0), {
    message: 'evidenceFields',
    path: ['evidenceFields'],
  })
  .refine((body) => body.reapplyPolicy !== 'cooldown_days' || body.reapplyCooldownDays != null, {
    message: 'reapplyCooldownDays',
    path: ['reapplyCooldownDays'],
  })
  .refine((body) => body.reapplyPolicy === 'cooldown_days' || body.reapplyCooldownDays == null, {
    message: 'reapplyCooldownDays',
    path: ['reapplyCooldownDays'],
  });

const PatchPromotionBody = z
  .object({
    expectedRevision: z.number().int().min(1),
    name: NAME.optional(),
    description: OPTIONAL_TEXT(2000),
    status: z.enum(['draft', 'active', 'paused', 'archived']).optional(),
    ...WindowFields,
    ...PolicyFields,
    offer: OfferPatch.optional(),
    note: NOTE,
  })
  .strict();

// --------------------------------------------------------------------- routes

routes.get('/promotions', auth, async (c) => {
  return c.json({ promotions: await listPromotions(currentDb(c)) });
});

routes.get('/promotions/:id', auth, async (c) => {
  const id = pathParam(c, 'id');
  const promotion = await getPromotion(currentDb(c), id);
  if (!promotion) return c.json({ error: 'not_found', id }, 404);
  return c.json({ promotion });
});

routes.post('/promotions', staff, async (c) => {
  const body = await readJson(c, CreatePromotionBody);
  const draft: PromotionDraft = {
    ...rewardFields(body),
    key: body.key,
    name: body.name,
    description: body.description ?? null,
    purpose: body.purpose,
    status: body.status,
    startsAt: body.startsAt ?? null,
    endsAt: body.endsAt ?? null,
    joinMode: body.joinMode,
    reapplyPolicy: body.reapplyPolicy,
    reapplyCooldownDays: body.reapplyCooldownDays ?? null,
    attributionMode: body.attributionMode,
    evidenceFields: body.evidenceFields ?? [],
    discountCodeId: body.discountCodeId ?? null,
    memberCodeTemplateId: body.memberCodeTemplateId ?? null,
    audienceId: body.audienceId ?? null,
    notifyEmail: body.notifyEmail ?? false,
    letterNote: body.letterNote ?? null,
    note: body.note ?? null,
    offer: body.offer ?? undefined,
  };
  const promotion = await createPromotion(currentDb(c), draft, {
    actorId: currentUser(c).id,
    now: Date.now(),
  });
  return c.json({ promotion }, 201);
});

routes.patch('/promotions/:id', staff, async (c) => {
  const id = pathParam(c, 'id');
  const { expectedRevision, ...patch } = await readJson(c, PatchPromotionBody);
  const db = currentDb(c);
  const posts = await linkedPosts(db, id);
  if (patch.status === 'active') {
    /* Before the promotion opens, not after: until then a published post stays hidden,
       so a failed save can never leave one showing on its own. */
    for (const post of posts.filter((p) => p.status === 'draft')) {
      await publishPost(db, post.ref, currentUser(c));
    }
  }
  const promotion = await patchPromotion(db, id, patch, {
    expectedRevision,
    actorId: currentUser(c).id,
    now: Date.now(),
  });
  revalidateMarketing();
  if (posts.length > 0) revalidateBlog();
  return c.json({ promotion });
});

routes.get('/promotions/:id/launch', auth, async (c) =>
  c.json({ launch: await promotionLaunch(currentDb(c), pathParam(c, 'id')) }),
);

routes.put('/promotions/:id/posts/:ref', staff, async (c) => {
  const db = currentDb(c);
  const id = pathParam(c, 'id');
  const ref = pathParam(c, 'ref');
  const body = await readJson(
    c,
    z.object({ endsAt: z.number().int().min(0).max(8_640_000_000_000_000).nullable() }).strict(),
  );
  if (!SHOP_POSTS.some((post) => post.slug === ref)) {
    const post = await getPost(db, ref);
    if (!post) throw new BadRequestError('post');
    assertAuthorized(post, currentUser(c), 'write');
  }
  await linkPost(db, { promotionId: id, ref, endsAt: body.endsAt, actorId: currentUser(c).id, now: Date.now() });
  revalidateBlog();
  return c.json({ launch: await promotionLaunch(db, id) });
});

routes.delete('/promotions/:id/posts/:ref', staff, async (c) => {
  const db = currentDb(c);
  const id = pathParam(c, 'id');
  await unlinkPost(db, id, pathParam(c, 'ref'));
  revalidateBlog();
  return c.json({ launch: await promotionLaunch(db, id) });
});

/**
 * Queue this programme's letters, now.
 *
 * `staff` RATHER THAN A STRICTER GATE, on purpose: whoever may set `notifyEmail` and
 * move the audience already decided that a campaign letter is happening, and gating the
 * send more tightly than the setting would be theatre — the same person holds both
 * buttons. What IS gated is the act itself: nothing goes out on a save, and a status
 * flip does not mail anybody either.
 *
 * NO AUTOMATIC SEND ON GO-LIVE, and that is a decision rather than an omission. An
 * aimed bucket is re-evaluated live, so between saving `live` and the programme starting
 * the membership can have doubled — and a bulk mail the operator never pressed is the
 * kind of thing that costs a domain its reputation. The row records the intent
 * (`notify_email`); this route carries it out.
 *
 * IDEMPOTENT BY `dedupe_key`, so a second press queues the people who arrived since the
 * first and nothing else. The report is the whole truth of the call — `queued`, the
 * already-covered remainder, how the list split between grants and the aim, and how much
 * the cap refused — because a bare 200 would tell an operator that mail happened without
 * telling them whose.
 */
routes.post('/promotions/:id/letters', staff, async (c) => {
  const id = pathParam(c, 'id');
  const letters = await queuePromotionLetters(currentDb(c), id, {
    now: Date.now(),
    shopUrl: `${storefrontOrigin()}/store`,
  });
  return c.json({ letters });
});

// ------------------------------------------------------------------- applications

routes.get('/promotions/:id/grants', auth, async (c) => {
  const id = pathParam(c, 'id');
  /* A QUERY PARAM, NOT A PATH ONE, and validated rather than cast: `status` is the
     queue's tab, and an unrecognised value would otherwise reach a bound parameter
     and answer an empty list for a typo. */
  const parsed = z
    .object({ status: z.enum(['pending', 'approved', 'rejected', 'suspended']).optional() })
    .strict()
    .safeParse({ status: c.req.query('status') ?? undefined });
  if (!parsed.success) throw new BadRequestError('status');
  const grants = await listGrants(currentDb(c), id, parsed.data.status);
  return c.json({ grants });
});

/**
 * The owner adds somebody directly.
 *
 * SOURCE `admin` AND STATUS `approved`, unconditionally: staff-added membership is
 * the point — there is no application to approve, and inventing a `pending` row just
 * to click "approve" on it would put a fake applicant in the queue and a misleading
 * `source = 'customer'` in the audit trail. `applyForGrant` still routes it through
 * the same statement, so the promotion's own gate (active, in window) is enforced
 * identically for a hand-added member.
 */
routes.post('/promotions/:id/grants', staff, async (c) => {
  const id = pathParam(c, 'id');
  const body = await readJson(
    c,
    z
      .object({
        email: EMAIL,
        evidence: EVIDENCE_ANSWERS,
        /** A staff note on why this person was added, recorded as the event's note. */
        note: OPTIONAL_TEXT(2000),
      })
      .strict(),
  );
  const promotion = await getPromotion(currentDb(c), id);
  if (!promotion) return c.json({ error: 'not_found', id }, 404);
  const grant = await applyForGrant(
    currentDb(c),
    {
      promotionKey: promotion.key,
      email: foldEmail(body.email),
      evidence: body.evidence ?? {},
      source: 'admin',
      actorType: 'admin',
      actorId: currentUser(c).id,
      status: 'approved',
    },
    { actorId: currentUser(c).id, now: Date.now() },
  );
  if (body.note) {
    await noteGrant(
      currentDb(c),
      { promotionId: grant.promotionId, email: grant.customerEmail, note: body.note },
      { actorId: currentUser(c).id, now: Date.now() },
    );
  }
  execCtx(c)?.waitUntil(mailApplicant(currentDb(c), grant));
  return c.json({ grant }, 201);
});

routes.post('/promotions/:id/grants/:email/decision', staff, async (c) => {
  const id = pathParam(c, 'id');
  const email = foldEmail(pathParam(c, 'email'));
  const body = await readJson(
    c,
    z
      .object({
        decision: z.enum(['approve', 'reject', 'revoke', 'reinstate']),
        note: OPTIONAL_TEXT(2000),
        expectedRevision: z.number().int().min(1),
      })
      .strict(),
  );
  const grant = await decideGrant(
    currentDb(c),
    {
      promotionId: id,
      email,
      decision: body.decision,
      note: body.note ?? null,
      expectedRevision: body.expectedRevision,
    },
    { actorId: currentUser(c).id, now: Date.now() },
  );
  execCtx(c)?.waitUntil(mailApplicant(currentDb(c), grant));
  return c.json({ grant });
});

routes.post('/promotions/:id/grants/:email/note', staff, async (c) => {
  const id = pathParam(c, 'id');
  const email = foldEmail(pathParam(c, 'email'));
  const body = await readJson(c, z.object({ note: str().trim().min(1).max(2000) }).strict());
  const grant = await noteGrant(
    currentDb(c),
    { promotionId: id, email, note: body.note },
    { actorId: currentUser(c).id, now: Date.now() },
  );
  return c.json({ grant });
});

routes.get('/promotions/:id/events', auth, async (c) => {
  const id = pathParam(c, 'id');
  const raw = c.req.query('email');
  const events = await listPromotionEvents(currentDb(c), id, raw ? foldEmail(raw) : undefined);
  return c.json({ events });
});

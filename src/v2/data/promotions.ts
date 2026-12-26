import { apiFetch } from '../../data/api';
import type { Discount } from '../../data/api-marketing';
import { CODE_PATTERN, normaliseCode, parseWhen, randomCode } from './discounts';

/**
 * The promotions client — an OFFER plus a MEMBERSHIP LIST.
 *
 * `src/v2/data/discounts.ts` is the model this copies, including the reason it is a
 * separate file rather than an appendix to `src/data/api-marketing.ts`: reverting to
 * v1 stays a one-line change to `index.html`.
 *
 * ── WHAT THE SERVER WILL AND WILL NOT ACCEPT ───────────────────────────────
 *
 * THE REWARD IS FLAT ON THE WIRE and coupled in the route: `rewardType: 'none'`
 * must arrive with no other reward key, `percent_of_base` with `rewardBps` only,
 * `fixed_per_order` with `rewardPoints` (points) or `rewardMinor` + `rewardCurrency`
 * (cash). `routes.ts#RewardCoupling` refuses every other combination with a 400
 * naming `rewardMode`, and `.strict()` means a stray sibling is a refusal rather than
 * a field quietly ignored — so `buildCreateBody` below assembles one arm and nothing
 * else, and the wizard cannot produce an illegal pair.
 *
 * `attributionMode` IS CREATE-ONLY. Its absence from the patch schema is what makes
 * "attribution is a promise made to the people who joined" true without a list of
 * protected fields, so the PATCH type below has no such key and no screen offers one.
 *
 * NEITHER `key` NOR `purpose` NOR ANY `reward*` IS PATCHABLE, and the wall is an
 * absence again: `.strict()` answers 400 naming whatever arrived. To change what a
 * member is owed, archive this programme and create the next one — which is why the
 * detail screen edits words, windows and membership rules, and never money promised.
 *
 * `offer` is the promotion's OWN automatic code. `apply_mode = 'auto'` means no
 * shopper can ever type it, so the literal is never shown as something to enter and
 * the Discounts screen stays a list of typable things.
 */

const BASE = '/marketing';

export type PromotionPurpose = 'campaign' | 'educator' | 'affiliate';
export type PromotionStatus = 'draft' | 'active' | 'paused' | 'archived';
export type PromotionJoinMode = 'auto' | 'apply' | 'staff';
export type PromotionReapplyPolicy = 'free' | 'cooldown_days' | 'final_until_reopened';
export type PromotionAttributionMode = 'code' | 'binding' | 'both';
export type PromotionRewardType = 'none' | 'points' | 'cash';
export type PromotionRewardMode = 'percent_of_base' | 'fixed_per_order';
export type PromotionRewardTrigger = 'at_capture' | 'at_fulfillment' | 'at_fulfillment_plus_days';
export type PromotionGrantStatus = 'pending' | 'approved' | 'rejected' | 'suspended';
export type PromotionGrantSource = 'customer' | 'admin';
export type GrantDecision = 'approve' | 'reject' | 'revoke' | 'reinstate';

export interface EvidenceField {
  key: string;
  label: string;
  kind: 'text' | 'textarea' | 'link' | 'email';
  required: boolean;
}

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
  /** The saved audience this programme is aimed at (migration 1500), or null for
   *  "only the people on the member list". An ADDITION to the member list, never a
   *  replacement of it. */
  audienceId: string | null;
  /** Migration 1520. Whether this programme has a campaign letter at all, and the extra
   *  sentence it carries. `notifiedAt` is written only by the send, never by a form — it
   *  is evidence that a letter went out, which is a different kind of fact from the
   *  settings that decide one. */
  notifyEmail: boolean;
  letterNote: string | null;
  notifiedAt: number | null;
  evidenceFields: EvidenceField[];
  seeded: boolean;
  note: string | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
  /** The literal a member gets applied automatically; null when the programme
   *  credits without discounting. */
  offerCode: string | null;
  memberCount: number;
  /** The queue's badge. */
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

export interface PromotionEvent {
  id: string;
  type: string;
  actorType: string;
  actorId: string | null;
  note: string | null;
  customerEmail: string | null;
  data: Record<string, unknown>;
  occurredAt: number;
}

/** The three arms of what a member gets off an order, as the wizard holds them.
 *  `scopeCategories` / `scopeTags` are CREATE-only, like the discount's own rule. */
export type OfferDraft =
  | { kind: 'percent'; code: string; percentBps: number; scopeCategories?: string[]; scopeTags?: string[]; startsAt?: number | null; endsAt?: number | null; maxRedemptions?: number | null }
  | { kind: 'fixed_amount'; code: string; amountMinor: number; currency: string; scopeCategories?: string[]; scopeTags?: string[]; startsAt?: number | null; endsAt?: number | null; maxRedemptions?: number | null }
  | { kind: 'free_shipping'; code: string; shippingCapMinor?: number; currency?: string; startsAt?: number | null; endsAt?: number | null; maxRedemptions?: number | null };

/** Same arms, minus the literal, for a programme whose offer is being repriced. */
export type OfferPatch =
  | { kind: 'percent'; percentBps: number; startsAt?: number | null; endsAt?: number | null; maxRedemptions?: number | null }
  | { kind: 'fixed_amount'; amountMinor: number; currency: string; startsAt?: number | null; endsAt?: number | null; maxRedemptions?: number | null }
  | { kind: 'free_shipping'; shippingCapMinor?: number; currency?: string; startsAt?: number | null; endsAt?: number | null; maxRedemptions?: number | null };

export interface PromotionCreateBody {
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
  offer?: OfferDraft | null;
  rewardType: PromotionRewardType;
  rewardMode?: PromotionRewardMode;
  rewardBps?: number;
  rewardPoints?: number;
  rewardMinor?: number;
  rewardCurrency?: string;
  rewardTrigger?: PromotionRewardTrigger;
  rewardDelayDays?: number | null;
}

/** Exactly the keys `routes.ts#PatchPromotionBody` lists, and no others.
 *
 *  `joinMode` and `reapplyPolicy` are NOT optional here, which looks odd for a PATCH and
 *  is exactly what the route says: both come from `PolicyFields`, where neither carries
 *  `.optional()`. A status-only request is therefore a 400 naming `joinMode`, so every
 *  screen sends the row's current policy alongside whatever it actually changes — and the
 *  type makes that impossible to forget rather than a rule written in a comment. */
export interface PromotionPatchBody {
  expectedRevision: number;
  joinMode: PromotionJoinMode;
  reapplyPolicy: PromotionReapplyPolicy;
  name?: string;
  description?: string | null;
  status?: PromotionStatus;
  startsAt?: number | null;
  endsAt?: number | null;
  reapplyCooldownDays?: number | null;
  evidenceFields?: EvidenceField[];
  discountCodeId?: string | null;
  memberCodeTemplateId?: string | null;
  /** Send it EXPLICITLY, including `null`. An omitted `audienceId` means "leave the aim
   *  where it is", so a form that reads Everyone would never be able to clear a bucket —
   *  the same trap `Banners.tsx` documents for its own picker. */
  audienceId?: string | null;
  /** Both letter fields are optional on the wire, unlike `audienceId`: an omitted one
   *  means "leave it", and a form that wants to CLEAR a note says so with `null`. */
  notifyEmail?: boolean;
  letterNote?: string | null;
  note?: string | null;
  offer?: OfferPatch | null;
}

/** `notify/letters.ts#LetterReport`, the whole truth of one send. */
export type LetterRefusal =
  | 'no_promotion'
  | 'letters_off'
  | 'no_code'
  | 'archived'
  | 'nobody';

export interface LetterReport {
  queued: number;
  repeated: number;
  members: number;
  aimed: number;
  over: number;
  refused: LetterRefusal | null;
}

/** `notify/letters.ts#PROMOTION_LETTER_LIMIT`. A mirror rather than an import — the
 *  client cannot reach a server module, and the screen needs the number as COPY
 *  ("500 at a time, the rest waits") instead of as a rule the form enforces. */
export const LETTER_CAP = 500;

/** The two policy columns every patch has to repeat, read straight off a loaded row. */
export function patchPolicy(row: Promotion): Pick<PromotionPatchBody, 'joinMode' | 'reapplyPolicy'> {
  return { joinMode: row.joinMode, reapplyPolicy: row.reapplyPolicy };
}

export const promotionsApi = {
  list: (signal?: AbortSignal) =>
    apiFetch<{ promotions: Promotion[] }>(`${BASE}/promotions`, { signal }).then((r) => r.promotions ?? []),

  get: (id: string, signal?: AbortSignal) =>
    apiFetch<{ promotion: Promotion }>(`${BASE}/promotions/${encodeURIComponent(id)}`, {
      id,
      subject: 'Promotion',
      signal,
    }).then((r) => r.promotion),

  create: (body: PromotionCreateBody) =>
    apiFetch<{ promotion: Promotion }>(`${BASE}/promotions`, {
      method: 'POST',
      body,
      subject: 'Promotion',
    }).then((r) => r.promotion),

  patch: (id: string, patch: PromotionPatchBody) =>
    apiFetch<{ promotion: Promotion }>(`${BASE}/promotions/${encodeURIComponent(id)}`, {
      method: 'PATCH',
      body: patch,
      id,
      subject: 'Promotion',
    }).then((r) => r.promotion),

  /** `status` is the queue's tab; an unrecognised value is a 400 rather than an
   *  empty list, so only a real one is ever sent. */
  grants: (id: string, status?: PromotionGrantStatus, signal?: AbortSignal) =>
    apiFetch<{ grants: PromotionGrant[] }>(
      `${BASE}/promotions/${encodeURIComponent(id)}/grants`,
      { query: { status }, id, subject: 'Promotion', signal },
    ).then((r) => r.grants ?? []),

  /** Adds a member directly — `source: 'admin'`, `status: 'approved'`, so they never
   *  appear in the pending queue they were not part of. */
  addMember: (id: string, body: { email: string; evidence?: Record<string, string>; note?: string }) =>
    apiFetch<{ grant: PromotionGrant }>(`${BASE}/promotions/${encodeURIComponent(id)}/grants`, {
      method: 'POST',
      body,
      id,
      subject: 'Promotion',
    }).then((r) => r.grant),

  decide: (
    id: string,
    email: string,
    body: { decision: GrantDecision; note?: string; expectedRevision: number },
  ) =>
    apiFetch<{ grant: PromotionGrant }>(
      `${BASE}/promotions/${encodeURIComponent(id)}/grants/${encodeURIComponent(email)}/decision`,
      { method: 'POST', body, id: email, subject: 'Application' },
    ).then((r) => r.grant),

  note: (id: string, email: string, note: string) =>
    apiFetch<{ grant: PromotionGrant }>(
      `${BASE}/promotions/${encodeURIComponent(id)}/grants/${encodeURIComponent(email)}/note`,
      { method: 'POST', body: { note }, id: email, subject: 'Application' },
    ).then((r) => r.grant),

  events: (id: string, email?: string, signal?: AbortSignal) =>
    apiFetch<{ events: PromotionEvent[] }>(
      `${BASE}/promotions/${encodeURIComponent(id)}/events`,
      { query: { email }, id, subject: 'Promotion', signal },
    ).then((r) => r.events ?? []),

  /** Queues the campaign letters and returns the counts. NOTHING IS SENT HERE — the
   *  rows land in the marketing outbox and the sweeper drains them, so a provider being
   *  down cannot fail this call, and the numbers describe a queue rather than an inbox. */
  sendLetters: (id: string) =>
    apiFetch<{ letters: LetterReport }>(
      `${BASE}/promotions/${encodeURIComponent(id)}/letters`,
      { method: 'POST', id, subject: 'Promotion' },
    ).then((r) => r.letters),
};

/* ─────────────────────────────────────────────────────────── form helpers ── */

/** Mirrors `routes.ts#KEY`: 3–32 chars, lowercase, and stable forever — a report
 *  and every grant's audit trail name the programme by it. */
export const KEY_PATTERN = /^[a-z0-9][a-z0-9_-]{2,31}$/;

/** Mirrors `routes.ts#EVIDENCE_FIELD`'s key: a slug, because it is what an old
 *  application's answer is stored under and a rename would orphan it. */
export const EVIDENCE_KEY_PATTERN = /^[a-z][a-z0-9_]{1,39}$/;

export const PERCENT_BPS_MAX = 10_000;
export const COOLDOWN_DAYS_MAX = 365;

export function normaliseKey(input: string): string {
  return input.trim().toLowerCase().replace(/\s+/g, '-');
}

/** A readable automatic literal: `EDUCATOR-15`, `PARTNER-10`. Never typed by a
 *  shopper, but it is printed on a grant email and read back by support. */
export function suggestOfferCode(key: string, bps: number | null): string {
  const stem = normaliseKey(key || 'promo').replace(/[^a-z0-9]+/g, '-').toUpperCase().slice(0, 22);
  const tail = bps && bps % 100 === 0 ? `-${bps / 100}` : `-${randomCode(4)}`;
  const code = `${stem || 'PROMO'}${tail}`;
  return CODE_PATTERN.test(code) ? code : `${stem || 'PROMO'}-${randomCode(6)}`.slice(0, 32);
}

/** `"20"` → 2000 bps, or null. Same rule `discounts.ts` states: the caller must
 *  never wonder whether NaN reached the wire. */
export function parsePercentToBps(input: string): number | null {
  const n = Number(input.trim());
  if (!Number.isFinite(n)) return null;
  const bps = Math.round(n * 100);
  if (bps < 1 || bps > PERCENT_BPS_MAX) return null;
  return bps;
}

export { CODE_PATTERN, normaliseCode, parseWhen, randomCode };

/* ═══════════════════════════════════════════════════════════════ TEMPLATES ══ */

/**
 * What "New promotion" opens with.
 *
 * A TEMPLATE IS A PREFILL, NOT A TYPE. Every field it sets stays adjustable in the
 * wizard — including the ones a template leaves at the server's default — so the
 * choice is never a narrowing of what the model can express. Each one states the
 * recommended shape rather than the maximum: the advanced sections behind it hold the
 * alternatives, and all of them reach the same routes.
 *
 * `Educator` and `Affiliate` mirror the two rows migration 1420 seeds, so a school
 * with its own scheme or a second partner cohort starts from the same numbers instead
 * of re-deriving them from a screenshot.
 */
export interface PromotionTemplate {
  id: string;
  title: string;
  body: string;
  icon: 'graduation' | 'megaphone' | 'ticket' | 'sparkles';
  purpose: PromotionPurpose;
  /** The wizard's starting answers. Absent means "ask on the step that owns it". */
  prefill: {
    key?: string;
    name?: string;
    description?: string | null;
    joinMode?: PromotionJoinMode;
    reapplyPolicy?: PromotionReapplyPolicy;
    reapplyCooldownDays?: number | null;
    attributionMode?: PromotionAttributionMode;
    evidenceFields?: EvidenceField[];
    offerKind?: 'percent' | 'fixed_amount' | 'free_shipping' | 'none';
    offerPercent?: string;
    rewardType?: PromotionRewardType;
    rewardMode?: PromotionRewardMode;
    rewardPercent?: string;
    rewardPoints?: string;
    rewardTrigger?: PromotionRewardTrigger;
    status?: PromotionStatus;
  };
}

export const PROMOTION_TEMPLATES: PromotionTemplate[] = [
  {
    id: 'educator',
    title: 'Educator discount',
    body: 'Someone who teaches takes 15% off their own orders. They apply, you approve.',
    icon: 'graduation',
    purpose: 'educator',
    prefill: {
      key: 'educator',
      name: 'Educator discount',
      description: '15% off every order for someone who teaches. A goodwill programme: no commission, no expiry.',
      joinMode: 'apply',
      reapplyPolicy: 'cooldown_days',
      reapplyCooldownDays: 30,
      attributionMode: 'code',
      offerKind: 'percent',
      offerPercent: '15',
      rewardType: 'none',
      rewardTrigger: 'at_fulfillment',
      status: 'active',
      evidenceFields: [
        { key: 'school', label: 'School, club or class name', kind: 'text', required: true },
        { key: 'detail_url', label: 'A page, post or video about your classes', kind: 'link', required: false },
      ],
    },
  },
  {
    id: 'affiliate',
    title: 'Affiliate partners',
    body: 'Join instantly, share a code. Shoppers take 5% off and the partner earns 10% in SpoolPoints.',
    icon: 'megaphone',
    purpose: 'affiliate',
    prefill: {
      key: 'affiliate',
      name: 'Affiliate programme',
      description: 'Join instantly, share your code. Shoppers who buy with it take 5% off and you earn 10% of the goods total in SpoolPoints.',
      joinMode: 'auto',
      reapplyPolicy: 'free',
      attributionMode: 'code',
      offerKind: 'percent',
      offerPercent: '5',
      rewardType: 'points',
      rewardMode: 'percent_of_base',
      rewardPercent: '10',
      rewardTrigger: 'at_fulfillment',
      status: 'active',
      evidenceFields: [],
    },
  },
  {
    id: 'campaign',
    title: 'Seasonal campaign',
    body: 'A limited window with a usage cap — a sale, a launch, a fair. Discount only, no reward.',
    icon: 'ticket',
    purpose: 'campaign',
    prefill: {
      key: '',
      name: '',
      description: '',
      joinMode: 'staff',
      reapplyPolicy: 'final_until_reopened',
      attributionMode: 'code',
      offerKind: 'percent',
      offerPercent: '10',
      rewardType: 'none',
      status: 'draft',
      evidenceFields: [],
    },
  },
  {
    id: 'wholesale',
    title: 'Cash-back partner',
    body: 'A referrer earns money per delivered order instead of points. Nothing off for the buyer.',
    icon: 'sparkles',
    purpose: 'affiliate',
    prefill: {
      key: '',
      name: '',
      description: '',
      joinMode: 'apply',
      reapplyPolicy: 'free',
      attributionMode: 'code',
      offerKind: 'none',
      rewardType: 'cash',
      rewardMode: 'percent_of_base',
      rewardPercent: '10',
      rewardTrigger: 'at_fulfillment',
      status: 'draft',
      evidenceFields: [],
    },
  },
];

/** The wizard's empty starting point — the same shape a template prefills, so the
 *  two paths cannot diverge into two different state shapes. */
export function blankDraft(): PromotionTemplate['prefill'] {
  return {
    key: '',
    name: '',
    description: '',
    joinMode: 'apply',
    reapplyPolicy: 'free',
    reapplyCooldownDays: null,
    attributionMode: 'code',
    offerKind: 'percent',
    offerPercent: '10',
    rewardType: 'none',
    rewardTrigger: 'at_fulfillment',
    status: 'draft',
    evidenceFields: [],
  };
}

/** The discount code a promotion prices, for the detail screen to name it. Reuses
 *  `marketingApi.listDiscounts` rather than a second endpoint. */
export type { Discount };

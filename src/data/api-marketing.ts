/**
 * The marketing section's half of the wire: rewards programs, the returns
 * pipeline, the points ledger, banners, discount codes.
 *
 * A SEPARATE MODULE RATHER THAN A BLOCK IN `api.ts`, for the reason
 * `api-email.ts` and `api-categories.ts` both give at the top of their own
 * files: `api.ts` is appended to by several writers at once, and a file several
 * writers append to is a file that loses a block. Not a second convention —
 * `apiFetch` below is `api.ts`'s own request function, so `credentials:
 * 'include'`, the error envelope and the §8 status table are the shared ones.
 *
 * THE TYPES BELOW ARE THE FROZEN CONTRACT (spec §Frozen API contract, 2026-08-13).
 * The backend and this screen layer are built simultaneously by two streams that
 * never read each other's code; this file is the only thing they agree on, so a
 * change here is a change to somebody else's half. Amend the spec first.
 *
 * NO CUSTOMER-FACING NOUN IS WRITTEN DOWN HERE. The program's name, its points
 * word, its unit word — each travels on the API response that needs it, because
 * a rewards program that can be renamed is a program whose words cannot live in
 * the client. The seeded preset's wording is data in migration 0011 and nowhere
 * else, and the section's hardcoded-noun grep test (plan B9, the one guard file
 * under `src/routes/`) reads THIS FILE BY NAME looking for that preset's noun.
 * Which is why the noun appears nowhere above — not in a string, not in a
 * comment, and not in the guard's own filename quoted back at it. The grep
 * reads source text and cannot exempt prose that is about the grep.
 */
import type { ComboRule } from '../../shared/commerce/combo';
import type { PopupSettings } from '../../shared/marketing/popups';
import { apiFetch, type Page } from './api';
import {
  awardSentence,
  awardedSubject,
  fmtPoints,
  fmtUnits,
  type ProgramLabels,
} from '../../shared/marketing/copy';
import {
  deriveBannerStatus,
  type BannerPromotion,
  type BannerSchedule,
  type DerivedBannerStatus,
} from '../../shared/marketing/banners';

/*
 * Re-exported rather than redeclared: the server renders the same sentences into
 * the same mail, and `shared/` is where a rule both sides obey has to live. A
 * screen imports everything it needs from this one module.
 */
export {
  awardSentence,
  awardedSubject,
  deriveBannerStatus,
  fmtPoints,
  fmtUnits,
  type BannerSchedule,
  type DerivedBannerStatus,
  type ProgramLabels,
};

/** Path params are user data — an email is a path segment on three routes. */
const seg = (value: string): string => encodeURIComponent(value);

// ------------------------------------------------------------------ programs

export interface Program {
  id: string;
  /**
   * The immutable machine handle. Never in a PATCH body — the update schema is
   * `.strict()` and structurally omits this field, which is what makes renaming
   * safe: the words change, the identity does not.
   */
  key: string;
  kind: 'unit_return' | 'adhoc';
  name: string;
  pointsLabelSingular: string;
  pointsLabelPlural: string;
  /** Null for `adhoc` programs — nothing is being counted. */
  unitLabelSingular: string | null;
  unitLabelPlural: string | null;
  minUnitsPerReturn: number | null;
  pointsPerUnit: number | null;
  /**
   * WHAT ONE ACCEPTED UNIT COSTS US, in minor units (0920) — the reward half
   * of the cost-per-unit figure the returns analytics screen prints.
   *
   * DELIBERATELY NOT DERIVED FROM `pointsPerUnit`. What a point is worth is a
   * redemption rate that ships as a placeholder at zero, so costing the
   * programme through it would print ₦0 everywhere until somebody set it. NULL
   * here means nobody has said, and the screen reports that as missing rather
   * than as a confident zero.
   */
  unitCostMinor: number | null;
  /** What buying one NEW costs, minor units — the benchmark the saving is
   *  measured against. Live rather than snapshotted: it is a comparison
   *  against today's market, and the screen's sentence says so. */
  unitMarketCostMinor: number | null;
  status: 'active' | 'paused';
  /** Reserved extension point. Pinned to `{}` in v1 by the server's zod. */
  conditions: Record<string, never>;
  /**
   * True only for rows migration 0011 seeded. The "Seeded preset" chip reads
   * THIS — never a match against the preset's `key`, which the grep guard
   * forbids naming and which would be wrong the moment a second preset ships.
   */
  seeded: boolean;
  awardedTotal: number;
  openReturns: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface ProgramDraft {
  key: string;
  kind: 'unit_return' | 'adhoc';
  name: string;
  pointsLabelSingular: string;
  pointsLabelPlural: string;
  unitLabelSingular?: string;
  unitLabelPlural?: string;
  minUnitsPerReturn?: number;
  pointsPerUnit?: number;
  /** Optional: a programme is complete without a money rate — it just cannot
   *  be costed until one is set, and the analytics screen says so. */
  unitCostMinor?: number;
  unitMarketCostMinor?: number;
}

/** Note the absent `key`/`kind`: sending either is a 400, by design. */
export interface ProgramPatch {
  expectedRevision: number;
  name?: string;
  pointsLabelSingular?: string;
  pointsLabelPlural?: string;
  unitLabelSingular?: string;
  unitLabelPlural?: string;
  minUnitsPerReturn?: number;
  pointsPerUnit?: number;
  /** OWNER-ONLY, like every other field here: changing what a return is worth
   *  is the thing the role matrix reserves. `null` clears the rate back to
   *  "we have not decided", which is not the same as zero. */
  unitCostMinor?: number | null;
  unitMarketCostMinor?: number | null;
  status?: 'active' | 'paused';
}

/** The labels a screen formats with, lifted off whichever payload carried them. */
export function labelsOf(p: {
  name: string;
  pointsLabelSingular: string;
  pointsLabelPlural: string;
  unitLabelSingular: string | null;
  unitLabelPlural: string | null;
}): ProgramLabels {
  return {
    name: p.name,
    points: { one: p.pointsLabelSingular, other: p.pointsLabelPlural },
    unit:
      p.unitLabelSingular && p.unitLabelPlural
        ? { one: p.unitLabelSingular, other: p.unitLabelPlural }
        : null,
  };
}

// ------------------------------------------------------------------- returns

export type ReturnStatus =
  | 'requested'
  | 'scheduled'
  | 'collected'
  | 'received'
  | 'awarded'
  | 'rejected'
  | 'cancelled';

export type ReturnAction =
  | 'schedule'
  | 'collect'
  | 'receive'
  | 'inspect'
  | 'reject'
  | 'cancel'
  | 'note';

/** The label bundle every returns payload embeds, so no screen guesses words. */
export interface EmbeddedProgram {
  id: string;
  name: string;
  pointsLabelSingular: string;
  pointsLabelPlural: string;
  unitLabelSingular: string | null;
  unitLabelPlural: string | null;
}

/**
 * A place a van goes — contract #6.1.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * THE MODEL IS NATIONAL AND ONLY THE DATA IS ONE CITY.
 *
 * An area is a name in a region with an active flag. Every area outside the
 * region served today ships INACTIVE, and expanding is an owner switching rows
 * on rather than a deploy. NOTHING in this application may name the city that is
 * served — the grep guard over this section's sources fails on it — because the
 * served set is editable, so code that matched on a place would be wrong the
 * first time a district was switched off.
 * ═══════════════════════════════════════════════════════════════════════════
 */
export interface ServiceArea {
  id: string;
  /** The stable handle. A rename moves `name` and never this. */
  key: string;
  /** The state. The switcher groups by it only when more than one region has a
   *  served area — a single heading over every row is chrome that says nothing. */
  region: string;
  name: string;
  active: boolean;
  /** Came from the shipped dataset rather than from a person. A rename keeps it
   *  true, so it is the ONLY thing a "shipped" marker may derive from. */
  seeded: boolean;
  revision: number;
  /** `requested + received` here — the badge. The two stages where the admin is
   *  the blocker; scheduled and collected are waiting on a driver. */
  needsAction: number;
  /** All four open stages. */
  open: number;
  /** Σ declared units across the open ones — the van-capacity number. */
  loadUnits: number;
  /** How long the oldest OPEN return here has waited, or null when nothing is. */
  oldestAgeMs: number | null;
  /**
   * WHAT A PICKUP FROM THIS DISTRICT NORMALLY COSTS, minor units, per line
   * (0920). NULL means no standard for that line here — never zero, which is
   * a real figure meaning the leg is free.
   *
   * SHOWN AS PLACEHOLDER TEXT ON A RETURN'S COST FORM AND NEVER PRE-FILLED.
   * Saving one onto a return because somebody accepted a default would make an
   * estimate indistinguishable from a receipt, and the analytics screen's
   * honesty line would have nothing left to count.
   */
  stdTransportMinor: number | null;
  stdLocalMinor: number | null;
  stdDriverMinor: number | null;
  stdFeesMinor: number | null;
}

export interface AreasView {
  areas: ServiceArea[];
  /** The switcher's red footer: returns that belong to no board. Not an area
   *  with a null id — it is the ABSENCE of a place, and giving it a row would
   *  make it somewhere the picker could send you. */
  outOfArea: { needsAction: number; open: number };
}

/** NOTE WHAT IS ABSENT: `key` and `seeded`. The key is the stable handle and
 *  `seeded` says where a row came from; neither is a thing an edit may rewrite,
 *  and the server's schema has no field for either. */
export interface AreaPatch {
  expectedRevision: number;
  name?: string;
  aliases?: string[];
  active?: boolean;
  sortOrder?: number;
  /** The district's standard pickup cost, per line. `null` CLEARS one — and
   *  `filled()` passes null through, which is exactly why it strips only
   *  `undefined` and `''`. */
  stdTransportMinor?: number | null;
  stdLocalMinor?: number | null;
  stdDriverMinor?: number | null;
  stdFeesMinor?: number | null;
}

/** The `?district=` value for the returns that belong to no board. A literal
 *  rather than an empty string, because absent means "every board". */
export const OUT_OF_AREA = 'none';

/**
 * Contract #6.4 — one action, many cards, one body.
 *
 * NO `inspect`. Counting what arrived is a form per return — the quantities
 * differ by definition — so "inspect fifty returns with one body" is a sentence
 * with no meaning. The selection bar greys it, and the server's schema refuses
 * it, so the greying is a contract rather than a UI convention.
 */
export type BulkAction = 'schedule' | 'collect' | 'receive' | 'cancel' | 'reject' | 'note';

export interface BulkRequest {
  action: BulkAction;
  /** Max 50 — a selection a person made by clicking. Each carries its OWN
   *  `expectedRevision`, because each card was read at its own moment. */
  items: { id: string; expectedRevision: number }[];
  body?: Record<string, unknown>;
}

export type BulkResult =
  | { id: string; ok: true; request: ReturnListItem }
  | { id: string; ok: false; error: string };

export interface ReturnListItem {
  id: string;
  status: ReturnStatus;
  /** On the LIST, not just the detail: the queue's inline actions are CAS writes. */
  revision: number;
  customerEmail: string;
  customerName: string | null;
  qtyDeclared: number;
  qtyAccepted: number | null;
  qtyRejected: number | null;
  /**
   * THE RATE THIS CUSTOMER WAS PROMISED, snapshotted at creation.
   *
   * A card shows what a return is WORTH — quantity × rate — so an operator can
   * see that a twelve-unit return is worth ten times a small one before deciding
   * whose van to fill. This screen also holds the PROGRAMS, so it could multiply
   * by `program.pointsPerUnit` instead and skip the field. That would be wrong in
   * exactly the way the snapshot exists to prevent: a shop that repriced on
   * Wednesday would see every Monday card silently restated at the new rate.
   */
  pointsPerUnitSnapshot: number;
  pointsAwarded: number | null;
  pickupScheduledAt: number | null;
  pickupAddress: string | null;
  /**
   * ORDERED, and the order is contract: the pipeline-advancing action first,
   * then reject, cancel, note. The queue renders exactly one button and it is
   * `allowedActions[0]`, so a server that reorders this array silently rewrites
   * every row's primary control. Pinned by a test on both sides.
   */
  allowedActions: ReturnAction[];
  /**
   * WHICH BOARD THIS CARD IS ON, with the name to draw it under.
   *
   * `null` IS THE OUT-OF-AREA FOOTER, not a missing field: a return from
   * somewhere we do not collect is a real row that no board can hold, and it can
   * be cancelled or rejected but never awarded.
   *
   * The NAME travels beside the id because the desk sits above the boards and is
   * whole-of-city: its Area column has to say where each row lives without
   * looking every id up in the switcher's response.
   */
  serviceArea: { id: string; name: string } | null;
  createdAt: number;
  updatedAt: number;
  program: EmbeddedProgram;
}

export interface ReturnEvent {
  id: string;
  type:
    | 'requested'
    | 'scheduled'
    | 'collected'
    | 'received'
    | 'inspected'
    | 'rejected'
    | 'cancelled'
    | 'note';
  actorType: 'admin' | 'customer' | 'system';
  actorId: string | null;
  note: string | null;
  /**
   * Render-final snapshot. The `inspected` event carries the quantities, the
   * points, AND the label wording that was true at the time — display it
   * verbatim; formatting it through today's labels would let a rename rewrite
   * what history says happened.
   */
  data: Record<string, unknown> | null;
  occurredAt: number;
}

export interface ReturnRequest {
  id: string;
  status: ReturnStatus;
  revision: number;
  customerEmail: string;
  customerId: string | null;
  customerName: string | null;
  customerPhone: string | null;
  pickupAddress: string | null;
  /** Which board this is on. NULL is the out-of-area footer — a legal state,
   *  and an unrewardable one. The cost form reads it to find the district
   *  whose standard it shows as a placeholder. */
  serviceAreaId: string | null;
  qtyDeclared: number;
  qtyAccepted: number | null;
  qtyRejected: number | null;
  /** Frozen when the request was made, so a repricing cannot change a promise. */
  pointsPerUnitSnapshot: number;
  pointsAwarded: number | null;
  /** The MONEY rate this return is costed at, frozen the same way (0920).
   *  NULL on every return created before that migration; the analytics reader
   *  falls back to the programme's current rate for those. */
  unitCostMinorSnapshot: number | null;
  /**
   * WHAT THIS PICKUP COST US, minor units, four independent lines.
   *
   * NULL IS NOT ZERO. NULL is "nobody wrote it down" and the district's
   * standard stands in for it on the analytics screen; 0 is a person saying
   * the leg cost nothing because the van was going anyway.
   */
  costTransportMinor: number | null;
  costLocalMinor: number | null;
  costDriverMinor: number | null;
  costFeesMinor: number | null;
  costNote: string | null;
  rejectedReason: string | null;
  cancelReason: string | null;
  source: 'customer' | 'admin';
  pickupScheduledAt: number | null;
  driverName: string | null;
  driverPhone: string | null;
  scheduledAt: number | null;
  collectedAt: number | null;
  receivedAt: number | null;
  closedAt: number | null;
  createdAt: number;
  updatedAt: number;
  allowedActions: ReturnAction[];
}

// -------------------------------------------------- what a unit costs us

/**
 * WHAT ONE PICKUP COST — contract #15.
 *
 * ABSENT AND NULL MEAN DIFFERENT THINGS AND THE FORM RELIES ON BOTH. Absent
 * leaves a line alone, so a one-figure correction does not wipe the other
 * three. `null` CLEARS it back to "nobody wrote it down", which is the only
 * way a figure typed into the wrong box is undone — and the only way the
 * analytics screen's estimate-versus-receipt count can ever be right again
 * for that pickup.
 *
 * ZERO IS A THIRD, REAL VALUE: the van was going anyway.
 */
export interface ReturnCostsPatch {
  expectedRevision: number;
  transportMinor?: number | null;
  localMinor?: number | null;
  driverMinor?: number | null;
  feesMinor?: number | null;
  note?: string | null;
}

/** The ranges the returns-analytics picker offers. `all` is on it because the
 *  owner's question is explicitly a long-run one, and the server's schema is a
 *  `z.enum` — every value is a scan bound, so a fifth would be a 400. */
export const RETURN_ANALYTICS_RANGES = ['30', '90', '365', 'all'] as const;
export type ReturnAnalyticsRange = (typeof RETURN_ANALYTICS_RANGES)[number];
export const RETURN_ANALYTICS_DEFAULT: ReturnAnalyticsRange = '90';

export interface ReturnCostTotals {
  returns: number;
  /** Units KEPT — the divisor of every per-unit figure on the screen. */
  unitsKept: number;
  unitsRejected: number;
  rewardMinor: number;
  transportMinor: number;
  localMinor: number;
  driverMinor: number;
  feesMinor: number;
  collectionMinor: number;
  allInMinor: number;
}

export interface ReturnCostPerUnit {
  allIn: number;
  reward: number;
  transport: number;
  local: number;
  driver: number;
  fees: number;
}

export interface ReturnCostMonth {
  /** YYYY-MM in WAT. Months and not days: a district's van runs weekly at
   *  best, so a daily axis over a return programme is mostly gaps. */
  month: string;
  unitsKept: number;
  rewardMinor: number;
  transportMinor: number;
  localMinor: number;
  driverMinor: number;
  feesMinor: number;
  allInMinor: number;
  perUnitMinor: number;
}

export interface ReturnCostArea {
  /** NULL for the out-of-area group — the ABSENCE of a district, which is why
   *  it is not given a fabricated id. */
  areaId: string | null;
  region: string | null;
  name: string | null;
  returns: number;
  unitsKept: number;
  rewardMinor: number;
  collectionMinor: number;
  allInMinor: number;
  perUnitMinor: number;
  /** How many of this district's pickups had no typed figure at all. */
  estimated: number;
}

export interface ReturnCostRow {
  id: string;
  customerEmail: string;
  customerName: string | null;
  areaName: string | null;
  closedAt: number | null;
  unitsKept: number;
  allInMinor: number;
  perUnitMinor: number;
  estimated: boolean;
}

/**
 * How much of the headline is real.
 *
 * `uncosted` pickups contribute NOTHING to the collection total — there is
 * neither a typed figure nor a district standard — so they drag the average
 * DOWN. The screen says so out loud, because a number nobody can tell apart
 * from a receipt is a number nobody should trust.
 */
export interface ReturnCostCoverage {
  recorded: number;
  estimated: number;
  uncosted: number;
}

export interface ReturnCostAnalytics {
  generatedAt: number;
  range: ReturnAnalyticsRange;
  rates: {
    unitCostMinor: number | null;
    unitMarketCostMinor: number | null;
    currency: string;
  };
  totals: ReturnCostTotals;
  perUnit: ReturnCostPerUnit;
  byMonth: ReturnCostMonth[];
  byArea: ReturnCostArea[];
  costliest: ReturnCostRow[];
  coverage: ReturnCostCoverage;
}

export interface EmailIntentState {
  kind: string;
  sentAt: number | null;
  attempts: number;
  lastError: string | null;
}

export interface ReturnDetail {
  request: ReturnRequest;
  program: EmbeddedProgram & {
    status: 'active' | 'paused';
    pointsPerUnit: number;
    minUnitsPerReturn: number;
    /** The programme's money rates, so the panel can price this pickup with
     *  no second request. NULL is a real answer — "nobody has said". */
    unitCostMinor: number | null;
    unitMarketCostMinor: number | null;
  };
  events: ReturnEvent[];
  /** So the awarded screen can say "queued" honestly instead of faking "sent". */
  emailIntents: EmailIntentState[];
}

export interface ReturnCounts {
  requested: number;
  scheduled: number;
  collected: number;
  received: number;
  awarded: number;
  rejected: number;
  cancelled: number;
  /** requested + received — the two stages where the admin is the blocker. */
  needsAction: number;
}

export interface ReturnsPage {
  items: ReturnListItem[];
  nextCursor: string | null;
  counts: ReturnCounts;
}

export type ReturnsView =
  | 'needs_action'
  | 'requested'
  | 'scheduled'
  | 'collected'
  | 'received'
  | 'done'
  | 'all';

export interface ReturnIntake {
  email: string;
  qtyDeclared: number;
  programId?: string;
  customerName?: string;
  customerPhone?: string;
  pickupAddress?: string;
  /**
   * WHICH BOARD THIS LANDS ON — an area id from the picker, or any spelling its
   * aliases forgive. CHOSEN, NEVER PARSED: there is no geocoding, because being
   * told you are outside the served set by a parser that did not recognise your
   * street is the worst failure this feature has.
   *
   * OPTIONAL HERE AND REQUIRED ON THE PUBLIC FORM. A phone-in from out of town
   * is a real request staff must be able to write down; it lands in the
   * switcher's out-of-area footer, can be closed with a reason, and can never be
   * awarded — a database CHECK sees to that, not this field.
   *
   * An unserved area answers `409 outside_service_area` carrying `served`, the
   * live list of places we do collect from.
   */
  serviceAreaId?: string;
  note?: string;
}

// -------------------------------------------------------------------- ledger

export type LedgerKind =
  | 'return_award'
  | 'manual'
  | 'redemption'
  | 'redemption_release'
  | 'promotion_reward'
  | 'promotion_reversal';

export interface LedgerEntry {
  id: string;
  kind: LedgerKind;
  delta: number;
  /** Stored at write time, so a row renders "120 → 180" without a window function. */
  balanceAfter: number;
  /** A render-final snapshot. Display verbatim — see `ReturnEvent.data`.
   *
   *  NULL SINCE 2026-09-03: a manual adjustment may be saved with nothing typed
   *  (migration 0840). Every renderer needs something to show for "nobody
   *  said" — the column's CHECK still refuses `''`, so blank is only ever
   *  null. */
  reason: string | null;
  programId: string | null;
  programName: string | null;
  /** The promotion behind a `promotion_reward` / `promotion_reversal` row, and
   *  its current name. Null on every other kind. */
  promotionId: string | null;
  promotionName: string | null;
  returnRequestId: string | null;
  orderId: string | null;
  actorType: 'admin' | 'customer' | 'system';
  actorId: string | null;
  createdAt: number;
}

export interface CustomerRow {
  email: string;
  customerId: string | null;
  displayName: string | null;
  /** No account — earned under a checkout email. The default population here. */
  guest: boolean;
  balance: number;
  lifetimeEarned: number;
  lastEntryAt: number | null;
  lastEntry: { kind: LedgerKind; delta: number; reason: string | null } | null;
}

export interface CustomerSummary {
  email: string;
  customerId: string | null;
  displayName: string | null;
  balance: number;
  lifetimeEarned: number;
  openReturn: { id: string; status: ReturnStatus } | null;
}

export interface AdjustmentDraft {
  email: string;
  /** Non-zero. Negative is a debit, and a debit below zero is refused. */
  delta: number;
  /** Optional since 2026-09-03. `filled()` drops both `undefined` and `''`
   *  before the body is built, so a blank box never reaches the wire. */
  reason?: string;
  programId?: string;
  customerId?: string;
}

// ------------------------------------------------------------------ settings

export interface MarketingSettings {
  /** Cross-program words, for surfaces that span programs (balances, checkout). */
  pointsLabelSingular: string;
  pointsLabelPlural: string;
  redemptionEnabled: boolean;
  /** An integer rational: `ratePoints` points are worth `rateMinor` minor units. */
  redemptionRatePoints: number;
  redemptionRateMinor: number;
  redemptionCurrency: string;
  minRedeemPoints: number;
  /** Cap on the share of an order that points may pay, in basis points. */
  maxRedeemBps: number;
  defaultReturnProgramId: string | null;
  revision: number;
  updatedAt: number;
}

export interface SettingsPatch {
  expectedRevision: number;
  pointsLabelSingular?: string;
  pointsLabelPlural?: string;
  redemptionEnabled?: boolean;
  redemptionRatePoints?: number;
  redemptionRateMinor?: number;
  redemptionCurrency?: string;
  minRedeemPoints?: number;
  maxRedeemBps?: number;
  defaultReturnProgramId?: string | null;
}

/** Settings-level labels, for the balance tiles that are not about one program. */
export function settingsLabels(s: MarketingSettings): ProgramLabels {
  return {
    name: '',
    points: { one: s.pointsLabelSingular, other: s.pointsLabelPlural },
    unit: null,
  };
}

// ----------------------------------------------------------------- audiences

/**
 * Declared a second time rather than imported from `server/marketing/schema.ts`,
 * the way `Banner`'s placement union already is: this module is the wire contract
 * and it pulls in no server code. THE COST IS A THIRD PLACE TO REMEMBER — a new
 * kind lands in `AUDIENCE_KINDS` and here, or the picker offers a bucket the
 * server refuses. The compile-time net is `KIND_COPY` in
 * `src/routes/marketing/audience-kinds.ts`, typed `Record<AudienceKind, …>`: a kind
 * added to this union without its operator sentence is an error here, not a
 * dropdown entry that renders `undefined`.
 */
export type AudienceKind =
  | 'everyone'
  | 'signed_in'
  | 'signed_in_not_educator'
  | 'subscribed'
  | 'not_subscribed'
  | 'has_basket'
  | 'has_ordered'
  /** The cart-abandonment bucket: an open basket AND no paid order (migration 1500).
   *  Not the same as `has_basket` minus `has_ordered` picked by hand — a bucket has one
   *  rule, and a campaign that wants both halves wants the pair stated once. */
  | 'has_basket_not_ordered';

/**
 * A bucket, as the list and the picker both need it.
 *
 * `memberCount` and `bannerCount` arrive on every row, including the one the
 * detail screen already knows, because the delete guard's whole message is a
 * number: "four banners aim at this" is an instruction and "cannot delete" is a
 * wall. `members` comes on the single-audience read and on the row a write
 * returns, never on the list: a list carrying every address in every bucket is
 * a directory of customer emails handed to a browser that will not show them.
 */
export interface Audience {
  id: string;
  name: string;
  kind: AudienceKind;
  memberCount: number;
  bannerCount: number;
  /** Programmes aimed at this bucket (migration 1500). Part of the delete guard's
   *  message for the same reason `bannerCount` is: the number IS the instruction. */
  promotionCount: number;
  revision: number;
  createdAt: number;
  updatedAt: number;
  members?: string[];
}

export interface AudienceDraft {
  name: string;
  kind: AudienceKind;
  members?: string[];
}

/** `members` is optional AND the empty array means something: absent leaves the
 *  list alone, `[]` clears it. Sent RAW, like `BannerPatch` — not because
 *  `filled()` would eat the empty array (it does not, it drops only `undefined`
 *  and `''`), but because it would eat a blank name, and that has to come back as
 *  a 400 the operator can see rather than a rename that quietly did nothing. */
export interface AudiencePatch extends Partial<Omit<AudienceDraft, 'members'>> {
  members?: string[];
  expectedRevision: number;
}

// ------------------------------------------------------------------- banners

export interface Banner {
  id: string;
  title: string;
  body: string;
  ctaText: string | null;
  ctaUrl: string | null;
  placement: 'top_bar' | 'popup' | 'section';
  /** Stored intent. What the site shows is this crossed with the clock. */
  status: 'draft' | 'live' | 'archived';
  startsAt: number | null;
  endsAt: number | null;
  priority: number;
  /** Null means no bucket is required to see it. Only a POPUP can carry an aim —
   *  the server refuses the pair, because no reader honours a targeted bar. The
   *  bucket's name does not travel here. */
  audienceId: string | null;
  /** The RAW blob id. Only admin sees this; the public shape sends a URL. */
  imageId: string | null;
  /** The promotion it belongs to. It shows only while that promotion is on. */
  promotionId: string | null;
  promotion: BannerPromotion | null;
  popup: PopupSettings;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

export interface BannerDraft {
  title: string;
  body?: string;
  ctaText?: string | null;
  ctaUrl?: string | null;
  placement: 'top_bar' | 'popup' | 'section';
  startsAt?: number | null;
  endsAt?: number | null;
  priority?: number;
  audienceId?: string | null;
  imageId?: string | null;
  promotionId?: string | null;
  popup?: PopupSettings;
}

export interface BannerPatch extends Partial<BannerDraft> {
  expectedRevision: number;
  /** Archiving is a status change. There is no DELETE — a banner that ran is history. */
  status?: 'draft' | 'live' | 'archived';
}

// ----------------------------------------------------------------- discounts

export interface Discount {
  id: string;
  code: string;
  kind: 'percent' | 'fixed_amount' | 'free_shipping' | 'combo';
  /** Only a combined discount has these two. */
  applyMode?: 'code' | 'auto' | 'choice';
  combo?: ComboRule | null;
  percentBps: number | null;
  amountMinor: number | null;
  currency: string | null;
  shippingCapMinor: number | null;
  /**
   * What the code narrows itself to (migration 1480). Optional because a read that
   * crossed a deploy could predate the columns; an empty list and an absent field
   * mean the same thing — the whole cart. `free_shipping` always carries neither.
   */
  scopeCategories?: string[];
  scopeTags?: string[];
  status: 'active' | 'disabled';
  startsAt: number | null;
  endsAt: number | null;
  maxRedemptions: number | null;
  redeemedCount: number;
  note: string | null;
  revision: number;
  createdAt: number;
  updatedAt: number;
}

// ------------------------------------------------------------------- summary

export interface MarketingSummary {
  tiles: {
    needsScheduling: { count: number; oldestAgeMs: number | null };
    outForPickup: { count: number; nextPickupAt: number | null };
    toInspect: { count: number; oldestAgeMs: number | null };
    awarded30d: { points: number; returns: number };
  };
  /** ≤5, oldest first. */
  oldestOpen: ReturnListItem[];
  /** ≤8. Carries the email because the Overview is not scoped to one customer. */
  latestLedger: (LedgerEntry & { customerEmail: string })[];
  /** Non-archived only; the client derives each one's display status. */
  banners: Banner[];
  /** Queued mail, so a dropped sweep is visible rather than silent. */
  pendingEmailIntents: number;
}

// ------------------------------------------------------------- write bodies

/** `POST /returns/:id/schedule`. Legal from `requested` AND from `scheduled` —
 *  a reschedule is a second `scheduled` event, not a silent edit of the first. */
export interface ScheduleDraft {
  expectedRevision: number;
  /** Epoch-ms. The form's date input is local; the caller converts. */
  pickupAt: number;
  driverName?: string;
  driverPhone?: string;
  /** Required only when the row carries no address yet — the server checks both. */
  pickupAddress?: string;
  note?: string;
}

/**
 * `POST /returns/:id/inspect` — the one write that awards anything.
 *
 * `qtyRejected` IS DERIVED IN THE UI AND TYPED BY NOBODY (spec D5): staff enter
 * Received and Accepted, the screen subtracts, and the classic "your numbers
 * don't add up" validation error cannot happen because there is no third box to
 * disagree with. It still travels on the wire because the server records both
 * counts and the DB's award CHECK is written over them.
 */
export interface InspectDraft {
  expectedRevision: number;
  qtyAccepted: number;
  qtyRejected: number;
  /** Required by the server iff `qtyRejected > 0`; a 400 names this field. */
  rejectedReason?: string;
  /**
   * A discretionary top-up on this inspection — OWNER-ONLY. A writer sending one
   * gets `403 forbidden`; a writer inspecting without one is the ordinary path.
   * The stepper is not RENDERED for a writer, so the 403 is a backstop.
   *
   * It becomes a SECOND ledger row and never a bigger award: the award is pinned
   * to exactly quantity × rate by a database CHECK, and that equality is what
   * makes the arithmetic unforgeable.
   */
  bonusPoints?: number;
  /** Required by the server iff `bonusPoints` is present; a 400 names this
   *  field. Stored verbatim and forever. */
  bonusReason?: string;
  note?: string;
}

export interface InspectResult {
  request: ReturnRequest;
  /** Null when nothing was accepted — the request went to `rejected` and no
   *  ledger row exists to point at.
   *
   *  `points` is the AWARD ALONE (quantity × the promised rate); `balance` is
   *  what the customer now holds, which INCLUDES any bonus. Two questions, two
   *  numbers — which is what lets the success copy say "120 + 25". */
  award: { points: number; balance: number } | null;
  /** The top-up, when there was one. */
  bonus: { points: number; reason: string | null } | null;
}

export interface AdjustmentResult {
  entry: LedgerEntry;
  balance: number;
}

/** `?kind=` on the ledger. `awards`/`manual`/`redemptions`/`promotions` are groups
 *  of ledger kinds, not the kinds themselves — each of the last two covers the
 *  release or reversal row that undid part of it. */
export type LedgerFilter = 'awards' | 'manual' | 'redemptions' | 'promotions' | 'all';

export interface SweepResult {
  sent: number;
  failed: number;
  skipped: number;
}

// -------------------------------------------------------------------- client

const BASE = '/marketing';

/**
 * Drop the optional text fields a form left empty.
 *
 * An untouched optional input is `''`, and `''` is not "absent" to a schema
 * built from `str().min(1).optional()` — it is a present value that fails, i.e.
 * a 400 naming a field the operator never filled in. `api-shop.ts` does the
 * same thing inline for a price's `reason`; this is that rule with a name.
 *
 * `0` SURVIVES, and on these bodies that is the load-bearing one: `qtyAccepted:
 * 0` is a complete rejection — the one inspection that awards nothing — so a
 * pruner written as `if (!value)` would strip the number that makes it a
 * rejection and post a body the server refuses for a missing field. `null` and
 * `false` survive too, but nothing routed through here carries either today;
 * they are kept for the day a nullable optional lands on one of these bodies,
 * not because a caller relies on it.
 *
 * Applied ONLY to the bodies whose optional fields are genuinely optional
 * (intake, transitions, adjustments). Program/settings/banner patches are left
 * alone on purpose: every field those forms show is one the operator meant, so
 * an empty required label has to come back as a 400 they can see rather than a
 * key that quietly never left the browser — and because `null` is a REAL VALUE
 * on exactly those three ("clear the end date", "clear the default program"),
 * which is a decision this function should never be in a position to reverse.
 */
function filled<T extends object>(body: T): T {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(body)) {
    if (value === undefined || value === '') continue;
    out[key] = value;
  }
  return out as T;
}

/**
 * The five plain transitions, which differ only in a path segment and a body.
 *
 * THE RESPONSE ENVELOPE IS `{ request }`, AND THE CONTRACT STATES THAT OUTRIGHT
 * ONLY FOR `/inspect` (#11 → `{request, award}`). The other five are read as the
 * same wrapper by parallel construction: it is the shape `/inspect` has, the
 * shape every other write on this surface has (`{program}`, `{banner}`,
 * `{event}`), and the key the 409 payloads carry the re-read entity under. Named
 * here rather than assumed silently — if the backend stream answers a bare row
 * this function is the single line that changes, and no screen notices, because
 * every one of them re-reads the detail after a mutation for the timeline.
 */
async function transition(
  id: string,
  action: 'schedule' | 'collect' | 'receive' | 'reject' | 'cancel',
  body: { expectedRevision: number } & Record<string, unknown>,
): Promise<ReturnRequest> {
  const res = await apiFetch<{ request: ReturnRequest }>(
    `${BASE}/returns/${seg(id)}/${action}`,
    { method: 'POST', body: filled(body), id, subject: 'Return' },
  );
  return res.request;
}

/**
 * ONE FUNCTION PER CONTRACT ROW, AND NO FUNCTION THAT IS NOT ONE.
 *
 * An object rather than loose exports for the reason `shopApi` is one: a screen
 * imports a single name, and a suite that needs to fake the whole surface fakes
 * one thing. Everything goes through `apiFetch`, so the session cookie, the
 * error envelope and §8's status table are the shared ones — this module has no
 * dialect of its own.
 *
 * Two conventions the routes impose, both easy to get wrong in a way that only
 * shows up as a 400 in production:
 *
 *  - **Queries travel in the options object**, never in a template string, so
 *    `url()` drops the empty ones. Every query schema is `.strict()`, and
 *    `?q=` with nothing after it is a present field with an unacceptable value.
 *  - **Path params go through `seg()`.** Three routes take an EMAIL as a path
 *    segment, and `+` in a local part is a legal character that means something
 *    else entirely once it is in a URL.
 *
 * The public trio — `GET /api/public/marketing/{banners,rewards,areas}` — has
 * no client here on purpose: it is cookieless, cached, and belongs to the
 * storefront. Neither does `POST /api/marketing/me/returns`, the customer's
 * own intake under their shop session — that is the storefront's client to
 * write, not the admin's; the admin's own intake is `createReturn` below.
 */
export const marketingApi = {
  // -------------------------------------------------------------- programs
  /** #1. Carries `awardedTotal`/`openReturns` aggregates — the table's columns. */
  async listPrograms(signal?: AbortSignal): Promise<Program[]> {
    const res = await apiFetch<{ programs: Program[] }>(`${BASE}/programs`, { signal });
    return res.programs ?? [];
  },

  /** #2. OWNER-ONLY, 201. Unit fields are required iff `kind: 'unit_return'`. */
  async createProgram(draft: ProgramDraft): Promise<Program> {
    const res = await apiFetch<{ program: Program }>(`${BASE}/programs`, {
      method: 'POST',
      body: draft,
      subject: 'Program',
    });
    return res.program;
  },

  /**
   * #3. OWNER-ONLY, CAS.
   *
   * `ProgramPatch` HAS NO `key` AND NO `kind`, and that absence is the whole
   * rename-safety story on this side of the wire: the server's schema is
   * `.strict()`, so a body carrying either is a 400 rather than a program whose
   * stable handle just moved under every ledger row that references it.
   */
  async patchProgram(id: string, patch: ProgramPatch): Promise<Program> {
    const res = await apiFetch<{ program: Program }>(`${BASE}/programs/${seg(id)}`, {
      method: 'PATCH',
      body: patch,
      id,
      subject: 'Program',
    });
    return res.program;
  },

  // --------------------------------------------------------------- returns
  /**
   * #4. The queue.
   *
   * `view` is first and required because there is no unfiltered queue in the
   * UI — the screen opens on `needs_action` and every tab is a view. The rest
   * ride in an options object rather than three more positional strings, so
   * that transposing a search term and a program id is a type error instead of
   * a filter that quietly matches nothing.
   *
   * `counts` comes back on EVERY response, not from a second request: the tab
   * strip shows real aggregates, which is what makes counted tabs honest here
   * (`shop.css`'s objection to fake ones).
   */
  async listReturns(
    view: ReturnsView,
    query: {
      q?: string;
      programId?: string;
      /** An area id, or `OUT_OF_AREA` for the returns that belong to no board.
       *  Absent means every board at once — which is what the DESK asks for. */
      district?: string;
      cursor?: string;
      limit?: number;
    } = {},
    signal?: AbortSignal,
  ): Promise<ReturnsPage> {
    return apiFetch<ReturnsPage>(`${BASE}/returns`, { query: { view, ...query }, signal });
  },

  /**
   * #6.1. The board switcher's rows and its out-of-area footer.
   *
   * `activeOnly` IS WHAT THE SWITCHER ASKS FOR; the Areas screen asks for
   * everything and groups by region itself. There is no pager: an area is a
   * place a van goes, the served set is a couple of dozen rows, and the Areas
   * screen wants every region in one scroll.
   */
  async listAreas(activeOnly = false, signal?: AbortSignal): Promise<AreasView> {
    return apiFetch<AreasView>(`${BASE}/areas`, {
      query: activeOnly ? { active: 'true' } : {},
      signal,
    });
  },

  /** #6.1b. Owner-only. Created INACTIVE — switching one on is the separate,
   *  deliberate act, not something that happens as somebody finishes typing. */
  async createArea(draft: { region: string; name: string; aliases?: string[] }): Promise<ServiceArea> {
    const body = await apiFetch<{ area: ServiceArea }>(`${BASE}/areas`, {
      method: 'POST',
      body: filled(draft),
      subject: 'Area',
    });
    return body.area;
  },

  /** #6.1b. Owner-only, CAS. Renaming a SEEDED area keeps it seeded — the flag
   *  only ever meant "this row was not typed by a person". */
  async patchArea(id: string, patch: AreaPatch): Promise<ServiceArea> {
    const body = await apiFetch<{ area: ServiceArea }>(`${BASE}/areas/${seg(id)}`, {
      method: 'PATCH',
      body: filled(patch),
      id,
      subject: 'Area',
    });
    return body.area;
  },

  // ------------------------------------------------------------- audiences
  /** Lists the buckets, alphabetically, with both counts and no addresses. */
  async listAudiences(signal?: AbortSignal): Promise<Audience[]> {
    const res = await apiFetch<{ audiences: Audience[] }>(`${BASE}/audiences`, { signal });
    return res.audiences ?? [];
  },

  /** One bucket WITH its members — the only read that returns addresses. */
  async getAudience(id: string): Promise<Audience> {
    const res = await apiFetch<{ audience: Audience }>(`${BASE}/audiences/${seg(id)}`, {
      id,
      subject: 'Audience',
    });
    return res.audience;
  },

  /** 201, and it lands with the members it was given. A second bucket whose
   *  name matches in any casing is 409 `{error:'duplicate_audience', name}`,
   *  which is the whole reason the unique index is on the folded name rather
   *  than on a `.trim()` nobody can enforce twice. */
  async createAudience(draft: AudienceDraft): Promise<Audience> {
    const res = await apiFetch<{ audience: Audience }>(`${BASE}/audiences`, {
      method: 'POST',
      body: draft,
      subject: 'Audience',
    });
    return res.audience;
  },

  /**
   * CAS, and the winning row travels back under `audience` so the screen can
   * render what it collided with instead of refetching.
   *
   * SENT RAW rather than through `filled()`: the pruner would keep
   * `members: []`, but it would drop a blank `name`, and a rename to nothing has
   * to come back as a 400 naming the field rather than a key that never left the
   * browser. The same rule the program, settings and banner patches follow.
   */
  async patchAudience(id: string, patch: AudiencePatch): Promise<Audience> {
    const res = await apiFetch<{ audience: Audience }>(`${BASE}/audiences/${seg(id)}`, {
      method: 'PATCH',
      body: patch,
      id,
      subject: 'Audience',
    });
    return res.audience;
  },

  /**
   * `{ok: true}` on success, and 409 `{error:'audience_in_use', banners}` — a
   * COUNT, not rows — while a banner still aims at the bucket. Unlike an area,
   * nothing is stranded by the refusal: the banners keep their rows and keep not
   * showing, so the count is a to-do list rather than a rescue plan.
   *
   * `expectedRevision` rides in the body, the way every destructive write on
   * this surface asks for it — a bucket deleted by the person who was looking
   * at it five minutes ago is the accident that guard is for.
   */
  async deleteAudience(id: string, expectedRevision: number): Promise<void> {
    await apiFetch<{ ok: true }>(`${BASE}/audiences/${seg(id)}`, {
      method: 'DELETE',
      body: { expectedRevision },
      id,
      subject: 'Audience',
    });
  },

  /**
   * #6.4. The board's multi-select.
   *
   * 200 EVEN WHEN SOME OF IT FAILED, and the caller must read `results` rather
   * than trusting the status. There are no transactions on the server, so a bulk
   * call IS a loop of single statements and partial success is the truth — "4 of
   * 5 scheduled, Tolu Bassey moved on while you were choosing" is the honest
   * report, and the one card that failed carries the code to heal it with.
   */
  async bulk(request: BulkRequest): Promise<BulkResult[]> {
    const body = await apiFetch<{ results: BulkResult[] }>(`${BASE}/returns/bulk`, {
      method: 'POST',
      body: request,
      subject: 'Returns',
    });
    return body.results;
  },

  /** #5. The ADMIN intake, 201 with the full detail. Program defaults to
   *  `settings.defaultReturnProgramId` server-side when none is named. */
  async createReturn(intake: ReturnIntake): Promise<ReturnDetail> {
    return apiFetch<ReturnDetail>(`${BASE}/returns`, {
      method: 'POST',
      body: filled(intake),
      subject: 'Return',
    });
  },

  /**
   * #15. What this pickup cost us — four lines and a sentence.
   *
   * ANY STAFF MEMBER on the orders domain, not the owner: writing down what a
   * van cost is warehouse work, and a figure that needs a second person is a
   * figure that stops being recorded. What IS owner-only is the money RATE,
   * which lives on the programme.
   *
   * `filled()` IS NOT USED HERE, and that is the point: it strips `''` and
   * `undefined`, and this body's whole vocabulary is the difference between
   * an absent field and an explicit `null`. Stripping the nulls would make
   * clearing a mistyped figure impossible.
   */
  async setReturnCosts(id: string, patch: ReturnCostsPatch): Promise<ReturnRequest> {
    const body = await apiFetch<{ request: ReturnRequest }>(
      `${BASE}/returns/${seg(id)}/costs`,
      { method: 'POST', body: patch, id, subject: 'Return' },
    );
    return body.request;
  },

  /**
   * #16. WHAT A RETURNED UNIT ACTUALLY COSTS US.
   *
   * At the server's own default the `range` param is OMITTED rather than
   * echoed — the wire carries only what differs from the default, so the
   * route's answer is its default and never a client's copy of it.
   */
  async returnAnalytics(
    range: ReturnAnalyticsRange,
    signal?: AbortSignal,
  ): Promise<ReturnCostAnalytics> {
    return apiFetch<ReturnCostAnalytics>(`${BASE}/returns/analytics`, {
      query: { range: range === RETURN_ANALYTICS_DEFAULT ? undefined : range },
      signal,
    });
  },

  /** #7. Request + program labels + timeline + mail state, in one read. */
  async getReturn(id: string, signal?: AbortSignal): Promise<ReturnDetail> {
    return apiFetch<ReturnDetail>(`${BASE}/returns/${seg(id)}`, {
      id,
      subject: 'Return',
      signal,
    });
  },

  /** #8. Also the reschedule: `scheduled → scheduled` is legal and emits a
   *  second `scheduled` event, so the history shows the pickup moved. */
  async schedule(id: string, draft: ScheduleDraft): Promise<ReturnRequest> {
    return transition(id, 'schedule', { ...draft });
  },

  /** #9. From `scheduled`. The driver has the goods. */
  async collect(id: string, draft: { expectedRevision: number; note?: string }): Promise<ReturnRequest> {
    return transition(id, 'collect', { ...draft });
  },

  /** #10. From `collected`. The goods are at the warehouse, uninspected. */
  async receive(id: string, draft: { expectedRevision: number; note?: string }): Promise<ReturnRequest> {
    return transition(id, 'receive', { ...draft });
  },

  /**
   * #11. THE WRITE. From `received` only — awarding before inspection is an
   * `invalid_transition`, not a shortcut.
   *
   * Replaying one that already succeeded answers `409 already_awarded {entryId}`,
   * which the caller treats as SUCCESS: it means the first attempt landed and the
   * response to it was lost, so a retry after a dropped connection is safe.
   */
  async inspect(id: string, draft: InspectDraft): Promise<InspectResult> {
    return apiFetch<InspectResult>(`${BASE}/returns/${seg(id)}/inspect`, {
      method: 'POST',
      body: filled(draft),
      id,
      subject: 'Return',
    });
  },

  /** #12. Pre-receipt refusal only. Once goods are in hand the honest route is
   *  `inspect` with `qtyAccepted: 0`, so the quantities are still recorded. */
  async reject(
    id: string,
    /** The reason is optional since 2026-09-03. It is the one on this screen
     *  that reaches the CUSTOMER — `renderReturnRejected` mails it — so the
     *  form still asks for it; `filled()` drops a blank rather than sending
     *  `''`, which the route's `.min(1)` would refuse. */
    draft: { expectedRevision: number; reason?: string },
  ): Promise<ReturnRequest> {
    return transition(id, 'reject', { ...draft });
  },

  /** #13. From requested/scheduled/collected — `collected` is deliberately
   *  cancellable, because that is the lost-in-transit escape. */
  async cancel(id: string, draft: { expectedRevision: number; reason?: string }): Promise<ReturnRequest> {
    return transition(id, 'cancel', { ...draft });
  },

  /** #14. 201. Legal in every state and it bumps nothing — a note is not an edit. */
  async addNote(id: string, note: string): Promise<ReturnEvent> {
    const res = await apiFetch<{ event: ReturnEvent }>(`${BASE}/returns/${seg(id)}/notes`, {
      method: 'POST',
      body: { note },
      id,
      subject: 'Return',
    });
    return res.event;
  },

  // ------------------------------------------------------------- customers
  /**
   * #15. `query` matches an email prefix OR a customer-id prefix, over the union
   * of balance-holders and a read-only search of the shop's own customers — so
   * somebody with no points history is findable and creditable.
   *
   * `query`, NOT `q`: the returns list uses `q` and this one uses `query`. Both
   * schemas are `.strict()`, so the two are not interchangeable and the mistake
   * is a 400 rather than an ignored filter. Copied from the contract, not
   * remembered.
   *
   * An empty query is not an empty result — it is the "Recently active" list,
   * ordered by last entry.
   */
  async listCustomers(
    query: { query?: string; cursor?: string; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<Page<CustomerRow>> {
    return apiFetch<Page<CustomerRow>>(`${BASE}/customers`, { query: { ...query }, signal });
  },

  /**
   * #16. AN UNKNOWN EMAIL IS ZEROS, NOT A 404 — a customer with no history is a
   * customer with a zero balance, and the walk-in credit path depends on it: the
   * Customers screen offers "Credit <typed email> anyway" for an address nothing
   * matched, and that link opens this.
   */
  async getCustomer(email: string, signal?: AbortSignal): Promise<CustomerSummary> {
    return apiFetch<CustomerSummary>(`${BASE}/customers/${seg(email)}`, {
      id: email,
      subject: 'Customer',
      signal,
    });
  },

  /** #17. Keyset, newest first. `reason` on every row is a SNAPSHOT — render it
   *  verbatim, never through today's labels. */
  async getLedger(
    email: string,
    query: { kind?: LedgerFilter; cursor?: string; limit?: number } = {},
    signal?: AbortSignal,
  ): Promise<Page<LedgerEntry>> {
    return apiFetch<Page<LedgerEntry>>(`${BASE}/customers/${seg(email)}/ledger`, {
      query: { ...query },
      id: email,
      subject: 'Customer',
      signal,
    });
  },

  /**
   * #18. OWNER-ONLY, 201. A negative delta is a debit and a debit below zero is
   * refused by the column itself (`409 insufficient_balance {balance}`), not by
   * a check this client could get wrong.
   */
  async adjust(draft: AdjustmentDraft): Promise<AdjustmentResult> {
    return apiFetch<AdjustmentResult>(`${BASE}/adjustments`, {
      method: 'POST',
      body: filled(draft),
      subject: 'Customer',
    });
  },

  // -------------------------------------------------------------- settings
  /** #19. Readable by any staff — the balance tiles need the cross-program words. */
  async getSettings(signal?: AbortSignal): Promise<MarketingSettings> {
    const res = await apiFetch<{ settings: MarketingSettings }>(`${BASE}/settings`, { signal });
    return res.settings;
  },

  /**
   * #20. OWNER-ONLY, CAS.
   *
   * A `defaultReturnProgramId` naming a program that is no longer there answers
   * **400 `bad_request` detail `defaultReturnProgramId`**, not 404: a raced
   * Select is a field error beside the field, not a missing page.
   */
  async patchSettings(patch: SettingsPatch): Promise<MarketingSettings> {
    const res = await apiFetch<{ settings: MarketingSettings }>(`${BASE}/settings`, {
      method: 'PATCH',
      body: patch,
    });
    return res.settings;
  },

  // --------------------------------------------------------------- banners
  /** #21. EVERY status, archived included — the display status is derived on
   *  this side by `deriveBannerStatus`, from the same rule the public WHERE uses. */
  async listBanners(signal?: AbortSignal): Promise<Banner[]> {
    const res = await apiFetch<{ banners: Banner[] }>(`${BASE}/banners`, { signal });
    return res.banners ?? [];
  },

  /** #22. 201, and it lands as a `draft`: nothing this screen creates is live
   *  until somebody switches it on. */
  async createBanner(draft: BannerDraft): Promise<Banner> {
    const res = await apiFetch<{ banner: Banner }>(`${BASE}/banners`, {
      method: 'POST',
      body: draft,
      subject: 'Banner',
    });
    return res.banner;
  },

  /** #23. CAS. Archiving is `status: 'archived'` through here — THERE IS NO
   *  DELETE ROUTE, because a banner that ran is a thing that happened. */
  async patchBanner(id: string, patch: BannerPatch): Promise<Banner> {
    const res = await apiFetch<{ banner: Banner }>(`${BASE}/banners/${seg(id)}`, {
      method: 'PATCH',
      body: patch,
      id,
      subject: 'Banner',
    });
    return res.banner;
  },

  // ------------------------------------------------------------- discounts
  /** #24. The v2 Discounts screen lists through this, and the order consumer is
   *  what moves `redeemedCount` — no route here writes that counter. */
  async listDiscounts(signal?: AbortSignal): Promise<Discount[]> {
    const res = await apiFetch<{ discounts: Discount[] }>(`${BASE}/discounts`, { signal });
    return res.discounts ?? [];
  },

  // --------------------------------------------------------- summary + mail
  /** #28. Everything the Overview draws, in one request. */
  async getSummary(signal?: AbortSignal): Promise<MarketingSummary> {
    return apiFetch<MarketingSummary>(`${BASE}/summary`, { signal });
  },

  /**
   * #27. Drains the queued notifications. FIRE-AND-FORGET after an inspection:
   * nothing schedules this (both of the plan's daily cron slots are spent), so
   * the sweep that sends a customer's award mail is the one the admin's own
   * click triggers.
   *
   * A deployment with no mail transport answers **501 `mail_not_configured`**,
   * which is a setup banner and NEVER a retry loop — the intents stay queued and
   * `pendingEmailIntents` keeps them visible on the Overview.
   */
  async sweep(): Promise<SweepResult> {
    return apiFetch<SweepResult>(`${BASE}/sweep`, { method: 'POST', body: {} });
  },
};

export type MarketingApi = typeof marketingApi;

export type { Page } from './api';
export { seg };

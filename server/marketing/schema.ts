import type { ComboRule } from '../../shared/commerce/combo';
import { sql } from 'drizzle-orm';
import {
  bigint,
  boolean,
  check,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core';

/**
 * The marketing tables (rewards programs, the return lifecycle, the points
 * ledger, banners, discount codes), declared in a file this subsystem owns
 * exclusively rather than in `server/db/schema.ts`.
 *
 * WHY NOT IN `server/db/schema.ts`, WHERE THE BLOG'S OWN TABLES ARE.
 * `drizzle.config.ts` declares `schema: './server/db/schema.ts'` and nothing
 * else, so that file is the ONE input to `db:generate` — adding nine tables to it
 * means a generated migration and a new snapshot. On the day this was written
 * that file was carrying the concurrent shop session's uncommitted work, and two
 * writers in one drizzle-kit input is how `server/db/commerce-schema.ts` lost
 * Catalog's and Payments' blocks in a single afternoon. Declared here instead,
 * these tables are objects drizzle-kit cannot see at all, which is precisely what
 * makes `0011_marketing.sql` a LEGAL hand-written migration under the rule
 * `server/db/migrations.test.ts` states: a hand-written migration may only touch
 * objects drizzle-kit cannot model. `server/email/schema.ts` and
 * `server/shop/cart/schema.ts` reached the same arrangement from the same
 * problem.
 *
 * ⚠️  THIS FILE IS NOT THE SOURCE OF TRUTH FOR THE DDL, AND IT MUST NOT BECOME
 *     ONE. The tables exist because migration `0011_marketing.sql` created them.
 *     What this buys is `$inferSelect` types and one place to read the shape —
 *     and it is kept honest rather than decorative by
 *     `server/marketing/schema.test.ts`, which reads every column name back out
 *     of `information_schema` and fails if the two disagree.
 *
 *     Adding this path to `drizzle.config.ts` would make the next `db:generate`
 *     emit `CREATE TABLE marketing_programs` for a table that already exists. If
 *     it is ever done it has to be done together with a baseline snapshot.
 *
 * The two rules from `server/db/schema.ts` hold here and are not optional:
 * timestamps are `bigint` epoch-milliseconds and never `timestamptz`, and every
 * enum-ish column carries a `check()` because `.$type<>()` is compile-time only
 * and buys nothing at runtime.
 *
 * A third rule is this subsystem's own: cross-domain ids (`customer_id`,
 * `order_id`, `actor_id`) are plain `text` with NO `.references()`. They belong
 * to the shop and to `users`; marketing stores them and never joins on them.
 */

/** epoch-ms. `mode: 'number'` so a read is a number in both drivers. */
const epochMs = (name: string) => bigint(name, { mode: 'number' });

// ------------------------------------------------------------------- programs

/**
 * A rewards program — and every word the customer will read, as data.
 *
 * `key` IS THE ONLY STABLE HANDLE (spec D2a), and it is un-editable by
 * CONSTRUCTION rather than by discipline: the PATCH schema in
 * `programs/routes.ts` has no `key` field at all, so `.strict()` refuses one with
 * a 400. Everything else on this row — the name, both points labels, both unit
 * labels — is renameable on day one, which is why nothing anywhere may match on
 * them (`no-hardcoded-labels.test.ts` greps for exactly that).
 */
export const marketingPrograms = pgTable(
  'marketing_programs',
  {
    id: text('id').primaryKey(),
    key: text('key').notNull(),
    kind: text('kind').$type<'unit_return' | 'adhoc'>().notNull(),
    name: text('name').notNull(),
    pointsLabelSingular: text('points_label_singular').notNull(),
    pointsLabelPlural: text('points_label_plural').notNull(),
    /** NULL for `adhoc`: points granted by hand count no units. */
    unitLabelSingular: text('unit_label_singular'),
    unitLabelPlural: text('unit_label_plural'),
    minUnitsPerReturn: integer('min_units_per_return'),
    pointsPerUnit: integer('points_per_unit'),
    /**
     * WHAT ONE ACCEPTED UNIT COSTS US, in minor units — the reward side of the
     * cost-per-unit figure, and NOT derived from `pointsPerUnit` (0920).
     *
     * A point's worth lives in `marketing_settings` as a redemption rate that
     * ships as a placeholder at zero; costing the programme through it would
     * print ₦0 everywhere until somebody set it and then re-price all of
     * history the day they did. This is the naira number the owner already
     * says out loud, and NULL means nobody has said it — which the analytics
     * screen reports as missing rather than as zero.
     */
    unitCostMinor: integer('unit_cost_minor'),
    /** What buying one NEW costs, minor units — the benchmark "against buying
     *  new" is measured against. Live rather than snapshotted: it is a
     *  comparison against today's market, and the screen says so. */
    unitMarketCostMinor: integer('unit_market_cost_minor'),
    status: text('status').$type<'active' | 'paused'>().notNull().default('active'),
    /**
     * THE RESERVED EXTENSION POINT, deliberately empty in v1 — the zod schema
     * pins it to `{}`. A future condition (expiry, multipliers, tiered rates)
     * lands as a widened schema plus an interpreter and NO migration.
     */
    conditions: jsonb('conditions').$type<Record<string, never>>().notNull().default({}),
    /**
     * True ONLY for rows migration 0011 installed. The "Seeded preset" chip in
     * the UI derives from this and from nothing else: deriving it by matching the
     * preset's key or name is the one thing the naming discipline forbids.
     */
    seeded: boolean('seeded').notNull().default(false),
    /** CAS, same as `posts.revision`. `revision === 1` is also how the Overview
     * checklist recognises a preset nobody has reviewed yet. */
    revision: integer('revision').notNull().default(1),
    createdAt: epochMs('created_at').notNull(),
    updatedAt: epochMs('updated_at').notNull(),
    /** `ON DELETE SET NULL` in the migration: removing the account that created a
     * program must not remove the rules the business awards points under. */
    createdBy: uuid('created_by'),
  },
  (t) => [
    uniqueIndex('marketing_programs_key_uq').on(t.key),
    check(
      'marketing_programs_key_ck',
      sql`${t.key} <> '' AND ${t.key} = lower(${t.key}) AND ${t.key} ~ '^[a-z0-9][a-z0-9_-]*$'`,
    ),
    check('marketing_programs_kind_ck', sql`${t.kind} IN ('unit_return','adhoc')`),
    check('marketing_programs_name_ck', sql`${t.name} <> '' AND ${t.name} = btrim(${t.name})`),
    check(
      'marketing_programs_points_labels_ck',
      sql`${t.pointsLabelSingular} <> '' AND ${t.pointsLabelPlural} <> ''`,
    ),
    check(
      'marketing_programs_min_units_ck',
      sql`${t.minUnitsPerReturn} IS NULL OR ${t.minUnitsPerReturn} > 0`,
    ),
    check(
      'marketing_programs_points_per_unit_ck',
      sql`${t.pointsPerUnit} IS NULL OR ${t.pointsPerUnit} > 0`,
    ),
    /* `>= 0` and not `> 0`, unlike the points rate above: a programme that
     * pays nothing in money is a real arrangement (the reward is the points),
     * while a programme that awards zero points is a programme that does
     * nothing at all. */
    check(
      'marketing_programs_unit_cost_ck',
      sql`${t.unitCostMinor} IS NULL OR ${t.unitCostMinor} >= 0`,
    ),
    check(
      'marketing_programs_unit_market_cost_ck',
      sql`${t.unitMarketCostMinor} IS NULL OR ${t.unitMarketCostMinor} >= 0`,
    ),
    /* A `unit_return` program with no rate is a program the inspect statement
     * cannot price; an `adhoc` program with a minimum is a rule nothing reads. */
    check(
      'marketing_programs_kind_fields_ck',
      sql`(${t.kind} = 'unit_return') = (${t.unitLabelSingular} IS NOT NULL
           AND ${t.unitLabelPlural} IS NOT NULL AND ${t.minUnitsPerReturn} IS NOT NULL
           AND ${t.pointsPerUnit} IS NOT NULL)`,
    ),
    check('marketing_programs_status_ck', sql`${t.status} IN ('active','paused')`),
    check('marketing_programs_revision_ck', sql`${t.revision} > 0`),
  ],
);

// ------------------------------------------------------------------- settings

/**
 * The cross-program layer, as a CHECK-pinned singleton (`id = 'main'`).
 *
 * Redemption economics are an INTEGER RATIONAL —
 * `redemptionRatePoints` points are worth `redemptionRateMinor` minor units —
 * converted through `shared/commerce/money.ts` `scale()`, never a float. And
 * `redemption_enabled` cannot be true while the money side is zero: the seed
 * ships disabled at a placeholder rate, so a forgotten review costs copy rather
 * than discounting every cart to nothing.
 */
export const marketingSettings = pgTable(
  'marketing_settings',
  {
    id: text('id').primaryKey(),
    pointsLabelSingular: text('points_label_singular').notNull(),
    pointsLabelPlural: text('points_label_plural').notNull(),
    redemptionEnabled: boolean('redemption_enabled').notNull().default(false),
    redemptionRatePoints: integer('redemption_rate_points').notNull(),
    redemptionRateMinor: integer('redemption_rate_minor').notNull(),
    redemptionCurrency: text('redemption_currency').notNull(),
    minRedeemPoints: integer('min_redeem_points').notNull().default(0),
    /** Basis points of a cart that points may pay for. 10000 = all of it. */
    maxRedeemBps: integer('max_redeem_bps').notNull().default(10000),
    /** `ON DELETE SET NULL` in the migration: a dangling pointer would be a 500
     * on every intake, while NULL is a state the route already answers with
     * `409 program_paused`. */
    defaultReturnProgramId: text('default_return_program_id'),
    revision: integer('revision').notNull().default(1),
    updatedAt: epochMs('updated_at').notNull(),
    updatedBy: uuid('updated_by'),
  },
  (t) => [
    check('marketing_settings_id_ck', sql`${t.id} = 'main'`),
    check(
      'marketing_settings_points_labels_ck',
      sql`${t.pointsLabelSingular} <> '' AND ${t.pointsLabelPlural} <> ''`,
    ),
    /* Zero points-per-anything is a division by zero in `quote()`. */
    check('marketing_settings_rate_points_ck', sql`${t.redemptionRatePoints} > 0`),
    check('marketing_settings_rate_minor_ck', sql`${t.redemptionRateMinor} >= 0`),
    check(
      'marketing_settings_enabled_rate_ck',
      sql`NOT ${t.redemptionEnabled} OR ${t.redemptionRateMinor} > 0`,
    ),
    check('marketing_settings_currency_ck', sql`${t.redemptionCurrency} ~ '^[A-Z]{3}$'`),
    check('marketing_settings_min_redeem_ck', sql`${t.minRedeemPoints} >= 0`),
    check('marketing_settings_max_bps_ck', sql`${t.maxRedeemBps} BETWEEN 1 AND 10000`),
    check('marketing_settings_revision_ck', sql`${t.revision} > 0`),
  ],
);

// -------------------------------------------------------------- service areas

/**
 * A place a van goes — and the reason the rewards programme is honest about
 * where it works.
 *
 * A return comes back only because a driver fetches it, so the programme
 * operates where there are drivers. THE MODEL IS NATIONAL AND ONLY THE DATA IS
 * ONE CITY: an area is a name in a region with an active flag, every area
 * outside the served region ships INACTIVE, and expanding is an owner switching
 * rows on rather than a migration. Nothing in this file, the routes or the
 * screens may name the city that is served today — both grep guards fail on it,
 * because the served set is editable and anything that matched on the place
 * would be wrong the first time a district was switched off.
 *
 * `key` IS THE STABLE HANDLE AND `name` IS WHAT PEOPLE READ. The shipped dataset
 * has real errors in it, and the fix is a rename on the Areas screen rather than
 * an edit to a migration that has already run — so the name moves, the key does
 * not, and `seeded` keeps meaning "this row was not typed by a person" across
 * any number of renames.
 */
export const marketingServiceAreas = pgTable(
  'marketing_service_areas',
  {
    id: text('id').primaryKey(),
    key: text('key').notNull(),
    /** The state. Areas are grouped by it on the Areas screen, and the switcher
     *  groups by it only when more than one region has a served area. */
    region: text('region').notNull(),
    name: text('name').notNull(),
    /**
     * Lowercase spellings a person might type — `wuse 2`, `cbd`. The resolver
     * folds case and punctuation out of `name` too, so this holds only the OTHER
     * spellings and never a second copy of the name.
     */
    aliases: text('aliases').array().notNull().default([]),
    /** OFF BY DEFAULT. The failure mode of a forgotten flag is then "we do not
     *  serve there" rather than "we promised a van we cannot send". */
    active: boolean('active').notNull().default(false),
    /** True only for rows migration 0012 installed. Renaming one keeps it true —
     *  it only ever meant "this row did not come from a person". */
    seeded: boolean('seeded').notNull().default(false),
    /**
     * WHAT A PICKUP FROM THIS DISTRICT NORMALLY COSTS, minor units, per line
     * (0920). Four independent standards; NULL means "we have no standard for
     * that line here", not zero.
     *
     * RESOLVED AT READ TIME AND NEVER COPIED ONTO A RETURN, deliberately —
     * unlike `pointsPerUnitSnapshot`, which is a promise made to a customer
     * and must never move. A transport standard is an estimate nobody was
     * promised: correcting one should improve every estimate leaning on it
     * rather than leave stale copies behind, and a copy on the row would be
     * indistinguishable from a figure a person actually typed.
     */
    stdTransportMinor: integer('std_transport_minor'),
    stdLocalMinor: integer('std_local_minor'),
    stdDriverMinor: integer('std_driver_minor'),
    stdFeesMinor: integer('std_fees_minor'),
    sortOrder: integer('sort_order').notNull().default(0),
    revision: integer('revision').notNull().default(1),
    createdAt: epochMs('created_at').notNull(),
    updatedAt: epochMs('updated_at').notNull(),
  },
  (t) => [
    uniqueIndex('marketing_service_areas_key_uq').on(t.key),
    index('marketing_service_areas_region_idx').on(t.region, t.active, t.sortOrder),
    check(
      'marketing_service_areas_key_ck',
      sql`${t.key} <> '' AND ${t.key} = lower(${t.key}) AND ${t.key} ~ '^[a-z0-9][a-z0-9_-]*$'`,
    ),
    check(
      'marketing_service_areas_region_ck',
      sql`${t.region} <> '' AND ${t.region} = btrim(${t.region})`,
    ),
    check('marketing_service_areas_name_ck', sql`${t.name} <> '' AND ${t.name} = btrim(${t.name})`),
    /* The array's own text form, because a CHECK may not contain a subquery and
     * `unnest` in one is a subquery. An element with a capital in it is the only
     * way the rendered literal can differ from its own `lower()`. */
    check(
      'marketing_service_areas_aliases_ck',
      sql`${t.aliases}::text = lower(${t.aliases}::text)
          AND array_position(${t.aliases}, '') IS NULL
          AND array_position(${t.aliases}, NULL) IS NULL`,
    ),
    check('marketing_service_areas_sort_order_ck', sql`${t.sortOrder} >= 0`),
    /* ONE CHECK OVER FOUR COLUMNS rather than four checks: they say the same
     * thing about the same idea, and a refusal that names
     * `..._std_costs_ck` tells a reader everything the four separate names
     * would have. */
    check(
      'marketing_service_areas_std_costs_ck',
      sql`(${t.stdTransportMinor} IS NULL OR ${t.stdTransportMinor} >= 0)
          AND (${t.stdLocalMinor} IS NULL OR ${t.stdLocalMinor} >= 0)
          AND (${t.stdDriverMinor} IS NULL OR ${t.stdDriverMinor} >= 0)
          AND (${t.stdFeesMinor} IS NULL OR ${t.stdFeesMinor} >= 0)`,
    ),
    check('marketing_service_areas_revision_ck', sql`${t.revision} > 0`),
    /*
     * NOTE: `marketing_service_areas_region_name_uq` — UNIQUE over
     * `(region, lower(name))` — is an EXPRESSION index, which drizzle-kit cannot
     * model any more than it can a partial one. It lives only in migration 0012,
     * and `schema.test.ts` asserts the REFUSAL rather than the name: an index
     * that exists without the `lower()` would let one region hold "Utako" and
     * "utako" as two boards.
     */
  ],
);

// ------------------------------------------------------------ return requests

/**
 * The row the whole lifecycle moves through.
 *
 * `pointsPerUnitSnapshot` IS COPIED AT CREATION AND NEVER RE-READ THROUGH THE FK.
 * A customer told "ten a unit" on Monday is awarded ten a unit on Friday even if
 * the shop repriced on Wednesday; repricing mid-flight is done by cancelling and
 * recreating, and the timeline records both halves.
 *
 * There is deliberately NO `accepted + rejected = declared` constraint: the
 * customer says six, the driver comes back with five, and a database that refuses
 * to record that forces staff to lie to it. What IS pinned is the money —
 * `marketing_return_requests_award_ck`.
 */
export const marketingReturnRequests = pgTable(
  'marketing_return_requests',
  {
    id: text('id').primaryKey(),
    programId: text('program_id').notNull(),
    /** The shop's id when there is one. Guest checkout is the default path, so
     * `customerEmail` is what everything actually keys on. No FK — it is another
     * subsystem's id (spec D10). */
    customerId: text('customer_id'),
    customerEmail: text('customer_email').notNull(),
    customerName: text('customer_name'),
    customerPhone: text('customer_phone'),
    pickupAddress: text('pickup_address'),
    /**
     * WHICH BOARD THIS RETURN IS ON. NULL means out of area — a legal state (a
     * phone-in from out of town) and an unrewardable one.
     *
     * A REAL FOREIGN KEY, unlike `customerId` two lines up: that is the shop's
     * id and this is marketing's own row in marketing's own table, which the
     * switcher's counts join against on every read. Declared in migration 0012
     * with no `ON DELETE`, so an area that has ever held a return cannot be
     * deleted — switching it off is the retirement.
     */
    serviceAreaId: text('service_area_id'),
    qtyDeclared: integer('qty_declared').notNull(),
    qtyAccepted: integer('qty_accepted'),
    qtyRejected: integer('qty_rejected'),
    pointsPerUnitSnapshot: integer('points_per_unit_snapshot').notNull(),
    pointsAwarded: integer('points_awarded'),
    /**
     * The MONEY rate this return is costed at, copied from the programme at
     * creation (0920) — the same snapshot discipline as
     * `pointsPerUnitSnapshot` one line up, and for the same reason.
     *
     * NULLABLE, unlike the points snapshot, and the reader falls back to the
     * programme's current rate. That is what let 0920 ship with no backfill:
     * every return that predates the column prices at whatever the owner
     * types first, which is the only honest answer available for it.
     */
    unitCostMinorSnapshot: integer('unit_cost_minor_snapshot'),
    /**
     * WHAT THIS PICKUP COST US, minor units, four named lines (0920). Each is
     * independent and each is optional: a pickup recorded with only a
     * transport figure is an ordinary record, not a half-filled form.
     *
     * NULL AND ZERO ARE DIFFERENT AND BOTH ARE REAL. Zero is a person saying
     * "our van was going anyway, this leg cost nothing". NULL is nobody having
     * written it down, and the reader substitutes the district's standard for
     * it — which is what lets the analytics screen count how much of its own
     * headline is estimated.
     */
    costTransportMinor: integer('cost_transport_minor'),
    costLocalMinor: integer('cost_local_minor'),
    costDriverMinor: integer('cost_driver_minor'),
    costFeesMinor: integer('cost_fees_minor'),
    /** Why this pickup cost what it did — "second trip, first driver broke
     *  down". NULL when nobody wrote one; never `''`, like every other
     *  optional sentence in this subsystem. */
    costNote: text('cost_note'),
    rejectedReason: text('rejected_reason'),
    cancelReason: text('cancel_reason'),
    source: text('source').$type<'customer' | 'admin'>().notNull(),
    status: text('status')
      .$type<
        'requested' | 'scheduled' | 'collected' | 'received' | 'awarded' | 'rejected' | 'cancelled'
      >()
      .notNull()
      .default('requested'),
    pickupScheduledAt: epochMs('pickup_scheduled_at'),
    driverName: text('driver_name'),
    driverPhone: text('driver_phone'),
    scheduledAt: epochMs('scheduled_at'),
    collectedAt: epochMs('collected_at'),
    receivedAt: epochMs('received_at'),
    closedAt: epochMs('closed_at'),
    revision: integer('revision').notNull().default(1),
    createdAt: epochMs('created_at').notNull(),
    updatedAt: epochMs('updated_at').notNull(),
  },
  (t) => [
    index('marketing_return_requests_keyset_idx').on(
      t.status,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    check(
      'marketing_return_requests_email_ck',
      sql`${t.customerEmail} <> '' AND ${t.customerEmail} = lower(${t.customerEmail})`,
    ),
    check('marketing_return_requests_qty_declared_ck', sql`${t.qtyDeclared} > 0`),
    check(
      'marketing_return_requests_qty_counts_ck',
      sql`(${t.qtyAccepted} IS NULL OR ${t.qtyAccepted} >= 0)
          AND (${t.qtyRejected} IS NULL OR ${t.qtyRejected} >= 0)`,
    ),
    check('marketing_return_requests_points_snapshot_ck', sql`${t.pointsPerUnitSnapshot} > 0`),
    check(
      'marketing_return_requests_unit_cost_ck',
      sql`${t.unitCostMinorSnapshot} IS NULL OR ${t.unitCostMinorSnapshot} >= 0`,
    ),
    check(
      'marketing_return_requests_costs_ck',
      sql`(${t.costTransportMinor} IS NULL OR ${t.costTransportMinor} >= 0)
          AND (${t.costLocalMinor} IS NULL OR ${t.costLocalMinor} >= 0)
          AND (${t.costDriverMinor} IS NULL OR ${t.costDriverMinor} >= 0)
          AND (${t.costFeesMinor} IS NULL OR ${t.costFeesMinor} >= 0)`,
    ),
    check(
      'marketing_return_requests_cost_note_ck',
      sql`${t.costNote} IS NULL OR ${t.costNote} <> ''`,
    ),
    check(
      'marketing_return_requests_points_awarded_ck',
      sql`${t.pointsAwarded} IS NULL OR ${t.pointsAwarded} >= 0`,
    ),
    check('marketing_return_requests_source_ck', sql`${t.source} IN ('customer','admin')`),
    check(
      'marketing_return_requests_status_ck',
      sql`${t.status} IN ('requested','scheduled','collected','received',
                          'awarded','rejected','cancelled')`,
    ),
    /* The award arithmetic, in the database — so an edit to the inspect statement
     * cannot pay a number nobody can reconstruct from the row. */
    check(
      'marketing_return_requests_award_ck',
      sql`${t.status} <> 'awarded'
          OR (${t.qtyAccepted} >= 1 AND ${t.qtyRejected} IS NOT NULL
              AND ${t.pointsAwarded} = ${t.qtyAccepted} * ${t.pointsPerUnitSnapshot})`,
    ),
    /*
     * THE SERVICE-AREA GATE'S TEETH (migration 0012). Every other layer that
     * keeps an unserved address from earning is code — the picker, the intake
     * route's 409, a board with nowhere to put it — and code is edited. This is
     * what makes "outside the served set cannot earn" true with all of them
     * deleted. It does not block `rejected` or `cancelled`: an out-of-area
     * return must still be closable, with a reason.
     */
    check(
      'marketing_return_requests_area_award_ck',
      sql`${t.status} <> 'awarded' OR ${t.serviceAreaId} IS NOT NULL`,
    ),
    check('marketing_return_requests_revision_ck', sql`${t.revision} > 0`),
    /* NOTE: `marketing_return_requests_area_idx` — `(service_area_id, status,
     * created_at DESC, id DESC)`, the board's read — is in migration 0012. */
    /*
     * NOTE: `marketing_return_requests_open_uq` — UNIQUE `(customer_email)`
     * WHERE the status is one of the four live ones — is PARTIAL, and drizzle-kit
     * cannot express the predicate any more than it can express
     * `shop_reservations_sweep_idx`'s. It lives only in migration 0011, and
     * `schema.test.ts` asserts both that it is applied and that a second open
     * return is actually refused: an index that exists but is not partial would
     * pass a name check and forbid a customer from ever returning twice.
     */
  ],
);

// ------------------------------------------------------------ timeline events

/**
 * Append-only history. `data` carries the `inspected` event's counts AND the four
 * label values as they read at that instant, so a rename changes the future and
 * never the history (spec D2d).
 */
export const marketingReturnEvents = pgTable(
  'marketing_return_events',
  {
    id: text('id').primaryKey(),
    requestId: text('request_id').notNull(),
    type: text('type')
      .$type<
        | 'requested'
        | 'scheduled'
        | 'collected'
        | 'received'
        | 'inspected'
        | 'rejected'
        | 'cancelled'
        | 'note'
        /** What this pickup cost us was written down or corrected (0920). A
         *  transport invoice that arrives three weeks late is an edit somebody
         *  will need to explain, so it goes in the history like every other
         *  change to the row. */
        | 'costed'
      >()
      .notNull(),
    actorType: text('actor_type').$type<'admin' | 'customer' | 'system'>().notNull(),
    /** TEXT, no FK to `users` — the same choice `shop_order_events` made: an FK
     * would make a return's history unwritable the day an account is removed. */
    actorId: text('actor_id'),
    note: text('note'),
    data: jsonb('data').$type<Record<string, unknown>>(),
    occurredAt: epochMs('occurred_at').notNull(),
  },
  (t) => [
    index('marketing_return_events_request_idx').on(t.requestId, t.occurredAt, t.id),
    check(
      'marketing_return_events_type_ck',
      sql`${t.type} IN ('requested','scheduled','collected','received',
                        'inspected','rejected','cancelled','note','costed')`,
    ),
    check(
      'marketing_return_events_actor_ck',
      sql`${t.actorType} IN ('admin','customer','system')`,
    ),
  ],
);

// --------------------------------------------------------------------- ledger

/**
 * Append-only, and the only explanation of any balance.
 *
 * `balanceAfter` is recorded on every row because the statement that writes it
 * already knows it — the balance CTE returns the new value and the ledger INSERT
 * selects from that CTE. Without it, rendering "120 → 180" needs a window
 * function over a customer's whole history on every page.
 *
 * `reason` IS RENDER-FINAL AT WRITE TIME, never a template resolved later: the
 * words a customer is shown for a March award must still read as they did in
 * March after the shop renames the programme in June.
 *
 * IT IS NULLABLE SINCE MIGRATION 0840 (owner's instruction, 2026-09-03): a
 * manual adjustment may be saved with nothing typed. The CHECK below stays and
 * still refuses the empty string, so blank has exactly one spelling.
 */
export const marketingLedger = pgTable(
  'marketing_ledger',
  {
    id: text('id').primaryKey(),
    customerEmail: text('customer_email').notNull(),
    customerId: text('customer_id'),
    /** Nullable — a manual adjustment belongs to no program. */
    programId: text('program_id'),
    kind: text('kind')
      .$type<
        | 'return_award'
        | 'manual'
        | 'redemption'
        | 'redemption_release'
        | 'promotion_reward'
        | 'promotion_reversal'
      >()
      .notNull(),
    delta: integer('delta').notNull(),
    balanceAfter: integer('balance_after').notNull(),
    reason: text('reason'),
    returnRequestId: text('return_request_id'),
    /** The shop's order id. TEXT, no FK. */
    orderId: text('order_id'),
    /** Which promotion minted a `promotion_reward` / `promotion_reversal`. NULL on
     *  every other kind. This is what D14's "one wallet, sources tagged" means in
     *  practice: the customer reads ONE balance while a report can still separate
     *  points paid for recycling from points spent on marketing. */
    promotionId: text('promotion_id'),
    actorType: text('actor_type').$type<'admin' | 'customer' | 'system'>().notNull(),
    actorId: text('actor_id'),
    createdAt: epochMs('created_at').notNull(),
  },
  (t) => [
    index('marketing_ledger_customer_idx').on(
      t.customerEmail,
      t.createdAt.desc(),
      t.id.desc(),
    ),
    check(
      'marketing_ledger_email_ck',
      sql`${t.customerEmail} <> '' AND ${t.customerEmail} = lower(${t.customerEmail})`,
    ),
    check(
      'marketing_ledger_kind_ck',
      sql`${t.kind} IN ('return_award','manual','redemption','redemption_release','promotion_reward','promotion_reversal')`,
    ),
    check('marketing_ledger_delta_ck', sql`${t.delta} <> 0`),
    check('marketing_ledger_balance_after_ck', sql`${t.balanceAfter} >= 0`),
    check('marketing_ledger_reason_ck', sql`${t.reason} <> ''`),
    check('marketing_ledger_actor_ck', sql`${t.actorType} IN ('admin','customer','system')`),
    /* Each kind, coupled to the columns that make it auditable. */
    /*
     * AN IMPLICATION, NOT AN EQUALITY — relaxed by migration 0012 so the
     * inspection's optional bonus can be a `manual` row that says WHICH return
     * earned it. The half that mattered is kept: an award still cannot exist
     * without a return. The bonus is a second row rather than a bigger award
     * because `marketing_return_requests_award_ck` pins the award to exactly
     * quantity times rate, and that equality is what makes the arithmetic
     * unforgeable.
     */
    check(
      'marketing_ledger_award_link_ck',
      sql`${t.kind} <> 'return_award' OR ${t.returnRequestId} IS NOT NULL`,
    ),
    check(
      'marketing_ledger_order_link_ck',
      sql`${t.kind} NOT IN ('redemption','redemption_release') OR ${t.orderId} IS NOT NULL`,
    ),
    check(
      'marketing_ledger_award_sign_ck',
      sql`${t.kind} <> 'return_award' OR (${t.delta} > 0 AND ${t.programId} IS NOT NULL)`,
    ),
    check('marketing_ledger_redemption_sign_ck', sql`${t.kind} <> 'redemption' OR ${t.delta} < 0`),
    check(
      'marketing_ledger_release_sign_ck',
      sql`${t.kind} <> 'redemption_release' OR ${t.delta} > 0`,
    ),
    /* A promotion reward is minted against an order and names the promotion that
     * owed it, and the reversal that follows a refund carries both too — a debit
     * whose origin cannot be traced back to the credit it cancels is the kind of
     * ledger line an auditor spends an afternoon on. */
    check(
      'marketing_ledger_promotion_link_ck',
      sql`${t.kind} NOT IN ('promotion_reward','promotion_reversal') OR (${t.promotionId} IS NOT NULL AND ${t.orderId} IS NOT NULL)`,
    ),
    check(
      'marketing_ledger_promotion_sign_ck',
      sql`${t.kind} <> 'promotion_reward' OR ${t.delta} > 0`,
    ),
    check(
      'marketing_ledger_reversal_sign_ck',
      sql`${t.kind} <> 'promotion_reversal' OR ${t.delta} < 0`,
    ),
    check(
      'marketing_ledger_promotion_program_ck',
      sql`${t.kind} NOT IN ('promotion_reward','promotion_reversal') OR ${t.programId} IS NULL`,
    ),
    /*
     * NOTE: the three IDEMPOTENCY indexes — `marketing_ledger_award_uq`
     * (`WHERE kind = 'return_award'`), `marketing_ledger_redemption_uq` and
     * `marketing_ledger_release_uq` (both `WHERE kind = …` over `order_id`) — are
     * PARTIAL and live only in migration 0011. They are the reason awarding one
     * return twice is a 23505 with every application guard deleted, so
     * `schema.test.ts` asserts the refusal itself and not merely the names.
     *
     * `marketing_ledger_bonus_uq` — `(return_request_id) WHERE kind = 'manual'
     * AND return_request_id IS NOT NULL` — is the fourth, added by 0012. A bonus
     * is money minted by hand, which is if anything the more attractive thing to
     * replay, so it gets the same structural refusal an award has.
     */
  ],
);

// ------------------------------------------------------------------- balances

/**
 * The O(1) counter, maintained in the SAME statement as every ledger insert.
 *
 * `SUM(delta)` would be correct, would get slower forever, and — the half that
 * matters — cannot be made safe against concurrent debits. The debit is
 * `UPDATE … SET balance = balance - $x WHERE customer_email = $e AND balance >= $x`
 * with the ledger INSERT selecting FROM that CTE, so the loser of a race updates
 * zero rows and inserts nothing. `CHECK (balance >= 0)` is the backstop that
 * makes a future debit written without that predicate fail loudly.
 *
 * `lifetimeEarned` counts credits only and is not derivable from `balance`: a
 * customer who earned 500 and spent 500 must read as loyal, not as a stranger.
 */
export const marketingBalances = pgTable(
  'marketing_balances',
  {
    customerEmail: text('customer_email').primaryKey(),
    customerId: text('customer_id'),
    balance: integer('balance').notNull(),
    lifetimeEarned: integer('lifetime_earned').notNull().default(0),
    updatedAt: epochMs('updated_at').notNull(),
  },
  (t) => [
    check(
      'marketing_balances_email_ck',
      sql`${t.customerEmail} <> '' AND ${t.customerEmail} = lower(${t.customerEmail})`,
    ),
    check('marketing_balances_balance_ck', sql`${t.balance} >= 0`),
    check('marketing_balances_lifetime_ck', sql`${t.lifetimeEarned} >= 0`),
  ],
);

// --------------------------------------------------------------- email intents

/**
 * The notification outbox, copied end to end from `shop_order_email_intents`.
 *
 * The intent is written in the SAME statement as the transition that owes it, and
 * delivery happens later from a sweeper: an inspection that genuinely happened
 * must not be rolled back because a mail provider was down, and warehouse staff
 * must not wait on SMTP with a customer in front of them.
 *
 * `subject`/`text`/`html` are PRE-RENDERED from the labels as they read at that
 * instant — the same snapshot rule `email_broadcasts` follows, because the
 * recipient keeps the message forever.
 */
export const marketingEmailIntents = pgTable(
  'marketing_email_intents',
  {
    id: text('id').primaryKey(),
    kind: text('kind').$type<'return_awarded' | 'return_rejected' | 'promotion_letter'>().notNull(),
    /** NULLABLE since migration 1520: a promotion letter is about a programme, not a
     *  return, and `marketing_email_intents_subject_ck` makes exactly one of the two
     *  owner columns non-NULL per kind. */
    returnRequestId: text('return_request_id'),
    promotionId: text('promotion_id'),
    /** `'<kind>:<request_id>'`. The insert is `ON CONFLICT DO NOTHING`, so this
     * is what turns a replayed inspect into a no-op rather than a second mail. */
    dedupeKey: text('dedupe_key').notNull(),
    toEmail: text('to_email').notNull(),
    subject: text('subject').notNull(),
    /** A legal column name, used verbatim so the API field, the TypeScript field
     * and the column are one word in all three places — `email_templates` made
     * the same call. Quoted in the migration's CHECK, where it reads as a type. */
    text: text('text').notNull(),
    html: text('html').notNull(),
    /** The CAS column. Two sweeps both read `attempts = n`, both try
     * `SET attempts = n + 1 WHERE attempts = n`, and exactly one matches. */
    attempts: integer('attempts').notNull().default(0),
    lastError: text('last_error'),
    sentAt: epochMs('sent_at'),
    createdAt: epochMs('created_at').notNull(),
  },
  (t) => [
    uniqueIndex('marketing_email_intents_dedupe_uq').on(t.dedupeKey),
    check(
      'marketing_email_intents_kind_ck',
      sql`${t.kind} IN ('return_awarded','return_rejected','promotion_letter')`,
    ),
    check(
      'marketing_email_intents_subject_ck',
      sql`(${t.kind} IN ('return_awarded','return_rejected') AND ${t.returnRequestId} IS NOT NULL AND ${t.promotionId} IS NULL)
        OR (${t.kind} = 'promotion_letter' AND ${t.promotionId} IS NOT NULL AND ${t.returnRequestId} IS NULL)`,
    ),
    check(
      'marketing_email_intents_bodies_ck',
      sql`${t.toEmail} <> '' AND ${t.subject} <> '' AND ${t.text} <> '' AND ${t.html} <> ''`,
    ),
    check('marketing_email_intents_attempts_ck', sql`${t.attempts} >= 0`),
    /*
     * NOTE: `marketing_email_intents_pending_idx` is PARTIAL
     * (`WHERE sent_at IS NULL`) and drizzle-kit cannot express it, exactly like
     * `email_broadcast_recipients_drain_idx`. It lives only in migration 0011 —
     * after a year of awards the unsent rows are a vanishing fraction, and a full
     * index would carry every delivered row forever for a predicate that never
     * selects one.
     */
  ],
);

// -------------------------------------------------------------------- banners

/**
 * The only thing in this subsystem the public internet reads.
 *
 * Scheduling is a WHERE CLAUSE AT READ TIME, not a job — both Hobby cron slots
 * are already spent, and a banner has to start and stop on the second it was told
 * to. `shared/marketing/banners.ts#deriveBannerStatus` is the client-side twin of
 * that predicate, and a parity test feeds both the same fixtures.
 *
 * There is NO delete: `archived` is the third status, because a banner that ran is
 * a record of what the shop said in public.
 */
export const marketingBanners = pgTable(
  'marketing_banners',
  {
    id: text('id').primaryKey(),
    title: text('title').notNull(),
    body: text('body').notNull().default(''),
    ctaText: text('cta_text'),
    ctaUrl: text('cta_url'),
    placement: text('placement').$type<'top_bar' | 'popup' | 'section'>().notNull(),
    status: text('status').$type<'draft' | 'live' | 'archived'>().notNull().default('draft'),
    startsAt: epochMs('starts_at'),
    endsAt: epochMs('ends_at'),
    priority: integer('priority').notNull().default(0),
    audienceId: text('audience_id'),
    imageId: text('image_id'),
    promotionId: text('promotion_id'),
    popup: jsonb('popup').notNull().default(sql`'{}'::jsonb`),
    revision: integer('revision').notNull().default(1),
    createdAt: epochMs('created_at').notNull(),
    updatedAt: epochMs('updated_at').notNull(),
    createdBy: uuid('created_by'),
  },
  (t) => [
    index('marketing_banners_live_idx').on(t.status, t.placement, t.priority.desc()),
    check('marketing_banners_title_ck', sql`${t.title} <> '' AND ${t.title} = btrim(${t.title})`),
    /* A SECURITY constraint, not tidiness: this table is served by a cookieless
     * public endpoint and rendered on the storefront, so a `javascript:`
     * destination here is stored XSS with a publish button in front of it. */
    check(
      'marketing_banners_cta_url_ck',
      sql`${t.ctaUrl} IS NULL OR ${t.ctaUrl} ~ '^(https?://|/)'`,
    ),
    check(
      'marketing_banners_cta_pair_ck',
      sql`(${t.ctaText} IS NULL) = (${t.ctaUrl} IS NULL)`,
    ),
    check('marketing_banners_placement_ck', sql`${t.placement} IN ('top_bar','popup','section')`),
    check('marketing_banners_status_ck', sql`${t.status} IN ('draft','live','archived')`),
    /* An inverted window can never satisfy the read-time predicate, and a banner
     * that can never show looks exactly like one that has not started yet. */
    check(
      'marketing_banners_window_ck',
      sql`${t.startsAt} IS NULL OR ${t.endsAt} IS NULL OR ${t.endsAt} > ${t.startsAt}`,
    ),
    check('marketing_banners_revision_ck', sql`${t.revision} > 0`),
  ],
);

// ---------------------------------------------------------------- audiences

export const AUDIENCE_KINDS = [
  'everyone',
  'signed_in',
  'signed_in_not_educator',
  'subscribed',
  'not_subscribed',
  'has_basket',
  'has_ordered',
  /* Migration 1500. The retention rule the other seven cannot express: an open
   * basket AND no paid order anywhere, which `has_basket` alone would widen to
   * every returning customer sitting on a half-built order. */
  'has_basket_not_ordered',
] as const;

export type AudienceKind = (typeof AUDIENCE_KINDS)[number];

export const marketingAudiences = pgTable(
  'marketing_audiences',
  {
    id: text('id').primaryKey(),
    name: text('name').notNull(),
    kind: text('kind').$type<AudienceKind>().notNull(),
    revision: integer('revision').notNull().default(1),
    createdAt: epochMs('created_at').notNull(),
    updatedAt: epochMs('updated_at').notNull(),
    createdBy: uuid('created_by'),
  },
  (t) => [
    check('marketing_audiences_name_ck', sql`${t.name} <> '' AND ${t.name} = btrim(${t.name})`),
    check(
      'marketing_audiences_kind_ck',
      sql`${t.kind} IN ('everyone','signed_in','signed_in_not_educator','subscribed','not_subscribed','has_basket','has_ordered','has_basket_not_ordered')`,
    ),
    check('marketing_audiences_revision_ck', sql`${t.revision} > 0`),
  ],
);

export const marketingAudienceMembers = pgTable(
  'marketing_audience_members',
  {
    audienceId: text('audience_id').notNull(),
    email: text('email').notNull(),
    createdAt: epochMs('created_at').notNull(),
    createdBy: uuid('created_by'),
  },
  (t) => [
    primaryKey({ name: 'marketing_audience_members_pkey', columns: [t.audienceId, t.email] }),
    index('marketing_audience_members_email_idx').on(t.email),
    check('marketing_audience_members_email_ck', sql`${t.email} <> '' AND ${t.email} = lower(${t.email})`),
  ],
);

// ------------------------------------------------------------ discount codes

/**
 * The MODEL, which landed ahead of the surface that redeems it. `priceCart()` now
 * reads these rows at checkout and the order consumer maintains `redeemed_count`.
 * The table exists because the shape was knowable then and because adding columns
 * to a table with rows in it is a migration.
 */
export const marketingDiscountCodes = pgTable(
  'marketing_discount_codes',
  {
    id: text('id').primaryKey(),
    /** Uppercase at rest, uppercased by the route before validation. 'SUMMER'
     * and 'summer' as two rows is a customer typing one and being told it does
     * not exist. */
    code: text('code').notNull(),
    kind: text('kind').$type<'percent' | 'fixed_amount' | 'free_shipping' | 'combo'>().notNull(),
    percentBps: integer('percent_bps'),
    amountMinor: integer('amount_minor'),
    currency: text('currency'),
    shippingCapMinor: integer('shipping_cap_minor'),
    status: text('status').$type<'active' | 'disabled'>().notNull().default('active'),
    startsAt: epochMs('starts_at'),
    endsAt: epochMs('ends_at'),
    maxRedemptions: integer('max_redemptions'),
    redeemedCount: integer('redeemed_count').notNull().default(0),
    /** The promotion this code prices, when it belongs to one. TEXT, no FK, and
     *  deliberately NULLABLE: a bare campaign code is the majority of existing
     *  rows, and a NOT NULL here would have made the widening destructive. */
    promotionId: text('promotion_id'),
    /** `code` is typed by a shopper; `auto` is resolved by the server from a grant
     *  and is NEVER reachable by typing (spec D2). An `auto` row whose
     *  `promotion_id` is NULL is meaningless — nothing can resolve it — and
     *  `marketing_discount_codes_auto_link_ck` below is what stops that state
     *  being written. */
    applyMode: text('apply_mode').$type<'code' | 'auto' | 'choice'>().notNull().default('code'),
    /** Which basket lines the code may reduce (migration 1480). Two NAME lists
     *  rather than a third kind, and an EMPTY array means unrestricted — which is
     *  what every row written before the column existed already meant, so the
     *  migration backfills nothing and changes no existing answer. Names, because
     *  `shop_products.category` is denormalised `text` and `tags` a `text[]`; the
     *  managed category table from 0200 is a URL registry, not this. Read by
     *  `discounts/port.ts` into `DiscountScope`, which the totals engine applies per
     *  line. */
    scopeCategories: text('scope_categories')
      .array()
      .notNull()
      .default(sql`'{}'::text[]`),
    scopeTags: text('scope_tags').array().notNull().default(sql`'{}'::text[]`),
    /** Every setting of a combined discount (migration 1720). `shared/commerce/combo.ts` reads it. */
    combo: jsonb('combo').$type<ComboRule>(),
    note: text('note'),
    revision: integer('revision').notNull().default(1),
    createdAt: epochMs('created_at').notNull(),
    updatedAt: epochMs('updated_at').notNull(),
    createdBy: uuid('created_by'),
  },
  (t) => [
    uniqueIndex('marketing_discount_codes_code_uq').on(t.code),
    check(
      'marketing_discount_codes_code_ck',
      sql`${t.code} = upper(${t.code}) AND ${t.code} ~ '^[A-Z0-9][A-Z0-9_-]{2,31}$'`,
    ),
    check(
      'marketing_discount_codes_kind_ck',
      sql`${t.kind} IN ('percent','fixed_amount','free_shipping','combo')`,
    ),
    check(
      'marketing_discount_codes_combo_ck',
      sql`(${t.kind} = 'combo') = (${t.combo} IS NOT NULL)
          AND (${t.combo} IS NULL OR (jsonb_typeof(${t.combo}) = 'object' AND ${t.currency} IS NOT NULL))`,
    ),
    check(
      'marketing_discount_codes_shipping_cap_ck',
      sql`${t.shippingCapMinor} IS NULL OR ${t.shippingCapMinor} > 0`,
    ),
    check(
      'marketing_discount_codes_shipping_cap_kind_ck',
      sql`${t.shippingCapMinor} IS NULL OR ${t.kind} = 'free_shipping'`,
    ),
    check(
      'marketing_discount_codes_percent_ck',
      sql`${t.percentBps} IS NULL OR ${t.percentBps} BETWEEN 1 AND 10000`,
    ),
    check(
      'marketing_discount_codes_amount_ck',
      sql`${t.amountMinor} IS NULL OR ${t.amountMinor} > 0`,
    ),
    check(
      'marketing_discount_codes_currency_ck',
      sql`${t.currency} IS NULL OR ${t.currency} ~ '^[A-Z]{3}$'`,
    ),
    /* Each kind is priced from its own columns and only its own: a percent
     * discount carrying an amount is two answers to "how much off". */
    check(
      'marketing_discount_codes_kind_fields_ck',
      sql`((${t.kind} = 'percent') = (${t.percentBps} IS NOT NULL))
          AND ((${t.kind} = 'fixed_amount') = (${t.amountMinor} IS NOT NULL
                                               AND ${t.currency} IS NOT NULL))`,
    ),
    check('marketing_discount_codes_status_ck', sql`${t.status} IN ('active','disabled')`),
    check(
      'marketing_discount_codes_window_ck',
      sql`${t.startsAt} IS NULL OR ${t.endsAt} IS NULL OR ${t.endsAt} > ${t.startsAt}`,
    ),
    check(
      'marketing_discount_codes_max_redemptions_ck',
      sql`${t.maxRedemptions} IS NULL OR ${t.maxRedemptions} > 0`,
    ),
    check('marketing_discount_codes_redeemed_count_ck', sql`${t.redeemedCount} >= 0`),
    check('marketing_discount_codes_apply_mode_ck', sql`${t.applyMode} IN ('code','auto') OR (${t.applyMode} = 'choice' AND ${t.kind} = 'combo')`),
    /* A row becomes a promise the moment it is typed, so an `auto` code that
     * belongs to no promotion is a discount nothing can ever hand out. */
    check(
      'marketing_discount_codes_auto_link_ck',
      sql`${t.applyMode} = 'code' OR ${t.promotionId} IS NOT NULL OR ${t.kind} = 'combo'`,
    ),
    /* A bounded list of names, with no empty string and no NULL element. Twenty is
     * the ceiling 1480 chose and the admin's scope picker counts against, so the
     * form cannot offer what the row refuses; `''` would be a name that matches no
     * product, i.e. an unrestricted code that silently discounts nothing.
     * `array_position(…, NULL)` is the only test that sees a NULL element, because
     * `&&` and `= ANY` both ignore them. */
    check(
      'marketing_discount_codes_scope_categories_ck',
      sql`cardinality(${t.scopeCategories}) <= 20
          AND NOT (${t.scopeCategories} && ARRAY['']::text[])
          AND array_position(${t.scopeCategories}, NULL) IS NULL`,
    ),
    check(
      'marketing_discount_codes_scope_tags_ck',
      sql`cardinality(${t.scopeTags}) <= 20
          AND NOT (${t.scopeTags} && ARRAY['']::text[])
          AND array_position(${t.scopeTags}, NULL) IS NULL`,
    ),
    /* `free_shipping` reduces the delivery charge and reads no basket line, so a
     * scope on it is a promise nothing can honour. The database is the only place
     * this can be caught: a code is create-only, so a row that exists was never
     * edited into the combination and no UPDATE path has to refuse it. */
    check(
      'marketing_discount_codes_scope_kind_ck',
      sql`${t.kind} NOT IN ('free_shipping','combo')
          OR (${t.scopeCategories} = '{}'::text[] AND ${t.scopeTags} = '{}'::text[])`,
    ),
    check('marketing_discount_codes_revision_ck', sql`${t.revision} > 0`),
  ],
);

// --------------------------------------------------------------- promotions

/**
 * The campaign header — WHAT is being offered, to whom it may be handed out, and
 * what the introducer is owed.
 *
 * ════════════════════════════════════════════════════════════════════════════
 * ONE ROW PER PROGRAMME, INHERITED BY EVERY GRANT (spec D6). This is the table an
 * operator edits when they move the educator discount from 15% to 12%, and the
 * reason it can be a single row rather than one row per teacher is that the
 * ARITHMETIC lives on the discount code (`discount_code_id`) while the LIFECYCLE
 * lives on the grant. A promotion therefore owns no money column of its own
 * except the reward rate, and it is the one object here whose change must not
 * reach backwards: the redemption row and `frozen_totals` already recorded what
 * each order was actually given.
 *
 * `key` IS THE ONLY STABLE HANDLE, as with `marketing_programs`: nothing in code
 * matches on `name` (`no-hardcoded-labels.test.ts` greps for exactly that), and a
 * seeded template's identity is `key` + `seeded`, never a string a rename could
 * break.
 *
 * EVERY ENUM HERE HAS A CONSUMER (§2.1). Where a column offers three modes, a
 * phase of the build ships the code that honours each one; the admin picker is
 * generated from this file's arrays, so a mode with no reader cannot silently
 * appear as a choice.
 * ════════════════════════════════════════════════════════════════════════════
 */

export const PROMOTION_PURPOSES = ['campaign', 'educator', 'affiliate'] as const;
export type PromotionPurpose = (typeof PROMOTION_PURPOSES)[number];

export const PROMOTION_STATUSES = ['draft', 'active', 'paused', 'archived'] as const;
export type PromotionStatus = (typeof PROMOTION_STATUSES)[number];

/** How a grant comes to exist. Approval is IMPLIED by `apply` and is not stored
 *  separately, so the two cannot disagree about the same programme. */
export const PROMOTION_JOIN_MODES = ['auto', 'apply', 'staff'] as const;
export type PromotionJoinMode = (typeof PROMOTION_JOIN_MODES)[number];

export const PROMOTION_REAPPLY_POLICIES = ['free', 'cooldown_days', 'final_until_reopened'] as const;
export type PromotionReapplyPolicy = (typeof PROMOTION_REAPPLY_POLICIES)[number];

/** Which act credits an order: typing the code, a standing introduction, or either.
 *  spec D9 — the admin chooses, the model does not assume. */
export const PROMOTION_ATTRIBUTION_MODES = ['code', 'binding', 'both'] as const;
export type PromotionAttributionMode = (typeof PROMOTION_ATTRIBUTION_MODES)[number];

export const PROMOTION_REWARD_TYPES = ['none', 'points', 'cash'] as const;
export type PromotionRewardType = (typeof PROMOTION_REWARD_TYPES)[number];

export const PROMOTION_REWARD_MODES = ['percent_of_base', 'fixed_per_order'] as const;
export type PromotionRewardMode = (typeof PROMOTION_REWARD_MODES)[number];

export const PROMOTION_REWARD_TRIGGERS = [
  'at_capture',
  'at_fulfillment',
  'at_fulfillment_plus_days',
] as const;
export type PromotionRewardTrigger = (typeof PROMOTION_REWARD_TRIGGERS)[number];

export const marketingPromotions = pgTable(
  'marketing_promotions',
  {
    id: text('id').primaryKey(),
    key: text('key').notNull(),
    name: text('name').notNull(),
    description: text('description'),
    purpose: text('purpose').$type<PromotionPurpose>().notNull(),
    status: text('status').$type<PromotionStatus>().notNull().default('draft'),
    startsAt: epochMs('starts_at'),
    endsAt: epochMs('ends_at'),
    joinMode: text('join_mode').$type<PromotionJoinMode>().notNull().default('apply'),
    reapplyPolicy: text('reapply_policy')
      .$type<PromotionReapplyPolicy>()
      .notNull()
      .default('cooldown_days'),
    reapplyCooldownDays: integer('reapply_cooldown_days'),
    attributionMode: text('attribution_mode')
      .$type<PromotionAttributionMode>()
      .notNull()
      .default('code'),
    rewardType: text('reward_type').$type<PromotionRewardType>().notNull().default('none'),
    rewardMode: text('reward_mode').$type<PromotionRewardMode>(),
    rewardBps: integer('reward_bps'),
    rewardPoints: integer('reward_points'),
    rewardMinor: integer('reward_minor'),
    rewardCurrency: text('reward_currency'),
    rewardTrigger: text('reward_trigger')
      .$type<PromotionRewardTrigger>()
      .notNull()
      .default('at_fulfillment'),
    rewardDelayDays: integer('reward_delay_days'),
    discountCodeId: text('discount_code_id'),
    /** The row a member's PERSONAL code is copied from when one is minted, and the
     *  only reason it exists. It is never applied and never typed: resolution reads
     *  `discountCodeId`, and `validate()` refuses any `auto` row, so a template
     *  cannot leak a discount. Keeping the two pointers apart is what stops one
     *  column meaning "the discount holders get" and "the rate a member's code
     *  carries" at the same time — an affiliate who buys their own code would
     *  otherwise silently take the programme's own discount. */
    memberCodeTemplateId: text('member_code_template_id'),
    /** Who this programme is AIMED at, as a saved bucket (migration 1500).
     *
     * ADDS A ROUTE TO THE OFFER, NEVER REPLACES ONE. A grant is still permission and
     * this is still aim: the checkout resolver offers the discount when the shopper
     * holds an approved grant OR falls inside this bucket, so aiming a programme at
     * "everyone" cannot silently retire the member list it already has.
     *
     * NULLABLE WITH NO FOREIGN KEY, the `marketing_banners.audience_id` precedent —
     * the route refuses a bucket that has been deleted, because only it can say so to
     * an operator in the form that set it. */
    audienceId: text('audience_id'),
    /** Queue a letter to everybody the programme reaches when it goes live
     *  (migration 1520). Default FALSE: a programme that never promised anybody an
     *  email must not grow one because the column appeared. */
    notifyEmail: boolean('notify_email').notNull().default(false),
    /** The operator's one free-text line inside the letter, rendered verbatim by the
     *  `promotion.offer` template. */
    letterNote: text('letter_note'),
    /** When letters were last queued, epoch ms. NULL means never, so the pair
     *  (`notify_email`, `notified_at`) is also the audit of the campaign mailing. */
    notifiedAt: epochMs('notified_at'),
    /** The admin-defined proof this programme asks for, in order: an array of
     *  `{key,label,kind,required}`. `marketing_programs.conditions` is the precedent
     *  for a JSONB column that a widened schema plus an interpreter can change with
     *  NO migration, and that is exactly what "let the admin set anything as proof"
     *  needs — a new field kind must not cost a DDL. */
    evidenceFields: jsonb('evidence_fields').notNull().default(sql`'[]'::jsonb`),
    seeded: boolean('seeded').notNull().default(false),
    /** Reserved. Pinned to `{}` so widening it is not a migration. */
    conditions: jsonb('conditions').$type<Record<string, never>>().notNull().default({}),
    note: text('note'),
    revision: integer('revision').notNull().default(1),
    createdAt: epochMs('created_at').notNull(),
    updatedAt: epochMs('updated_at').notNull(),
    createdBy: uuid('created_by'),
  },
  (t) => [
    uniqueIndex('marketing_promotions_key_uq').on(t.key),
    check(
      'marketing_promotions_key_ck',
      sql`${t.key} ~ '^[a-z0-9][a-z0-9_-]{2,31}$'`,
    ),
    check('marketing_promotions_name_ck', sql`${t.name} <> '' AND ${t.name} = btrim(${t.name})`),
    check(
      'marketing_promotions_purpose_ck',
      sql`${t.purpose} IN ('campaign','educator','affiliate')`,
    ),
    check(
      'marketing_promotions_status_ck',
      sql`${t.status} IN ('draft','active','paused','archived')`,
    ),
    check(
      'marketing_promotions_join_mode_ck',
      sql`${t.joinMode} IN ('auto','apply','staff')`,
    ),
    /* Shape only, the banner precedent again: an empty or padded bucket reference
     * names nothing, and `btrim` is the same rule `name_ck` above holds. Whether the
     * audience EXISTS is the route's question, because a CHECK cannot say which
     * screen to send the operator back to. */
    check(
      'marketing_promotions_audience_id_ck',
      sql`${t.audienceId} IS NULL OR (${t.audienceId} <> '' AND ${t.audienceId} = btrim(${t.audienceId}))`,
    ),
    check(
      'marketing_promotions_letter_note_ck',
      sql`${t.letterNote} IS NULL OR (length(${t.letterNote}) <= 500 AND ${t.letterNote} = btrim(${t.letterNote}))`,
    ),
    check('marketing_promotions_notified_at_ck', sql`${t.notifiedAt} IS NULL OR ${t.notifiedAt} >= 0`),
    check(
      'marketing_promotions_reapply_policy_ck',
      sql`${t.reapplyPolicy} IN ('free','cooldown_days','final_until_reopened')`,
    ),
    check(
      'marketing_promotions_attribution_mode_ck',
      sql`${t.attributionMode} IN ('code','binding','both')`,
    ),
    check(
      'marketing_promotions_reward_type_ck',
      sql`${t.rewardType} IN ('none','points','cash')`,
    ),
    check(
      'marketing_promotions_reward_mode_ck',
      sql`${t.rewardMode} IS NULL OR ${t.rewardMode} IN ('percent_of_base','fixed_per_order')`,
    ),
    check(
      'marketing_promotions_reward_trigger_ck',
      sql`${t.rewardTrigger} IN ('at_capture','at_fulfillment','at_fulfillment_plus_days')`,
    ),
    /* THE PAIRING CHECKS, and they are the reason this table cannot be written
     * into a state that means two things at once. A reward with no rate is a
     * promotion that promises money and cannot compute it; a rate on a
     * `none`-reward promotion is a number no code reads. */
    check(
      'marketing_promotions_reward_none_ck',
      sql`${t.rewardType} <> 'none' OR (
             ${t.rewardMode} IS NULL AND ${t.rewardBps} IS NULL
         AND ${t.rewardPoints} IS NULL AND ${t.rewardMinor} IS NULL
         AND ${t.rewardCurrency} IS NULL AND ${t.rewardTrigger} = 'at_fulfillment'
         AND ${t.rewardDelayDays} IS NULL)`,
    ),
    check(
      'marketing_promotions_reward_mode_ck2',
      sql`${t.rewardType} = 'none' OR ${t.rewardMode} IS NOT NULL`,
    ),
    check(
      'marketing_promotions_percent_fields_ck',
      sql`${t.rewardMode} <> 'percent_of_base' OR (
             ${t.rewardBps} IS NOT NULL AND ${t.rewardPoints} IS NULL AND ${t.rewardMinor} IS NULL)`,
    ),
    check(
      'marketing_promotions_fixed_fields_ck',
      sql`${t.rewardMode} <> 'fixed_per_order' OR (
             ${t.rewardBps} IS NULL AND (
               (${t.rewardType} = 'points' AND ${t.rewardPoints} IS NOT NULL AND ${t.rewardMinor} IS NULL)
            OR (${t.rewardType} = 'cash'     AND ${t.rewardMinor} IS NOT NULL AND ${t.rewardCurrency} IS NOT NULL)))`,
    ),
    check('marketing_promotions_reward_bps_ck', sql`${t.rewardBps} IS NULL OR ${t.rewardBps} BETWEEN 1 AND 10000`),
    check('marketing_promotions_reward_points_ck', sql`${t.rewardPoints} IS NULL OR ${t.rewardPoints} > 0`),
    check('marketing_promotions_reward_minor_ck', sql`${t.rewardMinor} IS NULL OR ${t.rewardMinor} > 0`),
    check(
      'marketing_promotions_reward_currency_ck',
      sql`${t.rewardCurrency} IS NULL OR ${t.rewardCurrency} ~ '^[A-Z]{3}$'`,
    ),
    /* A cooling-off period only exists for the trigger that waits, and it has to
     * be a number a human meant: 0 days is `at_fulfillment` wearing a different
     * name, and a year is a config mistake rather than a policy. */
    check(
      'marketing_promotions_reward_delay_ck',
      sql`(${t.rewardTrigger} = 'at_fulfillment_plus_days') = (${t.rewardDelayDays} IS NOT NULL)`,
    ),
    check(
      'marketing_promotions_reward_delay_range_ck',
      sql`${t.rewardDelayDays} IS NULL OR ${t.rewardDelayDays} BETWEEN 1 AND 365`,
    ),
    check(
      'marketing_promotions_reapply_cooldown_ck',
      sql`(${t.reapplyPolicy} = 'cooldown_days') = (${t.reapplyCooldownDays} IS NOT NULL)`,
    ),
    check(
      'marketing_promotions_reapply_cooldown_range_ck',
      sql`${t.reapplyCooldownDays} IS NULL OR ${t.reapplyCooldownDays} BETWEEN 1 AND 365`,
    ),
    /* Evidence is only ever asked for at application time, so a programme that
     * approves itself cannot carry a form. */
    check(
      'marketing_promotions_evidence_join_ck',
      sql`${t.joinMode} = 'apply' OR jsonb_array_length(${t.evidenceFields}) = 0`,
    ),
    check(
      'marketing_promotions_evidence_shape_ck',
      sql`jsonb_typeof(${t.evidenceFields}) = 'array' AND jsonb_typeof(${t.conditions}) = 'object'`,
    ),
    check(
      'marketing_promotions_window_ck',
      sql`${t.startsAt} IS NULL OR ${t.endsAt} IS NULL OR ${t.endsAt} > ${t.startsAt}`,
    ),
    check('marketing_promotions_revision_ck', sql`${t.revision} > 0`),
  ],
);

// -------------------------------------------------------------------- grants

export const PROMOTION_GRANT_STATUSES = ['pending', 'approved', 'rejected', 'suspended'] as const;
export type PromotionGrantStatus = (typeof PROMOTION_GRANT_STATUSES)[number];

export const PROMOTION_GRANT_SOURCES = ['customer', 'admin'] as const;
export type PromotionGrantSource = (typeof PROMOTION_GRANT_SOURCES)[number];

/**
 * A person attached to a promotion, for as long as the promotion runs.
 *
 * THIS IS THE TABLE "promotions can be linked to a user's account and last
 * indefinitely" is actually about, and it is not the promotion row: an offer is
 * one thing and N relationships are N things, so a per-PK row is the only shape
 * that can suspend one teacher without touching the other four hundred.
 *
 * PRIMARY KEY ON (promotion, email) AND NOT A SURROGATE id, as
 * `marketing_audience_members` already does. It makes the one-grant-per-person
 * rule structural rather than a query, and it means a reapplication overwrites a
 * row instead of racing a unique index — which is what D11's "a new application
 * supersedes the old one" costs, in the cheap direction: the history of both
 * decisions is in `marketing_promotion_events`, which is append-only.
 *
 * THE EDUCATOR PROJECTION (spec D3): approving a grant whose promotion has
 * `purpose = 'educator'` is the ONLY writer of `shop_customers.is_educator`, and
 * the same is true of the revoke path. One writer, so the projection and this
 * table can drift by a crash but never by an edit.
 */
export const marketingPromotionGrants = pgTable(
  'marketing_promotion_grants',
  {
    promotionId: text('promotion_id').notNull(),
    customerEmail: text('customer_email').notNull(),
    status: text('status').$type<PromotionGrantStatus>().notNull(),
    source: text('source').$type<PromotionGrantSource>().notNull().default('customer'),
    /** Answers to the template's `evidence_fields`, stored AS GIVEN — the labels
     *  live on the promotion, so a renamed field still reads correctly against an
     *  old application. */
    evidence: jsonb('evidence').notNull().default(sql`'{}'::jsonb`),
    decisionNote: text('decision_note'),
    decidedAt: epochMs('decided_at'),
    decidedBy: text('decided_by'),
    /** The affiliate who introduced this customer, folded email, TEXT no FK
     *  (spec D10). Both-or-neither by CHECK: a binding with no moment is a claim
     *  about a relationship nobody recorded. */
    boundByEmail: text('bound_by_email'),
    boundAt: epochMs('bound_at'),
    revision: integer('revision').notNull().default(1),
    createdAt: epochMs('created_at').notNull(),
    updatedAt: epochMs('updated_at').notNull(),
  },
  (t) => [
    primaryKey({
      name: 'marketing_promotion_grants_pkey',
      columns: [t.promotionId, t.customerEmail],
    }),
    index('marketing_promotion_grants_email_idx').on(t.customerEmail),
    index('marketing_promotion_grants_status_idx').on(t.promotionId, t.status),
    check(
      'marketing_promotion_grants_email_ck',
      sql`${t.customerEmail} <> '' AND ${t.customerEmail} = lower(${t.customerEmail})`,
    ),
    check(
      'marketing_promotion_grants_bound_email_ck',
      sql`${t.boundByEmail} IS NULL OR (${t.boundByEmail} <> '' AND ${t.boundByEmail} = lower(${t.boundByEmail}))`,
    ),
    check(
      'marketing_promotion_grants_bound_pair_ck',
      sql`(${t.boundByEmail} IS NOT NULL) = (${t.boundAt} IS NOT NULL)`,
    ),
    check(
      'marketing_promotion_grants_self_bind_ck',
      sql`${t.boundByEmail} IS NULL OR ${t.boundByEmail} <> ${t.customerEmail}`,
    ),
    check(
      'marketing_promotion_grants_status_ck',
      sql`${t.status} IN ('pending','approved','rejected','suspended')`,
    ),
    check('marketing_promotion_grants_source_ck', sql`${t.source} IN ('customer','admin')`),
    /* A decided row names who decided and when; an undecided one must not. This
     * is what stops "approved" being written by a route that skipped the audit. */
    check(
      'marketing_promotion_grants_decision_ck',
      sql`(${t.status} IN ('approved','rejected')) = (${t.decidedAt} IS NOT NULL AND ${t.decidedBy} IS NOT NULL)`,
    ),
    check(
      'marketing_promotion_grants_evidence_shape_ck',
      sql`jsonb_typeof(${t.evidence}) = 'object'`,
    ),
    check('marketing_promotion_grants_revision_ck', sql`${t.revision} > 0`),
  ],
);

export const PROMOTION_EVENT_TYPES = [
  'applied',
  'approved',
  'rejected',
  'revoked',
  'note',
  'reward_paid',
] as const;
export type PromotionEventType = (typeof PROMOTION_EVENT_TYPES)[number];

/**
 * The customer-visible history, copied from `marketing_return_events` rather than
 * invented: append-only, actor-typed, with a JSONB payload for the few events
 * that carry a number.
 *
 * IT EXISTS SO D11 COSTS NOTHING. "A rejected applicant may reapply and the
 * history keeps both decisions" is one INSERT per transition against a grant row
 * that gets overwritten, which is the same trade the returns lifecycle made and
 * for the same reason — a status column answers "what is it now" and only an event
 * stream answers "what was it in April".
 */
export const marketingPromotionEvents = pgTable(
  'marketing_promotion_events',
  {
    id: text('id').primaryKey(),
    promotionId: text('promotion_id').notNull(),
    customerEmail: text('customer_email'),
    type: text('type').$type<PromotionEventType>().notNull(),
    actorType: text('actor_type').$type<'admin' | 'customer' | 'system'>().notNull(),
    actorId: text('actor_id'),
    note: text('note'),
    data: jsonb('data').$type<Record<string, unknown>>().notNull().default(sql`'{}'::jsonb`),
    occurredAt: epochMs('occurred_at').notNull(),
  },
  (t) => [
    index('marketing_promotion_events_subject_idx').on(
      t.promotionId,
      t.customerEmail,
      t.occurredAt.desc(),
      t.id.desc(),
    ),
    check(
      'marketing_promotion_events_type_ck',
      sql`${t.type} IN ('applied','approved','rejected','revoked','note','reward_paid')`,
    ),
    check('marketing_promotion_events_actor_ck', sql`${t.actorType} IN ('admin','customer','system')`),
    check(
      'marketing_promotion_events_email_ck',
      sql`${t.customerEmail} IS NULL OR (${t.customerEmail} <> '' AND ${t.customerEmail} = lower(${t.customerEmail}))`,
    ),
  ],
);

// ------------------------------------------------------------ attribution

export const PROMOTION_ATTRIBUTION_BASES = ['code', 'binding'] as const;
export type PromotionAttributionBase = (typeof PROMOTION_ATTRIBUTION_BASES)[number];

/**
 * WHO GETS CREDIT FOR AN ORDER — one row per order, and the reason it is not
 * `marketing_discount_redemptions` wearing a second hat.
 *
 * A redemption records that a code was used. An attribution records that a person
 * introduced a buyer, and those two facts come apart in exactly the case this
 * programme is for: binding mode credits an affiliate on a full-price order where
 * nobody typed anything, and a coded order placed by the affiliate themselves
 * records a redemption that earns nothing (spec D16).
 *
 * PRIMARY KEY ON `order_id` IS THE WHOLE RULE — one credited affiliate per order,
 * enforced by an index rather than by a read-then-write that two concurrent
 * webhooks could both pass. The precedence that chooses BETWEEN candidates is
 * `promotions/attribute.ts`, and it is decided at write time so the answer is a
 * fact in a row rather than a function of query order.
 *
 * `net_goods_minor` is the money the reward is computed FROM, read off the placed
 * order (`grand_total - shipping_total - tax_total`) rather than off the cart, so
 * an order that was amended between freeze and capture cannot pay a commission on
 * money that was never charged.
 */
export const marketingPromotionAttributions = pgTable(
  'marketing_promotion_attributions',
  {
    orderId: text('order_id').primaryKey(),
    promotionId: text('promotion_id').notNull(),
    affiliateEmail: text('affiliate_email').notNull(),
    buyerEmail: text('buyer_email').notNull(),
    basis: text('basis').$type<PromotionAttributionBase>().notNull(),
    /** The literal that earned it, snapshotted — a code can be renamed by a
     *  campaign and the attribution still has to say what was typed. */
    code: text('code').notNull(),
    orderNumber: text('order_number').notNull(),
    netGoodsMinor: integer('net_goods_minor').notNull(),
    currency: text('currency').notNull(),
    placedAt: epochMs('placed_at').notNull(),
  },
  (t) => [
    index('marketing_promotion_attributions_affiliate_idx').on(t.affiliateEmail, t.placedAt.desc()),
    index('marketing_promotion_attributions_promotion_idx').on(t.promotionId),
    check(
      'marketing_promotion_attributions_email_ck',
      sql`${t.affiliateEmail} = lower(${t.affiliateEmail}) AND ${t.buyerEmail} = lower(${t.buyerEmail}) AND ${t.affiliateEmail} <> ''`,
    ),
    /* Spec D16, in the database as well as in the writer: an affiliate who buys
     * their own code with their own account cannot be credited, and a CHECK is the
     * version of that rule that survives a second writer being added later. */
    check(
      'marketing_promotion_attributions_self_ck',
      sql`${t.affiliateEmail} <> ${t.buyerEmail}`,
    ),
    check('marketing_promotion_attributions_basis_ck', sql`${t.basis} IN ('code','binding')`),
    check('marketing_promotion_attributions_net_ck', sql`${t.netGoodsMinor} >= 0`),
    check('marketing_promotion_attributions_currency_ck', sql`${t.currency} ~ '^[A-Z]{3}$'`),
  ],
);

// ------------------------------------------------------------------ rewards

export const PROMOTION_REWARD_STATUSES = ['pending', 'available', 'reversed', 'paid'] as const;
export type PromotionRewardStatus = (typeof PROMOTION_REWARD_STATUSES)[number];

export const PROMOTION_REWARD_KINDS = ['points', 'cash'] as const;
export type PromotionRewardKind = (typeof PROMOTION_REWARD_KINDS)[number];

/**
 * WHAT IS OWED, and the one object in this subsystem whose number MOVES.
 *
 * Append-only with a status rather than mutable, because the three things a
 * report has to distinguish — not yet earned, earned, and cancelled by a refund —
 * are three facts about the same order, and an UPDATE that turns `pending` into
 * `reversed` loses the fact that it was ever pending unless the row is kept.
 * Deleting is not available at all: this is a debt.
 *
 * THE RATE IS SNAPSHOTTED ONTO THE ROW (`rate_bps`, `base_minor`, `valuation`)
 * for the reason `marketing_return_requests.points_per_unit_snapshot` exists:
 * an offer made in March is paid on March's terms even after the template is
 * repriced in June. `valuation` carries the conversion inputs the settings table
 * owns at the moment of computation, so a reward can be re-derived exactly without
 * the settings row being time-travelled.
 *
 * UNIQUE ON `order_id`, so a replayed `payment.captured` and a double fulfilment
 * tick both land on the row the first pass wrote. The partial-unique idempotency
 * indexes on `marketing_ledger` are the precedent for doing this with an index
 * rather than a query, and it is not decoration: the Neon HTTP driver cannot
 * transact, so a read-then-insert guard has a window in it and an index does not.
 */
export const marketingPromotionRewards = pgTable(
  'marketing_promotion_rewards',
  {
    id: text('id').primaryKey(),
    orderId: text('order_id').notNull(),
    promotionId: text('promotion_id').notNull(),
    affiliateEmail: text('affiliate_email').notNull(),
    kind: text('kind').$type<PromotionRewardKind>().notNull(),
    status: text('status').$type<PromotionRewardStatus>().notNull().default('pending'),
    /** The D12 base this was computed from, so a reviewer can redo the arithmetic.
     *  NOT NULL even on a `fixed_per_order` reward: what the affiliate looked at
     *  when they were promised something is part of the record either way. */
    baseMinor: integer('base_minor').notNull(),
    /** NULL means the reward is a flat per-order amount rather than a rate. */
    rateBps: integer('rate_bps'),
    amountPoints: integer('amount_points'),
    amountMinor: integer('amount_minor'),
    currency: text('currency'),
    valuation: jsonb('valuation').notNull().default(sql`'{}'::jsonb`),
    accruedAt: epochMs('accrued_at').notNull(),
    availableAt: epochMs('available_at'),
    settledAt: epochMs('settled_at'),
    settleNote: text('settle_note'),
    /** The `marketing_ledger` row this credit became, so a reversal can name the
     *  line it cancels. NULL while pending and NULL on a cash reward, which never
     *  touches the points wallet. */
    ledgerEntryId: text('ledger_entry_id'),
  },
  (t) => [
    uniqueIndex('marketing_promotion_rewards_order_uq').on(t.orderId),
    index('marketing_promotion_rewards_affiliate_idx').on(t.affiliateEmail, t.status),
    index('marketing_promotion_rewards_promotion_idx').on(t.promotionId, t.status),
    check(
      'marketing_promotion_rewards_email_ck',
      sql`${t.affiliateEmail} <> '' AND ${t.affiliateEmail} = lower(${t.affiliateEmail})`,
    ),
    check('marketing_promotion_rewards_kind_ck', sql`${t.kind} IN ('points','cash')`),
    check(
      'marketing_promotion_rewards_status_ck',
      sql`${t.status} IN ('pending','available','reversed','paid')`,
    ),
    check('marketing_promotion_rewards_base_ck', sql`${t.baseMinor} >= 0`),
    check('marketing_promotion_rewards_rate_ck', sql`${t.rateBps} IS NULL OR ${t.rateBps} BETWEEN 1 AND 10000`),
    /* One amount column per kind, both-or-neither is not a state. A points reward
     * carrying a naira amount is the same bug the discount table's
     * `kind_fields_ck` refuses for `percent` vs `fixed_amount`. */
    check(
      'marketing_promotion_rewards_amount_ck',
      sql`((${t.kind} = 'points') = (${t.amountPoints} IS NOT NULL AND ${t.amountMinor} IS NULL AND ${t.currency} IS NULL))
      AND ((${t.kind} = 'cash') = (${t.amountMinor} IS NOT NULL AND ${t.currency} IS NOT NULL AND ${t.amountPoints} IS NULL))`,
    ),
    check('marketing_promotion_rewards_amount_sign_ck', sql`${t.amountPoints} IS NULL OR ${t.amountPoints} >= 0`),
    check('marketing_promotion_rewards_minor_sign_ck', sql`${t.amountMinor} IS NULL OR ${t.amountMinor} >= 0`),
    check('marketing_promotion_rewards_currency_ck', sql`${t.currency} IS NULL OR ${t.currency} ~ '^[A-Z]{3}$'`),
    /* `paid` is a settlement of a CASH debt. Points are credited on availability,
     * so a paid points row would be a second credit that no wallet saw. */
    check('marketing_promotion_rewards_paid_kind_ck', sql`${t.status} <> 'paid' OR ${t.kind} = 'cash'`),
    check(
      'marketing_promotion_rewards_available_ck',
      sql`${t.status} <> 'available' OR ${t.availableAt} IS NOT NULL`,
    ),
    check(
      'marketing_promotion_rewards_settled_ck',
      sql`${t.status} <> 'paid' OR ${t.settledAt} IS NOT NULL`,
    ),
    /* A points reward that became available was credited, and the line that says
     * so has to exist. Cash rewards never carry one. */
    check(
      'marketing_promotion_rewards_ledger_ck',
      sql`${t.kind} = 'cash' OR ${t.ledgerEntryId} IS NULL OR ${t.availableAt} IS NOT NULL`,
    ),
    check('marketing_promotion_rewards_valuation_ck', sql`jsonb_typeof(${t.valuation}) = 'object'`),
  ],
);

export type DbMarketingServiceArea = typeof marketingServiceAreas.$inferSelect;
export type DbMarketingProgram = typeof marketingPrograms.$inferSelect;
export type DbMarketingSettings = typeof marketingSettings.$inferSelect;
export type DbMarketingReturnRequest = typeof marketingReturnRequests.$inferSelect;
export type DbMarketingReturnEvent = typeof marketingReturnEvents.$inferSelect;
export type DbMarketingLedgerEntry = typeof marketingLedger.$inferSelect;
export type DbMarketingBalance = typeof marketingBalances.$inferSelect;
export type DbMarketingEmailIntent = typeof marketingEmailIntents.$inferSelect;
export type DbMarketingBanner = typeof marketingBanners.$inferSelect;
export type DbMarketingDiscountCode = typeof marketingDiscountCodes.$inferSelect;
export type DbMarketingPromotion = typeof marketingPromotions.$inferSelect;
export type DbMarketingPromotionGrant = typeof marketingPromotionGrants.$inferSelect;
export type DbMarketingPromotionEvent = typeof marketingPromotionEvents.$inferSelect;
export type DbMarketingPromotionAttribution = typeof marketingPromotionAttributions.$inferSelect;
export type DbMarketingPromotionReward = typeof marketingPromotionRewards.$inferSelect;
export type DbMarketingAudience = typeof marketingAudiences.$inferSelect;
export type DbMarketingAudienceMember = typeof marketingAudienceMembers.$inferSelect;

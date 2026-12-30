/** Several discounts in one: free delivery, money off by category or tag, limits and conditions. */

export type ComboOverlap = 'best' | 'stack';

export interface ComboPart {
  kind: 'percent' | 'fixed_amount';
  /** 1 to 10000 when `kind` is percent, else null. */
  percentBps: number | null;
  /** Minor units when `kind` is fixed_amount, else null. */
  amountMinor: number | null;
  /** The most this part may take off. */
  capMinor: number | null;
  /** Empty lists mean every item. With both filled an item must match both. */
  categories: string[];
  tags: string[];
}

export interface ComboConditions {
  minSpendMinor: number | null;
  maxSpendMinor: number | null;
  minItems: number | null;
  maxItems: number | null;
  /** Delivery states, by name. Empty means anywhere. */
  regions: string[];
  /** 0 is Sunday, in Lagos time. Empty means every day. */
  days: number[];
  /** Whole hours in Lagos time, `to` not included. Both null means all day. */
  fromHour: number | null;
  toHour: number | null;
  signedInOnly: boolean;
  firstOrderOnly: boolean;
  audienceId: string | null;
  perCustomerLimit: number | null;
  /** Stops once it has given away this much in total. */
  budgetMinor: number | null;
  /** Which categories minItems and maxItems count. Absent means every item. */
  countIn?: string[];
}

export interface ComboRule {
  /** What the shopper reads. */
  label: string;
  delivery: { capMinor: number | null } | null;
  parts: ComboPart[];
  /** When two parts reach one item: keep the better one, or take both off. */
  overlap: ComboOverlap;
  /** The most the whole discount may take off the order. */
  maxOffMinor: number | null;
  /** Whether VAT the shopper no longer pays counts towards `maxOffMinor`. */
  maxCountsVat: boolean;
  /** The order never falls below this. */
  minPayMinor: number | null;
  /** Leave items already on a bulk price alone. */
  skipBulk: boolean;
  /** Whether points can be spent on the same order. */
  allowPoints: boolean;
  conditions: ComboConditions;
}

const LAGOS_OFFSET_MS = 3_600_000;

export interface ComboCartFacts {
  subtotalMinor: number;
  itemCount: number;
  items?: readonly { category: string; qty: number }[];
  region: string | null;
  now: number;
}

/** Older addresses say Abuja or FCT; the state list says Federal Capital Territory. */
const fold = (v: string) => {
  const name = v.trim().toLowerCase();
  return name === 'abuja' || name === 'fct' ? 'federal capital territory' : name;
};

/** Everything that can be judged from the cart and the clock. Who the shopper is is Marketing's to judge. */
export function comboFitsCart(rule: ComboRule, facts: ComboCartFacts): boolean {
  const c = rule.conditions;
  if (c.minSpendMinor !== null && facts.subtotalMinor < c.minSpendMinor) return false;
  if (c.maxSpendMinor !== null && facts.subtotalMinor > c.maxSpendMinor) return false;
  const counted = c.countIn?.length
    ? (facts.items ?? []).reduce((n, i) => (c.countIn!.some((name) => fold(name) === fold(i.category)) ? n + i.qty : n), 0)
    : facts.itemCount;
  if (c.minItems !== null && counted < c.minItems) return false;
  if (c.maxItems !== null && counted > c.maxItems) return false;
  if (c.regions.length > 0) {
    const here = fold(facts.region ?? '');
    if (!c.regions.some((r) => fold(r) === here)) return false;
  }
  const lagos = new Date(facts.now + LAGOS_OFFSET_MS);
  if (c.days.length > 0 && !c.days.includes(lagos.getUTCDay())) return false;
  if (c.fromHour !== null && c.toHour !== null) {
    const hour = lagos.getUTCHours();
    const inside = c.fromHour < c.toHour ? hour >= c.fromHour && hour < c.toHour : hour >= c.fromHour || hour < c.toHour;
    if (!inside) return false;
  }
  return true;
}

const num = (v: unknown): number | null => {
  if (v === null || v === undefined) return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
};
const names = (v: unknown): string[] =>
  Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && x !== '') : [];

/** Reads a stored rule back. A frozen order keeps its own copy, so missing fields take their quiet value. */
export function readCombo(value: unknown): ComboRule | null {
  const raw = typeof value === 'string' ? (JSON.parse(value) as unknown) : value;
  if (raw === null || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const c = (r.conditions ?? {}) as Record<string, unknown>;
  const delivery = r.delivery as Record<string, unknown> | null | undefined;
  return {
    label: String(r.label ?? ''),
    delivery: delivery ? { capMinor: num(delivery.capMinor) } : null,
    parts: (Array.isArray(r.parts) ? (r.parts as Record<string, unknown>[]) : []).map((p) => ({
      kind: p.kind === 'fixed_amount' ? 'fixed_amount' : 'percent',
      percentBps: num(p.percentBps),
      amountMinor: num(p.amountMinor),
      capMinor: num(p.capMinor),
      categories: names(p.categories),
      tags: names(p.tags),
    })),
    overlap: r.overlap === 'stack' ? 'stack' : 'best',
    maxOffMinor: num(r.maxOffMinor),
    maxCountsVat: r.maxCountsVat !== false,
    minPayMinor: num(r.minPayMinor),
    skipBulk: r.skipBulk === true,
    allowPoints: r.allowPoints !== false,
    conditions: {
      minSpendMinor: num(c.minSpendMinor),
      maxSpendMinor: num(c.maxSpendMinor),
      minItems: num(c.minItems),
      maxItems: num(c.maxItems),
      regions: names(c.regions),
      days: (Array.isArray(c.days) ? c.days : []).map(Number).filter((d) => d >= 0 && d <= 6),
      fromHour: num(c.fromHour),
      toHour: num(c.toHour),
      signedInOnly: c.signedInOnly === true,
      firstOrderOnly: c.firstOrderOnly === true,
      audienceId: typeof c.audienceId === 'string' && c.audienceId !== '' ? c.audienceId : null,
      perCustomerLimit: num(c.perCustomerLimit),
      budgetMinor: num(c.budgetMinor),
      ...(names(c.countIn).length > 0 ? { countIn: names(c.countIn) } : {}),
    },
  };
}

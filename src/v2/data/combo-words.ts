import type { ComboPart, ComboRule } from '../../../shared/commerce/combo';
import { money } from '../lib/format';
import { scopeWords } from './discounts';

export const WEEK_DAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export const hourWords = (h: number) => `${h % 12 || 12}${h % 24 < 12 ? 'am' : 'pm'}`;

const percent = (bps: number) => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;
const list = (items: readonly string[]) =>
  items.length <= 3 ? items.join(', ') : `${items.slice(0, 3).join(', ')} and ${items.length - 3} more`;

export function partWords(p: ComboPart, currency: string): string {
  const off = p.kind === 'percent' ? percent(p.percentBps ?? 0) : money(p.amountMinor ?? 0, currency);
  const scoped = p.categories.length > 0 || p.tags.length > 0;
  const cap = p.capMinor === null ? '' : `, up to ${money(p.capMinor, currency)}`;
  return `${off} off ${scoped ? scopeWords(p.categories, p.tags) : 'everything'}${cap}`;
}

const deliveryWords = (rule: ComboRule, currency: string) =>
  rule.delivery === null
    ? null
    : rule.delivery.capMinor === null
      ? 'Free delivery'
      : `Up to ${money(rule.delivery.capMinor, currency)} off delivery`;

/** One line for a list row. */
export function comboWords(rule: ComboRule, currency: string): string {
  const parts =
    rule.parts.length > 1 ? [`${rule.parts.length} reductions`] : rule.parts.map((p) => partWords(p, currency));
  const gives = [deliveryWords(rule, currency), ...parts].filter(Boolean);
  const cap = rule.maxOffMinor === null ? '' : `, ${money(rule.maxOffMinor, currency)} at most`;
  return gives.length > 0 ? `${gives.join(' + ')}${cap}` : 'Nothing yet';
}

/** Every setting that is on, one line each. */
export function comboLines(rule: ComboRule, currency: string, audienceName?: string): string[] {
  const c = rule.conditions;
  const cash = (minor: number) => money(minor, currency);
  const out: (string | null)[] = [
    deliveryWords(rule, currency),
    ...rule.parts.map((p) => partWords(p, currency)),
    rule.parts.length > 1
      ? rule.overlap === 'stack'
        ? 'Reductions on the same item add up'
        : 'Each item gets its best reduction'
      : null,
    rule.maxOffMinor === null
      ? null
      : `Never more than ${cash(rule.maxOffMinor)} off${rule.maxCountsVat ? ', VAT included' : ', before VAT'}`,
    rule.minPayMinor === null ? null : `Customer always pays at least ${cash(rule.minPayMinor)}`,
    rule.skipBulk ? 'Skips items already on a bulk price' : null,
    rule.allowPoints ? null : 'Points can’t be used with it',
    c.minSpendMinor === null ? null : `Spend ${cash(c.minSpendMinor)} or more`,
    c.maxSpendMinor === null ? null : `Spend ${cash(c.maxSpendMinor)} or less`,
    c.minItems === null ? null : `${c.minItems} items or more`,
    c.maxItems === null ? null : `${c.maxItems} items or fewer`,
    c.regions.length === 0 ? null : `Delivered to ${list(c.regions)}`,
    c.days.length === 0 ? null : `Only on ${list([...c.days].sort().map((d) => WEEK_DAYS[d]!))}`,
    c.fromHour === null || c.toHour === null ? null : `Between ${hourWords(c.fromHour)} and ${hourWords(c.toHour)}`,
    c.firstOrderOnly ? 'First order only' : null,
    c.signedInOnly ? 'Signed in customers only' : null,
    c.audienceId === null ? null : `For ${audienceName ?? 'one audience'}`,
    c.perCustomerLimit === null
      ? null
      : `${c.perCustomerLimit === 1 ? 'Once' : `${c.perCustomerLimit} times`} per customer`,
    c.budgetMinor === null ? null : `Stops after giving away ${cash(c.budgetMinor)}`,
  ];
  return out.filter((line): line is string => line !== null);
}

export const APPLY_WORDS = {
  auto: 'Automatic',
  choice: 'Customer picks it',
  code: 'Code',
} as const;

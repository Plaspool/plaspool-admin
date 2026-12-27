import type { Audience, Discount } from '../../data/api-marketing';
import { money, shortDate } from '../lib/format';
import { comboWords } from './combo-words';
import { scopeWords } from './discounts';
import type { Promotion } from './promotions';

export type PromotionTab = 'live' | 'scheduled' | 'paused' | 'draft' | 'archived';

export function promotionState(
  p: Pick<Promotion, 'status' | 'startsAt' | 'endsAt'>,
  now: number,
): { label: string; tone: 'ok' | 'warn' | 'critical' | 'neutral' | 'info'; tab: PromotionTab } {
  if (p.status === 'archived') return { label: 'Archived', tone: 'neutral', tab: 'archived' };
  if (p.status === 'draft') return { label: 'Draft', tone: 'neutral', tab: 'draft' };
  if (p.status === 'paused') return { label: 'Paused', tone: 'warn', tab: 'paused' };
  if (p.endsAt !== null && p.endsAt < now) return { label: 'Ended', tone: 'critical', tab: 'archived' };
  if (p.startsAt !== null && p.startsAt > now) return { label: 'Scheduled', tone: 'info', tab: 'scheduled' };
  return { label: 'Live', tone: 'ok', tab: 'live' };
}

export const percentWords = (bps: number) => `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}%`;

export function scopeOf(d: Discount): string {
  const categories = d.scopeCategories ?? [];
  const tags = d.scopeTags ?? [];
  if (d.kind === 'free_shipping' || (categories.length === 0 && tags.length === 0)) return '';
  return scopeWords(categories, tags);
}

export function discountWords(d: Discount): string {
  if (d.combo) return comboWords(d.combo, d.currency ?? 'NGN');
  if (d.kind === 'free_shipping') {
    return d.shippingCapMinor
      ? `Up to ${money(d.shippingCapMinor, d.currency ?? 'NGN')} off delivery`
      : 'Free delivery';
  }
  const off =
    d.kind === 'percent' ? percentWords(d.percentBps ?? 0) : money(d.amountMinor ?? 0, d.currency ?? 'NGN');
  const scope = scopeOf(d);
  return `${off} off${scope ? ` ${scope}` : ' everything'}`;
}

export function audienceWords(
  audienceId: string | null,
  joinMode: Promotion['joinMode'],
  audiences: Audience[],
): string {
  if (!audienceId) return joinMode === 'staff' ? 'Only people you add' : 'Only members';
  return audiences.find((a) => a.id === audienceId)?.name ?? 'A saved audience';
}

export function dateWords(startsAt: number | null, endsAt: number | null): string {
  if (startsAt === null && endsAt === null) return 'Always on';
  if (startsAt === null) return `Until ${shortDate(endsAt!)}`;
  if (endsAt === null) return `From ${shortDate(startsAt)}`;
  return `${shortDate(startsAt)} to ${shortDate(endsAt)}`;
}

export function rewardWords(p: Promotion): string {
  if (p.rewardType === 'none') return 'None';
  const what =
    p.rewardMode === 'percent_of_base'
      ? `${percentWords(p.rewardBps ?? 0)} of each order in ${p.rewardType === 'points' ? 'SpoolPoints' : 'cash'}`
      : p.rewardType === 'points'
        ? `${p.rewardPoints ?? 0} SpoolPoints per order`
        : `${money(p.rewardMinor ?? 0, p.rewardCurrency ?? 'NGN')} per order`;
  const when =
    p.rewardTrigger === 'at_capture'
      ? 'once paid'
      : p.rewardTrigger === 'at_fulfillment_plus_days'
        ? `${p.rewardDelayDays ?? 0} days after delivery`
        : 'once delivered';
  return `${what}, ${when}`;
}

import { z } from 'zod';
import type { GuideStep } from '../../../shared/guides';
import { friendSaving, pointsFor } from '../../../shared/marketing/affiliate-earn';
import type { AffiliateSettings } from './repo';

const SCREEN = '/promotions/affiliates';
const Naira = z.number().min(0).max(20_000_000);
const Points = z.number().int().min(1).max(1_000_000);

/** What an assistant may ask for, in naira and percent. Anything left out stays as it is. */
export const AffiliateChange = z.object({
  programmeOn: z.boolean().optional().describe('Off hides the programme from the shop'),
  earnBy: z.enum(['order', 'spend']).optional().describe('order = the same points for each order. spend = points for money spent'),
  pointsPerOrder: z.number().int().min(0).max(1_000_000).optional().describe('For earnBy order'),
  everyNaira: Naira.min(1).optional().describe('For earnBy spend: points are given for every full amount of this size'),
  pointsForEvery: Points.optional().describe('For earnBy spend: points for each everyNaira'),
  mostPointsAnOrder: z.number().int().min(0).max(1_000_000).optional().describe('For earnBy spend. 0 = no limit'),
  smallestOrderNaira: Naira.optional().describe('Smaller orders earn nothing'),
  onePointNaira: Naira.min(0.01).max(100_000).optional().describe('What one point is worth'),
  fewestPointsForPayout: Points.optional(),
  friendPercent: z.number().min(0).max(90).optional().describe('Money off for people who buy through a link. 0 = none'),
  friendSmallestOrderNaira: Naira.optional(),
  friendMostOffNaira: Naira.optional().describe('0 = no limit'),
  ownDiscount: z.boolean().optional().describe('Whether affiliates get money off their own orders'),
  ownFewestFilaments: z.number().int().min(1).max(1000).optional(),
  ownLevels: z
    .array(z.object({ fromNaira: Naira, percent: z.number().min(0.01).max(90) }))
    .min(1)
    .max(6)
    .optional()
    .describe('Replaces every level of the own-order discount'),
});
export type AffiliateChange = z.infer<typeof AffiliateChange>;

const kobo = (naira: number) => Math.round(naira * 100);
const typed = (minor: number) => String(minor / 100);
export const money = (minor: number) => `₦${(minor / 100).toLocaleString('en-NG', { maximumFractionDigits: 2 })}`;
const points = (n: number) => `${n.toLocaleString('en-NG')} ${n === 1 ? 'point' : 'points'}`;
const percent = (bps: number) => `${bps / 100}%`;
const levels = (s: AffiliateSettings) => s.tiers.map((t) => `${percent(t.percentBps)} off from ${money(t.fromMinor)}`).join(', ') || 'none';

/** The settings after the change, or a plain Error saying what does not add up. */
export function withChange(now: AffiliateSettings, c: AffiliateChange): AffiliateSettings {
  const spend = c.everyNaira !== undefined || c.pointsForEvery !== undefined || c.mostPointsAnOrder !== undefined;
  const order = c.pointsPerOrder !== undefined;
  if (spend && order) throw new Error('Affiliates earn either by each order or by money spent, not both. Ask which one they want.');
  const earnBy = c.earnBy ?? (spend ? 'spend' : order ? 'order' : now.earnBy);
  if (spend && earnBy === 'order') throw new Error('A step or a most-points limit only works when affiliates earn by money spent. Ask which one they want.');
  if (order && earnBy === 'spend') throw new Error('Points for each order only work when affiliates earn by each order. Ask which one they want.');
  const own = c.ownLevels !== undefined || c.ownFewestFilaments !== undefined;
  if (own && c.ownDiscount === false) throw new Error('Those levels only work while the discount on their own orders is on. Ask which one they want.');
  const next: AffiliateSettings = {
    ...now,
    open: c.programmeOn ?? now.open,
    earnBy,
    pointsPerOrder: c.pointsPerOrder ?? now.pointsPerOrder,
    stepMinor: c.everyNaira === undefined ? now.stepMinor : kobo(c.everyNaira),
    pointsPerStep: c.pointsForEvery ?? now.pointsPerStep,
    maxPoints: c.mostPointsAnOrder === undefined ? now.maxPoints : c.mostPointsAnOrder || null,
    minOrderMinor: c.smallestOrderNaira === undefined ? now.minOrderMinor : kobo(c.smallestOrderNaira),
    pointValueMinor: c.onePointNaira === undefined ? now.pointValueMinor : kobo(c.onePointNaira),
    minPayoutPoints: c.fewestPointsForPayout ?? now.minPayoutPoints,
    friendPercentBps: c.friendPercent === undefined ? now.friendPercentBps : kobo(c.friendPercent),
    friendMinOrderMinor: c.friendSmallestOrderNaira === undefined ? now.friendMinOrderMinor : kobo(c.friendSmallestOrderNaira),
    friendMaxOffMinor: c.friendMostOffNaira === undefined ? now.friendMaxOffMinor : kobo(c.friendMostOffNaira) || null,
    ownDiscount: c.ownDiscount ?? (own || now.ownDiscount),
    minItems: c.ownFewestFilaments ?? now.minItems,
    tiers: c.ownLevels
      ? c.ownLevels.map((l) => ({ fromMinor: kobo(l.fromNaira), percentBps: kobo(l.percent) })).sort((a, b) => a.fromMinor - b.fromMinor)
      : now.tiers,
  };
  if (new Set(next.tiers.map((t) => t.fromMinor)).size !== next.tiers.length) throw new Error('Two levels start at the same amount. Ask which one they want.');
  if (next.ownDiscount && next.tiers.length === 0) throw new Error('Ask what percent off affiliates should get on their own orders, and from what amount.');
  return next;
}

interface Part {
  tab: 'Earning' | 'Friends' | 'Own orders' | null;
  what: string;
  /** Null when this setting does nothing in the state it is in. */
  say: (s: AffiliateSettings) => string | null;
  step: (s: AffiliateSettings) => Omit<GuideStep, 'title' | 'body'>;
}
const type = (target: string, value: string): Omit<GuideStep, 'title' | 'body'> =>
  value ? { anchor: 'field', target, value, advance: 'input' } : { anchor: 'field', target, advance: 'manual' };
const press = (target: string): Omit<GuideStep, 'title' | 'body'> => ({ anchor: 'button', target, advance: 'click' });
const tick = (target: string): Omit<GuideStep, 'title' | 'body'> => ({ anchor: 'field', target, advance: 'manual' });

/** In the order the settings window shows them. */
const PARTS: Part[] = [
  { tab: null, what: 'Programme', say: (s) => (s.open ? 'on' : 'off'), step: () => tick('Programme is on') },
  { tab: 'Earning', what: 'Affiliates earn by', say: (s) => (s.earnBy === 'spend' ? 'money spent' : 'each order'), step: (s) => press(s.earnBy === 'spend' ? 'Money spent' : 'Each order') },
  { tab: 'Earning', what: 'Points for each order', say: (s) => (s.earnBy === 'order' ? points(s.pointsPerOrder) : null), step: (s) => type('Points for each order', String(s.pointsPerOrder)) },
  { tab: 'Earning', what: 'For every', say: (s) => (s.earnBy === 'spend' ? money(s.stepMinor) : null), step: (s) => type('For every', typed(s.stepMinor)) },
  { tab: 'Earning', what: 'They get', say: (s) => (s.earnBy === 'spend' ? points(s.pointsPerStep) : null), step: (s) => type('They get (points)', String(s.pointsPerStep)) },
  { tab: 'Earning', what: 'Smallest order that earns', say: (s) => money(s.minOrderMinor), step: (s) => type('Smallest order', typed(s.minOrderMinor)) },
  { tab: 'Earning', what: 'Most points an order', say: (s) => (s.earnBy === 'spend' ? (s.maxPoints === null ? 'no limit' : points(s.maxPoints)) : null), step: (s) => type('Most points an order', s.maxPoints === null ? '' : String(s.maxPoints)) },
  { tab: 'Earning', what: 'One point is worth', say: (s) => money(s.pointValueMinor), step: (s) => type('One point is worth', typed(s.pointValueMinor)) },
  { tab: 'Earning', what: 'Fewest points for a payout', say: (s) => points(s.minPayoutPoints), step: (s) => type('Fewest for a payout', String(s.minPayoutPoints)) },
  { tab: 'Friends', what: 'Discount for people they invite', say: (s) => (s.friendPercentBps ? `${percent(s.friendPercentBps)} off` : 'none'), step: (s) => type('Discount', String(s.friendPercentBps / 100)) },
  { tab: 'Friends', what: 'Smallest order for that discount', say: (s) => (s.friendMinOrderMinor ? money(s.friendMinOrderMinor) : 'any order'), step: (s) => type('Smallest order', typed(s.friendMinOrderMinor)) },
  { tab: 'Friends', what: 'Most money off for them', say: (s) => (s.friendMaxOffMinor === null ? 'no limit' : money(s.friendMaxOffMinor)), step: (s) => type('Most money off', s.friendMaxOffMinor === null ? '' : typed(s.friendMaxOffMinor)) },
  { tab: 'Own orders', what: 'Discount on their own orders', say: (s) => (s.ownDiscount ? 'on' : 'off'), step: () => tick('Give affiliates money off their own orders') },
  { tab: 'Own orders', what: 'Fewest filaments for it', say: (s) => (s.ownDiscount ? String(s.minItems) : null), step: (s) => type('Fewest filaments', String(s.minItems)) },
  { tab: 'Own orders', what: 'Levels', say: (s) => (s.ownDiscount ? levels(s) : null), step: () => ({ anchor: 'button', target: 'Add a level', advance: 'manual' }) },
];

export interface Difference {
  what: string;
  from: string;
  to: string;
}
const changed = (now: AffiliateSettings, next: AffiliateSettings) =>
  PARTS.filter((p) => p.say(next) !== null && p.say(now) !== p.say(next));

export const differences = (now: AffiliateSettings, next: AffiliateSettings): Difference[] =>
  changed(now, next).map((p) => ({ what: p.what, from: p.say(now) ?? 'not used', to: p.say(next)! }));

export const rulesInWords = (s: AffiliateSettings): { label: string; value: string }[] =>
  PARTS.flatMap((p) => (p.say(s) === null ? [] : [{ label: p.what, value: p.say(s)! }]));

export function examplesFor(s: AffiliateSettings, extraMinor?: number): { order: string; affiliateGets: string; buyerSaves: string }[] {
  const amounts = [...new Set([2_650_000, 10_000_000, 30_000_000, ...(extraMinor ? [extraMinor] : [])])].sort((a, b) => a - b);
  return amounts.map((minor) => {
    const off = friendSaving(s, minor);
    const got = pointsFor(s, minor - off);
    return { order: money(minor), affiliateGets: `${money(got * s.pointValueMinor)} (${points(got)})`, buyerSaves: money(off) };
  });
}

export function guideFor(now: AffiliateSettings, change: AffiliateChange): { title: string; path: string; steps: GuideStep[] } {
  const next = withChange(now, change);
  const parts = changed(now, next);
  if (parts.length === 0) throw new Error('The affiliate settings are already like that, so there is nothing to change.');
  const steps: GuideStep[] = [
    { anchor: 'button', target: 'Settings', path: SCREEN, title: 'Open Settings', body: 'Nothing changes until you save.', advance: 'click' },
  ];
  let tab: Part['tab'] = 'Earning';
  for (const part of parts) {
    if (part.tab && part.tab !== tab) {
      tab = part.tab;
      steps.push({ ...press(tab), title: `Open ${tab}`, body: '' });
    }
    const step = part.step(next);
    /* A box that only now appears already holds this value. */
    if (step.advance === 'input' && step.value === part.step(now).value) continue;
    const from = part.say(now);
    const to = part.say(next)!;
    const body = from === null ? `Make it ${to}.` : `From ${from} to ${to}.`;
    steps.push(
      step.advance === 'click'
        ? { ...step, title: `Choose ${step.target}`, body: '' }
        : step.advance === 'input'
          ? { ...step, title: part.what, body }
          : part.what === 'Levels'
            ? { ...step, title: 'Set the levels', body: `Make the lines read: ${to}.` }
            : to === 'on' || to === 'off'
              ? { ...step, title: `${to === 'on' ? 'Tick' : 'Untick'} this box`, body: '' }
              : { ...step, title: part.what, body: 'Empty this box for no limit.' },
    );
  }
  steps.push({ ...press('Save'), title: 'Save', body: next.open ? 'New orders use it straight away.' : 'The programme is off, so customers do not see it yet.' });
  return { title: 'Change the affiliate settings', path: SCREEN, steps };
}

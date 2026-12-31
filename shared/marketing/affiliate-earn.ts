export interface EarnRules {
  earnBy: 'order' | 'spend';
  /** Earned by any order that is big enough, when `earnBy` is order. */
  pointsPerOrder: number;
  /** `pointsPerStep` for every full `stepMinor`, up to `maxPoints`, when `earnBy` is spend. */
  stepMinor: number;
  pointsPerStep: number;
  maxPoints: number | null;
  minOrderMinor: number;
}

export interface FriendRules {
  friendPercentBps: number;
  friendMinOrderMinor: number;
  friendMaxOffMinor: number | null;
}

const MOST_POINTS = 1_000_000;

/** What one order is worth to the affiliate. `spentMinor` is the items after discounts, without delivery or VAT. */
export function pointsFor(r: EarnRules, spentMinor: number): number {
  if (spentMinor < r.minOrderMinor) return 0;
  if (r.earnBy === 'order') return r.pointsPerOrder;
  return Math.min(Math.floor(spentMinor / r.stepMinor) * r.pointsPerStep, r.maxPoints ?? MOST_POINTS, MOST_POINTS);
}

/** What the buyer saves. `goodsMinor` is the items after any bulk discount. */
export function friendSaving(r: FriendRules, goodsMinor: number): number {
  if (goodsMinor < r.friendMinOrderMinor) return 0;
  return Math.min(Math.round((goodsMinor * r.friendPercentBps) / 10_000), r.friendMaxOffMinor ?? Number.MAX_SAFE_INTEGER);
}

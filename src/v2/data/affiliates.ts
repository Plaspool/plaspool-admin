import { apiFetch } from '../../data/api';
import type { EarnRules, FriendRules } from '../../../shared/marketing/affiliate-earn';

export interface AffiliateSettings extends EarnRules, FriendRules {
  open: boolean;
  pointValueMinor: number;
  minPayoutPoints: number;
  ownDiscount: boolean;
  minItems: number;
  tiers: { fromMinor: number; percentBps: number }[];
  revision: number;
}

export interface Affiliate {
  email: string;
  name: string | null;
  code: string | null;
  active: boolean;
  joinedAt: number;
  balance: number;
  waiting: number;
  earned: number;
  orders: number;
}

export interface Payout {
  id: string;
  email: string;
  name: string | null;
  points: number;
  amountMinor: number;
  bankName: string;
  accountNumber: string;
  accountName: string;
  status: 'requested' | 'paid' | 'declined';
  note: string | null;
  createdAt: number;
  decidedAt: number | null;
}

export interface SaleToCheck {
  id: string;
  affiliate: string;
  points: number;
  reason: 'affiliate_phone' | 'affiliate_browser' | 'repeat_browser' | 'busy_network' | 'no_device';
  orderId: string;
  orderNumber: string;
  buyer: string | null;
  totalMinor: number;
  createdAt: number;
}

export interface AffiliateEntry {
  id: string;
  kind: 'sale' | 'voucher' | 'payout' | 'payout_return' | 'manual';
  points: number;
  state: 'ready' | 'waiting' | 'cancelled';
  review: 'waiting' | 'counted' | 'refused' | null;
  note: string | null;
  orderNumber: string | null;
  voucherCode: string | null;
  createdAt: number;
}

const BASE = '/marketing/affiliates';

export const affiliatesApi = {
  list: (signal?: AbortSignal) =>
    apiFetch<{ settings: AffiliateSettings; affiliates: Affiliate[]; payouts: Payout[]; checks: SaleToCheck[]; applications: number }>(BASE, { signal }),
  person: (email: string, signal?: AbortSignal) =>
    apiFetch<{
      link: string;
      application: { questions: { key: string; label: string; kind: string }[]; answers: Record<string, string> };
      affiliate: Pick<Affiliate, 'balance' | 'waiting'>;
      entries: AffiliateEntry[];
    }>(
      `${BASE}/people/${encodeURIComponent(email)}`,
      { signal },
    ),
  saveSettings: ({ revision, ...next }: AffiliateSettings) =>
    apiFetch(`${BASE}/settings`, { method: 'PUT', body: { ...next, expectedRevision: revision } }),
  givePoints: (email: string, points: number, note: string) =>
    apiFetch(`${BASE}/people/${encodeURIComponent(email)}/points`, { method: 'POST', body: { points, note } }),
  decideSale: (id: string, decision: 'counted' | 'refused') =>
    apiFetch(`${BASE}/sales/${encodeURIComponent(id)}/decision`, { method: 'POST', body: { decision } }),
  decide: (id: string, decision: 'paid' | 'declined', note?: string) =>
    apiFetch(`${BASE}/payouts/${encodeURIComponent(id)}/decision`, { method: 'POST', body: { decision, ...(note ? { note } : {}) } }),
};

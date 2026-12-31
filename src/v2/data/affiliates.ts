import { apiFetch } from '../../data/api';

export interface AffiliateSettings {
  open: boolean;
  pointsPerOrder: number;
  pointValueMinor: number;
  minOrderMinor: number;
  minPayoutPoints: number;
  minItems: number;
  tiers: { fromMinor: number; percentBps: number }[];
  onBulk: boolean;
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

export interface AffiliateEntry {
  id: string;
  kind: 'sale' | 'voucher' | 'payout' | 'payout_return' | 'manual';
  points: number;
  state: 'ready' | 'waiting' | 'cancelled';
  note: string | null;
  orderNumber: string | null;
  voucherCode: string | null;
  createdAt: number;
}

const BASE = '/marketing/affiliates';

export const affiliatesApi = {
  list: (signal?: AbortSignal) =>
    apiFetch<{ settings: AffiliateSettings; affiliates: Affiliate[]; payouts: Payout[]; applications: number }>(BASE, { signal }),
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
  decide: (id: string, decision: 'paid' | 'declined', note?: string) =>
    apiFetch(`${BASE}/payouts/${encodeURIComponent(id)}/decision`, { method: 'POST', body: { decision, ...(note ? { note } : {}) } }),
};

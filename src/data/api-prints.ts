import { apiFetch } from './api';

export type PrintStatus = 'awaiting_file' | 'submitted' | 'quoted' | 'printing' | 'done' | 'declined' | 'cancelled';

export interface PrintJob {
  id: string;
  reference: string;
  customerEmail: string | null;
  status: PrintStatus;
  spec: {
    name: string;
    material: string;
    colour: string;
    quantity: number;
    size: string;
    strength: string;
    quality: string;
    purpose?: string;
    neededBy?: string;
    notes?: string;
    modelUrl?: string;
  };
  address: Record<string, unknown>;
  hasFile: boolean;
  fileName: string | null;
  fileSize: number | null;
  quoteAmount: number | null;
  quoteNote: string | null;
  orderNumber: string | null;
  createdAt: number;
}

const one = (id: string) => `/shop/admin/prints/${encodeURIComponent(id)}`;

export const printsApi = {
  list: (signal?: AbortSignal) => apiFetch<{ items: PrintJob[] }>('/shop/admin/prints', { signal }),
  get: (id: string, signal?: AbortSignal) =>
    apiFetch<{ print: PrintJob; downloadUrl: string | null }>(one(id), { signal }),
  quote: (id: string, body: { amountMinor: number; weightGrams: number; note?: string }) =>
    apiFetch<{ print: PrintJob }>(`${one(id)}/quote`, { method: 'POST', body }),
  move: (id: string, status: 'printing' | 'done' | 'declined') =>
    apiFetch<{ print: PrintJob }>(one(id), { method: 'PATCH', body: { status } }),
};

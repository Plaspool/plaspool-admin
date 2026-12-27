import { API_BASE, apiFetch } from './api';

export type PrintStatus = 'awaiting_file' | 'submitted' | 'quoted' | 'printing' | 'done' | 'declined' | 'cancelled';

export type PrintStage = PrintStatus | 'paid' | 'shipped' | 'delivered';

export interface PrintSettings {
  page: 'hidden' | 'open' | 'paused';
  materials: { name: string; on: boolean; without: string[] }[];
  notSure: boolean;
  colours: { name: string; hex: string; on: boolean }[];
  otherColours: boolean;
  maxSize: [number, number, number] | null;
  maxFileMb: number;
  turnaround: string;
  revision: number;
}

export interface PrintJob {
  id: string;
  reference: string;
  customerEmail: string | null;
  status: PrintStatus;
  stage: PrintStage;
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
  quoteWeight: number | null;
  leadDays: number | null;
  staffNote: string;
  orderId: string | null;
  orderNumber: string | null;
  createdAt: number;
}

const one = (id: string) => `/shop/admin/prints/${encodeURIComponent(id)}`;

export const printsApi = {
  list: (signal?: AbortSignal) => apiFetch<{ items: PrintJob[] }>('/shop/admin/prints', { signal }),
  get: (id: string, signal?: AbortSignal) =>
    apiFetch<{ print: PrintJob; downloadUrl: string | null }>(one(id), { signal }),
  quote: (id: string, body: { amountMinor: number; weightGrams: number; leadDays?: number; note?: string }) =>
    apiFetch<{ print: PrintJob }>(`${one(id)}/quote`, { method: 'POST', body }),
  move: (id: string, status: 'printing' | 'done' | 'declined', note?: string) =>
    apiFetch<{ print: PrintJob }>(one(id), { method: 'PATCH', body: { status, ...(note ? { note } : {}) } }),
  saveNote: (id: string, staffNote: string) =>
    apiFetch<{ print: PrintJob }>(one(id), { method: 'PATCH', body: { staffNote } }),
  model: async (id: string): Promise<ArrayBuffer> => {
    const res = await fetch(`${API_BASE}${one(id)}/file`, { credentials: 'include' });
    if (!res.ok) throw new Error('model');
    return res.arrayBuffer();
  },
  settings: (signal?: AbortSignal) => apiFetch<{ settings: PrintSettings }>('/shop/admin/prints/settings', { signal }),
  saveSettings: (settings: PrintSettings) =>
    apiFetch<{ settings: PrintSettings }>('/shop/admin/prints/settings', { method: 'PUT', body: settings }),
};

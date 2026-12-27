import { apiFetch, apiStream } from './api';
import type { AssistantChat, AssistantEvent, AssistantMessage, AssistantUsage } from '../../shared/assistant';

const BASE = '/shop/admin/assistant';

export interface AssistantAsk {
  chatId: string | null;
  question: string;
  quote: string | null;
  page: { days?: number; category?: string; source?: string; discount?: string; path?: string; screen?: string; text?: string };
}

export const assistantApi = {
  usage: async () => (await apiFetch<{ usage: AssistantUsage }>(`${BASE}/usage`)).usage,
  chats: async (signal?: AbortSignal) => (await apiFetch<{ chats: AssistantChat[] }>(`${BASE}/chats`, { signal })).chats,
  chat: (id: string) =>
    apiFetch<{ chat: AssistantChat; messages: AssistantMessage[] }>(`${BASE}/chats/${encodeURIComponent(id)}`, { id, subject: 'Chat' }),
  remove: (id: string) =>
    apiFetch<{ ok: true }>(`${BASE}/chats/${encodeURIComponent(id)}`, { method: 'DELETE', id, subject: 'Chat' }),
  rate: (id: string, rating: AssistantMessage['rating'], reason?: string) =>
    apiFetch<{ ok: true }>(`${BASE}/messages/${encodeURIComponent(id)}/rating`, { method: 'PUT', body: { rating, reason }, id, subject: 'Answer' }),
  ask: (body: AssistantAsk, signal: AbortSignal, onEvent: (event: AssistantEvent) => void) =>
    apiStream<AssistantEvent>(`${BASE}/ask`, { method: 'POST', body, signal }, onEvent),
};

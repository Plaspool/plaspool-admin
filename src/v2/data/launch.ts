import { apiFetch } from '../../data/api';
import type { AudienceReach, PromotionLaunch } from '../../../shared/marketing/launch';
import type { Audience } from '../../data/api-marketing';
import { useAsync } from '../lib/useAsync';

export { SHOP_POSTS } from '../../../shared/marketing/launch';
export type { AudienceReach, LaunchBanner, LaunchPost, PromotionLaunch } from '../../../shared/marketing/launch';

const at = (id: string) => `/marketing/promotions/${encodeURIComponent(id)}`;

export const launchApi = {
  reach: (signal?: AbortSignal) =>
    apiFetch<{ reach: AudienceReach }>('/marketing/audiences/reach', { signal }).then((r) => r.reach),
  get: (id: string, signal?: AbortSignal) =>
    apiFetch<{ launch: PromotionLaunch }>(`${at(id)}/launch`, { id, subject: 'Promotion', signal }).then((r) => r.launch),
  linkPost: (id: string, ref: string, endsAt: number | null) =>
    apiFetch<{ launch: PromotionLaunch }>(`${at(id)}/posts/${encodeURIComponent(ref)}`, {
      method: 'PUT',
      body: { endsAt },
      id: ref,
      subject: 'Post',
    }).then((r) => r.launch),
  unlinkPost: (id: string, ref: string) =>
    apiFetch<{ launch: PromotionLaunch }>(`${at(id)}/posts/${encodeURIComponent(ref)}`, {
      method: 'DELETE',
      id: ref,
      subject: 'Post',
    }).then((r) => r.launch),
};

export function useReach(): AudienceReach | null {
  return useAsync((signal) => launchApi.reach(signal), []).data ?? null;
}

const COUNT = new Intl.NumberFormat('en-NG');

export function peopleWords(n: number): string {
  return n === 0 ? 'Nobody yet' : n === 1 ? '1 person' : `About ${COUNT.format(n)} people`;
}

/** Everyone includes visitors we have never met, so the count is a floor. */
export function reachWords(audience: Pick<Audience, 'id' | 'kind'>, reach: AudienceReach | null): string | null {
  const n = reach?.audiences[audience.id];
  if (n === undefined) return null;
  return audience.kind === 'everyone' ? everyoneWords(n) : peopleWords(n);
}

export function everyoneWords(n: number | undefined): string {
  return n === undefined ? 'Every visitor' : `${COUNT.format(n)} people we know, plus new visitors`;
}

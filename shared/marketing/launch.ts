import type { DerivedBannerStatus } from './banners';

/** Posts written in the storefront's code. The admin has no row for these. */
export const SHOP_POSTS: readonly { slug: string; title: string }[] = [
  { slug: 'why-become-a-plaspool-educator', title: 'Why become a PlaSpool educator' },
];

export interface AudienceReach {
  kinds: Record<string, number>;
  audiences: Record<string, number>;
}

export interface LaunchBanner {
  id: string;
  title: string;
  placement: 'top_bar' | 'popup' | 'section';
  status: 'draft' | 'live' | 'archived';
  state: DerivedBannerStatus;
  startsAt: number | null;
  endsAt: number | null;
  imageId: string | null;
  audienceName: string | null;
  /** Null when the banner is open to everybody, so there is no count to give. */
  reach: number | null;
  revision: number;
}

export interface LaunchPost {
  ref: string;
  slug: string | null;
  title: string;
  status: 'draft' | 'published' | 'archived' | 'trash' | 'missing';
  endsAt: number | null;
}

export interface PromotionLaunch {
  promotionId: string;
  open: boolean;
  members: number;
  /** People the discount reaches: the audience plus the members. */
  reach: number;
  everyone: boolean;
  banners: LaunchBanner[];
  posts: LaunchPost[];
}

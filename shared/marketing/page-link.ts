export type Site =
  | 'tiktok' | 'instagram' | 'youtube' | 'facebook' | 'x' | 'whatsapp' | 'telegram' | 'linkedin' | 'threads' | 'website';

export interface PageLink {
  url: string;
  site: Site;
  /** "TikTok", or "Website". */
  siteName: string;
  /** "@name" where the address says so, otherwise the address itself. */
  who: string;
}

const SITES: { site: Site; name: string; hosts: string[] }[] = [
  { site: 'tiktok', name: 'TikTok', hosts: ['tiktok.com'] },
  { site: 'instagram', name: 'Instagram', hosts: ['instagram.com', 'instagr.am'] },
  { site: 'youtube', name: 'YouTube', hosts: ['youtube.com', 'youtu.be'] },
  { site: 'facebook', name: 'Facebook', hosts: ['facebook.com', 'fb.com', 'fb.me'] },
  { site: 'x', name: 'X', hosts: ['x.com', 'twitter.com'] },
  { site: 'whatsapp', name: 'WhatsApp', hosts: ['whatsapp.com', 'wa.me'] },
  { site: 'telegram', name: 'Telegram', hosts: ['t.me', 'telegram.me'] },
  { site: 'linkedin', name: 'LinkedIn', hosts: ['linkedin.com'] },
  { site: 'threads', name: 'Threads', hosts: ['threads.net', 'threads.com'] },
];

const TRACKING = /^(utm_.+|fbclid|gclid)$/i;
const SOCIAL_TRACKING = /^(_[a-z]|igsh|igshid|si|s|t|mibextid|rdid|share_url|is_from_webapp|sender_device|feature|ref|ref_src)$/i;
const NOT_A_NAME = new Set([
  'p', 'reel', 'reels', 'stories', 'explore', 'tv', 'share', 'watch', 'shorts', 'playlist', 'results', 'home', 'i',
  'search', 'intent', 'hashtag', 'groups', 'events', 'story.php', 'permalink.php', 'photo.php', 'profile.php', 'joinchat',
]);

function nameIn(site: Site, host: string, parts: string[]): string | null {
  const [first = '', second = ''] = parts;
  if (site === 'tiktok') return first.startsWith('@') ? first : null;
  if (site === 'youtube') {
    if (first.startsWith('@')) return first;
    return (first === 'c' || first === 'user') && second ? second : null;
  }
  if (site === 'linkedin') return (first === 'in' || first === 'company') && second ? second : null;
  if (site === 'whatsapp') {
    if (host === 'chat.whatsapp.com') return 'Group invite';
    if (first === 'channel') return 'Channel';
    return host.endsWith('wa.me') && /^\d+$/.test(first) ? `+${first}` : null;
  }
  if (NOT_A_NAME.has(first.toLowerCase())) return null;
  if (site === 'facebook') return first === 'people' ? second || null : host.endsWith('fb.me') ? null : first;
  if (site === 'telegram' && first.startsWith('+')) return 'Group invite';
  return first.startsWith('@') ? first : `@${first}`;
}

/** Reads an address someone typed. `null` when it is not one a browser could open. */
export function readPageLink(text: string): PageLink | null {
  const raw = text.trim();
  if (raw === '' || /\s/.test(raw)) return null;
  let url: URL;
  try {
    url = new URL(/^[a-z][a-z\d+.-]*:\/\//i.test(raw) ? raw : `https://${raw}`);
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username !== '' || url.password !== '') return null;
  const host = url.hostname.toLowerCase().replace(/^www\./, '');
  if (!/^[^.].*\.[a-z][a-z\d-]+$/.test(host)) return null;

  const known = SITES.find((s) => s.hosts.some((h) => host === h || host.endsWith(`.${h}`)));
  for (const key of [...url.searchParams.keys()]) {
    if (TRACKING.test(key) || (known && SOCIAL_TRACKING.test(key))) url.searchParams.delete(key);
  }
  let path = url.pathname.replace(/\/+$/, '');
  try {
    path = decodeURIComponent(path);
  } catch {
    /* A stray percent sign: show the address as it is. */
  }
  if (!known) return { url: url.href, site: 'website', siteName: 'Website', who: `${host}${path}` };

  const parts = path.split('/').filter(Boolean);
  if (parts.length === 0) return null;
  url.protocol = 'https:';
  return { url: url.href, site: known.site, siteName: known.name, who: nameIn(known.site, host, parts) ?? `${host}${path}` };
}

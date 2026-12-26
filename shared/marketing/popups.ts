export const POPUP_TEMPLATES = ['picture_left', 'picture_top', 'picture_full', 'offer', 'corner'] as const;
export type PopupTemplate = (typeof POPUP_TEMPLATES)[number];

export const POPUP_PAGES = ['all', 'home', 'products'] as const;
export type PopupPages = (typeof POPUP_PAGES)[number];

export interface PopupSettings {
  template: PopupTemplate;
  /** How many times one person sees it. Null means no limit. */
  times: number | null;
  /** The least time between two showings. 0 means every visit. */
  gapHours: number;
  /** `account` counts a signed-in customer once across all their devices. */
  countBy: 'device' | 'account';
  delaySeconds: number;
  pages: PopupPages;
  showEnd: boolean;
}

export const POPUP_DEFAULTS: PopupSettings = {
  template: 'picture_left',
  times: 1,
  gapHours: 24,
  countBy: 'device',
  delaySeconds: 0,
  pages: 'all',
  showEnd: false,
};

export const POPUP_TEMPLATE_COPY: Record<PopupTemplate, { label: string; help: string; picture: boolean }> = {
  picture_left: { label: 'Picture left', help: 'Picture on one side, words on the other.', picture: true },
  picture_top: { label: 'Picture on top', help: 'A wide picture with centred words below.', picture: true },
  picture_full: { label: 'Full picture', help: 'The picture fills the popup and the words sit on it.', picture: true },
  offer: { label: 'Big offer', help: 'Your brand colour and a large headline. No picture needed.', picture: false },
  corner: { label: 'Corner card', help: 'A small card in the corner. People can keep shopping.', picture: true },
};

export function popupSettings(raw: unknown): PopupSettings {
  const value = typeof raw === 'string' ? (JSON.parse(raw) as unknown) : raw;
  return { ...POPUP_DEFAULTS, ...(value && typeof value === 'object' ? (value as Partial<PopupSettings>) : {}) };
}

const plural = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

export function popupLimitWords(p: PopupSettings): string {
  const gap =
    p.gapHours === 0
      ? 'on every visit'
      : p.gapHours % 24 === 0
        ? p.gapHours === 24
          ? 'at most once a day'
          : `at most once every ${p.gapHours / 24} days`
        : `at most once every ${plural(p.gapHours, 'hour')}`;
  const who = p.countBy === 'account' ? 'person, across all their devices' : 'device';
  if (p.times === 1) return `Shows once per ${who}.`;
  return p.times === null
    ? `Keeps showing, ${gap}, until they press the button.`
    : `Shows up to ${p.times} times per ${who}, ${gap}.`;
}

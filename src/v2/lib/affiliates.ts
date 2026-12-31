import { money } from './format';

export const points = (n: number) => `${n.toLocaleString('en-NG')} ${Math.abs(n) === 1 ? 'point' : 'points'}`;
export const naira = (minor: number) => money(minor, 'NGN');
export const reason = (cause: unknown) => (cause instanceof Error && cause.message ? cause.message : 'Check your connection and try again.');
export const kobo = (text: string) => {
  const n = Number(text.replace(/,/g, ''));
  return text.trim() !== '' && Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
};
export const whole = (text: string, min: number) => {
  const n = Number(text.replace(/,/g, ''));
  return text.trim() !== '' && Number.isInteger(n) && n >= min ? n : null;
};

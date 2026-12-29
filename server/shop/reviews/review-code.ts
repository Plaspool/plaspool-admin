import { createHmac, timingSafeEqual } from 'node:crypto';
import { getEnv } from '../../env';

const ALPHABET = 'abcdefghijkmnpqrstuvwxyz23456789';

function signature(orderNumber: string): string {
  const bytes = createHmac('sha256', getEnv().SESSION_SECRET).update(`shop-review-code:v1.${orderNumber}`).digest();
  return [...bytes.subarray(0, 8)].map((byte) => ALPHABET[byte % ALPHABET.length]).join('');
}

/** What follows `/r/` in a review link. It only works for somebody signed in. */
export const reviewCode = (orderNumber: string): string => `${orderNumber}-${signature(orderNumber)}`;

/** The order a code names, and whether its signature is ours. `null` when it is not a code at all. */
export function parseReviewCode(code: string): { orderNumber: string; signed: boolean } | null {
  const match = /^(\d{4}-\d{6,12}-[A-Z])(?:-([a-z2-9]{8}))?$/.exec(code);
  if (!match) return null;
  const [, orderNumber, given] = match;
  if (given === undefined) return { orderNumber, signed: false };
  return timingSafeEqual(Buffer.from(given), Buffer.from(signature(orderNumber)))
    ? { orderNumber, signed: true }
    : null;
}

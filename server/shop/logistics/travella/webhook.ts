import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * A Travella delivery older than this is refused. Same purpose as Fez's window —
 * stop a captured body being replayed against a parcel that has moved on — with
 * one difference that is not a shortcut: an event is only dropped when the
 * payload carried a timestamp WE COULD READ. See `timestampMs`.
 */
export const TRAVELLA_REPLAY_WINDOW_MS = 10 * 60_000;

/** The events this shop acts on. Anything else that verifies is logged and ignored. */
export const TRAVELLA_EVENTS = ['package.status_changed'] as const;

/** `sha256=<hex>`, and bare hex, both accepted. */
const signatureOf = (header: string): string | null => {
  const value = header.trim().toLowerCase();
  if (value === '') return null;
  const stripped = value.replace(/^sha256=/, '');
  return /^[0-9a-f]{64}$/.test(stripped) ? stripped : null;
};

/**
 * Epoch seconds, epoch milliseconds or an ISO date — because the exact format
 * has never been seen in a payload we captured. Travella documents a
 * `timestamp` on the event and its Laravel backend emits either form depending
 * on the cast on the model, and nothing in the docs says which is used here.
 */
function timestampMs(raw: unknown): number | null {
  if (typeof raw === 'number' && Number.isFinite(raw)) return raw > 1e12 ? raw : raw * 1000;
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed === '') return null;
    const asNumber = Number(trimmed);
    if (Number.isFinite(asNumber)) return asNumber > 1e12 ? asNumber : asNumber * 1000;
    const parsed = Date.parse(trimmed);
    if (!Number.isNaN(parsed)) return parsed;
  }
  return null;
}

const same = (a: string, b: string) => {
  const x = Buffer.from(a, 'utf8');
  const y = Buffer.from(b, 'utf8');
  return x.length === y.length && timingSafeEqual(x, y);
};

/**
 * Verify `X-Travella-Signature` and, only if it verifies, read the body.
 *
 * VERIFY BEFORE PARSE, as `fez/webhook.ts` does: the payload is parsed after the
 * HMAC over the RAW BYTES matches, so a byte changed in transit is never trusted
 * whatever it claims.
 *
 * TWO SECRET MODES, and the reason is honesty about what we know. Travella
 * documents `hash_hmac('sha256', $rawBody, $secret)` — which in PHP uses the
 * secret as literal ASCII — but no signed payload has ever been captured, because
 * registering a callback URL needs the dashboard bearer token that an API key
 * cannot obtain. If the real scheme instead treats the secret as a hex-encoded
 * key, accepting only the documented mode would drop every delivery silently and
 * the parcels would look frozen. Trying both is safe rather than sloppy: both
 * candidate MACS are derived FROM THE SECRET, so an attacker without it forges
 * neither. The mode that matched is returned so `diagnostics.ts` can report which
 * one staging actually received, and the pair can be narrowed to one once a real
 * delivery has been logged.
 *
 * `null` MEANS "DOES NOT VERIFY" and gives no reason — wrong key, tampered body,
 * stale timestamp, missing header are all one answer to whoever sent it.
 */
export function verifyTravellaWebhook(
  rawBody: Uint8Array,
  headers: Headers,
  secret: string,
  now: number,
): { payload: Record<string, unknown>; keyMode: 'ascii' | 'hex' } | null {
  const given = headers.get('x-travella-signature');
  if (!given) return null;
  const expected = signatureOf(given);
  if (!expected) return null;

  const raw = Buffer.from(rawBody);
  const ascii = createHmac('sha256', secret).update(raw).digest('hex');
  /* Only attempted when the secret IS a plausible hex key, so a secret that
     happens to be 64 hex characters is not quietly reinterpreted. */
  const asHex = /^[0-9a-f]{64}$/i.test(secret.trim()) ? createHmac('sha256', Buffer.from(secret.trim(), 'hex')).update(raw).digest('hex') : null;

  const matched = same(ascii, expected) ? 'ascii' : asHex !== null && same(asHex, expected) ? 'hex' : null;
  if (!matched) return null;

  let payload: unknown;
  try {
    payload = JSON.parse(raw.toString('utf8'));
  } catch {
    return null;
  }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null;
  const body = payload as Record<string, unknown>;

  /* An unreadable timestamp is not a rejection: it is a format we have not seen,
     and dropping a live status over a guess is the worse error. A readable one
     outside the window is dropped — and `service.ts#applyCourierUpdate` would
     not regress a shipped parcel anyway, so the window narrows the noise rather
     than being the only thing standing between a replay and a wrong timeline. */
  const at = timestampMs(body.timestamp);
  if (at !== null && Math.abs(now - at) > TRAVELLA_REPLAY_WINDOW_MS) return null;

  return { payload: body, keyMode: matched };
}

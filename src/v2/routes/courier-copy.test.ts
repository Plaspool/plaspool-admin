import { describe, expect, it } from 'vitest';
import {
  COURIER_COPY,
  PROVIDER_BLURB,
  PROVIDER_ENV,
  PROVIDER_LABEL,
  PROVIDER_SHORT,
  PROVIDER_WEBHOOK_ENV,
  QUOTE_COST,
  QUOTES_AGAINST_THE_BOX,
  SWITCH_EXTRA,
  courierStateBadge,
} from './courier-copy';
import type { CourierActiveId } from './courier-copy';

/**
 * The couriers this screen has to have words for. Derived from `PROVIDER_ENV`
 * rather than written out, so a courier that reaches the union without an entry
 * here is caught by the compile rather than by a reviewer.
 */
const ACTIVE = Object.keys(PROVIDER_ENV) as CourierActiveId[];

describe('courier copy', () => {
  /* Compared EXACTLY: a courier added to `CourierProviderId` and not to this
     table used to render as `undefined` in a card header. */
  it('names every provider in plain words', () => {
    expect(PROVIDER_LABEL).toEqual({ manual: 'By hand', fez: 'Fez Delivery', terminal: 'Terminal Africa', travella: 'Travella' });
  });

  /* Every sentence on this screen is now built by a function that takes a
     courier, so the guard has to CALL them. A walker over literal strings alone
     would have gone green while `webhookNotReady('travella')` returned
     `undefined cannot send status updates until undefined is set`. */
  it('has something true to say about every courier, in every sentence', () => {
    expect(ACTIVE.sort()).toEqual(['fez', 'terminal', 'travella']);
    const C = COURIER_COPY.settings;
    const d = C.diagnostics;
    for (const p of ACTIVE) {
      expect(PROVIDER_SHORT[p]).toBeTruthy();
      expect(PROVIDER_BLURB[p]).toBeTruthy();
      /* Both halves of the deaf-courier sentence: the name and the variable. A
         ternary over two couriers used to produce "undefined" for neither and
         "Terminal" for all three. */
      const notReady = C.webhookNotReady(p);
      expect(notReady).toContain(PROVIDER_WEBHOOK_ENV[p]);
      expect(notReady).toContain(PROVIDER_SHORT[p]);
      /* The cost claim tracks the cost map, in both directions — a sentence
         that promises "spends money" for a free courier is the same lie as the
         one that promises free for a paid one. */
      const paid = QUOTE_COST[p] !== null;
      expect(d.hint(p).includes('but')).toBe(paid);
      expect(d.quoteHint(p).includes('debits')).toBe(paid);
      expect(QUOTES_AGAINST_THE_BOX[p]).toEqual(p === 'terminal');
      expect(SWITCH_EXTRA[p] === null || SWITCH_EXTRA[p]!.length > 20).toBe(true);
    }
    expect(C.webhookNotReady('travella')).toContain('TRAVELLA_WEBHOOK_SECRET');
    expect(d.hint('travella')).toContain('₦100');
    expect(d.hint('fez')).toMatch(/Nothing here books anything or spends money\.$/);
  });

  it('maps every courier state to a badge with a plain label', () => {
    const states = ['draft', 'booked', 'picked_up', 'in_transit', 'delivered', 'returned', 'cancelled', 'failed', 'unknown'] as const;
    for (const s of states) {
      const badge = courierStateBadge(s);
      expect(badge.label).toMatch(/^[A-Z][a-z ]+$/);
      expect(['neutral', 'ok', 'warn', 'critical', 'info']).toContain(badge.tone);
    }
    expect(courierStateBadge('in_transit')).toEqual({ label: 'On its way', tone: 'info' });
    expect(courierStateBadge('delivered')).toEqual({ label: 'Delivered', tone: 'ok' });
    expect(courierStateBadge('failed')).toEqual({ label: 'Failed', tone: 'critical' });
    expect(courierStateBadge(null)).toBeNull();
  });
  it('never uses the banned words on screen', () => {
    const banned = /\b(provider|manual|shipment|fulfil?lment|label)\b/i;
    const walk = (v: unknown): string[] =>
      typeof v === 'string' ? [v] : v && typeof v === 'object' ? Object.values(v).flatMap(walk) : [];
    for (const s of walk(COURIER_COPY)) expect(s, s).not.toMatch(banned);
    /* The same rule for the sentences a function builds, per courier. */
    const built = ACTIVE.flatMap((p) => [
      COURIER_COPY.settings.webhookNotReady(p),
      COURIER_COPY.settings.shipFromIncomplete(PROVIDER_LABEL[p]),
      COURIER_COPY.settings.diagnostics.hint(p),
      COURIER_COPY.settings.diagnostics.quoteHint(p),
      COURIER_COPY.settings.switchModal.title(PROVIDER_LABEL[p]),
      COURIER_COPY.settings.switchModal.intro(PROVIDER_SHORT[p]),
      COURIER_COPY.settings.switchModal.wallet(PROVIDER_SHORT[p]),
      COURIER_COPY.settings.switchModal.confirm(PROVIDER_SHORT[p]),
      COURIER_COPY.dialog.weightsBlocking(PROVIDER_LABEL[p]),
      COURIER_COPY.dialog.weightsNoPermission(PROVIDER_LABEL[p]),
      COURIER_COPY.dialog.notConfiguredHere(PROVIDER_LABEL[p]),
      SWITCH_EXTRA[p] ?? '',
    ]);
    for (const s of built) expect(s, s).not.toMatch(banned);
  });

  /* The line that replaces "Carrier"/"Tracking number" when a courier is on:
     it has to name the courier and say the booking is a SEPARATE step, or the
     operator reads the modal as the whole job (which is what happened). */
  it('tells the packer that the booking happens on the next screen, and names the courier', () => {
    const line = COURIER_COPY.parcel.packFirst('Terminal Africa');
    expect(line).toContain('Terminal Africa');
    expect(line).toMatch(/next screen/);
  });

  /* Four outcome regions all called "result" are four regions called nothing —
     a screen reader lands on them and cannot tell which button they belong to. */
  it('names each courier test outcome region after its own button', () => {
    const d = COURIER_COPY.settings.diagnostics;
    const buttons = [d.connection, d.quote, d.selfTest, d.simulate];
    const names = buttons.map((b) => d.outcome(b));
    expect(new Set(names).size).toBe(4);
    for (const [i, name] of names.entries()) expect(name).toContain(buttons[i]);
  });
});

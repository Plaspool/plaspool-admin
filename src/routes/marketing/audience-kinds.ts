import type { AudienceKind } from '../../data/api-marketing';

/**
 * What each of the eight membership rules means, in the operator's words.
 *
 * ONE TABLE, THREE SCREENS, and it lives here rather than in any of them. The
 * Audiences screen needs the sentences because it is where a rule is chosen for
 * the first time. The banner editor needs them because it is where the choice is
 * CONSUMED: an operator picking a bucket called "Educators" in a banner form is
 * one click away from aiming a campaign at people who were never meant to be in
 * it, and the only thing that tells them which kind that bucket is, is this
 * sentence rendered under the picker. The promotion editor needs them for the same
 * reason now that a programme can be aimed (migration 1500), and a mis-aim there
 * costs money rather than a missing popup. A second copy would be a second truth,
 * and the two would drift the day a rule's semantics change.
 *
 * `Record<AudienceKind, …>` rather than a list, so a kind added in
 * `server/marketing/schema.ts` and `api-marketing.ts` is a COMPILE ERROR here.
 * That is the only reason the duplication across the boundary is safe, and it is
 * the reason the record carries the label beside the help: one thing to keep in
 * step with the union instead of two.
 *
 * Every sentence restates the membership check in
 * `server/marketing/audiences/membership.ts` rather than paraphrasing it. The two
 * that look alike (`signed_in_not_educator`, `not_subscribed`) are the ones where
 * a wrong pick costs a campaign nobody sees, so they are the ones written most
 * carefully — and the section's own copy guard globs `./marketing/**`, so the
 * words in here are held to the same naming rule as the screens that render
 * them. Which is also why this file says "the copy guard" rather than naming it:
 * a filename that carries a banned word cannot be used to cite itself.
 */
export const KIND_COPY: Record<AudienceKind, { label: string; help: string }> = {
  everyone: {
    label: 'Everyone',
    help: 'Every visitor, signed in or not. The same as aiming at nothing, and reads clearer in a list.',
  },
  signed_in: {
    label: 'Signed in',
    help: 'Only visitors whose session resolves to a shop account. A guest browsing is not in it.',
  },
  signed_in_not_educator: {
    label: 'Signed in, not an educator',
    help: 'Signed in, and NOT yet marked as an educator. This is the offer-everybody-sees-but-them bucket: nobody is marked yet, so today it is every signed-in customer.',
  },
  subscribed: {
    label: 'Subscribed to email',
    help: 'Anyone holding a live newsletter subscription. The check needs an address to look up, so an account with none is not in it.',
  },
  not_subscribed: {
    label: 'Not subscribed',
    help: 'The opposite half, and the one that surprises people: a visitor with no address on file is NOT here either, because there is nothing to check. Signed in, no subscription, is the row this catches.',
  },
  has_basket: {
    label: 'Has an open basket',
    help: 'Anyone with a basket that is still open and holds at least one line — by account, or by an email already typed into one. Empty baskets do not count.',
  },
  has_ordered: {
    label: 'Has ordered before',
    help: 'Anyone with at least one paid, fulfilled or partially refunded order — matched by account, or by an address that already appears on one, so a guest who has bought before is in it.',
  },
  has_basket_not_ordered: {
    label: 'Basket, never bought',
    help: 'An open basket holding at least one line AND no paid order yet — the cart-abandonment bucket. Not the same people as “Has an open basket”: a returning customer with something in their basket is in that one and not this one.',
  },
};

/** Picker order is declaration order, which is why the map above reads easiest-first. */
export const KIND_OPTIONS = (Object.keys(KIND_COPY) as AudienceKind[]).map((kind) => ({
  value: kind,
  label: KIND_COPY[kind].label,
}));

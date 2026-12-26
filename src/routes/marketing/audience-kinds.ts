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
  everyone: { label: 'Everyone', help: 'Every visitor, signed in or not.' },
  signed_in: { label: 'Signed in', help: 'Customers who are signed in.' },
  signed_in_not_educator: {
    label: 'Signed in, not an educator',
    help: 'Signed-in customers who are not approved educators.',
  },
  subscribed: { label: 'Newsletter subscribers', help: 'People who get your newsletter.' },
  not_subscribed: {
    label: 'Not subscribed',
    help: 'People whose email we know but who do not get your newsletter.',
  },
  has_basket: { label: 'Has items in the basket', help: 'People with something in their basket now.' },
  has_ordered: { label: 'Has bought before', help: 'People with at least one paid order, guests included.' },
  has_basket_not_ordered: {
    label: 'Basket, never bought',
    help: 'People with something in their basket who have never bought.',
  },
};

/** Picker order is declaration order, which is why the map above reads easiest-first. */
export const KIND_OPTIONS = (Object.keys(KIND_COPY) as AudienceKind[]).map((kind) => ({
  value: kind,
  label: KIND_COPY[kind].label,
}));

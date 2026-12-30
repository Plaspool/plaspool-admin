import { useState } from 'react';
import { Send } from 'lucide-react';
import { shopApi, type ShopBuyer } from '../../../data/api-shop';
import { serverWords } from '../../../data/errors';
import { shortDate } from '../../lib/format';
import { Badge, Button } from '../../ui/primitives';
import { useToast } from '../../ui/Toast';

const WEEK = 7 * 86_400_000;

const REFUSED = {
  already_reviewed: 'They already left a review',
  nothing_sent: 'Nothing has been sent to them yet',
  asked_recently: 'They were asked in the last 7 days',
} as const;

/** Who has left a review, and the button that asks the ones who have not. */
export function ReviewCell({
  buyer,
  onAsked,
}: {
  buyer: Pick<ShopBuyer, 'email' | 'displayName' | 'reviewCount' | 'reviewState' | 'reviewAskedAt'>;
  onAsked: (askedAt: number) => void;
}) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);

  if (buyer.reviewState === 'left') {
    return (
      <Badge tone="ok">
        {buyer.reviewCount} {buyer.reviewCount === 1 ? 'review' : 'reviews'}
      </Badge>
    );
  }
  if (buyer.reviewState === 'none') return <span className="muted">Nothing sent yet</span>;
  if (buyer.reviewAskedAt !== null && Date.now() - buyer.reviewAskedAt < WEEK) {
    return <span className="muted">Asked {shortDate(buyer.reviewAskedAt)}</span>;
  }

  async function ask() {
    setBusy(true);
    try {
      const result = await shopApi.askForReview(buyer.email);
      if (result.askedAt !== null) onAsked(result.askedAt);
      if (result.sent) toast.show(`Review email sent to ${buyer.displayName || buyer.email}`);
      else toast.show(REFUSED[result.reason]);
    } catch (cause) {
      toast.show(serverWords(cause, 'Could not send the email'), 'critical');
    } finally {
      setBusy(false);
    }
  }

  return (
    <Button busy={busy} onClick={() => void ask()}>
      {busy ? null : <Send aria-hidden="true" />}
      Ask for review
    </Button>
  );
}

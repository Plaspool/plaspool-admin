import { useState } from 'react';
import type { Discount } from '../../data/api-marketing';
import { discountsApi, parseWhen } from '../data/discounts';
import type { Promotion } from '../data/promotions';
import { localInput } from '../lib/format';
import { TextArea, TextField } from '../ui/Field';
import { Modal } from '../ui/Modal';
import { Banner, Button } from '../ui/primitives';
import { useToast } from '../ui/Toast';

export function DiscountEdit({
  discount,
  promotion,
  onClose,
  onSaved,
}: {
  discount: Discount;
  promotion?: Promotion;
  onClose: () => void;
  onSaved: () => void;
}) {
  const toast = useToast();
  const [starts, setStarts] = useState(localInput(discount.startsAt));
  const [ends, setEnds] = useState(localInput(discount.endsAt));
  const [limit, setLimit] = useState(discount.maxRedemptions === null ? '' : String(discount.maxRedemptions));
  const [note, setNote] = useState(discount.note ?? '');
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);

  const startsAt = starts === localInput(discount.startsAt) ? discount.startsAt : parseWhen(starts);
  const endsAt = ends === localInput(discount.endsAt) ? discount.endsAt : parseWhen(ends);
  const max = limit.trim() === '' ? null : Number(limit);
  const dateError = startsAt !== null && endsAt !== null && endsAt <= startsAt ? 'This must be after it starts.' : null;
  const limitError = max !== null && (!Number.isInteger(max) || max < 1) ? 'Use a whole number, 1 or more.' : null;
  const patch = {
    ...(startsAt !== discount.startsAt ? { startsAt } : {}),
    ...(endsAt !== discount.endsAt ? { endsAt } : {}),
    ...(max !== discount.maxRedemptions ? { maxRedemptions: max } : {}),
    ...(note.trim() !== (discount.note ?? '') ? { note: note.trim() || null } : {}),
  };

  async function save() {
    setBusy(true);
    setFailed(null);
    try {
      await discountsApi.update(discount.id, discount.revision, patch);
      toast.show(`${discount.code} saved`);
      onSaved();
    } catch (cause) {
      setFailed(cause instanceof Error && cause.message ? cause.message : 'Check your connection and try again.');
      setBusy(false);
    }
  }

  return (
    <Modal
      title={`Edit ${discount.combo?.label ?? discount.code}`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button
            tone="primary"
            busy={busy}
            disabled={Object.keys(patch).length === 0 || dateError !== null || limitError !== null}
            onClick={() => void save()}
          >
            Save
          </Button>
        </>
      }
    >
      <div className="stack">
        {failed ? (
          <Banner tone="critical" title="Couldn’t save that">
            {failed}
          </Banner>
        ) : null}
        <TextField label="Starts" type="datetime-local" value={starts} hint="Empty means now." onChange={(e) => setStarts(e.target.value)} />
        <TextField
          label="Ends"
          type="datetime-local"
          value={ends}
          error={dateError}
          hint={promotion ? `Empty means no end. It also stops when ${promotion.name} does.` : 'Empty means no end.'}
          onChange={(e) => setEnds(e.target.value)}
        />
        <TextField
          label="Times it can be used"
          inputMode="numeric"
          value={limit}
          error={limitError}
          hint={`Used ${discount.redeemedCount} so far. Empty means no limit.`}
          onChange={(e) => setLimit(e.target.value)}
        />
        <TextArea label="Note for the team" rows={2} maxLength={500} value={note} onChange={(e) => setNote((e.target as unknown as HTMLTextAreaElement).value)} />
      </div>
    </Modal>
  );
}

import { useState } from 'react';
import { ArrowDown } from 'lucide-react';
import { shopApi, type ShopOrder, type ShopOrderLine } from '../../data/api-shop';
import { ApiError } from '../../data/errors';
import { money } from '../lib/format';
import { SelectField, TextArea, Toggle } from '../ui/Field';
import { PhotoStrip } from '../ui/Img';
import { Modal } from '../ui/Modal';
import { Button } from '../ui/primitives';
import { useToast } from '../ui/Toast';
import { STALE_ORDER } from './manual-order-copy';
import { VariantPicker, type PickedVariant } from './VariantPicker';

const REFUSED: Record<string, string> = {
  not_enough_stock: 'There isn’t enough of that item in stock. Nothing was changed.',
  already_packed: 'Some of these are already in a parcel. Cancel the parcel first.',
  order_closed: 'This order can’t be changed any more.',
  same_item: 'That is the item already on the order.',
  photoIds: 'A photo did not finish uploading. Remove it and add it again.',
  mystery_box: 'Mystery boxes can’t be swapped here.',
};

const nameOf = (title: string, options: Record<string, string>) =>
  [title, ...Object.values(options).filter(Boolean)].join(' · ');

/** Swap an item the customer ordered by mistake, before it is packed. */
export function ChangeItemModal({
  order,
  line,
  onClose,
  onDone,
}: {
  order: ShopOrder;
  line: ShopOrderLine;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const left = line.qty - line.fulfilledQty;
  const [picked, setPicked] = useState<PickedVariant | null>(null);
  const [qty, setQty] = useState(left);
  const [notify, setNotify] = useState(true);
  const [note, setNote] = useState('');
  const [photoIds, setPhotoIds] = useState<string[]>([]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const same = picked?.variantId === line.variantId;
  const short = picked?.available != null && picked.available < qty;
  const problem = same ? REFUSED.same_item : short ? `Only ${picked?.available} in stock.` : null;
  const paid = Math.round((line.lineTotal * qty) / line.qty);
  const difference = picked?.price && picked.price.currency === order.currency ? picked.price.amount * qty - paid : 0;

  async function save() {
    if (!picked || problem || busy || (notify && uploading)) return;
    setBusy(true);
    setError(null);
    try {
      await shopApi.changeOrderItem(order.id, line.id, {
        variantId: picked.variantId,
        qty,
        baseRevision: order.revision,
        notify,
        ...(notify && note.trim() ? { note: note.trim() } : {}),
        ...(notify && photoIds.length ? { photoIds } : {}),
      });
      toast.show(notify ? 'Item changed. The customer will get an email.' : 'Item changed');
      onDone();
    } catch (cause) {
      setBusy(false);
      const detail = cause instanceof ApiError ? (cause.body as { detail?: string } | undefined)?.detail : undefined;
      if (cause instanceof ApiError && cause.status === 409) setError(STALE_ORDER);
      else if (detail && REFUSED[detail]) setError(REFUSED[detail]);
      else setError(cause instanceof Error && cause.message ? cause.message : 'Something went wrong.');
    }
  }

  return (
    <Modal
      title="Change item"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button tone="primary" busy={busy} disabled={!picked || Boolean(problem) || (notify && uploading)} onClick={() => void save()}>
            Change item
          </Button>
        </>
      }
    >
      <div className="stack">
        <div className="swap">
          <div>
            <span className="muted">Ordered</span>
            <strong>{`${qty} × ${nameOf(line.title, line.optionValues)}`}</strong>
          </div>
          <ArrowDown aria-hidden="true" />
          <div>
            <span className="muted">Send instead</span>
            <strong>
              {picked
                ? `${qty} × ${nameOf(picked.productTitle, picked.optionValues)}`
                : 'Pick an item below'}
            </strong>
          </div>
        </div>
        <VariantPicker
          placeholder="Search for the right item"
          onPick={(v) => {
            setPicked(v);
            setError(null);
          }}
          error={problem}
        />
        {left > 1 ? (
          <SelectField label="How many" value={String(qty)} onChange={(e) => setQty(Number(e.target.value))}>
            {Array.from({ length: left }, (_, i) => i + 1).map((n) => (
              <option key={n} value={n}>
                {n === left ? `All ${n}` : n}
              </option>
            ))}
          </SelectField>
        ) : null}
        <p className="field__hint">
          {difference === 0
            ? 'The price paid stays the same. Stock updates by itself.'
            : `The new item normally costs ${money(Math.abs(difference), order.currency)} ${difference > 0 ? 'more' : 'less'}. The price paid won’t change, so settle that with the customer yourself.`}
        </p>
        <Toggle label="Email the customer about this" checked={notify} onChange={setNotify} />
        <div className="stack" style={notify ? undefined : { display: 'none' }}>
          <TextArea
            label="Note to the customer (optional)"
            value={note}
            maxLength={500}
            placeholder="As you asked on WhatsApp"
            onChange={(e) => setNote(e.target.value)}
          />
          <PhotoStrip value={photoIds} onChange={setPhotoIds} max={4} onBusy={setUploading} />
        </div>
        {error ? (
          <span className="field__error" role="alert">
            {error}
          </span>
        ) : null}
      </div>
    </Modal>
  );
}

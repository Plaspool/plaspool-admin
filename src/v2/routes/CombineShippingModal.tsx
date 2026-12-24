import { useEffect, useMemo, useState } from 'react';
import { shopApi, type ShopCombineOrderInput, type ShopShippingCluster, type ShopShippingMatch } from '../../data/api-shop';
import { ApiError } from '../../data/errors';
import { Checkbox } from '../ui/Field';
import { Modal } from '../ui/Modal';
import { Badge, Banner, Button } from '../ui/primitives';
import { useToast } from '../ui/Toast';

/** One selectable action for an order: attach a pending parcel, or create one
 *  from the goods that are still waiting to be packed. */
const optionKey = (match: ShopShippingMatch): string =>
  match.fulfillmentId === null ? 'new' : `parcel:${match.fulfillmentId}`;

const optionLabel = (match: ShopShippingMatch): string =>
  match.fulfillmentId === null
    ? `Create a parcel for ${match.remainingQty} remaining ${match.remainingQty === 1 ? 'item' : 'items'}`
    : `Use the existing parcel · ${match.itemCount} ${match.itemCount === 1 ? 'item' : 'items'}`;

function describeError(cause: unknown): string {
  if (cause instanceof ApiError) {
    switch (cause.code) {
      case 'order_not_eligible':
        return 'One of these orders is no longer eligible. Reload and choose again.';
      case 'match_mismatch':
        return 'These orders no longer share the same customer email and delivery address.';
      case 'group_conflict':
        return 'One of these parcels already belongs to a different combined shipment.';
      case 'already_booked':
        return 'One of these parcels now has a live courier booking. Cancel it before combining.';
      case 'already_shipped':
        return 'One of these parcels has already shipped and can no longer be combined.';
      case 'over_fulfilled':
        return 'The items changed while this was open. Reload and choose again.';
      case 'courier_booked_cancel_first':
        return 'Cancel the live courier booking before ungrouping this shipment.';
      case 'combine_refused':
        return 'The shipment changed while this was open. Reload and try again.';
      case 'ungroup_refused':
        return 'This shipment can no longer be ungrouped. Reload to see its current status.';
      default:
        return 'Couldn’t combine these shipments. Reload and try again.';
    }
  }
  return cause instanceof Error && cause.message ? cause.message : 'Something went wrong.';
}

/**
 * REVIEW AND COMBINE SHIPPING MATCHES.
 *
 * The server accepts one action per order. A single order can therefore have
 * several pending parcels, so the checkboxes enforce that rule here: choosing
 * one parcel clears the other choices for the same order. Orders with no parcel
 * offer a create action instead.
 */
export function CombineShippingModal({
  clusters,
  existingGroupId = null,
  onClose,
  onDone,
}: {
  clusters: ShopShippingCluster[];
  /** Add the selected orders to this already-unbooked group. */
  existingGroupId?: string | null;
  onClose: () => void;
  onDone: () => void;
}) {
  const toast = useToast();
  const [activeKey, setActiveKey] = useState(clusters[0]?.matchKey ?? '');
  const active = clusters.find((cluster) => cluster.matchKey === activeKey) ?? clusters[0];
  const matches = useMemo(
    () => (active?.orders ?? []).filter((match) => existingGroupId === null || match.shipmentGroupId !== existingGroupId),
    [active, existingGroupId],
  );

  const groupIds = useMemo(
    () => [...new Set(matches.map((match) => match.shipmentGroupId).filter((id): id is string => id !== null))],
    [matches],
  );
  const [groupId, setGroupId] = useState<string | null>(existingGroupId ?? groupIds[0] ?? null);
  const [selected, setSelected] = useState<Record<string, string>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    setGroupId(existingGroupId ?? groupIds[0] ?? null);
  }, [activeKey, existingGroupId, groupIds]);

  useEffect(() => {
    const next: Record<string, string> = {};
    for (const match of matches) {
      if (!eligible(match, groupId) || next[match.orderId] !== undefined) continue;
      next[match.orderId] = optionKey(match);
    }
    setSelected(next);
    setError(null);
  }, [activeKey, groupId, matches]);

  const groupedOrders = useMemo(() => {
    const byOrder = new Map<string, ShopShippingMatch[]>();
    for (const match of matches) {
      const bucket = byOrder.get(match.orderId) ?? [];
      bucket.push(match);
      byOrder.set(match.orderId, bucket);
    }
    return [...byOrder.values()];
  }, [matches]);

  const chosen = matches.filter((match) => selected[match.orderId] === optionKey(match));
  const eligibleMatches = matches.filter((match) => eligible(match, groupId));
  const addsNewOrder = eligibleMatches.some((match) => match.shipmentGroupId === null);
  const alreadyCombined = groupId !== null && eligibleMatches.length > 0 && !addsNewOrder;
  const minimum = groupId === null ? 2 : 1;
  const canSubmit = chosen.length >= minimum && !alreadyCombined && !busy;

  function eligible(match: ShopShippingMatch, targetGroupId: string | null): boolean {
    if (match.fulfillmentId === null && (!match.canCreateFulfillment || match.unfilledBox)) return false;
    return match.shipmentGroupId === null || match.shipmentGroupId === targetGroupId;
  }

  function toggle(match: ShopShippingMatch, checked: boolean) {
    setSelected((current) => {
      const next = { ...current };
      if (checked) next[match.orderId] = optionKey(match);
      else if (next[match.orderId] === optionKey(match)) delete next[match.orderId];
      return next;
    });
    setError(null);
  }

  async function combine() {
    if (!canSubmit) return;
    const orders: ShopCombineOrderInput[] = chosen.map((match) =>
      match.fulfillmentId === null
        ? { orderId: match.orderId, mode: 'create_fulfillment' }
        : { orderId: match.orderId, mode: 'attach_fulfillment', fulfillmentId: match.fulfillmentId },
    );
    setBusy(true);
    setError(null);
    try {
      await shopApi.combineShippingMatches({ orders, ...(groupId ? { existingGroupId: groupId } : {}) });
      toast.show(`${orders.length} ${orders.length === 1 ? 'order' : 'orders'} combined for shipping`);
      onDone();
    } catch (cause) {
      setError(describeError(cause));
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Review shipping matches"
      onClose={onClose}
      wide
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button tone="primary" busy={busy} disabled={!canSubmit} onClick={() => void combine()}>
            {groupId ? 'Add to combined shipment' : 'Combine shipments'}
          </Button>
        </>
      }
    >
      <div className="stack">
        {clusters.length > 1 ? (
          <label className="field">
            <span className="field__label">Possible shipment</span>
            <select className="input" value={active?.matchKey ?? ''} onChange={(event) => setActiveKey(event.target.value)}>
              {clusters.map((cluster) => (
                <option key={cluster.matchKey} value={cluster.matchKey}>
                  {cluster.orders.map((order) => `#${order.orderNumber}`).join(', ')}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        {!existingGroupId && groupIds.length > 0 ? (
          <label className="field">
            <span className="field__label">Shipment</span>
            <select
              className="input"
              value={groupId ?? ''}
              onChange={(event) => setGroupId(event.target.value || null)}
            >
              <option value="">New combined shipment</option>
              {groupIds.map((id) => (
                <option key={id} value={id}>
                  Existing combined shipment · {id.slice(-6)}
                </option>
              ))}
            </select>
          </label>
        ) : null}

        <Banner tone="info" title="One box, separate orders">
          Combining creates one physical parcel and one courier booking. Payments, fulfilment records,
          customer emails, mystery-box reveals and storefront tracking stay separate for every order.
        </Banner>

        {alreadyCombined ? (
          <Banner tone="warn" title="Already combined">
            These orders already share this shipment. Choose a new shipment or include an order that is not in it yet.
          </Banner>
        ) : null}

        {groupedOrders.length === 0 ? (
          <p className="muted" style={{ margin: 0 }}>No eligible orders remain. Reload to see the latest matches.</p>
        ) : (
          groupedOrders.map((orders) => {
            const first = orders[0]!;
            return (
              <section key={first.orderId} className="card" style={{ padding: 'var(--s3)' }}>
                <div className="row" style={{ gap: 'var(--s2)', alignItems: 'baseline', flexWrap: 'wrap' }}>
                  <strong>#{first.orderNumber}</strong>
                  <span className="muted" style={{ fontSize: 'var(--t-sm)' }}>{first.email}</span>
                  {first.shipmentGroupId ? <Badge tone="info">Combined</Badge> : null}
                </div>
                <div className="stack stack--tight" style={{ marginTop: 'var(--s2)' }}>
                  {orders.map((match) => {
                    const disabled = !eligible(match, groupId);
                    const hint = match.unfilledBox
                      ? 'Fill the mystery box before combining this order.'
                      : match.shipmentGroupId && match.shipmentGroupId !== groupId
                        ? 'This parcel belongs to another combined shipment.'
                        : undefined;
                    return (
                      <Checkbox
                        key={optionKey(match)}
                        label={optionLabel(match)}
                        hint={hint}
                        checked={selected[match.orderId] === optionKey(match)}
                        disabled={disabled}
                        onChange={(checked) => toggle(match, checked)}
                      />
                    );
                  })}
                </div>
              </section>
            );
          })
        )}

        {error ? (
          <span className="field__error" role="alert">{error}</span>
        ) : null}
      </div>
    </Modal>
  );
}

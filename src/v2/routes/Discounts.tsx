import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { ChevronRight, Layers, Pencil, Percent, Receipt, TicketPercent, Truck } from 'lucide-react';
import type { Discount } from '../../data/api-marketing';
import { APPLY_WORDS, comboWords } from '../data/combo-words';
import { discountsApi, scopeWords } from '../data/discounts';
import { dateWords } from '../data/promotion-words';
import { promotionsApi, type Promotion } from '../data/promotions';
import { useAsync } from '../lib/useAsync';
import { money } from '../lib/format';
import { AnalyticsBar, AnalyticsMenuItem, PageHeader, useAnalyticsBar, type Metric } from '../ui/Page';
import { Badge, Banner, Button, EmptyState } from '../ui/primitives';
import { CouponArt } from '../ui/illustrations';
import { DataTable, IdCell, type Column } from '../ui/DataTable';
import { Modal } from '../ui/Modal';
import { Menu, MenuItem } from '../ui/Menu';
import { useToast } from '../ui/Toast';
import { DiscountEdit } from './DiscountEdit';

/**
 * DISCOUNTS — the feature this build adds, and the screen v1 replaced with a
 * "Planned" placeholder.
 *
 * CODES DO SOMETHING NOW. The server half has been complete for a while —
 * table, CHECKs, CRUD — but `priceCart()` validates the cart's code and applies
 * it at both preview and freeze, so a code created here changes what a shopper
 * pays, and the order consumer bumps `redeemed_count` when that order commits.
 *
 * v2 SHIPPED THE TABLE WITH A GAP NOTICE ABOVE IT; the owner had the notice
 * removed on 2026-08-31, accepting the storefront gap as their own knowledge
 * rather than a banner. THE GAP IS CLOSED: the create screen makes both kinds now.
 * A typed code goes to `POST /marketing/discounts`; an automatic one goes to
 * `POST /marketing/promotions` with its `offer`, because `apply_mode = 'auto'`
 * means the row is meaningless without the member list that resolves it — and that
 * is the only statement that writes the two of them together.
 *
 * ── WHAT THE UI DELIBERATELY DOES NOT OFFER ────────────────────────────────
 * There is no "Edit" on a row. The server has no route for changing what a code
 * is worth, on purpose: a code is printed on a flyer and read out on a podcast,
 * and every copy is a promise already made. Status is the only mutable field,
 * so the row menu offers Disable and Enable and nothing else. An edit button
 * that opened a form the server would 400 is worse than no button.
 *
 * THE ONE HONEST EXCEPTION IS VALUE. An automatic code was never printed
 * anywhere — only members ever saw it — so its promotion MAY reprice it, until
 * the first redemption makes it a promise (`repo.ts#repriceOffer`). That edit
 * lives on the programme, not here, because a rate is meaningless without the
 * list of people it is for.
 *
 * PROMOTION-OWNED ROWS APPEAR IN THIS LIST, BADGED. `GET /marketing/discounts`
 * answers every row and the client cannot see `apply_mode`, so the badge is
 * joined through the promotion list by `discountCodeId` — an id match, not a
 * string one. Hiding them would be the alternative; a code that is switched on
 * and shows up nowhere is the failure this admin keeps refusing.
 */

type Tab = 'all' | 'active' | 'disabled' | 'scheduled' | 'expired';

const TABS: { value: Tab; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'active', label: 'Active' },
  { value: 'scheduled', label: 'Scheduled' },
  { value: 'expired', label: 'Expired' },
  { value: 'disabled', label: 'Disabled' },
];

/** The state an operator actually cares about, which is NOT the `status`
 *  column on its own: an `active` code whose window closed yesterday is
 *  expired, and one whose window opens next week is scheduled. The server
 *  stores the two facts separately and the row has to combine them.
 *
 *  THE OWNING PROGRAMME IS A THIRD FACT, AND IT MAY ONLY SUBTRACT. An automatic
 *  offer is resolved by `server/marketing/promotions/port.ts`, which requires
 *  `p.status = 'active'` and the programme's own window on top of the code's: an
 *  archived or paused campaign stops honouring its members while the code row stays
 *  `active` in the database. Keeping the row is deliberate — it carries the
 *  redemption history — so the honest fix is here rather than in the write: a badge
 *  that still said "Active" after archiving was promising a discount the checkout
 *  had already refused. The words follow `Promotions.tsx#derive` so one status is
 *  called one thing on both screens, and the row says WHICH half switched it off. */
function derive(
  d: Discount,
  now: number,
  programme?: Promotion,
): { label: string; tone: 'ok' | 'warn' | 'critical' | 'neutral'; tab: Tab } {
  if (d.status === 'disabled') return { label: 'Disabled', tone: 'neutral', tab: 'disabled' };
  if (d.endsAt !== null && d.endsAt < now) return { label: 'Expired', tone: 'critical', tab: 'expired' };
  if (d.startsAt !== null && d.startsAt > now) return { label: 'Scheduled', tone: 'warn', tab: 'scheduled' };
  if (d.maxRedemptions !== null && d.redeemedCount >= d.maxRedemptions)
    return { label: 'Used up', tone: 'critical', tab: 'expired' };
  if (programme) {
    if (programme.status === 'archived')
      return { label: 'Promotion archived', tone: 'neutral', tab: 'disabled' };
    if (programme.status === 'paused')
      return { label: 'Promotion paused', tone: 'warn', tab: 'disabled' };
    if (programme.status === 'draft')
      return { label: 'Promotion is a draft', tone: 'neutral', tab: 'scheduled' };
    if (programme.endsAt !== null && programme.endsAt < now)
      return { label: 'Promotion ended', tone: 'critical', tab: 'expired' };
    if (programme.startsAt !== null && programme.startsAt > now)
      return { label: 'Promotion scheduled', tone: 'warn', tab: 'scheduled' };
  }
  return { label: 'Active', tone: 'ok', tab: 'active' };
}

/** Rows whose CODE is fine and whose CAMPAIGN is not: the difference between the badge
 *  with the programme overlaid and the badge without it. `Active now` already leaves
 *  these out, so without a number of their own they would simply be missing rows. */
function heldByProgramme(d: Discount, now: number, gatedBy: Map<string, Promotion>): boolean {
  const p = gatedBy.get(d.id);
  return p !== undefined && derive(d, now).tab === 'active' && derive(d, now, p).tab !== 'active';
}

function valueOf(d: Discount): string {
  if (d.combo) return comboWords(d.combo, d.currency ?? 'NGN');
  /*
   * The scope rides on the value, in the same words the frozen receipt label uses
   * (`server/marketing/discounts/port.ts#offWords`), because "10% off" in a list is a
   * claim about the whole cart. A code worth 10% on one category is not a 10% code,
   * and a Value column that leaves that out is the row disagreeing with the checkout.
   */
  const categories = d.scopeCategories ?? [];
  const tags = d.scopeTags ?? [];
  const words =
    d.kind === 'free_shipping' || (categories.length === 0 && tags.length === 0)
      ? ''
      : ` ${scopeWords(categories, tags)}`;
  if (d.kind === 'percent') return `${((d.percentBps ?? 0) / 100).toFixed(((d.percentBps ?? 0) % 100) === 0 ? 0 : 2)}% off${words}`;
  if (d.kind === 'free_shipping') {
    return d.shippingCapMinor === null
      ? 'Free delivery'
      : `Up to ${money(d.shippingCapMinor, d.currency ?? 'NGN')} off delivery`;
  }
  return `${money(d.amountMinor ?? 0, d.currency ?? 'NGN')} off${words}`;
}

export default function Discounts() {
  const [shown, toggle] = useAnalyticsBar('discounts');
  const navigate = useNavigate();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('all');
  const [search, setSearch] = useState('');
  const [picking, setPicking] = useState(false);
  const [editing, setEditing] = useState<Discount | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);

  const { data, error, loading, reload } = useAsync((signal) => discountsApi.list(signal), []);
  /* The second read exists to NAME what the first cannot: `Discount` has no
     `apply_mode`, and adding a column to a frozen contract shape (#24-26) to badge a
     row is not worth it when every automatic code already carries its promotion's id. */
  const programmes = useAsync((signal) => promotionsApi.list(signal), []);
  const all = data ?? [];
  const now = Date.now();

  const owners = useMemo(() => {
    const byId = new Map<string, { promotion: Promotion; role: 'offer' | 'template' }>();
    for (const p of programmes.data ?? []) {
      if (p.discountCodeId) byId.set(p.discountCodeId, { promotion: p, role: 'offer' });
      /* A member-code TEMPLATE is `auto` for the same reason — nobody may type it — but
         no grant resolves through it, so it needs its own sentence rather than "applies
         it to its members", which would be false. */
      if (p.memberCodeTemplateId && !byId.has(p.memberCodeTemplateId)) {
        byId.set(p.memberCodeTemplateId, { promotion: p, role: 'template' });
      }
    }
    return byId;
  }, [programmes.data]);

  /* Only the OFFER arm is gated by a campaign, so only the offer arm is overlaid.
     A member-code TEMPLATE is never resolved at checkout whatever its programme
     says — the `meta` line beside it already says what it is for. */
  const gatedBy = useMemo(() => {
    const byId = new Map<string, Promotion>();
    for (const [codeId, owner] of owners) {
      if (owner.role === 'offer') byId.set(codeId, owner.promotion);
    }
    return byId;
  }, [owners]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return all.filter((d) => {
      if (tab !== 'all' && derive(d, now, gatedBy.get(d.id)).tab !== tab) return false;
      if (!q) return true;
      return d.code.toLowerCase().includes(q) ||
        (d.combo?.label ?? '').toLowerCase().includes(q) || (d.note ?? '').toLowerCase().includes(q);
    });
  }, [all, tab, search, now, gatedBy]);

  const metrics: Metric[] = useMemo(() => {
    const live = all.filter((d) => derive(d, now, gatedBy.get(d.id)).tab === 'active');
    const redemptions = all.reduce((n, d) => n + d.redeemedCount, 0);
    return [
      { label: 'Codes', value: String(all.length) },
      { label: 'Automatic', value: String(all.filter((d) => owners.has(d.id) || d.applyMode === 'auto').length) },
      { label: 'Active now', value: String(live.length) },
      /* Named short on purpose: `.abar__cell` is a 9.5rem flex basis with an
         ellipsised nowrap label, and on a 360px viewport the metric bar is 242px
         of scroller. Measured in the browser, "Held by programme" needs 124px
         against the 119px the label gets, so it rendered as "Held by prog…" on
         the exact screens this metric explains. "Programme-held" fits at 106px
         and keeps the domain noun. */
      { label: 'Paused by promo', value: String(all.filter((d) => heldByProgramme(d, now, gatedBy)).length) },
      { label: 'Scheduled', value: String(all.filter((d) => derive(d, now, gatedBy.get(d.id)).tab === 'scheduled').length) },
      { label: 'Times used', value: String(redemptions) },
      { label: 'Percent codes', value: String(all.filter((d) => d.kind === 'percent').length) },
    ];
  }, [all, now, owners, gatedBy]);

  async function setStatus(d: Discount, status: 'active' | 'disabled') {
    setBusyId(d.id);
    try {
      await discountsApi.setStatus(d.id, d.revision, status);
      toast.show(status === 'disabled' ? `${d.code} disabled` : `${d.code} enabled`);
      reload();
    } catch (cause) {
      toast.show(
        cause instanceof Error && cause.message ? cause.message : 'Could not change that code.',
        'critical',
      );
    } finally {
      setBusyId(null);
    }
  }

  const columns: Column<Discount>[] = [
    {
      key: 'code',
      header: 'Code',
      primary: true,
      render: (d) => {
        const owner = owners.get(d.id);
        return (
          <IdCell
            thumb={
              d.kind === 'combo' ? (
                <Layers aria-hidden="true" />
              ) : d.kind === 'percent' ? (
                <Percent aria-hidden="true" />
              ) : d.kind === 'free_shipping' ? (
                <Truck aria-hidden="true" />
              ) : (
                <Receipt aria-hidden="true" />
              )
            }
            title={d.combo ? d.combo.label : <span className="mono">{d.code}</span>}
            href={
              owner
                ? `/promotions/${owner.promotion.id}`
                : d.combo
                  ? `/promotions/discounts/combined?from=${encodeURIComponent(d.id)}`
                  : undefined
            }
            meta={
              owner
                ? owner.role === 'offer'
                  ? `Applied automatically by ${owner.promotion.name}`
                  : `Used by ${owner.promotion.name}`
                : d.combo
                  ? d.applyMode === 'code'
                    ? `Code ${d.code}`
                    : APPLY_WORDS[d.applyMode ?? 'auto']
                  : d.note ?? undefined
            }
          />
        );
      },
    },
    {
      key: 'state', mobile: 'keep',
      header: 'Status',
      tight: true,
      render: (d) => {
        const s = derive(d, now, gatedBy.get(d.id));
        return <Badge tone={s.tone}>{s.label}</Badge>;
      },
    },
    { key: 'value', header: 'Value', render: (d) => <strong>{valueOf(d)}</strong> },
    {
      key: 'window',
      header: 'Dates',
      render: (d) => (
        <span className="muted">
          {dateWords(d.startsAt, d.endsAt)}
        </span>
      ),
    },
    {
      key: 'used', mobile: 'keep',
      header: 'Used',
      numeric: true,
      render: (d) => (
        <span className="num">
          {d.redeemedCount}
          {d.maxRedemptions !== null ? <span className="muted"> / {d.maxRedemptions}</span> : null}
        </span>
      ),
    },
    {
      key: 'actions', pin: true,
      header: <span className="sr">Actions</span>,
      tight: true,
      render: (d) => {
        const owner = owners.get(d.id);
        return (
          <Menu tone="plain" label={busyId === d.id ? '…' : '⋯'}>
            {(close) => (
              <>
                {owner?.role === 'template' ? null : (
                  <MenuItem
                    icon={<Pencil aria-hidden="true" />}
                    onSelect={() => {
                      close();
                      setEditing(d);
                    }}
                  >
                    Edit
                  </MenuItem>
                )}
                <MenuItem
                  critical={d.status === 'active'}
                  onSelect={() => {
                    close();
                    void setStatus(d, d.status === 'active' ? 'disabled' : 'active');
                  }}
                >
                  {d.status === 'active' ? 'Disable code' : 'Enable code'}
                </MenuItem>
                {/* Switching a promotion's offer off from here is a genuine emergency
                    stop, so it stays available; the programme is the only place the
                    rate or the membership can be touched, so the menu says where that is. */}
                {owner ? (
                  <MenuItem
                    icon={<ChevronRight aria-hidden="true" />}
                    onSelect={() => {
                      close();
                      navigate(`/promotions/${owner.promotion.id}`);
                    }}
                  >
                    Open {owner.promotion.name}
                  </MenuItem>
                ) : null}
              </>
            )}
          </Menu>
        );
      },
    },
  ];

  return (
    <div className="page">
      <PageHeader
        icon={<TicketPercent />}
        title="Discount codes"
        subtitle="Codes customers type at checkout."
        actions={
          <Button tone="primary" size="lg" onClick={() => setPicking(true)}>
            Create discount
          </Button>
        }
        menu={(close) => <AnalyticsMenuItem shown={shown} onToggle={toggle} close={close} />}
      />

      {shown ? <AnalyticsBar range="All time" metrics={metrics} /> : null}

      {error ? (
        <Banner tone="critical" title="Couldn’t load discounts">
          {error}
        </Banner>
      ) : null}

      <DataTable
        caption="Discount codes"
        columns={columns}
        rows={rows}
        rowKey={(d) => d.id}
        loading={loading}
        tabs={{ value: tab, tabs: TABS, onChange: setTab }}
        search={{ value: search, placeholder: 'Search codes and notes', onChange: setSearch }}
        failed={Boolean(error)}
        empty={
          (
            <EmptyState
              icon={all.length === 0 ? undefined : <TicketPercent />}
              art={all.length === 0 ? <CouponArt /> : undefined}
              title={
                all.length === 0 ? 'No discount codes yet' : 'No codes match that filter'
              }
              body={
                all.length === 0
                  ? 'Make a code customers type at checkout.'
                  : 'Try another tab or clear the search.'
              }
              actions={
                all.length === 0 ? (
                  <Button tone="primary" onClick={() => setPicking(true)}>
                    Create discount
                  </Button>
                ) : (
                  <Button
                    onClick={() => {
                      setSearch('');
                      setTab('all');
                    }}
                  >
                    Clear filters
                  </Button>
                )
              }
            />
          )
        }
      />

      {editing ? (
        <DiscountEdit
          discount={editing}
          promotion={gatedBy.get(editing.id)}
          onClose={() => setEditing(null)}
          onSaved={() => {
            setEditing(null);
            reload();
          }}
        />
      ) : null}

      {picking ? (
        <TypePicker
          onClose={() => setPicking(false)}
          onPick={(kind) => {
            setPicking(false);
            navigate(kind === 'combo' ? '/promotions/discounts/combined' : `/promotions/discounts/new?kind=${kind}`);
          }}
        />
      ) : null}
    </div>
  );
}

/* ═══════════════════════════════════════════════════════════ TYPE PICKER ══ */

/**
 * The modal the reference admin opens before the create form.
 *
 * FOUR TYPES, because that is what the engine prices: a share, a sum, a waiver, and
 * all of them together.
 * What a discount is WORTH and what it APPLIES TO are different questions, so
 * category and tag scope is a condition on the next screen rather than a card here.
 */
function TypePicker({ onClose, onPick }: { onClose: () => void; onPick: (kind: Discount['kind']) => void }) {
  return (
    <Modal title="What kind of discount?" onClose={onClose} flush wide>
      <button className="pick" type="button" onClick={() => onPick('percent')}>
        <span className="pick__icon">
          <Percent />
        </span>
        <span>
          <span className="pick__title">Percentage off</span>
          <span className="pick__body">Like 10% off.</span>
        </span>
        <span className="pick__chev">
          <ChevronRight />
        </span>
      </button>

      <button className="pick" type="button" onClick={() => onPick('fixed_amount')}>
        <span className="pick__icon">
          <Receipt />
        </span>
        <span>
          <span className="pick__title">Fixed amount off</span>
          <span className="pick__body">Like ₦2,000 off.</span>
        </span>
        <span className="pick__chev">
          <ChevronRight />
        </span>
      </button>

      <button className="pick" type="button" onClick={() => onPick('free_shipping')}>
        <span className="pick__icon">
          <Truck />
        </span>
        <span>
          <span className="pick__title">Free delivery</span>
          <span className="pick__body">
            Cover all or part of the delivery.
          </span>
        </span>
        <span className="pick__chev">
          <ChevronRight />
        </span>
      </button>

      <button className="pick" type="button" onClick={() => onPick('combo')}>
        <span className="pick__icon">
          <Layers />
        </span>
        <span>
          <span className="pick__title">Combined discount</span>
          <span className="pick__body">Free delivery, money off by category, limits and conditions in one.</span>
        </span>
        <span className="pick__chev">
          <ChevronRight />
        </span>
      </button>
    </Modal>
  );
}

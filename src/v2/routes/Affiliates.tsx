import { useState } from 'react';
import { Copy, HandCoins, Plus, Settings, Share2, Trash2 } from 'lucide-react';
import { affiliatesApi, type Affiliate, type AffiliateEntry, type AffiliateSettings, type Payout } from '../data/affiliates';
import { money, shortDate } from '../lib/format';
import { useAsync } from '../lib/useAsync';
import { Answers } from '../ui/Answers';
import { Card } from '../ui/Card';
import { DataTable, IdCell, type Column } from '../ui/DataTable';
import { AffixField, Checkbox, MoneyField, Segmented, TextField } from '../ui/Field';
import { Modal } from '../ui/Modal';
import { PageHeader } from '../ui/Page';
import { Badge, Banner, Button, ButtonLink, EmptyState } from '../ui/primitives';
import { useToast } from '../ui/Toast';

const points = (n: number) => `${n.toLocaleString('en-NG')} ${Math.abs(n) === 1 ? 'point' : 'points'}`;
const naira = (minor: number) => money(minor, 'NGN');
const reason = (cause: unknown) => (cause instanceof Error && cause.message ? cause.message : 'Check your connection and try again.');
const kobo = (text: string) => {
  const n = Number(text.replace(/,/g, ''));
  return text.trim() !== '' && Number.isFinite(n) && n >= 0 ? Math.round(n * 100) : null;
};
const whole = (text: string, min: number) => {
  const n = Number(text.replace(/,/g, ''));
  return text.trim() !== '' && Number.isInteger(n) && n >= min ? n : null;
};

export default function Affiliates() {
  const { data, error, loading, reload } = useAsync((signal) => affiliatesApi.list(signal), []);
  const [search, setSearch] = useState('');
  const [open, setOpen] = useState<{ settings: true } | { person: Affiliate } | { payout: Payout } | null>(null);
  const close = () => setOpen(null);
  const saved = () => {
    setOpen(null);
    reload();
  };

  const wanted = search.trim().toLowerCase();
  const rows = (data?.affiliates ?? []).filter(
    (a) => !wanted || [a.name, a.email, a.code].some((x) => x?.toLowerCase().includes(wanted)),
  );
  const requests = (data?.payouts ?? []).filter((p) => p.status === 'requested');
  const past = (data?.payouts ?? []).filter((p) => p.status !== 'requested');

  const columns: Column<Affiliate>[] = [
    {
      key: 'who',
      header: 'Affiliate',
      primary: true,
      render: (a) => (
        <button type="button" style={{ background: 'none', border: 0, padding: 0, font: 'inherit', color: 'inherit', textAlign: 'left', cursor: 'pointer' }} onClick={() => setOpen({ person: a })}>
          <IdCell title={a.name ?? a.email} meta={a.name ? a.email : undefined} />
        </button>
      ),
    },
    { key: 'code', header: 'Code', render: (a) => (a.code ? <span className="mono">{a.code}</span> : <span className="muted">Not opened yet</span>) },
    { key: 'orders', header: 'Orders', numeric: true, mobile: 'keep', render: (a) => a.orders },
    { key: 'earned', header: 'Earned', numeric: true, render: (a) => a.earned.toLocaleString('en-NG') },
    { key: 'balance', header: 'Points now', numeric: true, mobile: 'keep', render: (a) => <strong>{a.balance.toLocaleString('en-NG')}</strong> },
    {
      key: 'state',
      header: 'Status',
      tight: true,
      render: (a) => <Badge tone={a.active ? 'ok' : 'neutral'}>{a.active ? 'Active' : 'Removed'}</Badge>,
    },
  ];

  return (
    <div className="page">
      <PageHeader
        icon={<Share2 />}
        title="Affiliates"
        subtitle="People who share your shop and earn points."
        actions={
          <Button size="lg" disabled={!data} onClick={() => setOpen({ settings: true })}>
            <Settings aria-hidden="true" />
            Settings
          </Button>
        }
      />

      {error ? (
        <Banner tone="critical" title="Couldn’t load affiliates" action={<Button onClick={reload}>Try again</Button>}>
          {error}
        </Banner>
      ) : null}
      {data && !data.settings.open ? (
        <Banner title="The programme is off">Nobody can apply or earn. Turn it on in Settings.</Banner>
      ) : null}
      {data && data.applications > 0 ? (
        <Banner
          title={`${data.applications} ${data.applications === 1 ? 'person wants' : 'people want'} to join`}
          action={<ButtonLink to="/promotions/prm_affiliate/members?tab=pending">Review</ButtonLink>}
        >
          See their page and decide.
        </Banner>
      ) : null}

      {requests.length > 0 ? (
        <Card title="Payout requests">
          {requests.map((p) => (
            <div key={p.id} className="mcp__conn">
              <HandCoins aria-hidden="true" />
              <div>
                <div className="pick__title">
                  {naira(p.amountMinor)} to {p.name ?? p.email}
                </div>
                <div className="muted">
                  {points(p.points)}, asked {shortDate(p.createdAt)}
                </div>
              </div>
              <Button tone="primary" onClick={() => setOpen({ payout: p })}>
                Open
              </Button>
            </div>
          ))}
        </Card>
      ) : null}

      <DataTable
        caption="Affiliates"
        columns={columns}
        rows={rows}
        rowKey={(a) => a.email}
        loading={loading}
        failed={Boolean(error)}
        search={{ value: search, placeholder: 'Search name, email or code', onChange: setSearch }}
        empty={
          <EmptyState
            icon={<Share2 />}
            title={wanted ? 'No match' : 'No affiliates yet'}
            body={wanted ? 'Try another name.' : 'People apply on the shop’s Affiliates page. You approve them here.'}
          />
        }
      />

      {past.length > 0 ? (
        <Card title="Past payouts">
          {past.map((p) => (
            <div key={p.id} className="mcp__conn">
              <HandCoins aria-hidden="true" />
              <div>
                <div className="pick__title">
                  {naira(p.amountMinor)} to {p.name ?? p.email}
                </div>
                <div className="muted">
                  {p.status === 'paid' ? 'Paid' : 'Declined'} {shortDate(p.decidedAt)}
                </div>
              </div>
            </div>
          ))}
        </Card>
      ) : null}

      {open && 'settings' in open && data ? <SettingsModal settings={data.settings} onClose={close} onSaved={saved} /> : null}
      {open && 'person' in open ? <PersonModal person={open.person} onClose={close} onSaved={saved} /> : null}
      {open && 'payout' in open ? <PayoutModal payout={open.payout} onClose={close} onSaved={saved} /> : null}
    </div>
  );
}

function PayoutModal({ payout, onClose, onSaved }: { payout: Payout; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [declining, setDeclining] = useState(false);
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);

  async function decide(decision: 'paid' | 'declined') {
    setBusy(true);
    try {
      await affiliatesApi.decide(payout.id, decision, note.trim());
      toast.show(decision === 'paid' ? 'Marked as paid' : 'Declined. The points went back.');
      onSaved();
    } catch (cause) {
      toast.show(reason(cause), 'critical');
      setBusy(false);
    }
  }

  return (
    <Modal
      title={declining ? 'Decline this payout?' : `Pay ${naira(payout.amountMinor)}`}
      onClose={onClose}
      footer={
        declining ? (
          <>
            <Button onClick={() => setDeclining(false)}>Back</Button>
            <Button tone="critical" busy={busy} onClick={() => void decide('declined')}>
              Decline
            </Button>
          </>
        ) : (
          <>
            <Button onClick={() => setDeclining(true)}>Decline</Button>
            <Button tone="primary" busy={busy} onClick={() => void decide('paid')}>
              I have sent the money
            </Button>
          </>
        )
      }
    >
      {declining ? (
        <div className="stack">
          <p className="muted">Their {points(payout.points)} go back to them.</p>
          <TextField label="Reason" value={note} maxLength={500} hint="We email this to them." onChange={(e) => setNote(e.target.value)} />
        </div>
      ) : (
        <div className="stack">
          <p className="muted">Send it from your bank, then press the button. We email them.</p>
          {(
            [
              ['Bank', payout.bankName],
              ['Account number', payout.accountNumber],
              ['Account name', payout.accountName],
            ] as const
          ).map(([label, text]) => (
            <CopyLine key={label} label={label} text={text} />
          ))}
        </div>
      )}
    </Modal>
  );
}

function CopyLine({ label, text }: { label: string; text: string }) {
  const toast = useToast();
  return (
    <div className="mcp__copy">
      <div className="mcp__copytext">
        <span className="mcp__copylabel">{label}</span>
        <code>{text}</code>
      </div>
      <Button
        aria-label={`Copy ${label.toLowerCase()}`}
        onClick={() =>
          void navigator.clipboard.writeText(text).then(
            () => toast.show('Copied'),
            () => toast.show('Couldn’t copy. Select the text instead.', 'critical'),
          )
        }
      >
        <Copy aria-hidden="true" />
        Copy
      </Button>
    </div>
  );
}

function entryWords(e: AffiliateEntry): string {
  if (e.kind === 'sale') return `Order ${e.orderNumber ?? ''}`.trim();
  if (e.kind === 'voucher') return `Swapped for code ${e.voucherCode ?? ''}`.trim();
  if (e.kind === 'payout') return 'Payout';
  if (e.kind === 'payout_return') return 'Payout declined';
  return e.note ?? 'Changed by the team';
}

function PersonModal({ person, onClose, onSaved }: { person: Affiliate; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const { data, error } = useAsync((signal) => affiliatesApi.person(person.email, signal), [person.email]);
  const [direction, setDirection] = useState<'give' | 'take'>('give');
  const [amount, setAmount] = useState('');
  const [note, setNote] = useState('');
  const [busy, setBusy] = useState(false);
  const n = whole(amount, 1);

  async function change() {
    if (n === null) return;
    setBusy(true);
    try {
      await affiliatesApi.givePoints(person.email, direction === 'give' ? n : -n, note.trim());
      toast.show(direction === 'give' ? `${points(n)} given` : `${points(n)} taken away`);
      onSaved();
    } catch (cause) {
      toast.show(reason(cause), 'critical');
      setBusy(false);
    }
  }

  return (
    <Modal
      title={person.name ?? person.email}
      onClose={onClose}
      footer={
        person.active ? (
          <Button tone="primary" busy={busy} disabled={n === null || note.trim() === ''} onClick={() => void change()}>
            {direction === 'give' ? 'Give points' : 'Take points'}
          </Button>
        ) : undefined
      }
    >
      <div className="stack">
        {person.active && error ? <Banner tone="critical">{error}</Banner> : null}
        {data ? (
          <>
            <p>
              <strong>{points(data.affiliate.balance)}</strong>
              {data.affiliate.waiting > 0 ? <span className="muted"> and {data.affiliate.waiting} waiting for orders to be sent</span> : null}
            </p>
            <Answers questions={data.application.questions} answers={data.application.answers} />
            <CopyLine label="Their link" text={data.link} />
            {data.entries.slice(0, 8).map((e) => (
              <div key={e.id} className="mcp__conn">
                <div>
                  <div>{entryWords(e)}</div>
                  <div className="muted">
                    {shortDate(e.createdAt)}
                    {e.state === 'waiting' ? ', waiting' : e.state === 'cancelled' ? ', cancelled' : ''}
                  </div>
                </div>
                <strong style={{ marginInlineStart: 'auto' }}>{e.points > 0 ? `+${e.points}` : e.points}</strong>
              </div>
            ))}
          </>
        ) : null}
        {person.active ? (
          <>
            <Segmented
              label="Change points"
              value={direction}
              options={[
                { value: 'give', label: 'Give' },
                { value: 'take', label: 'Take away' },
              ]}
              onChange={setDirection}
            />
            <TextField label="Points" inputMode="numeric" value={amount} onChange={(e) => setAmount(e.target.value)} />
            <TextField label="Why" value={note} maxLength={300} hint="They can see this." onChange={(e) => setNote(e.target.value)} />
          </>
        ) : (
          <p className="muted">This person was removed, so their link no longer earns.</p>
        )}
      </div>
    </Modal>
  );
}

function SettingsModal({ settings, onClose, onSaved }: { settings: AffiliateSettings; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [open, setOpen] = useState(settings.open);
  const [perOrder, setPerOrder] = useState(String(settings.pointsPerOrder));
  const [worth, setWorth] = useState(String(settings.pointValueMinor / 100));
  const [minOrder, setMinOrder] = useState(String(settings.minOrderMinor / 100));
  const [minPayout, setMinPayout] = useState(String(settings.minPayoutPoints));
  const [minItems, setMinItems] = useState(String(settings.minItems));
  const [onBulk, setOnBulk] = useState(settings.onBulk);
  const [tiers, setTiers] = useState(settings.tiers.map((t) => ({ from: String(t.fromMinor / 100), percent: String(t.percentBps / 100) })));
  const [busy, setBusy] = useState(false);

  const read = {
    pointsPerOrder: whole(perOrder, 0),
    pointValueMinor: kobo(worth) || null,
    minOrderMinor: kobo(minOrder),
    minPayoutPoints: whole(minPayout, 1),
    minItems: whole(minItems, 1),
  };
  const readTiers = tiers.map((t) => ({ fromMinor: kobo(t.from), percentBps: Math.round(Number(t.percent) * 100) }));
  const tierError = readTiers.some((t) => t.fromMinor === null || !(t.percentBps >= 1 && t.percentBps <= 9000))
    ? 'Each line needs an amount and a percent up to 90.'
    : new Set(readTiers.map((t) => t.fromMinor)).size !== readTiers.length
      ? 'Two lines start at the same amount.'
      : null;
  const ready = tierError === null && Object.values(read).every((v) => v !== null);
  const payoutWorth = read.minPayoutPoints !== null && read.pointValueMinor !== null ? naira(read.minPayoutPoints * read.pointValueMinor) : null;

  async function save() {
    setBusy(true);
    try {
      await affiliatesApi.saveSettings({ ...(read as Omit<AffiliateSettings, 'open' | 'tiers' | 'onBulk' | 'revision'>), open, onBulk, tiers: readTiers as AffiliateSettings['tiers'], revision: settings.revision });
      toast.show('Saved');
      onSaved();
    } catch (cause) {
      toast.show(reason(cause), 'critical');
      setBusy(false);
    }
  }

  return (
    <Modal
      title="Affiliate settings"
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button tone="primary" busy={busy} disabled={!ready} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="stack">
        <Checkbox label="Programme is on" hint="People can apply, earn and use their discount." checked={open} onChange={setOpen} />

        <h3 className="card__title">What they earn</h3>
        <TextField label="Points for each paid order" inputMode="numeric" value={perOrder} onChange={(e) => setPerOrder(e.target.value)} />
        <MoneyField label="One point is worth" currency="NGN" value={worth} onChange={(e) => setWorth(e.target.value)} />
        <MoneyField
          label="Smallest order that earns"
          currency="NGN"
          value={minOrder}
          hint="Stops tiny orders made just for points."
          onChange={(e) => setMinOrder(e.target.value)}
        />
        <TextField
          label="Fewest points for a payout"
          inputMode="numeric"
          value={minPayout}
          hint={payoutWorth ? `That is ${payoutWorth}.` : undefined}
          onChange={(e) => setMinPayout(e.target.value)}
        />

        <h3 className="card__title">Discount on their own orders</h3>
        <TextField label="Fewest filaments" inputMode="numeric" value={minItems} onChange={(e) => setMinItems(e.target.value)} />
        {tiers.map((t, i) => {
          const set = (patch: Partial<typeof t>) => setTiers((now) => now.map((x, j) => (j === i ? { ...x, ...patch } : x)));
          return (
            <div key={i} style={{ display: 'flex', gap: '0.5rem', alignItems: 'flex-end' }}>
              <div style={{ flex: 3, minWidth: 0 }}>
                <MoneyField label="Orders from" currency="NGN" value={t.from} onChange={(e) => set({ from: e.target.value })} />
              </div>
              <div style={{ flex: 2, minWidth: 0 }}>
                <AffixField label="Discount" suffix="%" inputMode="decimal" value={t.percent} onChange={(e) => set({ percent: e.target.value })} />
              </div>
              <Button iconOnly tone="plain" aria-label="Remove this line" onClick={() => setTiers((now) => now.filter((_, j) => j !== i))}>
                <Trash2 aria-hidden="true" />
              </Button>
            </div>
          );
        })}
        {tierError ? <span className="field__error">{tierError}</span> : null}
        {tiers.length < 6 ? (
          <Button onClick={() => setTiers((now) => [...now, { from: '', percent: '' }])}>
            <Plus aria-hidden="true" />
            Add a level
          </Button>
        ) : null}
        <Checkbox label="Also on bulk prices" hint="Off means items with a bulk price get no affiliate discount." checked={onBulk} onChange={setOnBulk} />
      </div>
    </Modal>
  );
}

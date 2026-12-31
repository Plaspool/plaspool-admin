import { useState } from 'react';
import { Plus, Trash2 } from 'lucide-react';
import { friendSaving, pointsFor } from '../../../shared/marketing/affiliate-earn';
import { affiliatesApi, type AffiliateSettings } from '../data/affiliates';
import { AffixField, Checkbox, MoneyField, Segmented, TextField } from '../ui/Field';
import { Modal } from '../ui/Modal';
import { Button } from '../ui/primitives';
import { useToast } from '../ui/Toast';
import { kobo, naira, points, reason, whole } from '../lib/affiliates';

type Tab = 'earn' | 'friends' | 'own';

const major = (minor: number | null) => (minor === null ? '' : String(minor / 100));
const bps = (text: string) => {
  const n = Math.round(Number(text) * 100);
  return text.trim() !== '' && n >= 0 && n <= 9000 ? n : null;
};
const optional = <T,>(text: string, read: (text: string) => T) => (text.trim() === '' ? { ok: true, value: null } : { ok: read(text) !== null, value: read(text) });

export function SettingsModal({ settings, onClose, onSaved }: { settings: AffiliateSettings; onClose: () => void; onSaved: () => void }) {
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('earn');
  const [open, setOpen] = useState(settings.open);
  const [earnBy, setEarnBy] = useState(settings.earnBy);
  const [perOrder, setPerOrder] = useState(String(settings.pointsPerOrder));
  const [step, setStep] = useState(major(settings.stepMinor));
  const [perStep, setPerStep] = useState(String(settings.pointsPerStep));
  const [most, setMost] = useState(settings.maxPoints === null ? '' : String(settings.maxPoints));
  const [worth, setWorth] = useState(major(settings.pointValueMinor));
  const [minOrder, setMinOrder] = useState(major(settings.minOrderMinor));
  const [minPayout, setMinPayout] = useState(String(settings.minPayoutPoints));
  const [friendPercent, setFriendPercent] = useState(String(settings.friendPercentBps / 100));
  const [friendMin, setFriendMin] = useState(major(settings.friendMinOrderMinor));
  const [friendMost, setFriendMost] = useState(major(settings.friendMaxOffMinor));
  const [ownDiscount, setOwnDiscount] = useState(settings.ownDiscount);
  const [minItems, setMinItems] = useState(String(settings.minItems));
  const [tiers, setTiers] = useState(settings.tiers.map((t) => ({ from: major(t.fromMinor), percent: String(t.percentBps / 100) })));
  const [busy, setBusy] = useState(false);

  const cap = optional(most, (t) => whole(t, 1));
  const friendCap = optional(friendMost, (t) => kobo(t) || null);
  const stepMinor = kobo(step);
  const earn = {
    pointsPerOrder: whole(perOrder, 0),
    stepMinor: stepMinor !== null && stepMinor >= 100 ? stepMinor : null,
    pointsPerStep: whole(perStep, 1),
    pointValueMinor: kobo(worth) || null,
    minOrderMinor: kobo(minOrder),
    minPayoutPoints: whole(minPayout, 1),
  };
  const friends = { friendPercentBps: bps(friendPercent), friendMinOrderMinor: friendMin.trim() === '' ? 0 : kobo(friendMin) };
  const own = tiers.map((t) => ({ fromMinor: kobo(t.from), percentBps: bps(t.percent) }));
  const tierError = own.length === 0
    ? 'Add at least one level.'
    : own.some((t) => t.fromMinor === null || !t.percentBps)
    ? 'Each line needs an amount and a percent up to 90.'
    : new Set(own.map((t) => t.fromMinor)).size !== own.length
      ? 'Two lines start at the same amount.'
      : null;
  const good = (x: object) => Object.values(x).every((v) => v !== null);
  const wrong: Record<Tab, boolean> = {
    earn: !good(earn) || !cap.ok,
    friends: !good(friends) || !friendCap.ok,
    own: ownDiscount && (tierError !== null || whole(minItems, 1) === null),
  };
  const names: Record<Tab, string> = { earn: 'Earning', friends: 'Friends', own: 'Own orders' };
  const stuck = (Object.keys(names) as Tab[]).filter((t) => wrong[t]);

  const next = {
    ...earn,
    ...friends,
    open,
    earnBy,
    maxPoints: cap.value,
    friendMaxOffMinor: friendCap.value,
    ownDiscount,
    ...(wrong.own || !ownDiscount ? { minItems: settings.minItems, tiers: settings.tiers } : { minItems: whole(minItems, 1), tiers: own }),
    revision: settings.revision,
  } as AffiliateSettings;
  const payoutWorth = earn.minPayoutPoints && earn.pointValueMinor ? naira(earn.minPayoutPoints * earn.pointValueMinor) : null;

  async function save() {
    setBusy(true);
    try {
      await affiliatesApi.saveSettings(next);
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
          <Button tone="primary" busy={busy} disabled={stuck.length > 0} onClick={() => void save()}>
            Save
          </Button>
        </>
      }
    >
      <div className="stack">
        <Checkbox label="Programme is on" hint="Off hides it from the shop." checked={open} onChange={setOpen} />
        <Segmented
          label="Set up"
          value={tab}
          options={(Object.keys(names) as Tab[]).map((value) => ({ value, label: names[value] }))}
          onChange={setTab}
        />

        {tab === 'earn' ? (
          <>
            <Segmented
              label="Affiliates earn by"
              value={earnBy}
              options={[
                { value: 'order', label: 'Each order' },
                { value: 'spend', label: 'Money spent' },
              ]}
              onChange={setEarnBy}
              hint={earnBy === 'order' ? 'Same points for every order.' : 'Bigger orders earn more.'}
            />
            {earnBy === 'order' ? (
              <TextField label="Points for each order" inputMode="numeric" value={perOrder} onChange={(e) => setPerOrder(e.target.value)} />
            ) : (
              <div className="aff__pair">
                <MoneyField label="For every" currency="NGN" value={step} onChange={(e) => setStep(e.target.value)} />
                <TextField label="They get (points)" inputMode="numeric" value={perStep} onChange={(e) => setPerStep(e.target.value)} />
              </div>
            )}
            <div className="aff__pair">
              <MoneyField label="Smallest order" currency="NGN" value={minOrder} onChange={(e) => setMinOrder(e.target.value)} />
              {earnBy === 'spend' ? (
                <TextField label="Most points an order" inputMode="numeric" placeholder="No limit" value={most} onChange={(e) => setMost(e.target.value)} />
              ) : null}
            </div>
            <div className="aff__pair">
              <MoneyField label="One point is worth" currency="NGN" value={worth} onChange={(e) => setWorth(e.target.value)} />
              <TextField
                label="Fewest for a payout"
                inputMode="numeric"
                value={minPayout}
                hint={payoutWorth ? `That is ${payoutWorth}.` : undefined}
                onChange={(e) => setMinPayout(e.target.value)}
              />
            </div>
          </>
        ) : null}

        {tab === 'friends' ? (
          <>
            <p className="muted">
              Money off for people who buy through an affiliate’s link. It adds to the bulk discount and nothing else. Each person and device gets it once.
            </p>
            <AffixField
              label="Discount"
              suffix="%"
              inputMode="decimal"
              value={friendPercent}
              hint="0 means no discount."
              onChange={(e) => setFriendPercent(e.target.value)}
            />
            <div className="aff__pair">
              <MoneyField label="Smallest order" currency="NGN" placeholder="Any" value={friendMin} onChange={(e) => setFriendMin(e.target.value)} />
              <MoneyField label="Most money off" currency="NGN" placeholder="No limit" value={friendMost} onChange={(e) => setFriendMost(e.target.value)} />
            </div>
          </>
        ) : null}

        {tab !== 'own' && !wrong.earn && !wrong.friends ? <Examples settings={next} /> : null}

        {tab === 'own' ? (
          <>
            <Checkbox
              label="Give affiliates money off their own orders"
              hint="It adds to the bulk discount."
              checked={ownDiscount}
              onChange={setOwnDiscount}
            />
            {ownDiscount ? (
              <>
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
              </>
            ) : null}
          </>
        ) : null}

        {stuck.length > 0 && !(tab === 'own' && ownDiscount && tierError) ? (
          <span className="field__error">Check the numbers in {stuck.map((t) => names[t]).join(' and ')}.</span>
        ) : null}
      </div>
    </Modal>
  );
}

/** What real orders would earn and save with the numbers typed so far. */
function Examples({ settings }: { settings: AffiliateSettings }) {
  const [text, setText] = useState('');
  const own = kobo(text);
  const amounts = [...new Set([Math.max(settings.minOrderMinor, settings.earnBy === 'spend' ? settings.stepMinor : 0, 2_650_000), 10_000_000, 30_000_000])].sort((a, b) => a - b);
  return (
    <div>
      <table className="aff__examples">
        <caption>Examples</caption>
        <thead>
          <tr>
            <th scope="col">Order</th>
            <th scope="col">Affiliate gets</th>
            <th scope="col">Buyer saves</th>
          </tr>
        </thead>
        <tbody>
          {[...amounts, ...(own ? [own] : [])].map((minor, i) => {
            const off = friendSaving(settings, minor);
            const got = pointsFor(settings, minor - off);
            return (
              <tr key={i}>
                <th scope="row">{naira(minor)}</th>
                <td>
                  {naira(got * settings.pointValueMinor)}
                  <span className="muted">{points(got)}</span>
                </td>
                <td>{naira(off)}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <MoneyField
        label="Try an order"
        currency="NGN"
        value={text}
        hint="Items after bulk discount. Points count what is paid for items, not delivery or VAT."
        onChange={(e) => setText(e.target.value)}
      />
    </div>
  );
}

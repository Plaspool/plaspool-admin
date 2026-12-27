import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Layers, Plus, Trash2 } from 'lucide-react';
import type { ComboPart, ComboRule } from '../../../shared/commerce/combo';
import { marketingApi, type Audience, type Discount } from '../../data/api-marketing';
import { moneyRefusalMessage, parseMajor, shopApi, type ShopCategory, type ShopTag } from '../../data/api-shop';
import { ApiError } from '../../data/errors';
import { NG_REGIONS } from '../../routes/orders/geography';
import { APPLY_WORDS, comboLines, hourWords, WEEK_DAYS } from '../data/combo-words';
import {
  CODE_PATTERN,
  discountsApi,
  normaliseCode,
  parsePercentToBps,
  parseWhen,
  randomCode,
  SHIPPING_CAP_MINOR_MAX,
} from '../data/discounts';
import { useAsync } from '../lib/useAsync';
import { Disclosure } from '../ui/Card';
import { AffixField, Checkbox, MoneyField, Segmented, TextArea, TextField } from '../ui/Field';
import { PageHeader } from '../ui/Page';
import { MultiPicker, Picker } from '../ui/Picker';
import { Banner, Button, EmptyState } from '../ui/primitives';
import { useToast } from '../ui/Toast';

const CURRENCY = 'NGN';
const MAX_PARTS = 10;

type ApplyMode = 'auto' | 'choice' | 'code';

interface PartDraft {
  id: number;
  kind: ComboPart['kind'];
  value: string;
  cap: string;
  categories: string[];
  tags: string[];
}

const MODE_HINT: Record<ApplyMode, string> = {
  auto: 'Goes on by itself. If two fit, the customer gets the bigger one.',
  choice: 'Shows in the customer’s list of discounts. They turn it on.',
  code: 'Customers type a code at checkout.',
};

const major = (minor: number | null | undefined) => (minor == null ? '' : String(minor / 100));
const whole = (n: number | null | undefined) => (n == null ? '' : String(n));

const HOURS = [
  { value: '', label: 'Any time' },
  ...Array.from({ length: 24 }, (_, h) => ({ value: String(h), label: hourWords(h) })),
];
const DAY_OPTIONS = [1, 2, 3, 4, 5, 6, 0].map((d) => ({ value: String(d), label: WEEK_DAYS[d]! }));
const STATE_OPTIONS = NG_REGIONS.map((r) => ({ value: r.name, label: r.name }));

/** `?from=<id>` opens an existing one as the starting point for a new one. */
export default function DiscountCombined() {
  const [params] = useSearchParams();
  const from = params.get('from');
  const source = useAsync(
    async (signal) => (from ? ((await discountsApi.list(signal)).find((d) => d.id === from) ?? null) : null),
    [from],
  );
  if (from && !source.data) {
    if (source.loading) return <div className="page" aria-busy="true" />;
    return (
      <div className="page">
        <PageHeader icon={<Layers />} title="Combined discount" backTo="/promotions/discounts" backLabel="Discount codes" />
        <EmptyState title="We couldn’t open that discount" body="Go back to the list and try again." />
      </div>
    );
  }
  return <Form key={from ?? 'new'} source={source.data ?? null} />;
}

function Form({ source }: { source: Discount | null }) {
  const navigate = useNavigate();
  const toast = useToast();
  const was = source?.combo ?? null;
  const cond = was?.conditions;

  const [mode, setMode] = useState<ApplyMode>(source?.applyMode ?? 'auto');
  const [label, setLabel] = useState(was?.label ?? '');
  const [code, setCode] = useState('');
  const [suffix] = useState(() => randomCode(5));

  const [delivery, setDelivery] = useState(was ? was.delivery !== null : true);
  const [deliveryCap, setDeliveryCap] = useState(major(was?.delivery?.capMinor));
  const [parts, setParts] = useState<PartDraft[]>(() =>
    was
      ? was.parts.map((p, id) => ({
          id,
          kind: p.kind,
          value: p.kind === 'percent' ? String((p.percentBps ?? 0) / 100) : major(p.amountMinor),
          cap: major(p.capMinor),
          categories: p.categories,
          tags: p.tags,
        }))
      : [{ id: 0, kind: 'percent', value: '10', cap: '', categories: [], tags: [] }],
  );
  const [overlap, setOverlap] = useState(was?.overlap ?? 'best');

  const [maxOff, setMaxOff] = useState(major(was?.maxOffMinor));
  const [countsVat, setCountsVat] = useState(was?.maxCountsVat ?? true);
  const [minPay, setMinPay] = useState(major(was?.minPayMinor));
  const [skipBulk, setSkipBulk] = useState(was?.skipBulk ?? false);
  const [allowPoints, setAllowPoints] = useState(was?.allowPoints ?? true);

  const [minSpend, setMinSpend] = useState(major(cond?.minSpendMinor));
  const [maxSpend, setMaxSpend] = useState(major(cond?.maxSpendMinor));
  const [minItems, setMinItems] = useState(whole(cond?.minItems));
  const [maxItems, setMaxItems] = useState(whole(cond?.maxItems));
  const [regions, setRegions] = useState<string[]>(cond?.regions ?? []);
  const [days, setDays] = useState<string[]>((cond?.days ?? []).map(String));
  const [fromHour, setFromHour] = useState(whole(cond?.fromHour));
  const [toHour, setToHour] = useState(whole(cond?.toHour));
  const [signedInOnly, setSignedInOnly] = useState(cond?.signedInOnly ?? false);
  const [firstOrderOnly, setFirstOrderOnly] = useState(cond?.firstOrderOnly ?? false);
  const [audienceId, setAudienceId] = useState(cond?.audienceId ?? '');
  const [perCustomer, setPerCustomer] = useState(whole(cond?.perCustomerLimit));

  const [startsAt, setStartsAt] = useState('');
  const [endsAt, setEndsAt] = useState('');
  const [uses, setUses] = useState(whole(source?.maxRedemptions));
  const [budget, setBudget] = useState(major(cond?.budgetMinor));
  const [note, setNote] = useState(source?.note ?? '');

  const [whoOpen, setWhoOpen] = useState(source !== null);
  const [datesOpen, setDatesOpen] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  const [saving, setSaving] = useState(false);
  const [refusal, setRefusal] = useState<string | null>(null);

  const { data: vocab } = useAsync(async (signal) => {
    const [categories, tags, audiences] = await Promise.all([
      shopApi.listCategories(signal).catch(() => [] as ShopCategory[]),
      shopApi.listTags(signal).catch(() => [] as ShopTag[]),
      marketingApi.listAudiences(signal).catch(() => [] as Audience[]),
    ]);
    return { categories, tags, audiences };
  }, []);
  const categoryOptions = useMemo(
    () => (vocab?.categories ?? []).map((c) => ({ value: c.name, label: c.name, meta: `${c.count}` })),
    [vocab],
  );
  const tagOptions = useMemo(
    () => (vocab?.tags ?? []).map((t) => ({ value: t.name, label: t.name, meta: `${t.count}` })),
    [vocab],
  );
  const audiences = vocab?.audiences ?? [];

  const errors: Record<string, string> = {};
  const cash = (key: string, text: string, required = false): number | null => {
    if (!text.trim()) {
      if (required) errors[key] = 'Enter an amount.';
      return null;
    }
    const parsed = parseMajor(text, CURRENCY);
    if (!parsed.ok) errors[key] = moneyRefusalMessage(parsed.reason, CURRENCY);
    else if (parsed.minor < 1) errors[key] = 'Enter an amount above zero, or leave it empty.';
    else if (parsed.minor > SHIPPING_CAP_MINOR_MAX) errors[key] = 'That is too large.';
    else return parsed.minor;
    return null;
  };
  const count = (key: string, text: string): number | null => {
    if (!text.trim()) return null;
    const n = Number(text);
    if (Number.isInteger(n) && n >= 1 && n <= 100_000) return n;
    errors[key] = 'Use a whole number, 1 or more.';
    return null;
  };

  const rule: ComboRule = {
    label: label.trim(),
    delivery: delivery ? { capMinor: cash('deliveryCap', deliveryCap) } : null,
    parts: parts.map((p) => {
      const bps = p.kind === 'percent' ? parsePercentToBps(p.value) : null;
      if (p.kind === 'percent' && bps === null) errors[`value${p.id}`] = 'Enter a percentage between 0.01 and 100.';
      return {
        kind: p.kind,
        percentBps: bps,
        amountMinor: p.kind === 'fixed_amount' ? cash(`value${p.id}`, p.value, true) : null,
        capMinor: p.kind === 'percent' ? cash(`cap${p.id}`, p.cap) : null,
        categories: p.categories,
        tags: p.tags,
      };
    }),
    overlap,
    maxOffMinor: cash('maxOff', maxOff),
    maxCountsVat: countsVat,
    minPayMinor: cash('minPay', minPay),
    skipBulk,
    allowPoints,
    conditions: {
      minSpendMinor: cash('minSpend', minSpend),
      maxSpendMinor: cash('maxSpend', maxSpend),
      minItems: count('minItems', minItems),
      maxItems: count('maxItems', maxItems),
      regions,
      days: days.map(Number).sort(),
      fromHour: fromHour === '' ? null : Number(fromHour),
      toHour: toHour === '' ? null : Number(toHour),
      signedInOnly,
      firstOrderOnly,
      audienceId: audienceId || null,
      perCustomerLimit: count('perCustomer', perCustomer),
      budgetMinor: cash('budget', budget),
    },
  };
  const c = rule.conditions;
  if (!rule.label) errors.label = 'Give it a name.';
  if (!delivery && parts.length === 0) errors.gives = 'Turn on free delivery or add a reduction.';
  if (c.minSpendMinor !== null && c.maxSpendMinor !== null && c.minSpendMinor > c.maxSpendMinor)
    errors.maxSpend = 'This must be more than the lowest spend.';
  if (c.minItems !== null && c.maxItems !== null && c.minItems > c.maxItems)
    errors.maxItems = 'This must be more than the fewest items.';
  if ((c.fromHour === null) !== (c.toHour === null) || (c.fromHour !== null && c.fromHour === c.toHour))
    errors.hours = 'Pick two different times, or leave both on Any time.';

  const typed = normaliseCode(code);
  if (mode === 'code' && !CODE_PATTERN.test(typed)) {
    errors.code = typed ? 'Use 3 to 32 letters, numbers, - or _.' : 'Enter a code.';
  }
  const startMs = parseWhen(startsAt);
  const endMs = parseWhen(endsAt);
  if (startMs !== null && endMs !== null && endMs <= startMs) errors.endsAt = 'The end must come after the start.';
  const maxRedemptions = count('uses', uses);

  const show = (key: string, touched = false) => (submitted || touched ? errors[key] : undefined);
  const WHO = ['minSpend', 'maxSpend', 'minItems', 'maxItems', 'hours', 'perCustomer'];
  const DATES = ['endsAt', 'uses', 'budget'];

  const setPart = (id: number, patch: Partial<PartDraft>) =>
    setParts((all) => all.map((p) => (p.id === id ? { ...p, ...patch } : p)));

  async function save() {
    setSubmitted(true);
    setRefusal(null);
    if (Object.keys(errors).length > 0) {
      if (WHO.some((k) => errors[k])) setWhoOpen(true);
      if (DATES.some((k) => errors[k])) setDatesOpen(true);
      setRefusal('Fix the boxes marked in red.');
      return;
    }
    const slug = rule.label.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 24);
    setSaving(true);
    try {
      await discountsApi.create({
        kind: 'combo',
        code: mode === 'code' ? typed : `${slug ? `${slug}-` : ''}${suffix}`,
        currency: CURRENCY,
        applyMode: mode,
        combo: rule,
        startsAt: startMs,
        endsAt: endMs,
        maxRedemptions,
        note: note.trim() || null,
      });
      toast.show(`${rule.label} created`);
      navigate('/promotions/discounts');
    } catch (cause) {
      setSaving(false);
      setRefusal(
        cause instanceof ApiError && cause.code === 'duplicate_code'
          ? 'That code is already used. Try a different one.'
          : cause instanceof Error && cause.message
            ? cause.message
            : 'Couldn’t save it. Try again.',
      );
    }
  }

  const lines = comboLines(rule, CURRENCY, audiences.find((a) => a.id === audienceId)?.name);
  const whoLines = comboLines({ ...rule, delivery: null, parts: [], maxOffMinor: null, minPayMinor: null, skipBulk: false, allowPoints: true, conditions: { ...c, budgetMinor: null } }, CURRENCY);

  return (
    <div className="page">
      <PageHeader
        icon={<Layers />}
        title={source ? `Copy of ${was?.label ?? source.code}` : 'Combined discount'}
        backTo="/promotions/discounts"
        backLabel="Discount codes"
        actions={
          <>
            <Button size="lg" onClick={() => navigate('/promotions/discounts')}>
              Discard
            </Button>
            <Button tone="primary" size="lg" busy={saving} onClick={() => void save()}>
              Save
            </Button>
          </>
        }
      />

      {refusal ? (
        <Banner tone="critical" title="Not saved">
          {refusal}
        </Banner>
      ) : null}

      <div className="form2">
        <div className="form2__main">
          <section className="card">
            <div className="card__head">
              <h2 className="card__title">Basics</h2>
            </div>
            <div className="card__body stack">
              <Segmented
                label="How customers get it"
                value={mode}
                onChange={setMode}
                hint={MODE_HINT[mode]}
                collapse
                options={[
                  { value: 'auto', label: APPLY_WORDS.auto },
                  { value: 'choice', label: APPLY_WORDS.choice },
                  { value: 'code', label: 'They type a code' },
                ]}
              />
              <TextField
                label="Name"
                value={label}
                maxLength={80}
                placeholder="Weekend bundle"
                hint="Customers see this."
                error={show('label')}
                onChange={(e) => setLabel(e.target.value)}
              />
              {mode === 'code' ? (
                <TextField
                  label="Discount code"
                  value={code}
                  autoCapitalize="characters"
                  spellCheck={false}
                  placeholder="WEEKEND"
                  error={show('code', code.length > 0)}
                  onChange={(e) => setCode(e.target.value)}
                />
              ) : null}
            </div>
          </section>

          <section className="card">
            <div className="card__head">
              <h2 className="card__title">What it gives</h2>
            </div>
            <div className="card__body stack">
              <Checkbox label="Free delivery" checked={delivery} onChange={setDelivery} />
              {delivery ? (
                <MoneyField
                  label="Most you will cover (optional)"
                  currency={CURRENCY}
                  placeholder="0.00"
                  value={deliveryCap}
                  hint="Leave empty to cover all of it."
                  error={show('deliveryCap', true)}
                  onChange={(e) => setDeliveryCap(e.target.value)}
                />
              ) : null}

              {parts.map((p, i) => (
                <fieldset key={p.id} className="combo-part stack stack--tight">
                  <div className="row" style={{ justifyContent: 'space-between' }}>
                    <legend className="field__label">Reduction {i + 1}</legend>
                    <Button
                      tone="plain"
                      aria-label={`Remove reduction ${i + 1}`}
                      onClick={() => setParts((all) => all.filter((x) => x.id !== p.id))}
                    >
                      <Trash2 aria-hidden="true" /> Remove
                    </Button>
                  </div>
                  <Segmented
                    label="Kind"
                    value={p.kind}
                    onChange={(kind) => setPart(p.id, { kind, value: '' })}
                    options={[
                      { value: 'percent', label: 'Percentage' },
                      { value: 'fixed_amount', label: 'Fixed amount' },
                    ]}
                  />
                  <div className="row row--fields">
                    <div style={{ flex: 1 }}>
                      {p.kind === 'percent' ? (
                        <AffixField
                          label="Percentage off"
                          suffix="%"
                          inputMode="decimal"
                          value={p.value}
                          error={show(`value${p.id}`, p.value.length > 0)}
                          onChange={(e) => setPart(p.id, { value: e.target.value })}
                        />
                      ) : (
                        <MoneyField
                          label="Amount off"
                          currency={CURRENCY}
                          placeholder="0.00"
                          value={p.value}
                          error={show(`value${p.id}`, p.value.length > 0)}
                          onChange={(e) => setPart(p.id, { value: e.target.value })}
                        />
                      )}
                    </div>
                    {p.kind === 'percent' ? (
                      <div style={{ flex: 1 }}>
                        <MoneyField
                          label="Up to (optional)"
                          currency={CURRENCY}
                          placeholder="No limit"
                          value={p.cap}
                          error={show(`cap${p.id}`, true)}
                          onChange={(e) => setPart(p.id, { cap: e.target.value })}
                        />
                      </div>
                    ) : null}
                  </div>
                  <MultiPicker
                    label="Categories"
                    value={p.categories}
                    options={categoryOptions}
                    onChange={(categories) => setPart(p.id, { categories })}
                    placeholder="Every category"
                    addLabel="Add a category"
                    max={20}
                  />
                  <MultiPicker
                    label="Tags"
                    value={p.tags}
                    options={tagOptions}
                    onChange={(tags) => setPart(p.id, { tags })}
                    placeholder="Any tag"
                    addLabel="Add a tag"
                    max={20}
                  />
                </fieldset>
              ))}
              {show('gives') ? <span className="field__error">{errors.gives}</span> : null}
              {parts.length < MAX_PARTS ? (
                <div>
                  <Button
                    onClick={() =>
                      setParts((all) => [
                        ...all,
                        {
                          id: Math.max(-1, ...all.map((x) => x.id)) + 1,
                          kind: 'percent',
                          value: '',
                          cap: '',
                          categories: [],
                          tags: [],
                        },
                      ])
                    }
                  >
                    <Plus aria-hidden="true" /> Add a reduction
                  </Button>
                </div>
              ) : null}
              {parts.length > 1 ? (
                <Segmented
                  label="If two reductions reach the same item"
                  value={overlap}
                  onChange={setOverlap}
                  options={[
                    { value: 'best', label: 'Use the bigger one' },
                    { value: 'stack', label: 'Add them up' },
                  ]}
                />
              ) : null}
            </div>
          </section>

          <section className="card">
            <div className="card__head">
              <h2 className="card__title">Limits</h2>
            </div>
            <div className="card__body stack">
              <div className="row row--fields">
                <div style={{ flex: 1 }}>
                  <MoneyField
                    label="Most it can take off an order"
                    currency={CURRENCY}
                    placeholder="No limit"
                    value={maxOff}
                    hint="Counts items and delivery together."
                    error={show('maxOff', true)}
                    onChange={(e) => setMaxOff(e.target.value)}
                  />
                </div>
                <div style={{ flex: 1 }}>
                  <MoneyField
                    label="Least the customer must pay"
                    currency={CURRENCY}
                    placeholder="No limit"
                    value={minPay}
                    hint="The total never drops below this."
                    error={show('minPay', true)}
                    onChange={(e) => setMinPay(e.target.value)}
                  />
                </div>
              </div>
              {maxOff.trim() ? (
                <Checkbox
                  label="Count VAT in that limit"
                  hint="The customer also pays less VAT when items are cheaper."
                  checked={countsVat}
                  onChange={setCountsVat}
                />
              ) : null}
              <Checkbox label="Skip items already on a bulk price" checked={skipBulk} onChange={setSkipBulk} />
              <Checkbox label="Let customers use points too" checked={allowPoints} onChange={setAllowPoints} />
            </div>
          </section>

          <Disclosure
            title="Who can use it"
            summary={whoLines.length > 0 ? whoLines.join(' · ') : 'Everyone, on any order'}
            open={whoOpen}
            onOpenChange={setWhoOpen}
          >
            <div className="row row--fields">
              <div style={{ flex: 1 }}>
                <MoneyField
                  label="Lowest spend"
                  currency={CURRENCY}
                  placeholder="Any"
                  value={minSpend}
                  error={show('minSpend', true)}
                  onChange={(e) => setMinSpend(e.target.value)}
                />
              </div>
              <div style={{ flex: 1 }}>
                <MoneyField
                  label="Highest spend"
                  currency={CURRENCY}
                  placeholder="Any"
                  value={maxSpend}
                  error={show('maxSpend', true)}
                  onChange={(e) => setMaxSpend(e.target.value)}
                />
              </div>
            </div>
            <div className="row row--fields">
              <div style={{ flex: 1 }}>
                <TextField
                  label="Fewest items"
                  type="number"
                  min={1}
                  placeholder="Any"
                  value={minItems}
                  error={show('minItems', true)}
                  onChange={(e) => setMinItems(e.target.value)}
                />
              </div>
              <div style={{ flex: 1 }}>
                <TextField
                  label="Most items"
                  type="number"
                  min={1}
                  placeholder="Any"
                  value={maxItems}
                  error={show('maxItems', true)}
                  onChange={(e) => setMaxItems(e.target.value)}
                />
              </div>
            </div>
            <MultiPicker
              label="Delivery states"
              value={regions}
              options={STATE_OPTIONS}
              onChange={setRegions}
              placeholder="Every state"
              addLabel="Add a state"
              emptyText="No state matches that."
            />
            <MultiPicker
              label="Days"
              value={days}
              options={DAY_OPTIONS}
              onChange={setDays}
              placeholder="Every day"
              addLabel="Add a day"
              emptyText="No day matches that."
            />
            <div className="row row--fields">
              <Picker label="From" value={fromHour} options={HOURS} onChange={setFromHour} style={{ flex: 1 }} />
              <Picker label="Until" value={toHour} options={HOURS} onChange={setToHour} style={{ flex: 1 }} />
            </div>
            {show('hours', fromHour !== '' && toHour !== '') ? (
              <span className="field__error">{errors.hours}</span>
            ) : null}
            <Picker
              label="Audience"
              value={audienceId}
              options={[
                { value: '', label: 'Everyone' },
                ...audiences.map((a) => ({ value: a.id, label: a.name })),
              ]}
              onChange={setAudienceId}
            />
            <Checkbox label="First order only" checked={firstOrderOnly} onChange={setFirstOrderOnly} />
            <Checkbox label="Only signed in customers" checked={signedInOnly} onChange={setSignedInOnly} />
            <TextField
              label="Times each customer can use it"
              type="number"
              min={1}
              placeholder="No limit"
              value={perCustomer}
              error={show('perCustomer', true)}
              onChange={(e) => setPerCustomer(e.target.value)}
            />
          </Disclosure>

          <Disclosure
            title="Dates and budget"
            summary={[
              startMs ? `From ${new Date(startMs).toLocaleDateString()}` : 'Starts now',
              endMs ? `until ${new Date(endMs).toLocaleDateString()}` : 'no end date',
              maxRedemptions ? `${maxRedemptions} orders` : 'no usage limit',
            ].join(' · ')}
            open={datesOpen}
            onOpenChange={setDatesOpen}
          >
            <div className="row row--fields">
              <div style={{ flex: 1 }}>
                <TextField
                  label="Starts"
                  type="datetime-local"
                  value={startsAt}
                  hint="Empty means now."
                  onChange={(e) => setStartsAt(e.target.value)}
                />
              </div>
              <div style={{ flex: 1 }}>
                <TextField
                  label="Ends"
                  type="datetime-local"
                  value={endsAt}
                  hint="Empty means no end."
                  error={show('endsAt', true)}
                  onChange={(e) => setEndsAt(e.target.value)}
                />
              </div>
            </div>
            <div className="row row--fields">
              <div style={{ flex: 1 }}>
                <TextField
                  label="Orders that can use it"
                  type="number"
                  min={1}
                  placeholder="No limit"
                  value={uses}
                  error={show('uses', true)}
                  onChange={(e) => setUses(e.target.value)}
                />
              </div>
              <div style={{ flex: 1 }}>
                <MoneyField
                  label="Total budget"
                  currency={CURRENCY}
                  placeholder="No limit"
                  value={budget}
                  hint="Stops once it has given this much away."
                  error={show('budget', true)}
                  onChange={(e) => setBudget(e.target.value)}
                />
              </div>
            </div>
            <TextArea
              label="Team note"
              rows={3}
              value={note}
              hint="Only your team sees this."
              onChange={(e) => setNote((e.target as HTMLTextAreaElement).value)}
            />
          </Disclosure>
        </div>

        <aside className="form2__side">
          <section className="card">
            <div className="card__body stack stack--tight">
              <div style={{ fontSize: 'var(--t-lg)', fontWeight: 'var(--w-bold)' }}>{rule.label || 'No name yet'}</div>
              <div className="muted" style={{ fontSize: 'var(--t-sm)' }}>
                {mode === 'code' && typed ? typed : APPLY_WORDS[mode]}
              </div>
              <ul className="summary" style={{ marginTop: 'var(--s2)' }}>
                {(lines.length > 0 ? lines : ['Nothing chosen yet']).map((line) => (
                  <li key={line}>{line}</li>
                ))}
              </ul>
              <p className="muted" style={{ fontSize: 'var(--t-sm)' }}>
                You can’t edit it after saving, but you can turn it off or copy it.
              </p>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}

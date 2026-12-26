import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { TicketPercent } from 'lucide-react';
import {
  moneyRefusalMessage,
  parseMajor,
  shopApi,
  type MoneyParse,
  type ShopCategory,
  type ShopTag,
} from '../../data/api-shop';
import { ApiError } from '../../data/errors';
import {
  CODE_PATTERN,
  discountsApi,
  normaliseCode,
  parsePercentToBps,
  parseWhen,
  randomCode,
  scopeWords,
  SHIPPING_CAP_MINOR_MAX,
  type DiscountDraft,
} from '../data/discounts';
import {
  KEY_PATTERN,
  normaliseKey,
  promotionsApi,
  suggestOfferCode,
  type OfferDraft,
  type PromotionJoinMode,
  type PromotionPurpose,
} from '../data/promotions';
import { useAsync } from '../lib/useAsync';
import { money } from '../lib/format';
import { PageHeader } from '../ui/Page';
import { Banner, Button } from '../ui/primitives';
import { AffixField, Checkbox, MoneyField, Segmented, TextArea, TextField } from '../ui/Field';
import { Disclosure } from '../ui/Card';
import { MultiPicker, Picker } from '../ui/Picker';
import { useToast } from '../ui/Toast';

/**
 * CREATE DISCOUNT — form on the left, live summary on the right.
 *
 * THE SUMMARY IS NOT DECORATION. Every line in it is derived from the same
 * state the request will be built from, so what it says is what will be sent.
 * A summary panel assembled from separate strings is a panel that eventually
 * disagrees with the form beside it, which is worse than not having one.
 *
 * VALIDATION HAPPENS HERE AS WELL AS ON THE SERVER, and the local copy exists
 * to give a person a sentence rather than a 400. The regex, the 1–10000 basis
 * point range and the minor-unit conversion are all mirrored from the route in
 * `src/v2/data/discounts.ts` with the server named beside each one, so when the
 * contract changes there is one file to look in.
 *
 * BOTH METHODS ARE BUILT HERE. Automatic means `apply_mode = 'auto'`, which the
 * typed-code route cannot write — `discounts/port.ts` answers such a row as
 * `not_found` so nobody can type their way onto a member list — so an automatic
 * discount is saved through `POST /marketing/promotions` with its `offer`, which
 * is the one statement that mints the code and the member list together.
 *
 * THE CONDITIONS A DISCOUNT CAN ACTUALLY BE TOLD are scope, window and cap, plus
 * membership on an automatic one. That is the whole honest list: the discount
 * engine reads no basket threshold and no customer attribute, so nothing like
 * "orders over ₦50,000" appears here just because a form has room for it.
 */

const CURRENCIES = ['NGN', 'USD', 'GBP', 'EUR'];

type Kind = 'percent' | 'fixed_amount' | 'free_shipping';
type Method = 'code' | 'automatic';

const KIND_OPTIONS: { value: Kind; label: string; description: string }[] = [
  { value: 'percent', label: 'Percentage', description: 'A share of the order — 10%, 25%' },
  { value: 'fixed_amount', label: 'Fixed amount', description: 'A sum off — ₦2,000, $5' },
  { value: 'free_shipping', label: 'Free delivery', description: 'Waives the delivery charge' },
];

const PURPOSE_OPTIONS: { value: PromotionPurpose; label: string; description: string }[] = [
  { value: 'campaign', label: 'Campaign', description: 'A promotion with an end — summer sale, launch' },
  { value: 'educator', label: 'Educator', description: 'Teachers and schools, verified by you' },
  { value: 'affiliate', label: 'Affiliate', description: 'Partners paid for the sales they send' },
];

const JOIN_OPTIONS: { value: PromotionJoinMode; label: string; description: string }[] = [
  {
    value: 'apply',
    label: 'They ask, you approve',
    description: 'Appear in a pending queue until you decide',
  },
  {
    value: 'auto',
    label: 'They join themselves',
    description: 'Approved the moment they ask on the storefront',
  },
  { value: 'staff', label: 'Only you add people', description: 'Nobody can join; you type in the list' },
];

/**
 * What the SELECTED mode means, told where the closed trigger shows it.
 *
 * This used to be one static sentence — "You add and approve people on the
 * programme page once this is saved" — which is the `staff` story glued under a
 * control that defaults to `apply`. So the line under the trigger contradicted
 * the option inside it: it promised nobody would arrive until you acted, on a
 * mode whose whole point is a pending queue. Derived from `joinMode` instead, so
 * the two cannot drift apart again. The WHERE is kept because the option
 * descriptions omit it, and an operator who approves people needs to know that
 * the queue is on the programme page rather than here.
 */
const JOIN_HINT: Record<PromotionJoinMode, string> = {
  apply: 'They land in a pending queue on the programme page, and you approve them there.',
  auto: 'They are approved the moment they ask on the storefront — nothing waits for you.',
  staff: 'Nobody can join themselves; you add and approve people on the programme page.',
};

/* ── the server's refusal, in the operator's words ──────────────────────── */

type Refusal = { words: string; field: string | null };

/**
 * The wire's codes, spelled out.
 *
 * `server/marketing/wire.ts` sends NO message on purpose — its own comment on
 * `program_type_mismatch` reads "the wire carries no message BY DESIGN — spec
 * §Error catalogue makes the copy the client's, keyed on the code". This map IS
 * that client half. Skip it and `src/data/errors.ts:71` falls back to the bare
 * token, so a refusal reaches an operator as the word `duplicate_code`, which
 * names a database row rather than the box to fix. `PromotionNew.tsx` pays the
 * same debt as `SERVER_CODE`; these are the two codes a CREATE can meet — the
 * other rows there (`invalid_promotion_status`) need a PATCH, which this form
 * never sends, so they are deliberately absent rather than parked here unused.
 */
const REFUSAL: Record<string, { field: string; named: string; words: string }> = {
  duplicate_code: {
    field: 'code',
    named: 'code',
    words: 'is already a code in the shop, so this one cannot be created twice. Change it and save again.',
  },
  duplicate_promotion_key: {
    field: 'key',
    named: 'key',
    words: 'already belongs to another programme, and keys are permanent. Use a different one.',
  },
};

/**
 * A rejected field path, in the words this form uses for its own boxes.
 *
 * `readJson` names the FIELD and never the value — `zodDetail` in
 * `server/middleware/errors.ts` is built that way because a body that failed a
 * rule can fail one with a password in it — so the path is safe to echo. The
 * LEAF is used because an offer field arrives as `offer.code`.
 *
 * Reaching a 400 here means the local mirror in `src/v2/data/discounts.ts` and
 * the route disagree; naming the box is what turns that into a fixable report
 * instead of a mystery refusal.
 */
const FIELD_LABEL: Record<string, string> = {
  code: 'Discount code',
  key: 'Programme key',
  name: 'Programme name',
  kind: 'Type',
  percentBps: 'Percentage',
  amountMinor: 'Amount',
  shippingCapMinor: 'Delivery cap',
  currency: 'Currency',
  startsAt: 'Starts',
  endsAt: 'Ends',
  maxRedemptions: 'Usage limit',
  note: 'Internal note',
  scopeCategories: 'Categories',
  scopeTags: 'Tags',
  purpose: 'Purpose',
  joinMode: 'Who gets it',
};

function describeRefusal(cause: unknown, automatic: boolean): Refusal {
  const fallback = automatic ? 'Couldn’t create that programme.' : 'Couldn’t create that discount.';
  if (!(cause instanceof ApiError)) {
    return { words: cause instanceof Error && cause.message ? cause.message : fallback, field: null };
  }

  const coded = REFUSAL[cause.code];
  if (coded) {
    const rec = (cause.body ?? {}) as Record<string, unknown>;
    const value = typeof rec[coded.named] === 'string' ? (rec[coded.named] as string) : null;
    return { words: `${value ?? 'That'} ${coded.words}`, field: coded.field };
  }

  if (cause.code === 'bad_request') {
    const leaf = (cause.detail ?? '').split('.').pop() ?? '';
    const label = FIELD_LABEL[leaf];
    return {
      words: label
        ? `The server will not take the ${label} as written — that box is the one to change.`
        : 'The server refused that answer. Nothing was saved.',
      field: label ? leaf : null,
    };
  }

  /*
   * A 500's body is `{error:'internal', requestId}` and NOTHING else, on purpose
   * (`server/middleware/errors.ts`): the detail goes to the log beside the same
   * id, which makes that id the whole of what turns "it broke" into a traceable
   * incident. Printing the bare token dropped it, so the one failure an operator
   * cannot fix alone was also the one that left them with nothing to quote.
   *
   * It does not say "nothing was saved", because we do not know that — a request
   * can die after the INSERT. Sending them back to the list first is what stops
   * the retry creating a second row.
   */
  if (cause.status >= 500 || cause.code === 'internal') {
    return {
      words: `The server could not save that${cause.requestId ? ` — reference ${cause.requestId}` : ''}. Reload the list before saving again, in case it arrived anyway.`,
      field: null,
    };
  }

  // Subclasses that carry their own sentence (`StaleWriteError`, `NotFoundError`)
  // are already operator-facing and stay as written.
  return { words: cause.message || fallback, field: null };
}

function CurrencyPicker({
  currency,
  onChange,
}: {
  currency: string;
  onChange: (code: string) => void;
}) {
  return (
    <Picker
      label="Currency"
      variant="field"
      style={{ width: '7.5rem' }}
      value={currency}
      options={CURRENCIES.map((c) => ({ value: c, label: c }))}
      onChange={onChange}
    />
  );
}

/* An empty cap box means waive the whole delivery charge, so it is not an error. */
function capRefusal(parsed: MoneyParse, currency: string): string | null {
  if (!parsed.ok) return moneyRefusalMessage(parsed.reason, currency);
  if (parsed.minor === 0)
    return 'Enter an amount above zero, or leave the box empty to waive the whole delivery charge.';
  if (parsed.minor > SHIPPING_CAP_MINOR_MAX)
    return `That cap is too large — the most it can hold is ${money(SHIPPING_CAP_MINOR_MAX, currency)}.`;
  return null;
}

export default function DiscountNew() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();

  const kindParam = params.get('kind');
  const [kind, setKind] = useState<Kind>(
    kindParam === 'fixed_amount' || kindParam === 'free_shipping' ? kindParam : 'percent',
  );

  const [method, setMethod] = useState<Method>('code');
  const [code, setCode] = useState('');
  /** Whether the offer-code box still holds the app's suggestion. While it does, the
   *  box follows the programme name and the percentage; the moment somebody types, the
   *  code is theirs and stops moving. Without this, choosing Automatic before naming
   *  the programme baked `PROMO-10` — the suggestion for an empty name at the default
   *  10% — into the row, and a naming rule like `ZZ-…` could not be honoured. */
  const [codeSuggested, setCodeSuggested] = useState(true);
  const [programmeName, setProgrammeName] = useState('');
  const [keyDraft, setKeyDraft] = useState('');
  const [purpose, setPurpose] = useState<PromotionPurpose>('campaign');
  const [joinMode, setJoinMode] = useState<PromotionJoinMode>('apply');
  const [percent, setPercent] = useState('10');
  const [amount, setAmount] = useState('');
  const [shippingCap, setShippingCap] = useState('');
  const [currency, setCurrency] = useState('NGN');
  const [startsAt, setStartsAt] = useState('');
  const [endsAt, setEndsAt] = useState('');
  const [capped, setCapped] = useState(false);
  const [maxRedemptions, setMaxRedemptions] = useState('100');
  const [note, setNote] = useState('');
  const [scopeCategories, setScopeCategories] = useState<string[]>([]);
  const [scopeTags, setScopeTags] = useState<string[]>([]);
  const [advancedOpen, setAdvancedOpen] = useState(false);
  const [saving, setSaving] = useState(false);
  const [submitted, setSubmitted] = useState(false);
  /* Durable, unlike a toast: this is the surface that has to still be holding the
     reference id while somebody copies it out. */
  const [refusal, setRefusal] = useState<Refusal | null>(null);

  /*
   * The catalogue's own vocabulary, so a scope is CHOSEN rather than spelled. Both
   * fail soft to an empty list: not being able to read the vocabulary is no reason
   * to refuse the form, and an unrestricted code is still the common case.
   * Same guard `Inventory.tsx` / `Products.tsx` carry.
   */
  const { data: categoryVocab } = useAsync(
    (signal) => shopApi.listCategories(signal).catch(() => [] as ShopCategory[]),
    [],
  );
  const { data: tagVocab } = useAsync(
    (signal) => shopApi.listTags(signal).catch(() => [] as ShopTag[]),
    [],
  );

  const automatic = method === 'automatic';
  const categoryOptions = useMemo(
    () =>
      (categoryVocab ?? []).map((c) => ({
        value: c.name,
        label: c.name,
        meta: `${c.count} item${c.count === 1 ? '' : 's'}`,
      })),
    [categoryVocab],
  );
  const tagOptions = useMemo(
    () => (tagVocab ?? []).map((t) => ({ value: t.name, label: t.name, meta: `${t.count}` })),
    [tagVocab],
  );

  /* ── validation ───────────────────────────────────────────────────────── */

  const normalised = normaliseCode(code);

  const codeError = useMemo(() => {
    if (!normalised) return automatic ? 'Name the offer.' : 'Enter a code.';
    if (!CODE_PATTERN.test(normalised))
      return 'Use 3–32 characters. Start with a letter or number, then letters, numbers, - or _.';
    return null;
  }, [normalised, automatic]);

  const trimmedName = programmeName.trim();
  const nameError = automatic && !trimmedName ? 'Give the member list a name.' : null;

  /** Empty means "from the name", which is why the box shows the derived key
   *  rather than an error the moment somebody clears it. */
  const derivedKey = keyDraft || normaliseKey(trimmedName);
  const keyError = automatic && !KEY_PATTERN.test(derivedKey)
    ? 'Use 3–32 lowercase characters: letters, numbers, - or _, starting with a letter or number.'
    : null;

  const bps = kind === 'percent' ? parsePercentToBps(percent) : null;

  /* One direction only: the suggestion follows the inputs, never the other way round,
     and `code` is deliberately NOT a dependency so typing cannot loop. */
  useEffect(() => {
    if (!automatic || !codeSuggested) return;
    setCode(suggestOfferCode(derivedKey, bps));
  }, [automatic, codeSuggested, derivedKey, bps]);

  const percentError =
    kind === 'percent' && bps === null ? 'Enter a percentage between 0.01 and 100.' : null;

  const parsedAmount = kind === 'fixed_amount' ? parseMajor(amount, currency) : null;
  const amountError =
    kind === 'fixed_amount' && parsedAmount && !parsedAmount.ok
      ? moneyRefusalMessage(parsedAmount.reason, currency)
      : null;

  const capTyped = kind === 'free_shipping' && shippingCap.trim() !== '';
  const parsedCap = kind === 'free_shipping' ? parseMajor(shippingCap, currency) : null;
  const shippingCapError = capTyped && parsedCap ? capRefusal(parsedCap, currency) : null;
  const capMinor =
    capTyped && parsedCap && parsedCap.ok && shippingCapError === null
      ? parsedCap.minor
      : null;

  const startMs = parseWhen(startsAt);
  const endMs = parseWhen(endsAt);
  const windowError =
    startMs !== null && endMs !== null && endMs <= startMs
      ? 'The end date must come after the start date.'
      : null;

  const capValue = Number(maxRedemptions);
  const capError =
    capped && (!Number.isInteger(capValue) || capValue < 1)
      ? 'The limit must be a whole number, 1 or more.'
      : null;

  /* Everything behind the fold, so a save that fails in there can open it rather
     than disable the button with nobody able to see why. */
  const advancedError = Boolean(windowError || capError);

  const invalid = Boolean(
    codeError ||
      nameError ||
      keyError ||
      percentError ||
      amountError ||
      shippingCapError ||
      windowError ||
      capError,
  );

  /* ── the request, built once and used by both the summary and the save ── */

  /** Nothing named is the whole cart, which is what an empty pair of boxes has
   *  always meant. Kept as ONE flag so the draft, the summary and the card cannot
   *  disagree about whether this discount is scoped. */
  const scoped = kind !== 'free_shipping' && (scopeCategories.length > 0 || scopeTags.length > 0);
  const scope = scoped ? { scopeCategories, scopeTags } : {};

  function buildDraft(): DiscountDraft | null {
    if (invalid) return null;
    const common = {
      code: normalised,
      startsAt: startMs,
      endsAt: endMs,
      maxRedemptions: capped ? capValue : null,
      note: note.trim() ? note.trim() : null,
    };
    /*
     * Sent only when something was actually named, so an unrestricted code posts
     * the same body it posted before migration 1480 — the absent key and the empty
     * list both mean "whole cart" on the server, and not sending a pair of empty
     * arrays keeps every code written before the columns in sight identical.
     */
    if (kind === 'percent') {
      return { ...common, ...scope, kind: 'percent', percentBps: bps! };
    }
    if (kind === 'free_shipping') {
      if (capMinor === null) return { ...common, kind: 'free_shipping' };
      return {
        ...common,
        kind: 'free_shipping',
        shippingCapMinor: capMinor,
        currency: currency.toUpperCase(),
      };
    }
    return {
      ...common,
      ...scope,
      kind: 'fixed_amount',
      amountMinor: parsedAmount && parsedAmount.ok ? parsedAmount.minor : 0,
      currency: currency.toUpperCase(),
    };
  }

  function buildOffer(): OfferDraft | null {
    if (invalid) return null;
    const common = {
      code: normalised,
      startsAt: startMs,
      endsAt: endMs,
      maxRedemptions: capped ? capValue : null,
    };
    if (kind === 'percent') {
      return { ...common, ...scope, kind: 'percent', percentBps: bps! };
    }
    if (kind === 'free_shipping') {
      if (capMinor === null) return { ...common, kind: 'free_shipping' };
      return {
        ...common,
        kind: 'free_shipping',
        shippingCapMinor: capMinor,
        currency: currency.toUpperCase(),
      };
    }
    return {
      ...common,
      ...scope,
      kind: 'fixed_amount',
      amountMinor: parsedAmount && parsedAmount.ok ? parsedAmount.minor : 0,
      currency: currency.toUpperCase(),
    };
  }

  async function save() {
    setSubmitted(true);
    setRefusal(null);
    if (invalid && advancedError) setAdvancedOpen(true);
    const offer = automatic ? buildOffer() : null;
    const draft = automatic ? null : buildDraft();
    if (!offer && !draft) return;
    setSaving(true);
    try {
      if (automatic) {
        const created = await promotionsApi.create({
          key: derivedKey,
          name: trimmedName,
          purpose,
          joinMode,
          reapplyPolicy: 'free',
          attributionMode: 'code',
          rewardType: 'none',
          status: 'active',
          note: note.trim() ? note.trim() : null,
          offer: offer!,
        });
        toast.show(`${created.name} created`);
        navigate(`/promotions/${created.id}`);
        return;
      }
      const created = await discountsApi.create(draft!);
      toast.show(`${created.code} created`);
      navigate('/promotions/discounts');
    } catch (cause) {
      setSaving(false);
      setRefusal(describeRefusal(cause, automatic));
    }
  }

  function chooseMethod(next: Method) {
    setMethod(next);
    /* An untouched box goes back to being the suggestion above, so switching to
       Automatic fills it with a code named after the programme however late the name
       arrives; a code somebody typed stays theirs in either direction. */
    if (next === 'automatic' && !code.trim()) setCodeSuggested(true);
  }

  /* Errors are hidden until the field has been touched or Save pressed —
     a form that opens already red is a form telling somebody off for not having
     typed yet. */
  const show = (error: string | null, touched: boolean) => (submitted || touched ? error : null);

  /** A server refusal lands beside the box it named, when this form renders one. */
  const refusalOn = (field: string) => (refusal?.field === field ? refusal.words : null);

  const valueLine =
    kind === 'percent'
      ? bps !== null
        ? `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}% off the order`
        : 'Percentage not set'
      : kind === 'free_shipping'
        ? shippingCap.trim() === ''
          ? 'Free delivery on the order'
          : capMinor !== null
            ? `Up to ${money(capMinor, currency)} off delivery`
            : 'Delivery cap not set'
        : parsedAmount && parsedAmount.ok
          ? `${money(parsedAmount.minor, currency)} off the order`
          : 'Amount not set';

  const kindTitle =
    kind === 'percent'
      ? 'Percentage off the order'
      : kind === 'fixed_amount'
        ? 'Fixed amount off the order'
        : 'Free delivery';

  /* Derived from the same state the draft is built from, like every other line in
     the panel — a summary that says "the whole cart" beside a narrowed discount is
     the failure this panel exists to prevent. */
  const appliesLine =
    kind === 'free_shipping'
      ? 'Applies to the delivery charge'
      : scoped
        ? `Applies to ${scopeWords(scopeCategories, scopeTags)}`
        : 'Applies to the whole cart';

  const windowLine = startMs || endMs
    ? `${startMs ? new Date(startMs).toLocaleString() : 'Now'} – ${endMs ? new Date(endMs).toLocaleString() : 'no end'}`
    : 'Any time';

  /* What the closed fold would be hiding, in one line. A collapsed section that
     says nothing is a section nobody opens. */
  const advancedSummary = [
    kind === 'free_shipping' ? 'Delivery charge' : appliesLine.replace(/^Applies to /, ''),
    windowLine,
    capped ? `${capValue} uses` : 'No usage limit',
  ].join(' · ');

  return (
    <div className="page">
      <PageHeader
        icon={<TicketPercent />}
        title="Create discount"
        backTo="/promotions/discounts"
        backLabel="Discounts"
        actions={
          <>
            <Button size="lg" onClick={() => navigate('/promotions/discounts')}>
              Discard
            </Button>
            <Button tone="primary" size="lg" data-spotlight="discount-save" busy={saving} onClick={() => void save()}>
              Save
            </Button>
          </>
        }
      />

      {refusal ? (
        <Banner tone="critical" title="The server refused that">
          {refusal.words}
        </Banner>
      ) : null}

      <div className="form2">
        <div className="form2__main">
          {/* ── method + code ─────────────────────────────────────────── */}
          <section className="card">
            <div className="card__head">
              <h2 className="card__title">{kindTitle}</h2>
            </div>
            <div className="card__body stack">
              <Segmented
                label="Method"
                value={method}
                onChange={chooseMethod}
                options={[
                  { value: 'code', label: 'Discount code' },
                  {
                    value: 'automatic',
                    label: 'Automatic discount',
                    title: 'Saved with the member list it belongs to',
                  },
                ]}
              />

              {automatic ? (
                <div className="stack stack--tight">
                  <TextField
                    label="Programme name"
                    value={programmeName}
                    placeholder="Summer Educators"
                    error={show(nameError, programmeName.length > 0)}
                    hint="The member list this discount is attached to."
                    onChange={(e) => setProgrammeName(e.target.value)}
                  />
                  <div className="row row--fields">
                    <div style={{ flex: 1 }}>
                      <TextField
                        label="Programme key"
                        value={derivedKey}
                        spellCheck={false}
                        error={show(keyError, keyDraft.length > 0) ?? refusalOn('key')}
                        hint="Lowercase, for links and reports. Clears back to the name."
                        onChange={(e) => {
                          setKeyDraft(normaliseKey(e.target.value));
                          setRefusal(null);
                        }}
                      />
                    </div>
                    <Picker
                      label="Purpose"
                      value={purpose}
                      options={PURPOSE_OPTIONS}
                      onChange={setPurpose}
                      style={{ width: '11rem' }}
                    />
                  </div>
                  <Picker
                    label="Who gets it"
                    value={joinMode}
                    options={JOIN_OPTIONS}
                    onChange={setJoinMode}
                    hint={JOIN_HINT[joinMode]}
                  />
                </div>
              ) : null}

              <div className="stack stack--tight">
                <div className="row" style={{ justifyContent: 'space-between', flexWrap: 'wrap' }}>
                  <span className="field__label">
                    {automatic ? 'Offer code' : 'Discount code'}
                  </span>
                  <button
                    type="button"
                    className="btn btn--plain"
                    style={{ height: '1.5rem', padding: '0 var(--s2)', color: 'var(--accent)' }}
                    onClick={() => {
                      setCode(automatic ? suggestOfferCode(derivedKey, bps) : randomCode());
                      /* A code the app just offered keeps tracking the name; a random one
                         is a finished answer and must not be rewritten later. */
                      setCodeSuggested(automatic);
                    }}
                  >
                    {automatic ? 'Suggest from the programme' : 'Generate random code'}
                  </button>
                </div>
                <TextField
                  label={automatic ? 'Offer code' : 'Discount code'}
                  data-spotlight="discount-code"
                  hiddenLabel
                  value={code}
                  autoCapitalize="characters"
                  spellCheck={false}
                  placeholder={automatic ? 'SUMMERSALE-10' : 'SUMMER20'}
                  className="input mono"
                  error={show(codeError, code.length > 0) ?? refusalOn('code')}
                  hint={
                    automatic
                      ? 'Nobody types this — the shop applies it for a member. It is what support reads back and what a grant email prints.'
                      : 'Customers type this at checkout. It is saved in capitals.'
                  }
                  onChange={(e) => {
                    setCode(e.target.value);
                    setCodeSuggested(false);
                    setRefusal(null);
                  }}
                />
              </div>
            </div>
          </section>

          {/* ── value ─────────────────────────────────────────────────── */}
          <section className="card">
            <div className="card__head">
              <h2 className="card__title">Discount value</h2>
            </div>
            <div className="card__body stack">
              <div data-spotlight="discount-type">
                <Picker
                  label="Type"
                  value={kind}
                  options={KIND_OPTIONS}
                  onChange={(next) => {
                    setKind(next);
                    /*
                     * Cleared rather than merely hidden. A scope the card no longer shows
                     * but the state still holds would be sent against a delivery waiver,
                     * which the route refuses with a 400 naming a field the person cannot
                     * see — and the `free_shipping` draft type has no key for it either.
                     */
                    if (next === 'free_shipping') {
                      setScopeCategories([]);
                      setScopeTags([]);
                    }
                  }}
                  hint="The value cannot be changed after it is created — the server refuses it. To change one, disable it and create another."
                />
              </div>

              {kind === 'percent' ? (
                <AffixField
                  label="Percentage off"
                  data-spotlight="discount-percent"
                  suffix="%"
                  inputMode="decimal"
                  value={percent}
                  error={show(percentError, percent.length > 0)}
                  onChange={(e) => setPercent(e.target.value)}
                />
              ) : kind === 'fixed_amount' ? (
                <div className="row row--fields">
                  <div style={{ flex: 1 }}>
                    <MoneyField
                      label="Amount off"
                      data-spotlight="discount-amount"
                      currency={currency}
                      placeholder="0.00"
                      value={amount}
                      error={show(amountError, amount.length > 0)}
                      onChange={(e) => setAmount(e.target.value)}
                    />
                  </div>
                  <CurrencyPicker currency={currency} onChange={setCurrency} />
                </div>
              ) : (
                <div className="row row--fields">
                  <div style={{ flex: 1 }}>
                    <MoneyField
                      label="Only waive up to (optional)"
                      currency={currency}
                      placeholder="0.00"
                      value={shippingCap}
                      error={show(shippingCapError, shippingCap.length > 0)}
                      hint="Leave empty to waive the whole delivery charge."
                      onChange={(e) => setShippingCap(e.target.value)}
                    />
                  </div>
                  <CurrencyPicker currency={currency} onChange={setCurrency} />
                </div>
              )}
            </div>
          </section>

          {/* ── conditions, behind a fold ─────────────────────────────── */}
          <Disclosure
            title="Advanced settings"
            summary={advancedSummary}
            open={advancedOpen}
            onOpenChange={setAdvancedOpen}
          >
            {kind === 'free_shipping' ? (
              <p className="muted" style={{ fontSize: 'var(--t-md)', lineHeight: 1.5 }}>
                A delivery waiver reads no basket line, so it has no products to narrow.
                Everything else below still applies to it.
              </p>
            ) : (
              <div className="stack stack--tight">
                <h3 style={{ fontSize: 'var(--t-md)' }}>Applies to</h3>
                <p className="muted" style={{ fontSize: 'var(--t-md)', lineHeight: 1.5 }}>
                  Leave both lists empty and the discount reduces the whole cart. Choosing
                  something narrows it: only the items that match come down, the rest pay
                  full price, and the receipt says which items it was worth anything on. A
                  product has to satisfy <strong>both</strong> lists when both are filled.
                </p>
                <MultiPicker
                  label="Categories"
                  value={scopeCategories}
                  options={categoryOptions}
                  onChange={setScopeCategories}
                  placeholder="Any category — the whole cart"
                  addLabel="Add a category"
                  max={20}
                  hint="Matches the category on the product."
                  noneHint="Matches the category on the product. Any category if this list is empty."
                />
                <MultiPicker
                  label="Tags"
                  value={scopeTags}
                  options={tagOptions}
                  onChange={setScopeTags}
                  placeholder="Any tag — the whole cart"
                  addLabel="Add a tag"
                  max={20}
                  hint="Matches any tag on the product."
                  noneHint="Matches any tag on the product. Any tag if this list is empty."
                />
              </div>
            )}

            <div className="stack stack--tight">
              <h3 style={{ fontSize: 'var(--t-md)' }}>Active dates</h3>
              <div className="row row--fields">
                <div style={{ flex: 1 }}>
                  <TextField
                    label="Starts"
                    type="datetime-local"
                    value={startsAt}
                    hint="Leave empty to start straight away."
                    onChange={(e) => setStartsAt(e.target.value)}
                  />
                </div>
                <div style={{ flex: 1 }}>
                  <TextField
                    label="Ends"
                    type="datetime-local"
                    value={endsAt}
                    error={show(windowError, endsAt.length > 0)}
                    hint="Leave empty to keep it running until you turn it off."
                    onChange={(e) => setEndsAt(e.target.value)}
                  />
                </div>
              </div>
            </div>

            <div className="stack stack--tight">
              <h3 style={{ fontSize: 'var(--t-md)' }}>Usage limit</h3>
              <Checkbox
                label="Limit the number of times this can be used"
                checked={capped}
                onChange={setCapped}
              />
              {capped ? (
                <TextField
                  label="Most times it can be used"
                  type="number"
                  min={1}
                  step={1}
                  value={maxRedemptions}
                  error={show(capError, true)}
                  onChange={(e) => setMaxRedemptions(e.target.value)}
                />
              ) : null}
              <p className="muted" style={{ fontSize: 'var(--t-sm)', lineHeight: 1.5 }}>
                A basket total is not one of the conditions a discount can be told — there is
                no “spend at least” in the engine. Narrow the scope instead: a code for
                Filament is a code for the spools, whatever the order comes to.
              </p>
            </div>

            <TextArea
              label="Internal note"
              rows={3}
              value={note}
              hint="Customers never see this. Clearing the box deletes the note."
              onChange={(e) => setNote((e.target as HTMLTextAreaElement).value)}
            />
          </Disclosure>
        </div>

        {/* ── summary ─────────────────────────────────────────────────── */}
        <aside className="form2__side">
          <section className="card">
            <div className="card__body stack stack--tight">
              <div className="mono" style={{ fontSize: 'var(--t-lg)', fontWeight: 'var(--w-bold)' }}>
                {automatic ? trimmedName || 'No programme name yet' : normalised || 'No discount code yet'}
              </div>
              <div className="muted" style={{ fontSize: 'var(--t-sm)' }}>
                {automatic ? `Automatic discount · ${normalised || 'no offer code'}` : 'Code'}
              </div>

              <h3 style={{ marginTop: 'var(--s3)', fontSize: 'var(--t-md)' }}>Type</h3>
              <div className="muted">{kindTitle}</div>

              <h3 style={{ marginTop: 'var(--s3)', fontSize: 'var(--t-md)' }}>Details</h3>
              <ul className="summary">
                <li>{valueLine}</li>
                <li>{appliesLine}</li>
                <li>{startMs ? `Starts ${new Date(startMs).toLocaleString()}` : 'Active from today'}</li>
                <li>{endMs ? `Ends ${new Date(endMs).toLocaleString()}` : 'No end date'}</li>
                <li>{capped ? `Can be used ${capValue} times` : 'No usage limits'}</li>
                <li>Cannot be combined with other codes</li>
              </ul>
            </div>
          </section>

          <section className="card">
            <div className="card__body stack stack--tight">
              <h3 style={{ fontSize: 'var(--t-md)' }}>Storefront</h3>
              <p className="muted" style={{ fontSize: 'var(--t-md)', lineHeight: 1.5 }}>
                {automatic
                  ? 'A member never types anything: the shop applies this at checkout because they are on the list. Saving creates the programme too, and that is where the list gets built.'
                  : 'The code works at checkout as soon as it is active — the customer types it in and the total comes down before they pay.'}
              </p>
            </div>
          </section>
        </aside>
      </div>
    </div>
  );
}

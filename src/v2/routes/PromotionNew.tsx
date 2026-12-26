import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowRight,
  Coins,
  GraduationCap,
  Megaphone,
  Ticket,
  TicketPercent,
} from 'lucide-react';
import { moneyRefusalMessage, parseMajor } from '../../data/api-shop';
import { marketingApi, type Audience } from '../../data/api-marketing';
import { ApiError, serverWords } from '../../data/errors';
import { audienceWords, dateWords, percentWords } from '../data/promotion-words';
import {
  blankDraft,
  CODE_PATTERN,
  COOLDOWN_DAYS_MAX,
  KEY_PATTERN,
  normaliseCode,
  normaliseKey,
  parsePercentToBps,
  parseWhen,
  promotionsApi,
  PROMOTION_TEMPLATES,
  suggestOfferCode,
  type EvidenceField,
  type PromotionAttributionMode,
  type PromotionCreateBody,
  type PromotionJoinMode,
  type PromotionReapplyPolicy,
  type PromotionRewardMode,
  type PromotionRewardTrigger,
  type PromotionRewardType,
  type PromotionStatus,
  type PromotionTemplate,
  type PromotionPurpose,
} from '../data/promotions';
import { money } from '../lib/format';
import { useAsync } from '../lib/useAsync';
import { PageHeader } from '../ui/Page';
import { Card } from '../ui/Card';
import { Defs } from '../ui/Defs';
import { Banner, Button } from '../ui/primitives';
import { AffixField, Checkbox, MoneyField, Segmented, SelectField, TextArea, TextField } from '../ui/Field';
import { Advanced, useAdvanced, WizardRail, type WizardStep } from '../ui/Wizard';
import { WhoFields } from './PromotionWho';
import { evidenceProblems } from './PromotionEvidence';
import { useToast } from '../ui/Toast';

/**
 * NEW PROMOTION — a seven-step wizard, not a long form.
 *
 * ── WHY STEPS ──────────────────────────────────────────────────────────────
 * The programme has roughly twenty adjustable columns. On one page that is a wall, and
 * the wall hides the three questions that actually define a programme: what does the
 * buyer get, who may join, what does the member earn. Each step asks one of them in the
 * order the answers depend on each other — `joinMode` decides whether evidence questions
 * mean anything, and the reward mode decides which value field exists — so the form
 * cannot be filled out in an order that produces a shape the server will refuse.
 *
 * ── WHY EVERY STEP STILL HAS AN ADVANCED PANEL ─────────────────────────────
 * NOTHING IS HIDDEN FROM THE MODEL. A template is a prefill, not a type; a step shows
 * the recommended answer once, and the panel behind it holds every alternative the route
 * accepts — the offer's literal and its own window and cap, the reapply policy, the
 * attribution mode, which existing automatic code to attach or copy rates from, and when
 * a reward is earned. The panels are disclosure, not permission: the same request body
 * goes out either way, so an unusual programme is not a support ticket.
 *
 * ── ONE COMPILE FUNCTION, USED BY EVERYTHING ───────────────────────────────
 * `compile()` returns `{body, errors}` from the draft. The Next guard, the field errors,
 * the review panel and the request are all read out of that one call, which is the only
 * reason the review panel can be trusted to say what will actually be sent. Validation is
 * mirrored from `server/marketing/promotions/routes.ts` so an owner gets a sentence rather
 * than a 400; the server's CHECKs remain the truth, and its refusals are mapped back to
 * the field that caused them below.
 */

interface Draft {
  template: string;
  /** Empty means one is made from the name. */
  key: string;
  name: string;
  description: string;
  note: string;
  purpose: PromotionPurpose;
  /** `new` creates the automatic code with the programme; `existing` attaches one that
   *  is already automatic; `none` credits without discounting. */
  offerMode: 'new' | 'existing' | 'none';
  offerKind: 'percent' | 'fixed_amount' | 'free_shipping';
  offerCode: string;
  offerPercent: string;
  offerAmount: string;
  shippingCap: string;
  offerCurrency: string;
  offerStarts: string;
  offerEnds: string;
  capped: boolean;
  maxRedemptions: string;
  discountCodeId: string;
  joinMode: PromotionJoinMode;
  evidence: EvidenceField[];
  /** `''` in the draft means "no saved bucket — only the people on the member list".
   *  A real id aims the programme at everyone matching that audience as well. */
  audienceId: string;
  notifyEmail: boolean;
  letterNote: string;
  reapplyPolicy: PromotionReapplyPolicy;
  reapplyCooldownDays: string;
  attributionMode: PromotionAttributionMode;
  memberCodeTemplateId: string;
  rewardType: PromotionRewardType;
  rewardMode: PromotionRewardMode;
  rewardPercent: string;
  rewardPoints: string;
  rewardAmount: string;
  rewardCurrency: string;
  rewardTrigger: PromotionRewardTrigger;
  rewardDelayDays: string;
  status: PromotionStatus;
  startsAt: string;
  endsAt: string;
}

const STEPS: WizardStep[] = [
  { id: 'template', label: 'Start' },
  { id: 'offer', label: 'Discount' },
  { id: 'members', label: 'Who gets it' },
  { id: 'when', label: 'Dates' },
  { id: 'review', label: 'Review' },
];

/** The fields each step owns, so `Next` can refuse for the right reasons and the review
 *  step can send somebody back to the step that holds the blank box. */
const STEP_FIELDS: Record<string, string[]> = {
  offer: ['key', 'name', 'description', 'note', 'offerCode', 'offerPercent', 'offerAmount', 'shippingCap', 'discountCodeId', 'offerStarts', 'offerEnds', 'maxRedemptions'],
  members: ['reapplyCooldownDays', 'evidence', 'letterNote', 'rewardPercent', 'rewardPoints', 'rewardAmount', 'rewardDelayDays'],
  when: ['startsAt', 'endsAt'],
};

const CURRENCIES = ['NGN', 'USD', 'GBP', 'EUR'];


function draftFromTemplate(t: PromotionTemplate | null): Draft {
  const p = t?.prefill ?? blankDraft();
  return {
    template: t?.id ?? 'blank',
    key: '',
    name: p.name ?? '',
    description: p.description ?? '',
    note: '',
    purpose: t?.purpose ?? 'campaign',
    offerMode: p.offerKind && p.offerKind !== 'none' ? 'new' : 'none',
    offerKind: p.offerKind === 'fixed_amount' || p.offerKind === 'free_shipping' ? p.offerKind : 'percent',
    offerCode: '',
    offerPercent: p.offerPercent ?? '10',
    offerAmount: '',
    shippingCap: '',
    offerCurrency: 'NGN',
    offerStarts: '',
    offerEnds: '',
    capped: false,
    maxRedemptions: '100',
    discountCodeId: '',
    joinMode: p.joinMode ?? 'apply',
    evidence: p.evidenceFields ?? [],
    audienceId: '',
    notifyEmail: false,
    letterNote: '',
    reapplyPolicy: p.reapplyPolicy ?? 'free',
    reapplyCooldownDays: p.reapplyCooldownDays != null ? String(p.reapplyCooldownDays) : '',
    attributionMode: p.attributionMode ?? 'code',
    memberCodeTemplateId: '',
    rewardType: p.rewardType ?? 'none',
    rewardMode: p.rewardMode ?? 'percent_of_base',
    rewardPercent: p.rewardPercent ?? '10',
    rewardPoints: p.rewardPoints ?? '250',
    rewardAmount: '',
    rewardCurrency: 'NGN',
    rewardTrigger: p.rewardTrigger ?? 'at_fulfillment',
    rewardDelayDays: '',
    status: p.status === 'active' ? 'active' : 'draft',
    startsAt: '',
    endsAt: '',
  };
}

/** An automatic code worth attaching or copying from, read off the programmes that
 *  already own one. The Discounts list is deliberately NOT the source: only
 *  `apply_mode = 'auto'` codes can resolve at checkout
 *  (`promotions/port.ts`'s `AND d.apply_mode = 'auto'`), and every code in that list is
 *  typable instead. */
interface CodeOption {
  id: string;
  code: string;
  via: string;
}

function keyFromName(name: string, taken: string[]): string {
  const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 28).replace(/-+$/, '');
  const base = slug.length >= 3 ? slug : `promo${slug ? `-${slug}` : ''}`;
  let key = base;
  for (let n = 2; taken.includes(key); n += 1) key = `${base}-${n}`;
  return key;
}

/* ═══════════════════════════════════════════════════════════════════ COMPILE ══ */

/** The reward arms, without `rewardType`. Kept off `Partial<PromotionCreateBody>` on
 *  purpose: spreading a bag that MIGHT hold the required key into a body typed as
 *  requiring it is a lie the compiler cannot check, and the route's `.strict()` would
 *  answer a missing one with a 400 naming a field no panel holds. */
type RewardArms = Pick<
  PromotionCreateBody,
  | 'rewardMode'
  | 'rewardBps'
  | 'rewardPoints'
  | 'rewardMinor'
  | 'rewardCurrency'
  | 'rewardTrigger'
  | 'rewardDelayDays'
>;

function compile(d: Draft, takenKeys: string[]): { body: PromotionCreateBody | null; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  const say = (field: string, message: string) => {
    if (!errors[field]) errors[field] = message;
  };

  const key = normaliseKey(d.key) || keyFromName(d.name, takenKeys);
  if (!KEY_PATTERN.test(key))
    say('key', 'Use 3 to 32 small letters, numbers, - or _.');
  else if (takenKeys.includes(key)) say('key', 'Another promotion already has this ID.');

  const name = d.name.trim();
  if (!name) say('name', 'Give the promotion a name.');
  else if (name.length > 200) say('name', 'That name is over 200 characters.');

  if (d.description.trim().length > 2000) say('description', 'That description is over 2000 characters.');
  if (d.note.trim().length > 2000) say('note', 'That note is over 2000 characters.');

  // ── the offer ────────────────────────────────────────────────────────────────
  let offer: PromotionCreateBody['offer'] = undefined;
  let discountCodeId: string | null = null;
  if (d.offerMode === 'new') {
    const code =
      normaliseCode(d.offerCode) ||
      suggestOfferCode(key, d.offerKind === 'percent' ? parsePercentToBps(d.offerPercent) : null);
    if (!CODE_PATTERN.test(code))
      say('offerCode', 'Use 3 to 32 letters, numbers, - or _.');

    const startMs = parseWhen(d.offerStarts);
    const endMs = parseWhen(d.offerEnds);
    if (d.offerStarts && startMs === null) say('offerStarts', 'That start date is not readable.');
    if (d.offerEnds && endMs === null) say('offerEnds', 'That end date is not readable.');
    if (startMs !== null && endMs !== null && endMs <= startMs)
      say('offerEnds', 'The end date must be after the start date.');

    let cap: number | null = null;
    if (d.capped) {
      const n = Number(d.maxRedemptions);
      if (!Number.isInteger(n) || n < 1) say('maxRedemptions', 'The limit must be a whole number, 1 or more.');
      else cap = n;
    }

    const window = { startsAt: startMs, endsAt: endMs, maxRedemptions: cap };
    if (d.offerKind === 'percent') {
      const bps = parsePercentToBps(d.offerPercent);
      if (bps === null) say('offerPercent', 'Enter a number from 0.01 to 100.');
      else offer = { kind: 'percent', code, percentBps: bps, ...window };
    } else if (d.offerKind === 'fixed_amount') {
      const parsed = parseMajor(d.offerAmount, d.offerCurrency);
      if (!parsed.ok) say('offerAmount', moneyRefusalMessage(parsed.reason, d.offerCurrency));
      else offer = {
        kind: 'fixed_amount',
        code,
        amountMinor: parsed.minor,
        currency: d.offerCurrency.toUpperCase(),
        ...window,
      };
    } else {
      const typed = d.shippingCap.trim() !== '';
      const parsed = typed ? parseMajor(d.shippingCap, d.offerCurrency) : null;
      if (parsed && !parsed.ok) say('shippingCap', moneyRefusalMessage(parsed.reason, d.offerCurrency));
      else if (parsed && parsed.ok && parsed.minor === 0)
        say('shippingCap', 'Enter an amount above zero, or leave it empty.');
      else if (parsed && parsed.ok)
        offer = {
          kind: 'free_shipping',
          code,
          shippingCapMinor: parsed.minor,
          currency: d.offerCurrency.toUpperCase(),
          ...window,
        };
      else
        offer = { kind: 'free_shipping', code, ...window };
    }
  } else if (d.offerMode === 'existing') {
    if (!d.discountCodeId) say('discountCodeId', 'Choose a promotion.');
    discountCodeId = d.discountCodeId || null;
  }

  // ── membership ───────────────────────────────────────────────────────────────
  const evidence = d.joinMode === 'apply' ? d.evidence : [];
  for (const problem of evidenceProblems(evidence)) say('evidence', problem);

  const audienceId = d.audienceId.trim() || null;

  const letterNote = d.letterNote.trim();
  if (letterNote.length > 500) say('letterNote', 'Keep the message under 500 characters.');

  let cooldown: number | null = null;
  if (d.reapplyPolicy === 'cooldown_days') {
    const n = Number(d.reapplyCooldownDays);
    if (!Number.isInteger(n) || n < 1 || n > COOLDOWN_DAYS_MAX)
      say('reapplyCooldownDays', `Enter a whole number of days between 1 and ${COOLDOWN_DAYS_MAX}.`);
    else cooldown = n;
  }

  const memberCodeTemplateId = d.memberCodeTemplateId || null;

  // ── the reward ───────────────────────────────────────────────────────────────
  let reward: RewardArms = {};
  if (d.rewardType !== 'none') {
    const trigger = d.rewardTrigger;
    let delay: number | null = null;
    if (trigger === 'at_fulfillment_plus_days') {
      const n = Number(d.rewardDelayDays);
      if (!Number.isInteger(n) || n < 1 || n > COOLDOWN_DAYS_MAX)
        say('rewardDelayDays', `Enter a whole number of days between 1 and ${COOLDOWN_DAYS_MAX}.`);
      else delay = n;
    }
    const timing = { rewardTrigger: trigger, rewardDelayDays: delay };

    if (d.rewardMode === 'percent_of_base') {
      const bps = parsePercentToBps(d.rewardPercent);
      if (bps === null) say('rewardPercent', 'Enter a number from 0.01 to 100.');
      else reward = { ...reward, rewardMode: 'percent_of_base', rewardBps: bps, ...timing };
    } else if (d.rewardType === 'points') {
      const n = Number(d.rewardPoints);
      if (!Number.isInteger(n) || n < 1) say('rewardPoints', 'Enter a whole number of points, 1 or more.');
      else reward = { ...reward, rewardMode: 'fixed_per_order', rewardPoints: n, ...timing };
    } else {
      const parsed = parseMajor(d.rewardAmount, d.rewardCurrency);
      if (!parsed.ok) say('rewardAmount', moneyRefusalMessage(parsed.reason, d.rewardCurrency));
      else
        reward = {
          ...reward,
          rewardMode: 'fixed_per_order',
          rewardMinor: parsed.minor,
          rewardCurrency: d.rewardCurrency.toUpperCase(),
          ...timing,
        };
    }
  }

  // ── the programme's own window ───────────────────────────────────────────────
  const startMs = parseWhen(d.startsAt);
  const endMs = parseWhen(d.endsAt);
  if (d.startsAt && startMs === null) say('startsAt', 'That start date is not readable.');
  if (d.endsAt && endMs === null) say('endsAt', 'That end date is not readable.');
  if (startMs !== null && endMs !== null && endMs <= startMs)
    say('endsAt', 'The end date must be after the start date.');

  if (Object.keys(errors).length > 0) return { body: null, errors };

  const body: PromotionCreateBody = {
    key,
    name,
    description: d.description.trim() || null,
    purpose: d.purpose,
    status: d.status,
    startsAt: startMs,
    endsAt: endMs,
    joinMode: d.joinMode,
    reapplyPolicy: d.reapplyPolicy,
    reapplyCooldownDays: cooldown,
    attributionMode: d.attributionMode,
    evidenceFields: evidence,
    discountCodeId,
    memberCodeTemplateId,
    audienceId,
    notifyEmail: d.notifyEmail,
    letterNote: letterNote === '' ? null : letterNote,
    note: d.note.trim() || null,
    offer: d.offerMode === 'new' ? offer ?? null : null,
    rewardType: d.rewardType,
    ...reward,
  };
  return { body, errors };
}

/** Which step owns a refused field, so a server 400 can send the reader back to it and
 *  open the panel the field lives behind. */
const FIELD_STEP: Record<string, string> = {
  key: 'offer',
  name: 'offer',
  description: 'offer',
  note: 'offer',
  offerCode: 'offer',
  offerPercent: 'offer',
  offerAmount: 'offer',
  shippingCap: 'offer',
  discountCodeId: 'offer',
  offerStarts: 'offer',
  offerEnds: 'offer',
  maxRedemptions: 'offer',
  evidence: 'members',
  reapplyCooldownDays: 'members',
  audienceId: 'members',
  notifyEmail: 'members',
  letterNote: 'members',
  rewardPercent: 'members',
  rewardPoints: 'members',
  rewardAmount: 'members',
  rewardDelayDays: 'members',
  startsAt: 'when',
  endsAt: 'when',
};

const ADVANCED_FIELDS = new Set([
  'offerCode',
  'memberCodeTemplateId',
  'letterNote',
  'key',
  'note',
]);

/** Which step's Advanced panel a field lives behind, so opening the box the server
 *  complained about is automatic rather than something the reader has to deduce. */
type Panel = 'offer' | 'members';

const SERVER_FIELD: Record<string, { step: string; panel?: Panel }> = {
  key: { step: 'offer', panel: 'offer' },
  name: { step: 'offer' },
  description: { step: 'offer' },
  note: { step: 'offer', panel: 'offer' },
  code: { step: 'offer', panel: 'offer' },
  percentBps: { step: 'offer' },
  amountMinor: { step: 'offer' },
  currency: { step: 'offer' },
  startsAt: { step: 'when' },
  endsAt: { step: 'when' },
  status: { step: 'when' },
  evidenceFields: { step: 'members' },
  reapplyCooldownDays: { step: 'members' },
  joinMode: { step: 'members' },
  audienceId: { step: 'members' },
  notifyEmail: { step: 'members' },
  letterNote: { step: 'members', panel: 'members' },
  rewardMode: { step: 'members' },
  rewardBps: { step: 'members' },
  rewardPoints: { step: 'members' },
  rewardMinor: { step: 'members' },
  rewardTrigger: { step: 'members' },
  rewardDelayDays: { step: 'members' },
};

/** The wire's own codes, for the refusals that arrive as a 409 with no field path. */
const SERVER_CODE: Record<string, { field: string; words: string }> = {
  duplicate_promotion_key: {
    field: 'key',
    words: 'Another promotion already has this ID. Use a different one.',
  },
  duplicate_code: {
    field: 'code',
    words: 'That name on receipts is already used. Use a different one.',
  },
  invalid_promotion_status: {
    field: 'status',
    words: 'That can’t be done right now.',
  },
};

/** Where the server's refusal on the current step might be hiding, so a local refusal
 *  inside a closed panel opens it rather than reporting an invisible field. */
const STEP_PANEL: Record<string, Panel> = {
  offer: 'offer',
  members: 'members',
};

/* ═════════════════════════════════════════════════════════════════════ PAGE ══ */

export default function PromotionNew() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();

  const seeded = params.get('template');
  const template = PROMOTION_TEMPLATES.find((t) => t.id === seeded) ?? null;

  const [d, setDraft] = useState<Draft>(() => draftFromTemplate(template));
  const [step, setStep] = useState(template ? 'offer' : 'template');
  const [tried, setTried] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const adv = { offer: useAdvanced(false), members: useAdvanced(false) };

  /* The programmes already in the system, read once. Two uses, both about permanence:
     the form refuses a duplicate key locally instead of round-tripping to a 409, and it
     offers a real EXISTING AUTOMATIC OFFER to reuse rather than an id to type. The
     Discounts list is deliberately not the source — every code there is typable, and a
     typable code can never be resolved at checkout (`promotions/port.ts`'s
     `AND d.apply_mode = 'auto'`), so attaching one would build a programme that silently
     never discounts anything. */
  const { data: existing } = useAsync((signal) => promotionsApi.list(signal), []);
  const takenKeys = useMemo(() => (existing ?? []).map((r) => r.key), [existing]);
  const codeOptions = useMemo<CodeOption[]>(
    () =>
      (existing ?? [])
        .filter((r) => r.discountCodeId !== null && r.offerCode !== null)
        .map((r) => ({ id: r.discountCodeId as string, code: r.offerCode as string, via: r.name })),
    [existing],
  );

  const { data: audiences, error: audienceError } = useAsync(
    (signal) => marketingApi.listAudiences(signal),
    [],
  );

  const autoKey = useMemo(() => keyFromName(d.name, takenKeys), [d.name, takenKeys]);
  const { body, errors } = useMemo(() => compile(d, takenKeys), [d, takenKeys]);

  const stepHasError = (id: string) => (STEP_FIELDS[id] ?? []).some((f) => errors[f]);
  const firstBadStep = STEPS.find((s) => stepHasError(s.id));
  const done: Record<string, boolean> = {};
  for (const s of STEPS) done[s.id] = s.id === 'template' || !stepHasError(s.id);

  function set<K extends keyof Draft>(field: K, value: Draft[K]) {
    setDraft((prev) => ({ ...prev, [field]: value }));
    setFailure(null);
  }

  /** A field's message, once its step has been attempted. An untouched form that opens
   *  red is a form telling somebody off for not having typed yet. */
  function err(field: string): string | null {
    if (!errors[field]) return null;
    return tried[FIELD_STEP[field] ?? step] ? errors[field] : null;
  }

  function goTo(next: string) {
    setStep(next);
    setFailure(null);
    window.scrollTo({ top: 0, behavior: 'smooth' });
  }

  function advance() {
    setTried((t) => ({ ...t, [step]: true }));
    if (!stepHasError(step)) {
      const i = STEPS.findIndex((s) => s.id === step);
      if (i < STEPS.length - 1) goTo(STEPS[i + 1].id);
      return;
    }
    /* The refusal is on this step, so it is either a visible box or inside the closed
       panel — open the panel rather than pointing at a field nobody can see. */
    if (Object.keys(errors).some((f) => ADVANCED_FIELDS.has(f) && FIELD_STEP[f] === step)) {
      const panel = STEP_PANEL[step];
      if (panel) adv[panel].reveal();
    }
  }

  /** Land a server refusal on the step and panel that owns the field it named. */
  function routeRefusal(cause: unknown, message: string): string {
    if (!(cause instanceof ApiError)) return message;
    const coded = SERVER_CODE[cause.code];
    const detail = typeof cause.detail === 'string' ? cause.detail : '';
    const known = coded ? SERVER_FIELD[coded.field] : SERVER_FIELD[detail];
    if (!known) return message;
    goTo(known.step);
    if (known.panel) adv[known.panel].reveal();
    return coded ? coded.words : message;
  }

  async function create() {
    setTried(Object.fromEntries(STEPS.map((s) => [s.id, true])));
    setFailure(null);
    if (!body) {
      if (firstBadStep) {
        goTo(firstBadStep.id);
        const panel = STEP_PANEL[firstBadStep.id];
        if (panel && Object.keys(errors).some((f) => ADVANCED_FIELDS.has(f) && FIELD_STEP[f] === firstBadStep.id)) {
          adv[panel].reveal();
        }
        toast.show('Something still needs an answer.', 'critical');
      }
      return;
    }
    setSaving(true);
    try {
      const created = await promotionsApi.create({ ...body, status: 'draft' });
      toast.show(`${created.name} created`);
      navigate(`/promotions/${created.id}${body.status === 'active' ? '?turn-on=1' : ''}`);
    } catch (cause) {
      setSaving(false);
      const message = serverWords(cause, 'Couldn’t create the promotion');
      setFailure(routeRefusal(cause, message));
    }
  }

  const pick = (t: PromotionTemplate | null) => {
    setDraft(draftFromTemplate(t));
    setStep('offer');
  };

  return (
    <div className="page po__new" data-spotlight="promotion-new">
      <PageHeader
        icon={<Megaphone />}
        title="New promotion"
        backTo="/promotions"
        backLabel="Promotions"
        actions={<Button onClick={() => navigate('/promotions')}>Cancel</Button>}
      />

      <WizardRail steps={STEPS} current={step} done={done} onJump={goTo} />

      {failure ? (
        <Banner tone="critical" title="Not saved">
          {failure}
        </Banner>
      ) : null}

      {step === 'template' ? <StepTemplate onPick={pick} /> : null}
      {step === 'offer' ? (
        <StepOffer d={d} set={set} err={err} adv={adv.offer} codes={codeOptions} autoKey={autoKey} />
      ) : null}
      {step === 'members' ? (
        <StepMembers
          d={d}
          set={set}
          err={err}
          adv={adv.members}
          codes={codeOptions}
          audiences={audiences ?? []}
          audienceError={audienceError}
        />
      ) : null}
      {step === 'when' ? <StepWhen d={d} set={set} err={err} /> : null}
      {step === 'review' ? <StepReview d={d} body={body} errors={errors} audiences={audiences ?? []} /> : null}

      {step !== 'template' ? (
        <div className="row" style={{ justifyContent: 'space-between', marginTop: 'var(--s4)' }}>
          <Button
            onClick={() => goTo(STEPS[Math.max(0, STEPS.findIndex((s) => s.id === step) - 1)].id)}
          >
            <ArrowLeft aria-hidden="true" />
            Back
          </Button>
          {step !== 'review' ? (
            <Button tone="primary" onClick={advance}>
              Next
              <ArrowRight aria-hidden="true" />
            </Button>
          ) : (
            <Button tone="primary" busy={saving} onClick={() => void create()}>
              Create promotion
            </Button>
          )}
        </div>
      ) : null}
    </div>
  );
}

interface StepProps {
  d: Draft;
  set: <K extends keyof Draft>(field: K, value: Draft[K]) => void;
  err: (field: string) => string | null;
  adv: { open: boolean; onToggle: () => void; reveal: () => void };
}

function CurrencyField({ value, onChange }: { value: string; onChange: (next: string) => void }) {
  return (
    <SelectField label="Currency" value={value} onChange={(e) => onChange(e.target.value)}>
      {CURRENCIES.map((c) => (
        <option key={c} value={c}>
          {c}
        </option>
      ))}
    </SelectField>
  );
}

function StepTemplate({ onPick }: { onPick: (t: PromotionTemplate | null) => void }) {
  const ICONS = {
    graduation: <GraduationCap />,
    megaphone: <Megaphone />,
    ticket: <Ticket />,
    sparkles: <Coins />,
  } as const;

  return (
    <Card title="What kind of promotion?" flush>
      {PROMOTION_TEMPLATES.map((t) => (
        <button key={t.id} className="pick" type="button" onClick={() => onPick(t)}>
          <span className="pick__icon">{ICONS[t.icon]}</span>
          <span>
            <span className="pick__title">{t.title}</span>
            <span className="pick__body">{t.body}</span>
          </span>
          <span className="pick__chev">
            <ArrowRight />
          </span>
        </button>
      ))}
      <button className="pick" type="button" onClick={() => onPick(null)}>
        <span className="pick__icon">
          <TicketPercent />
        </span>
        <span>
          <span className="pick__title">Start from blank</span>
          <span className="pick__body">Choose everything yourself.</span>
        </span>
        <span className="pick__chev">
          <ArrowRight />
        </span>
      </button>
    </Card>
  );
}

function StepOffer({ d, set, err, adv, codes, autoKey }: StepProps & { codes: CodeOption[]; autoKey: string }) {
  return (
    <>
      <Card title="Name and description">
        <TextField
          label="Name"
          value={d.name}
          placeholder="Back to school sale"
          error={err('name')}
          hint="Customers see this."
          onChange={(e) => set('name', e.target.value)}
        />
        <TextArea
          label="Description (optional)"
          rows={2}
          value={d.description}
          error={err('description')}
          placeholder="What they get and who it is for"
          onChange={(e) => set('description', (e.target as HTMLTextAreaElement).value)}
        />
      </Card>

      <Card title="Discount">
        <SelectField
          label="Type"
          value={d.offerMode === 'new' ? d.offerKind : d.offerMode}
          onChange={(e) => {
            const next = e.target.value as Draft['offerKind'] | 'existing' | 'none';
            if (next === 'existing' || next === 'none') set('offerMode', next);
            else {
              set('offerMode', 'new');
              set('offerKind', next);
            }
          }}
        >
          <option value="percent">Percentage off</option>
          <option value="fixed_amount">Fixed amount off</option>
          <option value="free_shipping">Free delivery</option>
          {codes.length > 0 ? <option value="existing">Same discount as another promotion</option> : null}
          <option value="none">No discount</option>
        </SelectField>

        {d.offerMode === 'new' && d.offerKind === 'percent' ? (
          <AffixField
            label="Percentage off"
            suffix="%"
            inputMode="decimal"
            value={d.offerPercent}
            error={err('offerPercent')}
            onChange={(e) => set('offerPercent', e.target.value)}
          />
        ) : null}
        {d.offerMode === 'new' && d.offerKind === 'fixed_amount' ? (
          <div className="grid2">
            <MoneyField
              label="Amount off"
              currency={d.offerCurrency}
              placeholder="0.00"
              value={d.offerAmount}
              error={err('offerAmount')}
              onChange={(e) => set('offerAmount', e.target.value)}
            />
            <CurrencyField value={d.offerCurrency} onChange={(c) => set('offerCurrency', c)} />
          </div>
        ) : null}
        {d.offerMode === 'new' && d.offerKind === 'free_shipping' ? (
          <div className="grid2">
            <MoneyField
              label="Most you will cover (optional)"
              currency={d.offerCurrency}
              placeholder="0.00"
              value={d.shippingCap}
              error={err('shippingCap')}
              hint="Leave empty to cover all of the delivery."
              onChange={(e) => set('shippingCap', e.target.value)}
            />
            <CurrencyField value={d.offerCurrency} onChange={(c) => set('offerCurrency', c)} />
          </div>
        ) : null}
        {d.offerMode === 'existing' ? (
          <SelectField
            label="Which promotion?"
            value={d.discountCodeId}
            error={err('discountCodeId')}
            onChange={(e) => set('discountCodeId', e.target.value)}
          >
            <option value="">Choose one</option>
            {codes.map((c) => (
              <option key={c.id} value={c.id}>
                {c.via} ({c.code})
              </option>
            ))}
          </SelectField>
        ) : null}

        {d.offerMode === 'new' ? (
          <>
            <Checkbox
              label="Limit how many orders can use it"
              checked={d.capped}
              onChange={(next) => set('capped', next)}
            />
            {d.capped ? (
              <TextField
                label="Number of orders"
                type="number"
                min={1}
                step={1}
                value={d.maxRedemptions}
                error={err('maxRedemptions')}
                onChange={(e) => set('maxRedemptions', e.target.value)}
              />
            ) : null}
          </>
        ) : null}
      </Card>

      <Advanced id="adv-offer" title="More options" sub="Team note, type and ID" open={adv.open} onToggle={adv.onToggle}>
        <TextArea
          label="Team note"
          rows={2}
          value={d.note}
          error={err('note')}
          hint="Only your team sees this."
          onChange={(e) => set('note', (e.target as HTMLTextAreaElement).value)}
        />
        <SelectField
          label="Type"
          value={d.purpose}
          hint="Can’t be changed later. Members of an educator promotion are marked as educators."
          onChange={(e) => set('purpose', e.target.value as PromotionPurpose)}
        >
          <option value="campaign">Campaign</option>
          <option value="educator">Educator</option>
          <option value="affiliate">Affiliate</option>
        </SelectField>
        <TextField
          label="ID"
          value={d.key}
          className="input mono"
          autoCapitalize="none"
          spellCheck={false}
          placeholder={autoKey}
          error={err('key')}
          hint="Used in reports. Leave empty and we make one."
          onChange={(e) => set('key', e.target.value)}
        />
        {d.offerMode === 'new' ? (
          <TextField
            label="Name on receipts"
            value={d.offerCode}
            autoCapitalize="characters"
            spellCheck={false}
            className="input mono"
            error={err('offerCode')}
            hint="Leave empty and we make one."
            onChange={(e) => set('offerCode', e.target.value)}
          />
        ) : null}
      </Advanced>
    </>
  );
}

function StepMembers({
  d,
  set,
  err,
  adv,
  codes,
  audiences,
  audienceError,
}: StepProps & {
  codes: CodeOption[];
  audiences: Audience[];
  audienceError: string | null;
}) {
  const pays = d.rewardType !== 'none';
  const showReward = pays || d.purpose === 'affiliate';
  const reward = <RewardFields d={d} set={set} err={err} />;
  return (
    <>
      <Card title="Who gets it">
        <WhoFields
          value={{ ...d, cooldown: d.reapplyCooldownDays }}
          audiences={audiences}
          loadError={audienceError}
          paysReward={pays}
          errors={{ evidence: err('evidence'), cooldown: err('reapplyCooldownDays') }}
          onChange={({ cooldown, ...rest }) => {
            for (const [k, v] of Object.entries(rest)) set(k as keyof Draft, v as never);
            if (cooldown !== undefined) set('reapplyCooldownDays', cooldown);
          }}
        />
      </Card>

      {showReward ? <Card title="Member reward">{reward}</Card> : null}

      <Advanced
        id="adv-members"
        title="More options"
        sub={showReward ? 'Email and personal codes' : 'Email and member reward'}
        open={adv.open}
        onToggle={adv.onToggle}
      >
        <Checkbox
          label="Email people about this promotion"
          checked={d.notifyEmail}
          hint="Nothing goes out until you press Send on the promotion page."
          onChange={(notifyEmail) => set('notifyEmail', notifyEmail)}
        />
        {d.notifyEmail ? (
          <TextArea
            label="Your message (optional)"
            rows={2}
            value={d.letterNote}
            error={err('letterNote')}
            hint="We add the discount and end date for you."
            onChange={(e) => set('letterNote', e.target.value)}
          />
        ) : null}
        {showReward ? (
          <>
            <SelectField
              label="How do we know a member brought an order?"
              value={d.attributionMode}
              hint="Can’t be changed later."
              onChange={(e) => set('attributionMode', e.target.value as PromotionAttributionMode)}
            >
              <option value="code">Their discount was used</option>
              <option value="binding">The customer is linked to them</option>
              <option value="both">Either one</option>
            </SelectField>
            {codes.length > 0 ? (
              <SelectField
                label="Give each member their own code"
                value={d.memberCodeTemplateId}
                hint="Saved for later. Personal codes are not made yet."
                onChange={(e) => set('memberCodeTemplateId', e.target.value)}
              >
                <option value="">No</option>
                {codes.map((c) => (
                  <option key={c.id} value={c.id}>
                    Same as {c.via}
                  </option>
                ))}
              </SelectField>
            ) : null}
          </>
        ) : (
          reward
        )}
      </Advanced>
    </>
  );
}

function RewardFields({ d, set, err }: Omit<StepProps, 'adv'>) {
  return (
    <>
      <Segmented
        label="What members earn on each order"
        value={d.rewardType}
        onChange={(v) => set('rewardType', v)}
        options={[
          { value: 'none', label: 'Nothing' },
          { value: 'points', label: 'SpoolPoints' },
          { value: 'cash', label: 'Cash' },
        ]}
        hint={d.rewardType === 'cash' ? 'We keep count. You pay them yourself for now.' : undefined}
      />
      {d.rewardType !== 'none' ? (
        <>
          <SelectField
            label="How much"
            value={d.rewardMode}
            onChange={(e) => set('rewardMode', e.target.value as PromotionRewardMode)}
          >
            <option value="percent_of_base">A percentage of the order</option>
            <option value="fixed_per_order">The same amount every order</option>
          </SelectField>
          {d.rewardMode === 'percent_of_base' ? (
            <AffixField
              label="Percentage"
              suffix="%"
              inputMode="decimal"
              value={d.rewardPercent}
              error={err('rewardPercent')}
              hint="Counted after the discount, without delivery and tax."
              onChange={(e) => set('rewardPercent', e.target.value)}
            />
          ) : d.rewardType === 'points' ? (
            <AffixField
              label="Points per order"
              suffix="pts"
              inputMode="numeric"
              value={d.rewardPoints}
              error={err('rewardPoints')}
              onChange={(e) => set('rewardPoints', e.target.value)}
            />
          ) : (
            <div className="grid2">
              <MoneyField
                label="Cash per order"
                currency={d.rewardCurrency}
                placeholder="0.00"
                value={d.rewardAmount}
                error={err('rewardAmount')}
                onChange={(e) => set('rewardAmount', e.target.value)}
              />
              <CurrencyField value={d.rewardCurrency} onChange={(c) => set('rewardCurrency', c)} />
            </div>
          )}
          <SelectField
            label="When they earn it"
            value={d.rewardTrigger}
            onChange={(e) => set('rewardTrigger', e.target.value as PromotionRewardTrigger)}
          >
            <option value="at_capture">Once the order is paid</option>
            <option value="at_fulfillment">Once the order is delivered</option>
            <option value="at_fulfillment_plus_days">Some days after delivery</option>
          </SelectField>
          {d.rewardTrigger === 'at_fulfillment_plus_days' ? (
            <TextField
              label="Days after delivery"
              type="number"
              min={1}
              max={COOLDOWN_DAYS_MAX}
              step={1}
              value={d.rewardDelayDays}
              error={err('rewardDelayDays')}
              onChange={(e) => set('rewardDelayDays', e.target.value)}
            />
          ) : null}
        </>
      ) : null}
    </>
  );
}

function StepWhen({ d, set, err }: Omit<StepProps, 'adv'>) {
  return (
    <Card title="Dates">
      <div className="grid2">
        <TextField
          label="Starts"
          type="datetime-local"
          value={d.startsAt}
          error={err('startsAt')}
          hint="Empty means now."
          onChange={(e) => set('startsAt', e.target.value)}
        />
        <TextField
          label="Ends"
          type="datetime-local"
          value={d.endsAt}
          error={err('endsAt')}
          hint="Empty means no end."
          onChange={(e) => set('endsAt', e.target.value)}
        />
      </div>
      <Segmented
        label="When you create it"
        value={d.status}
        onChange={(v) => set('status', v)}
        options={[
          { value: 'draft', label: 'Save as draft' },
          { value: 'active', label: 'Turn it on' },
        ]}
        hint={d.status === 'draft' ? 'Customers don’t get it until you turn it on.' : 'You see everything that goes live and confirm first.'}
      />
    </Card>
  );
}

function StepReview({
  d,
  body,
  errors,
  audiences,
}: {
  d: Draft;
  body: PromotionCreateBody | null;
  errors: Record<string, string>;
  audiences: Audience[];
}) {
  if (!body) {
    return (
      <Banner tone="warn" title="Still to fix">
        <ul className="summary" style={{ margin: 0 }}>
          {Object.entries(errors).map(([field, message]) => (
            <li key={field}>
              <strong>{STEPS.find((s) => s.id === FIELD_STEP[field])?.label ?? 'Review'}:</strong> {message}
            </li>
          ))}
        </ul>
      </Banner>
    );
  }
  const off = body.offer;
  const discount =
    d.offerMode === 'none'
      ? 'None'
      : d.offerMode === 'existing' || !off
        ? 'Same as another promotion'
        : off.kind === 'percent'
          ? `${percentWords(off.percentBps)} off everything`
          : off.kind === 'fixed_amount'
            ? `${money(off.amountMinor, off.currency)} off everything`
            : off.shippingCapMinor
              ? `Up to ${money(off.shippingCapMinor, off.currency ?? 'NGN')} off delivery`
              : 'Free delivery';
  return (
    <Card title={body.name}>
      <Defs
        rows={[
          { label: 'Discount', value: discount },
          ...(off?.maxRedemptions ? [{ label: 'Limit', value: `${off.maxRedemptions} orders` }] : []),
          { label: 'Who gets it', value: audienceWords(body.audienceId ?? null, body.joinMode, audiences) },
          { label: 'Dates', value: dateWords(body.startsAt ?? null, body.endsAt ?? null) },
          ...(body.rewardType !== 'none'
            ? [{ label: 'Member reward', value: body.rewardType === 'points' ? 'SpoolPoints' : 'Cash' }]
            : []),
          { label: 'Email', value: body.notifyEmail ? 'On, you press Send later' : 'Off' },
          { label: 'After you create it', value: body.status === 'active' ? 'You confirm, then it is on' : 'Saved as a draft' },
        ]}
      />
    </Card>
  );
}

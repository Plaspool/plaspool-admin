import { useMemo, useState } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import {
  ArrowLeft,
  ArrowRight,
  GraduationCap,
  Megaphone,
  Sparkles,
  Sprout,
  Ticket,
  TicketPercent,
  Users,
} from 'lucide-react';
import { moneyRefusalMessage, parseMajor } from '../../data/api-shop';
import { marketingApi, type Audience } from '../../data/api-marketing';
import { ApiError, serverWords } from '../../data/errors';
import { KIND_COPY } from '../../routes/marketing/audience-kinds';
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
import { Banner, Button, ButtonLink } from '../ui/primitives';
import { AffixField, Checkbox, MoneyField, Segmented, SelectField, TextArea, TextField } from '../ui/Field';
import { Advanced, useAdvanced, WizardRail, type WizardStep } from '../ui/Wizard';
import { EvidenceBuilder, evidenceProblems } from './PromotionEvidence';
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
  { id: 'template', label: 'Start', hint: 'Pick a shape' },
  { id: 'identity', label: 'Name it', hint: 'Key and words' },
  { id: 'offer', label: 'Buyer offer', hint: 'What comes off' },
  { id: 'members', label: 'Members', hint: 'Who can join' },
  { id: 'reward', label: 'Member reward', hint: 'What they earn' },
  { id: 'when', label: 'Schedule', hint: 'When it runs' },
  { id: 'review', label: 'Review', hint: 'Check and create' },
];

/** The fields each step owns, so `Next` can refuse for the right reasons and the review
 *  step can send somebody back to the step that holds the blank box. */
const STEP_FIELDS: Record<string, string[]> = {
  identity: ['key', 'name', 'description'],
  offer: ['offerCode', 'offerPercent', 'offerAmount', 'shippingCap', 'discountCodeId', 'offerStarts', 'offerEnds', 'maxRedemptions'],
  members: ['reapplyCooldownDays', 'evidence'],
  reward: ['rewardPercent', 'rewardPoints', 'rewardAmount', 'rewardDelayDays'],
  when: ['startsAt', 'endsAt'],
};

const CURRENCIES = ['NGN', 'USD', 'GBP', 'EUR'];

/** 1,000.00 in minor units — a round basket to show the offer arithmetic against, so the
 *  example reads in whatever currency the programme pays in. */
const SAMPLE_MINOR = 100_000;

function draftFromTemplate(t: PromotionTemplate | null): Draft {
  const p = t?.prefill ?? blankDraft();
  return {
    template: t?.id ?? 'blank',
    key: p.key ?? '',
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

  const key = normaliseKey(d.key);
  if (!key) say('key', 'Give the programme a key — a short slug like `educator`.');
  else if (!KEY_PATTERN.test(key))
    say('key', 'Use 3–32 characters: a lowercase letter or number first, then letters, numbers, - or _.');
  else if (takenKeys.includes(key)) say('key', 'A programme with this key already exists. Keys are permanent.');

  const name = d.name.trim();
  if (!name) say('name', 'Name the programme — this is the name a member sees.');
  else if (name.length > 200) say('name', 'That name is over 200 characters.');

  if (d.description.trim().length > 2000) say('description', 'That description is over 2000 characters.');
  if (d.note.trim().length > 2000) say('note', 'That note is over 2000 characters.');

  // ── the offer ────────────────────────────────────────────────────────────────
  let offer: PromotionCreateBody['offer'] = undefined;
  let discountCodeId: string | null = null;
  if (d.offerMode === 'new') {
    const code = normaliseCode(d.offerCode);
    if (!code) say('offerCode', 'Give the automatic offer a name, like `EDUCATOR-15`.');
    else if (!CODE_PATTERN.test(code))
      say('offerCode', 'Use 3–32 characters: a letter or number first, then letters, numbers, - or _.');

    const startMs = parseWhen(d.offerStarts);
    const endMs = parseWhen(d.offerEnds);
    if (d.offerStarts && startMs === null) say('offerStarts', 'That start date is not readable.');
    if (d.offerEnds && endMs === null) say('offerEnds', 'That end date is not readable.');
    if (startMs !== null && endMs !== null && endMs <= startMs)
      say('offerEnds', 'The offer must stop after it starts.');

    let cap: number | null = null;
    if (d.capped) {
      const n = Number(d.maxRedemptions);
      if (!Number.isInteger(n) || n < 1) say('maxRedemptions', 'The limit must be a whole number, 1 or more.');
      else cap = n;
    }

    const window = { startsAt: startMs, endsAt: endMs, maxRedemptions: cap };
    if (d.offerKind === 'percent') {
      const bps = parsePercentToBps(d.offerPercent);
      if (bps === null) say('offerPercent', 'Enter a percentage between 0.01 and 100.');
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
        say('shippingCap', 'Enter an amount above zero, or leave the box empty to waive the whole delivery charge.');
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
    if (!d.discountCodeId) say('discountCodeId', 'Pick which automatic offer this programme hands out.');
    discountCodeId = d.discountCodeId || null;
  }

  // ── membership ───────────────────────────────────────────────────────────────
  const evidence = d.joinMode === 'apply' ? d.evidence : [];
  for (const problem of evidenceProblems(evidence)) say('evidence', problem);

  const audienceId = d.audienceId.trim() || null;

  const letterNote = d.letterNote.trim();
  if (letterNote.length > 500) say('letterNote', 'That line is over 500 characters.');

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
      if (bps === null) say('rewardPercent', 'Enter a percentage between 0.01 and 100.');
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
    say('endsAt', 'The programme must end after it starts.');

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
  key: 'identity',
  name: 'identity',
  description: 'identity',
  note: 'identity',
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
  rewardPercent: 'reward',
  rewardPoints: 'reward',
  rewardAmount: 'reward',
  rewardDelayDays: 'reward',
  startsAt: 'when',
  endsAt: 'when',
};

const ADVANCED_FIELDS = new Set([
  'offerCode',
  'offerStarts',
  'offerEnds',
  'maxRedemptions',
  'discountCodeId',
  'reapplyCooldownDays',
  'rewardDelayDays',
  'memberCodeTemplateId',
  'note',
]);

/** Which step's Advanced panel a field lives behind, so opening the box the server
 *  complained about is automatic rather than something the reader has to deduce. */
type Panel = 'identity' | 'offer' | 'members' | 'reward';

const SERVER_FIELD: Record<string, { step: string; panel?: Panel }> = {
  key: { step: 'identity' },
  name: { step: 'identity' },
  description: { step: 'identity' },
  note: { step: 'identity', panel: 'identity' },
  code: { step: 'offer', panel: 'offer' },
  percentBps: { step: 'offer' },
  amountMinor: { step: 'offer' },
  currency: { step: 'offer', panel: 'offer' },
  startsAt: { step: 'when' },
  endsAt: { step: 'when' },
  status: { step: 'when' },
  evidenceFields: { step: 'members' },
  reapplyCooldownDays: { step: 'members', panel: 'members' },
  joinMode: { step: 'members' },
  audienceId: { step: 'members' },
  notifyEmail: { step: 'members' },
  letterNote: { step: 'members' },
  rewardMode: { step: 'reward' },
  rewardBps: { step: 'reward' },
  rewardPoints: { step: 'reward' },
  rewardMinor: { step: 'reward' },
  rewardTrigger: { step: 'reward', panel: 'reward' },
  rewardDelayDays: { step: 'reward', panel: 'reward' },
};

/** The wire's own codes, for the refusals that arrive as a 409 with no field path. */
const SERVER_CODE: Record<string, { field: string; words: string }> = {
  duplicate_promotion_key: {
    field: 'key',
    words: 'That key already belongs to another programme. Keys are permanent, so use a different one.',
  },
  duplicate_code: {
    field: 'code',
    words: 'That offer name is already taken. Every code in the shop is unique, whether anybody can type it or not.',
  },
  invalid_promotion_status: {
    field: 'status',
    words: 'That status cannot be reached from where the programme stands now.',
  },
};

/** Where the server's refusal on the current step might be hiding, so a local refusal
 *  inside a closed panel opens it rather than reporting an invisible field. */
const STEP_PANEL: Record<string, Panel> = {
  identity: 'identity',
  offer: 'offer',
  members: 'members',
  reward: 'reward',
};

/* ═════════════════════════════════════════════════════════════════════ PAGE ══ */

export default function PromotionNew() {
  const [params] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();

  const seeded = params.get('template');
  const template = PROMOTION_TEMPLATES.find((t) => t.id === seeded) ?? null;

  const [d, setDraft] = useState<Draft>(() => draftFromTemplate(template));
  const [step, setStep] = useState(template ? 'identity' : 'template');
  const [tried, setTried] = useState<Record<string, boolean>>({});
  const [saving, setSaving] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  /* Every panel starts open if it is already holding an answer the template put there.
     A disclosure that hides a value the owner can see was set is a disclosure that
     appears to have lost it. */
  const adv = {
    identity: useAdvanced(false),
    offer: useAdvanced(
      Boolean(template && (template.prefill.offerKind ?? 'none') !== 'none') &&
        d.offerMode === 'new' &&
        (d.offerCode !== '' || d.offerStarts !== '' || d.offerEnds !== '' || d.capped),
    ),
    members: useAdvanced(Boolean(template && template.prefill.reapplyCooldownDays)),
    reward: useAdvanced(Boolean(template && template.prefill.rewardTrigger === 'at_fulfillment_plus_days')),
    when: useAdvanced(false),
  };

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

  /* The saved audience buckets, read once. A programme may aim at one of these in
     addition to its own member list (migration 1500) — the checkout resolver offers the
     discount to `EXISTS(grant) OR audienceMatch(audience_id, viewer)`, so the picker here
     widens who benefits without granting anyone anything. Same loading rules as
     `Banners.tsx`: a 403 means the operator can manage promotions but not read the
     buckets, and only the “member list only” answer is selectable. */
  const { data: buckets, error: bucketError } = useAsync(
    (signal) => marketingApi.listAudiences(signal),
    [],
  );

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
    return coded ? coded.words : `${message} — the answer above is the one to change.`;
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
        toast.show('One step still needs an answer.', 'critical');
      }
      return;
    }
    setSaving(true);
    try {
      const created = await promotionsApi.create(body);
      toast.show(`${created.name} created`);
      navigate(`/promotions/${created.id}`);
    } catch (cause) {
      setSaving(false);
      const message = serverWords(cause, 'Couldn’t create that programme');
      setFailure(routeRefusal(cause, message));
    }
  }

  const pick = (t: PromotionTemplate | null) => {
    setDraft(draftFromTemplate(t));
    setStep('identity');
  };

  return (
    <div className="page">
      <PageHeader
        icon={<Sprout />}
        title="New promotion"
        backTo="/promotions"
        backLabel="Promotions"
        subtitle={`${STEPS.findIndex((s) => s.id === step) + 1} of ${STEPS.length} · ${STEPS.find((s) => s.id === step)?.label}`}
        actions={
          <>
            <Button size="lg" onClick={() => navigate('/promotions')}>
              Discard
            </Button>
            <Button
              tone="primary"
              size="lg"
              busy={saving}
              onClick={() => void create()}
            >
              Create promotion
            </Button>
          </>
        }
      />

      <WizardRail steps={STEPS} current={step} done={done} onJump={goTo} />

      {failure ? (
        <Banner tone="critical" title="The server refused that">
          {failure}
        </Banner>
      ) : null}

      {step === 'template' ? <StepTemplate onPick={pick} /> : null}
      {step === 'identity' ? <StepIdentity d={d} set={set} err={err} adv={adv.identity} /> : null}
      {step === 'offer' ? (
        <StepOffer d={d} set={set} err={err} adv={adv.offer} codes={codeOptions} />
      ) : null}
      {step === 'members' ? (
        <StepMembers
          d={d}
          set={set}
          err={err}
          adv={adv.members}
          codes={codeOptions}
          buckets={buckets ?? []}
          bucketError={bucketError}
        />
      ) : null}
      {step === 'reward' ? <StepReward d={d} set={set} err={err} adv={adv.reward} /> : null}
      {step === 'when' ? <StepWhen d={d} set={set} err={err} /> : null}
      {step === 'review' ? <StepReview d={d} errors={errors} buckets={buckets ?? []} /> : null}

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

/* ══════════════════════════════════════════════════════════════════ THE STEPS ══ */

interface StepProps {
  d: Draft;
  set: <K extends keyof Draft>(field: K, value: Draft[K]) => void;
  err: (field: string) => string | null;
  adv: { open: boolean; onToggle: () => void; reveal: () => void };
}

function StepHead({ title, sub }: { title: string; sub: string }) {
  return (
    <section className="card">
      <div className="card__head">
        <h2 className="card__title">{title}</h2>
      </div>
      <div className="card__body">
        <p className="muted" style={{ margin: 0, fontSize: 'var(--t-md)' }}>
          {sub}
        </p>
      </div>
    </section>
  );
}

/** Step 1. A template is a prefill: whichever card is pressed, every field on every
 *  later step is still adjustable, including the ones the template left at default. */
function StepTemplate({ onPick }: { onPick: (t: PromotionTemplate | null) => void }) {
  const ICONS = {
    graduation: <GraduationCap />,
    megaphone: <Megaphone />,
    ticket: <Ticket />,
    sparkles: <Sparkles />,
  } as const;

  return (
    <>
      <StepHead
        title="Start from a shape, or from nothing"
        sub="These are prefilled answers, not programme types — the rate, the joining rule and the reward can all be changed on the steps that follow, and a blank start can be made to match any of them."
      />
      <div className="card">
        <div className="card__body stack stack--tight">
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
              <span className="pick__title">Blank programme</span>
              <span className="pick__body">
                Nothing prefilled except a safe default: apply-to-join, 10% off, no reward, saved as a draft.
              </span>
            </span>
            <span className="pick__chev">
              <ArrowRight />
            </span>
          </button>
        </div>
      </div>
    </>
  );
}

function StepIdentity({ d, set, err, adv }: StepProps) {
  return (
    <>
      <StepHead
        title="What is it called?"
        sub="The name is what a member and an invoice both see. The key is what a report and an application's audit trail use, and it never changes again."
      />
      <section className="card">
        <div className="card__body stack">
          <TextField
            label="Name"
            value={d.name}
            placeholder="Educator discount"
            error={err('name')}
            hint="Shown on the storefront's programme card."
            onChange={(e) => set('name', e.target.value)}
          />
          <TextField
            label="Key"
            value={d.key}
            className="input mono"
            autoCapitalize="none"
            spellCheck={false}
            placeholder="educator"
            error={err('key')}
            hint={`Lowercase, 3–32 characters, permanent. Saved as “${normaliseKey(d.key) || '—'}”.`}
            onChange={(e) => set('key', e.target.value)}
          />
          <TextArea
            label="What the member is being offered, in one or two sentences"
            rows={3}
            value={d.description}
            error={err('description')}
            placeholder="15% off every order for someone who teaches."
            hint="This is the promise shown at join, so write it as the customer reads it."
            onChange={(e) => set('description', (e.target as HTMLTextAreaElement).value)}
          />
          <Segmented
            label="Analytics purpose"
            value={d.purpose}
            onChange={(v) => set('purpose', v)}
            options={[
              { value: 'educator', label: 'Educator' },
              { value: 'affiliate', label: 'Affiliate' },
              { value: 'campaign', label: 'Campaign' },
            ]}
            hint="Groups this programme in analytics, and decides the storefront's wording. It cannot be changed after creation — a report that re-labelled history is not a report."
          />
        </div>
      </section>
      <Advanced
        id="adv-identity"
        sub="An internal note: who agreed to this, what it replaces, anything a colleague needs in a year."
        open={adv.open}
        onToggle={adv.onToggle}
      >
        <TextArea
          label="Internal note"
          rows={3}
          value={d.note}
          error={err('note')}
          hint="Never shown to a customer."
          onChange={(e) => set('note', (e.target as HTMLTextAreaElement).value)}
        />
      </Advanced>
    </>
  );
}

function StepOffer({ d, set, err, adv, codes }: StepProps & { codes: CodeOption[] }) {
  const bps = parsePercentToBps(d.offerPercent);
  return (
    <>
      <StepHead
        title="What comes off a member's order?"
        sub="Nothing is typed. When an approved member checks out, the server applies this offer on its own and the basket shows the lower total — so the offer needs a name more than it needs a code."
      />
      <section className="card">
        <div className="card__body stack">
          <Segmented
            label="The offer"
            value={d.offerMode}
            onChange={(v) => set('offerMode', v)}
            options={[
              { value: 'new', label: 'Create one' },
              { value: 'existing', label: 'Reuse an automatic offer' },
              { value: 'none', label: 'No discount' },
            ]}
            hint="A programme can also credit without discounting — a cash-back partner pays the referrer and charges the shopper nothing."
          />

          {d.offerMode === 'new' ? (
            <>
              <SelectField
                label="Kind of offer"
                value={d.offerKind}
                onChange={(e) => set('offerKind', e.target.value as Draft['offerKind'])}
              >
                <option value="percent">Percentage off the order</option>
                <option value="fixed_amount">Fixed amount off the order</option>
                <option value="free_shipping">Delivery waived</option>
              </SelectField>

              {d.offerKind === 'percent' ? (
                <AffixField
                  label="Percentage off"
                  suffix="%"
                  inputMode="decimal"
                  value={d.offerPercent}
                  error={err('offerPercent')}
                  hint={
                    bps !== null
                      // Worked in minor units and printed through the app's own money
                      // formatter, so the example is in the shop's currency rather than a
                      // hardcoded naira sign that would be a lie for a USD programme.
                      ? `On ${money(SAMPLE_MINOR, d.offerCurrency)} of goods, ${money(Math.round((SAMPLE_MINOR * bps) / 10_000), d.offerCurrency)} comes off, before delivery.`
                      : undefined
                  }
                  onChange={(e) => set('offerPercent', e.target.value)}
                />
              ) : d.offerKind === 'fixed_amount' ? (
                <div className="row" style={{ alignItems: 'flex-start', gap: 'var(--s3)' }}>
                  <div style={{ flex: 1 }}>
                    <MoneyField
                      label="Amount off"
                      currency={d.offerCurrency}
                      placeholder="0.00"
                      value={d.offerAmount}
                      error={err('offerAmount')}
                      onChange={(e) => set('offerAmount', e.target.value)}
                    />
                  </div>
                  <div style={{ width: '7.5rem' }}>
                    <SelectField
                      label="Currency"
                      value={d.offerCurrency}
                      onChange={(e) => set('offerCurrency', e.target.value)}
                    >
                      {CURRENCIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </SelectField>
                  </div>
                </div>
              ) : (
                <div className="row" style={{ alignItems: 'flex-start', gap: 'var(--s3)' }}>
                  <div style={{ flex: 1 }}>
                    <MoneyField
                      label="Only waive up to (optional)"
                      currency={d.offerCurrency}
                      placeholder="0.00"
                      value={d.shippingCap}
                      error={err('shippingCap')}
                      hint="Leave empty to waive the whole delivery charge."
                      onChange={(e) => set('shippingCap', e.target.value)}
                    />
                  </div>
                  <div style={{ width: '7.5rem' }}>
                    <SelectField
                      label="Currency"
                      value={d.offerCurrency}
                      onChange={(e) => set('offerCurrency', e.target.value)}
                    >
                      {CURRENCIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </SelectField>
                  </div>
                </div>
              )}
            </>
          ) : null}

          {d.offerMode === 'existing' ? (
            <SelectField
              label="Automatic offer to hand out"
              value={d.discountCodeId}
              error={err('discountCodeId')}
              hint={
                codes.length === 0
                  ? 'No automatic offers exist yet — create one here instead.'
                  : 'Only offers created by a programme can be reused: a code from the Discounts screen is typable, and a typable code can never be resolved automatically at checkout.'
              }
              onChange={(e) => set('discountCodeId', e.target.value)}
            >
              <option value="">Choose an offer…</option>
              {codes.map((c) => (
                <option key={c.id} value={c.id}>
                  {c.code} — from {c.via}
                </option>
              ))}
            </SelectField>
          ) : null}

          {d.offerMode === 'none' ? (
            <Banner tone="info" title="No discount">
              Members still earn a reward and still appear in the programme, but nothing comes off
              the order. Use this for a cash-back or referral arrangement.
            </Banner>
          ) : null}
        </div>
      </section>

      {d.offerMode === 'new' ? (
        <Advanced
          id="adv-offer"
          sub="The literal itself, how long the money is on the table for, and how many times it may be spent."
          open={adv.open}
          onToggle={adv.onToggle}
        >
          <div className="stack stack--tight">
            <div className="row" style={{ justifyContent: 'space-between' }}>
              <span className="field__label">Automatic offer name</span>
              <button
                type="button"
                className="btn btn--plain"
                style={{ height: '1.5rem', padding: '0 var(--s2)', color: 'var(--accent)' }}
                onClick={() =>
                  set('offerCode', suggestOfferCode(d.key || 'promo', d.offerKind === 'percent' ? bps : null))
                }
              >
                Suggest a name
              </button>
            </div>
            <TextField
              label="Automatic offer name"
              hiddenLabel
              value={d.offerCode}
              autoCapitalize="characters"
              spellCheck={false}
              placeholder="EDUCATOR-15"
              className="input mono"
              error={err('offerCode')}
              hint="Nobody can type this — it is what a member's order is discounted under, and what support reads back."
              onChange={(e) => set('offerCode', e.target.value)}
            />
          </div>
          <div className="row" style={{ alignItems: 'flex-start', gap: 'var(--s3)' }}>
            <div style={{ flex: 1 }}>
              <TextField
                label="Offer starts"
                type="datetime-local"
                value={d.offerStarts}
                error={err('offerStarts')}
                hint="Usually left empty: the programme's own schedule below is what an operator reads."
                onChange={(e) => set('offerStarts', e.target.value)}
              />
            </div>
            <div style={{ flex: 1 }}>
              <TextField
                label="Offer ends"
                type="datetime-local"
                value={d.offerEnds}
                error={err('offerEnds')}
                hint="A date here stops the money even while the programme stays open."
                onChange={(e) => set('offerEnds', e.target.value)}
              />
            </div>
          </div>
          <Checkbox
            label="Cap how many orders may use this offer"
            checked={d.capped}
            hint="Counted on the code, so a reused offer shares its count with the programme it came from."
            onChange={(next) => set('capped', next)}
          />
          {d.capped ? (
            <TextField
              label="Orders"
              type="number"
              min={1}
              step={1}
              value={d.maxRedemptions}
              error={err('maxRedemptions')}
              onChange={(e) => set('maxRedemptions', e.target.value)}
            />
          ) : null}
        </Advanced>
      ) : null}
    </>
  );
}

function StepMembers({
  d,
  set,
  err,
  adv,
  codes,
  buckets,
  bucketError,
}: StepProps & {
  codes: CodeOption[];
  buckets: Audience[];
  bucketError: string | null;
}) {
  const setEvidence = (next: EvidenceField[]) => set('evidence', next);
  const aimed = d.audienceId === '' ? null : buckets.find((b) => b.id === d.audienceId) ?? null;

  return (
    <>
      <StepHead
        title="Who can join, and how?"
        sub="This is the setting that decides what the storefront does with the programme: instant join, an application you review, or staff-added only."
      />
      <section className="card">
        <div className="card__body stack">
          <Segmented
            label="Joining"
            value={d.joinMode}
            onChange={(v) => set('joinMode', v)}
            options={[
              { value: 'apply', label: 'They apply' },
              { value: 'auto', label: 'Instant' },
              { value: 'staff', label: 'Staff add them' },
            ]}
            hint="An application lands in this programme's queue and nothing is granted until you approve it. Instant join grants on the spot — use it where the badge is marketing rather than a verification."
          />

          {d.joinMode === 'apply' ? (
            <EvidenceBuilder fields={d.evidence} onChange={setEvidence} error={err('evidence')} />
          ) : null}

          {/* Aim vs. permission: the member list answers "did we promise this person",
              the bucket answers "who is this campaign for". Both are consulted at
              checkout (`promotions/port.ts`), and neither overrides the other, so this
              picker can widen a programme beyond its queue without approving anybody. */}
          <SelectField
            label="Who else gets it, without applying?"
            value={d.audienceId}
            error={err('audienceId')}
            onChange={(e) => set('audienceId', e.target.value)}
          >
            <option value="">Only the members — everyone must join first</option>
            {buckets.map((b) => (
              <option key={b.id} value={b.id}>
                {b.name} · {KIND_COPY[b.kind].label} · {b.memberCount.toLocaleString()}{b.promotionCount > 0 ? ` · aimed by ${b.promotionCount} programme${b.promotionCount === 1 ? '' : 's'}` : ''}
              </option>
            ))}
            {d.audienceId !== '' && aimed === null ? (
              <option value={d.audienceId}>A bucket this page can’t name</option>
            ) : null}
          </SelectField>
          <span className="field__hint">
            {bucketError
              ? 'The audience buckets didn’t load, so only “Only the members” can be picked.'
              : aimed === null
                ? d.audienceId === ''
                  ? 'Nobody outside the member list gets the offer automatically.'
                  : 'Check the bucket still exists before you switch this on.'
                : KIND_COPY[aimed.kind].help}
          </span>
          <div>
            <ButtonLink to="/content/audiences">
              <Users aria-hidden="true" />
              Name specific people instead
            </ButtonLink>
            <span className="field__hint">
              A bucket can also be a list you typed by hand — add the addresses there, then pick it above.
            </span>
          </div>

          <Checkbox
            label="Email these people when it goes out"
            checked={d.notifyEmail}
            onChange={(notifyEmail) => set('notifyEmail', notifyEmail)}
            hint="The letter carries the code, what it takes off and the day it stops working. Nothing is mailed from this wizard — you press send on the programme page once it exists, and pressing it twice doesn't write to anybody twice."
          />
          {d.notifyEmail ? (
            <TextArea
              label="A line for the letter"
              rows={2}
              value={d.letterNote}
              error={err('letterNote')}
              onChange={(e) => set('letterNote', e.target.value)}
              hint="Optional, 500 characters. Leave it blank and the letter uses a plain standing sentence instead."
            />
          ) : null}
        </div>
      </section>

      <Advanced
        id="adv-members"
        sub="What happens after a rejection or a revocation, how an order is credited, and which existing automatic offer a member's own code should copy."
        open={adv.open}
        onToggle={adv.onToggle}
      >
        <SelectField
          label="May somebody who was refused apply again?"
          value={d.reapplyPolicy}
          onChange={(e) => set('reapplyPolicy', e.target.value as PromotionReapplyPolicy)}
          hint="A cooldown keeps the door open but not on the same afternoon. “Locked until reopened” is the strict one: nothing re-applies until you change this back."
        >
          <option value="free">Always — apply as often as they like</option>
          <option value="cooldown_days">Only after a cooldown</option>
          <option value="final_until_reopened">No — until I reopen it</option>
        </SelectField>
        {d.reapplyPolicy === 'cooldown_days' ? (
          <TextField
            label="Days before they may apply again"
            type="number"
            min={1}
            max={COOLDOWN_DAYS_MAX}
            step={1}
            value={d.reapplyCooldownDays}
            error={err('reapplyCooldownDays')}
            onChange={(e) => set('reapplyCooldownDays', e.target.value)}
          />
        ) : null}
        <SelectField
          label="How does an order get credited to a member?"
          value={d.attributionMode}
          onChange={(e) => set('attributionMode', e.target.value as PromotionAttributionMode)}
          hint="Set at creation and never afterwards: it is part of the promise made to the people who already joined. A code is what the member shares; a binding is a link tied to their account."
        >
          <option value="code">By the offer code</option>
          <option value="binding">By a link tied to their account</option>
          <option value="both">Either</option>
        </SelectField>
        <SelectField
          label="Template for each member's own code"
          value={d.memberCodeTemplateId}
          hint="For affiliate programmes where every member gets a personal code: new codes copy their rate from the automatic offer you pick here. Leave empty to hand out the programme's own offer instead."
          onChange={(e) => set('memberCodeTemplateId', e.target.value)}
        >
          <option value="">No personal codes</option>
          {codes.map((c) => (
            <option key={c.id} value={c.id}>
              {c.code} — {c.via}
            </option>
          ))}
        </SelectField>
      </Advanced>
    </>
  );
}

function StepReward({ d, set, err, adv }: StepProps) {
  return (
    <>
      <StepHead
        title="What does the member earn?"
        sub="A discount is a cost; a reward is a debt the business owes. Nothing is paid out here — the reward is written when the order lands and released on the schedule below."
      />
      <section className="card">
        <div className="card__body stack">
          <Segmented
            label="Reward"
            value={d.rewardType}
            onChange={(v) => set('rewardType', v)}
            options={[
              { value: 'none', label: 'Nothing' },
              { value: 'points', label: 'SpoolPoints' },
              { value: 'cash', label: 'Money' },
            ]}
            hint="An educator discount earns its holder nothing — that is the whole point of it. Points is the wallet that already exists; money accrues into a balance you settle by hand for now."
          />

          {d.rewardType !== 'none' ? (
            <>
              <Segmented
                label="How much"
                value={d.rewardMode}
                onChange={(v) => set('rewardMode', v)}
                options={[
                  { value: 'percent_of_base', label: 'A share of the order' },
                  { value: 'fixed_per_order', label: 'A flat amount per order' },
                ]}
                hint="The share is measured on the goods total — after this programme's own discount, and before delivery and VAT."
              />
              {d.rewardMode === 'percent_of_base' ? (
                <AffixField
                  label="Share of the goods total"
                  suffix="%"
                  inputMode="decimal"
                  value={d.rewardPercent}
                  error={err('rewardPercent')}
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
                <div className="row" style={{ alignItems: 'flex-start', gap: 'var(--s3)' }}>
                  <div style={{ flex: 1 }}>
                    <MoneyField
                      label="Per order"
                      currency={d.rewardCurrency}
                      placeholder="0.00"
                      value={d.rewardAmount}
                      error={err('rewardAmount')}
                      onChange={(e) => set('rewardAmount', e.target.value)}
                    />
                  </div>
                  <div style={{ width: '7.5rem' }}>
                    <SelectField
                      label="Currency"
                      value={d.rewardCurrency}
                      onChange={(e) => set('rewardCurrency', e.target.value)}
                    >
                      {CURRENCIES.map((c) => (
                        <option key={c} value={c}>
                          {c}
                        </option>
                      ))}
                    </SelectField>
                  </div>
                </div>
              )}
            </>
          ) : null}
        </div>
      </section>

      {d.rewardType !== 'none' ? (
        <Advanced
          id="adv-reward"
          sub="Exactly when the reward becomes payable — paid for, delivered, or delivered and then some days."
          open={adv.open}
          onToggle={adv.onToggle}
        >
          <SelectField
            label="Earned when"
            value={d.rewardTrigger}
            onChange={(e) => set('rewardTrigger', e.target.value as PromotionRewardTrigger)}
            hint="Holding until delivery is the safe default: a refund of an order that already paid a commission is money that has to be chased."
          >
            <option value="at_capture">As soon as the order is paid</option>
            <option value="at_fulfillment">When the order is delivered</option>
            <option value="at_fulfillment_plus_days">A few days after delivery</option>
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
              hint="Use it to outlast the returns window."
              onChange={(e) => set('rewardDelayDays', e.target.value)}
            />
          ) : null}
        </Advanced>
      ) : null}
    </>
  );
}

function StepWhen({ d, set, err }: Omit<StepProps, 'adv'>) {
  return (
    <>
      <StepHead
        title="When does it run?"
        sub="Draft keeps everything hidden from the storefront while you fill it in. Active opens it: instant programmes take joins, apply programmes start taking applications."
      />
      <section className="card">
        <div className="card__body stack">
          <Segmented
            label="Status"
            value={d.status}
            onChange={(v) => set('status', v)}
            options={[
              { value: 'draft', label: 'Draft' },
              { value: 'active', label: 'Active' },
              { value: 'paused', label: 'Paused' },
            ]}
            hint="Archiving is not offered here — a programme that has never run has nothing to archive. Pausing an active one is available on the programme page at any time."
          />
          <div className="row" style={{ alignItems: 'flex-start', gap: 'var(--s3)' }}>
            <div style={{ flex: 1 }}>
              <TextField
                label="Opens"
                type="datetime-local"
                value={d.startsAt}
                error={err('startsAt')}
                hint="Empty means as soon as it is active."
                onChange={(e) => set('startsAt', e.target.value)}
              />
            </div>
            <div style={{ flex: 1 }}>
              <TextField
                label="Closes"
                type="datetime-local"
                value={d.endsAt}
                error={err('endsAt')}
                hint="Empty means indefinite — which is right for an educator or affiliate programme and wrong for a sale."
                onChange={(e) => set('endsAt', e.target.value)}
              />
            </div>
          </div>
        </div>
      </section>
    </>
  );
}

function StepReview({
  d,
  errors,
  buckets,
}: {
  d: Draft;
  errors: Record<string, string>;
  buckets: Audience[];
}) {
  const bps = d.offerKind === 'percent' ? parsePercentToBps(d.offerPercent) : null;
  const aimed = d.audienceId === '' ? null : buckets.find((b) => b.id === d.audienceId) ?? null;

  /* One parse per money field, narrowed once. A half-typed amount renders as "still
     needed" rather than as a confident 0, because the summary has to be the same truth
     the request body is — and the body is null until it parses. */
  const minorOf = (text: string): number | null => {
    const parsed = parseMajor(text, d.offerCurrency);
    return parsed.ok && parsed.minor > 0 ? parsed.minor : null;
  };
  const offerMinor = d.offerMode === 'new' && d.offerKind === 'fixed_amount' ? minorOf(d.offerAmount) : null;
  const capMinor = d.offerMode === 'new' && d.offerKind === 'free_shipping' ? minorOf(d.shippingCap) : null;
  const offerName = d.offerMode === 'new' && d.offerCode ? normaliseCode(d.offerCode) : null;

  const offer =
    d.offerMode === 'none'
      ? 'No discount on the order'
      : d.offerMode === 'existing'
        ? 'Reuses an existing automatic offer'
        : d.offerKind === 'percent'
          ? bps !== null
            ? `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}% off the order`
            : 'Percentage still needed'
          : d.offerKind === 'fixed_amount'
            ? offerMinor !== null
              ? `${money(offerMinor, d.offerCurrency)} off the order`
              : 'Amount still needed'
            : d.shippingCap.trim() === ''
              ? 'Delivery waived in full'
              : capMinor !== null
                ? `Delivery waived up to ${money(capMinor, d.offerCurrency)}`
                : 'Delivery cap still needed';

  const reward =
    d.rewardType === 'none'
      ? 'Nothing earned'
      : `${d.rewardMode === 'percent_of_base'
          ? `${d.rewardPercent || '—'}% of the goods total`
          : d.rewardType === 'points'
            ? `${d.rewardPoints || '—'} points`
            : `${d.rewardAmount || '—'} ${d.rewardCurrency}`} ${d.rewardType === 'cash' ? 'cash' : 'in points'}, ${
          d.rewardTrigger === 'at_capture'
            ? 'when paid'
            : d.rewardTrigger === 'at_fulfillment_plus_days'
              ? `${d.rewardDelayDays || '—'} days after delivery`
              : 'when delivered'
        }`;

  const openFields = Object.entries(errors);

  return (
    <>
      {openFields.length > 0 ? (
        <Banner tone="warn" title="Still to fix">
          <ul className="summary" style={{ margin: 0 }}>
            {openFields.map(([field, message]) => (
              <li key={field}>
                <strong>{STEPS.find((s) => s.id === FIELD_STEP[field])?.label ?? 'Review'}</strong> — {message}
              </li>
            ))}
          </ul>
        </Banner>
      ) : null}

      <div className="form2">
        <div className="form2__main">
          <section className="card">
            <div className="card__head">
              <h2 className="card__title">What is about to be created</h2>
            </div>
            <div className="card__body stack stack--tight">
              <h3 style={{ fontSize: 'var(--t-md)' }}>{d.name.trim() || 'Unnamed programme'}</h3>
              <p className="muted" style={{ margin: 0, fontSize: 'var(--t-md)' }}>
                {d.description.trim() || 'No description yet.'}
              </p>
              <ul className="summary">
                <li>
                  Key <span className="mono">{normaliseKey(d.key) || '—'}</span>, filed under{' '}
                  {d.purpose}
                </li>
                <li>{offer}</li>
                {offerName ? (
                  <li>
                    Under the automatic name <span className="mono">{offerName}</span> — nobody can
                    type it
                  </li>
                ) : null}
                <li>
                  {d.joinMode === 'auto'
                    ? 'Anyone can join instantly'
                    : d.joinMode === 'staff'
                      ? 'Only staff can add members'
                      : `Members apply${d.evidence.length ? `, answering ${d.evidence.length} question${d.evidence.length === 1 ? '' : 's'}` : ' with no questions'}`}
                </li>
                <li>
                  {aimed
                    ? `Also aimed at “${aimed.name}” (${KIND_COPY[aimed.kind].label}) — its ${aimed.memberCount.toLocaleString()} matching people get the offer without joining`
                    : d.audienceId === ''
                      ? 'Only the members get the offer; nobody else is aimed at'
                      : 'Aimed at a bucket this page can’t name — check it still exists'}
                </li>
                <li>
                  {d.notifyEmail
                    ? `A letter is queued for the members and the aimed people when you press send${d.letterNote.trim() ? ', with your line in it' : ', on the standing wording'}`
                    : 'No letters — nobody is emailed about this programme'}
                </li>
                <li>
                  {d.reapplyPolicy === 'free'
                    ? 'A refused member may apply again straight away'
                    : d.reapplyPolicy === 'cooldown_days'
                      ? `A refused member may apply again after ${d.reapplyCooldownDays || '—'} days`
                      : 'A refused member may not apply again until you reopen it'}
                </li>
                <li>{reward}</li>
                <li>
                  {d.status === 'draft'
                    ? 'Saved as a draft — invisible to the storefront'
                    : d.status === 'paused'
                      ? 'Created paused; nothing takes joins until it is resumed'
                      : 'Live as soon as it is created'}
                </li>
                <li>
                  {d.startsAt ? `Opens ${new Date(d.startsAt).toLocaleString()}` : 'Opens immediately'}
                  {' · '}
                  {d.endsAt ? `closes ${new Date(d.endsAt).toLocaleString()}` : 'no end date'}
                </li>
                <li>One promotion per order; a code the shopper types always wins.</li>
                <li>Credited by <span className="mono">{d.attributionMode === 'binding' ? 'a link tied to the account' : d.attributionMode === 'both' ? 'a code or a link' : 'the offer code'}</span></li>
              </ul>
            </div>
          </section>
        </div>

        <aside className="form2__side">
          <section className="card">
            <div className="card__body stack stack--tight">
              <h3 style={{ fontSize: 'var(--t-md)' }}>After you create it</h3>
              <p className="muted" style={{ margin: 0, fontSize: 'var(--t-md)', lineHeight: 1.5 }}>
                The programme page is where members are added and applications are decided. An
                automatic offer never appears on the Discounts screen as something to type, but it
                does appear there, marked as belonging to this programme.
              </p>
              <p className="muted" style={{ margin: 0, fontSize: 'var(--t-md)', lineHeight: 1.5 }}>
                What a member is owed cannot be edited later — to change the rate, archive this and
                start the next from the same template.
              </p>
            </div>
          </section>
          <section className="card">
            <div className="card__body stack stack--tight">
              <h3 style={{ fontSize: 'var(--t-md)' }}>Not yet built</h3>
              <p className="muted" style={{ margin: 0, fontSize: 'var(--t-md)', lineHeight: 1.5 }}>
                Educator discounting runs end to end today. Affiliate members' personal codes, the
                storefront join buttons and the cash settlement screen are the next two phases, so a
                reward created now accrues without a payout button behind it.
              </p>
            </div>
          </section>
        </aside>
      </div>
    </>
  );
}

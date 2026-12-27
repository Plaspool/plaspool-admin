import { useEffect, useMemo, useState } from 'react';
import { useParams, useSearchParams } from 'react-router-dom';
import {
  Archive,
  GraduationCap,
  Megaphone,
  Pause,
  Play,
  Power,
  Send,
  TicketPercent,
  Unlink,
  Users,
} from 'lucide-react';
import { moneyRefusalMessage, parseMajor, plainMajor } from '../../data/api-shop';
import { ApiError, serverWords } from '../../data/errors';
import type { Discount } from '../../data/api-marketing';
import { marketingApi } from '../../data/api-marketing';
import { discountsApi } from '../data/discounts';
import {
  audienceWords,
  dateWords,
  discountWords,
  promotionState,
  rewardWords,
  scopeOf,
} from '../data/promotion-words';
import {
  COOLDOWN_DAYS_MAX,
  LETTER_CAP,
  parsePercentToBps,
  parseWhen,
  promotionsApi,
  type EvidenceField,
  type LetterReport,
  type LetterRefusal,
  type OfferPatch,
  type Promotion,
  type PromotionAttributionMode,
  type PromotionJoinMode,
  type PromotionPatchBody,
  type PromotionReapplyPolicy,
  type PromotionStatus,
} from '../data/promotions';
import { dateTime, humanise, localInput } from '../lib/format';
import { useAsync } from '../lib/useAsync';
import { PageHeader } from '../ui/Page';
import { Badge, Banner, Button, ButtonLink } from '../ui/primitives';
import { Disclosure } from '../ui/Card';
import { Defs } from '../ui/Defs';
import { Modal } from '../ui/Modal';
import { MenuItem } from '../ui/Menu';
import { AffixField, Checkbox, MoneyField, SelectField, TextArea, TextField } from '../ui/Field';
import { launchApi } from '../data/launch';
import { LaunchModal, LinkedItems, PauseModal, linkedSummary } from './PromotionLaunch';
import { WhoFields } from './PromotionWho';
import { evidenceProblems } from './PromotionEvidence';
import { SaveBar } from '../ui/SaveBar';
import { useToast } from '../ui/Toast';

interface Draft {
  name: string;
  description: string;
  note: string;
  startsAt: string;
  endsAt: string;
  joinMode: PromotionJoinMode;
  reapplyPolicy: PromotionReapplyPolicy;
  cooldown: string;
  memberCodeTemplateId: string;
  /** `''` means "no saved bucket — the member list only". Sent on every patch as
   *  `null` when blank, because an omitted `audienceId` means "leave the aim where it
   *  is" and a form that reads Everyone could never clear a bucket. */
  audienceId: string;
  /** Migration 1520. Whether the campaign writes to the people it reaches. Opt-IN, and
   *  separate from the send: saving a programme must never be what mails anybody. */
  notifyEmail: boolean;
  /** The operator's own paragraph in the letter. `''` means "use the standing sentence";
   *  the column itself caps it at 500 (`marketing_promotions_letter_note_ck`). */
  letterNote: string;
  evidence: EvidenceField[];
  offerKind: 'percent' | 'fixed_amount' | 'free_shipping';
  offerPercent: string;
  offerAmount: string;
  offerCurrency: string;
  shippingCap: string;
  offerStarts: string;
  offerEnds: string;
  capped: boolean;
  maxRedemptions: string;
}

const EMPTY: Draft = {
  name: '',
  description: '',
  note: '',
  startsAt: '',
  endsAt: '',
  joinMode: 'apply',
  reapplyPolicy: 'free',
  cooldown: '30',
  memberCodeTemplateId: '',
  audienceId: '',
  notifyEmail: false,
  letterNote: '',
  evidence: [],
  offerKind: 'percent',
  offerPercent: '',
  offerAmount: '',
  offerCurrency: 'NGN',
  shippingCap: '',
  offerStarts: '',
  offerEnds: '',
  capped: false,
  maxRedemptions: '',
};

/** The loaded programme plus its code, as editable text. `code` is null when the
 *  programme credits without discounting, or when the code list hasn't answered. */
function fromRow(row: Promotion, code: Discount | null): Draft {
  const currency = code?.currency ?? row.rewardCurrency ?? 'NGN';
  const bps = code?.percentBps ?? row.rewardBps ?? null;
  return {
    ...EMPTY,
    name: row.name,
    description: row.description ?? '',
    note: row.note ?? '',
    startsAt: localInput(row.startsAt),
    endsAt: localInput(row.endsAt),
    joinMode: row.joinMode,
    reapplyPolicy: row.reapplyPolicy,
    cooldown: row.reapplyCooldownDays === null ? '' : String(row.reapplyCooldownDays),
    memberCodeTemplateId: row.memberCodeTemplateId ?? '',
    audienceId: row.audienceId ?? '',
    notifyEmail: row.notifyEmail,
    letterNote: row.letterNote ?? '',
    evidence: row.evidenceFields,
    offerKind: code && code.kind !== 'combo' ? code.kind : 'percent',
    offerPercent: bps === null ? '' : String(Math.round((bps / 100) * 100) / 100),
    offerAmount: code?.amountMinor ? plainMajor(code.amountMinor, currency) : '',
    offerCurrency: currency,
    shippingCap: code?.shippingCapMinor ? plainMajor(code.shippingCapMinor, currency) : '',
    offerStarts: localInput(code?.startsAt ?? null),
    offerEnds: localInput(code?.endsAt ?? null),
    capped: (code?.maxRedemptions ?? null) !== null,
    maxRedemptions: code?.maxRedemptions ? String(code.maxRedemptions) : '',
  };
}

/** The arm the wire wants, or `null` when a field can't be read yet. Errors are
 *  reported by the caller — this only answers "is it valid and what is it". */
function offerArm(d: Draft, hasCode: boolean): { arm: OfferPatch | null; errors: Record<string, string> } {
  const errors: Record<string, string> = {};
  if (!hasCode) return { arm: null, errors };

  const startsAt = parseWhen(d.offerStarts);
  const endsAt = parseWhen(d.offerEnds);
  if (d.offerStarts.trim() && startsAt === null) errors.offerStarts = 'That start date is not readable.';
  if (d.offerEnds.trim() && endsAt === null) errors.offerEnds = 'That end date is not readable.';
  if (startsAt !== null && endsAt !== null && endsAt <= startsAt) {
    errors.offerEnds = 'The end date must be after the start date.';
  }

  let maxRedemptions: number | null = null;
  if (d.capped) {
    const n = Number(d.maxRedemptions);
    if (!Number.isInteger(n) || n < 1) errors.maxRedemptions = 'The limit must be a whole number, 1 or more.';
    else maxRedemptions = n;
  }

  const window = { startsAt, endsAt, maxRedemptions };

  if (d.offerKind === 'percent') {
    const bps = parsePercentToBps(d.offerPercent);
    if (bps === null) errors.offerPercent = 'Enter a number from 0.01 to 100.';
    return { arm: bps === null ? null : { kind: 'percent', percentBps: bps, ...window }, errors };
  }
  if (d.offerKind === 'fixed_amount') {
    const parsed = parseMajor(d.offerAmount, d.offerCurrency);
    if (!parsed.ok) {
      errors.offerAmount = moneyRefusalMessage(parsed.reason, d.offerCurrency);
      return { arm: null, errors };
    }
    if (parsed.minor < 1) errors.offerAmount = 'That amount takes nothing off.';
    return {
      arm: parsed.ok && parsed.minor > 0
        ? { kind: 'fixed_amount', amountMinor: parsed.minor, currency: d.offerCurrency.toUpperCase(), ...window }
        : null,
      errors,
    };
  }
  const cap = d.shippingCap.trim() === '' ? null : parseMajor(d.shippingCap, d.offerCurrency);
  if (cap && !cap.ok) {
    errors.shippingCap = moneyRefusalMessage(cap.reason, d.offerCurrency);
    return { arm: null, errors };
  }
  return {
    arm: {
      kind: 'free_shipping',
      /* Absent means NO cap, and the server agrees: `repo.ts#offerValuesFragment` writes
         `shippingCapMinor ?? null` into an UPDATE that lists every value column, so leaving
         the box empty is what takes an existing cap off. */
      shippingCapMinor: cap && cap.ok ? cap.minor : undefined,
      currency: d.offerCurrency.toUpperCase(),
      ...window,
    },
    errors,
  };
}

/** `repo.ts#STATUS_TRANSITIONS`, as buttons. Archived is terminal, so it appears as a
 *  destination and never as a source. */
const TRANSITIONS: Record<PromotionStatus, { to: PromotionStatus; label: string; icon: React.ReactNode; critical?: boolean }[]> = {
  draft: [
    { to: 'active', label: 'Turn on', icon: <Power aria-hidden="true" /> },
    { to: 'archived', label: 'Archive', icon: <Archive aria-hidden="true" />, critical: true },
  ],
  active: [
    { to: 'paused', label: 'Pause', icon: <Pause aria-hidden="true" /> },
    { to: 'archived', label: 'Archive', icon: <Archive aria-hidden="true" />, critical: true },
  ],
  paused: [
    { to: 'active', label: 'Turn back on', icon: <Play aria-hidden="true" /> },
    { to: 'archived', label: 'Archive', icon: <Archive aria-hidden="true" />, critical: true },
  ],
  archived: [],
};

const PURPOSE_ICON = {
  educator: <GraduationCap aria-hidden="true" />,
  affiliate: <Megaphone aria-hidden="true" />,
  campaign: <TicketPercent aria-hidden="true" />,
} as const;

/** Money fields carry grouping commas that the saved copy has already parsed away;
 *  comparing the raw strings would light the save bar for doing nothing. */
function plain(d: Draft) {
  return {
    ...d,
    offerAmount: d.offerAmount.replace(/,/g, ''),
    shippingCap: d.shippingCap.replace(/,/g, ''),
    evidence: d.evidence.map((f) => ({ ...f, key: f.key.trim(), label: f.label })),
  };
}

type Section = 'discount' | 'who' | 'dates' | 'links' | 'words' | 'email' | 'more';

export default function PromotionDetail() {
  const { id = '' } = useParams<{ id: string }>();
  const toast = useToast();
  const [row, setRow] = useState<Promotion | null>(null);
  const [draft, setDraft] = useState<Draft>(EMPTY);
  const [saved, setSaved] = useState<Draft>(EMPTY);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const [conflict, setConflict] = useState(false);
  const [detach, setDetach] = useState(false);
  const [mailing, setMailing] = useState(false);
  const [letters, setLetters] = useState<LetterReport | null>(null);

  const [open, setOpen] = useState<Section | null>(null);
  const [archiving, setArchiving] = useState(false);
  const [params, setParams] = useSearchParams();
  const [switching, setSwitching] = useState<'active' | 'paused' | null>(
    params.has('turn-on') ? 'active' : null,
  );

  /* Two reads that are not the programme row. The discount list is the ONLY way to see
     what the attached code is actually worth — there is no `GET /discounts/:id`. The
     promotion list is here to say WHICH of those codes is automatic, because
     `Discount` carries no `apply_mode` and a typable code must not be offered as a
     member's copy source. */
  const launch = useAsync((signal) => launchApi.get(id, signal), [id, row?.revision]);
  const codesAsync = useAsync((signal) => discountsApi.list(signal), []);
  const programmesAsync = useAsync((signal) => promotionsApi.list(signal), []);
  /* The saved audience buckets for the aim picker below. Read like `Banners.tsx` reads
     them — a 403 or a dead list narrows the picker to "the member list only" rather
     than blocking the page, because everything else on this screen still works. */
  const bucketsAsync = useAsync((signal) => marketingApi.listAudiences(signal), []);
  const buckets = bucketsAsync.data ?? [];

  useEffect(() => {
    const controller = new AbortController();
    promotionsApi
      .get(id, controller.signal)
      .then((next) => {
        setRow(next);
        setDraft(fromRow(next, null));
        setSaved(fromRow(next, null));
      })
      .catch((cause) => {
        // Our own abort surfaces from the data layer as an ApiError, not a bare
        // AbortError, so the signal is the test rather than the error's shape.
        if (controller.signal.aborted) return;
        setLoadError(serverWords(cause, 'Something went wrong'));
      });
    return () => controller.abort();
  }, [id]);

  const code = useMemo(
    () => (row?.discountCodeId ? (codesAsync.data ?? []).find((c) => c.id === row.discountCodeId) ?? null : null),
    [row?.discountCodeId, codesAsync.data],
  );

  /** Every automatic code, with the programme that owns it — the legal copy sources for a
   *  member's personal code. A code reached through `memberCodeTemplateId` is included on
   *  purpose: that is the seeded affiliate's own template, and a select that could not name
   *  the value the row already holds would display "No personal codes" over a real answer. */
  const copySources = useMemo(() => {
    const owner = new Map<string, string>();
    for (const p of programmesAsync.data ?? []) {
      if (p.discountCodeId) owner.set(p.discountCodeId, p.name);
      if (p.memberCodeTemplateId) owner.set(p.memberCodeTemplateId, p.name);
    }
    return (codesAsync.data ?? [])
      .filter((c) => owner.has(c.id))
      .map((c) => ({ code: c, from: owner.get(c.id) as string }));
  }, [codesAsync.data, programmesAsync.data]);

  /* The code arrives after the row, so the prefill runs again when it does. Comparing
     the two copies of the form first means a slow list response can never land on top
     of typing. */
  useEffect(() => {
    if (!row || !code) return;
    if (JSON.stringify(plain(draft)) !== JSON.stringify(plain(saved))) return;
    setDraft(fromRow(row, code));
    setSaved(fromRow(row, code));
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [code?.id, row?.revision]);

  if (loadError) {
    return (
      <div className="page">
        <Banner tone="critical" title="Couldn’t load this promotion">
          {loadError}
        </Banner>
      </div>
    );
  }
  if (!row) return <div className="page" />;

  const dirty = JSON.stringify(plain(draft)) !== JSON.stringify(plain(saved));
  const set = <K extends keyof Draft>(key: K, value: Draft[K]) => setDraft((d) => ({ ...d, [key]: value }));

  const hasCode = row.discountCodeId !== null;
  const arm = offerArm(draft, hasCode);
  const savedArm = offerArm(saved, hasCode);
  const offerChanged = hasCode && JSON.stringify(arm.arm) !== JSON.stringify(savedArm.arm);

  const errors: Record<string, string> = { ...arm.errors };
  const name = draft.name.trim();
  if (!name) errors.name = 'Give the promotion a name.';
  else if (name.length > 200) errors.name = 'That name is over 200 characters.';
  if (draft.description.trim().length > 2000) errors.description = 'That description is over 2000 characters.';
  if (draft.note.trim().length > 2000) errors.note = 'That note is over 2000 characters.';
  /* 500 is the column's own ceiling, and the server trims what the route validates —
     counting the trimmed length here means a note that only exceeds it by trailing
     spaces is not reported as an error for something the save silently fixes. */
  if (draft.letterNote.trim().length > 500) errors.letterNote = 'Keep the message under 500 characters.';

  const startsAt = parseWhen(draft.startsAt);
  const endsAt = parseWhen(draft.endsAt);
  if (draft.startsAt.trim() && startsAt === null) errors.startsAt = 'That start date is not readable.';
  if (draft.endsAt.trim() && endsAt === null) errors.endsAt = 'That end date is not readable.';
  if (offerChanged && endsAt !== null && arm.arm?.endsAt != null && arm.arm.endsAt > endsAt) {
    errors.offerEnds = 'The discount can’t end after the promotion.';
  }
  if (startsAt !== null && endsAt !== null && endsAt <= startsAt) {
    errors.endsAt = 'The end date must be after the start date.';
  }

  const evidence = draft.joinMode === 'apply' ? draft.evidence : [];
  for (const problem of evidenceProblems(evidence)) errors.evidence = errors.evidence ?? problem;

  let cooldown: number | null = null;
  if (draft.reapplyPolicy === 'cooldown_days') {
    const n = Number(draft.cooldown);
    if (!Number.isInteger(n) || n < 1 || n > COOLDOWN_DAYS_MAX) {
      errors.cooldown = `Enter a whole number of days between 1 and ${COOLDOWN_DAYS_MAX}.`;
    } else cooldown = n;
  }

  const blocked = Object.keys(errors).length > 0;

  /** Apply a saved row to every copy of it this screen holds. */
  function adopt(next: Promotion) {
    setRow(next);
    setDraft(fromRow(next, code));
    setSaved(fromRow(next, code));
    setConflict(false);
  }

  function body(): PromotionPatchBody {
    return {
      // Required on every patch by `PolicyFields` — resent unchanged when the admin
      // only edited the description, because the route asks for them either way.
      joinMode: draft.joinMode,
      reapplyPolicy: draft.reapplyPolicy,
      expectedRevision: row!.revision,
      name,
      description: draft.description.trim() === '' ? null : draft.description.trim(),
      note: draft.note.trim() === '' ? null : draft.note.trim(),
      startsAt,
      endsAt,
      reapplyCooldownDays: cooldown,
      evidenceFields: evidence,
      memberCodeTemplateId: draft.memberCodeTemplateId === '' ? null : draft.memberCodeTemplateId,
      audienceId: draft.audienceId === '' ? null : draft.audienceId,
      notifyEmail: draft.notifyEmail,
      letterNote: draft.letterNote.trim() === '' ? null : draft.letterNote.trim(),
      /* Only when it moved. An unconditional `offer` hits the `redeemed_count = 0`
         guard and reports a used offer for a save that never touched money. */
      ...(offerChanged ? { offer: arm.arm } : {}),
    };
  }

  async function save() {
    if (saving || blocked || !row) return;
    setSaving(true);
    try {
      adopt(await promotionsApi.patch(row.id, body()));
      toast.show('Saved');
      programmesAsync.reload();
      /* The repriced code is the one thing on this page that the row cannot describe —
         `PATCH /promotions` answers with the programme, not with `marketing_discount_codes`.
         Without the re-read the screen goes on showing last week's percentage. */
      if (offerChanged) codesAsync.reload();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) setConflict(true);
      else if (cause instanceof ApiError && cause.code === 'offer_already_used') {
        toast.show(
          'Someone has already used this discount, so the amount can’t change. Make a new promotion instead.',
          'critical',
        );
      } else {
        toast.show(serverWords(cause, 'Could not save'), 'critical');
      }
    } finally {
      setSaving(false);
    }
  }

  /** A status change is immediate and touches only the status column, so an unsaved
   *  edit on screen is neither lost nor silently shipped with it. */
  function stopSwitching() {
    setSwitching(null);
    if (params.has('turn-on')) setParams({}, { replace: true });
  }

  async function setStatus(status: PromotionStatus) {
    if (saving || !row) return;
    setSaving(true);
    try {
      const next = await promotionsApi.patch(row.id, {
        joinMode: row.joinMode,
        reapplyPolicy: row.reapplyPolicy,
        expectedRevision: row.revision,
        status,
      });
      setRow(next);
      setDraft(fromRow(next, code));
      setSaved(fromRow(next, code));
      setConflict(false);
      toast.show(
        status === 'archived'
          ? `${next.name} archived`
          : status === 'paused'
            ? `${next.name} paused`
            : status === 'draft'
              ? `${next.name} is a draft again`
              : `${next.name} is live`,
      );
      programmesAsync.reload();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) setConflict(true);
      else toast.show(serverWords(cause, 'Could not change that'), 'critical');
    } finally {
      setSaving(false);
      setArchiving(false);
      stopSwitching();
    }
  }

  /** Turn the automatic offer off. `offer: null` is the detach: the code is disabled
   *  rather than orphaned, so its redemption history keeps an owner in analytics. */
  async function detachOffer() {
    if (saving || !row) return;
    setSaving(true);
    try {
      const next = await promotionsApi.patch(row.id, {
        joinMode: row.joinMode,
        reapplyPolicy: row.reapplyPolicy,
        expectedRevision: row.revision,
        discountCodeId: null,
        offer: null,
      });
      adopt(next);
      setDetach(false);
      toast.show('Discount removed');
      programmesAsync.reload();
      codesAsync.reload();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) setConflict(true);
      else toast.show(serverWords(cause, 'Could not remove the discount'), 'critical');
    } finally {
      setSaving(false);
      setDetach(false);
    }
  }

  /** Reads the SAVED row on the server, so it is blocked while the form is dirty rather
   *  than looking like it ignored a toggle that was never posted. */
  async function sendLetters() {
    if (mailing || dirty || !row) return;
    setMailing(true);
    try {
      const report = await promotionsApi.sendLetters(row.id);
      setLetters(report);
      if (report.queued > 0) adopt(await promotionsApi.get(row.id));
    } catch (cause) {
      toast.show(serverWords(cause, 'Could not send the emails'), 'critical');
    } finally {
      setMailing(false);
    }
  }

  const membersHref = `/promotions/${row.id}/members`;
  const state = promotionState(row, Date.now());
  const archived = row.status === 'archived';
  const paysReward = row.rewardType !== 'none';
  const ownDates = saved.offerStarts !== '' || saved.offerEnds !== '';
  const main = TRANSITIONS[row.status].find((t) => !t.critical);

  const discountNow = !hasCode
    ? 'No discount'
    : code
      ? discountWords(code)
      : codesAsync.loading
        ? 'Loading…'
        : 'Discount not found';
  const discountDraft =
    code && offerChanged && arm.arm
      ? discountWords({
          ...code,
          percentBps: null,
          amountMinor: null,
          shippingCapMinor: null,
          ...arm.arm,
        } as Discount)
      : discountNow;

  const fold = (id: Section, summary: string, fields: string[]) => {
    const problem = fields.map((f) => errors[f]).find(Boolean);
    return {
      open: open === id,
      onOpenChange: (next: boolean) => setOpen(next ? id : null),
      summary: problem ? <span className="field__error">{problem}</span> : summary,
    };
  };

  const stateLine =
    row.status === 'paused'
      ? 'Paused. Nobody gets it until you turn it back on.'
      : row.status === 'draft'
        ? 'Draft. Customers don’t get it yet.'
        : archived
          ? 'Archived for good. Nobody gets it any more.'
          : state.label === 'Scheduled'
            ? `Starts ${dateTime(row.startsAt)}.`
            : state.label === 'Ended'
              ? `Ended ${dateTime(row.endsAt)}.`
              : null;

  return (
    <div className="page">
      <SaveBar
        when={dirty || saving}
        saving={saving}
        disabled={blocked}
        onDiscard={() => setDraft(saved)}
        onSave={() => void save()}
      />
      <PageHeader
        icon={PURPOSE_ICON[row.purpose]}
        title={row.name}
        titleBadge={<Badge tone={state.tone}>{state.label}</Badge>}
        backTo="/promotions"
        backLabel="Promotions"
        actions={
          <ButtonLink to={membersHref}>
            <Users aria-hidden="true" />
            Members
            {row.pendingCount > 0 ? <Badge tone="warn">{row.pendingCount} new</Badge> : null}
          </ButtonLink>
        }
        menu={
          archived
            ? undefined
            : (close) => (
                <MenuItem
                  critical
                  icon={<Archive aria-hidden="true" />}
                  onSelect={() => {
                    close();
                    setArchiving(true);
                  }}
                >
                  Archive
                </MenuItem>
              )
        }
      />

      {conflict ? (
        <Banner tone="warn" title="Someone else changed this promotion">
          Your change was not saved. Reload the page and try again.
        </Banner>
      ) : null}

      <div className="form2">
        <aside className="form2__side po__side">
          <section className="card">
            <div className="card__body stack">
              <div>
                <div className="po__headline">{discountNow}</div>
                <div className="muted">
                  {audienceWords(row.audienceId, row.joinMode, buckets)} · {dateWords(row.startsAt, row.endsAt)}
                </div>
              </div>
              {stateLine ? <p className="muted po__line">{stateLine}</p> : null}
              <dl className="po__stats">
                <div>
                  <dt>Orders</dt>
                  <dd>{code ? code.redeemedCount : 0}</dd>
                </div>
                <div>
                  <dt>Members</dt>
                  <dd>{row.memberCount}</dd>
                </div>
                <div>
                  <dt>Waiting</dt>
                  <dd>{row.pendingCount}</dd>
                </div>
              </dl>
              {main ? (
                <Button
                  tone={main.to === 'active' ? 'primary' : 'default'}
                  data-spotlight="promotion-switch"
                  disabled={saving || dirty}
                  title={dirty ? 'Save your changes first' : undefined}
                  onClick={() => setSwitching(main.to === 'active' ? 'active' : 'paused')}
                >
                  {main.icon}
                  {main.label}
                </Button>
              ) : null}
            </div>
          </section>
        </aside>

        <div className="form2__main">
          <div className="folds">
            <Disclosure spotlight="promotion-discount"
              title="Discount"
              {...fold('discount', discountDraft, [
                'offerPercent',
                'offerAmount',
                'shippingCap',
                'offerStarts',
                'offerEnds',
                'maxRedemptions',
              ])}
            >
              {!hasCode ? (
                <p className="muted po__line">This promotion takes nothing off the order.</p>
              ) : !code ? (
                <p className="muted po__line">
                  {codesAsync.loading ? 'Loading…' : 'We couldn’t load this discount. Reload the page to try again.'}
                </p>
              ) : code.redeemedCount > 0 ? (
                <>
                  <p className="muted po__line">
                    Used on {code.redeemedCount} order{code.redeemedCount === 1 ? '' : 's'}
                    {code.maxRedemptions ? ` of ${code.maxRedemptions}` : ''}, so the amount can’t change. To
                    offer something else, make a new promotion.
                  </p>
                  {ownDates ? (
                    <p className="muted po__line">
                      The discount itself runs: {dateWords(code.startsAt, code.endsAt).toLowerCase()}.
                    </p>
                  ) : null}
                </>
              ) : (
                <>
                  <SelectField
                    label="Type"
                    value={draft.offerKind}
                    onChange={(e) => set('offerKind', e.target.value as Draft['offerKind'])}
                  >
                    <option value="percent">Percentage off</option>
                    <option value="fixed_amount">Fixed amount off</option>
                    <option value="free_shipping">Free delivery</option>
                  </SelectField>
                  {draft.offerKind === 'percent' ? (
                    <AffixField
                      label="Percentage off"
                      suffix="%"
                      inputMode="decimal"
                      value={draft.offerPercent}
                      error={errors.offerPercent ?? null}
                      onChange={(e) => set('offerPercent', e.target.value)}
                    />
                  ) : null}
                  {draft.offerKind === 'fixed_amount' ? (
                    <MoneyField
                      label="Amount off"
                      currency={draft.offerCurrency}
                      value={draft.offerAmount}
                      error={errors.offerAmount ?? null}
                      onChange={(e) => set('offerAmount', e.target.value)}
                    />
                  ) : null}
                  {draft.offerKind === 'free_shipping' ? (
                    <MoneyField
                      label="Most you will cover (optional)"
                      currency={draft.offerCurrency}
                      value={draft.shippingCap}
                      error={errors.shippingCap ?? null}
                      onChange={(e) => set('shippingCap', e.target.value)}
                      hint="Leave empty to cover all of the delivery."
                    />
                  ) : null}
                  {scopeOf(code) ? (
                    <p className="muted po__line">
                      Only on <strong>{scopeOf(code)}</strong>. To change this, make a new promotion.
                    </p>
                  ) : null}
                  <Checkbox
                    label="Limit how many orders can use it"
                    checked={draft.capped}
                    onChange={(capped) => set('capped', capped)}
                  />
                  {draft.capped ? (
                    <TextField
                      label="Number of orders"
                      type="number"
                      min={1}
                      step={1}
                      value={draft.maxRedemptions}
                      error={errors.maxRedemptions ?? null}
                      onChange={(e) => set('maxRedemptions', e.target.value)}
                    />
                  ) : null}
                  {ownDates ? (
                    <>
                      <p className="muted po__line">
                        This discount has its own dates too. Clear them to use only the promotion’s dates.
                      </p>
                      <div className="grid2">
                        <TextField
                          label="Discount starts"
                          type="datetime-local"
                          value={draft.offerStarts}
                          error={errors.offerStarts ?? null}
                          onChange={(e) => set('offerStarts', e.target.value)}
                        />
                        <TextField
                          label="Discount ends"
                          type="datetime-local"
                          value={draft.offerEnds}
                          error={errors.offerEnds ?? null}
                          onChange={(e) => set('offerEnds', e.target.value)}
                        />
                      </div>
                    </>
                  ) : null}
                  <div>
                    <Button onClick={() => setDetach(true)}>
                      <Unlink aria-hidden="true" />
                      Remove discount
                    </Button>
                  </div>
                </>
              )}
            </Disclosure>

            <Disclosure
              title="Who gets it"
              {...fold('who', audienceWords(draft.audienceId || null, draft.joinMode, buckets), [
                'evidence',
                'cooldown',
              ])}
            >
              <WhoFields
                value={draft}
                audiences={buckets}
                loadError={bucketsAsync.error}
                paysReward={paysReward}
                errors={errors}
                onChange={(patch) => setDraft((d) => ({ ...d, ...patch }))}
              />
            </Disclosure>

            <Disclosure spotlight="promotion-dates"
              title="Dates"
              {...fold('dates', dateWords(startsAt, endsAt), ['startsAt', 'endsAt'])}
            >
              <div className="grid2">
                <TextField
                  label="Starts"
                  type="datetime-local"
                  value={draft.startsAt}
                  error={errors.startsAt ?? null}
                  hint="Empty means now."
                  onChange={(e) => set('startsAt', e.target.value)}
                />
                <TextField
                  label="Ends"
                  type="datetime-local"
                  value={draft.endsAt}
                  error={errors.endsAt ?? null}
                  hint="Empty means no end. Moving it earlier also stops linked banners and posts."
                  onChange={(e) => set('endsAt', e.target.value)}
                />
              </div>
            </Disclosure>

              <Disclosure spotlight="promotion-links" title="Banners and blog posts" {...fold('links', linkedSummary(launch.data ?? null), [])}>
                <LinkedItems promotion={row} launch={launch} />
              </Disclosure>

            <Disclosure
              title="Name and description"
              {...fold('words', draft.name, ['name', 'description'])}
            >
              <TextField
                label="Name"
                value={draft.name}
                error={errors.name ?? null}
                hint="Customers see this."
                onChange={(e) => set('name', e.target.value)}
              />
              <TextArea
                label="Description"
                rows={3}
                value={draft.description}
                error={errors.description ?? null}
                placeholder="What they get and who it is for"
                onChange={(e) => set('description', e.target.value)}
              />
            </Disclosure>

            <Disclosure
              title="Email"
              {...fold(
                'email',
                !draft.notifyEmail
                  ? 'Off'
                  : row.notifiedAt === null
                    ? 'On, not sent yet'
                    : `Last sent ${dateTime(row.notifiedAt)}`,
                ['letterNote'],
              )}
            >
              <Checkbox
                label="Email people about this promotion"
                checked={draft.notifyEmail}
                hint="Goes to your members and the audience you picked. Nothing goes out until you press Send."
                onChange={(notifyEmail) => set('notifyEmail', notifyEmail)}
              />
              {draft.notifyEmail ? (
                <>
                  <TextArea
                    label="Your message (optional)"
                    rows={2}
                    value={draft.letterNote}
                    error={errors.letterNote ?? null}
                    hint="We add the discount and end date for you."
                    onChange={(e) => set('letterNote', e.target.value)}
                  />
                  <div className="stack stack--tight">
                    <div>
                      <Button
                        tone="primary"
                        busy={mailing}
                        disabled={saving || dirty || archived || !row.notifyEmail || row.offerCode === null}
                        onClick={() => void sendLetters()}
                      >
                        <Send aria-hidden="true" />
                        Send emails
                      </Button>
                    </div>
                    <span className="field__hint">
                      {dirty
                        ? 'Save your changes first.'
                        : archived
                          ? 'This promotion is archived.'
                          : row.offerCode === null
                            ? 'There is no discount to send.'
                            : 'Nobody gets the same email twice.'}
                    </span>
                  </div>
                </>
              ) : null}
              {letters ? (
                <Banner tone={letters.refused ? 'warn' : 'info'} title={letters.refused ? 'Nothing was sent' : 'Sending'}>
                  {letterWords(letters)}
                </Banner>
              ) : null}
            </Disclosure>

            <Disclosure title="More" {...fold('more', 'Team note and details', ['note'])}>
              <TextArea
                label="Team note"
                rows={2}
                value={draft.note}
                error={errors.note ?? null}
                hint="Only your team sees this."
                onChange={(e) => set('note', e.target.value)}
              />
              {row.purpose === 'affiliate' || draft.memberCodeTemplateId !== '' ? (
                <SelectField
                  label="Give each member their own code"
                  value={draft.memberCodeTemplateId}
                  hint="Saved for later. Personal codes are not made yet."
                  onChange={(e) => set('memberCodeTemplateId', e.target.value)}
                >
                  <option value="">No</option>
                  {copySources
                    .filter((s) => s.code.id !== row.discountCodeId)
                    .map((s) => (
                      <option key={s.code.id} value={s.code.id}>
                        Same as {s.from} ({discountWords(s.code)})
                      </option>
                    ))}
                </SelectField>
              ) : null}
              <Defs
                rows={[
                  { label: 'Type', value: humanise(row.purpose) },
                  { label: 'Member reward', value: rewardWords(row) },
                  ...(paysReward ? [{ label: 'Counted by', value: ATTRIBUTION_WORDS[row.attributionMode] }] : []),
                  ...(row.offerCode ? [{ label: 'Name on receipts', value: <span className="mono">{row.offerCode}</span> }] : []),
                  { label: 'ID', value: <span className="mono">{row.key}</span> },
                  { label: 'Created', value: dateTime(row.createdAt) },
                  { label: 'Last changed', value: dateTime(row.updatedAt) },
                ]}
              />
            </Disclosure>
          </div>
        </div>
      </div>

      {detach ? (
        <Modal
          title="Remove this discount?"
          onClose={() => setDetach(false)}
          footer={
            <>
              <Button onClick={() => setDetach(false)}>Keep it</Button>
              <Button tone="critical" busy={saving} onClick={() => void detachOffer()}>
                Remove discount
              </Button>
            </>
          }
        >
          <p className="po__line">
            Nobody will get it on new orders, and you can’t add it back to this promotion. Members stay on
            the list.{paysReward ? ' They still earn their reward.' : ''} To stop for a while, use Pause.
          </p>
        </Modal>
      ) : null}

      {switching === 'active' && row.status !== 'active' && !archived ? (
        <LaunchModal
          promotion={row}
          launch={launch}
          discount={hasCode ? discountNow : null}
          limit={code?.maxRedemptions ?? null}
          big={(code?.percentBps ?? 0) >= 3000}
          saving={saving}
          onClose={stopSwitching}
          onConfirm={() => void setStatus('active')}
        />
      ) : null}

      {switching === 'paused' && row.status === 'active' ? (
        <PauseModal
          promotion={row}
          launch={launch}
          saving={saving}
          onClose={stopSwitching}
          onConfirm={() => void setStatus('paused')}
        />
      ) : null}

      {archiving ? (
        <Modal
          title={`Archive “${row.name}”?`}
          onClose={() => setArchiving(false)}
          footer={
            <>
              <Button onClick={() => setArchiving(false)}>Keep it</Button>
              <Button tone="critical" busy={saving} onClick={() => void setStatus('archived')}>
                Archive
              </Button>
            </>
          }
        >
          <p className="po__line">
            This ends the promotion for good and can’t be undone. To stop for a while, use Pause.
            {(launch.data?.posts.length ?? 0) > 0 ? ' Its blog posts stay hidden unless you unlink them first.' : ''}
          </p>
        </Modal>
      ) : null}
    </div>
  );
}

const ATTRIBUTION_WORDS: Record<PromotionAttributionMode, string> = {
  code: 'Discount used on the order',
  binding: 'Link to the member’s account',
  both: 'Discount used or account link',
};

const LETTER_REFUSAL: Record<LetterRefusal, string> = {
  no_promotion: 'This promotion no longer exists.',
  letters_off: 'Email is off. Turn it on and save first.',
  no_code: 'There is no discount to send.',
  archived: 'This promotion is archived.',
  nobody: 'There is nobody to email yet.',
};

function letterWords(r: LetterReport): string {
  if (r.refused) return LETTER_REFUSAL[r.refused];
  if (r.queued === 0) return 'Everyone already has this email, so nothing new was sent.';
  const bits = [`${r.queued} email${r.queued === 1 ? '' : 's'} on the way.`];
  if (r.repeated > 0) bits.push(`${r.repeated} already had it.`);
  if (r.over > 0) bits.push(`${r.over} more are left. Press Send again for the next ${LETTER_CAP}.`);
  return bits.join(' ');
}

import { useEffect, useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import {
  Archive,
  ChevronRight,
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
import { marketingApi, type Audience } from '../../data/api-marketing';
import { KIND_COPY } from '../../routes/marketing/audience-kinds';
import { discountsApi, scopeWords } from '../data/discounts';
import {
  COOLDOWN_DAYS_MAX,
  LETTER_CAP,
  normaliseKey,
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
import { dateTime, humanise, localInput, money } from '../lib/format';
import { useAsync } from '../lib/useAsync';
import { PageHeader } from '../ui/Page';
import { Badge, Banner, Button, ButtonLink } from '../ui/primitives';
import { Card } from '../ui/Card';
import { Modal } from '../ui/Modal';
import { MenuItem } from '../ui/Menu';
import { Advanced, useAdvanced } from '../ui/Wizard';
import { Checkbox, MoneyField, Segmented, SelectField, TextArea, TextField } from '../ui/Field';
import { EvidenceBuilder, evidenceProblems } from './PromotionEvidence';
import { SaveBar } from '../ui/SaveBar';
import { useToast } from '../ui/Toast';

/**
 * PROGRAMME — `/promotions/:id`.
 *
 * ── WHAT THIS SCREEN MAY CHANGE, AND WHY THAT IS THE LIST ───────────────────
 * Words, the window, and the membership rules. `routes.ts#PatchPromotionBody` is the
 * contract and it is enforced by an ABSENCE: `.strict()` answers 400 naming anything
 * else, so `key`, `purpose`, `attributionMode` and every `reward*` column cannot be
 * patched here even if this screen grew a field for them. That is not laziness, it is
 * the promise problem — a member joined because of the rate printed on the join screen,
 * and an edit that quietly moved it would make the audit trail a fiction. To owe
 * different money, archive this programme and run the wizard again from its template.
 *
 * ── THE OFFER IS THE ONE EDITABLE AMOUNT, BEHIND A GUARD ────────────────────
 * `patch.offer` reprices the programme's OWN automatic code, and only while
 * `redeemed_count = 0` (`repo.ts#repriceOffer` puts that in the WHERE clause, not in an
 * `if`). Two consequences shape this screen:
 *
 * 1. `offer` is sent ONLY WHEN THE OFFER FIELDS MOVED. Sending it always would walk into
 *    the guard the moment the first customer checks out, and report "already used" about
 *    an edit of the description.
 * 2. Detaching sends `offer: null`, which DISABLES the code (`repo.ts` sets
 *    `status = 'disabled'`). That is destructive to the other programme-side promises, so
 *    it is a confirmation dialog and not a field.
 *
 * Re-attaching a DIFFERENT code is not offered. `marketing_discount_codes.promotion_id`
 * holds one owner and `patchPromotion` does not move it, so pointing two programmes at
 * one automatic offer would leave the code saying it belongs to somebody else while
 * `priceCart` picks a winner between them by tie-break. Which code backs a programme is
 * decided when it is created.
 *
 * ── ADVANCED HERE MEANS THE SAME THING AS IN THE WIZARD ─────────────────────
 * Nothing the server accepts is unreachable from this page. The panels start open when
 * the stored row already holds a non-default answer, because a form that hides
 * somebody's own saved values looks like a form that lost them.
 */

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
    offerKind: code?.kind ?? 'percent',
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
    errors.offerEnds = 'The offer has to stop after it starts.';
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
    if (bps === null) errors.offerPercent = 'Enter a rate between 0.01% and 100%.';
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
    { to: 'active', label: 'Turn it on', icon: <Power aria-hidden="true" /> },
    { to: 'archived', label: 'Archive it', icon: <Archive aria-hidden="true" />, critical: true },
  ],
  active: [
    { to: 'paused', label: 'Pause it', icon: <Pause aria-hidden="true" /> },
    { to: 'archived', label: 'Archive it', icon: <Archive aria-hidden="true" />, critical: true },
  ],
  paused: [
    { to: 'active', label: 'Resume it', icon: <Play aria-hidden="true" /> },
    { to: 'archived', label: 'Archive it', icon: <Archive aria-hidden="true" />, critical: true },
  ],
  archived: [],
};

const PURPOSE_ICON = {
  educator: <GraduationCap aria-hidden="true" />,
  affiliate: <Megaphone aria-hidden="true" />,
  campaign: <TicketPercent aria-hidden="true" />,
} as const;

const STATUS_TONE: Record<PromotionStatus, 'ok' | 'warn' | 'neutral' | 'info'> = {
  active: 'ok',
  paused: 'warn',
  draft: 'info',
  archived: 'neutral',
};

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

/** What a code takes off, in the fewest words that stay true for all three arms. */
function codeWords(d: Discount): string {
  if (d.kind === 'percent') {
    const bps = d.percentBps ?? 0;
    return `${(bps / 100).toFixed(bps % 100 === 0 ? 0 : 2)}% off`;
  }
  if (d.kind === 'fixed_amount') return `${money(d.amountMinor ?? 0, d.currency ?? 'NGN')} off`;
  return d.shippingCapMinor
    ? `delivery up to ${money(d.shippingCapMinor, d.currency ?? 'NGN')}`
    : 'free delivery';
}

/** The lists a code narrows itself to, or nothing when it takes a slice of the whole
 *  cart. `codeWords` says how much; this says where, and a programme page that printed
 *  only the first would be promising money off everything. */
function scopeNote(d: Discount): string {
  if (d.kind === 'free_shipping') return '';
  const categories = d.scopeCategories ?? [];
  const tags = d.scopeTags ?? [];
  if (categories.length === 0 && tags.length === 0) return '';
  return scopeWords(categories, tags);
}

export default function PromotionDetail() {
  const { id = '' } = useParams<{ id: string }>();
  const navigate = useNavigate();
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

  const adv = {
    words: useAdvanced(false),
    members: useAdvanced(false),
    offer: useAdvanced(false),
  };

  /* Two reads that are not the programme row. The discount list is the ONLY way to see
     what the attached code is actually worth — there is no `GET /discounts/:id`. The
     promotion list is here to say WHICH of those codes is automatic, because
     `Discount` carries no `apply_mode` and a typable code must not be offered as a
     member's copy source. */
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
        <Banner tone="critical" title="Couldn’t load this programme">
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
  if (!name) errors.name = 'Name the programme — this is what a member sees.';
  else if (name.length > 200) errors.name = 'That name is over 200 characters.';
  if (draft.description.trim().length > 2000) errors.description = 'That description is over 2000 characters.';
  if (draft.note.trim().length > 2000) errors.note = 'That note is over 2000 characters.';
  /* 500 is the column's own ceiling, and the server trims what the route validates —
     counting the trimmed length here means a note that only exceeds it by trailing
     spaces is not reported as an error for something the save silently fixes. */
  if (draft.letterNote.trim().length > 500) errors.letterNote = 'That line is over 500 characters.';

  const startsAt = parseWhen(draft.startsAt);
  const endsAt = parseWhen(draft.endsAt);
  if (draft.startsAt.trim() && startsAt === null) errors.startsAt = 'That start date is not readable.';
  if (draft.endsAt.trim() && endsAt === null) errors.endsAt = 'That end date is not readable.';
  if (startsAt !== null && endsAt !== null && endsAt <= startsAt) {
    errors.endsAt = 'The programme has to end after it starts.';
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
          'That offer has already been used on an order, so its value is fixed. Archive this programme and make the next one.',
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
      setDetach(false);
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
      toast.show('The automatic offer is switched off. Members stay on the list.');
      programmesAsync.reload();
      codesAsync.reload();
    } catch (cause) {
      if (cause instanceof ApiError && cause.status === 409) setConflict(true);
      else toast.show(serverWords(cause, 'Could not detach that offer'), 'critical');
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
      toast.show(serverWords(cause, 'Could not queue the letters'), 'critical');
    } finally {
      setMailing(false);
    }
  }

  const membersHref = `/promotions/${row.id}/members`;
  const aimed = draft.audienceId === '' ? null : buckets.find((b) => b.id === draft.audienceId) ?? null;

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
        titleBadge={<Badge tone={STATUS_TONE[row.status]}>{humanise(row.status)}</Badge>}
        subtitle={
          <>
            <span className="mono">{row.key}</span> · {humanise(row.purpose)} programme ·{' '}
            {row.memberCount} member{row.memberCount === 1 ? '' : 's'}
            {row.pendingCount > 0 ? `, ${row.pendingCount} waiting` : ''}
            {row.seeded ? ' · seeded template' : ''}
          </>
        }
        backTo="/promotions"
        backLabel="Promotions"
        actions={
          <ButtonLink tone="primary" to={membersHref}>
            <Users aria-hidden="true" />
            Members
            {row.pendingCount > 0 ? <Badge tone="warn">{row.pendingCount}</Badge> : null}
          </ButtonLink>
        }
        menu={
          TRANSITIONS[row.status].length === 0
            ? undefined
            : (close) => (
                <>
                  {TRANSITIONS[row.status].map((t) => (
                    <MenuItem
                      key={t.to}
                      critical={t.critical}
                      icon={t.icon}
                      onSelect={() => {
                        close();
                        void setStatus(t.to);
                      }}
                    >
                      {t.label}
                    </MenuItem>
                  ))}
                  <MenuItem
                    icon={<ChevronRight aria-hidden="true" />}
                    onSelect={() => {
                      close();
                      navigate(membersHref);
                    }}
                  >
                    Review applications
                  </MenuItem>
                </>
              )
        }
      />

      {conflict ? (
        <Banner tone="warn" title="Someone else saved this programme while you were here">
          Reload the page to see their version, then make your change again. Nothing you have
          typed has been written over — the save was refused.
        </Banner>
      ) : null}

      {row.status === 'archived' ? (
        <Banner tone="info" title="Archived is permanent">
          The people in it keep their history and anything they have earned, and the words here
          stay editable for as long as reports read this row. What cannot happen is a new member
          or another order getting this offer.
        </Banner>
      ) : null}

      <div className="form2">
        <div className="form2__main stack">
          <Card title="Words">
            <TextField
              label="Name"
              value={draft.name}
              error={dirty || errors.name ? errors.name ?? null : null}
              onChange={(e) => set('name', e.target.value)}
              hint="What a member sees on the storefront and in their email."
            />
            <TextArea
              label="Description"
              rows={3}
              value={draft.description}
              error={errors.description ?? null}
              onChange={(e) => set('description', e.target.value)}
              hint="One or two sentences, in the shopper’s language: what they get and who it is for."
            />
            <Advanced
              id="po-words-adv"
              sub="The staff-only note — never shown to a member."
              {...adv.words}
            >
              <TextArea
                label="Internal note"
                rows={2}
                value={draft.note}
                error={errors.note ?? null}
                onChange={(e) => set('note', e.target.value)}
                hint="Who asked for this, what was agreed, when it was meant to end. The audit trail beside the grants."
              />
            </Advanced>
          </Card>

          <Card title="When it runs">
            <div className="grid2">
              <TextField
                label="Starts"
                type="datetime-local"
                value={draft.startsAt}
                error={errors.startsAt ?? null}
                onChange={(e) => set('startsAt', e.target.value)}
                hint={startsAt === null && draft.startsAt.trim() === '' ? 'Runs as soon as the programme is on.' : dateTime(startsAt)}
              />
              <TextField
                label="Ends"
                type="datetime-local"
                value={draft.endsAt}
                error={errors.endsAt ?? null}
                onChange={(e) => set('endsAt', e.target.value)}
                hint={
                  draft.endsAt.trim() === ''
                    ? 'No end — indefinite, until archived.'
                    : endsAt === null
                      ? 'Not readable.'
                      : dateTime(endsAt)
                }
              />
            </div>
            <p className="muted" style={{ margin: 0, fontSize: 'var(--t-sm)', lineHeight: 1.5 }}>
              This is the programme’s window. The automatic offer underneath it has its own,
              and an order only gets the discount when both are open — see the offer card.
            </p>
          </Card>

          <Card title="Who may join, and how">
            <Segmented<PromotionJoinMode>
              label="Joining"
              value={draft.joinMode}
              onChange={(joinMode) => set('joinMode', joinMode)}
              options={[
                { value: 'auto', label: 'Instant' },
                { value: 'apply', label: 'Applies' },
                { value: 'staff', label: 'Staff only' },
              ]}
              hint={
                draft.joinMode === 'auto'
                  ? 'Anyone who asks is a member immediately. Nothing waits for you.'
                  : draft.joinMode === 'staff'
                    ? 'Nobody can add themselves. Every member is one you added.'
                    : 'Applications arrive in the queue and stay out of the offer until decided.'
              }
            />

            {draft.joinMode === 'apply' ? (
              <EvidenceBuilder
                fields={draft.evidence}
                onChange={(evidence) => set('evidence', evidence)}
                error={errors.evidence ?? null}
                addLabel="Add a field"
              />
            ) : (
              <p className="muted" style={{ margin: 0, fontSize: 'var(--t-sm)', lineHeight: 1.5 }}>
                {draft.joinMode === 'auto'
                  ? 'An instant programme asks nothing — that is what makes it instant. Switch joining to “Applies” to collect evidence.'
                  : 'Staff add members by hand, so there is nothing to ask. Switch joining to “Applies” to collect evidence.'}
              </p>
            )}

            <AudiencePicker
              value={draft.audienceId}
              buckets={buckets}
              loadError={bucketsAsync.error}
              onChange={(audienceId) => set('audienceId', audienceId)}
            />

            <Checkbox
              label="Email the people this programme reaches"
              checked={draft.notifyEmail}
              onChange={(notifyEmail) => set('notifyEmail', notifyEmail)}
              hint={
                draft.audienceId === ''
                  ? 'Off, nobody is written to but whoever applies. On, the approved members get a letter — and so does everyone in a bucket, once one is picked above.'
                  : 'On, the letter goes to the approved members AND everyone matching the bucket above. Nothing is sent until you press send.'
              }
            />
            {draft.notifyEmail ? (
              <TextArea
                label="A line for the letter"
                rows={2}
                value={draft.letterNote}
                error={errors.letterNote ?? null}
                onChange={(e) => set('letterNote', e.target.value)}
                hint="Optional. The code, what it takes off and the day it stops working are already in the letter — this is the sentence on top of them. 500 characters."
              />
            ) : null}

            <SelectField
              label="May somebody who was refused apply again?"
              value={draft.reapplyPolicy}
              error={errors.cooldown ?? null}
              onChange={(e) => set('reapplyPolicy', e.target.value as PromotionReapplyPolicy)}
            >
              <option value="free">Always — apply as often as they like</option>
              <option value="cooldown_days">Only after a cooldown</option>
              <option value="final_until_reopened">No — until I reopen it</option>
            </SelectField>
            {draft.reapplyPolicy === 'cooldown_days' ? (
              <TextField
                label="Days before they may apply again"
                type="number"
                min={1}
                max={COOLDOWN_DAYS_MAX}
                step={1}
                value={draft.cooldown}
                error={errors.cooldown ?? null}
                onChange={(e) => set('cooldown', e.target.value)}
              />
            ) : null}

            <Advanced
              id="po-members-adv"
              sub="Give each member their own personal code, copied from another programme’s automatic offer."
              {...adv.members}
            >
              <SelectField
                label="Template for each member’s own code"
                value={draft.memberCodeTemplateId}
                onChange={(e) => set('memberCodeTemplateId', e.target.value)}
                hint="For affiliate programmes where every member gets a code of their own. Leave on “No personal codes” to hand out this programme’s own offer."
              >
                <option value="">No personal codes</option>
                {copySources
                  .filter((s) => s.code.id !== row.discountCodeId)
                  .map((s) => (
                    <option key={s.code.id} value={s.code.id}>
                      {s.code.code} — {codeWords(s.code)} · from {s.from}
                    </option>
                  ))}
              </SelectField>
              <p className="muted" style={{ margin: 0, fontSize: 'var(--t-sm)', lineHeight: 1.5 }}>
                Minting those codes is the affiliate work of the next phase; the column is
                editable now so a programme can be set up before it is switched on.
              </p>
            </Advanced>
          </Card>

          <Card title="Campaign letters">
            <p className="muted" style={{ margin: 0, fontSize: 'var(--t-md)', lineHeight: 1.55 }}>
              {row.notifyEmail ? (
                <>
                  Switched on. One letter per address goes to the approved members
                  {aimed === null
                    ? ', and to nobody else — no bucket is aimed at this programme'
                    : `, plus everyone matching ${aimed.name} (${aimed.memberCount.toLocaleString()} today)`}
                  .
                  {row.offerCode === null
                    ? ' There is no code attached, so there is nothing to send yet.'
                    : ` It prints ${row.offerCode} and the day it stops working, and it leaves through the mail queue rather than from this page.`}
                </>
              ) : (
                'Switched off. This programme can run a whole campaign without writing to anybody.'
              )}
            </p>
            <div>
              <Button
                tone="primary"
                busy={mailing}
                disabled={
                  saving ||
                  dirty ||
                  row.status === 'archived' ||
                  row.notifyEmail !== true ||
                  row.offerCode === null
                }
                onClick={() => void sendLetters()}
              >
                <Send aria-hidden="true" />
                Send the letters now
              </Button>
              {dirty ? (
                <span className="field__hint">
                  Save the programme first — the send reads the saved row, not the one on screen.
                </span>
              ) : null}
            </div>
            {letters ? (
              <Banner tone={letters.refused ? 'warn' : 'info'} title={letters.refused ? 'Nothing was queued' : 'Queued'}>
                {letterWords(letters)}
              </Banner>
            ) : null}
            {row.notifiedAt !== null ? (
              <p className="muted" style={{ margin: 0, fontSize: 'var(--t-sm)', lineHeight: 1.5 }}>
                Last queued {dateTime(row.notifiedAt)}. Sending again only writes to whoever arrived
                since — an address already queued is never sent twice.
              </p>
            ) : null}
          </Card>

          <Card title="The automatic offer">
            {!hasCode ? (
              <p className="muted" style={{ margin: 0, fontSize: 'var(--t-md)', lineHeight: 1.55 }}>
                This programme carries no discount — it credits rather than discounts.
                {row.rewardType === 'none'
                  ? ' And it promises no reward either, which makes it a list of people.'
                  : ''}
              </p>
            ) : codesAsync.loading && !code ? (
              <p className="muted" style={{ margin: 0 }}>Reading the offer…</p>
            ) : !code ? (
              <p className="muted" style={{ margin: 0, fontSize: 'var(--t-md)', lineHeight: 1.55 }}>
                Its code is no longer in the discount list, so its value can’t be shown or
                edited here. Nothing is broken: an order still resolves through it.
              </p>
            ) : (
              <>
                <p className="muted" style={{ margin: 0, fontSize: 'var(--t-md)', lineHeight: 1.55 }}>
                  <span className="mono">{code.code}</span> is applied automatically to a
                  member’s order — nobody can type it, and it does nothing for anybody off the
                  list. {code.redeemedCount === 0
                    ? 'Nobody has used it yet, so its value is still editable.'
                    : `It has been used on ${code.redeemedCount} order${code.redeemedCount === 1 ? '' : 's'}, so its value is now fixed.`}
                </p>
                {scopeNote(code) ? (
                  <p className="muted" style={{ margin: 0, fontSize: 'var(--t-sm)', lineHeight: 1.5 }}>
                    It only comes off <strong>{scopeNote(code)}</strong> — chosen when the offer
                    was created, and not something this screen can move.
                  </p>
                ) : null}

                {code.redeemedCount === 0 ? (
                  <>
                    <SelectField
                      label="What comes off"
                      value={draft.offerKind}
                      onChange={(e) => set('offerKind', e.target.value as Draft['offerKind'])}
                    >
                      <option value="percent">A percentage of the goods</option>
                      <option value="fixed_amount">A fixed amount</option>
                      <option value="free_shipping">Delivery, up to a cap</option>
                    </SelectField>
                    {draft.offerKind === 'percent' ? (
                      <TextField
                        label="Percentage"
                        type="number"
                        min={0.01}
                        max={100}
                        step={0.01}
                        value={draft.offerPercent}
                        error={errors.offerPercent ?? null}
                        onChange={(e) => set('offerPercent', e.target.value)}
                        hint={
                          parsePercentToBps(draft.offerPercent) !== null
                            ? `${money(100_000, draft.offerCurrency)} of goods pays ${money(100_000 - Math.round((100_000 * parsePercentToBps(draft.offerPercent)!) / 10_000), draft.offerCurrency)}.`
                            : undefined
                        }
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
                        label="Delivery cap"
                        currency={draft.offerCurrency}
                        value={draft.shippingCap}
                        error={errors.shippingCap ?? null}
                        onChange={(e) => set('shippingCap', e.target.value)}
                        hint="Leave empty for delivery of any size. A cap only limits the shipping line, never the goods."
                      />
                    ) : null}

                    <Advanced
                      id="po-offer-adv"
                      sub="The offer’s own dates and a use limit, separate from the programme’s."
                      {...adv.offer}
                    >
                      <div className="grid2">
                        <TextField
                          label="Offer starts"
                          type="datetime-local"
                          value={draft.offerStarts}
                          error={errors.offerStarts ?? null}
                          onChange={(e) => set('offerStarts', e.target.value)}
                        />
                        <TextField
                          label="Offer ends"
                          type="datetime-local"
                          value={draft.offerEnds}
                          error={errors.offerEnds ?? null}
                          onChange={(e) => set('offerEnds', e.target.value)}
                        />
                      </div>
                      <SelectField
                        label="Use limit"
                        value={draft.capped ? 'capped' : 'open'}
                        onChange={(e) => set('capped', e.target.value === 'capped')}
                        hint="Redemptions counted against the code itself, across every member."
                      >
                        <option value="open">No limit</option>
                        <option value="capped">Stop after a number of orders</option>
                      </SelectField>
                      {draft.capped ? (
                        <TextField
                          label="Orders"
                          type="number"
                          min={1}
                          step={1}
                          value={draft.maxRedemptions}
                          error={errors.maxRedemptions ?? null}
                          onChange={(e) => set('maxRedemptions', e.target.value)}
                        />
                      ) : null}
                      <p className="muted" style={{ margin: 0, fontSize: 'var(--t-sm)', lineHeight: 1.5 }}>
                An offer outside its own window gives a member nothing, even while the programme
                is live. Leave both empty unless the sale is genuinely dated.
              </p>
                    </Advanced>

                    <div className="po__apply">
                      <Button tone="critical" onClick={() => setDetach(true)}>
                        <Unlink aria-hidden="true" />
                        Switch this offer off
                      </Button>
                    </div>
                  </>
                ) : (
                  <dl className="po__proof">
                    <dt className="po__proof-key">Value</dt>
                    <dd className="po__proof-val">
                      {codeWords(code)}
                      {code.kind === 'percent' ? ' of the goods' : ''}
                    </dd>
                    {scopeNote(code) ? (
                      <>
                        <dt className="po__proof-key">Applies to</dt>
                        <dd className="po__proof-val">{scopeNote(code)}</dd>
                      </>
                    ) : null}
                    <dt className="po__proof-key">Window</dt>
                    <dd className="po__proof-val">
                      {code.startsAt ? dateTime(code.startsAt) : 'Now'} →{' '}
                      {code.endsAt ? dateTime(code.endsAt) : 'No end'}
                    </dd>
                    <dt className="po__proof-key">Limit</dt>
                    <dd className="po__proof-val">
                      {code.maxRedemptions
                        ? `${code.redeemedCount} of ${code.maxRedemptions} used`
                        : `${code.redeemedCount} used, no limit`}
                    </dd>
                  </dl>
                )}
              </>
            )}
          </Card>

          <Card title="Promised at creation">
            <dl className="po__proof">
              <dt className="po__proof-key">Key</dt>
              <dd className="po__proof-val">
                <span className="mono">{row.key}</span> — every grant and every report names this
                programme by it, so it never changes.
              </dd>
              <dt className="po__proof-key">Purpose</dt>
              <dd className="po__proof-val">
                {humanise(row.purpose)}
                {row.purpose === 'educator'
                  ? ' — an approved member here is what sets the storefront’s educator flag.'
                  : ''}
              </dd>
              <dt className="po__proof-key">Attribution</dt>
              <dd className="po__proof-val">
                {ATTRIBUTION_WORDS[row.attributionMode]} — part of the deal the first members read.
              </dd>
              <dt className="po__proof-key">Reward</dt>
              <dd className="po__proof-val">{rewardWords(row)}</dd>
            </dl>
            <p className="muted" style={{ margin: 0, fontSize: 'var(--t-sm)', lineHeight: 1.5 }}>
              To owe different money, archive this programme and create the next one from a
              template — the wizard starts from the numbers you already have, which is cheaper
              than an edit that would rewrite what people agreed to.
            </p>
          </Card>
        </div>

        <aside className="form2__side stack">
          <Card title="Running">
            <p className="muted" style={{ margin: 0, fontSize: 'var(--t-md)', lineHeight: 1.55 }}>
              <Badge tone={STATUS_TONE[row.status]}>{humanise(row.status)}</Badge>{' '}
              {row.status === 'active'
                ? startsAt !== null && startsAt > Date.now()
                  ? `Opens ${dateTime(startsAt)}.`
                  : endsAt !== null && endsAt < Date.now()
                    ? `Its window closed ${dateTime(endsAt)} — turn it off for good by archiving it.`
                    : 'Members get the offer on their next order.'
                : row.status === 'paused'
                  ? 'Nothing new is granted or discounted until you resume it.'
                  : row.status === 'draft'
                    ? 'Nothing happens on the storefront until it is turned on.'
                    : 'Read-only history now.'}
            </p>
            {TRANSITIONS[row.status].map((t) => (
              <Button
                key={t.to}
                tone={t.critical ? 'critical' : 'primary'}
                disabled={saving}
                onClick={() => void setStatus(t.to)}
              >
                {t.icon}
                {t.label}
              </Button>
            ))}
          </Card>

          <Card title="Numbers">
            <dl className="po__proof">
              <dt className="po__proof-key">Members</dt>
              <dd className="po__proof-val">{row.memberCount}</dd>
              <dt className="po__proof-key">Waiting</dt>
              <dd className="po__proof-val">{row.pendingCount}</dd>
              <dt className="po__proof-key">Aimed at</dt>
              <dd className="po__proof-val">
                {row.audienceId === null
                  ? 'Members only'
                  : (buckets.find((b) => b.id === row.audienceId)?.name ?? 'A deleted bucket')}
              </dd>
              <dt className="po__proof-key">Offer</dt>
              <dd className="po__proof-val">{row.offerCode ? <span className="mono">{row.offerCode}</span> : 'None'}</dd>
              <dt className="po__proof-key">Letters</dt>
              <dd className="po__proof-val">
                {row.notifyEmail
                  ? row.notifiedAt === null
                    ? 'On, not sent yet'
                    : `On, queued ${dateTime(row.notifiedAt)}`
                  : 'Off'}
              </dd>
              <dt className="po__proof-key">Redeemed</dt>
              <dd className="po__proof-val">{code ? code.redeemedCount : '—'}</dd>
              <dt className="po__proof-key">Created</dt>
              <dd className="po__proof-val">{dateTime(row.createdAt)}</dd>
              <dt className="po__proof-key">Revised</dt>
              <dd className="po__proof-val">
                #{row.revision} · last changed {dateTime(row.updatedAt)}
              </dd>
            </dl>
          </Card>
        </aside>
      </div>

      {detach ? (
        <Modal
          title="Switch this offer off?"
          onClose={() => setDetach(false)}
          footer={
            <>
              <Button onClick={() => setDetach(false)}>Keep it</Button>
              <Button tone="critical" busy={saving} onClick={() => void detachOffer()}>
                Switch it off
              </Button>
            </>
          }
        >
          <p style={{ fontSize: 'var(--t-md)', lineHeight: 1.55, margin: 0 }}>
            <span className="mono">{row.offerCode ?? normaliseKey(row.key)}</span> is disabled, not
            deleted — its redemption history stays readable and analytics keeps counting the orders
            it already touched. Members stay on the list, but their next order gets nothing off.
            {row.rewardType !== 'none'
              ? ' The reward still accrues, because that is what the members joined for.'
              : ''}
          </p>
        </Modal>
      ) : null}
    </div>
  );
}

const ATTRIBUTION_WORDS: Record<PromotionAttributionMode, string> = {
  code: 'An order is credited by the offer code',
  binding: 'An order is credited by a link tied to the member’s account',
  both: 'An order is credited by either the code or a bound account',
};

const LETTER_REFUSAL: Record<LetterRefusal, string> = {
  no_promotion: 'That programme is gone, so there is nothing to write.',
  letters_off: 'Letters are switched off for it. Tick the box above and save first.',
  no_code: 'No offer code is attached, so the letter would have nothing to print.',
  archived: 'An archived programme does not start a campaign.',
  nobody: 'Nobody is on the member list and nobody matches the bucket, so there is nobody to write to.',
};

function letterWords(r: LetterReport): string {
  if (r.refused) return LETTER_REFUSAL[r.refused];
  if (r.queued === 0) {
    return `Every one of the ${r.repeated} addresses already had a letter queued, so nothing new was written.`;
  }
  const bits = [
    `${r.queued} letter${r.queued === 1 ? '' : 's'} queued`,
    `${r.members} from the member list`,
    `${r.aimed} from the bucket`,
  ];
  if (r.repeated > 0) bits.push(`${r.repeated} already written to`);
  if (r.over > 0) bits.push(`${r.over} past the ${LETTER_CAP} cap, waiting for the next send`);
  return `${bits.join(', ')}.`;
}

/**
 * The aim picker, shared shape with `PromotionNew.tsx`'s Members step. Aim is not
 * permission: the member list answers "did we promise this person" and the bucket
 * answers "who is this campaign for", and checkout consults both
 * (`promotions/port.ts`: `EXISTS(grant) OR audienceMatch(...)`), so clearing or
 * setting this never touches anybody's approval.
 */
function AudiencePicker({
  value,
  buckets,
  loadError,
  onChange,
}: {
  value: string;
  buckets: Audience[];
  loadError: string | null;
  onChange: (next: string) => void;
}) {
  const aimed = value === '' ? null : buckets.find((b) => b.id === value) ?? null;
  return (
    <>
      <SelectField
        label="Who else gets it, without applying?"
        value={value}
        onChange={(e) => onChange(e.target.value)}
      >
        <option value="">Only the members — everyone must join first</option>
        {buckets.map((b) => (
          <option key={b.id} value={b.id}>
            {b.name} · {KIND_COPY[b.kind].label} · {b.memberCount.toLocaleString()}
            {b.promotionCount > 0
              ? ` · aimed by ${b.promotionCount} programme${b.promotionCount === 1 ? '' : 's'}`
              : ''}
          </option>
        ))}
        {value !== '' && aimed === null ? (
          <option value={value}>A bucket this page can’t name</option>
        ) : null}
      </SelectField>
      <span className="field__hint">
        {loadError
          ? 'The audience buckets didn’t load, so only “Only the members” can be picked.'
          : aimed === null
            ? value === ''
              ? 'Nobody outside the member list gets the offer automatically.'
              : 'Check the bucket still exists before you save — an aim at a deleted bucket discounts nobody.'
            : KIND_COPY[aimed.kind].help}
      </span>
      <div>
        <ButtonLink to="/content/audiences">
          <Users aria-hidden="true" />
          Name specific people instead
        </ButtonLink>
        <span className="field__hint">
          A bucket can also be a list you typed by hand — add the addresses there, then pick it here.
        </span>
      </div>
    </>
  );
}

/** The promise, in one sentence — read-only, because it is the thing members joined on. */
function rewardWords(row: Promotion): string {
  if (row.rewardType === 'none') return 'Nothing is owed to a member for an order.';
  const rate =
    row.rewardMode === 'percent_of_base'
      ? `${((row.rewardBps ?? 0) / 100).toFixed((row.rewardBps ?? 0) % 100 === 0 ? 0 : 2)}% of the goods total`
      : row.rewardType === 'points'
        ? `${row.rewardPoints ?? 0} SpoolPoints per order`
        : `${money(row.rewardMinor ?? 0, row.rewardCurrency ?? 'NGN')} per order`;
  const when =
    row.rewardTrigger === 'at_capture'
      ? 'when payment lands'
      : row.rewardTrigger === 'at_fulfillment_plus_days'
        ? `${row.rewardDelayDays ?? 0} days after delivery`
        : 'when the order is delivered';
  const pocket = row.rewardType === 'cash' ? 'accrues as cash' : 'pays in SpoolPoints';
  return `${rate}, ${when}, ${pocket}. A member’s own purchase never earns, and cash builds up in the wallet but is not settled until the payout work ships.`;
}

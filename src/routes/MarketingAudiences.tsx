import { useCallback, useEffect, useId, useState } from 'react';
import { Users } from 'lucide-react';
import { marketingApi, type Audience, type AudienceKind } from '../data/api-marketing';
import { ApiError, NotFoundError, OfflineError, StaleWriteError } from '../data/errors';
import { getSession } from '../data/session';
import { hasDomain } from '../../shared/roles';
import { useToast } from '../components/Toast';
import { ConfirmDialog } from '../components/Dialog';
import { Select } from '../components/ui/Select';
import { Skeleton } from '../components/ui/Feedback';
import { useDelayed } from '../components/ui/useDelayed';
import './marketing.css';

/**
 * Who sees it — the buckets a campaign can aim at.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * THE SCREEN EXISTS SO A NAME MEANS THE SAME THING TO TWO PEOPLE.
 *
 * A banner's `audience_id` is one column and the API's decision is one
 * function; neither of those needs a UI. What needs a UI is the moment an
 * operator types "Educators" into a picker and has to know whether that means
 * "people we have checked" or "people we have not". Only this screen can say
 * so, and only in words, because the kind is a string the server cannot
 * annotate after the fact. Hence `KIND_COPY`, and hence the help line rendered
 * UNDER the select rather than in a tooltip: a rule you have to hover to
 * understand is a rule you will pick wrong.
 *
 * THE MEMBER LIST IS ADDITIONS, NEVER A REPLACEMENT OF THE RULE, and the copy
 * says it. A bucket that reads "signed in, not an educator · 2 named people"
 * contains both, because the membership check ORs the two halves and a screen
 * that implied otherwise would have an operator adding a name in order to
 * EXCLUDE everybody else. That misunderstanding is the one this design invites,
 * so it is answered in the sentence rather than in a manual nobody reads.
 *
 * NOTHING IS DELETED QUIETLY. The dialog shows the banner count off the row it
 * already has rather than re-fetching it, because the count is a reason to
 * pause and not a precondition — the server's refusal is the authority, and a
 * stale number on screen has never once protected a row.
 *
 * THE GATE IS THE DOMAIN, NOT A ROLE NAME. Every route here is `requireAuth`
 * plus the `marketing` domain check (see `server/middleware/permissions.ts`),
 * so the client asks the same question the server asks instead of hard-coding
 * "owner". A writer sees no form and no delete for the same reason a writer
 * gets a 403 — and, like the Areas screen, cannot even read the list.
 * ═══════════════════════════════════════════════════════════════════════════
 */

/**
 * What each rule catches, in the operator's words, plus the label the picker
 * shows. Written as one `Record<AudienceKind, …>` rather than a help map beside
 * a separate option list so there is ONE thing to keep in step with the union:
 * a new kind added in `server/marketing/schema.ts` and `api-marketing.ts` is a
 * compile error here, which is the only reason the omission is safe.
 *
 * Every sentence is the membership check restated, not a paraphrase of it — the
 * two that look alike (`signed_in_not_educator`, `not_subscribed`) are the ones
 * where a wrong pick costs a campaign nobody sees.
 */
const KIND_COPY: Record<AudienceKind, { label: string; help: string }> = {
  everyone: {
    label: 'Everyone',
    help: 'Every visitor, signed in or not. The same as aiming at nothing, and reads clearer in a list.',
  },
  signed_in: {
    label: 'Signed in',
    help: 'Only visitors whose session resolves to a shop account. A guest browsing is not in it.',
  },
  signed_in_not_educator: {
    label: 'Signed in, not an educator',
    help: 'Signed in, and NOT yet marked as an educator. This is the offer-everybody-sees-but-them bucket: nobody is marked yet, so today it is every signed-in customer.',
  },
  subscribed: {
    label: 'Subscribed to email',
    help: 'Anyone holding a live newsletter subscription. The check needs an address to look up, so an account with none is not in it.',
  },
  not_subscribed: {
    label: 'Not subscribed',
    help: 'The opposite half, and the one that surprises people: a visitor with no address on file is NOT here either, because there is nothing to check. Signed in, no subscription, is the row this catches.',
  },
  has_basket: {
    label: 'Has an open basket',
    help: 'Anyone with a basket that is still open and holds at least one line. Empty baskets do not count.',
  },
  has_ordered: {
    label: 'Has ordered before',
    help: 'Anyone with at least one paid, fulfilled or partially refunded order — matched by account, or by an address that already appears on one.',
  },
};

/** Picker order is declaration order, which is why the map above reads easiest-first. */
const KIND_OPTIONS = (Object.keys(KIND_COPY) as AudienceKind[]).map((kind) => ({
  value: kind,
  label: KIND_COPY[kind].label,
}));

/** The column's `varchar(120)`, restated so a long name is refused before it is sent. */
const NAME_MAX = 120;

/** The server stores whatever is in the list; it never checks the SHAPE of an address. */
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

/**
 * One bucket's editor state. `members` is the RAW TEXTAREA STRING, not an array:
 * splitting on every keystroke makes it impossible to type the next address, so
 * the split happens at save time and the box holds what the operator typed.
 */
interface BucketDraft {
  name: string;
  kind: AudienceKind;
  members: string;
}

/** A refusal, and the box it belongs under. `null` is the whole form. */
interface Problem {
  field: string | null;
  message: string;
}

const BLANK: BucketDraft = { name: '', kind: 'everyone', members: '' };

/** Whitespace, commas and semicolons all separate addresses. Blanks drop out. */
function splitMembers(raw: string): string[] {
  return raw.split(/[\s,;]+/).filter((line) => line !== '');
}

function draftOf(row: Audience): BucketDraft {
  return { name: row.name, kind: row.kind, members: (row.members ?? []).join('\n') };
}

// ============================================================================
// THE FAILURES
// ============================================================================

/*
 * MODULE-LOCAL COPIES, on this section's own rule. `MarketingBanners.tsx` and
 * `MarketingRewards.tsx` each declare their own for the same reason: the shared
 * pair in `./marketing/queue-shared` speaks in the returns domain ("That return
 * no longer exists."), and a sentence naming the wrong object is worse than a
 * generic one because an operator will look for a return.
 */
function explainLoad(err: unknown, fallback = 'The buckets didn’t load.'): string {
  if (err instanceof OfflineError) return 'The request didn’t reach the server.';
  if (err instanceof NotFoundError) return 'This deployment has no audience routes yet.';
  if (err instanceof ApiError) {
    if (err.status === 403) return 'Your role can’t read audience buckets.';
    if (err.status >= 500) {
      return err.requestId === undefined
        ? 'Something went wrong on the server.'
        : `Something went wrong on the server — reference ${err.requestId}.`;
    }
  }
  return fallback;
}

/** A write's failures, minus the ones the catalogue says to render inline. */
function explainWrite(err: unknown): string {
  if (err instanceof OfflineError) return 'The request didn’t reach the server.';
  if (err instanceof NotFoundError) return 'That bucket no longer exists.';
  if (err instanceof ApiError) {
    if (err.status === 403) return 'Your role can’t change audience buckets.';
    if (err.status >= 500) {
      return err.requestId === undefined
        ? 'Something went wrong on the server.'
        : `Something went wrong on the server — reference ${err.requestId}.`;
    }
  }
  return 'That didn’t go through.';
}

/**
 * The bucket a 409 carried back, under its own key.
 *
 * Typed `Audience | null` and guarded on `revision` for the same reason the
 * banner screen is: `err.body` is `unknown`, and without the check an unrelated
 * object named `audience` in some other payload would be cast straight into
 * state and rendered as a row.
 */
function carried(err: unknown, key: string): Audience | null {
  if (!(err instanceof ApiError)) return null;
  const body = err.body;
  if (body === null || typeof body !== 'object') return null;
  const found = (body as Record<string, unknown>)[key];
  if (found === null || typeof found !== 'object') return null;
  return typeof (found as Audience).revision === 'number' ? (found as Audience) : null;
}

/**
 * A 400's copy, keyed by the field path the server named.
 *
 * `zodDetail` sends the dot path — `name`, `kind`, `members`, `members.2` — and
 * a message quoting `members.2` names no box on screen, so the path is cut to
 * its first segment below and the sentence is written for the label.
 */
const FIELD_MESSAGE: Record<string, string> = {
  name: `A bucket needs a name. ${NAME_MAX} characters at most.`,
  kind: 'That rule isn’t one this deployment knows.',
  members: 'Five hundred addresses is the most one bucket holds.',
};

const fieldMessage = (field: string): string =>
  FIELD_MESSAGE[field] ?? 'That value wasn’t accepted.';

const fieldOf = (detail: string): string => detail.split('.')[0];

export default function MarketingAudiences() {
  const { notify } = useToast();
  const uid = useId();
  const session = getSession();
  const can = session.status === 'authed' && hasDomain(session.user.role, 'marketing');

  const [rows, setRows] = useState<Audience[] | null>(null);
  const [loadProblem, setLoadProblem] = useState<string | null>(null);
  const [loading, setLoading] = useState(true);
  const showSkeletons = useDelayed(loading);

  /* Which bucket the right-hand column holds. `creating` is its own flag rather
     than `openId === 'new'` because the two states have different writes, and
     conflating them is how a create ends up patching whatever was open before. */
  const [openId, setOpenId] = useState<string | null>(null);
  const [creating, setCreating] = useState(false);
  const [detail, setDetail] = useState<Audience | null>(null);
  /* Bumped only by "Try again". The read itself is an effect, so a retry has to
     change something the effect depends on — clearing the message alone would
     leave it asleep on the same inputs. */
  const [reloadKey, setReloadKey] = useState(0);
  const [draft, setDraft] = useState<BucketDraft>(BLANK);
  const [problem, setProblem] = useState<Problem | null>(null);
  const [conflict, setConflict] = useState<Audience | null>(null);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [busy, setBusy] = useState(false);

  const load = useCallback((signal?: AbortSignal) => {
    setLoading(true);
    return marketingApi
      .listAudiences(signal)
      .then((next) => {
        if (signal?.aborted) return;
        setRows(next);
        setLoadProblem(null);
        setLoading(false);
      })
      .catch((err: unknown) => {
        if (signal?.aborted) return;
        setLoadProblem(explainLoad(err));
        setLoading(false);
      });
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    void load(ac.signal);
    return () => ac.abort();
  }, [load]);

  /*
   * THE SECOND READ, WHICH THE LIST MAKES NECESSARY. `listAudiences` sends every
   * bucket WITHOUT its addresses on purpose — a list carrying every address in
   * every bucket is a customer directory handed to a browser that will not show
   * it — so opening one row is the moment the members arrive.
   *
   * `getAudience` takes no signal (unlike the list call), hence the `stale`
   * flag: a fast row-to-row click must not let the slower response land last.
   * Every path out of the read writes state the render reads — a row, or the
   * message — so the panel below always has an owner: a form, a sentence, or a
   * request that is genuinely still in flight.
   */
  useEffect(() => {
    if (openId === null) return;
    /* A write hands back the whole row, so the bucket it just saved needs no
       re-read — this guard is what stops every Save from firing a second GET. */
    if (detail !== null && detail.id === openId) return;
    let stale = false;
    marketingApi
      .getAudience(openId)
      .then((row) => {
        if (stale) return;
        setDetail(row);
        setDraft(draftOf(row));
        setProblem(null);
        setConflict(null);
      })
      .catch((err: unknown) => {
        if (stale) return;
        /* A missing id is not a deployment without routes, and the two send an
           operator to completely different places, so this one is named. */
        setProblem({
          field: null,
          message:
            err instanceof NotFoundError
              ? 'That bucket no longer exists.'
              : explainLoad(err, 'That bucket didn’t load.'),
        });
      });
    return () => {
      stale = true;
    };
  }, [openId, detail, reloadKey]);

  function open(id: string): void {
    /*
     * CLEARED, NOT KEPT. Leaving the previous bucket in `detail` while the new
     * one loads would render a form full of A's name, A's rule and A's revision
     * under a row that says B — and Save would then CAS against A's revision,
     * which the server would happily accept, because A really is that stale.
     * The write is guarded by the row it holds, so the row it holds has to be
     * the one the operator chose.
     */
    setCreating(false);
    setDetail(null);
    setDraft(BLANK);
    setProblem(null);
    setConflict(null);
    setOpenId(id);
    /*
     * THE BUMP IS THE POINT. Clicking the row whose read just failed changes
     * none of the effect's other inputs — same `openId`, `detail` still null —
     * and an effect does not re-run on identical deps. Without this the panel
     * loses its "Try again" to the cleared message and gains nothing back: a
     * skeleton with no request underneath it, which is the exact failure the
     * panel was built to avoid.
     */
    setReloadKey((n) => n + 1);
  }

  function startCreate(): void {
    setOpenId(null);
    setDetail(null);
    setDraft(BLANK);
    setProblem(null);
    setConflict(null);
    setCreating(true);
  }

  function close(): void {
    setOpenId(null);
    setDetail(null);
    setCreating(false);
    setDraft(BLANK);
    setProblem(null);
    setConflict(null);
  }

  async function save(): Promise<void> {
    const name = draft.name.trim();
    if (name === '') {
      setProblem({ field: 'name', message: fieldMessage('name') });
      return;
    }
    const members = splitMembers(draft.members);
    setBusy(true);
    setProblem(null);
    try {
      if (creating || detail === null) {
        /*
         * NO `members` KEY AT ALL when the box is empty. Not a tidiness rule:
         * the route's `members` is optional, and sending `[]` on a create is an
         * assertion that this bucket was deliberately left nameless. Both are
         * true here, but only omitting the field says it.
         */
        const created = await marketingApi.createAudience(
          members.length === 0 ? { name, kind: draft.kind } : { name, kind: draft.kind, members },
        );
        setCreating(false);
        setDetail(created);
        setDraft(draftOf(created));
        setOpenId(created.id);
        await load();
        notify(`${created.name} created`);
      } else {
        /*
         * EVERY FIELD, INCLUDING THE EMPTY LIST — sent raw, the way a banner
         * patch is. `members: []` means "remove everybody", which is a real
         * edit; an empty-field pruner would turn the one change that clears the
         * list into a request that quietly does nothing.
         */
        const next = await marketingApi.patchAudience(detail.id, {
          expectedRevision: detail.revision,
          name,
          kind: draft.kind,
          members,
        });
        setDetail(next);
        setDraft(draftOf(next));
        setConflict(null);
        await load();
        notify('Bucket saved');
      }
    } catch (err) {
      const fresh = carried(err, 'audience');
      if (err instanceof StaleWriteError && fresh !== null) setConflict(fresh);
      else if (err instanceof ApiError && err.code === 'duplicate_audience') {
        setProblem({
          field: 'name',
          /* The index is on `lower(name)`, which is why two buckets that differ
             only in capitalisation are the same bucket to the server. */
          message: 'Another bucket already has that name. Names match without regard to capitals.',
        });
      } else if (err instanceof ApiError && err.status === 400 && err.detail !== undefined) {
        const field = fieldOf(err.detail);
        setProblem({
          field,
          /* `members.2` is a different refusal from `members`: the indexed path
             is zod's per-entry `max(320)`, the bare one is the repo's count
             cap. Folding both into the count sentence would tell somebody who
             pasted one bad address that they pasted five hundred. */
          message:
            err.detail.startsWith('members.')
              ? 'One of those addresses is too long — 320 characters each at most.'
              : fieldMessage(field),
        });
      } else if (err instanceof NotFoundError) {
        notify('That bucket is already gone.');
        close();
        await load();
      } else {
        setProblem({ field: null, message: explainWrite(err) });
      }
    } finally {
      setBusy(false);
    }
  }

  /**
   * One decision, one field: the CAS revision. Not the form's words — deleting
   * a bucket should never also save half-finished edits sitting in the boxes.
   */
  async function remove(): Promise<void> {
    if (detail === null) return;
    setBusy(true);
    try {
      await marketingApi.deleteAudience(detail.id, detail.revision);
      notify(`${detail.name} deleted`);
      close();
      await load();
    } catch (err) {
      const fresh = carried(err, 'audience');
      if (err instanceof StaleWriteError && fresh !== null) setConflict(fresh);
      else if (err instanceof ApiError && err.code === 'audience_in_use') {
        /* Narrowed rather than asserted, exactly as the Areas screen does for
           `area_in_use`: `body` is `unknown`, and the number is the message. */
        const payload = err.body as { banners?: unknown } | null;
        const banners = typeof payload?.banners === 'number' ? payload.banners : null;
        notify(
          banners === null
            ? 'Banners still aim at that bucket. Point them somewhere else first.'
            : `${banners} ${banners === 1 ? 'banner still aims' : 'banners still aim'} at ${detail.name}. It stays until every one of them points elsewhere.`,
          { tone: 'danger' },
        );
      } else if (err instanceof NotFoundError) {
        notify('That bucket is already gone.');
        close();
        await load();
      } else {
        notify(explainWrite(err), { tone: 'danger' });
      }
    } finally {
      setBusy(false);
      setConfirmDelete(false);
    }
  }

  const errorFor = (field: string): string | null =>
    problem !== null && problem.field === field ? problem.message : null;

  const suspects = splitMembers(draft.members).filter((line) => !EMAIL_RE.test(line));

  /* A row is chosen the moment it is clicked, which is not the moment its
     addresses arrive. The two panels are different on purpose: `editable` is the
     only one with a Save button, so a write can never run against a row the
     operator did not choose. */
  const chosen = creating || openId !== null;
  const editable = creating || detail !== null;

  return (
    <div className="mktscr">
      <header className="mktscr__head">
        <div className="mktscr__headrow">
          <div>
            <h1 className="mktscr__title">
              <Users className="mktdesk__flag" aria-hidden="true" /> Audiences
            </h1>
            <p className="mktscr__lede">
              Who a banner is allowed to show to. A bucket is a rule plus a list of named
              addresses, and the two are always joined with <em>or</em> — naming somebody adds
              them, it never narrows the rule.
            </p>
          </div>

          {can && (
            <div className="mktscr__headacts">
              <button
                type="button"
                className="btn btn--outline btn--sm"
                disabled={creating || busy}
                onClick={startCreate}
              >
                New bucket
              </button>
            </div>
          )}
        </div>
      </header>

      {loadProblem !== null && <p className="mktform__error">{loadProblem}</p>}
      {showSkeletons && rows === null && <Skeleton height="12rem" />}

      {rows !== null && (
        <div className="mktscr__body">
          <div className="mktgrid">
            {/* LEFT: the whole set, both counts, no pagination — a business has
                a handful of buckets and scrolling a short list beats paging
                through one you cannot see all of. */}
            <div className="mktgrid__col">
              <section className="mktpanel">
                <div className="mktpanel__head">
                  <div className="mktpanel__heading">
                    <h2 className="mktpanel__title">Buckets</h2>
                    <p className="mktpanel__sub">
                      {rows.length === 0
                        ? 'None yet'
                        : `${rows.length} ${rows.length === 1 ? 'bucket' : 'buckets'}`}
                    </p>
                  </div>
                </div>
                <div className="mktpanel__body mktpanel__body--flush">
                  {rows.length === 0 ? (
                    <p className="mkttable__empty">
                      Nothing here yet. A banner with no bucket aims at everyone, which is the
                      right default until you decide otherwise.
                    </p>
                  ) : (
                    <ul className="mktarea__list">
                      {rows.map((row) => (
                        <li className="mktarea__row" key={row.id}>
                          <span className="mktarea__name">
                            {row.name}
                            <span className="mkttable__sub">{KIND_COPY[row.kind].label}</span>
                          </span>
                          {/* BOTH COUNTS, ALWAYS — including the zeroes. The delete
                              guard's whole message is a number, and a row that
                              hides "0 banners" is a row where you cannot tell
                              "nothing aims at it" from "the server didn’t say". */}
                          <span className="mktarea__open">{row.memberCount} named</span>
                          <span className="mktarea__open">
                            {row.bannerCount} {row.bannerCount === 1 ? 'banner' : 'banners'}
                          </span>
                          {can && (
                            <button
                              type="button"
                              className="btn btn--ghost btn--sm"
                              /* No switching mid-write. A PATCH that lands after
                                 the operator has moved on would overwrite the
                                 new selection with the old row's saved values. */
                              disabled={busy}
                              onClick={() => open(row.id)}
                            >
                              {row.id === openId ? 'Open' : 'Edit'}
                            </button>
                          )}
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </section>
            </div>

            {/* RIGHT: one bucket, or the reason there isn’t one. */}
            <div className="mktgrid__col">
              {editable ? (
                <form
                  className="mktpanel"
                  onSubmit={(event) => {
                    event.preventDefault();
                    void save();
                  }}
                >
                  <div className="mktpanel__head">
                    <div className="mktpanel__heading">
                      <h2 className="mktpanel__title">
                        {creating ? 'New bucket' : (detail?.name ?? 'Bucket')}
                      </h2>
                      {detail !== null && (
                        <p className="mktpanel__sub">
                          Revision {detail.revision} ·{' '}
                          {detail.members?.length ?? detail.memberCount} named ·{' '}
                          {detail.bannerCount}{' '}
                          {detail.bannerCount === 1 ? 'banner' : 'banners'} aimed at it
                        </p>
                      )}
                    </div>
                  </div>

                  <div className="mktpanel__body">
                    {conflict !== null && (
                      <div className="notice notice--warn" role="alert">
                        <div>
                          Somebody else saved this bucket while the form was open — it is now{' '}
                          <strong>{conflict.name}</strong> under{' '}
                          <strong>{KIND_COPY[conflict.kind].label}</strong>. Nothing here was
                          written.
                        </div>
                        <div className="notice__actions">
                          <button
                            type="button"
                            className="btn btn--outline btn--sm"
                            onClick={() => {
                              // No second fetch: the 409 carried the whole row, addresses included.
                              setDetail(conflict);
                              setDraft(draftOf(conflict));
                              setConflict(null);
                              setProblem(null);
                            }}
                            disabled={busy}
                          >
                            Load theirs
                          </button>
                        </div>
                      </div>
                    )}

                    <div className="mktform">
                      <div className="mktform__field">
                        <label className="label" htmlFor={`${uid}-name`}>
                          Name
                        </label>
                        <input
                          id={`${uid}-name`}
                          className="input"
                          value={draft.name}
                          maxLength={NAME_MAX}
                          placeholder="Educators, not yet verified"
                          onChange={(event) => setDraft({ ...draft, name: event.target.value })}
                        />
                        {errorFor('name') ? (
                          <p className="mktform__error">{errorFor('name')}</p>
                        ) : (
                          <p className="mktform__hint">
                            The words a banner editor sees when choosing who to aim at. It has to be
                            readable a year from now.
                          </p>
                        )}
                      </div>

                      <div className="mktform__field">
                        <span className="label">Who the rule catches</span>
                        <Select
                          label="Who the rule catches"
                          value={draft.kind}
                          options={KIND_OPTIONS}
                          onChange={(kind) => setDraft({ ...draft, kind })}
                        />
                        {/* The screen's real work, and deliberately in the flow of
                            the form rather than in a title attribute. */}
                        {errorFor('kind') ? (
                          <p className="mktform__error">{errorFor('kind')}</p>
                        ) : (
                          <p className="mktform__hint">{KIND_COPY[draft.kind].help}</p>
                        )}
                        {/* The spec asked this screen for a "preview who's in it"
                            number. The wire has no such count — Task 6 shipped five
                            routes and none of them evaluates a rule against the
                            customer table — so the honest thing to do is say what
                            the two numbers on the row are NOT. */}
                        <p className="mktform__hint">
                          How many customers the rule catches is not counted here. Membership is
                          worked out per visitor when the storefront asks, so any figure on this
                          screen would be a guess about people who have not arrived yet.
                        </p>
                      </div>

                      <div className="mktform__field">
                        <label className="label" htmlFor={`${uid}-members`}>
                          Named addresses
                        </label>
                        <textarea
                          id={`${uid}-members`}
                          className="input"
                          rows={5}
                          value={draft.members}
                          placeholder={'one@example.ng\nanother@example.ng'}
                          onChange={(event) => setDraft({ ...draft, members: event.target.value })}
                        />
                        <p className="mktform__hint">
                          One address per line — commas and semicolons work too. These people are in
                          the bucket whatever the rule above says, so a name here can only ever add.
                        </p>
                        {errorFor('members') && (
                          <p className="mktform__error">{errorFor('members')}</p>
                        )}
                        {/* Non-blocking, and honest about why it is only a warning:
                            the column accepts any string, so a typo is stored
                            rather than refused and will never match a customer. */}
                        {suspects.length > 0 && (
                          <p className="mktform__hint">
                            {suspects.length}{' '}
                            {suspects.length === 1
                              ? 'entry doesn’t look like an address'
                              : 'entries don’t look like addresses'}
                            . The server stores what you type, so a misspelling sits here quietly
                            and matches nobody.
                          </p>
                        )}
                      </div>

                      <div className="mktform__actions">
                        <button type="submit" className="btn btn--primary" disabled={busy}>
                          {creating ? 'Create bucket' : 'Save bucket'}
                        </button>
                        <button
                          type="button"
                          className="btn btn--ghost"
                          disabled={busy}
                          onClick={close}
                        >
                          Cancel
                        </button>
                        {/* ABSENT, NOT DISABLED, for a role the route would refuse —
                            the section's own rule, and the reason the gate above asks
                            the server's question instead of naming a role. */}
                        {!creating && can && detail !== null && (
                          <button
                            type="button"
                            className="btn btn--ghost"
                            disabled={busy}
                            onClick={() => setConfirmDelete(true)}
                          >
                            Delete bucket…
                          </button>
                        )}
                      </div>

                      {problem !== null && problem.field === null && (
                        <p className="mktform__error" role="alert">
                          {problem.message}
                        </p>
                      )}
                    </div>
                  </div>
                </form>
              ) : chosen ? (
                /*
                 * Clicked, not yet arrived. Either the addresses are on their way
                 * (skeletons) or the read failed (the sentence, and a way to ask
                 * again) — and in neither case is there a Save button, because a
                 * writable form needs the row it is writing.
                 */
                <section className="mktpanel">
                  <div className="mktpanel__head">
                    <h2 className="mktpanel__title">Bucket</h2>
                  </div>
                  <div className="mktpanel__body">
                    {problem !== null ? (
                      <>
                        <p className="mktform__error" role="alert">
                          {problem.message}
                        </p>
                        <div className="mktform__actions">
                          <button
                            type="button"
                            className="btn btn--outline btn--sm"
                            onClick={() => {
                              setProblem(null);
                              setReloadKey((n) => n + 1);
                            }}
                          >
                            Try again
                          </button>
                          <button
                            type="button"
                            className="btn btn--ghost btn--sm"
                            onClick={close}
                          >
                            Close
                          </button>
                        </div>
                      </>
                    ) : (
                      <div className="mktform__field" aria-hidden="true">
                        <Skeleton height={20} width="45%" />
                        <Skeleton height={20} width="60%" />
                        <Skeleton height={64} />
                      </div>
                    )}
                  </div>
                </section>
              ) : (
                <section className="mktpanel">
                  <div className="mktpanel__head">
                    <h2 className="mktpanel__title">Nothing open</h2>
                  </div>
                  <div className="mktpanel__body">
                    <p className="mktpanel__note">
                      {can
                        ? 'Pick a bucket on the left to change its rule or its people, or start a new one. Nothing on the site moves from this screen — a banner decides who sees it.'
                        : 'Audience buckets are read-only for your role. Editing them belongs to whoever holds the marketing permission.'}
                    </p>
                  </div>
                </section>
              )}
            </div>
          </div>
        </div>
      )}

      {detail !== null && (
        <ConfirmDialog
          open={confirmDelete}
          onClose={() => setConfirmDelete(false)}
          onConfirm={() => void remove()}
          sheet
          danger
          title={`Delete ${detail.name}?`}
          description={
            detail.bannerCount > 0
              ? /* The count comes off the row this screen already holds. It is a
                   reason to pause, not a gate: if it is out of date, the refusal
                   still arrives and says the true number. */
                `${detail.bannerCount} ${detail.bannerCount === 1 ? 'banner aims' : 'banners aim'} at this bucket. Deleting it will be refused until every one of them points somewhere else, and nothing here goes with it.`
              : 'No banner aims at this bucket, so nothing on the site changes. The named addresses go with it.'
          }
          confirmLabel="Delete it"
          dismissLabel="Keep the bucket"
        />
      )}
    </div>
  );
}

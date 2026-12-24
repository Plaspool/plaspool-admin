import { useMemo, useState, type ReactNode } from 'react';
import { useParams } from 'react-router-dom';
import { Ban, Check, MessageSquarePlus, Plus, RotateCcw, Search, ThumbsDown, Users } from 'lucide-react';
import { ApiError } from '../../data/errors';
import {
  promotionsApi,
  type GrantDecision,
  type PromotionEvent,
  type PromotionGrant,
  type PromotionGrantStatus,
} from '../data/promotions';
import { useAsync } from '../lib/useAsync';
import { dateTime, humanise } from '../lib/format';
import { PageHeader } from '../ui/Page';
import { Badge, Banner, Button, EmptyState, Loading } from '../ui/primitives';
import { Card } from '../ui/Card';
import { Modal } from '../ui/Modal';
import { Menu, MenuItem } from '../ui/Menu';
import { TextArea, TextField } from '../ui/Field';
import { useToast } from '../ui/Toast';

/**
 * MEMBERS & APPLICATIONS — `/promotions/:id/members`.
 *
 * ── A QUEUE OF PEOPLE, NOT A TABLE OF RECORDS ───────────────────────────────
 * This screen is deliberately not a `DataTable`. An application is a handful of
 * answers that have to be READ before a button can be pressed, and a table row is a
 * shape that pushes free text into one ellipsised cell. So each applicant is a card
 * with their evidence inline and their decisions underneath it — the decision always
 * sits below the thing it was made from, never in a trailing column that a phone
 * drops off the bottom anyway.
 *
 * ── ONE FETCH, FILTERED HERE ────────────────────────────────────────────────
 * `GET /grants` accepts a `status`, and it is unused. A programme's membership is
 * tens of rows, and fetching the whole set once is what lets the tabs carry honest
 * counts — "Pending 3" needs the other 41 rows to know there are 41. Switching a tab
 * then costs nothing, and a reload after a decision refreshes the person rather than
 * the tab they happened to be on: an approved application leaves the pending list,
 * which is visible behaviour that would be invisible if each tab were its own
 * request.
 *
 * ── WHY EVERY DECISION IS CAS ───────────────────────────────────────────────
 * `decide` sends the row's `expectedRevision`. Two staff reviewing the same
 * application is the normal case here, not a corner: the second one gets a 409 whose
 * body is the grant as stored now, so this screen re-reads the list and shows them the
 * decision that was actually made rather than letting them approve over it. Approving
 * twice is harmless; revoking after a colleague approved is not, and that is the one
 * the revision catches.
 *
 * ── WHY ONLY APPROVE IS INSTANT ─────────────────────────────────────────────
 * Reject and revoke make you type a reason first, because those are the decisions an
 * applicant will reasonably ask about later and an audit trail whose only record is a
 * timestamp is not an answer. Approve has no modal: it is the happy path, asked for
 * dozens of times, and "approved by the owner on this date" is already a complete
 * sentence. Reinstate asks for a note but accepts none — putting somebody back is
 * usually correcting your own earlier call, and there is nothing to justify.
 */

type Tab = PromotionGrantStatus | 'all';

const TABS: { value: Tab; label: string }[] = [
  { value: 'all', label: 'Everyone' },
  { value: 'pending', label: 'Pending' },
  { value: 'approved', label: 'Approved' },
  { value: 'rejected', label: 'Rejected' },
  { value: 'suspended', label: 'Suspended' },
];

const STATUS_TONE: Record<PromotionGrantStatus, 'ok' | 'warn' | 'critical' | 'info'> = {
  pending: 'warn',
  approved: 'ok',
  rejected: 'critical',
  suspended: 'info',
};

/** Legal from each stored status, mirroring `repo.ts#DECISIONS` exactly. */
const PRIMARY: Record<PromotionGrantStatus, { decision: GrantDecision; label: string; icon: ReactNode }[]> = {
  pending: [
    { decision: 'approve', label: 'Approve', icon: <Check aria-hidden="true" /> },
    { decision: 'reject', label: 'Reject', icon: <ThumbsDown aria-hidden="true" /> },
  ],
  approved: [{ decision: 'revoke', label: 'Revoke', icon: <Ban aria-hidden="true" /> }],
  // `approve.from` includes `rejected`: a school that turns up with proof six weeks
  // later should not have to file a second application for the same thing.
  rejected: [{ decision: 'approve', label: 'Approve after all', icon: <Check aria-hidden="true" /> }],
  suspended: [{ decision: 'reinstate', label: 'Reinstate', icon: <RotateCcw aria-hidden="true" /> }],
};

/**
 * The transition that is legal but rare enough not to deserve a button beside the
 * obvious one. `revoke` is allowed on a `pending` row and means something different
 * from `reject` there: reject leaves the door open under the programme's reapply
 * policy, revoke closes it. `DECISIONS` allows both, so the screen shows both — the
 * rarer one just waits in the menu.
 */
const SECONDARY: Record<PromotionGrantStatus, { decision: GrantDecision; label: string }[]> = {
  pending: [{ decision: 'revoke', label: 'Block them instead of rejecting' }],
  approved: [],
  rejected: [],
  suspended: [],
};

const DECISION_COPY: Record<GrantDecision, { title: string; body: string; confirm: string }> = {
  approve: { title: 'Approve this application', body: '', confirm: 'Approve' },
  reject: {
    title: 'Reject this application',
    body: 'They get nothing off, and they may apply again once the programme’s reapply policy allows it. Write the reason — it is the only record of why, and it is what an answer to them has to be based on.',
    confirm: 'Reject',
  },
  revoke: {
    title: 'Revoke this membership',
    body: 'The discount stops on their next order. Anything already earned on past orders is still owed to them and stays in the ledger — revoking a membership is not cancelling a debt. They cannot reapply until you reinstate them.',
    confirm: 'Revoke',
  },
  reinstate: {
    title: 'Reinstate this membership',
    body: 'They are a member again and the offer applies automatically from their next order. Rewards earned while they were suspended are untouched.',
    confirm: 'Reinstate',
  },
};

/** Only a decision AGAINST someone has to say why. */
const NEEDS_REASON = new Set<GrantDecision>(['reject', 'revoke']);

/** What the dialog is for. A note and a decision are two different writes and the
 *  modal says which one the button does, rather than inferring it from a field. */
type Ask = { grant: PromotionGrant; mode: 'decide'; decision: GrantDecision } | { grant: PromotionGrant; mode: 'note' };

export default function PromotionMembers() {
  const { id = '' } = useParams<{ id: string }>();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('all');
  const [search, setSearch] = useState('');
  const [busyEmail, setBusyEmail] = useState<string | null>(null);
  const [conflict, setConflict] = useState<string | null>(null);
  const [ask, setAsk] = useState<Ask | null>(null);
  const [note, setNote] = useState('');
  const [adding, setAdding] = useState(false);
  const [member, setMember] = useState({ email: '', note: '', answers: {} as Record<string, string> });

  const promotionAsync = useAsync((signal) => promotionsApi.get(id, signal), [id]);
  const grantsAsync = useAsync((signal) => promotionsApi.grants(id, undefined, signal), [id]);
  const eventsAsync = useAsync((signal) => promotionsApi.events(id, undefined, signal), [id]);
  const promotion = promotionAsync.data;
  const grants = grantsAsync.data ?? [];

  const counts = useMemo(() => {
    const out: Record<Tab, number> = { all: grants.length, pending: 0, approved: 0, rejected: 0, suspended: 0 };
    for (const g of grants) out[g.status] += 1;
    return out;
  }, [grants]);

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return grants.filter((g) => {
      if (tab !== 'all' && g.status !== tab) return false;
      return q === '' || g.customerEmail.includes(q);
    });
  }, [grants, tab, search]);

  function closeAsk() {
    setAsk(null);
    setNote('');
  }

  function refresh() {
    grantsAsync.reload();
    promotionAsync.reload();
    eventsAsync.reload();
  }

  async function decide(grant: PromotionGrant, decision: GrantDecision, why: string | null) {
    setBusyEmail(grant.customerEmail);
    setConflict(null);
    try {
      await promotionsApi.decide(id, grant.customerEmail, {
        decision,
        note: why ?? undefined,
        expectedRevision: grant.revision,
      });
      toast.show(`${grant.customerEmail} — ${decision === 'revoke' ? 'revoked' : `${decision}d`}`);
      closeAsk();
      refresh();
    } catch (cause) {
      closeAsk();
      if (cause instanceof ApiError && cause.status === 409) {
        // The re-read IS the recovery. The server sent back the row as stored, and
        // showing it is cheaper and more trustworthy than patching this list by hand.
        setConflict(grant.customerEmail);
        refresh();
      } else {
        toast.show(cause instanceof Error && cause.message ? cause.message : 'That decision did not save.', 'critical');
      }
    } finally {
      setBusyEmail(null);
    }
  }

  function press(grant: PromotionGrant, decision: GrantDecision) {
    if (NEEDS_REASON.has(decision)) setAsk({ grant, mode: 'decide', decision });
    else void decide(grant, decision, null);
  }

  async function addMember() {
    const email = member.email.trim();
    if (email === '') return;
    setBusyEmail(email);
    try {
      // Blanks are dropped rather than sent: the server stores answers as a map of
      // what was actually given, and `''` under a question reads back as an answer.
      const answers = Object.fromEntries(
        Object.entries(member.answers).filter(([, value]) => value.trim() !== ''),
      );
      await promotionsApi.addMember(id, {
        email,
        evidence: answers,
        note: member.note.trim() === '' ? undefined : member.note.trim(),
      });
      toast.show(`${email} added as a member`);
      setAdding(false);
      setMember({ email: '', note: '', answers: {} });
      setTab('approved');
      refresh();
    } catch (cause) {
      toast.show(cause instanceof Error && cause.message ? cause.message : 'Could not add that person.', 'critical');
    } finally {
      setBusyEmail(null);
    }
  }

  async function addNote(grant: PromotionGrant, text: string) {
    setBusyEmail(grant.customerEmail);
    try {
      await promotionsApi.note(id, grant.customerEmail, text);
      toast.show('Note added');
      closeAsk();
      refresh();
    } catch (cause) {
      toast.show(cause instanceof Error && cause.message ? cause.message : 'That note did not save.', 'critical');
    } finally {
      setBusyEmail(null);
    }
  }

  if (promotionAsync.error) {
    return (
      <div className="page">
        <Banner tone="critical" title="Couldn’t load this programme">
          {promotionAsync.error}
        </Banner>
      </div>
    );
  }
  if (!promotion) return <div className="page" />;

  /* Archived is the only status that hides the form. `promotionIsOpen` also refuses an
     add against a paused programme or one outside its window, and that refusal arrives
     as `application_closed` in the toast — showing the form anyway is the honest
     version, because a draft you are still assembling needs members in it before it can
     go live at all. */
  const canAdd = promotion.status !== 'archived';
  const questions = promotion.evidenceFields;
  const askCopy = ask?.mode === 'decide' ? DECISION_COPY[ask.decision] : null;

  return (
    <div className="page">
      <PageHeader
        icon={<Users />}
        title="Members & applications"
        titleBadge={counts.pending > 0 ? <Badge tone="warn">{counts.pending} waiting</Badge> : undefined}
        subtitle={
          <>
            Everyone in <strong>{promotion.name}</strong>, with the paperwork their application
            arrived with.{' '}
            {promotion.joinMode === 'apply'
              ? 'New applications land here as pending and stay out of the offer until you decide.'
              : promotion.joinMode === 'auto'
                ? 'Joining is instant, so these people were approved the moment they asked.'
                : 'Only staff add people here, so nothing arrives on its own.'}
          </>
        }
        backTo={`/promotions/${promotion.id}`}
        backLabel={promotion.name}
        actions={
          canAdd ? (
            <Button tone="primary" onClick={() => setAdding((v) => !v)}>
              <Plus aria-hidden="true" />
              Add a member
            </Button>
          ) : undefined
        }
      />

      {promotion.status === 'archived' ? (
        <Banner tone="warn" title="This programme is archived">
          The decisions below still work — people are already in it and some of them are owed
          money. What cannot happen is admitting anyone new.
        </Banner>
      ) : null}

      {conflict ? (
        <Banner tone="warn" title={`Someone else changed ${conflict} first`}>
          The list now shows what is stored. Read their decision before making another one.
        </Banner>
      ) : null}

      {grantsAsync.error ? (
        <Banner tone="critical" title="Couldn’t load the applications">
          {grantsAsync.error}
        </Banner>
      ) : null}

      <div className="form2">
        <div className="form2__main">
          {adding && canAdd ? (
            <Card title="Add someone directly">
              <p className="muted" style={{ margin: 0, fontSize: 'var(--t-md)', lineHeight: 1.55 }}>
                A member you add here is <strong>approved immediately</strong> — they never
                enter the pending queue, because there is no application to review.
                {promotion.offerCode
                  ? ` Their ${promotion.offerCode} applies automatically from the next order they place.`
                  : ' This programme gives no discount of its own, so adding them only opens the reward.'}
              </p>
              <TextField
                label="Email address"
                type="email"
                autoComplete="off"
                placeholder="teacher@school.example"
                value={member.email}
                onChange={(e) => setMember((m) => ({ ...m, email: e.target.value }))}
                hint="Exactly as it is on their customer account — a grant matches an order by this address."
              />
              {questions.map((q) => (
                <TextField
                  key={q.key}
                  label={q.label}
                  type={q.kind === 'email' ? 'email' : q.kind === 'link' ? 'url' : 'text'}
                  placeholder={q.required ? 'Required of applicants, optional for staff' : 'Optional'}
                  value={member.answers[q.key] ?? ''}
                  onChange={(e) =>
                    setMember((m) => ({ ...m, answers: { ...m.answers, [q.key]: e.target.value } }))
                  }
                />
              ))}
              <TextArea
                label="Why are you adding them?"
                rows={2}
                value={member.note}
                onChange={(e) => setMember((m) => ({ ...m, note: e.target.value }))}
                hint="Goes in the programme’s history, not to the customer. Worth filling in whenever the person did not apply themselves."
              />
              <div className="po__apply">
                <Button
                  tone="primary"
                  busy={busyEmail !== null}
                  disabled={member.email.trim() === ''}
                  onClick={() => void addMember()}
                >
                  Add member
                </Button>
                <Button onClick={() => setAdding(false)}>Cancel</Button>
              </div>
            </Card>
          ) : null}

          <div className="tcard">
            <div className="ttabs" role="tablist">
              {TABS.map((t) => (
                <button
                  key={t.value}
                  type="button"
                  role="tab"
                  className="ttab"
                  aria-selected={tab === t.value}
                  onClick={() => setTab(t.value)}
                >
                  {t.label}
                  <span className="po__gcount">{counts[t.value]}</span>
                </button>
              ))}
            </div>
            <div className="po__queue-body">
              <div className="tfilter__search">
                <Search aria-hidden="true" />
                <input
                  className="input"
                  type="search"
                  aria-label="Search by email address"
                  placeholder="Find an address"
                  value={search}
                  onChange={(e) => setSearch(e.target.value)}
                />
              </div>

              {grantsAsync.loading ? (
                <Loading what="applications" />
              ) : rows.length === 0 ? (
                <EmptyState
                  icon={<Users />}
                  title={grants.length === 0 ? 'Nobody has joined yet' : 'Nothing in this tab'}
                  body={
                    grants.length === 0
                      ? 'People get here by applying on the storefront, or you can add them yourself.'
                      : 'Another tab may hold them — deciding a person moves them out of the list you were looking at.'
                  }
                  actions={
                    grants.length === 0 ? (
                      canAdd ? (
                        <Button onClick={() => setAdding(true)}>Add a member</Button>
                      ) : undefined
                    ) : search ? (
                      <Button onClick={() => setSearch('')}>Clear the search</Button>
                    ) : undefined
                  }
                />
              ) : (
                <ul className="po__queue">
                  {rows.map((g) => (
                    <li className="po__gcard" key={g.customerEmail}>
                      <div className="po__gcard-head">
                        <span>
                          <span className="po__gmail">{g.customerEmail}</span>
                          <span className="po__gsub">
                            {g.source === 'admin' ? 'Added by staff' : 'Applied'} · {dateTime(g.createdAt)}
                            {g.decidedAt ? ` · decided ${dateTime(g.decidedAt)}` : ''}
                          </span>
                        </span>
                        <Badge tone={STATUS_TONE[g.status]}>{humanise(g.status)}</Badge>
                      </div>

                      {Object.keys(g.evidence).length > 0 ? (
                        <ul className="po__proof">
                          {Object.entries(g.evidence).map(([key, value]) => (
                            <li key={key}>
                              <span className="po__proof-key">
                                {questions.find((q) => q.key === key)?.label ?? key}
                              </span>
                              {/* Deliberately not an `<a>`: the value is a string a stranger
                                  typed, and rendering it as a link hands them a click target
                                  inside the admin. Read it, then decide. */}
                              <span className="po__proof-val">{value}</span>
                            </li>
                          ))}
                        </ul>
                      ) : questions.length > 0 ? (
                        <p className="po__gsub" style={{ marginTop: 'var(--s2)' }}>
                          No answers attached —{' '}
                          {g.source === 'admin'
                            ? 'added without them.'
                            : 'they applied before these questions existed.'}
                        </p>
                      ) : null}

                      {g.decisionNote ? (
                        <p className="po__gsub" style={{ marginTop: 'var(--s2)' }}>
                          <strong>Decision note:</strong> {g.decisionNote}
                        </p>
                      ) : null}

                      <div className="po__apply">
                        {PRIMARY[g.status].map((a) => (
                          <Button
                            key={a.decision}
                            tone={a.decision === 'approve' ? 'primary' : a.decision === 'revoke' ? 'critical' : 'default'}
                            disabled={busyEmail === g.customerEmail}
                            onClick={() => press(g, a.decision)}
                          >
                            {a.icon}
                            {a.label}
                          </Button>
                        ))}
                        <Menu tone="plain" label="⋯">
                          {(close) => (
                            <>
                              {SECONDARY[g.status].map((a) => (
                                <MenuItem
                                  key={a.decision}
                                  critical
                                  icon={<Ban aria-hidden="true" />}
                                  onSelect={() => {
                                    close();
                                    setNote('');
                                    setAsk({ grant: g, mode: 'decide', decision: a.decision });
                                  }}
                                >
                                  {a.label}
                                </MenuItem>
                              ))}
                              <MenuItem
                                icon={<MessageSquarePlus aria-hidden="true" />}
                                onSelect={() => {
                                  close();
                                  setNote('');
                                  setAsk({ grant: g, mode: 'note' });
                                }}
                              >
                                Add a note without deciding
                              </MenuItem>
                            </>
                          )}
                        </Menu>
                      </div>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        </div>

        <aside className="form2__side">
          <Card title="What membership means here">
            <ul className="po__log">
              <li>
                <p className="po__log-body" style={{ margin: 0 }}>
                  <strong>Offer.</strong>{' '}
                  {promotion.offerCode
                    ? `${promotion.offerCode} is applied to their order automatically — nobody types anything, and the code does nothing for anyone off this list.`
                    : 'This programme carries no discount of its own; it credits rather than discounts.'}
                </p>
              </li>
              <li>
                <p className="po__log-body" style={{ margin: 0 }}>
                  <strong>Reward.</strong>{' '}
                  {promotion.rewardType === 'none'
                    ? 'Nothing is owed to a member for placing an order.'
                    : `Approved members earn on their own orders once ${
                        promotion.rewardTrigger === 'at_capture'
                          ? 'payment lands'
                          : promotion.rewardTrigger === 'at_fulfillment_plus_days'
                            ? `the order has been delivered ${promotion.rewardDelayDays ?? 0} days`
                            : 'the order is delivered'
                      }. A revoked membership is still paid what it earned before.`}
                </p>
              </li>
              <li>
                <p className="po__log-body" style={{ margin: 0 }}>
                  <strong>Reapplying.</strong>{' '}
                  {promotion.reapplyPolicy === 'free'
                    ? 'Anyone rejected may apply again straight away.'
                    : promotion.reapplyPolicy === 'cooldown_days'
                      ? `Anyone rejected must wait ${promotion.reapplyCooldownDays ?? 0} days before applying again.`
                      : 'Once rejected, they cannot apply again until you change the policy on the programme page.'}
                </p>
              </li>
            </ul>
          </Card>

          <Card title="Recent activity">
            {eventsAsync.loading ? (
              <Loading what="history" />
            ) : (eventsAsync.data ?? []).length === 0 ? (
              <p className="muted" style={{ margin: 0, fontSize: 'var(--t-md)' }}>
                Nothing has happened on this programme yet.
              </p>
            ) : (
              <ul className="po__log">
                {(eventsAsync.data ?? []).slice(0, 12).map((e: PromotionEvent) => (
                  <li key={e.id}>
                    <div className="po__log-head">
                      <span className="po__log-type">{humanise(e.type)}</span>
                      <span className="po__log-when">{dateTime(e.occurredAt)}</span>
                    </div>
                    <p className="po__log-body">
                      {e.customerEmail ? <span className="mono">{e.customerEmail}</span> : 'the programme'}
                      {e.note ? ` — ${e.note}` : ''}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </Card>
        </aside>
      </div>

      {ask && askCopy ? (
        <Modal
          title={ask.mode === 'note' ? 'Add a note' : askCopy.title}
          onClose={closeAsk}
          footer={
            <>
              <Button onClick={closeAsk}>Cancel</Button>
              <Button
                tone={ask.mode === 'decide' && ask.decision === 'revoke' ? 'critical' : 'primary'}
                busy={busyEmail === ask.grant.customerEmail}
                disabled={
                  (ask.mode === 'note' || NEEDS_REASON.has(ask.decision)) && note.trim() === ''
                }
                onClick={() =>
                  ask.mode === 'note'
                    ? void addNote(ask.grant, note.trim())
                    : void decide(ask.grant, ask.decision, note.trim() === '' ? null : note.trim())
                }
              >
                {ask.mode === 'note' ? 'Add note' : askCopy.confirm}
              </Button>
            </>
          }
        >
          <p style={{ fontSize: 'var(--t-md)', lineHeight: 1.55, marginTop: 0 }}>
            {ask.mode === 'note'
              ? `Nothing about ${ask.grant.customerEmail} changes. This only joins the history — the right box for “emailed the school, waiting for a reply”.`
              : askCopy.body}
          </p>
          <p className="po__gsub" style={{ margin: '0 0 var(--s3)' }}>{ask.grant.customerEmail}</p>
          <TextArea
            label="Note"
            rows={3}
            value={note}
            autoFocus
            onChange={(e) => setNote(e.target.value)}
            hint={
              ask.mode === 'decide' && NEEDS_REASON.has(ask.decision)
                ? 'Required. Who it is, what they showed you, what you told them. 2,000 characters.'
                : 'Optional. 2,000 characters.'
            }
          />
        </Modal>
      ) : null}
    </div>
  );
}

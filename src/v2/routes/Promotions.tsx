import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Archive,
  ChevronRight,
  GraduationCap,
  Megaphone,
  Pause,
  Play,
  Sprout,
  TicketPercent,
  Users,
} from 'lucide-react';
import { patchPolicy, promotionsApi, type Promotion, type PromotionStatus } from '../data/promotions';
import { serverWords } from '../../data/errors';
import { useAsync } from '../lib/useAsync';
import { money, shortDate } from '../lib/format';
import { AnalyticsBar, AnalyticsMenuItem, PageHeader, useAnalyticsBar, type Metric } from '../ui/Page';
import { Badge, Banner, Button, EmptyState } from '../ui/primitives';
import { CouponArt } from '../ui/illustrations';
import { DataTable, IdCell, type Column } from '../ui/DataTable';
import { Menu, MenuItem } from '../ui/Menu';
import { useToast } from '../ui/Toast';

/**
 * PROMOTIONS — the programmes, as opposed to the codes.
 *
 * A DISCOUNT IS A STRING A SHOPPER TYPES. A PROMOTION IS A PROMISE MADE TO A NAMED
 * LIST OF PEOPLE: an offer that is applied without anybody typing, a membership with
 * a way in and a way out, and a reward owed to the member when the order lands. The
 * three things are one row in `marketing_promotions` and one screen here, because the
 * alternative — an offer in Discounts, a list in Customers, a payout in Points — is
 * three screens that each hold a third of an answer and none of the accountability.
 *
 * ── WHY THERE IS NO "EDIT MONEY" HERE OR ON THE DETAIL PAGE ────────────────
 * `purpose`, `key` and every `reward*` column are create-only. A member joined because
 * of the rate printed on the join screen, and an edit that quietly moved it would make
 * the audit trail a fiction. So the row menu changes whether the programme RUNS
 * (pause, resume, archive) and the detail page changes the WORDS, the WINDOW and the
 * MEMBERSHIP RULES. To change what a member is owed, archive this programme and create
 * the next one — which the wizard makes cheap, because it starts from a template.
 *
 * ── THE QUEUE IS THE REASON THIS PAGE EXISTS DAY TO DAY ────────────────────
 * `pendingCount` is the only number on this screen that asks for an action, so it is a
 * badge on the row rather than a column a filter has to find. Educator applications
 * land there; affiliate joins mostly do not, because joining is instant.
 */

type Tab = 'all' | 'live' | 'scheduled' | 'paused' | 'draft' | 'archived';

const TABS: { value: Tab; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'live', label: 'Live now' },
  { value: 'scheduled', label: 'Scheduled' },
  { value: 'draft', label: 'Drafts' },
  { value: 'paused', label: 'Paused' },
  { value: 'archived', label: 'Archived' },
];

/** The stored `status` and the clock are two facts and the row has to read both: an
 *  `active` programme whose window opens next week is not paying anybody out yet. */
function derive(p: Promotion, now: number): { label: string; tone: 'ok' | 'warn' | 'critical' | 'neutral' | 'info'; tab: Tab } {
  if (p.status === 'archived') return { label: 'Archived', tone: 'neutral', tab: 'archived' };
  if (p.status === 'draft') return { label: 'Draft', tone: 'neutral', tab: 'draft' };
  if (p.status === 'paused') return { label: 'Paused', tone: 'warn', tab: 'paused' };
  if (p.endsAt !== null && p.endsAt < now) return { label: 'Ended', tone: 'critical', tab: 'archived' };
  if (p.startsAt !== null && p.startsAt > now) return { label: 'Scheduled', tone: 'info', tab: 'scheduled' };
  return { label: 'Live', tone: 'ok', tab: 'live' };
}

/** What a member's order gets, in the fewest words that stay true for all three arms. */
function offerLine(p: Promotion): string {
  if (p.offerCode === null) return p.discountCodeId === null ? 'No discount' : 'Attached code';
  return `${p.offerCode} applied automatically`;
}

function rewardLine(p: Promotion): string {
  if (p.rewardType === 'none') return 'Nothing earned';
  const what =
    p.rewardMode === 'percent_of_base'
      ? `${((p.rewardBps ?? 0) / 100).toFixed((p.rewardBps ?? 0) % 100 === 0 ? 0 : 2)}% of goods`
      : p.rewardType === 'points'
        ? `${p.rewardPoints ?? 0} points`
        : money(p.rewardMinor ?? 0, p.rewardCurrency ?? 'NGN');
  const when =
    p.rewardTrigger === 'at_capture'
      ? 'when paid'
      : p.rewardTrigger === 'at_fulfillment_plus_days'
        ? `${p.rewardDelayDays ?? 0}d after delivery`
        : 'when delivered';
  return `${what} ${p.rewardType === 'cash' ? 'cash' : 'in points'}, ${when}`;
}

const PURPOSE_ICON = {
  educator: <GraduationCap aria-hidden="true" />,
  affiliate: <Megaphone aria-hidden="true" />,
  campaign: <TicketPercent aria-hidden="true" />,
} as const;

export default function Promotions() {
  const [shown, toggle] = useAnalyticsBar('promotions');
  const navigate = useNavigate();
  const toast = useToast();
  const [tab, setTab] = useState<Tab>('all');
  const [search, setSearch] = useState('');
  const [busyId, setBusyId] = useState<string | null>(null);

  const { data, error, loading, reload } = useAsync((signal) => promotionsApi.list(signal), []);
  const all = data ?? [];
  const now = Date.now();

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return all.filter((p) => {
      if (tab !== 'all' && derive(p, now).tab !== tab) return false;
      if (!q) return true;
      return (
        p.name.toLowerCase().includes(q) ||
        p.key.toLowerCase().includes(q) ||
        (p.offerCode ?? '').toLowerCase().includes(q) ||
        (p.description ?? '').toLowerCase().includes(q)
      );
    });
  }, [all, tab, search, now]);

  const metrics: Metric[] = useMemo(() => {
    const members = all.reduce((n, p) => n + p.memberCount, 0);
    const pending = all.reduce((n, p) => n + p.pendingCount, 0);
    return [
      { label: 'Programmes', value: String(all.length) },
      { label: 'Live now', value: String(all.filter((p) => derive(p, now).tab === 'live').length) },
      { label: 'Members', value: String(members) },
      { label: 'Awaiting review', value: String(pending) },
      { label: 'Paying rewards', value: String(all.filter((p) => p.rewardType !== 'none').length) },
    ];
  }, [all, now]);

  async function setStatus(p: Promotion, status: PromotionStatus) {
    setBusyId(p.id);
    try {
      // The route requires the policy columns on every patch, so a status flip repeats
      // them unchanged rather than 400ing on a missing `joinMode`.
      await promotionsApi.patch(p.id, { ...patchPolicy(p), expectedRevision: p.revision, status });
      toast.show(
        status === 'paused'
          ? `${p.name} paused`
          : status === 'archived'
            ? `${p.name} archived`
            : `${p.name} is live`,
      );
      reload();
    } catch (cause) {
      toast.show(
        serverWords(cause, 'Could not change that programme'),
        'critical',
      );
    } finally {
      setBusyId(null);
    }
  }

  const columns: Column<Promotion>[] = [
    {
      key: 'name',
      header: 'Programme',
      primary: true,
      render: (p) => (
        <IdCell
          thumb={PURPOSE_ICON[p.purpose]}
          title={p.name}
          href={`/promotions/${p.id}`}
          meta={
            <>
              <span className="mono">{p.key}</span>
              {p.description ? ` · ${p.description}` : ''}
            </>
          }
        />
      ),
    },
    {
      key: 'state',
      mobile: 'keep',
      header: 'Status',
      tight: true,
      render: (p) => {
        const s = derive(p, now);
        return <Badge tone={s.tone}>{s.label}</Badge>;
      },
    },
    {
      key: 'offer',
      header: 'Buyer offer',
      render: (p) => <span className="mono">{offerLine(p)}</span>,
    },
    { key: 'reward', header: 'Member reward', render: (p) => <strong>{rewardLine(p)}</strong> },
    {
      key: 'join',
      header: 'Joining',
      tight: true,
      render: (p) => (
        <span className="muted">
          {p.joinMode === 'auto'
            ? 'Instant'
            : p.joinMode === 'apply'
              ? `Applies${p.evidenceFields.length ? ` · ${p.evidenceFields.length} question${p.evidenceFields.length === 1 ? '' : 's'}` : ''}`
              : 'Staff only'}
        </span>
      ),
    },
    {
      key: 'members',
      header: 'Members',
      numeric: true,
      mobile: 'keep',
      render: (p) => (
        <span className="num">
          {p.memberCount}
          {p.pendingCount > 0 ? (
            <>
              {' '}
              <Badge tone="warn">{p.pendingCount} new</Badge>
            </>
          ) : null}
        </span>
      ),
    },
    {
      key: 'window',
      header: 'Runs',
      render: (p) => (
        <span className="muted">
          {p.startsAt ? shortDate(p.startsAt) : 'Now'} → {p.endsAt ? shortDate(p.endsAt) : 'No end'}
        </span>
      ),
    },
    {
      key: 'actions',
      pin: true,
      header: <span className="sr">Actions</span>,
      tight: true,
      render: (p) => (
        <Menu tone="plain" label={busyId === p.id ? '…' : '⋯'}>
          {(close) => (
            <>
              <MenuItem
                icon={<ChevronRight />}
                onSelect={() => {
                  close();
                  navigate(`/promotions/${p.id}`);
                }}
              >
                Open programme
              </MenuItem>
              {/* The queue is the reason a `staff`-less programme needs an admin, so the
                  number in the Members column is also a way in — one click, not "open the
                  programme, then find the tab". */}
              {p.memberCount + p.pendingCount > 0 ? (
                <MenuItem
                  icon={<Users />}
                  onSelect={() => {
                    close();
                    navigate(`/promotions/${p.id}/members`);
                  }}
                >
                  {p.pendingCount > 0 ? `Review applications (${p.pendingCount})` : 'See the member list'}
                </MenuItem>
              ) : null}
              {p.status === 'active' ? (
                <MenuItem
                  icon={<Pause />}
                  onSelect={() => {
                    close();
                    void setStatus(p, 'paused');
                  }}
                >
                  Pause programme
                </MenuItem>
              ) : p.status === 'paused' ? (
                <MenuItem
                  icon={<Play />}
                  onSelect={() => {
                    close();
                    void setStatus(p, 'active');
                  }}
                >
                  Resume programme
                </MenuItem>
              ) : null}
              {p.status !== 'archived' ? (
                <MenuItem
                  critical
                  icon={<Archive />}
                  onSelect={() => {
                    close();
                    void setStatus(p, 'archived');
                  }}
                >
                  Archive programme
                </MenuItem>
              ) : null}
            </>
          )}
        </Menu>
      ),
    },
  ];

  const pending = all.reduce((n, p) => n + p.pendingCount, 0);

  return (
    <div className="page">
      <PageHeader
        icon={<Sprout />}
        title="Promotions"
        subtitle="Offers, members and rewards — educator and affiliate programmes, plus anything else that pays a named list."
        actions={
          <Button tone="primary" size="lg" onClick={() => navigate('/promotions/new')}>
            New promotion
          </Button>
        }
        menu={(close) => <AnalyticsMenuItem shown={shown} onToggle={toggle} close={close} />}
      />

      {shown ? <AnalyticsBar range="All time" metrics={metrics} /> : null}

      {error ? (
        <Banner tone="critical" title="Couldn’t load promotions">
          {error}
        </Banner>
      ) : null}

      {pending > 0 ? (
        <Banner tone="info" title={`${pending} application${pending === 1 ? '' : 's'} waiting`}>
          Someone wants to join a programme and needs a decision. Open the row to review the
          evidence they gave.
        </Banner>
      ) : null}

      <DataTable
        caption="Promotions"
        columns={columns}
        rows={rows}
        rowKey={(p) => p.id}
        hrefFor={(p) => `/promotions/${p.id}`}
        loading={loading}
        tabs={{ value: tab, tabs: TABS, onChange: setTab }}
        search={{ value: search, placeholder: 'Search names, keys and codes', onChange: setSearch }}
        empty={
          all.length === 0 ? (
            <EmptyState
              art={<CouponArt />}
              title="No promotions yet"
              body="A promotion gives a defined group of people a discount they never have to type, and optionally pays the person who brought them. Start from the educator or affiliate template and change the numbers."
              actions={
                <Button tone="primary" onClick={() => navigate('/promotions/new')}>
                  New promotion
                </Button>
              }
            />
          ) : (
            <EmptyState
              icon={<Users />}
              title="No programmes match that filter"
              body="Try another tab or clear the search."
              actions={
                <Button
                  onClick={() => {
                    setSearch('');
                    setTab('all');
                  }}
                >
                  Clear filters
                </Button>
              }
            />
          )
        }
      />
    </div>
  );
}

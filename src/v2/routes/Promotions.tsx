import { useMemo, useState } from 'react';
import { useNavigate } from 'react-router-dom';
import {
  Archive,
  ChevronRight,
  GraduationCap,
  Megaphone,
  Pause,
  Play,
  TicketPercent,
  Users,
} from 'lucide-react';
import { patchPolicy, promotionsApi, type Promotion, type PromotionStatus } from '../data/promotions';
import { serverWords } from '../../data/errors';
import { useAsync } from '../lib/useAsync';
import { marketingApi } from '../../data/api-marketing';
import { discountsApi } from '../data/discounts';
import { audienceWords, dateWords, discountWords, promotionState, type PromotionTab } from '../data/promotion-words';
import { Modal } from '../ui/Modal';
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

type Tab = 'all' | PromotionTab;

const TABS: { value: Tab; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'live', label: 'Live' },
  { value: 'scheduled', label: 'Scheduled' },
  { value: 'draft', label: 'Drafts' },
  { value: 'paused', label: 'Paused' },
  { value: 'archived', label: 'Archived' },
];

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
  const [archiving, setArchiving] = useState<Promotion | null>(null);

  const { data, error, loading, reload } = useAsync((signal) => promotionsApi.list(signal), []);
  const { data: discounts } = useAsync((signal) => discountsApi.list(signal), []);
  const { data: audiences } = useAsync((signal) => marketingApi.listAudiences(signal), []);
  const all = data ?? [];
  const now = Date.now();

  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return all.filter((p) => {
      if (tab !== 'all' && promotionState(p, now).tab !== tab) return false;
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
      { label: 'Promotions', value: String(all.length) },
      { label: 'Live now', value: String(all.filter((p) => promotionState(p, now).tab === 'live').length) },
      { label: 'Members', value: String(members) },
      { label: 'Waiting for you', value: String(pending) },
      { label: 'With a reward', value: String(all.filter((p) => p.rewardType !== 'none').length) },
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
        serverWords(cause, 'Could not change that promotion'),
        'critical',
      );
    } finally {
      setBusyId(null);
      setArchiving(null);
    }
  }

  const columns: Column<Promotion>[] = [
    {
      key: 'name',
      header: 'Promotion',
      primary: true,
      render: (p) => (
        <IdCell
          thumb={PURPOSE_ICON[p.purpose]}
          title={p.name}
          href={`/promotions/${p.id}`}
          meta={p.description ?? undefined}
        />
      ),
    },
    {
      key: 'state',
      mobile: 'keep',
      header: 'Status',
      tight: true,
      render: (p) => {
        const s = promotionState(p, now);
        return <Badge tone={s.tone}>{s.label}</Badge>;
      },
    },
    {
      key: 'offer',
      header: 'Discount',
      mobile: 'keep',
      render: (p) => {
        const code = (discounts ?? []).find((x) => x.id === p.discountCodeId);
        return <strong>{code ? discountWords(code) : p.discountCodeId ? (p.offerCode ?? 'Discount') : 'None'}</strong>;
      },
    },
    {
      key: 'who',
      header: 'Who gets it',
      render: (p) => <span className="muted">{audienceWords(p.audienceId, p.joinMode, audiences ?? [])}</span>,
    },
    {
      key: 'members',
      header: 'Members',
      numeric: true,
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
      header: 'Dates',
      render: (p) => <span className="muted">{dateWords(p.startsAt, p.endsAt)}</span>,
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
                Open
              </MenuItem>
              {p.memberCount + p.pendingCount > 0 ? (
                <MenuItem
                  icon={<Users />}
                  onSelect={() => {
                    close();
                    navigate(`/promotions/${p.id}/members`);
                  }}
                >
                  {p.pendingCount > 0 ? `Review requests (${p.pendingCount})` : 'See members'}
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
                  Pause
                </MenuItem>
              ) : p.status === 'paused' ? (
                <MenuItem
                  icon={<Play />}
                  onSelect={() => {
                    close();
                    void setStatus(p, 'active');
                  }}
                >
                  Turn back on
                </MenuItem>
              ) : null}
              {p.status !== 'archived' ? (
                <MenuItem
                  critical
                  icon={<Archive />}
                  onSelect={() => {
                    close();
                    setArchiving(p);
                  }}
                >
                  Archive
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
        icon={<Megaphone />}
        title="Promotions"
        subtitle="Discounts that apply by themselves at checkout."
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
        <Banner tone="info" title={`${pending} ${pending === 1 ? 'person is' : 'people are'} waiting to join`}>
          Open the promotion to say yes or no.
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
        search={{ value: search, placeholder: 'Search promotions', onChange: setSearch }}
        failed={Boolean(error)}
        empty={
          all.length === 0 ? (
            <EmptyState
              art={<CouponArt />}
              title="No promotions yet"
              body="Give a group of people a discount without a code to type."
              actions={
                <Button tone="primary" onClick={() => navigate('/promotions/new')}>
                  New promotion
                </Button>
              }
            />
          ) : (
            <EmptyState
              icon={<Users />}
              title="No promotions match"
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

      {archiving ? (
        <Modal
          title={`Archive “${archiving.name}”?`}
          onClose={() => setArchiving(null)}
          footer={
            <>
              <Button onClick={() => setArchiving(null)}>Keep it</Button>
              <Button
                tone="critical"
                busy={busyId === archiving.id}
                onClick={() => void setStatus(archiving, 'archived')}
              >
                Archive
              </Button>
            </>
          }
        >
          <p className="po__line">
            This ends the promotion for good and can’t be undone. To stop for a while, use Pause.
          </p>
        </Modal>
      ) : null}
    </div>
  );
}

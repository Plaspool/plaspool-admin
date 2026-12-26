import { useCallback, useEffect, useMemo, useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { LayoutTemplate, Megaphone, MoreHorizontal, Plus } from 'lucide-react';
import {
  deriveBannerStatus,
  marketingApi,
  type Audience,
  type Banner as MarketingBanner,
  type DerivedBannerStatus,
} from '../../data/api-marketing';
import { ApiError } from '../../data/errors';
import { bannerEnd } from '../../../shared/marketing/banners';
import { useReach } from '../data/launch';
import { promotionsApi } from '../data/promotions';
import { useAsync } from '../lib/useAsync';
import { BannerEditor } from './BannerEditor';
import { humanise, shortDate } from '../lib/format';
import { PageHeader } from '../ui/Page';
import { Badge, Banner, Button, EmptyState, type BadgeTone } from '../ui/primitives';
import { DataTable, IdCell, type Column } from '../ui/DataTable';
import { MenuItem, MenuSeparator, Menu } from '../ui/Menu';
import { useToast } from '../ui/Toast';

/**
 * BANNERS — `/promotions/banners`. The promotional strips the storefront shows.
 *
 * WHAT A ROW'S STATUS MEANS: the stored intent is draft/live/archived, and
 * what the site actually shows is that intent CROSSED WITH THE CLOCK —
 * `deriveBannerStatus`, the same rule the public endpoint's WHERE uses. So
 * the status column here can say "scheduled" or "ended" about a row whose
 * stored status is `live`, and that is the honest reading.
 *
 * THERE IS NO DELETE. A banner that ran is a thing that happened; archiving
 * is the way off the list.
 */

const STATUS_TONE: Record<DerivedBannerStatus, BadgeTone> = {
  draft: 'warn',
  waiting: 'info',
  scheduled: 'info',
  live: 'ok',
  ended: 'neutral',
  archived: 'neutral',
};

const PLACEMENT_LABEL: Record<MarketingBanner['placement'], string> = {
  top_bar: 'Top bar',
  popup: 'Popup',
  section: 'Section',
};

const TABS: { value: DerivedBannerStatus | 'all'; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'live', label: 'Live' },
  { value: 'waiting', label: 'Waiting' },
  { value: 'scheduled', label: 'Scheduled' },
  { value: 'draft', label: 'Drafts' },
  { value: 'ended', label: 'Ended' },
  { value: 'archived', label: 'Archived' },
];

function windowLabel(b: MarketingBanner): string {
  const end = bannerEnd(b);
  if (b.promotion && b.startsAt === null) {
    return b.endsAt === null ? 'Same as the promotion' : `Until ${shortDate(end)}`;
  }
  if (b.startsAt === null && end === null) return 'Always on';
  return `${b.startsAt !== null ? shortDate(b.startsAt) : 'Now'} to ${end !== null ? shortDate(end) : 'no end'}`;
}

export default function Banners() {
  const toast = useToast();
  const [params, setParams] = useSearchParams();
  const reach = useReach();
  const promotions = useAsync((signal) => promotionsApi.list(signal), []).data ?? null;
  const [banners, setBanners] = useState<MarketingBanner[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<DerivedBannerStatus | 'all'>('all');
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<'closed' | 'new' | MarketingBanner>(
    params.has('promotion') ? 'new' : 'closed',
  );
  const wanted = params.get('edit');
  useEffect(() => {
    const found = wanted === null ? undefined : banners?.find((b) => b.id === wanted);
    if (found) setEditing(found);
  }, [wanted, banners]);
  const close = () => {
    setEditing('closed');
    if (params.size > 0) setParams({}, { replace: true });
  };
  const [buckets, setBuckets] = useState<Audience[] | null>(null);
  const [bucketProblem, setBucketProblem] = useState<string | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      setBanners(await marketingApi.listBanners(signal));
      setLoadError(null);
    } catch (cause) {
      if (cause instanceof DOMException && cause.name === 'AbortError') return;
      setLoadError(cause instanceof Error && cause.message ? cause.message : 'Something went wrong.');
    }
  }, []);

  useEffect(() => {
    const ac = new AbortController();
    marketingApi
      .listAudiences(ac.signal)
      .then((list) => setBuckets(list))
      .catch((cause: unknown) => {
        if (ac.signal.aborted) return;
        setBuckets(null);
        setBucketProblem(
          cause instanceof ApiError && cause.status === 403
            ? 'You can’t see audiences, so only Everyone can be picked.'
            : cause instanceof Error && cause.message
              ? cause.message
              : 'Your audiences didn’t load.',
        );
      });
    return () => ac.abort();
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  const adopt = (next: MarketingBanner) =>
    setBanners((list) =>
      list === null
        ? list
        : list.some((b) => b.id === next.id)
          ? list.map((b) => (b.id === next.id ? next : b))
          : [next, ...list],
    );

  const now = Date.now();
  const names = useMemo(() => new Map((buckets ?? []).map((b) => [b.id, b.name])), [buckets]);
  const rows = useMemo(() => {
    const q = search.trim().toLowerCase();
    return (banners ?? [])
      .map((b) => ({ banner: b, derived: deriveBannerStatus(b, now) }))
      .filter((r) => (tab === 'all' ? r.derived !== 'archived' : r.derived === tab))
      .filter((r) => !q || r.banner.title.toLowerCase().includes(q) || r.banner.body.toLowerCase().includes(q));
  }, [banners, tab, search, now]);

  async function setStatus(banner: MarketingBanner, status: 'draft' | 'live' | 'archived') {
    try {
      const next = await marketingApi.patchBanner(banner.id, {
        expectedRevision: banner.revision,
        status,
      });
      adopt(next);
      toast.show(
        status === 'live'
          ? `“${banner.title}” is on for its dates`
          : status === 'draft'
            ? `“${banner.title}” back to draft`
            : `“${banner.title}” archived`,
      );
    } catch (cause) {
      toast.show(cause instanceof Error && cause.message ? cause.message : 'Something went wrong.', 'critical');
      void load();
    }
  }

  type RowShape = { banner: MarketingBanner; derived: DerivedBannerStatus };
  const columns: Column<RowShape>[] = [
    {
      key: 'banner',
      header: 'Banner',
      primary: true,
      render: ({ banner: b }) => (
        <IdCell
          thumb={<Megaphone aria-hidden="true" />}
          title={b.title}
          meta={b.promotion ? `Part of ${b.promotion.name}` : b.body ? (b.body.length > 80 ? `${b.body.slice(0, 80)}…` : b.body) : 'No body text'}
        />
      ),
    },
    {
      key: 'placement',
      header: 'Where',
      label: 'Where',
      tight: true,
      render: ({ banner: b }) => <Badge>{PLACEMENT_LABEL[b.placement]}</Badge>,
    },
    {
      key: 'audience',
      header: 'Audience',
      label: 'Audience',
      tight: true,
      render: ({ banner: b }) =>
        b.audienceId === null ? (
          <span className="muted">Everyone</span>
        ) : (
          <Badge tone="info">
            {names.get(b.audienceId) ?? 'Not found'}
          </Badge>
        ),
    },
    {
      key: 'status', mobile: 'keep',
      header: 'Status',
      label: 'Status',
      tight: true,
      render: ({ derived }) => <Badge tone={STATUS_TONE[derived]}>{humanise(derived)}</Badge>,
    },
    {
      key: 'window',
      header: 'Dates',
      label: 'Dates',
      render: ({ banner: b }) => <span className="muted">{windowLabel(b)}</span>,
    },
    {
      key: 'priority',
      header: 'Priority',
      label: 'Priority',
      numeric: true,
      render: ({ banner: b }) => <span className="num">{b.priority}</span>,
    },
    {
      key: 'act', pin: true,
      header: <span className="sr">Actions</span>,
      label: 'Actions',
      tight: true,
      render: (row) => <RowMenu row={row} onEdit={() => setEditing(row.banner)} onStatus={setStatus} />,
    },
  ];

  return (
    <div className="page">
      <PageHeader
        icon={<LayoutTemplate />}
        title="Banners"
        subtitle="Messages customers see in your shop."
        actions={
          <Button tone="primary" size="lg" onClick={() => setEditing('new')}>
            <Plus aria-hidden="true" />
            Create banner
          </Button>
        }
      />

      {loadError ? (
        <Banner tone="critical" title="Couldn’t load banners" action={<Button onClick={() => void load()}>Retry</Button>}>
          {loadError}
        </Banner>
      ) : null}

      <DataTable
        caption="Banners"
        columns={columns}
        rows={rows}
        rowKey={(r) => r.banner.id}
        onRowClick={(r) => setEditing(r.banner)}
        loading={banners === null && !loadError}
        tabs={{ value: tab, tabs: TABS, onChange: setTab }}
        search={{ value: search, placeholder: 'Filter banners', onChange: setSearch }}
        empty={
          search ? (
            <EmptyState
              icon={<Megaphone />}
              title="No banners match"
              actions={<Button onClick={() => setSearch('')}>Clear filter</Button>}
            />
          ) : tab === 'all' ? (
            <EmptyState
              icon={<Megaphone />}
              title="No banners yet"
              body="A banner is a strip at the top of your shop, a popup, or a section. You can set dates for it, or leave it running."
              actions={
                <Button tone="primary" onClick={() => setEditing('new')}>
                  <Plus aria-hidden="true" />
                  Create banner
                </Button>
              }
            />
          ) : (
            <EmptyState icon={<Megaphone />} title={`Nothing ${tab === 'draft' ? 'in drafts' : tab}`} />
          )
        }
        footer={null}
      />

      {editing !== 'closed' ? (
        <BannerEditor
          banner={editing === 'new' ? null : editing}
          promotionId={params.get('promotion')}
          promotions={promotions}
          reach={reach}
          buckets={buckets}
          bucketProblem={bucketProblem}
          onClose={close}
          onDone={(next) => {
            adopt(next);
            close();
          }}
        />
      ) : null}
    </div>
  );
}

function RowMenu({
  row,
  onEdit,
  onStatus,
}: {
  row: { banner: MarketingBanner; derived: DerivedBannerStatus };
  onEdit: () => void;
  onStatus: (banner: MarketingBanner, status: 'draft' | 'live' | 'archived') => Promise<void>;
}) {
  const { banner: b } = row;
  return (
    <Menu
      chrome="bare"
      buttonLabel={`Actions for ${b.title}`}
      label={
        <span className="btn btn--plain btn--icon" style={{ display: 'inline-grid', placeItems: 'center' }}>
          <MoreHorizontal aria-hidden="true" />
        </span>
      }
    >
      {(close) => (
        <>
          <MenuItem
            onSelect={() => {
              close();
              onEdit();
            }}
          >
            Edit banner…
          </MenuItem>
          {b.status === 'draft' ? (
            <MenuItem
              onSelect={() => {
                close();
                void onStatus(b, 'live');
              }}
            >
              Turn on
            </MenuItem>
          ) : b.status === 'live' ? (
            <MenuItem
              onSelect={() => {
                close();
                void onStatus(b, 'draft');
              }}
            >
              Back to draft
            </MenuItem>
          ) : (
            <MenuItem
              onSelect={() => {
                close();
                void onStatus(b, 'draft');
              }}
            >
              Restore to draft
            </MenuItem>
          )}
          {b.status !== 'archived' ? (
            <>
              <MenuSeparator />
              <MenuItem
                critical
                onSelect={() => {
                  close();
                  void onStatus(b, 'archived');
                }}
              >
                Archive
              </MenuItem>
            </>
          ) : null}
        </>
      )}
    </Menu>
  );
}

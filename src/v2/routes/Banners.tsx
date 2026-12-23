import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LayoutTemplate, Megaphone, MoreHorizontal, Plus } from 'lucide-react';
import {
  deriveBannerStatus,
  marketingApi,
  type Audience,
  type Banner as MarketingBanner,
  type BannerDraft,
  type BannerPatch,
  type DerivedBannerStatus,
} from '../../data/api-marketing';
import { ApiError } from '../../data/errors';
import { ImageError, storeImageFile } from '../../data/images';
import { KIND_COPY } from '../../routes/marketing/audience-kinds';
import { parseWhen } from '../data/discounts';
import { humanise, shortDate } from '../lib/format';
import { PageHeader } from '../ui/Page';
import { Badge, Banner, Button, EmptyState, type BadgeTone } from '../ui/primitives';
import { DataTable, IdCell, type Column } from '../ui/DataTable';
import { SelectField, TextArea, TextField } from '../ui/Field';
import { MenuItem, MenuSeparator, Menu } from '../ui/Menu';
import { Modal } from '../ui/Modal';
import { useToast } from '../ui/Toast';

/**
 * BANNERS — `/content/banners`. The promotional strips the storefront shows.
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

const PLACEMENT_HINT: Record<MarketingBanner['placement'], string> = {
  top_bar: 'A strip across the top of every page. One line, read in passing — keep it short.',
  popup: 'A card over a dimmed page, dismissable. The loudest one you have; spend it carefully.',
  section:
    'A card in the flow of a page — but no storefront page renders this placement yet, so it shows to nobody.',
};

const NO_AIM_LINE: Record<Exclude<MarketingBanner['placement'], 'popup'>, string> = {
  top_bar: 'A top bar goes to everyone who opens the site; only a popup can be aimed at a saved bucket.',
  section:
    'No storefront page renders an in-page section yet, and only a popup can be aimed at a saved bucket.',
};

const IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,image/avif';

/** The refusals the server answers with a field name instead of a sentence. */
const FIELD_MESSAGE: Record<string, string> = {
  audienceId: 'That audience no longer exists — pick another, or set it back to Everyone.',
  imageId: 'That picture was not accepted.',
};

function audienceLine(audienceId: string | null, aimed: Audience | null): string {
  if (audienceId === null)
    return 'Anyone signed in can see it — no bucket is required. A popup never shows to a visitor who is not signed in, and only the highest-priority popup shows at a time.';
  if (aimed === null)
    return 'It is aimed at a saved bucket this page couldn’t name. Check the bucket still exists before you switch this on.';
  return KIND_COPY[aimed.kind].help;
}

const TABS: { value: DerivedBannerStatus | 'all'; label: string }[] = [
  { value: 'all', label: 'All' },
  { value: 'live', label: 'Live' },
  { value: 'scheduled', label: 'Scheduled' },
  { value: 'draft', label: 'Drafts' },
  { value: 'ended', label: 'Ended' },
  { value: 'archived', label: 'Archived' },
];

/** Epoch ms → the value a datetime-local input holds, in local time. */
function toLocalInput(ms: number | null): string {
  if (ms === null) return '';
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function windowLabel(b: MarketingBanner): string {
  if (b.startsAt === null && b.endsAt === null) return 'Always on';
  const from = b.startsAt !== null ? shortDate(b.startsAt) : 'Now';
  const to = b.endsAt !== null ? shortDate(b.endsAt) : 'no end';
  return `${from} → ${to}`;
}

export default function Banners() {
  const toast = useToast();
  const [banners, setBanners] = useState<MarketingBanner[] | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [tab, setTab] = useState<DerivedBannerStatus | 'all'>('all');
  const [search, setSearch] = useState('');
  const [editing, setEditing] = useState<'closed' | 'new' | MarketingBanner>('closed');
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
            ? 'Your account can read banners but not the audience buckets, so only “Everyone” can be picked.'
            : cause instanceof Error && cause.message
              ? cause.message
              : 'The audience buckets didn’t load.',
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
          ? `“${banner.title}” is on — its dates decide when it shows`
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
          meta={b.body ? (b.body.length > 80 ? `${b.body.slice(0, 80)}…` : b.body) : 'No body text'}
        />
      ),
    },
    {
      key: 'placement',
      header: 'Placement',
      label: 'Placement',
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
          <Badge tone={b.placement === 'popup' ? 'info' : 'critical'}>
            {names.get(b.audienceId) ?? 'an unnamed bucket'}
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
      header: 'Window',
      label: 'Window',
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
        subtitle="Promotional strips in your shop. Their dates decide which ones actually appear."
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
        <BannerModal
          banner={editing === 'new' ? null : editing}
          buckets={buckets}
          bucketProblem={bucketProblem}
          onClose={() => setEditing('closed')}
          onDone={(next) => {
            adopt(next);
            setEditing('closed');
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

function BannerModal({
  banner,
  buckets,
  bucketProblem,
  onClose,
  onDone,
}: {
  banner: MarketingBanner | null;
  buckets: Audience[] | null;
  bucketProblem: string | null;
  onClose: () => void;
  onDone: (next: MarketingBanner) => void;
}) {
  const toast = useToast();
  const creating = banner === null;

  const [title, setTitle] = useState(banner?.title ?? '');
  const [body, setBody] = useState(banner?.body ?? '');
  const [ctaText, setCtaText] = useState(banner?.ctaText ?? '');
  const [ctaUrl, setCtaUrl] = useState(banner?.ctaUrl ?? '');
  const [placement, setPlacement] = useState<MarketingBanner['placement']>(
    banner?.placement ?? 'top_bar',
  );
  const [audienceId, setAudienceId] = useState(
    banner?.placement === 'popup' ? banner.audienceId : null,
  );
  const [imageId, setImageId] = useState(banner?.imageId ?? null);
  const [picBusy, setPicBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const [startsAt, setStartsAt] = useState(toLocalInput(banner?.startsAt ?? null));
  const [endsAt, setEndsAt] = useState(toLocalInput(banner?.endsAt ?? null));
  const [priority, setPriority] = useState(String(banner?.priority ?? 0));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const aimed =
    audienceId === null ? null : (buckets ?? []).find((b) => b.id === audienceId) ?? null;
  const carriedAim = banner !== null && banner.audienceId !== null && placement !== 'popup';

  function choosePlacement(next: MarketingBanner['placement']) {
    setPlacement(next);
    if (next !== 'popup') setAudienceId(null);
  }

  async function uploadPicture(file: File | undefined): Promise<void> {
    if (!file || busy || picBusy) return;
    setPicBusy(true);
    try {
      const stored = await storeImageFile(file);
      setImageId(stored.id);
      toast.show('Picture uploaded — save the banner to keep it');
    } catch (cause) {
      toast.show(
        cause instanceof ImageError ? cause.message : 'That image could not be added.',
        'critical',
      );
    } finally {
      setPicBusy(false);
    }
  }

  async function commit() {
    setError(null);
    if (!title.trim()) {
      setError('Give the banner a title.');
      return;
    }
    const hasText = ctaText.trim() !== '';
    const hasUrl = ctaUrl.trim() !== '';
    if (hasText !== hasUrl) {
      setError('A button needs both its text and its link. Fill in both, or leave both empty.');
      return;
    }
    const startMs = parseWhen(startsAt);
    const endMs = parseWhen(endsAt);
    if (startMs !== null && endMs !== null && endMs <= startMs) {
      setError('The end date must come after the start date.');
      return;
    }
    const prio = Number(priority);
    if (!Number.isInteger(prio) || prio < 0) {
      setError('Order must be a whole number, zero or more. A higher number shows first.');
      return;
    }

    const draft: BannerDraft = {
      title: title.trim(),
      body: body.trim(),
      ctaText: hasText ? ctaText.trim() : null,
      ctaUrl: hasUrl ? ctaUrl.trim() : null,
      placement,
      startsAt: startMs,
      endsAt: endMs,
      priority: prio,
    };

    setBusy(true);
    try {
      if (creating) {
        const created = await marketingApi.createBanner({
          ...draft,
          ...(audienceId === null ? {} : { audienceId }),
          ...(imageId === null ? {} : { imageId }),
        });
        toast.show(`“${created.title}” created as a draft`);
        onDone(created);
      } else {
        // The two refs go as nulls rather than being omitted: an omitted audienceId
        // means "leave it aimed where it is aimed", so switching back to Everyone
        // has to send the null or the picker reads Everyone while the site still
        // serves one bucket.
        const patch: BannerPatch = {
          expectedRevision: banner.revision,
          ...draft,
          audienceId,
          imageId,
        };
        const patched = await marketingApi.patchBanner(banner.id, patch);
        toast.show(`“${patched.title}” saved`);
        onDone(patched);
      }
    } catch (cause) {
      const named =
        cause instanceof ApiError && cause.status === 400 && cause.detail !== undefined
          ? FIELD_MESSAGE[cause.detail]
          : undefined;
      setError(
        named ?? (cause instanceof Error && cause.message ? cause.message : 'Something went wrong.'),
      );
      setBusy(false);
    }
  }

  return (
    <Modal
      title={creating ? 'Create banner' : `Edit “${banner.title}”`}
      onClose={onClose}
      wide
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button tone="primary" busy={busy} disabled={picBusy} onClick={() => void commit()}>
            {creating ? 'Create banner' : 'Save banner'}
          </Button>
        </>
      }
    >
      <div className="stack">
        <TextField label="Title" value={title} placeholder="Free Abuja delivery this week" autoFocus onChange={(e) => setTitle(e.target.value)} />
        <TextArea
          label="Body"
          rows={2}
          value={body}
          hint="Keep it to one sentence. A banner is a thin strip, not a page."
          onChange={(e) => setBody((e.target as HTMLTextAreaElement).value)}
        />
        <div className="row" style={{ alignItems: 'flex-start', gap: 'var(--s3)' }}>
          <div style={{ flex: 1 }}>
            <TextField label="Button text" value={ctaText} placeholder="Shop now" onChange={(e) => setCtaText(e.target.value)} />
          </div>
          <div style={{ flex: 1.4 }}>
            <TextField
              label="Button link"
              value={ctaUrl}
              placeholder="/products, or a full web address"
              className="input mono"
              spellCheck={false}
              onChange={(e) => setCtaUrl(e.target.value)}
            />
          </div>
        </div>
        <div className="row" style={{ alignItems: 'flex-start', gap: 'var(--s3)' }}>
          <div style={{ flex: 1 }}>
            <SelectField
              label="Placement"
              value={placement}
              hint={PLACEMENT_HINT[placement]}
              onChange={(e) => choosePlacement(e.target.value as MarketingBanner['placement'])}
            >
              <option value="top_bar">Top bar</option>
              <option value="popup">Popup</option>
              <option value="section">Section</option>
            </SelectField>
          </div>
          <div style={{ flex: 1 }}>
            <TextField
              label="Priority"
              type="number"
              min={0}
              step={1}
              value={priority}
              hint="If two banners run at once, the higher number shows first."
              onChange={(e) => setPriority(e.target.value)}
            />
          </div>
        </div>
        {placement === 'popup' ? (
          <div className="row" style={{ alignItems: 'flex-start', gap: 'var(--s3)' }}>
            <div style={{ flex: 1 }}>
              <SelectField
                label="Audience"
                value={audienceId ?? ''}
                onChange={(e) => setAudienceId(e.target.value === '' ? null : e.target.value)}
              >
                <option value="">Everyone</option>
                {(buckets ?? []).map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                  </option>
                ))}
                {audienceId !== null && aimed === null ? (
                  <option value={audienceId}>A bucket this page can’t name</option>
                ) : null}
              </SelectField>
              <span className="field__hint">{bucketProblem ?? audienceLine(audienceId, aimed)}</span>
            </div>
            <div style={{ flex: 1 }}>
              <span className="field__label">Picture</span>
              <div className="row" style={{ gap: 'var(--s2)' }}>
                <Button onClick={() => fileRef.current?.click()} busy={picBusy} disabled={busy}>
                  {imageId === null ? 'Add a picture' : 'Replace picture'}
                </Button>
                {imageId !== null ? (
                  <Button tone="plain" onClick={() => setImageId(null)} disabled={busy || picBusy}>
                    Remove
                  </Button>
                ) : null}
              </div>
              <input
                ref={fileRef}
                type="file"
                accept={IMAGE_ACCEPT}
                className="sr"
                tabIndex={-1}
                aria-hidden="true"
                onChange={(e) => {
                  const file = e.target.files?.[0];
                  e.target.value = '';
                  void uploadPicture(file);
                }}
              />
              <span className="field__hint">
                {imageId === null
                  ? 'Optional. PNG, JPEG, WebP, GIF or AVIF.'
                  : 'Uploaded. It reaches the site when the banner is saved.'}
              </span>
            </div>
          </div>
        ) : (
          <span className="field__hint">
            {NO_AIM_LINE[placement]}
            {carriedAim
              ? ' This banner carries an aim set elsewhere, and saving it here drops it.'
              : imageId !== null
                ? ' Only a popup shows a picture. The one this banner has is kept, and comes back if it moves to a popup.'
                : ''}
          </span>
        )}
        <div className="row" style={{ alignItems: 'flex-start', gap: 'var(--s3)' }}>
          <div style={{ flex: 1 }}>
            <TextField
              label="Starts"
              type="datetime-local"
              value={startsAt}
              hint="Leave empty to start as soon as you turn it on."
              onChange={(e) => setStartsAt(e.target.value)}
            />
          </div>
          <div style={{ flex: 1 }}>
            <TextField
              label="Ends"
              type="datetime-local"
              value={endsAt}
              hint="Leave empty to keep it running until you turn it off."
              onChange={(e) => setEndsAt(e.target.value)}
            />
          </div>
        </div>
        {error ? (
          <span className="field__error" role="alert">
            {error}
          </span>
        ) : null}
      </div>
    </Modal>
  );
}

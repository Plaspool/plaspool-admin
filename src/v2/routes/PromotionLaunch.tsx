import { useState, type ReactNode } from 'react';
import { Link } from 'react-router-dom';
import {
  CalendarClock,
  ExternalLink,
  LayoutTemplate,
  Mail,
  Megaphone,
  Newspaper,
  Plus,
  TicketPercent,
  Unlink,
  Users,
} from 'lucide-react';
import { api } from '../../data/api';
import { marketingApi, type Banner as MarketingBanner, type DerivedBannerStatus } from '../../data/api-marketing';
import { ApiError, serverWords } from '../../data/errors';
import { parseWhen } from '../data/discounts';
import {
  SHOP_POSTS,
  launchApi,
  peopleWords,
  type LaunchBanner,
  type LaunchPost,
  type PromotionLaunch,
} from '../data/launch';
import type { Promotion } from '../data/promotions';
import { dateTime, localInput, shortDate } from '../lib/format';
import type { Async } from '../lib/useAsync';
import { useAsync } from '../lib/useAsync';
import { Checkbox, SelectField } from '../ui/Field';
import { Modal } from '../ui/Modal';
import { useToast } from '../ui/Toast';
import { Badge, Banner, Button, ButtonLink, type BadgeTone } from '../ui/primitives';

const PLACE = { popup: 'Popup', top_bar: 'Top bar', section: 'Section' } as const;

const STATE: Record<DerivedBannerStatus, { label: string; tone: BadgeTone }> = {
  draft: { label: 'Draft', tone: 'warn' },
  waiting: { label: 'Ready', tone: 'info' },
  scheduled: { label: 'Scheduled', tone: 'info' },
  live: { label: 'Showing', tone: 'ok' },
  ended: { label: 'Ended', tone: 'neutral' },
  archived: { label: 'Archived', tone: 'neutral' },
};

function postState(post: LaunchPost, open: boolean): { label: string; tone: BadgeTone } {
  if (post.status === 'missing' || post.status === 'trash') return { label: 'Not found', tone: 'critical' };
  if (post.status !== 'published') return { label: 'Draft', tone: 'warn' };
  if (post.endsAt !== null && post.endsAt <= Date.now()) return { label: 'Ended', tone: 'neutral' };
  return open ? { label: 'Showing', tone: 'ok' } : { label: 'Ready', tone: 'info' };
}

export function linkedSummary(launch: PromotionLaunch | null): string {
  if (!launch) return 'Loading…';
  const bits = [
    launch.banners.length > 0 ? `${launch.banners.length} banner${launch.banners.length === 1 ? '' : 's'}` : '',
    launch.posts.length > 0 ? `${launch.posts.length} blog post${launch.posts.length === 1 ? '' : 's'}` : '',
  ].filter(Boolean);
  return bits.join(', ') || 'None yet';
}

/* ------------------------------------------------------------ linked things */

export function LinkedItems({ promotion, launch }: { promotion: Promotion; launch: Async<PromotionLaunch> }) {
  const toast = useToast();
  const [busy, setBusy] = useState(false);
  const banners = useAsync((signal) => marketingApi.listBanners(signal), [launch.data]).data ?? [];
  const posts = useAsync(() => api.listPosts({ limit: 100, sort: 'updated' }), []).data?.items ?? [];
  const data = launch.data;
  if (!data) return <p className="muted po__line">{launch.error ?? 'Loading…'}</p>;

  async function run(work: () => Promise<unknown>, done: string) {
    if (busy) return;
    setBusy(true);
    try {
      await work();
      toast.show(done);
    } catch (cause) {
      const detail = cause instanceof ApiError ? cause.detail : undefined;
      toast.show(
        detail === 'endsAfterPromotion'
          ? 'That is after the promotion ends. Pick an earlier date.'
          : detail === 'postInAnotherPromotion'
            ? 'That post already belongs to another promotion.'
            : serverWords(cause, 'Could not save that'),
        'critical',
      );
    } finally {
      launch.reload();
      setBusy(false);
    }
  }

  const patch = (b: Pick<MarketingBanner, 'id' | 'revision'>, change: { promotionId?: string | null; endsAt?: number | null; status?: 'live' }) =>
    marketingApi.patchBanner(b.id, { expectedRevision: b.revision, ...change });

  const linkedRefs = new Set(data.posts.flatMap((p) => [p.ref, p.slug]));
  const freeBanners = banners.filter((b) => b.promotionId === null && b.status !== 'archived');
  const freePosts = [
    ...posts
      .filter((p) => p.deletedAt === null && p.status !== 'archived')
      .map((p) => ({ ref: p.id, title: p.title || 'Untitled post' })),
    ...SHOP_POSTS.filter((s) => !posts.some((p) => p.slug === s.slug)).map((s) => ({ ref: s.slug, title: s.title })),
  ].filter((p) => !linkedRefs.has(p.ref));
  const locked = promotion.status === 'archived' || busy;

  return (
    <div className="stack">
      <p className="muted po__line">
        These show only while the promotion is on. Each can end earlier, never later.
      </p>
      {data.banners.length + data.posts.length > 0 ? (
        <ul className="lnk">
          {data.banners.map((b) => (
            <Row
              key={b.id}
              icon={b.placement === 'popup' ? <Megaphone aria-hidden="true" /> : <LayoutTemplate aria-hidden="true" />}
              title={<Link to={`/promotions/banners/${b.id}?promotion=${promotion.id}`}>{b.title}</Link>}
              sub={PLACE[b.placement]}
              badge={STATE[b.state]}
              endsAt={b.endsAt}
              max={promotion.endsAt}
              locked={locked}
              onEnd={(endsAt) => void run(() => patch(b, { endsAt }), 'End date saved')}
              onUnlink={() => void run(() => patch(b, { promotionId: null }), `“${b.title}” unlinked`)}
              extra={
                b.status === 'draft' && promotion.status === 'active' ? (
                  <Button disabled={locked} onClick={() => void run(() => patch(b, { status: 'live' }), `“${b.title}” is on`)}>
                    Show it now
                  </Button>
                ) : null
              }
            />
          ))}
          {data.posts.map((p) => (
            <Row
              key={p.ref}
              icon={<Newspaper aria-hidden="true" />}
              title={p.title}
              sub="Blog post"
              badge={postState(p, data.open)}
              endsAt={p.endsAt}
              max={promotion.endsAt}
              locked={locked}
              onEnd={(endsAt) => void run(() => launchApi.linkPost(promotion.id, p.ref, endsAt), 'End date saved')}
              onUnlink={() => void run(() => launchApi.unlinkPost(promotion.id, p.ref), `“${p.title}” unlinked`)}
            />
          ))}
        </ul>
      ) : null}
      {promotion.status === 'archived' ? null : (
        <>
          <div className="grid2">
            <SelectField
              label="Add a banner"
              value=""
              disabled={locked}
              onChange={(e) => {
                const found = freeBanners.find((b) => b.id === e.target.value);
                if (found) void run(() => patch(found, { promotionId: promotion.id }), `“${found.title}” linked`);
              }}
            >
              <option value="">{freeBanners.length === 0 ? 'No other banners' : 'Pick a banner'}</option>
              {freeBanners.map((b) => (
                <option key={b.id} value={b.id}>
                  {PLACE[b.placement]}: {b.title}
                </option>
              ))}
            </SelectField>
            <SelectField
              label="Add a blog post"
              value=""
              disabled={locked}
              onChange={(e) => {
                const found = freePosts.find((p) => p.ref === e.target.value);
                if (found) void run(() => launchApi.linkPost(promotion.id, found.ref, null), `“${found.title}” linked`);
              }}
            >
              <option value="">{freePosts.length === 0 ? 'No other posts' : 'Pick a post'}</option>
              {freePosts.map((p) => (
                <option key={p.ref} value={p.ref}>
                  {p.title}
                </option>
              ))}
            </SelectField>
          </div>
          <span className="field__hint">
            {data.open
              ? 'A published post you add stays on the blog, but goes away when the promotion ends.'
              : 'A post you add comes off the blog until the promotion is on.'}
          </span>
          <div>
            <ButtonLink to={`/promotions/banners/new?promotion=${promotion.id}`}>
              <Plus aria-hidden="true" />
              New banner for this promotion
            </ButtonLink>
          </div>
        </>
      )}
    </div>
  );
}

function Row({
  icon,
  title,
  sub,
  badge,
  endsAt,
  max,
  locked,
  extra,
  onEnd,
  onUnlink,
}: {
  icon: ReactNode;
  title: ReactNode;
  sub: string;
  badge: { label: string; tone: BadgeTone };
  endsAt: number | null;
  max: number | null;
  locked: boolean;
  extra?: ReactNode;
  onEnd: (endsAt: number | null) => void;
  onUnlink: () => void;
}) {
  const saved = localInput(endsAt);
  const [text, setText] = useState(saved);
  const [was, setWas] = useState(saved);
  if (was !== saved) {
    setWas(saved);
    setText(saved);
  }
  return (
    <li className="lnk__row">
      <span className="lnk__icon">{icon}</span>
      <div className="lnk__what">
        <span className="lnk__title">{title}</span>
        <span className="muted">
          {sub} <Badge tone={badge.tone}>{badge.label}</Badge>
        </span>
      </div>
      <label className="lnk__end">
        <span className="muted">{endsAt === null && text === '' ? 'Ends with the promotion' : 'Ends'}</span>
        <input
          type="datetime-local"
          className="input"
          value={text}
          max={max === null ? undefined : localInput(max)}
          disabled={locked}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => {
            if (text !== saved) onEnd(parseWhen(text));
          }}
        />
      </label>
      <div className="lnk__act">
        {extra}
        <Button tone="plain" disabled={locked} onClick={onUnlink} aria-label="Unlink">
          <Unlink aria-hidden="true" />
        </Button>
      </div>
    </li>
  );
}

/* --------------------------------------------------------- turning it on/off */

function Line({ icon, title, children }: { icon: ReactNode; title: string; children?: ReactNode }) {
  return (
    <li className="go__line">
      <span className="lnk__icon">{icon}</span>
      <div>
        <strong>{title}</strong>
        {children ? <span className="muted">{children}</span> : null}
      </div>
    </li>
  );
}

const until = (own: number | null, promotion: Promotion) =>
  own !== null ? `Until ${dateTime(own)}` : promotion.endsAt !== null ? 'Ends with the promotion' : 'Until you pause the promotion';

const bannerReach = (b: LaunchBanner) =>
  b.reach === null ? 'Every visitor' : `${peopleWords(b.reach)}${b.audienceName ? ` in ${b.audienceName}` : ''}`;

export function LaunchModal({
  promotion,
  launch,
  discount,
  limit,
  big,
  saving,
  onClose,
  onConfirm,
}: {
  promotion: Promotion;
  launch: Async<PromotionLaunch>;
  discount: string | null;
  limit: number | null;
  /** The discount takes off enough to be worth a second look. */
  big: boolean;
  saving: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  const [agreed, setAgreed] = useState(false);
  const data = launch.data;
  const later = promotion.startsAt !== null && promotion.startsAt > Date.now();
  const over = promotion.endsAt !== null && promotion.endsAt <= Date.now();
  const people = !data ? '…' : data.everyone ? 'Everyone' : data.reach === 0 ? 'Nobody yet' : data.reach.toLocaleString('en-NG');
  const banners = data?.banners.filter((b) => b.state !== 'ended') ?? [];
  const gone = data?.posts.filter((p) => p.status === 'missing' || p.status === 'trash') ?? [];
  const posts = data?.posts.filter((p) => !gone.includes(p)) ?? [];
  const cautions = [
    over ? 'Its end date has passed, so nothing will show. Change the end date first.' : '',
    promotion.endsAt === null ? 'There is no end date. It stays on until you pause it.' : '',
    discount !== null && limit === null ? 'There is no limit on how many orders can use the discount.' : '',
    big ? 'This is a big discount. Check it still leaves you a profit.' : '',
    data && !data.everyone && data.reach === 0 ? 'Nobody qualifies yet. Add members or pick an audience.' : '',
    gone.length > 0 ? 'A linked blog post was deleted. Unlink it.' : '',
  ].filter(Boolean);

  return (
    <Modal
      title={`Turn on “${promotion.name}”?`}
      onClose={onClose}
      wide
      footer={
        <>
          <Button onClick={onClose}>Not yet</Button>
          <Button
            tone="primary"
            data-spotlight="launch-confirm"
            busy={saving}
            disabled={!agreed || !data || over}
            onClick={onConfirm}
          >
            {later ? `Schedule for ${shortDate(promotion.startsAt)}` : 'Turn on now'}
          </Button>
        </>
      }
    >
      <div className="stack">
        <dl className="go__facts">
          <div>
            <dt>
              <Users aria-hidden="true" /> People
            </dt>
            <dd>
              {people}
              {data?.everyone ? <small>{data.reach.toLocaleString('en-NG')} we know, plus new visitors</small> : null}
            </dd>
          </div>
          <div>
            <dt>
              <TicketPercent aria-hidden="true" /> Discount
            </dt>
            <dd>{discount ?? 'None'}</dd>
          </div>
          <div>
            <dt>
              <CalendarClock aria-hidden="true" /> Ends
            </dt>
            <dd>{promotion.endsAt === null ? 'No end date' : shortDate(promotion.endsAt)}</dd>
          </div>
        </dl>

        <div>
          <h3 className="bed__h">{later ? `On ${dateTime(promotion.startsAt)}, customers get` : 'Customers get this right away'}</h3>
          <ul className="go">
            {discount !== null ? (
              <Line icon={<TicketPercent aria-hidden="true" />} title={discount}>
                Comes off by itself at checkout{limit !== null ? `, for the first ${limit} orders` : ''}
              </Line>
            ) : null}
            {banners.map((b) => (
              <Line
                key={b.id}
                icon={b.placement === 'popup' ? <Megaphone aria-hidden="true" /> : <LayoutTemplate aria-hidden="true" />}
                title={`${PLACE[b.placement]}: ${b.title}`}
              >
                {bannerReach(b)}. {until(b.endsAt, promotion)}
                {b.status === 'draft' ? '. Now a draft' : ''}
              </Line>
            ))}
            {posts.map((p) => (
              <Line key={p.ref} icon={<Newspaper aria-hidden="true" />} title={`Blog: ${p.title}`}>
                {p.status === 'draft' ? 'Will be published. ' : ''}
                {until(p.endsAt, promotion)}
              </Line>
            ))}
            <Line icon={<Mail aria-hidden="true" />} title="No email goes out">
              You send it yourself, from Email
            </Line>
          </ul>
          {data && banners.length + posts.length === 0 ? (
            <p className="muted po__line">No banner or blog post is linked, so customers only notice it at checkout.</p>
          ) : null}
        </div>

        {cautions.length > 0 ? (
          <Banner tone="warn" title="Check this first">
            <ul className="go__cautions">
              {cautions.map((line) => (
                <li key={line}>{line}</li>
              ))}
            </ul>
          </Banner>
        ) : null}
        {launch.error ? <Banner tone="critical">{launch.error}</Banner> : null}

        <div data-spotlight="launch-agree">
          <Checkbox
            label={later ? 'I checked this. It can go live on that date.' : 'I checked this. Real customers will see it straight away.'}
            checked={agreed}
            onChange={setAgreed}
          />
        </div>
      </div>
    </Modal>
  );
}

export function PauseModal({
  promotion,
  launch,
  saving,
  onClose,
  onConfirm,
}: {
  promotion: Promotion;
  launch: Async<PromotionLaunch>;
  saving: boolean;
  onClose: () => void;
  onConfirm: () => void;
}) {
  return (
    <Modal
      title={`Pause “${promotion.name}”?`}
      onClose={onClose}
      footer={
        <>
          <Button onClick={onClose}>Keep it on</Button>
          <Button tone="primary" data-spotlight="pause-confirm" busy={saving} onClick={onConfirm}>
            Pause
          </Button>
        </>
      }
    >
      <p className="po__line">Customers stop getting this right away. Paid orders keep their discount.</p>
      <ul className="go">
        {promotion.discountCodeId !== null ? <Line icon={<TicketPercent aria-hidden="true" />} title="The discount" /> : null}
        {(launch.data?.banners ?? []).map((b) => (
          <Line key={b.id} icon={<Megaphone aria-hidden="true" />} title={`${PLACE[b.placement]}: ${b.title}`} />
        ))}
        {(launch.data?.posts ?? []).map((p) => (
          <Line key={p.ref} icon={<Newspaper aria-hidden="true" />} title={`Blog: ${p.title}`}>
            The page won’t open while it is paused
          </Line>
        ))}
      </ul>
      <p className="muted po__line">
        <ExternalLink aria-hidden="true" className="bed__inline" /> Turn it back on any time and they all return.
      </p>
    </Modal>
  );
}

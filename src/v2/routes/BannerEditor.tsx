import { useRef, useState } from 'react';
import { ImagePlus, Link2, Monitor, Smartphone, Users } from 'lucide-react';
import {
  POPUP_TEMPLATES,
  POPUP_TEMPLATE_COPY,
  popupLimitWords,
  popupSettings,
  type PopupPages,
  type PopupSettings,
} from '../../../shared/marketing/popups';
import { marketingApi, type Audience, type Banner as MarketingBanner } from '../../data/api-marketing';
import { ApiError } from '../../data/errors';
import { ImageError, storeImageFile } from '../../data/images';
import { KIND_COPY } from '../../routes/marketing/audience-kinds';
import { parseWhen } from '../data/discounts';
import { everyoneWords, reachWords, type AudienceReach } from '../data/launch';
import type { Promotion } from '../data/promotions';
import { dateTime, localInput, shortDate } from '../lib/format';
import { Checkbox, Segmented, SelectField, TextArea, TextField } from '../ui/Field';
import { Modal } from '../ui/Modal';
import { Button } from '../ui/primitives';
import { useToast } from '../ui/Toast';
import { PopupPreview, TemplateMark } from './PopupPreview';

type Placement = MarketingBanner['placement'];

const IMAGE_ACCEPT = 'image/png,image/jpeg,image/webp,image/gif,image/avif';

const PLACEMENT_HINT: Record<Placement, string> = {
  top_bar: 'One line at the top of every page. Everyone sees it.',
  popup: 'Opens over the page. People can close it.',
  section: 'The shop does not show this yet. Pick Top bar or Popup.',
};

const FIELD_MESSAGE: Record<string, string> = {
  audienceId: 'That audience no longer exists. Pick another, or choose Everyone.',
  imageId: 'That picture was not accepted.',
  promotionId: 'That promotion no longer exists. Pick another.',
  endsAfterPromotion: 'This ends after the promotion. Pick an earlier date.',
  startsAfterPromotion: 'This starts after the promotion ends. Pick an earlier date.',
};

const TIMES = [
  { value: '1', label: 'Once' },
  { value: '2', label: 'Up to 2 times' },
  { value: '3', label: 'Up to 3 times' },
  { value: '5', label: 'Up to 5 times' },
  { value: '10', label: 'Up to 10 times' },
  { value: '', label: 'No limit' },
];
const GAPS = [
  { value: 0, label: 'Every visit' },
  { value: 1, label: '1 hour' },
  { value: 24, label: '1 day' },
  { value: 72, label: '3 days' },
  { value: 168, label: '1 week' },
  { value: 720, label: '30 days' },
];
const DELAYS = [
  { value: 0, label: 'Right away' },
  { value: 5, label: 'After 5 seconds' },
  { value: 15, label: 'After 15 seconds' },
  { value: 30, label: 'After 30 seconds' },
  { value: 60, label: 'After 1 minute' },
];
const PAGES: { value: PopupPages; label: string }[] = [
  { value: 'all', label: 'Any page except checkout' },
  { value: 'home', label: 'Home page only' },
  { value: 'products', label: 'Product pages only' },
];

/** Keeps a value set elsewhere, like the assistant, selectable instead of blank. */
function withCurrent<T extends string | number>(options: { value: T; label: string }[], value: T, label: string) {
  return options.some((o) => o.value === value) ? options : [...options, { value, label }];
}

export function BannerEditor({
  banner,
  promotionId: startingPromotion,
  promotions,
  buckets,
  bucketProblem,
  reach,
  onClose,
  onDone,
}: {
  banner: MarketingBanner | null;
  promotionId: string | null;
  promotions: Promotion[] | null;
  buckets: Audience[] | null;
  bucketProblem: string | null;
  reach: AudienceReach | null;
  onClose: () => void;
  onDone: (next: MarketingBanner) => void;
}) {
  const toast = useToast();
  const creating = banner === null;

  const [title, setTitle] = useState(banner?.title ?? '');
  const [body, setBody] = useState(banner?.body ?? '');
  const [ctaText, setCtaText] = useState(banner?.ctaText ?? '');
  const [ctaUrl, setCtaUrl] = useState(banner?.ctaUrl ?? '');
  const [placement, setPlacement] = useState<Placement>(banner?.placement ?? 'popup');
  const [audienceId, setAudienceId] = useState(banner?.audienceId ?? null);
  const [imageId, setImageId] = useState(banner?.imageId ?? null);
  const [popup, setPopup] = useState<PopupSettings>(popupSettings(banner?.popup));
  const [promotionId, setPromotionId] = useState(banner?.promotionId ?? startingPromotion);
  const [startsAt, setStartsAt] = useState(localInput(banner?.startsAt));
  const [endsAt, setEndsAt] = useState(localInput(banner?.endsAt));
  const [priority, setPriority] = useState(String(banner?.priority ?? 0));
  const [phone, setPhone] = useState(false);
  const [picBusy, setPicBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);

  const rule = <K extends keyof PopupSettings>(key: K, value: PopupSettings[K]) =>
    setPopup((was) => ({ ...was, [key]: value }));

  const isPopup = placement === 'popup';
  const aimed = audienceId === null ? null : (buckets ?? []).find((b) => b.id === audienceId) ?? null;
  const owner = promotionId === null ? null : (promotions ?? []).find((p) => p.id === promotionId) ?? banner?.promotion ?? null;
  const startMs = parseWhen(startsAt);
  const endMs = parseWhen(endsAt);
  const lastDay = [endMs, owner?.endsAt ?? null].filter((v): v is number => v !== null);
  const template = POPUP_TEMPLATE_COPY[popup.template];

  const size = audienceId === null ? everyoneWords(reach?.kinds.everyone) : aimed ? reachWords(aimed, reach) : null;

  async function uploadPicture(file: File | undefined): Promise<void> {
    if (!file || busy || picBusy) return;
    setPicBusy(true);
    try {
      setImageId((await storeImageFile(file)).id);
    } catch (cause) {
      toast.show(cause instanceof ImageError ? cause.message : 'That image could not be added.', 'critical');
    } finally {
      setPicBusy(false);
    }
  }

  function problem(): string | null {
    if (!title.trim()) return 'Give the banner a title.';
    if ((ctaText.trim() !== '') !== (ctaUrl.trim() !== '')) {
      return 'A button needs both its text and its link. Fill in both, or leave both empty.';
    }
    if (startMs !== null && endMs !== null && endMs <= startMs) return 'The end date must come after the start date.';
    if (owner?.endsAt != null && endMs !== null && endMs > owner.endsAt) return FIELD_MESSAGE.endsAfterPromotion!;
    if (owner?.endsAt != null && startMs !== null && startMs >= owner.endsAt) return FIELD_MESSAGE.startsAfterPromotion!;
    if (!Number.isInteger(Number(priority)) || Number(priority) < 0) return 'Order must be a whole number, zero or more.';
    return null;
  }

  async function commit() {
    const wrong = problem();
    setError(wrong);
    if (wrong) return;
    const draft = {
      title: title.trim(),
      body: body.trim(),
      ctaText: ctaText.trim() || null,
      ctaUrl: ctaUrl.trim() || null,
      placement,
      startsAt: startMs,
      endsAt: endMs,
      priority: Number(priority),
      audienceId: isPopup ? audienceId : null,
      imageId,
      promotionId,
      popup,
    };
    setBusy(true);
    try {
      const saved = creating
        ? await marketingApi.createBanner(draft)
        : await marketingApi.patchBanner(banner.id, { expectedRevision: banner.revision, ...draft });
      toast.show(creating ? `“${saved.title}” saved as a draft` : `“${saved.title}” saved`);
      onDone(saved);
    } catch (cause) {
      const named =
        cause instanceof ApiError && cause.status === 400 && cause.detail !== undefined
          ? FIELD_MESSAGE[cause.detail]
          : undefined;
      setError(named ?? (cause instanceof Error && cause.message ? cause.message : 'Something went wrong.'));
      setBusy(false);
    }
  }

  const words = {
    title: title.trim(),
    body: body.trim(),
    ctaText: ctaText.trim(),
    imageId,
    ends: popup.showEnd && lastDay.length > 0 ? `Ends ${shortDate(Math.min(...lastDay))}` : null,
  };

  return (
    <Modal
      title={creating ? 'New banner' : 'Edit banner'}
      onClose={onClose}
      wide
      footer={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button tone="primary" busy={busy} disabled={picBusy} data-spotlight="banner-save" onClick={() => void commit()}>
            {creating ? 'Save as draft' : 'Save'}
          </Button>
        </>
      }
    >
      <div className="stack bed">
        <Segmented<Placement>
          label="Where it shows"
          value={placement}
          onChange={setPlacement}
          options={[
            { value: 'popup', label: 'Popup' },
            { value: 'top_bar', label: 'Top bar' },
            ...(banner?.placement === 'section' ? [{ value: 'section' as const, label: 'Section' }] : []),
          ]}
          hint={PLACEMENT_HINT[placement]}
        />

        {isPopup ? (
          <>
            <fieldset className="tpl">
              <legend className="field__label">Design</legend>
              <div className="tpl__row">
                {POPUP_TEMPLATES.map((id) => (
                  <label key={id} className={`tpl__opt${popup.template === id ? ' is-on' : ''}`}>
                    <input
                      type="radio"
                      name="template"
                      className="sr"
                      checked={popup.template === id}
                      onChange={() => rule('template', id)}
                    />
                    <TemplateMark template={id} />
                    <span>{POPUP_TEMPLATE_COPY[id].label}</span>
                  </label>
                ))}
              </div>
              <span className="field__hint">{template.help}</span>
            </fieldset>
            <div className="bed__stage">
              <div className="bed__device" role="group" aria-label="Preview size">
                <button type="button" aria-pressed={!phone} aria-label="Computer" onClick={() => setPhone(false)}>
                  <Monitor aria-hidden="true" />
                </button>
                <button type="button" aria-pressed={phone} aria-label="Phone" onClick={() => setPhone(true)}>
                  <Smartphone aria-hidden="true" />
                </button>
              </div>
              <PopupPreview template={popup.template} words={words} phone={phone} />
            </div>
          </>
        ) : (
          <div className="bed__bar" aria-label="Preview" role="img">
            <strong>{words.title || 'Your title'}</strong>
            {words.body ? ` · ${words.body}` : ''} {words.ctaText ? <span>{words.ctaText}</span> : null}
          </div>
        )}

        <TextField label="Title" value={title} placeholder="10% off all PLA this week" onChange={(e) => setTitle(e.target.value)} />
        <TextArea label="Message" rows={2} value={body} hint="One short sentence works best." onChange={(e) => setBody(e.target.value)} />
        <div className="grid2">
          <TextField label="Button text" value={ctaText} placeholder="Shop now" onChange={(e) => setCtaText(e.target.value)} />
          <TextField
            label="Button link"
            value={ctaUrl}
            placeholder="/products"
            spellCheck={false}
            onChange={(e) => setCtaUrl(e.target.value)}
          />
        </div>

        {isPopup && template.picture ? (
          <div>
            <span className="field__label">Picture</span>
            <div className="row">
              <Button onClick={() => fileRef.current?.click()} busy={picBusy} disabled={busy}>
                <ImagePlus aria-hidden="true" />
                {imageId === null ? 'Add a picture' : 'Change picture'}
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
          </div>
        ) : null}

        <h3 className="bed__h">When it shows</h3>
        {promotions || owner ? (
          <SelectField
            label="Promotion"
            value={promotionId ?? ''}
            hint={
              owner
                ? 'It shows only while this promotion is on, and stops when the promotion stops.'
                : 'Link one and the banner turns on and off with it.'
            }
            onChange={(e) => setPromotionId(e.target.value || null)}
          >
            <option value="">Not part of a promotion</option>
            {(promotions ?? [])
              .filter((p) => p.status !== 'archived' || p.id === promotionId)
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            {owner && !(promotions ?? []).some((p) => p.id === owner.id) ? (
              <option value={owner.id}>{owner.name}</option>
            ) : null}
          </SelectField>
        ) : null}
        <div className="grid2">
          <TextField
            label="Starts"
            type="datetime-local"
            value={startsAt}
            hint={owner ? 'Empty means with the promotion.' : 'Empty means now.'}
            onChange={(e) => setStartsAt(e.target.value)}
          />
          <TextField
            label="Ends"
            type="datetime-local"
            value={endsAt}
            max={owner?.endsAt ? localInput(owner.endsAt) : undefined}
            hint={
              owner?.endsAt
                ? `Empty means with the promotion, ${dateTime(owner.endsAt)}. It can’t be later.`
                : owner
                  ? 'Empty means with the promotion.'
                  : 'Empty means no end.'
            }
            onChange={(e) => setEndsAt(e.target.value)}
          />
        </div>

        {isPopup ? (
          <>
            <h3 className="bed__h">Who sees it</h3>
            <div className="stack stack--tight">
              <SelectField
                label="Audience"
                value={audienceId ?? ''}
                onChange={(e) => setAudienceId(e.target.value === '' ? null : e.target.value)}
              >
                <option value="">Everyone</option>
                {(buckets ?? []).map((b) => (
                  <option key={b.id} value={b.id}>
                    {b.name}
                    {reach?.audiences[b.id] === undefined ? '' : ` (${reach.audiences[b.id]!.toLocaleString('en-NG')})`}
                  </option>
                ))}
                {audienceId !== null && aimed === null ? <option value={audienceId}>Audience not found</option> : null}
              </SelectField>
              {size ? (
                <span className="reach">
                  <Users aria-hidden="true" />
                  {size}
                </span>
              ) : null}
              <span className="field__hint">
                {bucketProblem ??
                  (audienceId === null
                    ? KIND_COPY.everyone.help
                    : aimed
                      ? KIND_COPY[aimed.kind].help
                      : 'We can’t find this audience. Pick another.')}
              </span>
            </div>

            <h3 className="bed__h">How often</h3>
            <div className="grid2">
              <SelectField
                label="One person sees it"
                value={popup.times === null ? '' : String(popup.times)}
                onChange={(e) => rule('times', e.target.value === '' ? null : Number(e.target.value))}
              >
                {withCurrent(TIMES, popup.times === null ? '' : String(popup.times), `Up to ${popup.times} times`).map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </SelectField>
              {popup.times !== 1 ? (
                <SelectField
                  label="Wait before showing again"
                  value={popup.gapHours}
                  onChange={(e) => rule('gapHours', Number(e.target.value))}
                >
                  {withCurrent(GAPS, popup.gapHours, `${popup.gapHours} hours`).map((o) => (
                    <option key={o.value} value={o.value}>
                      {o.label}
                    </option>
                  ))}
                </SelectField>
              ) : null}
            </div>
            <Segmented<PopupSettings['countBy']>
              label="Count it for"
              value={popup.countBy}
              onChange={(v) => rule('countBy', v)}
              options={[
                { value: 'device', label: 'Each device' },
                { value: 'account', label: 'Each customer' },
              ]}
              hint={
                popup.countBy === 'device'
                  ? 'A new phone or laptop starts again from zero.'
                  : 'Signed-in customers share one count on all their devices. Visitors who are not signed in are counted per device.'
              }
            />
            <div className="grid2">
              <SelectField
                label="Opens"
                value={popup.delaySeconds}
                onChange={(e) => rule('delaySeconds', Number(e.target.value))}
              >
                {withCurrent(DELAYS, popup.delaySeconds, `After ${popup.delaySeconds} seconds`).map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </SelectField>
              <SelectField label="Pages" value={popup.pages} onChange={(e) => rule('pages', e.target.value as PopupPages)}>
                {PAGES.map((o) => (
                  <option key={o.value} value={o.value}>
                    {o.label}
                  </option>
                ))}
              </SelectField>
            </div>
            <Checkbox
              label="Show the end date on the popup"
              checked={popup.showEnd}
              hint={popup.showEnd && lastDay.length === 0 ? 'Set an end date first.' : undefined}
              onChange={(v) => rule('showEnd', v)}
            />
            <p className="bed__sum">{popupLimitWords(popup)} Pressing the button also ends it for that person.</p>
          </>
        ) : null}

        <TextField
          label="Order"
          type="number"
          min={0}
          step={1}
          value={priority}
          hint="Only one shows at a time. The highest number goes first."
          onChange={(e) => setPriority(e.target.value)}
        />
        {owner && (banner === null || banner.status === 'draft') ? (
          <span className="field__hint">
            <Link2 aria-hidden="true" className="bed__inline" /> It stays a draft until {owner.name} is turned on.
          </span>
        ) : null}
        {error ? (
          <span className="field__error" role="alert">
            {error}
          </span>
        ) : null}
      </div>
    </Modal>
  );
}

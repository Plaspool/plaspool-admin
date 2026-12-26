import { X } from 'lucide-react';
import type { PopupTemplate } from '../../../shared/marketing/popups';
import { StoredImg } from '../advanced/components/StoredImg';

export interface PreviewWords {
  title: string;
  body: string;
  ctaText: string;
  imageId: string | null;
  ends: string | null;
}

/** The shop's popup, drawn small. The real one is `popup-card.tsx` in the storefront. */
export function PopupPreview({ template, words, phone }: { template: PopupTemplate; words: PreviewWords; phone: boolean }) {
  const picture =
    template === 'offer' ? null : words.imageId !== null ? (
      <StoredImg blobId={words.imageId} alt="" className="pp__img" />
    ) : (
      <span className="pp__img pp__img--none">Your picture</span>
    );
  return (
    <div className={`pp${phone ? ' pp--phone' : ''}`} aria-label="Preview" role="img">
      <div className="pp__page" aria-hidden="true">
        <i /> <i /> <i /> <i /> <i /> <i />
      </div>
      <div className={`pp__card pp__card--${template}`}>
        <span className="pp__x">
          <X aria-hidden="true" />
        </span>
        {picture ? <div className="pp__pic">{picture}</div> : null}
        <div className="pp__copy">
          {words.ends ? <span className="pp__ends">{words.ends}</span> : null}
          <strong>{words.title || 'Your title'}</strong>
          {words.body ? <p>{words.body}</p> : null}
          {words.ctaText ? <span className="pp__btn">{words.ctaText}</span> : null}
        </div>
      </div>
    </div>
  );
}

export function TemplateMark({ template }: { template: PopupTemplate }) {
  return (
    <span className={`tplmark tplmark--${template}`} aria-hidden="true">
      <span className="tplmark__pic" />
      <span className="tplmark__copy">
        <i />
        <i />
        <b />
      </span>
    </span>
  );
}

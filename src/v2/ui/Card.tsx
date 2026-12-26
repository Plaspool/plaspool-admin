import { useState, type ReactNode } from 'react';
import { ChevronDown } from 'lucide-react';

/**
 * The card section every detail screen composes: a title row with one optional
 * action on the right, then the body. It formalises what the design gallery
 * had been doing ad hoc — the class names live in one place now, which is the
 * whole reason it is a component.
 */
export function Card({
  title,
  action,
  flush = false,
  children,
}: {
  title?: string;
  /** One control, right-aligned on the title row — "Add variant", "View all". */
  action?: ReactNode;
  /** Removes body padding, for a card whose content is a full-bleed table. */
  flush?: boolean;
  children: ReactNode;
}) {
  return (
    <section className="card">
      {title ? (
        <div className="card__head">
          <h2 className="card__title">{title}</h2>
          {action}
        </div>
      ) : null}
      {flush ? children : <div className="card__body stack">{children}</div>}
    </section>
  );
}

/**
 * A card that opens. The head is the button, so the whole row is a tap target
 * rather than a small chevron; `summary` is what the closed state says about
 * what is inside, which is the difference between a collapsed section and a
 * hidden one.
 */
export function Disclosure({
  title,
  summary,
  defaultOpen = false,
  open,
  onOpenChange,
  spotlight,
  children,
}: {
  title: string;
  /** Shown while closed, so a folded section still reads as relevant. */
  summary?: ReactNode;
  defaultOpen?: boolean;
  /** Pass both to drive it from outside — e.g. to open a fold holding a field
   *  the person got wrong but cannot see. */
  open?: boolean;
  onOpenChange?: (next: boolean) => void;
  spotlight?: string;
  children: ReactNode;
}) {
  const [inner, setInner] = useState(defaultOpen);
  const isSet = open !== undefined;
  const shown = isSet ? open : inner;
  const toggle = (next: boolean) => {
    if (!isSet) setInner(next);
    onOpenChange?.(next);
  };
  return (
    <section data-spotlight={spotlight} className="card fold">
      <button
        type="button"
        className="fold__head"
        aria-expanded={shown}
        onClick={() => toggle(!shown)}
      >
        <span className="fold__titles">
          <span className="card__title">{title}</span>
          {!shown && summary ? <span className="fold__summary">{summary}</span> : null}
        </span>
        <ChevronDown className="fold__chev" size={16} aria-hidden />
      </button>
      {shown ? <div className="card__body stack">{children}</div> : null}
    </section>
  );
}

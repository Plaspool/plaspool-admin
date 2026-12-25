import { useEffect, useId, useMemo, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Check, ChevronsUpDown, Plus, Search, X } from 'lucide-react';
import { Float } from './Float';

/**
 * THE dropdowns, drawn by us rather than by the operating system.
 *
 * A native `<select>` is the right control until it opens: the moment it does, the
 * list belongs to Windows / Android / iOS and the admin's own type, spacing, check
 * column and descriptions are gone — and a menu of one-word options ("Fixed amount",
 * "Yes", "Items in cart") is exactly the case where the sentence beside each choice
 * is what makes it the right one. `StatusPicker` and `SearchSelect` already settled
 * this argument for their own screens; these two are the same decision, generalized:
 *
 *   · `Picker` — choose ONE. Trigger sized for a form row (`field`) or for sitting
 *     inline in a sentence of pills (`pill`, the add-on rule rows).
 *   · `MultiPicker` — choose ANY NUMBER from a vocabulary. Chips join the trigger so
 *     what is chosen reads at a glance, the way `AddOnRules`' product condition
 *     already does. Neither takes free text: a name that is not in the catalogue is a
 *     typo wearing a value, and the whole point of these two is that a scope is
 *     CHOSEN from what the shop actually sells.
 *
 * Both ride `Float`, so a panel opened inside a card, a modal body or a sticky table
 * cell is never clipped, and both keep the listbox contract the native control had:
 * `aria-haspopup` / `aria-expanded` on the trigger, `role="listbox"` on the panel,
 * `role="option"` + `aria-selected` on the rows, arrows to move, Enter to take,
 * Escape to dismiss (Float consumes it before any enclosing modal sees it).
 */

export interface PickerOption<T extends string> {
  value: T;
  label: string;
  /** One line under the label — what choosing it actually means. */
  description?: string;
  disabled?: boolean;
  /** Why it is disabled, as the pointer title. */
  title?: string;
}

const ARROW_KEYS = ['ArrowDown', 'ArrowUp', 'Home', 'End', 'Enter', ' '];

/**
 * THE COUNT UNDER A MULTI-PICKER, with a denominator that means something.
 *
 * This used to print `max` — the cap the ROUTE enforces — whatever the shop
 * actually held, so a two-category catalogue read "2 of 20 chosen": a number
 * matching nothing on screen, next to a panel holding two rows. The ceiling a
 * person can reach is the smaller of the vocabulary offered and the cap, and
 * that is what goes under the count. Before the vocabulary arrives the count
 * stands alone rather than dividing by zero (both fetches are swallowed on
 * failure, so an empty option list is a real state and not a bug).
 */
function chosenCaption(chosen: number, pool: number, max?: number): string {
  if (pool === 0) return `${chosen} chosen.`;
  const ceiling = max === undefined ? pool : Math.min(pool, max);
  if (max !== undefined && pool > max && chosen >= max) {
    return `${chosen} of ${ceiling} chosen — the most this field can hold.`;
  }
  return `${chosen} of ${ceiling} chosen.`;
}

function useListNavigation<T extends string>(
  open: boolean,
  options: readonly PickerOption<T>[],
  hot: number,
  setHot: (next: number) => void,
  pick: (value: T) => void,
) {
  return (event: { key: string; preventDefault: () => void }) => {
    if (!open || !ARROW_KEYS.includes(event.key)) return;
    event.preventDefault();
    const step = (from: number, dir: 1 | -1) => {
      /* Disabled rows are visible but unreachable, the same rule `.select`'s
         DISABLED option follows by staying greyed rather than disappearing. */
      let at = from;
      for (let guard = 0; guard < options.length; guard += 1) {
        at = (at + dir + options.length) % options.length;
        if (!options[at]?.disabled) return at;
      }
      return from;
    };
    if (event.key === 'ArrowDown') setHot(step(hot, 1));
    else if (event.key === 'ArrowUp') setHot(step(hot, -1));
    else if (event.key === 'Home') setHot(Math.max(0, options.findIndex((o) => !o.disabled)));
    else if (event.key === 'End') setHot(Math.max(0, options.map((o) => !o.disabled).lastIndexOf(true)));
    else {
      const hit = options[hot];
      if (hit && !hit.disabled) pick(hit.value);
    }
  };
}

/** Choose ONE, from a panel we draw. */
export function Picker<T extends string>({
  label,
  value,
  options,
  onChange,
  disabled = false,
  variant = 'field',
  placeholder = 'Choose…',
  hint,
  style,
}: {
  /** Accessible name for the control, and the visible label in the `field` shape. */
  label: string;
  value: T;
  options: readonly PickerOption<T>[];
  onChange: (next: T) => void;
  disabled?: boolean;
  /** `field` sits under a label in a form; `pill` sits inline in a sentence. */
  variant?: 'field' | 'pill';
  placeholder?: string;
  hint?: ReactNode;
  style?: CSSProperties;
}) {
  const [open, setOpen] = useState(false);
  const [hot, setHot] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const base = useId();
  const listId = `${base}-list`;
  const optId = (i: number) => `${base}-${i}`;
  /* Name and explanation apart — see the option markup below. */
  const nameId = (i: number) => `${base}-${i}n`;
  const descId = (i: number) => `${base}-${i}d`;
  const current = options.find((o) => o.value === value);

  useEffect(() => {
    if (!open) return;
    setHot(Math.max(0, options.findIndex((o) => o.value === value)));
    // eslint-disable-next-line react-hooks/exhaustive-deps -- open-time snapshot
  }, [open]);

  useEffect(() => {
    listRef.current?.querySelector('.pickr__opt.is-hot')?.scrollIntoView({ block: 'nearest' });
  }, [hot]);

  function pick(next: T) {
    setOpen(false);
    trigger.current?.focus();
    if (next !== value) onChange(next);
  }

  const onKeyDown = useListNavigation(open, options, hot, setHot, pick);

  const body = (
    <>
      <button
        ref={trigger}
        type="button"
        className={variant === 'pill' ? 'pickr__trigger pickr__trigger--pill' : 'pickr__trigger'}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-controls={open ? listId : undefined}
        aria-activedescendant={open ? optId(hot) : undefined}
        aria-label={variant === 'pill' ? label : undefined}
        disabled={disabled}
        onClick={() => setOpen((v) => !v)}
        onKeyDown={onKeyDown}
      >
        <span className="pickr__text">{current?.label ?? placeholder}</span>
        <ChevronsUpDown aria-hidden="true" />
      </button>
      <Float
        open={open}
        anchor={trigger}
        align="left"
        className="pickr__panel"
        onClose={(opts) => {
          setOpen(false);
          if (opts?.refocus) trigger.current?.focus();
        }}
      >
        <div className="pickr__list" role="listbox" aria-label={label} id={listId} ref={listRef} onKeyDown={onKeyDown}>
          {options.map((opt, i) => (
            <button
              key={opt.value}
              id={optId(i)}
              type="button"
              role="option"
              aria-selected={opt.value === value}
              /* NAME AND MEANING APART. Two bare spans inside the button make its
                 accessible name the concatenation the tree computes, and a reader
                 hears "Free deliveryWaives the delivery charge" — one glued word
                 where there are supposed to be two facts. Naming the button from
                 the label alone and passing the sentence as its DESCRIPTION is what
                 a native <option>'s label and its hint already are to the eye. Only
                 wired when a description exists: without one the natural name is
                 already exactly the label, the tick being aria-hidden. */
              aria-labelledby={opt.description ? nameId(i) : undefined}
              aria-describedby={opt.description ? descId(i) : undefined}
              disabled={opt.disabled}
              title={opt.title}
              className={i === hot ? 'pickr__opt is-hot' : 'pickr__opt'}
              onMouseEnter={() => setHot(i)}
              onClick={() => pick(opt.value)}
            >
              <span className="pickr__check" aria-hidden="true">
                {opt.value === value ? <Check /> : null}
              </span>
              <span className="pickr__stack">
                <span className="pickr__label" id={nameId(i)}>
                  {opt.label}
                </span>
                {opt.description ? (
                  <span className="pickr__desc" id={descId(i)}>
                    {opt.description}
                  </span>
                ) : null}
              </span>
            </button>
          ))}
        </div>
      </Float>
    </>
  );

  if (variant === 'pill') return <span className="pickr pickr--pill">{body}</span>;
  return (
    <div className="field pickr" style={style}>
      <span className="field__label">{label}</span>
      {body}
      {hint ? <span className="field__hint">{hint}</span> : null}
    </div>
  );
}

/** Choose ANY NUMBER from a vocabulary, with the choices shown as chips. */
export function MultiPicker<T extends string>({
  label,
  value,
  options,
  onChange,
  placeholder,
  addLabel,
  emptyText = 'Nothing in the catalogue matches that.',
  hint,
  noneHint,
  max,
}: {
  label: string;
  value: T[];
  options: readonly { value: T; label: string; meta?: ReactNode }[];
  onChange: (next: T[]) => void;
  /** What the trigger says while nothing is chosen — the unrestricted reading. */
  placeholder: string;
  /** The trigger's label once something is chosen ("Add a category"). */
  addLabel: string;
  emptyText?: string;
  hint?: string;
  /** The sentence under the control when nothing is chosen. */
  noneHint?: string;
  /** Refuses a further choice at this many, mirroring the server's cap. */
  max?: number;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [hot, setHot] = useState(0);
  const trigger = useRef<HTMLButtonElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const base = useId();
  const listId = `${base}-list`;
  const optId = (i: number) => `${base}-${i}`;
  const nameId = (i: number) => `${base}-${i}n`;
  const metaId = (i: number) => `${base}-${i}m`;
  const full = max !== undefined && value.length >= max;

  const labelOf = (v: T) => options.find((o) => o.value === v)?.label ?? String(v);
  const matches = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return options;
    return options.filter((o) => o.label.toLowerCase().includes(q));
  }, [options, query]);

  useEffect(() => {
    if (!open) return;
    setQuery('');
    setHot(0);
  }, [open]);

  useEffect(() => {
    listRef.current?.querySelector('.mpick__opt.is-hot')?.scrollIntoView({ block: 'nearest' });
  }, [hot]);

  /* Multi-select keeps the panel OPEN — choosing three categories is one visit —
     so a pick never refocuses the trigger or dismisses anything. */
  function toggle(v: T) {
    if (value.includes(v)) {
      onChange(value.filter((x) => x !== v));
      return;
    }
    if (full) return;
    onChange([...value, v]);
  }

  const box = (
    <div className={value.length ? 'mpick__box' : 'mpick__box mpick__box--empty'}>
      {value.map((v) => (
        <span key={v} className="tagin__chip">
          {labelOf(v)}
          <button
            type="button"
            className="tagin__x"
            aria-label={`Remove ${labelOf(v)}`}
            onClick={() => onChange(value.filter((x) => x !== v))}
          >
            <X aria-hidden="true" />
          </button>
        </span>
      ))}
      <button
        ref={trigger}
        type="button"
        className="mpick__add"
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={value.length ? addLabel : `${label} — ${placeholder}`}
        disabled={full}
        title={full ? `At the limit of ${max}.` : undefined}
        onClick={() => setOpen((v) => !v)}
      >
        <Plus aria-hidden="true" />
        {value.length ? addLabel : placeholder}
        <ChevronsUpDown aria-hidden="true" />
      </button>
    </div>
  );

  return (
    <div className="field mpick">
      <span className="field__label">{label}</span>
      {box}
      {value.length === 0 && noneHint ? (
        <span className="field__hint">{noneHint}</span>
      ) : null}
      {value.length > 0 && hint ? <span className="field__hint">{hint}</span> : null}
      {value.length > 0 ? (
        <span className="field__hint">{chosenCaption(value.length, options.length, max)}</span>
      ) : null}
      <Float
        open={open}
        anchor={trigger}
        align="left"
        className="mpick__panel"
        onClose={(opts) => {
          setOpen(false);
          if (opts?.refocus) trigger.current?.focus();
        }}
      >
        <div className="sselect__search">
          <Search aria-hidden="true" />
          <input
            autoFocus
            value={query}
            role="combobox"
            aria-expanded={open}
            aria-controls={listId}
            aria-activedescendant={matches.length ? optId(Math.min(hot, matches.length - 1)) : undefined}
            placeholder={`Search ${label.toLowerCase()}…`}
            aria-label={`Search ${label.toLowerCase()}`}
            onChange={(e) => {
              setQuery(e.target.value);
              setHot(0);
            }}
            onKeyDown={(e) => {
              if (e.key === 'ArrowDown') {
                e.preventDefault();
                setHot((h) => Math.min(h + 1, Math.max(matches.length - 1, 0)));
              } else if (e.key === 'ArrowUp') {
                e.preventDefault();
                setHot((h) => Math.max(h - 1, 0));
              } else if (e.key === 'Enter') {
                e.preventDefault();
                const hit = matches[hot];
                if (hit) toggle(hit.value);
              }
            }}
          />
        </div>
        <div className="mpick__list" role="listbox" aria-multiselectable aria-label={label} id={listId} ref={listRef}>
          {matches.length === 0 ? (
            <div className="sselect__empty">
              {options.length === 0 ? 'The catalogue is empty — nothing to choose yet.' : emptyText}
            </div>
          ) : (
            matches.map((opt, i) => {
              const on = value.includes(opt.value);
              return (
                <button
                  key={opt.value}
                  id={optId(i)}
                  type="button"
                  role="option"
                  aria-selected={on}
                  /* The same split as `Picker`: the name is the category, the count
                     beside it is its description, and neither runs into the other. */
                  aria-labelledby={opt.meta !== undefined ? nameId(i) : undefined}
                  aria-describedby={opt.meta !== undefined ? metaId(i) : undefined}
                  disabled={!on && full}
                  title={!on && full ? `At the limit of ${max}.` : undefined}
                  className={i === hot ? 'mpick__opt is-hot' : 'mpick__opt'}
                  onMouseEnter={() => setHot(i)}
                  onClick={() => toggle(opt.value)}
                >
                  <span className={on ? 'mpick__mark is-on' : 'mpick__mark'} aria-hidden="true">
                    {on ? <Check /> : null}
                  </span>
                  <span className="sselect__label" id={nameId(i)}>
                    {opt.label}
                  </span>
                  {opt.meta !== undefined ? (
                    <span className="sselect__meta" id={metaId(i)}>
                      {opt.meta}
                    </span>
                  ) : null}
                </button>
              );
            })
          )}
        </div>
        <div className="mpick__foot">
          <button type="button" className="mpick__clear" disabled={value.length === 0} onClick={() => onChange([])}>
            Clear
          </button>
          <button type="button" className="mpick__done" onClick={() => { setOpen(false); trigger.current?.focus(); }}>
            Done
          </button>
        </div>
      </Float>
    </div>
  );
}

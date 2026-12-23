import { useMemo, useRef, useState, type InputHTMLAttributes, type ReactNode } from 'react';
import { Float } from './Float';
import { useFieldIds } from './Field';

/**
 * A text field that finishes your sentence.
 *
 * `SearchSelect` is a SELECT — one of its rows must win, and the value it
 * holds is one of their keys. This is the other half of the pair: the field
 * holds whatever is typed, the list only ever SUGGESTS, and a name the list has
 * never heard of is still a perfectly good value. That distinction is the whole
 * component; a select used where free text is valid is a wall, and a free text
 * box used where a known spelling exists is how `Abuja` ends up stored against
 * `Lagos`.
 *
 * Three rules hold it together:
 *
 *  - **The panel opens only while the field has focus, and only when something
 *    matches.** No matches is silence, not "Nothing matches that" — a message
 *    implies the typed name was refused, and it was not. Typing further is
 *    always allowed.
 *  - **Rows answer on `mousedown`, not `click`.** Blur fires before click, so a
 *    row that closed the panel on blur would vanish from under the pointer —
 *    the reason `TagInput`'s chips do the same.
 *  - **Escape closes the list and keeps the text.** In a tag box Escape clears a
 *    half-typed draft; here it would be throwing away an address someone typed.
 *
 * Keyboard: arrows move the highlight, Enter takes it. Enter with nothing
 * highlighted does nothing at all, so a form that submits on Enter still
 * submits.
 */

/** One suggested spelling. `meta` is the right-aligned context — the state a town sits in. */
export interface ComboBoxOption {
  value: string;
  meta?: ReactNode;
}

/**
 * Enough rows to answer a two-letter prefix without a scrollbar, few enough
 * that the panel never grows so tall it sits on the control below the field.
 */
const SHOWN = 9;

export function ComboBox<T extends ComboBoxOption>({
  label,
  hint,
  error,
  value,
  options,
  onChange,
  onPick,
  ...rest
}: {
  label: string;
  hint?: ReactNode;
  error?: string | null;
  value: string;
  options: T[];
  /** Every keystroke, including the one a row chooses. */
  onChange: (next: string) => void;
  /**
   * Chose a row rather than typing it, and here is the whole row — for a pick
   * that fills a second field, like the state a town belongs to. The text still
   * goes through `onChange` first, so a caller that only reads the text needs no
   * handler at all and can never be left with a half-updated box.
   */
  onPick?: (picked: T) => void;
} & Omit<InputHTMLAttributes<HTMLInputElement>, 'id' | 'value' | 'onChange'>) {
  const { id, hintId, errorId, describedBy } = useFieldIds(hint, error);
  const [open, setOpen] = useState(false);
  const [hot, setHot] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const listId = `${id}-list`;

  const matches = useMemo(() => {
    const q = value.trim().toLowerCase();
    if (!q) return options.slice(0, SHOWN);
    /* Prefix before substring: typing `la` should offer Lagos on the first row,
       not `Port Harcourt` because a harboUR contains it. */
    const starts: T[] = [];
    const contains: T[] = [];
    for (const o of options) {
      const name = o.value.toLowerCase();
      if (name.startsWith(q)) starts.push(o);
      else if (name.includes(q)) contains.push(o);
    }
    return [...starts, ...contains].slice(0, SHOWN);
  }, [options, value]);

  /* Says so, rather than letting nine rows look like the whole vocabulary:
     thirty-seven states do not fit, and a list that stops without saying it
     has been cut off is read as "these are the ones they accept". */
  const hidden = useMemo(
    () => {
      const q = value.trim().toLowerCase();
      const hit = (o: T) => {
        const name = o.value.toLowerCase();
        return !q || name.startsWith(q) || name.includes(q);
      };
      return options.filter(hit).length - matches.length;
    },
    [options, value, matches],
  );

  const showPop = open && matches.length > 0;

  function pick(picked: T) {
    setOpen(false);
    onChange(picked.value);
    onPick?.(picked);
  }

  return (
    <div className="field">
      <label className="field__label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        ref={input}
        className={error ? 'input input--invalid' : 'input'}
        role="combobox"
        aria-invalid={error ? true : undefined}
        aria-describedby={describedBy}
        aria-expanded={showPop}
        aria-controls={showPop ? listId : undefined}
        aria-autocomplete="list"
        aria-activedescendant={showPop ? `${listId}-${hot}` : undefined}
        autoComplete="off"
        {...rest}
        value={value}
        onChange={(e) => {
          setOpen(true);
          setHot(0);
          onChange(e.target.value);
        }}
        onFocus={(e) => {
          setOpen(true);
          setHot(0);
          rest.onFocus?.(e);
        }}
        onBlur={(e) => {
          setOpen(false);
          rest.onBlur?.(e);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            if (!open) return;
            e.stopPropagation();
            setOpen(false);
          } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
            if (matches.length === 0) return;
            e.preventDefault();
            setOpen(true);
            setHot((h) =>
              e.key === 'ArrowDown'
                ? Math.min(h + 1, matches.length - 1)
                : Math.max(h - 1, 0),
            );
          } else if (e.key === 'Enter' && showPop && matches[hot]) {
            e.preventDefault();
            pick(matches[hot]!);
          }
          rest.onKeyDown?.(e);
        }}
      />
      {/* Floated for the same reason the other popups are: these fields live in
          cards, which clip. Escape is the input's own, so the float opts out. */}
      <Float
        open={showPop}
        anchor={input}
        align="left"
        className="sselect__panel"
        dismissOnEscape={false}
        onClose={() => setOpen(false)}
      >
        {/* The listbox is the ROWS' parent, not the portal wrapper, so that is
            where the role and `aria-controls` point — same as `SearchSelect`. */}
        <div className="sselect__list" id={listId} role="listbox" aria-label={label}>
          {matches.map((opt, i) => (
            <button
              key={opt.value}
              id={`${listId}-${i}`}
              type="button"
              role="option"
              aria-selected={i === hot}
              className={i === hot ? 'sselect__opt is-hot' : 'sselect__opt'}
              /* mousedown: see the rule at the top of this file. */
              onMouseDown={(e) => {
                e.preventDefault();
                pick(opt);
              }}
              onMouseEnter={() => setHot(i)}
            >
              <span className="sselect__label">{opt.value}</span>
              {opt.meta !== undefined ? <span className="sselect__meta">{opt.meta}</span> : null}
            </button>
          ))}
          {hidden > 0 ? <div className="sselect__empty">{hidden} more — keep typing</div> : null}
        </div>
      </Float>
      {hint ? (
        <span className="field__hint" id={hintId}>
          {hint}
        </span>
      ) : null}
      {error ? (
        <span className="field__error" id={errorId}>
          {error}
        </span>
      ) : null}
    </div>
  );
}

import { useState, type ReactNode } from 'react';
import { Check, ChevronDown } from 'lucide-react';

/**
 * A STEP RAIL AND AN ADVANCED DISCLOSURE — the two shapes every multi-part setting
 * in this admin needs, lifted out of `PromotionNew.tsx` so the next long form does
 * not have to become one long form.
 *
 * ── WHY A WIZARD AND NOT A SCROLL ──────────────────────────────────────────
 * The promotions screen used to be specified as a form with seven sections. Seven
 * sections is one page of sixty-odd fields, and the owner's first job there is to
 * find the three that matter. A step asks one question at a time in the order the
 * answers actually depend on each other — what the offer is comes before who may
 * join, because `joinMode` changes what evidence means.
 *
 * THE RAIL IS ALWAYS CLICKABLE, IN BOTH DIRECTIONS. A wizard that locks step five
 * until step three is valid is a wizard that hides whether step five was ever
 * understood. `done` only decorates: a tick says "this one is settled", and a tick
 * that also acted as a gate would be a lie the moment a later answer invalidated it.
 * Validation happens on `Next` and on `Create`, where it produces a sentence on the
 * field rather than a disabled control with no explanation.
 *
 * ── ADVANCED IS A DISCLOSURE, NOT A SECOND-CLASS CITIZEN ──────────────────
 * Every option the server accepts is reachable from this UI; the ones outside the
 * recommended shape live behind `Advanced` on their own step. This is the
 * `OrderManual.tsx` pattern (`mo__disclosure`) restated as a component, and it keeps
 * the three properties that pattern was chosen for:
 *
 * - The recommended value is set and VISIBLE, so the common case is one field, not a
 *   search for it.
 * - Nothing is hidden *from* the model — opening the panel is the only step between a
 *   default and an unusual programme.
 * - `reveal()` lets a caller force a panel open when the SERVER named a field inside
 *   it, so a 400 never reports an error about a box the reader cannot see.
 */

export interface WizardStep {
  id: string;
  /** The two or three words on the rail. */
  label: string;
  /** The question this step answers, shown under the label on wide screens and in
   *  the step's own heading everywhere. */
  hint?: string;
}

export function WizardRail({
  steps,
  current,
  done,
  onJump,
}: {
  steps: WizardStep[];
  current: string;
  /** Steps whose answers are currently valid. */
  done?: Record<string, boolean>;
  onJump: (id: string) => void;
}) {
  return (
    <ol className="wz__rail" aria-label="Promotion steps">
      {steps.map((step, i) => {
        const isCurrent = step.id === current;
        const isDone = Boolean(done?.[step.id]) && !isCurrent;
        return (
          <li key={step.id}>
            <button
              type="button"
              className={
                isCurrent ? 'wz__step is-current' : isDone ? 'wz__step is-done' : 'wz__step'
              }
              aria-current={isCurrent ? 'step' : undefined}
              onClick={() => onJump(step.id)}
            >
              <span className="wz__dot" aria-hidden="true">
                {isDone ? <Check /> : i + 1}
              </span>
              <span className="wz__words">
                <span className="wz__label">{step.label}</span>
                {step.hint ? <span className="wz__hint">{step.hint}</span> : null}
              </span>
            </button>
          </li>
        );
      })}
    </ol>
  );
}

/**
 * The open/closed fact plus the one imperative the error path needs.
 *
 * `initial` is where a caller says "this panel is already holding answers" — an edit
 * opens Advanced when the fields inside it are non-default, because a form that hides
 * somebody's own saved values looks like a form that lost them.
 */
export function useAdvanced(initial = false) {
  const [open, setOpen] = useState(initial);
  /* `onToggle` is the name the `Advanced` panel takes, so a caller can spread the hook
     straight into it — the three panels on a step are one object, not four bindings. */
  return {
    open,
    onToggle: () => setOpen((v) => !v),
    reveal: () => setOpen(true),
    setOpen,
  };
}

export function Advanced({
  id,
  title = 'Advanced',
  sub,
  open,
  onToggle,
  children,
}: {
  /** Must match the panel's own `id` for `aria-controls`. */
  id: string;
  title?: string;
  /** What is behind the panel, in one line — the sentence that tells an owner they
   *  do or do not need to open it. Never "More options". */
  sub: ReactNode;
  open: boolean;
  onToggle: () => void;
  children: ReactNode;
}) {
  return (
    <section className="card wz__adv">
      <button
        type="button"
        className="wz__disclosure"
        aria-expanded={open}
        aria-controls={id}
        onClick={onToggle}
      >
        <span>
          <span className="card__title">{title}</span>
          <span className="wz__disclosure-sub">{sub}</span>
        </span>
        <ChevronDown aria-hidden="true" className={open ? 'wz__chev is-open' : 'wz__chev'} />
      </button>
      {open ? (
        <div id={id} className="card__body stack">
          {children}
        </div>
      ) : null}
    </section>
  );
}

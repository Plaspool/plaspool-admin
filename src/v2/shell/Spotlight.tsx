import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Check, Copy, MousePointer2, X } from 'lucide-react';
import { apiFetch } from '../../data/api';
import type { Guide, GuideStep } from '../../../shared/guides';
import { Loopy } from '../assistant/Loopy';
import { useToast } from '../ui/Toast';
import { markGuideDone } from './guides-done';

const KEY = 'plaspool.guide';
const PAD = 6;
const GAP = 16;
const CARD_WIDTH = 272;
const ARROW_INSET = 22;
const POINTER = 30;

interface Run {
  guide: Guide;
  index: number;
  /** Steps passed over, which mean the guide was not really finished. */
  skipped?: number[];
}

interface Box {
  top: number;
  left: number;
  width: number;
  height: number;
}

function stored(): Run | null {
  try {
    return JSON.parse(sessionStorage.getItem(KEY) ?? 'null') as Run | null;
  } catch {
    return null;
  }
}

const START = 'plaspool:guide';
const SEARCH_MS = 200;
/** Where each plain-words anchor looks, and where the words sit inside a match. */
const BY_WORDS: Record<string, { in: string; words?: string }> = {
  field: { in: '.field, label.check, label.tsel__show', words: '.field__label, label' },
  button: { in: '.btn, .menu__item, [role="menuitem"], .cellbtn, .fold__head, main button, .modal button' },
  section: { in: '.card', words: '.card__title' },
  row: { in: '.main tbody tr' },
};
const tidy = (text: string | null | undefined) => (text ?? '').replace(/…/g, '').replace(/\s+/g, ' ').trim().toLowerCase();
const visible = (el: HTMLElement) => el.getClientRects().length > 0 && !el.closest('.spot, .lp-panel, .lp-dock');

function wordsOf(el: HTMLElement, inner?: string): string[] {
  const at = inner ? (el.querySelector<HTMLElement>(inner) ?? el) : el;
  return [tidy(el.getAttribute('aria-label')), tidy(at.textContent)];
}

/** Runs a guide straight away, for one that arrived with an answer instead of through a link. */
export function startGuide(guide: Guide): void {
  window.dispatchEvent(new CustomEvent(START, { detail: guide }));
}

/** The last visible match, because a window opened over the page mounts after it. */
function find({ anchor, target }: GuideStep): HTMLElement | null {
  if (anchor === 'screen') return null;
  const by = BY_WORDS[anchor];
  if (!by) {
    const all = [...document.querySelectorAll<HTMLElement>(`[data-spotlight="${CSS.escape(anchor)}"]`)];
    return all.reverse().find(visible) ?? null;
  }
  const wanted = tidy(target);
  if (!wanted) return null;
  const all = [...document.querySelectorAll<HTMLElement>(by.in)].reverse().filter(visible);
  const matching = (test: (words: string) => boolean) => all.find((el) => wordsOf(el, by.words).some(test)) ?? null;
  return (
    matching((words) => words === wanted) ??
    matching((words) => words.startsWith(wanted)) ??
    (anchor === 'row' ? matching((words) => words.includes(wanted)) : null)
  );
}

/** The one box to type in, when there is exactly one. */
function typedIn(el: HTMLElement | null): HTMLInputElement | HTMLTextAreaElement | null {
  const typed = 'input:not([type="checkbox"]):not([type="radio"]):not([type="file"]), textarea';
  if (el?.matches(typed)) return el as HTMLInputElement;
  const all = el?.querySelectorAll<HTMLInputElement | HTMLTextAreaElement>(typed);
  return all?.length === 1 ? all[0]! : null;
}

function useAnchor(step: GuideStep | null): { box: Box | null; blank: boolean; found: RefObject<HTMLElement | null> } {
  const [box, setBox] = useState<Box | null>(null);
  const [blank, setBlank] = useState(false);
  const found = useRef<HTMLElement | null>(null);
  useEffect(() => {
    let frame = 0;
    let searched = 0;
    found.current = null;
    const measure = (now: number) => {
      const before = found.current;
      if (step && now - searched > SEARCH_MS) {
        searched = now;
        found.current = find(step);
      }
      const el = found.current;
      if (el && el !== before) {
        const r = el.getBoundingClientRect();
        if (r.top < 60 || r.bottom > window.innerHeight - 40) {
          el.scrollIntoView({ block: 'center' });
          /* It scrolls the locked window too, which would cut off the top bar. */
          document.documentElement.scrollTop = 0;
        }
        /* Not on a phone, where the keyboard would cover the tip. */
        if (step?.advance === 'input' && window.matchMedia('(hover: hover)').matches) typedIn(el)?.focus({ preventScroll: true });
      }
      setBlank(step?.advance === 'input' && typedIn(el)?.value.trim() === '');
      const r = el?.isConnected ? el.getBoundingClientRect() : undefined;
      const next = r && r.width > 0 ? { top: r.top, left: r.left, width: r.width, height: r.height } : null;
      setBox((was) =>
        was === next ||
        (was && next && was.top === next.top && was.left === next.left && was.width === next.width && was.height === next.height)
          ? was
          : next,
      );
      frame = requestAnimationFrame(measure);
    };
    frame = requestAnimationFrame(measure);
    return () => cancelAnimationFrame(frame);
  }, [step]);
  return { box, blank, found };
}

interface Placed {
  style: CSSProperties;
  /** The edge the arrow sits on, so it touches what the tip is about. */
  arrow: 'top' | 'bottom' | null;
}

function placeCard(box: Box | null, height: number): Placed {
  const width = Math.min(CARD_WIDTH, window.innerWidth - GAP * 2);
  if (!box) return { style: { width, bottom: GAP * 2, left: (window.innerWidth - width) / 2 }, arrow: null };
  const middle = box.left + box.width / 2;
  const left = Math.min(Math.max(GAP, middle - width / 2), window.innerWidth - width - GAP);
  const at = Math.min(Math.max(ARROW_INSET, middle - left), width - ARROW_INSET);
  const style = { width, left, '--at': `${at}px` } as CSSProperties;
  const below = box.top + box.height + PAD + GAP;
  if (below + height < window.innerHeight) return { style: { ...style, top: below }, arrow: 'top' };
  const above = box.top - PAD - GAP - height;
  return above > GAP ? { style: { ...style, top: above }, arrow: 'bottom' } : { style: { ...style, bottom: GAP }, arrow: null };
}

/** A guide that visits several screens is counted screen by screen, so a long one does not look endless. */
function progress(steps: GuideStep[], index: number): { label: string; share: number } {
  const starts = steps.flatMap((s, i) => (i === 0 || s.path ? [i] : []));
  const share = ((index + 1) / steps.length) * 100;
  if (starts.length < 2) return { label: steps.length === 1 ? 'Tip' : `Tip ${index + 1} of ${steps.length}`, share };
  return { label: `Part ${starts.filter((i) => i <= index).length} of ${starts.length}`, share };
}

const OPEN = '.modal__scrim, .savebar';
const TROUBLE = '[aria-invalid="true"], [role="alert"], .field__error, .banner--critical, .toast--critical';
const troubles = () => document.querySelectorAll(TROUBLE).length;
const SAVING_FROM_MS = 500;
const SAVING_FOR_MS = 10_000;

/** Runs a guide made by the admin MCP server or by Loopy. It points; it never presses anything itself. */
export function Spotlight() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const toast = useToast();
  const [run, setRun] = useState<Run | null>(stored);
  const [copied, setCopied] = useState(false);
  const [saving, setSaving] = useState(false);
  const [height, setHeight] = useState(180);
  const card = useRef<HTMLDivElement>(null);
  const id = params.get('guide');

  useEffect(() => {
    const start = (event: Event) => {
      const guide = (event as CustomEvent<Guide>).detail;
      setRun({ guide, index: 0 });
      navigate(guide.steps[0]?.path ?? guide.path);
    };
    window.addEventListener(START, start);
    return () => window.removeEventListener(START, start);
  }, [navigate]);

  useEffect(() => {
    if (!id) return;
    let live = true;
    void apiFetch<{ guide: Guide }>(`/guides/${encodeURIComponent(id)}`)
      .then(({ guide }) => live && setRun({ guide, index: 0 }))
      .catch(() => live && toast.show('This guide has expired or belongs to someone else', 'critical'))
      .finally(() => {
        if (!live) return;
        setParams(
          (was) => {
            const next = new URLSearchParams(was);
            next.delete('guide');
            return next;
          },
          { replace: true },
        );
      });
    return () => {
      live = false;
    };
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [id]);

  useEffect(() => {
    try {
      if (run) sessionStorage.setItem(KEY, JSON.stringify(run));
      else sessionStorage.removeItem(KEY);
    } catch {
      /* Private mode: the guide still runs, it just does not survive a reload. */
    }
    setCopied(false);
    setSaving(false);
  }, [run]);

  const step = run?.guide.steps[run.index] ?? null;
  const { box, blank, found } = useAnchor(step);
  const whole = step?.anchor === 'screen';
  const total = run?.guide.steps.length ?? 0;

  const go = (by: number, skip = false) => {
    if (!run) return;
    const rest = (run.skipped ?? []).filter((i) => i !== run.index);
    const skipped = skip ? [...rest, run.index] : rest;
    const index = run.index + by;
    if (index < total) {
      setRun({ ...run, index: Math.max(0, index), skipped });
      return;
    }
    setRun(null);
    if (skipped.length) return;
    markGuideDone(run.guide.id);
    toast.show('All done');
  };

  /* The step before may still be saving, so the next screen waits for its window or save bar to go. */
  const away = step?.path && step.path !== pathname ? step.path : null;
  useEffect(() => {
    if (!away) return;
    const timer = window.setInterval(() => {
      if (!document.querySelector(OPEN)) navigate(away);
    }, 300);
    return () => window.clearInterval(timer);
  }, [away, navigate]);

  /* A press that ends a guide, or a part of one, is usually a save. It only counts once it went through. */
  const next = run?.guide.steps[run.index + 1];
  const settles = !next || Boolean(next.path);
  useEffect(() => {
    if (step?.advance !== 'click') return;
    let timer = 0;
    const onClick = (event: MouseEvent) => {
      const at = event.target as Element;
      if (found.current?.contains(at)) {
        if (settles) setSaving(true);
        else timer = window.setTimeout(() => go(1), 0);
      } else if (!at.closest('.spot')) setSaving(false);
    };
    const onKey = (event: KeyboardEvent) => event.key === 'Escape' && setSaving(false);
    document.addEventListener('click', onClick, true);
    document.addEventListener('keydown', onKey, true);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('click', onClick, true);
      document.removeEventListener('keydown', onKey, true);
    };
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [step, found, settles]);

  useEffect(() => {
    if (!saving) return;
    const since = Date.now();
    const before = troubles();
    const timer = window.setInterval(() => {
      const waited = Date.now() - since;
      if (waited < SAVING_FROM_MS) return;
      if (waited > SAVING_FOR_MS || troubles() > before) setSaving(false);
      else if (!document.querySelector(OPEN) && !found.current?.matches(':disabled, [aria-busy="true"]')) go(1);
    }, 200);
    return () => window.clearInterval(timer);
    /* eslint-disable-next-line react-hooks/exhaustive-deps */
  }, [saving]);

  useLayoutEffect(() => {
    if (card.current) setHeight(card.current.offsetHeight);
  }, [run, copied, box === null]);

  if (!run || !step) return null;

  const lost = !box && !whole;
  const last = run.index + 1 === total;
  const { style, arrow } = placeCard(box, height);
  const { label, share } = progress(run.guide.steps, run.index);
  const pointsRight = box ? box.left + box.width + PAD + POINTER < window.innerWidth : false;
  const body = lost ? 'I cannot see this step here. Finish what is open, or skip it.' : step.body;

  return (
    <div className="spot">
      {box ? (
        <div
          key={run.index}
          className="spot__hole"
          style={{ top: box.top - PAD, left: box.left - PAD, width: box.width + PAD * 2, height: box.height + PAD * 2 }}
        >
          {step.advance === 'click' ? (
            <MousePointer2 className={pointsRight ? 'spot__pointer' : 'spot__pointer is-left'} size={POINTER - 4} aria-hidden="true" />
          ) : null}
        </div>
      ) : null}
      <div ref={card} className={arrow ? `spot__card has-${arrow}` : 'spot__card'} role="dialog" aria-label={run.guide.title} style={style}>
        <div className="spot__head">
          <Loopy size={20} onDark />
          <span title={run.guide.title}>{label}</span>
          <button type="button" className="spot__stop" aria-label="Stop this guide" title="Stop" onClick={() => setRun(null)}>
            <X size={14} aria-hidden="true" />
          </button>
        </div>
        <div key={run.index} className="spot__say" aria-live="polite">
          <h2 className="spot__title">{step.title}</h2>
          {body ? <p className="spot__body">{body}</p> : null}
        </div>
        {step.value && !lost ? (
          <button type="button" className="spot__value" onClick={() => void navigator.clipboard.writeText(step.value!).then(() => setCopied(true))}>
            <span>{step.value}</span>
            {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
            <span className="sr">{copied ? 'Copied' : 'Copy'}</span>
          </button>
        ) : null}
        <div className="spot__foot">
          {run.index > 0 ? (
            <button type="button" className="spot__quiet" onClick={() => go(-1)}>
              Back
            </button>
          ) : null}
          {lost ? (
            <>
              <button
                type="button"
                className="spot__quiet"
                onClick={() => {
                  setRun({ ...run, index: 0, skipped: [] });
                  navigate(run.guide.path);
                }}
              >
                Start again
              </button>
              <button type="button" className="spot__next" onClick={() => go(1, true)}>
                {last ? 'End here' : 'Skip'}
              </button>
            </>
          ) : step.advance === 'click' ? (
            <span className="spot__cue">{saving ? 'Saving' : 'Press the glowing part'}</span>
          ) : blank ? (
            <>
              <span className="spot__cue">Type in the box</span>
              <button type="button" className="spot__quiet" onClick={() => go(1, true)}>
                Skip
              </button>
            </>
          ) : (
            <button type="button" className="spot__next" onClick={() => go(1)}>
              {last ? 'Done' : 'Next'}
            </button>
          )}
        </div>
        <div className="spot__bar" aria-hidden="true">
          <i style={{ width: `${share}%` }} />
        </div>
      </div>
    </div>
  );
}

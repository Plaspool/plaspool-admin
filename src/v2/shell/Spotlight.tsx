import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom';
import { Check, Copy } from 'lucide-react';
import { apiFetch } from '../../data/api';
import type { Guide, GuideStep } from '../../../shared/guides';
import { Button } from '../ui/primitives';
import { useToast } from '../ui/Toast';

const KEY = 'plaspool.guide';
const PAD = 6;
const GAP = 12;
const CARD_WIDTH = 320;

interface Run {
  guide: Guide;
  index: number;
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

function useAnchor(step: GuideStep | null): { box: Box | null; found: RefObject<HTMLElement | null> } {
  const [box, setBox] = useState<Box | null>(null);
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
      }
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
  return { box, found };
}

function placeCard(box: Box | null, height: number): CSSProperties {
  const width = Math.min(CARD_WIDTH, window.innerWidth - GAP * 2);
  if (!box) return { width, bottom: GAP * 2, left: (window.innerWidth - width) / 2 };
  const left = Math.min(Math.max(GAP, box.left + box.width / 2 - width / 2), window.innerWidth - width - GAP);
  const below = box.top + box.height + PAD + GAP;
  if (below + height < window.innerHeight) return { width, left, top: below };
  const above = box.top - PAD - GAP - height;
  return above > GAP ? { width, left, top: above } : { width, left, bottom: GAP };
}

/** Runs a guide made by the admin MCP server or by Loopy. It points; it never presses anything itself. */
export function Spotlight() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const toast = useToast();
  const [run, setRun] = useState<Run | null>(stored);
  const [copied, setCopied] = useState(false);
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
  }, [run]);

  const step = run?.guide.steps[run.index] ?? null;
  const { box, found } = useAnchor(step);
  const whole = step?.anchor === 'screen';
  const total = run?.guide.steps.length ?? 0;

  const go = (by: number) =>
    setRun((was) => {
      if (!was) return null;
      const index = was.index + by;
      return index >= was.guide.steps.length ? null : { ...was, index: Math.max(0, index) };
    });

  /* The step before may still be saving, so the next screen waits for its window or save bar to go. */
  const away = step?.path && step.path !== pathname ? step.path : null;
  useEffect(() => {
    if (!away) return;
    const timer = window.setInterval(() => {
      if (!document.querySelector('.modal__scrim, .savebar')) navigate(away);
    }, 300);
    return () => window.clearInterval(timer);
  }, [away, navigate]);

  useEffect(() => {
    if (step?.advance !== 'click') return;
    const onClick = (event: MouseEvent) => {
      if (found.current?.contains(event.target as Node)) window.setTimeout(() => go(1), 0);
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [step, found]);

  useLayoutEffect(() => {
    if (card.current) setHeight(card.current.offsetHeight);
  }, [run, copied, box === null]);

  if (!run || !step) return null;

  return (
    <div className="spot">
      {box ? (
        <div
          className="spot__hole"
          style={{ top: box.top - PAD, left: box.left - PAD, width: box.width + PAD * 2, height: box.height + PAD * 2 }}
        />
      ) : null}
      <div ref={card} className="spot__card" role="dialog" aria-label={run.guide.title} style={placeCard(box, height)}>
        <p className="spot__count">
          {run.guide.title} · {run.index + 1} of {total}
        </p>
        <h2 className="spot__title">{step.title}</h2>
        <p className="spot__body">{box || whole ? step.body : 'Finish what is open. If this is not on the screen, skip it or start again.'}</p>
        {step.value ? (
          <button
            type="button"
            className="spot__value"
            onClick={() => void navigator.clipboard.writeText(step.value!).then(() => setCopied(true))}
          >
            <span>{step.value}</span>
            {copied ? <Check aria-hidden="true" /> : <Copy aria-hidden="true" />}
            <span className="sr">{copied ? 'Copied' : 'Copy'}</span>
          </button>
        ) : null}
        <div className="spot__foot">
          <Button tone="plain" onClick={() => setRun(null)}>
            Stop
          </Button>
          {run.index > 0 ? <Button onClick={() => go(-1)}>Back</Button> : null}
          {!box && !whole ? (
            <>
              <Button
                onClick={() => {
                  setRun({ ...run, index: 0 });
                  navigate(run.guide.path);
                }}
              >
                Start again
              </Button>
              <Button tone="primary" onClick={() => go(1)}>
                {run.index + 1 === total ? 'End here' : 'Skip'}
              </Button>
            </>
          ) : step.advance === 'click' ? null : (
            <Button tone="primary" onClick={() => go(1)}>
              {run.index + 1 === total ? 'Done' : 'Next'}
            </Button>
          )}
        </div>
      </div>
    </div>
  );
}

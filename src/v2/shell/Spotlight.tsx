import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties } from 'react';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { Check, Copy } from 'lucide-react';
import { apiFetch } from '../../data/api';
import type { Guide } from '../../../shared/guides';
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

/** The last visible match, because a window opened over the page mounts after it. */
function find(anchor: string): HTMLElement | null {
  const all = [...document.querySelectorAll<HTMLElement>(`[data-spotlight="${CSS.escape(anchor)}"]`)];
  return all.reverse().find((el) => el.getClientRects().length > 0) ?? null;
}

function useAnchorBox(anchor: string | null): Box | null {
  const [box, setBox] = useState<Box | null>(null);
  useEffect(() => {
    let seen: HTMLElement | null = null;
    let frame = 0;
    const measure = () => {
      const el = anchor ? find(anchor) : null;
      if (el && el !== seen) {
        const r = el.getBoundingClientRect();
        if (r.top < 60 || r.bottom > window.innerHeight - 40) el.scrollIntoView({ block: 'center' });
      }
      seen = el;
      const r = el?.getBoundingClientRect();
      const next = r ? { top: r.top, left: r.left, width: r.width, height: r.height } : null;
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
  }, [anchor]);
  return box;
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

/** Runs a guide made by the admin MCP server. It points; it never presses anything itself. */
export function Spotlight() {
  const [params, setParams] = useSearchParams();
  const navigate = useNavigate();
  const toast = useToast();
  const [run, setRun] = useState<Run | null>(stored);
  const [copied, setCopied] = useState(false);
  const [height, setHeight] = useState(180);
  const card = useRef<HTMLDivElement>(null);
  const id = params.get('guide');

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
  const box = useAnchorBox(step?.anchor ?? null);
  const total = run?.guide.steps.length ?? 0;

  const go = (by: number) =>
    setRun((was) => {
      if (!was) return null;
      const index = was.index + by;
      return index >= was.guide.steps.length ? null : { ...was, index: Math.max(0, index) };
    });

  useEffect(() => {
    if (step?.advance !== 'click') return;
    const onClick = (event: MouseEvent) => {
      const target = event.target as Element | null;
      if (target?.closest(`[data-spotlight="${CSS.escape(step.anchor)}"]`)) window.setTimeout(() => go(1), 0);
    };
    document.addEventListener('click', onClick, true);
    return () => document.removeEventListener('click', onClick, true);
  }, [step]);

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
        <p className="spot__body">{box ? step.body : 'Finish what is open, or go back to the start of this guide.'}</p>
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
            End
          </Button>
          {run.index > 0 ? <Button onClick={() => go(-1)}>Back</Button> : null}
          {!box ? (
            <Button
              tone="primary"
              onClick={() => {
                setRun({ ...run, index: 0 });
                navigate(run.guide.path);
              }}
            >
              Start again
            </Button>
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

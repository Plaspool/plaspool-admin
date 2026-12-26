import { useEffect, useRef, useState } from 'react';
import { Quote } from 'lucide-react';
import { ASSISTANT_NAME, QUOTE_MAX } from '../../../shared/assistant';
import { Loopy } from './Loopy';

const DWELL_MS = 450;
const LEAVE_PX = 70;
const TARGETS = '.stats__tile, .bars > li, .defs__row, .versus tbody tr, .page tbody tr, .card__head';

const tidy = (text: string) => text.replace(/\s*\n\s*/g, ' · ').replace(/\s+/g, ' ').trim().slice(0, QUOTE_MAX);

/** What a hovered piece says, with the title of the card it sits in. */
function describe(target: HTMLElement): string {
  const card = target.closest<HTMLElement>('.card');
  if (target.matches('.card__head')) return card ? tidy(card.innerText) : '';
  const title = card?.querySelector<HTMLElement>('.card__title')?.innerText;
  const text = tidy(target.innerText);
  return text && title ? tidy(`${title}: ${text}`) : text;
}

interface Spot {
  x: number;
  y: number;
  text: string;
}

/** Select any words to ask about them. Where `hover` is on, resting on a figure does it too. */
export function AskAbout({
  hover,
  onAsk,
  onQuote,
}: {
  hover: boolean;
  onAsk: (text: string) => void;
  onQuote: (text: string) => void;
}) {
  const [spot, setSpot] = useState<Spot | null>(null);
  const pill = useRef<HTMLDivElement>(null);
  const selected = useRef(false);

  useEffect(() => {
    const root = document.querySelector<HTMLElement>('.shell .main');
    if (!root) return;
    const canHover = hover && window.matchMedia('(hover: hover)').matches;
    let timer = 0;
    const close = () => {
      window.clearTimeout(timer);
      selected.current = false;
      setSpot(null);
    };
    const place = (x: number, y: number, text: string) =>
      setSpot({ x: Math.min(Math.max(x, 110), window.innerWidth - 110), y: Math.max(y, 110), text });

    const move = (event: PointerEvent) => {
      if (!canHover || event.pointerType === 'touch') return;
      window.clearTimeout(timer);
      const box = pill.current?.getBoundingClientRect();
      if (box) {
        const dx = Math.max(box.left - event.clientX, 0, event.clientX - box.right);
        const dy = Math.max(box.top - event.clientY, 0, event.clientY - box.bottom);
        if (selected.current || Math.hypot(dx, dy) < LEAVE_PX) return;
        setSpot(null);
      }
      const at = event.target as HTMLElement;
      if (event.buttons || !root.contains(at) || at.closest('button, input, select, textarea')) return;
      const target = at.closest<HTMLElement>(TARGETS);
      if (!target) return;
      timer = window.setTimeout(() => {
        const text = target.isConnected ? describe(target) : '';
        if (text) place(event.clientX, event.clientY - 14, text);
      }, DWELL_MS);
    };

    const pick = (event: PointerEvent) => {
      if (pill.current?.contains(event.target as Node)) return;
      window.setTimeout(() => {
        const selection = window.getSelection();
        const text = selection && !selection.isCollapsed ? tidy(selection.toString()) : '';
        const at = selection?.anchorNode;
        const typing = (at instanceof Element ? at : at?.parentElement)?.closest('input, textarea, [contenteditable="true"]');
        if (!text || !selection || typing || !root.contains(at ?? null)) {
          if (selected.current) close();
          return;
        }
        const box = selection.getRangeAt(0).getBoundingClientRect();
        window.clearTimeout(timer);
        selected.current = true;
        place(box.left + box.width / 2, box.top - 8, text);
      });
    };
    const key = (event: KeyboardEvent) => event.key === 'Escape' && close();

    document.addEventListener('pointermove', move);
    document.addEventListener('pointerup', pick);
    document.addEventListener('scroll', close, true);
    document.addEventListener('keydown', key);
    return () => {
      window.clearTimeout(timer);
      document.removeEventListener('pointermove', move);
      document.removeEventListener('pointerup', pick);
      document.removeEventListener('scroll', close, true);
      document.removeEventListener('keydown', key);
    };
  }, [hover]);

  if (!spot) return null;
  const act = (run: (text: string) => void) => () => {
    run(spot.text);
    window.getSelection()?.removeAllRanges();
    selected.current = false;
    setSpot(null);
  };
  return (
    <div className="lp-pill" ref={pill} style={{ left: spot.x, top: spot.y }} role="toolbar" aria-label={`Ask ${ASSISTANT_NAME} about this`}>
      <button type="button" onClick={act(onAsk)}>
        <Loopy size={20} onDark /> Ask {ASSISTANT_NAME}
      </button>
      <button type="button" onClick={act(onQuote)}>
        <Quote size={14} aria-hidden="true" /> Quote
      </button>
    </div>
  );
}

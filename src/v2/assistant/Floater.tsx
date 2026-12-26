import { useRef, useState, type CSSProperties, type PointerEvent } from 'react';
import { X } from 'lucide-react';
import { ASSISTANT_NAME } from '../../../shared/assistant';
import { Loopy } from './Loopy';
import { setPlace, usePlace } from './place';

const DRAG_PX = 6;
/** The gap kept from the edges. Matches assistant.css. */
const EDGE_PX = 20;

/** Loopy on every screen: press to open, drag to move, or tuck away into the edge. */
export function Floater({ busy, onOpen }: { busy: boolean; onOpen: () => void }) {
  const place = usePlace();
  const [drag, setDrag] = useState<{ x: number; y: number } | null>(null);
  const from = useRef<{ x: number; y: number; dx: number; dy: number; moved: boolean } | null>(null);
  const box = useRef<HTMLDivElement>(null);
  /* Coming back out of the panel, he has already glided into place. */
  const [glided] = useState(() => document.documentElement.classList.contains('lp-morph'));

  if (place.hidden) {
    return (
      <button
        type="button"
        className={`lp-peek is-${place.side}${glided ? '' : ' is-new'}`}
        style={{ '--down': place.down } as CSSProperties}
        aria-label={`Bring ${ASSISTANT_NAME} back`}
        title={`Bring ${ASSISTANT_NAME} back`}
        onClick={() => setPlace({ hidden: false })}
      >
        <Loopy size={24} busy={busy} />
      </button>
    );
  }

  const down = (event: PointerEvent<HTMLButtonElement>) => {
    const at = box.current?.getBoundingClientRect();
    if (!at || event.button !== 0) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    from.current = { x: event.clientX, y: event.clientY, dx: event.clientX - at.left, dy: event.clientY - at.top, moved: false };
  };
  const move = (event: PointerEvent) => {
    const start = from.current;
    if (!start) return;
    if (!start.moved) {
      if (Math.hypot(event.clientX - start.x, event.clientY - start.y) < DRAG_PX) return;
      start.moved = true;
    }
    setDrag({ x: event.clientX - start.dx, y: event.clientY - start.dy });
  };
  const up = (event: PointerEvent) => {
    if (from.current?.moved && box.current) {
      const at = box.current.getBoundingClientRect();
      const top = (document.querySelector('.shell__body')?.getBoundingClientRect().top ?? 0) + EDGE_PX;
      const room = window.innerHeight - top - at.height - EDGE_PX;
      setPlace({ side: event.clientX < window.innerWidth / 2 ? 'left' : 'right', down: Math.min(1, Math.max(0, (at.top - top) / Math.max(1, room))) });
    }
    setDrag(null);
  };

  return (
    <div
      ref={box}
      className={`lp-float is-${place.side}${drag ? ' is-held' : ''}${glided ? '' : ' is-new'}`}
      style={(drag ? { left: drag.x, top: drag.y, right: 'auto' } : { '--down': place.down }) as CSSProperties}
    >
      <button
        type="button"
        className="lp-float__face"
        aria-label={`Ask ${ASSISTANT_NAME}`}
        onPointerDown={down}
        onPointerMove={move}
        onPointerUp={up}
        onPointerCancel={() => {
          from.current = null;
          setDrag(null);
        }}
        onClick={() => {
          const dragged = from.current?.moved;
          from.current = null;
          if (!dragged) onOpen();
        }}
      >
        <Loopy size={36} busy={busy} />
      </button>
      <button type="button" className="lp-float__hide" aria-label={`Hide ${ASSISTANT_NAME}`} title={`Hide ${ASSISTANT_NAME}`} onClick={() => setPlace({ hidden: true })}>
        <X size={12} aria-hidden="true" />
      </button>
    </div>
  );
}

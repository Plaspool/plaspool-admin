import { flushSync } from 'react-dom';

/**
 * Changes the layout once and lets the browser glide between the two pictures, so the charts redraw
 * a single time instead of on every frame. Without support for that, the change just happens.
 */
export function morph(change: () => void, after?: () => void): void {
  const calm = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
  if (calm || typeof document.startViewTransition !== 'function') {
    flushSync(change);
    after?.();
    return;
  }
  const root = document.documentElement;
  const from = shape();
  let to = from;
  root.classList.add('lp-morph');
  root.classList.toggle('lp-from-circle', from.circle);
  const move = document.startViewTransition(() => {
    flushSync(change);
    after?.();
    to = shape();
    root.classList.toggle('lp-to-circle', to.circle);
  });
  move.ready
    .then(() => {
      root.animate({ borderRadius: [from.radius, to.radius] }, { duration: 440, easing: 'cubic-bezier(0.32, 0.72, 0, 1)', fill: 'both', pseudoElement: '::view-transition-group(lp-loopy)' });
    })
    .catch(() => undefined);
  move.finished.finally(() => root.classList.remove('lp-morph', 'lp-from-circle', 'lp-to-circle')).catch(() => undefined);
}

/** What Loopy looks like right now, so his corners can change along with his size. */
function shape(): { circle: boolean; radius: string } {
  const el = document.querySelector<HTMLElement>('.lp-panel, .lp-dock, .lp-float__face, .lp-peek');
  if (!el) return { circle: false, radius: '0px' };
  /* A "full" radius is a huge number, which would stay round until the very last frame. */
  const most = Math.min(el.offsetWidth, el.offsetHeight) / 2;
  const radius = getComputedStyle(el).borderRadius.replace(/[\d.]+px/g, (r) => `${Math.min(parseFloat(r), most)}px`);
  return { circle: el.matches('.lp-float__face, .lp-peek'), radius };
}

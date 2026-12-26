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
  root.classList.add('lp-morph');
  const move = document.startViewTransition(() => {
    flushSync(change);
    after?.();
  });
  move.finished.finally(() => root.classList.remove('lp-morph')).catch(() => undefined);
}

import { useEffect, type RefObject } from 'react';

/** No on-screen keyboard is shorter than this. */
const KEYBOARD_PX = 120;

/** On a phone, typing starts with a tap, so the keyboard never opens by itself over the chat. */
export const onTouch = () => window.matchMedia('(pointer: coarse)').matches;

/**
 * Keeps the sheet inside the part of the screen the keyboard leaves free. Android shrinks the page
 * itself (`interactive-widget` in the viewport tag); an iPhone only covers it, so the gap is measured.
 */
export function useKeyboardRoom(sheet: RefObject<HTMLElement | null>): void {
  useEffect(() => {
    const seen = window.visualViewport;
    if (!seen) return;
    let width = 0;
    let tallest = 0;
    const fit = () => {
      const el = sheet.current;
      if (!el || seen.scale > 1.01) return;
      if (seen.width !== width) tallest = 0;
      width = seen.width;
      tallest = Math.max(tallest, seen.height);
      el.style.setProperty('--lp-over', `${Math.max(0, Math.round(seen.offsetTop))}px`);
      el.style.setProperty('--lp-under', `${Math.max(0, Math.round(window.innerHeight - seen.height - seen.offsetTop))}px`);
      el.toggleAttribute('data-typing', tallest - seen.height > KEYBOARD_PX);
    };
    fit();
    seen.addEventListener('resize', fit);
    seen.addEventListener('scroll', fit);
    return () => {
      seen.removeEventListener('resize', fit);
      seen.removeEventListener('scroll', fit);
    };
  }, [sheet]);
}

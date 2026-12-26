import { useSyncExternalStore } from 'react';

const KEY = 'plaspool.loopy';

export interface Place {
  /** Tucked into the edge of the screen until someone wants him back. */
  hidden: boolean;
  side: 'left' | 'right';
  /** How far down the screen, 0 to 1. */
  down: number;
}

const START: Place = { hidden: false, side: 'right', down: 1 };
const listeners = new Set<() => void>();

function read(): Place {
  try {
    const kept = JSON.parse(localStorage.getItem(KEY) ?? '{}') as Partial<Place>;
    return {
      hidden: kept.hidden === true,
      side: kept.side === 'left' ? 'left' : 'right',
      down: typeof kept.down === 'number' ? Math.min(1, Math.max(0, kept.down)) : START.down,
    };
  } catch {
    return START;
  }
}

let place = read();

export function setPlace(next: Partial<Place>): void {
  place = { ...place, ...next };
  try {
    localStorage.setItem(KEY, JSON.stringify(place));
  } catch {
    /* Private mode: he goes back to his corner on the next visit. */
  }
  listeners.forEach((tell) => tell());
}

export const usePlace = (): Place =>
  useSyncExternalStore(
    (tell) => {
      listeners.add(tell);
      return () => listeners.delete(tell);
    },
    () => place,
  );

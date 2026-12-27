import { useSyncExternalStore } from 'react';
import { apiFetch } from '../../data/api';

export type PointsState = 'unknown' | 'on' | 'paused';

const KEY = 'plaspool.points';
const PEEK = 'plaspool.points.peek';
const listeners = new Set<() => void>();
let asked = false;

function read(area: 'localStorage' | 'sessionStorage', key: string): string | null {
  try {
    return window[area].getItem(key);
  } catch {
    return null;
  }
}

function write(area: 'localStorage' | 'sessionStorage', key: string, value: string): void {
  try {
    window[area].setItem(key, value);
  } catch {
    /* Private mode: the answer lasts until the next reload. */
  }
}

const saved = read('localStorage', KEY);
let state: PointsState = saved === 'on' || saved === 'paused' ? saved : 'unknown';
let peeking = read('sessionStorage', PEEK) === '1';

const tell = () => listeners.forEach((listener) => listener());

/** Asks the shop's own public answer, so the admin hides these pages exactly when the shop does. */
export async function refreshPoints(): Promise<void> {
  asked = true;
  try {
    const { program } = await apiFetch<{ program: unknown }>('/public/marketing/rewards', { query: { at: Date.now() } });
    state = program ? 'on' : 'paused';
    write('localStorage', KEY, state);
  } catch {
    if (state === 'unknown') state = 'on';
  }
  tell();
}

/** Shows the paused pages anyway, until this tab is closed. */
export function peekAtPoints(): void {
  peeking = true;
  write('sessionStorage', PEEK, '1');
  tell();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  if (!asked) void refreshPoints();
  return () => {
    listeners.delete(listener);
  };
}

export function usePoints(): { state: PointsState; shown: boolean } {
  const now = useSyncExternalStore(subscribe, () => state);
  const peek = useSyncExternalStore(subscribe, () => peeking);
  return { state: now, shown: now === 'on' || peek };
}

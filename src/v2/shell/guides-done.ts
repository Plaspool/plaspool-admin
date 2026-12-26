import { useSyncExternalStore } from 'react';

const KEY = 'plaspool.guides-done';
const KEPT = 200;
const listeners = new Set<() => void>();

function read(): string[] {
  try {
    const kept: unknown = JSON.parse(localStorage.getItem(KEY) ?? '[]');
    return Array.isArray(kept) ? kept.filter((id): id is string => typeof id === 'string') : [];
  } catch {
    return [];
  }
}

let done = read();

export function markGuideDone(id: string): void {
  if (done.includes(id)) return;
  done = [...done, id].slice(-KEPT);
  try {
    localStorage.setItem(KEY, JSON.stringify(done));
  } catch {
    /* Private mode: it is remembered until the page is closed. */
  }
  listeners.forEach((tell) => tell());
}

export const useGuideDone = (id: string): boolean =>
  useSyncExternalStore(
    (tell) => {
      listeners.add(tell);
      return () => listeners.delete(tell);
    },
    () => done.includes(id),
  );

export type Connection = 'ok' | 'offline' | 'unreachable' | 'database';

let state: Exclude<Connection, 'offline'> = 'ok';
const listeners = new Set<() => void>();

export function isOffline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

export function reportConnection(next: Exclude<Connection, 'offline'>): void {
  if (next === state) return;
  state = next;
  for (const listener of listeners) listener();
}

export function getConnection(): Connection {
  return isOffline() ? 'offline' : state;
}

export function subscribeConnection(listener: () => void): () => void {
  listeners.add(listener);
  window.addEventListener('online', listener);
  window.addEventListener('offline', listener);
  return () => {
    listeners.delete(listener);
    window.removeEventListener('online', listener);
    window.removeEventListener('offline', listener);
  };
}

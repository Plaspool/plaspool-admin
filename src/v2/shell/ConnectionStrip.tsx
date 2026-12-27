import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { getConnection, subscribeConnection } from '../../data/connection';
import type { Connection } from '../../data/connection';
import { api } from '../../data/api';
import { Banner, Button } from '../ui/primitives';

/** Seconds before each check. After the last one it waits for a person. */
const WAITS = [5, 15, 45, 120];
const CALM_MS = 60_000;

const WORDS: Record<Exclude<Connection, 'ok'>, { title: string; body: string }> = {
  offline: { title: 'You’re offline', body: 'What you see may be out of date. Save again once you’re back.' },
  unreachable: { title: 'We can’t reach the server', body: 'Your store’s data is safe.' },
  database: { title: 'The database is taking a moment', body: 'Your store’s data is safe.' },
};

export function ConnectionStrip() {
  const state = useSyncExternalStore(subscribeConnection, getConnection, () => 'ok' as const);
  const [round, setRound] = useState(0);
  const [busy, setBusy] = useState(false);
  const tries = useRef(0);
  const okSince = useRef(0);

  useEffect(() => {
    if (state === 'ok') {
      okSince.current = Date.now();
      return;
    }
    if (okSince.current > 0 && Date.now() - okSince.current > CALM_MS) tries.current = 0;
    okSince.current = 0;
    const wait = WAITS[tries.current];
    if (state === 'offline' || wait === undefined) return;
    const timer = window.setTimeout(() => {
      tries.current += 1;
      void api.me().catch(() => undefined).finally(() => setRound((n) => n + 1));
    }, wait * 1000);
    return () => window.clearTimeout(timer);
  }, [state, round]);

  if (state === 'ok') return null;
  const { title, body } = WORDS[state];
  return (
    <div style={{ marginBottom: 'var(--s4)' }}>
      <Banner
        tone="warn"
        title={title}
        action={
          state === 'offline' ? undefined : (
            <Button
              disabled={busy}
              onClick={() => {
                tries.current = 0;
                setBusy(true);
                void api
                  .me()
                  .catch(() => undefined)
                  .finally(() => {
                    setBusy(false);
                    setRound((n) => n + 1);
                  });
              }}
            >
              {busy ? 'Checking' : 'Try again'}
            </Button>
          )
        }
      >
        {body}
      </Banner>
    </div>
  );
}

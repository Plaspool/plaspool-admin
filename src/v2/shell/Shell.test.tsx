import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createMemoryRouter, RouterProvider } from 'react-router-dom';

/**
 * The era switcher where it actually lives — inside the shell, above a routed
 * screen.
 *
 * `EraSwitch.test.tsx` proves the pill reads and writes the settings document.
 * That is not the interesting half. The interesting half is `Shell.tsx`'s
 * `<Outlet key={settings.era}>`: the line that turns a click into the screen
 * underneath refetching, because a screen that has already loaded has no other
 * reason to ask again. Mount the real shell over a probe route and count its
 * mounts, and the whole chain is either there or it is not.
 *
 * The probe counts MOUNTS rather than renders on purpose. Every state change in
 * the shell re-renders its children; only a remount re-runs a screen's
 * `useEffect` and refetches, which is the behaviour the switcher needs.
 */

import { DEFAULT_SETTINGS, SETTINGS_KEY } from '../../data/settings';
import { Shell } from './Shell';

/* What jsdom does not implement, which this shell touches on mount: the click
   path (`InstallButton.test.tsx` explains) and the scroll reset in `.main`. */
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
}
if (!Element.prototype.scrollTo) Element.prototype.scrollTo = () => {};

/** Every background read the shell makes on mount, answered with "nothing". */
function stubFetch(): void {
  const body = { ok: true, transfer: null, items: [], alerts: [] };
  vi.stubGlobal(
    'fetch',
    vi.fn(() =>
      Promise.resolve(
        new Response(JSON.stringify(body), {
          status: 200,
          headers: { 'content-type': 'application/json' },
        }),
      ),
    ),
  );
}

let mounts = 0;

function mountShell() {
  const router = createMemoryRouter(
    [
      {
        element: <Shell storeName="PlaSpool" userName="Nia Ochieng" />,
        children: [{ path: '/orders', element: <Probe /> }],
      },
    ],
    { initialEntries: ['/orders'] },
  );
  render(<RouterProvider router={router} />);
}

function Probe() {
  mounts += 1;
  return <p>THE ORDERS</p>;
}

beforeEach(() => {
  localStorage.clear();
  mounts = 0;
  stubFetch();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the era switcher in the shell', () => {
  it('sits at the left end of the topbar cluster, and the disc stays last', () => {
    mountShell();
    const end = document.querySelector('.top__end');
    expect(end).toBeTruthy();
    /* Left of the install offer, so "beside the download icon" holds; and the
       account disc remains the rightmost object, which is the rule the bar's own
       comment guards — the era pill must not move the control people aim for
       without looking. */
    const kids = Array.from(end?.children ?? []).map((el) => el.className);
    expect(kids[0]).toContain('top__era');
    expect(kids[kids.length - 1]).toContain('menu');
  });

  it('rebuilds the screen underneath when the era changes', async () => {
    const user = userEvent.setup();
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, era: 'prelaunch' }));
    mountShell();
    expect(mounts).toBe(1);

    await user.click(screen.getByRole('radio', { name: 'Launch' }));

    expect(mounts).toBe(2);
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}').era).toBe('launch');
  });

  it('does not rebuild the screen when the era stays put', async () => {
    /* Re-mounting on a click that changed nothing throws away the page state of
       somebody who clicked the pill they were already on — a form mid-edit would
       lose its draft. The radio cannot even fire `change` when it is already
       checked, so this holds by construction; pinned so nobody "improves" the
       handler into an `onClick`. */
    const user = userEvent.setup();
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, era: 'launch' }));
    mountShell();
    expect(mounts).toBe(1);

    await user.click(screen.getByRole('radio', { name: 'Launch' }));

    expect(mounts).toBe(1);
  });
});

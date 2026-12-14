import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { cleanup, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

/**
 * The pre-launch / launch switcher.
 *
 * What is pinned here is not "two radios draw" — it is that the switcher owns no
 * state. The era lives in the settings document and nowhere else, which is the
 * only reason three separate things can agree on it: `src/data/api.ts` reads that
 * document on every request, `Shell.tsx` keys the routed outlet on it, and this
 * pill shows it. A switcher holding a `useState` looks identical on screen and
 * quietly desynchronises all three.
 *
 * So every case below either goes through the document (`readSettings`) or
 * remounts, which is what a reload or a login does to this component.
 *
 * NO `@testing-library/jest-dom` IN THIS REPO (see `QtyStepper.test.tsx`), so the
 * assertions read `.checked` and `.getAttribute` — an unknown matcher here is an
 * "Invalid Chai property", not a failing assertion.
 */

import { DEFAULT_SETTINGS, readSettings, SETTINGS_KEY, useSettings } from '../../data/settings';
import { EraSwitch } from './EraSwitch';

/* What jsdom does not implement and `userEvent` touches on every click. */
if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
}

const radio = (name: string): HTMLInputElement =>
  screen.getByRole('radio', { name }) as HTMLInputElement;

beforeEach(() => localStorage.clear());
afterEach(() => cleanup());

/**
 * A stand-in for `Shell.tsx`, which holds its own `useSettings()` and keys the
 * routed outlet on `era` so the mounted screens refetch under the new header. If
 * the pill and that reader disagree, the switcher has moved and the page has not.
 *
 * Deliberately NOT a second `EraSwitch`: radios group by `name` across the whole
 * document, so two switchers would fight over one group and uncheck each other —
 * which is also why exactly one of these belongs in the shell.
 */
function EraReader() {
  const [settings] = useSettings();
  return <span data-testid="reader">{settings.era}</span>;
}

describe('the era switcher', () => {
  it('offers one radio per era, as a single named group', () => {
    render(<EraSwitch />);
    expect(screen.getAllByRole('radio')).toHaveLength(2);
    /* ONE `name`, or a screen reader announces two unrelated radios instead of
       "1 of 2" and the arrow keys stop moving between them. */
    expect(radio('Pre-launch').name).toBeTruthy();
    expect(radio('Pre-launch').name).toBe(radio('Launch').name);
    /* The label is what makes the pair answer a question rather than sit there. */
    expect(screen.getByRole('group').getAttribute('aria-label')).toMatch(/show data from/i);
  });

  it('preselects the era this device last picked', () => {
    localStorage.setItem(SETTINGS_KEY, JSON.stringify({ ...DEFAULT_SETTINGS, era: 'launch' }));
    render(<EraSwitch />);
    expect(radio('Launch').checked).toBe(true);
    expect(radio('Pre-launch').checked).toBe(false);
  });

  it('starts on pre-launch when the device has said nothing', () => {
    /* The default has to be the archive. A first visit that landed on launch
       would show an empty order list and read as data loss. */
    render(<EraSwitch />);
    expect(radio('Pre-launch').checked).toBe(true);
  });

  it('writes the pick to the settings document rather than to itself', async () => {
    const user = userEvent.setup();
    render(<EraSwitch />);
    await user.click(radio('Launch'));
    expect(readSettings().era).toBe('launch');
    /* The raw document, not the accessor: it is what the next page load reads. */
    expect(JSON.parse(localStorage.getItem(SETTINGS_KEY) ?? '{}').era).toBe('launch');
  });

  it('keeps the pick through a rebuild of the screen', async () => {
    /* The owner's ask, literally: switch to launch, sign out, sign back in, and
       launch is still what you see. */
    const user = userEvent.setup();
    render(<EraSwitch />);
    await user.click(radio('Launch'));
    cleanup();
    render(<EraSwitch />);
    expect(radio('Launch').checked).toBe(true);
  });

  it('moves the rest of the shell with it', async () => {
    const user = userEvent.setup();
    render(
      <>
        <EraSwitch />
        <EraReader />
      </>,
    );
    expect(screen.getByTestId('reader').textContent).toBe('prelaunch');
    await user.click(radio('Launch'));
    expect(screen.getByTestId('reader').textContent).toBe('launch');
    expect(radio('Launch').checked).toBe(true);
  });
});

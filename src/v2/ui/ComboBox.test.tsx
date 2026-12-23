import { afterEach, describe, expect, it, vi } from 'vitest';
import { useState } from 'react';
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';

vi.setConfig({ testTimeout: 20_000 });

/**
 * The combobox, pinned on the one thing that separates it from `SearchSelect`:
 * the typed text IS the value, and the list is advice.
 *
 * Each of these, wrong, is a field that quietly damages an address rather than
 * one that looks a bit odd:
 *
 *  - **A name nobody knows still types.** If an unmatched query suppressed the
 *    keystrokes, a town outside the table could not be entered at all — and if
 *    it answered with "Nothing matches that", a valid town would read as a
 *    refusal. The right reply to no matches is silence.
 *  - **Picking hands over the WHOLE row.** The courier test address needs the
 *    state that belongs to the city; a component that only ever calls
 *    `onChange(value)` cannot repair `Abuja` filed under `Lagos`, which is the
 *    reason it exists.
 *  - **Enter is taken only when a row is highlighted.** A combobox that eats
 *    Enter breaks the form it sits in.
 *  - **Escape closes the list and keeps the text** — the opposite of the tag
 *    box's rule, because here the text is a finished address, not a draft.
 *
 * No `@testing-library/jest-dom` in this repo (see `QtyStepper.test.tsx`), so
 * attributes are read off the node. The jsdom shims are `SearchSelect.test.tsx`'s:
 * the float measures its anchor and the hot row scrolls itself into view.
 */

import { ComboBox } from './ComboBox';

if (!Element.prototype.hasPointerCapture) {
  Element.prototype.hasPointerCapture = () => false;
  Element.prototype.setPointerCapture = () => {};
  Element.prototype.releasePointerCapture = () => {};
}
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}
if (!globalThis.ResizeObserver) {
  globalThis.ResizeObserver = class {
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
}

/** `region` is the payload a pick must carry through untouched. */
type Place = { value: string; region: string; meta: string };

const PLACES: Place[] = [
  { value: 'Maitama', region: 'FCT', meta: 'FCT' },
  { value: 'Utako', region: 'FCT', meta: 'FCT' },
  { value: 'Ikeja', region: 'Lagos', meta: 'Lagos' },
  { value: 'Port Harcourt', region: 'Rivers', meta: 'Rivers' },
  { value: 'Ogbomosho', region: 'Oyo', meta: 'Oyo' },
];

function Host({ onPick }: { onPick?: (p: Place) => void }) {
  const [city, setCity] = useState('');
  return (
    <>
      <ComboBox
        label="Test city"
        value={city}
        options={PLACES}
        onChange={setCity}
        onPick={onPick}
      />
      <output data-testid="out">{city}</output>
    </>
  );
}

const out = () => screen.getByTestId('out').textContent;
/* By ROLE rather than `getByLabelText`: the popup carries the field's name too,
   so the label matches the input and its listbox alike. A route test that types
   a name in instead of picking one still reaches the box by its label. */
const field = () => screen.getByRole('combobox', { name: 'Test city' }) as HTMLInputElement;
const labels = () =>
  screen.queryAllByRole('option').map((o) => o.querySelector('.sselect__label')?.textContent);
/** The state printed at the right of each row — a town in two states is only readable with it. */
const metas = () =>
  screen.queryAllByRole('option').map((o) => o.querySelector('.sselect__meta')?.textContent);
const highlighted = () => field().getAttribute('aria-activedescendant');

afterEach(cleanup);

describe('ComboBox suggestions', () => {
  it('offers every row the moment the field has focus', async () => {
    const user = userEvent.setup();
    render(<Host />);
    expect(screen.queryByRole('listbox')).toBeNull();

    await user.click(field());
    expect(labels()).toEqual(PLACES.map((p) => p.value));
    expect(metas()).toEqual(PLACES.map((p) => p.region));
    expect(field().getAttribute('aria-expanded')).toBe('true');
  });

  it('keeps a name the list has never heard, and says nothing about it', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.type(field(), 'Dawaki');

    expect(out()).toBe('Dawaki');
    expect(field().getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('ranks a prefix above a substring', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.type(field(), 'o');
    /* `Ogbomosho` starts with it; `Utako` and `Port Harcourt` merely contain it,
       and a two-letter answer should lead with the names that begin that way. */
    expect(labels()).toEqual(['Ogbomosho', 'Utako', 'Port Harcourt']);
  });

  it('hands the whole row to onPick, so a city can fill its state', async () => {
    const user = userEvent.setup();
    const picked: Place[] = [];
    render(<Host onPick={(p) => picked.push(p)} />);
    await user.type(field(), 'mai');

    const row = screen.queryAllByRole('option').find((o) => o.textContent?.startsWith('Maitama'));
    expect(row).toBeTruthy();
    await user.click(row!);

    expect(picked).toEqual([PLACES[0]]);
    /* The box holds the name and none of the row's other halves. */
    expect(out()).toBe('Maitama');
    expect(screen.queryByRole('listbox')).toBeNull();
  });

  it('takes the highlighted row on Enter and leaves Enter alone otherwise', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.type(field(), 'ma');
    expect(field().getAttribute('aria-expanded')).toBe('true');
    /* false === defaultPrevented: the keystroke was consumed by the pick. */
    expect(fireEvent.keyDown(field(), { key: 'Enter' })).toBe(false);
    expect(out()).toBe('Maitama');

    /* Nothing matches, so nothing is highlighted and Enter still belongs to the
       form — a combobox that swallows it breaks the submit button underneath. */
    fireEvent.change(field(), { target: { value: 'zzz' } });
    expect(fireEvent.keyDown(field(), { key: 'Enter' })).toBe(true);
    expect(out()).toBe('zzz');
  });

  it('moves the highlight with the arrows and clamps at both ends', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.click(field());

    const idOf = (name: string) =>
      screen.queryAllByRole('option').find((o) => o.querySelector('.sselect__label')?.textContent === name)?.id;

    expect(highlighted()).toBe(idOf('Maitama'));
    await user.keyboard('{ArrowDown}{ArrowDown}');
    expect(highlighted()).toBe(idOf('Ikeja'));
    await user.keyboard('{ArrowDown}{ArrowUp}{ArrowUp}');
    expect(highlighted()).toBe(idOf('Utako'));
    await user.keyboard('{ArrowUp}{ArrowUp}');
    expect(highlighted()).toBe(idOf('Maitama'));
  });

  it('closes on Escape and keeps what was typed', async () => {
    const user = userEvent.setup();
    render(<Host />);
    await user.type(field(), 'uta');
    expect(screen.queryByRole('listbox')).toBeTruthy();

    await user.keyboard('{Escape}');
    expect(screen.queryByRole('listbox')).toBeNull();
    expect(out()).toBe('uta');
    /* Still focused: Escape dismissed the list, it did not leave the field. */
    expect(document.activeElement).toBe(field());
  });
});

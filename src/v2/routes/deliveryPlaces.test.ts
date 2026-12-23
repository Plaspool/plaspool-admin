import { describe, expect, it } from 'vitest';

/**
 * The list behind the courier test address's suggestions.
 *
 * `geography.test.ts` already owns the shared table itself — its 37 rows, unique
 * codes and empty collision list. What is pinned here is only the translation
 * this module does on top of it, because each of the four is a silent way to
 * suggest an address the shop would then send:
 *
 *  - the state box offering `Federal Capital Territory` when every real address
 *    and the ship-from default say `FCT`;
 *  - a city whose region is not one of the regions, which is the exact
 *    mismatched pair the picker exists to prevent;
 *  - `Portharcourt` next to `Port Harcourt`, one row per spacing;
 *  - the capital's towns inheriting the wrong state.
 */

import { CITY_PLACES, REGION_PLACES } from './deliveryPlaces';

describe('delivery place suggestions', () => {
  it('is the 37 states, with the capital territory called FCT', () => {
    expect(REGION_PLACES).toHaveLength(37);
    const names = REGION_PLACES.map((r) => r.value);
    expect(names).toContain('FCT');
    expect(names).not.toContain('Federal Capital Territory');
    expect(new Set(names).size).toBe(37);
  });

  it('leads with the two metros this shop actually ships to', () => {
    /* With nothing typed the panel shows the first rows it has, so the order IS
       the default suggestion — and four of the five live orders go to Abuja. */
    expect(REGION_PLACES.slice(0, 2).map((r) => r.value)).toEqual(['FCT', 'Lagos']);
    expect(CITY_PLACES.slice(0, 3).map((c) => c.value)).toEqual(['Abuja', 'Gwagwalada', 'Kuje']);
  });

  it('never pairs a town with a state it does not offer', () => {
    const states = new Set(REGION_PLACES.map((r) => r.value));
    const orphans = CITY_PLACES.filter((c) => !states.has(c.region));
    expect(orphans).toEqual([]);
  });

  it('collapses a spacing variant into the spaced spelling', () => {
    const values = CITY_PLACES.map((c) => c.value);
    expect(values).toContain('Port Harcourt');
    expect(values).not.toContain('Portharcourt');
  });

  it('capitalises every town the table stores lowercase', () => {
    const mislabeled = CITY_PLACES.filter((c) => c.value !== c.value.replace(/\b([a-z])/g, (_a, l: string) => l.toUpperCase()));
    expect(mislabeled).toEqual([]);
  });

  it('knows Maitama and Gwarinpa are Abuja, not Lagos', () => {
    const regionOf = (city: string) => CITY_PLACES.find((c) => c.value === city)?.region;
    expect(regionOf('Maitama')).toBe('FCT');
    expect(regionOf('Gwarinpa')).toBe('FCT');
    expect(regionOf('Victoria Island')).toBe('Lagos');
    expect(regionOf('Ikeja')).toBe('Lagos');
  });
});

import { NG_REGIONS, type NgRegionCode } from '../../../shared/ng-regions';

/**
 * THE SUGGESTIONS BEHIND THE COURIER TEST ADDRESS.
 *
 * Travella publishes no list of places it serves — the docs describe fifteen
 * endpoints and not one of them is a coverage table, and `deliveryCity` /
 * `deliveryState` arrive in its quote body as free text. So there is nothing to
 * fetch, which is why this file exists instead of a fetch: the list is the shop's
 * own (`shared/ng-regions.ts`, the same 37 rows the orders console groups
 * parcels by), rendered for a text box rather than matched against one.
 *
 * WHY IT IS A SUGGESTION AND NOT A PICKER. Free text is the correct input mode
 * for a courier that validates nothing, and forcing one of 37 states on somebody
 * would refuse them a town this table has simply never heard of — Nigeria has
 * 774 LGAs. What the list is for is the PAIR. In this shop's own stored
 * addresses the defect is not misspelling, it is `Abuja` written against
 * `Lagos`, `Dawaki` against `Abuja`, `Oron` against `Oyo`: a city and a state
 * that do not go together, typed into two independent boxes. Taking a row from
 * the city list therefore sets the state box too, which is the one thing a
 * free-text field cannot do for itself.
 *
 * Nothing here is sent anywhere. The fields hold exactly what they display.
 */

/**
 * The capital territory is `Federal Capital Territory` on the ISO standard and
 * `FCT` in every address this shop has ever received, including the ship-from
 * placeholder on this very screen. The long form is four words wide in a state
 * box.
 */
const SHORT_NAME: Partial<Record<NgRegionCode, string>> = { 'NG-FC': 'FCT' };

/**
 * What people write in the CITY box for a place. Normally the state's own name —
 * `Kano`, `Lagos`, `Sokoto` are cities as much as states, and the shared table
 * omits them from `cities` precisely because its matcher lets the state name
 * win. Here the omission would just be a missing suggestion.
 *
 * The capital territory is the exception: nobody addressing a parcel writes
 * "FCT" as the town. They write Abuja.
 */
const OWN_CITY: Partial<Record<NgRegionCode, string>> = { 'NG-FC': 'Abuja' };

/**
 * First in the list while nothing has been typed, because those nine rows are
 * the only thing an empty field can offer. Not a guess at fashion: four of the
 * five orders in this shop's verbatim production capture bind for Abuja, the
 * zone table is `abuja` / `lagos` / everything else, and Terminal's own list is
 * 46 Lagos cities against 10 Abuja ones.
 */
const FRONT: readonly NgRegionCode[] = ['NG-FC', 'NG-LA'];

/** `port harcourt`, `ile ife` → `Port Harcourt`, `Ile Ife`. */
function titleCase(name: string): string {
  return name.replace(/(^|\s)([a-z])/g, (_all, space: string, letter: string) => space + letter.toUpperCase());
}

/**
 * Drops a state's no-space spelling of its own town. `portharcourt` sits in the
 * shared table next to `port harcourt` because that table matches what people
 * type, and one row per spacing in a dropdown is two rows too many. The FIRST
 * spelling wins, which is the spaced one — the table lists it first.
 */
function withoutSpacingVariants(names: string[]): string[] {
  const fold = (s: string) => s.replace(/\s+/g, '').toLowerCase();
  return names.filter((n, i) => names.findIndex((m) => fold(m) === fold(n)) === i);
}

const regionLabel = (code: NgRegionCode, name: string) => SHORT_NAME[code] ?? name;

/** `NG_REGIONS` with {@link FRONT} hoisted, everything else left in table order. */
const ordered = [
  ...FRONT.map((code) => NG_REGIONS.find((r) => r.code === code)!),
  ...NG_REGIONS.filter((r) => !FRONT.includes(r.code)),
].filter((r) => r !== undefined);

/** One town, the state it belongs to, and the state to print beside it. */
export interface CityPlace {
  /** What the city box will hold. */
  value: string;
  /** What the state box must hold for it — the half a free-text field cannot infer. */
  region: string;
  /** Right-aligned in the row, so a town that exists in two states is readable. */
  meta: string;
}

/** One state, on its own. */
export interface RegionPlace {
  value: string;
}

export const CITY_PLACES: CityPlace[] = ordered.flatMap((r) => {
  const region = regionLabel(r.code, r.name);
  const names = withoutSpacingVariants([
    OWN_CITY[r.code] ?? region,
    ...r.cities.map(titleCase),
  ]);
  return names.map((value) => ({ value, region, meta: region }));
});

export const REGION_PLACES: RegionPlace[] = ordered.map((r) => ({
  value: regionLabel(r.code, r.name),
}));

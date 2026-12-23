/**
 * NIGERIA'S STATES AND THE TOWNS INSIDE THEM — one table, shared by both sides.
 *
 * It used to live inside `src/routes/orders/geography.ts`, which is the orders
 * console's destination arithmetic. The v2 courier screen needs the same rows
 * to suggest a delivery address and must not import a display module to get
 * them, so the TABLE is what is shared and the arithmetic stays where it is
 * used. `geography.ts` re-exports all three names, so nothing that read them
 * from there had to change.
 *
 * The reason for a single copy is the reason for every table in `shared/`: two
 * lists of thirty-seven states drift, and the drift is invisible until a parcel
 * is refused or an order groups under a spelling the zone table has never seen.
 */

/**
 * ISO 3166-2:NG subdivision codes — 36 states plus the Federal Capital
 * Territory. Used as the grouping key rather than a display string, so that
 * renaming a label on screen cannot silently re-partition the panel.
 */
export type NgRegionCode =
  | 'NG-AB' | 'NG-AD' | 'NG-AK' | 'NG-AN' | 'NG-BA' | 'NG-BY' | 'NG-BE'
  | 'NG-BO' | 'NG-CR' | 'NG-DE' | 'NG-EB' | 'NG-ED' | 'NG-EK' | 'NG-EN'
  | 'NG-FC' | 'NG-GO' | 'NG-IM' | 'NG-JI' | 'NG-KD' | 'NG-KN' | 'NG-KT'
  | 'NG-KE' | 'NG-KO' | 'NG-KW' | 'NG-LA' | 'NG-NA' | 'NG-NI' | 'NG-OG'
  | 'NG-ON' | 'NG-OS' | 'NG-OY' | 'NG-PL' | 'NG-RI' | 'NG-SO' | 'NG-TA'
  | 'NG-YO' | 'NG-ZA';

export interface NgRegion {
  code: NgRegionCode;
  /** The name this module prints. */
  name: string;
  /**
   * Other spellings of the SAME NAME. A match here is `confident` — the
   * customer named the state, they just punctuated it their own way.
   */
  aliases: readonly string[];
  /**
   * Cities, LGAs and districts that sit inside this state and that people
   * routinely type into a state box. A match here is a GUESS — the customer
   * named a place, not the state — so it never sets `confident`.
   */
  cities: readonly string[];
}

/**
 * THE CANONICAL LIST, WHERE IT CAME FROM, AND WHAT IT DOES NOT KNOW.
 *
 * ═══════════════════════════════════════════════════════════════════════════
 * PROVENANCE.
 *
 *  - The 37 rows and their codes are ISO 3166-2:NG — Nigeria's 36 states plus
 *    the FCT. That standard is the reason `code` and not `name` is the
 *    grouping key: it is stable, externally defined, and nobody on this team
 *    gets to invent an entry.
 *  - `aliases` and `cities` are HAND-WRITTEN and are not from any standard.
 *    They cover the spellings this shop's own data and the shop's own zone
 *    table already contain (`Abuja` / `FCT` / `Federal Capital Territory` are
 *    lifted straight from migration 0240's seed), plus the everyday short
 *    forms — `Cross-River`, `AkwaIbom`, `Nassarawa`, `Port Harcourt`, `Ikeja`.
 *
 * WHAT IT DOES NOT KNOW, STATED SO NOBODY HAS TO DISCOVER IT.
 *
 *  - It is NOT an exhaustive gazetteer. Nigeria has 774 LGAs and thousands of
 *    named towns; `cities` holds roughly one to four per state, chosen for
 *    being unambiguous within this list and commonly mistyped into a state
 *    box. A town that is not here is `region-unknown`, which is the correct
 *    answer — a panel that says "not recognised" is repairable, one that
 *    guesses is not.
 *  - Ambiguous names are DELIBERATELY ABSENT. `Benin` (Edo's capital, and also
 *    a neighbouring country) appears only as `benin city`. `Niger` is a state
 *    here *and* a country; it is matched, and that is a known gap — see
 *    `normaliseRegion`'s country guard, which is what keeps it from firing on
 *    an address that says `countryCode: "NE"`. `Karu` and `Dutse` name places
 *    in two different states each and are in neither list.
 *  - THERE IS NO POSTCODE LOGIC AND THERE MUST NOT BE. Nigerian postcodes are
 *    not reliably captured: in the live fixture four of five addresses carry
 *    `"postalCode": null`, and the fifth carries `"90010"`. A rule built on a
 *    field that is absent 80% of the time is a rule that fires on 20% of rows
 *    and looks authoritative doing it.
 *  - It has no opinion about anywhere outside Nigeria. See `normaliseRegion`.
 *
 * ⚠️  `cities` are LOWERCASE ON PURPOSE — they are index keys, matched through
 *     `fold()`, not things to print. Anything that shows one to a person has to
 *     capitalise it, and `src/v2/routes/deliveryPlaces.ts` is the only place
 *     that currently does.
 * ═══════════════════════════════════════════════════════════════════════════
 */
export const NG_REGIONS: readonly NgRegion[] = [
  { code: 'NG-AB', name: 'Abia', aliases: [], cities: ['aba', 'umuahia'] },
  { code: 'NG-AD', name: 'Adamawa', aliases: [], cities: ['yola'] },
  { code: 'NG-AK', name: 'Akwa Ibom', aliases: ['akwaibom'], cities: ['uyo'] },
  { code: 'NG-AN', name: 'Anambra', aliases: [], cities: ['awka', 'onitsha', 'nnewi'] },
  { code: 'NG-BA', name: 'Bauchi', aliases: [], cities: [] },
  { code: 'NG-BY', name: 'Bayelsa', aliases: [], cities: ['yenagoa'] },
  { code: 'NG-BE', name: 'Benue', aliases: [], cities: ['makurdi'] },
  { code: 'NG-BO', name: 'Borno', aliases: ['bornu'], cities: ['maiduguri'] },
  { code: 'NG-CR', name: 'Cross River', aliases: ['crossriver'], cities: ['calabar'] },
  { code: 'NG-DE', name: 'Delta', aliases: [], cities: ['asaba', 'warri'] },
  { code: 'NG-EB', name: 'Ebonyi', aliases: [], cities: ['abakaliki'] },
  { code: 'NG-ED', name: 'Edo', aliases: [], cities: ['benin city'] },
  { code: 'NG-EK', name: 'Ekiti', aliases: [], cities: ['ado ekiti'] },
  { code: 'NG-EN', name: 'Enugu', aliases: [], cities: ['nsukka'] },
  {
    code: 'NG-FC',
    name: 'Federal Capital Territory',
    /*
     * `abuja`, `fct` and `federal capital territory` are not this module's
     * invention — they are the three strings migration 0240 seeds into
     * `zone_abuja.regions`, so all three are exactly what the server already
     * prices as Abuja. The rest (`f.c.t.` → `fct` by folding, `Abuja FCT`,
     * `FCT Abuja`) are spellings the seeded table does NOT know and this
     * module does: recognised for the panel, and counted in
     * `delivery.disagreements` — against the LIVE table, so adding the missing
     * spelling in the shipping-zones screen actually makes the number fall.
     */
    aliases: [
      'fct',
      'abuja',
      'abuja fct',
      'fct abuja',
      'abuja federal capital territory',
      'federal capital territory abuja',
      'federal capital teritory',
    ],
    cities: [
      'gwagwalada', 'kuje', 'bwari', 'kwali', 'abaji', 'garki', 'wuse',
      'maitama', 'asokoro', 'gwarinpa', 'kubwa', 'lugbe', 'jabi', 'utako',
    ],
  },
  { code: 'NG-GO', name: 'Gombe', aliases: [], cities: [] },
  { code: 'NG-IM', name: 'Imo', aliases: [], cities: ['owerri'] },
  { code: 'NG-JI', name: 'Jigawa', aliases: [], cities: [] },
  { code: 'NG-KD', name: 'Kaduna', aliases: [], cities: ['zaria', 'kafanchan'] },
  { code: 'NG-KN', name: 'Kano', aliases: [], cities: [] },
  { code: 'NG-KT', name: 'Katsina', aliases: [], cities: [] },
  { code: 'NG-KE', name: 'Kebbi', aliases: [], cities: ['birnin kebbi'] },
  { code: 'NG-KO', name: 'Kogi', aliases: [], cities: ['lokoja'] },
  { code: 'NG-KW', name: 'Kwara', aliases: [], cities: ['ilorin'] },
  {
    code: 'NG-LA',
    name: 'Lagos',
    aliases: [],
    cities: [
      'ikeja', 'lekki', 'victoria island', 'ikoyi', 'yaba', 'surulere',
      'ikorodu', 'badagry', 'epe', 'ajah', 'apapa', 'oshodi', 'agege', 'festac',
    ],
  },
  { code: 'NG-NA', name: 'Nasarawa', aliases: ['nassarawa'], cities: ['lafia', 'keffi'] },
  { code: 'NG-NI', name: 'Niger', aliases: [], cities: ['minna', 'suleja'] },
  { code: 'NG-OG', name: 'Ogun', aliases: [], cities: ['abeokuta', 'sagamu', 'ijebu ode'] },
  { code: 'NG-ON', name: 'Ondo', aliases: [], cities: ['akure', 'ondo city'] },
  { code: 'NG-OS', name: 'Osun', aliases: ['oshun'], cities: ['osogbo', 'oshogbo', 'ile ife', 'ilesa'] },
  { code: 'NG-OY', name: 'Oyo', aliases: [], cities: ['ibadan', 'ogbomoso'] },
  { code: 'NG-PL', name: 'Plateau', aliases: [], cities: ['jos'] },
  {
    code: 'NG-RI',
    name: 'Rivers',
    aliases: [],
    cities: ['port harcourt', 'portharcourt', 'obio akpor'],
  },
  { code: 'NG-SO', name: 'Sokoto', aliases: [], cities: [] },
  { code: 'NG-TA', name: 'Taraba', aliases: [], cities: ['jalingo'] },
  { code: 'NG-YO', name: 'Yobe', aliases: [], cities: ['damaturu'] },
  { code: 'NG-ZA', name: 'Zamfara', aliases: [], cities: ['gusau'] },
];

/**
 * Code 128, the symbology every courier hand-scan gun reads.
 *
 * THE PATTERN TABLE IS COPIED OUT OF BWIPP (`bwip-js`'s `code128_encs`) rather
 * than remembered, and the encoder below was diffed against the bar geometry
 * that library draws for the same inputs. That matters more than it looks: a
 * transposed digit in this table still prints a plausible-looking barcode, and
 * the only place it fails is a warehouse floor, with nobody able to say why.
 *
 * Each entry is six bar/space widths in modules, alternating bar-then-space and
 * always starting on a bar. `2331112` is the stop pattern and the only seven
 * element one — it carries the extra two-module terminating bar every Code 128
 * symbol ends with, which is why it is last rather than at index 103 with the
 * three starts.
 */
const PATTERNS = [
  '212222', '222122', '222221', '121223', '121322', '131222', '122213', '122312',
  '132212', '221213', '221312', '231212', '112232', '122132', '122231', '113222',
  '123122', '123221', '223211', '221132', '221231', '213212', '223112', '312131',
  '311222', '321122', '321221', '312212', '322112', '322211', '212123', '212321',
  '232121', '111323', '131123', '131321', '112313', '132113', '132311', '211313',
  '231113', '231311', '112133', '112331', '132131', '113123', '113321', '133121',
  '313121', '211331', '231131', '213113', '213311', '213131', '311123', '311321',
  '331121', '312113', '312311', '332111', '314111', '221411', '431111', '111224',
  '111422', '121124', '121421', '141122', '141221', '112214', '112412', '122114',
  '122411', '142112', '142211', '241211', '221114', '413111', '241112', '134111',
  '111242', '121142', '121241', '114212', '124112', '124211', '411212', '421112',
  '421211', '212141', '214121', '412121', '111143', '111341', '131141', '114113',
  '114311', '411113', '411311', '113141', '114131', '311141', '411131', '211412',
  '211214', '211232', '2331112',
] as const;

const START_B = 104;
const START_C = 105;
const STOP = 106;

/**
 * Alternating bar/space widths in modules, starting on a bar.
 *
 * `null` for anything the symbology cannot carry, which the caller reads as
 * "draw the number as text instead" — a barcode that silently encodes the wrong
 * string is worse than no barcode, because it scans as something else.
 *
 * SUBSET C WHENEVER IT IS LEGAL: an even run of digits halves the symbol, and
 * tracking numbers are almost all digits. Anything else is subset B, which
 * covers printable ASCII 32–126 and nothing more; `readable` is sanitised by the
 * caller before it gets here.
 */
export function code128(text: string): number[] | null {
  if (text === '') return null;

  const values: number[] = [];
  let start: number;
  if (/^[0-9]+$/.test(text) && text.length % 2 === 0) {
    start = START_C;
    for (let i = 0; i < text.length; i += 2) values.push(Number(text.slice(i, i + 2)));
  } else if (/^[\x20-\x7e]+$/.test(text)) {
    start = START_B;
    for (const char of text) values.push(char.charCodeAt(0) - 32);
  } else {
    return null;
  }

  /* position is 1-based and the start code carries weight 1, per the spec. */
  let checksum = start;
  values.forEach((value, i) => {
    checksum += value * (i + 1);
  });
  values.push(checksum % 103);

  const widths: number[] = [];
  for (const value of [start, ...values, STOP]) {
    const pattern = PATTERNS[value];
    if (pattern === undefined) return null;
    for (const digit of pattern) widths.push(Number(digit));
  }
  return widths;
}

/** How many modules wide a symbol is, which is what turns widths into points. */
export const modules = (widths: readonly number[]): number =>
  widths.reduce((sum, width) => sum + width, 0);

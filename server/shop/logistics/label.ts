/**
 * The two PDFs a parcel travels with: the label a courier scans, and the slip the
 * customer opens.
 *
 * ═══ WHY WE PRINT OUR OWN AT ALL ═══
 * A booked courier hands back a `labelUrl`, which is the right thing for the
 * waybill link. It is not a substitute for this document. Fez's PDF is Fez's
 * artwork wearing Fez's branding; a parcel that changes hands, or a shop that
 * later switches courier, then arrives labelled as somebody else's. And a parcel
 * booked BY HAND — `settings.provider === 'manual'`, which is most of this shop's
 * history — has no label from anybody at all, only a tracking number somebody
 * typed into a dialog. This is the one document that carries PlaSpool's name and
 * survives every case above.
 *
 * ═══ WHY `pdf-lib` AND NOT AN HTML RENDER ═══
 * A thermal label is a fixed 100 × 150 mm with millimetre budgets, and a barcode
 * whose module width is the difference between a parcel that scans at the gate and
 * one that sits in a depot. That is vector drawing, not CSS. `pdf-lib` is plain
 * JavaScript with no font binaries, no node-canvas and no headless browser, which
 * is what makes it survivable inside workerd — the same reasoning `barcode.ts`
 * records for the symbology itself.
 *
 * ⚠ EVERY STRING THAT REACHES A PAGE GOES THROUGH `ink()` FIRST, AND THAT IS NOT
 * COSMETIC. The standard PDF fonts are WinAnsi-only and pdf-lib THROWS on a
 * character outside that repertoire instead of substituting: `₦` (U+20A6), and the
 * sub-dotted letters of Yoruba and Edo names — `ọ`, `ẹ` — are all outside it. A
 * customer named with one of those would turn "print a label" into a 500, on the
 * screen of somebody holding a box. So the naira sign becomes the ISO code, and
 * any residue is decomposed and then dropped: that loses an accent and keeps the
 * parcel.
 */
import { PDFDocument, StandardFonts, rgb } from 'pdf-lib'
import type { PDFFont, PDFImage, PDFPage } from 'pdf-lib'
import * as qrModule from 'qrcode-generator'
import type { Db } from '../../db/client'
import { BRAND } from '../../mail/brand'
import { listFulfillments, readFulfillment } from '../orders/repo/fulfillments'
import { listShipmentGroupMembers } from '../orders/repo/shipment-groups'
import { readOrder } from '../orders/repo/orders'
import { orderUrl, storefrontOrigin } from '../storefront-url'
import type { Fulfillment } from '../orders/repo/fulfillments'
import type { OrderRead } from '../orders/repo/orders'
import type { ResolvedLogisticsDeps } from './deps'
import { PROVIDER_LABEL } from './port'
import type { ParcelInput } from './port'
import { getLogisticsSettings } from './repo'
import { accessLinkFor, buildGroupParcelInput, buildParcelInput } from './service'
import { supportEmail } from '../orders/mailer'
import { code128, modules } from './barcode'
import { totalGrams } from './weights'

/**
 * ⚠ A THIRD COPY OF THE NAME, after `src/brand.ts` and `server/mail/brand.ts`.
 * Both of those are deliberately unreachable from here: the first imports a DOM
 * contract this file has no business pulling in, the second exports only colours.
 */
const SHOP = 'PlaSpool'

/** Millimetres to PostScript points. Every measurement below is written in mm. */
const mm = (v: number) => (v * 72) / 25.4

/** A 4 × 6 in thermal label, which is what a courier depot prints on. */
const LABEL_W = mm(100)
const LABEL_H = mm(150)
/** A4, for the slip that rides inside the box. */
const SLIP_W = mm(210)
const SLIP_H = mm(297)

/**
 * Helvetica's ascender and cap height as fractions of the em. Centring a run of
 * capitals on its EM box drops it visibly, because a capital only reaches the
 * cap height — these two numbers are what `centre()` needs to correct for that.
 */
const ASCENT = 0.8
const CAP = 0.72

/* ---------------------------------------------------------------- text safety */

/**
 * Whether the font can carry one code point, memoised.
 *
 * ASKED OF pdf-lib RATHER THAN CHECKED AGAINST A WHITELIST COPIED FROM A SPEC,
 * because the library's own map is wider than CP1252 — en dash, curly quotes,
 * `€`, `™` all encode — and the only answer worth trusting is the one that
 * predicts whether the draw below will throw. Repertoire is a property of
 * WinAnsi, not of Helvetica versus Courier, so one cache serves every standard
 * font.
 */
const REPERTOIRE = new Map<number, boolean>()
function encodable(font: PDFFont, char: string): boolean {
  const cp = char.codePointAt(0) ?? 0
  const known = REPERTOIRE.get(cp)
  if (known !== undefined) return known
  let ok: boolean
  try {
    font.widthOfTextAtSize(char, 1)
    ok = true
  } catch {
    ok = false
  }
  REPERTOIRE.set(cp, ok)
  return ok
}

/**
 * Whatever this font can actually print.
 *
 * NFD FIRST, THEN STRIP THE COMBINING MARKS: `Ọ` decomposes to `O` plus U+0323, so
 * an accented Latin letter survives as its unaccented base instead of vanishing —
 * the difference between a name a courier can read and a hole in the middle of it.
 *
 * `₦` IS TRANSLITERATED RATHER THAN DELETED. It reaches here from money the shop
 * has already formatted, and dropping it would leave `6,450.00` standing with no
 * currency, which is the one thing a declared-value line must never be.
 */
function ink(font: PDFFont, raw: string): string {
  const base = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '')
  let out = ''
  for (const char of base) {
    if (char === '₦') {
      out += 'NGN '
      continue
    }
    if (encodable(font, char)) out += char
  }
  return out.replace(/[ \t]{2,}/g, ' ').trim()
}

/** `645000` minor → `NGN 6,450.00`. Pinned to `en-US`, never the runtime default. */
function amount(minor: number, currency: string): string {
  const value = (minor / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })
  return `${currency.toUpperCase()} ${value}`
}

/** `orders/mailer.ts#formatDate`'s rule: an unambiguous ISO day, not a locale. */
function day(ms: number | null): string {
  return ms == null ? '—' : new Date(ms).toISOString().slice(0, 10)
}

/**
 * Trimmed, non-empty, and de-duplicated, in the order given.
 *
 * Address records are keyed by hand, so `city` and `region` are routinely the same
 * word — printing `Lagos · Lagos` where a sorter expects a destination tells them
 * the label was generated rather than written, and wastes the widest line on the
 * sheet. Trailing punctuation rides along in the same records — people type a comma
 * before they know the next line exists — and a join then renders `estate ,`.
 */
function parts(...values: (string | null | undefined)[]): string[] {
  const out: string[] = []
  for (const value of values) {
    const clean = (value ?? '')
      .trim()
      .replace(/\s+([,;])/g, '$1')
      .replace(/[,;]+$/, '')
    if (clean !== '' && !out.some((seen) => seen.toLowerCase() === clean.toLowerCase())) out.push(clean)
  }
  return out
}

/* ---------------------------------------------------------------- the surface */

interface Fonts {
  regular: PDFFont
  bold: PDFFont
}

const embed = async (doc: PDFDocument): Promise<Fonts> => ({
  regular: await doc.embedFont(StandardFonts.Helvetica),
  bold: await doc.embedFont(StandardFonts.HelveticaBold),
})

interface TextOptions {
  /** Page-top-relative distance to the top of the text's em box. */
  top: number
  size: number
  font?: 'regular' | 'bold'
  colour?: string
  align?: 'left' | 'right' | 'center'
  /** Overrides `align`, for text placed off an image or a rule. */
  x?: number
  /** Extra tracking per character, in points — for small-caps headings. */
  spacing?: number
}

/**
 * A page plus the handful of primitives this file needs, all measured from the
 * TOP and clipped to a content box.
 *
 * pdf-lib's origin is bottom-left, which is right for a PDF and backwards for a
 * document laid out top-down; converting once here means no `height - y` appears
 * at a call site, where getting it wrong twice in one block is easy. The content
 * box is passed in rather than assumed, so `align: 'right'` means the margin and
 * not the paper edge — an amount right-aligned to the edge of A4 prints over the
 * part of the sheet a printer cannot reach.
 */
function surface(page: PDFPage, fonts: Fonts, box: { left: number; right: number }) {
  const H = page.getHeight()
  const { left, right } = box

  const paint = (hex: string) => {
    const n = parseInt(hex.slice(1), 16)
    return rgb(((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255)
  }

  /** The em-box `top` that OPTICALLY centres caps inside a band. */
  const centre = (bandTop: number, bandHeight: number, size: number) =>
    bandTop + (bandHeight - CAP * size) / 2 - (ASCENT - CAP) * size

  const width = (value: string, size: number, name: 'regular' | 'bold', spacing = 0) => {
    const font = fonts[name]
    const text = ink(font, value)
    if (spacing === 0) return font.widthOfTextAtSize(text, size)
    return (
      [...text].reduce((sum, char) => sum + font.widthOfTextAtSize(char, size) + spacing, 0) -
      spacing
    )
  }

  const text = (raw: string, o: TextOptions) => {
    const name = o.font ?? 'regular'
    const font = fonts[name]
    const value = ink(font, raw)
    if (value === '') return
    const spacing = o.spacing ?? 0
    const w = width(value, o.size, name, spacing)
    let x = o.x
    if (x === undefined) {
      if (o.align === 'right') x = right - w
      else if (o.align === 'center') x = (left + right) / 2 - w / 2
      else x = left
    }
    const y = H - (o.top + ASCENT * o.size)
    const color = paint(o.colour ?? BRAND.ink)
    if (spacing === 0) {
      page.drawText(value, { x, y, size: o.size, font, color })
      return
    }
    /* pdf-lib has no tracking, so letterspaced type goes down one character at a
       time. Only headings ask for it, so this is a few hundred extra operators. */
    let cursor = x
    for (const char of value) {
      page.drawText(char, { x: cursor, y, size: o.size, font, color })
      cursor += font.widthOfTextAtSize(char, o.size) + spacing
    }
  }

  const rect = (
    top: number,
    x: number,
    w: number,
    h: number,
    fill: string | null,
    border?: { colour: string; width: number },
  ) =>
    page.drawRectangle({
      x,
      y: H - top - h,
      width: w,
      height: h,
      ...(fill ? { color: paint(fill) } : {}),
      ...(border ? { borderColor: paint(border.colour), borderWidth: border.width } : {}),
    })

  const rule = (top: number, x1: number, x2: number, hex: string, thickness = 0.6) =>
    page.drawLine({
      start: { x: x1, y: H - top },
      end: { x: x2, y: H - top },
      thickness,
      color: paint(hex),
    })

  const image = (img: PDFImage, top: number, x: number, size: number) =>
    page.drawImage(img, { x, y: H - top - size, width: size, height: size })

  const clean = (value: string, name: 'regular' | 'bold' = 'regular') => ink(fonts[name], value)

  return { H, W: page.getWidth(), left, right, centre, text, width, rect, rule, image, clean }
}

type Sheet = ReturnType<typeof surface>

/** Greedy word wrap against the font's own metrics — there is no layout engine. */
function wrap(
  s: Sheet,
  value: string,
  opts: { size: number; font: 'regular' | 'bold'; width: number },
): string[] {
  const lines: string[] = []
  let line = ''
  for (const word of value.split(/\s+/).filter(Boolean)) {
    const candidate = line === '' ? word : `${line} ${word}`
    if (line !== '' && s.width(candidate, opts.size, opts.font) > opts.width) {
      lines.push(line)
      line = word
    } else {
      line = candidate
    }
  }
  if (line !== '') lines.push(line)
  return lines.length > 0 ? lines : ['']
}

/** Clip to a column and mark it, so a long product name cannot push a price off. */
function clip(
  s: Sheet,
  value: string,
  opts: { size: number; font: 'regular' | 'bold'; width: number },
): string {
  const text = s.clean(value, opts.font)
  if (s.width(text, opts.size, opts.font) <= opts.width) return text
  let out = text
  while (out.length > 1 && s.width(`${out}…`, opts.size, opts.font) > opts.width) {
    out = out.slice(0, -1)
  }
  return `${out.trimEnd()}…`
}

/** Right-aligned text, when the anchor is a column edge rather than the page box. */
function flush(s: Sheet, value: string, opts: TextOptions & { edge: number }): void {
  s.text(value, { ...opts, x: opts.edge - s.width(value, opts.size, opts.font ?? 'regular', opts.spacing ?? 0) })
}

/* ------------------------------------------------------------ code and matrix */

/**
 * A Code 128 symbol, centred in the span. Returns whether one was drawn.
 *
 * REFUSES WHEN THE SYMBOL WILL NOT CARRY: a character the subset cannot encode, or
 * so many modules that a cell would fall under 0.25 mm, the narrowest bar a 203 dpi
 * depot printer resolves. The caller then prints the number as text, which a human
 * can still read at a desk. What never happens is a shrunken symbol that looks
 * immaculate on screen and fails at the gate.
 */
function barcode(
  s: Sheet,
  value: string,
  opts: { top: number; height: number; left: number; right: number },
): boolean {
  const widths = code128(value)
  if (!widths) return false

  const span = opts.right - opts.left
  const total = modules(widths)
  const cell = span / total
  if (cell < mm(0.25)) return false

  /* A short code must not become a wall of fat bars; cap it and centre. */
  const bar = Math.min(cell, mm(0.55))
  let cursor = opts.left + (span - bar * total) / 2
  widths.forEach((count, index) => {
    /* Alternating from a bar, which is what the pattern table encodes. */
    if (index % 2 === 0) s.rect(opts.top, cursor, count * bar, opts.height, '#000000')
    cursor += count * bar
  })
  return true
}

/**
 * `qrcode-generator` types itself as `export =` — a CommonJS shape — while the ESM
 * entry its `exports` map resolves to for this `"type": "module"` package has a
 * real `default`. So the namespace is cast to the factory the bundler hands over.
 */
type Matrix = {
  addData(data: string): void
  make(): void
  getModuleCount(): number
  isDark(row: number, col: number): boolean
}
const qrFactory = (qrModule as unknown as {
  default: (typeNumber: number, level: 'L' | 'M' | 'Q' | 'H') => Matrix
}).default

/** A QR symbol as vector squares — the same reason the barcode is: no raster. */
function qrcode(s: Sheet, value: string, opts: { top: number; left: number; size: number }): void {
  const matrix = qrFactory(0, 'M')
  matrix.addData(value)
  matrix.make()
  const count = matrix.getModuleCount()
  const cell = opts.size / count
  s.rect(opts.top, opts.left, opts.size, opts.size, '#ffffff')
  for (let row = 0; row < count; row += 1) {
    for (let col = 0; col < count; col += 1) {
      if (matrix.isDark(row, col)) {
        s.rect(opts.top + row * cell, opts.left + col * cell, cell, cell, '#000000')
      }
    }
  }
}

/* -------------------------------------------------------------------- context */

interface ParcelContext {
  f: Fulfillment
  order: OrderRead
  input: ParcelInput
  /** Some line has no weight on file, so any figure printed here would be a lie. */
  unweighed: boolean
  parcelNo: number
  parcelCount: number
  /** Present only for a combined parcel; every order remains financially separate. */
  groupOrders?: OrderRead[]
}

/**
 * The parcel, the order behind it, and the same `ParcelInput` a courier was quoted
 * from.
 *
 * REBUILT THROUGH `buildParcelInput` RATHER THAN READ BACK OFF THE BOOKING, so the
 * weight, value and address on the label are what the shop would send the courier
 * TODAY. A label printed after a variant was re-weighed then agrees with the
 * shipment instead of contradicting it, and a hand-booked parcel gets real numbers
 * rather than none.
 *
 * `null` means the parcel or its order is gone. An order whose address no courier
 * can collect at throws `LogisticsError('address_incomplete')` from inside
 * `buildParcelInput`, which is the 422 the booking dialog already renders.
 */
async function parcelContext(
  db: Db,
  deps: ResolvedLogisticsDeps,
  fulfillmentId: string,
): Promise<ParcelContext | null> {
  const read = await readFulfillment(db, fulfillmentId)
  if (!read) return null
  const f = read.fulfillment
  const order = await readOrder(db, f.orderId)
  if (!order) return null

  const settings = await getLogisticsSettings(db)
  if (f.shipmentGroupId) {
    const groupMembers = await listShipmentGroupMembers(db, f.shipmentGroupId)
    const seenOrders = new Set<string>()
    const groupOrders = (await Promise.all(groupMembers.map((member) => readOrder(db, member.orderId))))
      .filter((order): order is OrderRead => order !== null)
      .filter((order) => {
        if (seenOrders.has(order.order.id)) return false
        seenOrders.add(order.order.id)
        return true
      })
    const { input, missing } = await buildGroupParcelInput(db, deps, groupMembers, settings)
    return {
      f,
      order,
      input,
      unweighed: missing.length > 0,
      parcelNo: 1,
      parcelCount: 1,
      groupOrders,
    }
  }

  const siblings = await listFulfillments(db, f.orderId)
  const { input, missing } = await buildParcelInput(db, deps, order, f, settings)

  return {
    f,
    order,
    input,
    unweighed: missing.length > 0,
    parcelNo: siblings.findIndex((row) => row.id === f.id) + 1,
    parcelCount: siblings.length,
  }
}

/** What a courier's scanner should open: its own tracking page if it gave us one. */
function traceLink(ctx: ParcelContext, now: number): string | null {
  if (ctx.f.trackingUrl) return ctx.f.trackingUrl
  const link = accessLinkFor(ctx.order, now)
  return link ? orderUrl(ctx.order.order.orderNumber, link.token) : null
}

const carrierName = (ctx: ParcelContext) => ctx.f.carrier ?? PROVIDER_LABEL[ctx.f.provider ?? 'manual']

const shopHost = () => {
  try {
    return new URL(storefrontOrigin()).host
  } catch {
    return 'plaspool.com'
  }
}

/* --------------------------------------------------------------------- label */

/**
 * A 100 × 150 mm shipping label.
 *
 * THE BLOCKS ARE IN THE ORDER A DEPOT READS ONE: destination before sender,
 * machine-readable before human-readable, the parcel's own bookkeeping below the
 * fold rather than competing with the address. Every vertical budget is derived
 * from the content it holds — an address that wraps to three lines pushes the
 * blocks below it down, which is why nothing here is clipped.
 *
 * `logo` is bytes, not an image — see `embedLogo`.
 */
async function renderLabel(ctx: ParcelContext, logo: Uint8Array | null, now: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const page = doc.addPage([LABEL_W, LABEL_H])
  const M = mm(5)
  const s = surface(page, await embed(doc), { left: M, right: LABEL_W - M })
  const L = M
  const R = LABEL_W - M
  const { to, from, packaging } = ctx.input
  const order = ctx.order.order

  /* --- masthead --- */
  const BAND = mm(17)
  s.rect(0, 0, LABEL_W, BAND, BRAND.accent)
  let mark = L
  const image = await embedLogo(doc, logo)
  if (image) {
    const size = mm(11)
    s.image(image, s.centre(0, BAND, size), L, size)
    mark += size + mm(2.5)
  }
  s.text(SHOP, { top: s.centre(0, BAND, mm(4.2)), size: mm(4.2), font: 'bold', colour: BRAND.accentInk, x: mark })
  s.text('SHIPPING LABEL', {
    top: s.centre(0, BAND, mm(2.6)),
    size: mm(2.6),
    font: 'bold',
    colour: BRAND.accentInk,
    align: 'right',
    spacing: mm(0.5),
  })

  /* --- who carries it, and where it is going --- */
  const STRIP = mm(11)
  let top = BAND
  s.rect(top, 0, LABEL_W, STRIP, BRAND.accentSoft)
  s.rule(top + STRIP, 0, LABEL_W, BRAND.accentLine, 0.5)
  s.text(carrierName(ctx), {
    top: s.centre(top, STRIP, mm(2.6)),
    size: mm(2.6),
    font: 'bold',
    colour: BRAND.accent,
    x: L,
    spacing: mm(0.45),
  })
  /* The routing name, big: this is what a sorter's eye and a hand-key both want. */
  s.text(clip(s, parts(to.city, to.region).join(' · ') || (to.countryCode ?? ''), { size: mm(4.4), font: 'bold', width: mm(52) }), {
    top: s.centre(top, STRIP, mm(4.4)),
    size: mm(4.4),
    font: 'bold',
    colour: BRAND.accent,
    align: 'right',
  })
  top += STRIP + mm(3)

  /* --- ship to --- */
  const street = parts(to.line1, to.line2).join(', ')
  const locality = parts(to.postalCode, to.region, to.countryCode).join(' ')
  const address = [street, locality]
    .filter(Boolean)
    .flatMap((part) => wrap(s, part, { size: mm(3.4), font: 'regular', width: R - L - mm(5) }))
  const phone = to.phone ? s.clean(to.phone) : null
  const BODY = mm(10)
  const TO_H = BODY + address.length * mm(4.4) + (phone ? mm(4.4) : 0) + mm(2)
  s.rect(top, L, R - L, TO_H, null, { colour: BRAND.accent, width: 1 })
  s.text('SHIP TO', { top: top + mm(1.6), size: mm(2.2), font: 'bold', colour: BRAND.accent, x: L + mm(2.5), spacing: mm(0.5) })
  s.text(to.name, { top: top + mm(5), size: mm(4.6), font: 'bold', x: L + mm(2.5) })
  address.forEach((line, index) =>
    s.text(line, { top: top + BODY + index * mm(4.4), size: mm(3.4), x: L + mm(2.5) }),
  )
  if (phone) s.text(phone, { top: top + BODY + address.length * mm(4.4), size: mm(3.4), x: L + mm(2.5) })
  top += TO_H + mm(3)

  /* --- ship from ---
   * COMPANY ONLY. `ship_from` is operational address data, but its name/phone/email
   * may have been a staff member's before migration 1440. The label never prints
   * those personal fields: PlaSpool plus the warehouse and the public support
   * address are the only sender details a parcel may carry. */
  const origin = from
    ? `${SHOP} · ${[from.line1, from.city].filter(Boolean).join(', ')}`
    : `${SHOP} · ${shopHost()}`
  const fromLines = wrap(s, origin, { size: mm(3), font: 'regular', width: R - L - mm(5) })
  const FROM_H = mm(4.4) + fromLines.length * mm(3.9) + mm(1.5)
  s.rect(top, L, R - L, FROM_H, BRAND.paperSunken)
  s.text('SHIP FROM', { top: top + mm(1.4), size: mm(2.1), font: 'bold', colour: BRAND.ink4, x: L + mm(2.5), spacing: mm(0.45) })
  fromLines.forEach((line, index) =>
    s.text(line, { top: top + mm(4.4) + index * mm(3.9), size: mm(3), colour: BRAND.ink2, x: L + mm(2.5) }),
  )
  top += FROM_H + mm(4)

  /* --- the number a scanner reads --- */
  const scan = s.clean(ctx.f.trackingNumber ?? order.orderNumber)
  const BAR_H = mm(15)
  const scanned = barcode(s, scan, { top, height: BAR_H, left: L, right: R })
  /* Always the human-readable figure underneath, symbol or not: the barcode is
     for the gate and this line is for the person whose parcel missed it. */
  s.text(scan, {
    top: top + BAR_H + mm(1.2),
    size: scanned ? mm(3.4) : mm(4),
    font: 'bold',
    align: 'center',
    spacing: scanned ? mm(0.9) : mm(0.2),
  })
  top += BAR_H + mm(7.5)

  /* --- the parcel's own numbers, beside a square that opens its tracking page --- */
  const QR = mm(27)
  const link = traceLink(ctx, now)
  if (link) {
    qrcode(s, link, { top, left: L, size: QR })
    s.text('TRACK', { top: top + QR + mm(0.6), size: mm(2), font: 'bold', colour: BRAND.ink4, x: L, spacing: mm(0.5) })
  }
  const grams = totalGrams(ctx.input.items)
  const currency = ctx.groupOrders?.[0]?.order.currency ?? order.currency
  const itemCount = ctx.input.items.reduce((sum, item) => sum + item.qty, 0)
  const rows: [string, string][] = [
    ['ORDER', ctx.input.orderNumber],
    ['PARCEL', ctx.groupOrders ? `COMBINED · ${ctx.groupOrders.length} ORDERS` : `${ctx.parcelNo} OF ${ctx.parcelCount}`],
    ['ITEMS', String(itemCount)],
    ['WEIGHT', ctx.unweighed ? 'Not weighed' : `${(grams / 1000).toFixed(2)} kg`],
    ['BOX', `${packaging.lengthCm} × ${packaging.widthCm} × ${packaging.heightCm} cm`],
    ['VALUE', amount(ctx.input.valueMinor, currency)],
  ]
  const gridL = L + (link ? QR + mm(4) : 0)
  const pitch = Math.min(mm(6), (LABEL_H - mm(9) - top) / rows.length)
  rows.forEach(([label, value], index) => {
    const rowTop = top + index * pitch
    s.text(label, { top: rowTop, size: mm(2.1), font: 'bold', colour: BRAND.ink4, x: gridL, spacing: mm(0.45) })
    s.text(clip(s, value, { size: mm(3.2), font: 'bold', width: R - gridL }), {
      top: rowTop + mm(2.6), size: mm(3.2), font: 'bold', x: gridL,
    })
  })

  /* --- footer --- */
  s.rule(LABEL_H - mm(7), L, R, BRAND.rule, 0.5)
  s.text(`${shopHost()} · keep dry · not opened by courier`, {
    top: LABEL_H - mm(7) + mm(1.6),
    size: mm(2.4),
    colour: BRAND.ink4,
    x: L,
  })

  return await doc.save()
}

/* ---------------------------------------------------------------------- slip */

interface SlipRow {
  lineNo: number
  title: string[]
  /** Stock code plus chosen options, on the line beneath the name. */
  meta: string
  qty: number
  unit: string
  total: string
}

/** Whatever `ASSETS` handed back, or a plain address-book record. */
interface AddressLines {
  name: string
  line1: string
  line2?: string | null
  city: string
  region?: string
  postalCode?: string | null
  countryCode?: string
  phone?: string | null
  email?: string | null
}

/**
 * An A4 packing slip: what is in this box, priced.
 *
 * NOT AN INVOICE. No amount due and no payment link — those live on the order
 * confirmation the customer already has, and a second document quoting a total
 * that may differ from what they paid is how support tickets start. The figures
 * here are the order's frozen ones and are labelled as such.
 *
 * SPILLS ONTO FURTHER PAGES RATHER THAN TRUNCATING. An operator who cannot see the
 * third line of a six-line order has no way to know the document is short, which is
 * the one failure mode a packing slip must not have.
 */
async function renderSlip(ctx: ParcelContext, logo: Uint8Array | null, now: number): Promise<Uint8Array> {
  const doc = await PDFDocument.create()
  const fonts = await embed(doc)
  const image = await embedLogo(doc, logo)
  const M = mm(14)
  const L = M
  const R = SLIP_W - M
  const order = ctx.order.order
  const orders = ctx.groupOrders ?? [ctx.order]
  const currency = orders[0]?.order.currency ?? order.currency
  const orderLabel = ctx.groupOrders
    ? `Orders ${orders.map((entry) => entry.order.orderNumber).join(', ')}`
    : `Order ${order.orderNumber}`
  const { to, items, packaging } = ctx.input

  /* One sheet, with the furniture every page repeats. */
  const open = (first: boolean) => {
    const page = doc.addPage([SLIP_W, SLIP_H])
    const s = surface(page, fonts, { left: L, right: R })
    const BAND = mm(20)
    s.rect(0, 0, SLIP_W, BAND, BRAND.accent)
    let mark = L
    if (image) {
      const size = mm(12)
      s.image(image, s.centre(0, BAND, size), L, size)
      mark += size + mm(3)
    }
    s.text(SHOP, { top: s.centre(0, BAND, mm(4.6)), size: mm(4.6), font: 'bold', colour: BRAND.accentInk, x: mark })
    s.text(first ? 'PACKING SLIP' : 'PACKING SLIP, CONTINUED', {
      top: s.centre(0, BAND, mm(3)),
      size: mm(3),
      font: 'bold',
      colour: BRAND.accentInk,
      align: 'right',
      spacing: mm(0.6),
    })
    const foot = (rightHand: string) => {
      s.rule(SLIP_H - mm(11), L, R, BRAND.rule, 0.5)
      s.text(`${shopHost()} · printed ${day(now)}`, { top: SLIP_H - mm(11) + mm(2), size: mm(2.6), colour: BRAND.ink4, x: L })
      s.text(clip(s, rightHand, { size: mm(2.6), font: 'regular', width: (R - L) * 0.55 }), {
        top: SLIP_H - mm(11) + mm(2), size: mm(2.6), colour: BRAND.ink4, align: 'right',
      })
    }
    return { s, top: BAND + mm(8), foot }
  }

  let { s, top, foot } = open(true)
  s.text(ctx.groupOrders ? 'Combined Shipment' : `Order ${order.orderNumber}`, { top, size: mm(6), font: 'bold', x: L })
  const subtitle = ctx.groupOrders
    ? `${orderLabel} · ${day(order.placedAt)} · ${carrierName(ctx)}`
    : `${day(order.placedAt)} · ${carrierName(ctx)}`
  s.text(clip(s, subtitle, { size: mm(3.2), font: 'regular', width: R - L }), {
    top: top + mm(6.5), size: mm(3.2), colour: BRAND.ink3, x: L,
  })
  if (ctx.f.trackingNumber) {
    flush(s, `Tracking ${ctx.f.trackingNumber}`, { top: top + mm(1.5), size: mm(3.2), colour: BRAND.ink3, edge: R })
  }
  top += mm(14)
  s.rule(top, L, R, BRAND.rule, 0.6)
  top += mm(6)

  /* --- the two addresses, side by side --- */
  const lines = (v: AddressLines): string[] =>
    [
      v.name,
      parts(v.line1, v.line2).join(', '),
      parts(v.postalCode, v.city, v.region).join(', '),
      v.countryCode ?? '',
      parts(v.phone, v.email).join(' · '),
    ].filter((line) => line !== '')
  const from = ctx.input.from
  const toLines = lines(to)
  /* COMPANY ONLY, like the label: the warehouse address is operational data,
     but a staff member's name, phone or mailbox must never reach a customer. */
  const fromLines = from
    ? [
        SHOP,
        parts(from.line1, from.line2).join(', '),
        parts(from.postalCode, from.city, from.region, from.countryCode).join(', '),
        `${supportEmail()} · ${shopHost()}`,
      ].filter((line) => line !== '')
    : [SHOP, `${supportEmail()} · ${shopHost()}`]

  const half = (R - L - mm(8)) / 2
  const column = (x: number, width: number, heading: string, body: string[], fill: string | null) => {
    /* WRAPPED, NOT CLIPPED. A truncated street is the one thing on this page that
       must survive: the courier cannot call the customer for the half of an address
       that fell off a column. */
    const wrapped = body.flatMap((line, n) =>
      wrap(s, line, {
        size: n === 0 ? mm(3.6) : mm(3.2),
        font: n === 0 ? 'bold' : 'regular',
        width: width - mm(5),
      }).map((part) => ({ part, isName: n === 0 })),
    )
    const height = mm(4) + wrapped.length * mm(4) + mm(3)
    if (fill) s.rect(top - mm(2), x, width, height, fill)
    s.text(heading, { top, size: mm(2.4), font: 'bold', colour: BRAND.accent, x: x + mm(2.5), spacing: mm(0.5) })
    wrapped.forEach((line, index) =>
      s.text(line.part, {
        top: top + mm(4) + index * mm(4),
        size: line.isName ? mm(3.6) : mm(3.2),
        font: line.isName ? 'bold' : 'regular',
        colour: line.isName ? BRAND.ink : BRAND.ink2,
        x: x + mm(2.5),
      }),
    )
    return height
  }
  const addressHeight = Math.max(
    column(L, half, 'SHIP TO', toLines, BRAND.paperSunken),
    column(L + half + mm(8), half, 'SHIP FROM', fromLines, null),
  )
  top += addressHeight + mm(6)

  /* --- the items ---
     THE STOCK CODE RIDES BENEATH THE NAME, not in a column of its own: a real code
     measures 42 mm wide, and buying back that much of a 182 mm sheet would leave the
     item name too narrow to read — which is the line a packer is actually matching. */
  const COL = { no: mm(8), qty: mm(14), unit: mm(26), total: mm(30) }
  const titleW = R - L - COL.no - COL.qty - COL.unit - COL.total - mm(4)
  const X = { title: L + COL.no, qty: L + COL.no + titleW + COL.qty, unit: L + COL.no + titleW + COL.qty + COL.unit, total: R }

  const byLine = new Map(items.map((item) => [item.orderLineId, item]))
  const rows: SlipRow[] = []
  for (const source of orders) {
    for (const line of source.lines.filter((entry) => byLine.has(entry.id)).sort((a, b) => a.lineNo - b.lineNo)) {
      const item = byLine.get(line.id)!
      rows.push({
        /* Storage keeps `lineNo` as the array index, so a slip that opens at 0 reads
           as though a line went missing ahead of it. Combined slips number the
           whole box continuously instead of restarting for each order. */
        lineNo: ctx.groupOrders ? rows.length + 1 : line.lineNo + 1,
        title: wrap(s, line.title, { size: mm(3.4), font: 'regular', width: titleW }),
        meta: parts(
          line.sku,
          Object.entries(line.optionValues ?? {})
            .map(([key, value]) => `${key}: ${value}`)
            .join(' · '),
          ctx.groupOrders ? `Order ${source.order.orderNumber}` : '',
        ).join(' · '),
        qty: item.qty,
        unit: amount(line.unitAmount, currency),
        total: amount(item.unitMinor * item.qty, currency),
      })
    }
  }

  const HEAD_H = mm(7)
  const heading = () => {
    s.rect(top, L, R - L, HEAD_H, BRAND.accent)
    const label = (value: string, x: number) =>
      s.text(value, { top: s.centre(top, HEAD_H, mm(2.3)), size: mm(2.3), font: 'bold', colour: BRAND.accentInk, x, spacing: mm(0.4) })
    const right = (value: string, edge: number) =>
      flush(s, value, { top: s.centre(top, HEAD_H, mm(2.3)), size: mm(2.3), font: 'bold', colour: BRAND.accentInk, edge, spacing: mm(0.4) })
    label('#', L + mm(2))
    label('ITEM', X.title + mm(2))
    right('QTY', X.qty + mm(2))
    right('UNIT', X.unit + mm(2))
    right('AMOUNT', X.total - mm(2))
    top += HEAD_H + mm(3)
  }
  heading()

  const BOTTOM = SLIP_H - mm(34)
  for (const [index, row] of rows.entries()) {
    const rowH = Math.max(mm(8), row.title.length * mm(4.2) + (row.meta ? mm(3.6) : 0) + mm(3))
    if (top + rowH > BOTTOM) {
      foot(`Lines continue overleaf · ${orderLabel}`)
      ;({ s, top, foot } = open(false))
      heading()
    }
    const baseline = top + mm(2.4)
    if (index > 0) s.rule(top, L, R, BRAND.rule, 0.4)
    s.text(String(row.lineNo), { top: baseline, size: mm(3.2), colour: BRAND.ink3, x: L + mm(2) })
    row.title.forEach((part, n) =>
      s.text(part, { top: baseline + n * mm(4.2), size: mm(3.4), x: X.title + mm(2) }),
    )
    if (row.meta) {
      s.text(clip(s, row.meta, { size: mm(2.8), font: 'regular', width: titleW }), {
        top: baseline + row.title.length * mm(4.2),
        size: mm(2.8),
        colour: BRAND.ink4,
        x: X.title + mm(2),
      })
    }
    flush(s, String(row.qty), { top: baseline, size: mm(3.4), font: 'bold', edge: X.qty + mm(2) })
    flush(s, row.unit, { top: baseline, size: mm(3.2), colour: BRAND.ink2, edge: X.unit + mm(2) })
    flush(s, row.total, { top: baseline, size: mm(3.4), font: 'bold', edge: X.total - mm(2) })
    top += rowH
  }
  s.rule(top, L, R, BRAND.ink, 0.8)
  top += mm(4)

  /* --- totals: each order's frozen figures, never this parcel's --- */
  const totals: [string, number][] = ctx.groupOrders
    ? orders.map((entry) => [`Order ${entry.order.orderNumber}`, entry.order.grandTotal])
    : [['Subtotal', order.subtotal], ['Shipping', order.shippingTotal]]
  if (!ctx.groupOrders) {
    if (order.addOnTotal > 0) totals.push(['Add-ons', order.addOnTotal])
    if (order.taxTotal > 0) totals.push(['Tax', order.taxTotal])
    if (order.refundedTotal > 0) totals.push(['Refunded', -order.refundedTotal])
  }
  const totalW = mm(74)
  for (const [label, minor] of totals) {
    if (top > BOTTOM) {
      foot(`Order total continues overleaf · ${orderLabel}`)
      ;({ s, top, foot } = open(false))
    }
    s.text(label, { top, size: mm(3.2), colour: BRAND.ink3, x: R - totalW })
    s.text(amount(minor, currency), { top, size: mm(3.2), colour: BRAND.ink2, align: 'right' })
    top += mm(5)
  }
  s.rule(top, R - totalW, R, BRAND.ink, 0.8)
  top += mm(2.5)
  const grandTotal = ctx.groupOrders
    ? orders.reduce((sum, entry) => sum + entry.order.grandTotal, 0)
    : order.grandTotal
  s.text(ctx.groupOrders ? 'Combined total' : 'Order total', { top, size: mm(4), font: 'bold', x: R - totalW })
  s.text(amount(grandTotal, currency), { top, size: mm(4), font: 'bold', align: 'right' })
  top += mm(10)

  /* --- what is actually in this box --- */
  if (top > BOTTOM - mm(16)) {
    foot(orderLabel)
    ;({ s, top, foot } = open(false))
  }
  s.text('THIS PARCEL', { top, size: mm(2.4), font: 'bold', colour: BRAND.accent, x: L, spacing: mm(0.5) })
  const grams = totalGrams(items)
  const boxLines = [
    `${packaging.name} · ${packaging.lengthCm} × ${packaging.widthCm} × ${packaging.heightCm} cm`,
    `Weight ${ctx.unweighed ? 'not weighed' : `${(grams / 1000).toFixed(2)} kg`} · declared value ${amount(ctx.input.valueMinor, currency)}`,
    ctx.groupOrders ? `Combined parcel · ${orders.length} orders` : `Parcel ${ctx.parcelNo} of ${ctx.parcelCount} on this order`,
  ]
  boxLines.forEach((line, index) =>
    s.text(line, { top: top + mm(4.5) + index * mm(4.4), size: mm(3.2), colour: BRAND.ink2, x: L }),
  )

  /* --- the thank-you, and a square that opens the order --- */
  const link = traceLink(ctx, now)
  let blockTop = top + mm(4.5) + boxLines.length * mm(4.4) + mm(2)
  if (link && blockTop + mm(26) > SLIP_H - mm(14)) {
    foot(orderLabel)
    ;({ s, top, foot } = open(false))
    blockTop = top
  }
  if (link) {
    qrcode(s, link, { top: blockTop, left: L, size: mm(24) })
    s.text(`Scan to track this delivery, or open ${order.orderNumber} on ${shopHost()}`, {
      top: blockTop + mm(1),
      size: mm(3),
      font: 'bold',
      x: L + mm(28),
    })
    s.text('Thank you for supporting a Nigerian maker. Anything wrong with this parcel? Quote the order number above.', {
      top: blockTop + mm(7),
      size: mm(2.8),
      colour: BRAND.ink3,
      x: L + mm(28),
    })
  }
  foot(`${orderLabel}${ctx.groupOrders ? '' : ` · parcel ${ctx.parcelNo} of ${ctx.parcelCount}`}`)

  return await doc.save()
}

/* -------------------------------------------------------------------- public */

export interface LabelFile {
  pdf: Uint8Array
  /** For `content-disposition`, which is the only filename a printer ever sees. */
  filename: string
}

/**
 * `public/brand/logomark-light.png`, embedded into THIS document.
 *
 * BYTES GO IN AND AN IMAGE COMES OUT, rather than a shared image being passed
 * between the two renderers, because a `PDFImage` is a reference held by the
 * `PDFDocument` that embedded it — drawing one on another document's page writes an
 * object that document has never heard of.
 *
 * FETCHED BY THE ROUTE RATHER THAN HERE, because the bytes come from the Worker's
 * `ASSETS` binding and this module's whole job is drawing. `null` is an ordinary
 * answer — a build with no asset, a suite, the legacy Vercel function — and both
 * renderers then print the wordmark alone, which is a document rather than a broken
 * one. A corrupt or non-PNG asset takes the same path for the same reason: the
 * wordmark still identifies the shop, and a parcel is not worth failing over art.
 *
 * THE SQUARE MARK AND NOT THE LOCKUP, on measured cost: embedding the 1080² logomark
 * is ~80 ms and ~25 KB, the 4800 × 980 lockup ~570 ms and ~127 KB.
 *
 * ⚠ PASS `brand/logomark-dark.png`, THE LIGHT-INK MARK, AND NOT THE ONE THAT MATCHES
 * WHITE PAPER. Both marks are transparent, and pdf-lib writes a plain DeviceRGB image
 * with no soft mask — workerd has no compositor to flatten one, so the alpha becomes
 * an opaque rectangle and the light mark would print a white tile on the navy
 * masthead. The dark variant is named per the rule in `src/brand.ts` for the ground it
 * sits on, and that ground is an already-opaque `#231c50`: identical to
 * `BRAND.accent`, which is what the band is painted with, so the square disappears
 * into it and only the mark shows.
 */
async function embedLogo(doc: PDFDocument, logo: Uint8Array | null): Promise<PDFImage | null> {
  if (!logo) return null
  try {
    return await doc.embedPng(logo)
  } catch {
    return null
  }
}

/** The label for one parcel, or `null` when no such parcel exists. */
export async function parcelLabel(
  db: Db,
  deps: ResolvedLogisticsDeps,
  fulfillmentId: string,
  logo: Uint8Array | null = null,
): Promise<LabelFile | null> {
  const ctx = await parcelContext(db, deps, fulfillmentId)
  if (!ctx) return null
  const name = ctx.groupOrders
    ? `combined-${ctx.input.orderNumber}`
    : `${ctx.order.order.orderNumber}-p${ctx.parcelNo}`
  return {
    pdf: await renderLabel(ctx, logo, deps.now()),
    filename: `plaspool-label-${name}.pdf`,
  }
}

/** The slip for one parcel — same document boundary, different paper. */
export async function packingSlip(
  db: Db,
  deps: ResolvedLogisticsDeps,
  fulfillmentId: string,
  logo: Uint8Array | null = null,
): Promise<LabelFile | null> {
  const ctx = await parcelContext(db, deps, fulfillmentId)
  if (!ctx) return null
  const name = ctx.groupOrders
    ? `combined-${ctx.input.orderNumber}`
    : `${ctx.order.order.orderNumber}-p${ctx.parcelNo}`
  return {
    pdf: await renderSlip(ctx, logo, deps.now()),
    filename: `plaspool-slip-${name}.pdf`,
  }
}

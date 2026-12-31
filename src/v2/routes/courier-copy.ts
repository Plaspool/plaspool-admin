import type { CourierActiveId, CourierProviderId, CourierState } from '../../data/api-shop';
import type { BadgeTone } from '../ui/primitives';

export type { CourierActiveId, CourierProviderId, CourierState };

/** The admin's words for each courier choice (CLAUDE.md §7: plain, name the thing). */
export const PROVIDER_LABEL: Record<CourierProviderId, string> = {
  manual: 'By hand',
  fez: 'Fez Delivery',
  terminal: 'Terminal Africa',
  travella: 'Travella',
  gigl: 'GIG Logistics',
};

/**
 * The name to use mid-sentence. `PROVIDER_LABEL` is what a card header carries,
 * and "Terminal Africa cannot send status updates" reads worse than "Terminal".
 * A record over the union rather than the old `p === 'fez' ? 'Fez' : 'Terminal'`,
 * which handed a third courier the second one's name.
 */
export const PROVIDER_SHORT: Record<CourierActiveId, string> = {
  fez: 'Fez',
  terminal: 'Terminal',
  travella: 'Travella',
  gigl: 'GIGL',
};

export const PROVIDER_BLURB: Record<CourierProviderId, string> = {
  manual: 'You type the carrier and tracking number yourself when a parcel goes out.',
  fez: 'One courier across Nigeria. Prices delivery at checkout by state and weight, rounded up to the next ₦1,000, and picks up from your address.',
  terminal: 'Many couriers behind one account — GIG, Kwik, DHL and more. Needs a weight on every item and a complete ship-from address.',
  travella: 'One courier across Nigeria. Needs a weight on every item and a complete ship-from address, and charges ₦100 every time it is asked for a price — including when nobody books.',
  gigl: 'One courier across Nigeria. Needs a weight on every item and a complete ship-from address. Each booking is paid from your GIGL wallet, and prices take about five seconds.',
};

/** Which env vars a provider needs on the server — shown when a card is switched off. */
export const PROVIDER_ENV: Record<CourierActiveId, string> = {
  fez: 'FEZ_USER_ID, FEZ_PASSWORD and FEZ_SECRET_KEY',
  terminal: 'TERMINAL_SECRET_KEY',
  travella: 'TRAVELLA_API_KEY and TRAVELLA_WEBHOOK_SECRET',
  gigl: 'GIGL_EMAIL and GIGL_PASSWORD',
};

/**
 * The variables to name for a courier the server just refused, or `null` when
 * this build has never heard of it.
 *
 * The maps here are typed over the union, so an id read off the wire that is not
 * in them indexes to `undefined` — and `Add undefined, then redeploy` is the same
 * class of bug as the `Book with undefined` button: a name the code invented from
 * a gap. Where the variables cannot be named, the copy says so instead (see
 * `notSetUpHere` / `notConfiguredHere`).
 */
export function courierEnvVars(id: CourierActiveId | null | undefined): string | null {
  return id ? (PROVIDER_ENV as Partial<Record<string, string>>)[id] ?? null : null;
}

/**
 * The ONE variable each courier signs its webhooks with — the half of
 * `PROVIDER_ENV` that decides whether statuses can come back at all. Fez books
 * on two other credentials entirely, so it can be `configured` without this.
 */
export const PROVIDER_WEBHOOK_ENV: Record<CourierActiveId, string> = {
  fez: 'FEZ_SECRET_KEY',
  terminal: 'TERMINAL_SECRET_KEY',
  travella: 'TRAVELLA_WEBHOOK_SECRET',
  gigl: 'GIGL_WEBHOOK_SECRET',
};

/**
 * Whether this courier quotes against the saved box dimensions.
 *
 * Terminal is the only courier that CREATES a packaging record from them; Fez
 * prices a state and a weight, and Travella takes an address and a weight and
 * has no size field at all. The card therefore only appears for couriers whose
 * answer changes when the box does — showing it for the others would be a form
 * whose Save quietly does nothing.
 */
export const QUOTES_AGAINST_THE_BOX: Record<CourierActiveId, boolean> = {
  fez: false,
  terminal: true,
  travella: false,
  gigl: false,
};

/**
 * What switching on this courier costs that the shared warning bullets do not
 * cover. `null` means the four bullets are the whole truth, not that nobody
 * looked — Travella's entry is the reason the map exists at all.
 */
export const SWITCH_EXTRA: Record<CourierActiveId, string | null> = {
  fez: null,
  terminal: null,
  travella: 'Travella takes ₦100 for every price it gives, whether you book or not. Cancelling before the parcel is on its way returns the full delivery cost.',
  gigl: 'GIGL takes the delivery cost from your GIGL wallet when you book, so keep money in it.',
};

/**
 * Which couriers refuse a parcel for something the shop controls, and so get
 * both the ship-from refusal on Save and the switch-on warning. Mirrors
 * `NEEDS_SHIP_FROM` (identically `PRICES_BY_WEIGHT`) on the server; a card list
 * built from anything else would skip the warning for the next courier that
 * needs it.
 */
export const NEEDS_SHIP_FROM: Record<CourierActiveId, boolean> = {
  fez: false,
  terminal: true,
  travella: true,
  gigl: true,
};

/**
 * What a price costs on this courier, or `null` when nothing does.
 *
 * Mirrors `QUOTE_IS_CHARGED` on the server. The sentence it feeds is the one
 * that used to read "nothing here spends money" in front of a button that
 * debits ₦100, which is the sort of line an operator stops believing.
 */
export const QUOTE_COST: Record<CourierActiveId, string | null> = {
  fez: null,
  terminal: null,
  travella: '₦100',
  gigl: null,
};

export const COURIER_COPY = {
  settings: {
    title: 'Delivery courier',
    subtitle: 'Who carries parcels to customers, and where they collect them from.',
    choiceLegend: 'Courier',
    notSetUp: (env: string) => `Not set up on this server — add ${env}, then redeploy.`,
    /**
     * The refusal when the screen cannot say which courier it is about, which is
     * the case it should never have been asked. Naming a variable the operator
     * did not break is worse than naming none.
     */
    notSetUpHere: 'Not set up on this server — check the courier credentials, then redeploy.',
    /**
     * `unknown` is not "sandbox". Travella serves both modes from one host and
     * the mode is a property of the key, so nothing on a settings read can say
     * which side of the money this is. Claiming a sandbox the operator does not
     * have is the failure this branch exists to avoid; "not checked" is both
     * true and points at the button that would find out.
     */
    envLine: (environment: 'sandbox' | 'live' | 'unknown') =>
      environment === 'live' ? 'Live' : environment === 'sandbox' ? 'Sandbox' : 'Environment not checked',
    connected: 'connected',
    /**
     * BOOKABLE BUT DEAF. Says which half works, which half does not, and the
     * exact variable that fixes it — the only action available, and it is a
     * deploy rather than anything on this screen.
     */
    webhookNotReady: (p: CourierActiveId) =>
      `Bookings will work, but ${PROVIDER_SHORT[p]} cannot send status updates until ${PROVIDER_WEBHOOK_ENV[p]} is set on this server.`,
    shipFromTitle: 'Ship-from address',
    shipFromHint: "PlaSpool is the sender on every label and packing slip. Enter the warehouse address and company contact details the courier should use — never a staff member’s personal details.",
    packagingTitle: 'Packaging',
    packagingHint: 'The box Terminal quotes against. Change it if your parcels are usually a different size.',
    webhooksTitle: 'Courier updates',
    webhooksHint: 'Each courier tells this admin when a parcel moves. Press Connect once per courier; the address below is what they call.',
    connect: 'Connect webhook',
    connected_toast: (label: string) => `${label} will now send updates here`,
    recentTitle: 'Recent courier updates',
    recentEmpty: 'Nothing received yet.',
    save: 'Save',
    saved: 'Delivery courier saved',
    conflict: 'Someone else changed this — reload and try again.',
    /* Names the courier being picked rather than saying "a courier that needs
       it": the operator just clicked one specific card and the refusal is about
       that one. A function so no branch can forget the third courier. */
    shipFromIncomplete: (label: string) => `Fill in the ship-from address before switching to ${label}.`,
    onlyOwners: 'Only the owner and developers can change this',
    onlyOwnersBody: 'The courier books real pickups and spends real money, so only the owner and developers can change it.',
    /**
     * THE WARNING BEFORE A DEMANDING COURIER IS SWITCHED ON — keyed by nothing,
     * spoken to whichever courier is being picked.
     *
     * It was Terminal-only prose with "Terminal" baked into five sentences, so
     * a second courier with the same three needs would either have skipped the
     * warning or inherited Terminal's name in it. The bullets are the ones that
     * are true of every courier in this group (weights, ship-from, a funded
     * wallet, a webhook); `extra` carries what only this one does.
     */
    switchModal: {
      title: (label: string) => `Before you switch on ${label}`,
      intro: (short: string) => `${short} books real couriers and charges your ${short} wallet.`,
      weights: (missing: number, total: number) =>
        missing === 0
          ? 'Every product variant has a weight.'
          : `Every product variant needs a weight. ${missing} of ${total} have none — you won't be able to book a parcel that contains them until they do.`,
      shipFrom: 'Your ship-from address must be complete (checked when you save).',
      wallet: (short: string) => `Your ${short} wallet must have money in it.`,
      webhook: 'Statuses come back by webhook — press Connect webhook after saving.',
      cancel: 'Cancel',
      confirm: (short: string) => `Switch to ${short}`,
    },
    /**
     * TEST THIS COURIER — four buttons that replace four throwaway scripts.
     *
     * Each sentence here has to survive being read by somebody holding a
     * parcel and a phone, so every one of them says what the button DOES and,
     * where it matters, what it does not: nothing in this panel books
     * anything or spends money, and the panel is worthless if an operator
     * hesitates over that.
     *
     * The price check is the one that earns the panel. Terminal accepts 46
     * cities in Lagos and 10 in Abuja and refuses every other name, so a real
     * Abuja order is usually refused — and the only way to discover the list
     * was to fail a live booking. `accepted` introduces the names it offered.
     */
    diagnostics: {
      title: 'Test this courier',
      /**
       * SPEAKS TO THE COURIER ON SCREEN, because "nothing here spends money" was
       * written when that was true of both couriers and it is not true of the
       * third: Travella debits the wallet for a price. A blanket promise an
       * operator can falsify with one button press takes the rest of the panel
       * with it.
       */
      hint: (p: CourierActiveId) =>
        QUOTE_COST[p] === null
          ? 'Check this courier before a real parcel depends on it. Nothing here books anything or spends money.'
          : `Check this courier before a real parcel depends on it. Nothing here books anything, but ${PROVIDER_SHORT[p]} charges ${QUOTE_COST[p]} for a price — so the price test spends money even if you book nothing.`,
      connection: 'Check the connection',
      connectionHint: 'Whether the credentials on this server still work.',
      quote: 'Ask for a test price',
      quoteHint: (p: CourierActiveId) =>
        QUOTE_COST[p] === null
          ? 'A made-up delivery address, priced from the ship-from address above. Nothing is booked.'
          : `A made-up delivery address, priced from the ship-from address above. Nothing is booked, but ${PROVIDER_SHORT[p]} debits ${QUOTE_COST[p]} for the answer.`,
      selfTest: 'Send a test update to this admin',
      selfTestHint: 'Signs an update the way this courier signs one and posts it at our own address, to prove the shop can hear back.',
      simulate: 'Ask the courier to send one',
      simulateHint: 'Ask for a test price first — this needs the draft that a price creates.',
      /** Names each outcome region. Four live regions all called "result" are four regions called nothing. */
      outcome: (name: string) => `${name} — result`,
      accepted: 'It will accept these instead:',
      addressLine: 'Test address line',
      city: 'Test city',
      region: 'Test state',
      pickState: 'Choose a state…',
      pickCity: 'Choose a city…',
      otherCity: 'Another city…',
      otherCityName: 'City name',
      postalCode: 'Test postal code',
      weight: 'Test weight in grams',
      weightHint: 'Leave blank for 1 kg.',
      addressIncomplete: 'An address line, a city and a state, please — that is what the courier prices.',
      weightInvalid: 'Weight is grams — a whole number above 0.',
      /* Both halves of the simulation, always, because they disagree: Terminal
         answers "queued" and its own log then says nothing was delivered, and
         either half alone reads as the opposite of the truth. */
      simulateAsked: 'Asked to send one',
      simulateLog: 'Their own delivery log',
      simulateSilent: 'nothing at all',
      legOk: 'Yes',
      legBad: 'No',
      /* Not an outcome — a request that could not be run. The fields it is
         about are on this same screen, and they are marked when this shows. */
      shipFromIncomplete: 'The courier prices from your ship-from address, and it is not complete. Fill in the fields marked above, save, then ask again.',
      failed: 'Couldn’t ask the courier — try again.',
      /**
       * REFRESH PLACE LISTS — the one button on this screen that fills a cache
       * everything else reads.
       *
       * Terminal checks the state AND the city against its own lists and
       * refuses anything else outright, so until the list has been fetched
       * there is nothing to offer a shopper at checkout and nothing to offer
       * staff when a booking is refused. It costs one call plus one per state,
       * which is fine for somebody pressing a button and impossible inside a
       * checkout — so it is a button, and it answers in counts rather than
       * succeeding silently.
       */
      refreshPlaces: 'Refresh place lists',
      refreshPlacesHint: 'Get the latest states and cities this courier delivers to.',
      /* A courier with no city list is not a smaller answer, it is a different
         one — it means a shopper may type whatever they like below the state,
         and saying "0 places" would read as "nowhere is acceptable". */
      placesRefreshed: (label: string, regions: number, cities: number) =>
        cities === 0
          ? `${label} listed ${regions} state${regions === 1 ? '' : 's'}, and checks no place names below them.`
          : `${label} listed ${regions} state${regions === 1 ? '' : 's'} and ${cities} place${cities === 1 ? '' : 's'} inside them.`,
      placesUnsupported: (label: string) => `${label} does not publish a list of places, so there is nothing to keep.`,
      /* THE CEILING IS THE HEADLINE, not the country count: seventeen
         countries at 2 kg is a one-spool channel and the same list at 20 kg is
         a business, and only one of those is worth building a shop around.
         Said in kilograms rather than "brackets", because nobody buys a
         bracket. */
      refreshExports: 'Refresh countries abroad',
      refreshExportsHint: "Ask this courier which countries it will carry to outside Nigeria, and how heavy a parcel it takes. Checkout will then only offer the countries it can actually reach \u2014 so a country you allow but it cannot carry stops appearing.",
      exportsRefreshed: (label: string, countries: number, maxKg: number | null, unmapped: number) => {
        const reach = `${label} carries to ${countries} place${countries === 1 ? '' : 's'} outside Nigeria`;
        const weight = maxKg === null ? '.' : `, up to ${maxKg} kg a parcel.`;
        /* A name we could not turn into a country is cached and offered to
           nobody, so an operator watching for a country that never appears is
           told where to look rather than left with a mystery. */
        const rest = unmapped === 0 ? '' : ` ${unmapped} name${unmapped === 1 ? '' : 's'} we don't recognise were skipped.`;
        return reach + weight + rest;
      },
      exportsUnsupported: (label: string) => `${label} does not ship out of Nigeria, so there is nothing to keep.`,
    },
  },
  parcel: {
    book: (label: string) => `Book with ${label}`,
    bookAgain: 'Book again',
    shipByHand: 'Ship by hand',
    waybill: 'Waybill',
    /* The two documents the shop prints for itself (`logistics/label.ts`). Named
       for what they are rather than "Download", because the courier's waybill sits
       one link away and an operator deciding which one goes on the box needs the
       difference spelled out. */
    labelPdf: 'Label',
    slipPdf: 'Packing slip',
    combinedLabelPdf: 'Combined label',
    combinedSlipPdf: 'Combined packing slip',
    ungroup: 'Ungroup shipment',
    refresh: 'Refresh status',
    cancelCourier: 'Cancel courier',
    /* The two toasts the parcel row raises, in the same shape as its existing
       ones ("Parcel 1 shipped", "Parcel 1 tracking saved"). */
    refreshed: (index: number) => `Parcel ${index} status refreshed`,
    /** `POST …/courier/refresh` answers `changed: false, transitioned: null`
     *  when the courier had nothing new to say — this is that toast, so a
     *  press of the button never looks identical to one that moved nothing. */
    refreshedNoChange: 'Nothing new from the courier yet',
    courierCancelled: (index: number, refund: string | null) =>
      `Parcel ${index} courier cancelled${refund ? `. ${refund} went back to your courier wallet` : ''}`,
    cancelRequested: (label: string) => `${label} is reviewing your cancellation. The parcel updates here when they decide`,
    requestCancel: 'Ask courier to cancel',
    lateCancelBody: 'This parcel has been collected. If it is already on its way, the courier decides whether to cancel it and how much to refund, which may be nothing.',
    lateCancelKeep: 'Keep parcel',
    cost: (amount: string) => `Cost ${amount}`,
    lastError: (msg: string) => `Courier problem: ${msg}`,
    /**
     * SEND OUT ITEMS, WITH A COURIER SWITCHED ON — the sentence that replaces
     * the Carrier and Tracking number boxes.
     *
     * Packing and booking are two steps and the buttons for them live on two
     * screens: Book sits on a PARCEL ROW, which does not exist until this
     * modal has been through. Without this line the modal reads as the whole
     * job, and the boxes it used to show invited an operator to type a carrier
     * seconds before the courier filled that same field in itself.
     *
     * Carries the part-shipment fact the old line carried, because that is
     * still what the quantity boxes are for.
     */
    packFirst: (label: string) =>
      `Pack the items into a parcel first — whatever is left stays open for the next one. You'll book ${label} for it on the next screen.`,
  },
  automatic: {
    title: 'Checkout and automatic shipping',
    choice: 'Let customers choose their courier',
    choiceHint: 'Checkout shows a price from each courier below. When off, they see one price, from the courier selected above.',
    noCouriers: 'No courier can give prices at checkout yet. Pick one below, or let customers choose, before booking automatically.',
    choiceNone: 'Connect a courier that can give prices first.',
    show: 'Couriers to show',
    noPrice: 'Not ready to give prices yet',
    combine: 'Cut delivery on a second order',
    combineHint: 'If a customer’s earlier paid order has not left yet, both go in one parcel. They pay only what the bigger parcel costs extra, which is nothing when the price stays the same.',
    book: 'Book couriers automatically',
    bookHint: 'Paid orders are booked with the courier the customer picked, and your courier wallet is charged. Applies to orders paid from the moment you turn it on. If a booking fails, you get an alert and an email to ship it yourself.',
    wait: 'How long to wait before booking',
    waitHint: 'Leaves time for a second order to join the parcel.',
  },
  dialog: {
    title: (label: string, index: number) => `Book Parcel ${index} with ${label}`,
    combinedTitle: (label: string, index: number) => `Book combined Parcel ${index} with ${label}`,
    combinedNotice: (orders: string[]) =>
      `One booking covers ${orders.join(', ')}. Each order keeps its own payment, emails and tracking.`,
    quoting: 'Asking the courier for a price…',
    weightsTitle: 'Weights first',
    /**
     * NAMES THE COURIER RATHER THAN ASSUMING IT. Two couriers now refuse a
     * parcel they cannot weigh, and the sentence used to hard-code one of them,
     * which would have told a Travella operator to go argue with Terminal.
     */
    weightsBlocking: (label: string) => `${label} needs a weight for every item in this parcel. Set them here — they are saved on the product.`,
    /**
     * THE SAME GATE, FOR SOMEBODY WHO CANNOT OPEN IT.
     *
     * A weight is saved on the VARIANT, which is the `products` domain, while
     * booking a courier is `orders` — so Support and Marketing reach this step
     * with no way past it. Names the one thing they can do (hand it on) rather
     * than offering boxes whose Save the server would 403.
     */
    weightsNoPermission: (label: string) =>
      `${label} needs a weight for every item below, and a weight is saved on the product — which your role cannot edit. Ask somebody who can edit products to weigh these, then book this parcel again.`,
    weightsSoft: (n: number, kg: number) =>
      `${n} item${n === 1 ? ' has' : 's have'} no weight. Fez will be told ${kg} kg. You can set weights now or book anyway.`,
    /**
     * THE SAME WARNING, FOR SOMEBODY WHO CANNOT ACT ON IT.
     *
     * `weightsSoft` invites the viewer to "set weights now" — wrong for a
     * teammate whose role cannot PATCH a variant. Book is still live on this
     * path (Fez does not need the weight to book, unlike Terminal's gate), so
     * this only redirects who does the weighing.
     */
    weightsSoftNoPermission: (carrier: string, kg: number) =>
      `Someone who can edit products has to set these weights. You can book anyway — ${carrier} will be told ${kg} kg.`,
    weightLabel: (title: string) => `Weight of ${title}`,
    saveWeights: 'Save weights',
    weightsInvalid: 'Weight is grams — a whole number above 0.',
    optionsTitle: 'Pick a delivery',
    optionsOne: 'Price',
    optionsEmpty: 'The courier returned no options for this address.',
    /**
     * ═══════════════════════════════════════════════════════════════════════
     * THE COURIER WILL NOT RECOGNISE THE CITY, AND IT NAMED THE ONES IT WOULD.
     *
     * Terminal accepts ten place names in the whole FCT — "Maitama" is one,
     * "Gwarinpa" is not — and every order placed before the checkout learned to
     * ask for a zone carries no zone at all. That was a dead end: a refusal in
     * the courier's own words and nothing to press.
     *
     * The copy has one job beyond naming the list: to say plainly that
     * PICKING ONE DOES NOT REWRITE THE CUSTOMER'S ADDRESS. Somebody choosing
     * "Maitama" for a parcel going to Gwarinpa needs to know they are naming a
     * delivery area for the courier and not correcting where a person lives —
     * otherwise the honest ones will hesitate and the rest will assume the
     * worst has already happened.
     * ═══════════════════════════════════════════════════════════════════════
     */
    zoneTitle: 'This courier does not know that city',
    zoneAsk: 'Pick the closest place it does know. That is the delivery area the courier is given for this parcel — the address on the order stays exactly as the customer wrote it.',
    zoneCustomer: (city: string) => `The customer wrote ${city}.`,
    /** Names the row of choices, so a screen reader reaches a group rather than
     *  a loose handful of buttons in the middle of a dialog. */
    zoneLegend: 'Delivery zone',
    confirmTitle: 'Confirm booking',
    recipient: 'To',
    weight: (kg: number) => `${kg} kg`,
    bookNow: 'Book',
    booked: (label: string, ref: string) => `Booked with ${label} · ${ref}`,
    notConfigured: (env: string) => `This courier isn't set up on the server yet. Add ${env}, then redeploy.`,
    /**
     * When the refusal arrived for a courier nobody here can name a variable
     * for. The old code fell back to "the label isn't Terminal's, so it must be
     * Fez", which told a Travella operator to add `FEZ_USER_ID` — a wrong
     * instruction is worse than none, so this one says where to look instead.
     */
    notConfiguredHere: (label: string) => `${label} isn't set up on this server any more. Check Settings → Delivery courier.`,
    rejected: (label: string, msg: string) => `${label} said: ${msg}`,
    unavailable: (label: string) => `${label} didn't answer. Try again in a minute.`,
    alreadyBooked: 'This parcel already has a courier. Reloading.',
    /* The cancel button lost a race with the courier's own webhook. Says what
       happened and what to press next, because "already_shipped" says neither.
       Lives beside `alreadyBooked` because `describeCourierError` is the one
       reader of both, and it reads every other sentence from this table. */
    alreadyShipped: 'This parcel has already gone out. Refresh to see where it is.',
    manual: 'Courier booking is switched off. Turn it on under Settings → Delivery courier.',
    /* A 403 that reached the screen anyway. `forbidden` is the server's word,
       not a sentence, and this dialog spans two permission domains — so the
       code was reachable by a person rather than only by a bug. */
    forbidden: 'Your role cannot make that change. Ask an owner or a developer.',
  },
} as const;

const STATE_BADGE: Record<CourierState, { label: string; tone: BadgeTone }> = {
  draft: { label: 'Quoted', tone: 'neutral' },
  booked: { label: 'Booked', tone: 'info' },
  picked_up: { label: 'Picked up', tone: 'info' },
  in_transit: { label: 'On its way', tone: 'info' },
  delivered: { label: 'Delivered', tone: 'ok' },
  returned: { label: 'Returned', tone: 'warn' },
  cancelled: { label: 'Cancelled', tone: 'warn' },
  failed: { label: 'Failed', tone: 'critical' },
  unknown: { label: 'Unknown', tone: 'warn' },
};

export const cancelRequested = (rawStatus: string | null | undefined): boolean => rawStatus === 'cancel_requested';

export function courierStateBadge(state: CourierState | null | undefined, rawStatus?: string | null): { label: string; tone: BadgeTone } | null {
  if (cancelRequested(rawStatus)) return { label: 'Cancellation requested', tone: 'warn' };
  return state ? STATE_BADGE[state] : null;
}

/** States from which a parcel may be (re)booked. Mirrors the server guard. */
export function canBook(state: CourierState | null | undefined): boolean {
  return state == null || state === 'draft' || state === 'cancelled' || state === 'failed' || state === 'returned';
}

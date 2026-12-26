/**
 * Guided walkthroughs an assistant hands to a person.
 *
 * Money moves only when a person presses the button, so the admin MCP server
 * cannot refund, price or discount anything, and Loopy cannot change anything at
 * all. They build one of these, which walks the person to the right control with
 * the values to type.
 */

export type GuideAdvance =
  /** The person presses the highlighted control. */
  | 'click'
  /** The person fills the highlighted field, then presses Next. */
  | 'input'
  /** Read, then press Next. */
  | 'manual';

export interface GuideStep {
  /** A `data-spotlight` value on a real admin screen. */
  anchor: GuideAnchor;
  /** For `field`, `button`, `section` and `row`: the words on the screen that pick out which one. */
  target?: string;
  /** Opens this screen first, for a guide that visits more than one. */
  path?: string;
  title: string;
  body: string;
  /** What to type or pick, shown with a copy button. */
  value?: string;
  advance: GuideAdvance;
}

export interface Guide {
  id: string;
  title: string;
  /** Hash-router path the guide starts on. */
  path: string;
  steps: GuideStep[];
}

export const GUIDE_ANCHORS = {
  'order-actions': 'More actions menu on an order (/orders/:id)',
  'order-refund': 'Refund payment item inside that menu',
  'order-cancel': 'Cancel order item inside that menu',
  'refund-amount': 'Amount field in the refund window',
  'refund-reason': 'Reason field in the refund window',
  'refund-confirm': 'Refund button in the refund window',
  'product-variants': 'Variants table on a product (/products/:id)',
  'price-amount': 'Price field in the variant window',
  'price-confirm': 'Save button in the variant window',
  'discount-code': 'Code field (/promotions/discounts/new)',
  'discount-type': 'Discount type picker',
  'discount-percent': 'Percentage off field',
  'discount-amount': 'Amount off field',
  'discount-save': 'Save button for a new discount',
  'shipping-zones': 'Delivery zones and prices (/settings/shipping)',
  'payment-settings': 'Payment gateway settings (/settings/payments)',
  'manual-order': 'Form for a sale made outside the shop (/orders/new)',
  'manual-order-save': 'Save button for that sale',
  'promotion-switch': 'Turn on, or Pause, button on a promotion (/promotions/:id)',
  'launch-agree': 'Tick box in the window that lists what goes live',
  'launch-confirm': 'Turn on now button in that window',
  'pause-confirm': 'Pause button in the window that confirms a pause',
  'promotion-dates': 'Dates section on a promotion (/promotions/:id)',
  'promotion-discount': 'Discount section on a promotion (/promotions/:id)',
  'promotion-links': 'Banners and blog posts section on a promotion (/promotions/:id)',
  'promotion-new': 'The steps for a new promotion (/promotions/new)',
  'banner-save': 'Save button on the banner page (/promotions/banners/new or /promotions/banners/:id)',
  'save-changes': 'Save button in the bar that appears after any change',
  'print-files': 'The model and what the customer asked for (/prints/:id)',
  'print-price': 'Price field for a 3D print',
  'print-weight': 'Packed weight field for a 3D print',
  'print-send': 'Send quote button for a 3D print',
  field: 'Any field or tick box, on any screen. Pass target: its label',
  button: 'Any button or menu item, on any screen. Pass target: its words',
  section: 'Any card, on any screen. Pass target: its title',
  row: 'Any table row, on any screen. Pass target: words in it',
  screen: 'The whole screen',
} as const;

export type GuideAnchor = keyof typeof GUIDE_ANCHORS;
export const GUIDE_ANCHOR_IDS = Object.keys(GUIDE_ANCHORS) as [GuideAnchor, ...GuideAnchor[]];

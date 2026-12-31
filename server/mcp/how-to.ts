import type { GuideAnchor, GuideStep } from '../../shared/guides';
import type { Domain } from '../../shared/roles';

interface HowTo {
  title: string;
  path: string;
  /** The permission the screen asks for. */
  domain: Domain;
  steps: GuideStep[];
}

const click = (target: string, title: string, body: string): GuideStep => ({ anchor: 'button', target, title, body, advance: 'click' });
const field = (target: string, title: string, body: string): GuideStep => ({ anchor: 'field', target, title, body, advance: 'input' });
const look = (title: string, body: string, anchor: GuideAnchor = 'screen', target?: string): GuideStep => ({
  anchor,
  title,
  body,
  advance: 'manual',
  ...(target ? { target } : {}),
});
const save: GuideStep = { anchor: 'save-changes', title: 'Save', body: '', advance: 'click' };

/** Everything created or changed on a screen of its own, with nothing to look up first. */
export const HOW_TO = {
  add_product: {
    title: 'Add a product',
    path: '/products/new',
    domain: 'products',
    steps: [
      field('Title', 'Name the product', 'Customers see this name.'),
      field('Price', 'Enter the price', 'What customers pay.'),
      field('Cost price', 'Enter the cost price', 'What one costs you. Customers never see it.'),
      field('Stock', 'Enter the stock', 'How many you have ready to sell.'),
      look('Finish the rest', 'Add photos and a category, then save. It stays a draft until you publish it.'),
    ],
  },
  add_category: {
    title: 'Add a category',
    path: '/products/categories',
    domain: 'products',
    steps: [
      click('Add category', 'Press Add category', ''),
      field('Name', 'Name it', 'Customers see this in the shop.'),
      click('Add category', 'Save it', 'Products can use it straight away.'),
    ],
  },
  add_add_on: {
    title: 'Add an add-on',
    path: '/products/add-ons/new',
    domain: 'products',
    steps: [look('Fill in the add-on', 'Give it a name, a price and when it is offered.'), save],
  },
  check_reviews: {
    title: 'Approve or reject reviews',
    path: '/products/reviews',
    domain: 'products',
    steps: [look('Read each review', 'Press Approve to show it in the shop, or Reject to keep it out.')],
  },
  record_sale: {
    title: 'Record a sale',
    path: '/orders/new',
    domain: 'orders',
    steps: [
      look('Fill in the sale', 'Customer, items and what they paid.', 'manual-order'),
      { anchor: 'manual-order-save', title: 'Save', body: 'Check the total first.', advance: 'click' },
    ],
  },
  price_print_requests: {
    title: 'Price a 3D print request',
    path: '/prints',
    domain: 'orders',
    steps: [look('Open a request that needs a price', 'Enter the price and packed weight, then press Send price.')],
  },
  delivery_areas: {
    title: 'Change delivery areas',
    path: '/orders/delivery',
    domain: 'settings',
    steps: [look('Pick a state, then a district', 'Set whether you deliver there and what it costs.')],
  },
  delivery_prices: {
    title: 'Change delivery prices',
    path: '/settings/shipping',
    domain: 'settings',
    steps: [look('Open the zone to change', 'Each zone holds its own delivery options and prices.', 'shipping-zones')],
  },
  delivery_courier: {
    title: 'Set up the delivery courier',
    path: '/settings/delivery-courier',
    domain: 'settings',
    steps: [look('Choose a courier and where you ship from', 'Then press Save at the top.')],
  },
  payment_settings: {
    title: 'Set up card payments',
    path: '/settings/payments',
    domain: 'payments',
    steps: [field('Card payments go through', 'Choose who takes card payments', 'Pick one that has its keys.')],
  },
  order_alerts: {
    title: 'Get told about new orders',
    path: '/settings/notifications',
    domain: 'settings',
    steps: [
      field('Email us when an order comes in', 'Turn on order emails', 'Leave this on.'),
      field('Everyone on the team who handles orders', 'Choose who gets them', 'Or add other addresses just below.'),
      save,
    ],
  },
  print_settings: {
    title: 'Change 3D print settings',
    path: '/settings/prints',
    domain: 'orders',
    steps: [
      look('Show or hide the page', 'Hidden takes it off the shop completely. Paused stops new requests.', 'section', '3D printing page'),
      look('Choose your materials', 'Switch off what you do not have.', 'section', 'Materials'),
      look('Choose your colours', 'Switch off what you do not have.', 'section', 'Colours'),
      save,
    ],
  },
  mystery_box: {
    title: 'Set up the mystery box',
    path: '/settings/mystery-box',
    domain: 'settings',
    steps: [look('Work down the page', 'Set the sizes, the prices and what can go inside.'), save],
  },
  invite_teammate: {
    title: 'Invite a teammate',
    path: '/settings/team',
    domain: 'team',
    steps: [
      click('Invite member', 'Press Invite member', ''),
      field('Email', 'Enter their email', 'The invite goes there.'),
      look('Pick their role', 'The role decides what they can open.'),
      click('Create invite', 'Create the invite', 'You also get a link to send them.'),
    ],
  },
  change_team_role: {
    title: 'Change someone’s role',
    path: '/settings/team',
    domain: 'team',
    steps: [look('Find the person', 'Open the menu at the end of their row and pick the change.')],
  },
  add_audience: {
    title: 'Add an audience',
    path: '/promotions/audiences',
    domain: 'marketing',
    steps: [
      click('New audience', 'Press New audience', ''),
      field('Name', 'Name it', 'Only your team sees this.'),
      field('Who is in it', 'Choose who is in it', 'You can add extra emails below.'),
      click('New audience', 'Save it', 'Promotions and popups can use it now.'),
    ],
  },
  add_banner: {
    title: 'Add a banner or popup',
    path: '/promotions/banners/new',
    domain: 'content',
    steps: [
      field('Title', 'Write the title', 'Short works best.'),
      field('Message', 'Write the message', 'One short sentence.'),
      { anchor: 'banner-save', title: 'Save', body: 'Check the preview first.', advance: 'click' },
    ],
  },
  discount_on_off: {
    title: 'Turn a discount code on or off',
    path: '/promotions/discounts',
    domain: 'marketing',
    steps: [look('Find the code', 'Open the menu at the end of its row and choose Disable code or Enable code.')],
  },
  returns_and_points: {
    title: 'Change points and collection costs',
    path: '/spools/rates',
    domain: 'marketing',
    steps: [look('Open the programme', 'Press Edit to change points per item, and the costs below it.')],
  },
  collection_areas: {
    title: 'Change where you collect spools',
    path: '/spools/areas',
    domain: 'marketing',
    steps: [look('Pick a state', 'Turn each district on or off.')],
  },
  send_newsletter: {
    title: 'Send a newsletter',
    path: '/emails/broadcasts',
    domain: 'marketing',
    steps: [
      click('New newsletter', 'Press New newsletter', 'You pick a template. It starts as a draft.'),
      look('Check it, then send', 'Nothing goes out until you confirm how many people it reaches.'),
    ],
  },
  add_subscriber: {
    title: 'Add a subscriber',
    path: '/emails/subscribers',
    domain: 'marketing',
    steps: [
      click('Add subscriber', 'Press Add subscriber', ''),
      field('Email', 'Enter their email', 'Only add people who agreed to it.'),
      click('Add subscriber', 'Save it', 'They get the next newsletter.'),
    ],
  },
  write_post: {
    title: 'Write a blog post',
    path: '/content/posts/new',
    domain: 'content',
    steps: [field('Title', 'Write the title', 'Then write the post below it.'), look('Finish it', 'Add a cover and category. Set Post status to Published when it is ready.'), save],
  },
  feature_post: {
    title: 'Feature a blog post',
    path: '/content/featured',
    domain: 'content',
    steps: [click('Feature a post', 'Press Feature a post', ''), look('Choose the post', 'Only published posts show here.')],
  },
  ask_how_they_heard: {
    title: 'Ask buyers how they found you',
    path: '/analytics/heard-from',
    domain: 'danger',
    steps: [field('Ask buyers where they heard about you', 'Turn the question on', 'Buyers see it after they pay.')],
  },
  currencies: {
    title: 'Change currencies and rates',
    path: '/settings/payments',
    domain: 'payments',
    steps: [look('Pick the currency', 'Switch it on or off, or change its rate, then save.', 'section', 'Currencies')],
  },
  manage_posts: {
    title: 'Archive, restore or copy a blog post',
    path: '/content/posts',
    domain: 'content',
    steps: [look('Open the post', 'Change Post status to Archived or back to Published, then save. Duplicate post is in More actions.')],
  },
  email_templates: {
    title: 'Change an email template',
    path: '/emails/templates',
    domain: 'content',
    steps: [look('Open the template', 'Check the preview before you save.')],
  },
  affiliates: {
    title: 'Run the affiliate programme',
    path: '/promotions/affiliates',
    domain: 'marketing',
    steps: [look('Affiliates', 'Settings has how affiliates earn, the discount for people they invite, and a discount on their own orders, which is off until you turn it on. Payout requests and sales to check are at the top, and pressing a name lets you give or take points.')],
  },
  affiliate_sales: {
    title: 'Check held affiliate sales',
    path: '/promotions/affiliates',
    domain: 'marketing',
    steps: [look('Sales to check', 'Read why each one is held, then press Count it or Don’t count. The buyer is not affected.', 'section', 'Sales to check')],
  },
  affiliate_payouts: {
    title: 'Pay an affiliate',
    path: '/promotions/affiliates',
    domain: 'marketing',
    steps: [look('Payout requests', 'Send the money from your bank first, then mark it paid here.', 'section', 'Payout requests')],
  },
  assistant_changes: {
    title: 'Let the assistant make changes itself',
    path: '/settings/assistant',
    domain: 'marketing',
    steps: [look('Making changes', 'Turn on Let it make changes itself. An admin has to do this.')],
  },
  edit_discount: {
    title: 'Change a discount code',
    path: '/promotions/discounts',
    domain: 'marketing',
    steps: [look('Find the code', 'Open the menu at the end of its row and press Edit to change its dates or limit.')],
  },
  sent_emails: {
    title: 'Resend a failed email',
    path: '/emails/outbox',
    domain: 'orders',
    steps: [look('Find the email', 'Press Retry to send it again.')],
  },
  combine_parcels: {
    title: 'Send several orders in one box',
    path: '/orders',
    domain: 'orders',
    steps: [look('Open a paid order', 'If another order is going to the same place, press Review matches.')],
  },
  pack_mystery_boxes: {
    title: 'Pack mystery boxes',
    path: '/settings/mystery-box',
    domain: 'products',
    steps: [look('Go to Boxes packed ahead', 'For a box already sold, open its order and press Fill instead.')],
  },
} as const satisfies Record<string, HowTo>;

export type HowToId = keyof typeof HOW_TO;
export const HOW_TO_IDS = Object.keys(HOW_TO) as [HowToId, ...HowToId[]];

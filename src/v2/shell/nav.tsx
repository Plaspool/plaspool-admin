import type { ReactNode } from 'react';
import {
  BarChart3,
  FileText,
  Box,
  House,
  Mail,
  Megaphone,
  Package,
  Recycle,
  Settings,
  ShoppingBag,
  Users,
} from 'lucide-react';

/**
 * The rail, and it is a flat list of sections rather than a tree of everything.
 *
 * v1's sidebar grew to cover every route the app has, which is how a rail ends
 * up with four entries nobody has clicked this year sitting above the one they
 * open forty times a day. v2 lists what an operator actually works through in a
 * shift and puts the rest behind Settings.
 *
 * `soon: true` MARKS A ROUTE v2 HAS NOT REDESIGNED YET. It still navigates —
 * to a real v2 screen that says what is missing — because a nav item that does
 * nothing when clicked is indistinguishable from a broken one. No v1 screen is
 * mounted anywhere in this build.
 */

export interface NavChild {
  to: string;
  label: string;
  soon?: boolean;
}

export interface NavEntry {
  to: string;
  label: string;
  icon: ReactNode;
  soon?: boolean;
  /** Shown only while the section is current, the way the reference admin does
   *  it: sub-navigation that is always expanded is a rail with thirty items. */
  children?: NavChild[];
}

export const NAV: NavEntry[] = [
  { to: '/home', label: 'Home', icon: <House /> },
  {
    to: '/orders',
    label: 'Orders',
    icon: <ShoppingBag />,
    children: [{ to: '/orders/delivery', label: 'Delivery areas' }],
  },
  { to: '/prints', label: '3D prints', icon: <Box /> },
  /* Returned items are their own section, not a corner of Orders: the queue is
     the root, and the children are the money and the map of where a driver
     collects. What it all cost sits under Analytics. Beside Orders because that is who works it. */
  {
    to: '/spools',
    label: 'Spools',
    icon: <Recycle />,
    children: [
      { to: '/spools/rates', label: 'Points and costs' },
      { to: '/spools/areas', label: 'Where we collect' },
    ],
  },
  {
    to: '/products',
    label: 'Products',
    icon: <Package />,
    children: [
      { to: '/products/categories', label: 'Categories' },
      { to: '/products/add-ons', label: 'Add-ons' },
      { to: '/products/inventory', label: 'Inventory' },
      { to: '/products/reviews', label: 'Reviews' },
    ],
  },
  {
    to: '/customers',
    label: 'Customers',
    icon: <Users />,
    children: [{ to: '/customers/not-bought', label: 'Not bought yet' }],
  },
  {
    to: '/promotions',
    label: 'Promotions',
    icon: <Megaphone />,
    children: [
      { to: '/promotions/discounts', label: 'Discount codes' },
      { to: '/promotions/affiliates', label: 'Affiliates' },
      { to: '/promotions/audiences', label: 'Audiences' },
      { to: '/promotions/banners', label: 'Banners' },
      { to: '/promotions/points', label: 'Points' },
    ],
  },
  {
    to: '/content',
    label: 'Content',
    icon: <FileText />,
    children: [
      { to: '/content/posts', label: 'Blog posts' },
      { to: '/content/featured', label: 'Featured' },
    ],
  },
  {
    to: '/emails',
    label: 'Emails',
    icon: <Mail />,
    children: [
      { to: '/emails/broadcasts', label: 'Newsletters' },
      { to: '/emails/templates', label: 'Templates' },
      { to: '/emails/subscribers', label: 'Subscribers' },
      { to: '/emails/outbox', label: 'Sent emails' },
    ],
  },
  {
    to: '/analytics',
    label: 'Analytics',
    icon: <BarChart3 />,
    children: [
      { to: '/analytics/products', label: 'Best sellers' },
      { to: '/analytics/discounts', label: 'Discounts' },
      { to: '/analytics/heard-from', label: 'How they found you' },
      { to: '/analytics/spools', label: 'Spool returns' },
    ],
  },
];

const POINTS_PAGES = ['/spools', '/promotions/points'];

/** The rail while spool points are paused: the same, without the pages nobody needs. */
export function navWithoutPoints(entries: NavEntry[]): NavEntry[] {
  return entries
    .filter((entry) => !POINTS_PAGES.includes(entry.to))
    .map((entry) =>
      entry.children ? { ...entry, children: entry.children.filter((child) => !POINTS_PAGES.includes(child.to)) } : entry,
    );
}

export const NAV_FOOT: NavEntry[] = [
  {
    to: '/settings',
    label: 'Settings',
    icon: <Settings />,
    children: [
      { to: '/settings/assistant', label: 'AI assistant' },
      { to: '/settings/shipping', label: 'Shipping' },
      { to: '/settings/delivery-courier', label: 'Delivery courier' },
      { to: '/settings/prints', label: '3D printing' },
      { to: '/settings/mystery-box', label: 'Mystery box' },
      { to: '/settings/notifications', label: 'Notifications' },
      { to: '/settings/team', label: 'Team' },
      { to: '/settings/writing', label: 'Writing' },
    ],
  },
];

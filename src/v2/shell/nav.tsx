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
  Sprout,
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
     the root, and the three children are the analytics, the money, and the map
     of where a driver collects. Beside Orders because that is who works it. */
  {
    to: '/spools',
    label: 'Spools',
    icon: <Recycle />,
    children: [
      { to: '/spools/analytics', label: 'Analytics' },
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
  /* Promotions owns the rail slot Discounts used to hold, and Discounts is its child
     rather than a sibling: an automatic promotion code is not typable, so the two
     lists are really one question — "what is off, and who gets it". The child lives
     UNDER the parent's path, the way `/products/add-ons` does, because the rail only
     renders a group's children while the group is active. */
  {
    to: '/promotions',
    label: 'Promotions',
    icon: <Sprout />,
    children: [{ to: '/promotions/discounts', label: 'Discount codes' }],
  },
  {
    to: '/content',
    label: 'Content',
    icon: <FileText />,
    children: [
      { to: '/content/posts', label: 'Blog posts' },
      { to: '/content/featured', label: 'Featured' },
      { to: '/content/banners', label: 'Banners' },
      { to: '/content/audiences', label: 'Audiences' },
    ],
  },
  { to: '/marketing', label: 'Marketing', icon: <Megaphone /> },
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
    children: [{ to: '/analytics/products', label: 'Best sellers' }],
  },
];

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

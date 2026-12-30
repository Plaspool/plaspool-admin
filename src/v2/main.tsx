import { StrictMode } from 'react';
import { createRoot } from 'react-dom/client';
import { createHashRouter, Navigate, RouterProvider } from 'react-router-dom';
import './styles/tokens.css';
import './styles/base.css';
import './styles/ui.css';
import './styles/page.css';
import './styles/add-ons.css';
import './styles/shipping.css';
import './styles/manual-orders.css';
import './styles/promotions.css';
import './styles/launch.css';
import './styles/analytics.css';
import './styles/shell.css';
import './styles/mcp.css';
import './styles/assistant.css';

import { getSession, initSession, startSessionWatch, subscribe } from '../data/session';
import { startSplash } from './shell/splash';
import { syncDocumentBrand } from '../brand';
import { ToastHost } from './ui/Toast';
import { Gate } from './shell/Gate';
import Home from './routes/Home';
import Orders from './routes/Orders';
import OrderDetail from './routes/OrderDetail';
import { PrintDetail, Prints } from './routes/Prints';
import SettingsAssistant from './routes/SettingsAssistant';
import Connect from './routes/Connect';
import OrderManual from './routes/OrderManual';
import Products from './routes/Products';
import ProductDetail from './routes/ProductDetail';
import Inventory from './routes/Inventory';
import Reviews from './routes/Reviews';
import DeliveryAreas from './routes/DeliveryAreas';
import Categories from './routes/Categories';
import AddOns from './routes/AddOns';
import AddOnDetail from './routes/AddOnDetail';
import Customers from './routes/Customers';
import CustomerDetail from './routes/CustomerDetail';
import NotBought from './routes/NotBought';
import Featured from './routes/Featured';
import Banners from './routes/Banners';
import BannerPage from './routes/BannerEditor';
import Audiences from './routes/Audiences';
import PointsArea from './routes/PointsArea';
import Spools from './routes/Spools';
import SpoolsAnalytics from './routes/SpoolsAnalytics';
import SpoolsAnalyticsAreas from './routes/SpoolsAnalyticsAreas';
import SpoolsAreas from './routes/SpoolsAreas';
import SpoolsRates from './routes/SpoolsRates';
import Marketing from './routes/Marketing';
import Settings from './routes/Settings';
import SettingsPayments from './routes/SettingsPayments';
import SettingsNotifications from './routes/SettingsNotifications';
import SettingsShipping from './routes/SettingsShipping';
import SettingsDeliveryCourier from './routes/SettingsDeliveryCourier';
import SettingsTeam from './routes/SettingsTeam';
import SettingsWriting from './routes/SettingsWriting';
import SettingsMysteryBox from './routes/SettingsMysteryBox';
import { SettingsPrints } from './routes/SettingsPrints';
import EmailBroadcasts from './routes/EmailBroadcasts';
import EmailTemplates from './routes/EmailTemplates';
import EmailSubscribers from './routes/EmailSubscribers';
import EmailOutbox from './routes/EmailOutbox';
import Posts from './routes/Posts';
import PostEditor from './routes/PostEditor';
import PostEditorAdvanced from './routes/PostEditorAdvanced';
import Analytics from './routes/Analytics';
import { AnalyticsArea } from './assistant/LoopyEverywhere';
import AnalyticsProducts from './routes/AnalyticsProducts';
import AnalyticsProduct from './routes/AnalyticsProduct';
import Affiliates from './routes/Affiliates';
import AnalyticsDiscounts from './routes/AnalyticsDiscounts';
import AnalyticsHeardFrom from './routes/AnalyticsHeardFrom';
import Discounts from './routes/Discounts';
import DiscountCombined from './routes/DiscountCombined';
import DiscountNew from './routes/DiscountNew';
import Promotions from './routes/Promotions';
import PromotionNew from './routes/PromotionNew';
import PromotionDetail from './routes/PromotionDetail';
import PromotionMembers from './routes/PromotionMembers';
import DesignGallery from './routes/DesignGallery';

/**
 * ═══════════════════════════════════════════════════════════════════════════
 * ADMIN UI v2 — ENTRY POINT
 * ═══════════════════════════════════════════════════════════════════════════
 *
 * ── HOW TO REVERT TO v1 ────────────────────────────────────────────────────
 *
 * One line, in `index.html`:
 *
 *     <script type="module" src="/src/v2/main.tsx"></script>   ← v2 (current)
 *     <script type="module" src="/src/main.tsx"></script>      ← v1
 *
 * That is the whole switch. Nothing under `src/` outside `src/v2/` was edited
 * to make v2 work: `src/main.tsx`, `src/styles/*`, `src/components/*` and every
 * `src/routes/*` screen are byte-for-byte what they were, so flipping the line
 * restores v1 exactly, including its dark theme and its neobrutalist cards.
 *
 * ── WHAT v2 SHARES WITH v1, AND WHAT IT DOES NOT ───────────────────────────
 *
 * SHARED — the data layer only: `src/data/*` and `shared/*`. Those are the API
 * clients, the session machinery and the types. A second copy of `session.ts`
 * would be a second answer to "who is signed in" and a second scope key for the
 * offline cache. One measured exception since 2026-08-31: the splash ENGINE
 * (`src/components/splash-engine.js`), a standalone brand-agnostic ES5 asset
 * with no CSS and no imports — shared like a font, orchestrated by v2's own
 * `src/v2/shell/splash.ts`. No v1 screen or style rides along with it.
 *
 * NOT SHARED — every pixel. No v1 component is mounted anywhere in this build,
 * including on the routes v2 has not redesigned yet: those render `Soon`, a real
 * v2 screen that names what is still owed. Mounting a v1 screen inside the v2
 * shell would put a green neobrutalist card in the middle of the comparison this
 * build exists to make.
 *
 * ── ONE NEW FILE OUTSIDE `src/v2/`: NONE ───────────────────────────────────
 *
 * The discounts write client lives at `src/v2/data/discounts.ts` rather than
 * being appended to `src/data/api-marketing.ts`, for the same revert reason.
 */

/* The tab title, favicon and social identity come from the same brand
   contract v1 reads — `src/brand.ts` is data, not UI, so sharing it is the
   same call as sharing the session machinery. */
syncDocumentBrand();

/* The session is asked for immediately and nothing blocks on the answer —
   `Gate` renders null while it is `unknown`. Same contract as v1. */
void initSession();
startSessionWatch();

/*
 * The opening sequence (owner's instruction, 2026-08-31), up before
 * `createRoot` so it is on screen ahead of React's first frame. It ends when
 * the session stops being `unknown` — exactly the window `Gate` spends
 * rendering nothing — so it decorates a blank the app was already showing
 * rather than adding time to the boot. `subscribe` rather than awaiting
 * `initSession()`: the answer can also arrive via `startSessionWatch`, and a
 * promise here would miss that and leave the splash up until its own ceiling.
 */
const endSplash = startSplash();
if (getSession().status !== 'unknown') {
  endSplash();
} else {
  const stopWatching = subscribe(() => {
    if (getSession().status === 'unknown') return;
    stopWatching();
    endSplash();
  });
}

/*
 * THE OFFLINE SHELL, WHICH HAS BEEN DEAD SINCE THE v2 CUTOVER.
 *
 * `public/sw.js` never stopped existing, and `src/sw.test.ts` never stopped
 * asserting on it — but the only `register` call in the repo was v1's, in
 * `src/main.tsx`, and `index.html` has booted THIS file since the cutover. So
 * no visitor has registered a worker since, the app shell has not been cached
 * on any machine, and the admin has not been installable at all: a browser
 * offers to install a site only once it has both a manifest and a worker.
 * These seven lines are what revive it, and they are why the manifest added
 * beside them does anything.
 *
 * Both guards are v1's and both are load-bearing. PROD only, because a worker
 * in dev serves yesterday's bundle back to Vite and fights HMR. The `load`
 * listener, because registering during boot competes for the network with the
 * very assets the first paint is waiting on. `/sw.js` absolute rather than v1's
 * relative './sw.js': the scope a worker gets is the directory it was served
 * from, and this app is hash-routed — every route is the root document today,
 * but a relative path is one deploy under a subpath away from a worker that
 * controls nothing.
 *
 * The failure is swallowed on purpose. Offline capability is a bonus; an admin
 * that refuses to boot because a worker would not register is not.
 */
if (import.meta.env.PROD && 'serviceWorker' in navigator) {
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch(() => {
      // Offline capability is a bonus, never a requirement to run.
    });
  });
}

const router = createHashRouter([
  /*
   * `#/design` — the design system on one page, OUTSIDE the gate. It fetches
   * nothing and renders only sample data, so there is nothing to protect, and
   * reviewing components must not require production credentials.
   */
  { path: '/design', element: <DesignGallery /> },
  {
    element: <Gate />,
    children: [
      { index: true, element: <Navigate to="/home" replace /> },
      { path: '/home', element: <Home /> },

      /* ── orders ──────────────────────────────────────────────────────── */
      { path: '/orders', element: <Orders /> },
      /* A sale recorded by hand, and the same form to edit one. Listed
         before `:id` for the reason given over `/products/new` below. */
      { path: '/prints', element: <Prints /> },
      { path: '/prints/:id', element: <PrintDetail /> },
      { path: '/connect', element: <Connect /> },
      { path: '/orders/new', element: <OrderManual /> },
      { path: '/orders/:id/edit', element: <OrderManual /> },
      { path: '/orders/:id', element: <OrderDetail /> },
      { path: '/orders/delivery', element: <DeliveryAreas /> },

      /* ── spools ──────────────────────────────────────────────────────── */
      /* Returned items, as a section of their own: the pickup queue at the
         root, then what they cost us (charts, and the district table as its
         own subpage — the same split `/analytics` uses), the programme's
         points and money, and the map of districts a driver collects from. */
      {
        element: <PointsArea />,
        children: [
          { path: '/spools', element: <Spools /> },
          { path: '/spools/rates', element: <SpoolsRates /> },
          { path: '/spools/areas', element: <SpoolsAreas /> },
          { path: '/promotions/points', element: <Marketing /> },
        ],
      },
      { path: '/analytics/spools', element: <SpoolsAnalytics /> },
      { path: '/analytics/spools/areas', element: <SpoolsAnalyticsAreas /> },
      { path: '/spools/analytics', element: <Navigate to="/analytics/spools" replace /> },
      { path: '/spools/analytics/areas', element: <Navigate to="/analytics/spools/areas" replace /> },
      /* Where these screens lived until 2026-09-06. Bookmarks and mailed
         links keep working; `replace`, so Back does not bounce through the
         old address. */
      { path: '/orders/returns', element: <Navigate to="/spools" replace /> },
      { path: '/orders/returns/analytics', element: <Navigate to="/analytics/spools" replace /> },
      {
        path: '/orders/returns/analytics/areas',
        element: <Navigate to="/analytics/spools/areas" replace />,
      },

      /* ── products ────────────────────────────────────────────────────── */
      { path: '/products', element: <Products /> },
      { path: '/products/categories', element: <Categories /> },
      { path: '/products/inventory', element: <Inventory /> },
      { path: '/products/reviews', element: <Reviews /> },
      { path: '/products/add-ons', element: <AddOns /> },
      { path: '/products/add-ons/new', element: <AddOnDetail create /> },
      { path: '/products/add-ons/:id', element: <AddOnDetail /> },
      /* Static beats dynamic in the router's ranking, but the create route is
         listed first anyway so nobody has to know that. */
      { path: '/products/new', element: <ProductDetail create /> },
      { path: '/products/:id', element: <ProductDetail /> },

      /* ── customers, promotions, discounts ─────────────────────────────── */
      { path: '/customers', element: <Customers /> },
      { path: '/customers/not-bought', element: <NotBought /> },
      { path: '/customers/:email', element: <CustomerDetail /> },
      /* A promotion is an offer plus a list of people, so the section is four screens:
         the register, the wizard that makes one, what it says, and who is in it.
         `/new` is listed before `:id` for the same reason `/products/new` is. */
      { path: '/promotions', element: <Promotions /> },
      { path: '/promotions/new', element: <PromotionNew /> },
      /* Discounts is a sub-page of Promotions, the way Add-ons is of Products, so the
         rail stays open while you are in it. A static segment outranks `:id` in the
         router's own ranking, and it is listed first anyway. */
      { path: '/promotions/discounts', element: <Discounts /> },
      { path: '/promotions/discounts/new', element: <DiscountNew /> },
      { path: '/promotions/discounts/combined', element: <DiscountCombined /> },
      { path: '/promotions/affiliates', element: <Affiliates /> },
      { path: '/promotions/audiences', element: <Audiences /> },
      { path: '/promotions/banners', element: <Banners /> },
      { path: '/promotions/banners/new', element: <BannerPage /> },
      { path: '/promotions/banners/:id', element: <BannerPage /> },
      { path: '/promotions/:id', element: <PromotionDetail /> },
      { path: '/promotions/:id/members', element: <PromotionMembers /> },
      { path: '/discounts', element: <Navigate to="/promotions/discounts" replace /> },
      { path: '/discounts/new', element: <Navigate to="/promotions/discounts/new" replace /> },

      /* ── content ─────────────────────────────────────────────────────── */
      { path: '/content', element: <Navigate to="/content/posts" replace /> },
      { path: '/content/posts', element: <Posts /> },
      { path: '/content/posts/new', element: <PostEditor create /> },
      { path: '/content/posts/:id', element: <PostEditor /> },
      /* The v1 writing studio, ported under src/v2/advanced — reachable from
         the quick editor's More actions, or as the device default (Settings →
         Writing). */
      { path: '/content/posts/:id/advanced', element: <PostEditorAdvanced /> },
      { path: '/content/featured', element: <Featured /> },
      { path: '/content/banners', element: <Navigate to="/promotions/banners" replace /> },
      { path: '/content/audiences', element: <Navigate to="/promotions/audiences" replace /> },

      /* ── marketing, emails ───────────────────────────────────────────── */
      { path: '/marketing', element: <Navigate to="/promotions/points" replace /> },
      { path: '/emails', element: <Navigate to="/emails/broadcasts" replace /> },
      { path: '/emails/broadcasts', element: <EmailBroadcasts /> },
      { path: '/emails/templates', element: <EmailTemplates /> },
      { path: '/emails/subscribers', element: <EmailSubscribers /> },
      { path: '/emails/outbox', element: <EmailOutbox /> },
      {
        element: <AnalyticsArea />,
        children: [
          { path: '/analytics', element: <Analytics /> },
          { path: '/analytics/products', element: <AnalyticsProducts /> },
          { path: '/analytics/products/:id', element: <AnalyticsProduct /> },
          { path: '/analytics/discounts', element: <AnalyticsDiscounts /> },
          { path: '/analytics/heard-from', element: <AnalyticsHeardFrom /> },
        ],
      },

      /* ── settings ────────────────────────────────────────────────────── */
      { path: '/settings', element: <Settings /> },
      { path: '/settings/assistant', element: <SettingsAssistant /> },
      { path: '/settings/payments', element: <SettingsPayments /> },
      { path: '/settings/notifications', element: <SettingsNotifications /> },
      { path: '/settings/shipping', element: <SettingsShipping /> },
      { path: '/settings/delivery-courier', element: <SettingsDeliveryCourier /> },
      { path: '/settings/team', element: <SettingsTeam /> },
      { path: '/settings/writing', element: <SettingsWriting /> },
      { path: '/settings/mystery-box', element: <SettingsMysteryBox /> },
      { path: '/settings/prints', element: <SettingsPrints /> },

      /* A typo lands on Home rather than on a blank. `replace`, so Back does
         not return to the URL that matched nothing. */
      { path: '*', element: <Navigate to="/home" replace /> },
    ],
  },
]);

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <ToastHost>
      <RouterProvider router={router} />
    </ToastHost>
  </StrictMode>,
);

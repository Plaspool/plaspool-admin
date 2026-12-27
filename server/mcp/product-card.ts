import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { storefrontOrigin } from '../shop/storefront-url';
import type { Json } from './internal';
import { moneyText } from './internal';

/** Hosts keep a copy by address, so a change to the page needs a new number here. */
const PRODUCT_CARD_URI = 'ui://plaspool/products-1.html';
const MIME = 'text/html;profile=mcp-app';
const MOST = 12;

export const PRODUCT_CARD = {
  uri: PRODUCT_CARD_URI,
  schema: z.object({
    cards: z.array(z.object({ title: z.string(), price: z.string().nullable(), photo: z.string().nullable(), url: z.string() })),
    more: z.number(),
  }),
};

export function photoUrl(path: unknown): string | null {
  const id = typeof path === 'string' ? /\/images\/([\w-]+)$/.exec(path)?.[1] : undefined;
  return id ? `${storefrontOrigin()}/images/shop/${id}` : null;
}

export function photosOf(p: Json): string[] {
  const all = [p.coverImageUrl, ...((p.imageUrls ?? []) as unknown[])].map(photoUrl);
  return [...new Set(all.filter((url): url is string => url !== null))];
}

function priceText(p: Json): string | null {
  const prices = (p.variants as Json[]).filter((v) => v.status === 'active' && v.price).map((v) => v.price);
  if (prices.length === 0) return null;
  const least = prices.reduce((a, b) => (b.amount < a.amount ? b : a));
  const text = moneyText(least.amount, least.currency).replace(/\.00$/, '');
  return prices.some((price) => price.amount !== least.amount) ? `From ${text}` : text;
}

export function productCards(products: Json[]) {
  return {
    cards: products.slice(0, MOST).map((p) => ({
      title: String(p.title),
      price: priceText(p),
      photo: photosOf(p)[0] ?? null,
      url: `${storefrontOrigin()}/store/products/${p.slug}`,
    })),
    more: Math.max(0, products.length - MOST),
  };
}

export function registerProductCard(server: McpServer): void {
  const origin = storefrontOrigin();
  server.registerResource(
    'product-cards',
    PRODUCT_CARD_URI,
    { title: 'PlaSpool products', mimeType: MIME },
    () => ({
      contents: [
        {
          uri: PRODUCT_CARD_URI,
          mimeType: MIME,
          text: PAGE,
          _meta: {
            ui: { prefersBorder: false, csp: { connectDomains: [], resourceDomains: [origin] } },
            'openai/widgetDescription': 'Shows each product with its real photo, name and price. Do not list them again.',
            'openai/widgetCSP': { connect_domains: [], resource_domains: [origin], redirect_domains: [origin] },
          },
        },
      ],
    }),
  );
}

const PAGE = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<style>
:root { color-scheme: light dark; --ink: #14162b; --soft: #5f6376; --card: #fff; --line: #e4e5ee; --shelf: #f4f4f9; }
:root[data-theme="dark"] { --ink: #f5f5fa; --soft: #b0b3c6; --card: #1d1f2e; --line: #34374b; --shelf: #272a3c; }
@media (prefers-color-scheme: dark) { :root:not([data-theme]) { --ink: #f5f5fa; --soft: #b0b3c6; --card: #1d1f2e; --line: #34374b; --shelf: #272a3c; } }
* { box-sizing: border-box; }
body { margin: 0; padding: 2px; font: 14px/1.4 system-ui, sans-serif; color: var(--ink); background: transparent; }
#list { display: grid; grid-template-columns: repeat(auto-fill, minmax(150px, 1fr)); gap: 12px; }
#list.one { grid-template-columns: minmax(0, 320px); }
.card { display: flex; flex-direction: column; min-width: 0; overflow: hidden; border: 1px solid var(--line); border-radius: 14px; background: var(--card); }
.photo { position: relative; aspect-ratio: 1; display: grid; place-items: center; background: var(--shelf); color: var(--soft); font-size: 12px; }
.photo img { position: absolute; inset: 0; width: 100%; height: 100%; object-fit: contain; background: #fff; }
.photo svg { display: block; width: 30px; height: 30px; margin: 0 auto 6px; }
.words { display: flex; flex: 1; flex-direction: column; gap: 4px; padding: 12px; }
.name { display: -webkit-box; overflow: hidden; -webkit-box-orient: vertical; -webkit-line-clamp: 2; font-weight: 600; overflow-wrap: anywhere; }
.price { margin-bottom: 8px; color: var(--soft); }
button { width: 100%; margin-top: auto; min-height: 40px; border: 0; border-radius: 10px; background: #ffd21f; color: #14162b; font: inherit; font-weight: 600; cursor: pointer; }
button:focus-visible { outline: 3px solid #6d5df6; outline-offset: 2px; }
#note { margin: 0; color: var(--soft); }
#note:not(:empty) { padding: 10px 2px; }
</style>
</head>
<body>
<div id="list"></div>
<p id="note" role="status"></p>
<script>
(() => {
  const list = document.getElementById('list');
  const note = document.getElementById('note');
  const waiting = new Map();
  let last = 0;
  let drawn = false;

  const post = (message) => parent.postMessage({ jsonrpc: '2.0', ...message }, '*');
  const ask = (method, params) => new Promise((resolve, reject) => {
    const id = ++last;
    waiting.set(id, { resolve, reject });
    post({ id, method, params });
  });
  const el = (tag, name, text) => {
    const node = document.createElement(tag);
    if (name) node.className = name;
    if (text) node.textContent = text;
    return node;
  };

  function noPhoto(box, words) {
    box.innerHTML = '<div><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 8 12 3 3 8v8l9 5 9-5z"/><path d="m3 8 9 5 9-5M12 13v8"/></svg></div>';
    box.firstChild.append(words);
  }

  async function open(url) {
    try {
      if (window.openai && window.openai.openExternal) await window.openai.openExternal({ href: url });
      else await ask('ui/open-link', { url });
    } catch {
      note.textContent = 'We could not open the shop from here. Visit ' + url;
    }
  }

  function draw(data) {
    if (!data || !Array.isArray(data.cards)) return;
    drawn = true;
    note.textContent = data.cards.length === 0 ? 'Nothing matched. Try another word.' : data.more ? 'And ' + data.more + ' more in the shop.' : '';
    list.className = data.cards.length === 1 ? 'one' : '';
    list.replaceChildren(...data.cards.map((product) => {
      const card = el('article', 'card');
      const photo = el('div', 'photo');
      if (product.photo) {
        const img = new Image();
        img.alt = product.title;
        img.loading = 'lazy';
        img.onerror = () => noPhoto(photo, 'Photo did not load');
        img.src = product.photo;
        photo.append(img);
      } else noPhoto(photo, 'No photo yet');
      const words = el('div', 'words');
      words.append(el('div', 'name', product.title));
      if (product.price) words.append(el('div', 'price', product.price));
      const button = el('button', '', 'View in shop');
      button.type = 'button';
      button.setAttribute('aria-label', 'View ' + product.title + ' in the shop');
      button.onclick = () => open(product.url);
      words.append(button);
      card.append(photo, words);
      return card;
    }));
  }

  function settle(result) {
    if (result && result.isError) {
      note.textContent = 'PlaSpool is taking a short break. Try again in a few minutes.';
    } else draw(result && result.structuredContent);
  }

  function theme(context) {
    if (context && context.theme) document.documentElement.dataset.theme = context.theme;
  }

  addEventListener('message', (event) => {
    if (event.source !== parent) return;
    const message = event.data;
    if (!message || message.jsonrpc !== '2.0') return;
    if (message.method === 'ui/notifications/tool-result') settle(message.params);
    else if (message.method === 'ui/notifications/host-context-changed') theme(message.params);
    else if (message.method === 'ui/resource-teardown') post({ id: message.id, result: {} });
    else if (message.method === 'ping') post({ id: message.id, result: {} });
    else if (waiting.has(message.id)) {
      const { resolve, reject } = waiting.get(message.id);
      waiting.delete(message.id);
      if (message.error) reject(message.error);
      else resolve(message.result);
    }
  });

  new ResizeObserver(() => {
    const box = document.documentElement;
    post({ method: 'ui/notifications/size-changed', params: { width: box.scrollWidth, height: Math.ceil(document.body.getBoundingClientRect().height) } });
  }).observe(document.body);

  ask('ui/initialize', {
    protocolVersion: '2026-01-26',
    appInfo: { name: 'plaspool-products', version: '1.0.0' },
    appCapabilities: { availableDisplayModes: ['inline'] },
  }).then((result) => {
    theme(result && result.hostContext);
    post({ method: 'ui/notifications/initialized' });
  }, () => {});

  const early = () => !drawn && window.openai && draw(window.openai.toolOutput);
  early();
  addEventListener('openai:set_globals', early);
})();
</script>
</body>
</html>`;

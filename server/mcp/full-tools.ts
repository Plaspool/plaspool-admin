import { createHmac, timingSafeEqual } from 'node:crypto';
import type { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import { htmlToDoc } from '../../shared/doc-html';
import type { AuthUser } from '../../shared/types';
import type { Db } from '../db/client';
import { getEnv } from '../env';
import { hit } from '../repo/ratelimit';
import { COVERED, NOT_NEEDED } from './coverage';
import type { Call, Json, Method } from './internal';
import { READ, WRITE, tool } from './tool';

const CODE_TTL_MS = 15 * 60_000;
const DANGER = { ...WRITE, destructiveHint: true } as const;
const Confirm = z.string().max(80).optional().describe('The code from the first call, only after the user says yes');

/* Sign-in, the team, files and whole-store jobs are left out on purpose. */
const STORE = /^(GET|POST|PUT|PATCH|DELETE) \/(shop\/(admin|reviews|replies)|posts|categories|featured|admin\/email|marketing\/(?!me\/))(\/|$|(?<=marketing\/))/;
const DELETES = [...NOT_NEEDED['Deleting for good, or undoing it, stays with a person']!, 'DELETE /shop/admin/products/:id'];
const EVERY = [...new Set([...Object.values(COVERED), ...Object.values(NOT_NEEDED)].flat())];
const ALLOWED = [...new Set([...Object.values(COVERED).flat(), ...DELETES])]
  .filter((route) => STORE.test(route) && !/\/shop\/(reviews\/submit|admin\/push\/)/.test(route))
  .sort();

/** What each body looks like, for the changes people ask for most. Anything else explains itself when it is refused. */
const BODIES: Record<string, string> = {
  'PATCH /marketing/discounts/:id': '{expectedRevision, status?: active|disabled, startsAt?, endsAt?, maxRedemptions?, note?}',
  'POST /marketing/discounts':
    '{code, kind: percent, percentBps: 1000 is 10%, scopeCategories?, startsAt?, endsAt?, maxRedemptions?, note?} or {code, kind: fixed_amount, amountMinor, currency: NGN}',
  'PATCH /marketing/promotions/:id': '{expectedRevision, status?: draft|active|paused|archived, name?, startsAt?, endsAt?}',
  'PATCH /shop/admin/shipping-options/:id':
    '{label?, amountMinor?, includedKg?: whole kg the price covers, perKgMinor?: added for each kg above that, estimate?}',
  'PUT /shop/admin/variants/:id/price': '{amount, currency: NGN, reason?}',
  'PATCH /shop/admin/products/:id': '{patch: {title?, overview?, tags?, seoTitle?, seoDescription?}}',
  'POST /shop/admin/payments/intents/:id/refunds': '{amount, reason?, idempotencyKey: any new text of 8 letters or more}',
  'PATCH /posts/:id': '{patch: {title?, excerpt?, category?, tags?}, baseRevision}. Use write_post for the words.',
  'POST /marketing/affiliates/payouts/:id/decision': '{decision: paid|declined, note?}. Paid only records that you sent the money.',
  'POST /marketing/affiliates/sales/:id/decision': '{decision: counted|refused}. id is from checks in read_store affiliates. It cannot be undone.',
  'POST /marketing/affiliates/people/:email/points': '{points: below zero takes away, note}',
  'PUT /marketing/affiliates/settings':
    'every field of settings from read_store affiliates except revision, plus expectedRevision',
};

const shape = (route: string) => route.split(' ')[1]!.split('/').slice(1);

/** The app's own route for a path, the most exact one first, so a blocked path never passes as an :id. */
function routeFor(method: string, path: string): string | null {
  const parts = path.split('/').slice(1);
  for (const part of parts) {
    let plain: string;
    try {
      plain = decodeURIComponent(part);
    } catch {
      return null;
    }
    if (!/^[\w@.+:%~-]+$/.test(part) || plain === '.' || plain === '..' || /[/\\?#]/.test(plain)) return null;
  }
  const fits = EVERY.filter((route) => {
    const want = shape(route);
    return (
      route.startsWith(`${method} `) &&
      want.length === parts.length &&
      want.every((w, i) => w.startsWith(':') || w === decodeURIComponent(parts[i]!))
    );
  });
  const fixed = (route: string) => shape(route).map((w) => (w.startsWith(':') ? '0' : '1')).join('');
  return fits.sort((a, b) => fixed(b).localeCompare(fixed(a)))[0] ?? null;
}

/** Only registered while an admin has turned on "Let it make changes itself". */
export function registerFullTools(server: McpServer, a: { db: Db; call: Call; user: AuthUser }): void {
  const { db, call, user } = a;

  const sign = (at: string, facts: unknown) =>
    createHmac('sha256', getEnv().SESSION_SECRET).update(`mcp-do:${JSON.stringify([user.id, at, facts])}`).digest('hex').slice(0, 20);

  /* Each code works once and only for the exact change it was made for. */
  async function confirmed(confirm: string | undefined, facts: unknown, willDo: unknown, act: () => Promise<unknown>) {
    const now = Date.now();
    if (confirm) {
      const [at = '', signature = ''] = confirm.split('.');
      const expected = sign(at, facts);
      const same = signature.length === expected.length && timingSafeEqual(Buffer.from(signature), Buffer.from(expected));
      if (same && now - parseInt(at, 36) < CODE_TTL_MS && (await hit(db, `mcp-do:${signature}`, 1, 24 * 60 * 60_000)).ok) return act();
    }
    const at = now.toString(36);
    return {
      willDo,
      confirm: `${at}.${sign(at, facts)}`,
      note: confirm
        ? 'Not done: that code was used already, is too old, or was for a different change. Check whether it went through, then show the user this and ask again.'
        : 'Nothing has happened yet. Show the user this. If they say yes, call again with the same input and this confirm code.',
    };
  }

  tool(server, 'find_action', {
    description:
      'List the store changes do_action can make, as METHOD /path, with what to send for the common ones. Search with a word such as discount, price, refund, posts, reviews or shipping.',
    input: { search: z.string().trim().min(2).max(60) },
    hints: READ,
    run: async ({ search }) => {
      const words = search.toLowerCase().split(/\s+/).map((w) => w.replace(/s$/, ''));
      const found = ALLOWED.filter((route) => words.some((w) => route.toLowerCase().includes(w)));
      return {
        actions: found.map((route) => (BODIES[route] ? { route, body: BODIES[route] } : { route })),
        note: 'Money is in kobo and times are in milliseconds. A revision comes from reading the thing first. If a body is wrong, the refusal says which field.',
      };
    },
  });

  tool(server, 'do_action', {
    description:
      'Read with GET, or make any change find_action lists, deleting included. Call it once to see what will happen, show the user in plain words, then call it again with confirm. Read the current values first.',
    input: {
      method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']),
      path: z.string().min(2).max(600).describe('From find_action with real ids in place of :id, for example /marketing/discounts/dsc_123'),
      body: z.record(z.string(), z.unknown()).optional(),
      confirm: Confirm,
    },
    hints: DANGER,
    run: async ({ method, path, body, confirm }) => {
      const [bare = '', query] = path.split('?', 2) as [string, string?];
      const route = routeFor(method, bare);
      if (!route || !ALLOWED.includes(route)) throw new Error('That is not something the assistant can do. Use find_action to see what is.');
      const target = query ? `${bare}?${new URLSearchParams(query)}` : bare;
      const run = () => call(method as Method, target, method === 'GET' ? undefined : body);
      if (method === 'GET') return run();
      return confirmed(confirm, [method, target, body ?? null], { method, path: target, send: body, cannotBeUndone: method === 'DELETE' || undefined }, async () => ({
        done: true,
        result: await run(),
      }));
    },
  });

  tool(server, 'write_post', {
    description:
      'Write a blog post, or change one with postId. html is the whole body: h2, h3, p, ul, ol, li, blockquote, a, strong, em. It replaces everything there, pictures included, so leave it out to keep the body. A new post is saved as a draft straight away. publish, or changing a post that is already live, needs confirm. The cover picture is added in the admin.',
    input: {
      postId: z.string().min(1).max(128).optional(),
      title: z.string().trim().min(1).max(200).optional(),
      subtitle: z.string().max(300).optional(),
      html: z.string().min(1).max(100_000).optional(),
      excerpt: z.string().max(500).optional(),
      category: z.string().max(100).optional(),
      tags: z.array(z.string().max(100)).max(20).optional(),
      publish: z.boolean().optional(),
      confirm: Confirm,
    },
    hints: DANGER,
    run: async ({ postId, html, publish, confirm, ...words }) => {
      if (!postId && (!words.title || !html)) throw new Error('A new post needs a title and html.');
      const now: Json = postId ? (await call('GET', `/posts/${encodeURIComponent(postId)}`)).post : null;
      const patch = {
        ...Object.fromEntries(Object.entries(words).filter(([, v]) => v !== undefined)),
        ...(html ? { content: htmlToDoc(html) } : {}),
      };
      const act = async () => {
        let post: Json = now;
        if (!now) post = (await call('POST', '/posts', patch)).post;
        else if (Object.keys(patch).length) {
          post = (await call('PATCH', `/posts/${encodeURIComponent(now.id)}`, { patch, baseRevision: now.revision })).post;
        }
        if (publish && post.status !== 'published') post = (await call('POST', `/posts/${encodeURIComponent(post.id)}/publish`)).post;
        return { saved: true, postId: post.id, title: post.title, status: post.status, slug: post.slug };
      };
      if (!publish && now?.status !== 'published') return act();
      return confirmed(
        confirm,
        ['post', postId, now?.revision, words, html, publish],
        { post: now?.title ?? words.title, changes: Object.keys(patch), live: 'Everyone can read it on the blog straight away.' },
        act,
      );
    },
  });
}
